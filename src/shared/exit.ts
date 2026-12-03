import { Runtime } from 'effect'

/**
 * The `runMain` teardown of the CLI. `runMain` exits the process itself only on a failure; after a
 * success it waits for the event loop to drain, so a promise an interrupted operation left running
 * (a 1Password SDK read that timed out keeps its connection) would hold the process open after
 * `provision env: ready`. On success this exits once stdout and stderr are flushed (pipes are
 * asynchronous on macOS), with the exit code the command set (`process.exitCode`).
 */
export const exitWhenDone: Runtime.Teardown = (exit, onExit) =>
  Runtime.defaultTeardown(exit, code => {
    if (code !== 0) return onExit(code)

    process.stdout.write('', () => {
      process.stderr.write('', () => {
        process.exit()
      })
    })
  })
