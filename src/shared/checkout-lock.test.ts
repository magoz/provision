import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Duration, Effect, Fiber, Layer, Option } from 'effect'
import { captureOutput } from '../testing/console.ts'
import { scriptedProcessLayer, type Invocation } from '../testing/scripted-process.ts'
import { nodeTestLayer, temporaryDirectory } from '../testing/temporary.ts'
import {
  LockHost,
  acquireCheckoutLock,
  checkoutLockPath,
  parseNestedMarker,
  parsePositiveInteger,
  procStatFields,
  psProcessStart,
  releaseCheckoutLock,
  walkAncestors,
  withCheckoutLock,
  withCheckoutLockForLeaseCreation,
  type Ancestry,
  type CheckoutLockError,
  type LockHostShape
} from './checkout-lock.ts'

const envPid = 4242
const selfPid = 5151

/** Every pid's start identity, unless a test says otherwise. */
const startOf = (pid: number) => `start-${pid}`

/**
 * This host: `alive` pids exist (started at `startOf(pid)`, or `starts[pid]`), and `ancestors`
 * are this process's ancestors.
 */
const host = (
  alive: ReadonlyArray<number>,
  ancestors: ReadonlyArray<number> | Ancestry,
  starts: Readonly<Record<number, string>> = {}
): LockHostShape => ({
  pid: selfPid,
  hostname: 'test-host',
  isAlive: pid => alive.includes(pid),
  processStart: pid => Effect.succeed(Option.some(starts[pid] ?? startOf(pid))),
  ancestors: Effect.succeed('kind' in ancestors ? ancestors : { kind: 'known', pids: ancestors })
})

const exists = (file: string) =>
  Effect.promise(() =>
    stat(file).then(
      () => true,
      () => false
    )
  )

const entries = (directory: string) =>
  Effect.promise(() => readdir(directory)).pipe(Effect.map(names => names.toSorted()))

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

/** A lock as `kind` would have left it, recorded by `pid` on `hostname`, in `file`. */
const recordedLock = (
  lock: string,
  kind: string,
  pid: number,
  hostname = 'test-host',
  file = 'owner.json'
) =>
  Effect.promise(async () => {
    await mkdir(lock)
    await writeFile(
      join(lock, file),
      JSON.stringify({
        kind,
        pid,
        processStart: startOf(pid),
        host: hostname,
        startedAt: '2026-12-01T10:00:00.000Z',
        token: 'another-acquisition'
      })
    )
  })

/** A `db create` join marker for `pid`, started at `start`. */
const marker = (pid: number, start = startOf(pid), random = 'aaaa') =>
  `nested.${pid}.${Buffer.from(start, 'utf8').toString('base64url')}.${random}`

const run = <A, E>(
  hostShape: LockHostShape,
  effect: Effect.Effect<A, E, Layer.Success<typeof nodeTestLayer>>
) => effect.pipe(Effect.provide(Layer.merge(nodeTestLayer, Layer.succeed(LockHost, hostShape))))

/** The refusal a `db create` gets on `lock`, seen from `hostShape`. */
const refusal = (repo: string, hostShape: LockHostShape) =>
  run(hostShape, withCheckoutLockForLeaseCreation(repo, Effect.void).pipe(Effect.flip))

describe('checkout lock', () => {
  it.live('records its holder and acquisition, and removes them with the lock', () =>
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
        {
          kind: 'retire',
          pid: selfPid,
          processStart: startOf(selfPid),
          host: 'test-host',
          startedAt: expect.any(String),
          token: expect.stringMatching(/^[0-9a-f]{32}$/)
        },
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
          entries(lock).pipe(Effect.map(names => markers.push(names)))
        )
      )

      expect(markers).toEqual([[expect.stringMatching(/^nested\.5151\./), 'owner.json']])
      expect(parseNestedMarker(markers[0]?.[0] ?? '')).toMatchObject({
        pid: selfPid,
        start: startOf(selfPid)
      })
      // The env run still holds its lock; only the join is gone.
      expect(yield* entries(lock)).toEqual(['owner.json'])
    })
  )

  for (const [name, kind, hostShape, otherHost, expected] of [
    [
      'a retire run, even an ancestor',
      'retire',
      host([envPid], [envPid]),
      false,
      /^provision retire \(pid 4242, started .*\) is already using .*; a setup or teardown command/
    ],
    [
      'an env run that is not an ancestor',
      'env',
      host([envPid], [7000, 1]),
      false,
      /^provision env \(pid 4242, started .*\) is already using [^(]*$/
    ],
    [
      'an env run whose ancestry cannot be determined',
      'env',
      host([envPid], {
        kind: 'partial',
        pids: [7000],
        reason: 'the parent of pid 7000 cannot be read'
      }),
      false,
      /is already using .*\(whether this process runs inside its setup cannot be determined: the parent of pid 7000 cannot be read\)$/
    ],
    [
      'an env run on another host',
      'env',
      host([envPid], [envPid]),
      true,
      /^the lock \/.*provision-env\.lock on .* was taken on another host, other-host, by provision env \(pid 4242 on other-host, .*\); this host cannot check those processes\. Only after verifying on other-host that neither that process nor a provision db create joined to it is running, remove the lock by hand, then rerun: rm -r '\/.*provision-env\.lock'$/
    ],
    [
      'a dead env run',
      'env',
      host([], [envPid]),
      false,
      /^provision env \(pid 4242, started .*\) left a stale lock on .*: that process is no longer running, and no provision db create joined to it is\. Remove the lock by hand, then rerun: rm -r '\/.*provision-env\.lock'$/
    ],
    [
      'an env run whose pid another process reuses',
      'env',
      host([envPid], [envPid], { [envPid]: 'a later process' }),
      false,
      /left a stale lock .*no longer running.*rm -r '\//
    ]
  ] as const) {
    it.live(`refuses db create while the lock is held by ${name}`, () =>
      Effect.gen(function* () {
        const { repo, lock } = yield* checkout
        yield* recordedLock(lock, kind, envPid, otherHost ? 'other-host' : 'test-host')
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
        expect(yield* entries(lock)).toEqual(['owner.json'])
      })
    )
  }

  it.live('calls a lock without a holder record starting, never stale', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      yield* Effect.promise(() => mkdir(lock))

      const error = yield* refusal(repo, host([envPid], [envPid]))

      expect(error.message).toMatch(/^a provision run is starting on .*records no holder yet/)
      expect(error.message).toContain('wait a moment and retry')
      expect(error.message).not.toContain('stale lock on')
      expect(error.message).not.toContain('rm -r')
    })
  )

  it.live('calls a releasing lock finishing while its holder runs, and stale once it died', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      yield* recordedLock(lock, 'env', envPid, 'test-host', 'releasing.json')

      const finishing = yield* refusal(repo, host([envPid], [envPid]))
      expect(finishing.message).toMatch(/^provision env \(pid 4242, .*\) is finishing on .*; wait/)
      expect(finishing.message).not.toContain('rm -r')

      const stale = yield* refusal(repo, host([], [envPid]))
      expect(stale.message).toContain('(it was releasing the lock)')
      expect(stale.message).toContain(`rm -r '${lock}'`)
    })
  )

  it.live('never calls a lock stale while a db create joined to it runs', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      yield* recordedLock(lock, 'env', envPid)
      yield* Effect.promise(async () => {
        await mkdir(join(lock, marker(6000)))
        // A finished join does not count.
        await mkdir(join(lock, marker(6001)))
      })

      const error = yield* refusal(repo, host([6000], []))

      expect(error.message).toMatch(
        /^provision db create \(pid 6000\) is still running on .*, joined to provision env \(pid 4242, .*\), which is no longer running; wait for it to finish and retry$/
      )
      expect(error.message).not.toContain('rm -r')
    })
  )

  for (const [name, change] of [
    [
      'another run took it',
      (lock: string) =>
        writeFileSync(
          join(lock, 'owner.json'),
          JSON.stringify({
            kind: 'retire',
            pid: 4343,
            processStart: startOf(4343),
            host: 'test-host',
            startedAt: '2026-12-01T10:05:00.000Z',
            token: 'a-later-acquisition'
          })
        )
    ],
    [
      'its holder began releasing it',
      (lock: string) => renameSync(join(lock, 'owner.json'), join(lock, 'releasing.json'))
    ]
  ] as const) {
    it.live(`never calls a lock stale when ${name} while it was checked`, () =>
      Effect.gen(function* () {
        const { repo, lock } = yield* checkout
        yield* recordedLock(lock, 'env', envPid)
        const hostShape: LockHostShape = {
          ...host([], []),
          isAlive: pid => {
            // Between reading the holder record and concluding it is stale.
            if (pid === envPid) change(lock)

            return false
          }
        }

        const error = yield* run(
          hostShape,
          withCheckoutLock(repo, 'retire', Effect.void).pipe(Effect.flip)
        )

        expect(error.reason).toBe('held')
        expect(error.message).toMatch(
          /^the lock \/.*provision-env\.lock on .* changed hands while it was checked \(provision env \(pid 4242, .*\) recorded it before\); retry$/
        )
        expect(error.message).not.toContain('rm -r')
        expect(error.message).not.toContain('stale')
      })
    )
  }

  it.live('refuses to join once the env run began releasing', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const hostShape = host([envPid], [envPid])
      yield* run({ ...hostShape, pid: envPid }, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(() => rename(join(lock, 'owner.json'), join(lock, 'releasing.json')))

      const error = yield* refusal(repo, hostShape)

      expect(error.reason).toBe('held')
      expect(error.message).toContain('is finishing on')
      expect(yield* entries(lock)).toEqual(['releasing.json'])
    })
  )

  it.live('waits for a joined db create before removing the lock', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const alive = [envPid, 6000, 6002]
      const hostShape: LockHostShape = {
        ...host([], [], { 6002: 'a later process' }),
        pid: envPid,
        isAlive: pid => alive.includes(pid)
      }
      const held = yield* run(hostShape, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(async () => {
        await mkdir(join(lock, marker(6000)))
        // A join whose process died without removing its marker does not hold the lock, nor does
        // one whose pid another process now uses.
        await mkdir(join(lock, marker(6001)))
        await mkdir(join(lock, marker(6002)))
      })

      const output = yield* captureOutput(
        Effect.gen(function* () {
          const release = yield* Effect.forkChild(run(hostShape, releaseCheckoutLock(held)))
          yield* Effect.sleep('400 millis')
          expect(yield* entries(lock)).toEqual([marker(6000), 'releasing.json'])

          yield* Effect.promise(() => readFile(join(lock, 'releasing.json'), 'utf8')).pipe(
            Effect.map(content => expect(JSON.parse(content)).toEqual(held.owner))
          )
          rmSync(join(lock, marker(6000)), { recursive: true })
          yield* Fiber.join(release)
        })
      )

      expect(yield* exists(lock)).toBe(false)
      expect(output.stderr).toEqual([
        expect.stringContaining('waiting for provision db create (pid 6000) started by setup')
      ])
    })
  )

  it.live('fails the release at the deadline and leaves the lock, saying what to stop', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const hostShape: LockHostShape = { ...host([envPid, 6000], []), pid: envPid }
      const held = yield* run(hostShape, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(() => mkdir(join(lock, marker(6000))))

      let error: CheckoutLockError | undefined
      const output = yield* captureOutput(
        run(hostShape, releaseCheckoutLock(held, Duration.millis(300))).pipe(
          Effect.flip,
          Effect.map(failure => {
            error = failure
          })
        )
      )

      expect(output.stderr).toEqual([expect.stringContaining('(at most 300ms)')])

      expect(error?.reason).toBe('failed')
      expect(error?.message).toContain('provision db create (pid 6000) started by setup')
      expect(error?.message).toContain('(its holder record kept as releasing.json)')
      expect(error?.message).toContain(`kill 6000), then remove the lock by hand: rm -r '${lock}'`)
      expect(yield* entries(lock)).toEqual([marker(6000), 'releasing.json'])
    })
  )

  it.live('releases only its own acquisition, leaving any other in place', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const hostShape = host([], [])
      const held = yield* run(hostShape, acquireCheckoutLock(repo, lock, 'retire'))
      const other = JSON.stringify({ ...held.owner, token: 'another-acquisition' })
      yield* Effect.promise(() => writeFile(join(lock, 'owner.json'), other))

      const error = yield* run(hostShape, releaseCheckoutLock(held)).pipe(Effect.flip)

      expect(error.reason).toBe('failed')
      expect(error.message).toContain('records another acquisition than this run')
      expect(yield* Effect.promise(() => readFile(join(lock, 'owner.json'), 'utf8'))).toBe(other)

      rmSync(join(lock, 'owner.json'))
      const missing = yield* run(hostShape, releaseCheckoutLock(held)).pipe(Effect.flip)
      expect(missing.message).toContain('is missing')
      expect(yield* exists(lock)).toBe(true)
    })
  )

  it.live('treats a marker its process removed meanwhile as cleaned', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const hostShape: LockHostShape = {
        ...host([], []),
        pid: envPid,
        isAlive: pid => {
          // The join removes its own marker between the listing and the removal.
          if (pid === 6001) rmSync(join(lock, marker(6001)), { recursive: true })

          return pid === envPid
        }
      }
      const held = yield* run(hostShape, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(() => mkdir(join(lock, marker(6001))))

      yield* run(hostShape, releaseCheckoutLock(held))

      expect(yield* exists(lock)).toBe(false)
    })
  )

  it.live('removes a late join that appears before the final removal', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      let late = false
      const hostShape: LockHostShape = {
        ...host([], []),
        pid: envPid,
        isAlive: pid => {
          if (pid === 6001 && !late) {
            late = true
            mkdirSync(join(lock, marker(6003)))
          }

          return pid === envPid
        }
      }
      const held = yield* run(hostShape, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(() => mkdir(join(lock, marker(6001))))

      yield* run(hostShape, releaseCheckoutLock(held))

      expect(late).toBe(true)
      expect(yield* exists(lock)).toBe(false)
    })
  )

  it.live('restores the holder record when a late join outlasts the deadline', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      let late = false
      const hostShape: LockHostShape = {
        ...host([], []),
        pid: envPid,
        isAlive: pid => {
          // A join that appears after the first pass and keeps running.
          if (pid === 6001 && !late) {
            late = true
            mkdirSync(join(lock, marker(6003)))
          }

          return pid === envPid || pid === 6003
        }
      }
      const held = yield* run(hostShape, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(() => mkdir(join(lock, marker(6001))))

      let error: CheckoutLockError | undefined
      yield* captureOutput(
        run(hostShape, releaseCheckoutLock(held, Duration.millis(300))).pipe(
          Effect.flip,
          Effect.map(failure => {
            error = failure
          })
        )
      )

      expect(late).toBe(true)
      expect(error?.reason).toBe('failed')
      expect(error?.message).toContain('provision db create (pid 6003) started by setup')
      expect(error?.message).toContain('(its holder record kept as releasing.json)')
      expect(yield* entries(lock)).toEqual([marker(6003), 'releasing.json'])
      const record = yield* Effect.promise(() => readFile(join(lock, 'releasing.json'), 'utf8'))
      expect(JSON.parse(record)).toEqual(held.owner)
    })
  )

  it.live('prints a release failure that would otherwise hide behind a failed run', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      let error: unknown

      const output = yield* captureOutput(
        run(
          host([], []),
          withCheckoutLock(
            repo,
            'retire',
            Effect.promise(() =>
              writeFile(join(lock, 'owner.json'), JSON.stringify({ token: 'another-acquisition' }))
            ).pipe(Effect.andThen(Effect.fail('the run failed')))
          )
        ).pipe(
          Effect.flip,
          Effect.map(failure => {
            error = failure
          })
        )
      )

      expect(error).toBe('the run failed')
      expect(output.stderr).toEqual([
        expect.stringMatching(
          /^provision: cannot release provision lock .*: its owner\.json is missing or records another acquisition than this run's; left in place$/
        )
      ])
      expect(yield* exists(lock)).toBe(true)
    })
  )

  it.live('fails closed when the lock cannot be emptied, restoring its holder record', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout
      const hostShape: LockHostShape = {
        ...host([], []),
        pid: envPid,
        isAlive: pid => {
          if (pid === 6001) writeFileSync(join(lock, 'stray'), '')

          return pid === envPid
        }
      }
      const held = yield* run(hostShape, acquireCheckoutLock(repo, lock, 'env'))
      yield* Effect.promise(() => mkdir(join(lock, marker(6001))))

      const error = yield* run(hostShape, releaseCheckoutLock(held)).pipe(Effect.flip)

      expect(error.reason).toBe('failed')
      expect(error.message).toContain('it still holds stray; left in place')
      expect(error.message).toContain(`rm -r '${lock}'`)
      expect(yield* entries(lock)).toEqual(['releasing.json', 'stray'])
      const record = yield* Effect.promise(() => readFile(join(lock, 'releasing.json'), 'utf8'))
      expect(JSON.parse(record)).toEqual(held.owner)
    })
  )

  it.live('resolves the lock inside the Git directory, as an absolute path', () =>
    Effect.gen(function* () {
      const { repo, lock } = yield* checkout

      expect(yield* run(host([], []), checkoutLockPath(repo))).toBe(lock)
      expect(lock.startsWith('/')).toBe(true)
    })
  )
})

const parents =
  (table: Readonly<Record<number, number>>) =>
  (pid: number): Effect.Effect<Option.Option<number>> =>
    Effect.succeed(table[pid] === undefined ? Option.none() : Option.some(table[pid] ?? 0))

describe('process identity', () => {
  it('parses a pid only from the whole trimmed output', () => {
    expect(parsePositiveInteger(' 42\n')).toBe(42)
    expect(parsePositiveInteger('1')).toBe(1)
    for (const text of [
      '42abc',
      '4 2',
      '0',
      '-1',
      '+1',
      '042',
      '',
      '1e3',
      '99999999999999999999'
    ]) {
      expect(parsePositiveInteger(text)).toBeUndefined()
    }
  })

  it('reads /proc/<pid>/stat fields after a command name with spaces and parentheses', () => {
    const fields = procStatFields(
      `123 (a (b) c) S 77 123 123 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 987654 0 0`
    )

    expect(fields?.[0]).toBe('S')
    expect(fields?.[1]).toBe('77')
    expect(fields?.[19]).toBe('987654')
    expect(procStatFields('garbage')).toBeUndefined()
  })

  it('names a join marker with its pid and start, and rejects other names', () => {
    expect(parseNestedMarker(marker(6000, 'Tue Dec  1 10:00:00 2026'))).toEqual({
      entry: marker(6000, 'Tue Dec  1 10:00:00 2026'),
      pid: 6000,
      start: 'Tue Dec  1 10:00:00 2026'
    })
    expect(parseNestedMarker('nested.6000.-.aaaa')).toMatchObject({ pid: 6000, start: null })
    for (const entry of ['nested.6000.aaaa', 'nested.60x0.-.aaaa', 'owner.json', 'nested.0.-.a']) {
      expect(parseNestedMarker(entry)).toBeUndefined()
    }
  })

  it.effect('walks ancestors up to pid 1, or says where it stopped', () =>
    Effect.gen(function* () {
      expect(yield* walkAncestors(7000, parents({ 7000: 4242, 4242: 1 }))).toEqual({
        kind: 'known',
        pids: [7000, 4242, 1]
      })
      expect(yield* walkAncestors(7000, parents({ 7000: 4242 }))).toEqual({
        kind: 'partial',
        pids: [7000, 4242],
        reason: 'the parent of pid 4242 cannot be read'
      })
      expect(yield* walkAncestors(7000, parents({ 7000: 4242, 4242: 7000 }))).toMatchObject({
        kind: 'partial',
        reason: 'the ancestors of pid 4242 form a cycle'
      })
      expect(yield* walkAncestors(0, parents({}))).toMatchObject({ kind: 'partial', pids: [] })
    })
  )

  it.effect('reads a start time with ps in the C locale and UTC, whatever the caller’s', () =>
    Effect.gen(function* () {
      const invocations: Array<Invocation> = []
      const layer = scriptedProcessLayer(
        ({ args }) =>
          args.at(-1) === '4242' ? { stdout: 'Tue Dec  1 10:00:00 2026\n' } : { exitCode: 1 },
        invocations
      )

      expect(yield* psProcessStart(4242).pipe(Effect.provide(layer))).toEqual(
        Option.some('Tue Dec  1 10:00:00 2026')
      )
      expect(yield* psProcessStart(4343).pipe(Effect.provide(layer))).toEqual(Option.none())
      expect(invocations.map(({ command, args, env }) => ({ command, args, env }))).toEqual([
        { command: 'ps', args: ['-o', 'lstart=', '-p', '4242'], env: { LC_ALL: 'C', TZ: 'UTC' } },
        { command: 'ps', args: ['-o', 'lstart=', '-p', '4343'], env: { LC_ALL: 'C', TZ: 'UTC' } }
      ])
    })
  )

  it.live('reads this process’s start and parent from the real host', () =>
    Effect.gen(function* () {
      const real = yield* LockHost
      const start = yield* real.processStart(process.pid)
      const ancestry = yield* real.ancestors

      expect(Option.isSome(start)).toBe(true)
      expect(yield* real.processStart(process.pid)).toEqual(start)
      expect(ancestry.pids[0]).toBe(process.ppid)
    }).pipe(Effect.provide(nodeTestLayer))
  )
})
