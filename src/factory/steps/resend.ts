import { Effect, Option } from 'effect'
import { resendVariableKey as variableKey } from '../../shared/step-variables.ts'
import { factoryError, type FactoryContext } from '../context.ts'
import {
  delivery,
  stepDestinations,
  wouldRunAfterVercel,
  type Destination
} from '../destination.ts'
import { createSendingKey, deleteApiKey, findApiKey } from '../providers/resend.ts'
import { afterFailedWrite, ensureScopedKey } from '../scoped-key.ts'

/**
 * One sending-only key per destination (not restricted to a domain). A Cloudflare app gets only
 * `<repo>-prod`: its local development sends no email.
 */
export const resendStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    const resend = context.credentials.resend

    if (resend === undefined) return yield* factoryError('the factory item has no resend section')

    const destinations = yield* stepDestinations(context)

    if (Option.isNone(destinations)) return yield* wouldRunAfterVercel

    const { kind, preproduction, production } = destinations.value
    const targets: ReadonlyArray<{
      readonly name: string
      readonly destination: Destination
      readonly type: 'encrypted' | 'sensitive'
    }> = [
      ...(kind === 'vercel'
        ? [
            {
              name: context.names.development,
              destination: preproduction,
              type: 'encrypted' as const
            }
          ]
        : []),
      { name: context.names.production, destination: production, type: 'sensitive' }
    ]

    for (const target of targets) {
      const description = `Resend key ${target.name}`

      yield* ensureScopedKey(context, {
        description,
        existing: yield* findApiKey(resend.apiKey, target.name),
        ...delivery(target.destination, description, [variableKey]),
        createAndWrite: Effect.gen(function* () {
          const key = yield* createSendingKey(resend.apiKey, target.name)

          yield* target.destination
            .write([{ key: variableKey, value: key.token, type: target.type }])
            .pipe(
              Effect.tapError(error =>
                afterFailedWrite(error, description, key.id, deleteApiKey(resend.apiKey, key.id))
              )
            )
        }),
        remove: id => deleteApiKey(resend.apiKey, id)
      })
    }
  })
