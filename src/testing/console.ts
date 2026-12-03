import { Console, Effect } from 'effect'

export interface CapturedOutput {
  readonly stdout: ReadonlyArray<string>
  readonly stderr: ReadonlyArray<string>
}

const recordInto =
  (lines: Array<string>) =>
  (...values: ReadonlyArray<unknown>) => {
    lines.push(values.map(String).join(' '))
  }

/** Runs `effect`, collecting the lines it prints through `Console` instead of printing them. */
export const captureOutput = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const stdout: Array<string> = []
    const stderr: Array<string> = []
    const console = yield* Console.Console

    yield* effect.pipe(
      Effect.provideService(Console.Console, {
        ...console,
        log: recordInto(stdout),
        error: recordInto(stderr)
      })
    )

    return { stdout, stderr } satisfies CapturedOutput
  })
