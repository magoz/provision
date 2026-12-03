import { Console, Effect, Option, Redacted } from 'effect'
import type { FactoryContext } from '../context.ts'
import { delivery, stepDestinations, wouldRunAfterVercel } from '../destination.ts'
import {
  createReportToken,
  findReportToken,
  revokeReportToken
} from '../providers/report-receiver.ts'
import { afterFailedWrite, ensureScopedKey } from '../scoped-key.ts'

export const reportVariableKeys = ['REPORT_RECEIVER_URL', 'REPORT_RECEIVER_TOKEN'] as const

/**
 * One report token per destination from the factory's report receiver (its factory API).
 * Factories without a `report_receiver` section skip this step.
 */
export const reportsStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    const receiver = context.credentials.reportReceiver

    if (receiver === undefined) {
      yield* Console.log('  skipped: the factory has no report receiver')

      return
    }

    const destinations = yield* stepDestinations(context)

    if (Option.isNone(destinations)) return yield* wouldRunAfterVercel

    const [urlKey, tokenKey] = reportVariableKeys
    const targets = [
      {
        name: context.names.development,
        destination: destinations.value.preproduction,
        type: 'encrypted'
      },
      {
        name: context.names.production,
        destination: destinations.value.production,
        type: 'sensitive'
      }
    ] as const

    for (const target of targets) {
      const description = `report token ${target.name}`

      yield* ensureScopedKey(context, {
        description,
        existing: yield* findReportToken(receiver, target.name),
        ...delivery(target.destination, description, reportVariableKeys),
        createAndWrite: Effect.gen(function* () {
          const created = yield* createReportToken(receiver, target.name)

          yield* target.destination
            .write([
              { key: urlKey, value: Redacted.make(receiver.url), type: target.type },
              { key: tokenKey, value: created.token, type: target.type }
            ])
            .pipe(
              Effect.tapError(error =>
                afterFailedWrite(
                  error,
                  description,
                  created.id,
                  revokeReportToken(receiver, created.id)
                )
              )
            )
        }),
        remove: id => revokeReportToken(receiver, id)
      })
    }
  })
