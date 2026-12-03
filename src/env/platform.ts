import { Effect, FileSystem, Option, Path } from 'effect'
import type { RepoConfig } from '../shared/repo-config.ts'
import { fail } from './domain.ts'
import { findVercelEvidence } from './vercel.ts'

/** Every platform `provision env` can report; part of the public contract. */
export const platforms = ['vercel', 'cloudflare', 'none'] as const

export type Platform = (typeof platforms)[number]

/**
 * Where the selected app runs, and the evidence for it:
 * - `vercel`: env files come from Vercel and `--database` allocates Neon leases;
 * - `cloudflare`: deployed with Alchemy or Wrangler; deployed secrets are read at deploy/dev time
 *   and local databases belong to the repository's own `provision.setup`, so `env` pulls nothing
 *   from Vercel (development values may still come from 1Password through `provision.env`);
 * - `none`: a library or tool.
 */
export type PlatformDetection =
  | {
      readonly platform: 'vercel'
      readonly evidence: string
      /**
       * Cloudflare evidence found beside the Vercel evidence (an app mid-migration) when
       * `provision.platform` does not decide; `env` prints a notice naming both.
       */
      readonly cloudflareEvidence: string | undefined
    }
  | { readonly platform: 'cloudflare'; readonly evidence: string }
  | { readonly platform: 'none' }

/** Marker files at the app root that only a Cloudflare (Alchemy or Wrangler) app has. */
export const cloudflareFiles = [
  'alchemy.run.ts',
  'alchemy.run.mts',
  'alchemy.run.js',
  'wrangler.toml',
  'wrangler.json',
  'wrangler.jsonc'
] as const

/**
 * Why the app at `directory` is a Cloudflare app, if it is: the first marker that is a regular
 * file (a directory or a dangling symlink with that name is not evidence).
 */
export const findCloudflareEvidence = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    for (const file of cloudflareFiles) {
      const isFile = yield* fs.stat(path.join(directory, file)).pipe(
        Effect.map(info => info.type === 'File'),
        Effect.orElseSucceed(() => false)
      )

      if (isFile) return Option.some(file)
    }

    return Option.none<string>()
  })

export interface PlatformRequest {
  /** Absolute checkout root. */
  readonly checkout: string
  /** Checkout-relative app directory. */
  readonly appDir: string
  /** Absolute app directory. */
  readonly directory: string
  readonly config: RepoConfig
  /** Whether `--app-dir` was given (an explicit Vercel declaration, as before platforms). */
  readonly appDirFlag: boolean
  readonly source: string | undefined
  readonly vercelProject: string | undefined
}

/**
 * Classifies the selected app from local evidence. Precedence:
 * 1. `provision.platform` (explicit; `--vercel-project` contradicting it fails);
 * 2. Vercel evidence (see {@link findVercelEvidence}), so every app that was a Vercel app before
 *    Cloudflare support stays one, including one mid-migration that already has an Alchemy stack;
 *    only an untracked `vercel.json` gives way to a Cloudflare marker;
 * 3. Cloudflare evidence: a marker file at the app root (`alchemy.run.{ts,mts,js}`,
 *    `wrangler.{toml,json,jsonc}`); dependencies are not evidence (tools and libraries use them);
 * 4. otherwise `none`.
 */
export const detectPlatform = (request: PlatformRequest) =>
  Effect.gen(function* () {
    const declared = request.config.platform

    if (declared === 'cloudflare') {
      if (request.vercelProject !== undefined) {
        return yield* fail('--vercel-project conflicts with package.json provision.platform')
      }

      return { platform: 'cloudflare', evidence: 'provision.platform' } satisfies PlatformDetection
    }

    if (declared === 'vercel') {
      return {
        platform: 'vercel',
        evidence: 'provision.platform',
        cloudflareEvidence: undefined
      } satisfies PlatformDetection
    }

    const vercel = yield* findVercelEvidence({
      checkout: request.checkout,
      appDir: request.appDir,
      declared: request.appDirFlag
        ? '--app-dir'
        : request.config.declaresVercelApp
          ? 'provision.appDir/factory'
          : undefined,
      source: request.source,
      vercelProject: request.vercelProject
    })

    const cloudflare = yield* findCloudflareEvidence(request.directory)

    if (Option.isSome(vercel) && !(vercel.value.weak && Option.isSome(cloudflare))) {
      return {
        platform: 'vercel',
        evidence: vercel.value.evidence,
        cloudflareEvidence: Option.getOrUndefined(cloudflare)
      } satisfies PlatformDetection
    }

    if (Option.isSome(cloudflare)) {
      return { platform: 'cloudflare', evidence: cloudflare.value } satisfies PlatformDetection
    }

    return { platform: 'none' } satisfies PlatformDetection
  })

/**
 * The notice for an app with both Vercel and Cloudflare evidence and no `provision.platform`:
 * it stays a Vercel app, as it was before Cloudflare support.
 */
export const mixedEvidenceNotice = (detection: PlatformDetection) =>
  detection.platform === 'vercel' && detection.cloudflareEvidence !== undefined
    ? Option.some(
        `both Vercel (${detection.evidence}) and Cloudflare (${detection.cloudflareEvidence}) evidence; ` +
          'using vercel. Declare package.json "provision": { "platform": "vercel" } or ' +
          '{ "platform": "cloudflare" } to choose'
      )
    : Option.none<string>()

/** `cloudflare (alchemy.run.ts)`: the platform and its evidence, for output. */
export const describePlatform = (detection: PlatformDetection) =>
  detection.platform === 'none' ? 'none' : `${detection.platform} (${detection.evidence})`
