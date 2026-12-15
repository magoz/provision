import type { FactoryStep } from '../shared/repo-config.ts'
import { defaultDatabaseUrlKeys, sandboxProfileKeys } from '../shared/sandbox-profile.ts'
import {
  aiGatewayVariableKey,
  baselineDatabaseUrlKey,
  qstashVariableKeys,
  r2VariableKeys,
  reportVariableKeys,
  resendVariableKey,
  resetConsentKey,
  senderVariableKey
} from '../shared/step-variables.ts'
import { factoryError } from './context.ts'
import type { FactoryPlatform } from './platform.ts'
import { specKeys, type SecretSpec } from './steps/secrets.ts'

/**
 * Which variables each selected producer writes, per side: pre-production (Vercel Development,
 * Preview, `test`; a Cloudflare app's development item) and production (Vercel Production; its
 * production item). Two producers of one variable on one side would overwrite each other's value,
 * so a run with any is refused before it changes anything.
 */
type Side = 'pre-production' | 'production'

interface Output {
  readonly producer: string
  readonly side: Side
  readonly key: string
}

const both = (producer: string, keys: ReadonlyArray<string>): ReadonlyArray<Output> =>
  keys.flatMap(key => [
    { producer, side: 'pre-production' as const, key },
    { producer, side: 'production' as const, key }
  ])

const on = (producer: string, side: Side, keys: ReadonlyArray<string>): ReadonlyArray<Output> =>
  keys.map(key => ({ producer, side, key }))

export interface OutputPlan {
  readonly platform: FactoryPlatform['kind']
  readonly steps: ReadonlyArray<FactoryStep>
  readonly secrets: ReadonlyArray<SecretSpec>
  /** `provision.factory.sharedEnv`: what the `shared` step writes to production. */
  readonly sharedEnv: ReadonlyArray<string>
  /** Whether `AUTH_EMAIL_FROM` has a sender (`--email-from` or `resend.sending_domain`). */
  readonly senderKnown: boolean
}

const sender = `the sender (${senderVariableKey})`

const stepOutputs = (plan: OutputPlan, step: FactoryStep): ReadonlyArray<Output> => {
  const cloudflare = plan.platform === 'cloudflare'

  switch (step) {
    case 'vercel':
      return on(step, 'pre-production', [resetConsentKey])
    case 'neon':
      return cloudflare
        ? [
            ...on(step, 'pre-production', [baselineDatabaseUrlKey]),
            ...on(step, 'production', ['DATABASE_URL'])
          ]
        : [
            ...on(step, 'pre-production', sandboxProfileKeys),
            ...on(step, 'production', defaultDatabaseUrlKeys)
          ]
    case 'ai-gateway':
      return both(step, [aiGatewayVariableKey])
    case 'r2':
      return both(step, r2VariableKeys)
    case 'upstash':
      return both(step, qstashVariableKeys)
    case 'resend':
      return cloudflare
        ? on(step, 'production', [resendVariableKey])
        : both(step, [resendVariableKey])
    case 'reports':
      return both(step, reportVariableKeys)
    case 'shared':
      return on(step, 'production', plan.sharedEnv)
    case 'secrets':
      return [
        ...plan.secrets.flatMap(spec => both(`--secret ${spec.name}`, specKeys(spec))),
        ...(!plan.senderKnown
          ? []
          : cloudflare
            ? on(sender, 'production', [senderVariableKey])
            : both(sender, [senderVariableKey]))
      ]
    // `cloudflare-infra`'s command writes what its own stack declares; provision cannot know it.
    case 'cloudflare-infra':
    case 'domain':
    case 'github':
      return []
  }
}

/** Variables two selected producers would write to the same side, as one message per clash. */
export const overlappingOutputs = (plan: OutputPlan) => {
  const outputs = plan.steps.flatMap(step => stepOutputs(plan, step))
  const clashes = new Map<string, Set<string>>()

  for (const output of outputs) {
    const id = `${output.key} (${output.side})`
    const producers = clashes.get(id) ?? new Set<string>()
    producers.add(output.producer)
    clashes.set(id, producers)
  }

  return [...clashes]
    .filter(([, producers]) => producers.size > 1)
    .map(([id, producers]) => `${id} from ${[...producers].join(' and ')}`)
}

/** Refuses a run whose producers would overwrite each other (before anything is read or changed). */
export const refuseOverlaps = (plan: OutputPlan) => {
  const clashes = overlappingOutputs(plan)

  return clashes.length === 0
    ? undefined
    : factoryError(
        `two producers would write the same variable: ${clashes.join('; ')}; drop the --secret, or leave the step out with --only`
      )
}
