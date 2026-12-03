import { Effect, FileSystem, Option, Path, Redacted, Schema } from 'effect'
import type { SandboxConfig } from '../db/config.ts'
import { gitOutput } from '../shared/git.ts'
import { readPrivately, writePrivately } from '../shared/private-file.ts'
import { refuse } from './domain.ts'

/**
 * The Neon profiles that release a checkout's leases, saved by `provision retire` before teardown
 * so a rerun can still release them after teardown removed `.env.local` (where they came from) and
 * a later step failed or the run was interrupted. Kept in the checkout's own Git directory
 * (`git rev-parse --git-path provision-retire.json`: outside the working tree, removed with the
 * worktree), mode `0600`, written atomically, and deleted once every lease is released. Lease
 * records never hold credentials; only this file does, and only for profiles read from the
 * checkout's `.env.local` (global auth survives teardown on its own).
 */

const SavedProfiles = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    profiles: Schema.Record(
      Schema.String,
      Schema.Struct({
        apiKey: Schema.NonEmptyString,
        projectId: Schema.NonEmptyString,
        parentBranch: Schema.NonEmptyString
      })
    )
  })
)

const profilesFile = (checkout: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const relative = yield* gitOutput(checkout, [
      'rev-parse',
      '--git-path',
      'provision-retire.json'
    ])

    if (Option.isNone(relative)) {
      return yield* refuse('lease-config', `cannot resolve the Git directory of ${checkout}`)
    }

    return path.resolve(checkout, relative.value)
  })

/** Profiles saved by an earlier run, by lease name. */
export const readSavedProfiles = (checkout: string) =>
  Effect.gen(function* () {
    const file = yield* profilesFile(checkout)
    const content = yield* readPrivately(file).pipe(
      Effect.mapError(() => refuse('lease-config', `cannot read ${file}`))
    )

    if (content === undefined) return new Map<string, SandboxConfig>()

    const saved = yield* Schema.decodeUnknownEffect(SavedProfiles)(content).pipe(
      Effect.mapError(() =>
        refuse(
          'lease-config',
          `${file} is not a provision retire profile file; remove it, then rerun`
        )
      )
    )

    return new Map(
      Object.entries(saved.profiles).map(([lease, profile]) => [
        lease,
        {
          apiKey: Redacted.make(profile.apiKey),
          projectId: profile.projectId,
          parentBranch: profile.parentBranch,
          backend: 'worktree-env'
        } satisfies SandboxConfig
      ])
    )
  })

/** Saves the profiles read from the checkout's env file; nothing to save removes the file. */
export const saveProfiles = (checkout: string, configs: ReadonlyMap<string, SandboxConfig>) =>
  Effect.gen(function* () {
    const file = yield* profilesFile(checkout)
    const profiles = Object.fromEntries(
      [...configs.entries()]
        .filter(([, config]) => config.backend === 'worktree-env')
        .map(([lease, config]) => [
          lease,
          {
            apiKey: Redacted.value(config.apiKey),
            projectId: config.projectId,
            parentBranch: config.parentBranch
          }
        ])
    )

    if (Object.keys(profiles).length === 0) return yield* removeSavedProfiles(checkout)

    yield* writePrivately(file, `${JSON.stringify({ version: 1, profiles })}\n`).pipe(
      Effect.mapError(() => refuse('lease-config', `cannot save release profiles to ${file}`))
    )
  })

export const removeSavedProfiles = (checkout: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = yield* profilesFile(checkout)

    yield* fs
      .remove(file, { force: true })
      .pipe(Effect.mapError(() => refuse('lease-config', `cannot remove ${file}`)))
  })
