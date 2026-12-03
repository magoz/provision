import { Effect, Option, Redacted, Schema } from 'effect'
import { capture, type ProcessError } from '../shared/process.ts'
import { ProviderError, providerErrorMessage } from './http.ts'

/**
 * GitHub REST calls through the operator's authenticated `gh` CLI (`gh api`). Request bodies and
 * secret values go through stdin, never argv; responses are never printed. GitHub never returns a
 * secret's value, only its name.
 */

const notStarted = (error: ProcessError) =>
  new ProviderError({
    message:
      error.failure.kind === 'not-found'
        ? 'GitHub CLI (gh) is not installed'
        : 'GitHub CLI (gh) could not be started'
  })

/** `gh`'s own message, cleaned like a provider's (an echoed credential never reaches output). */
const ghMessage = (stdout: string, stderr: string) => {
  const body = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(stdout)
  const fromBody = Option.flatMap(body, providerErrorMessage)
  const line = stderr
    .split('\n')
    .map(candidate => candidate.trim())
    .find(candidate => candidate !== '')

  return Option.isSome(fromBody)
    ? Option.some(fromBody.value)
    : line === undefined
      ? Option.none<string>()
      : providerErrorMessage({ message: line })
}

const ghApi = (
  label: string,
  path: string,
  options: { readonly method?: 'GET' | 'POST' | 'PUT'; readonly body?: unknown } = {}
) =>
  Effect.gen(function* () {
    const args = [
      'api',
      path,
      '--method',
      options.method ?? 'GET',
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      'X-GitHub-Api-Version: 2022-11-28'
    ]

    if (options.body !== undefined) args.push('--input', '-')

    const result = yield* capture(
      'gh',
      args,
      options.body === undefined ? {} : { input: JSON.stringify(options.body) }
    ).pipe(Effect.mapError(notStarted))

    if (result.exitCode !== 0) {
      const status = /\(HTTP (\d{3})\)/.exec(result.stderr)?.[1]

      if (status === '404') return Option.none<unknown>()

      // These requests carry no secret (environments, branch policies, rulesets), so GitHub's own
      // message is shown, cleaned; `gh secret set` never goes through here.
      const detail = ghMessage(result.stdout, result.stderr)

      return yield* new ProviderError({
        message:
          `${label} failed (${status === undefined ? `gh exit ${result.exitCode}` : status})` +
          Option.match(detail, { onNone: () => '', onSome: message => `: ${message}` }) +
          (status === undefined ? '; check `gh auth status`' : ''),
        ...(status === undefined ? {} : { status: Number(status) })
      })
    }

    if (result.stdout.trim() === '') return Option.some<unknown>(undefined)

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
      result.stdout
    ).pipe(
      Effect.map(Option.some),
      Effect.mapError(
        () => new ProviderError({ message: `${label}: GitHub returned invalid JSON` })
      )
    )
  })

const decode =
  <S extends Schema.Constraint>(label: string, schema: S) =>
  (value: unknown) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError(
        () => new ProviderError({ message: `${label}: unexpected GitHub response shape` })
      )
    )

const required = (label: string) => (value: Option.Option<unknown>) =>
  Option.match(value, {
    onNone: () => Effect.fail(new ProviderError({ message: `${label} failed (404)` })),
    onSome: Effect.succeed
  })

const repoPath = (repository: string) => `repos/${repository}`

// ---------------------------------------------------------------------------
// environments
// ---------------------------------------------------------------------------

const Environment = Schema.Struct({
  /**
   * Whether admins may deploy past the environment's protection, the main-only branch policy
   * included. Kept as it is: provision never changes it.
   */
  can_admins_bypass: Schema.optional(Schema.Boolean),
  protection_rules: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  deployment_branch_policy: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        protected_branches: Schema.Boolean,
        custom_branch_policies: Schema.Boolean
      })
    )
  )
})

export type GitHubEnvironment = typeof Environment.Type

/** The protection rules an environment update can send back as they are. */
const ProtectionRule = Schema.Union([
  // Every setting must be there to be sent back: a rule without its reviewers is not reconstructed
  // as an empty one.
  Schema.Struct({
    type: Schema.Literal('required_reviewers'),
    prevent_self_review: Schema.Boolean,
    reviewers: Schema.NonEmptyArray(
      Schema.Struct({
        type: Schema.Literals(['User', 'Team']),
        reviewer: Schema.Struct({ id: Schema.Number })
      })
    )
  }),
  Schema.Struct({ type: Schema.Literal('wait_timer'), wait_timer: Schema.Number }),
  Schema.Struct({ type: Schema.Literal('branch_policy') })
])

/** What an environment update sends: the branch policy, plus the protection it keeps. */
export interface EnvironmentUpdate {
  readonly wait_timer?: number
  readonly prevent_self_review?: boolean
  readonly reviewers?: ReadonlyArray<{ readonly type: 'User' | 'Team'; readonly id: number }>
  readonly can_admins_bypass?: boolean
  readonly deployment_branch_policy: {
    readonly protected_branches: false
    readonly custom_branch_policies: true
  }
}

export const mainOnlyPolicy = { protected_branches: false, custom_branch_policies: true } as const

/**
 * The update that makes an environment deployable only from selected branches while keeping its
 * protection exactly: required reviewers (with self-review prevention), wait timer, and whether
 * admins may bypass. `undefined` whenever that cannot be reconstructed exactly (no rule list or
 * admin-bypass setting, a rule without its settings, a custom deployment protection rule, an
 * unknown shape): updating it automatically could lose protection, so it is never synthesized.
 */
export const environmentUpdate = (
  environment: GitHubEnvironment
): EnvironmentUpdate | undefined => {
  const rules = environment.protection_rules
  const bypass = environment.can_admins_bypass

  if (rules === undefined || rules === null || bypass === undefined) return undefined

  let update: EnvironmentUpdate = {
    deployment_branch_policy: mainOnlyPolicy,
    can_admins_bypass: bypass
  }

  for (const raw of rules) {
    const rule = Schema.decodeUnknownOption(ProtectionRule)(raw)

    if (Option.isNone(rule)) return undefined

    if (rule.value.type === 'required_reviewers') {
      update = {
        ...update,
        reviewers: rule.value.reviewers.map(entry => ({
          type: entry.type,
          id: entry.reviewer.id
        })),
        prevent_self_review: rule.value.prevent_self_review
      }
    } else if (rule.value.type === 'wait_timer') {
      update = { ...update, wait_timer: rule.value.wait_timer }
    }
  }

  return update
}

export const getEnvironment = (repository: string, name: string) =>
  ghApi(
    'GitHub environment lookup',
    `${repoPath(repository)}/environments/${encodeURIComponent(name)}`
  ).pipe(
    Effect.flatMap(found =>
      Option.match(found, {
        onNone: () => Effect.succeed(Option.none<GitHubEnvironment>()),
        onSome: value =>
          decode('GitHub environment lookup', Environment)(value).pipe(Effect.map(Option.some))
      })
    )
  )

/**
 * Creates the environment, or updates an existing one, with `update` (see
 * {@link environmentUpdate}; a new environment gets only the branch policy).
 */
export const putEnvironment = (repository: string, name: string, update: EnvironmentUpdate) =>
  ghApi(
    'GitHub environment update',
    `${repoPath(repository)}/environments/${encodeURIComponent(name)}`,
    { method: 'PUT', body: update }
  ).pipe(Effect.flatMap(required('GitHub environment update')), Effect.asVoid)

const Repository = Schema.Struct({ default_branch: Schema.String })

export const getDefaultBranch = (repository: string) =>
  ghApi('GitHub repository lookup', repoPath(repository)).pipe(
    Effect.flatMap(required('GitHub repository lookup')),
    Effect.flatMap(decode('GitHub repository lookup', Repository)),
    Effect.map(found => found.default_branch)
  )

const BranchPolicies = Schema.Struct({
  branch_policies: Schema.Array(
    Schema.Struct({ name: Schema.String, type: Schema.optional(Schema.String) })
  )
})

export const listBranchPolicies = (repository: string, environment: string) =>
  ghApi(
    'GitHub deployment branch policy listing',
    `${repoPath(repository)}/environments/${encodeURIComponent(environment)}/deployment-branch-policies?per_page=100`
  ).pipe(
    Effect.flatMap(found =>
      Option.match(found, {
        onNone: () => Effect.succeed([]),
        onSome: value =>
          decode(
            'GitHub deployment branch policy listing',
            BranchPolicies
          )(value).pipe(Effect.map(response => response.branch_policies))
      })
    )
  )

/** Allows `branch`; one that already exists (a race with another change) counts as done. */
export const createBranchPolicy = (repository: string, environment: string, branch: string) =>
  ghApi(
    'GitHub deployment branch policy creation',
    `${repoPath(repository)}/environments/${encodeURIComponent(environment)}/deployment-branch-policies`,
    { method: 'POST', body: { name: branch, type: 'branch' } }
  ).pipe(
    Effect.flatMap(required('GitHub deployment branch policy creation')),
    Effect.asVoid,
    Effect.catchIf(
      error =>
        error.status === 409 || (error.status === 422 && /already exist/i.test(error.message)),
      () => Effect.void
    )
  )

const Secrets = Schema.Struct({ secrets: Schema.Array(Schema.Struct({ name: Schema.String })) })

/** The names of an environment's secrets (GitHub never returns their values). */
export const listEnvironmentSecrets = (repository: string, environment: string) =>
  ghApi(
    'GitHub environment secret listing',
    `${repoPath(repository)}/environments/${encodeURIComponent(environment)}/secrets?per_page=100`
  ).pipe(
    Effect.flatMap(found =>
      Option.match(found, {
        onNone: () => Effect.succeed([]),
        onSome: value =>
          decode(
            'GitHub environment secret listing',
            Secrets
          )(value).pipe(Effect.map(response => response.secrets.map(secret => secret.name)))
      })
    )
  )

/** `gh secret set` encrypts the value and reads it from stdin: it never reaches argv. */
export const setEnvironmentSecret = (
  repository: string,
  environment: string,
  name: string,
  value: Redacted.Redacted<string>
) =>
  Effect.gen(function* () {
    const result = yield* capture(
      'gh',
      ['secret', 'set', name, '--env', environment, '--repo', repository],
      { input: Redacted.value(value) }
    ).pipe(Effect.mapError(notStarted))

    // gh's output is never repeated: it read the value from stdin.
    if (result.exitCode !== 0) {
      return yield* new ProviderError({
        message: `setting GitHub secret ${name} failed (gh exit ${result.exitCode}; gh's output is not shown because it may echo the value); check \`gh auth status\` and that you have admin access to ${repository}`
      })
    }
  })

// ---------------------------------------------------------------------------
// rulesets
// ---------------------------------------------------------------------------

const RulesetSummary = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  target: Schema.optional(Schema.NullOr(Schema.String)),
  source_type: Schema.optional(Schema.String)
})

const keepRest = [Schema.Record(Schema.String, Schema.Unknown)] as const

/** One rule; `parameters` and anything else are kept as they are. */
const RulesetRule = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, parameters: Schema.optionalKey(Schema.Unknown) }),
  keepRest
)

export type RulesetRule = typeof RulesetRule.Type

/** A ruleset as GitHub returns it, decoded as far as checking and rebuilding it needs. */
export const Ruleset = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  target: Schema.optional(Schema.NullOr(Schema.String)),
  enforcement: Schema.String,
  bypass_actors: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  conditions: Schema.optional(
    Schema.NullOr(
      Schema.StructWithRest(
        Schema.Struct({
          ref_name: Schema.optionalKey(
            Schema.StructWithRest(
              Schema.Struct({
                include: Schema.optionalKey(Schema.Array(Schema.String)),
                exclude: Schema.optionalKey(Schema.Array(Schema.String))
              }),
              keepRest
            )
          )
        }),
        keepRest
      )
    )
  ),
  rules: Schema.optional(Schema.NullOr(Schema.Array(RulesetRule)))
})

export type Ruleset = typeof Ruleset.Type

/** The repository's own rulesets (not those it inherits from an organization). */
export const listRulesets = (repository: string) =>
  ghApi(
    'GitHub ruleset listing',
    `${repoPath(repository)}/rulesets?includes_parents=false&per_page=100`
  ).pipe(
    Effect.flatMap(required('GitHub ruleset listing')),
    Effect.flatMap(decode('GitHub ruleset listing', Schema.Array(RulesetSummary))),
    Effect.map(rulesets => rulesets.filter(ruleset => ruleset.source_type !== 'Organization'))
  )

export const getRuleset = (repository: string, id: number) =>
  ghApi('GitHub ruleset lookup', `${repoPath(repository)}/rulesets/${id}`).pipe(
    Effect.flatMap(required('GitHub ruleset lookup')),
    Effect.flatMap(decode('GitHub ruleset lookup', Ruleset))
  )

export const createRuleset = (repository: string, body: unknown) =>
  ghApi('GitHub ruleset creation', `${repoPath(repository)}/rulesets`, {
    method: 'POST',
    body
  }).pipe(Effect.flatMap(required('GitHub ruleset creation')), Effect.asVoid)

export const updateRuleset = (repository: string, id: number, body: unknown) =>
  ghApi('GitHub ruleset update', `${repoPath(repository)}/rulesets/${id}`, {
    method: 'PUT',
    body
  }).pipe(Effect.flatMap(required('GitHub ruleset update')), Effect.asVoid)
