import { Context, Data, Effect, Layer, Predicate, Stream } from 'effect'
import type { PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export interface CapturedProcess {
  readonly exitCode: number
  readonly stdout: string
  /** Captured for diagnosis by the caller; never printed by this module. */
  readonly stderr: string
}

/**
 * Why a process failed: `not-found` (the executable does not exist: not installed), `failed` (it
 * could not be started, or its streams failed), or `exit` (non-zero exit; `inherit` only, since
 * `capture` returns exit codes as data).
 */
export type ProcessFailure =
  | { readonly kind: 'not-found' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'exit'; readonly exitCode: number }

export class ProcessError extends Data.TaggedError('ProcessError')<{
  readonly command: string
  readonly failure: ProcessFailure
}> {
  override get message() {
    switch (this.failure.kind) {
      case 'not-found':
        return `${this.command}: not installed`
      case 'failed':
        return `${this.command}: could not be run`
      case 'exit':
        return `${this.command}: exited with ${this.failure.exitCode}`
    }
  }
}

export interface ProcessOptions {
  readonly cwd?: string
  /** Written to stdin (capture only); keeps secrets and request bodies out of argv. */
  readonly input?: string
  /** Extra variables for this child only (secrets never enter our own environment or argv). */
  readonly env?: Readonly<Record<string, string>>
  /**
   * Inherited variables this child must not see. They are removed before `env` is applied, so a
   * name in both gets `env`'s value and never the inherited one.
   */
  readonly unsetEnv?: ReadonlyArray<string>
  /**
   * Capture only: attach stdin and stderr to our terminal so the child can prompt the operator
   * (for example `op signin`), while stdout is still captured.
   */
  readonly interactive?: boolean
  /**
   * Inherit only: the child's stdout goes to our stderr, so our own stdout stays machine-readable
   * (`--json`).
   */
  readonly stdoutToStderr?: boolean
  /** Inherit only: the child gets no terminal input, so it cannot wait for an answer. */
  readonly closeStdin?: boolean
}

/**
 * The only way this tool runs other programs. Tests replace it to script external tools while
 * delegating `git` to the real implementation.
 */
export interface ProcessRunnerShape {
  /**
   * Runs to completion and captures stdout and stderr without printing either, so tool
   * diagnostics (which may contain secrets) never reach our output. A non-zero exit is data, not
   * a failure.
   */
  readonly capture: (
    command: string,
    args: ReadonlyArray<string>,
    options?: ProcessOptions
  ) => Effect.Effect<CapturedProcess, ProcessError>
  /** Runs attached to the terminal; a non-zero exit fails. Arguments are never echoed. */
  readonly inherit: (
    command: string,
    args: ReadonlyArray<string>,
    options?: ProcessOptions
  ) => Effect.Effect<void, ProcessError>
}

export class ProcessRunner extends Context.Service<ProcessRunner, ProcessRunnerShape>()(
  'provision/ProcessRunner'
) {}

/** A spawn or stream failure, keeping only whether the executable was missing. */
const notStarted = (command: string) => (error: PlatformError.PlatformError) =>
  new ProcessError({
    command,
    failure:
      Predicate.isTagged(error.reason, 'NotFound') &&
      'syscall' in error.reason &&
      error.reason.syscall?.startsWith('spawn') === true
        ? { kind: 'not-found' }
        : { kind: 'failed' }
  })

/**
 * A child's whole environment: `inherited` without the `unset` names, then `set` on top. Undefined
 * inherited values are dropped.
 */
export const childEnvironment = (
  inherited: Readonly<Record<string, string | undefined>>,
  unset: ReadonlyArray<string>,
  set: Readonly<Record<string, string>>
) => {
  const environment: Record<string, string> = {}

  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && !unset.includes(name)) environment[name] = value
  }

  return { ...environment, ...set }
}

/** Spawn options for the child's environment: ours, extended by `env`, minus `unsetEnv`. */
const environmentOptions = (options: ProcessOptions) =>
  options.unsetEnv !== undefined
    ? {
        env: childEnvironment(process.env, options.unsetEnv, options.env ?? {}),
        extendEnv: false
      }
    : options.env === undefined
      ? {}
      : { env: options.env, extendEnv: true }

export const makeProcessRunner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  return ProcessRunner.of({
    capture: (command, args, options = {}) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, args, {
              cwd: options.cwd,
              ...environmentOptions(options),
              stdin:
                options.interactive === true
                  ? 'inherit'
                  : options.input === undefined
                    ? 'ignore'
                    : Stream.make(new TextEncoder().encode(options.input)),
              stdout: 'pipe',
              stderr: options.interactive === true ? 'inherit' : 'pipe'
            })
          )

          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              options.interactive === true
                ? Effect.succeed('')
                : Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode
            ],
            { concurrency: 3 }
          )

          return { exitCode, stdout, stderr } satisfies CapturedProcess
        })
      ).pipe(Effect.mapError(notStarted(command))),
    inherit: (command, args, options = {}) =>
      Effect.scoped(
        Effect.gen(function* () {
          const toStderr = options.stdoutToStderr === true
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, args, {
              cwd: options.cwd,
              ...environmentOptions(options),
              stdin: options.closeStdin === true ? 'ignore' : 'inherit',
              stdout: toStderr ? 'pipe' : 'inherit',
              stderr: 'inherit'
            })
          )

          const [, exitCode] = yield* Effect.all(
            [
              toStderr
                ? Stream.runForEach(handle.stdout, chunk =>
                    Effect.sync(() => {
                      process.stderr.write(chunk)
                    })
                  )
                : Effect.void,
              handle.exitCode
            ],
            { concurrency: 2 }
          )

          return exitCode
        })
      ).pipe(
        Effect.mapError(notStarted(command)),
        Effect.flatMap(exitCode =>
          exitCode === 0
            ? Effect.void
            : Effect.fail(new ProcessError({ command, failure: { kind: 'exit', exitCode } }))
        )
      )
  })
})

export const ProcessRunnerLive = Layer.effect(ProcessRunner, makeProcessRunner)

export const capture = (command: string, args: ReadonlyArray<string>, options?: ProcessOptions) =>
  Effect.gen(function* () {
    return yield* (yield* ProcessRunner).capture(command, args, options)
  })

export const inherit = (command: string, args: ReadonlyArray<string>, options?: ProcessOptions) =>
  Effect.gen(function* () {
    return yield* (yield* ProcessRunner).inherit(command, args, options)
  })
