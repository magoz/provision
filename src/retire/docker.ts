import { Duration, Effect, Option, Schema } from 'effect'
import { capture, type CapturedProcess } from '../shared/process.ts'
import type { DockerReport, RemovedContainer } from './domain.ts'

/**
 * The label whose value is the absolute canonical path of the checkout a container or named volume
 * belongs to. Repositories set it on everything their setup creates per checkout.
 */
export const checkoutLabel = 'dev.checkout'

const listTimeout = Duration.seconds(30)
const removeTimeout = Duration.minutes(2)

/** One JSON array per line, so names and label values never need splitting. */
const containerFormat = `[{{json .ID}},{{json .Names}},{{json (.Label "${checkoutLabel}")}}]`
const volumeFormat = `[{{json .Name}},{{json (.Label "${checkoutLabel}")}}]`

const ContainerLine = Schema.fromJsonString(
  Schema.Tuple([Schema.NonEmptyString, Schema.String, Schema.String])
)

const VolumeLine = Schema.fromJsonString(Schema.Tuple([Schema.NonEmptyString, Schema.String]))

type DockerCall =
  | { readonly kind: 'answered'; readonly result: CapturedProcess }
  | { readonly kind: 'unavailable'; readonly reason: string }

/** Runs `docker`, never failing: a missing binary or a timeout is `Unavailable`. */
const docker = (args: ReadonlyArray<string>, timeout: Duration.Duration) =>
  capture('docker', args).pipe(
    Effect.map((result): DockerCall => ({ kind: 'answered', result })),
    Effect.catchTag('ProcessError', () =>
      Effect.succeed<DockerCall>({ kind: 'unavailable', reason: 'docker could not be started' })
    ),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.succeed<DockerCall>({ kind: 'unavailable', reason: 'docker did not answer in time' })
    })
  )

const failed = (
  reason: string,
  containers: ReadonlyArray<RemovedContainer>,
  volumes: ReadonlyArray<string>
): DockerReport => ({ status: 'failed', reason, containers, volumes })

const parseLines = <A>(stdout: string, decode: (line: string) => Option.Option<A>) => {
  const lines = stdout.split('\n').filter(line => line.trim() !== '')
  const decoded = lines.map(decode)

  return decoded.every(Option.isSome) ? Option.some(decoded.map(line => line.value)) : Option.none()
}

/**
 * Removes the containers (with their anonymous volumes) and then the named volumes labelled
 * `dev.checkout=<checkout>`, matching the label value exactly: a checkout's labels never match its
 * parent, sibling, or child paths. Docker being unavailable is `unchecked`, not a failure; once
 * Docker answers, anything it cannot list or remove fails.
 */
export const removeCheckoutDocker = (checkout: string) =>
  Effect.gen(function* () {
    const filter = ['--filter', `label=${checkoutLabel}`]

    const listedContainers = yield* docker(
      ['ps', '--all', '--no-trunc', ...filter, '--format', containerFormat],
      listTimeout
    )

    if (listedContainers.kind === 'unavailable') {
      const report: DockerReport = {
        status: 'unchecked',
        reason: listedContainers.reason,
        containers: [],
        volumes: []
      }

      return report
    }

    // The CLI exits non-zero when it cannot reach the daemon (not running, socket permissions).
    if (listedContainers.result.exitCode !== 0) {
      const report: DockerReport = {
        status: 'unchecked',
        reason: 'the Docker daemon did not answer',
        containers: [],
        volumes: []
      }

      return report
    }

    const containerLines = parseLines(
      listedContainers.result.stdout,
      Schema.decodeUnknownOption(ContainerLine)
    )

    if (Option.isNone(containerLines)) {
      return failed('docker answered an unreadable container list', [], [])
    }

    const listedVolumes = yield* docker(
      ['volume', 'ls', ...filter, '--format', volumeFormat],
      listTimeout
    )

    if (listedVolumes.kind === 'unavailable' || listedVolumes.result.exitCode !== 0) {
      return failed('docker could not list volumes', [], [])
    }

    const volumeLines = parseLines(
      listedVolumes.result.stdout,
      Schema.decodeUnknownOption(VolumeLine)
    )

    if (Option.isNone(volumeLines)) {
      return failed('docker answered an unreadable volume list', [], [])
    }

    const containers = containerLines.value
      .filter(([, , label]) => label === checkout)
      .map(([id, name]): RemovedContainer => ({ id, name }))

    const volumes = volumeLines.value
      .filter(([, label]) => label === checkout)
      .map(([name]) => name)

    if (containers.length > 0) {
      const removed = yield* docker(
        ['rm', '--force', '--volumes', ...containers.map(container => container.id)],
        removeTimeout
      )

      if (removed.kind === 'unavailable' || removed.result.exitCode !== 0) {
        return failed(
          `docker rm failed for ${containers.map(container => container.name).join(', ')}`,
          [],
          []
        )
      }
    }

    if (volumes.length > 0) {
      const removed = yield* docker(['volume', 'rm', ...volumes], removeTimeout)

      if (removed.kind === 'unavailable' || removed.result.exitCode !== 0) {
        return failed(`docker volume rm failed for ${volumes.join(', ')}`, containers, [])
      }
    }

    const report: DockerReport = { status: 'checked', containers, volumes }

    return report
  })
