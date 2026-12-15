import { execFileSync } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option, Redacted, Schema } from 'effect'
import { DevAccountName } from './repo-config.ts'
import { pickReference } from './onepassword-items.ts'
import { scriptedProcessLayer, type Invocation } from '../testing/scripted-process.ts'
import { nodeTestLayer, temporaryDirectory } from '../testing/temporary.ts'
import { configHome } from './config-home.ts'
import {
  DevAccount,
  DevHost,
  DevTokenLocation,
  devAuthStatus,
  readStoredDevToken,
  removeDevToken,
  resolveDevAuth,
  resolvePullAuth,
  storeDevToken,
  type DevAuthHost
} from './dev-token.ts'

const token = `ops_${'d'.repeat(40)}`
const otherToken = `ops_${'o'.repeat(40)}`
const environment = `ops_${'e'.repeat(40)}`

const linux: DevAuthHost = { env: {}, platform: 'linux' }

/**
 * A systemd-creds stand-in: `supported` stores its input as the "encrypted" file; `not-installed`
 * has no executable; `no-user` is an older systemd rejecting `--user`; `broken` cannot be run;
 * `probe-exits` fails the probe for another reason; `probe-near-user` / `probe-mentions-user` fail
 * it with messages close to, but not exactly, the unrecognized-option diagnostic;
 * `encrypt-exits` / `encrypt-broken` fail only the encryption.
 */
type Creds =
  | 'supported'
  | 'not-installed'
  | 'no-user'
  | 'broken'
  | 'probe-exits'
  | 'probe-near-user'
  | 'probe-mentions-user'
  | 'encrypt-exits'
  | 'encrypt-broken'

const fakeCreds = (invocations: Array<Invocation>, creds: Creds) =>
  scriptedProcessLayer(invocation => {
    if (invocation.command !== 'systemd-creds') return { exitCode: 127 }
    if (creds === 'not-installed') return { fails: 'not-found' }
    if (creds === 'broken') return { fails: 'failed' }

    const [, verb] = invocation.args

    if (verb === '--help') {
      if (invocation.env?.['LC_ALL'] !== 'C') return { exitCode: 3, stderr: 'localized' }
      if (creds === 'no-user') {
        return { exitCode: 1, stderr: "systemd-creds: unrecognized option '--user'\n" }
      }
      if (creds === 'probe-exits') {
        return { exitCode: 1, stderr: 'Failed to connect to user scope bus: No medium found\n' }
      }
      if (creds === 'probe-near-user') {
        return { exitCode: 1, stderr: "systemd-creds: unrecognized option '--user-scope'\n" }
      }
      if (creds === 'probe-mentions-user') {
        return {
          exitCode: 1,
          stderr:
            "systemd-creds: unrecognized option '--user'\nFailed to determine --user credential key\n"
        }
      }

      return undefined
    }
    if (creds === 'no-user') return { exitCode: 1 }

    if (verb === 'encrypt') {
      if (creds === 'encrypt-exits') return { exitCode: 1 }
      if (creds === 'encrypt-broken') return { fails: 'failed' }

      return Effect.promise(() => writeFile(invocation.args[4] ?? '', invocation.input ?? '')).pipe(
        Effect.as(undefined)
      )
    }

    return Effect.promise(() => readFile(invocation.args[3] ?? '', 'utf8')).pipe(
      Effect.map(stdout => ({ stdout }))
    )
  }, invocations)

const setup = (creds: Creds = 'supported', host: DevAuthHost = linux) =>
  Effect.gen(function* () {
    const directory = yield* temporaryDirectory('provision-dev-token')
    const invocations: Array<Invocation> = []
    const layer = Layer.mergeAll(
      fakeCreds(invocations, creds),
      Layer.succeed(DevTokenLocation, { directory }),
      Layer.succeed(DevHost, host)
    )

    return { directory, invocations, layer }
  })

const mode = (file: string) =>
  Effect.promise(() => stat(file)).pipe(Effect.map(info => info.mode & 0o777))

const read = (file: string) => Effect.promise(() => readFile(file, 'utf8'))

const named = (name: string) =>
  Effect.provideService(DevAccount, Schema.decodeSync(DevAccountName)(name))

describe('development token', () => {
  it('selects a unique vault across accounts and refuses duplicate names or IDs', () => {
    const first = { id: 'one', title: 'dev', account: 'first' }
    const second = { id: 'two', title: 'dev', account: 'second' }
    expect(pickReference([first, second], 'two', 'vault')).toBe(second)
    expect(() => pickReference([first, second], 'dev', 'vault')).toThrow('ambiguous')
    expect(() => pickReference([first, first], 'one', 'vault')).toThrow('ambiguous')
    expect(() => pickReference([first, second], 'unknown', 'vault')).toThrow('not found')
  })

  for (const support of ['supported', 'not-installed'] as const) {
    it.live(`isolates named tokens and the default (${support})`, () =>
      Effect.gen(function* () {
        const { layer } = yield* setup(support, {
          env: { OP_SERVICE_ACCOUNT_TOKEN: environment },
          platform: 'darwin'
        })
        const acme = named('acme')
        const other = named('other')
        yield* Effect.gen(function* () {
          yield* storeDevToken(Redacted.make(environment))
          yield* storeDevToken(Redacted.make(token)).pipe(acme)
          yield* storeDevToken(Redacted.make(otherToken)).pipe(other)
          const discovered = yield* resolvePullAuth
          expect(
            discovered.kind === 'named' && discovered.accounts.map(a => a.name).toSorted()
          ).toEqual(['acme', 'other'])
          const auth = yield* resolveDevAuth.pipe(acme)
          expect(auth.kind === 'token' && Redacted.value(auth.token)).toBe(token)
          yield* removeDevToken.pipe(acme)
          const remaining = yield* resolvePullAuth
          expect(remaining.kind === 'named' && remaining.accounts.map(a => a.name)).toEqual([
            'other'
          ])
          expect(yield* devAuthStatus.pipe(acme)).toEqual({ auth: 'none' })
          expect((yield* resolveDevAuth.pipe(acme)).kind).toBe('none')
          expect(Option.map(yield* readStoredDevToken.pipe(other), Redacted.value)).toEqual(
            Option.some(otherToken)
          )
          expect(Option.map(yield* readStoredDevToken, Redacted.value)).toEqual(
            Option.some(environment)
          )
        }).pipe(Effect.provide(layer))
      })
    )
  }

  it.live('encrypts with systemd-creds through stdin, never argv, into a 0600 file', () =>
    Effect.gen(function* () {
      const { directory, invocations, layer } = yield* setup()

      const stored = yield* storeDevToken(Redacted.make(token)).pipe(Effect.provide(layer))

      expect(stored).toEqual({
        kind: 'encrypted',
        file: join(directory, 'dev-service-account.cred')
      })
      expect(yield* mode(stored.file)).toBe(0o600)
      expect(invocations.map(invocation => invocation.args.slice(0, 4))).toEqual([
        ['--user', '--help'],
        ['--user', 'encrypt', '--name=provision-dev-token', '-']
      ])
      // Encrypted next to the target, then renamed over it.
      expect(invocations[1]?.args[4]).toMatch(/dev-service-account\.cred\.\d+\.[0-9a-f]+\.tmp$/)
      expect(
        invocations.every(invocation => !invocation.args.some(arg => arg.includes('ops_')))
      ).toBe(true)
      expect(invocations[1]?.input).toBe(token)
      expect(yield* Effect.promise(() => readdir(directory))).toEqual(['dev-service-account.cred'])

      const stored2 = yield* readStoredDevToken.pipe(Effect.provide(layer))
      expect(Option.map(stored2, Redacted.value)).toEqual(Option.some(token))
    })
  )

  for (const creds of ['not-installed', 'no-user'] as const) {
    it.live(`falls back to a 0600 plain file when systemd-creds is ${creds}`, () =>
      Effect.gen(function* () {
        const { directory, layer } = yield* setup(creds)

        const stored = yield* storeDevToken(Redacted.make(token)).pipe(Effect.provide(layer))

        expect(stored).toEqual({
          kind: 'plain',
          file: join(directory, 'dev-service-account.token')
        })
        expect(yield* mode(stored.file)).toBe(0o600)
        expect(yield* devAuthStatus.pipe(Effect.provide(layer))).toEqual({
          auth: 'stored',
          storage: 'plain',
          file: stored.file
        })
      })
    )
  }

  for (const creds of [
    'broken',
    'probe-exits',
    'probe-near-user',
    'probe-mentions-user',
    'encrypt-exits',
    'encrypt-broken'
  ] as const) {
    it.live(`stores nothing and keeps both stored forms when systemd-creds is ${creds}`, () =>
      Effect.gen(function* () {
        const { directory, layer } = yield* setup(creds)
        const encrypted = join(directory, 'dev-service-account.cred')
        const plain = join(directory, 'dev-service-account.token')
        yield* Effect.promise(async () => {
          await writeFile(encrypted, 'previous encrypted\n', { mode: 0o600 })
          await writeFile(plain, `${otherToken}\n`, { mode: 0o600 })
        })

        const error = yield* storeDevToken(Redacted.make(token)).pipe(
          Effect.provide(layer),
          Effect.flip
        )

        expect(error.message).toContain('nothing stored')
        expect(yield* read(encrypted)).toBe('previous encrypted\n')
        expect(yield* read(plain)).toBe(`${otherToken}\n`)
        expect((yield* Effect.promise(() => readdir(directory))).toSorted()).toEqual([
          'dev-service-account.cred',
          'dev-service-account.token'
        ])
      })
    )
  }

  it.live('resolves auth: environment, then stored, then desktop on macOS, then none', () =>
    Effect.gen(function* () {
      const { layer } = yield* setup()
      const resolve = (host: DevAuthHost) =>
        resolveDevAuth.pipe(Effect.provideService(DevHost, host), Effect.provide(layer))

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
      const { directory, layer } = yield* setup('not-installed')
      yield* Effect.promise(() =>
        writeFile(join(directory, 'dev-service-account.token'), 'not a token\n', { mode: 0o600 })
      )

      const auth = yield* resolveDevAuth.pipe(Effect.provide(layer))

      expect(auth).toMatchObject({
        kind: 'none',
        reason: expect.stringContaining('does not hold a service-account token')
      })
    })
  )

  it.live('removes every stored form', () =>
    Effect.gen(function* () {
      const { layer } = yield* setup('not-installed')
      yield* storeDevToken(Redacted.make(token)).pipe(Effect.provide(layer))

      expect(yield* removeDevToken.pipe(Effect.provide(layer))).toHaveLength(1)
      expect(yield* removeDevToken.pipe(Effect.provide(layer))).toEqual([])
    })
  )

  it.live('refuses a relative location instead of writing under the working directory', () =>
    Effect.gen(function* () {
      const layer = Layer.mergeAll(
        scriptedProcessLayer(() => undefined, []),
        Layer.succeed(DevTokenLocation, { directory: '' }),
        Layer.succeed(DevHost, linux)
      )

      const error = yield* storeDevToken(Redacted.make(token)).pipe(
        Effect.provide(layer),
        Effect.flip
      )

      expect(error.message).toContain('set HOME')
    })
  )
})

describe('configHome', () => {
  it('uses XDG_CONFIG_HOME, else HOME/.config, and never a relative path', () => {
    expect(configHome({ XDG_CONFIG_HOME: '/x', HOME: '/h' })).toBe('/x')
    expect(configHome({ XDG_CONFIG_HOME: '', HOME: '/h' })).toBe('/h/.config')
    expect(configHome({ XDG_CONFIG_HOME: 'relative', HOME: '/h' })).toBe('/h/.config')
    expect(configHome({ HOME: '' })).toBeUndefined()
    expect(configHome({})).toBeUndefined()
  })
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

      const stored = yield* Effect.gen(function* () {
        const result = yield* storeDevToken(Redacted.make(token))
        expect(result.kind).toBe('encrypted')
        expect(yield* mode(result.file)).toBe(0o600)

        return yield* readStoredDevToken
      }).pipe(Effect.provide(layer))

      expect(Option.map(stored, Redacted.value)).toEqual(Option.some(token))
    })
  )
})
