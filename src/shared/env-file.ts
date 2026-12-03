import { Effect, Redacted } from 'effect'
import { readPrivately, writePrivately } from './private-file.ts'

/** Parses `KEY=value` lines; blank lines and comments are skipped, matching quotes are removed. */
export const parseEnvFile = (content: string): ReadonlyMap<string, string> => {
  const entries = new Map<string, string>()

  for (const raw of content.split('\n')) {
    const line = raw.trim()

    if (line.length === 0 || line.startsWith('#')) continue
    const index = line.indexOf('=')

    if (index <= 0) continue
    let value = line.slice(index + 1).trim()

    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }

    entries.set(line.slice(0, index).trim(), value)
  }

  return entries
}

export const envKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/

const declares = (line: string, key: string) => line.startsWith(`${key}=`)

const readLines = (file: string) =>
  readPrivately(file).pipe(
    Effect.map(content => (content === undefined ? [] : content.split('\n')))
  )

/** Whether `file` exists and declares every key. */
export const hasEnvKeys = (file: string, keys: ReadonlyArray<string>) =>
  readPrivately(file).pipe(
    Effect.map(content => {
      if (content === undefined) return false
      const lines = content.split('\n')

      return keys.every(key => lines.some(line => declares(line, key)))
    })
  )

/**
 * Replaces `keys` in `file`, keeping every other line. The only place redacted values are
 * unwrapped for writing.
 */
export const writeEnvKeys = (
  file: string,
  values: ReadonlyArray<readonly [string, Redacted.Redacted<string>]>
) =>
  Effect.gen(function* () {
    const existing = yield* readLines(file)
    const keys = values.map(([key]) => key)
    const kept = existing.filter(line => !keys.some(key => declares(line, key)))

    while (kept.at(-1)?.trim() === '') kept.pop()
    const rendered = values.map(([key, value]) => `${key}=${Redacted.value(value)}`)
    yield* writePrivately(file, `${[...kept, ...rendered].join('\n')}\n`)
  })

/** Removes `keys` from `file`; a missing file is left alone. */
export const removeEnvKeys = (file: string, keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const content = yield* readPrivately(file)

    if (content === undefined) return
    const kept = content.split('\n').filter(line => !keys.some(key => declares(line, key)))
    const body = kept.join('\n').trimEnd()
    yield* writePrivately(file, body.length > 0 ? `${body}\n` : '')
  })

const unquoted = /^[A-Za-z0-9_./:@+,%=~^-]*$/

/**
 * Renders a value so every dotenv reader (dotenv, Node `--env-file`, this module) reads it back
 * unchanged: bare when it has only unambiguous characters, single-quoted (literal) when it has no
 * single quote or line break, double-quoted with `\n` for a multi-line value without characters
 * readers treat specially inside double quotes. `None` when no form is unambiguous.
 */
export const renderEnvValue = (value: string): string | undefined => {
  if (unquoted.test(value)) return value
  if (!/['\r\n]/.test(value)) return `'${value}'`

  const lines = value.replaceAll('\r\n', '\n')

  if (!/["\\$`\r]/.test(lines)) return `"${lines.replaceAll('\n', '\\n')}"`

  return undefined
}

/** How a merge treats keys the file already declares with another value. */
export type MergeMode = 'update' | 'preserve'

export interface EnvMerge {
  readonly content: string
  readonly added: ReadonlyArray<string>
  readonly updated: ReadonlyArray<string>
  readonly unchanged: ReadonlyArray<string>
  /** Declared with another value and kept (`preserve`). */
  readonly kept: ReadonlyArray<string>
  /** Values no dotenv form represents unambiguously; the file is left as it was for them. */
  readonly unwritable: ReadonlyArray<string>
}

/** The key a `KEY=…` (or `export KEY=…`) line declares, if any. */
const declaredKey = (line: string) =>
  /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1]

/** Keys whose current declaration differs from what a merge of `values` would write. */
export const conflictingEnvKeys = (
  content: string | undefined,
  values: ReadonlyArray<readonly [string, Redacted.Redacted<string>]>
) => {
  const lines = (content ?? '').split('\n')

  return values.flatMap(([key, value]) => {
    const rendered = renderEnvValue(Redacted.value(value))
    const current = lines.find(line => declaredKey(line) === key)

    return current !== undefined && rendered !== undefined && current !== `${key}=${rendered}`
      ? [key]
      : []
  })
}

/**
 * Adds or updates `values` in env-file `content`, leaving every other line (other keys, comments,
 * blank lines) where and as it is. An updated key keeps its position; a key declared more than
 * once keeps only its first declaration. New keys are appended. The only other place redacted
 * values are unwrapped for writing.
 */
export const mergeEnvValues = (
  content: string | undefined,
  values: ReadonlyArray<readonly [string, Redacted.Redacted<string>]>,
  mode: MergeMode
): EnvMerge => {
  const lines =
    content === undefined || content === '' ? [] : content.replace(/\n$/, '').split('\n')
  const added: Array<string> = []
  const updated: Array<string> = []
  const unchanged: Array<string> = []
  const kept: Array<string> = []
  const unwritable: Array<string> = []
  const appended: Array<string> = []
  const replacements = new Map<string, string>()

  for (const [key, value] of values) {
    const rendered = renderEnvValue(Redacted.value(value))

    if (rendered === undefined) {
      unwritable.push(key)
      continue
    }

    const line = `${key}=${rendered}`
    const current = lines.find(existing => declaredKey(existing) === key)

    if (current === undefined) {
      added.push(key)
      appended.push(line)
    } else if (current === line) {
      unchanged.push(key)
    } else if (mode === 'preserve') {
      kept.push(key)
    } else {
      updated.push(key)
      replacements.set(key, line)
    }
  }

  const seen = new Set<string>()

  const merged = lines.flatMap(line => {
    const key = declaredKey(line)
    const replacement = key === undefined ? undefined : replacements.get(key)

    if (key === undefined || replacement === undefined) return [line]
    if (seen.has(key)) return []

    seen.add(key)

    return [replacement]
  })

  const body = [...merged, ...appended]

  return {
    content: body.length === 0 ? '' : `${body.join('\n')}\n`,
    added,
    updated,
    unchanged,
    kept,
    unwritable
  }
}
