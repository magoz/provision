import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import * as NodeFs from 'node:fs/promises'
import { hostname } from 'node:os'
import {
  Clock,
  Console,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Predicate,
  Result,
  Schema
} from 'effect'
import { gitOutput } from './git.ts'
import { readPrivately, writePrivately } from './private-file.ts'
import { capture, type ProcessRunner } from './process.ts'

/**
 * The per-checkout lock: a directory in the checkout's Git directory (`provision-env.lock`), held
 * by `provision env` (through setup), `provision retire`, a standalone `provision db create`, and
 * `env --check-vercel-link` while it writes a link, so none of them runs on a checkout while
 * another does. Creating it is atomic and never waits: a held lock is refused at once (`held`), so
 * a nested call refuses instead of deadlocking. Right after creating it, the holder records itself
 * in `owner.json` (`kind`, `pid`, the process's start identity, `host`, `startedAt`, and a random
 * `token` naming this acquisition), which refusals use to say who holds it and whether it is
 * stale. A process killed with SIGKILL leaves it behind; it is never broken automatically, and
 * only a lock whose recorded holder is gone (and that no live `db create` joined) is called stale,
 * with the command to remove it.
 *
 * One exception keeps `provision db create` usable inside `provision.setup`: when a live
 * `provision env` run on this host holds the lock and is an ancestor of this process (setup runs
 * as its child), `db create` joins that run instead of taking the lock. It records the join as a
 * `nested.<pid>.<start>.<random>` directory inside the lock, then checks that the owner is still
 * the same acquisition. A release first checks that `owner.json` is still its own acquisition's
 * (otherwise it fails and leaves the lock), renames it to `releasing.json` (so no new join
 * succeeds, while refusals still name the finishing holder), waits for every live join to finish
 * (at most `nestedWaitLimit`), and then removes the directory. So the lock exists for the whole of
 * every lease creation, and `provision retire` never interleaves with one. `retire`, another
 * `db create`, a link check, an unreadable owner, or an `env` run that is not an ancestor
 * (a parallel terminal or agent) is refused.
 *
 * Threat model: the processes on this machine are the owner's or the owner's agents. This guards
 * against races between provision's own commands and fails closed where that is cheap; it does not
 * defend against a process deliberately swapping directories or reusing pids at the wrong moment.
 */
export class CheckoutLockError extends Data.TaggedError('CheckoutLockError')<{
  /** `held`: another process holds it (or a stale one remains); `failed`: it could not be made. */
  readonly reason: 'held' | 'failed'
  readonly message: string
}> {}

export const lockHolders = ['env', 'retire', 'db-create', 'link-check', 'factory'] as const

export type LockHolder = (typeof lockHolders)[number]

const LockOwner = Schema.Struct({
  kind: Schema.Literals(lockHolders),
  pid: Schema.Int,
  /** The process's start identity (`LockHostShape.processStart`); `null` when it was unreadable. */
  processStart: Schema.NullOr(Schema.String),
  host: Schema.String,
  startedAt: Schema.String,
  /** This acquisition's random identity: a release removes only the lock it acquired. */
  token: Schema.String
})

type LockOwner = typeof LockOwner.Type

const LockOwnerFromJson = Schema.fromJsonString(LockOwner)

/** A held lock: its directory and the owner record this acquisition wrote. */
export interface CheckoutLock {
  readonly directory: string
  readonly owner: LockOwner
}

/**
 * This process's ancestors, nearest first: `known` up to pid 1 (included), or `partial` when the
 * walk stopped early (`reason` says where), so a caller can say it cannot tell.
 */
export type Ancestry =
  | { readonly kind: 'known'; readonly pids: ReadonlyArray<number> }
  | { readonly kind: 'partial'; readonly pids: ReadonlyArray<number>; readonly reason: string }

/** The process facts the lock records and checks, as a service so tests can stand in for them. */
export interface LockHostShape {
  readonly pid: number
  readonly hostname: string
  /** Whether a process with this pid exists on this host. */
  readonly isAlive: (pid: number) => boolean
  /**
   * When process `pid` started, as an opaque identity that differs for a later process reusing the
   * pid (Linux: boot id and `/proc/<pid>/stat` start time; elsewhere `ps -o lstart=`); `None` when
   * it cannot be read.
   */
  readonly processStart: (pid: number) => Effect.Effect<Option.Option<string>, never, ProcessRunner>
  readonly ancestors: Effect.Effect<Ancestry, never, ProcessRunner>
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)

    return true
  } catch (cause) {
    // EPERM: it exists, under another user.
    return Predicate.hasProperty(cause, 'code') && cause.code === 'EPERM'
  }
}

/**
 * The whole trimmed `text` as a positive integer; anything else (a prefix included) is
 * `undefined`.
 */
export const parsePositiveInteger = (text: string) => {
  const trimmed = text.trim()

  if (!/^[1-9][0-9]*$/.test(trimmed)) return undefined
  const value = Number(trimmed)

  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * The fields of a `/proc/<pid>/stat` line after the command name, which may itself hold spaces and
 * parentheses: index 0 is field 3 (`state`), index 1 field 4 (`ppid`), index 19 field 22
 * (`starttime`).
 */
export const procStatFields = (stat: string) => {
  const end = stat.lastIndexOf(')')

  return end === -1
    ? undefined
    : stat
        .slice(end + 1)
        .trim()
        .split(/\s+/)
}

const readText = (file: string) =>
  Effect.promise(() => NodeFs.readFile(file, 'utf8').catch(() => undefined))

const linuxProcessStart = (pid: number) =>
  Effect.gen(function* () {
    const stat = yield* readText(`/proc/${pid}/stat`)
    const boot = (yield* readText('/proc/sys/kernel/random/boot_id'))?.trim() ?? ''
    const ticks = stat === undefined ? undefined : procStatFields(stat)?.[19]

    return boot !== '' && ticks !== undefined && /^[0-9]+$/.test(ticks)
      ? Option.some(`${boot}:${ticks}`)
      : Option.none<string>()
  })

/**
 * `ps -o lstart=` (macOS and other non-Linux hosts). It prints local time, so the C locale and UTC
 * keep the identity the same whatever the caller's locale and timezone (the rest of the
 * environment is inherited).
 */
export const psProcessStart = (pid: number) =>
  capture('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C', TZ: 'UTC' } }).pipe(
    Effect.map(result => {
      const start = result.stdout.trim()

      return result.exitCode === 0 && start !== '' ? Option.some(start) : Option.none<string>()
    }),
    Effect.orElseSucceed(() => Option.none<string>())
  )

const processStart = (pid: number) =>
  process.platform === 'linux' ? linuxProcessStart(pid) : psProcessStart(pid)

/** The parent of `pid`: `/proc/<pid>/stat` first (Linux), else `ps -o ppid= -p <pid>`. */
const parentOf = (pid: number) =>
  Effect.gen(function* () {
    const stat = yield* readText(`/proc/${pid}/stat`)
    const fromProc =
      stat === undefined ? undefined : parsePositiveInteger(procStatFields(stat)?.[1] ?? '')

    if (fromProc !== undefined) return Option.some(fromProc)

    return yield* capture('ps', ['-o', 'ppid=', '-p', String(pid)]).pipe(
      Effect.map(result => {
        const parent = result.exitCode === 0 ? parsePositiveInteger(result.stdout) : undefined

        return parent === undefined ? Option.none<number>() : Option.some(parent)
      }),
      Effect.orElseSucceed(() => Option.none<number>())
    )
  })

const maxAncestors = 64

/** Walks parents from `first` (this process's parent) up to pid 1, included, nearest first. */
export const walkAncestors = <R>(
  first: number,
  parent: (pid: number) => Effect.Effect<Option.Option<number>, never, R>
): Effect.Effect<Ancestry, never, R> =>
  Effect.gen(function* () {
    const pids: Array<number> = []
    let current = first

    if (!Number.isSafeInteger(current) || current < 1) {
      return { kind: 'partial', pids, reason: `this process has no readable parent (${first})` }
    }

    while (true) {
      pids.push(current)

      if (current === 1) return { kind: 'known', pids }

      if (pids.length >= maxAncestors) {
        return { kind: 'partial', pids, reason: `more than ${maxAncestors} ancestors` }
      }

      const next = yield* parent(current)

      if (Option.isNone(next)) {
        return { kind: 'partial', pids, reason: `the parent of pid ${current} cannot be read` }
      }

      if (pids.includes(next.value)) {
        return { kind: 'partial', pids, reason: `the ancestors of pid ${current} form a cycle` }
      }

      current = next.value
    }
  })

export const LockHost = Context.Reference<LockHostShape>('provision/LockHost', {
  defaultValue: () => ({
    pid: process.pid,
    hostname: hostname(),
    isAlive,
    processStart,
    ancestors: Effect.suspend(() => walkAncestors(process.ppid, parentOf))
  })
})

/** Whether `pid` still runs as the process that started at `start` (`null`: start unknown). */
const isRunning = (pid: number, start: string | null) =>
  Effect.gen(function* () {
    const host = yield* LockHost

    if (!host.isAlive(pid)) return false
    if (start === null) return true

    const now = yield* host.processStart(pid)

    // Unreadable now: it may still be the same process, so it counts as running (fail closed).
    return Option.isNone(now) || now.value === start
  })

/** The absolute lock directory of the checkout at `repo`. */
export const checkoutLockPath = (repo: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const lockPath = yield* gitOutput(repo, ['rev-parse', '--git-path', 'provision-env.lock'])

    if (Option.isNone(lockPath)) {
      return yield* new CheckoutLockError({
        reason: 'failed',
        message: `cannot resolve the checkout lock path of ${repo}`
      })
    }

    return path.resolve(repo, lockPath.value)
  })

const ownerName = 'owner.json'
const releasingName = 'releasing.json'

/** The record in `name` (`owner.json` or `releasing.json`); `None` when absent or unreadable. */
const readRecord = (lockDirectory: string, name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const content = yield* readPrivately(path.join(lockDirectory, name)).pipe(
      Effect.orElseSucceed(() => undefined)
    )

    if (content === undefined) return Option.none<LockOwner>()

    return Schema.decodeUnknownOption(LockOwnerFromJson)(content)
  })

/**
 * The lock's holder: `owner.json`, else `releasing.json` (`finishing`: its release has begun);
 * `None` when neither is readable.
 */
const holderRecord = (lockDirectory: string) =>
  Effect.gen(function* () {
    const owner = yield* readRecord(lockDirectory, ownerName)

    if (Option.isSome(owner)) return Option.some({ owner: owner.value, finishing: false })

    return Option.map(yield* readRecord(lockDirectory, releasingName), releasing => ({
      owner: releasing,
      finishing: true
    }))
  })

const nestedPrefix = 'nested.'

/** A `db create` joined to the `env` run holding the lock. */
interface NestedMarker {
  readonly entry: string
  readonly pid: number
  readonly start: string | null
}

const nestedMarkerName = (pid: number, start: Option.Option<string>) =>
  [
    `${nestedPrefix}${pid}`,
    Option.match(start, {
      onNone: () => '-',
      onSome: value => Buffer.from(value, 'utf8').toString('base64url')
    }),
    randomBytes(4).toString('hex')
  ].join('.')

/** The marker `entry` names, if it is one (`nested.<pid>.<base64url start, or ->.<random>`). */
export const parseNestedMarker = (entry: string): NestedMarker | undefined => {
  const match = /^nested\.([^.]+)\.([A-Za-z0-9_-]+)\.([0-9a-f]+)$/.exec(entry)
  const pid = parsePositiveInteger(match?.[1] ?? '')
  const encoded = match?.[2]

  if (pid === undefined || encoded === undefined) return undefined
  if (encoded === '-') return { entry, pid, start: null }

  const start = Buffer.from(encoded, 'base64url').toString('utf8')

  return Buffer.from(start, 'utf8').toString('base64url') === encoded
    ? { entry, pid, start }
    : undefined
}

/** The lock's markers, split by whether their process still runs; `None` when unlistable. */
const inspectMarkers = (lockDirectory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const entries = yield* Effect.option(fs.readDirectory(lockDirectory))

    if (Option.isNone(entries)) return Option.none()

    const live: Array<NestedMarker> = []
    const gone: Array<NestedMarker> = []

    for (const entry of entries.value.toSorted()) {
      const marker = parseNestedMarker(entry)

      if (marker === undefined) continue
      if (yield* isRunning(marker.pid, marker.start)) live.push(marker)
      else gone.push(marker)
    }

    return Option.some({ live, gone })
  })

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

const pidList = (markers: ReadonlyArray<NestedMarker>) =>
  markers.map(marker => marker.pid).join(', ')

/** How refusals describe a lock: a checkout's, or another kind (the factory's per repository). */
export interface LockWording {
  /** Where it applies: `on <checkout>`, `for repository <owner/repo>`. */
  readonly scope: string
  /** What it is called: `lock`, `factory lock`. */
  readonly lock: string
  /** What runs under it: `provision run`, `provision factory run`. */
  readonly run: string
  /** What to do while its holder runs. */
  readonly busy: string
  /** The hint after a lock that records no holder yet, given the removal command. */
  readonly starting: (removal: string) => string
  /** Whether `provision db create` can join it (only the checkout lock). */
  readonly joins: boolean
}

export const checkoutLockWording = (repo: string): LockWording => ({
  scope: `on ${repo}`,
  lock: 'lock',
  run: 'provision run',
  busy: 'a setup or teardown command must not run provision env or retire on its own checkout, and db create only inside provision env setup',
  starting: () =>
    'If this persists while no provision process runs on this checkout, see "Stale lock" in the provision README',
  joins: true
})

/**
 * Why the lock is held: starting (no holder recorded yet), in use, finishing (`releasing.json`),
 * or a `db create` joined to it still running; only a lock whose recorded holder is gone, that no
 * live `db create` joined, and that still records the same acquisition once that is established is
 * called stale, with the command (absolute path) to remove it. A lock taken on another host is
 * never called stale: the operator must check that host before removing it.
 */
const heldError = (lockDirectory: string, wording: LockWording) =>
  Effect.gen(function* () {
    const host = yield* LockHost
    const observed = yield* holderRecord(lockDirectory)
    const record = Option.map(observed, ({ owner }) => owner)
    const finishing = Option.isSome(observed) && observed.value.finishing
    const markers = yield* inspectMarkers(lockDirectory)
    const live = Option.match(markers, { onNone: () => [], onSome: inspected => inspected.live })
    const joined =
      live.length > 0
        ? `; provision db create (pid ${pidList(live)}), started by its setup, is still running`
        : ''
    const removal = `rm -r ${shellQuote(lockDirectory)}`
    const { scope, lock } = wording
    const joinedToo = wording.joins ? ' nor a provision db create joined to it' : ''

    const message = yield* Option.match(record, {
      onNone: () =>
        Effect.succeed(
          `a ${wording.run} is starting ${scope} (its ${lock} ${lockDirectory} records no holder yet)${joined}; wait a moment and retry. ${wording.starting(removal)}`
        ),
      onSome: ({ kind, pid, host: ownerHost, startedAt, processStart: ownerStart, token }) =>
        Effect.gen(function* () {
          const holder = `provision ${kind} (pid ${pid}, started ${startedAt})`

          if (ownerHost !== host.hostname) {
            return `the ${lock} ${lockDirectory} ${scope} was taken on another host, ${ownerHost}, by provision ${kind} (pid ${pid} on ${ownerHost}, started ${startedAt})${finishing ? ', which was releasing it' : ''}; this host cannot check those processes. Only after verifying on ${ownerHost} that neither that process${joinedToo} is running, remove the lock by hand, then rerun: ${removal}`
          }

          if (yield* isRunning(pid, ownerStart)) {
            return finishing
              ? `${holder} is finishing ${scope} (releasing its ${lock})${joined}; wait for it to finish and retry`
              : `${holder} is already using ${scope.replace(/^(on|for) /, '')}${joined}; ${wording.busy}`
          }

          if (Option.isNone(markers)) {
            return `${holder} is no longer running, but its ${lock} ${lockDirectory} cannot be listed to check for a provision db create joined to it; wait a moment and retry`
          }

          if (live.length > 0) {
            return `provision db create (pid ${pidList(live)}) is still running ${scope}, joined to ${holder}, which is no longer running; wait for it to finish and retry`
          }

          // The holder may have released the lock and another run taken it since the first read:
          // only the same acquisition, in the same state, is stale.
          const now = yield* holderRecord(lockDirectory)

          if (
            Option.isNone(now) ||
            now.value.owner.token !== token ||
            now.value.finishing !== finishing
          ) {
            return `the ${lock} ${lockDirectory} ${scope} changed hands while it was checked (${holder} recorded it before); retry`
          }

          return `${holder} left a stale ${lock} ${scope}: that process is no longer running${finishing ? ' (it was releasing the lock)' : ''}${wording.joins ? ', and no provision db create joined to it is' : ''}. Remove the lock by hand, then rerun: ${removal}`
        })
    })

    return new CheckoutLockError({ reason: 'held', message })
  })

/**
 * Creates the lock directory (only an existing one counts as held) and records `kind` as its
 * holder, with a fresh acquisition token. If the owner record cannot be written, the lock is
 * removed again.
 */
export const acquireCheckoutLock = (
  repo: string,
  lockDirectory: string,
  kind: LockHolder,
  wording: LockWording = checkoutLockWording(repo)
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* LockHost

    const created = yield* Effect.result(fs.makeDirectory(lockDirectory))

    if (Result.isFailure(created)) {
      if (Predicate.isTagged(created.failure.reason, 'AlreadyExists')) {
        return yield* Effect.fail(yield* heldError(lockDirectory, wording))
      }

      return yield* new CheckoutLockError({
        reason: 'failed',
        message: `cannot create the checkout lock ${lockDirectory}: ${created.failure.message}`
      })
    }

    const owner: LockOwner = {
      kind,
      pid: host.pid,
      processStart: Option.getOrNull(yield* host.processStart(host.pid)),
      host: host.hostname,
      startedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      token: randomBytes(16).toString('hex')
    }

    const recorded = yield* Effect.result(
      writePrivately(path.join(lockDirectory, ownerName), `${JSON.stringify(owner)}\n`)
    )

    if (Result.isFailure(recorded)) {
      yield* fs.remove(lockDirectory, { recursive: true }).pipe(Effect.ignore)

      return yield* new CheckoutLockError({
        reason: 'failed',
        message: `cannot record the holder of the checkout lock ${lockDirectory}`
      })
    }

    return { directory: lockDirectory, owner } satisfies CheckoutLock
  })

/**
 * How long a release waits for the `provision db create` runs joined to it (started by setup)
 * before it fails and leaves the lock: long enough for a database branch to be created and
 * become ready, short enough that a hung one does not block the checkout unnoticed.
 */
export const nestedWaitLimit = Duration.minutes(10)

/**
 * Waits until no live `db create` is joined to this run (markers of finished processes are
 * removed; one already gone counts as removed), at most until `deadline`. Before it fails, it runs
 * `keepRecord`, which makes sure the lock still names its holder in `releasing.json` (whether it
 * does is part of the deadline message).
 */
const awaitNested = <R>(
  lock: CheckoutLock,
  deadline: number,
  waitLimit: Duration.Duration,
  keepRecord: Effect.Effect<boolean, never, R>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { directory } = lock
    let announced = ''

    const failed = (message: string) =>
      Effect.flatMap(
        keepRecord,
        () =>
          new CheckoutLockError({
            reason: 'failed',
            message: `cannot release provision lock ${directory}: ${message}`
          })
      )

    while (true) {
      const markers = yield* inspectMarkers(directory)

      if (Option.isNone(markers)) return yield* failed('cannot list it')

      for (const marker of markers.value.gone) {
        yield* fs
          .remove(path.join(directory, marker.entry), { recursive: true, force: true })
          .pipe(Effect.catch(() => failed(`cannot remove ${marker.entry}`)))
      }

      const { live } = markers.value

      if (live.length === 0) return

      const pids = pidList(live)

      if (announced !== pids) {
        announced = pids
        yield* Console.error(
          `provision: waiting for provision db create (pid ${pids}) started by setup to finish (at most ${Duration.format(waitLimit)}) before releasing ${directory}`
        )
      }

      if ((yield* Clock.currentTimeMillis) >= deadline) {
        const record = (yield* keepRecord)
          ? `its holder record kept as ${releasingName}`
          : `its holder record could not be written to ${releasingName}, so refusals will call it starting`

        return yield* new CheckoutLockError({
          reason: 'failed',
          message: `provision db create (pid ${pids}) started by setup is still running after ${Duration.format(waitLimit)}; the checkout lock ${directory} is left in place (${record}), so nothing else runs on the checkout. Stop that process (kill ${live.map(marker => marker.pid).join(' ')}), then remove the lock by hand: rm -r ${shellQuote(directory)}`
        })
      }

      yield* Effect.sleep(Duration.millis(200))
    }
  })

/** Removes the (empty) lock directory: `removed`, or `not-empty` when an entry appeared. */
const removeLockDirectory = (directory: string) =>
  Effect.tryPromise({
    try: () => NodeFs.rmdir(directory).then(() => 'removed' as const),
    catch: cause => cause
  }).pipe(
    Effect.catch(cause =>
      Predicate.hasProperty(cause, 'code') &&
      (cause.code === 'ENOTEMPTY' || cause.code === 'EEXIST')
        ? Effect.succeed('not-empty' as const)
        : Effect.fail(
            new CheckoutLockError({
              reason: 'failed',
              message: `cannot release provision lock ${directory}: cannot remove it`
            })
          )
    )
  )

/**
 * Removes the lock this acquisition holds. It first checks that `owner.json` still records this
 * acquisition (otherwise it fails and leaves the lock), renames it to `releasing.json` (no
 * `db create` can join any more, and refusals still name this run), waits for every joined
 * `db create` to finish (at most `waitLimit`; then it fails and leaves the lock), and removes the
 * directory. An entry appearing meanwhile (a late join, refused by its own owner check) gets one
 * more wait-and-remove pass (within the same deadline); if that pass fails or anything is still
 * left, it fails closed with the holder record restored to `releasing.json`.
 */
export const releaseCheckoutLock = (
  lock: CheckoutLock,
  waitLimit: Duration.Duration = nestedWaitLimit
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { directory } = lock
    const ownerFile = path.join(directory, ownerName)
    const releasingFile = path.join(directory, releasingName)

    const failed = (message: string) =>
      new CheckoutLockError({
        reason: 'failed',
        message: `cannot release provision lock ${directory}: ${message}`
      })

    const recorded = yield* readRecord(directory, ownerName)

    if (Option.isNone(recorded) || recorded.value.token !== lock.owner.token) {
      return yield* failed(
        `its ${ownerName} is missing or records another acquisition than this run's; left in place`
      )
    }

    yield* fs
      .rename(ownerFile, releasingFile)
      .pipe(Effect.mapError(() => failed(`cannot rename ${ownerName} to ${releasingName}`)))

    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(waitLimit)
    // Puts the holder record back once `releasing.json` was removed, so a lock left in place still
    // names its holder; whether that worked.
    const restoreRecord = writePrivately(releasingFile, `${JSON.stringify(lock.owner)}\n`).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )

    // `releasing.json` is still there (renamed above).
    yield* awaitNested(lock, deadline, waitLimit, Effect.succeed(true))
    yield* fs
      .remove(releasingFile, { force: true })
      .pipe(Effect.mapError(() => failed(`cannot remove ${releasingName}`)))

    if ((yield* removeLockDirectory(directory)) === 'removed') return

    yield* awaitNested(lock, deadline, waitLimit, restoreRecord)

    if ((yield* removeLockDirectory(directory)) === 'removed') return

    const left = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

    yield* restoreRecord

    return yield* failed(
      `it still holds ${left.join(', ') || 'unknown entries'}; left in place. Once no provision process runs on this checkout, remove it by hand: rm -r ${shellQuote(directory)}`
    )
  })

/** How a run holds the checkout: it owns the lock, or it joined the `env` run that owns it. */
type CheckoutHold =
  | { readonly kind: 'owned'; readonly lock: CheckoutLock }
  | { readonly kind: 'joined'; readonly marker: string }

/**
 * Joins the `provision env` run holding the lock when it is alive on this host and an ancestor of
 * this process (this process runs inside its setup); otherwise fails with `refused`, saying so
 * when this process's ancestry cannot be determined.
 */
const joinEnvRun = (lockDirectory: string, refused: CheckoutLockError) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* LockHost
    const owner = yield* readRecord(lockDirectory, ownerName)

    if (
      Option.isNone(owner) ||
      owner.value.kind !== 'env' ||
      owner.value.host !== host.hostname ||
      !(yield* isRunning(owner.value.pid, owner.value.processStart))
    ) {
      return yield* Effect.fail(refused)
    }

    const ancestry = yield* host.ancestors

    if (!ancestry.pids.includes(owner.value.pid)) {
      return yield* Effect.fail(
        ancestry.kind === 'partial'
          ? new CheckoutLockError({
              reason: 'held',
              message: `${refused.message} (whether this process runs inside its setup cannot be determined: ${ancestry.reason})`
            })
          : refused
      )
    }

    const marker = path.join(
      lockDirectory,
      nestedMarkerName(host.pid, yield* host.processStart(host.pid))
    )

    // Fails when the run already removed its lock.
    yield* fs.makeDirectory(marker).pipe(Effect.mapError(() => refused))

    // Still the same acquisition: its release has not begun, so it will wait for this marker.
    const still = yield* readRecord(lockDirectory, ownerName)

    if (Option.isNone(still) || still.value.token !== owner.value.token) {
      yield* fs.remove(marker, { recursive: true, force: true }).pipe(Effect.ignore)

      return yield* Effect.fail(refused)
    }

    return { kind: 'joined', marker } satisfies CheckoutHold
  })

const releaseHold = (hold: CheckoutHold) =>
  hold.kind === 'owned'
    ? releaseCheckoutLock(hold.lock)
    : Effect.flatMap(FileSystem.FileSystem, fs =>
        fs.remove(hold.marker, { recursive: true }).pipe(
          Effect.mapError(
            () =>
              new CheckoutLockError({
                reason: 'failed',
                message: `cannot remove ${hold.marker} from the provision lock`
              })
          )
        )
      )

/**
 * Runs `use` holding `acquire`: acquisition and the release finalizer are registered atomically,
 * so an interruption can never leave the lock behind. A release failure fails a successful `use`;
 * it never replaces a failure of `use`, and is printed to stderr instead. Only the release's typed
 * failure is captured.
 */
const holding = <A, E, R, E2, R2>(
  acquire: Effect.Effect<CheckoutHold, E2, R2>,
  use: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    let released: Result.Result<void, CheckoutLockError> = Result.succeed(undefined)

    const result = yield* Effect.acquireUseRelease(
      acquire,
      () => use,
      (hold, exit) =>
        Effect.gen(function* () {
          const outcome = yield* Effect.result(releaseHold(hold))

          released = outcome

          if (Exit.isFailure(exit) && Result.isFailure(outcome)) {
            yield* Console.error(`provision: ${outcome.failure.message}`)
          }
        })
    )

    if (Result.isFailure(released)) return yield* Effect.fail(released.failure)

    return result
  })

const own = (
  repo: string,
  lockDirectory: string,
  kind: LockHolder,
  wording: LockWording = checkoutLockWording(repo)
) =>
  acquireCheckoutLock(repo, lockDirectory, kind, wording).pipe(
    Effect.map((lock): CheckoutHold => ({ kind: 'owned', lock }))
  )

/** Runs `use` holding the checkout lock as `kind`. */
export const withCheckoutLock = <A, E, R>(
  repo: string,
  kind: LockHolder,
  use: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const lockDirectory = yield* checkoutLockPath(repo)

    return yield* holding(own(repo, lockDirectory, kind), use)
  })

/**
 * Runs `use` holding a lock at `lockDirectory` that is not a checkout's (its parent must exist),
 * with the checkout lock's holder and stale rules, its refusals worded by `wording`. The factory's
 * repository-wide lock uses it.
 */
export const withLockAt = <A, E, R>(
  label: string,
  lockDirectory: string,
  kind: LockHolder,
  wording: LockWording,
  use: Effect.Effect<A, E, R>
) => holding(own(label, lockDirectory, kind, wording), use)

/**
 * `provision db create`: holds the checkout lock, or joins the `provision env` run whose setup it
 * runs in (see the module comment).
 */
export const withCheckoutLockForLeaseCreation = <A, E, R>(
  repo: string,
  use: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const lockDirectory = yield* checkoutLockPath(repo)

    const acquire = own(repo, lockDirectory, 'db-create').pipe(
      Effect.catchIf(
        error => error.reason === 'held',
        error => joinEnvRun(lockDirectory, error)
      )
    )

    return yield* holding(acquire, use)
  })
