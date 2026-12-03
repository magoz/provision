import { Effect, Option, Redacted } from 'effect'
import { capture } from './process.ts'

/**
 * 1Password service-account tokens and their storage with `systemd-creds --user` (encrypted with
 * the user's credential key, TPM2-bound where available). Used by the factory's passphrase-sealed
 * tokens and by the machine-wide development token.
 */

export const serviceAccountTokenVariable = 'OP_SERVICE_ACCOUNT_TOKEN'

/** Service-account tokens are `ops_` followed by an encoded payload. */
export const readServiceAccountToken = (value: string) => {
  const token = value.trim()

  return /^ops_[A-Za-z0-9_-]{20,}={0,2}$/.test(token)
    ? Option.some(Redacted.make(token))
    : Option.none<Redacted.Redacted<string>>()
}

/** The token in `OP_SERVICE_ACCOUNT_TOKEN`, when one is set. */
export const environmentToken = (
  env: Readonly<Record<string, string | undefined>> = process.env
) => {
  const value = (env[serviceAccountTokenVariable] ?? '').trim()

  return value === '' ? Option.none<Redacted.Redacted<string>>() : Option.some(Redacted.make(value))
}

/**
 * What a `systemd-creds` call did: `ok`, `exit` (it ran and failed), `not-installed` (no
 * executable), or `broken` (it could not be run, or its output could not be read).
 */
export type CredsOutcome =
  | { readonly kind: 'ok'; readonly stdout: string }
  | { readonly kind: 'exit'; readonly exitCode: number }
  | { readonly kind: 'not-installed' }
  | { readonly kind: 'broken' }

const run = (args: ReadonlyArray<string>, input?: string) =>
  capture('systemd-creds', args, input === undefined ? {} : { input }).pipe(
    Effect.map((result): CredsOutcome =>
      result.exitCode === 0
        ? { kind: 'ok', stdout: result.stdout }
        : { kind: 'exit', exitCode: result.exitCode }
    ),
    Effect.catchTag('ProcessError', error =>
      Effect.succeed<CredsOutcome>(
        error.failure.kind === 'not-found' ? { kind: 'not-installed' } : { kind: 'broken' }
      )
    )
  )

/**
 * Whether per-user credentials (`systemd-creds --user`, systemd 256 and later) can be used:
 * `unavailable` when `systemd-creds` is not installed or rejects `--user` (older systemd), probed
 * with a harmless `--user --help`; `broken` when it could not be run at all.
 */
export const userCredentialsSupport = run(['--user', '--help']).pipe(
  Effect.map(outcome =>
    outcome.kind === 'ok'
      ? ('supported' as const)
      : outcome.kind === 'broken'
        ? ('broken' as const)
        : ('unavailable' as const)
  )
)

/** Encrypts `plaintext` (through stdin, never argv) into `file` under credential `name`. */
export const encryptCredential = (name: string, file: string, plaintext: string) =>
  run(['--user', 'encrypt', `--name=${name}`, '-', file], plaintext)

/** Decrypts `file` (credential `name`) to stdout. */
export const decryptCredential = (name: string, file: string) =>
  run(['--user', 'decrypt', `--name=${name}`, file, '-'])
