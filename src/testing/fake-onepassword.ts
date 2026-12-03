import { Effect, Layer, Redacted } from 'effect'
import {
  OnePasswordItems,
  OnePasswordReadError,
  type DevItemField
} from '../shared/onepassword-items.ts'

export interface FakeField {
  readonly title: string
  readonly kind?: DevItemField['kind']
  readonly value: string
}

/**
 * A 1Password item for `provision.env`, `unreachable` (network, auth, or a missing item), or
 * `hangs` (never answers).
 */
export type FakeItem =
  | { readonly fields: ReadonlyArray<FakeField>; readonly notes?: string }
  | 'unreachable'
  | 'hangs'

export interface FakeRead {
  readonly reference: string
  readonly auth: string
}

/** An in-memory 1Password that serves one item and records every read. */
export const fakeOnePassword = (item: FakeItem = { fields: [] }) => {
  const reads: Array<FakeRead> = []

  const layer = Layer.succeed(
    OnePasswordItems,
    OnePasswordItems.of({
      read: (reference, auth) =>
        Effect.suspend(() => {
          reads.push({ reference: reference.reference, auth: auth.kind })

          if (item === 'hangs') return Effect.never

          return item === 'unreachable'
            ? Effect.fail(
                new OnePasswordReadError({
                  message: `cannot read ${reference.reference}: network unreachable`
                })
              )
            : Effect.succeed({
                hasNotes: (item.notes ?? '') !== '',
                fields: item.fields.map(field => ({
                  title: field.title,
                  kind: field.kind ?? 'concealed',
                  value: Redacted.make(field.value)
                }))
              })
        })
    })
  )

  return { layer, reads }
}
