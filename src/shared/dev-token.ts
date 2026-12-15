import { randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import {
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema
} from 'effect'
import { configHome, noConfigHome } from './config-home.ts'
import { readPrivately, writePrivately } from './private-file.ts'
import { DevAccountName } from './repo-config.ts'
import {
  decryptCredential,
  encryptCredential,
  environmentToken,
  readServiceAccountToken,
  userCredentialsSupport
} from './service-account.ts'

/**
 * A read-only 1Password service-account token that gives matching checkouts their
 * development values (`provision.env`). Unlike factory tokens it is not sealed with the provision
 * passphrase: `provision env` must read it unattended (worktree tools, agents). It can only read
 * the development vault, whose values already live in plain `.env.local` files on this host.
 *
 * Stored under `${XDG_CONFIG_HOME:-~/.config}/provision/`, mode `0600`: encrypted with
 * `systemd-creds --user` where it is supported (`dev-service-account.cred`), otherwise a plain
 * file (`dev-service-account.token`: macOS, or systemd before 256). Named accounts append
 * `-<account>` to the basename and to the systemd credential name.
 */
export class DevTokenLocation extends Context.Service<
  DevTokenLocation,
  { readonly directory: string }
>()('provision/DevTokenLocation') {}

/** `directory` is empty when no configuration directory can be located (see `configHome`). */
export const DevTokenLocationLive = Layer.sync(DevTokenLocation, () => {
  const home = configHome()

  return { directory: home === undefined ? '' : join(home, 'provision') }
})

export class DevTokenError extends Data.TaggedError('DevTokenError')<{
  readonly message: string
}> {}

export const DevAccount = Context.Reference<typeof DevAccountName.Type | undefined>(
  'provision/DevAccount',
  { defaultValue: () => undefined }
)

const files = Effect.gen(function* () {
  const { directory } = yield* DevTokenLocation
  if (!isAbsolute(directory)) return yield* new DevTokenError({ message: noConfigHome })
  const account = yield* DevAccount
  const suffix = account === undefined ? '' : `-${account}`
  return {
    directory,
    credentialName: `provision-dev-token${suffix}`,
    encrypted: join(directory, `dev-service-account${suffix}.cred`),
    plain: join(directory, `dev-service-account${suffix}.token`)
  }
})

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
 * Stores the token (it reaches `systemd-creds` through stdin, never argv). It is encrypted with
 * `systemd-creds --user` when that is supported; a plain `0600` file is only the fallback when
 * `systemd-creds` is not installed or rejects `--user` as an unrecognized option (systemd before
 * 256). Any other failure, including an unexplained failure of the probe, stores nothing and
 * leaves both stored forms as they were: the encryption goes to a temporary file renamed over the
 * old one only on success.
 */
export const storeDevToken = (token: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { directory, encrypted, plain, credentialName } = yield* files

    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(() => new DevTokenError({ message: `cannot create ${directory}` })))

    const support = yield* userCredentialsSupport

    if (support === 'broken') {
      return yield* new DevTokenError({
        message:
          'systemd-creds --user could not be run or failed for an unknown reason; nothing stored'
      })
    }

    if (support === 'supported') {
      const temporary = `${encrypted}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      const result = yield* encryptCredential(credentialName, temporary, Redacted.value(token))

      const published =
        result.kind === 'ok'
          ? yield* fs.chmod(temporary, 0o600).pipe(
              Effect.andThen(fs.rename(temporary, encrypted)),
              Effect.as(true),
              Effect.orElseSucceed(() => false)
            )
          : false

      if (!published) {
        yield* fs.remove(temporary, { force: true }).pipe(Effect.ignore)

        return yield* new DevTokenError({
          message:
            result.kind === 'exit'
              ? `systemd-creds could not encrypt the token (exit ${result.exitCode}); nothing stored`
              : 'systemd-creds could not encrypt the token; nothing stored'
        })
      }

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
    message: `${file} does not hold a service-account token`
  })

/** Reads the stored token, if any. */
export const readStoredDevToken = Effect.gen(function* () {
  const stored = yield* storedDevToken

  if (Option.isNone(stored)) return Option.none<Redacted.Redacted<string>>()

  const { file } = stored.value
  const { credentialName } = yield* files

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
                      result.kind === 'exit'
                        ? `cannot decrypt ${file} (exit ${result.exitCode})`
                        : `systemd-creds is unavailable to decrypt ${file}`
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

/**
 * What the development-values auth depends on outside provision: the environment and the
 * operating system. A service, so tests run the same on every host and shell.
 */
export interface DevAuthHost {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: string
}

export class DevHost extends Context.Service<DevHost, DevAuthHost>()('provision/DevHost') {}

export const DevHostLive = Layer.sync(DevHost, () => ({
  env: process.env,
  platform: process.platform
}))

const desktopAccount = (host: DevAuthHost) => {
  const account = (host.env['OP_ACCOUNT'] ?? '').trim()

  return account === '' ? defaultDesktopAccount : account
}

/**
 * Named accounts use only their own stored token. Otherwise, in order:
 * `OP_SERVICE_ACCOUNT_TOKEN`; the stored token; on macOS the 1Password desktop app
 * (account `OP_ACCOUNT` or `my.1password.com`); otherwise none. A stored token that cannot be
 * read counts as none, with the reason.
 */
export const resolveDevAuth = Effect.gen(function* () {
  const account = yield* DevAccount
  const host = yield* DevHost
  const fromEnvironment = environmentToken(host.env)

  if (account === undefined && Option.isSome(fromEnvironment)) {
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

  if (account !== undefined) {
    return { kind: 'none', reason: `no stored development token for ${account}` } satisfies DevAuth
  }
  if (host.platform === 'darwin') {
    return { kind: 'desktop', account: desktopAccount(host) } satisfies DevAuth
  }

  return {
    kind: 'none',
    reason: 'no OP_SERVICE_ACCOUNT_TOKEN and no stored development token'
  } satisfies DevAuth
})

const accountName = Schema.decodeUnknownOption(DevAccountName)

export const namedDevAccounts = Effect.gen(function* () {
  const { directory } = yield* DevTokenLocation
  if (!isAbsolute(directory)) return []

  const fs = yield* FileSystem.FileSystem
  const entries = yield* fs
    .readDirectory(directory)
    .pipe(
      Effect.catch(error =>
        Predicate.isTagged(error.reason, 'NotFound')
          ? Effect.succeed([])
          : Effect.fail(new DevTokenError({ message: 'cannot list development accounts' }))
      )
    )
  const names = new Set(
    entries.flatMap(entry =>
      Option.toArray(accountName(/^dev-service-account-(.+)\.(?:cred|token)$/.exec(entry)?.[1]))
    )
  )
  return [...names].toSorted()
})

/** Once named tokens exist, the old unnamed credential may belong to a different account. */
export const resolvePullAuth = Effect.gen(function* () {
  if ((yield* DevAccount) !== undefined) return yield* resolveDevAuth
  const names = yield* namedDevAccounts
  if (names.length === 0) return yield* resolveDevAuth

  const accounts = yield* Effect.forEach(names, name =>
    Effect.gen(function* () {
      const auth = yield* resolveDevAuth.pipe(Effect.provideService(DevAccount, name))
      if (auth.kind !== 'token')
        return yield* new DevTokenError({
          message: `cannot load ${name}; a human can run: provision config dev-token set --account ${name}`
        })
      return { name, token: auth.token }
    })
  )
  return { kind: 'named', accounts } as const
}).pipe(
  Effect.catch(error =>
    Effect.succeed({ kind: 'discovery-failed', reason: error.message } as const)
  )
)

/** `provision config dev-token status`: inspect one slot without reading its token. */
export type DevAuthStatus =
  | { readonly auth: 'environment' }
  | { readonly auth: 'stored'; readonly storage: StoredDevToken['kind']; readonly file: string }
  | { readonly auth: 'desktop'; readonly account: string }
  | { readonly auth: 'none' }

export const devAuthStatus = Effect.gen(function* () {
  const host = yield* DevHost
  const account = yield* DevAccount
  if (account === undefined && Option.isSome(environmentToken(host.env))) {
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

  if (account === undefined && host.platform === 'darwin') {
    return { auth: 'desktop', account: desktopAccount(host) } satisfies DevAuthStatus
  }

  return { auth: 'none' } satisfies DevAuthStatus
})
