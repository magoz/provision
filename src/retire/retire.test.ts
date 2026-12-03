import { execFileSync } from 'node:child_process'
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { hostname } from 'node:os'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option, Predicate } from 'effect'
import { Command } from 'effect/cli'
import type { HttpClient } from 'effect/http'
import { dbCommand } from '../db/commands.ts'
import { DbEnvironment } from '../db/environment.ts'
import { readLease } from '../db/lease.ts'
import { createLease } from '../db/operations.ts'
import { captureOutput, type CapturedOutput } from '../testing/console.ts'
import { fakeNeon } from '../testing/fake-neon.ts'
import {
  scriptedProcessLayer,
  type Invocation,
  type ScriptResult
} from '../testing/scripted-process.ts'
import { temporaryDirectory } from '../testing/temporary.ts'
import { retireCommand } from './commands.ts'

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
  'SANDBOX_DB_PARENT_BRANCH_ID=parent',
  ''
].join('\n')

interface FakeContainer {
  readonly id: string
  readonly name: string
  readonly label: string | undefined
}

interface FakeVolume {
  readonly name: string
  readonly label: string | undefined
}

interface DockerOptions {
  /** `down`: `docker version` exits 1 (daemon not running); `missing`: no docker executable. */
  readonly daemon?: 'up' | 'down' | 'missing'
  /** The daemon answers `version` but the container listing fails. */
  readonly failListing?: boolean
}

/** What a step saw when it ran, to prove the order of teardown, Docker, and leases. */
interface Observation {
  readonly step: string
  readonly containers: number
  readonly branches: number
}

const labelled = <A extends { readonly label: string | undefined }>(items: ReadonlyArray<A>) =>
  items.filter(item => item.label !== undefined)

/**
 * An in-memory Docker that answers like the CLI, label filter by key only (as we query it).
 * Removing a container ID or volume name in `failing` exits 1.
 */
const fakeDocker = (
  options: DockerOptions,
  observe: (step: string) => void,
  containers: Array<FakeContainer>,
  volumes: Array<FakeVolume>,
  failing: ReadonlySet<string>
) => {
  return (invocation: Invocation): ScriptResult | undefined => {
    const [verb, action, ...rest] = invocation.args

    if (options.daemon === 'missing') return { fails: 'not-found' }

    if (verb === 'version') {
      observe('docker version')

      return options.daemon === 'down' ? { exitCode: 1 } : { stdout: '"29.0.0"' }
    }

    if (verb === 'ps') {
      if (options.failListing === true) return { exitCode: 1 }

      return {
        stdout: labelled(containers)
          .map(container => JSON.stringify([container.id, container.name, container.label]))
          .join('\n')
      }
    }

    if (verb === 'volume' && action === 'ls') {
      return {
        stdout: labelled(volumes)
          .map(volume => JSON.stringify([volume.name, volume.label]))
          .join('\n')
      }
    }

    if (verb === 'rm') {
      const ids = [action, ...rest].filter(arg => arg !== undefined && !arg.startsWith('--'))
      if (ids.length !== 1) return { exitCode: 2 }
      const [id] = ids
      if (id === undefined || failing.has(id)) return { exitCode: 1 }
      const index = containers.findIndex(container => container.id === id)
      if (index >= 0) containers.splice(index, 1)

      return undefined
    }

    if (verb === 'volume' && action === 'rm') {
      if (rest.length !== 1) return { exitCode: 2 }
      const [name] = rest
      if (name === undefined || failing.has(name)) return { exitCode: 1 }
      const index = volumes.findIndex(volume => volume.name === name)
      if (index >= 0) volumes.splice(index, 1)

      return undefined
    }

    return { exitCode: 1 }
  }
}

interface TeardownContext {
  readonly worktree: string
  /** `provision db create` on the worktree, as a concurrent caller would run it. */
  readonly createStandalone: (lease: string) => Effect.Effect<CapturedOutput>
  /** Creates a lease without the checkout lock (as `env` does internally, under its own lock). */
  readonly createUnlocked: (lease: string) => Effect.Effect<void>
}

interface Fixture {
  readonly packageJson?: Record<string, unknown>
  readonly docker?: DockerOptions
  /** Teardown commands that exit non-zero. */
  readonly failingTeardown?: ReadonlyArray<string>
  /** Lease names created for the worktree before retiring it. */
  readonly leases?: ReadonlyArray<string>
  /** Teardown deletes the worktree's `.env.local` (and with it the Neon profile). */
  readonly teardownRemovesEnv?: boolean
  /** Runs during each teardown command, after the built-in behaviours. */
  readonly onTeardown?: (context: TeardownContext) => Effect.Effect<void>
  /** Global auth (`NEON_AGENTS_SANDBOX_*`) for the same project, with its own key. */
  readonly globalAuth?: boolean
  /** Whether the macOS keychain may hold the global key (`security`, scripted as absent). */
  readonly keychain?: boolean
}

const globalAuth: Readonly<Record<string, string>> = {
  NEON_AGENTS_SANDBOX_API_KEY: 'global-key',
  NEON_AGENTS_SANDBOX_PROJECT_ID: 'project',
  NEON_AGENTS_SANDBOX_PARENT_BRANCH: 'parent'
}

const fixture = (options: Fixture = {}) =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory('provision-retire')
    // Canonical, like the paths callers pass (a temporary directory may sit behind a symlink).
    const base = yield* Effect.promise(() => realpath(root))
    const stateHome = yield* temporaryDirectory('provision-retire-state')
    const configHome = yield* temporaryDirectory('provision-retire-config')
    const primary = join(base, 'primary')
    const worktree = join(base, 'feature')

    yield* Effect.promise(async () => {
      await mkdir(primary)
      git(primary, 'init', '--quiet', '--initial-branch', 'main')
      git(primary, 'remote', 'add', 'origin', 'git@github.com:owner/repo.git')
      await writeFile(join(primary, '.gitignore'), '.env.local\n.env.test\n')
      await writeFile(
        join(primary, 'package.json'),
        JSON.stringify({ name: 'repo', ...options.packageJson })
      )
      git(primary, 'add', '.')
      git(primary, 'commit', '--quiet', '-m', 'init')
      git(primary, 'worktree', 'add', '--quiet', '-b', 'feature', worktree)
      await writeFile(join(worktree, '.env.local'), profile)
      await writeFile(join(primary, '.env.local'), profile)
    })

    const neon = fakeNeon('repo-dev')
    const observations: Array<Observation> = []

    const containers: Array<FakeContainer> = [
      { id: 'c1', name: 'feature-pg', label: worktree },
      { id: 'c2', name: 'feature-other-pg', label: `${worktree}-other` },
      { id: 'c3', name: 'feature-child-pg', label: join(worktree, 'apps') },
      { id: 'c4', name: 'primary-pg', label: primary },
      { id: 'c5', name: 'unlabelled', label: undefined },
      { id: 'c6', name: 'feature-cache', label: worktree }
    ]

    const volumes: Array<FakeVolume> = [
      { name: 'feature-data', label: worktree },
      { name: 'feature-other-data', label: `${worktree}-other` },
      { name: 'primary-data', label: primary }
    ]

    const observe = (step: string) => {
      observations.push({ step, containers: containers.length, branches: neon.branches.size })
    }

    const failing = new Set<string>()
    /** Every global-auth variable `provision` looked up. */
    const globalLookups: Array<string> = []
    const docker = fakeDocker(options.docker ?? {}, observe, containers, volumes, failing)
    const invocations: Array<Invocation> = []

    const context: TeardownContext = {
      worktree,
      createStandalone: lease =>
        db('create', '--worktree', worktree, '--lease', lease, '--no-wait').pipe(Effect.orDie),
      createUnlocked: lease =>
        createLease({
          worktree: Option.some(worktree),
          ttl: '1d',
          label: Option.none(),
          envFile: '.env.local',
          configEnvFile: Option.none(),
          leaseName: lease,
          keys: 'DATABASE_URL,DATABASE_URL_UNPOOLED',
          forceNew: false,
          noWait: true
        }).pipe(Effect.provide(layer), Effect.asVoid, Effect.orDie)
    }

    const script = (invocation: Invocation) => {
      if (invocation.command === 'docker') return docker(invocation)

      if (invocation.args[0] === '-lc') {
        const command = invocation.args[1] ?? ''
        observe(`teardown ${command}`)

        if (options.failingTeardown?.includes(command) === true) return { exitCode: 1 }

        return Effect.gen(function* () {
          if (options.teardownRemovesEnv === true) {
            yield* Effect.promise(() => rm(join(worktree, '.env.local'), { force: true }))
          }

          if (options.onTeardown !== undefined) yield* options.onTeardown(context)

          return undefined
        })
      }

      return { exitCode: 127 }
    }

    const layer: Layer.Layer<
      Layer.Success<ReturnType<typeof scriptedProcessLayer>> | DbEnvironment | HttpClient.HttpClient
    > = Layer.mergeAll(
      scriptedProcessLayer(script, invocations),
      Layer.succeed(DbEnvironment, {
        configDirectory: join(configHome, 'pi'),
        stateDirectory: join(stateHome, 'pi', 'sandbox-db'),
        variable: name => {
          globalLookups.push(name)

          return options.globalAuth === true ? globalAuth[name] : undefined
        },
        keychain: options.keychain === true
      }),
      neon.layer
    )

    const db = (...args: ReadonlyArray<string>) =>
      captureOutput(
        Command.runWith(dbCommand, { version: 'test' })(args).pipe(Effect.provide(layer))
      )

    for (const lease of options.leases ?? []) {
      yield* db('create', '--worktree', worktree, '--lease', lease, '--no-wait')
    }

    // Another checkout's lease must survive.
    yield* db('create', '--worktree', primary, '--lease', 'default', '--no-wait')

    const retire = (...args: ReadonlyArray<string>) =>
      captureOutput(
        Command.runWith(retireCommand, { version: 'test' })(args).pipe(Effect.provide(layer))
      )

    const lease = (checkout: string, name: string) =>
      readLease(checkout, name).pipe(Effect.provide(layer))

    invocations.length = 0

    const gitPath = (name: string) =>
      resolve(
        worktree,
        execFileSync('git', ['-C', worktree, 'rev-parse', '--git-path', name], {
          encoding: 'utf8'
        }).trim()
      )

    return {
      primary,
      worktree,
      neon,
      containers,
      volumes,
      failing,
      observations,
      invocations,
      retire,
      lease,
      db,
      gitPath,
      stateHome,
      globalLookups
    }
  })

const parse = (stdout: ReadonlyArray<string>): unknown => JSON.parse(stdout.join('\n'))

const exists = (file: string) =>
  Effect.promise(() =>
    stat(file).then(
      () => true,
      () => false
    )
  )

afterEach(() => {
  process.exitCode = undefined
})

describe('provision retire', () => {
  it.live('runs teardown, removes exactly the labelled resources, then releases every lease', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down', 'pnpm dev:stop'] } },
        leases: ['default', 'test', 'e2e']
      })

      expect(env.neon.branches.size).toBe(5)

      const output = yield* env.retire('--repo', env.worktree, '--json', '--non-interactive')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toEqual({
        status: 'retired',
        checkout: env.worktree,
        teardown: { status: 'ran', commands: 2 },
        docker: {
          status: 'checked',
          containers: [
            { id: 'c1', name: 'feature-pg' },
            { id: 'c6', name: 'feature-cache' }
          ],
          volumes: ['feature-data']
        },
        leases: {
          status: 'checked',
          released: [
            {
              lease: 'default',
              status: 'released',
              branch_name: expect.any(String),
              branch_id: 'br-1'
            },
            {
              lease: 'e2e',
              status: 'released',
              branch_name: expect.any(String),
              branch_id: 'br-3'
            },
            {
              lease: 'test',
              status: 'released',
              branch_name: expect.any(String),
              branch_id: 'br-2'
            }
          ]
        }
      })

      // Order: teardown while containers and branches exist, then Docker, then leases.
      expect(env.observations).toEqual([
        { step: 'teardown pnpm env:local down', containers: 6, branches: 5 },
        { step: 'teardown pnpm dev:stop', containers: 6, branches: 5 },
        { step: 'docker version', containers: 6, branches: 5 }
      ])

      const teardown = env.invocations.filter(invocation => invocation.args[0] === '-lc')
      expect(teardown.map(invocation => invocation.cwd)).toEqual([env.worktree, env.worktree])
      expect(teardown.every(invocation => invocation.stdoutToStderr && invocation.closeStdin)).toBe(
        true
      )

      const removals = env.invocations.filter(invocation => invocation.args[0] === 'rm')
      expect(removals.map(invocation => invocation.args)).toEqual([
        ['rm', '--force', '--volumes', 'c1'],
        ['rm', '--force', '--volumes', 'c6']
      ])
      expect(env.containers.map(container => container.id)).toEqual(['c2', 'c3', 'c4', 'c5'])
      expect(env.volumes.map(volume => volume.name)).toEqual(['feature-other-data', 'primary-data'])

      // Only the primary checkout's lease and branch remain.
      expect([...env.neon.branches.keys()]).toEqual(['parent', 'br-4'])
      expect(Option.isSome(yield* env.lease(env.primary, 'default'))).toBe(true)
      expect(Option.isNone(yield* env.lease(env.worktree, 'e2e'))).toBe(true)

      // The lease URLs are gone from the env file; the profile stays.
      const local = yield* Effect.promise(() => readFile(join(env.worktree, '.env.local'), 'utf8'))
      expect(local).toBe(profile)
    })
  )

  it.live('is idempotent: a rerun finds nothing left', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ leases: ['default'] })

      yield* env.retire('--repo', env.worktree)
      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toEqual({
        status: 'retired',
        checkout: env.worktree,
        teardown: { status: 'none', commands: 0 },
        docker: { status: 'checked', containers: [], volumes: [] },
        leases: { status: 'checked', released: [] }
      })
    })
  )

  it.live('reports Docker as unchecked when the daemon is unreachable, and still succeeds', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ docker: { daemon: 'down' }, leases: ['default'] })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({
        status: 'retired',
        docker: { status: 'unchecked', reason: 'the Docker daemon did not answer' },
        leases: { status: 'checked', released: [{ lease: 'default', status: 'released' }] }
      })
      expect(env.invocations.map(invocation => invocation.args[0])).toEqual(['version'])
    })
  )

  it.live('reports Docker as unchecked when docker is not installed', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ docker: { daemon: 'missing' } })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({
        status: 'retired',
        docker: { status: 'unchecked', reason: 'docker is not installed' }
      })
    })
  )

  it.live('fails when a reachable daemon cannot list containers', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ docker: { failListing: true }, leases: ['default'] })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({
        status: 'failed',
        reason: 'docker-failed',
        docker: { status: 'failed', reason: 'docker could not list containers' },
        leases: { status: 'not-run' }
      })
      expect(Option.isSome(yield* env.lease(env.worktree, 'default'))).toBe(true)
    })
  )

  it.live('removes each resource on its own and reports exactly what went', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ leases: ['default'] })
      env.failing.add('c1')

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({
        status: 'failed',
        reason: 'docker-failed',
        docker: {
          status: 'failed',
          reason: 'docker rm failed for feature-pg',
          containers: [{ id: 'c6', name: 'feature-cache' }],
          volumes: ['feature-data']
        },
        leases: { status: 'not-run', released: [] }
      })
      expect(Option.isSome(yield* env.lease(env.worktree, 'default'))).toBe(true)
    })
  )

  it.live('names a volume Docker cannot remove', () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      env.failing.add('feature-data')

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({
        docker: {
          status: 'failed',
          reason: 'docker volume rm failed for feature-data',
          containers: [
            { id: 'c1', name: 'feature-pg' },
            { id: 'c6', name: 'feature-cache' }
          ],
          volumes: []
        }
      })
    })
  )

  it.live('resumes after teardown removed .env.local and a later step failed', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        teardownRemovesEnv: true,
        leases: ['default', 'test']
      })
      env.failing.add('c1')

      const first = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(first.stdout)).toMatchObject({ status: 'failed', reason: 'docker-failed' })
      // The profiles that release the leases survived teardown, privately, in the Git directory.
      const saved = env.gitPath('provision-retire.json')
      expect((yield* Effect.promise(() => stat(saved))).mode & 0o777).toBe(0o600)
      expect(yield* Effect.promise(() => readFile(saved, 'utf8'))).toContain('"default"')
      process.exitCode = undefined
      env.failing.clear()

      const second = yield* env.retire('--repo', env.worktree, '--json', '--skip-teardown')

      expect(process.exitCode).toBeUndefined()
      expect(parse(second.stdout)).toMatchObject({
        status: 'retired',
        teardown: { status: 'skipped' },
        leases: {
          status: 'checked',
          released: [
            { lease: 'default', status: 'released' },
            { lease: 'test', status: 'released' }
          ]
        }
      })
      expect([...env.neon.branches.keys()]).toEqual(['parent', 'br-3'])
      expect(
        yield* Effect.promise(() =>
          stat(saved).then(
            () => true,
            () => false
          )
        )
      ).toBe(false)
    })
  )

  it.live(
    'prefers the saved profile over global auth once .env.local is gone, never reading it',
    () =>
      Effect.gen(function* () {
        const env = yield* fixture({
          packageJson: { provision: { teardown: ['pnpm env:local down'] } },
          teardownRemovesEnv: true,
          leases: ['default'],
          globalAuth: true,
          keychain: true
        })
        env.failing.add('c1')

        yield* env.retire('--repo', env.worktree, '--json')
        expect(process.exitCode).toBe(2)
        process.exitCode = undefined
        env.failing.clear()

        const saved = env.gitPath('provision-retire.json')
        // An atomic write a SIGKILL interrupted: a private copy of the profiles, key included.
        const interrupted = `${saved}.4242.0a1b2c3d4e5f.tmp`
        yield* Effect.promise(() => writeFile(interrupted, '{}', { mode: 0o600 }))

        env.globalLookups.length = 0
        env.invocations.length = 0

        const second = yield* env.retire('--repo', env.worktree, '--json', '--skip-teardown')

        expect(process.exitCode).toBeUndefined()
        expect(parse(second.stdout)).toMatchObject({
          status: 'retired',
          leases: { released: [{ lease: 'default', status: 'released' }] }
        })
        // The lease's own profile released it, not the global key, which was never even read.
        expect(env.neon.deletedWith).toEqual(['project-key'])
        expect(env.globalLookups).toEqual([])
        expect(
          env.invocations.filter(
            invocation => invocation.command === 'security' || invocation.args.includes('security')
          )
        ).toEqual([])
        for (const file of [saved, interrupted]) {
          expect(yield* exists(file)).toBe(false)
        }
      })
  )

  it.live('removes stale saved state when no lease is recorded', () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      const saved = env.gitPath('provision-retire.json')
      const interrupted = `${saved}.4242.0a1b2c3d4e5f.tmp`
      yield* Effect.promise(async () => {
        await writeFile(saved, 'stale', { mode: 0o600 })
        await writeFile(interrupted, 'stale', { mode: 0o600 })
      })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({ status: 'retired' })
      for (const file of [saved, interrupted]) {
        expect(yield* exists(file)).toBe(false)
      }
    })
  )

  it.live.skipIf(process.getuid?.() === 0)(
    'reports a lock it cannot remove together with the failed step',
    () =>
      Effect.gen(function* () {
        const gitDirectories: Array<string> = []
        const env = yield* fixture({
          packageJson: { provision: { teardown: ['pnpm env:local down'] } },
          leases: ['default'],
          // Teardown makes the Git directory read-only, so the lock cannot be removed.
          onTeardown: context =>
            Effect.promise(async () => {
              const lock = execFileSync(
                'git',
                ['-C', context.worktree, 'rev-parse', '--git-path', 'provision-env.lock'],
                { encoding: 'utf8' }
              ).trim()
              const directory = dirname(resolve(context.worktree, lock))
              gitDirectories.push(directory)
              await chmod(directory, 0o500)
            })
        })
        // Runs before the temporary directories are removed.
        yield* Effect.addFinalizer(() =>
          Effect.promise(() =>
            Promise.all(gitDirectories.map(directory => chmod(directory, 0o755)))
          )
        )
        env.failing.add('c1')

        const output = yield* env.retire('--repo', env.worktree, '--json')

        expect(process.exitCode).toBe(2)
        expect(parse(output.stdout)).toMatchObject({
          status: 'failed',
          reason: 'docker-failed',
          error: expect.stringMatching(
            /^docker: docker rm failed for feature-pg; also cannot release provision lock /
          )
        })
      })
  )

  it.live('resumes after an interrupted run, rerunning teardown too', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        teardownRemovesEnv: true,
        leases: ['default']
      })
      env.failing.add('feature-data')

      yield* env.retire('--repo', env.worktree)
      expect(process.exitCode).toBe(2)
      process.exitCode = undefined
      env.failing.clear()

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({
        status: 'retired',
        teardown: { status: 'ran' },
        leases: { released: [{ lease: 'default', status: 'released' }] }
      })
    })
  )

  it.live('refuses before teardown when a lease record cannot be read', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        leases: ['default']
      })
      const leases = join(env.stateHome, 'pi', 'sandbox-db', 'leases')
      yield* Effect.promise(() => writeFile(join(leases, 'corrupt.json'), '{"version": 2'))

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({
        status: 'failed',
        reason: 'lease-records',
        teardown: { status: 'not-run' },
        error: expect.stringContaining('corrupt.json')
      })
      expect(env.invocations).toEqual([])
    })
  )

  it.live('refuses before teardown when a lease record is filed under another identity', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        leases: ['default']
      })
      const leases = join(env.stateHome, 'pi', 'sandbox-db', 'leases')
      const records = yield* Effect.promise(() => readdir(leases))
      const record = records.find(entry => entry.endsWith('.json')) ?? ''
      yield* Effect.promise(() => rename(join(leases, record), join(leases, 'copied.json')))

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({
        status: 'failed',
        reason: 'lease-records',
        teardown: { status: 'not-run' },
        error: expect.stringContaining('copied.json')
      })
      expect(env.invocations).toEqual([])
    })
  )

  it.live('refuses a standalone db create while it retires the checkout', () =>
    Effect.gen(function* () {
      const created: Array<CapturedOutput> = []
      const exitCodes: Array<typeof process.exitCode> = []
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        onTeardown: context =>
          context.createStandalone('late').pipe(
            Effect.map(output => {
              created.push(output)
              exitCodes.push(process.exitCode)
              process.exitCode = undefined
            })
          )
      })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({ status: 'retired' })
      expect(exitCodes).toEqual([2])
      expect(created[0]?.stderr.join('\n')).toContain('already using')
      expect(Option.isNone(yield* env.lease(env.worktree, 'late'))).toBe(true)
    })
  )

  it.live('releases a lease created behind the lock during teardown (re-listed after it)', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        onTeardown: context => context.createUnlocked('late')
      })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      // Recorded after the preflight listing, found by the re-list that starts the lease step.
      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({
        status: 'retired',
        leases: { released: [{ lease: 'late', status: 'released' }] }
      })
    })
  )

  // Root ignores directory permissions, so the lock could still be created.
  it.live.skipIf(process.getuid?.() === 0)(
    'reports a lock it cannot create as lock-failed, not locked',
    () =>
      Effect.gen(function* () {
        const env = yield* fixture()
        const gitDirectory = dirname(env.gitPath('provision-env.lock'))
        yield* Effect.acquireRelease(
          Effect.promise(() => chmod(gitDirectory, 0o500)),
          () => Effect.promise(() => chmod(gitDirectory, 0o755))
        )

        const output = yield* env.retire('--repo', env.worktree, '--json')

        expect(process.exitCode).toBe(2)
        expect(parse(output.stdout)).toMatchObject({ status: 'failed', reason: 'lock-failed' })
        expect(env.invocations).toEqual([])
      })
  )

  it.live('refuses a standalone db create while env or retire holds the checkout lock', () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      // A live provision env (this process) that is not an ancestor of the db create.
      yield* Effect.promise(async () => {
        await mkdir(env.gitPath('provision-env.lock'))
        await writeFile(
          join(env.gitPath('provision-env.lock'), 'owner.json'),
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

      const output = yield* env.db(
        'create',
        '--worktree',
        env.worktree,
        '--lease',
        'x',
        '--no-wait'
      )

      expect(process.exitCode).toBe(2)
      expect(output.stderr.join('\n')).toContain('already using')
      expect(Option.isNone(yield* env.lease(env.worktree, 'x'))).toBe(true)
    })
  )

  it.live('releases leases with profiles resolved before a teardown that deletes .env.local', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        teardownRemovesEnv: true,
        leases: ['default', 'test']
      })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({
        status: 'retired',
        teardown: { status: 'ran' },
        leases: {
          status: 'checked',
          released: [
            { lease: 'default', status: 'released' },
            { lease: 'test', status: 'released' }
          ]
        }
      })
      expect([...env.neon.branches.keys()]).toEqual(['parent', 'br-3'])
    })
  )

  it.live('refuses before teardown when a lease cannot be released', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        leases: ['default']
      })
      // The profile is gone and there is no global auth: nothing could release the lease.
      yield* Effect.promise(() => rm(join(env.worktree, '.env.local')))

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({
        status: 'failed',
        reason: 'lease-config',
        teardown: { status: 'not-run', commands: 1 },
        docker: { status: 'not-run' },
        leases: { status: 'not-run' },
        error: expect.stringContaining('lease default')
      })
      expect(env.invocations).toEqual([])
      expect(Option.isSome(yield* env.lease(env.worktree, 'default'))).toBe(true)
    })
  )

  it.live('skips a broken teardown on request and still cleans up', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down'] } },
        failingTeardown: ['pnpm env:local down'],
        leases: ['default']
      })

      const output = yield* env.retire('--repo', env.worktree, '--skip-teardown', '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({
        status: 'retired',
        teardown: { status: 'skipped', commands: 1 },
        docker: {
          status: 'checked',
          containers: [
            { id: 'c1', name: 'feature-pg' },
            { id: 'c6', name: 'feature-cache' }
          ]
        },
        leases: { status: 'checked', released: [{ lease: 'default', status: 'released' }] }
      })
      expect(env.invocations.some(invocation => invocation.args[0] === '-lc')).toBe(false)
    })
  )

  it.live('stops at a failed teardown command before touching Docker or leases', () =>
    Effect.gen(function* () {
      const env = yield* fixture({
        packageJson: { provision: { teardown: ['pnpm env:local down', 'pnpm never'] } },
        failingTeardown: ['pnpm env:local down'],
        leases: ['default']
      })

      const output = yield* env.retire('--repo', env.worktree)
      const json = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(json.stdout)).toMatchObject({
        status: 'failed',
        reason: 'teardown-failed',
        teardown: { status: 'failed', commands: 2 }
      })
      expect(
        env.invocations.filter(invocation => invocation.args[0] === '-lc').map(i => i.args[1])
      ).toEqual(['pnpm env:local down', 'pnpm env:local down'])
      expect(env.containers).toHaveLength(6)
      expect(Option.isSome(yield* env.lease(env.worktree, 'default'))).toBe(true)
      expect(output.stdout.join('\n')).toContain('teardown: failed')
      expect(output.stderr.at(-1)).toContain('teardown command failed')
      // Interactive by default: teardown inherits the terminal and prints to stdout.
      expect(env.invocations[0]?.closeStdin).toBe(false)
      expect(env.invocations[0]?.stdoutToStderr).toBe(false)
    })
  )

  it.live('refuses the primary checkout without changing anything', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ packageJson: { provision: { teardown: ['pnpm down'] } } })

      const output = yield* env.retire('--repo', env.primary, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({
        status: 'failed',
        checkout: env.primary,
        teardown: { status: 'not-run' },
        docker: { status: 'not-run' },
        leases: { status: 'not-run' },
        reason: 'primary',
        error: expect.stringContaining('refusing the primary checkout')
      })
      expect(env.invocations).toEqual([])
      expect(env.containers).toHaveLength(6)
    })
  )

  it.live('refuses paths that are not the canonical worktree root', () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      const link = `${env.worktree}-link`
      yield* Effect.promise(async () => {
        await symlink(env.worktree, link)
        await mkdir(join(env.worktree, 'apps'))
      })

      const plainFile = join(env.worktree, 'package.json')
      const outside = join(env.worktree, '..')

      const refused: ReadonlyArray<readonly [string, string]> = [
        ['feature', 'relative'],
        [`${env.worktree}/`, 'not-canonical'],
        [`${env.worktree}/apps/..`, 'not-canonical'],
        [link, 'not-canonical'],
        [join(env.worktree, 'apps'), 'subdirectory'],
        [`${env.worktree}-missing`, 'missing'],
        [plainFile, 'not-directory'],
        [outside, 'not-git'],
        [`${env.worktree}\nother`, 'invalid-path'],
        [env.primary, 'primary']
      ]

      const outcomes: Array<readonly [string, unknown, typeof process.exitCode]> = []

      for (const [path] of refused) {
        const output = yield* env.retire('--repo', path, '--json')
        const result: unknown = parse(output.stdout)
        outcomes.push([
          path,
          Predicate.hasProperty(result, 'reason') ? result.reason : undefined,
          process.exitCode
        ])
        process.exitCode = undefined
      }

      expect(outcomes).toEqual(refused.map(([path, reason]) => [path, reason, 2]))
      expect(env.invocations).toEqual([])
    })
  )

  it.live('fails before any change on an invalid teardown declaration', () =>
    Effect.gen(function* () {
      const env = yield* fixture({ packageJson: { provision: { teardown: 'pnpm down' } } })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({ status: 'failed', reason: 'invalid-config' })
      expect(env.invocations).toEqual([])
    })
  )

  it.live('refuses while provision env holds the checkout lock', () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      const gitPath = execFileSync(
        'git',
        ['-C', env.worktree, 'rev-parse', '--git-path', 'provision-env.lock'],
        { encoding: 'utf8' }
      ).trim()
      yield* Effect.promise(async () => {
        await mkdir(resolve(env.worktree, gitPath))
        await writeFile(
          join(resolve(env.worktree, gitPath), 'owner.json'),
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

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({ status: 'failed', reason: 'locked' })
      expect(output.stderr.at(-1)).toContain('already using')
      expect(env.invocations).toEqual([])
    })
  )
})
