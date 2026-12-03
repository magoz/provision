import { chmodSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { Effect, Layer, Predicate } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import type { Invocation, ScriptResult } from './scripted-process.ts'

export interface FakeVercelProject {
  id: string
  name: string
  repo: string
  rootDirectory: string | null
  functionRegions: ReadonlyArray<string>
  sandbox: { region: string; failoverRegions: ReadonlyArray<string> }
}

/** Vercel's region for a project created without one. */
export const vercelDefaultRegion = 'iad1'

export interface FakeOpField {
  id: string
  type: string
  label: string
  value: string
  /** Built-in fields only (`USERNAME`, `PASSWORD`, `NOTES`). */
  purpose?: string
  section?: { id: string; label?: string }
  /** Every other property, kept through edits as `op` keeps them. */
  extra?: Record<string, unknown>
}

/** A 1Password item as `op item get --format json` shows it. */
export interface FakeOpItem {
  id: string
  title: string
  category: string
  sections: Array<{ id: string; label: string }>
  fields: Array<FakeOpField>
  /** Every other top-level property (files, urls, tags, …), kept through edits. */
  extra?: Record<string, unknown>
}

export interface FakeGitHubEnvironment {
  policy: { protected_branches: boolean; custom_branch_policies: boolean } | null
  /** `type` is left out as an API response could. */
  branchPolicies: Array<{ id: number; name: string; type?: string }>
  /** Secret values by name (GitHub itself only ever returns the names). */
  secrets: Map<string, string>
  reviewers?: Array<{ type: 'User' | 'Team'; id: number }>
  preventSelfReview?: boolean
  waitTimer?: number
  canAdminsBypass?: boolean
  /** A custom deployment protection rule (an app's), which no update can send back. */
  customRule?: boolean
  /** A `required_reviewers` rule that comes back without its reviewers. */
  incompleteReviewerRule?: boolean
}

/**
 * In-memory providers behind every factory step: Vercel (via `vercel api`), 1Password delivery
 * items (via `op`), GitHub (via `gh`), and HTTP APIs.
 */
export interface FakeWorld {
  readonly mutations: Array<string>
  readonly vercel: {
    readonly projects: Map<string, FakeVercelProject>
    readonly customEnvironments: Map<string, Array<{ id: string; slug: string }>>
    readonly envs: Map<
      string,
      Array<{
        id: string
        key: string
        value: string
        type: string
        target: ReadonlyArray<string>
        customEnvironmentIds: ReadonlyArray<string>
        configurationId?: string
      }>
    >
    readonly domains: Map<string, Array<string>>
    /** Installed integrations; `projects: null` means access to every project. */
    readonly integrations: Array<{ id: string; slug: string; projects: Array<string> | null }>
    /** The team's API keys; `value` is what creation returned once. */
    readonly apiKeys: Array<{ id: string; name: string; purpose: string; value: string }>
    /** When set, deleting an API key fails (500). */
    failKeyDeletes: boolean
  }
  readonly neon: {
    readonly projects: Array<{
      id: string
      name: string
      branches: Array<{ id: string; name: string; default: boolean; protected: boolean }>
    }>
    readonly apiKeys: Array<{ id: number; name: string; project_id: string }>
  }
  readonly cloudflare: {
    readonly buckets: Map<string, { cors: unknown }>
    readonly tokens: Array<{ id: string; name: string }>
  }
  readonly resend: {
    readonly keys: Array<{ id: string; name: string }>
    readonly created: Array<unknown>
  }
  readonly upstash: { readonly teams: Array<{ team_id: string; team_name: string }> }
  readonly reports: {
    readonly tokens: Array<{ id: string; name: string; revokedAt: string | null }>
  }
  readonly onepassword: {
    /** Vaults the factory's credential can see. */
    readonly vaults: Set<string>
    readonly items: Array<{ vault: string; item: FakeOpItem }>
    /** When set, creating or editing an item is refused, as for a read-only service account. */
    readOnly: boolean
    /** When set, a refused write's stderr echoes what it was given (values included). */
    echoInput: boolean
    /** When set, writes report success but keep nothing. */
    dropWrites: boolean
    /**
     * When set, every read after a successful write fails (exit 1), its stderr echoing what was
     * written: a write committed but not verifiable.
     */
    failReadsAfterWrite: boolean
    /** When set, written fields are stored as text, whatever type they were sent with. */
    textOnWrite: boolean
    /** When set, a write is applied and then `op` fails before its outcome can be read. */
    failAfterWrite: boolean
    /** When set, an edit keeps only the item's existing sections (fields of new ones are lost). */
    ignoreNewSections: boolean
    /** When set, a write leaves its template directory read-only, so removing it fails. */
    lockTemplateDirectory: boolean
    /** Every `--template` file a write read, with its mode and its directory's, when it ran. */
    readonly templates: Array<{ path: string; mode: number; directoryMode: number }>
  }
  readonly github: {
    readonly environments: Map<string, FakeGitHubEnvironment>
    readonly rulesets: Array<{ id: number; body: unknown }>
    /** When set, every ruleset call is refused (403), as on a plan without rulesets. */
    refuseRulesets: boolean
    defaultBranch: string
    /** When set, `gh secret set` fails, echoing the value it read on stderr. */
    failSecrets: boolean
    /** Listings of deployment branch policies that come back empty before they catch up. */
    policyListLags: number
    /** When set, creating or updating a ruleset fails with GitHub's 422 message. */
    failRulesetWrites: boolean
  }
}

export const makeWorld = (): FakeWorld => ({
  mutations: [],
  vercel: {
    projects: new Map(),
    customEnvironments: new Map(),
    envs: new Map(),
    domains: new Map(),
    integrations: [{ id: 'icfg_neon', slug: 'neon', projects: null }],
    apiKeys: [],
    failKeyDeletes: false
  },
  neon: { projects: [], apiKeys: [] },
  cloudflare: { buckets: new Map(), tokens: [] },
  resend: { keys: [], created: [] },
  upstash: { teams: [] },
  reports: { tokens: [] },
  onepassword: {
    vaults: new Set(['acme-dev', 'acme-prod']),
    items: [],
    readOnly: false,
    echoInput: false,
    dropWrites: false,
    failReadsAfterWrite: false,
    textOnWrite: false,
    failAfterWrite: false,
    ignoreNewSections: false,
    lockTemplateDirectory: false,
    templates: []
  },
  github: {
    environments: new Map(),
    rulesets: [],
    refuseRulesets: false,
    defaultBranch: 'main',
    failSecrets: false,
    policyListLags: 0,
    failRulesetWrites: false
  }
})

let counter = 0
const nextId = (prefix: string) => `${prefix}_${++counter}`

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

const notFound = () => new Response('not found', { status: 404 })

const ok = (value: unknown): ScriptResult => ({ stdout: JSON.stringify(value) })

const result = (value: unknown) => json({ success: true, result: value })

const field = (body: unknown, key: string) =>
  Predicate.hasProperty(body, key) ? body[key] : undefined

const text = (body: unknown, key: string) => {
  const value = field(body, key)

  return Predicate.isString(value) ? value : ''
}

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter(Predicate.isString) : Predicate.isString(value) ? [value] : []

// ---------------------------------------------------------------------------
// Vercel through the scripted `vercel` CLI
// ---------------------------------------------------------------------------

const projectPayload = (project: FakeVercelProject) => {
  const [owner, repo] = project.repo.split('/')

  return {
    id: project.id,
    name: project.name,
    rootDirectory: project.rootDirectory,
    link: { type: 'github', org: owner, repo },
    resourceConfig: { fluid: true, functionDefaultRegions: project.functionRegions },
    sandbox: project.sandbox
  }
}

/**
 * Applies a create or PATCH body's regions: `resourceConfig` merges (as Vercel does) and a failover
 * equal to the region is refused (as the sandbox SDK documents). That `sandbox` replaces, so an
 * omitted `failoverRegions` clears them, is an unverified worst-case assumption that makes the
 * tests prove failovers are always sent. Returns whether the body was accepted.
 */
const applyRegions = (project: FakeVercelProject, body: unknown) => {
  const sandbox = field(body, 'sandbox')
  const region = text(sandbox, 'region') || vercelDefaultRegion
  const failoverRegions = strings(field(sandbox, 'failoverRegions'))

  if (failoverRegions.includes(region)) return false

  const functions = strings(field(field(body, 'resourceConfig'), 'functionDefaultRegions'))

  if (functions.length > 0) project.functionRegions = functions

  if (sandbox !== undefined) project.sandbox = { region, failoverRegions }

  return true
}

const badRequest: ScriptResult = { exitCode: 1, stderr: 'Error: Bad Request (400)' }

const vercelApi = (world: FakeWorld, invocation: Invocation): ScriptResult => {
  const args = invocation.args
  const url = new URL(args[1] ?? '', 'https://api.vercel.com')
  const methodIndex = args.indexOf('-X')
  const method = methodIndex >= 0 ? (args[methodIndex + 1] ?? 'GET') : 'GET'
  const body: unknown = invocation.input === undefined ? undefined : JSON.parse(invocation.input)
  const path = url.pathname.replace(/^\/v\d+/, '')
  const missing: ScriptResult = { exitCode: 1, stderr: 'Error: Not Found (404)' }

  if (method !== 'GET') world.mutations.push(`vercel ${method} ${path}`)

  const project = /^\/projects\/([^/]+)/.exec(path)?.[1]
  const found = [...world.vercel.projects.values()].find(
    candidate => candidate.id === project || candidate.name === project
  )

  if (path === '/integrations/configurations' && method === 'GET') {
    const slug = url.searchParams.get('integrationIdOrSlug')

    return ok(world.vercel.integrations.filter(configuration => configuration.slug === slug))
  }

  if (path === '/api-keys' && method === 'GET') {
    // Pages of at most two keys, so callers must follow `next`.
    const start = Number(url.searchParams.get('until') ?? '0')
    const size = Math.min(Number(url.searchParams.get('limit') ?? '20'), 2)
    const matching = world.vercel.apiKeys.filter(
      key => key.purpose === url.searchParams.get('purpose')
    )
    const next = start + size < matching.length ? String(start + size) : null

    return ok({
      apiKeys: matching.slice(start, start + size).map(({ value: _value, ...key }) => key),
      pagination: { count: Math.min(size, matching.length - start), next, prev: null }
    })
  }

  if (path === '/api-keys' && method === 'POST') {
    const id = nextId('key')
    const key = { id, name: text(body, 'name'), purpose: text(body, 'purpose'), value: `vck_${id}` }
    world.vercel.apiKeys.push(key)

    return ok({ apiKeyString: key.value, apiKey: { id, name: key.name, purpose: key.purpose } })
  }

  const apiKey = /^\/api-keys\/([^/]+)$/.exec(path)?.[1]

  if (apiKey !== undefined && method === 'DELETE') {
    if (world.vercel.failKeyDeletes) return { exitCode: 1, stderr: 'Error: Internal (500)' }

    const index = world.vercel.apiKeys.findIndex(key => key.id === apiKey)

    if (index < 0) return missing

    world.vercel.apiKeys.splice(index, 1)

    return ok({})
  }

  if (path === '/projects' && method === 'POST') {
    const created: FakeVercelProject = {
      id: nextId('prj'),
      name: text(body, 'name'),
      repo: text(field(body, 'gitRepository'), 'repo'),
      rootDirectory: text(body, 'rootDirectory') || null,
      functionRegions: [vercelDefaultRegion],
      sandbox: { region: vercelDefaultRegion, failoverRegions: [] }
    }
    if (!applyRegions(created, body)) return badRequest

    world.vercel.projects.set(created.id, created)

    return ok(projectPayload(created))
  }

  if (found === undefined) return missing

  const rest = path.replace(/^\/projects\/[^/]+/, '')

  if (rest === '' && method === 'GET') return ok(projectPayload(found))

  if (rest === '' && method === 'PATCH') {
    if (!applyRegions(found, body)) return badRequest

    if (Predicate.hasProperty(body, 'rootDirectory')) {
      found.rootDirectory = text(body, 'rootDirectory') || null
    }

    return ok(projectPayload(found))
  }

  if (rest === '/custom-environments') {
    const environments = world.vercel.customEnvironments.get(found.id) ?? []

    if (method === 'GET') return ok({ environments })

    const created = { id: nextId('env'), slug: text(body, 'slug') }
    world.vercel.customEnvironments.set(found.id, [...environments, created])

    return ok(created)
  }

  const envs = world.vercel.envs.get(found.id) ?? []

  if (rest === '/env' && method === 'GET') {
    return ok({
      envs: envs.map(({ value: _value, ...record }) => record),
      pagination: { next: null }
    })
  }

  if (rest === '/env' && method === 'POST') {
    const record = {
      id: nextId('envvar'),
      key: text(body, 'key'),
      value: text(body, 'value'),
      type: text(body, 'type'),
      target: strings(field(body, 'target')),
      customEnvironmentIds: strings(field(body, 'customEnvironmentIds'))
    }
    world.vercel.envs.set(found.id, [...envs, record])

    return ok({ created: record, failed: [] })
  }

  const envId = /^\/env\/([^/]+)$/.exec(rest)?.[1]

  if (envId !== undefined && method === 'GET') {
    const record = envs.find(candidate => candidate.id === envId)

    if (record === undefined) return missing

    // Vercel never returns a Sensitive value.
    const { value, ...listed } = record

    return ok(record.type === 'sensitive' ? listed : { ...listed, value, decrypted: true })
  }

  if (envId !== undefined && method === 'DELETE') {
    world.vercel.envs.set(
      found.id,
      envs.filter(record => record.id !== envId)
    )

    return ok({})
  }

  const domains = world.vercel.domains.get(found.id) ?? []
  const domain = /^\/domains\/([^/]+)$/.exec(rest)?.[1]

  if (domain !== undefined) {
    return domains.includes(domain) ? ok({ name: domain, verified: true }) : missing
  }

  if (rest === '/domains' && method === 'POST') {
    world.vercel.domains.set(found.id, [...domains, text(body, 'name')])

    return ok({ name: text(body, 'name'), verified: false })
  }

  return missing
}

// ---------------------------------------------------------------------------
// 1Password delivery items through the scripted `op` CLI
// ---------------------------------------------------------------------------

const opError = (message: string): ScriptResult => ({
  exitCode: 1,
  stderr: `[ERROR] 2026/12/01 10:00:00 ${message}\n`
})

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(name)

  return index < 0 ? undefined : args[index + 1]
}

const records = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : [])

/** The properties of `value` other than `known`, as `op` keeps them. */
const extraOf = (value: unknown, known: ReadonlyArray<string>) =>
  Predicate.isObject(value)
    ? Object.fromEntries(Object.entries(value).filter(([key]) => !known.includes(key)))
    : {}

const fieldKeys = ['id', 'type', 'label', 'value', 'purpose', 'section']

const itemKeys = ['id', 'title', 'category', 'sections', 'fields', 'vault']

/**
 * Reads an `op` item template (the shape `op item create` and `op item edit` accept). As op 2.39
 * does, a field whose `section.id` names no section of the item is dropped silently (and the
 * write still succeeds); `allowedSections`, when given, are the only sections the item has.
 */
const parseOpItem = (
  input: string,
  id: string,
  fallbackTitle: string,
  allowedSections?: ReadonlyArray<string>
): FakeOpItem => {
  const body: unknown = JSON.parse(input)
  const sections = records(field(body, 'sections'))
    .map(section => ({ id: text(section, 'id'), label: text(section, 'label') }))
    .filter(section => allowedSections === undefined || allowedSections.includes(section.id))

  return {
    id,
    title: text(body, 'title') || fallbackTitle,
    category: text(body, 'category'),
    sections,
    extra: extraOf(body, itemKeys),
    fields: records(field(body, 'fields'))
      .filter(entry => {
        const sectionId = text(field(entry, 'section'), 'id')

        return sectionId === '' || sections.some(section => section.id === sectionId)
      })
      .map(entry => {
        const sectionId = text(field(entry, 'section'), 'id')
        const label = sections.find(section => section.id === sectionId)?.label
        const purpose = text(entry, 'purpose')

        return {
          id: text(entry, 'id'),
          type: text(entry, 'type'),
          label: text(entry, 'label'),
          value: text(entry, 'value'),
          ...(purpose === '' ? {} : { purpose }),
          ...(sectionId === ''
            ? {}
            : { section: { id: sectionId, ...(label === undefined ? {} : { label }) } }),
          extra: extraOf(entry, fieldKeys)
        }
      })
  }
}

/** The item as `op item get --format json` prints it. */
const showOpItem = (item: FakeOpItem, vault: string) => ({
  ...item.extra,
  id: item.id,
  title: item.title,
  category: item.category,
  vault: { id: `vault-${vault}`, name: vault },
  sections: item.sections,
  fields: item.fields.map(({ extra, ...entry }) => ({ ...extra, ...entry }))
})

const onePassword = (world: FakeWorld, invocation: Invocation): ScriptResult => {
  const [noun, verb, target] = invocation.args
  const vault = flag(invocation.args, '--vault') ?? ''

  if (noun !== 'item') return opError(`unexpected op ${invocation.args.join(' ')}`)

  if (!world.onepassword.vaults.has(vault)) {
    return opError(
      `"${vault}" isn't a vault in this account. Specify the vault with its ID or name.`
    )
  }

  const found = world.onepassword.items.find(
    entry => entry.vault === vault && (entry.item.id === target || entry.item.title === target)
  )

  if (verb === 'get') {
    if (
      world.onepassword.failReadsAfterWrite &&
      world.mutations.some(m => m.startsWith('op item'))
    ) {
      return opError(
        `Something went wrong reading ${found?.item.fields.map(entry => entry.value).join(' ')}`
      )
    }

    return found === undefined
      ? opError(
          `"${target}" isn't an item in the "${vault}" vault. Specify the item with its UUID, name, or domain.`
        )
      : ok(showOpItem(found.item, vault))
  }

  // As op 2.39 does, item JSON is read from `--template <file>`; JSON on a child-process pipe
  // (stdin) is ignored: the edit exits 0 and changes nothing.
  const templatePath = flag(invocation.args, '--template')

  if (templatePath === undefined) {
    return verb === 'edit' && found !== undefined
      ? ok(showOpItem(found.item, vault))
      : opError(`unexpected op ${invocation.args.join(' ')}`)
  }

  const template = readFileSync(templatePath, 'utf8')
  world.onepassword.templates.push({
    path: templatePath,
    mode: statSync(templatePath).mode & 0o777,
    directoryMode: statSync(dirname(templatePath)).mode & 0o777
  })

  if (world.onepassword.lockTemplateDirectory) chmodSync(dirname(templatePath), 0o500)

  if (world.onepassword.readOnly) {
    return opError(
      `${verb === 'create' ? '(101) You do not have permission to perform this action' : "Couldn't update the item."}${world.onepassword.echoInput ? ` ${template}` : ''}`
    )
  }

  const stored = (item: FakeOpItem): FakeOpItem =>
    world.onepassword.textOnWrite
      ? { ...item, fields: item.fields.map(entry => ({ ...entry, type: 'STRING' })) }
      : item

  if (verb === 'create') {
    const item = stored(parseOpItem(template, nextId('opitem'), ''))
    world.mutations.push(`op item create ${vault}/${item.title}`)

    if (!world.onepassword.dropWrites) world.onepassword.items.push({ vault, item })

    return world.onepassword.failAfterWrite ? { fails: 'failed' } : ok(showOpItem(item, vault))
  }

  if (verb === 'edit' && found !== undefined) {
    const item = stored(
      parseOpItem(
        template,
        found.item.id,
        found.item.title,
        world.onepassword.ignoreNewSections
          ? found.item.sections.map(section => section.id)
          : undefined
      )
    )
    world.mutations.push(`op item edit ${vault}/${item.title}`)

    if (!world.onepassword.dropWrites) found.item = item

    return world.onepassword.failAfterWrite ? { fails: 'failed' } : ok(showOpItem(item, vault))
  }

  return opError(`unexpected op ${invocation.args.join(' ')}`)
}

/** An item's fields by label: `{ value, type }`. */
export const opItemFields = (world: FakeWorld, vault: string, title: string) =>
  Object.fromEntries(
    (
      world.onepassword.items.find(entry => entry.vault === vault && entry.item.title === title)
        ?.item.fields ?? []
    ).map(entry => [entry.label, { value: entry.value, type: entry.type }])
  )

/** Adds a hand-made Server item with `values` (concealed fields) in an `Environment` section. */
export const addOpItem = (
  world: FakeWorld,
  vault: string,
  title: string,
  values: Record<string, string>
) => {
  world.onepassword.items.push({
    vault,
    item: {
      id: nextId('opitem'),
      title,
      category: 'SERVER',
      sections: [{ id: 'hand', label: 'Hand made' }],
      fields: [
        { id: 'password', type: 'CONCEALED', purpose: 'PASSWORD', label: 'password', value: '' },
        ...Object.entries(values).map(([label, value]) => ({
          id: `hand-${label}`,
          type: 'CONCEALED',
          label,
          value,
          section: { id: 'hand', label: 'Hand made' }
        }))
      ]
    }
  })
}

// ---------------------------------------------------------------------------
// GitHub through the scripted `gh` CLI
// ---------------------------------------------------------------------------

const ghStatus = (status: number, message: string): ScriptResult => ({
  exitCode: 1,
  stdout: JSON.stringify({ message }),
  stderr: `gh: ${message} (HTTP ${status})`
})

const gitHub = (world: FakeWorld, invocation: Invocation): ScriptResult => {
  const args = invocation.args

  if (args[0] === 'secret' && args[1] === 'set') {
    const name = args[2] ?? ''
    const environment = world.github.environments.get(flag(args, '--env') ?? '')

    if (environment === undefined) return { exitCode: 1, stderr: 'HTTP 404: Not Found' }

    if (world.github.failSecrets) {
      return { exitCode: 1, stderr: `failed to set secret ${name} to ${invocation.input ?? ''}` }
    }

    world.mutations.push(`gh secret set ${name}`)
    environment.secrets.set(name, invocation.input ?? '')

    return {}
  }

  if (args[0] !== 'api') return { exitCode: 1, stderr: `unexpected gh ${args.join(' ')}` }

  const url = new URL(args[1] ?? '', 'https://api.github.com/')
  const method = flag(args, '--method') ?? 'GET'
  const body: unknown = invocation.input === undefined ? undefined : JSON.parse(invocation.input)
  const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '')

  if (method !== 'GET') world.mutations.push(`gh ${method} ${path}`)

  if (path === '' && method === 'GET') return ok({ default_branch: world.github.defaultBranch })

  const environmentMatch = /^\/environments\/([^/]+)(.*)$/.exec(path)

  if (environmentMatch !== null) {
    const name = decodeURIComponent(environmentMatch[1] ?? '')
    const rest = environmentMatch[2] ?? ''
    const environment = world.github.environments.get(name)

    if (rest === '' && method === 'PUT') {
      const policy = field(body, 'deployment_branch_policy')
      const updated: FakeGitHubEnvironment = environment ?? {
        policy: null,
        branchPolicies: [],
        secrets: new Map()
      }
      updated.policy =
        policy === null || policy === undefined
          ? null
          : {
              protected_branches: field(policy, 'protected_branches') === true,
              custom_branch_policies: field(policy, 'custom_branch_policies') === true
            }
      // Worst case, unverified: a PUT resets every protection setting it leaves out, so the
      // tests prove provision sends back what it keeps.
      const reviewers = records(field(body, 'reviewers')).flatMap(
        (reviewer): Array<{ type: 'User' | 'Team'; id: number }> => {
          const type = text(reviewer, 'type')
          const id = field(reviewer, 'id')

          if (typeof id !== 'number') return []

          return type === 'User' ? [{ type, id }] : type === 'Team' ? [{ type, id }] : []
        }
      )
      const waitTimer = field(body, 'wait_timer')
      updated.reviewers = reviewers
      updated.preventSelfReview = field(body, 'prevent_self_review') === true
      updated.waitTimer = typeof waitTimer === 'number' ? waitTimer : 0
      updated.canAdminsBypass = field(body, 'can_admins_bypass') !== false
      world.github.environments.set(name, updated)

      return ok({ name, deployment_branch_policy: updated.policy })
    }

    if (environment === undefined) return ghStatus(404, 'Not Found')

    if (rest === '') {
      return ok({
        name,
        can_admins_bypass: environment.canAdminsBypass ?? true,
        protection_rules: [
          ...((environment.reviewers ?? []).length > 0 || environment.preventSelfReview === true
            ? [
                {
                  id: 1,
                  type: 'required_reviewers',
                  prevent_self_review: environment.preventSelfReview ?? false,
                  reviewers: (environment.reviewers ?? []).map(reviewer => ({
                    type: reviewer.type,
                    reviewer: { id: reviewer.id, login: `reviewer-${reviewer.id}` }
                  }))
                }
              ]
            : []),
          ...((environment.waitTimer ?? 0) > 0
            ? [{ id: 2, type: 'wait_timer', wait_timer: environment.waitTimer }]
            : []),
          ...(environment.policy === null ? [] : [{ id: 3, type: 'branch_policy' }]),
          ...(environment.customRule === true
            ? [{ id: 4, type: 'custom', app: { id: 9, slug: 'acme-gate' } }]
            : []),
          ...(environment.incompleteReviewerRule === true
            ? [{ id: 5, type: 'required_reviewers' }]
            : [])
        ],
        deployment_branch_policy: environment.policy
      })
    }

    if (rest === '/deployment-branch-policies' && method === 'GET') {
      if (world.github.policyListLags > 0) {
        world.github.policyListLags -= 1

        return ok({ total_count: 0, branch_policies: [] })
      }

      return ok({
        total_count: environment.branchPolicies.length,
        branch_policies: environment.branchPolicies
      })
    }

    if (rest === '/deployment-branch-policies' && method === 'POST') {
      if (environment.branchPolicies.some(policy => policy.name === text(body, 'name'))) {
        return ghStatus(422, 'Deployment branch policy already exists')
      }

      const created = {
        id: environment.branchPolicies.length + 1,
        name: text(body, 'name'),
        type: text(body, 'type')
      }
      environment.branchPolicies.push(created)

      return ok(created)
    }

    if (rest === '/secrets') {
      return ok({
        total_count: environment.secrets.size,
        secrets: [...environment.secrets.keys()].map(secret => ({ name: secret }))
      })
    }
  }

  if (path.startsWith('/rulesets')) {
    if (world.github.refuseRulesets) {
      return ghStatus(
        403,
        'Upgrade to GitHub Pro or make this repository public to enable this feature.'
      )
    }

    const id = Number(/^\/rulesets\/(\d+)$/.exec(path)?.[1] ?? Number.NaN)
    const found = world.github.rulesets.find(ruleset => ruleset.id === id)

    if (path === '/rulesets' && method === 'GET') {
      return ok(
        world.github.rulesets.map(ruleset => ({
          id: ruleset.id,
          name: text(ruleset.body, 'name'),
          target: text(ruleset.body, 'target') || 'branch',
          source_type: 'Repository'
        }))
      )
    }

    if (method !== 'GET' && world.github.failRulesetWrites) {
      return ghStatus(422, 'Validation Failed: rule required_status_checks is invalid')
    }

    if (path === '/rulesets' && method === 'POST') {
      const created = { id: world.github.rulesets.length + 1, body }
      world.github.rulesets.push(created)

      return ok({ id: created.id })
    }

    if (found !== undefined && method === 'GET') {
      return ok({ id: found.id, ...(Predicate.isObject(found.body) ? found.body : {}) })
    }

    if (found !== undefined && method === 'PUT') {
      found.body = body

      return ok({ id: found.id })
    }
  }

  return ghStatus(404, 'Not Found')
}

/** Script for every external command a factory run invokes (`git` runs for real). */
export const factoryScript =
  (world: FakeWorld) =>
  (invocation: Invocation): Effect.Effect<ScriptResult | undefined> | ScriptResult | undefined => {
    if (invocation.command === 'vercel' && invocation.args[0] === 'api') {
      return vercelApi(world, invocation)
    }

    if (invocation.command === 'op') return onePassword(world, invocation)

    if (invocation.command === 'gh') return gitHub(world, invocation)

    return { exitCode: 127 }
  }

// ---------------------------------------------------------------------------
// HTTP providers
// ---------------------------------------------------------------------------

const cloudflare = (world: FakeWorld, method: string, path: string, body: unknown) => {
  const bucket = /\/r2\/buckets\/([^/]+)(\/cors)?$/.exec(path)

  if (bucket !== null) {
    const name = bucket[1] ?? ''

    if (bucket[2] !== undefined) {
      const existing = world.cloudflare.buckets.get(name)

      if (method === 'GET') {
        return existing?.cors === undefined ? notFound() : result({ rules: existing.cors })
      }

      world.cloudflare.buckets.set(name, { cors: field(body, 'rules') })

      return json({ success: true })
    }

    return world.cloudflare.buckets.has(name) ? result({ name }) : notFound()
  }

  if (path.endsWith('/r2/buckets') && method === 'POST') {
    world.cloudflare.buckets.set(text(body, 'name'), { cors: undefined })

    return result({ name: text(body, 'name') })
  }

  if (path.endsWith('/tokens/permission_groups')) {
    return result([
      { id: 'pg-read', name: 'Workers R2 Storage Bucket Item Read' },
      { id: 'pg-write', name: 'Workers R2 Storage Bucket Item Write' }
    ])
  }

  if (path.endsWith('/tokens/verify')) return result({ status: 'active' })

  if (path.endsWith('/tokens') && method === 'GET') {
    return json({ success: true, result: world.cloudflare.tokens, result_info: { total_pages: 1 } })
  }

  if (path.endsWith('/tokens') && method === 'POST') {
    const token = { id: nextId('cf'), name: text(body, 'name') }
    world.cloudflare.tokens.push(token)

    return result({ id: token.id, value: `secret-${token.id}` })
  }

  const token = /\/tokens\/([^/]+)$/.exec(path)?.[1]

  if (token !== undefined && method === 'DELETE') {
    const index = world.cloudflare.tokens.findIndex(candidate => candidate.id === token)

    if (index >= 0) world.cloudflare.tokens.splice(index, 1)

    return result({ id: token })
  }

  return notFound()
}

const neon = (world: FakeWorld, method: string, url: URL, body: unknown) => {
  const path = url.pathname.replace('/api/v2', '')

  if (path === '/projects' && method === 'GET') {
    const search = url.searchParams.get('search') ?? ''

    return json({
      projects: world.neon.projects
        .filter(project => project.name.includes(search))
        .map(({ id, name }) => ({ id, name }))
    })
  }

  if (path === '/projects' && method === 'POST') {
    const project = field(body, 'project')
    const branch = {
      id: nextId('br'),
      name: text(field(project, 'branch'), 'name'),
      default: true,
      protected: false
    }
    const created = { id: nextId('neon'), name: text(project, 'name'), branches: [branch] }
    world.neon.projects.push(created)

    return json({ project: { id: created.id, name: created.name }, branch }, 201)
  }

  const keys = /^\/organizations\/[^/]+\/api_keys(?:\/(\d+))?$/.exec(path)

  if (keys !== null) {
    if (method === 'GET') return json(world.neon.apiKeys)

    if (method === 'POST') {
      const key = {
        id: world.neon.apiKeys.length + 100,
        name: text(body, 'key_name'),
        project_id: text(body, 'project_id')
      }
      world.neon.apiKeys.push(key)

      return json({ id: key.id, key: `neon-key-${key.id}` })
    }

    const index = world.neon.apiKeys.findIndex(key => String(key.id) === keys[1])

    if (index >= 0) world.neon.apiKeys.splice(index, 1)

    return json({})
  }

  const projectMatch = /^\/projects\/([^/]+)(.*)$/.exec(path)
  const project = world.neon.projects.find(candidate => candidate.id === projectMatch?.[1])

  if (project === undefined) return notFound()

  const rest = projectMatch?.[2] ?? ''

  if (rest === '/branches') return json({ branches: project.branches })

  const branch = project.branches.find(candidate => rest.startsWith(`/branches/${candidate.id}`))

  if (branch !== undefined && rest.endsWith('/databases')) {
    return json({ databases: [{ name: 'neondb', owner_name: 'neondb_owner' }] })
  }

  if (branch !== undefined && method === 'DELETE') {
    project.branches.splice(project.branches.indexOf(branch), 1)

    return json({ branch })
  }

  if (branch !== undefined && method === 'PATCH') {
    const update = field(body, 'branch')
    const name = text(update, 'name')

    if (name !== '') branch.name = name
    else branch.protected = true

    return json({ branch })
  }

  if (rest === '/connection_uri') {
    const pooled = url.searchParams.get('pooled') === 'true'
    const target = project.branches.find(
      candidate => candidate.id === url.searchParams.get('branch_id')
    )

    if (target === undefined) return notFound()

    // A non-default branch's URL names it, so tests can tell which branch a URL came from.
    return json({
      uri: `postgres://${project.name}${pooled ? '-pooler' : ''}/neondb${target.default ? '' : `?branch=${target.name}`}`
    })
  }

  return notFound()
}

const resend = (world: FakeWorld, method: string, path: string, body: unknown) => {
  if (path === '/domains') {
    return json({
      data: [
        { id: 'dom_1', name: 'mail.example.test', status: 'verified' },
        { id: 'dom_2', name: 'acme.test', status: 'verified' },
        { id: 'dom_3', name: 'pending.test', status: 'pending' }
      ]
    })
  }

  if (path === '/api-keys' && method === 'GET') return json({ data: world.resend.keys })

  if (path === '/api-keys' && method === 'POST') {
    const key = { id: nextId('re'), name: text(body, 'name') }
    world.resend.created.push(body)
    world.resend.keys.push(key)

    return json({ id: key.id, token: `re_${key.id}` })
  }

  const id = /^\/api-keys\/(.+)$/.exec(path)?.[1]
  const index = world.resend.keys.findIndex(key => key.id === id)

  if (index >= 0) world.resend.keys.splice(index, 1)

  return json({})
}

const upstash = (world: FakeWorld, method: string, path: string, body: unknown) => {
  if (path === '/v2/teams') return json(world.upstash.teams)

  if (path === '/v2/team' && method === 'POST') {
    const team = { team_id: nextId('team'), team_name: text(body, 'team_name') }
    world.upstash.teams.push(team)

    return json(team)
  }

  return notFound()
}

const receiver = (world: FakeWorld, method: string, path: string, body: unknown) => {
  if (path === '/api/factory/report-tokens' && method === 'GET') {
    return json({ tokens: world.reports.tokens })
  }

  if (path === '/api/factory/report-tokens' && method === 'POST') {
    const token = { id: nextId('rt'), name: text(body, 'name'), revokedAt: null }
    world.reports.tokens.push(token)

    return json({ id: token.id, name: token.name, token: `report_token_${token.id}` })
  }

  const id = /\/report-tokens\/(.+)$/.exec(path)?.[1]
  const token = world.reports.tokens.find(candidate => candidate.id === id)

  if (token !== undefined) token.revokedAt = '2026-01-01T00:00:00Z'

  return json({})
}

export const fakeProvidersLayer = (world: FakeWorld) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        const body = Predicate.isTagged(request.body, 'Uint8Array')
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined
        const method = request.method

        if (method !== 'GET') world.mutations.push(`${url.host} ${method} ${url.pathname}`)

        const response =
          url.host === 'api.cloudflare.com'
            ? cloudflare(world, method, url.pathname, body)
            : url.host === 'console.neon.tech'
              ? neon(world, method, url, body)
              : url.host === 'api.resend.com'
                ? resend(world, method, url.pathname, body)
                : url.host === 'api.upstash.com'
                  ? upstash(world, method, url.pathname, body)
                  : url.host === 'receiver.example.test'
                    ? receiver(world, method, url.pathname, body)
                    : notFound()

        return HttpClientResponse.fromWeb(request, response)
      })
    )
  )
