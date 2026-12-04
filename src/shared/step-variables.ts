import { defaultDatabaseUrlKeys, sandboxProfileKeys } from './sandbox-profile.ts'

/**
 * The variables `provision factory` steps write (to Vercel, a Cloudflare app's 1Password items, or
 * its GitHub environment), owned here rather than in `src/factory` so the repository
 * configuration can refuse a `provision.factory.sharedEnv` name a step already writes. A step that
 * writes a new variable adds it here.
 */

/** `vercel`: destructive E2E reset consent, present only in the custom `test` environment. */
export const resetConsentKey = 'ALLOW_E2E_DATABASE_RESET'

/** `neon`, Cloudflare apps: `baseline`'s direct URL in the development item. */
export const baselineDatabaseUrlKey = 'BASELINE_DATABASE_URL'

/** `ai-gateway`. */
export const aiGatewayVariableKey = 'AI_GATEWAY_API_KEY'

/** `r2`. */
export const r2VariableKeys = [
  'R2_API_URL',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME'
] as const

/** `upstash`. */
export const qstashVariableKeys = [
  'QSTASH_URL',
  'QSTASH_TOKEN',
  'QSTASH_CURRENT_SIGNING_KEY',
  'QSTASH_NEXT_SIGNING_KEY'
] as const

/** `resend`. */
export const resendVariableKey = 'RESEND_API_KEY'

/** `reports`. */
export const reportVariableKeys = ['REPORT_RECEIVER_URL', 'REPORT_RECEIVER_TOKEN'] as const

/** `secrets`: the sender address, when one is known. */
export const senderVariableKey = 'AUTH_EMAIL_FROM'

/** `github` (Cloudflare apps): the deploy secrets of the repository's `production` environment. */
export const deploySecretKeys = [
  'OP_SERVICE_ACCOUNT_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID'
] as const

/**
 * Database variables, owned by the `neon` step: the URLs it writes (`DATABASE_URL(_UNPOOLED)`, a
 * Cloudflare app's `BASELINE_DATABASE_URL`), its sandbox profile (`SANDBOX_DB_*`), and the others
 * Neon's Vercel integration may leave (`PG*`, `POSTGRES_*`), which it removes.
 */
export const databaseVariable =
  /^((BASELINE_)?DATABASE_URL(_UNPOOLED)?|PG[A-Z_]*|POSTGRES_[A-Z_]*|SANDBOX_DB_[A-Z_]*)$/

/** Every fixed name a step writes (`neon` also owns {@link databaseVariable}). */
export const stepVariableKeys: ReadonlyArray<string> = [
  resetConsentKey,
  ...sandboxProfileKeys,
  ...defaultDatabaseUrlKeys,
  baselineDatabaseUrlKey,
  aiGatewayVariableKey,
  ...r2VariableKeys,
  ...qstashVariableKeys,
  resendVariableKey,
  ...reportVariableKeys,
  senderVariableKey,
  ...deploySecretKeys
]

/** Whether a factory step writes (or, for database variables, may remove) this variable. */
export const isStepVariable = (name: string) =>
  stepVariableKeys.includes(name) || databaseVariable.test(name)
