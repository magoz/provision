import { posix } from 'node:path'
import { Data, Effect, FileSystem, Path, Predicate, Schema } from 'effect'
import { isStepVariable } from './step-variables.ts'

/**
 * Factory steps in execution order. `--only` and `provision.factory.steps` select a subset of the
 * app's platform's steps (see `src/factory/platform.ts`): `cloudflare-infra` and `github` are for
 * Cloudflare apps only, `vercel`, `r2`, and `domain` for Vercel apps only, and the rest
 * (`ai-gateway` and `shared` included) for both.
 */
export const factorySteps = [
  'vercel',
  'neon',
  'ai-gateway',
  'r2',
  'upstash',
  'resend',
  'reports',
  'shared',
  'secrets',
  'cloudflare-infra',
  'domain',
  'github'
] as const

export type FactoryStep = (typeof factorySteps)[number]

/**
 * How the Neon development project provides the parent branch for disposable databases:
 * - `empty-baseline`: the factory owns the `<repo>-dev` project and its protected, empty default
 *   `baseline` branch; `setup` migrates. `provision db` attests this before every mutation;
 * - `existing-branch`: the repository maintains its own development data and branch.
 *
 * Undeclared (`undefined`): `provision db` skips the attestation; `provision factory` treats it as
 * `empty-baseline`.
 */
export const sandboxParentModes = ['empty-baseline', 'existing-branch'] as const

export type SandboxParentMode = (typeof sandboxParentModes)[number]

/**
 * Where an app is deployed, declared with `provision.platform` when local evidence is missing or
 * misleading (for example a Cloudflare app that still has a Vercel link from before a migration).
 */
export const appPlatforms = ['vercel', 'cloudflare'] as const

export type AppPlatform = (typeof appPlatforms)[number]

/** A 1Password item, `op://<vault>/<item>`; vault and item are names or IDs. */
export interface ItemReference {
  readonly account?: typeof DevAccountName.Type
  readonly reference: string
  readonly vault: string
  readonly item: string
}

const referencePattern = /^op:\/\/([^/]+)\/([^/]+)$/

const isControl = (character: string) => {
  const code = character.codePointAt(0) ?? 0

  return code < 0x20 || code === 0x7f
}

/** One `op://` path segment: no surrounding whitespace, `.`/`..`, or control characters. */
export const validReferencePart = (part: string) =>
  part === part.trim() && part !== '.' && part !== '..' && ![...part].some(isControl)

/**
 * Parses an item reference. Each part is one path segment without surrounding whitespace or
 * control characters; field references (`op://vault/item/field`) are refused: every field of the
 * item is used.
 */
export const parseItemReference = (reference: string): ItemReference | undefined => {
  const match = referencePattern.exec(reference)
  const vault = match?.[1]
  const item = match?.[2]

  if (vault === undefined || item === undefined) return undefined

  return validReferencePart(vault) && validReferencePart(item)
    ? { reference, vault, item }
    : undefined
}

/** An environment variable name as `provision` writes it: upper case, digits, underscores. */
export const envVariableName = /^[A-Z][A-Z0-9_]*$/

/** Repository-declared provisioning settings, from the root `package.json` `provision` key. */
export interface RepoConfig {
  /** Checkout-relative application directory (POSIX, normalized); `.` for single-app repos. */
  readonly appDir: string
  /**
   * Whether `provision.appDir` or `provision.factory` is declared: explicit evidence that the app is
   * deployed on Vercel (the factory creates its Vercel project; `appDir` is its Root Directory). A
   * `factory` with Cloudflare-only declarations (`factory.github`, `factory.infra`, or the `github`
   * or `cloudflare-infra` step) is not.
   */
  readonly declaresVercelApp: boolean
  /**
   * `provision.env`: the 1Password item whose fields `provision env` writes into `.env.local` (not
   * for Vercel apps, which get their development values from Vercel).
   */
  readonly devValues: ItemReference | undefined
  /** Explicit platform override (`provision.platform`); `undefined` means detect it. */
  readonly platform: AppPlatform | undefined
  /** Commands run by `provision env` after env files and databases are ready. */
  readonly setup: ReadonlyArray<string>
  /** Commands run by `provision retire` before it removes the checkout's resources. */
  readonly teardown: ReadonlyArray<string>
  readonly factory: {
    /** `provision.factory.steps` in canonical order; `undefined`: the platform's default steps. */
    readonly steps: ReadonlyArray<FactoryStep> | undefined
    readonly neon: { readonly sandboxParent: SandboxParentMode | undefined }
    readonly github: {
      /**
       * Status checks (CI job names) the `main` ruleset requires, from
       * `provision.factory.github.requiredChecks`; `undefined`: pull requests only, plus a manual
       * follow-up.
       */
      readonly requiredChecks: ReadonlyArray<string> | undefined
    }
    /**
     * `provision.factory.infra`: the shell command that deploys a Cloudflare app's own
     * infrastructure stack (for example `pnpm cf:infra`), run by the `cloudflare-infra` step from
     * the checkout root. Declaring it makes the step one of the app's default steps; the step
     * needs it.
     */
    readonly infra: string | undefined
    /**
     * Variables whose Production value is the same for every project of the factory (for example
     * an OAuth app the operator shares), copied by the `shared` step from the factory item field
     * labelled with each name. Empty when undeclared.
     */
    readonly sharedEnv: ReadonlyArray<string>
  }
}

export class RepoConfigError extends Data.TaggedError('RepoConfigError')<{
  readonly message: string
}> {}

const ShellCommand = Schema.Trimmed.check(Schema.isNonEmpty())

/**
 * Shell syntax that would make `provision.factory.infra` more than one simple command (a list, a
 * pipe, a comment, a substitution, a redirection), so the ` --dry-run` a dry run appends might not
 * reach the command that deploys.
 */
const compoundCommand = /[;&|#`<>\r\n]|\$\(/

const SharedEnvName = Schema.String.check(Schema.isPattern(envVariableName))

export const DevAccountName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/)
).pipe(Schema.brand('DevAccountName'))

const ProvisionInput = Schema.Struct({
  appDir: Schema.optionalKey(Schema.NonEmptyString),
  platform: Schema.optionalKey(Schema.Literals(appPlatforms)),
  env: Schema.optionalKey(Schema.String),
  envAccount: Schema.optionalKey(DevAccountName),
  setup: Schema.optionalKey(Schema.Array(ShellCommand)),
  teardown: Schema.optionalKey(Schema.Array(ShellCommand)),
  factory: Schema.optionalKey(
    Schema.Struct({
      steps: Schema.optionalKey(
        Schema.NonEmptyArray(Schema.Literals(factorySteps)).check(Schema.isUnique())
      ),
      neon: Schema.optionalKey(
        Schema.Struct({
          sandboxParent: Schema.optionalKey(Schema.Literals(sandboxParentModes))
        })
      ),
      github: Schema.optionalKey(
        Schema.Struct({
          requiredChecks: Schema.optionalKey(
            Schema.NonEmptyArray(Schema.Trimmed.check(Schema.isNonEmpty())).check(Schema.isUnique())
          )
        })
      ),
      infra: Schema.optionalKey(ShellCommand),
      sharedEnv: Schema.optionalKey(Schema.NonEmptyArray(SharedEnvName).check(Schema.isUnique()))
    })
  )
})

/** The `provision` keys this version reads, in declaration order (part of the contract). */
export const provisionKeys: ReadonlyArray<string> = Object.keys(ProvisionInput.fields)

const PackageJson = Schema.Struct({
  provision: Schema.optionalKey(Schema.Unknown),
  provisionEnv: Schema.optionalKey(Schema.Unknown),
  worktree: Schema.optionalKey(Schema.Unknown)
})

const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageJson))

const decodeProvision = Schema.decodeUnknownEffect(ProvisionInput, {
  onExcessProperty: 'error',
  errors: 'all'
})

const configError = (message: string) => new RepoConfigError({ message })

export const normalizeAppDir = (appDir: string): string | undefined => {
  if (appDir.includes('\\') || posix.isAbsolute(appDir)) return undefined
  const normalized = posix.normalize(appDir).replace(/\/+$/, '')
  if (normalized === '' || normalized === '..' || normalized.startsWith('../')) return undefined
  return normalized
}

export const defaultRepoConfig: RepoConfig = {
  appDir: '.',
  declaresVercelApp: false,
  devValues: undefined,
  platform: undefined,
  setup: [],
  teardown: [],
  factory: {
    steps: undefined,
    neon: { sandboxParent: undefined },
    github: { requiredChecks: undefined },
    infra: undefined,
    sharedEnv: []
  }
}

/** Parses root `package.json` text into a resolved {@link RepoConfig}. */
export const parseRepoConfig = (packageJsonText: string) =>
  Effect.gen(function* () {
    const packageJson = yield* decodePackageJson(packageJsonText).pipe(
      Effect.mapError(cause => configError(`invalid package.json: ${cause.message}`))
    )

    if (packageJson.provisionEnv !== undefined) {
      return yield* configError(
        'package.json "provisionEnv" is no longer read; move "provisionEnv.appDir" to "provision.appDir"'
      )
    }

    if (Predicate.hasProperty(packageJson.worktree, 'setup')) {
      return yield* configError(
        'package.json "worktree.setup" is no longer read; move it to "provision.setup"'
      )
    }

    const input = yield* decodeProvision(packageJson.provision ?? {}).pipe(
      Effect.mapError(cause => configError(`invalid package.json "provision": ${cause.message}`))
    )

    const appDir = normalizeAppDir(input.appDir ?? '.')

    if (appDir === undefined) {
      return yield* configError(
        'package.json "provision.appDir" must be a relative path inside the checkout'
      )
    }

    const devValues = input.env === undefined ? undefined : parseItemReference(input.env)

    if (input.env !== undefined && devValues === undefined) {
      return yield* configError(
        'package.json "provision.env" must be a 1Password item reference: op://<vault>/<item>'
      )
    }

    if (input.envAccount !== undefined && devValues === undefined) {
      return yield* configError('package.json "provision.envAccount" needs "provision.env"')
    }

    const factory = input.factory
    const selected = factory?.steps
    // `factory.github`, `factory.infra`, and their steps are for Cloudflare apps only, so a
    // `factory` that declares any of them is no Vercel evidence; any other `factory` is, as before
    // Cloudflare apps had factory steps.
    const factoryDeclaresVercel =
      factory !== undefined &&
      factory.github === undefined &&
      factory.infra === undefined &&
      factory.steps?.includes('github') !== true &&
      factory.steps?.includes('cloudflare-infra') !== true

    const sharedEnv = factory?.sharedEnv ?? []
    const owned = sharedEnv.filter(isStepVariable)

    if (owned.length > 0) {
      return yield* configError(
        `package.json "provision.factory.sharedEnv" names variables other factory steps write: ${owned.join(', ')}`
      )
    }

    if (sharedEnv.length > 0 && selected !== undefined && !selected.includes('shared')) {
      return yield* configError(
        'package.json "provision.factory.sharedEnv" needs "shared" in "provision.factory.steps"'
      )
    }

    const infra = factory?.infra

    if (infra !== undefined && compoundCommand.test(infra)) {
      return yield* configError(
        'package.json "provision.factory.infra" must be one simple command, without ;, &, |, #, `, $(, <, >, or line breaks: a dry run appends --dry-run as its last argument, which must reach the command'
      )
    }

    if (selected?.includes('cloudflare-infra') === true && infra === undefined) {
      return yield* configError(
        'package.json "provision.factory.steps" lists "cloudflare-infra", which runs "provision.factory.infra": declare that command (for example "pnpm cf:infra")'
      )
    }

    if (infra !== undefined && selected !== undefined && !selected.includes('cloudflare-infra')) {
      return yield* configError(
        'package.json "provision.factory.infra" needs "cloudflare-infra" in "provision.factory.steps"'
      )
    }

    return {
      appDir,
      declaresVercelApp: input.appDir !== undefined || factoryDeclaresVercel,
      devValues:
        devValues && input.envAccount ? { ...devValues, account: input.envAccount } : devValues,
      platform: input.platform,
      setup: input.setup ?? [],
      teardown: input.teardown ?? [],
      factory: {
        steps:
          selected === undefined ? undefined : factorySteps.filter(step => selected.includes(step)),
        neon: { sandboxParent: factory?.neon?.sandboxParent },
        github: { requiredChecks: factory?.github?.requiredChecks },
        infra,
        sharedEnv
      }
    } satisfies RepoConfig
  })

/** Reads the checkout root's `package.json`; a checkout without one uses the defaults. */
export const readRepoConfig = (checkoutRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(checkoutRoot, 'package.json')
    const exists = yield* fs.exists(file)

    if (!exists) return defaultRepoConfig

    const text = yield* fs.readFileString(file)
    return yield* parseRepoConfig(text)
  }).pipe(
    Effect.catchTag('PlatformError', cause =>
      Effect.fail(configError(`cannot read package.json: ${cause.message}`))
    )
  )
