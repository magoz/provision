import { Console, Effect, Option, Redacted } from 'effect'
import { decide, factoryError, mutate, withTerminal, type FactoryContext } from '../context.ts'
import { held, stepDestinations, type Destination } from '../destination.ts'
import { SecretInput } from '../secret-input.ts'
import { createTeam, findTeam } from '../providers/upstash.ts'

export const qstashVariableKeys = [
  'QSTASH_URL',
  'QSTASH_TOKEN',
  'QSTASH_CURRENT_SIGNING_KEY',
  'QSTASH_NEXT_SIGNING_KEY'
] as const

/**
 * Retained `<repo>-dev` and `<repo>-prod` teams (QStash has one tenancy per team, so separate
 * teams are the only isolation boundary). A team's QStash credentials are only readable with a key
 * created inside that team, so the operator pastes them from the console and the step writes them
 * to their destination (Vercel, or a Cloudflare app's item); without a terminal (or when skipped)
 * it reports the manual transfer until the destination has them.
 */
export const upstashStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    const upstash = context.credentials.upstash

    if (upstash === undefined) return yield* factoryError('the factory item has no upstash section')

    for (const name of [context.names.development, context.names.production]) {
      const team = yield* findTeam(upstash.email, upstash.apiKey, name)

      if (Option.isSome(team)) yield* decide(context, 'data', `Upstash team ${name}`)
      else
        yield* mutate(
          context,
          `create Upstash team ${name}`,
          createTeam(upstash.email, upstash.apiKey, name)
        )
    }

    const destinations = yield* stepDestinations(context)

    if (Option.isNone(destinations)) {
      for (const name of [context.names.development, context.names.production]) {
        yield* Console.log(`  would ask for ${name}'s QStash credentials (or copy them by hand)`)
      }

      return
    }

    const targets = [
      {
        team: context.names.development,
        destination: destinations.value.preproduction,
        type: 'encrypted'
      },
      {
        team: context.names.production,
        destination: destinations.value.production,
        type: 'sensitive'
      }
    ] as const

    for (const target of targets) {
      const { destination } = target

      if (destinations.value.kind === 'vercel') {
        if (destination.state(qstashVariableKeys) === 'complete') continue
      } else if (!(yield* proceedInItem(context, target.team, destination))) continue

      const values = context.dryRun
        ? Option.none()
        : yield* askQStash(target.team, target.destination.place)

      if (Option.isNone(values)) {
        yield* Console.log(
          `  manual: copy ${target.team}'s EU QStash ${qstashVariableKeys.join(', ')} into ${target.destination.place}`
        )
        continue
      }

      const { url, token, current, next } = values.value

      yield* target.destination.write([
        { key: 'QSTASH_URL', value: url, type: 'encrypted' },
        { key: 'QSTASH_TOKEN', value: token, type: target.type },
        { key: 'QSTASH_CURRENT_SIGNING_KEY', value: current, type: target.type },
        { key: 'QSTASH_NEXT_SIGNING_KEY', value: next, type: target.type }
      ])
    }
  })

/**
 * Whether to ask for a team's QStash values for a Cloudflare app's item. The four belong together
 * (one team's `.env` block), so the item gets all four or none from a paste:
 * - held (imported, unreadable, or a blocked field): left alone;
 * - all present: kept on reuse, replaced on overwrite;
 * - some present: on reuse the item is left untouched and the missing fields are a manual
 *   follow-up (a fresh paste could disagree with the values kept); on overwrite all four are
 *   replaced;
 * - none: asked for.
 */
const proceedInItem = (context: FactoryContext, team: string, destination: Destination) =>
  Effect.gen(function* () {
    const description = `${team}'s QStash ${qstashVariableKeys.join(', ')}`

    if (yield* held(destination, description, qstashVariableKeys)) return false

    const state = destination.state(qstashVariableKeys)

    if (state === 'none') return true

    const decision = yield* decide(
      context,
      'key',
      `${description} (${destination.label}${state === 'partial' ? ', set only in part of it' : ''})`
    )

    if (decision === 'overwrite') return true

    if (state === 'partial') {
      const missing = qstashVariableKeys.filter(key => destination.state([key]) === 'none')

      yield* Console.log(
        `  manual: ${destination.label} has only some of ${team}'s QStash values; copy ${missing.join(', ')} from the same team's QStash .env block by hand, or rerun with --on-existing overwrite to replace all four`
      )
    }

    return false
  })

interface QStashValues {
  readonly url: Redacted.Redacted<string>
  readonly token: Redacted.Redacted<string>
  readonly current: Redacted.Redacted<string>
  readonly next: Redacted.Redacted<string>
}

/**
 * Asks the operator to paste a team's QStash `.env` block from the Upstash console (a team's
 * QStash is only readable with a key created inside that team). An empty line skips.
 */
const askQStash = (team: string, place: string) =>
  withTerminal(
    Effect.gen(function* () {
      const secrets = yield* SecretInput
      let problem = ''

      for (;;) {
        const pasted = yield* secrets.readEnv(
          `\nQStash for ${team} → ${place}\n` +
            `  1. Open https://console.upstash.com/qstash and switch to team ${team}\n` +
            `     (team menu, top left), EU region (eu-central-1).\n` +
            `  2. In Quickstart, copy the .env block (all 4 lines) and paste it here, then Enter.\n` +
            `  Press Enter on an empty line to skip and copy them by hand later.\n` +
            `${problem}QStash .env: `,
          qstashVariableKeys
        )

        if (Option.isNone(pasted)) return Option.none<QStashValues>()

        const [url, token, current, next] = qstashVariableKeys.map(key => pasted.value.get(key))
        const missing = qstashVariableKeys.filter(key => !pasted.value.has(key))

        if (
          url === undefined ||
          token === undefined ||
          current === undefined ||
          next === undefined
        ) {
          problem = `  Missing ${missing.join(', ')}; paste the whole block again.\n`
        } else if (!isHttpsUrl(Redacted.value(url))) {
          problem = '  QSTASH_URL must be an https URL; paste the whole block again.\n'
        } else {
          return Option.some({ url, token, current, next })
        }
      }
    })
  ).pipe(Effect.mapError(error => factoryError(error.message)))

const isHttpsUrl = (value: string) => URL.canParse(value) && new URL(value).protocol === 'https:'
