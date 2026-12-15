import { Console, Effect, Option, Redacted, Result } from 'effect'
import { Argument, Command, Flag, Prompt } from 'effect/cli'
import { DevAccountName } from '../shared/repo-config.ts'
import {
  DevAccount,
  namedDevAccounts,
  devAuthStatus,
  removeDevToken,
  storeDevToken,
  type DevAuthStatus
} from '../shared/dev-token.ts'
import { humanOnly, type HumanOnlyReason } from './approval.ts'
import { report } from '../shared/output.ts'
import {
  credentialWarnings,
  decodeCredentials,
  describeSections,
  parseItemFields,
  readItemFields,
  readItemJson
} from './onepassword.ts'
import { ensureFactoryItem, missingTemplateFields, onboardFactory } from './onboarding.ts'
import { readHiddenLine } from './passphrase.ts'
import {
  describeOpAuth,
  opAuthKind,
  opCredentialFile,
  parseServiceAccountToken,
  removeServiceAccountToken,
  resolveOpAuth,
  storeServiceAccountToken,
  type OpAuthSource
} from './op-credential.ts'
import {
  readRegistry,
  RegistryError,
  validateFactoryName,
  writeRegistry,
  type FactoryEntry
} from './registry.ts'

const setExitCode = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code
  })

const handled = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch(error =>
      Console.error(`provision config: ${error.message}`).pipe(Effect.andThen(setExitCode(2)))
    )
  )

/** `handled`, for commands that read factory items: only a human can approve them. */
const approved = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  humanOnly(handled(effect))

const jsonFlag = Flag.Boolean('json').pipe(
  Flag.withDescription('machine-readable output'),
  Flag.withDefault(false)
)

/** Uses the flag value, or prompts when interactive; agents must pass every flag. */
const valueOrPrompt = (value: Option.Option<string>, message: string, fallback?: string) =>
  Option.isSome(value)
    ? Effect.succeed(value.value)
    : process.stdin.isTTY === true && process.stdout.isTTY === true
      ? Prompt.run(
          Prompt.String(fallback === undefined ? { message } : { message, default: fallback })
        ).pipe(Effect.mapError(() => new RegistryError({ message: 'cancelled' })))
      : fallback === undefined
        ? Effect.fail(new RegistryError({ message: `${message}: pass it as a flag` }))
        : Effect.succeed(fallback)

const requiredSections = new Set(['github', 'vercel'])

type Section = ReturnType<typeof describeSections>[number]

/**
 * A complete section's empty optional fields (`resend.sending_domain`, the `cloudflare-infra`
 * step's `deploy.infra_cloudflare_api_token`), which only some runs need.
 */
const optionalNote = (section: Section) =>
  section.status !== 'complete' || section.missingOptional.length === 0
    ? ''
    : ` (optional, empty: ${section.missingOptional.join(', ')})`

/** One line per section: status plus the fields still to fill. */
const sectionTable = (sections: ReadonlyArray<Section>) =>
  sections
    .map(section => {
      const status =
        section.status === 'complete'
          ? `✓ complete${optionalNote(section)}`
          : section.status === 'partial'
            ? `partial: also fill ${section.missing.join(', ')}`
            : `empty: ${section.missing.join(', ')}${requiredSections.has(section.section) ? ' (required)' : ''}`

      return `  ${section.section.padEnd(16)} ${status}`
    })
    .join('\n')

/** Whether `op` already has a service-account credential for this factory. */
const hasServiceAccount = (factory: string) =>
  Effect.map(opAuthKind(factory), kind => kind !== 'session')

const listFactories = (json: boolean) =>
  Effect.gen(function* () {
    const registry = yield* readRegistry

    if (json) return yield* Console.log(JSON.stringify(registry, null, 2))

    const entries = Object.entries(registry.factories)

    if (entries.length === 0) {
      return yield* Console.log('no factories registered; run: provision config add')
    }

    yield* Console.log(
      entries
        .map(
          ([name, entry]) =>
            `${name}  vault=${entry.vault} item=${entry.item}${entry.account === undefined ? '' : ` account=${entry.account}`}`
        )
        .join('\n')
    )
  })

/** Reads the factory item and summarizes it without revealing any value. */
const inspectFactory = (entry: FactoryEntry, auth: OpAuthSource) =>
  Effect.gen(function* () {
    const fields = yield* readItemFields(entry, auth)
    const credentials = yield* decodeCredentials(fields)

    return {
      githubOwner: credentials.githubOwner,
      vercelTeamId: credentials.vercel.teamId,
      sections: describeSections(fields),
      /** Values that fail only where they are used (names the field, never the value). */
      warnings: credentialWarnings(credentials)
    }
  })

const add = Command.make(
  'add',
  {
    name: Flag.String('name').pipe(Flag.withDescription('factory name, e.g. acme'), Flag.optional),
    vault: Flag.String('vault').pipe(Flag.withDescription('1Password vault'), Flag.optional),
    item: Flag.String('item').pipe(
      Flag.withDescription('1Password item (default: provision)'),
      Flag.optional
    ),
    account: Flag.String('account').pipe(
      Flag.withDescription('1Password account (default: the CLI default)'),
      Flag.optional
    ),
    yes: Flag.Boolean('yes').pipe(
      Flag.withDescription('create a missing vault or item without asking'),
      Flag.withDefault(false)
    )
  },
  options =>
    approved(
      Effect.gen(function* () {
        const name = yield* valueOrPrompt(options.name, 'Factory name').pipe(
          Effect.flatMap(validateFactoryName)
        )
        const vault = yield* valueOrPrompt(options.vault, '1Password vault', `provision-${name}`)
        const item = yield* valueOrPrompt(options.item, '1Password item', 'provision')

        const location: FactoryEntry = Option.match(options.account, {
          onNone: () => ({ vault, item }),
          onSome: account => ({ vault, item, account })
        })

        // First run: create the vault, item, and read-only service account with the operator's
        // own sign-in. Reruns reuse the stored token and only need the passphrase.
        if (!(yield* hasServiceAccount(name))) {
          yield* onboardFactory(name, vault, item, { assumeYes: options.yes })
        }

        const auth = yield* resolveOpAuth(name)
        const first = yield* Effect.result(readItemJson(location, auth))

        if (Result.isFailure(first) && first.failure.notFound !== true) {
          return yield* first.failure
        }

        const problem = Result.isFailure(first)
          ? `Item ${item} does not exist in ${vault} yet; signing in to 1Password to create it.`
          : missingTemplateFields(first.success).length > 0
            ? `Item ${item} is missing ${missingTemplateFields(first.success).length} field(s); signing in to 1Password to add them.`
            : undefined

        // A missing or hand-made item: create it, or add the missing fields (empty), with the
        // operator's sign-in. Existing values are never touched.
        if (problem !== undefined) {
          yield* Console.log(problem)
          yield* ensureFactoryItem(vault, item, { assumeYes: options.yes })
        }

        const json =
          problem === undefined && Result.isSuccess(first)
            ? first.success
            : yield* readItemJson(location, auth)

        const fields = yield* parseItemFields(json)
        const sections = describeSections(fields)
        const credentials = yield* Effect.result(decodeCredentials(fields))

        const incomplete = sections.some(
          section =>
            section.status === 'partial' ||
            (section.status === 'absent' && requiredSections.has(section.section))
        )

        // Every section is filled but a value is invalid: say which, not "fill in the item".
        if (Result.isFailure(credentials) && !incomplete) {
          yield* Console.log(sectionTable(sections))

          return yield* new RegistryError({
            message: `${credentials.failure.message} (item ${item} in vault ${vault})`
          })
        }

        if (Result.isFailure(credentials)) {
          yield* Console.log(
            [
              '',
              `Next: fill in item ${item} in vault ${vault} (1Password app or web).`,
              'github and vercel are required; fill the other sections for the providers this factory uses (deploy: Cloudflare apps; deploy.infra_cloudflare_api_token: their cloudflare-infra step).',
              '',
              sectionTable(sections),
              '',
              `Then run: provision config add --name ${name}${vault === `provision-${name}` ? '' : ` --vault ${vault}`}`
            ].join('\n')
          )

          return yield* setExitCode(1)
        }

        const registry = yield* readRegistry
        const entry: FactoryEntry = { ...location, githubOwner: credentials.success.githubOwner }
        yield* writeRegistry({ factories: { ...registry.factories, [name]: entry } })

        yield* Console.log(sectionTable(sections))

        for (const warning of credentialWarnings(credentials.success)) {
          yield* Console.log(`warning: ${warning}`)
        }

        yield* report(false, {
          status: name in registry.factories ? 'updated' : 'added',
          factory: name,
          auth: describeAuth(auth),
          github_owner: credentials.success.githubOwner,
          vercel_team: credentials.success.vercel.teamId
        })
      })
    )
).pipe(
  Command.withDescription(
    'Set up a factory: create its vault, item, and read-only service account if needed, then register it.'
  )
)

const list = Command.make('list', { json: jsonFlag }, ({ json }) =>
  handled(listFactories(json))
).pipe(Command.withDescription('List registered factories.'))

const remove = Command.make(
  'remove',
  { name: Argument.String('name').pipe(Argument.withDescription('factory name')) },
  ({ name }) =>
    handled(
      Effect.gen(function* () {
        const registry = yield* readRegistry

        if (!(name in registry.factories)) {
          return yield* new RegistryError({ message: `no factory named ${name}` })
        }

        const { [name]: _removed, ...rest } = registry.factories
        yield* writeRegistry({ factories: rest })
        yield* Console.log(`removed factory ${name}`)
      })
    )
).pipe(Command.withDescription('Unregister a factory (the 1Password item is untouched).'))

const verify = Command.make(
  'verify',
  {
    name: Argument.String('name').pipe(
      Argument.withDescription('factory name (default: all)'),
      Argument.optional
    ),
    json: jsonFlag
  },
  ({ json, name }) =>
    approved(
      Effect.gen(function* () {
        const registry = yield* readRegistry

        const selected = Object.entries(registry.factories).filter(([candidate]) =>
          Option.match(name, { onNone: () => true, onSome: wanted => wanted === candidate })
        )

        if (selected.length === 0) {
          return yield* new RegistryError({ message: 'no matching factory registered' })
        }

        const results = yield* Effect.forEach(selected, ([factory, entry]) =>
          Effect.gen(function* () {
            const auth = yield* resolveOpAuth(factory)
            const inspected = yield* inspectFactory(entry, auth)

            return { auth: describeAuth(auth), ...inspected }
          }).pipe(
            Effect.map(inspected => ({ factory, ok: true as const, ...inspected })),
            Effect.catch(error =>
              Effect.succeed({ factory, ok: false as const, error: error.message })
            )
          )
        )

        if (json) yield* Console.log(JSON.stringify(results, null, 2))
        else {
          for (const result of results) {
            yield* Console.log(
              result.ok
                ? `${result.factory}: ok (github ${result.githubOwner}, vercel ${result.vercelTeamId}, auth ${result.auth})\n` +
                    result.sections
                      .map(
                        section =>
                          `  ${section.section.padEnd(16)} ${section.status}${section.missing.length > 0 && section.status === 'partial' ? ` (missing ${section.missing.join(', ')})` : ''}${optionalNote(section)}`
                      )
                      .join('\n') +
                    result.warnings.map(warning => `\n  warning: ${warning}`).join('')
                : `${result.factory}: ${result.error}`
            )
          }
        }

        if (results.some(result => !result.ok || result.warnings.length > 0)) yield* setExitCode(1)
      })
    )
).pipe(Command.withDescription("Read each factory's 1Password item and report its sections."))

const describeAuth = (auth: OpAuthSource) =>
  auth.kind === 'environment'
    ? 'service account (OP_SERVICE_ACCOUNT_TOKEN)'
    : auth.kind === 'credential'
      ? `passphrase-protected service account (${auth.file})`
      : 'op session or desktop app'

const readStdin = Effect.promise(async () => {
  const chunks: Array<Uint8Array> = []

  for await (const chunk of process.stdin) {
    if (chunk instanceof Uint8Array) chunks.push(chunk)
    else if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
  }

  return Buffer.concat(chunks).toString('utf8')
})

const factoryFlag = Flag.String('factory').pipe(
  Flag.withDescription('factory the token belongs to (it may be registered afterwards)')
)

const opTokenSet = Command.make('set', { factory: factoryFlag }, ({ factory }) =>
  approved(
    Effect.gen(function* () {
      const name = yield* validateFactoryName(factory)
      const raw =
        process.stdin.isTTY === true
          ? Redacted.value(yield* readHiddenLine('1Password service-account token: '))
          : yield* readStdin
      const token = yield* parseServiceAccountToken(raw)
      const file = yield* storeServiceAccountToken(name, token)

      yield* Console.log(`stored the ${name} service-account token encrypted at ${file}`)
    })
  )
).pipe(
  Command.withDescription(
    'Store a factory service-account token (stdin or hidden prompt), sealed with the provision passphrase and systemd-creds.'
  )
)

const opTokenStatus = Command.make('status', {}, () =>
  handled(
    Effect.gen(function* () {
      const registry = yield* readRegistry
      const names = Object.keys(registry.factories)

      if (names.length === 0) return yield* Console.log('no factories registered')

      for (const name of names) {
        yield* Console.log(`${name}: ${yield* describeOpAuth(name)}`)
      }
    })
  )
).pipe(Command.withDescription('Show how provision authenticates 1Password for each factory.'))

const opTokenRemove = Command.make('remove', { factory: factoryFlag }, ({ factory }) =>
  handled(
    Effect.gen(function* () {
      const name = yield* validateFactoryName(factory)
      const file = yield* opCredentialFile(name)
      const removed = yield* removeServiceAccountToken(name)
      yield* Console.log(removed ? `removed ${file}` : `no stored token at ${file}`)
    })
  )
).pipe(
  Command.withDescription(
    'Delete the stored token (revoke it in 1Password: Developer > Service accounts).'
  )
)

/**
 * The machine-wide development token has no passphrase (`provision env` reads it unattended), so the
 * approval for changing it is who runs the command: an agent must never hold the token, and
 * removing it breaks every checkout's pull. `status` reveals nothing and stays open to agents.
 */
const devTokenOwner: HumanOnlyReason = {
  reason: agent =>
    `this command changes the machine-wide 1Password development token, which only a human handles; ${agent} cannot run it`,
  hint: 'ask the human to run the next command in their own terminal; never ask for the token or handle its value'
}

const accountFlag = Flag.String('account').pipe(
  Flag.withDescription('local development account name for automatic vault selection'),
  Flag.withSchema(DevAccountName),
  Flag.optional,
  Flag.map(Option.getOrUndefined)
)

const devTokenSet = Command.make('set', { account: accountFlag }, ({ account }) =>
  humanOnly(
    handled(
      Effect.gen(function* () {
        const raw =
          process.stdin.isTTY === true
            ? Redacted.value(yield* readHiddenLine('1Password development service-account token: '))
            : yield* readStdin
        const token = yield* parseServiceAccountToken(raw)
        const stored = yield* storeDevToken(token).pipe(Effect.provideService(DevAccount, account))

        yield* Console.log(
          stored.kind === 'encrypted'
            ? `stored the development token encrypted with systemd-creds at ${stored.file}`
            : `stored the development token at ${stored.file} (mode 0600; systemd-creds is not installed)`
        )
      })
    ),
    devTokenOwner
  )
).pipe(
  Command.withDescription(
    'Store the machine-wide read-only development token (stdin or hidden prompt, never argv), without the provision passphrase.'
  )
)

const describeDevAuthStatus = (status: DevAuthStatus, account: string | undefined) => {
  switch (status.auth) {
    case 'environment':
      return 'service account (OP_SERVICE_ACCOUNT_TOKEN)'
    case 'stored':
      return status.storage === 'encrypted'
        ? `stored token, systemd-creds encrypted (${status.file})`
        : `stored token, plain file (${status.file})`
    case 'desktop':
      return `1Password desktop app (account ${status.account})`
    case 'none':
      return `none: development values are not pulled; run provision config dev-token set${account ? ` --account ${account}` : ''}`
  }
}

const devTokenStatus = Command.make(
  'status',
  { json: jsonFlag, account: accountFlag },
  ({ json, account }) =>
    handled(
      Effect.gen(function* () {
        if (!json && account === undefined) {
          const names = yield* namedDevAccounts
          if (names.length)
            return yield* Console.log(
              `development values: automatic vault selection (${names.join(', ')}); unnamed credentials ignored; inspect with --account <name>`
            )
        }
        const status = yield* devAuthStatus.pipe(Effect.provideService(DevAccount, account))

        if (json) return yield* Console.log(JSON.stringify(status, null, 2))

        yield* Console.log(`development values: ${describeDevAuthStatus(status, account)}`)
      })
    )
).pipe(
  Command.withDescription(
    'Inspect one development credential without reading it (default: unnamed slot).'
  )
)

const devTokenRemove = Command.make('remove', { account: accountFlag }, ({ account }) =>
  humanOnly(
    handled(
      Effect.gen(function* () {
        const removed = yield* removeDevToken.pipe(Effect.provideService(DevAccount, account))

        yield* Console.log(
          removed.length > 0 ? `removed ${removed.join(', ')}` : 'no stored development token'
        )
      })
    ),
    devTokenOwner
  )
).pipe(
  Command.withDescription(
    'Delete the stored development token (revoke it in 1Password: Developer > Service accounts).'
  )
)

const devToken = Command.make('dev-token').pipe(
  Command.withDescription(
    'Manage read-only 1Password tokens for provision.env, optionally by account.'
  ),
  Command.withSubcommands([devTokenSet, devTokenStatus, devTokenRemove])
)

const opToken = Command.make('op-token').pipe(
  Command.withDescription("Manage each factory's 1Password service-account token."),
  Command.withSubcommands([opTokenSet, opTokenStatus, opTokenRemove])
)

export const configCommand = Command.make('config', { json: jsonFlag }, ({ json }) =>
  handled(listFactories(json))
).pipe(
  Command.withDescription('Manage factories: which 1Password item holds each factory account set.'),
  Command.withSubcommands([add, list, remove, verify, opToken, devToken])
)
