import { Console, Effect, Option } from 'effect'
import { aiGatewayVariableKey as variableKey } from '../../shared/step-variables.ts'
import {
  decide,
  envGroups,
  environmentsHaveKeys,
  factoryError,
  groupKeyState,
  requireProject,
  writeGroup,
  type CloudflarePlatform,
  type FactoryContext
} from '../context.ts'
import { delivery, itemDestination } from '../destination.ts'
import { afterFailedWrite, ensureScopedKey } from '../scoped-key.ts'
import {
  createGatewayKey,
  deleteGatewayKey,
  listEnvRecords,
  listGatewayKeys,
  type GatewayKey
} from '../vercel-api.ts'

/** The id of the key named `name`; two keys share a name only while a rotation is unfinished. */
const keyIdNamed = (keys: ReadonlyArray<GatewayKey>, name: string) => {
  const matches = keys.filter(key => key.name === name)

  return matches.length > 1
    ? Effect.fail(
        factoryError(
          `several AI Gateway keys are named ${name} (an interrupted rotation); remove all but one ` +
            'by id (vercel ai-gateway api-keys ls), then rerun with --on-existing overwrite to replace it'
        )
      )
    : Effect.succeed(Option.map(Option.fromUndefinedOr(matches[0]), key => key.id))
}

/**
 * A Cloudflare app's keys: `<repo>` in the production item (what deploys spend), `<repo>-dev` in
 * the development item (what `provision env` pulls). A key whose value its item lacks can only be
 * rotated, and a value set by hand without a key of that name is kept unless `--on-existing` says
 * otherwise (see `ensureScopedKey`).
 */
const cloudflareGateway = (context: FactoryContext, platform: CloudflarePlatform) =>
  Effect.gen(function* () {
    const teamId = context.credentials.vercel.teamId
    const keys = yield* listGatewayKeys(teamId)
    const targets = [
      {
        name: context.names.project,
        destination: itemDestination(context, platform, 'production'),
        type: 'sensitive'
      },
      {
        name: context.names.development,
        destination: itemDestination(context, platform, 'development'),
        type: 'encrypted'
      }
    ] as const

    for (const target of targets) {
      const description = `AI Gateway key ${target.name} (${variableKey}: ${target.destination.place})`

      yield* ensureScopedKey(context, {
        description,
        existing: yield* keyIdNamed(keys, target.name),
        ...delivery(target.destination, description, [variableKey]),
        createAndWrite: Effect.gen(function* () {
          const key = yield* createGatewayKey(teamId, target.name)

          yield* target.destination
            .write([{ key: variableKey, value: key.token, type: target.type }])
            .pipe(
              Effect.tapError(error =>
                afterFailedWrite(
                  error,
                  description,
                  key.id,
                  deleteGatewayKey(teamId, key.id).pipe(
                    Effect.catch(() =>
                      Console.log(
                        `  manual: remove AI Gateway key ${target.name} (${key.id}): ${target.destination.place} refused its value and the removal failed`
                      )
                    )
                  )
                )
              )
            )
        }),
        remove: id => deleteGatewayKey(teamId, id)
      })
    }
  })

/**
 * Two AI Gateway keys on the factory's Vercel team, so each company's spend is billed apart:
 * `<repo>` for Production and Preview (Sensitive), and `<repo>-dev` for Development (plain
 * encrypted: Development cannot hold Sensitive values, and `provision env` pulls it). The `test`
 * environment gets none: end-to-end suites never call the Gateway. A Cloudflare app gets
 * {@link cloudflareGateway} instead.
 */
export const aiGatewayStep = (context: FactoryContext) =>
  Effect.gen(function* () {
    if (context.platform.kind === 'cloudflare') {
      return yield* cloudflareGateway(context, context.platform)
    }

    const teamId = context.credentials.vercel.teamId
    const handle = yield* requireProject(context)
    const targets = (groups: ReturnType<typeof envGroups>) =>
      [
        { name: context.names.project, group: groups.deployed, type: 'sensitive' },
        { name: context.names.development, group: groups.development, type: 'encrypted' }
      ] as const
    const describeKey = (target: ReturnType<typeof targets>[number]) =>
      `AI Gateway key ${target.name} (${variableKey}: ${target.group.label}${target.type === 'sensitive' ? ', Sensitive' : ''})`

    if (Option.isNone(handle)) {
      for (const target of targets(envGroups({ testEnvironmentId: undefined }))) {
        yield* Console.log(
          `  would create ${describeKey(target)} after the vercel step creates the project`
        )
      }

      return
    }

    const records = yield* listEnvRecords(teamId, handle.value.project.id)
    const keys = yield* listGatewayKeys(teamId)

    for (const target of targets(envGroups(handle.value))) {
      const description = describeKey(target)
      const existing = yield* keyIdNamed(keys, target.name)

      // A variable set from some other key: replacing it moves the spend, so it is the
      // operator's call like any existing key.
      const complete = environmentsHaveKeys(records, target.group, [variableKey])

      if (
        Option.isNone(existing) &&
        groupKeyState(records, target.group, [variableKey]) !== 'none'
      ) {
        const decision = yield* decide(
          context,
          'key',
          `${variableKey} in ${target.group.label}, set without ${description}` +
            (complete ? '' : ` (missing from part of ${target.group.label})`)
        )

        if (decision === 'reuse') {
          if (!context.dryRun && !complete) {
            return yield* factoryError(
              `${variableKey} is missing from part of ${target.group.label} and its key is unknown; rerun with --on-existing=overwrite to create ${target.name}`
            )
          }

          yield* Console.log(`  reusing ${variableKey} in ${target.group.label}`)

          continue
        }
      }

      yield* ensureScopedKey(context, {
        description,
        existing,
        store: 'Vercel',
        complete,
        createAndWrite: Effect.gen(function* () {
          const key = yield* createGatewayKey(teamId, target.name)

          yield* writeGroup(context, handle.value, target.group, [
            { key: variableKey, value: key.token, type: target.type }
          ]).pipe(
            Effect.tapError(() =>
              deleteGatewayKey(teamId, key.id).pipe(
                Effect.catch(() =>
                  Console.log(
                    `  manual: remove AI Gateway key ${target.name} (${key.id}): Vercel refused its variable and the removal failed`
                  )
                )
              )
            )
          )
        }),
        remove: id => deleteGatewayKey(teamId, id)
      })
    }
  })
