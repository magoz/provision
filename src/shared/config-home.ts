import { isAbsolute, join } from 'node:path'

/**
 * `${XDG_CONFIG_HOME:-$HOME/.config}`, where provision keeps its own files. Empty or relative
 * values count as unset (as the XDG spec says); without an absolute `HOME` there is no location,
 * rather than a path relative to wherever the command runs.
 */
export const configHome = (
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined => {
  const xdg = env['XDG_CONFIG_HOME'] ?? ''

  if (xdg !== '' && isAbsolute(xdg)) return xdg

  const home = env['HOME'] ?? ''

  return home !== '' && isAbsolute(home) ? join(home, '.config') : undefined
}

export const noConfigHome =
  'cannot locate the provision configuration directory: set HOME (or XDG_CONFIG_HOME) to an absolute path'
