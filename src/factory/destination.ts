import { Console, Effect, Option, Ref } from 'effect'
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
import { describeItem, writeDeliveryItem } from './delivery-items.ts'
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
  /** Writes `entries` (`None` in a dry run, which only describes the write). */
  readonly write: (
    entries: ReadonlyArray<EnvEntry>
  ) => Effect.Effect<Option.Option<void>, FactoryError | ProviderError, ProcessRunner>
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
    state: keys => {
      const present = Option.match(target.item, {
        onNone: () => [],
        onSome: item => keys.filter(key => item.variables.has(key))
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

/** What `ensureScopedKey` needs to know about where a key's values go. */
export const delivery = (destination: Destination, keys: ReadonlyArray<string>) => {
  const state = destination.state(keys)

  return {
    store: destination.store,
    complete: state === 'complete',
    unreadable: destination.unreadable(keys),
    imported: destination.imported(keys),
    ...(destination.guardsUnkeyed ? { unkeyed: state } : {})
  }
}

/**
 * Whether a step leaves `keys` alone in this destination because an import from Vercel decided
 * them: imported values are kept, and unreadable (Sensitive) ones are never replaced by a
 * generated value. Prints why.
 */
export const heldByImport = (
  destination: Destination,
  description: string,
  keys: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const unreadable = destination.unreadable(keys)

    if (unreadable.length > 0) {
      yield* Console.log(
        `  skipped ${description} (${destination.label}): Vercel could not return ${unreadable.join(', ')}; never generated in an import run (see the manual: lines above)`
      )

      return true
    }

    const imported = destination.imported(keys)

    if (imported.length > 0) {
      const missing = keys.filter(key => destination.state([key]) === 'none')

      yield* Console.log(
        missing.length === 0
          ? `  kept ${description} (${destination.label}) imported from Vercel`
          : `  manual: ${destination.label} got ${imported.join(', ')} from Vercel but not ${missing.join(', ')}; add ${missing.length === 1 ? 'it' : 'them'} by hand (generating would replace the imported values)`
      )

      return true
    }

    return false
  })

/**
 * Writes `entries` unless the destination already has any of `keys`: whole or partial, an
 * existing value is only replaced when `--on-existing` says so (never silently).
 */
export const ensureValues = (
  context: FactoryContext,
  destination: Destination,
  kind: 'secret' | 'setting',
  description: string,
  keys: ReadonlyArray<string>,
  entries: () => ReadonlyArray<EnvEntry>
) =>
  Effect.gen(function* () {
    if (yield* heldByImport(destination, description, keys)) return

    const state = destination.state(keys)

    if (state !== 'none') {
      const partly = state === 'partial' ? ', set only in part of it' : ''
      const decision = yield* decide(
        context,
        kind,
        `${description} (${destination.label}${partly})`
      )

      if (decision === 'reuse') return
    }

    yield* destination.write(entries())
  })
