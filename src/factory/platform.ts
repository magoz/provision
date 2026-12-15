import { Effect, Option } from 'effect'
import { detectPlatform, mixedEvidenceNotice } from '../env/platform.ts'
import { factorySteps, type FactoryStep, type RepoConfig } from '../shared/repo-config.ts'
import { factoryError } from './context.ts'

/**
 * What the factory provisions for, from `provision env`'s platform detection:
 * - `cloudflare`: deployed with Alchemy from GitHub Actions. Alchemy owns every Cloudflare
 *   resource, so the factory creates none and no Vercel project (only AI Gateway keys on the
 *   factory's Vercel team); values go to 1Password items;
 * - `vercel`: everything else, including a repository with no evidence yet (the `vercel` step
 *   creates its project), as before Cloudflare apps.
 */
export type FactoryPlatform =
  | { readonly kind: 'vercel' }
  | { readonly kind: 'cloudflare'; readonly evidence: string }

/** Steps only one platform runs; every other step runs on both. */
const cloudflareOnlySteps: ReadonlyArray<FactoryStep> = ['cloudflare-infra', 'github']

/** Alchemy owns a Cloudflare app's Cloudflare resources (R2 through its binding, domains). */
const vercelOnlySteps: ReadonlyArray<FactoryStep> = ['vercel', 'r2', 'domain']

/** The steps a platform can run, in canonical order. */
export const platformSteps = (platform: FactoryPlatform['kind']) =>
  factorySteps.filter(step =>
    platform === 'cloudflare'
      ? !vercelOnlySteps.includes(step)
      : !cloudflareOnlySteps.includes(step)
  )

/**
 * A repository's steps when it declares none: its platform's, except `cloudflare-infra` unless it
 * declares the command that step runs (`provision.factory.infra`).
 */
export const defaultSteps = (platform: FactoryPlatform['kind'], infra: string | undefined) =>
  platformSteps(platform).filter(step => step !== 'cloudflare-infra' || infra !== undefined)

const notForPlatform = (platform: FactoryPlatform['kind']) =>
  platform === 'cloudflare'
    ? 'not for Cloudflare apps: Alchemy owns their Cloudflare resources (Workers, R2, domains) and they have no Vercel project'
    : 'for Cloudflare apps only; this checkout is a Vercel app (declare package.json "provision": { "platform": "cloudflare" } if it is not)'

/**
 * Detects the checkout's platform the way `provision env` does, from local evidence only, with
 * the notice `env` prints for an app that has both Vercel and Cloudflare evidence.
 */
export const resolveFactoryPlatform = (root: string, config: RepoConfig, directory: string) =>
  detectPlatform({
    checkout: root,
    appDir: config.appDir,
    directory,
    config,
    appDirFlag: false,
    source: undefined,
    vercelProject: undefined
  }).pipe(
    Effect.mapError(error => factoryError(error.message)),
    Effect.map(detection => ({
      platform:
        detection.platform === 'cloudflare'
          ? ({ kind: 'cloudflare', evidence: detection.evidence } satisfies FactoryPlatform)
          : ({ kind: 'vercel' } satisfies FactoryPlatform),
      notice: mixedEvidenceNotice(detection)
    }))
  )

const isFactoryStep = (value: string): value is FactoryStep =>
  factorySteps.some(step => step === value)

/**
 * The steps to run: `--only` narrows the repository's steps (`provision.factory.steps`, else
 * {@link defaultSteps}); execution order is always the canonical order. A step of the other
 * platform fails, declared or requested, before anything is read, and so does
 * `provision.factory.infra` on a Vercel app.
 */
export const selectSteps = (
  platform: FactoryPlatform['kind'],
  factory: Pick<RepoConfig['factory'], 'steps' | 'infra'>,
  only: Option.Option<string>
) =>
  Effect.gen(function* () {
    const declared = factory.steps
    const available = platformSteps(platform)
    const foreign = (steps: ReadonlyArray<FactoryStep>) =>
      steps.filter(step => !available.includes(step))
    const declaredForeign = foreign(declared ?? [])

    if (declaredForeign.length > 0) {
      return yield* factoryError(
        `package.json provision.factory.steps lists ${declaredForeign.join(', ')}, ${notForPlatform(platform)}`
      )
    }

    if (factory.infra !== undefined && !available.includes('cloudflare-infra')) {
      return yield* factoryError(
        `package.json provision.factory.infra (the cloudflare-infra step's command) is ${notForPlatform(platform)}`
      )
    }

    const configured = declared ?? defaultSteps(platform, factory.infra)

    if (Option.isNone(only)) return configured

    const requested = only.value
      .split(',')
      .map(step => step.trim())
      .filter(step => step.length > 0)
    const unknown = requested.filter(step => !isFactoryStep(step))

    if (unknown.length > 0 || requested.length === 0) {
      return yield* factoryError(
        `--only accepts ${available.join(', ')}${unknown.length > 0 ? `; unknown: ${unknown.join(', ')}` : ''}`
      )
    }

    const requestedForeign = foreign(requested.filter(isFactoryStep))

    if (requestedForeign.length > 0) {
      return yield* factoryError(
        `--only ${requestedForeign.join(', ')}: ${notForPlatform(platform)}`
      )
    }

    if (requested.includes('cloudflare-infra') && factory.infra === undefined) {
      return yield* factoryError(
        '--only cloudflare-infra: the step runs package.json provision.factory.infra, which this repository does not declare'
      )
    }

    const outside = requested.filter(step => !configured.some(candidate => candidate === step))

    if (outside.length > 0) {
      return yield* factoryError(
        `--only names steps this repository does not declare in provision.factory.steps: ${outside.join(', ')}`
      )
    }

    return configured.filter(step => requested.includes(step))
  })
