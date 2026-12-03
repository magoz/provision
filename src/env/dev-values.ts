import { Console, Effect, Redacted, Result } from 'effect'
import { Prompt } from 'effect/cli'
import { resolveDevAuth } from '../shared/dev-token.ts'
import { conflictingEnvKeys, envKeyPattern, mergeEnvValues } from '../shared/env-file.ts'
import { OnePasswordItems, type DevItem } from '../shared/onepassword-items.ts'
import { readPrivately, writePrivately } from '../shared/private-file.ts'
import type { ItemReference } from '../shared/repo-config.ts'
import { fail, type EnvConflictPolicy } from './domain.ts'

export interface DevValueSelection {
  readonly values: ReadonlyArray<readonly [string, Redacted.Redacted<string>]>
  /** Field titles left out, and why (titles are names, never values). */
  readonly ignored: ReadonlyArray<string>
}

/**
 * Every text or concealed field whose title is an environment variable name is a value. Other
 * field types, other titles, and the item's notes are ignored with a notice; an empty field is
 * left out (a repository's own setup may fill it). Two fields with the same name fail: there is
 * no right one to pick.
 */
export const selectDevValues = (item: DevItem) =>
  Effect.gen(function* () {
    const values: Array<readonly [string, Redacted.Redacted<string>]> = []
    const ignored: Array<string> = []

    if (item.hasNotes) ignored.push('the notes (not a field)')

    for (const field of item.fields) {
      if (field.kind === 'other') {
        ignored.push(`"${field.title}" (not a text or concealed field)`)
      } else if (!envKeyPattern.test(field.title)) {
        ignored.push(`"${field.title}" (not a variable name)`)
      } else if (Redacted.value(field.value) === '') {
        ignored.push(`"${field.title}" (empty)`)
      } else if (values.some(([key]) => key === field.title)) {
        return yield* fail(
          `the 1Password item has more than one ${field.title} field; keep one and rerun`
        )
      } else {
        values.push([field.title, field.value])
      }
    }

    return { values, ignored } satisfies DevValueSelection
  })

export interface DevValuesRequest {
  readonly reference: ItemReference
  /** Absolute `.env.local` of the selected app (validated: ignored, untracked, no symlinks). */
  readonly envFile: string
  readonly envConflict: EnvConflictPolicy
  readonly nonInteractive: boolean
}

const warn = (message: string) => Console.error(`provision env: warning: ${message}`)

/** Whether existing keys that differ are updated, kept, or the run stops (`--env-conflict`). */
const resolveConflicts = (request: DevValuesRequest, conflicts: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (conflicts.length === 0 || request.envConflict === 'overwrite') return 'update' as const
    if (request.envConflict === 'preserve') return 'preserve' as const

    const listed = conflicts.join(', ')

    if (request.envConflict === 'error') {
      return yield* fail(
        `.env.local already sets ${listed} differently from 1Password; use --env-conflict=preserve or --env-conflict=overwrite`
      )
    }

    if (request.nonInteractive || process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
      return yield* fail(
        `.env.local already sets ${listed} differently from 1Password and prompting is unavailable; pass --env-conflict=preserve or --env-conflict=overwrite explicitly`
      )
    }

    const update = yield* Prompt.run(
      Prompt.Confirm({ message: `Update ${listed} in .env.local from 1Password?` })
    ).pipe(Effect.mapError(() => fail('cancelled by user')))

    return update ? ('update' as const) : ('preserve' as const)
  })

/**
 * Writes the item's values into `.env.local`: adds and (per `--env-conflict`) updates only its
 * keys, keeping every other line. Without credentials, or when 1Password cannot be read, it warns
 * and changes nothing, so setup still runs and the repository falls back to its own defaults.
 * Returns the summary line.
 */
export const pullDevValues = (request: DevValuesRequest) =>
  Effect.gen(function* () {
    const { reference } = request.reference
    const auth = yield* resolveDevAuth()

    if (auth.kind === 'none') {
      yield* warn(
        `development values from ${reference} not pulled (${auth.reason}); a human can run: provision config dev-token set`
      )

      return 'skipped (no 1Password credentials)'
    }

    const read = yield* Effect.result((yield* OnePasswordItems).read(request.reference, auth))

    if (Result.isFailure(read)) {
      yield* warn(
        `development values not pulled: ${read.failure.message}; check provision config dev-token status`
      )

      return 'skipped (1Password unreachable or item unreadable)'
    }

    const selection = yield* selectDevValues(read.success)

    for (const ignored of selection.ignored) {
      yield* Console.error(`provision env: notice: ${reference}: ignored ${ignored}`)
    }

    const before = yield* readPrivately(request.envFile).pipe(
      Effect.mapError(() => fail('cannot read .env.local'))
    )

    const mode = yield* resolveConflicts(request, conflictingEnvKeys(before, selection.values))

    const merged = mergeEnvValues(before, selection.values, mode)

    if (merged.unwritable.length > 0) {
      yield* warn(
        `${merged.unwritable.join(', ')} from ${reference} cannot be written to .env.local unambiguously (quotes, backslashes, or $ in a multi-line value); left unchanged`
      )
    }

    if (merged.content !== (before ?? '')) {
      yield* writePrivately(request.envFile, merged.content).pipe(
        Effect.mapError(() => fail('cannot write .env.local'))
      )
    }

    const parts = [
      ['added', merged.added],
      ['updated', merged.updated],
      ['kept', merged.kept],
      ['unchanged', merged.unchanged]
    ] as const

    const counts = parts
      .filter(([, keys]) => keys.length > 0)
      .map(([label, keys]) => `${keys.length} ${label}`)
      .join(', ')

    for (const [label, keys] of parts) {
      if (keys.length > 0 && label !== 'unchanged') {
        yield* Console.log(`provision env: ${label} from ${reference}: ${keys.join(', ')}`)
      }
    }

    return `${reference} (${counts || 'no values'})`
  })
