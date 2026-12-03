import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import {
  Clock,
  Console,
  Context,
  Data,
  Duration,
  Effect,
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
 * in `owner.json` (`kind`, `pid`, `host`, `startedAt`), which refusals use to say who holds it and
 * whether it is stale. A process killed with SIGKILL leaves it behind; it is never broken
 * automatically, and the message prints the command to remove it.
 *
 * One exception keeps `provision db create` usable inside `provision.setup`: when a live
 * `provision env` run on this host holds the lock and is an ancestor of this process (setup runs
 * as its child), `db create` joins that run instead of taking the lock. It records the join as a
 * `nested.<pid>.<random>` directory inside the lock, then checks that the owner is still the same
 * run; `env`, before removing the lock, first removes its owner record (so no new join succeeds)
 * and then waits for every live join to finish. So the lock exists for the whole of every lease
 * creation, and `provision retire` still never interleaves with one. `retire`, another
 * `db create`, a link check, an unreadable owner, or an `env` run that is not an ancestor
 * (a parallel terminal or agent) is refused.
 */
export class CheckoutLockError extends Data.TaggedError('CheckoutLockError')<{
  /** `held`: another process holds it (or a stale one remains); `failed`: it could not be made. */
  readonly reason: 'held' | 'failed'
  readonly message: string
}> {}

export const lockHolders = ['env', 'retire', 'db-create', 'link-check'] as const

export type LockHolder = (typeof lockHolders)[number]

const LockOwner = Schema.Struct({
  kind: Schema.Literals(lockHolders),
  pid: Schema.Int,
  host: Schema.String,
  startedAt: Schema.String
})

type LockOwner = typeof LockOwner.Type

const LockOwnerFromJson = Schema.fromJsonString(LockOwner)

/** The process facts the lock records and checks, as a service so tests can stand in for them. */
export interface LockHostShape {
  readonly pid: number
  readonly hostname: string
  /** Whether a process with this pid exists on this host. */
  readonly isAlive: (pid: number) => boolean
  /** This process's ancestors, nearest first (empty when they cannot be read). */
  readonly ancestors: Effect.Effect<ReadonlyArray<number>, never, ProcessRunner>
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

/** Walks parent pids with `ps -o ppid= -p <pid>` (Linux and macOS), at most 64 levels. */
const liveAncestors = Effect.gen(function* () {
  const ancestors: Array<number> = []
  let current = process.ppid

  while (current > 1 && ancestors.length < 64) {
    ancestors.push(current)

    const parent = yield* capture('ps', ['-o', 'ppid=', '-p', String(current)]).pipe(
      Effect.map(result =>
        result.exitCode === 0 ? Number.parseInt(result.stdout.trim(), 10) : Number.NaN
      ),
      Effect.orElseSucceed(() => Number.NaN)
    )

    if (!Number.isInteger(parent) || ancestors.includes(parent)) break
    current = parent
  }

  return ancestors
})

export const LockHost = Context.Reference<LockHostShape>('provision/LockHost', {
  defaultValue: () => ({
    pid: process.pid,
    hostname: hostname(),
    isAlive,
    ancestors: liveAncestors
  })
})

/** The lock directory of the checkout at `repo`. */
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

const ownerFile = (lockDirectory: string) =>
  Effect.map(Path.Path, path => path.join(lockDirectory, 'owner.json'))

/** The recorded holder; `None` when there is none yet, or it cannot be read or decoded. */
const readOwner = (lockDirectory: string) =>
  Effect.gen(function* () {
    const content = yield* readPrivately(yield* ownerFile(lockDirectory)).pipe(
      Effect.orElseSucceed(() => undefined)
    )

    if (content === undefined) return Option.none<LockOwner>()

    return Schema.decodeUnknownOption(LockOwnerFromJson)(content)
  })

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** Why the lock is held, from its owner record, with the removal command when it may be stale. */
const heldError = (repo: string, lockDirectory: string) =>
  Effect.gen(function* () {
    const host = yield* LockHost
    const owner = yield* readOwner(lockDirectory)
    const removal = `rm -r ${shellQuote(lockDirectory)}`
    const nesting =
      'a setup or teardown command must not run provision env or retire on its own checkout, and db create only inside provision env setup'

    const message = Option.match(owner, {
      onNone: () =>
        `another provision env, retire, or db create process is already using ${repo} (its lock records no holder); ${nesting}. If none is running, remove the stale lock by hand, then rerun: ${removal}`,
      onSome: ({ kind, pid, host: ownerHost, startedAt }) =>
        ownerHost !== host.hostname
          ? `provision ${kind} (pid ${pid} on host ${ownerHost}, started ${startedAt}) is already using ${repo}; if it is not running, remove the stale lock by hand, then rerun: ${removal}`
          : host.isAlive(pid)
            ? `provision ${kind} (pid ${pid}, started ${startedAt}) is already using ${repo}; ${nesting}`
            : `a provision ${kind} run (pid ${pid}, started ${startedAt}) left a stale lock on ${repo}: that process is no longer running. Remove the lock by hand, then rerun: ${removal}`
    })

    return new CheckoutLockError({ reason: 'held', message })
  })

/**
 * Creates the lock directory (only an existing one counts as held) and records `kind` as its
 * holder. If the owner record cannot be written, the lock is removed again.
 */
export const acquireCheckoutLock = (repo: string, lockDirectory: string, kind: LockHolder) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* LockHost

    const created = yield* Effect.result(fs.makeDirectory(lockDirectory))

    if (Result.isFailure(created)) {
      if (Predicate.isTagged(created.failure.reason, 'AlreadyExists')) {
        return yield* Effect.fail(yield* heldError(repo, lockDirectory))
      }

      return yield* new CheckoutLockError({
        reason: 'failed',
        message: `cannot create the checkout lock ${lockDirectory}: ${created.failure.message}`
      })
    }

    const owner: LockOwner = {
      kind,
      pid: host.pid,
      host: host.hostname,
      startedAt: new Date(yield* Clock.currentTimeMillis).toISOString()
    }

    const recorded = yield* Effect.result(
      writePrivately(yield* ownerFile(lockDirectory), `${JSON.stringify(owner)}\n`)
    )

    if (Result.isFailure(recorded)) {
      yield* fs.remove(lockDirectory, { recursive: true }).pipe(Effect.ignore)

      return yield* new CheckoutLockError({
        reason: 'failed',
        message: `cannot record the holder of the checkout lock ${lockDirectory}`
      })
    }

    return lockDirectory
  })

const nestedPrefix = 'nested.'

/** The pid recorded in a nested marker's name, if it is one. */
const nestedPid = (entry: string) => {
  if (!entry.startsWith(nestedPrefix)) return undefined
  const pid = Number.parseInt(entry.slice(nestedPrefix.length), 10)

  return Number.isInteger(pid) && pid > 0 ? pid : undefined
}

/** Waits until no live `db create` is joined to this run; markers of dead processes are removed. */
const awaitNested = (lockDirectory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* LockHost
    let announced = false

    const failed = new CheckoutLockError({
      reason: 'failed',
      message: `cannot release provision lock ${lockDirectory}`
    })

    while (true) {
      const entries = yield* fs.readDirectory(lockDirectory).pipe(Effect.mapError(() => failed))
      const live: Array<number> = []

      for (const entry of entries) {
        const pid = nestedPid(entry)

        if (pid === undefined) continue

        if (host.isAlive(pid)) {
          live.push(pid)
        } else {
          yield* fs
            .remove(path.join(lockDirectory, entry), { recursive: true })
            .pipe(Effect.mapError(() => failed))
        }
      }

      if (live.length === 0) return

      if (!announced) {
        announced = true
        yield* Console.error(
          `provision: waiting for provision db create (pid ${live.join(', ')}) started by setup to finish before releasing ${lockDirectory}`
        )
      }

      yield* Effect.sleep(Duration.millis(200))
    }
  })

/**
 * Removes the lock: first its owner record (so no `db create` can join any more), then, once every
 * joined `db create` has finished, the directory.
 */
export const releaseCheckoutLock = (lockDirectory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const failed = new CheckoutLockError({
      reason: 'failed',
      message: `cannot release provision lock ${lockDirectory}`
    })

    yield* fs
      .remove(yield* ownerFile(lockDirectory), { force: true })
      .pipe(Effect.mapError(() => failed))
    yield* awaitNested(lockDirectory)
    yield* fs.remove(lockDirectory, { recursive: true }).pipe(Effect.mapError(() => failed))
  })

/** How a run holds the checkout: it owns the lock, or it joined the `env` run that owns it. */
type CheckoutHold =
  | { readonly kind: 'owned'; readonly lockDirectory: string }
  | { readonly kind: 'joined'; readonly marker: string }

const sameOwner = (a: LockOwner, b: LockOwner) =>
  a.kind === b.kind && a.pid === b.pid && a.host === b.host && a.startedAt === b.startedAt

/**
 * Joins the `provision env` run holding the lock when it is alive on this host and an ancestor of
 * this process (this process runs inside its setup); otherwise fails with `refused`.
 */
const joinEnvRun = (lockDirectory: string, refused: CheckoutLockError) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* LockHost
    const owner = yield* readOwner(lockDirectory)

    if (
      Option.isNone(owner) ||
      owner.value.kind !== 'env' ||
      owner.value.host !== host.hostname ||
      !host.isAlive(owner.value.pid) ||
      !(yield* host.ancestors).includes(owner.value.pid)
    ) {
      return yield* Effect.fail(refused)
    }

    const marker = path.join(
      lockDirectory,
      `${nestedPrefix}${host.pid}.${randomBytes(4).toString('hex')}`
    )

    // Fails when the run already removed its lock.
    yield* fs.makeDirectory(marker).pipe(Effect.mapError(() => refused))

    // Still the same run: its release has not begun, so it will wait for this marker.
    const still = yield* readOwner(lockDirectory)

    if (Option.isNone(still) || !sameOwner(still.value, owner.value)) {
      yield* fs.remove(marker, { recursive: true }).pipe(Effect.ignore)

      return yield* Effect.fail(refused)
    }

    return { kind: 'joined', marker } satisfies CheckoutHold
  })

const releaseHold = (hold: CheckoutHold) =>
  hold.kind === 'owned'
    ? releaseCheckoutLock(hold.lockDirectory)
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
 * it never replaces a failure of `use`. Only the release's typed failure is captured.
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
      hold =>
        Effect.result(releaseHold(hold)).pipe(
          Effect.map(outcome => {
            released = outcome
          })
        )
    )

    if (Result.isFailure(released)) return yield* Effect.fail(released.failure)

    return result
  })

const own = (repo: string, lockDirectory: string, kind: LockHolder) =>
  acquireCheckoutLock(repo, lockDirectory, kind).pipe(
    Effect.map((): CheckoutHold => ({ kind: 'owned', lockDirectory }))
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
