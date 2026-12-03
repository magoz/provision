import { randomBytes } from 'node:crypto'
import { Console, Data, Effect, Option, Redacted, Schema, type Semaphore } from 'effect'
import { envKeyPattern } from '../shared/env-file.ts'
import { capture } from '../shared/process.ts'
import { factoryError } from './context.ts'
import { opErrorMessage, revealedReadDiagnosis } from './onepassword.ts'
import { opEnvironment, type OpAuthSource } from './op-credential.ts'

/**
 * The 1Password items a Cloudflare app's values go to (`<dev_vault>/<repo>-dev` and
 * `<prod_vault>/<repo>-prod`): one Server item per project and stage whose field titles are the
 * variable names, read by `provision env` (`provision.env`) and by Alchemy at deploy. Written with
 * `op` and the factory's own 1Password credential. Fields and items are never deleted.
 *
 * Item JSON (values included) goes through stdin, never argv, as `op` documents: `op item edit
 * <item>` reads an edited `op item get --format json` result piped to it ("You can also edit an
 * item using piped input: cat updatedLogin.json | op item edit oldLogin"), and `op item create -`
 * reads an item template from stdin ("op item template get Login | op item create --vault
 * personal -"). No temporary file is needed.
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

/** The field types `provision env` reads as values: text and concealed. */
const usableTypes = new Set(['STRING', 'CONCEALED'])

/** What an item holds, by variable name; values are not kept. */
export interface DeliveryItem {
  /** Non-empty text or concealed fields titled as a variable. */
  readonly variables: ReadonlySet<string>
  /**
   * Variables whose field no step may write: one of a type `provision env` does not read, or
   * several fields with that name. Each says why (names and types only).
   */
  readonly blocked: ReadonlyMap<string, string>
  /** Variables whose field is text: a value that must be concealed never goes into one. */
  readonly textFields: ReadonlySet<string>
}

/**
 * `op` reported a write as done (exit 0) but reading the item back failed, or did not show the
 * values: the item may hold the new values or the old ones. Unlike a refused write, what depends
 * on it (a new provider key) must be kept for the operator to reconcile, never revoked.
 */
export class UncertainWriteError extends Data.TaggedError('UncertainWriteError')<{
  readonly message: string
}> {}

/** One value to write: `text` for plain values, `concealed` for secrets. */
export interface ItemValue {
  readonly key: string
  readonly value: Redacted.Redacted<string>
  readonly concealed: boolean
}

const rest = [Schema.Record(Schema.String, Schema.Unknown)] as const

/**
 * `op` item JSON, decoded only as far as edits need; every other property (files, URLs, tags,
 * built-in fields and their `purpose`, anything newer) is kept as is.
 */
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
    purpose: Schema.optionalKey(Schema.String),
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

/**
 * A failed read. It revealed values, so `op`'s output is never repeated: only a fixed diagnosis
 * of what it said (a vault the credential cannot see) and what the credential needs.
 */
const readFailure = (
  writer: ItemWriter,
  location: ItemLocation,
  result: { readonly exitCode: number; readonly stderr: string }
) =>
  factoryError(
    `cannot read ${describeItem(location)} (op exit ${result.exitCode}${revealedReadDiagnosis(opErrorMessage(result.stderr))}; op's output is not shown because a revealed read may echo values); ${accessHint(writer, location.vault, false)}`
  )

/**
 * A failed create or edit: stdin held the values, so `op`'s own output is never repeated; only the
 * operation, the exit status, and what to check.
 */
const writeFailure = (
  writer: ItemWriter,
  action: 'create' | 'write',
  location: ItemLocation,
  exitCode: number
) =>
  factoryError(
    `cannot ${action} ${describeItem(location)} (op exit ${exitCode}; op's output is not shown because it may echo values); ${accessHint(writer, location.vault, true)}`
  )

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

    return yield* readFailure(writer, location, result)
  })

const parseItem = (location: ItemLocation, json: string) =>
  decodeItem(json).pipe(
    Effect.mapError(() =>
      factoryError(`1Password returned an unexpected shape for ${describeItem(location)}`)
    )
  )

/**
 * The item's variable fields by name, each with every field of that title. Built-in fields (those
 * with a `purpose`: username, password, notes) are not variables.
 */
const variableFields = (item: OpItem) => {
  const byName = new Map<string, Array<OpField>>()

  for (const field of item.fields ?? []) {
    const label = field.label ?? ''

    if (field.purpose !== undefined || !envKeyPattern.test(label)) continue

    byName.set(label, [...(byName.get(label) ?? []), field])
  }

  return byName
}

/** Why no step may write `name`'s field, if so (names and types only, never values). */
const blockReason = (name: string, fields: ReadonlyArray<OpField>) => {
  const [field, ...others] = fields

  if (others.length > 0) return `has ${fields.length} fields named ${name}; keep one by hand`

  const type = field?.type ?? 'unknown'

  return usableTypes.has(type)
    ? undefined
    : `field ${name} has type ${type}, which provision env does not read; change it to text or concealed by hand (provision never retypes a field)`
}

const describeVariables = (item: OpItem): DeliveryItem => {
  const variables = new Set<string>()
  const blocked = new Map<string, string>()
  const textFields = new Set<string>()

  for (const [name, fields] of variableFields(item)) {
    const reason = blockReason(name, fields)

    if (reason !== undefined) blocked.set(name, reason)
    else {
      if (fields[0]?.type === 'STRING') textFields.add(name)
      if ((fields[0]?.value ?? '') !== '') variables.add(name)
    }
  }

  return { variables, blocked, textFields }
}

/** Why a value that must be concealed is never written into the text field `name`. */
export const textFieldReason = (name: string) =>
  `field ${name} is text, but its value is a secret; change the field to concealed by hand (provision never writes a secret into a text field, nor retypes one)`

/** Reads an item's variables; `None` when it does not exist yet. */
export const readDeliveryItem = (writer: ItemWriter, location: ItemLocation) =>
  Effect.gen(function* () {
    const json = yield* readItemJson(writer, location)

    if (Option.isNone(json)) return Option.none<DeliveryItem>()

    return Option.some(describeVariables(yield* parseItem(location, json.value)))
  })

const fieldType = (value: ItemValue) => (value.concealed ? 'CONCEALED' : 'STRING')

const newField = (value: ItemValue, sectionId: string): OpField => ({
  id: fieldId(),
  type: fieldType(value),
  label: value.key,
  value: Redacted.value(value.value),
  section: { id: sectionId }
})

/**
 * The item with `values` set: existing fields keep their id, section, and everything else, new ones
 * are added, every other property of the item is kept. A value whose field is blocked (another
 * type, or several fields of that name) is refused, never retyped.
 */
const mergeItem = (location: ItemLocation, item: OpItem, values: ReadonlyArray<ItemValue>) =>
  Effect.gen(function* () {
    const existing = variableFields(item)

    for (const value of values) {
      const reason = blockReason(value.key, existing.get(value.key) ?? [])

      if (existing.has(value.key) && reason !== undefined) {
        return yield* factoryError(`${describeItem(location)} ${reason}`)
      }

      if (value.concealed && existing.get(value.key)?.[0]?.type === 'STRING') {
        return yield* factoryError(`${describeItem(location)}: ${textFieldReason(value.key)}`)
      }
    }

    const sections = item.sections ?? []
    const section =
      sections.find(candidate => candidate.label === sectionLabel) ??
      (sections.some(candidate => candidate.id === 'environment')
        ? { id: fieldId(), label: sectionLabel }
        : { id: 'environment', label: sectionLabel })
    const sectionId = section.id ?? 'environment'
    const added = values.filter(value => !existing.has(value.key))
    const fields = (item.fields ?? []).map(field => {
      const value = values.find(candidate => existing.get(candidate.key)?.[0] === field)

      return value === undefined ? field : { ...field, value: Redacted.value(value.value) }
    })

    return {
      ...item,
      sections: added.length > 0 && !sections.includes(section) ? [...sections, section] : sections,
      fields: [...fields, ...added.map(value => newField(value, sectionId))]
    } satisfies OpItem
  })

/**
 * Reads the item back and checks every written field holds its value, with the type it must have
 * (concealed for secrets; compared in memory, never printed). `op` reported the write as done, so
 * a failed read or a mismatch is an {@link UncertainWriteError}: the item may hold either value.
 */
const verifyWritten = (
  writer: ItemWriter,
  location: ItemLocation,
  values: ReadonlyArray<ItemValue>
) =>
  Effect.gen(function* () {
    const uncertain = (what: string) =>
      new UncertainWriteError({
        message: `op reported writing ${values.map(value => value.key).join(', ')} to ${describeItem(location)}, but ${what}; it may hold the new values or the old ones: check the item in 1Password`
      })
    const json = yield* readItemJson(writer, location).pipe(
      Effect.mapError(() => uncertain('reading it back failed'))
    )
    const item = Option.isNone(json)
      ? Option.none<OpItem>()
      : Option.some(
          yield* parseItem(location, json.value).pipe(
            Effect.mapError(() => uncertain('it read back in an unexpected shape'))
          )
        )
    const fields = Option.match(item, {
      onNone: () => new Map<string, Array<OpField>>(),
      onSome: variableFields
    })
    const lost = values.filter(value => {
      const [field, ...others] = fields.get(value.key) ?? []

      return (
        field === undefined ||
        others.length > 0 ||
        field.value !== Redacted.value(value.value) ||
        (value.concealed ? field.type !== 'CONCEALED' : !usableTypes.has(field.type ?? ''))
      )
    })

    if (lost.length > 0) {
      return yield* uncertain(
        `reading it back does not show ${lost.map(value => value.key).join(', ')} as written`
      )
    }
  })

/**
 * Sets `values` in the item, creating it (a Server item) when it does not exist, then verifies
 * them. Under the run's lock it reads the item again first, so concurrent steps never overwrite
 * each other's fields.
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
          return yield* writeFailure(writer, 'create', location, created.exitCode)
        }

        yield* Console.log(`  created ${describeItem(location)}`)
      } else {
        const item = yield* parseItem(location, json.value)
        const merged = yield* mergeItem(location, item, values)
        const edited = yield* capture(
          'op',
          opArgs(writer, ['item', 'edit', item.id, '--vault', location.vault]),
          opOptions(writer, JSON.stringify(merged))
        ).pipe(Effect.mapError(notStarted))

        if (edited.exitCode !== 0) {
          return yield* writeFailure(writer, 'write', location, edited.exitCode)
        }
      }

      yield* verifyWritten(writer, location, values)
    })
  )
