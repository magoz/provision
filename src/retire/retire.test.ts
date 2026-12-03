import { execFileSync } from 'node:child_process'
import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option, Predicate } from 'effect'
import { Command } from 'effect/cli'
import { dbCommand } from '../db/commands.ts'
import { readLease } from '../db/lease.ts'
import { captureOutput } from '../testing/console.ts'
import { fakeNeon } from '../testing/fake-neon.ts'
import { scriptedProcessLayer, type Invocation } from '../testing/scripted-process.ts'
import { dbEnvironmentLayer, temporaryDirectory } from '../testing/temporary.ts'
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
  /** `docker ps` exits 1, as the CLI does when the daemon is down. */
  readonly unreachable?: boolean
  readonly failRemoval?: 'containers' | 'volumes'
}

/** What a step saw when it ran, to prove the order of teardown, Docker, and leases. */
interface Observation {
  readonly step: string
  readonly containers: number
  readonly branches: number
}

const labelled = <A extends { readonly label: string | undefined }>(items: ReadonlyArray<A>) =>
  items.filter(item => item.label !== undefined)

/** An in-memory Docker that answers like the CLI, label filter by key only (as we query it). */
const fakeDocker = (
  options: DockerOptions,
  observe: (step: string) => void,
  containers: Array<FakeContainer>,
  volumes: Array<FakeVolume>
) => {
  return (invocation: Invocation) => {
    const [verb, action, ...rest] = invocation.args

    if (verb === 'ps') {
      observe('docker ps')
      if (options.unreachable === true) return { exitCode: 1 }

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
      if (options.failRemoval === 'containers') return { exitCode: 1 }
      const ids = [action, ...rest].filter(arg => arg !== undefined && !arg.startsWith('--'))

      for (const id of ids) {
        const index = containers.findIndex(container => container.id === id)
        if (index >= 0) containers.splice(index, 1)
      }

      return undefined
    }

    if (verb === 'volume' && action === 'rm') {
      if (options.failRemoval === 'volumes') return { exitCode: 1 }

      for (const name of rest) {
        const index = volumes.findIndex(volume => volume.name === name)
        if (index >= 0) volumes.splice(index, 1)
      }

      return undefined
    }

    return { exitCode: 1 }
  }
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
      { id: 'c5', name: 'unlabelled', label: undefined }
    ]

    const volumes: Array<FakeVolume> = [
      { name: 'feature-data', label: worktree },
      { name: 'feature-other-data', label: `${worktree}-other` },
      { name: 'primary-data', label: primary }
    ]

    const observe = (step: string) => {
      observations.push({ step, containers: containers.length, branches: neon.branches.size })
    }

    const docker = fakeDocker(options.docker ?? {}, observe, containers, volumes)
    const invocations: Array<Invocation> = []

    const script = (invocation: Invocation) => {
      if (invocation.command === 'docker') return docker(invocation)

      if (invocation.args[0] === '-lc') {
        const command = invocation.args[1] ?? ''
        observe(`teardown ${command}`)

        if (options.failingTeardown?.includes(command) === true) return { exitCode: 1 }

        return options.teardownRemovesEnv === true
          ? Effect.promise(() => rm(join(worktree, '.env.local'))).pipe(Effect.as(undefined))
          : undefined
      }

      return { exitCode: 127 }
    }

    const layer = Layer.mergeAll(
      scriptedProcessLayer(script, invocations),
      dbEnvironmentLayer({ configHome, stateHome }),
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

    return {
      primary,
      worktree,
      neon,
      containers,
      volumes,
      observations,
      invocations,
      retire,
      lease
    }
  })

const parse = (stdout: ReadonlyArray<string>): unknown => JSON.parse(stdout.join('\n'))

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
          containers: [{ id: 'c1', name: 'feature-pg' }],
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
        { step: 'teardown pnpm env:local down', containers: 5, branches: 5 },
        { step: 'teardown pnpm dev:stop', containers: 5, branches: 5 },
        { step: 'docker ps', containers: 5, branches: 5 }
      ])

      const teardown = env.invocations.filter(invocation => invocation.args[0] === '-lc')
      expect(teardown.map(invocation => invocation.cwd)).toEqual([env.worktree, env.worktree])
      expect(teardown.every(invocation => invocation.stdoutToStderr && invocation.closeStdin)).toBe(
        true
      )

      const removal = env.invocations.find(invocation => invocation.args[0] === 'rm')
      expect(removal?.args).toEqual(['rm', '--force', '--volumes', 'c1'])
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
      const env = yield* fixture({ docker: { unreachable: true }, leases: ['default'] })

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBeUndefined()
      expect(parse(output.stdout)).toMatchObject({
        status: 'retired',
        docker: { status: 'unchecked', reason: 'the Docker daemon did not answer' },
        leases: { status: 'checked', released: [{ lease: 'default', status: 'released' }] }
      })
      expect(env.invocations.map(invocation => invocation.args[0])).toEqual(['ps'])
    })
  )

  for (const failRemoval of ['containers', 'volumes'] as const) {
    it.live(`fails, keeping the leases, when Docker cannot remove ${failRemoval}`, () =>
      Effect.gen(function* () {
        const env = yield* fixture({ docker: { failRemoval }, leases: ['default'] })

        const output = yield* env.retire('--repo', env.worktree, '--json')

        expect(process.exitCode).toBe(2)
        expect(parse(output.stdout)).toMatchObject({
          status: 'failed',
          reason: 'docker-failed',
          docker: {
            status: 'failed',
            containers: failRemoval === 'volumes' ? [{ id: 'c1', name: 'feature-pg' }] : []
          },
          leases: { status: 'not-run', released: [] }
        })
        expect(output.stderr.at(-1)).toMatch(/^provision retire: docker: docker .*rm failed/)
        expect(Option.isSome(yield* env.lease(env.worktree, 'default'))).toBe(true)
      })
    )
  }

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
        docker: { status: 'checked', containers: [{ id: 'c1', name: 'feature-pg' }] },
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
      expect(env.containers).toHaveLength(5)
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
      expect(env.containers).toHaveLength(5)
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
      yield* Effect.promise(() => mkdir(resolve(env.worktree, gitPath)))

      const output = yield* env.retire('--repo', env.worktree, '--json')

      expect(process.exitCode).toBe(2)
      expect(parse(output.stdout)).toMatchObject({ status: 'failed', reason: 'locked' })
      expect(output.stderr.at(-1)).toContain('already using')
      expect(env.invocations).toEqual([])
    })
  )
})
