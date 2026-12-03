import { Console, Effect } from 'effect'
import { detectAgent } from '../shared/agent.ts'

const shellSafe = /^[\w/.,:=@%+-]+$/

export const shellQuote = (value: string) =>
  shellSafe.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`

export interface ApprovalRequired {
  readonly status: 'approval_required'
  readonly reason: string
  readonly hint: string
  /** Commands for the human to run, verbatim, in their own terminal. */
  readonly next: ReadonlyArray<string>
}

/** Why a command is human-only, and what the agent should tell the human. */
export interface HumanOnlyReason {
  readonly reason: (agent: string) => string
  readonly hint: string
}

/** Commands that read factory items: the passphrase typed by the human is the approval. */
export const passphraseApproval: HumanOnlyReason = {
  reason: agent =>
    `this command reads factory admin keys and needs the provision passphrase, typed by a human in a terminal; ${agent} cannot approve it`,
  hint: 'ask the human to run the next command in their own terminal and paste its output; never ask for the passphrase'
}

export const approvalRequired = (
  input: {
    readonly agent: string
    readonly cwd: string
    readonly args: ReadonlyArray<string>
  },
  why: HumanOnlyReason = passphraseApproval
): ApprovalRequired => ({
  status: 'approval_required',
  reason: why.reason(input.agent),
  hint: why.hint,
  next: [`cd ${shellQuote(input.cwd)} && ${['provision', ...input.args].map(shellQuote).join(' ')}`]
})

/**
 * Runs `effect` only for humans. Under a detected agent it changes nothing and prints, as JSON on
 * stderr, the exact command for the human to run instead (exit 4).
 */
export const humanOnly = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  why: HumanOnlyReason = passphraseApproval
) =>
  Effect.suspend(() => {
    const agent = detectAgent()

    if (agent === undefined) return effect

    const payload = approvalRequired(
      { agent, cwd: process.cwd(), args: process.argv.slice(2) },
      why
    )

    return Console.error(JSON.stringify(payload)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          process.exitCode = 4
        })
      )
    )
  })
