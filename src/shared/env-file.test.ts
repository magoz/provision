import { readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Redacted } from 'effect'
import { temporaryDirectory } from '../testing/temporary.ts'
import {
  conflictingEnvKeys,
  hasEnvKeys,
  mergeEnvValues,
  parseEnvFile,
  removeEnvKeys,
  renderEnvValue,
  writeEnvKeys
} from './env-file.ts'
import { writePrivately } from './private-file.ts'

describe('parseEnvFile', () => {
  it('reads keys, skips comments, and strips matching quotes', () => {
    const entries = parseEnvFile(
      ['# comment', 'A=1', 'B="two"', "C='three'", 'D="unbalanced', 'invalid', ' E = spaced '].join(
        '\n'
      )
    )

    expect(Object.fromEntries(entries)).toEqual({
      A: '1',
      B: 'two',
      C: 'three',
      D: '"unbalanced',
      E: 'spaced'
    })
  })
})

describe('private env files', () => {
  it.live('private atomic writes create mode-0600 files', () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory('provision-private')
      const file = join(directory, '.env.local')
      yield* writePrivately(file, 'SAFE=value\n')

      expect(yield* Effect.promise(() => readFile(file, 'utf8'))).toBe('SAFE=value\n')
      expect((yield* Effect.promise(() => stat(file))).mode & 0o777).toBe(0o600)
    })
  )

  it.live('replace only the written keys and remove them again', () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory('provision-env-keys')
      const file = join(directory, '.env.local')
      yield* Effect.promise(() => writeFile(file, 'KEEP=1\nDATABASE_URL=old\n\n'))

      yield* writeEnvKeys(file, [
        ['DATABASE_URL', Redacted.make('postgres://pooled')],
        ['DATABASE_URL_UNPOOLED', Redacted.make('postgres://direct')]
      ])

      expect(yield* Effect.promise(() => readFile(file, 'utf8'))).toBe(
        'KEEP=1\nDATABASE_URL=postgres://pooled\nDATABASE_URL_UNPOOLED=postgres://direct\n'
      )
      expect(yield* hasEnvKeys(file, ['DATABASE_URL', 'DATABASE_URL_UNPOOLED'])).toBe(true)

      yield* removeEnvKeys(file, ['DATABASE_URL', 'DATABASE_URL_UNPOOLED'])
      expect(yield* Effect.promise(() => readFile(file, 'utf8'))).toBe('KEEP=1\n')
      expect(yield* hasEnvKeys(file, ['DATABASE_URL'])).toBe(false)
    })
  )

  it.live('refuse symbolic-link paths without touching their target', () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory('provision-symlink')
      const target = join(directory, 'target')
      const file = join(directory, '.env.local')

      yield* Effect.promise(async () => {
        await writeFile(target, 'SENTINEL=keep\n', { mode: 0o600 })
        await symlink(target, file)
      })

      const failure = yield* writeEnvKeys(file, [
        ['DATABASE_URL', Redacted.make('postgres://secret')]
      ]).pipe(Effect.flip)

      expect(failure.reason).toBe('symbolic-link')
      expect(yield* Effect.promise(() => readFile(target, 'utf8'))).toBe('SENTINEL=keep\n')
    })
  )
})

const values = (...entries: ReadonlyArray<readonly [string, string]>) =>
  entries.map(([key, value]) => [key, Redacted.make(value)] as const)

describe('renderEnvValue', () => {
  it('quotes only when needed and refuses ambiguous values', () => {
    expect(renderEnvValue('postgres://u:p@127.0.0.1:5432/db')).toBe(
      'postgres://u:p@127.0.0.1:5432/db'
    )
    expect(renderEnvValue('')).toBe('')
    expect(renderEnvValue('hello world # not a comment')).toBe("'hello world # not a comment'")
    expect(renderEnvValue('$HOME "x"')).toBe(`'$HOME "x"'`)
    expect(renderEnvValue("it's\nmulti")).toBe(`"it's\\nmulti"`)
    expect(renderEnvValue('-----BEGIN KEY-----\r\nabc\r\n')).toBe('"-----BEGIN KEY-----\\nabc\\n"')
    expect(renderEnvValue(`it's "both"`)).toBeUndefined()
    expect(renderEnvValue("it's\n$VAR")).toBeUndefined()
  })

  it('round-trips through parseEnvFile for single-line values', () => {
    for (const value of ['plain', 'with space', 'a#b', 'x=y', '"quoted"']) {
      const rendered = renderEnvValue(value)
      expect(parseEnvFile(`KEY=${rendered ?? ''}`).get('KEY')).toBe(value)
    }
  })
})

describe('mergeEnvValues', () => {
  const content = [
    '# comment stays',
    'KEEP=mine',
    'export SHARED=old',
    '',
    'SHARED=duplicate',
    'TAIL=1',
    ''
  ].join('\n')

  it('updates managed keys in place, drops their duplicates, appends new ones', () => {
    const merged = mergeEnvValues(content, values(['SHARED', 'new'], ['ADDED', 'a b']), 'update')

    expect(merged.content).toBe(
      ['# comment stays', 'KEEP=mine', 'SHARED=new', '', 'TAIL=1', "ADDED='a b'", ''].join('\n')
    )
    expect(merged).toMatchObject({ added: ['ADDED'], updated: ['SHARED'], kept: [], unchanged: [] })
  })

  it('preserves existing values and only adds missing keys', () => {
    const merged = mergeEnvValues(content, values(['SHARED', 'new'], ['ADDED', 'a']), 'preserve')

    expect(merged.content).toBe(`${content}ADDED=a\n`)
    expect(merged).toMatchObject({ added: ['ADDED'], kept: ['SHARED'], updated: [] })
  })

  it('reports unchanged keys and leaves unwritable ones alone', () => {
    const merged = mergeEnvValues(
      'KEEP=mine\n',
      values(['KEEP', 'mine'], ['BAD', `it's "both"`]),
      'update'
    )

    expect(merged.content).toBe('KEEP=mine\n')
    expect(merged).toMatchObject({ unchanged: ['KEEP'], unwritable: ['BAD'] })
  })

  it('creates content from nothing', () => {
    expect(mergeEnvValues(undefined, values(['A', '1']), 'update').content).toBe('A=1\n')
  })

  it('lists conflicting keys without values', () => {
    expect(
      conflictingEnvKeys(content, values(['SHARED', 'new'], ['KEEP', 'mine'], ['NEW', 'x']))
    ).toEqual(['SHARED'])
  })
})
