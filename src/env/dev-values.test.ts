import { describe, expect, it } from '@effect/vitest'
import { Duration, Effect, Layer } from 'effect'
import { DevHost, DevTokenLocation } from '../shared/dev-token.ts'
import { parseItemReference } from '../shared/repo-config.ts'
import { captureOutput } from '../testing/console.ts'
import { fakeOnePassword } from '../testing/fake-onepassword.ts'
import { nodeTestLayer, temporaryDirectory } from '../testing/temporary.ts'
import { pullDevValues } from './dev-values.ts'

describe('pullDevValues', () => {
  it.live('gives up on a 1Password read that does not finish, with the usual warning', () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory('provision-dev-values')
      const reference = parseItemReference('op://acme-dev/acme-app-dev')
      if (reference === undefined) return yield* Effect.die('invalid test reference')
      const onePassword = fakeOnePassword('hangs')

      const layer = Layer.mergeAll(
        nodeTestLayer,
        onePassword.layer,
        Layer.succeed(DevTokenLocation, { directory }),
        Layer.succeed(DevHost, {
          env: { OP_SERVICE_ACCOUNT_TOKEN: `ops_${'t'.repeat(40)}` },
          platform: 'linux'
        })
      )

      const output = yield* captureOutput(
        pullDevValues({
          reference,
          repo: directory,
          appDir: '.',
          pinned: { canonicalRoot: directory, canonicalDirectory: directory },
          envConflict: 'overwrite',
          nonInteractive: true,
          timeout: Duration.millis(50)
        }).pipe(
          Effect.tap(summary =>
            Effect.sync(() => {
              expect(summary).toBe('skipped (1Password unreachable or item unreadable)')
            })
          ),
          Effect.provide(layer)
        )
      )

      expect(onePassword.reads).toHaveLength(1)
      expect(output.stderr.join('\n')).toContain('did not finish within')
    })
  )
})
