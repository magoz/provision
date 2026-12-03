import { Console, Effect, Option, Predicate } from 'effect'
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
   * Why the key is left alone this run (see `holdReason`: values imported from Vercel, values it
   * could not read, blocked fields), as the lines to print. The key is then neither created nor
   * rotated.
   */
  readonly held?: Option.Option<string>
  /** Creates a key and writes its values. */
  readonly createAndWrite: Effect.Effect<void, E, R>
  /** Deletes a provider key by id. */
  readonly remove: (id: string) => Effect.Effect<void, E, R>
}

/** A write that may or may not have landed (see `UncertainWriteError` in `delivery-items.ts`). */
const isUncertain = (error: unknown) => Predicate.isTagged(error, 'UncertainWriteError')

/**
 * After the new key's values failed to be written: a refused write revokes the key (`revoke`); an
 * uncertain one keeps it, since the destination may hold its value, and names it (never its value)
 * for the operator to reconcile.
 */
export const afterFailedWrite = <E, R>(
  error: unknown,
  description: string,
  id: string,
  revoke: Effect.Effect<void, E, R>
) =>
  isUncertain(error)
    ? Console.log(
        `  manual: kept the new ${description} (id ${id}): the write may have landed; check which key the destination holds, then delete the other by hand`
      )
    : revoke.pipe(Effect.ignore)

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
    if (key.held !== undefined && Option.isSome(key.held)) {
      yield* Console.log(key.held.value)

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
    yield* mutate(context, `rotate ${key.description}`, key.createAndWrite).pipe(
      Effect.tapError(error =>
        isUncertain(error)
          ? Console.log(
              `  manual: kept the previous ${key.description} (id ${previous}) too, since the new one's write is uncertain; delete whichever key the destination does not hold`
            )
          : Effect.void
      )
    )
    yield* mutate(context, `delete the previous ${key.description}`, key.remove(previous))
  })
