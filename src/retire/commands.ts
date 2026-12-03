import { Console, Effect } from 'effect'
import { Command, Flag } from 'effect/cli'
import { detectAgent } from '../shared/agent.ts'
import type { DockerReport, LeasesReport, RetireResult, TeardownReport } from './domain.ts'
import { retireCheckout } from './retire.ts'

const booleanFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false))

const describeTeardown = (teardown: TeardownReport) => {
  switch (teardown.status) {
    case 'ran':
      return `${teardown.commands} command(s)`
    case 'none':
      return 'none declared'
    case 'skipped':
      return `skipped (${teardown.commands} command(s), --skip-teardown)`
    case 'failed':
      return 'failed'
    case 'not-run':
      return 'not run'
  }
}

const describeDocker = (docker: DockerReport) => {
  const removed = [
    docker.containers.length > 0
      ? `container(s) ${docker.containers.map(container => container.name).join(', ')}`
      : undefined,
    docker.volumes.length > 0 ? `volume(s) ${docker.volumes.join(', ')}` : undefined
  ].filter(part => part !== undefined)

  switch (docker.status) {
    case 'checked':
      return removed.length > 0 ? `removed ${removed.join('; ')}` : 'nothing labelled'
    case 'unchecked':
      return `unchecked (${docker.reason})`
    case 'failed':
      return removed.length > 0 ? `failed after removing ${removed.join('; ')}` : 'failed'
    case 'not-run':
      return 'not run'
  }
}

const describeLeases = (leases: LeasesReport) => {
  const released = leases.released.map(lease => `${lease.lease} (${lease.branch_name})`).join(', ')

  switch (leases.status) {
    case 'checked':
      return released === '' ? 'none recorded' : `released ${released}`
    case 'failed':
      return released === '' ? 'failed' : `failed after releasing ${released}`
    case 'not-run':
      return 'not run'
  }
}

const summary = (result: RetireResult) =>
  [
    '',
    `provision retire: ${result.status}`,
    `  checkout: ${result.checkout}`,
    `  teardown: ${describeTeardown(result.teardown)}`,
    `  docker:   ${describeDocker(result.docker)}`,
    `  leases:   ${describeLeases(result.leases)}`
  ].join('\n')

const setExitCode = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code
  })

export const retireCommand = Command.make(
  'retire',
  {
    repo: Flag.String('repo').pipe(
      Flag.withDescription('the linked worktree to retire, as its absolute canonical path')
    ),
    nonInteractive: booleanFlag('non-interactive', 'teardown commands get no terminal input'),
    skipTeardown: booleanFlag(
      'skip-teardown',
      'do not run package.json provision.teardown (when it is broken); labelled Docker resources and leases are still removed'
    ),
    json: booleanFlag(
      'json',
      'print only the result object on stdout; progress and teardown output go to stderr'
    )
  },
  options =>
    Effect.gen(function* () {
      const result = yield* retireCheckout({
        ...options,
        // Agents cannot answer prompts; teardown gets no terminal input, as with --non-interactive.
        nonInteractive: options.nonInteractive || detectAgent() !== undefined
      })

      if (options.json) yield* Console.log(JSON.stringify(result, null, 2))
      else yield* Console.log(summary(result))

      if (result.status === 'failed') {
        yield* Console.error(`provision retire: ${result.error}`)
        yield* setExitCode(2)
      }
    })
).pipe(
  Command.withDescription(
    'Before deleting a linked worktree: run package.json provision.teardown, remove Docker ' +
      'containers and volumes labelled dev.checkout=<checkout>, and release its database leases. ' +
      'Never deletes the checkout or its branch.'
  )
)
