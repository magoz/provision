import { randomBytes } from 'node:crypto'
import { Console, Effect, Option, Redacted, Schema, type Semaphore } from 'effect'
import { envKeyPattern } from '../shared/env-file.ts'
import { capture } from '../shared/process.ts'
import { factoryError } from './context.ts'
import { opErrorMessage } from './onepassword.ts'
import { opEnvironment, type OpAuthSource } from './op-credential.ts'

/**
 * The 1Password items a Cloudflare app's values go to (`<dev_vault>/<repo>-dev` and
 * `<prod_vault>/<repo>-prod`): one Server item per project and stage whose field titles are the
 * variable names, read by `provision env` (`provision.env`) and by Alchemy at deploy. Written with
 * `op` and the factory's own 1Password credential; item JSON (values included) goes through stdin,
 * never argv. Fields and items are never deleted.
 */

export interface ItemLocation {
  readonly vault: string
  readonly item: string
}

export const describeItem = (location: ItemLocation) =>
  `1Password item ${location.vault}/${location.item}`

/** How `op` reaches the delivery items: the factory's credential, one write at a time. */
export interface ItemWriter {
  readonly factory: string
  readonly auth: OpAuthSource
  /** `--account` of the factory's registry entry. */
  readonly account: string | undefined
  /**
   * Serializes this run's writes: an edit replaces the whole item, so concurrent steps writing
   * the same item must each read it fresh and write in turn.
   */
  readonly lock: Semaphore.Semaphore
}

/** The variables an item holds (non-empty fields titled as a variable); values are not kept. */
export interface DeliveryItem {
  readonly variables: ReadonlySet<string>
}

/** One value to write: `text` for plain values, `concealed` for secrets. */
export interface ItemValue {
  readonly key: string
  readonly value: Redacted.Redacted<string>
  readonly concealed: boolean
}

const rest = [Schema.Record(Schema.String, Schema.Unknown)] as const

/** `op` item JSON, decoded only as far as edits need; every other property is kept as is. */
const OpSection = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    label: Schema.optionalKey(Schema.String)
  }),
  rest
)

const OpField = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    type: Schema.optionalKey(Schema.String),
    label: Schema.optionalKey(Schema.String),
    value: Schema.optionalKey(Schema.String),
    section: Schema.optionalKey(OpSection)
  }),
  rest
)

type OpField = typeof OpField.Type

const OpItem = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    fields: Schema.optionalKey(Schema.Array(OpField)),
    sections: Schema.optionalKey(Schema.Array(OpSection))
  }),
  rest
)

type OpItem = typeof OpItem.Type

const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OpItem))

/** The section new fields go to, as the README describes development items. */
const sectionLabel = 'Environment'

const fieldId = () => randomBytes(16).toString('hex').slice(0, 26)

const opArgs = (writer: ItemWriter, args: ReadonlyArray<string>) =>
  writer.account === undefined ? args : [...args, '--account', writer.account]

const opOptions = (writer: ItemWriter, input?: string) => ({
  ...Option.match(opEnvironment(writer.auth), { onNone: () => ({}), onSome: env => ({ env }) }),
  ...(input === undefined ? {} : { input })
})

/** What the factory's credential needs, for failures; names vaults, never values. */
const accessHint = (writer: ItemWriter, vault: string, write: boolean) => {
  const access = write ? 'read and write' : 'read'

  switch (writer.auth.kind) {
    case 'session':
      return `sign in to 1Password (\`eval "$(op signin)"\`) with an account that has ${access} access to vault ${vault}`
    case 'environment':
      return `OP_SERVICE_ACCOUNT_TOKEN's service account needs ${access} access to vault ${vault}; unset it to use the factory's stored token`
    case 'credential':
      return `the factory's service account needs ${access} access to vault ${vault}: create one with read on the factory vault and read and write on the delivery vaults, then store its token with \`provision config op-token set --factory ${writer.factory}\``
  }
}

const opFailure = (
  writer: ItemWriter,
  action: string,
  location: ItemLocation,
  write: boolean,
  result: { readonly exitCode: number; readonly stderr: string }
) => {
  const reason = opErrorMessage(result.stderr)

  return factoryError(
    `cannot ${action} ${describeItem(location)} (op exit ${result.exitCode}${reason === undefined ? '' : `: ${reason}`}); ${accessHint(writer, location.vault, write)}`
  )
}

const notStarted = () => factoryError('1Password CLI (op) could not be started')

/** The item's JSON (values revealed; never printed), or `None` when the vault has no such item. */
const readItemJson = (writer: ItemWriter, location: ItemLocation) =>
  Effect.gen(function* () {
    const result = yield* capture(
      'op',
      opArgs(writer, [
        'item',
        'get',
        location.item,
        '--vault',
        location.vault,
        '--format',
        'json',
        '--reveal'
      ]),
      opOptions(writer)
    ).pipe(Effect.mapError(notStarted))

    if (result.exitCode === 0) return Option.some(result.stdout)

    if (opErrorMessage(result.stderr)?.includes("isn't an item") === true) {
      return Option.none<string>()
    }

    return yield* opFailure(writer, 'read', location, false, result)
  })

const parseItem = (location: ItemLocation, json: string) =>
  decodeItem(json).pipe(
    Effect.mapError(() =>
      factoryError(`1Password returned an unexpected shape for ${describeItem(location)}`)
    )
  )

/**
 * The item's variable fields by name. Two fields with one name fail, as in `provision env`: there
 * is no right one to write.
 */
const variableFields = (location: ItemLocation, item: OpItem) =>
  Effect.gen(function* () {
    const byName = new Map<string, OpField>()

    for (const field of item.fields ?? []) {
      const label = field.label ?? ''

      if (!envKeyPattern.test(label)) continue

      if (byName.has(label)) {
        return yield* factoryError(
          `${describeItem(location)} has more than one ${label} field; keep one and rerun`
        )
      }

      byName.set(label, field)
    }

    return byName
  })

/** Reads an item's variables; `None` when it does not exist yet. */
export const readDeliveryItem = (writer: ItemWriter, location: ItemLocation) =>
  Effect.gen(function* () {
    const json = yield* readItemJson(writer, location)

    if (Option.isNone(json)) return Option.none<DeliveryItem>()

    const fields = yield* variableFields(location, yield* parseItem(location, json.value))
    const variables = new Set(
      [...fields].filter(([, field]) => (field.value ?? '') !== '').map(([name]) => name)
    )

    return Option.some<DeliveryItem>({ variables })
  })

const newField = (value: ItemValue, sectionId: string): OpField => ({
  id: fieldId(),
  type: value.concealed ? 'CONCEALED' : 'STRING',
  label: value.key,
  value: Redacted.value(value.value),
  section: { id: sectionId }
})

/** The item with `values` set: existing fields keep their id and section, new ones are added. */
const mergeItem = (location: ItemLocation, item: OpItem, values: ReadonlyArray<ItemValue>) =>
  Effect.gen(function* () {
    const existing = yield* variableFields(location, item)
    const sections = item.sections ?? []
    const section =
      sections.find(candidate => candidate.label === sectionLabel) ??
      (sections.some(candidate => candidate.id === 'environment')
        ? { id: fieldId(), label: sectionLabel }
        : { id: 'environment', label: sectionLabel })
    const sectionId = section.id ?? 'environment'
    const added = values.filter(value => !existing.has(value.key))
    const fields = (item.fields ?? []).map(field => {
      const value = values.find(candidate => existing.get(candidate.key) === field)

      return value === undefined
        ? field
        : {
            ...field,
            type: value.concealed ? 'CONCEALED' : 'STRING',
            value: Redacted.value(value.value)
          }
    })

    return {
      ...item,
      sections: added.length > 0 && !sections.includes(section) ? [...sections, section] : sections,
      fields: [...fields, ...added.map(value => newField(value, sectionId))]
    } satisfies OpItem
  })

/**
 * Sets `values` in the item, creating it (a Server item) when it does not exist. Under the run's
 * lock it reads the item again first, so concurrent steps never overwrite each other's fields.
 */
export const writeDeliveryItem = (
  writer: ItemWriter,
  location: ItemLocation,
  values: ReadonlyArray<ItemValue>
) =>
  writer.lock.withPermits(1)(
    Effect.gen(function* () {
      const json = yield* readItemJson(writer, location)

      if (Option.isNone(json)) {
        const sectionId = 'environment'
        const template = {
          title: location.item,
          category: 'SERVER',
          sections: [{ id: sectionId, label: sectionLabel }],
          fields: values.map(value => newField(value, sectionId))
        }
        const created = yield* capture(
          'op',
          opArgs(writer, ['item', 'create', '--vault', location.vault, '-']),
          opOptions(writer, JSON.stringify(template))
        ).pipe(Effect.mapError(notStarted))

        if (created.exitCode !== 0) {
          return yield* opFailure(writer, 'create', location, true, created)
        }

        yield* Console.log(`  created ${describeItem(location)}`)

        return
      }

      const item = yield* parseItem(location, json.value)
      const merged = yield* mergeItem(location, item, values)
      const edited = yield* capture(
        'op',
        opArgs(writer, ['item', 'edit', item.id, '--vault', location.vault]),
        opOptions(writer, JSON.stringify(merged))
      ).pipe(Effect.mapError(notStarted))

      if (edited.exitCode !== 0) return yield* opFailure(writer, 'write', location, true, edited)
    })
  )
