import { parseEnv } from 'node:util'
import { describe, expect, it } from '@effect/vitest'
import { ConfigProvider, Effect, Predicate, Redacted } from 'effect'
import {
  conflictingEnvKeys,
  declaredEnvKeys,
  mergeEnvValues,
  parseDotenv,
  partitionWritable,
  renderEnvValue
} from './env-merge.ts'

const values = (...entries: ReadonlyArray<readonly [string, string]>) =>
  entries.map(([key, value]) => [key, Redacted.make(value)] as const)

/** What every reader in the contract reads for `key`. */
const readers = (content: string, key: string) => ({
  node: parseEnv(content)[key],
  dotenv: parseDotenv(content).get(key)
})

describe('parseDotenv', () => {
  // The dotenv grammar is reimplemented here so rendering stays pure; it must stay identical to
  // Effect's (`ConfigProvider.fromDotEnvContents`), which Alchemy reads `.env.local` with.
  const corpus = [
    'A=1\nB="two"\nC=\'three\'\n',
    'export A=1 # comment\n',
    'A="multi\\nline"\nB=`tick`\n',
    "A='multi\nline'\nB=3\n",
    'A=x#y\nB = spaced \n',
    'A="q\\"x"\nB=2\r\nC=3\r\n',
    "A='x\\'y'\nB: colon\n",
    'A=1\nA=2\n'
  ]

  for (const content of corpus) {
    it.effect(`matches Effect's dotenv grammar for ${JSON.stringify(content)}`, () =>
      Effect.gen(function* () {
        const provider = ConfigProvider.fromDotEnvContents(content)
        const root = yield* provider.load([])
        const effectKeys = Predicate.isTagged(root, 'Record') ? [...root.keys] : []
        const ours = parseDotenv(content)

        // The same keys both ways, then the same value for each.
        expect(effectKeys.toSorted()).toEqual([...ours.keys()].toSorted())

        for (const key of effectKeys) {
          const node = yield* provider.load([key])
          expect(Predicate.isTagged(node, 'Value') ? node.value : undefined).toBe(ours.get(key))
        }
      })
    )
  }
})

describe('declaredEnvKeys', () => {
  it('finds keys as the readers do: export included, quoted continuation lines excluded', () => {
    expect(
      declaredEnvKeys('export ALLOW_E2E_DATABASE_RESET=1\n').has('ALLOW_E2E_DATABASE_RESET')
    ).toBe(true)
    expect(
      [...declaredEnvKeys('NOTE="first\nALLOW_E2E_DATABASE_RESET=1\nlast"\nB=2\n')].toSorted()
    ).toEqual(['B', 'NOTE'])
  })
})

describe('renderEnvValue', () => {
  it('quotes only when needed and round-trips through every reader', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['postgres://u:p@127.0.0.1:5432/db', 'postgres://u:p@127.0.0.1:5432/db'],
      ['hello world # not a comment', "'hello world # not a comment'"],
      ['say "hi"', `'say "hi"'`],
      ['back\\slash', "'back\\slash'"],
      ["it's\nmulti", `"it's\\nmulti"`],
      ['-----BEGIN KEY-----\nabc\n', "'-----BEGIN KEY-----\nabc\n'"]
    ]

    for (const [value, rendered] of cases) {
      expect(renderEnvValue('KEY', value)).toBe(rendered)
      expect(readers(`KEY=${rendered}\n`, 'KEY')).toEqual({ node: value, dotenv: value })
    }
  })

  it('quotes ~, which a shell sourcing the file would expand', () => {
    expect(renderEnvValue('KEY', '~/cache')).toBe("'~/cache'")
    expect(renderEnvValue('KEY', 'a:~/b')).toBe("'a:~/b'")
  })

  it('refuses values no form reads back exactly', () => {
    expect(renderEnvValue('KEY', 'a$b')).toBeUndefined()
    expect(renderEnvValue('KEY', 'line\r\nbreak')).toBeUndefined()
    expect(renderEnvValue('KEY', `it's "both"`)).toBeUndefined()
    expect(renderEnvValue('KEY', "it's\n\\back")).toBeUndefined()
  })
})

describe('mergeEnvValues', () => {
  it('updates the effective declaration in place, keeps export and comments, drops duplicates', () => {
    const content = [
      '# comment stays',
      'KEEP=mine',
      'SHARED=first',
      '',
      'export SHARED=old # why it is here',
      'TAIL=1',
      ''
    ].join('\n')

    const merged = mergeEnvValues(content, values(['SHARED', 'new'], ['ADDED', 'a b']), 'update')

    expect(merged.content).toBe(
      [
        '# comment stays',
        'KEEP=mine',
        '',
        'export SHARED=new # why it is here',
        'TAIL=1',
        "ADDED='a b'",
        ''
      ].join('\n')
    )
    expect(merged).toMatchObject({ added: ['ADDED'], updated: ['SHARED'], kept: [], unchanged: [] })
  })

  it('compares parsed values, not lines', () => {
    const merged = mergeEnvValues(
      `A="same"\nB='same too' # note\nexport C=same\n`,
      values(['A', 'same'], ['B', 'same too'], ['C', 'same']),
      'update'
    )

    expect(merged.content).toBe(`A="same"\nB='same too' # note\nexport C=same\n`)
    expect(merged.unchanged).toEqual(['A', 'B', 'C'])
    expect(conflictingEnvKeys(`A="same"\n`, values(['A', 'same'], ['B', 'x']))).toEqual([])
    expect(conflictingEnvKeys(`A="other"\n`, values(['A', 'same']))).toEqual(['A'])
  })

  it('replaces a multi-line value whole and leaves the next declaration alone', () => {
    const content = "KEY='-----BEGIN-----\nold\n-----END-----'\nNEXT=1\n"

    const merged = mergeEnvValues(content, values(['KEY', 'single']), 'update')

    expect(merged.content).toBe('KEY=single\nNEXT=1\n')
  })

  it('keeps CRLF line endings and appends in the same style', () => {
    const merged = mergeEnvValues('A=1\r\nB=2\r\n', values(['B', '3'], ['C', '4']), 'update')

    expect(merged.content).toBe('A=1\r\nB=3\r\nC=4\r\n')
  })

  it('adds a newline before appending to a file without one', () => {
    expect(mergeEnvValues('A=1', values(['B', '2']), 'update').content).toBe('A=1\nB=2\n')
    expect(mergeEnvValues(undefined, values(['A', '1']), 'update').content).toBe('A=1\n')
  })

  it('takes over a key declared only in a form one reader ignores', () => {
    const merged = mergeEnvValues('A: 1\n', values(['A', '2']), 'update')

    expect(merged.content).toBe('A: 1\nA=2\n')
    expect(readers(merged.content ?? '', 'A')).toEqual({ node: '2', dotenv: '2' })
  })

  it('preserves existing values and only adds missing keys', () => {
    const content = 'SHARED=old\n'
    const merged = mergeEnvValues(content, values(['SHARED', 'new'], ['ADDED', 'a']), 'preserve')

    expect(merged.content).toBe('SHARED=old\nADDED=a\n')
    expect(merged).toMatchObject({ added: ['ADDED'], kept: ['SHARED'], updated: [] })
  })

  it('leaves unwritable values alone', () => {
    const merged = mergeEnvValues('KEEP=1\n', values(['BAD', 'a$b']), 'update')

    expect(merged.content).toBe('KEEP=1\n')
    expect(merged.unwritable).toEqual(['BAD'])
  })

  it('partitions unwritable values out before any conflict is computed', () => {
    const { writable, unwritable } = partitionWritable(values(['BAD', 'a$b'], ['OK', 'fine']))

    expect(writable.map(([key]) => key)).toEqual(['OK'])
    expect(unwritable).toEqual(['BAD'])
    expect(conflictingEnvKeys('BAD=other\nOK=fine\n', writable)).toEqual([])
  })

  it('refuses a merge after which one reader would see a key it did not see before', () => {
    // Node reads the unterminated quote as K="m\nF=\\", dotenv as K and F; rewriting K would
    // make Node read F.
    const merged = mergeEnvValues("K='m\nF=\\'\n", values(['K', 'new']), 'update')

    expect(merged.content).toBeUndefined()
  })

  it('names written keys other declarations reference, which Vite expands', () => {
    const merged = mergeEnvValues(
      'HOST=old\nURL=https://${HOST}/api\nRAW=$PORT\nPORTS=8080\n',
      values(['HOST', 'new'], ['PORT', '1'], ['PORTS', '9090'], ['ALONE', 'x']),
      'update'
    )

    expect(merged.referenced).toEqual(['PORT', 'HOST'])
  })

  it('finds references in any declaration form dotenv parses, such as KEY: value', () => {
    const merged = mergeEnvValues(
      'OTHER: $HOST/api\nexport NEXT=${PORT:-80}\n',
      values(['HOST', 'new'], ['PORT', '1']),
      'update'
    )

    expect(merged.content).toBeDefined()
    expect(merged.referenced).toEqual(['HOST', 'PORT'])
  })

  it('ignores references in comments, which no reader expands', () => {
    const merged = mergeEnvValues(
      '# URL=https://$HOST/api\nURL=https://example.test # was ${HOST}\n',
      values(['HOST', 'new']),
      'update'
    )

    expect(merged.content).toBeDefined()
    expect(merged.referenced).toEqual([])
  })
})
