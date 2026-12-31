import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unit'
  return {
    labels: vi.fn(), history: vi.fn(), token: vi.fn(), credentials: vi.fn(),
    start: vi.fn(), complete: vi.fn(), progress: vi.fn(), cancel: vi.fn(), cursor: vi.fn(),
  }
})

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('./AssetService', () => ({ assetService: {} }))
vi.mock('./DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (_context: unknown, operation: () => unknown) => operation(),
}))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {
  startSyncRun: state.start, completeSyncRun: state.complete,
  updateSyncRunProgress: state.progress, isSyncRunCancelRequested: state.cancel,
  updateDeltaCursor: state.cursor, getValidAccessToken: state.token,
  createSyncItemBatch: () => ({ add: vi.fn(), flush: async () => {} }),
} }))
vi.mock('google-auth-library', () => ({ OAuth2Client: class {
  setCredentials = state.credentials
} }))
vi.mock('googleapis', () => ({ google: { gmail: () => ({ users: {
  labels: { list: state.labels }, history: { list: state.history },
} }) } }))

import { ExternalSyncService } from './ExternalSyncService'

const account = {
  id: 'account-a', tenant_id: 'tenant-a', user_id: 'user-a', provider: 'google',
  delta_cursor: { mail: { gmail_history_id: '100' } },
}

beforeEach(() => {
  vi.resetAllMocks()
  state.start.mockResolvedValue('sync-run')
  state.cancel.mockResolvedValue(false)
  state.labels.mockResolvedValue({ data: { labels: [] } })
  state.history.mockResolvedValue({ data: { history: [], historyId: '101' } })
  state.token.mockResolvedValue('refreshed-token')
})

async function syncMail() {
  return (new ExternalSyncService() as any).syncGoogleMail(
    'tenant-a', 'user-a', account, 'valid-token', {}
  )
}

describe('Google mail OAuth refresh', () => {
  it('uses the supplied valid token without forcing a refresh', async () => {
    expect(await syncMail()).toMatchObject({ success: true, errors: [] })
    expect(state.token).not.toHaveBeenCalled()
    expect(state.credentials).toHaveBeenCalledTimes(1)
    expect(state.credentials).toHaveBeenCalledWith({ access_token: 'valid-token' })
    expect(state.history).toHaveBeenCalledTimes(1)
    expect(state.complete).toHaveBeenCalledWith('sync-run', 'success',
      expect.objectContaining({ oauth_token_refreshes: 0 }), null)
  })

  it('forces exactly one refresh after a provider 401 and retries the failed read', async () => {
    state.labels.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { code: 401 }))
    expect(await syncMail()).toMatchObject({ success: true, errors: [] })
    expect(state.labels).toHaveBeenCalledTimes(2)
    expect(state.token).toHaveBeenCalledTimes(1)
    expect(state.token).toHaveBeenCalledWith(account, { forceRefresh: true })
    expect(state.credentials).toHaveBeenLastCalledWith({ access_token: 'refreshed-token' })
    expect(state.history).toHaveBeenCalledTimes(1)
    expect(state.complete).toHaveBeenCalledWith('sync-run', 'success',
      expect.objectContaining({ oauth_token_refreshes: 1, oauth_token_refresh_failed: false }), null)
  })
})
