import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ getActiveAccounts: vi.fn(), getSyncAccounts: vi.fn(), getValidAccessToken: vi.fn(),
  startSyncRun: vi.fn(), completeSyncRun: vi.fn(), syncGoogle: vi.fn(), syncMicrosoft: vi.fn() }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: mocks }))
vi.mock('./ExternalSyncService', () => ({ externalSyncService: mocks }))
import { IntegrationSyncService } from './IntegrationSyncService'
import { OAuthReconnectRequiredError } from './OAuthReconnectRequired'

beforeEach(() => { vi.resetAllMocks() })
it.each(['google', 'microsoft'] as const)('%s token rejection records a failed run before any product sync and returns an explicit error', async provider => {
  const account = { id: 'TEST-account', tenant_id: 'TEST-tenant', user_id: 'TEST-owner', provider }
  mocks.getActiveAccounts.mockResolvedValue([account])
  mocks.getValidAccessToken.mockRejectedValue(new OAuthReconnectRequiredError())
  mocks.startSyncRun.mockResolvedValue('TEST-run')
  const result = await new IntegrationSyncService().runProviderSync({
    tenantId: 'TEST-tenant', userId: 'TEST-owner', provider, trigger: 'manual',
    request: { account_scope: 'selected', selected_account_id: account.id, products: ['email'],
      calendar_preferences: { range_mode: 'months' }, contacts_preferences: { limit_mode: 'all' },
      email_preferences: { range_mode: 'all' } } as any,
  })
  expect(result).toMatchObject({ success: false, accounts_scanned: 1,
    results: { email: { success: false, errors: [expect.stringContaining('Posteingang nicht verfügbar: Konto neu verbinden')] } } })
  expect(mocks.startSyncRun).toHaveBeenCalledWith('TEST-tenant', 'TEST-owner', account.id, 'mail', 'delta',
    expect.objectContaining({ runTrigger: 'manual' }))
  expect(mocks.completeSyncRun).toHaveBeenCalledWith('TEST-run', 'error', {}, {
    code: 'OAUTH_RECONNECT_REQUIRED', message: 'Posteingang nicht verfügbar: Konto neu verbinden',
  })
  expect(mocks.syncGoogle).not.toHaveBeenCalled()
  expect(mocks.syncMicrosoft).not.toHaveBeenCalled()
})
