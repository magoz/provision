import { Effect, FileSystem, Option, Path } from 'effect'
import { gitOutput } from '../shared/git.ts'
import { refuse } from './domain.ts'

/** Control characters would make the path ambiguous in output and in Docker's listings. */
const hasControlCharacters = (text: string) =>
  [...text].some(character => {
    const code = character.codePointAt(0) ?? 0

    return code < 0x20 || code === 0x7f
  })

/**
 * Validates the checkout `provision retire` may clean up: an existing linked worktree's root, given
 * as its absolute canonical path (no symlinks, `..`, or trailing slash), because Docker labels and
 * lease records match that exact string. The repository's primary checkout is refused: it is never
 * retired, and its labels and leases belong to the main working copy.
 */
export const resolveRetiredCheckout = (requested: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    if (hasControlCharacters(requested)) {
      return yield* refuse('invalid-path', 'checkout path must not contain control characters')
    }

    if (!path.isAbsolute(requested)) {
      return yield* refuse('relative', `checkout path must be absolute: ${requested}`)
    }

    const exists = yield* fs.exists(requested).pipe(Effect.orElseSucceed(() => false))

    if (!exists) return yield* refuse('missing', `nothing exists at ${requested}`)

    const isDirectory = yield* fs.stat(requested).pipe(
      Effect.map(info => info.type === 'Directory'),
      Effect.orElseSucceed(() => false)
    )

    if (!isDirectory) return yield* refuse('not-directory', `not a directory: ${requested}`)

    const canonical = yield* fs
      .realPath(requested)
      .pipe(Effect.mapError(() => refuse('not-directory', `cannot resolve ${requested}`)))

    if (canonical !== requested) {
      return yield* refuse(
        'not-canonical',
        `checkout path is not canonical: ${requested} (canonical: ${canonical})`
      )
    }

    const inside = yield* gitOutput(requested, ['rev-parse', '--is-inside-work-tree'])

    if (Option.getOrUndefined(inside) !== 'true') {
      return yield* refuse('not-git', `not a Git checkout: ${requested}`)
    }

    const top = yield* gitOutput(requested, ['rev-parse', '--show-toplevel'])

    if (Option.isNone(top) || top.value !== requested) {
      return yield* refuse('subdirectory', `not a checkout root: ${requested}`)
    }

    const directories = yield* gitOutput(requested, [
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
      '--git-common-dir'
    ])

    const [gitDirectory, commonDirectory] = Option.getOrElse(directories, () => '').split('\n')

    if (gitDirectory === undefined || commonDirectory === undefined) {
      return yield* refuse('not-git', `cannot resolve the Git directories of ${requested}`)
    }

    const [gitReal, commonReal] = yield* Effect.all([
      fs.realPath(gitDirectory),
      fs.realPath(commonDirectory)
    ]).pipe(
      Effect.mapError(() => refuse('not-git', `cannot resolve the Git directories of ${requested}`))
    )

    if (gitReal === commonReal) {
      return yield* refuse(
        'primary',
        `refusing the primary checkout ${requested}: only linked worktrees can be retired`
      )
    }

    return canonical
  })
