import { NodeServices } from '@effect/platform-node'
import { Effect, Layer } from 'effect'
import {
  makeProcessRunner,
  ProcessError,
  ProcessRunner,
  type CapturedProcess,
  type ProcessOptions
} from '../shared/process.ts'

/**
 * A scripted answer; omitted output fields default to empty. `notStarted` makes the command fail
 * as if it were not installed.
 */
export type ScriptResult = Partial<CapturedProcess> & { readonly notStarted?: true }

export interface Invocation {
  readonly mode: 'capture' | 'inherit'
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string | undefined
  readonly input: string | undefined
  readonly env: Readonly<Record<string, string>> | undefined
  readonly interactive: boolean
  readonly stdoutToStderr: boolean
  readonly closeStdin: boolean
}

/**
 * Scripts external tools for tests. `git` always runs for real; every other command is recorded
 * and answered by `script`, which returns captured output (or `undefined` for empty success).
 * Throwing from `script` fails the invocation with a non-zero exit.
 */
export const scriptedProcessLayer = (
  script: (
    invocation: Invocation
  ) => Effect.Effect<ScriptResult | undefined> | ScriptResult | undefined,
  invocations: Array<Invocation>
) => {
  const answer = (invocation: Invocation) => {
    invocations.push(invocation)

    return Effect.suspend(() => {
      const result = script(invocation)

      return Effect.isEffect(result) ? result : Effect.succeed(result)
    }).pipe(
      Effect.catchDefect(() => Effect.succeed<ScriptResult>({ exitCode: 1 })),
      Effect.flatMap(result =>
        result?.notStarted === true
          ? Effect.fail(new ProcessError({ command: invocation.command, exitCode: undefined }))
          : Effect.succeed<CapturedProcess>({
              exitCode: result?.exitCode ?? 0,
              stdout: result?.stdout ?? '',
              stderr: result?.stderr ?? ''
            })
      )
    )
  }

  const run = (
    mode: Invocation['mode'],
    command: string,
    args: ReadonlyArray<string>,
    options: ProcessOptions = {}
  ) =>
    answer({
      mode,
      command,
      args,
      cwd: options.cwd,
      input: options.input,
      env: options.env,
      interactive: options.interactive === true,
      stdoutToStderr: options.stdoutToStderr === true,
      closeStdin: options.closeStdin === true
    })

  return Layer.effect(
    ProcessRunner,
    Effect.gen(function* () {
      const live = yield* makeProcessRunner

      return ProcessRunner.of({
        capture: (command, args, options) =>
          command === 'git'
            ? live.capture(command, args, options)
            : run('capture', command, args, options),
        inherit: (command, args, options) =>
          command === 'git'
            ? live.inherit(command, args, options)
            : run('inherit', command, args, options).pipe(
                Effect.flatMap(result =>
                  result.exitCode === 0
                    ? Effect.void
                    : Effect.fail(new ProcessError({ command, exitCode: result.exitCode }))
                )
              )
      })
    })
  ).pipe(Layer.provideMerge(NodeServices.layer))
}
