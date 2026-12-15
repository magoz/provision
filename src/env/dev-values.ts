import * as NodeFs from 'node:fs/promises'
import { Console, Duration, Effect, Path, Redacted, Result } from 'effect'
import { Prompt } from 'effect/cli'
import { DevAccount, resolvePullAuth } from '../shared/dev-token.ts'
import { envKeyPattern } from '../shared/env-file.ts'
import { conflictingEnvKeys, mergeEnvValues, partitionWritable } from '../shared/env-merge.ts'
import {
  OnePasswordItems,
  OnePasswordReadError,
  type DevItem
} from '../shared/onepassword-items.ts'
import { readPrivately, writePrivately } from '../shared/private-file.ts'
import type { ItemReference } from '../shared/repo-config.ts'
import { fail, type EnvConflictPolicy } from './domain.ts'
import { ensureSameTarget, type PinnedTarget } from './paths.ts'
import { ensureNoLocalResetConsent, resetConsentKey } from './sanitize.ts'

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
  /** Absolute checkout root. */
  readonly repo: string
  /** Checkout-relative app directory. */
  readonly appDir: string
  /** The canonical checkout root and app directory, resolved before install. */
  readonly pinned: PinnedTarget
  readonly envConflict: EnvConflictPolicy
  readonly nonInteractive: boolean
  /** How long the 1Password read may take while the checkout lock is held. */
  readonly timeout: Duration.Duration
}

/**
 * Revalidates, right before reading and again right before writing, what was checked before
 * install (a lifecycle script may have changed it since): the checkout root and app directory
 * still resolve to the canonical paths pinned before install, and `.env.local` is still reached
 * without symlinks, untracked, and git-ignored. Returns the file.
 */
const revalidateEnvFile = (request: DevValuesRequest) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const directory = yield* ensureSameTarget(request.repo, request.appDir, request.pinned, [
      '.env.local'
    ])

    return path.join(directory, '.env.local')
  })

/** Whether `file` is a regular file with mode `0600` (a missing file needs no repair). */
const isPrivate = (file: string) =>
  Effect.tryPromise({
    try: async () => {
      const info = await NodeFs.lstat(file).catch(() => undefined)

      return info === undefined || (info.isFile() && (info.mode & 0o777) === 0o600)
    },
    catch: () => fail('cannot inspect .env.local')
  })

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
    const { reference, account } = request.reference
    const flag = account === undefined ? '' : ` --account ${account}`
    const auth = yield* resolvePullAuth.pipe(Effect.provideService(DevAccount, account))

    if (auth.kind === 'discovery-failed') {
      yield* warn(`development values from ${reference} not pulled (${auth.reason})`)
      return 'skipped (no 1Password credentials)'
    }

    if (auth.kind === 'none') {
      yield* warn(
        `development values from ${reference} not pulled (${auth.reason}); a human can run: provision config dev-token set${flag}`
      )

      return 'skipped (no 1Password credentials)'
    }

    const read = yield* Effect.result(
      (yield* OnePasswordItems).read(request.reference, auth).pipe(
        Effect.timeoutOrElse({
          duration: request.timeout,
          orElse: () =>
            Effect.fail(
              new OnePasswordReadError({
                message: `reading ${reference} did not finish within ${Duration.format(request.timeout)}`
              })
            )
        })
      )
    )

    if (Result.isFailure(read)) {
      const check =
        auth.kind === 'named'
          ? auth.accounts
              .map(({ name }) => `provision config dev-token status --account ${name}`)
              .join('; ')
          : `provision config dev-token status${flag}`
      yield* warn(`development values not pulled: ${read.failure.message}; check ${check}`)

      return 'skipped (1Password unreachable or item unreadable)'
    }

    const selection = yield* selectDevValues(read.success)

    for (const ignored of selection.ignored) {
      yield* Console.error(`provision env: notice: ${reference}: ignored ${ignored}`)
    }

    // What `.env.local` may never hold (the destructive E2E reset consent) is dropped, not
    // written: the rest of the item still applies, and the file stays valid for `env`.
    const values = selection.values.filter(([key]) => key !== resetConsentKey)

    if (values.length < selection.values.length) {
      yield* warn(`${resetConsentKey} from ${reference} is never written to .env.local; dropped`)
    }

    const envFile = yield* revalidateEnvFile(request)
    const before = yield* readPrivately(envFile).pipe(
      Effect.mapError(() => fail('cannot read .env.local'))
    )

    // Private first, whatever the merge decides below (a refusal included).
    if (before !== undefined && !(yield* isPrivate(envFile))) {
      yield* writePrivately(envFile, before).pipe(
        Effect.mapError(() => fail('cannot make .env.local private'))
      )
    }

    // Values no form writes exactly are left out before any conflict decision, so a key that is
    // skipped anyway never stops the run (`--env-conflict=error`, or `ask` without a terminal).
    const { writable, unwritable } = partitionWritable(values)

    if (unwritable.length > 0) {
      yield* warn(
        `${unwritable.join(', ')} from ${reference} cannot be written to .env.local so that every dotenv reader reads the same value (a $, a carriage return, or quotes that no form keeps); left unchanged`
      )
    }

    const mode = yield* resolveConflicts(request, conflictingEnvKeys(before, writable))

    const merged = mergeEnvValues(before, writable, mode)

    if (merged.content === undefined) {
      yield* warn(
        `development values from ${reference} not merged: .env.local has declarations that dotenv readers disagree on; left unchanged`
      )
      // What is retained must still never hold the reset consent.
      yield* ensureNoLocalResetConsent(before ?? '')

      return 'skipped (.env.local could not be merged safely)'
    }

    yield* ensureNoLocalResetConsent(merged.content)

    if (merged.referenced.length > 0) {
      yield* warn(
        `${merged.referenced.join(', ')} from ${reference} ${merged.referenced.length === 1 ? 'is' : 'are'} referenced ($KEY or \${KEY}) by other declarations in .env.local; Vite expands those references, so what it reads for them changes too`
      )
    }

    if (merged.content !== (before ?? '')) {
      yield* revalidateEnvFile(request)
      yield* writePrivately(envFile, merged.content).pipe(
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
