import { Data, Effect, Exit, FileSystem, Option, Path, Predicate } from 'effect'
import { gitOutput } from './git.ts'

/**
 * The per-checkout lock: a directory in the checkout's Git directory (`provision-env.lock`), held
 * by `provision env` (through setup), `provision retire`, and a standalone `provision db create`,
 * so none of them runs on a checkout while another does. Creating it is atomic and never waits:
 * a held lock is refused at once (`held`), so a nested call refuses instead of deadlocking.
 * A process killed with SIGKILL leaves it behind; the message names the directory to remove.
 */
export class CheckoutLockError extends Data.TaggedError('CheckoutLockError')<{
  /** `held`: another process holds it (or a stale one remains); `failed`: it could not be made. */
  readonly reason: 'held' | 'failed'
  readonly message: string
}> {}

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

/** Creates the lock directory; only an existing one counts as held. */
export const acquireCheckoutLock = (repo: string, lockDirectory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* fs.makeDirectory(lockDirectory).pipe(
      Effect.mapError(error =>
        Predicate.isTagged(error.reason, 'AlreadyExists')
          ? new CheckoutLockError({
              reason: 'held',
              message: `another provision env, retire, or db create process is already using ${repo} (a setup or teardown command must not run provision env, retire, or db create on its own checkout); if none is running, remove stale lock ${lockDirectory}`
            })
          : new CheckoutLockError({
              reason: 'failed',
              message: `cannot create the checkout lock ${lockDirectory}: ${error.message}`
            })
      )
    )

    return lockDirectory
  })

export const releaseCheckoutLock = (lockDirectory: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.remove(lockDirectory, { recursive: true }).pipe(
      Effect.mapError(
        () =>
          new CheckoutLockError({
            reason: 'failed',
            message: `cannot release provision lock ${lockDirectory}`
          })
      )
    )
  )

/**
 * Runs `use` holding the checkout lock: acquisition and the release finalizer are registered
 * atomically, so an interruption can never leave the lock behind. A release failure fails a
 * successful `use`; it never replaces a failure of `use`.
 */
export const withCheckoutLock = <A, E, R>(repo: string, use: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lockDirectory = yield* checkoutLockPath(repo)
    let released: Exit.Exit<void, CheckoutLockError> = Exit.void

    const result = yield* Effect.acquireUseRelease(
      acquireCheckoutLock(repo, lockDirectory),
      () => use,
      lock =>
        Effect.exit(releaseCheckoutLock(lock)).pipe(
          Effect.map(exit => {
            released = exit
          })
        )
    )

    if (Exit.isFailure(released)) return yield* Effect.failCause(released.cause)

    return result
  })
