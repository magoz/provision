import { Console, Effect, Option } from 'effect'
import { decide, factoryError, mutate, type FactoryContext } from './context.ts'
import type { KeyState } from './destination.ts'

export interface ScopedKey<E, R> {
  /** Human description, e.g. `Resend key acme-app-dev`. */
  readonly description: string
  /** The provider key's id when one with the deterministic name exists. */
  readonly existing: Option.Option<string>
  /** What holds the values derived from the key: `Vercel`, or a Cloudflare app's 1Password item. */
  readonly store: string
  /** Whether the store already holds every value derived from the key. */
  readonly complete: boolean
  /**
   * What the store holds while no provider key has the deterministic name (values set by hand),
   * when it guards them (see `Destination.guardsUnkeyed`): kept unless `--on-existing` says
   * otherwise. Omitted: a new key's write replaces them.
   */
  readonly unkeyed?: KeyState
  /**
   * Values derived from the key that an import from Vercel could not read (Sensitive): the key is
   * then left alone in this run, never created or rotated to replace them.
   */
  readonly unreadable?: ReadonlyArray<string>
  /** Values derived from the key that this run imported from Vercel: kept, never rotated. */
  readonly imported?: ReadonlyArray<string>
  /** Creates a key and writes its values. */
  readonly createAndWrite: Effect.Effect<void, E, R>
  /** Deletes a provider key by id. */
  readonly remove: (id: string) => Effect.Effect<void, E, R>
}

/**
 * Ensures one scoped key per destination:
 * - none exists: create it and write its values (values set by hand without one are kept unless
 *   `--on-existing` says otherwise, where the store guards them);
 * - it exists and the store is complete: reuse, or rotate on overwrite;
 * - it exists but the store is incomplete: the value cannot be recovered, so only rotation fixes
 *   it.
 *
 * Rotation creates the new key and writes the store before deleting the old key.
 */
export const ensureScopedKey = <E, R>(context: FactoryContext, key: ScopedKey<E, R>) =>
  Effect.gen(function* () {
    if (key.unreadable !== undefined && key.unreadable.length > 0) {
      yield* Console.log(
        `  skipped ${key.description}: Vercel could not return ${key.unreadable.join(', ')}, and an import run never replaces it (see the manual: lines above)`
      )

      return
    }

    if (key.imported !== undefined && key.imported.length > 0) {
      yield* Console.log(`  kept ${key.description}: its values were imported from Vercel`)

      return
    }

    if (Option.isNone(key.existing)) {
      if (key.unkeyed !== undefined && key.unkeyed !== 'none') {
        const complete = key.unkeyed === 'complete'
        const decision = yield* decide(
          context,
          'key',
          `${key.store} values set without ${key.description}` +
            (complete ? '' : ' (only some of them)')
        )

        if (decision === 'reuse') {
          if (!context.dryRun && !complete) {
            return yield* factoryError(
              `${key.store} has only some of the values of ${key.description}, which does not exist; rerun with --on-existing=overwrite to create it`
            )
          }

          yield* Console.log(`  reusing the ${key.store} values set without ${key.description}`)

          return
        }
      }

      yield* mutate(context, `create ${key.description}`, key.createAndWrite)

      return
    }

    const description = key.complete
      ? key.description
      : `${key.description} (its value is missing from ${key.store} and cannot be recovered)`

    const decision = yield* decide(context, 'key', description)

    if (decision === 'reuse') {
      if (!key.complete && !context.dryRun) {
        return yield* factoryError(
          `${key.description} cannot be reused because ${key.store} lacks its value; rerun with --on-existing=overwrite to rotate it`
        )
      }

      yield* Console.log(`  reusing ${key.description}`)

      return
    }

    const previous = key.existing.value
    yield* mutate(context, `rotate ${key.description}`, key.createAndWrite)
    yield* mutate(context, `delete the previous ${key.description}`, key.remove(previous))
  })
