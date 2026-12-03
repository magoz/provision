import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import {
  defaultRepoConfig,
  normalizeAppDir,
  parseItemReference,
  parseRepoConfig
} from './repo-config.ts'

const packageJson = (value: Record<string, unknown>) => JSON.stringify({ name: 'app', ...value })

const failureMessage = (text: string) =>
  parseRepoConfig(text).pipe(
    Effect.flip,
    Effect.map(error => error.message)
  )

const declares = (provision: Record<string, unknown>) =>
  parseRepoConfig(packageJson({ provision })).pipe(Effect.map(config => config.declaresVercelApp))

describe('parseRepoConfig', () => {
  it.effect('uses defaults without a provision key', () =>
    Effect.gen(function* () {
      expect(yield* parseRepoConfig(packageJson({}))).toEqual(defaultRepoConfig)
    })
  )

  it.effect('resolves a monorepo configuration', () =>
    Effect.gen(function* () {
      const config = yield* parseRepoConfig(
        packageJson({
          provision: {
            appDir: 'apps/web/',
            setup: ['pnpm db:migrate'],
            factory: { steps: ['secrets', 'neon'], neon: { sandboxParent: 'existing-branch' } }
          }
        })
      )

      expect(config).toEqual({
        appDir: 'apps/web',
        declaresVercelApp: true,
        devValues: undefined,
        platform: undefined,
        setup: ['pnpm db:migrate'],
        teardown: [],
        factory: {
          steps: ['neon', 'secrets'],
          neon: { sandboxParent: 'existing-branch' },
          github: { requiredChecks: undefined }
        }
      })
    })
  )

  it.effect('declares a Vercel app only through appDir or factory', () =>
    Effect.gen(function* () {
      expect(yield* declares({ appDir: '.' })).toBe(true)
      expect(yield* declares({ factory: {} })).toBe(true)
      expect(yield* declares({ setup: ['pnpm build'] })).toBe(false)
    })
  )

  it.effect('reads factory.github.requiredChecks, which alone declares no Vercel app', () =>
    Effect.gen(function* () {
      const github = { requiredChecks: ['static', 'test', 'e2e'] }
      const config = yield* parseRepoConfig(packageJson({ provision: { factory: { github } } }))

      expect(config.factory.github.requiredChecks).toEqual(['static', 'test', 'e2e'])
      expect(config.factory.steps).toBeUndefined()
      expect(config.declaresVercelApp).toBe(false)
      expect(yield* declares({ factory: { github, steps: ['neon', 'secrets'] } })).toBe(false)
      expect(yield* declares({ factory: { steps: ['neon', 'github'] } })).toBe(false)
      expect(yield* declares({ factory: { steps: ['neon', 'secrets'] } })).toBe(true)

      for (const requiredChecks of [[], [''], [' static'], ['static', 'static'], 'static']) {
        expect(
          yield* failureMessage(
            packageJson({ provision: { factory: { github: { requiredChecks } } } })
          )
        ).toContain('provision')
      }

      expect(
        yield* failureMessage(packageJson({ provision: { factory: { github: { checks: [] } } } }))
      ).toContain('checks')
    })
  )

  it.effect('keeps unrelated worktree settings', () =>
    Effect.gen(function* () {
      const config = yield* parseRepoConfig(packageJson({ worktree: { other: true } }))
      expect(config).toEqual(defaultRepoConfig)
    })
  )

  it.effect('rejects unknown provision keys', () =>
    Effect.gen(function* () {
      const message = yield* failureMessage(packageJson({ provision: { appdir: 'apps/web' } }))
      expect(message).toContain('appdir')
    })
  )

  it.effect('rejects unknown and duplicate factory steps', () =>
    Effect.gen(function* () {
      yield* failureMessage(packageJson({ provision: { factory: { steps: ['vercel', 'aws'] } } }))
      yield* failureMessage(packageJson({ provision: { factory: { steps: ['neon', 'neon'] } } }))
      yield* failureMessage(packageJson({ provision: { factory: { steps: [] } } }))
    })
  )

  it.effect('rejects blank setup commands', () =>
    Effect.gen(function* () {
      yield* failureMessage(packageJson({ provision: { setup: ['  '] } }))
      yield* failureMessage(packageJson({ provision: { setup: [' pnpm db:migrate'] } }))
    })
  )

  it.effect('reads the platform override and teardown commands', () =>
    Effect.gen(function* () {
      const config = yield* parseRepoConfig(
        packageJson({
          provision: { platform: 'cloudflare', teardown: ['pnpm env:local down'] }
        })
      )

      expect(config.platform).toBe('cloudflare')
      expect(config.teardown).toEqual(['pnpm env:local down'])
      expect(config.declaresVercelApp).toBe(false)
    })
  )

  it.effect('rejects unknown platforms and blank teardown commands', () =>
    Effect.gen(function* () {
      expect(yield* failureMessage(packageJson({ provision: { platform: 'aws' } }))).toContain(
        'platform'
      )
      yield* failureMessage(packageJson({ provision: { teardown: [''] } }))
      yield* failureMessage(packageJson({ provision: { teardown: 'pnpm down' } }))
    })
  )

  it.effect('reads provision.env as a 1Password item reference', () =>
    Effect.gen(function* () {
      const config = yield* parseRepoConfig(
        packageJson({ provision: { env: 'op://dev/acme-app' } })
      )

      expect(config.devValues).toEqual({
        reference: 'op://dev/acme-app',
        vault: 'dev',
        item: 'acme-app'
      })

      for (const invalid of [
        'dev/acme-app',
        'op://dev',
        'op://dev/',
        'op:///acme-app',
        'op://dev/acme-app/FIELD',
        'op://dev/ acme-app',
        'op://dev/..',
        'op://dev/acme\napp',
        ''
      ]) {
        expect(yield* failureMessage(packageJson({ provision: { env: invalid } }))).toContain(
          'provision.env'
        )
      }
    })
  )

  it.effect('rejects app directories outside the checkout', () =>
    Effect.gen(function* () {
      const message = yield* failureMessage(packageJson({ provision: { appDir: '../web' } }))
      expect(message).toContain('provision.appDir')
    })
  )

  it.effect('points legacy keys to their replacements', () =>
    Effect.gen(function* () {
      const setup = yield* parseRepoConfig(
        packageJson({ worktree: { setup: ['pnpm db:migrate'] } })
      ).pipe(Effect.flip)
      expect(setup.message).toContain('"provision.setup"')

      const appDir = yield* parseRepoConfig(
        packageJson({ provisionEnv: { appDir: 'apps/web' } })
      ).pipe(Effect.flip)
      expect(appDir.message).toContain('"provision.appDir"')
    })
  )

  it.effect('rejects invalid JSON', () =>
    Effect.gen(function* () {
      expect(yield* failureMessage('{')).toContain('invalid package.json')
    })
  )
})

describe('normalizeAppDir', () => {
  it('normalizes relative paths', () => {
    expect(normalizeAppDir('.')).toBe('.')
    expect(normalizeAppDir('./apps/web/')).toBe('apps/web')
    expect(normalizeAppDir('apps//web')).toBe('apps/web')
    expect(normalizeAppDir('apps/web/../api')).toBe('apps/api')
  })

  it('rejects paths that leave the checkout', () => {
    expect(normalizeAppDir('/abs')).toBeUndefined()
    expect(normalizeAppDir('..')).toBeUndefined()
    expect(normalizeAppDir('../web')).toBeUndefined()
    expect(normalizeAppDir('apps/../../web')).toBeUndefined()
    expect(normalizeAppDir('apps\\web')).toBeUndefined()
  })
})

describe('parseItemReference', () => {
  it('accepts names with spaces and IDs', () => {
    expect(parseItemReference('op://Dev Values/Acme App')).toEqual({
      reference: 'op://Dev Values/Acme App',
      vault: 'Dev Values',
      item: 'Acme App'
    })
    expect(parseItemReference('op://abcdefghijklmnopqrstuvwxyz/0123456789abcdefghijklmn')).toEqual({
      reference: 'op://abcdefghijklmnopqrstuvwxyz/0123456789abcdefghijklmn',
      vault: 'abcdefghijklmnopqrstuvwxyz',
      item: '0123456789abcdefghijklmn'
    })
  })
})
