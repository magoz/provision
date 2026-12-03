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

/** Creates the environment, or limits an existing one, to custom deployment branch policies. */
export const putEnvironment = (repository: string, name: string) =>
  ghApi(
    'GitHub environment update',
    `${repoPath(repository)}/environments/${encodeURIComponent(name)}`,
    {
      method: 'PUT',
      body: {
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true }
      }
    }
  ).pipe(Effect.flatMap(required('GitHub environment update')), Effect.asVoid)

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

export const createBranchPolicy = (repository: string, environment: string, branch: string) =>
  ghApi(
    'GitHub deployment branch policy creation',
    `${repoPath(repository)}/environments/${encodeURIComponent(environment)}/deployment-branch-policies`,
    { method: 'POST', body: { name: branch, type: 'branch' } }
  ).pipe(Effect.flatMap(required('GitHub deployment branch policy creation')), Effect.asVoid)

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

    if (result.exitCode !== 0) {
      const detail = ghMessage('', result.stderr)

      return yield* new ProviderError({
        message:
          `setting GitHub secret ${name} failed (gh exit ${result.exitCode})` +
          Option.match(detail, { onNone: () => '', onSome: message => `: ${message}` })
      })
    }
  })

// ---------------------------------------------------------------------------
// rulesets
// ---------------------------------------------------------------------------

const RulesetSummary = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  source_type: Schema.optional(Schema.String)
})

export const Ruleset = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  target: Schema.optional(Schema.NullOr(Schema.String)),
  enforcement: Schema.String,
  bypass_actors: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  conditions: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        ref_name: Schema.optional(
          Schema.Struct({
            include: Schema.optional(Schema.Array(Schema.String)),
            exclude: Schema.optional(Schema.Array(Schema.String))
          })
        )
      })
    )
  ),
  rules: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({ type: Schema.String, parameters: Schema.optional(Schema.Unknown) })
      )
    )
  )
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
