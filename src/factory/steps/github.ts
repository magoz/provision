import { Console, Effect, Option, Predicate, Redacted, Result, Schema } from 'effect'
import { decide, factoryError, mutate, type FactoryContext, type FactoryError } from '../context.ts'
import {
  createBranchPolicy,
  createRuleset,
  getEnvironment,
  getRuleset,
  listBranchPolicies,
  listEnvironmentSecrets,
  listRulesets,
  putEnvironment,
  setEnvironmentSecret,
  updateRuleset,
  type GitHubEnvironment,
  type Ruleset
} from '../github-api.ts'
import type { ProviderError } from '../http.ts'

/** The environment the deploy workflow runs in, and the only branch that may deploy to it. */
export const deployEnvironment = 'production'

const deployBranch = 'main'

/** The ruleset protecting the default branch. */
const rulesetName = 'main'

/** Something that exists and already matches: nothing to decide, nothing to change. */
const matches = (context: FactoryContext, description: string) =>
  Console.log(context.dryRun ? `  exists: ${description}` : `  reusing ${description}`)

const limitedToCustomBranches = (environment: GitHubEnvironment) =>
  environment.deployment_branch_policy?.custom_branch_policies === true &&
  environment.deployment_branch_policy.protected_branches === false

const describeBranches = (environment: GitHubEnvironment) =>
  environment.deployment_branch_policy === null ||
  environment.deployment_branch_policy === undefined
    ? 'deploys from any branch'
    : environment.deployment_branch_policy.protected_branches
      ? 'deploys from protected branches'
      : 'deploys from selected branches'

/**
 * The `production` environment, deployable only from `main` (a custom deployment branch policy).
 * Returns whether it exists after this (not in a dry run that would create it).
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
        putEnvironment(repository, deployEnvironment).pipe(
          Effect.andThen(createBranchPolicy(repository, deployEnvironment, deployBranch))
        )
      )

      return Option.isSome(created)
    }

    if (!limitedToCustomBranches(existing.value)) {
      const decision = yield* decide(
        context,
        'setting',
        `${description} (${describeBranches(existing.value)}, not only ${deployBranch})`
      )

      if (decision === 'reuse') return true

      yield* mutate(
        context,
        `limit ${description} to selected deployment branches`,
        putEnvironment(repository, deployEnvironment)
      )
    }

    const policies = limitedToCustomBranches(existing.value)
      ? yield* listBranchPolicies(repository, deployEnvironment)
      : []
    const others = policies.filter(
      policy => policy.name !== deployBranch || (policy.type ?? 'branch') !== 'branch'
    )

    if (
      policies.some(
        policy => policy.name === deployBranch && (policy.type ?? 'branch') === 'branch'
      )
    ) {
      yield* matches(context, `${description} (deployable from ${deployBranch})`)
    } else {
      yield* mutate(
        context,
        `allow ${description} to deploy from ${deployBranch}`,
        createBranchPolicy(repository, deployEnvironment, deployBranch)
      )
    }

    if (others.length > 0) {
      yield* Console.log(
        `  manual: ${description} also deploys from ${others.map(policy => policy.name).join(', ')}; remove them under Settings → Environments → ${deployEnvironment} unless intended (provision never removes them)`
      )
    }

    return true
  })

/**
 * The environment secrets the deploy workflow reads. GitHub returns names, never values, so an
 * existing secret is replaced only when `--on-existing` says so.
 */
const ensureSecrets = (
  context: FactoryContext,
  secrets: ReadonlyArray<{ readonly name: string; readonly value: Redacted.Redacted<string> }>,
  environmentExists: boolean
) =>
  Effect.gen(function* () {
    const repository = context.checkout.repository
    const existing = environmentExists
      ? yield* listEnvironmentSecrets(repository, deployEnvironment)
      : []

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

/** The ruleset body: pull requests (no approvals), the required checks, no force push or delete. */
export const rulesetBody = (requiredChecks: ReadonlyArray<string> | undefined) => ({
  name: rulesetName,
  target: 'branch',
  enforcement: 'active',
  bypass_actors: [],
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
  rules: [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 0,
        dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false
      }
    },
    ...(requiredChecks === undefined
      ? []
      : [
          {
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: true,
              do_not_enforce_on_create: false,
              required_status_checks: requiredChecks.map(check => ({ context: check }))
            }
          }
        ])
  ]
})

const StatusChecks = Schema.Struct({
  strict_required_status_checks_policy: Schema.optional(Schema.Boolean),
  required_status_checks: Schema.Array(Schema.Struct({ context: Schema.String }))
})

/**
 * What an existing ruleset lacks of {@link rulesetBody}; empty when it protects at least as much
 * (more approvals or more checks are kept).
 */
export const rulesetGaps = (
  ruleset: Ruleset,
  requiredChecks: ReadonlyArray<string> | undefined
) => {
  const rules = ruleset.rules ?? []
  const has = (type: string) => rules.some(rule => rule.type === type)
  const include = ruleset.conditions?.ref_name?.include ?? []
  const gaps: Array<string> = []

  if (ruleset.enforcement !== 'active') gaps.push(`enforcement ${ruleset.enforcement}`)
  if ((ruleset.target ?? 'branch') !== 'branch') gaps.push(`targets ${ruleset.target}`)
  if (!['~DEFAULT_BRANCH', '~ALL', `refs/heads/${deployBranch}`].some(ref => include.includes(ref)))
    gaps.push('not on the default branch')
  if ((ruleset.bypass_actors ?? []).length > 0) gaps.push('has bypass actors')
  if (!has('pull_request')) gaps.push('no pull request rule')
  if (!has('non_fast_forward')) gaps.push('allows force pushes')
  if (!has('deletion')) gaps.push('allows deletion')

  if (requiredChecks !== undefined) {
    const checks = rules
      .filter(rule => rule.type === 'required_status_checks')
      .flatMap(rule => Option.toArray(Schema.decodeUnknownOption(StatusChecks)(rule.parameters)))
    const contexts = checks.flatMap(check => check.required_status_checks.map(c => c.context))
    const missing = requiredChecks.filter(check => !contexts.includes(check))

    if (missing.length > 0) gaps.push(`does not require ${missing.join(', ')}`)
    if (checks.length > 0 && !checks.some(check => check.strict_required_status_checks_policy)) {
      gaps.push('does not require branches to be up to date')
    }
  }

  return gaps
}

/** GitHub refuses rulesets (for example a private repository on a plan without them). */
const refused = (error: FactoryError | ProviderError) =>
  Predicate.isTagged(error, 'ProviderError') && 'status' in error && error.status === 403

const protectionSteps = (requiredChecks: ReadonlyArray<string> | undefined) =>
  `require a pull request before merging (0 approvals)${requiredChecks === undefined ? '' : `, status checks ${requiredChecks.join(', ')} (up to date)`}, block force pushes and deletion`

/**
 * A ruleset `main` on the default branch. Where GitHub refuses rulesets it leaves a `manual:`
 * line instead of failing the step.
 */
const ensureRuleset = (context: FactoryContext) =>
  Effect.gen(function* () {
    const repository = context.checkout.repository
    const requiredChecks = context.repoConfig.factory.github.requiredChecks
    const body = rulesetBody(requiredChecks)
    const description = `GitHub ruleset ${rulesetName} on the default branch`
    const existing = (yield* listRulesets(repository)).find(ruleset => ruleset.name === rulesetName)

    if (existing === undefined) {
      yield* mutate(
        context,
        `create ${description}: ${protectionSteps(requiredChecks)}`,
        createRuleset(repository, body)
      )
    } else {
      const gaps = rulesetGaps(yield* getRuleset(repository, existing.id), requiredChecks)

      if (gaps.length === 0) yield* matches(context, description)
      else {
        const decision = yield* decide(context, 'setting', `${description} (${gaps.join('; ')})`)

        if (decision === 'overwrite') {
          yield* mutate(
            context,
            `replace ${description}: ${protectionSteps(requiredChecks)}`,
            updateRuleset(repository, existing.id, body)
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
 * (the read-only 1Password service account, Cloudflare's token and account), and a ruleset that
 * protects `main`. The workflow files are the repository's own; this never touches them.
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
        const environmentExists = yield* ensureEnvironment(context)

        yield* ensureSecrets(
          context,
          [
            { name: 'OP_SERVICE_ACCOUNT_TOKEN', value: platform.deploy.opServiceAccountToken },
            { name: 'CLOUDFLARE_API_TOKEN', value: platform.deploy.cloudflareApiToken },
            { name: 'CLOUDFLARE_ACCOUNT_ID', value: Redacted.make(cloudflare.accountId) }
          ],
          environmentExists
        )
      })
    )

    // Protecting `main` does not depend on the environment, so it runs even when that failed.
    yield* ensureRuleset(context)

    if (Result.isFailure(deployment)) return yield* deployment.failure
  })
