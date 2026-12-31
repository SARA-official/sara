import { describe, expect, it } from 'vitest'
import { formatAccountSyncTime, formatSyncTimestamp } from './integration-sync-status'

describe('integration account row time presentation', () => {
  it('uses relative healthy times and dated stale times without weakening exact warning precision', () => {
    const now = Date.parse('2026-10-07T14:00:00Z')
    expect(formatAccountSyncTime('2026-10-07T13:58:00Z', 'en', 'Europe/Vienna', now)).toEqual({
      stale: false,
      text: '2 min ago',
    })
    expect(formatAccountSyncTime('2026-10-07T12:00:00Z', 'de', 'Europe/Vienna', now)?.text).toBe(
      'vor 2 Std.'
    )
    expect(formatAccountSyncTime('2026-10-06T14:00:01Z', 'en', 'Europe/Vienna', now)?.stale).toBe(
      false
    )
    expect(formatAccountSyncTime('2026-10-06T14:00:00Z', 'en', 'Europe/Vienna', now)?.stale).toBe(
      true
    )
    expect(formatAccountSyncTime('2026-10-01T22:36:07Z', 'en', 'Europe/Vienna', now)).toEqual({
      stale: true,
      text: 'Fri 2 Oct, 00:36',
    })
    expect(
      formatAccountSyncTime('2025-10-01T22:36:07Z', 'en', 'Europe/Vienna', now)?.text
    ).toContain('2025')
    expect(formatAccountSyncTime('invalid', 'en', 'Europe/Vienna', now)).toBeNull()
    expect(formatSyncTimestamp('2026-10-01T22:36:07Z', 'de', 'Europe/Vienna')).toContain('00:36:07')
  })
})
