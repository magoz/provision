import { format } from 'node:util'
import { Console, Effect, Option, Ref, Result, Semaphore } from 'effect'
import { Command, Flag } from 'effect/cli'
import { resolveAppDirectory } from '../env/paths.ts'
import { withCheckoutLock } from '../shared/checkout-lock.ts'
import { resolveWorkspace } from '../shared/git.ts'
import { factorySteps, readRepoConfig, type FactoryStep } from '../shared/repo-config.ts'
import { sandboxProfileKeys } from '../shared/sandbox-profile.ts'
import { humanOnly } from './approval.ts'
import {
  factoryError,
  onExistingPolicies,
  withTerminal,
  type CloudflarePlatform,
  type FactoryContext,
  type FactoryError,
  type OnExisting
} from './context.ts'
import {
  describeItem,
  readDeliveryItem,
  type ItemLocation,
  type ItemWriter
} from './delivery-items.ts'
import { decodeCredentials, readItemFields, type FactoryCredentials } from './onepassword.ts'
import { resolveOpAuth, type OpAuthSource } from './op-credential.ts'
import { resolveFactoryPlatform, selectSteps } from './platform.ts'
import { readRegistry, type FactoryEntry, type Registry } from './registry.ts'
import { refuseOverlaps } from './outputs.ts'
import { withRepositoryLock } from './repository-lock.ts'
import { importFromVercel, importSources, type ImportSource } from './vercel-import.ts'
import { aiGatewayStep } from './steps/ai-gateway.ts'
import { cloudflareInfraStep, infraRun } from './steps/cloudflare-infra.ts'
import { domainStep } from './steps/domain.ts'
import { githubStep } from './steps/github.ts'
import { neonStep } from './steps/neon.ts'
import { r2Step } from './steps/r2.ts'
import { reportsStep } from './steps/reports.ts'
import { resendStep } from './steps/resend.ts'
import { parseSecretSpecs, secretsStep, specKeys } from './steps/secrets.ts'
import { sharedStep } from './steps/shared.ts'
import { upstashStep } from './steps/upstash.ts'
import { vercelStep } from './steps/vercel.ts'

const steps = {
  vercel: vercelStep,
  neon: neonStep,
  'ai-gateway': aiGatewayStep,
  r2: r2Step,
  upstash: upstashStep,
  resend: resendStep,
  reports: reportsStep,
  shared: sharedStep,
  secrets: secretsStep,
  'cloudflare-infra': cloudflareInfraStep,
  domain: domainStep,
  github: githubStep
} satisfies Record<FactoryStep, (context: FactoryContext) => Effect.Effect<void, unknown, unknown>>

type StepEffect = ReturnType<(typeof steps)[FactoryStep]>

/** Any step as one Effect type (a union of the steps' types is too wide to pipe). */
const stepEffect = (
  step: FactoryStep,
  context: FactoryContext
): Effect.Effect<void, Effect.Error<StepEffect>, Effect.Services<StepEffect>> =>
  steps[step](context)

/**
 * Steps whose output streams to the terminal as it comes: `cloudflare-infra` runs the app's own
 * command attached to it. They run alone (see {@link stepPhases}).
 */
const streamingSteps: ReadonlyArray<FactoryStep> = ['cloudflare-infra']

/**
 * The selected steps (canonical order, `vercel` already left out) as phases run one after another:
 * a streaming step alone, and the steps between them together. A streaming step thus starts after
 * the steps before it have finished (the items they create exist, and no step writes an item while
 * its command may), and the steps after it start once it has.
 */
export const stepPhases = (selected: ReadonlyArray<FactoryStep>) => {
  const phases: Array<ReadonlyArray<FactoryStep>> = []
  let batch: Array<FactoryStep> = []

  for (const step of selected) {
    if (!streamingSteps.includes(step)) {
      batch.push(step)
      continue
    }

    if (batch.length > 0) phases.push(batch)
    phases.push([step])
    batch = []
  }

  if (batch.length > 0) phases.push(batch)

  return phases
}

/**
 * Runs a streaming step with its header first and its output as it comes. It runs alone, so no
 * other step prompts meanwhile.
 */
const runStreamingStep = (step: FactoryStep, context: FactoryContext) =>
  Console.log(`\n[${step}]`).pipe(
    Effect.andThen(stepEffect(step, context)),
    Effect.tapError(error => Console.log(`  failed: ${error.message}`))
  )

/**
 * Runs one step with its output buffered and printed as one block when it ends, so concurrent
 * steps do not interleave. A failing step never interrupts the others mid-mutation.
 */
const runStep = (step: FactoryStep, context: FactoryContext) =>
  Effect.gen(function* () {
    if (streamingSteps.includes(step)) return yield* runStreamingStep(step, context)

    const lines = [`\n[${step}]`]
    const console = yield* Console.Console
    const buffered: Console.Console = {
      ...console,
      log: (...args) => {
        lines.push(format(...args))
      }
    }
    yield* stepEffect(step, context).pipe(
      Effect.provideService(Console.Console, buffered),
      Effect.tapError(error => Effect.sync(() => lines.push(`  failed: ${error.message}`))),
      // Waits while another step is prompting, so output never lands in the middle of a prompt.
      Effect.ensuring(Effect.suspend(() => withTerminal(Console.log(lines.join('\n')))))
    )
  })

interface SelectedFactory {
  readonly name: string
  readonly entry: FactoryEntry
  readonly auth: OpAuthSource
  readonly credentials: FactoryCredentials
}

/** Reads one factory's item with that factory's own credentials. */
const readFactory = (name: string, entry: FactoryEntry) =>
  Effect.gen(function* () {
    const auth = yield* resolveOpAuth(name)
    const credentials = yield* readItemFields(entry, auth).pipe(Effect.flatMap(decodeCredentials))

    return { name, entry, auth, credentials } satisfies SelectedFactory
  })

/**
 * The explicit factory, or the single registered factory for the checkout's GitHub owner. The
 * owner recorded by `config add` selects without reading any other factory's item; entries
 * without it fall back to reading their items.
 */
const selectFactory = (registry: Registry, requested: Option.Option<string>, owner: string) =>
  Effect.gen(function* () {
    const entries = Object.entries(registry.factories)

    if (entries.length === 0) {
      return yield* factoryError('no factories registered; run: provision config add')
    }

    if (Option.isSome(requested)) {
      const entry = registry.factories[requested.value]

      if (entry === undefined) {
        return yield* factoryError(`no factory named ${requested.value}`)
      }

      return yield* readFactory(requested.value, entry)
    }

    const recorded = entries.filter(([, entry]) => entry.githubOwner === owner)
    const unrecorded = entries.filter(([, entry]) => entry.githubOwner === undefined)
    const matches: Array<SelectedFactory> = []

    for (const [name, entry] of recorded) matches.push(yield* readFactory(name, entry))

    if (matches.length === 0) {
      for (const [name, entry] of unrecorded) {
        const factory = yield* readFactory(name, entry)

        if (factory.credentials.githubOwner === owner) matches.push(factory)
      }
    }

    const match = matches.length === 1 ? matches[0] : undefined

    if (match === undefined) {
      return yield* factoryError(
        matches.length === 0
          ? `no registered factory has github.owner ${owner}; pass --factory`
          : `several factories have github.owner ${owner}; pass --factory`
      )
    }

    return match
  })

/**
 * What a local checkout needs after a run, if anything: databases from a new sandbox profile, or
 * a refresh of its env files when other Development or `test` variables changed.
 */
const localFollowUp = (root: string, localEnvKeys: ReadonlySet<string>) =>
  localEnvKeys.size === 0
    ? Option.none<string>()
    : Option.some(
        sandboxProfileKeys.some(key => localEnvKeys.has(key))
          ? `provision env --repo ${root} --database`
          : `provision env --repo ${root} --skip-install --skip-setup`
      )

interface FactoryOptions {
  readonly checkout: string
  readonly domain: Option.Option<string>
  readonly senderName: Option.Option<string>
  readonly emailFrom: Option.Option<string>
  readonly factory: Option.Option<string>
  readonly only: Option.Option<string>
  readonly onExisting: OnExisting
  readonly neonParentBranch: Option.Option<string>
  readonly secret: ReadonlyArray<string>
  readonly dryRun: boolean
  readonly importFrom: Option.Option<ImportSource>
}

/**
 * A Cloudflare app's delivery: the factory's `deploy` section names the vaults, the factory's own
 * 1Password credential writes the items, and both items are read once before the steps run (each
 * write reads its item again).
 */
const cloudflarePlatform = (
  factory: SelectedFactory,
  evidence: string,
  names: FactoryContext['names']
) =>
  Effect.gen(function* () {
    const deploy = factory.credentials.deploy

    if (deploy === undefined) {
      return yield* factoryError(
        `Cloudflare apps need the deploy section of factory ${factory.name}'s item (op_service_account_token, cloudflare_api_token, dev_vault, prod_vault); fill it, then check it with provision config verify ${factory.name}`
      )
    }

    const writer: ItemWriter = {
      factory: factory.name,
      auth: factory.auth,
      account: factory.entry.account,
      lock: yield* Semaphore.make(1)
    }
    const development: ItemLocation = { vault: deploy.devVault, item: names.development }
    const production: ItemLocation = { vault: deploy.prodVault, item: names.production }
    const [developmentItem, productionItem] = yield* Effect.all(
      [readDeliveryItem(writer, development), readDeliveryItem(writer, production)],
      { concurrency: 2 }
    )

    return {
      kind: 'cloudflare',
      evidence,
      deploy,
      writer,
      items: {
        development: {
          location: development,
          item: developmentItem,
          imported: new Set<string>(),
          unreadable: new Set<string>()
        },
        production: {
          location: production,
          item: productionItem,
          imported: new Set<string>(),
          unreadable: new Set<string>()
        }
      }
    } satisfies CloudflarePlatform
  })

/** The `provision.env` a Cloudflare app needs so `provision env` pulls its development item. */
const devValuesFollowUp = (context: FactoryContext) => {
  const platform = context.platform

  if (platform.kind !== 'cloudflare') return Option.none<string>()

  const { location } = platform.items.development
  const declared = context.repoConfig.devValues
  const expected = `op://${location.vault}/${location.item}`

  return declared !== undefined &&
    declared.vault === location.vault &&
    declared.item === location.item
    ? Option.none<string>()
    : Option.some(
        `manual: set package.json "provision.env" to "${expected}"${declared === undefined ? '' : ` (now ${declared.reference}; vaults and items are compared by name)`} so provision env pulls the development item`
      )
}

const domainPattern = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export const runFactory = (options: FactoryOptions) =>
  Effect.gen(function* () {
    const workspace = yield* resolveWorkspace(Option.some(options.checkout))
    const [owner, name] = workspace.repository.split('/')

    if (owner === undefined || name === undefined || name === '') {
      return yield* factoryError('the checkout needs a GitHub origin remote (owner/repository)')
    }

    const repoConfig = yield* readRepoConfig(workspace.root)
    const app = yield* resolveAppDirectory(workspace.root, repoConfig.appDir)
    const resolved = yield* resolveFactoryPlatform(workspace.root, repoConfig, app.directory)
    const detected = resolved.platform
    const selected = yield* selectSteps(detected.kind, repoConfig.factory, options.only)

    if (Option.isSome(options.importFrom) && detected.kind !== 'cloudflare') {
      return yield* factoryError(
        '--import-from vercel is for a Cloudflare app moving off Vercel; this checkout is a Vercel app (declare package.json "provision": { "platform": "cloudflare" } once it deploys with Alchemy)'
      )
    }
    const domain = Option.getOrUndefined(options.domain)?.toLowerCase()

    if (domain !== undefined && !domainPattern.test(domain)) {
      return yield* factoryError(`--domain must be a host name such as app.example.com`)
    }

    const needsDomain = selected.filter(step => step === 'r2' || step === 'domain')

    if (domain === undefined && needsDomain.length > 0) {
      return yield* factoryError(`--domain is required for ${needsDomain.join(', ')}`)
    }

    const emailFrom = Option.getOrUndefined(options.emailFrom)?.trim().toLowerCase()

    if (emailFrom !== undefined && !/^[^\s@<>]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(emailFrom)) {
      return yield* factoryError('--email-from must be an address such as noreply@acme.com')
    }

    const secrets = yield* parseSecretSpecs(options.secret)
    const sharedSecrets = secrets
      .flatMap(specKeys)
      .filter(key => repoConfig.factory.sharedEnv.includes(key))

    // Both would write the variable's production value; refused even when `--only` leaves the
    // shared step out, since the repository declares that value shared.
    if (sharedSecrets.length > 0) {
      return yield* factoryError(
        `--secret names variables package.json "provision.factory.sharedEnv" declares as shared: ${sharedSecrets.join(', ')}`
      )
    }

    // Everything from here reads and writes provider state: a run that changes it holds the
    // checkout lock (as env and retire do) and the repository's factory lock, so two factory runs
    // never interleave their writes, even from different clones.
    const apply = Effect.gen(function* () {
      const factory = yield* selectFactory(yield* readRegistry, options.factory, owner)

      if (factory.credentials.githubOwner !== owner) {
        return yield* factoryError(
          `factory ${factory.name} serves GitHub owner ${factory.credentials.githubOwner}, not ${owner}`
        )
      }

      const overlap = refuseOverlaps({
        platform: detected.kind,
        steps: selected,
        secrets,
        sharedEnv: repoConfig.factory.sharedEnv,
        senderKnown:
          emailFrom !== undefined || factory.credentials.resend?.sendingDomain !== undefined
      })

      if (overlap !== undefined) return yield* overlap

      const names = { project: name, development: `${name}-dev`, production: `${name}-prod` }
      const platform =
        detected.kind === 'cloudflare'
          ? yield* cloudflarePlatform(factory, detected.evidence, names)
          : detected

      const base: FactoryContext = {
        factory: factory.name,
        credentials: factory.credentials,
        platform,
        checkout: { root: workspace.root, owner, name, repository: workspace.repository },
        repoConfig,
        appDirectory: app.directory,
        domain,
        senderName: Option.getOrElse(options.senderName, () => name),
        emailFrom,
        neonParentBranch: Option.getOrUndefined(options.neonParentBranch),
        secrets,
        dryRun: options.dryRun,
        onExisting: options.onExisting,
        localEnvKeys: yield* Ref.make<ReadonlySet<string>>(new Set()),
        names
      }

      yield* Console.log(
        `provision factory: ${workspace.repository} with factory ${factory.name}` +
          `${options.dryRun ? ' (dry run: nothing is changed)' : ''}\n` +
          Option.match(resolved.notice, {
            onNone: () => '',
            onSome: notice => `  notice: ${notice}\n`
          }) +
          (platform.kind === 'cloudflare'
            ? `  platform: cloudflare (${platform.evidence}); values go to ${describeItem(platform.items.development.location)} and ${describeItem(platform.items.production.location)}\n`
            : '') +
          `  steps: ${selected.join(', ')}`
      )

      // Everything the infra step needs is checked before any step (or the import) changes
      // anything, so a run never stops at it after the steps before it have.
      if (selected.includes('cloudflare-infra')) {
        yield* infraRun(base).pipe(
          Effect.mapError(error =>
            factoryError(`cloudflare-infra cannot run, so no step ran: ${error.message}`)
          )
        )
      }

      // An import runs before the steps, so they find (and keep) what it brought over.
      const context: FactoryContext =
        platform.kind === 'cloudflare' && Option.isSome(options.importFrom)
          ? {
              ...base,
              platform: yield* Console.log('\n[import from vercel]').pipe(
                Effect.andThen(importFromVercel(base, platform))
              )
            }
          : base

      // Every other step needs the Vercel project, so `vercel` runs alone first.
      if (selected.includes('vercel')) yield* runStep('vercel', context)

      // A failing phase lets the next ones run, as a failing step lets the others finish, except a
      // streaming step: `cloudflare-infra` needs what the steps before it create.
      const failures: Array<{
        readonly step: FactoryStep
        readonly error: Effect.Error<StepEffect> | FactoryError
      }> = []

      for (const phase of stepPhases(selected.filter(step => step !== 'vercel'))) {
        if (failures.length > 0 && phase.some(step => streamingSteps.includes(step))) {
          const earlier = failures.map(failure => failure.step).join(', ')

          for (const step of phase) {
            const error = factoryError(
              `${step} skipped: it needs the steps before it, and ${earlier} failed; fix that, then rerun`
            )
            yield* Console.log(`\n[${step}]\n  ${error.message}`)
            failures.push({ step, error })
          }

          continue
        }

        const results = yield* Effect.forEach(
          phase,
          step =>
            runStep(step, context).pipe(
              Effect.result,
              Effect.map(result => ({ step, result }))
            ),
          { concurrency: 'unbounded' }
        )

        for (const { step, result } of results) {
          if (Result.isFailure(result)) failures.push({ step, error: result.failure })
        }
      }

      const failed = failures.map(failure => failure.error)

      if (failed.length === 1 && failed[0] !== undefined) return yield* failed[0]
      if (failed.length > 1) {
        return yield* factoryError(
          `${failed.length} steps failed: ${failed.map(error => error.message).join('; ')}`
        )
      }

      const next = localFollowUp(workspace.root, yield* Ref.get(context.localEnvKeys))
      const devValues = devValuesFollowUp(context)

      yield* Console.log(
        `\nprovision factory: ${options.dryRun ? 'dry run complete' : 'done'}` +
          (Option.isSome(devValues) ? `\n  ${devValues.value}` : '') +
          (Option.isSome(next) ? `\n  next: ${next.value}` : '')
      )
    })

    // The checkout's lock, then the repository's (shared by every checkout and clone of it), both
    // held from before the first read until the last write (rotations included).
    return yield* options.dryRun
      ? apply
      : withCheckoutLock(workspace.root, 'factory', withRepositoryLock(workspace.repository, apply))
  })

export const factoryCommand = Command.make(
  'factory',
  {
    checkout: Flag.String('checkout').pipe(
      Flag.withDescription('company checkout (default: current directory)'),
      Flag.withDefault('.')
    ),
    domain: Flag.String('domain').pipe(
      Flag.withDescription(
        'production host, e.g. app.example.com (r2 and domain steps of Vercel apps)'
      ),
      Flag.optional
    ),
    senderName: Flag.String('sender-name').pipe(
      Flag.withDescription('AUTH_EMAIL_FROM display name (default: repository name)'),
      Flag.optional
    ),
    emailFrom: Flag.String('email-from').pipe(
      Flag.withDescription(
        'AUTH_EMAIL_FROM address, e.g. noreply@acme.com (default: noreply@<resend.sending_domain>)'
      ),
      Flag.optional
    ),
    factory: Flag.String('factory').pipe(
      Flag.withDescription('factory name (default: the factory whose github.owner matches)'),
      Flag.optional
    ),
    only: Flag.String('only').pipe(
      Flag.withDescription(`comma-separated subset of: ${factorySteps.join(', ')}`),
      Flag.optional
    ),
    onExisting: Flag.Literals('on-existing', onExistingPolicies).pipe(
      Flag.withDescription('what to do when a resource exists (data is only ever reused)'),
      Flag.withDefault('ask')
    ),
    neonParentBranch: Flag.String('neon-parent-branch').pipe(
      Flag.withDescription('existing-branch mode: sandbox parent branch id'),
      Flag.optional
    ),
    secret: Flag.String('secret').pipe(
      Flag.withDescription(
        'repeatable: a secret the code reads, NAME[=base64-<bytes>|hex-<bytes>|vapid] (default base64-32), generated per environment group'
      ),
      Flag.atLeast(0)
    ),
    importFrom: Flag.Literals('import-from', importSources).pipe(
      Flag.withDescription(
        "Cloudflare apps moving off Vercel: first copy the Vercel project's Production and Development variables into the 1Password items"
      ),
      Flag.optional
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDescription('inspect and print planned changes without making them'),
      Flag.withDefault(false)
    )
  },
  options =>
    humanOnly(
      runFactory(options).pipe(
        Effect.catch(error =>
          Console.error(`provision factory: ${error.message}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.exitCode = 2
              })
            )
          )
        )
      )
    )
).pipe(
  Command.withDescription(
    'Create provider projects and resources with factory admin keys, mint scoped keys, and write them to Vercel (Cloudflare apps: 1Password items and GitHub).'
  )
)
