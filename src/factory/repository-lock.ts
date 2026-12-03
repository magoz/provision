import { Data, Effect, FileSystem, Path } from 'effect'
import { withLockAt } from '../shared/checkout-lock.ts'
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

    return yield* withLockAt(repository, lock, 'factory', use)
  })
