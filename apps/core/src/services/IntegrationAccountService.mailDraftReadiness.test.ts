import { describe, expect, it, vi } from 'vitest'

const { db } = vi.hoisted(() => ({ db: {} }))
vi.mock('../config/database', () => ({ getDatabase: () => db }))

import {
  IntegrationAccountService,
  type IntegrationAccountRecord,
  type ProviderCredentialHealth,
} from './IntegrationAccountService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'

function account(
  id: string,
  provider: 'google' | 'microsoft' = 'google',
  overrides: Partial<IntegrationAccountRecord> = {}
): IntegrationAccountRecord {
  return {
    id,
    tenant_id: tenantId,
    user_id: userId,
    provider,
    account_email: `${id}@example.com`,
    account_label: id,
    provider_account_id: `${id}@provider.example`,
    provider_tenant_id: null,
    oauth_client_config_id: null,
    is_primary: false,
    status: 'active',
    enabled_products: { mail: true, contacts: false, calendar: false },
    capabilities: {},
    delta_cursor: {},
    last_full_sync_at: null,
    last_delta_sync_at: null,
    heartbeat_sync_enabled: false,
    next_sync_at: null,
    processing_lease_until: null,
    processing_lease_owner: null,
    processing_attempts: 0,
    next_retry_at: null,
    last_heartbeat_error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...overrides,
  }
}

describe('IntegrationAccountService mail draft readiness', () => {
  it('requires a draft scope or explicit draft capability plus healthy owner credentials', async () => {
    const googleModify = account('google-modify', 'google', {
      enabled_products: { mail: false, contacts: true, calendar: true },
      capabilities: { mail: { draft: false, send: false } },
    })
    const googleCompose = account('google-compose')
    const googleReadOnly = account('google-readonly')
    const googleSendOnly = account('google-send-only', 'google', {
      capabilities: { mail: { send: true } },
    })
    const microsoftReadWrite = account('microsoft-readwrite', 'microsoft', {
      enabled_products: { mail: false, contacts: false, calendar: true },
      capabilities: { mail: { send: false } },
    })
    const unhealthy = account('unhealthy', 'microsoft')
    const foreign = account('foreign', 'microsoft', {
      tenant_id: '33333333-3333-4333-8333-333333333333',
    })
    const accounts = [
      googleModify,
      googleCompose,
      googleReadOnly,
      googleSendOnly,
      microsoftReadWrite,
      unhealthy,
      foreign,
    ]
    const service = new IntegrationAccountService()
    const getActiveAccounts = vi.spyOn(service, 'getActiveAccounts').mockResolvedValue(accounts)
    const scopes: Record<string, string[]> = {
      'google-modify': ['https://www.googleapis.com/auth/gmail.modify'],
      'google-compose': ['https://www.googleapis.com/auth/gmail.compose'],
      'google-readonly': ['https://www.googleapis.com/auth/gmail.readonly'],
      'google-send-only': ['https://www.googleapis.com/auth/gmail.send'],
      'microsoft-readwrite': ['https://graph.microsoft.com/Mail.ReadWrite'],
      unhealthy: ['Mail.ReadWrite'],
      foreign: ['Mail.ReadWrite'],
    }
    const testSeam = service as unknown as {
      getLatestOAuthSecretRow(accountId: string): Promise<{ scopes?: string[] | null } | undefined>
      assessProviderCredentialHealth(
        candidates: IntegrationAccountRecord[]
      ): Promise<ProviderCredentialHealth | null>
    }
    vi.spyOn(testSeam, 'getLatestOAuthSecretRow').mockImplementation(async (id) => ({
      scopes: scopes[id],
    }))
    vi.spyOn(testSeam, 'assessProviderCredentialHealth').mockImplementation(async (candidates) => {
      const candidate = candidates[0]!
      return {
        state: candidate.id === 'unhealthy' ? 'reconnect_required' : 'healthy',
        action: candidate.id === 'unhealthy' ? 'reconnect' : null,
        message: null,
        checkedAt: '2026-10-04T00:00:00.000Z',
      }
    })

    const result = await service.getMailDraftAccountReadiness(tenantId, userId)

    expect(getActiveAccounts).toHaveBeenCalledWith(tenantId, userId)
    expect(
      result.map(({ account: item, eligible, reason }) => [item.id, eligible, reason])
    ).toEqual([
      ['google-modify', true, null],
      ['google-compose', true, null],
      ['google-readonly', false, 'MAIL_DRAFT_PERMISSION_REQUIRED'],
      ['google-send-only', false, 'MAIL_DRAFT_PERMISSION_REQUIRED'],
      ['microsoft-readwrite', true, null],
      ['unhealthy', false, 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY'],
    ])
    expect(result.some(({ account: item }) => item.id === foreign.id)).toBe(false)
  })

  it('accepts an explicit draft capability but does not treat a send capability as one', async () => {
    const explicitDraft = account('explicit-draft', 'google', {
      capabilities: { mail: { draft: true, send: false } },
    })
    const sendOnly = account('send-only', 'google', {
      capabilities: { mail: { send: true } },
    })
    const service = new IntegrationAccountService()
    vi.spyOn(service, 'getActiveAccounts').mockResolvedValue([explicitDraft, sendOnly])
    const testSeam = service as unknown as {
      getLatestOAuthSecretRow(accountId: string): Promise<{ scopes?: string[] | null } | undefined>
      assessProviderCredentialHealth(
        candidates: IntegrationAccountRecord[]
      ): Promise<ProviderCredentialHealth | null>
    }
    vi.spyOn(testSeam, 'getLatestOAuthSecretRow').mockResolvedValue({ scopes: [] })
    vi.spyOn(testSeam, 'assessProviderCredentialHealth').mockResolvedValue({
      state: 'healthy',
      action: null,
      message: null,
      checkedAt: '2026-10-04T00:00:00.000Z',
    })

    await expect(service.getMailDraftAccountReadiness(tenantId, userId)).resolves.toMatchObject([
      { account: { id: 'explicit-draft' }, eligible: true, reason: null },
      { account: { id: 'send-only' }, eligible: false, reason: 'MAIL_DRAFT_PERMISSION_REQUIRED' },
    ])
  })
})
