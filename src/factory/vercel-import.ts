import { Console, Effect, Option, Redacted } from 'effect'
import {
  decide,
  factoryError,
  type CloudflarePlatform,
  type DeliveryTarget,
  type EnvEntry,
  type FactoryContext
} from './context.ts'
import { describeItem } from './delivery-items.ts'
import { itemDestination } from './destination.ts'
import {
  getProject,
  linkedRepository,
  listEnvRecords,
  readEnvValue,
  recordTargets,
  type EnvRecord
} from './vercel-api.ts'

/** Where `--import-from` copies a Cloudflare app's values from. */
export const importSources = ['vercel'] as const

export type ImportSource = (typeof importSources)[number]

/**
 * Database variables: the `neon` step writes a Cloudflare app's own (`DATABASE_URL`,
 * `BASELINE_DATABASE_URL`, direct URLs); Vercel's are pooled or Vercel-only.
 */
const databaseVariable =
  /^((BASELINE_)?DATABASE_URL(_UNPOOLED)?|PG[A-Z_]*|POSTGRES_[A-Z_]*|SANDBOX_DB_[A-Z_]*)$/

/**
 * Why a Production or Development variable is not imported, or `undefined` when it is. Everything
 * else is imported, integration variables included, so no app value is dropped silently; each
 * skipped name is listed with its reason.
 */
export const skipReason = (key: string) =>
  key.startsWith('VERCEL_')
    ? 'Vercel system variables'
    : databaseVariable.test(key)
      ? "database variables, owned by the neon step: it writes the Cloudflare app's own direct URLs"
      : key === 'ALLOW_E2E_DATABASE_RESET'
        ? 'the end-to-end reset consent, never a deployed or local value'
        : undefined

interface StageImport {
  /** Variables the import decided: written from Vercel, or kept in the item. */
  readonly held: ReadonlySet<string>
  /** Sensitive variables the item lacks: copied by hand. */
  readonly unreadable: ReadonlySet<string>
}

const stages = [
  { stage: 'production', target: 'production' },
  { stage: 'development', target: 'development' }
] as const

/** One stage: Vercel Production into the production item, Development into the development one. */
const importStage = (
  context: FactoryContext,
  platform: CloudflarePlatform,
  projectId: string,
  records: ReadonlyArray<EnvRecord>,
  stage: (typeof stages)[number],
  skipped: Map<string, Set<string>>
) =>
  Effect.gen(function* () {
    const teamId = context.credentials.vercel.teamId
    const destination = itemDestination(context, platform, stage.stage)
    const item = describeItem(platform.items[stage.stage].location)
    const held = new Set<string>()
    const unreadable = new Set<string>()
    const entries: Array<EnvEntry> = []
    const candidates = records
      .filter(record => recordTargets(record).includes(stage.target))
      .toSorted((left, right) => left.key.localeCompare(right.key))

    for (const record of candidates) {
      const { key } = record

      if (candidates.filter(candidate => candidate.key === key).length > 1) {
        return yield* factoryError(
          `Vercel has more than one ${key} for ${stage.target} (branch-specific values?); keep one, then rerun`
        )
      }

      const reason = skipReason(key)

      if (reason !== undefined) {
        skipped.set(reason, new Set([...(skipped.get(reason) ?? []), key]))
        continue
      }

      const blocked = destination.blocked([key])

      if (blocked.length > 0) {
        yield* Console.log(blocked.map(why => `  manual: ${item}: ${why}`).join('\n'))
        continue
      }

      const present = destination.state([key]) !== 'none'

      if (record.type === 'sensitive') {
        if (present) {
          held.add(key)
          yield* Console.log(
            `  kept ${key} (${item}): Sensitive in Vercel, so not readable; the item's value stays`
          )
        } else {
          unreadable.add(key)
          yield* Console.log(
            `  manual: copy ${key} into ${item} by hand; Vercel cannot return sensitive values`
          )
        }

        continue
      }

      if (present && (yield* decide(context, 'setting', `${key} (${item})`)) === 'reuse') {
        held.add(key)
        continue
      }

      // A dry run reads no value: it only names what it would write.
      const value = context.dryRun
        ? Option.some(Redacted.make(''))
        : yield* readEnvValue(teamId, projectId, record.id)

      if (Option.isNone(value)) {
        unreadable.add(key)
        yield* Console.log(
          `  manual: copy ${key} into ${item} by hand; Vercel did not return its value`
        )
        continue
      }

      if (!context.dryRun && Redacted.value(value.value) === '') {
        skipped.set('empty in Vercel', new Set([...(skipped.get('empty in Vercel') ?? []), key]))
        continue
      }

      held.add(key)
      entries.push({
        key,
        value: value.value,
        type: record.type === 'plain' ? 'plain' : 'encrypted'
      })
    }

    if (entries.length > 0) yield* destination.write(entries)

    return { held, unreadable } satisfies StageImport
  })

/** The item as the steps should see it after the import (a dry run included). */
const afterImport = (target: DeliveryTarget, result: StageImport): DeliveryTarget => ({
  ...target,
  item: Option.some({
    variables: new Set([
      ...Option.match(target.item, { onNone: () => [], onSome: item => [...item.variables] }),
      ...result.held
    ]),
    blocked: Option.match(target.item, {
      onNone: () => new Map<string, string>(),
      onSome: item => item.blocked
    }),
    textFields: Option.match(target.item, {
      onNone: () => new Set<string>(),
      onSome: item => item.textFields
    })
  }),
  imported: result.held,
  unreadable: result.unreadable
})

/**
 * `--import-from vercel`, for an app moving from Vercel to Cloudflare: before the steps, copies the
 * Vercel project `<repo>`'s Production variables into the production item and its Development
 * variables into the development item (decrypted, through a private template file; never printed), each
 * existing field following `--on-existing`. Preview-only and `test` variables are not imported
 * (Cloudflare apps have no previews), nor those {@link skipReason} names. Sensitive values cannot
 * be read back: each is a `manual:` follow-up, and no step generates a replacement in this run.
 * Returns the platform the steps run with: what was imported counts as present and is kept.
 */
export const importFromVercel = (context: FactoryContext, platform: CloudflarePlatform) =>
  Effect.gen(function* () {
    const teamId = context.credentials.vercel.teamId
    const project = yield* getProject(teamId, context.names.project)

    if (Option.isNone(project)) {
      return yield* factoryError(
        `--import-from vercel: the factory's Vercel team has no project ${context.names.project}`
      )
    }

    // The same guard as the vercel step: only this repository's project, verified by its Git link.
    const linked = linkedRepository(project.value)

    if (linked === undefined) {
      return yield* factoryError(
        `--import-from vercel: Vercel project ${context.names.project} has no GitHub link, so it cannot be verified as ${context.checkout.repository}'s; nothing was imported`
      )
    }

    if (linked.toLowerCase() !== context.checkout.repository.toLowerCase()) {
      return yield* factoryError(
        `--import-from vercel: Vercel project ${context.names.project} is linked to ${linked}, not ${context.checkout.repository}; nothing was imported`
      )
    }

    const records = yield* listEnvRecords(teamId, project.value.id)
    const skipped = new Map<string, Set<string>>()
    const production = yield* importStage(
      context,
      platform,
      project.value.id,
      records,
      stages[0],
      skipped
    )
    const development = yield* importStage(
      context,
      platform,
      project.value.id,
      records,
      stages[1],
      skipped
    )
    const previewOnly = [
      ...new Set(
        records
          .filter(record => {
            const targets = recordTargets(record)

            return !targets.includes('production') && !targets.includes('development')
          })
          .map(record => record.key)
      )
    ].toSorted()

    for (const [reason, keys] of skipped) {
      yield* Console.log(`  not imported (${reason}): ${[...keys].toSorted().join(', ')}`)
    }

    if (previewOnly.length > 0) {
      yield* Console.log(
        `  not imported (Preview or custom environments only; Cloudflare apps have no previews): ${previewOnly.join(', ')}`
      )
    }

    return {
      ...platform,
      items: {
        production: afterImport(platform.items.production, production),
        development: afterImport(platform.items.development, development)
      }
    } satisfies CloudflarePlatform
  })
