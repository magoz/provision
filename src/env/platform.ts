import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import type { RepoConfig } from '../shared/repo-config.ts'
import { fail } from './domain.ts'
import { findVercelEvidence, occupied } from './vercel.ts'

/** Every platform `provision env` can report; part of the public contract. */
export const platforms = ['vercel', 'cloudflare', 'none'] as const

export type Platform = (typeof platforms)[number]

/**
 * Where the selected app runs, and the evidence for it:
 * - `vercel`: env files come from Vercel and `--database` allocates Neon leases;
 * - `cloudflare`: deployed with Alchemy or Wrangler; secrets are read at deploy/dev time and local
 *   databases belong to the repository's own `provision.setup`, so `env` writes no env files;
 * - `none`: a library or tool.
 */
export type PlatformDetection =
  | { readonly platform: 'vercel'; readonly evidence: string }
  | { readonly platform: 'cloudflare'; readonly evidence: string }
  | { readonly platform: 'none' }

/** Files at the app root that only a Cloudflare (Alchemy or Wrangler) app has. */
export const cloudflareFiles = [
  'alchemy.run.ts',
  'alchemy.run.mts',
  'alchemy.run.js',
  'wrangler.toml',
  'wrangler.json',
  'wrangler.jsonc'
] as const

const Dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))

const AppManifest = Schema.fromJsonString(
  Schema.Struct({ dependencies: Dependencies, devDependencies: Dependencies })
)

/** Why the app at `directory` is a Cloudflare app, if it is. */
export const findCloudflareEvidence = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    for (const file of cloudflareFiles) {
      if (yield* occupied(path.join(directory, file))) return Option.some(file)
    }

    const manifestFile = path.join(directory, 'package.json')

    if (!(yield* occupied(manifestFile))) return Option.none<string>()

    const manifest = yield* fs.readFileString(manifestFile).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(AppManifest)),
      Effect.mapError(() => fail(`cannot read app dependencies from ${manifestFile}`))
    )

    const declaresAlchemy = [manifest.dependencies, manifest.devDependencies].some(
      dependencies => dependencies !== undefined && Object.hasOwn(dependencies, 'alchemy')
    )

    return declaresAlchemy ? Option.some('alchemy dependency') : Option.none<string>()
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
 * 3. Cloudflare evidence at the app root: `alchemy.run.{ts,mts,js}`, `wrangler.{toml,json,jsonc}`,
 *    or `alchemy` in the app's `dependencies`/`devDependencies`;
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
      return { platform: 'vercel', evidence: 'provision.platform' } satisfies PlatformDetection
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

    if (Option.isSome(vercel)) {
      return { platform: 'vercel', evidence: vercel.value } satisfies PlatformDetection
    }

    const cloudflare = yield* findCloudflareEvidence(request.directory)

    if (Option.isSome(cloudflare)) {
      return { platform: 'cloudflare', evidence: cloudflare.value } satisfies PlatformDetection
    }

    return { platform: 'none' } satisfies PlatformDetection
  })

/** `cloudflare (alchemy.run.ts)`: the platform and its evidence, for output. */
export const describePlatform = (detection: PlatformDetection) =>
  detection.platform === 'none' ? 'none' : `${detection.platform} (${detection.evidence})`
