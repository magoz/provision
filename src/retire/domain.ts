import { Data } from 'effect'

export class RetireError extends Data.TaggedError('RetireError')<{
  readonly message: string
}> {}

export const fail = (message: string) => new RetireError({ message })

export interface RetireOptions {
  /** The linked worktree to retire: absolute and canonical. */
  readonly repo: string
  /** Teardown commands get no terminal input. */
  readonly nonInteractive: boolean
  /** Our own stdout carries only the JSON result; progress and teardown output go to stderr. */
  readonly json: boolean
}

/**
 * `provision.teardown`: `ran` (every command succeeded), `none` (none declared), `failed` (a
 * command failed; later steps did not run), or `not-run` (an earlier check failed).
 */
export interface TeardownReport {
  readonly status: 'ran' | 'none' | 'failed' | 'not-run'
  /** Declared commands (all of them ran when `ran`). */
  readonly commands: number
}

export interface RemovedContainer {
  readonly id: string
  readonly name: string
}

/**
 * Docker resources labelled `dev.checkout=<checkout>`. `containers` and `volumes` are what was
 * removed (when `failed`, what was removed before the failure).
 */
export type DockerReport =
  | {
      readonly status: 'checked'
      readonly containers: ReadonlyArray<RemovedContainer>
      readonly volumes: ReadonlyArray<string>
    }
  | {
      /** Docker is not installed, the daemon did not answer, or it timed out: nothing checked. */
      readonly status: 'unchecked'
      readonly reason: string
      readonly containers: ReadonlyArray<RemovedContainer>
      readonly volumes: ReadonlyArray<string>
    }
  | {
      readonly status: 'failed'
      readonly reason: string
      readonly containers: ReadonlyArray<RemovedContainer>
      readonly volumes: ReadonlyArray<string>
    }
  | {
      readonly status: 'not-run'
      readonly containers: ReadonlyArray<RemovedContainer>
      readonly volumes: ReadonlyArray<string>
    }

export interface ReleasedLease {
  readonly lease: string
  /** `already-gone`: the branch had expired or was deleted; the record was removed. */
  readonly status: 'released' | 'already-gone'
  readonly branch_name: string
  readonly branch_id: string
}

/** The checkout's recorded `provision db` leases; `released` lists what was released. */
export type LeasesReport =
  | { readonly status: 'checked'; readonly released: ReadonlyArray<ReleasedLease> }
  | {
      readonly status: 'failed'
      readonly reason: string
      readonly released: ReadonlyArray<ReleasedLease>
    }
  | { readonly status: 'not-run'; readonly released: ReadonlyArray<ReleasedLease> }

interface RetireSteps {
  /** The canonical checkout, or the requested path when it could not be validated. */
  readonly checkout: string
  readonly teardown: TeardownReport
  readonly docker: DockerReport
  readonly leases: LeasesReport
}

/**
 * The `provision retire --json` result (public contract). `retired`: every step finished (Docker
 * may be `unchecked`), so callers may delete the checkout. `failed`: keep the checkout; `error`
 * says why, the steps say what already happened, and a rerun resumes.
 */
export type RetireResult =
  | ({ readonly status: 'retired' } & RetireSteps)
  | ({ readonly status: 'failed'; readonly error: string } & RetireSteps)

export const notRun = {
  teardown: (commands: number): TeardownReport => ({ status: 'not-run', commands }),
  docker: { status: 'not-run', containers: [], volumes: [] } satisfies DockerReport,
  leases: { status: 'not-run', released: [] } satisfies LeasesReport
}
