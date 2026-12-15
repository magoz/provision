import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, assert, describe, expect, it } from '@effect/vitest'
import { Console, Effect, Layer, Redacted } from 'effect'
import { Command } from 'effect/cli'
import { scriptedProcessLayer, type Invocation } from '../testing/scripted-process.ts'
import { passphraseLayer, temporaryDirectory } from '../testing/temporary.ts'
import { DevHost, DevTokenLocation } from '../shared/dev-token.ts'
import { configCommand } from './config-commands.ts'
import {
  classifyOpError,
  credentialWarnings,
  decodeCredentials,
  describeOpError,
  describeSections,
  findSharedValue,
  opErrorMessage,
  parseItemFields,
  type ItemFields
} from './onepassword.ts'
import { RegistryLocation } from './registry.ts'

/** Item fields from `section.label` keys (lower case, as {@link parseItemFields} returns them). */
const fields = (entries: Record<string, string>): ItemFields =>
  Object.entries(entries).map(([key, value]) => {
    const [section, label] = key.split('.')

    return { section, label: label ?? '', value: Redacted.make(value) }
  })

const base = { 'github.owner': 'acme', 'vercel.team_id': 'team_acme' }

afterEach(() => {
  process.exitCode = undefined
})

describe('opErrorMessage', () => {
  it('keeps the first error line without its timestamp or colors', () => {
    expect(
      opErrorMessage(
        '\u001b[31m[ERROR] 2026/10/10 06:58:01 "provision" isn\'t an item in the "acme" vault.\u001b[0m\nmore\n'
      )
    ).toBe('"provision" isn\'t an item in the "acme" vault.')
    expect(opErrorMessage('')).toBeUndefined()
  })
})

describe('decodeCredentials', () => {
  it.effect('keeps only complete optional sections', () =>
    Effect.gen(function* () {
      const credentials = yield* decodeCredentials(
        fields({ ...base, 'neon.api_key': 'key', 'neon.org_id': 'org' })
      )

      expect(credentials.githubOwner).toBe('acme')
      expect(credentials.neon?.orgId).toBe('org')
      expect(credentials.cloudflare).toBeUndefined()
      expect(credentials.reportReceiver).toBeUndefined()
    })
  )

  it.effect('rejects partial sections, missing identity, and mutable team slugs', () =>
    Effect.gen(function* () {
      const partial = yield* decodeCredentials(fields({ ...base, 'neon.api_key': 'key' })).pipe(
        Effect.flip
      )
      expect(partial.message).toContain('neon (missing org_id)')

      const anonymous = yield* decodeCredentials(fields({ 'vercel.team_id': 'team_acme' })).pipe(
        Effect.flip
      )
      expect(anonymous.message).toContain('github.owner')

      const slug = yield* decodeCredentials(fields({ ...base, 'vercel.team_id': 'acme' })).pipe(
        Effect.flip
      )
      expect(slug.message).toContain('team_*')
    })
  )

  it.effect('reads resend.sending_domain as a bare domain, or warns without failing', () =>
    Effect.gen(function* () {
      const domain = yield* decodeCredentials(
        fields({ ...base, 'resend.api_key': 'key', 'resend.sending_domain': 'Mail.Example.test' })
      )
      expect(domain.resend?.sendingDomain).toEqual({ kind: 'domain', domain: 'mail.example.test' })
      expect(credentialWarnings(domain)).toEqual([])

      for (const invalid of ['M <noreply@example.test>', 'noreply@example.test', 'localhost']) {
        const credentials = yield* decodeCredentials(
          fields({ ...base, 'resend.api_key': 'key', 'resend.sending_domain': invalid })
        )
        expect(credentials.resend?.sendingDomain).toEqual({ kind: 'invalid' })
        const [warning] = credentialWarnings(credentials)
        expect(warning).toContain('resend.sending_domain must be a bare domain')
        expect(warning).not.toContain(invalid)
      }
    })
  )

  it.effect('reads the deploy section only when all four fields are filled, with no defaults', () =>
    Effect.gen(function* () {
      const deploy = {
        'deploy.op_service_account_token': `ops_${'d'.repeat(40)}`,
        'deploy.cloudflare_api_token': 'cf-deploy',
        'deploy.dev_vault': 'acme-dev',
        'deploy.prod_vault': 'acme-prod'
      }
      const credentials = yield* decodeCredentials(fields({ ...base, ...deploy }))

      expect(credentials.deploy?.devVault).toBe('acme-dev')
      expect(credentials.deploy?.prodVault).toBe('acme-prod')
      expect(Redacted.value(credentials.deploy?.cloudflareApiToken ?? Redacted.make(''))).toBe(
        'cf-deploy'
      )
      expect((yield* decodeCredentials(fields(base))).deploy).toBeUndefined()

      const { 'deploy.prod_vault': _prodVault, ...withoutProdVault } = deploy
      const partial = yield* decodeCredentials(fields({ ...base, ...withoutProdVault })).pipe(
        Effect.flip
      )
      expect(partial.message).toContain('deploy (missing prod_vault)')

      const token = yield* decodeCredentials(
        fields({ ...base, ...deploy, 'deploy.op_service_account_token': 'not-a-token' })
      ).pipe(Effect.flip)
      expect(token.message).toContain('deploy.op_service_account_token')

      const vault = yield* decodeCredentials(
        fields({ ...base, ...deploy, 'deploy.dev_vault': 'acme/dev' })
      ).pipe(Effect.flip)
      expect(vault.message).toContain('deploy.dev_vault')
    })
  )

  it.effect(
    'reads deploy.infra_cloudflare_api_token as optional, apart from the deploy token',
    () =>
      Effect.gen(function* () {
        const deploy = {
          'deploy.op_service_account_token': `ops_${'d'.repeat(40)}`,
          'deploy.cloudflare_api_token': 'cf-deploy',
          'deploy.dev_vault': 'acme-dev',
          'deploy.prod_vault': 'acme-prod'
        }

        const without = yield* decodeCredentials(fields({ ...base, ...deploy }))
        expect(without.deploy?.infraCloudflareApiToken).toBeUndefined()

        const withToken = yield* decodeCredentials(
          fields({ ...base, ...deploy, 'deploy.infra_cloudflare_api_token': 'cf-infra' })
        )
        expect(Redacted.value(withToken.deploy?.infraCloudflareApiToken ?? Redacted.make(''))).toBe(
          'cf-infra'
        )
        expect(Redacted.value(withToken.deploy?.cloudflareApiToken ?? Redacted.make(''))).toBe(
          'cf-deploy'
        )

        expect(credentialWarnings(withToken)).toEqual([])

        const reused = yield* decodeCredentials(
          fields({ ...base, ...deploy, 'deploy.infra_cloudflare_api_token': 'cf-deploy' })
        )
        const [warning, ...others] = credentialWarnings(reused)
        expect(others).toEqual([])
        expect(warning).toContain(
          'deploy.infra_cloudflare_api_token is the same token as deploy.cloudflare_api_token'
        )
        expect(warning).not.toContain('cf-deploy')

        // Alone, it neither completes the section nor makes it partial.
        const alone = yield* decodeCredentials(
          fields({ ...base, 'deploy.infra_cloudflare_api_token': 'cf-infra' })
        )
        expect(alone.deploy).toBeUndefined()
      })
  )
})

/** `op item get --format json` output; a field without `section` sits outside any section. */
const opItemJson = (
  entries: ReadonlyArray<{
    readonly section?: string
    readonly label: string
    readonly value: string
  }>
) =>
  JSON.stringify({
    fields: entries.map(({ section, label, value }) =>
      section === undefined ? { label, value } : { label, value, section: { label: section } }
    )
  })

const revealed = (lookup: ReturnType<typeof findSharedValue>) =>
  lookup.kind === 'found' ? Redacted.value(lookup.value) : lookup

describe('shared values', () => {
  it.effect('finds a variable by label in any section, case-insensitively', () =>
    Effect.gen(function* () {
      const { customFields } = yield* decodeCredentials(
        yield* parseItemFields(
          opItemJson([
            { section: 'github', label: 'owner', value: 'acme' },
            { section: 'vercel', label: 'team_id', value: 'team_acme' },
            { section: 'Acme OAuth', label: 'Acme_Client_Id', value: 'acme-client-id-value' },
            { section: 'acme-webhooks', label: 'ACME_WEBHOOK_SECRET', value: 'acme-webhook-value' },
            { label: 'ACME_NOTE_KEY', value: 'acme-note-value' }
          ])
        )
      )

      const found = findSharedValue(customFields, 'ACME_CLIENT_ID')
      assert(found.kind === 'found', 'ACME_CLIENT_ID is found')
      expect(Redacted.isRedacted(found.value)).toBe(true)
      expect(Redacted.value(found.value)).toBe('acme-client-id-value')
      expect(revealed(findSharedValue(customFields, 'ACME_WEBHOOK_SECRET'))).toBe(
        'acme-webhook-value'
      )
      // A field outside any section counts too.
      expect(revealed(findSharedValue(customFields, 'ACME_NOTE_KEY'))).toBe('acme-note-value')
      expect(findSharedValue(customFields, 'ACME_OTHER')).toEqual({
        kind: 'missing',
        name: 'ACME_OTHER'
      })
    })
  )

  it.effect('never reads provider sections', () =>
    Effect.gen(function* () {
      const { customFields } = yield* decodeCredentials(
        fields({
          ...base,
          'neon.api_key': 'neon-admin',
          'neon.org_id': 'org-acme',
          'resend.api_key': 'resend-admin',
          'resend.acme_client_id': 'in-a-provider-section',
          'report_receiver.url': 'https://receiver.example.test',
          'report_receiver.factory_key': 'receiver-key',
          'cloudflare.api_token': 'cloudflare-admin',
          'cloudflare.account_id': 'acme-account',
          'deploy.op_service_account_token': `ops_${'d'.repeat(40)}`,
          'deploy.cloudflare_api_token': 'cloudflare-deploy',
          'deploy.dev_vault': 'acme-dev',
          'deploy.prod_vault': 'acme-prod',
          'deploy.acme_deploy_hook': 'in-a-provider-section'
        })
      )

      expect(customFields).toEqual([])

      for (const name of [
        'API_KEY',
        'OWNER',
        'TEAM_ID',
        'FACTORY_KEY',
        'ACME_CLIENT_ID',
        'API_TOKEN',
        'OP_SERVICE_ACCOUNT_TOKEN',
        'CLOUDFLARE_API_TOKEN',
        'PROD_VAULT',
        'ACME_DEPLOY_HOOK'
      ]) {
        expect(findSharedValue(customFields, name)).toEqual({ kind: 'missing', name })
      }
    })
  )

  it.effect('names the sections of a label used more than once, without values', () =>
    Effect.gen(function* () {
      const { customFields } = yield* decodeCredentials(
        fields({
          ...base,
          'acme_oauth.acme_client_id': 'first-value',
          'acme_login.acme_client_id': 'second-value',
          'acme_oauth.acme_client_secret': 'acme-client-secret-value',
          'resend.api_key': 'resend-admin',
          'resend.acme_client_secret': 'in-a-provider-section'
        })
      )

      expect(findSharedValue(customFields, 'ACME_CLIENT_ID')).toEqual({
        kind: 'ambiguous',
        name: 'ACME_CLIENT_ID',
        sections: ['acme_oauth', 'acme_login']
      })
      // A provider section's field never makes a label ambiguous.
      expect(revealed(findSharedValue(customFields, 'ACME_CLIENT_SECRET'))).toBe(
        'acme-client-secret-value'
      )
    })
  )

  it.effect('leaves custom sections out of the section report', () =>
    Effect.gen(function* () {
      const sections = describeSections(
        yield* parseItemFields(
          opItemJson([
            { section: 'GitHub', label: 'Owner', value: 'acme' },
            { section: 'acme_oauth', label: 'ACME_CLIENT_ID', value: 'acme-client-id-value' }
          ])
        )
      )

      expect(sections.map(section => section.section)).toEqual([
        'github',
        'vercel',
        'neon',
        'cloudflare',
        'upstash',
        'resend',
        'report_receiver',
        'deploy'
      ])
      expect(sections[0]).toEqual({
        section: 'github',
        status: 'complete',
        missing: [],
        missingOptional: []
      })
    })
  )
})

const sessionToken = 'operator-session-token'

const serviceAccountToken = `ops_${'s'.repeat(40)}`

/**
 * A stateful 1Password and systemd-creds stand-in: vault, item, service account, and the
 * operator session, plus the fields the operator "fills in" through `fill`.
 */
interface Initial {
  readonly vault: boolean
  readonly item: Record<string, string> | undefined
  readonly failVaultCreate?: boolean
}

const fakeOnePassword = (initial: Initial) => {
  const edits: Array<ReadonlyArray<string>> = []
  const creates: Array<ReadonlyArray<string>> = []
  const state = {
    ...initial,
    item: initial.item === undefined ? undefined : { ...initial.item },
    serviceAccounts: 0,
    edits,
    creates
  }

  const script = (invocation: Invocation) => {
    const [noun, verb] = invocation.args

    if (invocation.command === 'systemd-creds') {
      return verb === 'encrypt'
        ? Effect.promise(() => writeFile(invocation.args[4] ?? '', invocation.input ?? '')).pipe(
            Effect.as(undefined)
          )
        : Effect.promise(() => readFile(invocation.args[3] ?? '', 'utf8')).pipe(
            Effect.map(stdout => ({ stdout }))
          )
    }

    if (noun === 'account') return { stdout: '[{"url":"https://my.1password.com"}]' }

    if (noun === 'signin') return { stdout: `export OP_SESSION_abc="${sessionToken}"\n` }

    if (noun === 'signout') return undefined

    if (noun === 'vault' && verb === 'get') return { exitCode: state.vault ? 0 : 1 }

    if (noun === 'vault' && verb === 'create') {
      if (initial.failVaultCreate === true) return { exitCode: 1 }

      state.vault = true

      return undefined
    }

    if (noun === 'service-account') {
      state.serviceAccounts += 1

      return { stdout: `${serviceAccountToken}\n` }
    }

    if (noun === 'item' && verb === 'create') {
      state.item = Object.fromEntries(
        invocation.args
          .filter(argument => argument.endsWith(']='))
          .map(assignment => [assignment.replace(/\[.*$/, ''), ''])
      )
      state.creates.push(invocation.args)

      return undefined
    }

    if (noun === 'item' && verb === 'edit') {
      const assignments = invocation.args.slice(5)
      state.edits.push(assignments)

      for (const assignment of assignments) {
        const key = assignment.replace(/\[.*$/, '')

        if (state.item !== undefined && !(key in state.item)) state.item[key] = ''
      }

      return undefined
    }

    if (noun === 'item' && verb === 'get') {
      return state.item === undefined
        ? {
            exitCode: 1,
            stderr: `[ERROR] 2026/10/10 07:30:00 "provision" isn't an item in the "provision-acme" vault.\n`
          }
        : { stdout: opItem(state.item) }
    }

    return { exitCode: 1 }
  }

  return { state, script }
}

const opItem = (entries: Record<string, string>) =>
  JSON.stringify({
    fields: Object.entries(entries).map(([key, value]) => {
      const [section, label] = key.split('.')

      return { label, value, section: { label: section } }
    })
  })

const setup = (initial: Initial) =>
  Effect.gen(function* () {
    const directory = yield* temporaryDirectory('provision-registry')
    const file = join(directory, 'provision', 'config.json')
    const invocations: Array<Invocation> = []
    const onePassword = fakeOnePassword(initial)

    const layer = Layer.mergeAll(
      scriptedProcessLayer(onePassword.script, invocations),
      passphraseLayer(),
      Layer.succeed(RegistryLocation, { file }),
      Layer.succeed(DevTokenLocation, { directory: join(directory, 'provision') }),
      Layer.succeed(DevHost, { env: {}, platform: 'linux' })
    )

    const run = (...args: ReadonlyArray<string>) =>
      Command.runWith(configCommand, { version: 'test' })(args).pipe(Effect.provide(layer))

    const registry = Effect.promise(() => readFile(file, 'utf8').catch(() => undefined))

    return { directory, file, invocations, onePassword, run, registry }
  })

const add = ['add', '--name', 'acme', '--vault', 'provision-acme', '--yes'] as const

const opCalls = (invocations: ReadonlyArray<Invocation>) =>
  invocations
    .filter(invocation => invocation.command === 'op')
    .map(invocation => invocation.args.slice(0, 2).join(' '))

describe('provision config add', () => {
  it.live('sets up a new factory end to end, pausing for the operator to fill the item', () =>
    Effect.gen(function* () {
      const { file, invocations, onePassword, run, registry } = yield* setup({
        vault: false,
        item: undefined
      })

      yield* run(...add)

      expect(process.exitCode).toBe(1)
      expect(yield* registry).toBeUndefined()
      expect(onePassword.state.vault).toBe(true)
      expect(Object.keys(onePassword.state.item ?? {})).toContain('neon.api_key')
      expect(Object.values(onePassword.state.item ?? {}).every(value => value === '')).toBe(true)
      expect(onePassword.state.serviceAccounts).toBe(1)
      expect(opCalls(invocations)).toEqual([
        'account list',
        'signin',
        'vault get',
        'vault create',
        'item get',
        'item create',
        'service-account create',
        'signout',
        'item get'
      ])
      expect(onePassword.state.edits).toEqual([])
      expect(onePassword.state.creates[0]?.slice(0, 8)).toEqual([
        'item',
        'create',
        '--vault',
        'provision-acme',
        '--category',
        'Secure Note',
        '--title',
        'provision'
      ])
      expect(onePassword.state.creates[0]).toContain('neon.api_key[password]=')
      for (const assignment of [
        'deploy.op_service_account_token[password]=',
        'deploy.cloudflare_api_token[password]=',
        'deploy.dev_vault[text]=',
        'deploy.prod_vault[text]=',
        'deploy.infra_cloudflare_api_token[password]='
      ]) {
        expect(onePassword.state.creates[0]).toContain(assignment)
      }

      const signin = invocations.find(invocation => invocation.args[0] === 'signin')
      expect(signin?.interactive).toBe(true)

      const create = invocations.find(invocation => invocation.args[0] === 'service-account')
      expect(create?.args).toEqual([
        'service-account',
        'create',
        'provision-acme',
        '--vault',
        'provision-acme:read_items',
        '--raw'
      ])
      expect(create?.env).toEqual({ OP_SESSION_abc: sessionToken })

      const read = invocations.filter(invocation => invocation.args[0] === 'item').at(-1)
      expect(read?.env).toEqual({ OP_SERVICE_ACCOUNT_TOKEN: serviceAccountToken })

      // The operator fills in the item; the rerun needs only the passphrase.
      onePassword.state.item = { ...onePassword.state.item, ...base }
      process.exitCode = undefined
      const before = invocations.length
      yield* run(...add)

      expect(process.exitCode).toBeUndefined()
      expect(opCalls(invocations.slice(before))).toEqual(['item get'])
      expect(onePassword.state.serviceAccounts).toBe(1)
      expect(JSON.parse((yield* registry) ?? '{}')).toEqual({
        factories: { acme: { vault: 'provision-acme', item: 'provision', githubOwner: 'acme' } }
      })
      expect((yield* Effect.promise(() => stat(file))).mode & 0o777).toBe(0o600)

      const argv = JSON.stringify(invocations.map(invocation => invocation.args))
      expect(argv).not.toContain(sessionToken)
      expect(argv).not.toContain(serviceAccountToken)

      yield* run('remove', 'acme')
      expect(JSON.parse((yield* registry) ?? '{}')).toEqual({ factories: {} })
    })
  )

  it.live('adds missing fields to an existing item without touching filled ones', () =>
    Effect.gen(function* () {
      const { invocations, onePassword, run } = yield* setup({ vault: true, item: base })

      yield* run(...add)

      // github and vercel are filled; the other sections are optional, so it registers.
      expect(process.exitCode).toBeUndefined()
      expect(opCalls(invocations)).toEqual([
        'account list',
        'signin',
        'vault get',
        'item get',
        'item edit',
        'service-account create',
        'signout',
        'item get'
      ])

      const added = onePassword.state.edits[0] ?? []
      expect(added).toContain('neon.api_key[password]=')
      expect(added).toContain('resend.sending_domain[text]=')
      expect(added.some(assignment => assignment.startsWith('github.owner'))).toBe(false)
      expect(onePassword.state.item?.['github.owner']).toBe('acme')
    })
  )

  it.live('adds missing fields on a rerun with the stored token', () =>
    Effect.gen(function* () {
      const { invocations, onePassword, run } = yield* setup({ vault: true, item: base })
      yield* run(...add)

      // The item loses fields after setup, e.g. recreated by hand.
      onePassword.state.item = { ...base }
      process.exitCode = undefined
      const before = invocations.length
      yield* run(...add)

      expect(opCalls(invocations.slice(before))).toEqual([
        'item get',
        'account list',
        'signin',
        'item get',
        'item edit',
        'signout',
        'item get'
      ])
      expect(onePassword.state.serviceAccounts).toBe(1)
    })
  )

  it.live('recreates a deleted item on a rerun with the stored token', () =>
    Effect.gen(function* () {
      const { invocations, onePassword, run } = yield* setup({ vault: true, item: base })
      yield* run(...add)

      onePassword.state.item = undefined
      process.exitCode = undefined
      const before = invocations.length
      yield* run(...add)

      expect(opCalls(invocations.slice(before))).toEqual([
        'item get',
        'account list',
        'signin',
        'item get',
        'item create',
        'signout',
        'item get'
      ])
      expect(Object.keys(onePassword.state.item ?? {})).toContain('github.owner')
      expect(onePassword.state.serviceAccounts).toBe(1)
      // The recreated item is empty, so registration waits for the operator.
      expect(process.exitCode).toBe(1)
    })
  )

  it.live('signs out even when setup fails', () =>
    Effect.gen(function* () {
      const { invocations, run } = yield* setup({
        vault: false,
        item: undefined,
        failVaultCreate: true
      })

      yield* run(...add)

      expect(process.exitCode).toBe(2)
      expect(opCalls(invocations).at(-1)).toBe('signout')
      expect(opCalls(invocations)).not.toContain('service-account create')
    })
  )

  it.live('reports an invalid value instead of asking to fill the item', () =>
    Effect.gen(function* () {
      const { run, registry } = yield* setup({
        vault: true,
        item: { ...base, 'vercel.team_id': 'acme' }
      })

      yield* run(...add)

      expect(process.exitCode).toBe(2)
      expect(yield* registry).toBeUndefined()
    })
  )

  it.live('reports the deploy section in verify --json, absent or complete', () =>
    Effect.gen(function* () {
      const { onePassword, run } = yield* setup({ vault: true, item: base })
      yield* run(...add)
      expect(process.exitCode).toBeUndefined()

      const verify = Effect.gen(function* () {
        const lines: Array<string> = []
        const console = yield* Console.Console
        yield* run('verify', 'acme', '--json').pipe(
          Effect.provideService(Console.Console, {
            ...console,
            log: (...values: ReadonlyArray<unknown>) => {
              lines.push(values.map(String).join(' '))
            }
          })
        )
        const parsed: unknown = JSON.parse(lines.join('\n'))

        return parsed
      })

      expect(yield* verify).toMatchObject([
        {
          factory: 'acme',
          ok: true,
          sections: expect.arrayContaining([
            {
              section: 'deploy',
              status: 'absent',
              missing: [
                'op_service_account_token',
                'cloudflare_api_token',
                'dev_vault',
                'prod_vault'
              ],
              missingOptional: ['infra_cloudflare_api_token']
            }
          ])
        }
      ])

      onePassword.state.item = {
        ...onePassword.state.item,
        'deploy.op_service_account_token': `ops_${'d'.repeat(40)}`,
        'deploy.cloudflare_api_token': 'cf-deploy',
        'deploy.dev_vault': 'acme-dev',
        'deploy.prod_vault': 'acme-prod'
      }

      expect(yield* verify).toMatchObject([
        {
          ok: true,
          sections: expect.arrayContaining([
            {
              section: 'deploy',
              status: 'complete',
              missing: [],
              missingOptional: ['infra_cloudflare_api_token']
            }
          ])
        }
      ])

      // The cloudflare-infra step's token is optional: it never makes the section partial.
      onePassword.state.item = {
        ...onePassword.state.item,
        'deploy.infra_cloudflare_api_token': 'cf-infra'
      }

      expect(yield* verify).toMatchObject([
        {
          ok: true,
          sections: expect.arrayContaining([
            { section: 'deploy', status: 'complete', missing: [], missingOptional: [] }
          ]),
          warnings: []
        }
      ])

      // The deploy token in its place: a warning naming the fields, never the value.
      onePassword.state.item = {
        ...onePassword.state.item,
        'deploy.infra_cloudflare_api_token': 'cf-deploy'
      }
      const reused = yield* verify
      expect(reused).toMatchObject([
        {
          ok: true,
          warnings: [
            expect.stringContaining(
              'deploy.infra_cloudflare_api_token is the same token as deploy.cloudflare_api_token'
            )
          ]
        }
      ])
      expect(JSON.stringify(reused)).not.toContain('cf-deploy')
      expect(process.exitCode).toBe(1)
      process.exitCode = undefined
    })
  )

  it.live('warns in verify --json about a malformed sending domain, exiting 1', () =>
    Effect.gen(function* () {
      const item = {
        ...base,
        'resend.api_key': 'key',
        'resend.sending_domain': 'M <noreply@a.test>'
      }
      const { run } = yield* setup({ vault: true, item })
      yield* run(...add)
      expect(process.exitCode).toBeUndefined()

      const lines: Array<string> = []
      const console = yield* Console.Console
      yield* run('verify', 'acme', '--json').pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (...values: ReadonlyArray<unknown>) => {
            lines.push(values.map(String).join(' '))
          }
        })
      )
      const parsed: unknown = JSON.parse(lines.join('\n'))

      expect(parsed).toMatchObject([
        {
          ok: true,
          warnings: [expect.stringContaining('resend.sending_domain must be a bare domain')]
        }
      ])
      expect(lines.join('\n')).not.toContain('noreply@a.test')
      expect(process.exitCode).toBe(1)
    })
  )

  it.live('hands config add and verify to the human when an agent runs them', () =>
    Effect.gen(function* () {
      const { invocations, run, registry } = yield* setup({ vault: true, item: base })

      process.env['AI_AGENT'] = 'acme-agent'
      yield* Effect.gen(function* () {
        yield* run(...add)
        expect(process.exitCode).toBe(4)

        process.exitCode = undefined
        yield* run('verify')
        expect(process.exitCode).toBe(4)
      }).pipe(Effect.ensuring(Effect.sync(() => delete process.env['AI_AGENT'])))

      expect(invocations).toEqual([])
      expect(yield* registry).toBeUndefined()
    })
  )

  it.live('reports only provider sections, never custom fields or their values', () =>
    Effect.gen(function* () {
      const { run } = yield* setup({
        vault: true,
        item: {
          ...base,
          'acme_oauth.ACME_CLIENT_ID': 'acme-client-id-value',
          'acme_webhooks.ACME_WEBHOOK_SECRET': 'acme-webhook-value'
        }
      })
      const lines: Array<string> = []
      const output = (...args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const console = yield* Console.Console
          yield* run(...args).pipe(
            Effect.provideService(Console.Console, {
              ...console,
              log: (...values: ReadonlyArray<unknown>) => {
                lines.push(values.map(String).join(' '))
              }
            })
          )
        })

      yield* output(...add)
      expect(process.exitCode).toBeUndefined()
      yield* output('verify', 'acme')
      expect(process.exitCode).toBeUndefined()
      yield* output('verify', 'acme', '--json')
      expect(process.exitCode).toBeUndefined()

      const verified = JSON.parse(lines.at(-1) ?? '[]')
      expect(verified[0].sections.map((section: { section: string }) => section.section)).toEqual([
        'github',
        'vercel',
        'neon',
        'cloudflare',
        'upstash',
        'resend',
        'report_receiver',
        'deploy'
      ])

      const printed = lines.join('\n')
      for (const hidden of ['acme_oauth', 'ACME_', 'acme-client-id-value', 'acme-webhook-value']) {
        expect(printed.toLowerCase()).not.toContain(hidden.toLowerCase())
      }
    })
  )

  it.live('rejects invalid factory names', () =>
    Effect.gen(function* () {
      const { invocations, run } = yield* setup({ vault: true, item: base })

      yield* run('add', '--name', 'Acme Corp', '--vault', 'v', '--item', 'i')

      expect(process.exitCode).toBe(2)
      expect(invocations).toEqual([])
    })
  )
})

describe('classifyOpError', () => {
  const stamp = '[ERROR] 2026/12/03 21:00:00 '

  it('recognises the op errors it knows, after the timestamp prefix', () => {
    for (const [stderr, kind] of [
      [`${stamp}(101) You do not have permission to perform this action\n`, 'permission-denied'],
      [`${stamp}Couldn't update the item.`, 'update-failed'],
      [
        `${stamp}"acme-app-dev" isn't an item in the "acme-dev" vault. Specify the item with its UUID, name, or domain.`,
        'item-not-found'
      ],
      [
        `${stamp}"acme-dev" isn't a vault in this account. Specify the vault with its ID or name.`,
        'vault-not-visible'
      ],
      [`${stamp}You are not currently signed in. Please run \`op signin --help\``, 'not-signed-in'],
      [`${stamp}authentication failed: session expired, sign in again`, 'not-signed-in'],
      [`${stamp}invalid service account token`, 'not-signed-in']
    ] as const) {
      expect(classifyOpError(stderr)).toBe(kind)
    }
  })

  it('maps everything else to a generic diagnosis, never repeating op', () => {
    const echoed = `${stamp}Couldn't update the item. {"value":"secret-value"}`

    expect(classifyOpError(echoed)).toBe('unrecognised')
    expect(classifyOpError('')).toBe('unrecognised')

    for (const kind of [
      'permission-denied',
      'update-failed',
      'item-not-found',
      'vault-not-visible',
      'not-signed-in',
      'unrecognised'
    ] as const) {
      expect(describeOpError(kind)).not.toContain('secret-value')
      expect(describeOpError(kind)).not.toContain('[ERROR]')
    }
  })
})
