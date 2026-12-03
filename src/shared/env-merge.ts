import { parseEnv } from 'node:util'
import { Redacted } from 'effect'

/**
 * Merging values into an existing `.env.local` that other tools also write and read.
 *
 * The reader contract: a value is written only in a form that reads back exactly the same through
 * both dotenv grammars in use: Node's (`util.parseEnv`, `node --env-file`) and dotenv's (the
 * `dotenv` package, Vite's `loadEnv`, and Effect's `ConfigProvider.fromDotEnv`, which Alchemy
 * reads `.env.local` with). Values with `$` are never written, since Vite (dotenv-expand) expands
 * them; values with a carriage return are never written, since both readers rewrite line breaks.
 */

/**
 * dotenv's grammar (the `dotenv` package's `parse`, identical to Effect's `fromDotEnvContents`):
 * last declaration wins, quotes `'`, `"`, or backtick, `\n`/`\r` expanded in double quotes.
 */
const dotenvLine =
  /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm

export const parseDotenv = (content: string): ReadonlyMap<string, string> => {
  const values = new Map<string, string>()
  const lines = content.replace(/\r\n?/gm, '\n')

  for (const match of lines.matchAll(dotenvLine)) {
    const key = match[1]

    if (key === undefined) continue

    const raw = (match[2] ?? '').trim()
    const quote = raw[0]
    let value = raw.replace(/^(['"`])([\s\S]*)\1$/gm, '$2')

    if (quote === '"') value = value.replaceAll('\\n', '\n').replaceAll('\\r', '\r')

    values.set(key, value)
  }

  return values
}

/** What Node's reader (`util.parseEnv`, `node --env-file`) makes of `content`. */
const parseNode = (content: string): ReadonlyMap<string, string> =>
  new Map(
    Object.entries(parseEnv(content)).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, value] as const]
    )
  )

/** Every key either reader finds in `content` (the readers `mergeEnvValues` writes for). */
export const declaredEnvKeys = (content: string): ReadonlySet<string> =>
  new Set([...parseNode(content).keys(), ...parseDotenv(content).keys()])

/** What both readers make of `content`; a key the two disagree on reads as `undefined`. */
const readBoth = (content: string) => {
  const node = parseNode(content)
  const dotenv = parseDotenv(content)
  const keys = new Set([...node.keys(), ...dotenv.keys()])
  const values = new Map<string, string | undefined>()

  for (const key of keys) {
    const fromNode = node.get(key)
    values.set(key, fromNode === dotenv.get(key) ? fromNode : undefined)
  }

  return values
}

const roundTrips = (key: string, rendered: string, value: string) => {
  const read = readBoth(`${key}=${rendered}\n`)

  return read.size === 1 && read.get(key) === value
}

/**
 * The first of bare (plain characters only), single-quoted, or double-quoted (`\n` for line
 * breaks) that reads back as exactly `value` through both readers; `undefined` when none does, or
 * when `value` has `$` or a carriage return.
 */
export const renderEnvValue = (key: string, value: string): string | undefined => {
  if (value.includes('$') || value.includes('\r')) return undefined

  const candidates = [
    // Bare only for characters no reader, and no shell sourcing the file, treats specially (`~`
    // is quoted: bash expands it after `=` and `:` in assignments).
    /^[A-Za-z0-9_./:@+,%=^-]*$/.test(value) ? value : undefined,
    `'${value}'`,
    value.includes('\\') || value.includes('"') ? undefined : `"${value.replaceAll('\n', '\\n')}"`
  ]

  return candidates.find(candidate => candidate !== undefined && roundTrips(key, candidate, value))
}

/** One declaration (`[export ]KEY=value[ # comment]`, possibly spanning lines) or other text. */
type Segment =
  | {
      readonly kind: 'declaration'
      readonly key: string
      readonly exported: boolean
      /** The raw text, line ending included. */
      readonly text: string
      /** What follows the value on its last line (an inline comment), without the line ending. */
      readonly trailer: string
      readonly eol: string
    }
  | { readonly kind: 'other'; readonly text: string }

const declarationStart = /^([ \t]*)(export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*=[ \t]*/

const lineEnd = (content: string, from: number) => {
  const index = content.indexOf('\n', from)

  if (index === -1) return { end: content.length, eol: '' }

  return content[index - 1] === '\r' && index - 1 >= from
    ? { end: index - 1, eol: '\r\n' }
    : { end: index, eol: '\n' }
}

/** Splits `content` into declarations and everything else, keeping every byte. */
const segments = (content: string): ReadonlyArray<Segment> => {
  const result: Array<Segment> = []
  let position = 0

  while (position < content.length) {
    const first = lineEnd(content, position)
    const line = content.slice(position, first.end)
    const start = declarationStart.exec(line)

    if (start === null) {
      const next = first.end + first.eol.length
      result.push({ kind: 'other', text: content.slice(position, next) })
      position = next
      continue
    }

    const valueStart = position + start[0].length
    const quote = content[valueStart]
    let valueEnd = first.end

    if (quote === "'" || quote === '"' || quote === '`') {
      let index = valueStart + 1

      while (index < content.length && (content[index] !== quote || content[index - 1] === '\\')) {
        index += 1
      }

      if (index < content.length) valueEnd = index + 1
    } else {
      const comment = line.indexOf('#', start[0].length)
      if (comment !== -1) valueEnd = position + comment
    }

    const last = lineEnd(content, Math.max(valueEnd - 1, position))
    const end = Math.max(last.end, valueEnd)
    const next = end + last.eol.length

    result.push({
      kind: 'declaration',
      key: start[3] ?? '',
      exported: start[2] !== undefined,
      text: content.slice(position, next),
      trailer: content.slice(valueEnd, end).trim(),
      eol: last.eol
    })
    position = next
  }

  return result
}

/** How a merge treats keys the file already sets to another value. */
export type MergeMode = 'update' | 'preserve'

export interface EnvMerge {
  /** The merged file; `undefined` when it could not be merged without changing another value. */
  readonly content: string | undefined
  readonly added: ReadonlyArray<string>
  readonly updated: ReadonlyArray<string>
  readonly unchanged: ReadonlyArray<string>
  /** Set to another value and kept (`preserve`). */
  readonly kept: ReadonlyArray<string>
  /** Values no form reads back exactly through every reader; the file is unchanged for them. */
  readonly unwritable: ReadonlyArray<string>
  /**
   * Added or updated keys another declaration's parsed (dotenv) value references as `$KEY` or
   * `${KEY}`: Vite (dotenv-expand) expands references, so what it reads for those declarations
   * changes too. Comments are not values, so a reference in one does not count.
   */
  readonly referenced: ReadonlyArray<string>
}

type Values = ReadonlyArray<readonly [string, Redacted.Redacted<string>]>

/**
 * Splits `values` into those some form writes exactly and those none does (`$`, a carriage return,
 * quotes no form keeps), so callers can leave the latter out before deciding about conflicts.
 */
export const partitionWritable = (values: Values) => {
  const writable: Array<readonly [string, Redacted.Redacted<string>]> = []
  const unwritable: Array<string> = []

  for (const entry of values) {
    if (renderEnvValue(entry[0], Redacted.value(entry[1])) === undefined) unwritable.push(entry[0])
    else writable.push(entry)
  }

  return { writable, unwritable }
}

/** Keys whose current (effective, last-wins) value differs from the one in `values`. */
export const conflictingEnvKeys = (content: string | undefined, values: Values) => {
  const current = readBoth(content ?? '')

  return values.flatMap(([key, value]) =>
    current.has(key) && current.get(key) !== Redacted.value(value) ? [key] : []
  )
}

/** Whether `text` references `key` the way dotenv-expand does (`$KEY`, `${KEY}`, `${KEY:-x}`). */
const references = (text: string, key: string) =>
  new RegExp(`\\$\\{${key}(?=[}:-])|\\$${key}(?![A-Za-z0-9_])`).test(text)

/**
 * Adds or updates `values` in env-file `content`. Comparisons use parsed values (both readers),
 * not raw lines. An updated key is rewritten at its effective (last) declaration, keeping an
 * `export` prefix and an inline comment, and its earlier duplicates are removed so every reader
 * agrees; new keys are appended in the file's line-ending style. Every other byte stays. The
 * result is verified for each reader on its own, for every key: if anything but the written
 * values would read differently, nothing is merged. (Vite's expansion of `$KEY` references in
 * other declarations is outside this guarantee; `referenced` names the keys it concerns.) Besides
 * `writeEnvKeys` (`env-file.ts`), the only place redacted values are unwrapped for writing.
 */
export const mergeEnvValues = (
  content: string | undefined,
  values: Values,
  mode: MergeMode
): EnvMerge => {
  const before = content ?? ''
  const current = readBoth(before)
  const eol = before.includes('\r\n') ? '\r\n' : '\n'
  const added: Array<string> = []
  const updated: Array<string> = []
  const unchanged: Array<string> = []
  const kept: Array<string> = []
  const unwritable: Array<string> = []
  const writes = new Map<string, string>()
  const expected = new Map<string, string>()

  for (const [key, secret] of values) {
    const value = Redacted.value(secret)
    const rendered = renderEnvValue(key, value)

    if (rendered === undefined) {
      unwritable.push(key)
    } else if (!current.has(key)) {
      added.push(key)
      writes.set(key, rendered)
      expected.set(key, value)
    } else if (current.get(key) === value) {
      unchanged.push(key)
    } else if (mode === 'preserve') {
      kept.push(key)
    } else {
      updated.push(key)
      writes.set(key, rendered)
      expected.set(key, value)
    }
  }

  const parts = segments(before)
  const lastIndex = new Map<string, number>()

  parts.forEach((part, index) => {
    if (part.kind === 'declaration' && writes.has(part.key)) lastIndex.set(part.key, index)
  })

  const merged = parts.flatMap((part, index) => {
    if (part.kind !== 'declaration') return [part.text]

    const rendered = writes.get(part.key)

    if (rendered === undefined) return [part.text]
    if (lastIndex.get(part.key) !== index) return []

    const prefix = part.exported ? 'export ' : ''
    const trailer = part.trailer === '' ? '' : ` ${part.trailer}`

    return [`${prefix}${part.key}=${rendered}${trailer}${part.eol}`]
  })

  // New keys, and keys only a non-`=` form declared (dotenv's `KEY: value`), go at the end, where
  // they win for every reader.
  const appendedKeys = [...writes.keys()].filter(key => !lastIndex.has(key))
  const body = merged.join('')
  const separator = body === '' || body.endsWith('\n') ? '' : eol
  const appended = appendedKeys.map(key => `${key}=${writes.get(key) ?? ''}${eol}`).join('')
  const result = `${body}${appendedKeys.length > 0 ? separator : ''}${appended}`

  // Each reader must see exactly what it saw before, with the new values applied, for every key.
  const verified = [parseNode, parseDotenv].every(read => {
    const wanted = new Map(read(before))

    for (const [key, value] of expected) wanted.set(key, value)

    const got = read(result)

    return got.size === wanted.size && [...wanted].every(([key, value]) => got.get(key) === value)
  })

  // What dotenv-expand (Vite) expands: the values dotenv parses (any declaration form, comments
  // dropped), not the raw lines.
  const changed = [...added, ...updated]
  const parsed = [...parseDotenv(result)]
  const referenced = changed.filter(key =>
    parsed.some(([other, value]) => other !== key && references(value, key))
  )

  return {
    content: verified ? result : undefined,
    added,
    updated,
    unchanged,
    kept,
    unwritable,
    referenced
  }
}
