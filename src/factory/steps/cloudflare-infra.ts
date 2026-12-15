import { Console, Effect, FileSystem, Path, Redacted } from 'effect'
import { inherit, type ProcessError } from '../../shared/process.ts'
import { serviceAccountTokenVariable } from '../../shared/service-account.ts'
import { factoryError, type FactoryContext } from '../context.ts'

/**
 * The shell the command runs in: POSIX `sh -c`, never the operator's login shell, whose profile
 * could set the variables below back to the operator's own.
 */
export const infraShell = '/bin/sh'

/**
 * Inherited variables the command never sees: they are removed from its environment before the
 * factory's values are set, so it never deploys with what the operator's shell holds
 * (`ALCHEMY_PROFILE` would make Alchemy prefer a stored login over the token).
 */
export const infraClearedVariables = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  serviceAccountTokenVariable,
  'ALCHEMY_PROFILE'
] as const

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
 * write the keys it mints into them). Refused before anything runs: a Vercel app, a repository
 * without `provision.factory.infra`, a factory item without the token (or with the deploy token in
 * its place), a run that does not use the factory's stored token, and a checkout without
 * `node_modules`.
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
        `factory ${factory}'s item has no deploy.infra_cloudflare_api_token (a Cloudflare token that may manage the account's API tokens; never deploy.cloudflare_api_token); fill it, check it with provision config verify ${factory}, ${rerun}`
      )
    }

    if (Redacted.value(token) === Redacted.value(platform.deploy.cloudflareApiToken)) {
      return yield* factoryError(
        `factory ${factory}'s deploy.infra_cloudflare_api_token is its deploy token (deploy.cloudflare_api_token, which every app's CI holds); give the cloudflare-infra step a token of its own, ${rerun}`
      )
    }

    const auth = platform.writer.auth

    if (auth.kind !== 'credential') {
      return yield* factoryError(
        auth.kind === 'environment'
          ? `the cloudflare-infra step gives the command factory ${factory}'s stored 1Password service-account token, but this run uses OP_SERVICE_ACCOUNT_TOKEN from the environment; unset it, ${rerun}`
          : `the cloudflare-infra step gives the command factory ${factory}'s stored 1Password service-account token, and none is stored; store one that writes the delivery vaults with provision config op-token set --factory ${factory}, ${rerun}`
      )
    }

    const root = context.checkout.root
    const installed = yield* fs
      .exists(path.join(root, 'node_modules'))
      .pipe(Effect.orElseSucceed(() => false))

    if (!installed) {
      return yield* factoryError(
        `${root} has no node_modules: install its dependencies first (provision env --repo ${root}, or pnpm install), ${rerun}`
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
