import { Console, Effect, Option, Result } from 'effect'
import type { Lease } from '../db/domain.ts'
import { allLeasesStrict } from '../db/lease.ts'
import { loadGlobalConfig, loadWorktreeConfig, type SandboxConfig } from '../db/config.ts'
import { releaseLease } from '../db/operations.ts'
import { ensureLeaseProfile } from '../db/policy.ts'
import {
  acquireCheckoutLock,
  checkoutLockPath,
  releaseCheckoutLock,
  type CheckoutLockError
} from '../shared/checkout-lock.ts'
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
import { readSavedProfiles, removeSavedProfiles, saveProfiles } from './release-profiles.ts'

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

/**
 * The `provision db` leases recorded for exactly this checkout path, in name order, from a strict
 * read of every record: one that cannot be read could belong to this checkout.
 */
const checkoutLeases = (checkout: string) =>
  allLeasesStrict.pipe(
    Effect.map(leases =>
      leases
        .filter(lease => lease.worktree === checkout)
        .toSorted((a, b) => a.leaseName.localeCompare(b.leaseName))
    )
  )

/**
 * The Neon profile that releases `lease`, resolved lazily and each candidate checked against it:
 * the one in its config env file; else the one a previous run saved from that file before its
 * teardown removed it; else, only when the env file declares no profile at all, global auth. The
 * saved profile goes before global auth because it is the lease's own, and global credentials
 * (for example the macOS keychain) are never read when it suffices.
 */
const releaseConfig = (lease: Lease, saved: ReadonlyMap<string, SandboxConfig>) =>
  Effect.gen(function* () {
    const local = yield* Effect.result(
      loadWorktreeConfig(lease.configEnvFile).pipe(
        Effect.tap(config =>
          Option.isSome(config) ? ensureLeaseProfile(config.value, lease) : Effect.void
        )
      )
    )

    if (Result.isSuccess(local) && Option.isSome(local.success)) return local.success.value

    const fallback = saved.get(lease.leaseName)

    if (fallback !== undefined) {
      yield* ensureLeaseProfile(fallback, lease)

      return fallback
    }

    if (Result.isFailure(local)) return yield* Effect.fail(local.failure)

    const global = yield* loadGlobalConfig
    yield* ensureLeaseProfile(global, lease)

    return global
  }).pipe(
    Effect.mapError(error =>
      refuse(
        'lease-config',
        `cannot resolve the Neon profile that releases lease ${lease.leaseName}: ${error.message}`
      )
    )
  )

/**
 * Before anything changes: the checkout's leases (strictly) and the profile releasing each one,
 * saved (0600, in the checkout's Git directory) so a rerun can release them after teardown removed
 * `.env.local`. Refuses when ownership or a profile cannot be established. With no lease recorded,
 * any state an earlier run saved is stale and removed.
 */
const prepareLeases = (checkout: string) =>
  Effect.gen(function* () {
    const leases = yield* checkoutLeases(checkout).pipe(
      Effect.mapError(error => refuse('lease-records', error.message))
    )
    const configs = new Map<string, SandboxConfig>()

    if (leases.length === 0) {
      yield* removeSavedProfiles(checkout)

      return configs
    }

    const saved = yield* readSavedProfiles(checkout)

    for (const lease of leases) configs.set(lease.leaseName, yield* releaseConfig(lease, saved))

    yield* saveProfiles(checkout, configs)

    return configs
  })

/**
 * Releases every lease recorded for the checkout now (with the prepared profiles; one recorded
 * since resolves its own), then verifies with a final strict scan that none is left, and deletes
 * the saved profiles.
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

    const remaining = yield* Effect.result(checkoutLeases(checkout))

    if (Result.isFailure(remaining)) {
      return failed(`cannot verify that no lease remains: ${remaining.failure.message}`)
    }

    if (remaining.success.length > 0) {
      return failed(
        `lease ${remaining.success.map(lease => lease.leaseName).join(', ')} appeared while retiring; rerun`
      )
    }

    const cleaned = yield* Effect.result(removeSavedProfiles(checkout))

    if (Result.isFailure(cleaned)) return failed(cleaned.failure.message)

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

/** Every step under the lock; never fails, a failure is a `failed` result. */
const retireSteps = (
  checkout: string,
  teardownCommands: ReadonlyArray<string>,
  options: RetireOptions
) =>
  Effect.gen(function* () {
    const declared = teardownCommands.length
    const leaseConfigs = yield* Effect.result(prepareLeases(checkout))

    if (Result.isFailure(leaseConfigs)) {
      return failure(checkout, leaseConfigs.failure.reason, leaseConfigs.failure.message, {
        teardown: notRun.teardown(declared)
      })
    }

    const teardown = yield* runTeardown(checkout, teardownCommands, options)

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

/**
 * The reverse of `provision env`, run before a linked worktree is deleted. Under the same
 * per-checkout lock as `env` (acquired with its release registered atomically), in this order:
 * 0. the checkout's leases, read strictly, and the Neon profile releasing each, saved for reruns;
 * 1. `provision.teardown`, while everything still exists, so the repository can stop its own
 *    processes and dependants cleanly (for example `docker compose down` or a dev server);
 * 2. Docker containers and named volumes labelled `dev.checkout=<checkout>`, which catches what
 *    teardown left (or repositories without one);
 * 3. every `provision db` lease recorded for the checkout, last: remote, and bounded by its TTL if
 *    an earlier step stops the run; then a final scan that none is left.
 *
 * Fails closed: the checkout must be a canonical linked worktree, configuration, lease ownership,
 * and the profile releasing every lease are established before any change, and the first failed
 * step stops the run. Every step is idempotent and the profiles survive teardown, so a rerun
 * (with or without `--skip-teardown`) resumes. Never deletes the checkout or its branch.
 */
export const retireCheckout = (options: RetireOptions) =>
  Effect.gen(function* () {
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
    // Only the lock's typed failure is captured; a defect while unlocking stays a defect.
    let unlocked: Result.Result<void, CheckoutLockError> = Result.succeed(undefined)

    const locked = yield* Effect.result(
      Effect.acquireUseRelease(
        acquireCheckoutLock(checkout, lockDirectory, 'retire'),
        () => retireSteps(checkout, config.teardown, options),
        lock =>
          Effect.result(releaseCheckoutLock(lock)).pipe(
            Effect.map(result => {
              unlocked = result
            })
          )
      )
    )

    if (Result.isFailure(locked)) {
      return failure(
        checkout,
        locked.failure.reason === 'held' ? 'locked' : 'lock-failed',
        locked.failure.message,
        { teardown: notRun.teardown(config.teardown.length) }
      )
    }

    const result = locked.success

    if (Result.isSuccess(unlocked)) return result

    const unlockError = unlocked.failure.message

    if (result.status === 'retired') {
      const failedUnlock: RetireResult = {
        ...result,
        status: 'failed',
        reason: 'unlock-failed',
        error: unlockError
      }

      return failedUnlock
    }

    // The step's failure stays the reason; the lock left behind is reported with it.
    const failedBoth: RetireResult = {
      ...result,
      error: `${result.error}; also ${unlockError}`
    }

    return failedBoth
  })
