import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Console, Effect, Layer, Option, Redacted } from 'effect'
import { Command } from 'effect/cli'
import {
  addOpItem,
  factoryScript,
  fakeProvidersLayer,
  makeWorld,
  opItemFields,
  type FakeWorld
} from '../testing/fake-factory.ts'
import { scriptedProcessLayer, type Invocation } from '../testing/scripted-process.ts'
import { passphraseLayer, temporaryDirectory } from '../testing/temporary.ts'
import { factoryCommand } from './commands.ts'
import { ManualStep } from './manual-step.ts'
import { storeServiceAccountToken } from './op-credential.ts'
import { RegistryLocation } from './registry.ts'
import { parseEnvBlock, SecretInput } from './secret-input.ts'
import { rulesetBody } from './steps/github.ts'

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
}

const setup = (options: Options = {}) =>
  Effect.gen(function* () {
    const repo = yield* temporaryDirectory('acme-app')
    const configHome = yield* temporaryDirectory('provision-config')
    const registry = join(configHome, 'config.json')
    const fields = options.fields ?? factoryFields

    yield* Effect.promise(async () => {
      execFileSync('git', ['-C', repo, 'init', '--quiet'])
      execFileSync('git', [
        '-C',
        repo,
        'remote',
        'add',
        'origin',
        'git@github.com:acme/acme-app.git'
      ])
      await writeFile(join(repo, '.gitignore'), '.env*.local\n')
      await writeFile(join(repo, 'alchemy.run.ts'), 'export {}\n')
      await writeFile(
        join(repo, 'package.json'),
        JSON.stringify({
          name: 'acme-app',
          provision: options.provision ?? {
            env: devReference,
            factory: { github: { requiredChecks: ['static', 'test', 'e2e'] } }
          }
        })
      )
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

    /** Runs and returns what the command printed. */
    const output = (...args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const lines: Array<string> = []
        const console = yield* Console.Console
        const collect = (...values: ReadonlyArray<unknown>) => {
          lines.push(values.map(String).join(' '))
        }

        yield* Command.runWith(factoryCommand, { version: 'test' })([
          '--checkout',
          repo,
          ...args
        ]).pipe(
          Effect.provide(layer),
          Effect.provideService(Console.Console, { ...console, log: collect, error: collect })
        )

        return lines.join('\n')
      })

    /** Stores a passphrase-protected service-account token for factory acme. */
    const storeToken = (token: string) =>
      storeServiceAccountToken('acme', Redacted.make(token)).pipe(Effect.provide(layer))

    return { repo, world, invocations, answers, output, storeToken }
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
        'steps: neon, ai-gateway, upstash, resend, reports, secrets, github'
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
      expect(world.github.rulesets.map(ruleset => ruleset.body)).toEqual([
        rulesetBody(['static', 'test', 'e2e'])
      ])
      expect(rulesetBody(['static'])).toMatchObject({
        enforcement: 'active',
        bypass_actors: [],
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } },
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

      // Values travel through stdin only, never process arguments or output.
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
        'exists: GitHub environment production (deployable from main)',
        'exists: GitHub secret OP_SERVICE_ACCOUNT_TOKEN (environment production)',
        'exists: GitHub secret CLOUDFLARE_ACCOUNT_ID (environment production)',
        'exists: GitHub ruleset main on the default branch'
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
        'would create GitHub ruleset main on the default branch'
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
        "cannot create 1Password item acme-dev/acme-app-dev (op exit 1: You don't have permission to perform this action. (403) Forbidden (Item Write)); the factory's service account needs read and write access to vault acme-dev"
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
      expect(printed).toContain('cannot read 1Password item acme-prod/acme-app-prod')
      expect(world.mutations).toEqual([])
    })
  )

  it.live('refuses an item with two fields of one name', () =>
    Effect.gen(function* () {
      const { world, output } = yield* setup()
      addOpItem(world, 'acme-prod', 'acme-app-prod', { DATABASE_URL: 'a' })
      world.onepassword.items[0]?.item.fields.push({
        id: 'again',
        type: 'STRING',
        label: 'DATABASE_URL',
        value: 'b'
      })

      const printed = yield* output('--only', 'neon', '--on-existing', 'reuse')

      expect(process.exitCode).toBe(2)
      expect(printed).toContain('has more than one DATABASE_URL field')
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
        'manual: set package.json "provision.env" to "op://acme-dev/acme-app-dev" (now op://old/acme-app-dev) so provision env pulls the development item'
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
          "not imported (database variables: the neon step writes the Cloudflare app's own direct URLs): DATABASE_URL_UNPOOLED, POSTGRES_URL",
          'not imported (Preview or custom environments only; Cloudflare apps have no previews): PREVIEW_ONLY',
          'kept BETTER_AUTH_SECRET (1Password item acme-prod/acme-app-prod) imported from Vercel',
          'kept AUTH_EMAIL_FROM (1Password item acme-prod/acme-app-prod) imported from Vercel',
          'skipped VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (1Password item acme-prod/acme-app-prod): Vercel could not return VAPID_PRIVATE_KEY'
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
        expect(reused).toContain('kept BETTER_AUTH_SECRET (1Password item acme-prod/acme-app-prod)')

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
          'kept BETTER_AUTH_SECRET (1Password item acme-prod/acme-app-prod) imported from Vercel'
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
          'skipped Resend key acme-app-prod: Vercel could not return RESEND_API_KEY'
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
          'kept Resend key acme-app-prod: its values were imported from Vercel'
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
