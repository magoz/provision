import { randomBytes } from 'node:crypto'
import {
  Console,
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Redacted,
  Result,
  Schema,
  type Semaphore
} from 'effect'
import { envKeyPattern } from '../shared/env-file.ts'
import { capture } from '../shared/process.ts'
import { factoryError } from './context.ts'
import { classifyOpError, describeOpError } from './onepassword.ts'
import { opEnvironment, type OpAuthSource } from './op-credential.ts'

/**
 * The 1Password items a Cloudflare app's values go to (`<dev_vault>/<repo>-dev` and
 * `<prod_vault>/<repo>-prod`): one Server item per project and stage whose field titles are the
 * variable names, read by `provision env` (`provision.env`) and by Alchemy at deploy. Written with
 * `op` and the factory's own 1Password credential. Fields and items are never deleted.
 *
 * Item JSON (values included) never goes into argv: it is written to a private temporary file
 * (a fresh `mkdtemp` directory, the file mode `0600`) passed as `--template <path>` to both
 * `op item edit` and `op item create`, and removed whatever happens (see {@link withTemplate}).
 *
 * Not stdin: live finding with op 2.39, `op item edit <id> --vault V` ignores JSON on stdin when
 * stdin is a Node child-process pipe (a Unix socketpair, not a FIFO). It exits 0 and changes
 * nothing; the read-back caught it as an uncertain write. `--template /dev/stdin` works on macOS,
 * but on Linux `/dev/stdin` is `/proc/self/fd/0`, which cannot be opened for a socket.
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

const opOptions = (writer: ItemWriter) =>
  Option.match(opEnvironment(writer.auth), { onNone: () => ({}), onSome: env => ({ env }) })

/**
 * Runs `use` with `json` in a private temporary file: a fresh directory under the OS temporary
 * directory (`mkdtemp`, mode `0700`), the file created exclusively with mode `0600`. The directory
 * and file are removed when `use` ends, whatever happens (success, failure, interruption). A
 * removal that fails never changes the outcome (a write that succeeded stays a success): it prints
 * a `manual:` line naming the directory to remove, since it may still hold the item's values. A
 * failure before `op` runs is a refusal: nothing was written.
 */
const withTemplate = <A, E, R>(json: string, use: (file: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const prepare = Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          fs.makeTempDirectory({ prefix: 'provision-op-' }),
          created =>
            fs
              .remove(created, { recursive: true })
              .pipe(
                Effect.catch(() =>
                  Console.log(
                    `  manual: provision could not remove its temporary directory ${created}, which may still hold the item's values; remove it: rm -r '${created}'`
                  )
                )
              )
        )
        const file = path.join(directory, 'item.json')

        yield* fs.writeFileString(file, json, { flag: 'wx', mode: 0o600 })

        return file
      }).pipe(
        Effect.mapError(() =>
          factoryError('cannot write the private temporary file op reads the item from')
        )
      )

      return yield* use(yield* prepare)
    })
  )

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
 * A failed revealed read: the exit status, fixed text for a recognised `op` error (never `op`'s own
 * output; see `classifyOpError`), and what the credential needs.
 */
const readFailure = (
  writer: ItemWriter,
  location: ItemLocation,
  result: { readonly exitCode: number; readonly stderr: string }
) =>
  factoryError(
    `cannot read ${describeItem(location)} (op exit ${result.exitCode}; ${describeOpError(classifyOpError(result.stderr))}); ${accessHint(writer, location.vault, false)}`
  )

/** Who writes the items, for a refusal: the factory's service account, or the signed-in account. */
const writerName = (writer: ItemWriter) =>
  writer.auth.kind === 'session'
    ? 'the signed-in 1Password account'
    : "the factory's service account"

/**
 * A refused create or edit (the item holds none of the new values). A permission refusal
 * (`(101) You do not have permission`) says the credential cannot write to the vault; any other
 * failure gives the exit status and fixed text for a recognised `op` error, never `op`'s own
 * output. Then what the credential needs.
 */
const writeFailure = (
  writer: ItemWriter,
  action: 'create' | 'write',
  location: ItemLocation,
  failure: { readonly summary: string; readonly stderr: string }
) => {
  const kind = classifyOpError(failure.stderr)

  return factoryError(
    kind === 'permission-denied'
      ? `cannot ${action} ${describeItem(location)}: ${writerName(writer)} cannot write to vault ${location.vault} (op: permission denied); ${accessHint(writer, location.vault, true)}`
      : `cannot ${action} ${describeItem(location)} (op ${failure.summary}; ${describeOpError(kind)}; the item holds none of the new values); ${accessHint(writer, location.vault, true)}`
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

    if (classifyOpError(result.stderr) === 'item-not-found') return Option.none<string>()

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

    // Every new field references a section present in the item JSON this write passes to op (the
    // `--template` file): the item's `Environment` section (found by label, with its id), or one
    // added here. op 2.39 silently drops a field
    // whose `section.id` the item lacks and still exits 0; the read-back after every write
    // (`verifyWritten`) is what would catch that, as an uncertain write.
    const sections = item.sections ?? []
    const section =
      sections.find(candidate => candidate.label === sectionLabel && candidate.id !== undefined) ??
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

/** Whether the item's fields hold `value` exactly, once, with the type it must have. */
const holds = (fields: ReadonlyMap<string, ReadonlyArray<OpField>>, value: ItemValue) => {
  const [field, ...others] = fields.get(value.key) ?? []

  return (
    field !== undefined &&
    others.length === 0 &&
    field.value === Redacted.value(value.value) &&
    (value.concealed ? field.type === 'CONCEALED' : usableTypes.has(field.type ?? ''))
  )
}

/** Every string anywhere in a JSON value (field values of any type, duplicates, anything else). */
const stringsIn = (value: unknown): ReadonlyArray<string> =>
  Predicate.isString(value)
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(stringsIn)
      : Predicate.isObject(value)
        ? Object.values(value).flatMap(stringsIn)
        : []

const ItemJson = Schema.fromJsonString(Schema.Unknown)

/**
 * Reads the item back (never printed): its JSON, or `None` when it does not exist; a failure when
 * it cannot be read, as the message to show.
 */
const readBackJson = (writer: ItemWriter, location: ItemLocation) =>
  readItemJson(writer, location).pipe(
    Effect.mapError(error => error.message),
    Effect.result
  )

const keysOf = (values: ReadonlyArray<ItemValue>) => values.map(value => value.key).join(', ')

const uncertain = (location: ItemLocation, values: ReadonlyArray<ItemValue>, what: string) =>
  new UncertainWriteError({
    message: `${what}, so ${describeItem(location)} may hold the new ${keysOf(values)} or the old ones: check it in 1Password`
  })

/**
 * Verified delivery, after `op` reported the write as done: every value must be in its field,
 * once, with the type it must have (concealed for secrets; compared in memory, never printed). A
 * failed read or a mismatch is an {@link UncertainWriteError}: the item may hold either value.
 */
const verifyWritten = (
  writer: ItemWriter,
  location: ItemLocation,
  values: ReadonlyArray<ItemValue>
) =>
  Effect.gen(function* () {
    const read = yield* readBackJson(writer, location)

    if (Result.isFailure(read)) {
      return yield* uncertain(
        location,
        values,
        `op reported writing ${keysOf(values)}, but reading it back failed (${read.failure})`
      )
    }

    const fields = Option.isNone(read.success)
      ? new Map<string, ReadonlyArray<OpField>>()
      : variableFields(
          yield* parseItem(location, read.success.value).pipe(
            Effect.mapError(() =>
              uncertain(
                location,
                values,
                `op reported writing ${keysOf(values)}, but the item read back in an unexpected shape`
              )
            )
          )
        )
    const lost = values.filter(value => !holds(fields, value))

    if (lost.length > 0) {
      return yield* uncertain(
        location,
        values,
        `op reported writing ${keysOf(values)}, but reading it back does not show ${keysOf(lost)} as written`
      )
    }
  })

/**
 * After `op` failed (a non-zero exit, or a run whose outcome could not be read: a timeout, a lost
 * response, a stream failure): `op` may still have committed. The item is read back, and a new
 * value present ANYWHERE in it (any field, any type, a duplicate, any other property) is enough to
 * make the write {@link UncertainWriteError}, as is a read-back that fails: only when the item
 * clearly holds none of them is the write refused (and what depends on it may be undone). The
 * strict checks (its own field, once, the right type) are for verifying a write `op` reported.
 */
const settleFailedWrite = (
  writer: ItemWriter,
  action: 'create' | 'write',
  location: ItemLocation,
  values: ReadonlyArray<ItemValue>,
  failure: { readonly summary: string; readonly stderr: string }
) =>
  Effect.gen(function* () {
    const read = yield* readBackJson(writer, location)

    if (Result.isFailure(read)) {
      return yield* uncertain(
        location,
        values,
        `op ${failure.summary} writing ${keysOf(values)}, and reading the item back failed (${read.failure})`
      )
    }

    const parsed = Option.isNone(read.success)
      ? Option.some<unknown>(undefined)
      : Schema.decodeUnknownOption(ItemJson)(read.success.value)

    if (Option.isNone(parsed)) {
      return yield* uncertain(
        location,
        values,
        `op ${failure.summary} writing ${keysOf(values)}, and the item read back in an unexpected shape`
      )
    }

    const strings = stringsIn(parsed.value)
    const present = values.filter(value => {
      const written = Redacted.value(value.value)

      return written !== '' && strings.some(text => text.includes(written))
    })

    if (present.length > 0) {
      return yield* uncertain(
        location,
        values,
        `op ${failure.summary} writing ${keysOf(values)}, but the item holds the new ${keysOf(present)} (it may have committed before failing)`
      )
    }

    return yield* writeFailure(writer, action, location, failure)
  })

/**
 * Runs one `op` write: a missing `op` is a refusal before anything was written; any other failure
 * is settled by reading the item back (see {@link settleFailedWrite}).
 */
const runWrite = (
  writer: ItemWriter,
  action: 'create' | 'write',
  location: ItemLocation,
  values: ReadonlyArray<ItemValue>,
  args: ReadonlyArray<string>,
  json: string
) =>
  Effect.gen(function* () {
    const result = yield* withTemplate(json, file =>
      Effect.result(capture('op', opArgs(writer, [...args, '--template', file]), opOptions(writer)))
    )

    if (Result.isFailure(result)) {
      if (result.failure.failure.kind === 'not-found') return yield* notStarted()

      return yield* settleFailedWrite(writer, action, location, values, {
        summary: 'could not be run to completion',
        stderr: ''
      })
    }

    if (result.success.exitCode !== 0) {
      return yield* settleFailedWrite(writer, action, location, values, {
        summary: `exited ${result.success.exitCode}`,
        stderr: result.success.stderr
      })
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

        yield* runWrite(
          writer,
          'create',
          location,
          values,
          ['item', 'create', '--vault', location.vault],
          JSON.stringify(template)
        )
        yield* verifyWritten(writer, location, values)
        yield* Console.log(`  created ${describeItem(location)}`)
      } else {
        const item = yield* parseItem(location, json.value)
        const merged = yield* mergeItem(location, item, values)

        yield* runWrite(
          writer,
          'write',
          location,
          values,
          ['item', 'edit', item.id, '--vault', location.vault],
          JSON.stringify(merged)
        )
        yield* verifyWritten(writer, location, values)
      }
    })
  )
