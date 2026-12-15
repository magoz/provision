import { Data, Effect, Option, Redacted, Schema } from 'effect'
import { capture } from '../shared/process.ts'
import { validReferencePart } from '../shared/repo-config.ts'
import { readServiceAccountToken } from '../shared/service-account.ts'
import { opEnvironment, type OpAuthSource } from './op-credential.ts'
import type { FactoryEntry } from './registry.ts'

export class CredentialsError extends Data.TaggedError('CredentialsError')<{
  readonly message: string
  /** The item does not exist in the vault (as opposed to any other read failure). */
  readonly notFound?: boolean
}> {}

const OpField = Schema.Struct({
  label: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String),
  section: Schema.optional(Schema.Struct({ label: Schema.optional(Schema.String) }))
})

const OpItem = Schema.fromJsonString(
  Schema.Struct({ fields: Schema.optional(Schema.Array(OpField)) })
)

/**
 * The first `[ERROR]` line of `op`'s stderr, without its timestamp. `op` error messages name
 * items, vaults, and permissions, never secret values.
 */
export const opErrorMessage = (stderr: string) => {
  const line = stderr
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map(candidate => candidate.trim())
    .find(candidate => candidate.length > 0)

  return line === undefined
    ? undefined
    : line.replace(/^\[ERROR\]\s*\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\s*/, '').slice(0, 300)
}

/**
 * The `op` errors provision recognises. `op`'s output is never shown, not even in part (it may
 * echo values of the item it was given or read): a recognised error is described with fixed text
 * written here, anything else with a fixed generic diagnosis.
 */
export type OpErrorKind =
  | 'permission-denied'
  | 'update-failed'
  | 'item-not-found'
  | 'vault-not-visible'
  | 'not-signed-in'
  | 'unrecognised'

/** `op`'s prefix on each error line: `[ERROR] YYYY/MM/DD HH:MM:SS `. */
const opErrorPrefix = /^\[ERROR\]\s*\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\s*/

/** Recognised messages, matched against each line once its prefix is stripped. */
const opErrorPatterns: ReadonlyArray<readonly [OpErrorKind, RegExp]> = [
  ['permission-denied', /^\(101\) You do not have permission to perform this action\.?$/],
  ['update-failed', /^Couldn't update the item\.?$/],
  ['item-not-found', /^"[^"]*" isn't an item in the "[^"]*" vault\./],
  ['vault-not-visible', /^"[^"]*" isn't a vault in this account\./],
  [
    'not-signed-in',
    /^(You are not currently signed in\b|.*\bsession (has )?expired\b|.*\b(invalid|expired) (service account )?token\b|No accounts configured\b)/i
  ]
]

/** Which recognised `op` error `stderr` reports, if any. */
export const classifyOpError = (stderr: string): OpErrorKind => {
  const lines = stderr
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map(line => line.trim().replace(opErrorPrefix, '').trim())
    .filter(line => line !== '')

  for (const [kind, pattern] of opErrorPatterns) {
    if (lines.some(line => pattern.test(line))) return kind
  }

  return 'unrecognised'
}

/** Fixed text for an `op` error; never any of `op`'s own output. */
export const describeOpError = (kind: OpErrorKind) => {
  switch (kind) {
    case 'permission-denied':
      return 'op: permission denied'
    case 'update-failed':
      return 'op could not update the item'
    case 'item-not-found':
      return 'op: no such item in the vault'
    case 'vault-not-visible':
      return 'op: the vault does not exist or is not visible to this credential'
    case 'not-signed-in':
      return 'op: not signed in, or its session or token is invalid or expired'
    case 'unrecognised':
      return "op's message is not shown, since it may echo values"
  }
}

/**
 * One non-empty item field. 1Password matches labels and section names case-insensitively, so
 * both are lower case here.
 */
export interface ItemField {
  /** `undefined` for a field outside any named section. */
  readonly section: string | undefined
  readonly label: string
  readonly value: Redacted.Redacted<string>
}

/** An item's non-empty fields in item order; values stay redacted. */
export type ItemFields = ReadonlyArray<ItemField>

/**
 * Reads one factory item as `op` JSON (values revealed; never printed). A failing `op` call
 * reports its exit code and fixed text for a recognised error (see {@link classifyOpError}).
 */
export const readItemJson = (entry: FactoryEntry, auth: OpAuthSource) =>
  Effect.gen(function* () {
    const args = ['item', 'get', entry.item, '--vault', entry.vault, '--format', 'json', '--reveal']

    if (entry.account !== undefined) args.push('--account', entry.account)

    const result = yield* capture(
      'op',
      args,
      Option.match(opEnvironment(auth), { onNone: () => ({}), onSome: env => ({ env }) })
    ).pipe(
      Effect.mapError(
        () => new CredentialsError({ message: '1Password CLI (op) could not be started' })
      )
    )

    if (result.exitCode !== 0) {
      const kind = classifyOpError(result.stderr)

      if (kind === 'item-not-found') {
        return yield* new CredentialsError({
          message: `item ${entry.item} does not exist in vault ${entry.vault}`,
          notFound: true
        })
      }

      return yield* new CredentialsError({
        message:
          `cannot read 1Password item ${entry.item} in vault ${entry.vault} (op exit ${result.exitCode}; ${describeOpError(kind)}); ` +
          (auth.kind === 'session'
            ? 'sign in with `eval "$(op signin)"` or store a service-account token with `provision config op-token set`'
            : 'check that the service account has read access to this vault')
      })
    }

    return result.stdout
  })

/** Reads one factory item's non-empty fields; values stay redacted. */
export const readItemFields = (entry: FactoryEntry, auth: OpAuthSource) =>
  Effect.flatMap(readItemJson(entry, auth), parseItemFields)

/** Non-empty fields of an `op item get --format json` result. */
export const parseItemFields = (json: string) =>
  Effect.gen(function* () {
    const item = yield* Schema.decodeUnknownEffect(OpItem)(json).pipe(
      Effect.mapError(
        () => new CredentialsError({ message: '1Password returned an unexpected item shape' })
      )
    )

    const fields: Array<ItemField> = []

    for (const field of item.fields ?? []) {
      const label = field.label?.trim()
      const value = field.value?.trim()

      if (label === undefined || label === '' || value === undefined || value === '') continue
      const section = field.section?.label?.trim()

      fields.push({
        section: section === undefined || section === '' ? undefined : section.toLowerCase(),
        label: label.toLowerCase(),
        value: Redacted.make(value)
      })
    }

    return fields satisfies ItemFields
  })

/** Credentials of one factory. A section is present only when all of its fields are. */
export interface FactoryCredentials {
  readonly githubOwner: string
  readonly vercel: { readonly teamId: string }
  readonly neon: { readonly apiKey: Redacted.Redacted<string>; readonly orgId: string } | undefined
  readonly cloudflare:
    | { readonly apiToken: Redacted.Redacted<string>; readonly accountId: string }
    | undefined
  readonly upstash:
    | {
        readonly email: string
        readonly apiKey: Redacted.Redacted<string>
      }
    | undefined
  readonly resend:
    | {
        readonly apiKey: Redacted.Redacted<string>
        /** Optional default sender domain for `AUTH_EMAIL_FROM` (`noreply@<domain>`). */
        readonly sendingDomain: SendingDomain | undefined
      }
    | undefined
  readonly reportReceiver:
    | { readonly url: string; readonly factoryKey: Redacted.Redacted<string> }
    | undefined
  /**
   * What Cloudflare apps deploy with (GitHub Actions running Alchemy): the read-only service
   * account Alchemy reads production values with, the Cloudflare token it deploys with (the account
   * is `cloudflare.account_id`), and the vaults of the per-project development and production
   * items. Required for Cloudflare apps; no defaults.
   */
  readonly deploy:
    | {
        readonly opServiceAccountToken: Redacted.Redacted<string>
        readonly cloudflareApiToken: Redacted.Redacted<string>
        readonly devVault: string
        readonly prodVault: string
        /**
         * Optional `infra_cloudflare_api_token`: the Cloudflare token the `cloudflare-infra` step
         * gives an app's infrastructure command, one that may manage the account's API tokens.
         * Never the deploy token above, which goes to every app's CI.
         */
        readonly infraCloudflareApiToken: Redacted.Redacted<string> | undefined
      }
    | undefined
  /**
   * Fields outside the provider sections ({@link credentialSections}): where the `shared` step
   * looks up the variables a repository declares ({@link findSharedValue}).
   */
  readonly customFields: ItemFields
}

interface SectionSpec {
  readonly section: string
  /** A section counts only when every one of these is filled. */
  readonly required: ReadonlyArray<string>
  /** Fields only some runs need; they never make a section partial. */
  readonly optional: ReadonlyArray<string>
}

export const credentialSections: ReadonlyArray<SectionSpec> = [
  { section: 'github', required: ['owner'], optional: [] },
  { section: 'vercel', required: ['team_id'], optional: [] },
  { section: 'neon', required: ['api_key', 'org_id'], optional: [] },
  { section: 'cloudflare', required: ['api_token', 'account_id'], optional: [] },
  { section: 'upstash', required: ['email', 'api_key'], optional: [] },
  { section: 'resend', required: ['api_key'], optional: ['sending_domain'] },
  { section: 'report_receiver', required: ['url', 'factory_key'], optional: [] },
  {
    section: 'deploy',
    required: ['op_service_account_token', 'cloudflare_api_token', 'dev_vault', 'prod_vault'],
    // The `cloudflare-infra` step's token.
    optional: ['infra_cloudflare_api_token']
  }
]

const providerSections: ReadonlySet<string> = new Set(credentialSections.map(spec => spec.section))

/** Provider fields keyed `section.label`; a later duplicate wins. */
const providerFields = (fields: ItemFields) => {
  const keyed = new Map<string, Redacted.Redacted<string>>()

  for (const field of fields) {
    if (field.section !== undefined && providerSections.has(field.section)) {
      keyed.set(`${field.section}.${field.label}`, field.value)
    }
  }

  return keyed
}

/**
 * Which sections are complete, partial, or absent, and which optional fields are empty: reported by
 * `provision config verify`.
 */
export const describeSections = (fields: ItemFields) => {
  const keyed = providerFields(fields)

  return credentialSections.map(spec => {
    const present = spec.required.filter(name => keyed.has(`${spec.section}.${name}`))

    return {
      section: spec.section,
      status:
        present.length === spec.required.length
          ? ('complete' as const)
          : present.length === 0
            ? ('absent' as const)
            : ('partial' as const),
      missing: spec.required.filter(name => !present.includes(name)),
      missingOptional: spec.optional.filter(name => !keyed.has(`${spec.section}.${name}`))
    }
  })
}

/** Where a declared shared variable's value is in the factory item ({@link findSharedValue}). */
export type SharedValue =
  | { readonly kind: 'found'; readonly name: string; readonly value: Redacted.Redacted<string> }
  /** Two or more fields carry the label: the sections they are in, without values. */
  | { readonly kind: 'ambiguous'; readonly name: string; readonly sections: ReadonlyArray<string> }
  | { readonly kind: 'missing'; readonly name: string }

/** How a section is named in messages; fields outside any named section have none. */
const sectionName = (section: string | undefined) => section ?? '(no section)'

/**
 * The value of variable `name`: the one custom field labelled with it, compared case-insensitively
 * (labels are lower case), in whichever section. Provider sections are never in `customFields`, so
 * a provider credential cannot become a project's variable.
 */
export const findSharedValue = (customFields: ItemFields, name: string): SharedValue => {
  const label = name.toLowerCase()
  const matches = customFields.filter(field => field.label === label)
  const [match] = matches

  if (match === undefined) return { kind: 'missing', name }

  if (matches.length > 1) {
    return {
      kind: 'ambiguous',
      name,
      sections: [...new Set(matches.map(field => sectionName(field.section)))]
    }
  }

  return { kind: 'found', name, value: match.value }
}

/**
 * `resend.sending_domain`: a bare domain, or something else (an address, a whole sender), which
 * fails only where it is used (composing `AUTH_EMAIL_FROM`) and which `config verify` reports.
 */
export type SendingDomain =
  | { readonly kind: 'domain'; readonly domain: string }
  | { readonly kind: 'invalid' }

export const sendingDomainProblem =
  'resend.sending_domain must be a bare domain such as mail.example.com, not an address or a sender name (AUTH_EMAIL_FROM is composed from it as noreply@<domain>)'

export const infraTokenProblem =
  "deploy.infra_cloudflare_api_token is the same token as deploy.cloudflare_api_token, which every app's CI holds; give the cloudflare-infra step a token of its own (the step refuses this one)"

/** Problems in a decoded item that only matter where the value is used (names, never values). */
export const credentialWarnings = (credentials: FactoryCredentials) => {
  const deploy = credentials.deploy
  const infraToken = deploy?.infraCloudflareApiToken

  return [
    ...(credentials.resend?.sendingDomain?.kind === 'invalid' ? [sendingDomainProblem] : []),
    ...(deploy !== undefined &&
    infraToken !== undefined &&
    Redacted.value(infraToken) === Redacted.value(deploy.cloudflareApiToken)
      ? [infraTokenProblem]
      : [])
  ]
}

/** A lower-case host name such as `mail.example.com`. */
const sendingDomainPattern = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export const decodeCredentials = (fields: ItemFields) =>
  Effect.gen(function* () {
    const partial = describeSections(fields).filter(entry => entry.status === 'partial')

    if (partial.length > 0) {
      return yield* new CredentialsError({
        message: `incomplete factory item sections: ${partial
          .map(entry => `${entry.section} (missing ${entry.missing.join(', ')})`)
          .join('; ')}`
      })
    }

    const keyed = providerFields(fields)
    const field = (key: string) => keyed.get(key)
    const text = (key: string) => {
      const value = field(key)

      return value === undefined ? undefined : Redacted.value(value)
    }

    const githubOwner = text('github.owner')
    const teamId = text('vercel.team_id')

    if (githubOwner === undefined || teamId === undefined) {
      return yield* new CredentialsError({
        message: 'factory item needs github.owner and vercel.team_id'
      })
    }

    if (!/^team_[A-Za-z0-9]+$/.test(teamId)) {
      return yield* new CredentialsError({
        message: 'vercel.team_id must be an immutable team_* identifier'
      })
    }

    const neonKey = field('neon.api_key')
    const neonOrg = text('neon.org_id')
    const cloudflareToken = field('cloudflare.api_token')
    const cloudflareAccount = text('cloudflare.account_id')
    const upstashEmail = text('upstash.email')
    const upstashKey = field('upstash.api_key')
    const resendKey = field('resend.api_key')
    const sendingDomain = text('resend.sending_domain')?.toLowerCase()
    const receiverUrl = text('report_receiver.url')
    const receiverKey = field('report_receiver.factory_key')
    const deployOpToken = text('deploy.op_service_account_token')
    const deployCloudflareToken = field('deploy.cloudflare_api_token')
    const devVault = text('deploy.dev_vault')
    const prodVault = text('deploy.prod_vault')
    const infraCloudflareToken = field('deploy.infra_cloudflare_api_token')
    // A bare domain: `AUTH_EMAIL_FROM` becomes `"<sender> <noreply@<domain>>"`, so an address or a
    // whole sender here would compose into nonsense (and fail Resend's domain check confusingly).
    const sending: SendingDomain | undefined =
      sendingDomain === undefined
        ? undefined
        : sendingDomainPattern.test(sendingDomain)
          ? { kind: 'domain', domain: sendingDomain }
          : { kind: 'invalid' }

    const deployToken =
      deployOpToken === undefined ? undefined : readServiceAccountToken(deployOpToken)

    if (deployToken !== undefined && Option.isNone(deployToken)) {
      return yield* new CredentialsError({
        message: 'deploy.op_service_account_token must be a 1Password service-account token (ops_…)'
      })
    }

    for (const [label, vault] of [
      ['deploy.dev_vault', devVault],
      ['deploy.prod_vault', prodVault]
    ] as const) {
      if (vault !== undefined && (vault.includes('/') || !validReferencePart(vault))) {
        return yield* new CredentialsError({
          message: `${label} must be a 1Password vault name or ID`
        })
      }
    }

    return {
      githubOwner,
      vercel: { teamId },
      neon: neonKey && neonOrg ? { apiKey: neonKey, orgId: neonOrg } : undefined,
      cloudflare:
        cloudflareToken && cloudflareAccount
          ? { apiToken: cloudflareToken, accountId: cloudflareAccount }
          : undefined,
      upstash: upstashEmail && upstashKey ? { email: upstashEmail, apiKey: upstashKey } : undefined,
      resend: resendKey ? { apiKey: resendKey, sendingDomain: sending } : undefined,
      reportReceiver:
        receiverUrl && receiverKey ? { url: receiverUrl, factoryKey: receiverKey } : undefined,
      deploy:
        deployToken !== undefined && deployCloudflareToken && devVault && prodVault
          ? {
              opServiceAccountToken: deployToken.value,
              cloudflareApiToken: deployCloudflareToken,
              devVault,
              prodVault,
              infraCloudflareApiToken: infraCloudflareToken
            }
          : undefined,
      customFields: fields.filter(
        entry => entry.section === undefined || !providerSections.has(entry.section)
      )
    } satisfies FactoryCredentials
  })
