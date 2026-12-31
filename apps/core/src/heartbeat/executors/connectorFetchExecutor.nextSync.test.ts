import { describe, expect, it, vi } from 'vitest'
import { createHeartbeatConfig } from '../config'

// Keep the scheduling helper test independent of runtime services and credentials.
vi.mock('../../config/env', () => ({ env: {} }))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../lease', () => ({ extendIntegrationLease: vi.fn(), releaseIntegrationLease: vi.fn() }))
vi.mock('../../services/EmailTriageService', () => ({ emailTriageService: {} }))
vi.mock('../../services/EmailSenderPolicyService', () => ({ emailSenderPolicyService: {} }))
vi.mock('../../services/AbandonedSyncRunSweepService', () => ({ closeOrphanedHeartbeatSyncRuns: vi.fn() }))
vi.mock('../../services/IntegrationAccountService', () => ({ isMailEnabled: vi.fn() }))

import { nextHealthySyncAt } from './connectorFetchExecutor'

const config = createHeartbeatConfig({
  HEARTBEAT_INTERVAL_SECONDS: '60',
  HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS: '60',
})
const startedAt = Date.parse('2026-11-17T21:48:02.145Z')

describe('healthy connector next sync', () => {
  it('makes IMAP due at the next minute boundary after a delayed start', () => {
    expect(nextHealthySyncAt('imap', startedAt, config).toISOString())
      .toBe('2026-11-17T21:49:00.000Z')
  })

  it('keeps Google due one full interval after the start', () => {
    expect(nextHealthySyncAt('google', startedAt, config).toISOString())
      .toBe('2026-11-17T21:49:02.145Z')
  })
})
