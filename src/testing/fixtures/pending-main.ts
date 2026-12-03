// A main program that succeeds while a promise it gave up on (like a timed-out 1Password SDK
// read) is still pending; `exit.test.ts` runs it in a child process.
import { NodeRuntime } from '@effect/platform-node'
import { Console, Effect } from 'effect'
import { exitWhenDone } from '../../shared/exit.ts'

const pending = Effect.tryPromise(() => new Promise(resolve => setTimeout(resolve, 60_000)))

Effect.gen(function* () {
  yield* pending.pipe(Effect.timeoutOrElse({ duration: '50 millis', orElse: () => Effect.void }))
  yield* Console.log('ready')
  process.exitCode = Number(process.argv[2] ?? '0')
}).pipe(NodeRuntime.runMain({ teardown: exitWhenDone }))
