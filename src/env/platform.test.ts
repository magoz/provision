import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultRepoConfig, type RepoConfig } from '../shared/repo-config.ts'
import { nodeTestLayer, temporaryDirectory } from '../testing/temporary.ts'
import { detectPlatform, describePlatform, type PlatformDetection } from './platform.ts'

interface Case {
  readonly files?: Readonly<Record<string, string>>
  readonly config?: Partial<RepoConfig>
  readonly appDir?: string
  readonly appDirFlag?: boolean
  readonly vercelProject?: string
}

/** Detects the platform of a fresh Git checkout holding `files`. */
const detect = (options: Case = {}) =>
  Effect.gen(function* () {
    const checkout = yield* temporaryDirectory('provision-platform')
    const appDir = options.appDir ?? '.'

    yield* Effect.promise(async () => {
      execFileSync('git', ['-C', checkout, 'init', '--quiet'], { stdio: 'ignore' })

      for (const [file, content] of Object.entries(options.files ?? {})) {
        await mkdir(dirname(join(checkout, file)), { recursive: true })
        await writeFile(join(checkout, file), content)
      }
    })

    return yield* detectPlatform({
      checkout,
      appDir,
      directory: join(checkout, appDir),
      config: { ...defaultRepoConfig, appDir, ...options.config },
      appDirFlag: options.appDirFlag ?? false,
      source: undefined,
      vercelProject: options.vercelProject
    })
  }).pipe(Effect.provide(nodeTestLayer))

const manifest = (value: Record<string, unknown>) => JSON.stringify({ name: 'app', ...value })
const vercelLink = JSON.stringify({ orgId: 'team_1', projectId: 'prj_1' })

describe('detectPlatform', () => {
  const cases: ReadonlyArray<readonly [string, Case, PlatformDetection]> = [
    ['nothing', { files: { 'package.json': manifest({}) } }, { platform: 'none' }],
    [
      'a committed vercel.json',
      { files: { 'vercel.json': '{}' } },
      { platform: 'vercel', evidence: 'vercel.json' }
    ],
    [
      'provision.appDir',
      { config: { declaresVercelApp: true } },
      { platform: 'vercel', evidence: 'provision.appDir/factory' }
    ],
    ['--app-dir', { appDirFlag: true }, { platform: 'vercel', evidence: '--app-dir' }],
    [
      '--vercel-project',
      { vercelProject: 'acme-web' },
      { platform: 'vercel', evidence: '--vercel-project' }
    ],
    [
      'alchemy.run.ts',
      { files: { 'alchemy.run.ts': '' } },
      { platform: 'cloudflare', evidence: 'alchemy.run.ts' }
    ],
    [
      'alchemy.run.mts',
      { files: { 'alchemy.run.mts': '' } },
      { platform: 'cloudflare', evidence: 'alchemy.run.mts' }
    ],
    [
      'wrangler.jsonc',
      { files: { 'wrangler.jsonc': '{}' } },
      { platform: 'cloudflare', evidence: 'wrangler.jsonc' }
    ],
    [
      'wrangler.toml',
      { files: { 'wrangler.toml': '' } },
      { platform: 'cloudflare', evidence: 'wrangler.toml' }
    ],
    [
      'an alchemy dependency',
      { files: { 'package.json': manifest({ dependencies: { alchemy: '2.0.0' } }) } },
      { platform: 'cloudflare', evidence: 'alchemy dependency' }
    ],
    [
      'an alchemy devDependency',
      { files: { 'package.json': manifest({ devDependencies: { alchemy: '2.0.0' } }) } },
      { platform: 'cloudflare', evidence: 'alchemy dependency' }
    ],
    [
      'an unrelated dependency named like alchemy',
      { files: { 'package.json': manifest({ dependencies: { '@alchemy.run/cloudflare': '2' } }) } },
      { platform: 'none' }
    ],
    [
      'Vercel and Alchemy evidence together (mid-migration): Vercel wins',
      {
        files: {
          '.vercel/project.json': vercelLink,
          'alchemy.run.ts': '',
          'package.json': manifest({ dependencies: { alchemy: '2.0.0' } })
        }
      },
      { platform: 'vercel', evidence: 'Vercel link' }
    ],
    [
      'provision.platform cloudflare over a Vercel link',
      { files: { '.vercel/project.json': vercelLink }, config: { platform: 'cloudflare' } },
      { platform: 'cloudflare', evidence: 'provision.platform' }
    ],
    [
      'provision.platform vercel over Alchemy',
      { files: { 'alchemy.run.ts': '' }, config: { platform: 'vercel' } },
      { platform: 'vercel', evidence: 'provision.platform' }
    ],
    [
      'Cloudflare evidence in the app directory of a monorepo',
      {
        appDir: 'apps/worker',
        files: { 'apps/worker/package.json': '{}', 'apps/worker/alchemy.run.ts': '' }
      },
      { platform: 'cloudflare', evidence: 'alchemy.run.ts' }
    ]
  ]

  for (const [name, options, expected] of cases) {
    it.live(`classifies ${name}`, () =>
      Effect.gen(function* () {
        const detection = yield* detect(options)

        // A Vercel link's evidence names the link file, whose temporary path varies.
        if (expected.platform === 'vercel' && expected.evidence === 'Vercel link') {
          expect(detection.platform).toBe('vercel')
          expect(describePlatform(detection)).toMatch(/^vercel \(Vercel link .*project\.json\)$/)
        } else {
          expect(detection).toEqual(expected)
        }
      })
    )
  }

  it.live('ignores Cloudflare evidence outside the selected app directory', () =>
    Effect.gen(function* () {
      const detection = yield* detect({
        appDir: 'apps/web',
        files: { 'apps/web/package.json': '{}', 'alchemy.run.ts': '' }
      })

      expect(detection).toEqual({ platform: 'none' })
    })
  )

  it.live('refuses --vercel-project for a declared Cloudflare app', () =>
    Effect.gen(function* () {
      const error = yield* detect({
        config: { platform: 'cloudflare' },
        vercelProject: 'acme-web'
      }).pipe(Effect.flip)

      expect(error.message).toContain('provision.platform')
    })
  )

  it.live('fails on an unreadable app package.json instead of guessing', () =>
    Effect.gen(function* () {
      const error = yield* detect({ files: { 'package.json': '{' } }).pipe(Effect.flip)

      expect(error.message).toContain('cannot read app dependencies')
    })
  )
})
