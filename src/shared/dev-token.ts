import { join } from 'node:path'
import { Context, Data, Effect, FileSystem, Layer, Option, Redacted, Result } from 'effect'
import { readPrivately, writePrivately } from './private-file.ts'
import {
  decryptCredential,
  encryptCredential,
  environmentToken,
  readServiceAccountToken
} from './service-account.ts'

/**
 * The machine-wide, read-only 1Password service-account token that gives every checkout its
 * development values (`provision.env`). Unlike factory tokens it is not sealed with the provision
 * passphrase: `provision env` must read it unattended (worktree tools, agents). It can only read
 * the development vault, whose values already live in plain `.env.local` files on this host.
 *
 * Stored under `${XDG_CONFIG_HOME:-~/.config}/provision/`, mode `0600`: encrypted with
 * `systemd-creds --user` where it is installed (`dev-service-account.cred`), otherwise a plain
 * file (`dev-service-account.token`, macOS).
 */
export class DevTokenLocation extends Context.Service<
  DevTokenLocation,
  { readonly directory: string }
>()('provision/DevTokenLocation') {}

export const DevTokenLocationLive = Layer.sync(DevTokenLocation, () => ({
  directory: join(
    process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? '', '.config'),
    'provision'
  )
}))

export class DevTokenError extends Data.TaggedError('DevTokenError')<{
  readonly message: string
}> {}

const credentialName = 'provision-dev-token'

const files = Effect.map(DevTokenLocation, ({ directory }) => ({
  directory,
  encrypted: join(directory, 'dev-service-account.cred'),
  plain: join(directory, 'dev-service-account.token')
}))

export type StoredDevToken =
  | { readonly kind: 'encrypted'; readonly file: string }
  | { readonly kind: 'plain'; readonly file: string }

const exists = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  )

/** Which stored token exists, without reading it. */
export const storedDevToken = Effect.gen(function* () {
  const { encrypted, plain } = yield* files

  if (yield* exists(encrypted))
    return Option.some<StoredDevToken>({ kind: 'encrypted', file: encrypted })
  if (yield* exists(plain)) return Option.some<StoredDevToken>({ kind: 'plain', file: plain })

  return Option.none<StoredDevToken>()
})

const removeIfPresent = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!(yield* exists(file))) return false

    yield* fs
      .remove(file)
      .pipe(Effect.mapError(() => new DevTokenError({ message: `cannot remove ${file}` })))

    return true
  })

/**
 * Stores the token (it reaches `systemd-creds` through stdin, never argv). When `systemd-creds`
 * is installed but fails, nothing is stored: a plain file is only the fallback for hosts without
 * it.
 */
export const storeDevToken = (token: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { directory, encrypted, plain } = yield* files

    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(() => new DevTokenError({ message: `cannot create ${directory}` })))

    const result = yield* encryptCredential(credentialName, encrypted, Redacted.value(token))

    if (result.kind === 'failed') {
      return yield* new DevTokenError({
        message: `systemd-creds could not encrypt the token (exit ${result.exitCode}); nothing stored`
      })
    }

    if (result.kind === 'ok') {
      yield* fs
        .chmod(encrypted, 0o600)
        .pipe(Effect.mapError(() => new DevTokenError({ message: `cannot protect ${encrypted}` })))
      yield* removeIfPresent(plain)

      return { kind: 'encrypted', file: encrypted } satisfies StoredDevToken
    }

    yield* writePrivately(plain, `${Redacted.value(token)}\n`).pipe(
      Effect.mapError(() => new DevTokenError({ message: `cannot write ${plain}` }))
    )
    yield* removeIfPresent(encrypted)

    return { kind: 'plain', file: plain } satisfies StoredDevToken
  })

/** Removes every stored form of the token; returns the files removed. */
export const removeDevToken = Effect.gen(function* () {
  const { encrypted, plain } = yield* files
  const removed: Array<string> = []

  for (const file of [encrypted, plain]) {
    if (yield* removeIfPresent(file)) removed.push(file)
  }

  return removed
})

const invalidStored = (file: string) =>
  new DevTokenError({
    message: `${file} does not hold a service-account token; run provision config dev-token set`
  })

/** Reads the stored token, if any. */
export const readStoredDevToken = Effect.gen(function* () {
  const stored = yield* storedDevToken

  if (Option.isNone(stored)) return Option.none<Redacted.Redacted<string>>()

  const { file } = stored.value

  const content =
    stored.value.kind === 'plain'
      ? yield* readPrivately(file).pipe(
          Effect.mapError(() => new DevTokenError({ message: `cannot read ${file}` }))
        )
      : yield* decryptCredential(credentialName, file).pipe(
          Effect.flatMap(result =>
            result.kind === 'ok'
              ? Effect.succeed(result.stdout)
              : Effect.fail(
                  new DevTokenError({
                    message:
                      result.kind === 'unavailable'
                        ? `systemd-creds is unavailable to decrypt ${file}`
                        : `cannot decrypt ${file} (exit ${result.exitCode}); run provision config dev-token set`
                  })
                )
          )
        )

  const token = readServiceAccountToken(content ?? '')

  if (Option.isNone(token)) return yield* invalidStored(file)

  return token
})

/** The default 1Password account the desktop app signs in to (`OP_ACCOUNT` overrides it). */
export const defaultDesktopAccount = 'my.1password.com'

/** How a development-values pull authenticates to 1Password. */
export type DevAuth =
  | {
      readonly kind: 'token'
      readonly source: 'environment' | 'stored'
      readonly token: Redacted.Redacted<string>
    }
  | { readonly kind: 'desktop'; readonly account: string }
  | { readonly kind: 'none'; readonly reason: string }

export interface DevAuthHost {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: string
}

const currentHost: DevAuthHost = { env: process.env, platform: process.platform }

const desktopAccount = (host: DevAuthHost) => {
  const account = (host.env['OP_ACCOUNT'] ?? '').trim()

  return account === '' ? defaultDesktopAccount : account
}

/**
 * In order: `OP_SERVICE_ACCOUNT_TOKEN`; the stored token; on macOS the 1Password desktop app
 * (account `OP_ACCOUNT` or `my.1password.com`); otherwise none. A stored token that cannot be
 * read counts as none, with the reason.
 */
export const resolveDevAuth = (host: DevAuthHost = currentHost) =>
  Effect.gen(function* () {
    const fromEnvironment = environmentToken(host.env)

    if (Option.isSome(fromEnvironment)) {
      return {
        kind: 'token',
        source: 'environment',
        token: fromEnvironment.value
      } satisfies DevAuth
    }

    const stored = yield* Effect.result(readStoredDevToken)

    if (Result.isFailure(stored)) {
      return { kind: 'none', reason: stored.failure.message } satisfies DevAuth
    }

    if (Option.isSome(stored.success)) {
      return { kind: 'token', source: 'stored', token: stored.success.value } satisfies DevAuth
    }

    if (host.platform === 'darwin') {
      return { kind: 'desktop', account: desktopAccount(host) } satisfies DevAuth
    }

    return {
      kind: 'none',
      reason: 'no OP_SERVICE_ACCOUNT_TOKEN and no stored development token'
    } satisfies DevAuth
  })

/** `provision config dev-token status`: where the token would come from, without reading it. */
export type DevAuthStatus =
  | { readonly auth: 'environment' }
  | { readonly auth: 'stored'; readonly storage: StoredDevToken['kind']; readonly file: string }
  | { readonly auth: 'desktop'; readonly account: string }
  | { readonly auth: 'none' }

export const devAuthStatus = (host: DevAuthHost = currentHost) =>
  Effect.gen(function* () {
    if (Option.isSome(environmentToken(host.env))) {
      return { auth: 'environment' } satisfies DevAuthStatus
    }

    const stored = yield* storedDevToken

    if (Option.isSome(stored)) {
      return {
        auth: 'stored',
        storage: stored.value.kind,
        file: stored.value.file
      } satisfies DevAuthStatus
    }

    if (host.platform === 'darwin') {
      return { auth: 'desktop', account: desktopAccount(host) } satisfies DevAuthStatus
    }

    return { auth: 'none' } satisfies DevAuthStatus
  })
