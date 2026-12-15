import { spawnSync } from 'node:child_process'
import { describe, expect, it } from '@effect/vitest'
import { nodeDebugLogsChildProcess } from './cloudflare-infra.ts'

/** Whether a Node process run with this `NODE_DEBUG` prints a spawned child's environment. */
const nodeLogsSpawnEnvironment = (nodeDebug: string) => {
  const synthetic = 'synthetic-infra-token-0123456789'
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `require('node:child_process').spawnSync('/bin/sh', ['-c', 'true'], { env: { CLOUDFLARE_API_TOKEN: '${synthetic}' } })`
    ],
    { env: { PATH: process.env['PATH'] ?? '', NODE_DEBUG: nodeDebug }, encoding: 'utf8' }
  )

  return result.stderr.includes(synthetic)
}

describe('nodeDebugLogsChildProcess', () => {
  it('reads NODE_DEBUG as Node does: a list, any case, * as a wildcard', () => {
    for (const value of [
      'child_process',
      'CHILD_PROCESS',
      '*',
      'child*',
      'fs,child_process',
      'net,*'
    ]) {
      expect(nodeDebugLogsChildProcess(value)).toBe(true)
    }

    for (const value of [undefined, '', 'fs', 'net,http', 'child', 'child_processes', 'x*']) {
      expect(nodeDebugLogsChildProcess(value)).toBe(false)
    }

    // Stricter than Node, which does not trim: a doubtful value counts as on.
    expect(nodeDebugLogsChildProcess('fs, child_process')).toBe(true)
  })

  it('agrees with what a real Node process logs', () => {
    for (const value of ['child_process', 'Child_*', '*', 'fs,child_process', 'fs', 'net,http']) {
      expect(nodeDebugLogsChildProcess(value)).toBe(nodeLogsSpawnEnvironment(value))
    }

    // The reason for the refusal: Node prints the environment, token included.
    expect(nodeLogsSpawnEnvironment('child_process')).toBe(true)
  })
})
