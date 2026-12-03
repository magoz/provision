import { join } from 'node:path'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Command } from 'effect/cli'
import { DevHost, DevTokenLocation } from '../shared/dev-token.ts'
import { captureOutput } from '../testing/console.ts'
import { scriptedProcessLayer, type Invocation } from '../testing/scripted-process.ts'
import { passphraseLayer, temporaryDirectory } from '../testing/temporary.ts'
import { configCommand } from './config-commands.ts'
import { RegistryLocation } from './registry.ts'

afterEach(() => {
  process.exitCode = undefined
  delete process.env['AI_AGENT']
})

describe('provision config dev-token', () => {
  it.live('keeps set and remove for humans; agents may read the status', () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory('provision-dev-token-command')
      const invocations: Array<Invocation> = []
      const layer = Layer.mergeAll(
        scriptedProcessLayer(() => undefined, invocations),
        passphraseLayer(),
        Layer.succeed(RegistryLocation, { file: join(directory, 'config.json') }),
        Layer.succeed(DevTokenLocation, { directory }),
        Layer.succeed(DevHost, { env: {}, platform: 'linux' })
      )
      const run = (...args: ReadonlyArray<string>) =>
        captureOutput(
          Command.runWith(configCommand, { version: 'test' })(args).pipe(Effect.provide(layer))
        )

      process.env['AI_AGENT'] = 'claude'

      const set = yield* run('dev-token', 'set')
      expect(process.exitCode).toBe(4)
      expect(JSON.parse(set.stderr.join('\n'))).toMatchObject({
        status: 'approval_required',
        reason: expect.stringContaining('machine-wide 1Password development token')
      })
      expect(invocations).toEqual([])
      process.exitCode = undefined

      yield* run('dev-token', 'remove')
      expect(process.exitCode).toBe(4)
      process.exitCode = undefined

      const status = yield* run('dev-token', 'status', '--json')
      expect(process.exitCode).toBeUndefined()
      expect(JSON.parse(status.stdout.join('\n'))).toHaveProperty('auth')
    })
  )
})
