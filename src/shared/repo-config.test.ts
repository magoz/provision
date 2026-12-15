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

const sharedEnv = (value: unknown) =>
  failureMessage(packageJson({ provision: { factory: { sharedEnv: value } } }))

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
          github: { requiredChecks: undefined },
          infra: undefined,
          sharedEnv: []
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

  it.effect('reads factory.infra, which alone declares no Vercel app', () =>
    Effect.gen(function* () {
      const config = yield* parseRepoConfig(
        packageJson({ provision: { factory: { infra: 'pnpm cf:infra' } } })
      )

      expect(config.factory.infra).toBe('pnpm cf:infra')
      // Undeclared steps: the platform's, cloudflare-infra among them now that its command is.
      expect(config.factory.steps).toBeUndefined()
      expect(config.declaresVercelApp).toBe(false)

      const listed = yield* parseRepoConfig(
        packageJson({
          provision: {
            factory: { steps: ['github', 'cloudflare-infra', 'secrets'], infra: 'pnpm cf:infra' }
          }
        })
      )
      expect(listed.factory.steps).toEqual(['secrets', 'cloudflare-infra', 'github'])
      expect(listed.declaresVercelApp).toBe(false)

      for (const infra of ['', '  ', ' pnpm cf:infra', ['pnpm cf:infra'], 1]) {
        expect(yield* failureMessage(packageJson({ provision: { factory: { infra } } }))).toContain(
          'provision'
        )
      }
    })
  )

  it.effect('takes factory.infra only as one simple command, so --dry-run reaches it', () =>
    Effect.gen(function* () {
      for (const infra of [
        'pnpm cf:infra; pnpm deploy',
        'pnpm cf:infra && pnpm deploy',
        'pnpm cf:infra & pnpm deploy',
        'pnpm cf:infra | tee log',
        'pnpm cf:infra #',
        'pnpm cf:infra\npnpm deploy',
        'pnpm cf:infra\rpnpm deploy',
        'pnpm `echo cf:infra`',
        'pnpm $(echo cf:infra)',
        'pnpm cf:infra > log',
        'pnpm cf:infra < input'
      ]) {
        expect(yield* failureMessage(packageJson({ provision: { factory: { infra } } }))).toBe(
          'package.json "provision.factory.infra" must be one simple command, without ;, &, |, #, `, $(, <, >, or line breaks: a dry run appends --dry-run as its last argument, which must reach the command'
        )
      }

      for (const infra of ['pnpm cf:infra', 'pnpm --filter infra run deploy', 'env A=1 pnpm x']) {
        const config = yield* parseRepoConfig(packageJson({ provision: { factory: { infra } } }))
        expect(config.factory.infra).toBe(infra)
      }
    })
  )

  it.effect('requires factory.infra for the cloudflare-infra step, and the step for it', () =>
    Effect.gen(function* () {
      expect(
        yield* failureMessage(
          packageJson({ provision: { factory: { steps: ['neon', 'cloudflare-infra'] } } })
        )
      ).toBe(
        'package.json "provision.factory.steps" lists "cloudflare-infra", which runs "provision.factory.infra": declare that command (for example "pnpm cf:infra")'
      )
      expect(
        yield* failureMessage(
          packageJson({ provision: { factory: { steps: ['neon'], infra: 'pnpm cf:infra' } } })
        )
      ).toBe(
        'package.json "provision.factory.infra" needs "cloudflare-infra" in "provision.factory.steps"'
      )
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

  it.effect('reads the shared environment variable names', () =>
    Effect.gen(function* () {
      const config = yield* parseRepoConfig(
        packageJson({
          provision: { factory: { sharedEnv: ['ACME_CLIENT_ID', 'ACME_CLIENT_SECRET'] } }
        })
      )

      expect(config.factory.sharedEnv).toEqual(['ACME_CLIENT_ID', 'ACME_CLIENT_SECRET'])
      // Undeclared steps: the platform's, `shared` among them.
      expect(config.factory.steps).toBeUndefined()

      const listed = yield* parseRepoConfig(
        packageJson({
          provision: { factory: { steps: ['vercel', 'shared'], sharedEnv: ['ACME_CLIENT_ID'] } }
        })
      )
      expect(listed.factory.steps).toEqual(['vercel', 'shared'])
    })
  )

  it.effect('rejects invalid, duplicate, and empty shared environment variable names', () =>
    Effect.gen(function* () {
      expect(yield* sharedEnv(['acme_client_id'])).toContain('provision')
      expect(yield* sharedEnv(['ACME-CLIENT-ID'])).toContain('provision')
      expect(yield* sharedEnv(['1ACME'])).toContain('provision')
      expect(yield* sharedEnv(['ACME_CLIENT_ID', 'ACME_CLIENT_ID'])).toContain('provision')
      expect(yield* sharedEnv([])).toContain('provision')
      expect(yield* sharedEnv('ACME_CLIENT_ID')).toContain('provision')
    })
  )

  it.effect('rejects names another factory step writes', () =>
    Effect.gen(function* () {
      for (const name of [
        'ALLOW_E2E_DATABASE_RESET',
        'SANDBOX_DB_NEON_API_KEY',
        'DATABASE_URL',
        'DATABASE_URL_UNPOOLED',
        'BASELINE_DATABASE_URL',
        'SANDBOX_DB_OTHER',
        'PGHOST',
        'POSTGRES_URL',
        'AI_GATEWAY_API_KEY',
        'R2_SECRET_ACCESS_KEY',
        'QSTASH_TOKEN',
        'RESEND_API_KEY',
        'REPORT_RECEIVER_TOKEN',
        'AUTH_EMAIL_FROM',
        'OP_SERVICE_ACCOUNT_TOKEN',
        'CLOUDFLARE_API_TOKEN',
        'CLOUDFLARE_ACCOUNT_ID'
      ]) {
        const message = yield* sharedEnv(['ACME_CLIENT_ID', name])
        expect(message).toContain(`other factory steps write: ${name}`)
        expect(message).not.toContain('ACME_CLIENT_ID')
      }
    })
  )

  it.effect('requires the shared step when the steps are listed', () =>
    Effect.gen(function* () {
      const message = yield* failureMessage(
        packageJson({
          provision: { factory: { steps: ['vercel', 'secrets'], sharedEnv: ['ACME_CLIENT_ID'] } }
        })
      )

      expect(message).toContain('"shared"')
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

  it.effect('rejects unsafe or orphaned development account names', () =>
    Effect.gen(function* () {
      for (const envAccount of ['../other', '', 'Acme', 'a/b', 'a b']) {
        expect(
          yield* failureMessage(packageJson({ provision: { env: 'op://dev/app', envAccount } }))
        ).toContain('envAccount')
      }
      expect(yield* failureMessage(packageJson({ provision: { envAccount: 'acme' } }))).toContain(
        'needs'
      )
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
