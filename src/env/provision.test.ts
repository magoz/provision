import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import { Command } from 'effect/cli'
import type { HttpClient } from 'effect/http'
import { readLease } from '../db/lease.ts'
import type { DbEnvironment } from '../db/environment.ts'
import { dbCommand } from '../db/commands.ts'
import { retireCommand } from '../retire/commands.ts'
import { LockHost, type LockHostShape } from '../shared/checkout-lock.ts'
import { DevHost, DevTokenLocation, type DevAuthHost } from '../shared/dev-token.ts'
import type { OnePasswordItems } from '../shared/onepassword-items.ts'
import { captureOutput, type CapturedOutput } from '../testing/console.ts'
import { fakeOnePassword, type FakeItem } from '../testing/fake-onepassword.ts'
import { fakeNeon, type FakeNeonOptions } from '../testing/fake-neon.ts'
import {
  scriptedProcessLayer,
  type Invocation,
  type ScriptResult
} from '../testing/scripted-process.ts'
import { dbEnvironmentLayer, temporaryDirectory } from '../testing/temporary.ts'
import { envCommand } from './commands.ts'

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.test'
    }
  })

const profile = [
  'SANDBOX_DB_NEON_API_KEY=project-key',
  'SANDBOX_DB_NEON_PROJECT_ID=project',
  'SANDBOX_DB_PARENT_BRANCH_ID=parent'
].join('\n')

/** What `vercel env pull` writes for each environment. */
const pulls: Readonly<Record<string, string>> = {
  development: `${profile}\nAPI_URL=https://dev\nVERCEL_ENV=development\nDATABASE_URL=postgres://vercel\nALLOW_E2E_DATABASE_RESET=1\n`,
  test: 'API_URL=https://test\nVERCEL_URL=preview.example\nALLOW_E2E_DATABASE_RESET=1\n'
}

const vercelScript = (invocation: Invocation) => {
  if (invocation.command !== 'vercel') return undefined
  const [verb, action] = invocation.args

  if (verb === 'env' && action === 'list') return { stdout: '  API_URL   Encrypted\n' }

  if (verb === 'api') {
    return action === '/v9/projects/acme-web'
      ? { stdout: JSON.stringify({ id: 'prj_web', accountId: 'team_1', name: 'acme-web' }) }
      : { exitCode: 1, stderr: 'Error: Project not found (404)\n' }
  }

  if (verb === 'env' && action === 'pull') {
    const file = invocation.args[2] ?? ''
    const environment = invocation.args[invocation.args.indexOf('--environment') + 1] ?? ''

    return Effect.promise(() => writeFile(file, pulls[environment] ?? '')).pipe(
      Effect.as(undefined)
    )
  }

  return undefined
}

interface Fixture {
  readonly packageJson?: Record<string, unknown>
  readonly appDir?: string
  readonly neon?: FakeNeonOptions
  readonly linkPrimary?: boolean
  readonly gitignore?: string
  readonly lockfile?: boolean
  /** Extra committed files, relative to the checkout root. */
  readonly files?: Readonly<Record<string, string>>
  /** The environment and OS the development-values auth sees (default: Linux, no token). */
  readonly host?: DevAuthHost
  /** The `provision.env` item (default: one with no fields). */
  readonly onePassword?: FakeItem
  /** Runs during the dependency install (a lifecycle script). */
  readonly onInstall?: (worktree: string) => Effect.Effect<void>
  /** The process facts the checkout lock sees (default: this process). */
  readonly lockHost?: LockHostShape
  /** Answers each setup command (default: success). */
  readonly onSetup?: (
    context: SetupContext,
    command: string
  ) => Effect.Effect<ScriptResult | undefined>
}

interface SetupContext {
  readonly worktree: string
  /** Runs `provision retire` on the same checkout, as a concurrent caller would. */
  readonly retire: (...args: ReadonlyArray<string>) => Effect.Effect<CapturedOutput>
  /** Runs `provision db`, as a setup command would. */
  readonly db: (...args: ReadonlyArray<string>) => Effect.Effect<CapturedOutput>
}

const fixture = (options: Fixture = {}) =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory('provision-env')
    const stateHome = yield* temporaryDirectory('provision-env-state')
    const configHome = yield* temporaryDirectory('provision-env-config')
    const primary = join(root, 'primary')
    const worktree = join(root, 'feature')
    const appDir = options.appDir ?? '.'

    yield* Effect.promise(async () => {
      await mkdir(join(primary, appDir, '.vercel'), { recursive: true })
      git(primary, 'init', '--quiet', '--initial-branch', 'main')
      git(primary, 'remote', 'add', 'origin', 'git@github.com:owner/repo.git')
      await writeFile(
        join(primary, '.gitignore'),
        options.gitignore ?? '.env.local\n.env.test\n.vercel\n'
      )
      if (options.lockfile !== false) await writeFile(join(primary, 'pnpm-lock.yaml'), '')
      for (const [file, content] of Object.entries(options.files ?? {})) {
        await writeFile(join(primary, file), content)
      }
      await writeFile(
        join(primary, 'package.json'),
        JSON.stringify({ name: 'repo', ...options.packageJson })
      )

      if (appDir !== '.') await writeFile(join(primary, appDir, 'package.json'), '{}')
      git(primary, 'add', '.')
      git(primary, 'commit', '--quiet', '-m', 'init')
      git(primary, 'worktree', 'add', '--quiet', '-b', 'feature', worktree)

      if (options.linkPrimary !== false) {
        await writeFile(
          join(primary, appDir, '.vercel', 'project.json'),
          JSON.stringify({ orgId: 'team_1', projectId: 'prj_1' })
        )
      }
    })

    const invocations: Array<Invocation> = []
    const neon = fakeNeon('repo-dev', options.neon)

    const context: SetupContext = {
      worktree,
      retire: (...args) =>
        captureOutput(
          Command.runWith(retireCommand, { version: 'test' })(args).pipe(Effect.provide(layer))
        ).pipe(Effect.orDie),
      db: (...args) =>
        captureOutput(
          Command.runWith(dbCommand, { version: 'test' })(args).pipe(Effect.provide(layer))
        ).pipe(Effect.orDie)
    }

    const script = (invocation: Invocation) => {
      const { onSetup } = options

      if (invocation.args[0] === '-lc' && onSetup !== undefined) {
        return onSetup(context, invocation.args[1] ?? '')
      }

      if (invocation.command === 'pnpm' && options.onInstall !== undefined) {
        return options.onInstall(worktree).pipe(Effect.as(undefined))
      }

      return vercelScript(invocation)
    }

    const onePassword = fakeOnePassword(options.onePassword)

    const layer: Layer.Layer<
      | Layer.Success<ReturnType<typeof scriptedProcessLayer>>
      | DbEnvironment
      | HttpClient.HttpClient
      | DevTokenLocation
      | DevHost
      | OnePasswordItems
    > = Layer.mergeAll(
      scriptedProcessLayer(script, invocations),
      dbEnvironmentLayer({ configHome, stateHome }),
      neon.layer,
      onePassword.layer,
      Layer.succeed(DevTokenLocation, { directory: join(configHome, 'provision') }),
      Layer.succeed(DevHost, options.host ?? { env: {}, platform: 'linux' }),
      options.lockHost === undefined ? Layer.empty : Layer.succeed(LockHost, options.lockHost)
    )

    const run = (...args: ReadonlyArray<string>) =>
      Command.runWith(envCommand, { version: 'test' })(args).pipe(Effect.provide(layer))

    const read = (file: string) =>
      Effect.promise(() => readFile(join(worktree, appDir, file), 'utf8').catch(() => undefined))

    const lease = (slot: string) => readLease(worktree, slot).pipe(Effect.provide(layer))

    return { primary, worktree, configHome, invocations, neon, onePassword, run, read, lease }
  })

const setupCommands = (invocations: ReadonlyArray<Invocation>) =>
  invocations
    .filter(invocation => invocation.args[0] === '-lc')
    .map(invocation => invocation.args[1])

afterEach(() => {
  process.exitCode = undefined
})

describe('provision env', () => {
  it.live('installs, reuses the sibling link, pulls env, allocates databases, and runs setup', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { setup: ['pnpm db:migrate', 'pnpm db:seed'] } }
      })

      yield* env.run('--repo', env.worktree, '--database', '--non-interactive', '--label', 'feat')
      expect(process.exitCode).toBeUndefined()

      const link = yield* env.read('.vercel/project.json')
      expect(link).toContain('prj_1')

      const local = yield* env.read('.env.local')
      const test = yield* env.read('.env.test')
      const development = Option.getOrThrow(yield* env.lease('default'))
      const testLease = Option.getOrThrow(yield* env.lease('test'))

      expect(local).toContain('API_URL=https://dev')
      expect(local).toContain(profile)
      expect(local).not.toContain('VERCEL_ENV')
      expect(local).not.toContain('postgres://vercel')
      expect(local).not.toContain('ALLOW_E2E_DATABASE_RESET')
      expect(local).toContain(`DATABASE_URL=postgres://${development.branchId}-pooler/neondb`)
      expect(test).toContain('ALLOW_E2E_DATABASE_RESET=1')
      expect(test).not.toContain('VERCEL_URL')
      expect(test).toContain(`DATABASE_URL_UNPOOLED=postgres://${testLease.branchId}/neondb`)
      expect(development.branchName).toMatch(/^agent\/repo-feat-development-/)

      const mode = yield* Effect.promise(() => stat(join(env.worktree, '.env.local')))
      expect(mode.mode & 0o777).toBe(0o600)

      const install = env.invocations.find(invocation => invocation.command === 'pnpm')
      expect(install?.args).toEqual(['install', '--frozen-lockfile'])
      expect(install?.cwd).toBe(env.worktree)
      expect(setupCommands(env.invocations)).toEqual(['pnpm db:migrate', 'pnpm db:seed'])
    })
  )

  it.live('writes env files and the link in a monorepo app directory', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        appDir: 'apps/web',
        packageJson: { provision: { appDir: 'apps/web' } }
      })

      yield* env.run('--repo', env.worktree, '--non-interactive', '--skip-install')
      expect(process.exitCode).toBeUndefined()

      expect(yield* env.read('.env.local')).toContain('API_URL=https://dev')
      expect(yield* env.read('.vercel/project.json')).toContain('prj_1')

      const rootLocal = yield* Effect.promise(() =>
        readFile(join(env.worktree, '.env.local'), 'utf8').catch(() => undefined)
      )
      expect(rootLocal).toBeUndefined()

      const pull = env.invocations.find(invocation => invocation.args[1] === 'pull')
      expect(pull?.args).toContain(join(env.worktree, 'apps/web'))
    })
  )

  const unlinkedVercelApps: ReadonlyArray<readonly [string, Fixture]> = [
    ['provision.appDir', { packageJson: { provision: { appDir: '.' } } }],
    ['provision.factory', { packageJson: { provision: { factory: { steps: ['vercel'] } } } }],
    ['a committed vercel.json', { files: { 'vercel.json': '{}' } }]
  ]

  for (const [evidence, options] of unlinkedVercelApps) {
    it.live(`reports a missing Vercel link as JSON with exit code 3 (${evidence})`, () =>
      Effect.gen(function* () {
        const env = yield* fixture({ ...options, linkPrimary: false })

        yield* env.run('--repo', env.worktree, '--check-vercel-link', '--non-interactive')

        expect(process.exitCode).toBe(3)
        expect(env.invocations).toEqual([])
      })
    )
  }

  it.live('checks and reuses a link under the checkout lock', () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      const lock = execFileSync(
        'git',
        ['-C', env.worktree, 'rev-parse', '--git-path', 'provision-env.lock'],
        { encoding: 'utf8' }
      ).trim()
      // A live provision env (this process).
      yield* Effect.promise(async () => {
        await mkdir(resolve(env.worktree, lock))
        await writeFile(
          join(resolve(env.worktree, lock), 'owner.json'),
          JSON.stringify({
            kind: 'env',
            pid: process.pid,
            processStart: null,
            host: hostname(),
            startedAt: '2026-12-01T10:00:00.000Z',
            token: 'running-env'
          })
        )
      })

      const output = yield* captureOutput(
        env.run('--repo', env.worktree, '--check-vercel-link', '--non-interactive')
      )

      expect(process.exitCode).toBe(2)
      expect(output.stderr.join('\n')).toContain('already using')
      expect(yield* env.read('.vercel/project.json')).toBeUndefined()
    })
  )

  it.live('validates an existing link without the lock, while env holds it', () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      const lock = execFileSync(
        'git',
        ['-C', env.worktree, 'rev-parse', '--git-path', 'provision-env.lock'],
        { encoding: 'utf8' }
      ).trim()
      yield* Effect.promise(async () => {
        await mkdir(join(env.worktree, '.vercel'))
        await writeFile(
          join(env.worktree, '.vercel', 'project.json'),
          JSON.stringify({ orgId: 'team_1', projectId: 'prj_1' })
        )
        await mkdir(resolve(env.worktree, lock))
      })

      const output = yield* captureOutput(
        env.run('--repo', env.worktree, '--check-vercel-link', '--non-interactive')
      )

      expect(process.exitCode).toBeUndefined()
      expect(output.stdout.at(-1)).toMatch(/link ok$/)
      // The running env's lock is untouched.
      expect((yield* Effect.promise(() => stat(resolve(env.worktree, lock)))).isDirectory()).toBe(
        true
      )
    })
  )

  const swaps: ReadonlyArray<readonly [string, (worktree: string) => Promise<void>, string]> = [
    [
      'swapped the checkout for another one',
      async worktree => {
        await rename(worktree, `${worktree}-moved`)
        await symlink(join(worktree, '..', 'primary'), worktree)
      },
      'resolves elsewhere than before install'
    ],
    [
      'stopped ignoring .env.test',
      worktree => writeFile(join(worktree, '.gitignore'), '.env.local\n.vercel\n'),
      'refusing to write .env.test because it is not git-ignored'
    ]
  ]

  for (const [change, swap, message] of swaps) {
    it.live(`does not publish Vercel env files when an install script ${change}`, () =>
      Effect.gen(function* () {
        const env = yield* fixture({ onInstall: worktree => Effect.promise(() => swap(worktree)) })

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(output.stderr.join('\n')).toContain(message)
        for (const checkout of [env.primary, env.worktree]) {
          const entries = yield* Effect.promise(() => readdir(checkout))
          expect(entries).not.toContain('.env.local')
          expect(entries).not.toContain('.env.test')
        }
      })
    )
  }

  it.live(
    'creates no lease, env file, or link in the other checkout when an install script swaps it (--env-conflict preserve --database)',
    () =>
      Effect.gen(function* () {
        const env = yield* fixture({
          onInstall: worktree =>
            Effect.promise(async () => {
              await rename(worktree, `${worktree}-moved`)
              await symlink(join(worktree, '..', 'primary'), worktree)
            })
        })
        const primaryLocal = `${profile}\nKEEP=primary\n`
        yield* Effect.promise(async () => {
          for (const checkout of [env.primary, env.worktree]) {
            await writeFile(join(checkout, '.env.local'), primaryLocal)
            await writeFile(join(checkout, '.env.test'), 'KEEP=test\n')
          }
        })

        const output = yield* captureOutput(
          env.run(
            '--repo',
            env.worktree,
            '--env-conflict',
            'preserve',
            '--database',
            '--non-interactive'
          )
        )

        expect(process.exitCode).toBe(2)
        expect(output.stderr.join('\n')).toContain('resolves elsewhere than before install')
        expect(env.invocations.map(invocation => invocation.command)).toEqual(['pnpm'])
        expect([...env.neon.branches.keys()]).toEqual(['parent'])
        expect(Option.isNone(yield* env.lease('default'))).toBe(true)
        expect(Option.isNone(yield* env.lease('test'))).toBe(true)
        const primaryFiles = yield* Effect.promise(async () => ({
          local: await readFile(join(env.primary, '.env.local'), 'utf8'),
          test: await readFile(join(env.primary, '.env.test'), 'utf8'),
          link: await readFile(join(env.primary, '.vercel', 'project.json'), 'utf8')
        }))
        expect(primaryFiles).toEqual({
          local: primaryLocal,
          test: 'KEEP=test\n',
          link: JSON.stringify({ orgId: 'team_1', projectId: 'prj_1' })
        })
      })
  )

  it.live('still fails a Vercel app without a lockfile', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ lockfile: false })

      yield* env.run('--repo', env.worktree, '--non-interactive', '--skip-setup')

      expect(process.exitCode).toBe(2)
    })
  )

  it.live('counts a dangling link symlink as Vercel configuration, never skipping it', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ linkPrimary: false })
      yield* Effect.promise(() =>
        symlink(join(env.primary, 'missing.json'), join(env.primary, '.vercel', 'project.json'))
      )

      yield* env.run('--repo', env.worktree, '--check-vercel-link', '--non-interactive')

      expect(process.exitCode).toBe(3)
    })
  )

  it.live('passes the link check for a checkout that is not a Vercel app', () =>
    Effect.gen(function* () {
      // Nothing is linked anywhere and, as in many tools, .vercel and env files are not ignored.
      const env = yield* fixture({ linkPrimary: false, gitignore: 'node_modules\n' })

      yield* env.run('--repo', env.worktree, '--check-vercel-link', '--non-interactive')

      expect(process.exitCode).toBeUndefined()
      expect(env.invocations).toEqual([])
      expect(yield* env.read('.vercel/project.json')).toBeUndefined()
    })
  )

  it.live('installs and runs setup, without Vercel or databases, when not a Vercel app', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { setup: ['pnpm build'] } },
        linkPrimary: false,
        gitignore: 'node_modules\n'
      })

      yield* env.run(
        '--repo',
        env.worktree,
        '--source',
        env.primary,
        '--database',
        '--non-interactive'
      )

      expect(process.exitCode).toBeUndefined()
      expect(env.invocations.some(invocation => invocation.command === 'vercel')).toBe(false)
      expect(env.invocations.find(invocation => invocation.command === 'pnpm')?.args).toEqual([
        'install',
        '--frozen-lockfile'
      ])
      expect(setupCommands(env.invocations)).toEqual(['pnpm build'])
      expect(yield* env.read('.env.local')).toBeUndefined()
      expect(yield* env.read('.env.test')).toBeUndefined()
      expect(Option.isNone(yield* env.lease('default'))).toBe(true)
      expect([...env.neon.branches.keys()]).toEqual(['parent'])
    })
  )

  it.live(
    'installs and runs setup for a Cloudflare app, ignoring --database without warnings',
    () =>
      Effect.gen(function* () {
        const env = yield* fixture({
          packageJson: {
            dependencies: { alchemy: '2.0.0' },
            provision: { setup: ['pnpm env:local'] }
          },
          files: { 'alchemy.run.ts': 'export {}\n' },
          linkPrimary: false,
          gitignore: 'node_modules\n'
        })

        const output = yield* captureOutput(
          env.run('--repo', env.worktree, '--database', '--non-interactive')
        )

        expect(process.exitCode).toBeUndefined()
        expect(env.invocations.some(invocation => invocation.command === 'vercel')).toBe(false)
        expect(env.invocations.find(invocation => invocation.command === 'pnpm')?.args).toEqual([
          'install',
          '--frozen-lockfile'
        ])
        expect(setupCommands(env.invocations)).toEqual(['pnpm env:local'])
        expect(yield* env.read('.env.local')).toBeUndefined()
        expect(yield* env.read('.env.test')).toBeUndefined()
        expect(Option.isNone(yield* env.lease('default'))).toBe(true)
        expect([...env.neon.branches.keys()]).toEqual(['parent'])
        expect(output.stderr).toEqual([])
        expect(output.stdout).toContainEqual(expect.stringContaining('--database ignored'))
        expect(output.stdout).toContainEqual(
          expect.stringContaining('platform:   cloudflare (alchemy.run.ts)')
        )
      })
  )

  it.live('passes the link check for a Cloudflare app', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        files: { 'wrangler.jsonc': '{}' },
        linkPrimary: false,
        gitignore: 'node_modules\n'
      })

      const output = yield* captureOutput(
        env.run('--repo', env.worktree, '--check-vercel-link', '--non-interactive')
      )

      expect(process.exitCode).toBeUndefined()
      expect(env.invocations).toEqual([])
      expect(output.stdout).toEqual([
        'provision env: Cloudflare app (wrangler.jsonc); nothing to link'
      ])
    })
  )

  it.live('never reads .env.local or .env.test for a Cloudflare app without provision.env', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { setup: ['pnpm env:local'] } },
        files: { 'alchemy.run.ts': '' },
        linkPrimary: false,
        gitignore: 'node_modules\n'
      })
      yield* Effect.promise(async () => {
        await symlink('/nonexistent/.env.test', join(env.worktree, '.env.test'))
        await symlink('/nonexistent/.env.local', join(env.worktree, '.env.local'))
      })

      yield* captureOutput(env.run('--repo', env.worktree, '--database', '--non-interactive'))

      expect(process.exitCode).toBeUndefined()
      expect(setupCommands(env.invocations)).toEqual(['pnpm env:local'])
    })
  )

  it.live('treats --skip-vercel --database on a Cloudflare app as install-only', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { setup: ['pnpm env:local'] } },
        files: { 'alchemy.run.ts': '' },
        linkPrimary: false,
        gitignore: 'node_modules\n'
      })

      const output = yield* captureOutput(
        env.run('--repo', env.worktree, '--skip-vercel', '--database', '--non-interactive')
      )

      expect(process.exitCode).toBeUndefined()
      expect(env.invocations.map(invocation => invocation.command)).toEqual(['pnpm'])
      expect(output.stdout).toContain(
        'provision env: Cloudflare app (alchemy.run.ts); --database ignored: --skip-vercel makes this an install-only run (no setup)'
      )
      expect(output.stdout).toContainEqual(expect.stringContaining('setup:      skipped'))
    })
  )

  it.live('fails a Cloudflare app without a lockfile', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        files: { 'alchemy.run.ts': '' },
        linkPrimary: false,
        lockfile: false
      })

      yield* env.run('--repo', env.worktree, '--non-interactive')

      expect(process.exitCode).toBe(2)
    })
  )

  it.live('keeps a Vercel-linked app with an Alchemy stack on Vercel', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { devDependencies: { alchemy: '2.0.0' } },
        files: { 'alchemy.run.ts': '' }
      })

      const output = yield* captureOutput(
        env.run('--repo', env.worktree, '--check-vercel-link', '--non-interactive')
      )

      expect(process.exitCode).toBeUndefined()
      expect(yield* env.read('.vercel/project.json')).toContain('prj_1')
      expect(output.stdout.at(-1)).toMatch(
        /^provision env: Vercel app \(Vercel link .*\); link ok$/
      )
      expect(output.stderr).toEqual([
        expect.stringMatching(
          /^provision env: notice: both Vercel \(Vercel link .*\) and Cloudflare \(alchemy\.run\.ts\) evidence; using vercel\. Declare package\.json "provision": \{ "platform": "vercel" \}/
        )
      ])
    })
  )

  it.live('follows provision.platform "cloudflare" even when a Vercel link exists', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { platform: 'cloudflare' } },
        files: { 'alchemy.run.ts': '' }
      })

      const output = yield* captureOutput(
        env.run('--repo', env.worktree, '--database', '--non-interactive')
      )

      // The override decides: no mixed-evidence notice.
      expect(output.stderr).toEqual([])

      expect(process.exitCode).toBeUndefined()
      expect(env.invocations.some(invocation => invocation.command === 'vercel')).toBe(false)
      expect(yield* env.read('.env.local')).toBeUndefined()
      expect(Option.isNone(yield* env.lease('default'))).toBe(true)
    })
  )

  it.live('skips the install without a lockfile when not a Vercel app', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ linkPrimary: false, lockfile: false })

      yield* env.run('--repo', env.worktree, '--database', '--non-interactive')

      expect(process.exitCode).toBeUndefined()
      expect(env.invocations).toEqual([])
    })
  )

  it.live('links --vercel-project by writing only the identity, never running vercel link', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ linkPrimary: false })

      yield* env.run(
        '--repo',
        env.worktree,
        '--vercel-project',
        'acme-web',
        '--non-interactive',
        '--skip-install',
        '--skip-setup'
      )

      expect(process.exitCode).toBeUndefined()
      expect(JSON.parse((yield* env.read('.vercel/project.json')) ?? '{}')).toEqual({
        projectId: 'prj_web',
        orgId: 'team_1',
        projectName: 'acme-web'
      })
      expect(env.invocations[0]?.args.slice(0, 2)).toEqual(['api', '/v9/projects/acme-web'])
      expect(env.invocations.some(invocation => invocation.args[0] === 'link')).toBe(false)
      expect(yield* env.read('.gitignore')).toBe('.env.local\n.env.test\n.vercel\n')
    })
  )

  it.live('links --vercel-project in an app subdirectory and rolls the link back on failure', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        appDir: 'apps/web',
        packageJson: { provision: { appDir: 'apps/web' } },
        linkPrimary: false,
        neon: { failCreation: 2 }
      })

      yield* env.run(
        '--repo',
        env.worktree,
        '--vercel-project',
        'acme-web',
        '--database',
        '--non-interactive',
        '--skip-install'
      )

      expect(process.exitCode).toBe(2)
      const lookup = env.invocations.find(invocation => invocation.args[0] === 'api')
      expect(lookup?.args.at(-1)).toBe(join(env.worktree, 'apps/web'))
      // The link existed (env pulls ran after it) and the failed allocation removed it again.
      expect(env.invocations.some(invocation => invocation.args[1] === 'pull')).toBe(true)
      expect(yield* env.read('.vercel/project.json')).toBeUndefined()
      expect(yield* Effect.promise(() => readFile(join(env.worktree, '.gitignore'), 'utf8'))).toBe(
        '.env.local\n.env.test\n.vercel\n'
      )
    })
  )

  it.live('fails without linking when --vercel-project is not in the current scope', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ linkPrimary: false })

      yield* env.run(
        '--repo',
        env.worktree,
        '--vercel-project',
        'missing-web',
        '--non-interactive',
        '--skip-install',
        '--skip-setup'
      )

      expect(process.exitCode).toBe(2)
      expect(yield* env.read('.vercel/project.json')).toBeUndefined()
    })
  )

  it.live('rolls back leases, env files, and the created link when allocation fails', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ neon: { failCreation: 2 } })
      yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), 'BEFORE=1\n'))

      yield* env.run('--repo', env.worktree, '--database', '--non-interactive', '--skip-install')

      expect(process.exitCode).toBe(2)
      expect(yield* env.read('.env.local')).toBe('BEFORE=1\n')
      expect(yield* env.read('.env.test')).toBeUndefined()
      expect(yield* env.read('.vercel/project.json')).toBeUndefined()
      expect(Option.isNone(yield* env.lease('default'))).toBe(true)
      expect(Option.isNone(yield* env.lease('test'))).toBe(true)
      expect([...env.neon.branches.keys()]).toEqual(['parent'])
      expect(setupCommands(env.invocations)).toEqual([])
    })
  )

  it.live('holds the checkout lock through setup, so retire refuses until setup ends', () =>
    Effect.gen(function* () {
      const during: Array<unknown> = []

      const env = yield* fixture({
        packageJson: { provision: { setup: ['pnpm env:local'] } },
        files: { 'alchemy.run.ts': '' },
        linkPrimary: false,
        onSetup: (context, command) =>
          Effect.gen(function* () {
            const output = yield* context.retire('--repo', realpathSync(context.worktree), '--json')
            during.push({
              command,
              exitCode: process.exitCode,
              result: JSON.parse(output.stdout.join('\n'))
            })
            process.exitCode = undefined

            return undefined
          })
      })

      yield* env.run('--repo', env.worktree, '--non-interactive')

      expect(process.exitCode).toBeUndefined()
      expect(during).toEqual([
        {
          command: 'pnpm env:local',
          exitCode: 2,
          result: expect.objectContaining({
            status: 'failed',
            reason: 'locked',
            error: expect.stringContaining('already using'),
            teardown: expect.objectContaining({ status: 'not-run' }),
            docker: expect.objectContaining({ status: 'not-run' })
          })
        }
      ])

      // Once env is done, the lock is free again.
      yield* env.run('--repo', env.worktree, '--non-interactive', '--skip-setup')
      expect(process.exitCode).toBeUndefined()
    })
  )

  it.live('lets provision db create in setup join the env run, while retire stays refused', () =>
    Effect.gen(function* () {
      const during: Array<unknown> = []
      // env and its setup's db create, seen as one host: env (pid 4242) is the creator's ancestor.
      const lockHost: LockHostShape = {
        pid: 4242,
        hostname: 'test-host',
        isAlive: pid => pid === 4242,
        processStart: pid => Effect.succeed(Option.some(`start-${pid}`)),
        ancestors: Effect.succeed({ kind: 'known', pids: [9000, 4242, 1] })
      }

      const env = yield* fixture({
        packageJson: { provision: { setup: ['pnpm db:create'] } },
        files: { 'alchemy.run.ts': '' },
        linkPrimary: false,
        lockHost,
        onSetup: context =>
          Effect.gen(function* () {
            const created = yield* context.db(
              'create',
              '--worktree',
              context.worktree,
              '--lease',
              'e2e',
              '--no-wait'
            )
            during.push({ created: process.exitCode, stderr: created.stderr })
            const retired = yield* context.retire(
              '--repo',
              realpathSync(context.worktree),
              '--json'
            )
            during.push({
              retired: process.exitCode,
              result: JSON.parse(retired.stdout.join('\n'))
            })
            process.exitCode = undefined

            return undefined
          })
      })
      yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), `${profile}\n`))

      yield* env.run('--repo', env.worktree, '--non-interactive')

      expect(process.exitCode).toBeUndefined()
      expect(during).toEqual([
        { created: undefined, stderr: [] },
        { retired: 2, result: expect.objectContaining({ reason: 'locked' }) }
      ])
      expect(Option.isSome(yield* env.lease('e2e'))).toBe(true)

      // The lock is gone once env is done.
      yield* env.run('--repo', env.worktree, '--non-interactive', '--skip-setup')
      expect(process.exitCode).toBeUndefined()
    })
  )

  it.live('keeps env files and leases and frees the lock when setup fails', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { setup: ['pnpm db:migrate'] } },
        onSetup: () => Effect.succeed({ exitCode: 1 })
      })

      yield* env.run('--repo', env.worktree, '--database', '--non-interactive', '--skip-install')

      expect(process.exitCode).toBe(2)
      expect(yield* env.read('.env.local')).toContain('API_URL=https://dev')
      expect(Option.isSome(yield* env.lease('default'))).toBe(true)
      expect(Option.isSome(yield* env.lease('test'))).toBe(true)

      process.exitCode = undefined
      yield* env.run('--repo', env.worktree, '--non-interactive', '--skip-install', '--skip-setup')
      expect(process.exitCode).toBeUndefined()
    })
  )

  describe('provision.env (development values from 1Password)', () => {
    const devToken = `ops_${'t'.repeat(40)}`
    const secret = 'dev-secret-value-9f8e7d'

    /** A Cloudflare app (not ignored: only .env.local) whose item holds development values. */
    const withToken: DevAuthHost = {
      env: { OP_SERVICE_ACCOUNT_TOKEN: devToken },
      platform: 'linux'
    }

    const cloudflareWithEnv = (extra: Partial<Fixture> = {}) =>
      fixture({
        host: withToken,
        packageJson: {
          provision: { env: 'op://dev/acme-app', setup: ['pnpm env:local'] }
        },
        files: { 'alchemy.run.ts': '' },
        linkPrimary: false,
        gitignore: 'node_modules\n.env.local\n',
        onePassword: {
          notes: 'how to rotate these',
          fields: [
            { title: 'RESEND_API_KEY', value: secret },
            { title: 'PUBLIC_URL', kind: 'text', value: 'https://dev.example.test' },
            { title: 'GREETING', kind: 'text', value: 'hello world' },
            { title: 'not a variable', value: 'x' },
            { title: 'EMPTY_ONE', value: '' },
            { title: 'otp', kind: 'other', value: '123456' }
          ]
        },
        ...extra
      })

    const existing = [
      '# per-checkout values written by the repository',
      'DEV_DB_PORT=25939',
      'BETTER_AUTH_SECRET=generated-locally',
      '',
      'PUBLIC_URL=https://old.example.test',
      ''
    ].join('\n')

    it.live('merges the item into .env.local before setup, keeping every other line', () =>
      Effect.gen(function* () {
        const seenBySetup: Array<string | undefined> = []

        const env = yield* cloudflareWithEnv({
          onSetup: context =>
            Effect.promise(() =>
              readFile(join(context.worktree, '.env.local'), 'utf8').then(content => {
                seenBySetup.push(content)

                return undefined
              })
            )
        })
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), existing))

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        const expected = [
          '# per-checkout values written by the repository',
          'DEV_DB_PORT=25939',
          'BETTER_AUTH_SECRET=generated-locally',
          '',
          'PUBLIC_URL=https://dev.example.test',
          `RESEND_API_KEY=${secret}`,
          "GREETING='hello world'",
          ''
        ].join('\n')
        expect(yield* env.read('.env.local')).toBe(expected)
        expect(seenBySetup).toEqual([expected])
        expect(env.onePassword.reads).toEqual([{ reference: 'op://dev/acme-app', auth: 'token' }])

        const mode = yield* Effect.promise(() => stat(join(env.worktree, '.env.local')))
        expect(mode.mode & 0o777).toBe(0o600)

        const printed = [...output.stdout, ...output.stderr].join('\n')
        expect(printed).not.toContain(secret)
        expect(printed).not.toContain(devToken)
        expect(printed).not.toContain('dev.example.test')
        expect(output.stdout).toContain(
          'provision env: added from op://dev/acme-app: RESEND_API_KEY, GREETING'
        )
        expect(output.stdout).toContain('provision env: updated from op://dev/acme-app: PUBLIC_URL')
        expect(output.stdout).toContainEqual(
          expect.stringContaining('dev values: op://dev/acme-app (2 added, 1 updated)')
        )
        expect(output.stderr).toEqual([
          'provision env: notice: op://dev/acme-app: ignored the notes (not a field)',
          'provision env: notice: op://dev/acme-app: ignored "not a variable" (not a variable name)',
          'provision env: notice: op://dev/acme-app: ignored "EMPTY_ONE" (empty)',
          'provision env: notice: op://dev/acme-app: ignored "otp" (not a text or concealed field)'
        ])

        // A rerun changes nothing.
        const rerun = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))
        expect(yield* env.read('.env.local')).toBe(expected)
        expect(rerun.stdout).toContainEqual(
          expect.stringContaining('dev values: op://dev/acme-app (3 unchanged)')
        )
      })
    )

    it.live('creates .env.local when the checkout has none', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv()

        yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(yield* env.read('.env.local')).toBe(
          `RESEND_API_KEY=${secret}\nPUBLIC_URL=https://dev.example.test\nGREETING='hello world'\n`
        )
      })
    )

    it.live('keeps existing values with --env-conflict=preserve, adding only missing keys', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv()
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), existing))

        yield* captureOutput(
          env.run('--repo', env.worktree, '--non-interactive', '--env-conflict', 'preserve')
        )

        expect(process.exitCode).toBeUndefined()
        const local = yield* env.read('.env.local')
        expect(local).toContain('PUBLIC_URL=https://old.example.test')
        expect(local).toContain(`RESEND_API_KEY=${secret}`)
      })
    )

    it.live('stops before setup with --env-conflict=error when a value differs', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv()
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), existing))

        yield* captureOutput(
          env.run('--repo', env.worktree, '--non-interactive', '--env-conflict', 'error')
        )

        expect(process.exitCode).toBe(2)
        expect(yield* env.read('.env.local')).toBe(existing)
        expect(setupCommands(env.invocations)).toEqual([])
      })
    )

    it.live('discovers named tokens before ambient or unnamed credentials and fails closed', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({ onePassword: 'unreachable' })
        const dir = join(env.configHome, 'provision')
        const save = (suffix: string, value: string) =>
          Effect.promise(() =>
            writeFile(join(dir, `dev-service-account${suffix}.token`), value, { mode: 0o600 })
          )
        yield* Effect.promise(() => mkdir(dir, { recursive: true }))
        yield* save('', devToken)
        yield* save('-acme', devToken)
        const pull = captureOutput(env.run('--repo', env.worktree, '--non-interactive'))
        expect((yield* pull).stderr.join('\n')).toContain('status --account acme')
        expect(env.onePassword.reads).toEqual([{ reference: 'op://dev/acme-app', auth: 'named' }])
        yield* save('-other', 'invalid')
        expect((yield* pull).stderr.join('\n')).toContain('set --account other')
        expect(env.onePassword.reads).toHaveLength(1)
      })
    )

    it.live('never uses ambient credentials for a missing named account', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          packageJson: { provision: { env: 'op://dev/acme-app', envAccount: 'acme' } }
        })
        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))
        expect(env.onePassword.reads).toEqual([])
        expect(output.stderr.join('\n')).toContain('provision config dev-token set --account acme')
      })
    )

    it.live('warns, skips the pull, and still runs setup without a token', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({ host: { env: {}, platform: 'linux' } })

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(env.onePassword.reads).toEqual([])
        expect(yield* env.read('.env.local')).toBeUndefined()
        expect(setupCommands(env.invocations)).toEqual(['pnpm env:local'])
        expect(output.stderr).toEqual([
          expect.stringMatching(
            /^provision env: warning: development values from op:\/\/dev\/acme-app not pulled \(.*\); a human can run: provision config dev-token set$/
          )
        ])
        expect(output.stdout).toContainEqual(
          expect.stringContaining('dev values: skipped (no 1Password credentials)')
        )
      })
    )

    it.live('warns and still runs setup when 1Password cannot be read', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({ onePassword: 'unreachable' })

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(setupCommands(env.invocations)).toEqual(['pnpm env:local'])
        expect(output.stderr.join('\n')).toContain('network unreachable')
        expect(output.stderr.join('\n')).not.toContain(devToken)
      })
    )

    it.live('fails on two fields with the same name', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onePassword: {
            fields: [
              { title: 'API_KEY', value: 'a' },
              { title: 'API_KEY', value: 'b' }
            ]
          }
        })

        yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(yield* env.read('.env.local')).toBeUndefined()
        expect(setupCommands(env.invocations)).toEqual([])
      })
    )

    it.live('refuses to write values into an .env.local Git would track', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({ gitignore: 'node_modules\n' })

        yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(env.onePassword.reads).toEqual([])
        expect(env.invocations).toEqual([])
      })
    )

    it.live('pulls nothing in install-only runs', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv()

        yield* captureOutput(env.run('--repo', env.worktree, '--skip-vercel', '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(env.onePassword.reads).toEqual([])
      })
    )

    it.live('never writes ALLOW_E2E_DATABASE_RESET into .env.local', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onePassword: {
            fields: [
              { title: 'ALLOW_E2E_DATABASE_RESET', value: '1' },
              { title: 'API_KEY', value: 'abc' }
            ]
          }
        })

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(yield* env.read('.env.local')).toBe('API_KEY=abc\n')
        expect(output.stderr.join('\n')).toContain('ALLOW_E2E_DATABASE_RESET')
        expect(setupCommands(env.invocations)).toEqual(['pnpm env:local'])
      })
    )

    it.live('refuses to write when an install script stopped ignoring .env.local', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onInstall: worktree =>
            Effect.promise(() => writeFile(join(worktree, '.gitignore'), 'node_modules\n'))
        })
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), existing))

        yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(yield* env.read('.env.local')).toBe(existing)
        expect(setupCommands(env.invocations)).toEqual([])
      })
    )

    it.live('refuses to write when an install script swapped the checkout for another one', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onInstall: worktree =>
            Effect.promise(async () => {
              await rename(worktree, `${worktree}-moved`)
              await symlink(join(worktree, '..', 'primary'), worktree)
            })
        })
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), existing))

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(output.stderr.at(-1)).toContain('resolves elsewhere than before install')
        expect(yield* Effect.promise(() => readdir(env.primary))).not.toContain('.env.local')
        expect(
          yield* Effect.promise(() => readFile(join(`${env.worktree}-moved`, '.env.local'), 'utf8'))
        ).toBe(existing)
        expect(setupCommands(env.invocations)).toEqual([])
      })
    )

    it.live('makes an existing .env.local private even when no value changes', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onePassword: {
            fields: [{ title: 'PUBLIC_URL', kind: 'text', value: 'https://old.example.test' }]
          }
        })
        const file = join(env.worktree, '.env.local')
        yield* Effect.promise(async () => {
          await writeFile(file, existing)
          await chmod(file, 0o644)
        })

        yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(yield* env.read('.env.local')).toBe(existing)
        expect((yield* Effect.promise(() => stat(file))).mode & 0o777).toBe(0o600)
      })
    )

    it.live('fails on an exported reset consent in .env.local, making the file private', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv()
        const file = join(env.worktree, '.env.local')
        const content = 'export ALLOW_E2E_DATABASE_RESET=1\n'
        yield* Effect.promise(async () => {
          await writeFile(file, content)
          await chmod(file, 0o644)
        })

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(output.stderr.at(-1)).toContain('ALLOW_E2E_DATABASE_RESET is forbidden')
        expect(yield* env.read('.env.local')).toBe(content)
        expect((yield* Effect.promise(() => stat(file))).mode & 0o777).toBe(0o600)
        expect(setupCommands(env.invocations)).toEqual([])
      })
    )

    it.live('does not mistake a quoted line inside a multi-line value for the reset consent', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onePassword: { fields: [{ title: 'API_KEY', value: 'abc' }] }
        })
        const content = 'NOTE="first\nALLOW_E2E_DATABASE_RESET=1\nlast"\n'
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), content))

        yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(yield* env.read('.env.local')).toBe(`${content}API_KEY=abc\n`)
      })
    )

    it.live('makes .env.local private even when the merge is refused', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onePassword: { fields: [{ title: 'K', value: 'new' }] }
        })
        const file = join(env.worktree, '.env.local')
        // Readers disagree in a way rewriting K would change (see env-merge tests).
        const content = "K='m\nF=\\'\n"
        yield* Effect.promise(async () => {
          await writeFile(file, content)
          await chmod(file, 0o640)
        })

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBeUndefined()
        expect(output.stderr.join('\n')).toContain('not merged')
        expect(yield* env.read('.env.local')).toBe(content)
        expect((yield* Effect.promise(() => stat(file))).mode & 0o777).toBe(0o600)
      })
    )

    it.live('still fails on a reset consent in .env.local when the merge is refused', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onePassword: { fields: [{ title: 'K', value: 'new' }] }
        })
        const content = "K='m\nF=\\'\nALLOW_E2E_DATABASE_RESET=1\n"
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), content))

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(output.stderr.join('\n')).toContain('not merged')
        expect(output.stderr.at(-1)).toContain('ALLOW_E2E_DATABASE_RESET is forbidden')
        expect(yield* env.read('.env.local')).toBe(content)
        expect(setupCommands(env.invocations)).toEqual([])
      })
    )

    it.live('skips an unwritable value before --env-conflict=error decides about it', () =>
      Effect.gen(function* () {
        const env = yield* cloudflareWithEnv({
          onePassword: {
            fields: [
              { title: 'DOLLAR', value: 'a$b' },
              { title: 'API_KEY', value: 'abc' }
            ]
          }
        })
        yield* Effect.promise(() => writeFile(join(env.worktree, '.env.local'), 'DOLLAR=mine\n'))

        const output = yield* captureOutput(
          env.run('--repo', env.worktree, '--non-interactive', '--env-conflict', 'error')
        )

        expect(process.exitCode).toBeUndefined()
        expect(output.stderr.join('\n')).toContain(
          'DOLLAR from op://dev/acme-app cannot be written'
        )
        expect(yield* env.read('.env.local')).toBe('DOLLAR=mine\nAPI_KEY=abc\n')
        expect(setupCommands(env.invocations)).toEqual(['pnpm env:local'])
      })
    )

    it.live('refuses provision.env for a Vercel app before any change', () =>
      Effect.gen(function* () {
        const env = yield* fixture({ packageJson: { provision: { env: 'op://dev/acme-app' } } })

        const output = yield* captureOutput(env.run('--repo', env.worktree, '--non-interactive'))

        expect(process.exitCode).toBe(2)
        expect(output.stderr.at(-1)).toContain('whose development values come from Vercel')
        expect(env.invocations).toEqual([])
        expect(env.onePassword.reads).toEqual([])
      })
    )
  })

  it.live('skips env, databases, and setup for install-only runs', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ packageJson: { provision: { setup: ['pnpm db:migrate'] } } })

      yield* env.run('--repo', env.worktree, '--skip-vercel', '--non-interactive')

      expect(process.exitCode).toBeUndefined()
      expect(env.invocations.map(invocation => invocation.command)).toEqual(['pnpm'])
      expect(yield* env.read('.env.local')).toBeUndefined()
    })
  )

  it.live('fails before any mutation on legacy package.json keys', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ packageJson: { worktree: { setup: ['pnpm db:migrate'] } } })

      yield* env.run('--repo', env.worktree, '--non-interactive')

      expect(process.exitCode).toBe(2)
      expect(env.invocations).toEqual([])
    })
  )

  it.live('fails before any mutation on an invalid provision key', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ packageJson: { provision: { setup: ['  '] } } })

      yield* env.run('--repo', env.worktree, '--non-interactive')

      expect(process.exitCode).toBe(2)
      expect(env.invocations).toEqual([])
    })
  )

  it.live('preserves existing env files on request and still runs setup', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ packageJson: { provision: { setup: ['pnpm db:migrate'] } } })

      yield* Effect.promise(async () => {
        await writeFile(join(env.worktree, '.env.local'), 'KEEP=local\n')
        await writeFile(join(env.worktree, '.env.test'), 'KEEP=test\n')
      })

      yield* env.run('--repo', env.worktree, '--env-conflict', 'preserve', '--skip-install')

      expect(process.exitCode).toBeUndefined()
      expect(yield* env.read('.env.local')).toBe('KEEP=local\n')
      expect(env.invocations.some(invocation => invocation.command === 'vercel')).toBe(false)
      expect(setupCommands(env.invocations)).toEqual(['pnpm db:migrate'])
    })
  )
})
