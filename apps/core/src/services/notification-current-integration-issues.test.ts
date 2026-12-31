import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

import { selectCurrentIntegrationIssues } from './NotificationService'

const issue = (id: string, accountId: string, updatedAt: string, errorClass = 'auth') => ({
  id,
  entity_id: accountId,
  metadata: { account_id: accountId, provider: 'google', error_class: errorClass },
  created_at: new Date(updatedAt),
  updated_at: new Date(updatedAt),
})

/** Today banner, owner report 2026-10-01: Google twice for one account, both after reconnect. */
describe('selectCurrentIntegrationIssues', () => {
  it('lists one row per account, the newest', () => {
    const rows = [
      issue('a', 'google-1', '2026-08-20T10:00:00Z', 'auth'),
      issue('b', 'google-1', '2026-08-25T10:00:00Z', 'consent_required'),
      issue('c', 'ms-1', '2026-08-31T10:00:00Z'),
    ]
    expect(selectCurrentIntegrationIssues(rows, []).map((row) => row.id)).toEqual(['c', 'b'])
  })

  it('drops an issue whose account synced successfully after it was raised', () => {
    const rows = [
      issue('g', 'google-1', '2026-08-25T10:00:00Z'),
      issue('m', 'ms-1', '2026-10-01T09:30:00Z'),
    ]
    const accounts = [
      {
        id: 'google-1',
        last_delta_sync_at: new Date('2026-10-01T08:58:13Z'),
        last_full_sync_at: null,
      },
      { id: 'ms-1', last_delta_sync_at: new Date('2026-10-01T08:50:15Z'), last_full_sync_at: null },
    ]
    // google synced after its issue: gone. microsoft's issue is newer than its last sync: kept.
    expect(selectCurrentIntegrationIssues(rows, accounts).map((row) => row.id)).toEqual(['m'])
  })

  it('caps the list', () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      issue(`i${i}`, `acc-${i}`, `2026-09-0${i + 1}T10:00:00Z`)
    )
    expect(selectCurrentIntegrationIssues(rows, [])).toHaveLength(5)
  })
})
