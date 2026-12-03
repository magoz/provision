import { Console, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { gitOutput, gitSucceeds } from '../shared/git.ts'
import { capture, inherit } from '../shared/process.ts'
import { ensureLinkIgnored, writeProjectLink } from '../shared/vercel-link.ts'
import { fail, VercelLinkRequired } from './domain.ts'
import {
  ensureLocalDirectory,
  ensureProvisionPaths,
  ensureRegularFile,
  resolveAppDirectory,
  resolveCheckout
} from './paths.ts'

const VercelProjectIdentity = Schema.fromJsonString(
  Schema.Struct({ orgId: Schema.String, projectId: Schema.String })
)

const VercelProject = Schema.fromJsonString(
  Schema.Struct({ id: Schema.String, accountId: Schema.String, name: Schema.String })
)

/** A project in the Vercel CLI's current scope, by name or id (what `vercel link --project` took). */
const lookupProject = (directory: string, nameOrId: string) =>
  Effect.gen(function* () {
    const result = yield* capture('vercel', [
      'api',
      `/v9/projects/${encodeURIComponent(nameOrId)}`,
      '--raw',
      '--non-interactive',
      '--no-color',
      '--cwd',
      directory
    ]).pipe(Effect.mapError(() => fail('Vercel CLI (vercel) could not be started')))

    if (result.exitCode !== 0) {
      return yield* fail(
        /\(\s*404\s*\)\s*$/u.test(result.stderr.trim())
          ? `Vercel project ${nameOrId} was not found in the Vercel CLI's current scope`
          : `Vercel project lookup for ${nameOrId} failed; Vercel response suppressed`
      )
    }

    return yield* Schema.decodeUnknownEffect(VercelProject)(result.stdout).pipe(
      Effect.mapError(() =>
        fail(`Vercel project lookup for ${nameOrId} returned an unexpected shape`)
      )
    )
  })

/** `orgId:projectId` from a `.vercel/project.json`, which must be a regular local file. */
export const readVercelIdentity = (projectFile: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* ensureRegularFile(projectFile, 'Vercel project identity')

    const content = yield* fs
      .readFileString(projectFile)
      .pipe(Effect.mapError(() => fail(`cannot read Vercel project identity from ${projectFile}`)))

    const parsed = yield* Schema.decodeUnknownEffect(VercelProjectIdentity)(content).pipe(
      Effect.mapError(() => fail(`invalid Vercel project identity in ${projectFile}`))
    )

    return `${parsed.orgId}:${parsed.projectId}`
  })

/** Every checkout `git worktree list` reports for the repository of `checkout`. */
const listCheckouts = (checkout: string) =>
  gitOutput(checkout, ['worktree', 'list', '--porcelain']).pipe(
    Effect.map(listed =>
      Option.getOrElse(listed, () => '')
        .split('\n')
        .flatMap(line => (line.startsWith('worktree ') ? [line.slice('worktree '.length)] : []))
    )
  )

/** Whether anything occupies `file`, counting a dangling symlink (validation rejects it later). */
export const occupied = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) return true

    return yield* fs.readLink(file).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  })

export interface VercelEvidenceRequest {
  /** Absolute checkout root. */
  readonly checkout: string
  readonly appDir: string
  /**
   * What declares the app explicitly (`provision.appDir`, `provision.factory`, or `--app-dir`), if
   * anything.
   */
  readonly declared: string | undefined
  readonly source: string | undefined
  readonly vercelProject: string | undefined
}

/**
 * Vercel evidence. `weak` is only an untracked `vercel.json`: it counted before Cloudflare
 * support and still does, except against a Cloudflare marker file (a stray or generated file
 * must not turn a Wrangler or Alchemy app into a Vercel app).
 */
export interface VercelEvidence {
  readonly evidence: string
  readonly weak: boolean
}

/**
 * Why the selected app is deployed on Vercel, from local evidence only (no network, no env
 * files): an explicit declaration or `--vercel-project`; the app's committed `vercel.json`; a
 * Vercel link (the app's `.vercel/project.json`, or a root `.vercel/repo.json`) in this checkout,
 * `--source`, or any worktree of the repository; else, weakly, an untracked `vercel.json`. `None`
 * without any (libraries, tools, apps on other platforms): there is nothing to link, pull, or
 * allocate.
 */
export const findVercelEvidence = (request: VercelEvidenceRequest) =>
  Effect.gen(function* () {
    const strong = (evidence: string) => Option.some<VercelEvidence>({ evidence, weak: false })

    if (request.declared !== undefined) return strong(request.declared)
    if (request.vercelProject !== undefined) return strong('--vercel-project')

    const path = yield* Path.Path
    const vercelJson = path.join(request.appDir, 'vercel.json')
    const hasVercelJson = yield* occupied(path.join(request.checkout, vercelJson))

    if (
      hasVercelJson &&
      (yield* gitSucceeds(request.checkout, ['ls-files', '--error-unmatch', '--', vercelJson]))
    ) {
      return strong('vercel.json')
    }

    const { source } = request
    const sources =
      source === undefined
        ? []
        : [yield* resolveCheckout(source).pipe(Effect.orElseSucceed(() => path.resolve(source)))]

    for (const checkout of [
      request.checkout,
      ...sources,
      ...(yield* listCheckouts(request.checkout))
    ]) {
      const links = [
        path.join(checkout, request.appDir, '.vercel', 'project.json'),
        path.join(checkout, '.vercel', 'repo.json')
      ]

      for (const link of links) {
        if (yield* occupied(link)) return strong(`Vercel link ${link}`)
      }
    }

    if (hasVercelJson) {
      return Option.some<VercelEvidence>({ evidence: 'untracked vercel.json', weak: true })
    }

    return Option.none<VercelEvidence>()
  })

const originUrl = (cwd: string) =>
  gitOutput(cwd, ['remote', 'get-url', 'origin']).pipe(Effect.map(Option.getOrElse(() => '')))

/**
 * Copies the selected app's `.vercel/project.json` from another checkout of the same repository.
 * Returns `false` when the source app is not linked. A failed copy removes the partial link.
 */
export const copyProjectIdentity = (directory: string, source: string, appDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const sourceRoot = yield* resolveCheckout(source)
    const from = (yield* resolveAppDirectory(sourceRoot, appDir)).directory
    yield* ensureProvisionPaths(from, ['.vercel/project.json'])
    const sourceVercelDirectory = path.join(from, '.vercel')
    const sourceProjectFile = path.join(sourceVercelDirectory, 'project.json')
    const sourceLinked = yield* fs.exists(sourceProjectFile).pipe(Effect.orElseSucceed(() => false))

    if (!sourceLinked) return false

    yield* ensureLocalDirectory(sourceVercelDirectory, 'source .vercel path')
    const sourceIdentity = yield* readVercelIdentity(sourceProjectFile)
    const [targetRemote, sourceRemote] = yield* Effect.all([originUrl(directory), originUrl(from)])

    if (targetRemote.length > 0 && sourceRemote.length > 0 && targetRemote !== sourceRemote) {
      return yield* fail(`refusing Vercel identity from a different Git remote: ${from}`)
    }

    if (!(yield* gitSucceeds(directory, ['check-ignore', '-q', '--', '.vercel/project.json']))) {
      return yield* fail('refusing to create .vercel/project.json because .vercel is not ignored')
    }

    const targetDirectory = path.join(directory, '.vercel')
    const targetProjectFile = path.join(targetDirectory, 'project.json')

    yield* Effect.gen(function* () {
      if (!(yield* fs.exists(targetDirectory).pipe(Effect.orElseSucceed(() => false)))) {
        yield* fs
          .makeDirectory(targetDirectory, { recursive: true })
          .pipe(Effect.mapError(() => fail('cannot create .vercel directory')))
      }

      yield* ensureLocalDirectory(targetDirectory, 'checkout .vercel path')
      yield* fs
        .chmod(targetDirectory, 0o700)
        .pipe(Effect.mapError(() => fail('cannot protect .vercel directory')))
      yield* fs
        .copyFile(sourceProjectFile, targetProjectFile)
        .pipe(Effect.mapError(() => fail('cannot copy Vercel project identity')))
      yield* fs
        .chmod(targetProjectFile, 0o600)
        .pipe(Effect.mapError(() => fail('cannot protect Vercel project identity')))

      const [sourceAfterCopy, targetIdentity] = yield* Effect.all([
        readVercelIdentity(sourceProjectFile),
        readVercelIdentity(targetProjectFile)
      ])

      if (sourceAfterCopy !== sourceIdentity || targetIdentity !== sourceIdentity) {
        return yield* fail('Vercel project identity changed while it was being copied')
      }

      yield* Console.log(`provision env: reused Vercel project identity from ${from}`)
    }).pipe(
      Effect.catch(operationError =>
        fs.remove(targetProjectFile, { force: true }).pipe(
          Effect.matchEffect({
            onFailure: () =>
              Effect.fail(
                fail(
                  'Vercel project identity copy and cleanup both failed; manual review is required'
                )
              ),
            onSuccess: () => Effect.fail(operationError)
          })
        )
      )
    )

    return true
  })

export interface LinkRequest {
  /** Absolute app directory in the target checkout. */
  readonly directory: string
  readonly appDir: string
  readonly checkout: string
  readonly source: string | undefined
  readonly vercelProject: string | undefined
}

/**
 * Ensures the app directory is linked to Vercel. Order: existing link, explicit `--source`, explicit
 * `--vercel-project`, then the single identity shared by every linked sibling worktree. Returns
 * whether this invocation created the link.
 */
export const ensureVercelLink = (request: LinkRequest) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const vercelDirectory = path.join(request.directory, '.vercel')
    const projectFile = path.join(vercelDirectory, 'project.json')

    if (yield* fs.exists(vercelDirectory).pipe(Effect.orElseSucceed(() => false))) {
      yield* ensureLocalDirectory(vercelDirectory, 'checkout .vercel path')
    }

    if (yield* fs.exists(projectFile).pipe(Effect.orElseSucceed(() => false))) {
      yield* readVercelIdentity(projectFile)

      return false
    }

    // An explicit but unlinked source is not a dead end: try sibling identities next.
    if (
      request.source !== undefined &&
      (yield* copyProjectIdentity(request.directory, request.source, request.appDir))
    ) {
      return true
    }

    if (request.vercelProject !== undefined) {
      yield* ensureLinkIgnored(request.directory).pipe(
        Effect.mapError(() => fail('.vercel must be git-ignored before linking'))
      )
      const project = yield* lookupProject(request.directory, request.vercelProject)

      yield* Console.log(`provision env: linking to Vercel project ${project.name}`)
      yield* writeProjectLink(request.directory, {
        projectId: project.id,
        orgId: project.accountId,
        projectName: project.name
      }).pipe(Effect.mapError(error => fail(error.message)))

      return true
    }

    const candidates: Array<string> = []

    for (const candidate of yield* listCheckouts(request.checkout)) {
      if (path.resolve(candidate) === request.checkout) continue
      const linkedFile = path.join(candidate, request.appDir, '.vercel', 'project.json')

      if (yield* fs.exists(linkedFile).pipe(Effect.orElseSucceed(() => false))) {
        yield* resolveAppDirectory(candidate, request.appDir)
        yield* ensureProvisionPaths(path.join(candidate, request.appDir), ['.vercel/project.json'])
        candidates.push(candidate)
      }
    }

    const first = candidates[0]

    if (first !== undefined) {
      const identities = yield* Effect.forEach(candidates, candidate =>
        readVercelIdentity(path.join(candidate, request.appDir, '.vercel', 'project.json'))
      )

      if (
        new Set(identities).size === 1 &&
        (yield* copyProjectIdentity(request.directory, first, request.appDir))
      ) {
        return true
      }

      return yield* new VercelLinkRequired({
        directory: request.directory,
        reason:
          'linked sibling checkouts use different Vercel projects; choose a linked --source explicitly'
      })
    }

    return yield* new VercelLinkRequired({
      directory:
        request.source === undefined
          ? request.directory
          : (yield* resolveAppDirectory(yield* resolveCheckout(request.source), request.appDir))
              .directory,
      reason: 'no Vercel project link found for the selected app'
    })
  })

/** Keys explicitly configured for `environment` (so pulled values with those names are kept). */
export const listExplicitVercelKeys = (directory: string, environment: string) =>
  Effect.gen(function* () {
    const listed = yield* capture('vercel', [
      'env',
      'list',
      environment,
      '--cwd',
      directory,
      '--no-color'
    ])

    if (listed.exitCode !== 0) {
      return yield* fail(`vercel env list ${environment} failed (exit ${listed.exitCode})`)
    }

    return new Set(
      listed.stdout.split('\n').flatMap(line => {
        const key = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+/.exec(line)?.[1]

        return key === undefined ? [] : [key]
      })
    )
  }).pipe(Effect.catchTag('ProcessError', error => Effect.fail(fail(error.message))))

export const pullVercelEnvironment = (directory: string, file: string, environment: string) =>
  inherit('vercel', [
    'env',
    'pull',
    file,
    '--environment',
    environment,
    '--yes',
    '--cwd',
    directory,
    '--no-color'
  ]).pipe(Effect.mapError(error => fail(error.message)))
