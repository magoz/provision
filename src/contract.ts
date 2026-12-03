import { platforms } from './env/platform.ts'
import { retireRefusals, retireStepFailures } from './retire/domain.ts'
import { provisionKeys } from './shared/repo-config.ts'

/**
 * The machine-readable contract other tools (for example `worktree`) rely on.
 *
 * Bump `contractVersion` only for breaking changes to command names, flags, JSON output shapes,
 * or exit codes. Adding a command, platform, or field is not breaking: callers check `commands`
 * and `platforms` for what they need.
 */
export const contractVersion = 1

export const contractCommands = ['contract', 'config', 'factory', 'env', 'db', 'retire'] as const

export interface Contract {
  readonly contractVersion: number
  readonly provisionVersion: string
  readonly commands: ReadonlyArray<string>
  /** The `package.json` `provision` keys this version reads (`env`: development values). */
  readonly repoConfig: ReadonlyArray<string>
  /** The platforms `provision env` detects and reports for a checkout's app. */
  readonly platforms: ReadonlyArray<string>
  /**
   * `provision retire --json` failure `reason`s: `refusals` changed nothing (`missing`: the
   * checkout is already gone); `failures` stopped part way.
   */
  readonly retireReasons: {
    readonly refusals: ReadonlyArray<string>
    readonly failures: ReadonlyArray<string>
  }
}

export const contractFor = (provisionVersion: string): Contract => ({
  contractVersion,
  provisionVersion,
  commands: contractCommands,
  repoConfig: provisionKeys,
  platforms,
  retireReasons: { refusals: retireRefusals, failures: retireStepFailures }
})
