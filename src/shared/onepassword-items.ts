import { Context, Data, Effect, FileSystem, Layer, Redacted } from 'effect'
import { readPackageInfo } from '../package-info.ts'
import type { resolvePullAuth } from './dev-token.ts'
import type { ItemReference } from './repo-config.ts'

/** One field of a development-values item, narrowed to what `provision env` needs. */
export interface DevItemField {
  readonly title: string
  readonly kind: 'text' | 'concealed' | 'other'
  readonly value: Redacted.Redacted<string>
}

export interface DevItem {
  readonly fields: ReadonlyArray<DevItemField>
  readonly hasNotes: boolean
}

export class OnePasswordReadError extends Data.TaggedError('OnePasswordReadError')<{
  readonly message: string
}> {}

/** Credentials that can read an item: a service-account token or the macOS desktop app. */
export type ItemAuth = Exclude<
  Effect.Success<typeof resolvePullAuth>,
  { readonly kind: 'none' | 'discovery-failed' }
>

/**
 * Reads 1Password items for development values. The live layer uses `@1password/sdk` (loaded only
 * when an item is read); tests replace it with a fake.
 */
export class OnePasswordItems extends Context.Service<
  OnePasswordItems,
  {
    readonly read: (
      reference: ItemReference,
      auth: ItemAuth
    ) => Effect.Effect<DevItem, OnePasswordReadError>
  }
>()('provision/OnePasswordItems') {}

/**
 * The SDK's message, first line only, bounded, with anything token-shaped removed. It names
 * vaults or items at most, never field values (the SDK does not echo them).
 */
const describeFailure = (cause: unknown) => {
  const text = cause instanceof Error ? cause.message : String(cause)
  const line = (text.split('\n')[0] ?? '').replaceAll(/ops_\S+/g, '[token]').trim()

  return line.length > 200 ? `${line.slice(0, 200)}…` : line || 'unknown error'
}

/** The single match by ID, else by exact title; several matches by title are ambiguous. */
export const pickReference = <A extends { readonly id: string; readonly title: string }>(
  candidates: ReadonlyArray<A>,
  wanted: string,
  what: 'vault' | 'item'
) => {
  const ids = candidates.filter(candidate => candidate.id === wanted)
  const matches = ids.length ? ids : candidates.filter(candidate => candidate.title === wanted)
  if (matches.length > 1) {
    const hint = what === 'vault' ? 'pin provision.envAccount' : 'use its ID'
    throw new Error(`${what} ${wanted} is ambiguous; ${hint}`)
  }
  const [only] = matches

  if (only === undefined)
    throw new Error(`${what} ${wanted} not found or not shared with this account`)

  return only
}

const makeOnePasswordItems = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return OnePasswordItems.of({
    read: (reference, auth) =>
      Effect.gen(function* () {
        const info = yield* readPackageInfo.pipe(Effect.provideService(FileSystem.FileSystem, fs))

        return yield* Effect.tryPromise({
          try: async (): Promise<DevItem> => {
            const sdk = await import('@1password/sdk')
            const credentials = auth.kind === 'named' ? auth.accounts : [auth]
            // Resolve across vault metadata first. Never look for an item in a second account.
            const lists = await Promise.all(
              credentials.map(async credential => {
                const client = await sdk.createClient({
                  auth:
                    'token' in credential
                      ? Redacted.value(credential.token)
                      : new sdk.DesktopAuth(credential.account),
                  integrationName: 'provision',
                  integrationVersion: info.version
                })
                const vaults = await client.vaults.list()
                return vaults.map(({ id, title }) => ({ id, title, client }))
              })
            )
            const vault = pickReference(lists.flat(), reference.vault, 'vault')
            const { client } = vault
            const overview = pickReference(
              await client.items.list(vault.id, {
                type: 'ByState',
                content: { active: true, archived: false }
              }),
              reference.item,
              'item'
            )
            const item = await client.items.get(vault.id, overview.id)

            return {
              hasNotes: item.notes.trim() !== '',
              fields: item.fields.map(field => ({
                title: field.title,
                kind:
                  field.fieldType === sdk.ItemFieldType.Concealed
                    ? 'concealed'
                    : field.fieldType === sdk.ItemFieldType.Text
                      ? 'text'
                      : 'other',
                value: Redacted.make(field.value)
              }))
            }
          },
          catch: cause =>
            new OnePasswordReadError({
              message: `cannot read ${reference.reference}: ${describeFailure(cause)}`
            })
        })
      }).pipe(
        Effect.catchTag('PackageInfoError', error =>
          Effect.fail(new OnePasswordReadError({ message: error.message }))
        )
      )
  })
})

export const OnePasswordItemsLive = Layer.effect(OnePasswordItems, makeOnePasswordItems)
