import { Console, Effect, Option, Predicate, Redacted, Result, Schema } from 'effect'
import { deploySecretKeys } from '../../shared/step-variables.ts'
import { decide, factoryError, mutate, type FactoryContext, type FactoryError } from '../context.ts'
import {
  createBranchPolicy,
  createRuleset,
  environmentUpdate,
  getDefaultBranch,
  getEnvironment,
  getRuleset,
  listBranchPolicies,
  listEnvironmentSecrets,
  listRulesets,
  mainOnlyPolicy,
  putEnvironment,
  setEnvironmentSecret,
  updateRuleset,
  type GitHubEnvironment,
  type Ruleset,
  type RulesetRule
} from '../github-api.ts'
import type { ProviderError } from '../http.ts'

/** The environment the deploy workflow runs in, and the only branch that may deploy to it. */
export const deployEnvironment = 'production'

const deployBranch = 'main'

const deployRef = `refs/heads/${deployBranch}`

/** The ruleset protecting the deploy branch. */
const rulesetName = 'main'

/** Something that exists and already matches: nothing to decide, nothing to change. */
const matches = (context: FactoryContext, description: string) =>
  Console.log(context.dryRun ? `  exists: ${description}` : `  reusing ${description}`)

// ---------------------------------------------------------------------------
// the deploy environment
// ---------------------------------------------------------------------------

interface BranchPolicy {
  readonly name: string
  readonly type?: string | undefined
}

/** Only a policy GitHub says is a branch policy for `main`; one without a type is not verified. */
const isDeployBranch = (policy: BranchPolicy) =>
  policy.name === deployBranch && policy.type === 'branch'

const describePolicy = (policy: BranchPolicy) =>
  policy.type === 'branch'
    ? policy.name
    : policy.type === undefined
      ? `${policy.name} (no type)`
      : `${policy.type} ${policy.name}`

/**
 * What keeps the environment from being deployable from `main` only; empty when it is: custom
 * branch policies (not protected branches, not any branch) that are exactly `main`.
 */
const mainOnlyGaps = (environment: GitHubEnvironment, policies: ReadonlyArray<BranchPolicy>) => {
  const policy = environment.deployment_branch_policy

  if (policy === null || policy === undefined) return ['deploys from any branch']
  if (policy.protected_branches) return ['deploys from protected branches']
  if (!policy.custom_branch_policies) return ['has no deployment branch policy']

  const others = policies.filter(candidate => !isDeployBranch(candidate))

  return [
    ...(policies.some(isDeployBranch) ? [] : [`does not allow ${deployBranch}`]),
    ...(others.length === 0 ? [] : [`also deploys from ${others.map(describePolicy).join(', ')}`])
  ]
}

const environmentPolicies = (repository: string, environment: GitHubEnvironment) =>
  environment.deployment_branch_policy?.custom_branch_policies === true
    ? listBranchPolicies(repository, deployEnvironment)
    : Effect.succeed([])

/** Where the secrets would leave the environment, for the `manual:` line that withholds them. */
const withheld = (gaps: ReadonlyArray<string>, change: string) =>
  Console.log(
    `  manual: GitHub environment ${deployEnvironment} ${gaps.join('; ')}, so its deploy secrets are withheld; ${change} (Settings → Environments → ${deployEnvironment} → Deployment branches: selected branches, only ${deployBranch}), then rerun --only github`
  )

/**
 * The `production` environment, verified deployable from `main` only. A new one is created that
 * way; an existing one that is not is changed only on overwrite (keeping its reviewers, wait
 * timer, and admin bypass; never when one of its rules cannot be sent back), and branch policies
 * besides `main` are never removed automatically. Returns whether the deploy secrets may go to it:
 * only an environment verified main-only (or, in a dry run, one this run would make so).
 */
const ensureEnvironment = (context: FactoryContext) =>
  Effect.gen(function* () {
    const repository = context.checkout.repository
    const description = `GitHub environment ${deployEnvironment}`
    const existing = yield* getEnvironment(repository, deployEnvironment)

    if (Option.isNone(existing)) {
      const created = yield* mutate(
        context,
        `create ${description}, deployable only from ${deployBranch}`,
        putEnvironment(repository, deployEnvironment, {
          deployment_branch_policy: mainOnlyPolicy
        }).pipe(Effect.andThen(allowDeployBranch(repository)))
      )

      return Option.isNone(created) || (yield* verifyMainOnly(context))
    }

    const policies = yield* environmentPolicies(repository, existing.value)
    const gaps = mainOnlyGaps(existing.value, policies)

    if (gaps.length === 0) {
      yield* matches(context, `${description} (deployable only from ${deployBranch})`)

      return true
    }

    const others = policies.filter(policy => !isDeployBranch(policy))

    if (others.length > 0) {
      yield* withheld(
        gaps,
        `remove ${others.map(describePolicy).join(', ')} by hand (provision never removes deployment branches)`
      )

      return false
    }

    const decision = yield* decide(context, 'setting', `${description} (${gaps.join('; ')})`)
    const fix = decision === 'overwrite' || (context.dryRun && context.onExisting === 'overwrite')

    if (!fix) {
      yield* withheld(
        gaps,
        'make it deployable only from main, or rerun with --on-existing overwrite'
      )

      return false
    }

    const update = environmentUpdate(existing.value)

    if (update === undefined) {
      yield* withheld(
        gaps,
        'it has a protection rule provision cannot send back unchanged, so change it by hand'
      )

      return false
    }

    const changed = yield* mutate(
      context,
      `make ${description} deployable only from ${deployBranch} (keeping its reviewers, wait timer, and admin bypass)`,
      putEnvironment(repository, deployEnvironment, update).pipe(
        Effect.andThen(allowDeployBranch(repository))
      )
    )

    return Option.isNone(changed) || (yield* verifyMainOnly(context))
  })

/**
 * Allows `main` after an environment update: the policies are listed again first (the update may
 * have changed them), and one that already exists counts as done.
 */
const allowDeployBranch = (repository: string) =>
  listBranchPolicies(repository, deployEnvironment).pipe(
    Effect.flatMap(policies =>
      policies.some(isDeployBranch)
        ? Effect.void
        : createBranchPolicy(repository, deployEnvironment, deployBranch)
    )
  )

/** Reads the environment again after a change and reports its deployment branches. */
const verifyMainOnly = (context: FactoryContext) =>
  Effect.gen(function* () {
    const repository = context.checkout.repository
    const environment = yield* getEnvironment(repository, deployEnvironment)

    if (Option.isNone(environment)) {
      return yield* factoryError(
        `GitHub environment ${deployEnvironment} is gone after creating it`
      )
    }

    const policies = yield* environmentPolicies(repository, environment.value)
    const gaps = mainOnlyGaps(environment.value, policies)

    yield* Console.log(
      `  GitHub environment ${deployEnvironment} deploys from: ${policies.map(describePolicy).join(', ') || 'no branch'}`
    )

    if (gaps.length > 0) {
      yield* withheld(gaps, 'check it by hand')

      return false
    }

    return true
  })

/**
 * The environment secrets the deploy workflow reads. GitHub returns names, never values, so an
 * existing secret is replaced only when `--on-existing` says so.
 */
const ensureSecrets = (
  context: FactoryContext,
  secrets: ReadonlyArray<{ readonly name: string; readonly value: Redacted.Redacted<string> }>
) =>
  Effect.gen(function* () {
    const repository = context.checkout.repository
    const existing = yield* listEnvironmentSecrets(repository, deployEnvironment)

    for (const secret of secrets) {
      const description = `GitHub secret ${secret.name} (environment ${deployEnvironment})`

      if (existing.includes(secret.name)) {
        const decision = yield* decide(context, 'setting', description)

        if (decision === 'reuse') continue
      }

      yield* mutate(
        context,
        `set ${description}`,
        setEnvironmentSecret(repository, deployEnvironment, secret.name, secret.value)
      )
    }
  })

// ---------------------------------------------------------------------------
// the ruleset on main
// ---------------------------------------------------------------------------

/** Whether a `ref_name` pattern covers `main`: certainly, certainly not, or unknown. */
export type Coverage = 'yes' | 'no' | 'unknown'

const globCharacters = /[*?[\]{}!\\]/

/**
 * Whether a ruleset `ref_name` pattern covers `main`, only where that is certain: `~ALL`,
 * `~DEFAULT_BRANCH` (with the repository's default branch), an exact ref, or a literal prefix
 * followed by one trailing `*` (when what it must match holds no `/`, since GitHub's fnmatch flags
 * decide whether `*` crosses one) or `**`. Anything else (another `~` token, `?`, classes, a
 * wildcard before the end, such as `refs/heads/**\/main`) is `unknown`: never treated as
 * protecting main, nor as not excluding it.
 */
export const patternCoversMain = (pattern: string, defaultBranch: string): Coverage => {
  if (pattern === '~ALL') return 'yes'
  if (pattern === '~DEFAULT_BRANCH') return defaultBranch === deployBranch ? 'yes' : 'no'
  if (pattern.startsWith('~')) return 'unknown'
  if (!globCharacters.test(pattern)) return pattern === deployRef ? 'yes' : 'no'

  const trailing = /^([^*?[\]{}!\\]*)(\*\*?)$/.exec(pattern)

  if (trailing === null) return 'unknown'

  const [, prefix = '', star] = trailing

  if (!deployRef.startsWith(prefix)) return 'no'

  return star === '**' || !deployRef.slice(prefix.length).includes('/') ? 'yes' : 'unknown'
}

const pullRequestDefaults = {
  required_approving_review_count: 0,
  dismiss_stale_reviews_on_push: false,
  require_code_owner_review: false,
  require_last_push_approval: false,
  required_review_thread_resolution: false
}

const statusChecksRule = (checks: ReadonlyArray<unknown>) => ({
  type: 'required_status_checks',
  parameters: {
    strict_required_status_checks_policy: true,
    do_not_enforce_on_create: false,
    required_status_checks: checks
  }
})

/** The ruleset a fresh repository gets: `main` only, pull requests, checks, no force push or delete. */
export const rulesetBody = (requiredChecks: ReadonlyArray<string> | undefined) => ({
  name: rulesetName,
  target: 'branch',
  enforcement: 'active',
  bypass_actors: [],
  conditions: { ref_name: { include: [deployRef], exclude: [] } },
  rules: [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    { type: 'pull_request', parameters: pullRequestDefaults },
    ...(requiredChecks === undefined
      ? []
      : [statusChecksRule(requiredChecks.map(check => ({ context: check })))])
  ]
})

const Parameters = Schema.Record(Schema.String, Schema.Unknown)

const StatusChecks = Schema.StructWithRest(
  Schema.Struct({
    strict_required_status_checks_policy: Schema.optionalKey(Schema.Boolean),
    required_status_checks: Schema.optionalKey(
      Schema.Array(Schema.StructWithRest(Schema.Struct({ context: Schema.String }), [Parameters]))
    )
  }),
  [Parameters]
)

const parameters = (rule: RulesetRule) =>
  Option.getOrElse(Schema.decodeUnknownOption(Parameters)(rule.parameters), () => ({}))

const statusChecks = (rule: RulesetRule) =>
  Schema.decodeUnknownOption(StatusChecks)(rule.parameters)

/**
 * What an existing ruleset lacks of {@link rulesetBody}; empty when it protects `main` at least as
 * much (more approvals, more checks, other rules are fine).
 */
export const rulesetGaps = (
  ruleset: Ruleset,
  requiredChecks: ReadonlyArray<string> | undefined,
  defaultBranch: string
) => {
  const rules = ruleset.rules ?? []
  const has = (type: string) => rules.some(rule => rule.type === type)
  const include = ruleset.conditions?.ref_name?.include ?? []
  const exclude = ruleset.conditions?.ref_name?.exclude ?? []
  const coverage = (pattern: string) => patternCoversMain(pattern, defaultBranch)
  const excluding = exclude.filter(pattern => coverage(pattern) === 'yes')
  const gaps: Array<string> = []

  if (ruleset.enforcement !== 'active') gaps.push(`enforcement ${ruleset.enforcement}`)
  if (!include.some(pattern => coverage(pattern) === 'yes')) gaps.push('does not cover main')
  if (excluding.length > 0) gaps.push(`excludes main (${excluding.join(', ')})`)
  if ((ruleset.bypass_actors ?? []).length > 0) gaps.push('has bypass actors')
  if (!has('pull_request')) gaps.push('no pull request rule')
  if (!has('non_fast_forward')) gaps.push('allows force pushes')
  if (!has('deletion')) gaps.push('allows deletion')

  if (requiredChecks !== undefined) {
    const checks = rules
      .filter(rule => rule.type === 'required_status_checks')
      .flatMap(rule => Option.toArray(statusChecks(rule)))
    const contexts = checks.flatMap(check =>
      (check.required_status_checks ?? []).map(entry => entry.context)
    )
    const missing = requiredChecks.filter(check => !contexts.includes(check))

    if (missing.length > 0) gaps.push(`does not require ${missing.join(', ')}`)
    if (checks.length > 0 && !checks.some(check => check.strict_required_status_checks_policy)) {
      gaps.push('does not require branches to be up to date')
    }
  }

  return gaps
}

/**
 * The replacement for an existing ruleset, built from it: every other rule and stronger setting
 * stays (more approvals and other pull request parameters, extra checks: the union), checks become
 * strict, enforcement active, no bypass actors, `main` included and no longer excluded.
 */
export const rulesetReplacement = (
  ruleset: Ruleset,
  requiredChecks: ReadonlyArray<string> | undefined,
  defaultBranch: string
) => {
  const rules = ruleset.rules ?? []
  const refName = ruleset.conditions?.ref_name
  const include = refName?.include ?? []
  const has = (type: string) => rules.some(rule => rule.type === type)
  const rebuilt = rules.map(rule => {
    if (rule.type === 'pull_request') {
      return { ...rule, parameters: { ...pullRequestDefaults, ...parameters(rule) } }
    }

    if (rule.type !== 'required_status_checks') return rule

    const existing = Option.match(statusChecks(rule), {
      onNone: () => [],
      onSome: checks => checks.required_status_checks ?? []
    })
    const added = (requiredChecks ?? [])
      .filter(check => !existing.some(entry => entry.context === check))
      .map(check => ({ context: check }))

    return {
      ...rule,
      parameters: {
        ...parameters(rule),
        strict_required_status_checks_policy: true,
        required_status_checks: [...existing, ...added]
      }
    }
  })

  return {
    name: ruleset.name,
    target: 'branch',
    enforcement: 'active',
    bypass_actors: [],
    conditions: {
      ...ruleset.conditions,
      ref_name: {
        ...refName,
        include: include.includes(deployRef) ? include : [...include, deployRef],
        exclude: (refName?.exclude ?? []).filter(
          pattern => patternCoversMain(pattern, defaultBranch) !== 'yes'
        )
      }
    },
    rules: [
      ...rebuilt,
      ...(has('deletion') ? [] : [{ type: 'deletion' }]),
      ...(has('non_fast_forward') ? [] : [{ type: 'non_fast_forward' }]),
      ...(has('pull_request') ? [] : [{ type: 'pull_request', parameters: pullRequestDefaults }]),
      ...(has('required_status_checks') || requiredChecks === undefined
        ? []
        : [statusChecksRule(requiredChecks.map(check => ({ context: check })))])
    ]
  }
}

/** GitHub refuses rulesets (for example a private repository on a plan without them). */
const refused = (error: FactoryError | ProviderError) =>
  Predicate.isTagged(error, 'ProviderError') && 'status' in error && error.status === 403

const protectionSteps = (requiredChecks: ReadonlyArray<string> | undefined) =>
  `require a pull request before merging (0 approvals)${requiredChecks === undefined ? '' : `, status checks ${requiredChecks.join(', ')} (up to date)`}, block force pushes and deletion`

/**
 * A ruleset `main` on `refs/heads/main`. Where GitHub refuses rulesets it leaves a `manual:` line
 * instead of failing the step.
 */
const ensureRuleset = (context: FactoryContext) =>
  Effect.gen(function* () {
    const repository = context.checkout.repository
    const requiredChecks = context.repoConfig.factory.github.requiredChecks
    const description = `GitHub ruleset ${rulesetName} on ${deployBranch}`
    const existing = (yield* listRulesets(repository)).find(ruleset => ruleset.name === rulesetName)

    if (existing === undefined) {
      yield* mutate(
        context,
        `create ${description}: ${protectionSteps(requiredChecks)}`,
        createRuleset(repository, rulesetBody(requiredChecks))
      )
    } else {
      const defaultBranch = yield* getDefaultBranch(repository)
      const ruleset = yield* getRuleset(repository, existing.id)
      const refName = ruleset.conditions?.ref_name
      const uncertain = [...(refName?.include ?? []), ...(refName?.exclude ?? [])].filter(
        pattern => patternCoversMain(pattern, defaultBranch) === 'unknown'
      )
      const gaps = rulesetGaps(ruleset, requiredChecks, defaultBranch)

      // Fail closed on what cannot be evaluated: a ruleset of that name for tags or pushes is a
      // naming conflict, and a pattern provision cannot evaluate with certainty may or may not
      // cover (or exclude) main. Neither is reused nor rebuilt.
      if ((ruleset.target ?? 'branch') !== 'branch') {
        yield* Console.log(
          `  manual: a GitHub ruleset named ${rulesetName} already targets ${ruleset.target}, not branches; rename it, or protect ${deployBranch} by hand (${protectionSteps(requiredChecks)}); provision never rebuilds it in place`
        )
      } else if (uncertain.length > 0) {
        yield* Console.log(
          `  manual: ${description} uses ref patterns provision cannot evaluate with certainty (${uncertain.join(', ')}); check by hand that it covers ${deployRef} and does not exclude it${gaps.length === 0 ? '' : `, and fix: ${gaps.join('; ')}`}`
        )
      } else if (gaps.length === 0) yield* matches(context, description)
      else {
        const decision = yield* decide(context, 'setting', `${description} (${gaps.join('; ')})`)

        if (decision === 'overwrite') {
          yield* mutate(
            context,
            `update ${description} (${gaps.join('; ')}), keeping its other rules and stronger settings`,
            updateRuleset(
              repository,
              existing.id,
              rulesetReplacement(ruleset, requiredChecks, defaultBranch)
            )
          )
        } else {
          yield* Console.log(
            `  manual: ${description} ${gaps.join('; ')}; fix it by hand, or rerun --only github with --on-existing overwrite`
          )
        }
      }
    }

    if (requiredChecks === undefined) {
      yield* Console.log(
        `  manual: list the checks ${deployBranch} must pass (CI job names) in package.json provision.factory.github.requiredChecks, then rerun --only github`
      )
    }
  }).pipe(
    Effect.catchIf(refused, error =>
      Console.log(
        `  manual: GitHub refused rulesets for ${context.checkout.repository} (${error.message}); protect ${deployBranch} by hand under Settings → Rules or Branches: ${protectionSteps(context.repoConfig.factory.github.requiredChecks)}`
      )
    )
  )

/**
 * A Cloudflare app's GitHub side (Alchemy deploys it from GitHub Actions on every push to `main`):
 * the `production` environment, deployable only from `main`, with the secrets the deploy reads
 * (the read-only 1Password service account, Cloudflare's token and account) delivered only once it
 * is verified main-only, and a ruleset that protects `main`. The workflow files are the
 * repository's own; this never touches them.
 */
export const githubStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    const platform = context.platform

    if (platform.kind !== 'cloudflare') {
      return yield* factoryError('the github step is for Cloudflare apps')
    }

    const cloudflare = context.credentials.cloudflare

    if (cloudflare === undefined) {
      return yield* factoryError(
        'the factory item has no cloudflare section (cloudflare.account_id is the account Cloudflare apps deploy to)'
      )
    }

    const deployment = yield* Effect.result(
      Effect.gen(function* () {
        if (!(yield* ensureEnvironment(context))) return

        const [opToken, cloudflareToken, cloudflareAccount] = deploySecretKeys

        yield* ensureSecrets(context, [
          { name: opToken, value: platform.deploy.opServiceAccountToken },
          { name: cloudflareToken, value: platform.deploy.cloudflareApiToken },
          { name: cloudflareAccount, value: Redacted.make(cloudflare.accountId) }
        ])
      })
    )

    // Protecting `main` does not depend on the environment, so it runs even when that failed.
    yield* ensureRuleset(context)

    if (Result.isFailure(deployment)) return yield* deployment.failure
  })
