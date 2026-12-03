import { execFileSync } from 'node:child_process'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Layer } from 'effect'
import { captureOutput } from '../testing/console.ts'
import { nodeTestLayer, temporaryDirectory } from '../testing/temporary.ts'
import {
  LockHost,
  acquireCheckoutLock,
  checkoutLockPath,
  releaseCheckoutLock,
  withCheckoutLock,
  withCheckoutLockForLeaseCreation,
  type LockHostShape
} from './checkout-lock.ts'

const envPid = 4242
const selfPid = 5151

/** This host: `alive` pids exist, and `ancestors` are this process's ancestors. */
const host = (alive: ReadonlyArray<number>, ancestors: ReadonlyArray<number>): LockHostShape => ({
  pid: selfPid,
  hostname: 'test-host',
  isAlive: pid => alive.includes(pid),
  ancestors: Effect.succeed(ancestors)
})

const exists = (file: string) =>
  Effect.promise(() =>
    stat(file).then(
      () => true,
      () => false
    )
  )

const checkout = Effect.gen(function* () {
  const repo = yield* temporaryDirectory('provision-lock')
  execFileSync('git', ['-C', repo, 'init', '--quiet'])
  const lock = resolve(
    repo,
    execFileSync('git', ['-C', repo, 'rev-parse', '--git-path', 'provision-env.lock'], {
      encoding: 'utf8'
    }).trim()
  )

  return { repo, lock }
})

/** A lock as `kind` would have left it, recorded by `pid` on `hostname`. */
const recordedLock = (lock: string, kind: string, pid: number, hostname = 'test-host') =>
  Effect.promise(async () => {
    await mkdir(lock)
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ kind, pid, host: hostname, startedAt: '2026-12-01T10:00:00.000Z' })
    )
  })

const run = <A, E>(
  hostShape: LockHostShape,
  effect: Effect.Effect<A, E, Layer.Success<typeof nodeTestLayer>>
) => effect.pipe(Effect.provide(Layer.merge(nodeTestLayer, Layer.succeed(LockHost, hostShape))))

describe('checkout lock', () => {
  it.live('records its holder and removes it with the lock', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const seen: Array<unknown> = []

      yield* run(
        host([], []),
        withCheckoutLock(
          repo,
          'retire',
          Effect.promise(async () => {
            seen.push(JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')))
            seen.push(((await stat(join(lock, 'owner.json'))).mode & 0o777).toString(8))
          })
        )
      )

      expect(seen).toEqual([
        { kind: 'retire', pid: selfPid, host: 'test-host', startedAt: expect.any(String) },
        '600'
      ])
      expect(yield* exists(lock)).toBe(false)
    })
  )

  it.live('lets db create join the live env run whose setup it runs in', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      yield* recordedLock(lock, 'env', envPid)
      const markers: Array<ReadonlyArray<string>> = []

      yield* run(
        host([envPid], [7000, envPid, 1]),
        withCheckoutLockForLeaseCreation(
          repo,
          Effect.promise(() => readdir(lock)).pipe(Effect.map(entries => markers.push(entries)))
        )
      )

      expect(markers).toEqual([
        expect.arrayContaining(['owner.json', expect.stringMatching(/^nested\.5151\.[0-9a-f]+$/)])
      ])
      // The env run still holds its lock; only the join is gone.
      expect(yield* Effect.promise(() => readdir(lock))).toEqual(['owner.json'])
    })
  )

  for (const [name, kind, pid, hostShape, otherHost, expected] of [
    [
      'a retire run, even an ancestor',
      'retire',
      envPid,
      host([envPid], [envPid]),
      false,
      /provision retire \(pid 4242, started .*\) is already using/
    ],
    [
      'an env run that is not an ancestor',
      'env',
      envPid,
      host([envPid], [7000]),
      false,
      /provision env \(pid 4242, started .*\) is already using/
    ],
    [
      'an env run on another host',
      'env',
      envPid,
      host([envPid], [envPid]),
      true,
      /pid 4242 on host other-host/
    ],
    [
      'a dead env run',
      'env',
      envPid,
      host([], [envPid]),
      false,
      /left a stale lock .*no longer running\. Remove the lock by hand, then rerun: rm -r '/
    ]
  ] as const) {
    it.live(`refuses db create while the lock is held by ${name}`, () =>
      Effect.gen(function* () {
        const { repo, lock } = yield* checkout
        yield* recordedLock(lock, kind, pid, otherHost ? 'other-host' : 'test-host')
        const ran: Array<boolean> = []

        const error = yield* run(
          hostShape,
          withCheckoutLockForLeaseCreation(
            repo,
            Effect.sync(() => ran.push(true))
          ).pipe(Effect.flip)
        )

        expect(error.reason).toBe('held')
        expect(error.message).toMatch(expected)
        expect(ran).toEqual([])
        // Never broken automatically; no join left behind.
        expect(yield* Effect.promise(() => readdir(lock))).toEqual(['owner.json'])
      })
    )
  }

  it.live('refuses db create when the lock records no holder', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      yield* Effect.promise(() => mkdir(lock))

      const error = yield* run(
        host([envPid], [envPid]),
        withCheckoutLockForLeaseCreation(repo, Effect.void).pipe(Effect.flip)
      )

      expect(error.message).toContain('is already using')
      expect(error.message).toContain('records no holder')
      expect(error.message).toContain(`rm -r '${lock}'`)
    })
  )

  it.live('refuses to join once the env run began releasing (its owner record is gone)', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const hostShape = host([envPid], [envPid])
      yield* run({ ...hostShape, pid: envPid }, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(() => rm(join(lock, 'owner.json')))

      const error = yield* run(
        hostShape,
        withCheckoutLockForLeaseCreation(repo, Effect.void).pipe(Effect.flip)
      )

      expect(error.reason).toBe('held')
      expect(yield* Effect.promise(() => readdir(lock))).toEqual([])
    })
  )

  it.live('waits for a joined db create before removing the lock', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const alive = [envPid, 6000]
      const hostShape: LockHostShape = {
        ...host([], []),
        pid: envPid,
        isAlive: pid => alive.includes(pid)
      }
      yield* run(hostShape, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(async () => {
        await mkdir(join(lock, 'nested.6000.aaaa'))
        // A join whose process died without removing its marker does not hold the lock.
        await mkdir(join(lock, 'nested.6001.bbbb'))
      })

      const output = yield* captureOutput(
        Effect.gen(function* () {
          const release = yield* Effect.forkChild(run(hostShape, releaseCheckoutLock(lock)))
          yield* Effect.sleep('400 millis')
          expect(yield* Effect.promise(() => readdir(lock))).toEqual(['nested.6000.aaaa'])

          yield* Effect.promise(() => rm(join(lock, 'nested.6000.aaaa'), { recursive: true }))
          yield* Fiber.join(release)
        })
      )

      expect(yield* exists(lock)).toBe(false)
      expect(output.stderr).toEqual([
        expect.stringContaining('waiting for provision db create (pid 6000)')
      ])
    })
  )

  it.live('resolves the lock inside the Git directory', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout

      expect(yield* run(host([], []), checkoutLockPath(repo))).toBe(lock)
    })
  )
})
