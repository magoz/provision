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
  | { readonly kind: 'missing' }
  | { readonly kind: 'unrunnable' }
  | { readonly kind: 'timeout' }

/** Runs `docker`, never failing: a missing or unrunnable binary, or a timeout, is data. */
const docker = (args: ReadonlyArray<string>, timeout: Duration.Duration) =>
  capture('docker', args).pipe(
    Effect.map((result): DockerCall => ({ kind: 'answered', result })),
    Effect.catchTag('ProcessError', error =>
      Effect.succeed<DockerCall>(
        error.failure.kind === 'not-found' ? { kind: 'missing' } : { kind: 'unrunnable' }
      )
    ),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.succeed<DockerCall>({ kind: 'timeout' })
    })
  )

const failed = (
  reason: string,
  containers: ReadonlyArray<RemovedContainer>,
  volumes: ReadonlyArray<string>
): DockerReport => ({ status: 'failed', reason, containers, volumes })

const unchecked = (reason: string): DockerReport => ({
  status: 'unchecked',
  reason,
  containers: [],
  volumes: []
})

const parseLines = <A>(stdout: string, decode: (line: string) => Option.Option<A>) => {
  const lines = stdout.split('\n').filter(line => line.trim() !== '')
  const decoded = lines.map(decode)

  return decoded.every(Option.isSome) ? Option.some(decoded.map(line => line.value)) : Option.none()
}

const succeeded = (call: DockerCall) => call.kind === 'answered' && call.result.exitCode === 0

/** Whether a listing answered usably; anything else, once the daemon answered, is a failure. */
const listed = (call: DockerCall) =>
  call.kind === 'answered' && call.result.exitCode === 0
    ? Option.some(call.result.stdout)
    : Option.none<string>()

/**
 * Removes the containers (with their anonymous volumes) and then the named volumes labelled
 * `dev.checkout=<checkout>`, matching the label value exactly: a checkout's labels never match its
 * parent, sibling, or child paths.
 *
 * Docker is `unchecked` (not a failure) only when it is unavailable: not installed, not runnable,
 * or its daemon does not answer `docker version` (not running, socket permissions, timeout). Once
 * the daemon answers, a failed or unreadable listing, or any removal that fails, is `failed`.
 * Each container and volume is removed on its own, so the report lists exactly what went, and the
 * reason names what did not.
 */
export const removeCheckoutDocker = (checkout: string) =>
  Effect.gen(function* () {
    const probe = yield* docker(['version', '--format', '{{json .Server.Version}}'], listTimeout)

    switch (probe.kind) {
      case 'missing':
        return unchecked('docker is not installed')
      case 'unrunnable':
        return unchecked('docker could not be run')
      case 'timeout':
        return unchecked('the Docker daemon did not answer in time')
      case 'answered':
        // The CLI exits non-zero when it cannot reach the daemon (not running, socket permissions).
        if (probe.result.exitCode !== 0) return unchecked('the Docker daemon did not answer')
    }

    const filter = ['--filter', `label=${checkoutLabel}`]

    const containerOutput = listed(
      yield* docker(
        ['ps', '--all', '--no-trunc', ...filter, '--format', containerFormat],
        listTimeout
      )
    )

    if (Option.isNone(containerOutput)) return failed('docker could not list containers', [], [])

    const containerLines = parseLines(
      containerOutput.value,
      Schema.decodeUnknownOption(ContainerLine)
    )

    if (Option.isNone(containerLines)) {
      return failed('docker answered an unreadable container list', [], [])
    }

    const volumeOutput = listed(
      yield* docker(['volume', 'ls', ...filter, '--format', volumeFormat], listTimeout)
    )

    if (Option.isNone(volumeOutput)) return failed('docker could not list volumes', [], [])

    const volumeLines = parseLines(volumeOutput.value, Schema.decodeUnknownOption(VolumeLine))

    if (Option.isNone(volumeLines)) {
      return failed('docker answered an unreadable volume list', [], [])
    }

    const labelledContainers = containerLines.value
      .filter(([, , label]) => label === checkout)
      .map(([id, name]): RemovedContainer => ({ id, name }))

    const labelledVolumes = volumeLines.value
      .filter(([, label]) => label === checkout)
      .map(([name]) => name)

    const containers: Array<RemovedContainer> = []
    const keptContainers: Array<string> = []

    for (const container of labelledContainers) {
      const removed = yield* docker(['rm', '--force', '--volumes', container.id], removeTimeout)

      if (succeeded(removed)) containers.push(container)
      else keptContainers.push(container.name)
    }

    const volumes: Array<string> = []
    const keptVolumes: Array<string> = []

    for (const volume of labelledVolumes) {
      const removed = yield* docker(['volume', 'rm', volume], removeTimeout)

      if (succeeded(removed)) volumes.push(volume)
      else keptVolumes.push(volume)
    }

    const problems = [
      keptContainers.length > 0 ? `docker rm failed for ${keptContainers.join(', ')}` : undefined,
      keptVolumes.length > 0 ? `docker volume rm failed for ${keptVolumes.join(', ')}` : undefined
    ].filter(problem => problem !== undefined)

    if (problems.length > 0) return failed(problems.join('; '), containers, volumes)

    const report: DockerReport = { status: 'checked', containers, volumes }

    return report
  })
