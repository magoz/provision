import { Console, Effect, Option, Ref, type FileSystem, type Path } from 'effect'
import type { ProcessRunner } from '../shared/process.ts'
import {
  decide,
  envGroups,
  groupKeyState,
  mutate,
  requireProject,
  writeGroup,
  type CloudflarePlatform,
  type EnvEntry,
  type EnvGroup,
  type FactoryContext,
  type FactoryError,
  type ProjectHandle
} from './context.ts'
import {
  describeItem,
  textFieldReason,
  writeDeliveryItem,
  type UncertainWriteError
} from './delivery-items.ts'
import type { ProviderError } from './http.ts'
import { listEnvRecords, type EnvRecord } from './vercel-api.ts'

/** Whether a destination holds every key (`complete`), some of them (`partial`), or none. */
export type KeyState = 'complete' | 'partial' | 'none'

/**
 * Where a step delivers values: a Vercel environment group, or a Cloudflare app's 1Password item.
 * Its state is what it held when the step read it; each write reads it again.
 */
export interface Destination {
  /** For `exists:` lines and prompts: `Production`, `1Password item acme-prod/acme-app-prod`. */
  readonly label: string
  /** Where values land: `Vercel (Production)`, `1Password item acme-prod/acme-app-prod`. */
  readonly place: string
  /** What holds a scoped key's value: `Vercel`, `1Password item acme-prod/acme-app-prod`. */
  readonly store: string
  /**
   * Whether a value present while no provider key has the deterministic name (one set by hand) is
   * kept unless `--on-existing` says otherwise. 1Password items do; a Vercel write replaces such
   * a value, as it always has.
   */
  readonly guardsUnkeyed: boolean
  readonly state: (keys: ReadonlyArray<string>) => KeyState
  /** Of `keys`, those this run imported from Vercel: kept whatever `--on-existing` says. */
  readonly imported: (keys: ReadonlyArray<string>) => ReadonlyArray<string>
  /**
   * Of `keys`, those the import could not read from Vercel (Sensitive): never generated or
   * replaced in this run; copied by hand.
   */
  readonly unreadable: (keys: ReadonlyArray<string>) => ReadonlyArray<string>
  /**
   * Of `keys`, why each one whose field no step may write is blocked (a field of another type, or
   * several fields of that name): reported, never written.
   */
  readonly blocked: (keys: ReadonlyArray<string>) => ReadonlyArray<string>
  /** Of `keys`, those whose field is text (a secret never goes into one). */
  readonly textFields: (keys: ReadonlyArray<string>) => ReadonlyArray<string>
  /**
   * Writes `entries` (`None` in a dry run, which only describes the write). An
   * `UncertainWriteError` means the write may or may not have landed (see `delivery-items.ts`).
   */
  readonly write: (
    entries: ReadonlyArray<EnvEntry>
  ) => Effect.Effect<
    Option.Option<void>,
    FactoryError | ProviderError | UncertainWriteError,
    ProcessRunner | FileSystem.FileSystem | Path.Path
  >
}

export const vercelDestination = (
  context: FactoryContext,
  handle: ProjectHandle,
  records: ReadonlyArray<EnvRecord>,
  group: EnvGroup
): Destination => ({
  label: group.label,
  place: `Vercel (${group.label})`,
  store: 'Vercel',
  guardsUnkeyed: false,
  state: keys => groupKeyState(records, group, keys),
  imported: () => [],
  unreadable: () => [],
  blocked: () => [],
  textFields: () => [],
  write: entries => writeGroup(context, handle, group, entries)
})

/**
 * A Cloudflare app's development (`<dev_vault>/<repo>-dev`, what `provision env` pulls) or
 * production (`<prod_vault>/<repo>-prod`, what Alchemy deploys with) item. Plain values become
 * text fields, the others concealed.
 */
export const itemDestination = (
  context: FactoryContext,
  platform: CloudflarePlatform,
  stage: 'development' | 'production'
): Destination => {
  const target = platform.items[stage]
  const place = describeItem(target.location)

  return {
    label: place,
    place,
    store: place,
    guardsUnkeyed: true,
    imported: keys => keys.filter(key => target.imported.has(key)),
    unreadable: keys => keys.filter(key => target.unreadable.has(key)),
    blocked: keys =>
      Option.match(target.item, {
        onNone: () => [],
        onSome: item =>
          keys.flatMap(key => Option.toArray(Option.fromUndefinedOr(item.blocked.get(key))))
      }),
    textFields: keys =>
      Option.match(target.item, {
        onNone: () => [],
        onSome: item => keys.filter(key => item.textFields.has(key))
      }),
    // A blocked field counts as present: nothing writes over it.
    state: keys => {
      const present = Option.match(target.item, {
        onNone: () => [],
        onSome: item => keys.filter(key => item.variables.has(key) || item.blocked.has(key))
      })

      return present.length === 0 ? 'none' : present.length === keys.length ? 'complete' : 'partial'
    },
    write: entries =>
      mutate(
        context,
        `write ${entries.map(entry => entry.key).join(', ')} to ${place}${Option.isNone(target.item) ? ' (new item)' : ''}`,
        writeDeliveryItem(
          platform.writer,
          target.location,
          entries.map(entry => ({
            key: entry.key,
            value: entry.value,
            concealed: entry.type !== 'plain'
          }))
        ).pipe(
          Effect.andThen(
            stage === 'development'
              ? Ref.update(
                  context.localEnvKeys,
                  keys => new Set([...keys, ...entries.map(entry => entry.key)])
                )
              : Effect.void
          )
        )
      )
  }
}

/**
 * A step's two sides: Vercel Development, Preview, and `test` vs Production for a Vercel app (with
 * what the step needs for other groups), the development vs production item for a Cloudflare app.
 */
export type StepDestinations =
  | {
      readonly kind: 'vercel'
      readonly handle: ProjectHandle
      readonly records: ReadonlyArray<EnvRecord>
      readonly groups: ReturnType<typeof envGroups>
      readonly preproduction: Destination
      readonly production: Destination
    }
  | {
      readonly kind: 'cloudflare'
      readonly preproduction: Destination
      readonly production: Destination
    }

/** What a step prints when {@link stepDestinations} has none. */
export const wouldRunAfterVercel = Console.log(
  '  would run after the vercel step creates the project'
)

/**
 * The step's destinations; `None` for a Vercel app in a dry run before the `vercel` step created
 * its project (the step then only says it would run).
 */
export const stepDestinations = (context: FactoryContext) =>
  Effect.gen(function* () {
    const platform = context.platform

    if (platform.kind === 'cloudflare') {
      return Option.some<StepDestinations>({
        kind: 'cloudflare',
        preproduction: itemDestination(context, platform, 'development'),
        production: itemDestination(context, platform, 'production')
      })
    }

    const handle = yield* requireProject(context)

    if (Option.isNone(handle)) return Option.none<StepDestinations>()

    const groups = envGroups(handle.value)
    const records = yield* listEnvRecords(
      context.credentials.vercel.teamId,
      handle.value.project.id
    )

    return Option.some<StepDestinations>({
      kind: 'vercel',
      handle: handle.value,
      records,
      groups,
      preproduction: vercelDestination(context, handle.value, records, groups.preproduction),
      production: vercelDestination(context, handle.value, records, groups.production)
    })
  })

/**
 * Why a step leaves `keys` alone in this destination this run, as the lines to print; `None` when it
 * may go ahead (`plain`: the keys written as text; every other one is a secret):
 * - a blocked field (another type, or several of that name) is never written;
 * - a secret never goes into a text field (the field stays as it is);
 * - a value an import from Vercel could not read (Sensitive) is never generated or replaced;
 * - imported values are kept, whatever `--on-existing` says; when only some of a set came over
 *   (half a VAPID pair, a report URL without its token), the rest is a manual follow-up, since
 *   generating it would replace what was imported.
 */
export const holdReason = (
  destination: Destination,
  description: string,
  keys: ReadonlyArray<string>,
  plain: ReadonlyArray<string> = []
) => {
  const blocked = [
    ...destination.blocked(keys),
    ...destination
      .textFields(keys)
      .filter(key => !plain.includes(key))
      .map(textFieldReason)
  ]

  if (blocked.length > 0) {
    return Option.some(
      blocked.map(reason => `  manual: ${destination.label}: ${reason}`).join('\n')
    )
  }

  const unreadable = destination.unreadable(keys)

  if (unreadable.length > 0) {
    return Option.some(
      `  skipped ${description} in ${destination.label}: Vercel could not return ${unreadable.join(', ')}, and an import run never generates or replaces it (see the manual: lines above)`
    )
  }

  const imported = destination.imported(keys)

  if (imported.length === 0) return Option.none<string>()

  const missing = keys.filter(key => destination.state([key]) === 'none')

  return Option.some(
    missing.length === 0
      ? `  kept ${description} in ${destination.label}: decided by the import from Vercel`
      : `  manual: ${destination.label} got ${imported.join(', ')} from Vercel but not ${missing.join(', ')}; add ${missing.length === 1 ? 'it' : 'them'} by hand (generating would replace the imported values)`
  )
}

/** Prints {@link holdReason} when there is one; `true` when the step must leave `keys` alone. */
export const held = (
  destination: Destination,
  description: string,
  keys: ReadonlyArray<string>,
  plain: ReadonlyArray<string> = []
) =>
  Option.match(holdReason(destination, description, keys, plain), {
    onNone: () => Effect.succeed(false),
    onSome: line => Console.log(line).pipe(Effect.as(true))
  })

/** What `ensureScopedKey` (for the key `description`) needs to know about where its values go. */
export const delivery = (
  destination: Destination,
  description: string,
  keys: ReadonlyArray<string>
) => {
  const state = destination.state(keys)

  return {
    store: destination.store,
    complete: state === 'complete',
    held: holdReason(destination, description, keys),
    ...(destination.guardsUnkeyed ? { unkeyed: state } : {})
  }
}

/**
 * Whether `keys` will be written to the destination: not when held (see {@link holdReason}), and
 * when any already exists, whole or partial, only when `--on-existing` says so (never silently).
 * Decides (and prints) without writing, so a step can check what the write needs first.
 */
export const willWrite = (
  context: FactoryContext,
  destination: Destination,
  kind: 'secret' | 'setting',
  description: string,
  keys: ReadonlyArray<string>,
  plain: ReadonlyArray<string> = []
) =>
  Effect.gen(function* () {
    if (yield* held(destination, description, keys, plain)) return false

    const state = destination.state(keys)

    if (state === 'none') return true

    const partly = state === 'partial' ? ', set only in part of it' : ''

    return (
      (yield* decide(context, kind, `${description} (${destination.label}${partly})`)) ===
      'overwrite'
    )
  })

/**
 * Writes `entries` when {@link willWrite} says so. `entries` runs only then (it may generate the
 * values).
 */
export const ensureValues = <E, R>(
  context: FactoryContext,
  destination: Destination,
  kind: 'secret' | 'setting',
  description: string,
  keys: ReadonlyArray<string>,
  plain: ReadonlyArray<string>,
  entries: Effect.Effect<ReadonlyArray<EnvEntry>, E, R>
) =>
  Effect.gen(function* () {
    if (yield* willWrite(context, destination, kind, description, keys, plain)) {
      yield* destination.write(yield* entries)
    }
  })
