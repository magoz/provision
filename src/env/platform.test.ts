import { execFileSync } from 'node:child_process'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { defaultRepoConfig, type RepoConfig } from '../shared/repo-config.ts'
import { nodeTestLayer, temporaryDirectory } from '../testing/temporary.ts'
import {
  detectPlatform,
  describePlatform,
  mixedEvidenceNotice,
  type PlatformDetection
} from './platform.ts'

interface Case {
  /** Committed files. */
  readonly files?: Readonly<Record<string, string>>
  /** Files written after the commit (untracked, like links and generated files). */
  readonly untracked?: Readonly<Record<string, string>>
  /** Symlinks written after the commit: path → target. */
  readonly symlinks?: Readonly<Record<string, string>>
  /** Directories made after the commit. */
  readonly directories?: ReadonlyArray<string>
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

    const git = (...args: ReadonlyArray<string>) =>
      execFileSync('git', ['-C', checkout, ...args], {
        stdio: 'ignore',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'test',
          GIT_AUTHOR_EMAIL: 'test@example.test',
          GIT_COMMITTER_NAME: 'test',
          GIT_COMMITTER_EMAIL: 'test@example.test'
        }
      })

    const write = async (files: Readonly<Record<string, string>>) => {
      for (const [file, content] of Object.entries(files)) {
        await mkdir(dirname(join(checkout, file)), { recursive: true })
        await writeFile(join(checkout, file), content)
      }
    }

    yield* Effect.promise(async () => {
      git('init', '--quiet')
      await write(options.files ?? {})
      git('add', '--all')
      git('commit', '--quiet', '--allow-empty', '-m', 'init')
      await write(options.untracked ?? {})

      for (const directory of options.directories ?? []) {
        await mkdir(join(checkout, directory), { recursive: true })
      }

      for (const [file, target] of Object.entries(options.symlinks ?? {})) {
        await symlink(target, join(checkout, file))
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
      { platform: 'vercel', evidence: 'vercel.json', cloudflareEvidence: undefined }
    ],
    [
      'provision.appDir',
      { config: { declaresVercelApp: true } },
      { platform: 'vercel', evidence: 'provision.appDir/factory', cloudflareEvidence: undefined }
    ],
    [
      '--app-dir',
      { appDirFlag: true },
      { platform: 'vercel', evidence: '--app-dir', cloudflareEvidence: undefined }
    ],
    [
      '--vercel-project',
      { vercelProject: 'acme-web' },
      { platform: 'vercel', evidence: '--vercel-project', cloudflareEvidence: undefined }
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
      'an alchemy dependency without a marker file (not evidence)',
      {
        files: {
          'package.json': manifest({
            dependencies: { alchemy: '2.0.0' },
            devDependencies: { alchemy: '2.0.0' }
          })
        }
      },
      { platform: 'none' }
    ],
    [
      'Vercel and Alchemy evidence together (mid-migration): Vercel wins',
      {
        files: { 'alchemy.run.ts': '' },
        untracked: { '.vercel/project.json': vercelLink }
      },
      { platform: 'vercel', evidence: 'Vercel link', cloudflareEvidence: 'alchemy.run.ts' }
    ],
    [
      'provision.platform cloudflare over a Vercel link',
      { untracked: { '.vercel/project.json': vercelLink }, config: { platform: 'cloudflare' } },
      { platform: 'cloudflare', evidence: 'provision.platform' }
    ],
    [
      'provision.platform vercel over Alchemy',
      { files: { 'alchemy.run.ts': '' }, config: { platform: 'vercel' } },
      { platform: 'vercel', evidence: 'provision.platform', cloudflareEvidence: undefined }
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
          expect(detection).toMatchObject({
            platform: 'vercel',
            cloudflareEvidence: expected.cloudflareEvidence
          })
          expect(describePlatform(detection)).toMatch(/^vercel \(Vercel link .*project\.json\)$/)
          expect(Option.getOrUndefined(mixedEvidenceNotice(detection))).toMatch(
            /^both Vercel \(Vercel link .*\) and Cloudflare \(alchemy\.run\.ts\) evidence; using vercel\. Declare package\.json "provision": \{ "platform": "vercel" \} or \{ "platform": "cloudflare" \} to choose$/
          )
        } else {
          expect(detection).toEqual(expected)
          expect(Option.isNone(mixedEvidenceNotice(detection))).toBe(true)
        }
      })
    )
  }

  it.live('keeps an untracked vercel.json as Vercel evidence when nothing else competes', () =>
    Effect.gen(function* () {
      expect(yield* detect({ untracked: { 'vercel.json': '{}' } })).toEqual({
        platform: 'vercel',
        evidence: 'untracked vercel.json',
        cloudflareEvidence: undefined
      })
    })
  )

  it.live('lets a Cloudflare marker win over an untracked vercel.json', () =>
    Effect.gen(function* () {
      expect(
        yield* detect({ files: { 'wrangler.jsonc': '{}' }, untracked: { 'vercel.json': '{}' } })
      ).toEqual({ platform: 'cloudflare', evidence: 'wrangler.jsonc' })
    })
  )

  it.live(
    'keeps a committed vercel.json beside a Cloudflare marker as Vercel (with the notice)',
    () =>
      Effect.gen(function* () {
        const detection = yield* detect({ files: { 'vercel.json': '{}', 'alchemy.run.ts': '' } })

        expect(detection).toEqual({
          platform: 'vercel',
          evidence: 'vercel.json',
          cloudflareEvidence: 'alchemy.run.ts'
        })
        expect(Option.isSome(mixedEvidenceNotice(detection))).toBe(true)
      })
  )

  it.live('counts only regular files as Cloudflare markers', () =>
    Effect.gen(function* () {
      expect(
        yield* detect({
          directories: ['wrangler.toml'],
          symlinks: { 'alchemy.run.ts': 'missing.ts' }
        })
      ).toEqual({ platform: 'none' })
      expect(
        yield* detect({ files: { 'real.ts': '' }, symlinks: { 'alchemy.run.ts': 'real.ts' } })
      ).toEqual({ platform: 'cloudflare', evidence: 'alchemy.run.ts' })
    })
  )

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
})
