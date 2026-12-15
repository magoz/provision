import { execFileSync } from 'node:child_process'
import { access, chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Console, Effect, Layer, Option, Redacted } from 'effect'
import { Command } from 'effect/cli'
import {
  addOpItem,
  factoryScript,
  fakeProvidersLayer,
  makeWorld,
  opItemFields,
  type FakeGitHubEnvironment,
  type FakeWorld
} from '../testing/fake-factory.ts'
import { isStepVariable } from '../shared/step-variables.ts'
import {
  scriptedProcessLayer,
  type Invocation,
  type ScriptResult
} from '../testing/scripted-process.ts'
import { passphraseLayer, temporaryDirectory } from '../testing/temporary.ts'
import { factoryCommand } from './commands.ts'
import { ManualStep } from './manual-step.ts'
import { storeServiceAccountToken } from './op-credential.ts'
import { RegistryLocation } from './registry.ts'
import { parseEnvBlock, SecretInput } from './secret-input.ts'
import { holdReason, type Destination } from './destination.ts'
import { infraClearedVariables, infraShell } from './steps/cloudflare-infra.ts'
import { patternCoversMain, rulesetBody } from './steps/github.ts'

const deployToken = `ops_${'d'.repeat(40)}`

const factoryFields: Record<string, string> = {
  'github.owner': 'acme',
  'vercel.team_id': 'team_acme',
  'neon.api_key': 'neon-admin',
  'neon.org_id': 'org-acme',
  'cloudflare.api_token': 'cf-admin',
  'cloudflare.account_id': 'cf-account',
  'upstash.email': 'ops@acme.test',
  'upstash.api_key': 'upstash-admin',
  'resend.api_key': 'resend-admin',
  'resend.sending_domain': 'mail.example.test',
  'report_receiver.url': 'https://receiver.example.test/api/reports',
  'report_receiver.factory_key': 'receiver-key',
  'deploy.op_service_account_token': deployToken,
  'deploy.cloudflare_api_token': 'cf-deploy-token',
  'deploy.dev_vault': 'acme-dev',
  'deploy.prod_vault': 'acme-prod'
}

const factoryItem = (fields: Record<string, string>) =>
  JSON.stringify({
    fields: Object.entries(fields).map(([key, value]) => {
      const [section, label] = key.split('.')

      return { label, value, section: { label: section } }
    })
  })

const devReference = 'op://acme-dev/acme-app-dev'

interface Options {
  readonly fields?: Record<string, string>
  readonly provision?: Record<string, unknown>
  /** Answers `/bin/sh` (the cloudflare-infra step's command); default: exit 0. */
  readonly shell?: (invocation: Invocation) => ScriptResult | undefined
}

const setup = (options: Options = {}) =>
  Effect.gen(function* () {
    const repo = yield* temporaryDirectory('acme-app')
    const configHome = yield* temporaryDirectory('provision-config')
    const registry = join(configHome, 'config.json')
    const fields = options.fields ?? factoryFields

    /** A checkout of acme/acme-app at `root` (this one, or another clone). */
    const checkout = (root: string) =>
      Effect.promise(async () => {
        execFileSync('git', ['-C', root, 'init', '--quiet'])
        execFileSync('git', [
          '-C',
          root,
          'remote',
          'add',
          'origin',
          'git@github.com:acme/acme-app.git'
        ])
        await writeFile(join(root, '.gitignore'), '.env*.local\n')
        await writeFile(join(root, 'alchemy.run.ts'), 'export {}\n')
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({
            name: 'acme-app',
            provision: options.provision ?? {
              env: devReference,
              factory: { github: { requiredChecks: ['static', 'test', 'e2e'] } }
            }
          })
        )
      })

    yield* checkout(repo)

    yield* Effect.promise(async () => {
      await writeFile(
        registry,
        JSON.stringify({
          factories: {
            acme: { vault: 'provision-factory-acme', item: 'provision', githubOwner: 'acme' }
          }
        })
      )
    })

    const world = makeWorld()
    const invocations: Array<Invocation> = []
    const answers: Array<string> = []
    const script = factoryScript(world)

    const layer = Layer.mergeAll(
      scriptedProcessLayer(invocation => {
        if (invocation.command === 'systemd-creds') {
          const [, verb] = invocation.args

          return verb === 'encrypt'
            ? Effect.promise(() =>
                writeFile(invocation.args[4] ?? '', invocation.input ?? '')
              ).pipe(Effect.as(undefined))
            : Effect.promise(() => readFile(invocation.args[3] ?? '', 'utf8')).pipe(
                Effect.map(stdout => ({ stdout }))
              )
        }

        if (invocation.command === infraShell) return options.shell?.(invocation)

        return invocation.command === 'op' && invocation.args.includes('provision-factory-acme')
          ? { stdout: factoryItem(fields) }
          : script(invocation)
      }, invocations),
      fakeProvidersLayer(world),
      passphraseLayer(),
      Layer.succeed(SecretInput, {
        readEnv: (_message, keys) =>
          Effect.sync(() => {
            const values = parseEnvBlock(answers.shift()?.split('\n') ?? [], keys)

            return values.size === 0 ? Option.none() : Option.some(values)
          })
      }),
      Layer.succeed(ManualStep, { confirm: () => Effect.succeed(false) }),
      Layer.succeed(RegistryLocation, { file: registry })
    )

    /** Runs in the checkout at `root` and returns what the command printed. */
    const outputAt = (root: string, ...args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const lines: Array<string> = []
        const console = yield* Console.Console
        const collect = (...values: ReadonlyArray<unknown>) => {
          lines.push(values.map(String).join(' '))
        }

        yield* Command.runWith(factoryCommand, { version: 'test' })([
          '--checkout',
          root,
          ...args
        ]).pipe(
          Effect.provide(layer),
          Effect.provideService(Console.Console, { ...console, log: collect, error: collect })
        )

        return lines.join('\n')
      })

    /** Runs in this checkout and returns what the command printed. */
    const output = (...args: ReadonlyArray<string>) => outputAt(repo, ...args)

    /** Another clone of the same repository. */
    const clone = Effect.gen(function* () {
      const root = yield* temporaryDirectory('acme-app-clone')
      yield* checkout(root)

      return root
    })

    /** Stores a passphrase-protected service-account token for factory acme. */
    const storeToken = (token: string) =>
      storeServiceAccountToken('acme', Redacted.make(token)).pipe(Effect.provide(layer))

    return { repo, configHome, world, invocations, answers, output, outputAt, clone, storeToken }
  })

const dev = (world: FakeWorld) => opItemFields(world, 'acme-dev', 'acme-app-dev')

const prod = (world: FakeWorld) => opItemFields(world, 'acme-prod', 'acme-app-prod')

const secretFlags = ['--secret', 'BETTER_AUTH_SECRET', '--email-from', 'hi@acme.test']

/** What an owner set up by hand before the factory knew Cloudflare apps. */
const handMade = (world: FakeWorld, options: { readonly ruleset?: boolean } = {}) => {
  world.neon.projects.push(
    {
      id: 'neon-dev',
      name: 'acme-app-dev',
      branches: [{ id: 'br-baseline', name: 'baseline', default: true, protected: true }]
    },
    {
      id: 'neon-prod',
      name: 'acme-app-prod',
      branches: [{ id: 'br-production', name: 'production', default: true, protected: true }]
    }
  )
  world.upstash.teams.push(
    { team_id: 'team-dev', team_name: 'acme-app-dev' },
    { team_id: 'team-prod', team_name: 'acme-app-prod' }
  )
  world.resend.keys.push({ id: 're-prod', name: 'acme-app-prod' })
  world.vercel.apiKeys.push(
    { id: 'key_prod', name: 'acme-app', purpose: 'ai-gateway', value: 'vck_prod' },
    { id: 'key_dev', name: 'acme-app-dev', purpose: 'ai-gateway', value: 'vck_dev' }
  )
  world.reports.tokens.push(
    { id: 'rt-dev', name: 'acme-app-dev', revokedAt: null },
    { id: 'rt-prod', name: 'acme-app-prod', revokedAt: null }
  )
  const qstash = {
    QSTASH_URL: 'https://qstash.example.test',
    QSTASH_TOKEN: 'qstash-token',
    QSTASH_CURRENT_SIGNING_KEY: 'sig-current',
    QSTASH_NEXT_SIGNING_KEY: 'sig-next'
  }
  const reports = {
    REPORT_RECEIVER_URL: 'https://receiver.example.test',
    REPORT_RECEIVER_TOKEN: 'rt'
  }
  addOpItem(world, 'acme-dev', 'acme-app-dev', {
    BASELINE_DATABASE_URL: 'postgres://hand/baseline',
    AI_GATEWAY_API_KEY: 'vck_dev',
    BETTER_AUTH_SECRET: 'dev-secret',
    ...qstash,
    ...reports
  })
  addOpItem(world, 'acme-prod', 'acme-app-prod', {
    DATABASE_URL: 'postgres://hand/production',
    AI_GATEWAY_API_KEY: 'vck_prod',
    BETTER_AUTH_SECRET: 'prod-secret',
    RESEND_API_KEY: 're_hand',
    AUTH_EMAIL_FROM: 'Acme <hi@acme.test>',
    ...qstash,
    ...reports
  })
  world.github.environments.set('production', {
    policy: { protected_branches: false, custom_branch_policies: true },
    branchPolicies: [{ id: 1, name: 'main', type: 'branch' }],
    secrets: new Map([
      ['OP_SERVICE_ACCOUNT_TOKEN', 'hand-op'],
      ['CLOUDFLARE_API_TOKEN', 'hand-cf'],
      ['CLOUDFLARE_ACCOUNT_ID', 'cf-account']
    ])
  })

  if (options.ruleset !== false) {
    world.github.rulesets.push({ id: 7, body: rulesetBody(['static', 'test', 'e2e']) })
  }
}

/** A Vercel environment variable record (the fake keeps its value). */
const vercelRecord = (key: string, value: string, type: string, target: ReadonlyArray<string>) => ({
  id: `env_${key}_${target.join('_')}`,
  key,
  value,
  type,
  target,
  customEnvironmentIds: []
})

/** The app's Vercel project, as a live app moving to Cloudflare has it. */
const vercelProject = (world: FakeWorld) => {
  world.vercel.projects.set('prj_live', {
    id: 'prj_live',
    name: 'acme-app',
    repo: 'acme/acme-app',
    rootDirectory: null,
    functionRegions: ['fra1'],
    sandbox: { region: 'fra1', failoverRegions: [] }
  })
  world.vercel.envs.set('prj_live', [
    vercelRecord('BETTER_AUTH_SECRET', 'live-prod-auth-secret', 'encrypted', ['production']),
    vercelRecord('BETTER_AUTH_SECRET', 'live-dev-auth-secret', 'encrypted', [
      'development',
      'preview'
    ]),
    vercelRecord('INTEGRATION_CREDENTIAL_ENCRYPTION_KEY', 'live-prod-encryption-key', 'encrypted', [
      'production'
    ]),
    vercelRecord('VAPID_PUBLIC_KEY', 'live-vapid-public', 'plain', ['production', 'development']),
    vercelRecord('VAPID_PRIVATE_KEY', 'live-vapid-private', 'sensitive', ['production']),
    vercelRecord('AUTH_EMAIL_FROM', 'Acme <hi@acme.test>', 'plain', ['production', 'preview']),
    vercelRecord('VERCEL_URL', 'acme-app.vercel.app', 'plain', ['production']),
    vercelRecord('DATABASE_URL_UNPOOLED', 'postgres://vercel-direct', 'encrypted', ['production']),
    vercelRecord('POSTGRES_URL', 'postgres://vercel-pooled', 'encrypted', ['production']),
    vercelRecord('PREVIEW_ONLY', 'preview-value', 'encrypted', ['preview'])
  ])
}

const importFlags = [
  '--import-from',
  'vercel',
  '--only',
  'secrets',
  '--email-from',
  'hi@acme.test',
  '--secret',
  'BETTER_AUTH_SECRET',
  '--secret',
  'INTEGRATION_CREDENTIAL_ENCRYPTION_KEY',
  '--secret',
  'VAPID=vapid'
]

afterEach(() => {
  process.exitCode = undefined
})

describe('provision factory for a Cloudflare app', () => {
  it.live('provisions a fresh app into 1Password items and GitHub, never Vercel or R2', () =>
    Effect.gen(function* () {
      const { world, invocations, output, answers } = yield* setup()
      answers.push(
        'QSTASH_URL=https://qstash.example.test\nQSTASH_TOKEN=dev-q\nQSTASH_CURRENT_SIGNING_KEY=sig-dev-current\nQSTASH_NEXT_SIGNING_KEY=sig-dev-next'
      )

      const printed = yield* output('--on-existing', 'abort', ...secretFlags)

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'platform: cloudflare (alchemy.run.ts); values go to 1Password item acme-dev/acme-app-dev and 1Password item acme-prod/acme-app-prod'
      )
      expect(printed).toContain(
        'steps: neon, ai-gateway, upstash, resend, reports, shared, secrets, github'
      )

      // Alchemy owns Cloudflare, and there is no Vercel project: only AI Gateway keys.
      expect(world.vercel.projects.size).toBe(0)
      expect(world.cloudflare.buckets.size).toBe(0)
      expect(
        invocations
          .filter(invocation => invocation.command === 'vercel')
          .every(invocation => invocation.args[1]?.startsWith('/v1/api-keys') === true)
      ).toBe(true)
      expect(world.vercel.apiKeys.map(key => key.name).toSorted()).toEqual([
        'acme-app',
        'acme-app-dev'
      ])

      expect(world.neon.projects.map(project => project.name)).toEqual([
        'acme-app-dev',
        'acme-app-prod'
      ])
      expect(world.neon.projects.map(project => project.branches[0]?.name)).toEqual([
        'baseline',
        'production'
      ])
      expect(world.neon.projects.every(project => project.branches[0]?.protected)).toBe(true)
      expect(world.neon.apiKeys).toEqual([])
      expect(world.resend.keys.map(key => key.name)).toEqual(['acme-app-prod'])

      const development = dev(world)
      const production = prod(world)

      expect(Object.keys(development).toSorted()).toEqual([
        'AI_GATEWAY_API_KEY',
        'BASELINE_DATABASE_URL',
        'BETTER_AUTH_SECRET',
        'QSTASH_CURRENT_SIGNING_KEY',
        'QSTASH_NEXT_SIGNING_KEY',
        'QSTASH_TOKEN',
        'QSTASH_URL',
        'REPORT_RECEIVER_TOKEN',
        'REPORT_RECEIVER_URL'
      ])
      expect(Object.keys(production).toSorted()).toEqual([
        'AI_GATEWAY_API_KEY',
        'AUTH_EMAIL_FROM',
        'BETTER_AUTH_SECRET',
        'DATABASE_URL',
        'REPORT_RECEIVER_TOKEN',
        'REPORT_RECEIVER_URL',
        'RESEND_API_KEY'
      ])
      // Direct (non-pooler) owner URLs: Hyperdrive pools.
      expect(development['BASELINE_DATABASE_URL']).toEqual({
        value: 'postgres://acme-app-dev/neondb',
        type: 'CONCEALED'
      })
      expect(production['DATABASE_URL']?.value).toBe('postgres://acme-app-prod/neondb')
      expect(production['AUTH_EMAIL_FROM']).toEqual({
        value: 'acme-app <hi@acme.test>',
        type: 'STRING'
      })
      expect(production['RESEND_API_KEY']?.type).toBe('CONCEALED')
      // Deploys spend on <repo>, local runs on <repo>-dev.
      const gateway = (name: string) => world.vercel.apiKeys.find(key => key.name === name)?.value
      expect(production['AI_GATEWAY_API_KEY']).toEqual({
        value: gateway('acme-app'),
        type: 'CONCEALED'
      })
      expect(development['AI_GATEWAY_API_KEY']?.value).toBe(gateway('acme-app-dev'))
      expect(development['BETTER_AUTH_SECRET']?.value).not.toBe(
        production['BETTER_AUTH_SECRET']?.value
      )
      // Every fixed variable a step writes is listed, so `sharedEnv` can refuse it.
      expect(
        [...Object.keys(development), ...Object.keys(production)].filter(
          key => key !== 'BETTER_AUTH_SECRET' && !isStepVariable(key)
        )
      ).toEqual([])
      expect(world.onepassword.items.map(entry => entry.item.category)).toEqual([
        'SERVER',
        'SERVER'
      ])

      const environment = world.github.environments.get('production')
      expect(environment?.policy).toEqual({
        protected_branches: false,
        custom_branch_policies: true
      })
      expect(environment?.branchPolicies.map(policy => policy.name)).toEqual(['main'])
      expect(Object.fromEntries(environment?.secrets ?? [])).toEqual({
        OP_SERVICE_ACCOUNT_TOKEN: deployToken,
        CLOUDFLARE_API_TOKEN: 'cf-deploy-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account'
      })
      expect([...(environment?.secrets.keys() ?? [])].filter(key => !isStepVariable(key))).toEqual(
        []
      )
      expect(world.github.rulesets.map(ruleset => ruleset.body)).toEqual([
        rulesetBody(['static', 'test', 'e2e'])
      ])
      expect(rulesetBody(['static'])).toMatchObject({
        enforcement: 'active',
        bypass_actors: [],
        conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
        rules: [
          { type: 'deletion' },
          { type: 'non_fast_forward' },
          { type: 'pull_request', parameters: { required_approving_review_count: 0 } },
          {
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: 'static' }]
            }
          }
        ]
      })

      // The development item changed: refresh .env.local; provision.env already points at it.
      expect(printed).toMatch(/next: provision env --repo \S+ --skip-install --skip-setup$/)
      expect(printed).not.toContain('provision.env')

      // Values travel through stdin and private template files only, never arguments or output.
      const argv = JSON.stringify(invocations.map(invocation => invocation.args))
      const values = [
        deployToken,
        'cf-deploy-token',
        'dev-q',
        ...[development, production].flatMap(item =>
          Object.values(item)
            .filter(entry => entry.type === 'CONCEALED')
            .map(entry => entry.value)
        )
      ]

      for (const value of values) {
        expect(argv).not.toContain(value)
        expect(printed).not.toContain(value)
      }
    })
  )

  it.live('changes nothing when rerun with reuse', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      yield* output('--on-existing', 'abort', ...secretFlags)
      const before = world.mutations.length

      const printed = yield* output('--on-existing', 'reuse', ...secretFlags)

      expect(process.exitCode).toBeUndefined()
      expect(world.mutations.slice(before)).toEqual([])
      expect(printed).not.toContain('next:')
    })
  )

  it.live('reports every hand-made resource as existing in a dry run', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      handMade(world)

      const printed = yield* output('--dry-run', ...secretFlags)

      expect(process.exitCode).toBeUndefined()
      expect(world.mutations).toEqual([])
      expect(printed).not.toContain('would ')
      for (const line of [
        'exists: Neon project acme-app-dev',
        'exists: BASELINE_DATABASE_URL (1Password item acme-dev/acme-app-dev)',
        'exists: DATABASE_URL (1Password item acme-prod/acme-app-prod)',
        'exists: Resend key acme-app-prod',
        'exists: AI Gateway key acme-app (AI_GATEWAY_API_KEY: 1Password item acme-prod/acme-app-prod)',
        'exists: report token acme-app-dev',
        'exists: BETTER_AUTH_SECRET (1Password item acme-prod/acme-app-prod)',
        'exists: AUTH_EMAIL_FROM (1Password item acme-prod/acme-app-prod)',
        'exists: GitHub environment production (deployable only from main)',
        'exists: GitHub secret OP_SERVICE_ACCOUNT_TOKEN (environment production)',
        'exists: GitHub secret CLOUDFLARE_ACCOUNT_ID (environment production)',
        'exists: GitHub ruleset main on main'
      ]) {
        expect(printed).toContain(line)
      }
    })
  )

  it.live('plans a fresh app in a dry run without changing anything', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()

      const printed = yield* output('--dry-run', ...secretFlags)

      expect(process.exitCode).toBeUndefined()
      expect(world.mutations).toEqual([])
      for (const line of [
        'would create Neon project acme-app-dev with protected branch baseline',
        'would write BASELINE_DATABASE_URL to 1Password item acme-dev/acme-app-dev',
        'would create Resend key acme-app-prod',
        'would write BETTER_AUTH_SECRET to 1Password item acme-dev/acme-app-dev (new item)',
        'would create GitHub environment production, deployable only from main',
        'would set GitHub secret CLOUDFLARE_API_TOKEN (environment production)',
        'would create GitHub ruleset main on main'
      ]) {
        expect(printed).toContain(line)
      }
    })
  )

  it.live('replaces item fields and GitHub secrets only on overwrite, keeping other fields', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      handMade(world)
      const items = world.onepassword.items.map(entry => entry.item.id)

      yield* output('--on-existing', 'abort', '--only', 'secrets', ...secretFlags)
      expect(process.exitCode).toBe(2)
      expect(prod(world)['BETTER_AUTH_SECRET']?.value).toBe('prod-secret')

      process.exitCode = undefined
      yield* output('--on-existing', 'overwrite', '--only', 'neon,secrets,github', ...secretFlags)

      expect(process.exitCode).toBeUndefined()
      expect(world.onepassword.items.map(entry => entry.item.id)).toEqual(items)
      expect(prod(world)['BETTER_AUTH_SECRET']?.value).not.toBe('prod-secret')
      expect(prod(world)['DATABASE_URL']?.value).toBe('postgres://acme-app-prod/neondb')
      expect(dev(world)['BASELINE_DATABASE_URL']?.value).toBe('postgres://acme-app-dev/neondb')
      // Fields the run does not own stay, with their section.
      expect(prod(world)['RESEND_API_KEY']?.value).toBe('re_hand')
      expect(prod(world)['password']).toEqual({ value: '', type: 'CONCEALED' })
      expect(
        world.onepassword.items
          .find(entry => entry.vault === 'acme-prod')
          ?.item.fields.find(entry => entry.label === 'DATABASE_URL')?.section
      ).toEqual({ id: 'hand', label: 'Hand made' })
      expect(world.github.environments.get('production')?.secrets.get('CLOUDFLARE_API_TOKEN')).toBe(
        'cf-deploy-token'
      )
      expect(world.neon.projects).toHaveLength(2)
    })
  )

  it.live('keeps a RESEND_API_KEY set by hand without a Resend key unless overwritten', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-prod', 'acme-app-prod', { RESEND_API_KEY: 're_hand' })

      const printed = yield* output('--on-existing', 'reuse', '--only', 'resend')
      expect(printed).toContain(
        'reusing the 1Password item acme-prod/acme-app-prod values set without Resend key acme-app-prod'
      )
      expect(world.resend.keys).toEqual([])

      yield* output('--on-existing', 'overwrite', '--only', 'resend')
      expect(world.resend.keys.map(key => key.name)).toEqual(['acme-app-prod'])
      expect(prod(world)['RESEND_API_KEY']?.value).not.toBe('re_hand')
    })
  )

  it.live('rotates an AI Gateway key whose value its item lacks, only on overwrite', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.vercel.apiKeys.push({
        id: 'key_prod',
        name: 'acme-app',
        purpose: 'ai-gateway',
        value: 'vck_prod'
      })
      addOpItem(world, 'acme-dev', 'acme-app-dev', { AI_GATEWAY_API_KEY: 'vck_hand' })

      const planned = yield* output('--dry-run', '--only', 'ai-gateway')
      expect(planned).toContain(
        'exists: AI Gateway key acme-app (AI_GATEWAY_API_KEY: 1Password item acme-prod/acme-app-prod) (its value is missing from 1Password item acme-prod/acme-app-prod and cannot be recovered)'
      )
      expect(planned).toContain(
        'exists: 1Password item acme-dev/acme-app-dev values set without AI Gateway key acme-app-dev'
      )

      yield* output('--on-existing', 'reuse', '--only', 'ai-gateway')
      expect(process.exitCode).toBe(2)
      expect(world.vercel.apiKeys.map(key => key.id)).toEqual(['key_prod'])

      process.exitCode = undefined
      yield* output('--on-existing', 'overwrite', '--only', 'ai-gateway')
      expect(process.exitCode).toBeUndefined()
      const prodKey = world.vercel.apiKeys.find(key => key.name === 'acme-app')
      expect(prodKey?.id).not.toBe('key_prod')
      expect(prod(world)['AI_GATEWAY_API_KEY']?.value).toBe(prodKey?.value)
      expect(dev(world)['AI_GATEWAY_API_KEY']?.value).toBe(
        world.vercel.apiKeys.find(key => key.name === 'acme-app-dev')?.value
      )
    })
  )

  it.live('fails with what the factory credential needs when it cannot write the items', () =>
    Effect.gen(function* () {
      const { world, invocations, output, storeToken } = yield* setup()
      const token = `ops_${'f'.repeat(40)}`
      yield* storeToken(token)
      world.onepassword.readOnly = true

      const printed = yield* output('--on-existing', 'abort', '--only', 'secrets', ...secretFlags)

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        "cannot create 1Password item acme-dev/acme-app-dev: the factory's service account cannot write to vault acme-dev (op: permission denied); the factory's service account needs read and write access to vault acme-dev"
      )
      expect(printed).toContain('provision config op-token set --factory acme')
      // Every op call, delivery writes included, uses the factory's own token.
      const op = invocations.filter(invocation => invocation.command === 'op')
      expect(op.length).toBeGreaterThan(1)
      expect(op.every(invocation => invocation.env?.['OP_SERVICE_ACCOUNT_TOKEN'] === token)).toBe(
        true
      )
    })
  )

  it.live('fails clearly when a delivery vault is out of reach', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.onepassword.vaults.delete('acme-prod')

      const printed = yield* output('--on-existing', 'abort', ...secretFlags)

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        'cannot read 1Password item acme-prod/acme-app-prod (op exit 1; op: the vault does not exist or is not visible to this credential)'
      )
      expect(printed).not.toContain("isn't a vault")
      expect(world.mutations).toEqual([])
    })
  )

  it.live('never writes over a field of another type or one of several of a name', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-prod', 'acme-app-prod', { DATABASE_URL: 'a' })
      addOpItem(world, 'acme-dev', 'acme-app-dev', { BASELINE_DATABASE_URL: 'postgres://hand' })
      const [prodItem, devItem] = world.onepassword.items
      prodItem?.item.fields.push({ id: 'again', type: 'STRING', label: 'DATABASE_URL', value: 'b' })
      const baseline = devItem?.item.fields.find(entry => entry.label === 'BASELINE_DATABASE_URL')

      if (baseline !== undefined) baseline.type = 'URL'

      const printed = yield* output('--only', 'neon', '--on-existing', 'overwrite')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: 1Password item acme-prod/acme-app-prod: has 2 fields named DATABASE_URL; keep one by hand'
      )
      expect(printed).toContain(
        'manual: 1Password item acme-dev/acme-app-dev: field BASELINE_DATABASE_URL has type URL, which provision env does not read; change it to text or concealed by hand (provision never retypes a field)'
      )
      expect(world.mutations.filter(mutation => mutation.startsWith('op '))).toEqual([])
      expect(baseline?.type).toBe('URL')
    })
  )

  it.live('ignores built-in fields when checking names, and keeps every other item property', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-prod', 'acme-app-prod', { KEPT: 'kept' })
      const item = world.onepassword.items[0]?.item

      if (item !== undefined) {
        item.extra = {
          tags: ['acme'],
          urls: [{ href: 'https://acme.test' }],
          files: [{ id: 'f1' }]
        }
        item.fields.push(
          { id: 'username', type: 'STRING', purpose: 'USERNAME', label: 'username', value: 'u' },
          { id: 'custom-username', type: 'STRING', label: 'username', value: 'v' },
          {
            id: 'notesPlain',
            type: 'STRING',
            purpose: 'NOTES',
            label: 'notesPlain',
            value: 'notes',
            extra: { reference: 'op://acme-prod/acme-app-prod/notesPlain' }
          }
        )
      }

      yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET', '--on-existing', 'abort')

      expect(process.exitCode).toBeUndefined()
      const after = world.onepassword.items.find(entry => entry.vault === 'acme-prod')?.item
      expect(after?.extra).toEqual({
        tags: ['acme'],
        urls: [{ href: 'https://acme.test' }],
        files: [{ id: 'f1' }]
      })
      expect(after?.fields.find(entry => entry.id === 'notesPlain')).toMatchObject({
        purpose: 'NOTES',
        value: 'notes',
        extra: { reference: 'op://acme-prod/acme-app-prod/notesPlain' }
      })
      expect(prod(world)['KEPT']?.value).toBe('kept')
      expect(prod(world)['BETTER_AUTH_SECRET']?.type).toBe('CONCEALED')
    })
  )

  it.live('keeps both keys when op reports a write the item does not show', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.resend.keys.push({ id: 're-old', name: 'acme-app-prod' })
      addOpItem(world, 'acme-prod', 'acme-app-prod', { RESEND_API_KEY: 're_old' })
      world.onepassword.dropWrites = true

      const printed = yield* output('--only', 'resend', '--on-existing', 'overwrite')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        'reading it back does not show RESEND_API_KEY as written, so 1Password item acme-prod/acme-app-prod may hold the new RESEND_API_KEY or the old ones'
      )
      // Neither key is deleted: the item may hold either.
      const [old, fresh] = world.resend.keys
      expect(old?.id).toBe('re-old')
      expect(printed).toContain(`manual: kept the new Resend key acme-app-prod (id ${fresh?.id})`)
      expect(printed).toContain(
        'manual: kept the previous Resend key acme-app-prod (id re-old) too'
      )
    })
  )

  it.live(
    'keeps both keys when the read-back after a committed edit fails, printing no op output',
    () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        world.resend.keys.push({ id: 're-old', name: 'acme-app-prod' })
        addOpItem(world, 'acme-prod', 'acme-app-prod', { RESEND_API_KEY: 're_old' })
        world.onepassword.failReadsAfterWrite = true

        const printed = yield* output('--only', 'resend', '--on-existing', 'overwrite')

        expect(process.exitCode).toBe(2)
        expect(printed).toContain(
          "but reading it back failed (cannot read 1Password item acme-prod/acme-app-prod (op exit 1; op's message is not shown, since it may echo values)"
        )
        expect(world.resend.keys).toHaveLength(2)
        // The edit committed: the item holds the new key, whose value never reaches the output.
        const written = prod(world)['RESEND_API_KEY']?.value ?? ''
        expect(written).not.toBe('re_old')
        expect(printed).not.toContain(written)
        expect(printed).not.toContain('Something went wrong')
      })
  )

  it.live('keeps both keys when op fails after committing an edit', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.resend.keys.push({ id: 're-old', name: 'acme-app-prod' })
      addOpItem(world, 'acme-prod', 'acme-app-prod', { RESEND_API_KEY: 're_old' })
      world.onepassword.failAfterWrite = true

      const printed = yield* output('--only', 'resend', '--on-existing', 'overwrite')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        'op could not be run to completion writing RESEND_API_KEY, but the item holds the new RESEND_API_KEY (it may have committed before failing)'
      )
      // The item holds the new key: neither key is revoked.
      const [old, fresh] = world.resend.keys
      expect(old?.id).toBe('re-old')
      expect(prod(world)['RESEND_API_KEY']?.value).toBe(`re_${fresh?.id ?? 'missing'}`)
      expect(printed).toContain(`manual: kept the new Resend key acme-app-prod (id ${fresh?.id})`)
      expect(printed).toContain(
        'manual: kept the previous Resend key acme-app-prod (id re-old) too'
      )
    })
  )

  it.live('revokes the new key when op exits non-zero and the item is unchanged', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.resend.keys.push({ id: 're-old', name: 'acme-app-prod' })
      addOpItem(world, 'acme-prod', 'acme-app-prod', { RESEND_API_KEY: 're_old' })
      world.onepassword.readOnly = true

      const printed = yield* output('--only', 'resend', '--on-existing', 'overwrite')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        'cannot write 1Password item acme-prod/acme-app-prod (op exited 1; op could not update the item; the item holds none of the new values)'
      )
      expect(world.resend.keys.map(key => key.id)).toEqual(['re-old'])
      expect(prod(world)['RESEND_API_KEY']?.value).toBe('re_old')
      expect(printed).not.toContain('manual: kept')
    })
  )

  it.live('fails as uncertain when a secret comes back stored as text', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.onepassword.textOnWrite = true

      const printed = yield* output('--only', 'resend', '--on-existing', 'abort')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain('reading it back does not show RESEND_API_KEY as written')
      expect(world.resend.keys).toHaveLength(1)
    })
  )

  it.live('never writes a secret into a text field, nor retypes it', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-prod', 'acme-app-prod', { BETTER_AUTH_SECRET: 'plain-secret' })
      const field = world.onepassword.items[0]?.item.fields.find(
        entry => entry.label === 'BETTER_AUTH_SECRET'
      )

      if (field !== undefined) field.type = 'STRING'

      const printed = yield* output(
        '--only',
        'secrets',
        '--secret',
        'BETTER_AUTH_SECRET',
        '--on-existing',
        'overwrite'
      )

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: 1Password item acme-prod/acme-app-prod: field BETTER_AUTH_SECRET is text, but its value is a secret; change the field to concealed by hand'
      )
      expect(prod(world)['BETTER_AUTH_SECRET']).toEqual({ value: 'plain-secret', type: 'STRING' })
      // The development item had no such field: written there, concealed.
      expect(dev(world)['BETTER_AUTH_SECRET']?.type).toBe('CONCEALED')
    })
  )

  it.live('never repeats op or gh output after a write that carried values', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.onepassword.readOnly = true
      world.onepassword.echoInput = true
      world.github.failSecrets = true

      const printed = yield* output(
        '--on-existing',
        'abort',
        '--only',
        'secrets,github',
        ...secretFlags
      )

      expect(process.exitCode).toBe(2)
      expect(printed).toContain("op's message is not shown, since it may echo values")
      expect(printed).toContain(
        "setting GitHub secret OP_SERVICE_ACCOUNT_TOKEN failed (gh exit 1; gh's output is not shown because it may echo the value)"
      )
      for (const value of [deployToken, 'acme-app <hi@acme.test>', '"value"']) {
        expect(printed).not.toContain(value)
      }
    })
  )

  it.live("hides op's output after a refused edit when it echoes a value", () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-dev', 'acme-app-dev', { KEPT: 'kept-value' })
      addOpItem(world, 'acme-prod', 'acme-app-prod', { KEPT: 'kept-value' })
      world.onepassword.readOnly = true
      world.onepassword.echoInput = true

      const printed = yield* output(
        '--only',
        'secrets',
        '--secret',
        'BETTER_AUTH_SECRET',
        '--on-existing',
        'abort'
      )

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        "cannot write 1Password item acme-dev/acme-app-dev (op exited 1; op's message is not shown, since it may echo values; the item holds none of the new values)"
      )
      expect(printed).not.toContain("Couldn't update")
      expect(printed).not.toContain('kept-value')
    })
  )

  it.live('catches a field op dropped silently for its section, as an uncertain write', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      // The item has no Environment section; the edit adds one, which this op ignores.
      addOpItem(world, 'acme-prod', 'acme-app-prod', { KEPT: 'kept' })
      world.onepassword.ignoreNewSections = true

      const printed = yield* output(
        '--only',
        'secrets',
        '--secret',
        'BETTER_AUTH_SECRET',
        '--on-existing',
        'abort'
      )

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        'op reported writing BETTER_AUTH_SECRET, but reading it back does not show BETTER_AUTH_SECRET as written'
      )
      expect(prod(world)['BETTER_AUTH_SECRET']).toBeUndefined()
      expect(prod(world)['KEPT']?.value).toBe('kept')
    })
  )

  it.live('writes new fields into the existing Environment section, by its id', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-prod', 'acme-app-prod', { KEPT: 'kept' })
      world.onepassword.items[0]?.item.sections.push({ id: 'env7x', label: 'Environment' })
      world.onepassword.ignoreNewSections = true

      yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET', '--on-existing', 'abort')

      expect(process.exitCode).toBeUndefined()
      expect(
        world.onepassword.items
          .find(entry => entry.vault === 'acme-prod')
          ?.item.fields.find(entry => entry.label === 'BETTER_AUTH_SECRET')?.section
      ).toEqual({ id: 'env7x', label: 'Environment' })
    })
  )

  it.live('reports a manual follow-up where GitHub refuses rulesets, finishing the rest', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.github.refuseRulesets = true

      const printed = yield* output('--on-existing', 'abort', '--only', 'github')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: GitHub refused rulesets for acme/acme-app (GitHub ruleset listing failed (403): Upgrade to GitHub Pro or make this repository public to enable this feature.); protect main by hand'
      )
      expect(world.github.environments.get('production')?.secrets.size).toBe(3)
    })
  )

  it.live('requires pull requests only, with a follow-up, when no checks are declared', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup({ provision: { env: devReference } })

      const printed = yield* output('--on-existing', 'abort', '--only', 'github')

      expect(process.exitCode).toBeUndefined()
      expect(world.github.rulesets.map(ruleset => ruleset.body)).toEqual([rulesetBody(undefined)])
      expect(printed).toContain(
        'manual: list the checks main must pass (CI job names) in package.json provision.factory.github.requiredChecks'
      )
    })
  )

  it.live('replaces a ruleset that protects less only on overwrite', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      handMade(world, { ruleset: false })
      world.github.rulesets.push({ id: 3, body: rulesetBody(['static']) })

      const printed = yield* output('--on-existing', 'reuse', '--only', 'github')
      expect(printed).not.toContain('replace')
      expect(world.github.rulesets[0]?.body).toEqual(rulesetBody(['static']))

      yield* output('--on-existing', 'overwrite', '--only', 'github')
      expect(world.github.rulesets[0]?.body).toEqual(rulesetBody(['static', 'test', 'e2e']))
    })
  )

  it.live('limits an environment that deploys from any branch on overwrite', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.github.environments.set('production', {
        policy: null,
        branchPolicies: [],
        secrets: new Map()
      })

      yield* output('--on-existing', 'abort', '--only', 'github')
      expect(process.exitCode).toBe(2)

      process.exitCode = undefined
      yield* output('--on-existing', 'overwrite', '--only', 'github')
      expect(process.exitCode).toBeUndefined()
      expect(world.github.environments.get('production')).toMatchObject({
        policy: { protected_branches: false, custom_branch_policies: true },
        branchPolicies: [{ name: 'main', type: 'branch' }]
      })
    })
  )

  it.live('asks to point provision.env at the development item', () =>
    Effect.gen(function* () {
      const { output } = yield* setup({ provision: { env: 'op://old/acme-app-dev' } })

      const printed = yield* output('--dry-run', '--only', 'neon')

      expect(printed).toContain(
        'manual: set package.json "provision.env" to "op://acme-dev/acme-app-dev" (now op://old/acme-app-dev; vaults and items are compared by name) so provision env pulls the development item'
      )
    })
  )

  it.live(
    'refuses Vercel-only steps and a factory without a deploy section before any change',
    () =>
      Effect.gen(function* () {
        const { world, invocations, output } = yield* setup()

        for (const step of ['vercel', 'r2', 'domain']) {
          process.exitCode = undefined
          const printed = yield* output('--only', step, '--domain', 'app.acme.test')
          expect(process.exitCode).toBe(2)
          expect(printed).toContain(`--only ${step}: not for Cloudflare apps`)
        }

        expect(invocations.filter(invocation => invocation.command !== 'git')).toEqual([])

        const withoutDeploy = Object.fromEntries(
          Object.entries(factoryFields).filter(([key]) => !key.startsWith('deploy.'))
        )
        const other = yield* setup({ fields: withoutDeploy })
        const printed = yield* other.output('--dry-run')

        expect(process.exitCode).toBe(2)
        expect(printed).toContain("Cloudflare apps need the deploy section of factory acme's item")
        expect(world.mutations).toEqual([])
      })
  )

  describe('--import-from vercel', () => {
    it.live('keeps the live values, never regenerating an imported or unreadable secret', () =>
      Effect.gen(function* () {
        const { world, invocations, output } = yield* setup()
        vercelProject(world)

        // The default policy (ask, no terminal): nothing existed, so nothing prompts.
        const printed = yield* output(...importFlags)

        expect(process.exitCode).toBeUndefined()
        expect(prod(world)).toEqual({
          AUTH_EMAIL_FROM: { value: 'Acme <hi@acme.test>', type: 'STRING' },
          BETTER_AUTH_SECRET: { value: 'live-prod-auth-secret', type: 'CONCEALED' },
          INTEGRATION_CREDENTIAL_ENCRYPTION_KEY: {
            value: 'live-prod-encryption-key',
            type: 'CONCEALED'
          },
          VAPID_PUBLIC_KEY: { value: 'live-vapid-public', type: 'STRING' }
        })
        expect(dev(world)).toEqual({
          BETTER_AUTH_SECRET: { value: 'live-dev-auth-secret', type: 'CONCEALED' },
          VAPID_PUBLIC_KEY: { value: 'live-vapid-public', type: 'STRING' },
          // Not in Vercel Development: generated as usual.
          INTEGRATION_CREDENTIAL_ENCRYPTION_KEY: expect.objectContaining({ type: 'CONCEALED' })
        })
        // Half a pair came over: the rest is copied by hand, never generated over it.
        expect(printed).toContain(
          'manual: 1Password item acme-dev/acme-app-dev got VAPID_PUBLIC_KEY from Vercel but not VAPID_PRIVATE_KEY; add it by hand'
        )

        for (const line of [
          'manual: copy VAPID_PRIVATE_KEY into 1Password item acme-prod/acme-app-prod by hand; Vercel cannot return sensitive values',
          'not imported (Vercel system variables): VERCEL_URL',
          "not imported (database variables, owned by the neon step: it writes the Cloudflare app's own direct URLs): DATABASE_URL_UNPOOLED, POSTGRES_URL",
          'not imported (Preview or custom environments only; Cloudflare apps have no previews): PREVIEW_ONLY',
          'kept BETTER_AUTH_SECRET in 1Password item acme-prod/acme-app-prod: decided by the import from Vercel',
          'kept AUTH_EMAIL_FROM in 1Password item acme-prod/acme-app-prod: decided by the import from Vercel',
          'skipped VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY in 1Password item acme-prod/acme-app-prod: Vercel could not return VAPID_PRIVATE_KEY'
        ]) {
          expect(printed).toContain(line)
        }

        // A rerun with reuse still keeps every live value.
        const before = prod(world)
        yield* output(...importFlags, '--on-existing', 'reuse')
        expect(process.exitCode).toBeUndefined()
        expect(prod(world)).toEqual(before)

        const argv = JSON.stringify(invocations.map(invocation => invocation.args))

        for (const value of [
          'live-prod-auth-secret',
          'live-dev-auth-secret',
          'live-vapid-private'
        ]) {
          expect(argv).not.toContain(value)
          expect(printed).not.toContain(value)
        }
      })
    )

    it.live('keeps an existing field on reuse and replaces it on overwrite', () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        vercelProject(world)
        addOpItem(world, 'acme-prod', 'acme-app-prod', { BETTER_AUTH_SECRET: 'item-secret' })
        const flags = [
          '--import-from',
          'vercel',
          '--only',
          'secrets',
          '--secret',
          'BETTER_AUTH_SECRET'
        ]

        const reused = yield* output(...flags, '--on-existing', 'reuse')
        expect(process.exitCode).toBeUndefined()
        expect(prod(world)['BETTER_AUTH_SECRET']?.value).toBe('item-secret')
        expect(reused).toContain(
          'kept BETTER_AUTH_SECRET in 1Password item acme-prod/acme-app-prod: decided by the import'
        )

        yield* output(...flags, '--on-existing', 'overwrite')
        expect(process.exitCode).toBeUndefined()
        // Replaced from Vercel, and the secrets step does not regenerate it.
        expect(prod(world)['BETTER_AUTH_SECRET']?.value).toBe('live-prod-auth-secret')
      })
    )

    it.live('names what it would import in a dry run, reading no value', () =>
      Effect.gen(function* () {
        const { world, invocations, output } = yield* setup()
        vercelProject(world)

        const printed = yield* output(...importFlags, '--dry-run')

        expect(process.exitCode).toBeUndefined()
        expect(world.mutations).toEqual([])
        expect(printed).toContain(
          'would write AUTH_EMAIL_FROM, BETTER_AUTH_SECRET, INTEGRATION_CREDENTIAL_ENCRYPTION_KEY, VAPID_PUBLIC_KEY to 1Password item acme-prod/acme-app-prod (new item)'
        )
        expect(printed).toContain(
          'would write BETTER_AUTH_SECRET, VAPID_PUBLIC_KEY to 1Password item acme-dev/acme-app-dev (new item)'
        )
        // The secrets step plans around the import instead of generating over it.
        expect(printed).toContain(
          'kept BETTER_AUTH_SECRET in 1Password item acme-prod/acme-app-prod: decided by the import from Vercel'
        )
        expect(invocations.some(invocation => /\/env\/env_/.test(invocation.args[1] ?? ''))).toBe(
          false
        )
        expect(printed).not.toContain('live-')
      })
    )

    it.live('never creates a key in place of a sensitive value, and keeps one already copied', () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        vercelProject(world)
        world.vercel.envs
          .get('prj_live')
          ?.push(
            vercelRecord('RESEND_API_KEY', 're_live', 'sensitive', ['production']),
            vercelRecord('REPORT_RECEIVER_TOKEN', 'rt_live', 'sensitive', ['production'])
          )
        addOpItem(world, 'acme-prod', 'acme-app-prod', { REPORT_RECEIVER_TOKEN: 'rt_copied' })

        const printed = yield* output(
          '--import-from',
          'vercel',
          '--only',
          'resend',
          '--on-existing',
          'reuse'
        )

        expect(process.exitCode).toBeUndefined()
        expect(world.resend.keys).toEqual([])
        expect(printed).toContain(
          'skipped Resend key acme-app-prod in 1Password item acme-prod/acme-app-prod: Vercel could not return RESEND_API_KEY'
        )
        expect(printed).toContain(
          "kept REPORT_RECEIVER_TOKEN (1Password item acme-prod/acme-app-prod): Sensitive in Vercel, so not readable; the item's value stays"
        )
        expect(prod(world)['REPORT_RECEIVER_TOKEN']?.value).toBe('rt_copied')
      })
    )

    it.live('keeps an imported key value even on overwrite', () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        vercelProject(world)
        world.resend.keys.push({ id: 're-prod', name: 'acme-app-prod' })
        world.vercel.envs
          .get('prj_live')
          ?.push(vercelRecord('RESEND_API_KEY', 're_live_key', 'encrypted', ['production']))

        const printed = yield* output(
          '--import-from',
          'vercel',
          '--only',
          'resend',
          '--on-existing',
          'overwrite'
        )

        expect(process.exitCode).toBeUndefined()
        expect(printed).toContain(
          'kept Resend key acme-app-prod in 1Password item acme-prod/acme-app-prod: decided by the import from Vercel'
        )
        expect(world.resend.keys.map(key => key.id)).toEqual(['re-prod'])
        expect(prod(world)['RESEND_API_KEY']?.value).toBe('re_live_key')
      })
    )

    it.live('refuses a Vercel app and a missing Vercel project', () =>
      Effect.gen(function* () {
        const vercelApp = yield* setup({ provision: { platform: 'vercel' } })
        const refused = yield* vercelApp.output('--import-from', 'vercel', '--dry-run')
        expect(process.exitCode).toBe(2)
        expect(refused).toContain('--import-from vercel is for a Cloudflare app moving off Vercel')
        expect(vercelApp.invocations.filter(invocation => invocation.command === 'op')).toEqual([])

        process.exitCode = undefined
        const { output } = yield* setup()
        const missing = yield* output('--import-from', 'vercel', '--dry-run')
        expect(process.exitCode).toBe(2)
        expect(missing).toContain("the factory's Vercel team has no project acme-app")
      })
    )
  })
})

const qstashBlock = (token: string) =>
  [
    'QSTASH_URL="https://qstash.example.test"',
    `QSTASH_TOKEN="${token}"`,
    `QSTASH_CURRENT_SIGNING_KEY="sig_${token}_current"`,
    `QSTASH_NEXT_SIGNING_KEY="sig_${token}_next"`
  ].join('\n')

/** The `production` environment as an owner might have set it up by hand. */
const environment = (
  world: FakeWorld,
  settings: Partial<FakeGitHubEnvironment> = {}
): FakeGitHubEnvironment => {
  const created: FakeGitHubEnvironment = {
    policy: { protected_branches: false, custom_branch_policies: true },
    branchPolicies: [{ id: 1, name: 'main', type: 'branch' }],
    secrets: new Map(),
    ...settings
  }
  world.github.environments.set('production', created)

  return created
}

/** A Cloudflare app that declares shared variables, and a factory item that holds them. */
const sharedSetup = (sharedEnv: ReadonlyArray<string>) =>
  setup({
    fields: {
      ...factoryFields,
      'acme_oauth.ACME_CLIENT_ID': 'acme-client-id-value',
      'acme_login.acme_client_secret': 'acme-client-secret-value'
    },
    provision: {
      env: devReference,
      factory: { sharedEnv, github: { requiredChecks: ['static'] } }
    }
  })

const sharedSecrets = ['acme-client-id-value', 'acme-client-secret-value']

describe('provision factory for a Cloudflare app: shared values', () => {
  it.live('writes them to the production item only, concealed, without printing them', () =>
    Effect.gen(function* () {
      const { world, invocations, output } = yield* sharedSetup([
        'ACME_CLIENT_ID',
        'ACME_CLIENT_SECRET',
        'ACME_WEBHOOK_SECRET'
      ])

      const printed = yield* output('--only', 'shared', '--on-existing', 'abort')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        "manual: add a field labelled ACME_WEBHOOK_SECRET (any section but a provider's) to factory acme's 1Password item, then rerun --only shared"
      )
      expect(printed).toContain('write ACME_CLIENT_ID to 1Password item acme-prod/acme-app-prod')
      expect(printed).toContain(
        'write ACME_CLIENT_SECRET to 1Password item acme-prod/acme-app-prod'
      )
      expect(prod(world)['ACME_CLIENT_ID']).toEqual({
        value: 'acme-client-id-value',
        type: 'CONCEALED'
      })
      expect(prod(world)['ACME_CLIENT_SECRET']).toEqual({
        value: 'acme-client-secret-value',
        type: 'CONCEALED'
      })
      expect(prod(world)['ACME_WEBHOOK_SECRET']).toBeUndefined()
      // Production only: no development item, nothing for provision env to pull.
      expect(dev(world)).toEqual({})
      expect(printed).not.toContain('next:')

      const argv = JSON.stringify(invocations.map(invocation => invocation.args))
      for (const value of sharedSecrets) {
        expect(argv).not.toContain(value)
        expect(printed).not.toContain(value)
      }
    })
  )

  it.live('replaces a field the item has only as --on-existing says', () =>
    Effect.gen(function* () {
      const { world, output } = yield* sharedSetup(['ACME_CLIENT_ID'])
      addOpItem(world, 'acme-prod', 'acme-app-prod', { ACME_CLIENT_ID: 'by-hand' })

      const planned = yield* output('--only', 'shared', '--dry-run')
      expect(planned).toContain(
        'exists: ACME_CLIENT_ID (1Password item acme-prod/acme-app-prod) (on-existing=ask)'
      )

      yield* output('--only', 'shared', '--on-existing', 'reuse')
      expect(process.exitCode).toBeUndefined()
      expect(prod(world)['ACME_CLIENT_ID']?.value).toBe('by-hand')

      const refused = yield* output('--only', 'shared', '--on-existing', 'abort')
      expect(process.exitCode).toBe(2)
      expect(refused).toContain('already exists (--on-existing=abort)')
      expect(prod(world)['ACME_CLIENT_ID']?.value).toBe('by-hand')

      process.exitCode = undefined
      yield* output('--only', 'shared', '--on-existing', 'overwrite')
      expect(process.exitCode).toBeUndefined()
      expect(prod(world)['ACME_CLIENT_ID']).toEqual({
        value: 'acme-client-id-value',
        type: 'CONCEALED'
      })
    })
  )

  it.live('leaves a value an import could not read to a run without the import', () =>
    Effect.gen(function* () {
      const { world, output } = yield* sharedSetup(['ACME_CLIENT_ID'])
      vercelProject(world)
      world.vercel.envs
        .get('prj_live')
        ?.push(vercelRecord('ACME_CLIENT_ID', 'live-client-id', 'sensitive', ['production']))

      const imported = yield* output(
        '--import-from',
        'vercel',
        '--only',
        'shared',
        '--on-existing',
        'reuse'
      )
      expect(process.exitCode).toBeUndefined()
      expect(imported).toContain('skipped ACME_CLIENT_ID in 1Password item acme-prod/acme-app-prod')
      expect(prod(world)['ACME_CLIENT_ID']).toBeUndefined()

      yield* output('--only', 'shared', '--on-existing', 'reuse')
      expect(process.exitCode).toBeUndefined()
      expect(prod(world)['ACME_CLIENT_ID']).toEqual({
        value: 'acme-client-id-value',
        type: 'CONCEALED'
      })
    })
  )

  it.live('never writes a value into a text field', () =>
    Effect.gen(function* () {
      const { world, output } = yield* sharedSetup(['ACME_CLIENT_ID'])
      addOpItem(world, 'acme-prod', 'acme-app-prod', { ACME_CLIENT_ID: 'by-hand' })
      const field = world.onepassword.items[0]?.item.fields.find(
        entry => entry.label === 'ACME_CLIENT_ID'
      )

      if (field !== undefined) field.type = 'STRING'

      const printed = yield* output('--only', 'shared', '--on-existing', 'overwrite')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: 1Password item acme-prod/acme-app-prod: field ACME_CLIENT_ID is text, but its value is a secret; change the field to concealed by hand'
      )
      expect(prod(world)['ACME_CLIENT_ID']).toEqual({ value: 'by-hand', type: 'STRING' })
    })
  )
})

/** The cloudflare-infra step's command runs. */
const shellRuns = (invocations: ReadonlyArray<Invocation>) =>
  invocations.filter(invocation => invocation.command === infraShell)

/** Installs the checkout (an empty `node_modules`, all the step checks). */
const installed = (context: { readonly repo: string }) =>
  Effect.promise(() => mkdir(join(context.repo, 'node_modules')))

/** Calls that change a provider: an item write, any `gh` call, an HTTP mutation. */
const changes = (world: FakeWorld, invocations: ReadonlyArray<Invocation>) => [
  ...world.mutations,
  ...invocations.flatMap(invocation =>
    (invocation.command === 'op' && ['create', 'edit'].includes(invocation.args[1] ?? '')) ||
    invocation.command === 'gh'
      ? [`${invocation.command} ${invocation.args.slice(0, 2).join(' ')}`]
      : []
  )
]

describe('provision factory for a Cloudflare app: cloudflare-infra', () => {
  const infraToken = 'cf-infra-token'
  const storedToken = `ops_${'s'.repeat(40)}`
  const infraFields = { ...factoryFields, 'deploy.infra_cloudflare_api_token': infraToken }
  const infraProvision = {
    env: devReference,
    factory: { infra: 'pnpm cf:infra', github: { requiredChecks: ['static', 'test', 'e2e'] } }
  }

  /** A checkout declaring `infra`, installed, with the factory's stored token. */
  const infraSetup = (options: Options = {}) =>
    Effect.gen(function* () {
      const context = yield* setup({ fields: infraFields, provision: infraProvision, ...options })
      yield* context.storeToken(storedToken)
      yield* Effect.promise(() => mkdir(join(context.repo, 'node_modules')))

      return context
    })

  it.live(
    'runs the command after secrets and before github, with the factory values and none inherited',
    () =>
      Effect.gen(function* () {
        const { repo, world, invocations, output, answers } = yield* infraSetup()
        answers.push(
          'QSTASH_URL=https://qstash.example.test\nQSTASH_TOKEN=dev-q\nQSTASH_CURRENT_SIGNING_KEY=sig-dev-current\nQSTASH_NEXT_SIGNING_KEY=sig-dev-next'
        )

        const printed = yield* output('--on-existing', 'abort', ...secretFlags)

        expect(process.exitCode).toBeUndefined()
        expect(printed).toContain(
          'steps: neon, ai-gateway, upstash, resend, reports, shared, secrets, cloudflare-infra, github'
        )

        const [run, ...others] = shellRuns(invocations)
        expect(others).toEqual([])
        expect(run).toMatchObject({
          mode: 'inherit',
          args: ['-c', 'pnpm cf:infra'],
          cwd: yield* Effect.promise(() => realpath(repo)),
          env: {
            CLOUDFLARE_API_TOKEN: infraToken,
            CLOUDFLARE_ACCOUNT_ID: 'cf-account',
            OP_SERVICE_ACCOUNT_TOKEN: storedToken
          },
          closeStdin: true
        })
        expect(Object.keys(run?.env ?? {})).toHaveLength(3)
        expect(run?.unsetEnv).toEqual(infraClearedVariables)
        for (const name of [
          'CLOUDFLARE_API_TOKEN',
          'CLOUDFLARE_ACCOUNT_ID',
          'CLOUDFLARE_API_KEY',
          'CLOUDFLARE_EMAIL',
          'CLOUDFLARE_ACCOUNT_EMAIL',
          'CF_API_TOKEN',
          'OP_SERVICE_ACCOUNT_TOKEN',
          'OP_CONNECT_HOST',
          'OP_CONNECT_TOKEN',
          'ALCHEMY_PROFILE'
        ]) {
          expect(infraClearedVariables).toContain(name)
        }

        // Every item write came before it, every GitHub call after it.
        const at = run === undefined ? -1 : invocations.indexOf(run)
        const writes = invocations.flatMap((invocation, index) =>
          invocation.command === 'op' && ['create', 'edit'].includes(invocation.args[1] ?? '')
            ? [index]
            : []
        )
        const github = invocations.flatMap((invocation, index) =>
          invocation.command === 'gh' ? [index] : []
        )
        expect(writes.length).toBeGreaterThan(0)
        expect(Math.max(...writes)).toBeLessThan(at)
        expect(github.length).toBeGreaterThan(0)
        expect(Math.min(...github)).toBeGreaterThan(at)
        expect(prod(world)['BETTER_AUTH_SECRET']).toBeDefined()

        // Its header comes before what it prints, not with it at the end.
        const header = printed.indexOf('[cloudflare-infra]')
        const running = printed.indexOf('running: pnpm cf:infra (in ')
        expect(header).toBeGreaterThan(printed.indexOf('[secrets]'))
        expect(running).toBeGreaterThan(header)
        expect(printed.indexOf('  pnpm cf:infra: done')).toBeGreaterThan(running)
        expect(printed.indexOf('[github]')).toBeGreaterThan(running)

        for (const secret of [infraToken, storedToken, 'cf-deploy-token']) {
          expect(printed).not.toContain(secret)
        }
        expect(JSON.stringify(invocations.map(invocation => invocation.args))).not.toContain(
          infraToken
        )
      })
  )

  it.live('appends --dry-run in a dry run, and changes nothing itself', () =>
    Effect.gen(function* () {
      const { world, invocations, output } = yield* infraSetup()

      const printed = yield* output('--dry-run', '--only', 'cloudflare-infra')

      expect(process.exitCode).toBeUndefined()
      expect(world.mutations).toEqual([])
      expect(shellRuns(invocations).map(invocation => invocation.args)).toEqual([
        ['-c', 'pnpm cf:infra --dry-run']
      ])
      expect(printed).toContain('planning: pnpm cf:infra --dry-run (in ')
      expect(printed).toContain('steps: cloudflare-infra\n')
    })
  )

  it.live('fails the step on a non-zero exit, keeping the others, and resumes on a rerun', () =>
    Effect.gen(function* () {
      let exitCode = 3
      const { world, invocations, output } = yield* infraSetup({
        shell: () => ({ exitCode })
      })

      const printed = yield* output(
        '--on-existing',
        'abort',
        '--only',
        'secrets,cloudflare-infra,github',
        ...secretFlags
      )

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        '  failed: pnpm cf:infra exited with 3 (its output is above); the other steps keep their results: fix it, then rerun --only cloudflare-infra'
      )
      expect(printed).toContain(
        'provision factory: pnpm cf:infra exited with 3 (its output is above)'
      )
      expect(prod(world)['BETTER_AUTH_SECRET']).toBeDefined()
      expect(world.github.environments.get('production')).toBeDefined()

      process.exitCode = undefined
      exitCode = 0
      const before = invocations.length
      yield* output('--on-existing', 'reuse', '--only', 'cloudflare-infra')

      expect(process.exitCode).toBeUndefined()
      expect(shellRuns(invocations.slice(before))).toHaveLength(1)
    })
  )

  /** A checkout declaring `infra` but missing one thing the step needs. */
  interface Refusal {
    readonly missing: string
    readonly prepare: () => Effect.Effect<
      Effect.Success<ReturnType<typeof setup>>,
      unknown,
      Effect.Services<ReturnType<typeof infraSetup>>
    >
    /** Variables set in our own environment for the run (removed afterwards). */
    readonly env?: Readonly<Record<string, string>>
    readonly message: string
  }

  const refusals: ReadonlyArray<Refusal> = [
    {
      missing: 'the infra token',
      prepare: () =>
        setup({ provision: infraProvision }).pipe(
          Effect.tap(context => context.storeToken(storedToken)),
          Effect.tap(installed)
        ),
      message:
        "factory acme's item has no deploy.infra_cloudflare_api_token (a Cloudflare token that may manage the account's API tokens; never deploy.cloudflare_api_token); fill it, check it with provision config verify acme, then rerun"
    },
    {
      missing: 'a token other than the deploy token',
      prepare: () =>
        infraSetup({
          fields: { ...factoryFields, 'deploy.infra_cloudflare_api_token': 'cf-deploy-token' }
        }),
      message: "factory acme's deploy.infra_cloudflare_api_token is its deploy token"
    },
    {
      missing: 'the cloudflare section',
      prepare: () =>
        infraSetup({
          fields: Object.fromEntries(
            Object.entries(infraFields).filter(([key]) => !key.startsWith('cloudflare.'))
          )
        }),
      message: "factory acme's item has no cloudflare section"
    },
    {
      missing: 'a stored service-account token',
      prepare: () =>
        setup({ fields: infraFields, provision: infraProvision }).pipe(Effect.tap(installed)),
      message:
        "the cloudflare-infra step gives the command factory acme's stored 1Password service-account token, and none is stored; store one that writes the delivery vaults with provision config op-token set --factory acme"
    },
    {
      missing: 'the stored token in use (OP_SERVICE_ACCOUNT_TOKEN is exported)',
      prepare: () => infraSetup(),
      env: { OP_SERVICE_ACCOUNT_TOKEN: `ops_${'e'.repeat(40)}` },
      message: 'but this run uses OP_SERVICE_ACCOUNT_TOKEN from the environment'
    },
    {
      missing: 'node_modules',
      prepare: () =>
        setup({ fields: infraFields, provision: infraProvision }).pipe(
          Effect.tap(context => context.storeToken(storedToken))
        ),
      message: 'has no node_modules: install its dependencies first (provision env --repo '
    },
    {
      missing: 'a NODE_DEBUG without child_process',
      prepare: () => infraSetup(),
      env: { NODE_DEBUG: 'fs,Child_*' },
      message:
        "NODE_DEBUG turns on Node's child_process debug log, which would print the cloudflare-infra command's environment (its tokens); unset NODE_DEBUG"
    }
  ]

  for (const refusal of refusals) {
    it.live(`refuses before any step changes anything without ${refusal.missing}`, () =>
      Effect.gen(function* () {
        const env = Object.entries(refusal.env ?? {})

        for (const [name, value] of env) process.env[name] = value

        const { world, invocations, output } = yield* refusal.prepare()
        // Every default step selected: none may run.
        const printed = yield* output('--on-existing', 'abort', ...secretFlags)

        expect(process.exitCode).toBe(2)
        expect(printed).toContain(
          `provision factory: cloudflare-infra cannot run, so no step ran: `
        )
        expect(printed).toContain(refusal.message)
        expect(printed).not.toContain('[neon]')
        expect(shellRuns(invocations)).toEqual([])
        expect(changes(world, invocations)).toEqual([])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const name of Object.keys(refusal.env ?? {})) delete process.env[name]
          })
        )
      )
    )
  }

  it.live('refuses a real run while both delivery items are missing, naming one', () =>
    Effect.gen(function* () {
      const { invocations, output } = yield* infraSetup()

      const printed = yield* output('--only', 'cloudflare-infra')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        '1Password item acme-dev/acme-app-dev does not exist, and the infrastructure command writes into it: run the full provision factory first (its earlier steps create the items), then rerun --only cloudflare-infra'
      )
      expect(shellRuns(invocations)).toEqual([])
    })
  )

  it.live('refuses a real run while one delivery item is missing, and runs once both exist', () =>
    Effect.gen(function* () {
      const { world, invocations, output } = yield* infraSetup()
      addOpItem(world, 'acme-dev', 'acme-app-dev', { BETTER_AUTH_SECRET: 'dev-secret' })

      const printed = yield* output('--only', 'cloudflare-infra')
      expect(process.exitCode).toBe(2)
      expect(printed).toContain('1Password item acme-prod/acme-app-prod does not exist')
      expect(shellRuns(invocations)).toEqual([])

      process.exitCode = undefined
      addOpItem(world, 'acme-prod', 'acme-app-prod', { BETTER_AUTH_SECRET: 'prod-secret' })
      yield* output('--only', 'cloudflare-infra')
      expect(process.exitCode).toBeUndefined()
      expect(shellRuns(invocations)).toHaveLength(1)
    })
  )

  it.live('skips the step when an earlier step failed, and still runs the ones after it', () =>
    Effect.gen(function* () {
      const { world, invocations, output } = yield* infraSetup()
      world.onepassword.readOnly = true

      const printed = yield* output(
        '--on-existing',
        'abort',
        '--only',
        'secrets,cloudflare-infra,github',
        ...secretFlags
      )

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        '[cloudflare-infra]\n  cloudflare-infra skipped: it needs the steps before it, and secrets failed; fix that, then rerun'
      )
      expect(printed).toContain('2 steps failed: ')
      expect(shellRuns(invocations)).toEqual([])
      expect(world.github.environments.get('production')).toBeDefined()
    })
  )

  it.live(
    'needs provision.factory.infra for --only cloudflare-infra, and skips it by default',
    () =>
      Effect.gen(function* () {
        const { invocations, output } = yield* setup({ fields: infraFields })

        const refused = yield* output('--only', 'cloudflare-infra')
        expect(process.exitCode).toBe(2)
        expect(refused).toContain(
          '--only cloudflare-infra: the step runs package.json provision.factory.infra, which this repository does not declare'
        )

        process.exitCode = undefined
        const planned = yield* output('--dry-run')
        expect(planned).toContain(
          'steps: neon, ai-gateway, upstash, resend, reports, shared, secrets, github'
        )
        expect(shellRuns(invocations)).toEqual([])
      })
  )
})

describe('provision factory for a Cloudflare app: what it never does', () => {
  it.live('keeps an existing AUTH_EMAIL_FROM without checking the sender domain', () =>
    Effect.gen(function* () {
      const fields = { ...factoryFields, 'resend.sending_domain': 'pending.test' }
      const { world, output } = yield* setup({ fields })
      addOpItem(world, 'acme-prod', 'acme-app-prod', { AUTH_EMAIL_FROM: 'Acme <hi@acme.test>' })

      const kept = yield* output('--only', 'secrets', '--on-existing', 'reuse')
      expect(process.exitCode).toBeUndefined()
      expect(kept).not.toContain('Resend domain')

      const planned = yield* output('--only', 'secrets', '--on-existing', 'reuse', '--dry-run')
      expect(planned).toContain(
        'exists: AUTH_EMAIL_FROM (1Password item acme-prod/acme-app-prod) (on-existing=reuse)'
      )

      // Only a value that will be written is checked, and the failure names the domain checked.
      const replaced = yield* output('--only', 'secrets', '--on-existing', 'overwrite')
      expect(process.exitCode).toBe(2)
      expect(replaced).toContain(
        'Resend domain pending.test (from resend.sending_domain) must be verified'
      )
      expect(prod(world)['AUTH_EMAIL_FROM']?.value).toBe('Acme <hi@acme.test>')
    })
  )

  it.live('refuses a sending domain that is a whole sender, naming the field', () =>
    Effect.gen(function* () {
      const fields = { ...factoryFields, 'resend.sending_domain': 'M <noreply@acme.test>' }
      const { world, output } = yield* setup({ fields })

      const printed = yield* output('--only', 'secrets', '--dry-run')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain('resend.sending_domain must be a bare domain')
      expect(world.mutations).toEqual([])
    })
  )

  it.live('refuses two producers of one variable before changing anything', () =>
    Effect.gen(function* () {
      const { world, invocations, output } = yield* setup()

      for (const [flags, clash] of [
        [
          ['--secret', 'RESEND_API_KEY'],
          'RESEND_API_KEY (production) from resend and --secret RESEND_API_KEY'
        ],
        [
          ['--secret', 'DATABASE_URL'],
          'DATABASE_URL (production) from neon and --secret DATABASE_URL'
        ],
        [
          ['--secret', 'AUTH_EMAIL_FROM'],
          'AUTH_EMAIL_FROM (production) from --secret AUTH_EMAIL_FROM and the sender (AUTH_EMAIL_FROM)'
        ]
      ] as const) {
        process.exitCode = undefined
        const printed = yield* output(...flags)
        expect(process.exitCode).toBe(2)
        expect(printed).toContain(clash)
      }

      expect(world.mutations).toEqual([])
      expect(invocations.filter(invocation => invocation.command === 'gh')).toEqual([])
    })
  )

  it.live('holds the checkout lock while it changes anything, but not for a dry run', () =>
    Effect.gen(function* () {
      const { repo, world, output } = yield* setup()
      const lock = execFileSync('git', [
        '-C',
        repo,
        'rev-parse',
        '--git-path',
        'provision-env.lock'
      ])
        .toString()
        .trim()
      yield* Effect.promise(() => mkdir(join(repo, lock)))

      const refused = yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET')
      expect(process.exitCode).toBe(2)
      expect(refused).toContain('a provision run is starting on')
      expect(world.mutations).toEqual([])

      process.exitCode = undefined
      yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET', '--dry-run')
      expect(process.exitCode).toBeUndefined()

      yield* Effect.promise(() => rm(join(repo, lock), { recursive: true }))
      yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET', '--on-existing', 'abort')
      expect(process.exitCode).toBeUndefined()
      // Released afterwards.
      expect(
        yield* Effect.promise(() =>
          access(join(repo, lock)).then(
            () => true,
            () => false
          )
        )
      ).toBe(false)
    })
  )

  it.live('prints the mixed-evidence notice provision env prints', () =>
    Effect.gen(function* () {
      const { output } = yield* setup({ provision: { appDir: '.' } })

      const printed = yield* output('--dry-run', '--only', 'neon')

      expect(printed).toContain(
        'notice: both Vercel (provision.appDir/factory) and Cloudflare (alchemy.run.ts) evidence'
      )
    })
  )
})

describe('provision factory for a Cloudflare app: neon branches by name', () => {
  it.live('takes the URL of the branch named production, not the default branch', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.neon.projects.push(
        {
          id: 'neon-dev',
          name: 'acme-app-dev',
          branches: [
            { id: 'br-dev-main', name: 'main', default: true, protected: false },
            { id: 'br-baseline', name: 'baseline', default: false, protected: true }
          ]
        },
        {
          id: 'neon-prod',
          name: 'acme-app-prod',
          branches: [
            { id: 'br-main', name: 'main', default: true, protected: false },
            { id: 'br-production', name: 'production', default: false, protected: true }
          ]
        }
      )

      yield* output('--only', 'neon', '--on-existing', 'reuse')

      expect(process.exitCode).toBeUndefined()
      expect(prod(world)['DATABASE_URL']?.value).toBe(
        'postgres://acme-app-prod/neondb?branch=production'
      )
      expect(dev(world)['BASELINE_DATABASE_URL']?.value).toBe(
        'postgres://acme-app-dev/neondb?branch=baseline'
      )
      // The default branches were neither renamed nor protected.
      expect(
        world.neon.projects.flatMap(project => project.branches.map(branch => branch.name))
      ).toEqual(['main', 'baseline', 'main', 'production'])
    })
  )

  it.live('fails before writing when the branch is missing or ambiguous', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.neon.projects.push(
        {
          id: 'neon-dev',
          name: 'acme-app-dev',
          branches: [
            { id: 'br-a', name: 'baseline', default: true, protected: true },
            { id: 'br-b', name: 'baseline', default: false, protected: true }
          ]
        },
        {
          id: 'neon-prod',
          name: 'acme-app-prod',
          branches: [{ id: 'br-main', name: 'main', default: true, protected: true }]
        }
      )

      const printed = yield* output('--only', 'neon', '--on-existing', 'reuse')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain('Neon project acme-app-dev has 2 branches named baseline')

      world.neon.projects[0]?.branches.pop()
      process.exitCode = undefined
      const missing = yield* output('--only', 'neon', '--on-existing', 'reuse')

      expect(process.exitCode).toBe(2)
      expect(missing).toContain('Neon project acme-app-prod has no branch named production')
      expect(prod(world)['DATABASE_URL']).toBeUndefined()
    })
  )
})

describe('provision factory for a Cloudflare app: the deploy environment', () => {
  it.live('withholds the secrets from an environment that is not main-only on reuse', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world, { policy: { protected_branches: true, custom_branch_policies: false } })

      const printed = yield* output('--only', 'github', '--on-existing', 'reuse')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: GitHub environment production deploys from protected branches, so its deploy secrets are withheld'
      )
      expect(world.github.environments.get('production')?.secrets.size).toBe(0)
      expect(world.mutations.some(mutation => mutation.includes('/environments/'))).toBe(false)
    })
  )

  it.live(
    'never removes other deployment branches, and withholds the secrets even on overwrite',
    () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        const existing = environment(world, {
          branchPolicies: [
            { id: 1, name: 'main', type: 'branch' },
            { id: 2, name: 'release/*', type: 'branch' },
            { id: 3, name: 'v*', type: 'tag' }
          ]
        })

        const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

        expect(process.exitCode).toBeUndefined()
        expect(printed).toContain(
          'also deploys from release/*, tag v*, so its deploy secrets are withheld; remove release/*, tag v* by hand'
        )
        expect(existing.branchPolicies).toHaveLength(3)
        expect(existing.secrets.size).toBe(0)
      })
  )

  it.live(
    'makes an environment main-only on overwrite, keeping its protection, then delivers',
    () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        environment(world, {
          policy: null,
          branchPolicies: [],
          reviewers: [
            { type: 'User', id: 11 },
            { type: 'Team', id: 22 }
          ],
          preventSelfReview: true,
          waitTimer: 5,
          canAdminsBypass: false
        })

        const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

        expect(process.exitCode).toBeUndefined()
        expect(world.github.environments.get('production')).toMatchObject({
          policy: { protected_branches: false, custom_branch_policies: true },
          branchPolicies: [{ name: 'main', type: 'branch' }],
          reviewers: [
            { type: 'User', id: 11 },
            { type: 'Team', id: 22 }
          ],
          preventSelfReview: true,
          waitTimer: 5,
          canAdminsBypass: false
        })
        expect(printed).toContain('GitHub environment production deploys from: main')
        expect(world.github.environments.get('production')?.secrets.size).toBe(3)
      })
  )

  it.live('refuses to update an environment with a rule it cannot send back', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world, { policy: null, branchPolicies: [], customRule: true })

      const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain('it has a protection rule provision cannot send back unchanged')
      expect(world.github.environments.get('production')?.policy).toBeNull()
      expect(world.github.environments.get('production')?.secrets.size).toBe(0)
    })
  )
})

describe('provision factory for a Cloudflare app: the main ruleset', () => {
  it.live('rebuilds a weaker ruleset from itself on overwrite, keeping stronger settings', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world)
      world.github.rulesets.push({
        id: 5,
        body: {
          name: 'main',
          target: 'branch',
          enforcement: 'evaluate',
          bypass_actors: [{ actor_id: 1, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
          conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: ['refs/heads/ma*'] } },
          rules: [
            { type: 'required_signatures' },
            {
              type: 'pull_request',
              parameters: { required_approving_review_count: 2, require_code_owner_review: true }
            },
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [{ context: 'lint', integration_id: 15368 }]
              }
            }
          ]
        }
      })

      const kept = yield* output('--only', 'github', '--on-existing', 'reuse')
      expect(kept).toContain(
        'manual: GitHub ruleset main on main enforcement evaluate; excludes main (refs/heads/ma*); has bypass actors; allows force pushes; allows deletion; does not require static, test, e2e'
      )
      expect(world.mutations.some(mutation => mutation.includes('/rulesets'))).toBe(false)

      yield* output('--only', 'github', '--on-existing', 'overwrite')

      expect(world.github.rulesets[0]?.body).toEqual({
        name: 'main',
        target: 'branch',
        enforcement: 'active',
        bypass_actors: [],
        conditions: {
          ref_name: { include: ['~DEFAULT_BRANCH', 'refs/heads/main'], exclude: [] }
        },
        rules: [
          { type: 'required_signatures' },
          {
            type: 'pull_request',
            parameters: {
              required_approving_review_count: 2,
              dismiss_stale_reviews_on_push: false,
              require_code_owner_review: true,
              require_last_push_approval: false,
              required_review_thread_resolution: false
            }
          },
          {
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [
                { context: 'lint', integration_id: 15368 },
                { context: 'static' },
                { context: 'test' },
                { context: 'e2e' }
              ]
            }
          },
          { type: 'deletion' },
          { type: 'non_fast_forward' }
        ]
      })
    })
  )

  it.live('reads an exclusion of the default branch as not protecting main', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world)
      const body = rulesetBody(['static', 'test', 'e2e'])
      world.github.rulesets.push({
        id: 6,
        body: {
          ...body,
          conditions: { ref_name: { include: ['~ALL'], exclude: ['~DEFAULT_BRANCH'] } }
        }
      })

      const printed = yield* output('--only', 'github', '--on-existing', 'reuse', '--dry-run')
      expect(printed).toContain('excludes main (~DEFAULT_BRANCH)')

      // Not the default branch: excluding it says nothing about main.
      world.github.defaultBranch = 'trunk'
      const other = yield* output('--only', 'github', '--on-existing', 'reuse', '--dry-run')
      expect(other).toContain('exists: GitHub ruleset main on main')
    })
  )

  it('evaluates only the ref patterns it can be certain about', () => {
    expect(cover('refs/heads/main')).toBe('yes')
    expect(cover('refs/heads/other')).toBe('no')
    expect(cover('~ALL')).toBe('yes')
    expect(cover('~DEFAULT_BRANCH')).toBe('yes')
    expect(cover('~DEFAULT_BRANCH', 'trunk')).toBe('no')
    expect(cover('refs/heads/*')).toBe('yes')
    expect(cover('refs/heads/ma*')).toBe('yes')
    expect(cover('refs/heads/main*')).toBe('yes')
    expect(cover('refs/heads/release/*')).toBe('no')
    expect(cover('refs/tags/*')).toBe('no')
    expect(cover('refs/**')).toBe('yes')
    // Uncertain: whether `*` crosses `/`, mid-pattern wildcards, classes, other tokens.
    expect(cover('refs/*')).toBe('unknown')
    expect(cover('refs/heads/**/main')).toBe('unknown')
    expect(cover('refs/heads/ma?n')).toBe('unknown')
    expect(cover('refs/heads/[m]ain')).toBe('unknown')
    expect(cover('~OTHER')).toBe('unknown')
  })
})

describe('provision factory for a Cloudflare app: QStash in items', () => {
  it.live('leaves a partly filled item untouched on reuse and replaces all four on overwrite', () =>
    Effect.gen(function* () {
      const { world, output, answers } = yield* setup()
      addOpItem(world, 'acme-dev', 'acme-app-dev', {
        QSTASH_URL: 'https://qstash.example.test',
        QSTASH_TOKEN: 'dev-kept'
      })

      answers.push(qstashBlock('dev-new'))
      const printed = yield* output('--only', 'upstash', '--on-existing', 'reuse')
      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        "manual: 1Password item acme-dev/acme-app-dev has only some of acme-app-dev's QStash values; copy QSTASH_CURRENT_SIGNING_KEY, QSTASH_NEXT_SIGNING_KEY"
      )
      expect(dev(world)['QSTASH_TOKEN']?.value).toBe('dev-kept')
      expect(dev(world)['QSTASH_NEXT_SIGNING_KEY']).toBeUndefined()

      answers.length = 0
      answers.push(qstashBlock('dev-new'), qstashBlock('prod-new'))
      yield* output('--only', 'upstash', '--on-existing', 'overwrite')
      expect(dev(world)['QSTASH_TOKEN']?.value).toBe('dev-new')
      expect(dev(world)['QSTASH_NEXT_SIGNING_KEY']?.value).toBe('sig_dev-new_next')
    })
  )

  it.live('never rewrites QStash values held by the import', () =>
    Effect.gen(function* () {
      const { world, output, answers } = yield* setup()
      vercelProject(world)
      world.vercel.envs
        .get('prj_live')
        ?.push(
          vercelRecord('QSTASH_URL', 'https://qstash.example.test', 'encrypted', ['production'])
        )
      answers.push(qstashBlock('dev-new'), qstashBlock('prod-new'))

      const printed = yield* output(
        '--import-from',
        'vercel',
        '--only',
        'upstash',
        '--on-existing',
        'overwrite'
      )

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: 1Password item acme-prod/acme-app-prod got QSTASH_URL from Vercel but not QSTASH_TOKEN, QSTASH_CURRENT_SIGNING_KEY, QSTASH_NEXT_SIGNING_KEY'
      )
      expect(prod(world)['QSTASH_TOKEN']).toBeUndefined()
      expect(prod(world)['QSTASH_URL']?.value).toBe('https://qstash.example.test')
    })
  )
})

describe('provision factory --import-from vercel: guards', () => {
  it.live('fails before any write when the Vercel project is not linked to this repository', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      vercelProject(world)
      const project = world.vercel.projects.get('prj_live')

      if (project !== undefined) project.repo = 'someone/else'

      const printed = yield* output('--import-from', 'vercel', '--only', 'secrets')
      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        'Vercel project acme-app is linked to someone/else, not acme/acme-app'
      )
      expect(world.mutations).toEqual([])
    })
  )

  it.live('never imports the database URLs the neon step owns', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      vercelProject(world)
      world.vercel.envs
        .get('prj_live')
        ?.push(
          vercelRecord('BASELINE_DATABASE_URL', 'postgres://vercel-baseline', 'encrypted', [
            'development'
          ]),
          vercelRecord('DATABASE_URL', 'postgres://vercel-pooled', 'encrypted', ['production'])
        )

      const printed = yield* output(
        '--import-from',
        'vercel',
        '--only',
        'neon',
        '--on-existing',
        'reuse'
      )

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        "not imported (database variables, owned by the neon step: it writes the Cloudflare app's own direct URLs): BASELINE_DATABASE_URL, DATABASE_URL"
      )
      expect(dev(world)['BASELINE_DATABASE_URL']?.value).toBe('postgres://acme-app-dev/neondb')
      expect(prod(world)['DATABASE_URL']?.value).toBe('postgres://acme-app-prod/neondb')
    })
  )

  it.live('reports a report URL imported without its token instead of claiming it kept them', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      vercelProject(world)
      world.vercel.envs
        .get('prj_live')
        ?.push(
          vercelRecord('REPORT_RECEIVER_URL', 'https://receiver.example.test', 'encrypted', [
            'production'
          ])
        )

      const printed = yield* output(
        '--import-from',
        'vercel',
        '--only',
        'reports',
        '--on-existing',
        'reuse'
      )

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: 1Password item acme-prod/acme-app-prod got REPORT_RECEIVER_URL from Vercel but not REPORT_RECEIVER_TOKEN; add it by hand'
      )
      expect(printed).not.toContain('kept report token acme-app-prod')
      expect(world.reports.tokens.map(token => token.name)).toEqual(['acme-app-dev'])
    })
  )
})

/** A destination holding `present`, with what an import decided. */
const fakeDestination = (
  held: {
    readonly imported?: ReadonlyArray<string>
    readonly unreadable?: ReadonlyArray<string>
  },
  present: ReadonlyArray<string>
): Destination => ({
  label: 'item',
  place: 'item',
  store: 'item',
  guardsUnkeyed: true,
  state: keys =>
    keys.every(key => present.includes(key))
      ? 'complete'
      : keys.some(key => present.includes(key))
        ? 'partial'
        : 'none',
  imported: keys => keys.filter(key => held.imported?.includes(key) === true),
  unreadable: keys => keys.filter(key => held.unreadable?.includes(key) === true),
  blocked: () => [],
  textFields: () => [],
  write: () => Effect.succeed(Option.none())
})

describe('holdReason', () => {
  it('holds what an import decided or could not read, so neon never writes over it', () => {
    expect(
      holdReason(
        fakeDestination({ imported: ['DATABASE_URL'] }, ['DATABASE_URL']),
        'DATABASE_URL',
        ['DATABASE_URL']
      )
    ).toEqual(Option.some('  kept DATABASE_URL in item: decided by the import from Vercel'))
    expect(
      Option.isSome(
        holdReason(fakeDestination({ unreadable: ['DATABASE_URL'] }, []), 'DATABASE_URL', [
          'DATABASE_URL'
        ])
      )
    ).toBe(true)
    expect(
      holdReason(fakeDestination({}, ['DATABASE_URL']), 'DATABASE_URL', ['DATABASE_URL'])
    ).toEqual(Option.none())
  })
})

const cover = (pattern: string, defaultBranch = 'main') => patternCoversMain(pattern, defaultBranch)

const exists = (path: string) =>
  Effect.promise(() =>
    access(path).then(
      () => true,
      () => false
    )
  )

describe('provision factory: review round 2', () => {
  it.live('holds one lock per repository, shared by every clone', () =>
    Effect.gen(function* () {
      const { configHome, world, output, outputAt, clone } = yield* setup()
      const other = yield* clone
      const lock = join(configHome, 'factory-locks', 'acme', 'acme-app.lock')

      // Another clone's run holds the repository's lock.
      yield* Effect.promise(() => mkdir(lock, { recursive: true }))
      const refused = yield* outputAt(other, '--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET')
      expect(process.exitCode).toBe(2)
      expect(refused).toContain(
        'a provision factory run is starting for repository acme/acme-app (its factory lock'
      )
      expect(refused).toContain(
        'If this persists while no provision factory run for acme/acme-app is running on this machine, remove the lock by hand'
      )
      expect(refused).not.toContain('provision env')
      expect(world.mutations).toEqual([])
      // The checkout lock it took first is released again.
      const checkoutLock = execFileSync('git', [
        '-C',
        other,
        'rev-parse',
        '--git-path',
        'provision-env.lock'
      ])
        .toString()
        .trim()
      expect(yield* exists(join(other, checkoutLock))).toBe(false)

      yield* Effect.promise(() => rm(lock, { recursive: true }))
      process.exitCode = undefined
      yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET', '--on-existing', 'abort')
      expect(process.exitCode).toBeUndefined()
      expect(yield* exists(lock)).toBe(false)
    })
  )

  it.live('withholds the secrets when a main policy comes without its type', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world, { branchPolicies: [{ id: 1, name: 'main' }] })

      const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'also deploys from main (no type), so its deploy secrets are withheld'
      )
      expect(world.github.environments.get('production')?.secrets.size).toBe(0)
    })
  )

  it.live('never updates an environment whose reviewer rule comes back incomplete', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world, { policy: null, branchPolicies: [], incompleteReviewerRule: true })

      const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain('it has a protection rule provision cannot send back unchanged')
      expect(world.mutations.filter(mutation => mutation.startsWith('gh PUT'))).toEqual([])
      expect(world.github.environments.get('production')?.secrets.size).toBe(0)
    })
  )

  it.live('re-lists the policies after the update and takes an existing main as done', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world, {
        policy: null,
        branchPolicies: [{ id: 1, name: 'main', type: 'branch' }],
        canAdminsBypass: true
      })
      world.github.policyListLags = 1

      const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain('GitHub environment production deploys from: main')
      expect(world.github.environments.get('production')?.branchPolicies).toHaveLength(1)
      expect(world.github.environments.get('production')?.secrets.size).toBe(3)
    })
  )

  it.live('never reuses or rebuilds a ruleset whose patterns it cannot evaluate', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world)
      const body = rulesetBody(['static', 'test', 'e2e'])
      world.github.rulesets.push({
        id: 8,
        body: {
          ...body,
          enforcement: 'evaluate',
          conditions: {
            ref_name: { include: ['refs/heads/main'], exclude: ['refs/heads/**/main'] }
          }
        }
      })

      const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

      expect(process.exitCode).toBeUndefined()
      expect(printed).toContain(
        'manual: GitHub ruleset main on main uses ref patterns provision cannot evaluate with certainty (refs/heads/**/main)'
      )
      expect(world.mutations.some(mutation => mutation.includes('/rulesets'))).toBe(false)
    })
  )

  it.live('reports a same-named ruleset for tags as a naming conflict', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world)
      world.github.rulesets.push({ id: 9, body: { ...rulesetBody(undefined), target: 'tag' } })

      const printed = yield* output('--only', 'github', '--on-existing', 'overwrite')

      expect(printed).toContain(
        'manual: a GitHub ruleset named main already targets tag, not branches'
      )
      expect(world.mutations.some(mutation => mutation.includes('/rulesets'))).toBe(false)
    })
  )

  it.live("shows GitHub's message when a ruleset write is refused", () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      environment(world)
      world.github.failRulesetWrites = true

      const printed = yield* output('--only', 'github', '--on-existing', 'abort')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain(
        'GitHub ruleset creation failed (422): Validation Failed: rule required_status_checks is invalid'
      )
    })
  )

  it.live('lets runs that do not compose the sender proceed with a malformed sending domain', () =>
    Effect.gen(function* () {
      const fields = { ...factoryFields, 'resend.sending_domain': 'M <noreply@acme.test>' }
      const { world, output } = yield* setup({ fields })
      addOpItem(world, 'acme-prod', 'acme-app-prod', { AUTH_EMAIL_FROM: 'Acme <hi@acme.test>' })

      yield* output('--only', 'neon', '--on-existing', 'abort')
      expect(process.exitCode).toBeUndefined()

      yield* output('--only', 'secrets', '--on-existing', 'reuse')
      expect(process.exitCode).toBeUndefined()

      const printed = yield* output('--only', 'secrets', '--on-existing', 'overwrite')
      expect(process.exitCode).toBe(2)
      expect(printed).toContain('resend.sending_domain must be a bare domain')
      expect(printed).not.toContain('M <noreply@acme.test>')
    })
  )
})

describe('provision factory: item JSON through a private template file', () => {
  it.live(
    'passes --template to create and edit, 0600 in a private directory, removed afterwards',
    () =>
      Effect.gen(function* () {
        const { world, invocations, output } = yield* setup()
        addOpItem(world, 'acme-prod', 'acme-app-prod', { KEPT: 'kept-value' })

        yield* output(
          '--only',
          'secrets',
          '--secret',
          'BETTER_AUTH_SECRET',
          '--on-existing',
          'abort'
        )

        expect(process.exitCode).toBeUndefined()
        const writes = invocations.filter(
          invocation =>
            invocation.command === 'op' &&
            (invocation.args[1] === 'create' || invocation.args[1] === 'edit')
        )
        // The development item is created; the production one gets the secret, then the sender.
        expect(writes.map(invocation => invocation.args[1])).toEqual(['create', 'edit', 'edit'])

        for (const write of writes) {
          // Never stdin (op ignores JSON on a child-process pipe), never `-`.
          expect(write.input).toBeUndefined()
          expect(write.args).not.toContain('-')
          expect(write.args).toContain('--template')
        }

        expect(world.onepassword.templates).toHaveLength(3)

        for (const template of world.onepassword.templates) {
          expect(template.mode).toBe(0o600)
          expect(template.directoryMode).toBe(0o700)
          expect(yield* exists(template.path)).toBe(false)
          expect(yield* exists(dirname(template.path))).toBe(false)
        }

        // The values were in the files, never in argv.
        const argv = JSON.stringify(invocations.map(invocation => invocation.args))
        for (const value of [dev(world), prod(world)].flatMap(item =>
          Object.values(item).map(entry => entry.value)
        )) {
          if (value !== '') expect(argv).not.toContain(value)
        }
      })
  )

  it.live('removes the template file when the write fails', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-dev', 'acme-app-dev', { KEPT: 'kept' })
      world.onepassword.readOnly = true

      yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET', '--on-existing', 'abort')

      expect(process.exitCode).toBe(2)
      expect(world.onepassword.templates.length).toBeGreaterThan(0)

      for (const template of world.onepassword.templates) {
        expect(yield* exists(template.path)).toBe(false)
        expect(yield* exists(dirname(template.path))).toBe(false)
      }
    })
  )

  it.live('removes it when op fails after committing, too', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      world.onepassword.failAfterWrite = true

      yield* output('--only', 'secrets', '--secret', 'BETTER_AUTH_SECRET', '--on-existing', 'abort')

      expect(process.exitCode).toBe(2)
      expect(world.onepassword.templates.length).toBeGreaterThan(0)

      for (const template of world.onepassword.templates) {
        expect(yield* exists(dirname(template.path))).toBe(false)
      }
    })
  )
})

describe('provision factory: settling uncertain writes, and template clean-up', () => {
  it.live(
    'keeps both keys when a failed write left the new value in a field of the wrong type',
    () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        world.resend.keys.push({ id: 're-old', name: 'acme-app-prod' })
        addOpItem(world, 'acme-prod', 'acme-app-prod', { RESEND_API_KEY: 're_old' })
        // op stores the new value as text, then fails before acknowledging.
        world.onepassword.textOnWrite = true
        world.onepassword.failAfterWrite = true

        const printed = yield* output('--only', 'resend', '--on-existing', 'overwrite')

        expect(process.exitCode).toBe(2)
        expect(prod(world)['RESEND_API_KEY']?.type).toBe('STRING')
        expect(printed).toContain('but the item holds the new RESEND_API_KEY')
        // Present, though not a verified delivery: never revoked.
        expect(world.resend.keys).toHaveLength(2)
        expect(printed).toContain(
          'manual: kept the previous Resend key acme-app-prod (id re-old) too'
        )
      })
  )

  // Root removes a read-only directory anyway.
  it.live.skipIf(process.getuid?.() === 0)(
    'reports a temporary directory it cannot remove, keeping the write a success',
    () =>
      Effect.gen(function* () {
        const { world, output } = yield* setup()
        addOpItem(world, 'acme-dev', 'acme-app-dev', { KEPT: 'kept' })
        addOpItem(world, 'acme-prod', 'acme-app-prod', { KEPT: 'kept' })
        world.onepassword.lockTemplateDirectory = true

        const printed = yield* output(
          '--only',
          'secrets',
          '--secret',
          'BETTER_AUTH_SECRET',
          '--on-existing',
          'abort'
        )

        expect(process.exitCode).toBeUndefined()
        expect(dev(world)['BETTER_AUTH_SECRET']?.type).toBe('CONCEALED')

        for (const template of world.onepassword.templates) {
          const directory = dirname(template.path)
          expect(printed).toContain(
            `manual: provision could not remove its temporary directory ${directory}, which may still hold the item's values; remove it: rm -r '${directory}'`
          )
          yield* Effect.promise(async () => {
            await chmod(directory, 0o700)
            await rm(directory, { recursive: true, force: true })
          })
        }
      })
  )
})
