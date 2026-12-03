import { execFileSync } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option, Redacted } from 'effect'
import { scriptedProcessLayer, type Invocation } from '../testing/scripted-process.ts'
import { nodeTestLayer, temporaryDirectory } from '../testing/temporary.ts'
import {
  DevTokenLocation,
  devAuthStatus,
  readStoredDevToken,
  removeDevToken,
  resolveDevAuth,
  storeDevToken
} from './dev-token.ts'

const token = `ops_${'d'.repeat(40)}`
const environment = `ops_${'e'.repeat(40)}`

const linux = { env: {}, platform: 'linux' }

/** A systemd-creds stand-in that stores its input as the "encrypted" file, or is not installed. */
const fakeCreds = (invocations: Array<Invocation>, installed: boolean) =>
  scriptedProcessLayer(invocation => {
    if (invocation.command !== 'systemd-creds') return { exitCode: 127 }
    if (!installed) return { notStarted: true }

    if (invocation.args[1] === 'encrypt') {
      return Effect.promise(() => writeFile(invocation.args[4] ?? '', invocation.input ?? '')).pipe(
        Effect.as(undefined)
      )
    }

    return Effect.promise(() => readFile(invocation.args[3] ?? '', 'utf8')).pipe(
      Effect.map(stdout => ({ stdout }))
    )
  }, invocations)

const setup = (installed = true) =>
  Effect.gen(function* () {
    const directory = yield* temporaryDirectory('provision-dev-token')
    const invocations: Array<Invocation> = []
    const layer = Layer.mergeAll(
      fakeCreds(invocations, installed),
      Layer.succeed(DevTokenLocation, { directory })
    )

    return { directory, invocations, layer }
  })

const mode = (file: string) =>
  Effect.promise(() => stat(file)).pipe(Effect.map(info => info.mode & 0o777))

describe('development token', () => {
  it.live('encrypts with systemd-creds through stdin, never argv, into a 0600 file', () =>
    Effect.gen(function* () {
      const { directory, invocations, layer } = yield* setup()

      const stored = yield* storeDevToken(Redacted.make(token)).pipe(Effect.provide(layer))

      expect(stored).toEqual({
        kind: 'encrypted',
        file: join(directory, 'dev-service-account.cred')
      })
      expect(yield* mode(stored.file)).toBe(0o600)
      expect(invocations.map(invocation => invocation.args)).toEqual([
        ['--user', 'encrypt', '--name=provision-dev-token', '-', stored.file]
      ])
      expect(
        invocations.every(invocation => !invocation.args.some(arg => arg.includes('ops_')))
      ).toBe(true)
      expect(invocations[0]?.input).toBe(token)

      const read = yield* readStoredDevToken.pipe(Effect.provide(layer))
      expect(Option.map(read, Redacted.value)).toEqual(Option.some(token))
    })
  )

  it.live('falls back to a 0600 plain file without systemd-creds', () =>
    Effect.gen(function* () {
      const { directory, layer } = yield* setup(false)

      const stored = yield* storeDevToken(Redacted.make(token)).pipe(Effect.provide(layer))

      expect(stored).toEqual({ kind: 'plain', file: join(directory, 'dev-service-account.token') })
      expect(yield* mode(stored.file)).toBe(0o600)
      expect(yield* devAuthStatus(linux).pipe(Effect.provide(layer))).toEqual({
        auth: 'stored',
        storage: 'plain',
        file: stored.file
      })
    })
  )

  it.live('stores nothing when systemd-creds is installed but fails', () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory('provision-dev-token')
      const layer = Layer.mergeAll(
        scriptedProcessLayer(() => ({ exitCode: 1 }), []),
        Layer.succeed(DevTokenLocation, { directory })
      )

      const error = yield* storeDevToken(Redacted.make(token)).pipe(
        Effect.provide(layer),
        Effect.flip
      )

      expect(error.message).toContain('nothing stored')
      expect(yield* devAuthStatus(linux).pipe(Effect.provide(layer))).toEqual({ auth: 'none' })
    })
  )

  it.live('resolves auth: environment, then stored, then desktop on macOS, then none', () =>
    Effect.gen(function* () {
      const { layer } = yield* setup()
      const resolve = (host: Parameters<typeof resolveDevAuth>[0]) =>
        resolveDevAuth(host).pipe(Effect.provide(layer))

      expect(yield* resolve(linux)).toMatchObject({ kind: 'none' })
      expect(yield* resolve({ env: {}, platform: 'darwin' })).toEqual({
        kind: 'desktop',
        account: 'my.1password.com'
      })
      expect(
        yield* resolve({ env: { OP_ACCOUNT: 'acme.1password.com' }, platform: 'darwin' })
      ).toEqual({ kind: 'desktop', account: 'acme.1password.com' })

      yield* storeDevToken(Redacted.make(token)).pipe(Effect.provide(layer))
      const stored = yield* resolve({ env: {}, platform: 'darwin' })
      expect(stored.kind === 'token' ? [stored.source, Redacted.value(stored.token)] : []).toEqual([
        'stored',
        token
      ])

      const fromEnvironment = yield* resolve({
        env: { OP_SERVICE_ACCOUNT_TOKEN: environment },
        platform: 'linux'
      })
      expect(
        fromEnvironment.kind === 'token'
          ? [fromEnvironment.source, Redacted.value(fromEnvironment.token)]
          : []
      ).toEqual(['environment', environment])
    })
  )

  it.live('treats an unreadable stored token as none, with the reason', () =>
    Effect.gen(function* () {
      const { directory, layer } = yield* setup(false)
      yield* Effect.promise(() =>
        writeFile(join(directory, 'dev-service-account.token'), 'not a token\n', { mode: 0o600 })
      )

      const auth = yield* resolveDevAuth(linux).pipe(Effect.provide(layer))

      expect(auth).toMatchObject({
        kind: 'none',
        reason: expect.stringContaining('does not hold a service-account token')
      })
    })
  )

  it.live('removes every stored form', () =>
    Effect.gen(function* () {
      const { layer } = yield* setup(false)
      yield* storeDevToken(Redacted.make(token)).pipe(Effect.provide(layer))

      expect(yield* removeDevToken.pipe(Effect.provide(layer))).toHaveLength(1)
      expect(yield* removeDevToken.pipe(Effect.provide(layer))).toEqual([])
    })
  )
})

// A real per-user encryption: CI runners ship systemd-creds without a usable user key.
const systemdCredsAvailable = (() => {
  try {
    execFileSync('systemd-creds', ['--user', 'encrypt', '--name=provision-probe', '-', '-'], {
      input: 'probe',
      stdio: ['pipe', 'ignore', 'ignore']
    })

    return true
  } catch {
    return false
  }
})()

const describeSystemdCreds = systemdCredsAvailable ? describe : describe.skip

describeSystemdCreds('development token with the real systemd-creds', () => {
  it.live('round-trips without a passphrase', () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory('provision-dev-token-real')
      const layer = Layer.mergeAll(nodeTestLayer, Layer.succeed(DevTokenLocation, { directory }))

      const read = yield* Effect.gen(function* () {
        const stored = yield* storeDevToken(Redacted.make(token))
        expect(stored.kind).toBe('encrypted')
        expect(yield* mode(stored.file)).toBe(0o600)

        return yield* readStoredDevToken
      }).pipe(Effect.provide(layer))

      expect(Option.map(read, Redacted.value)).toEqual(Option.some(token))
    })
  )
})
