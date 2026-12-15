import { NodeServices } from '@effect/platform-node'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { capture, childEnvironment, ProcessRunnerLive } from './process.ts'

describe('childEnvironment', () => {
  it('removes the unset names, then sets its own values', () => {
    expect(
      childEnvironment(
        { PATH: '/usr/bin', TOKEN: 'inherited', PROFILE: 'operator', EMPTY: undefined },
        ['TOKEN', 'PROFILE'],
        { TOKEN: 'factory' }
      )
    ).toEqual({ PATH: '/usr/bin', TOKEN: 'factory' })
  })
})

describe('ProcessRunner', () => {
  const variable = 'PROVISION_TEST_INHERITED'

  afterEach(() => {
    delete process.env[variable]
  })

  const printed = (options: Parameters<typeof capture>[2]) =>
    capture('/bin/sh', ['-c', `printf '%s' "\${${variable}-unset}"`], options).pipe(
      Effect.map(result => result.stdout),
      Effect.provide(ProcessRunnerLive),
      Effect.provide(NodeServices.layer)
    )

  it.live('never passes an unset inherited variable to the child', () =>
    Effect.gen(function* () {
      process.env[variable] = 'operator'

      expect(yield* printed({})).toBe('operator')
      expect(yield* printed({ unsetEnv: [variable] })).toBe('unset')
      expect(yield* printed({ unsetEnv: [variable], env: { [variable]: 'factory' } })).toBe(
        'factory'
      )
    })
  )
})
