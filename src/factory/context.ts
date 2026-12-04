import { Console, Data, Effect, Option, Ref, Semaphore, type Redacted } from 'effect'
import { Prompt } from 'effect/cli'
import type { RepoConfig } from '../shared/repo-config.ts'
import type { DeliveryItem, ItemLocation, ItemWriter } from './delivery-items.ts'
import type { FactoryCredentials } from './onepassword.ts'
import type { SecretSpec } from './steps/secrets.ts'
import {
  createEnvRecord,
  deleteEnvRecord,
  getProject,
  listCustomEnvironments,
  listEnvRecords,
  recordTargets,
  type EnvRecord,
  type VercelProject,
  type VercelTarget
} from './vercel-api.ts'

export class FactoryError extends Data.TaggedError('FactoryError')<{
  readonly message: string
}> {}

export const onExistingPolicies = ['ask', 'reuse', 'overwrite', 'abort'] as const

export type OnExisting = (typeof onExistingPolicies)[number]

/**
 * What already exists:
 * - `data`: holds data (Neon projects, R2 buckets, Upstash teams, the Vercel project); never
 *   deleted or replaced, only reused;
 * - `key`: a scoped credential; overwriting rotates it;
 * - `secret`: a generated app secret; overwriting invalidates what depends on it;
 * - `setting`: a value the factory supplies (the sender address, a shared value from its item);
 *   overwriting just replaces it.
 */
export type ResourceKind = 'data' | 'key' | 'secret' | 'setting'

/**
 * One of a Cloudflare app's 1Password items, as it was when the steps started (after any import
 * from Vercel).
 */
export interface DeliveryTarget {
  readonly location: ItemLocation
  /** `None`: the item does not exist yet (the first write creates it). */
  readonly item: Option.Option<DeliveryItem>
  /** Variables this run imported from Vercel (`--import-from vercel`): steps never replace them. */
  readonly imported: ReadonlySet<string>
  /**
   * Variables the import could not read (Vercel never returns Sensitive values): steps never
   * generate a replacement; they are `manual:` follow-ups.
   */
  readonly unreadable: ReadonlySet<string>
}

/**
 * A Cloudflare app (see `platform.ts`): Alchemy deploys it from GitHub Actions, so values go to
 * its development and production 1Password items instead of Vercel.
 */
export interface CloudflarePlatform {
  readonly kind: 'cloudflare'
  /** Why the checkout is a Cloudflare app, e.g. `alchemy.run.ts`. */
  readonly evidence: string
  readonly deploy: NonNullable<FactoryCredentials['deploy']>
  readonly writer: ItemWriter
  readonly items: {
    readonly development: DeliveryTarget
    readonly production: DeliveryTarget
  }
}

export interface FactoryContext {
  readonly factory: string
  readonly credentials: FactoryCredentials
  readonly platform: { readonly kind: 'vercel' } | CloudflarePlatform
  readonly checkout: {
    readonly root: string
    readonly owner: string
    readonly name: string
    /** `owner/name` */
    readonly repository: string
  }
  readonly repoConfig: RepoConfig
  /** Absolute app directory (monorepo `provision.appDir`). */
  readonly appDirectory: string
  readonly domain: string | undefined
  readonly senderName: string
  /** Sender address for `AUTH_EMAIL_FROM`; defaults to `noreply@<resend.sending_domain>`. */
  readonly emailFrom: string | undefined
  readonly neonParentBranch: string | undefined
  /** `--secret` values to generate (the variables the repository's code reads). */
  readonly secrets: ReadonlyArray<SecretSpec>
  readonly dryRun: boolean
  readonly onExisting: OnExisting
  /**
   * Keys this run wrote to Development or `test` (Vercel), or to the development item (Cloudflare):
   * what local env files pull.
   */
  readonly localEnvKeys: Ref.Ref<ReadonlySet<string>>
  readonly names: {
    readonly project: string
    readonly development: string
    readonly production: string
  }
}

export const factoryError = (message: string) => new FactoryError({ message })

const interactive = () => process.stdin.isTTY === true && process.stdout.isTTY === true

/** Concurrent steps share one terminal: one prompt (or group of prompts) at a time. */
const promptLock = Semaphore.makeUnsafe(1)

export const withTerminal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  promptLock.withPermits(1)(effect)

/** Decides what to do with an existing resource: `reuse` or `overwrite` (abort fails). */
export const decide = (context: FactoryContext, kind: ResourceKind, description: string) =>
  Effect.gen(function* () {
    if (context.dryRun) {
      yield* Console.log(`  exists: ${description} (on-existing=${context.onExisting})`)

      return 'reuse' as const
    }

    if (context.onExisting === 'abort') {
      return yield* factoryError(`${description} already exists (--on-existing=abort)`)
    }

    if (context.onExisting === 'reuse') return 'reuse' as const

    if (context.onExisting === 'overwrite') {
      if (kind === 'data') {
        yield* Console.log(`  reusing ${description}: data is never overwritten`)

        return 'reuse' as const
      }

      return 'overwrite' as const
    }

    if (!interactive()) {
      return yield* factoryError(
        `${description} already exists and prompting is unavailable; pass --on-existing`
      )
    }

    const warning =
      kind === 'secret'
        ? ' (overwriting invalidates sessions, encrypted data, or subscriptions that depend on it)'
        : kind === 'key'
          ? ' (overwriting rotates the key)'
          : ''

    const choice = yield* Prompt.run(
      Prompt.Select({
        message: `${description} already exists${warning}`,
        choices: [
          { title: 'Reuse', value: 'reuse' as const },
          ...(kind === 'data' ? [] : [{ title: 'Overwrite', value: 'overwrite' as const }]),
          { title: 'Abort', value: 'abort' as const }
        ]
      })
    ).pipe(
      Effect.mapError(() => factoryError('cancelled')),
      withTerminal
    )

    if (choice === 'abort') return yield* factoryError(`aborted at ${description}`)

    return choice
  })

/** Runs a mutation, or only describes it in a dry run (`None`). */
export const mutate = <A, E, R>(
  context: FactoryContext,
  description: string,
  effect: Effect.Effect<A, E, R>
) =>
  context.dryRun
    ? Console.log(`  would ${description}`).pipe(Effect.as(Option.none<A>()))
    : Console.log(`  ${description}`).pipe(Effect.andThen(effect), Effect.map(Option.some))

// ---------------------------------------------------------------------------
// Vercel project and environment groups
// ---------------------------------------------------------------------------

export interface ProjectHandle {
  readonly project: VercelProject
  readonly testEnvironmentId: string | undefined
}

/** The company Vercel project and its `test` environment, created by the `vercel` step. */
export const findProject = (context: FactoryContext) =>
  Effect.gen(function* () {
    const teamId = context.credentials.vercel.teamId
    const project = yield* getProject(teamId, context.names.project)

    if (Option.isNone(project)) return Option.none<ProjectHandle>()

    const environments = yield* listCustomEnvironments(teamId, project.value.id)

    return Option.some<ProjectHandle>({
      project: project.value,
      testEnvironmentId: environments.find(environment => environment.slug === 'test')?.id
    })
  })

/** Steps after `vercel` need the project; in a dry run on a fresh repository it does not exist. */
export const requireProject = (context: FactoryContext) =>
  findProject(context).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () =>
          context.dryRun
            ? Effect.succeed(Option.none<ProjectHandle>())
            : Effect.fail(
                factoryError(
                  `Vercel project ${context.names.project} does not exist; run the vercel step first`
                )
              ),
        onSome: handle =>
          handle.testEnvironmentId === undefined && !context.dryRun
            ? Effect.fail(
                factoryError('Vercel project has no test environment; run the vercel step')
              )
            : Effect.succeed(Option.some(handle))
      })
    )
  )

export interface EnvGroup {
  readonly label: string
  readonly target: ReadonlyArray<VercelTarget>
  readonly customEnvironmentIds: ReadonlyArray<string>
}

/** Development + Preview + `test` vs Production, plus single-target groups. */
export const envGroups = (handle: Pick<ProjectHandle, 'testEnvironmentId'>) => {
  const test = handle.testEnvironmentId === undefined ? [] : [handle.testEnvironmentId]

  return {
    preproduction: {
      label: 'Development, Preview, test',
      target: ['development', 'preview'],
      customEnvironmentIds: test
    },
    production: { label: 'Production', target: ['production'], customEnvironmentIds: [] },
    deployed: {
      label: 'Production, Preview',
      target: ['production', 'preview'],
      customEnvironmentIds: []
    },
    development: { label: 'Development', target: ['development'], customEnvironmentIds: [] },
    test: { label: 'test', target: [], customEnvironmentIds: test },
    all: {
      label: 'all environments',
      target: ['development', 'preview', 'production'],
      customEnvironmentIds: test
    }
  } satisfies Record<string, EnvGroup>
}

const covers = (record: EnvRecord, group: EnvGroup) => {
  const targets = recordTargets(record)
  const custom = record.customEnvironmentIds ?? []

  return (
    group.target.every(target => targets.includes(target)) &&
    group.customEnvironmentIds.every(id => custom.includes(id))
  )
}

const overlaps = (record: EnvRecord, group: EnvGroup) =>
  recordTargets(record).some(target => group.target.some(wanted => wanted === target)) ||
  (record.customEnvironmentIds ?? []).some(id => group.customEnvironmentIds.includes(id))

const containedIn = (record: EnvRecord, group: EnvGroup) =>
  recordTargets(record).every(target => group.target.some(wanted => wanted === target)) &&
  (record.customEnvironmentIds ?? []).every(id => group.customEnvironmentIds.includes(id))

/** Whether every key has a record covering the whole group. */
export const groupHasKeys = (
  records: ReadonlyArray<EnvRecord>,
  group: EnvGroup,
  keys: ReadonlyArray<string>
) => keys.every(key => records.some(record => record.key === key && covers(record, group)))

/**
 * Whether every environment of the group has every key, from one record or from one per
 * environment (as `vercel env add` writes them).
 */
export const environmentsHaveKeys = (
  records: ReadonlyArray<EnvRecord>,
  group: EnvGroup,
  keys: ReadonlyArray<string>
) =>
  [
    ...group.target.map(target => ({ label: target, target: [target], customEnvironmentIds: [] })),
    ...group.customEnvironmentIds.map(id => ({ label: id, target: [], customEnvironmentIds: [id] }))
  ].every(environment => groupHasKeys(records, environment, keys))

/** Whether the group has every key everywhere (`complete`), some of it (`partial`), or none. */
export const groupKeyState = (
  records: ReadonlyArray<EnvRecord>,
  group: EnvGroup,
  keys: ReadonlyArray<string>
) =>
  groupHasKeys(records, group, keys)
    ? ('complete' as const)
    : keys.some(key => records.some(record => record.key === key && overlaps(record, group)))
      ? ('partial' as const)
      : ('none' as const)

export interface EnvEntry {
  readonly key: string
  readonly value: Redacted.Redacted<string>
  readonly type: 'plain' | 'encrypted' | 'sensitive'
}

/**
 * Replaces the group's records for each key: overlapping records are deleted, then one record per
 * key is created. A record that spans environments outside the group is never touched.
 */
export const writeGroup = (
  context: FactoryContext,
  handle: ProjectHandle,
  group: EnvGroup,
  entries: ReadonlyArray<EnvEntry>
) =>
  mutate(
    context,
    `write ${entries.map(entry => entry.key).join(', ')} to Vercel (${group.label})`,
    Effect.gen(function* () {
      const teamId = context.credentials.vercel.teamId
      const records = yield* listEnvRecords(teamId, handle.project.id)

      for (const entry of entries) {
        const existing = records.filter(
          record => record.key === entry.key && overlaps(record, group)
        )
        const spanning = existing.filter(record => !containedIn(record, group))

        if (spanning.length > 0) {
          return yield* factoryError(
            `Vercel ${entry.key} has a record that also targets environments outside ${group.label}; split it manually`
          )
        }

        for (const record of existing) yield* deleteEnvRecord(teamId, handle.project.id, record.id)

        yield* createEnvRecord(teamId, handle.project.id, {
          key: entry.key,
          value: entry.value,
          type: entry.type,
          target: group.target,
          customEnvironmentIds: group.customEnvironmentIds
        })
      }

      if (group.target.includes('development') || group.customEnvironmentIds.length > 0) {
        yield* Ref.update(
          context.localEnvKeys,
          keys => new Set([...keys, ...entries.map(entry => entry.key)])
        )
      }
    })
  )
