import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const main = fileURLToPath(new URL('../testing/fixtures/pending-main.ts', import.meta.url))

describe('exitWhenDone', () => {
  for (const code of [0, 2]) {
    it(`exits after success despite a pending promise, keeping exit code ${code}`, () => {
      const started = Date.now()
      const child = spawnSync(process.execPath, [main, String(code)], {
        encoding: 'utf8',
        timeout: 20_000
      })

      expect(child.signal).toBeNull()
      expect(child.status).toBe(code)
      expect(child.stdout).toBe('ready\n')
      expect(Date.now() - started).toBeLessThan(15_000)
    })
  }
})
