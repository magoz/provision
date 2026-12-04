import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { Console, Effect, Option, Redacted } from 'effect'
import { envVariableName } from '../../shared/repo-config.ts'
import { senderVariableKey } from '../../shared/step-variables.ts'
import { factoryError, type EnvEntry, type FactoryContext } from '../context.ts'
import { sendingDomainProblem } from '../onepassword.ts'
import {
  ensureValues,
  willWrite,
  stepDestinations,
  vercelDestination,
  wouldRunAfterVercel
} from '../destination.ts'
import { requireVerifiedDomain } from '../providers/resend.ts'

const generators = {
  base64: (bytes: number) => Redacted.make(randomBytes(bytes).toString('base64')),
  hex: (bytes: number) => Redacted.make(randomBytes(bytes).toString('hex'))
}

/** A web-push VAPID pair: uncompressed P-256 public point and raw private scalar, base64url. */
export const generateVapidKeys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const publicJwk = publicKey.export({ format: 'jwk' })
  const privateJwk = privateKey.export({ format: 'jwk' })
  const x = Buffer.from(publicJwk.x ?? '', 'base64url')
  const y = Buffer.from(publicJwk.y ?? '', 'base64url')

  return {
    publicKey: Buffer.concat([Buffer.from([4]), x, y]).toString('base64url'),
    privateKey: Redacted.make(privateJwk.d ?? '')
  }
}

/**
 * One `--secret NAME[=FORMAT]`: `base64-<bytes>` (default `base64-32`), `hex-<bytes>`, or `vapid`
 * (writes `<NAME>_PUBLIC_KEY`, plain, and `<NAME>_PRIVATE_KEY`).
 */
export type SecretFormat =
  | { readonly kind: 'base64' | 'hex'; readonly bytes: number }
  | { readonly kind: 'vapid' }

export interface SecretSpec {
  readonly name: string
  readonly format: SecretFormat
}

export const parseSecretSpecs = (values: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const specs: Array<SecretSpec> = []

    for (const value of values) {
      const [name = '', format = 'base64-32', ...rest] = value.split('=')
      const sized = /^(base64|hex)-(\d+)$/.exec(format)
      const bytes = Number(sized?.[2])

      if (!envVariableName.test(name) || rest.length > 0) {
        return yield* factoryError(
          `--secret ${value}: expected NAME[=FORMAT] with an upper-case NAME, e.g. BETTER_AUTH_SECRET=base64-32`
        )
      }

      if (format === 'vapid') specs.push({ name, format: { kind: 'vapid' } })
      else if ((sized?.[1] === 'base64' || sized?.[1] === 'hex') && bytes >= 16 && bytes <= 128) {
        specs.push({ name, format: { kind: sized[1], bytes } })
      } else {
        return yield* factoryError(
          `--secret ${value}: FORMAT is base64-<bytes>, hex-<bytes> (16 to 128 bytes), or vapid`
        )
      }
    }

    const keys = specs.flatMap(spec => specKeys(spec))
    const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index)

    if (duplicates.length > 0) {
      return yield* factoryError(
        `--secret names a variable twice: ${[...new Set(duplicates)].join(', ')}`
      )
    }

    return specs
  })

/** The variables one `--secret` writes (`vapid` writes a pair). */
export const specKeys = (spec: SecretSpec) =>
  spec.format.kind === 'vapid'
    ? [`${spec.name}_PUBLIC_KEY`, `${spec.name}_PRIVATE_KEY`]
    : [spec.name]

const generate = (spec: SecretSpec, type: 'encrypted' | 'sensitive'): ReadonlyArray<EnvEntry> => {
  if (spec.format.kind === 'vapid') {
    const pair = generateVapidKeys()

    return [
      { key: `${spec.name}_PUBLIC_KEY`, value: Redacted.make(pair.publicKey), type: 'plain' },
      { key: `${spec.name}_PRIVATE_KEY`, value: pair.privateKey, type }
    ]
  }

  return [{ key: spec.name, value: generators[spec.format.kind](spec.format.bytes), type }]
}

/**
 * The secrets the repository's code reads, named with `--secret` (generated here, never shown or
 * stored elsewhere): a separate value for pre-production and for production (Sensitive; for a
 * Cloudflare app, its development and production items). Plus `AUTH_EMAIL_FROM` when a sender is
 * known (`--email-from`, else `noreply@<resend.sending_domain>`), on a domain verified in the
 * factory's Resend account: every Vercel environment, or a Cloudflare app's production item (its
 * local development sends no email).
 */
export const secretsStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    const resend = context.credentials.resend
    const domain = resend?.sendingDomain
    // Where the sender comes from; a malformed `resend.sending_domain` fails only when used.
    const sender =
      context.emailFrom !== undefined
        ? Option.some({ address: Option.some(context.emailFrom), source: '--email-from' })
        : domain === undefined
          ? Option.none()
          : Option.some({
              address:
                domain.kind === 'domain'
                  ? Option.some(`noreply@${domain.domain}`)
                  : Option.none<string>(),
              source: 'resend.sending_domain'
            })

    if (context.secrets.length === 0 && Option.isNone(sender)) {
      yield* Console.log('  nothing to generate: pass --secret NAME=FORMAT or --email-from')

      return
    }

    /** The sender's value, composed and its Resend domain checked: only when it will be written. */
    const senderEntries = Effect.gen(function* () {
      if (Option.isNone(sender)) return []

      if (Option.isNone(sender.value.address)) return yield* factoryError(sendingDomainProblem)

      if (resend === undefined) {
        return yield* factoryError('AUTH_EMAIL_FROM needs the resend section to verify its domain')
      }

      const address = sender.value.address.value

      yield* requireVerifiedDomain(
        resend.apiKey,
        address.slice(address.indexOf('@') + 1),
        sender.value.source
      )

      return [
        {
          key: senderVariableKey,
          value: Redacted.make(`${context.senderName} <${address}>`),
          type: 'plain'
        } satisfies EnvEntry
      ]
    })

    const destinations = yield* stepDestinations(context)

    if (Option.isNone(destinations)) {
      // Nothing exists yet that could be kept: check the sender now, as the write would.
      yield* senderEntries

      return yield* wouldRunAfterVercel
    }

    const { preproduction, production } = destinations.value
    const senderDestination =
      destinations.value.kind === 'vercel'
        ? vercelDestination(
            context,
            destinations.value.handle,
            destinations.value.records,
            destinations.value.groups.all
          )
        : production

    // Decided first, and checked before any secret is written: a sender that fails stops the
    // step before it changes anything. One the destination keeps needs no Resend domain at all.
    const writeSender =
      Option.isSome(sender) &&
      (yield* willWrite(
        context,
        senderDestination,
        'setting',
        senderVariableKey,
        [senderVariableKey],
        [senderVariableKey]
      ))
    const senderValues = writeSender ? yield* senderEntries : []

    for (const spec of context.secrets) {
      const keys = specKeys(spec)
      const plain = spec.format.kind === 'vapid' ? [`${spec.name}_PUBLIC_KEY`] : []

      for (const [destination, type] of [
        [preproduction, 'encrypted'],
        [production, 'sensitive']
      ] as const) {
        yield* ensureValues(
          context,
          destination,
          'secret',
          keys.join(', '),
          keys,
          plain,
          Effect.sync(() => generate(spec, type))
        )
      }
    }

    if (writeSender) yield* senderDestination.write(senderValues)
  })
