import { Console, Effect, FileSystem, Option, Result } from 'effect'
import { allLeases } from '../db/lease.ts'
import type { SandboxConfig } from '../db/config.ts'
import { releaseLease, resolveReleaseConfig } from '../db/operations.ts'
import { acquireCheckoutLock, checkoutLockPath } from '../env/paths.ts'
import { inherit } from '../shared/process.ts'
import { readRepoConfig } from '../shared/repo-config.ts'
import { resolveRetiredCheckout } from './checkout.ts'
import { removeCheckoutDocker } from './docker.ts'
import {
  notRun,
  refuse,
  type DockerReport,
  type LeasesReport,
  type ReleasedLease,
  type RetireOptions,
  type RetireReason,
  type RetireResult,
  type TeardownReport
} from './domain.ts'

/** Progress lines: stdout normally, stderr with `--json` so stdout holds only the result. */
const progress = (json: boolean, line: string) =>
  json ? Console.error(`provision retire: ${line}`) : Console.log(`provision retire: ${line}`)

/**
 * Runs `provision.teardown` in order from the checkout root through the user's shell (as `env`
 * runs setup), stopping at the first failure.
 */
const runTeardown = (checkout: string, commands: ReadonlyArray<string>, options: RetireOptions) =>
  Effect.gen(function* () {
    if (commands.length === 0) {
      const none: TeardownReport = { status: 'none', commands: 0 }

      return { report: none, error: Option.none<string>() }
    }

    if (options.skipTeardown) {
      yield* progress(options.json, `teardown: skipped ${commands.length} command(s)`)
      const skipped: TeardownReport = { status: 'skipped', commands: commands.length }

      return { report: skipped, error: Option.none<string>() }
    }

    for (const command of commands) {
      yield* progress(options.json, `teardown: ${command}`)

      const ran = yield* Effect.result(
        inherit(process.env.SHELL ?? '/bin/sh', ['-lc', command], {
          cwd: checkout,
          stdoutToStderr: options.json,
          closeStdin: options.nonInteractive
        })
      )

      if (Result.isFailure(ran)) {
        const failed: TeardownReport = { status: 'failed', commands: commands.length }

        return {
          report: failed,
          error: Option.some(`teardown command failed (${ran.failure.message}): ${command}`)
        }
      }
    }

    const ran: TeardownReport = { status: 'ran', commands: commands.length }

    return { report: ran, error: Option.none<string>() }
  })

/** The `provision db` leases recorded for exactly this checkout path, in name order. */
const checkoutLeases = (checkout: string) =>
  allLeases.pipe(Effect.map(leases => leases.filter(lease => lease.worktree === checkout)))

/**
 * Resolves the Neon profile that releases each of the checkout's leases before anything changes,
 * because teardown may remove the checkout's `.env.local` that holds it. Refuses when any cannot
 * be resolved, so a lease is never stranded by a teardown that already ran.
 */
const resolveLeaseConfigs = (checkout: string) =>
  Effect.gen(function* () {
    const configs = new Map<string, SandboxConfig>()

    for (const lease of yield* checkoutLeases(checkout)) {
      const config = yield* resolveReleaseConfig(lease).pipe(
        Effect.mapError(error =>
          refuse(
            'lease-config',
            `cannot resolve the Neon profile that releases lease ${lease.leaseName}: ${error.message}`
          )
        )
      )

      configs.set(lease.leaseName, config)
    }

    return configs
  }).pipe(
    Effect.catchTag('LeaseError', error =>
      Effect.fail(refuse('lease-config', `cannot read lease records: ${error.message}`))
    )
  )

/**
 * Releases every `provision db` lease recorded for exactly this checkout path, in name order, with
 * the profiles resolved before teardown (a lease recorded since then resolves its own).
 */
const releaseCheckoutLeases = (checkout: string, configs: ReadonlyMap<string, SandboxConfig>) =>
  Effect.gen(function* () {
    const released: Array<ReleasedLease> = []

    const failed = (reason: string): LeasesReport => ({
      status: 'failed',
      reason,
      released: [...released]
    })

    const listed = yield* Effect.result(checkoutLeases(checkout))

    if (Result.isFailure(listed)) return failed(listed.failure.message)

    for (const { leaseName } of listed.success) {
      const config = configs.get(leaseName)

      const outcome = yield* Effect.result(
        releaseLease({
          worktree: Option.some(checkout),
          leaseName,
          keepEnv: false,
          ...(config === undefined ? {} : { config })
        })
      )

      if (Result.isFailure(outcome)) {
        return failed(`cannot release lease ${leaseName}: ${outcome.failure.message}`)
      }

      const result = outcome.success

      if (result.status !== 'none') {
        released.push({
          lease: result.lease,
          status: result.status,
          branch_name: result.branch_name,
          branch_id: result.branch_id
        })
      }
    }

    const checked: LeasesReport = { status: 'checked', released }

    return checked
  })

/** The steps a failed run reached; the rest are `not-run`. */
interface ReachedSteps {
  readonly teardown: TeardownReport
  readonly docker?: DockerReport
  readonly leases?: LeasesReport
}

const failure = (
  checkout: string,
  reason: RetireReason,
  error: string,
  steps: ReachedSteps
): RetireResult => ({
  status: 'failed',
  checkout,
  teardown: steps.teardown,
  docker: steps.docker ?? notRun.docker,
  leases: steps.leases ?? notRun.leases,
  reason,
  error
})

/**
 * The reverse of `provision env`, run before a linked worktree is deleted. Under the same
 * per-checkout lock as `env`, in this order:
 * 1. `provision.teardown`, while everything still exists, so the repository can stop its own
 *    processes and dependants cleanly (for example `docker compose down` or a dev server);
 * 2. Docker containers and named volumes labelled `dev.checkout=<checkout>`, which catches what
 *    teardown left (or repositories without one);
 * 3. every `provision db` lease recorded for the checkout, last: remote, and bounded by its TTL if
 *    an earlier step stops the run.
 *
 * Fails closed: the checkout must be a canonical linked worktree, configuration and the Neon
 * profile releasing every lease are resolved before any change, and the first failed step stops
 * the run. Every step is idempotent, so a
 * rerun resumes. Never deletes the checkout or its branch.
 */
export const retireCheckout = (options: RetireOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const prepared = yield* Effect.result(
      Effect.gen(function* () {
        const checkout = yield* resolveRetiredCheckout(options.repo)

        const config = yield* readRepoConfig(checkout).pipe(
          Effect.mapError(error => refuse('invalid-config', error.message))
        )

        const lockDirectory = yield* checkoutLockPath(checkout).pipe(
          Effect.mapError(error => refuse('not-git', error.message))
        )

        return { checkout, config, lockDirectory }
      })
    )

    if (Result.isFailure(prepared)) {
      return failure(options.repo, prepared.failure.reason, prepared.failure.message, {
        teardown: notRun.teardown(0)
      })
    }

    const { checkout, config, lockDirectory } = prepared.success
    const declared = config.teardown.length
    const locked = yield* Effect.result(acquireCheckoutLock(checkout, lockDirectory))

    if (Result.isFailure(locked)) {
      return failure(checkout, 'locked', locked.failure.message, {
        teardown: notRun.teardown(declared)
      })
    }

    let lockReleased = true

    const steps = Effect.gen(function* () {
      const leaseConfigs = yield* Effect.result(resolveLeaseConfigs(checkout))

      if (Result.isFailure(leaseConfigs)) {
        return failure(checkout, leaseConfigs.failure.reason, leaseConfigs.failure.message, {
          teardown: notRun.teardown(declared)
        })
      }

      const teardown = yield* runTeardown(checkout, config.teardown, options)

      if (Option.isSome(teardown.error)) {
        return failure(checkout, 'teardown-failed', teardown.error.value, {
          teardown: teardown.report
        })
      }

      const docker: DockerReport = yield* removeCheckoutDocker(checkout)

      if (docker.status === 'failed') {
        return failure(checkout, 'docker-failed', `docker: ${docker.reason}`, {
          teardown: teardown.report,
          docker
        })
      }

      const leases = yield* releaseCheckoutLeases(checkout, leaseConfigs.success)

      if (leases.status === 'failed') {
        return failure(checkout, 'leases-failed', `leases: ${leases.reason}`, {
          teardown: teardown.report,
          docker,
          leases
        })
      }

      const retired: RetireResult = {
        status: 'retired',
        checkout,
        teardown: teardown.report,
        docker,
        leases
      }

      return retired
    })

    const result = yield* steps.pipe(
      Effect.ensuring(
        fs.remove(locked.success, { recursive: true }).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              lockReleased = false
            })
          )
        )
      )
    )

    if (!lockReleased && result.status === 'retired') {
      const unlocked: RetireResult = {
        ...result,
        status: 'failed',
        reason: 'unlock-failed',
        error: `cannot release provision lock ${locked.success}`
      }

      return unlocked
    }

    return result
  })
