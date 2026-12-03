import { Data, Effect, FileSystem, Path } from 'effect'
import { withLockAt, type LockWording } from '../shared/checkout-lock.ts'
import { registryFile } from './registry.ts'

export class RepositoryLockError extends Data.TaggedError('RepositoryLockError')<{
  readonly message: string
}> {}

/**
 * Where the factory's lock for one GitHub repository lives: in the provision config directory,
 * keyed by `owner/repo` (lower-cased, as GitHub compares them), so every checkout and clone of the
 * repository on this machine shares it. Its items, provider keys, and GitHub settings are per
 * repository, not per checkout.
 */
export const repositoryLockPath = (repository: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const [owner = '', name = ''] = repository.toLowerCase().split('/')
    const directory = path.join(path.dirname(yield* registryFile), 'factory-locks', owner)

    return { directory, lock: path.join(directory, `${name}.lock`) }
  })

/** Refusals of the factory lock talk about factory runs for the repository, from any clone. */
const factoryLockWording = (repository: string): LockWording => ({
  scope: `for repository ${repository}`,
  lock: 'factory lock',
  run: 'provision factory run',
  busy: `only one provision factory run per repository at a time (from any checkout or clone); wait for it to finish and retry`,
  starting: removal =>
    `If this persists while no provision factory run for ${repository} is running on this machine, remove the lock by hand, then rerun: ${removal}`,
  joins: false
})

/**
 * Runs `use` holding the repository's factory lock (see {@link repositoryLockPath}), with the
 * checkout lock's holder, stale, and refusal rules.
 */
export const withRepositoryLock = <A, E, R>(repository: string, use: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { directory, lock } = yield* repositoryLockPath(repository)

    yield* fs
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.mapError(
          () =>
            new RepositoryLockError({ message: `cannot create the lock directory ${directory}` })
        )
      )

    return yield* withLockAt(repository, lock, 'factory', factoryLockWording(repository), use)
  })
