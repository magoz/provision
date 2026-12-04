import { Console, Effect, Option } from 'effect'
import type { EnvEntry, FactoryContext } from '../context.ts'
import { ensureValues, stepDestinations } from '../destination.ts'
import { findSharedValue, type SharedValue } from '../onepassword.ts'

/** The follow-up for a variable the step cannot write (sections and names only, never values). */
const manualLine = (factory: string, lookup: Exclude<SharedValue, { kind: 'found' }>) =>
  lookup.kind === 'missing'
    ? `manual: add a field labelled ${lookup.name} (any section but a provider's) to factory ${factory}'s 1Password item, then rerun --only shared`
    : `manual: ${lookup.name} labels more than one field of factory ${factory}'s 1Password item (sections ${lookup.sections.join(', ')}); keep one, then rerun --only shared`

/**
 * Copies the variables the repository declares in `provision.factory.sharedEnv` from the factory
 * item (values shared by every project of the factory, such as an OAuth app the operator reuses)
 * to production: Vercel Production, Sensitive, or a Cloudflare app's production item, concealed.
 * A variable's value is the field labelled with its name, case-insensitively, in any section but a
 * provider's. Pre-production is left alone: these are production credentials, and pre-production
 * uses its own settings. A value the item lacks, or holds more than once, is a `manual:` follow-up,
 * not a failure; the others are still written. An existing value follows `--on-existing`.
 */
export const sharedStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    const names = context.repoConfig.factory.sharedEnv

    if (names.length === 0) {
      yield* Console.log('  skipped: the repository declares no provision.factory.sharedEnv')

      return
    }

    const lookups = names.map(name => findSharedValue(context.credentials.customFields, name))
    const available = lookups.flatMap(lookup => (lookup.kind === 'found' ? [lookup] : []))

    for (const lookup of lookups) {
      if (lookup.kind !== 'found') yield* Console.log(`  ${manualLine(context.factory, lookup)}`)
    }

    if (available.length === 0) return

    const destinations = yield* stepDestinations(context)

    if (Option.isNone(destinations)) {
      yield* Console.log(
        `  would write ${available.map(entry => entry.name).join(', ')} to Vercel (Production) after the vercel step creates the project`
      )

      return
    }

    const { production } = destinations.value

    for (const { name, value } of available) {
      yield* ensureValues(
        context,
        production,
        'setting',
        name,
        [name],
        [],
        Effect.succeed<ReadonlyArray<EnvEntry>>([{ key: name, value, type: 'sensitive' }])
      )
    }
  })
