import { describe, expect, it } from '@effect/vitest'
import { contractFor } from './contract.ts'

describe('contract', () => {
  // Snapshot of the public contract: changing it is a deliberate, documented act.
  it('keeps the published shape', () => {
    expect(contractFor('1.2.3')).toEqual({
      contractVersion: 1,
      provisionVersion: '1.2.3',
      commands: ['contract', 'config', 'factory', 'env', 'db', 'retire'],
      repoConfig: ['appDir', 'platform', 'env', 'envAccount', 'setup', 'teardown', 'factory'],
      platforms: ['vercel', 'cloudflare', 'none'],
      retireReasons: {
        refusals: [
          'missing',
          'not-directory',
          'invalid-path',
          'relative',
          'not-canonical',
          'not-git',
          'subdirectory',
          'primary',
          'invalid-config',
          'locked',
          'lock-failed',
          'lease-records',
          'lease-config'
        ],
        failures: ['teardown-failed', 'docker-failed', 'leases-failed', 'unlock-failed']
      }
    })
  })
})
