import { describe, expect, it } from 'vitest'

import { describeAccountSyncError } from './account-sync-error'

const augustRefreshFailure = {
  code: 'SYNC_ERROR',
  message:
    'microsoft calendar sync failed: Failed to refresh access token: Token refresh failed with provider status 401',
}

describe('describeAccountSyncError', () => {
  it('does not show an untimestamped error as current once the credential is healthy again', () => {
    expect(
      describeAccountSyncError({
        lastError: augustRefreshFailure,
        lastSyncAt: '2026-08-31T10:00:00Z',
        credentialHealthy: true,
      })
    ).toEqual({ message: augustRefreshFailure.message, tone: 'previous' })
  })

  it('keeps an untimestamped error current while the credential still needs action', () => {
    expect(
      describeAccountSyncError({ lastError: augustRefreshFailure, credentialHealthy: false })
    ).toEqual({ message: augustRefreshFailure.message, tone: 'current' })
  })

  it('treats a timestamped error older than the last successful sync as previous', () => {
    expect(
      describeAccountSyncError({
        lastError: { ...augustRefreshFailure, occurred_at: '2026-08-31T10:00:00Z' },
        lastSyncAt: '2026-10-01T08:50:15Z',
        credentialHealthy: false,
      })?.tone
    ).toBe('previous')
  })

  it('treats a timestamped error newer than the last sync as current even if healthy', () => {
    expect(
      describeAccountSyncError({
        lastError: { ...augustRefreshFailure, occurred_at: '2026-10-01T09:00:00Z' },
        lastSyncAt: '2026-10-01T08:50:15Z',
        credentialHealthy: true,
      })?.tone
    ).toBe('current')
  })

  it('shows nothing for an empty error', () => {
    expect(describeAccountSyncError({ lastError: null, credentialHealthy: true })).toBeNull()
    expect(
      describeAccountSyncError({ lastError: { message: '' }, credentialHealthy: false })
    ).toBeNull()
  })
})
