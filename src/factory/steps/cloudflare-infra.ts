import { Console, Effect, FileSystem, Option, Path, Redacted } from 'effect'
import { inherit, type ProcessError } from '../../shared/process.ts'
import { serviceAccountTokenVariable } from '../../shared/service-account.ts'
import { factoryError, type FactoryContext } from '../context.ts'
import { describeItem, readDeliveryItem } from '../delivery-items.ts'

/**
 * The shell the command runs in: POSIX `sh -c`, never the operator's login shell, whose profile
 * could set the variables below back to the operator's own.
 */
export const infraShell = '/bin/sh'

/**
 * Inherited variables the command never sees: they are removed from its environment before the
 * factory's values are set, so it never deploys or reaches 1Password with what the operator's
 * shell holds: other Cloudflare credentials (a global API key and its email, the legacy
 * `CF_API_TOKEN`), a 1Password Connect server, and `ALCHEMY_PROFILE` (which would make Alchemy
 * prefer a stored login over the token).
 */
export const infraClearedVariables = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_KEY',
  'CLOUDFLARE_EMAIL',
  'CLOUDFLARE_ACCOUNT_EMAIL',
  'CF_API_TOKEN',
  serviceAccountTokenVariable,
  'OP_CONNECT_HOST',
  'OP_CONNECT_TOKEN',
  'ALCHEMY_PROFILE'
] as const

/**
 * Whether a `NODE_DEBUG` value turns on Node's `child_process` debug log, which prints every
 * spawn's options, its environment included: a comma-separated list of sections, compared
 * case-insensitively, `*` matching anything (as Node's `debuglog` reads it). Entries are trimmed,
 * which Node does not do, so a doubtful value counts as on.
 */
export const nodeDebugLogsChildProcess = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry !== '')
    .some(entry =>
      new RegExp(
        `^${entry.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replaceAll('*', '.*')}$`,
        'i'
      ).test('child_process')
    )

/** One run of the app's infrastructure command; values stay redacted until the child gets them. */
export interface InfraRun {
  /** `provision.factory.infra`, with ` --dry-run` appended in a dry run. */
  readonly command: string
  /** The checkout root, where `package.json` declares the command. */
  readonly cwd: string
  /** Set after {@link infraClearedVariables} are removed. */
  readonly env: Readonly<Record<string, Redacted.Redacted<string>>>
}

const rerun = 'then rerun --only cloudflare-infra'

/**
 * What the `cloudflare-infra` step runs, or why it cannot: the repository's command, from the
 * checkout root, with the factory's Cloudflare infrastructure token and account and its own
 * 1Password service-account token (the one that writes the delivery items, so the command can
 * write the keys it mints into them). Refused: a Vercel app, a repository without
 * `provision.factory.infra`, a factory item without a cloudflare section or the token (or with the
 * deploy token in its place), a run that does not use the factory's stored token, a checkout
 * without `node_modules`, and Node's `child_process` debug log (`NODE_DEBUG`), which would print
 * the values. `provision factory` checks this before any step runs (so no step changes anything
 * when the infra step would refuse), and the step again.
 */
export const infraRun = (context: FactoryContext) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const platform = context.platform
    const factory = context.factory

    if (platform.kind !== 'cloudflare') {
      return yield* factoryError('the cloudflare-infra step is for Cloudflare apps')
    }

    const infra = context.repoConfig.factory.infra

    if (infra === undefined) {
      return yield* factoryError(
        'the cloudflare-infra step runs package.json provision.factory.infra, which this repository does not declare'
      )
    }

    const cloudflare = context.credentials.cloudflare

    if (cloudflare === undefined) {
      return yield* factoryError(
        `factory ${factory}'s item has no cloudflare section (cloudflare.account_id is the account the infrastructure command deploys to)`
      )
    }

    const token = platform.deploy.infraCloudflareApiToken

    if (token === undefined) {
      return yield* factoryError(
        `factory ${factory}'s item has no deploy.infra_cloudflare_api_token (a Cloudflare token that may manage the account's API tokens; never deploy.cloudflare_api_token); fill it, check it with provision config verify ${factory}, then rerun`
      )
    }

    if (Redacted.value(token) === Redacted.value(platform.deploy.cloudflareApiToken)) {
      return yield* factoryError(
        `factory ${factory}'s deploy.infra_cloudflare_api_token is its deploy token (deploy.cloudflare_api_token, which every app's CI holds); give the cloudflare-infra step a token of its own, then rerun`
      )
    }

    const auth = platform.writer.auth

    if (auth.kind !== 'credential') {
      return yield* factoryError(
        auth.kind === 'environment'
          ? `the cloudflare-infra step gives the command factory ${factory}'s stored 1Password service-account token, but this run uses OP_SERVICE_ACCOUNT_TOKEN from the environment; unset it, then rerun`
          : `the cloudflare-infra step gives the command factory ${factory}'s stored 1Password service-account token, and none is stored; store one that writes the delivery vaults with provision config op-token set --factory ${factory}, then rerun`
      )
    }

    const root = context.checkout.root
    const installed = yield* fs
      .exists(path.join(root, 'node_modules'))
      .pipe(Effect.orElseSucceed(() => false))

    if (!installed) {
      return yield* factoryError(
        `${root} has no node_modules: install its dependencies first (provision env --repo ${root}, or pnpm install), then rerun`
      )
    }

    if (nodeDebugLogsChildProcess(process.env['NODE_DEBUG'])) {
      return yield* factoryError(
        "NODE_DEBUG turns on Node's child_process debug log, which would print the cloudflare-infra command's environment (its tokens); unset NODE_DEBUG (or leave child_process out of it), then rerun"
      )
    }

    return {
      command: context.dryRun ? `${infra} --dry-run` : infra,
      cwd: root,
      env: {
        CLOUDFLARE_API_TOKEN: token,
        CLOUDFLARE_ACCOUNT_ID: Redacted.make(cloudflare.accountId),
        [serviceAccountTokenVariable]: auth.token
      }
    } satisfies InfraRun
  })

/** Why the command failed; never its output, which already streamed to the terminal. */
const describeFailure = (command: string, error: ProcessError) => {
  switch (error.failure.kind) {
    case 'exit':
      return `${command} exited with ${error.failure.exitCode} (its output is above); the other steps keep their results: fix it, ${rerun}`
    case 'not-found':
      return `${infraShell} is not installed, so ${command} could not run`
    case 'failed':
      return `${command} could not be run`
  }
}

/**
 * A Cloudflare app's own infrastructure (for example R2 buckets and bucket-scoped tokens, whose
 * keys it writes into the delivery items): the repository's idempotent command
 * (`provision.factory.infra`), run unattended through `sh -c` from the checkout root, its output
 * streamed and its stdin closed. A dry run runs it with ` --dry-run` appended, so the command plans
 * instead of deploying. A non-zero exit fails the step. The values it gets are never printed.
 */
export const cloudflareInfraStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    const run = yield* infraRun(context)

    // The command writes into both items; the steps before it create them. A dry run plans
    // without them.
    if (!context.dryRun && context.platform.kind === 'cloudflare') {
      const { writer, items } = context.platform

      for (const target of [items.development, items.production]) {
        if (Option.isNone(yield* readDeliveryItem(writer, target.location))) {
          return yield* factoryError(
            `${describeItem(target.location)} does not exist, and the infrastructure command writes into it: run the full provision factory first (its earlier steps create the items), ${rerun}`
          )
        }
      }
    }

    yield* Console.log(
      `  ${context.dryRun ? 'planning' : 'running'}: ${run.command} (in ${run.cwd}, with CLOUDFLARE_API_TOKEN from deploy.infra_cloudflare_api_token, CLOUDFLARE_ACCOUNT_ID from cloudflare.account_id, and the factory's ${serviceAccountTokenVariable})`
    )

    yield* inherit(infraShell, ['-c', run.command], {
      cwd: run.cwd,
      env: Object.fromEntries(
        Object.entries(run.env).map(([name, value]) => [name, Redacted.value(value)])
      ),
      unsetEnv: infraClearedVariables,
      closeStdin: true
    }).pipe(Effect.mapError(error => factoryError(describeFailure(run.command, error))))

    yield* Console.log(`  ${run.command}: done`)
  })
