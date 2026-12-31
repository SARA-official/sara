import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ profile: vi.fn(), sync: vi.fn() }))
vi.mock('../middleware/auth', () => ({ requireAuth: async (request: any) => {
  request.user = { id: 'user-a', tenant_id: 'tenant-a' }; request.tenantId = 'tenant-a'
} }))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../services/IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('../services/GoogleAuthService', () => ({ createGoogleAuthService: vi.fn() }))
vi.mock('../services/MicrosoftAuthService', () => ({ createMicrosoftAuthService: vi.fn(), MICROSOFT_SCOPES: [] }))
vi.mock('../services/OAuthClientConfigService', () => ({ oauthClientConfigService: {} }))
vi.mock('../services/IntegrationSyncProfileService', () => ({ integrationSyncProfileService: { getProfile: state.profile } }))
vi.mock('../services/IntegrationSyncService', () => ({ integrationSyncService: { runProviderSync: state.sync } }))
vi.mock('../services/ExternalSyncService', () => ({ externalSyncService: {} }))
vi.mock('../services/ImapMailboxService', () => ({ imapMailboxService: {} }))
vi.mock('../services/ImapBackgroundSyncService', () => ({ enqueueImapBackgroundSync: vi.fn() }))

import { googleIntegrationRoutes } from './integrations-google'
import { microsoftIntegrationRoutes } from './integrations-microsoft'
import { imapIntegrationRoutes } from './integrations-imap'
const app = Fastify()
await app.register(googleIntegrationRoutes)
await app.register(microsoftIntegrationRoutes)
await app.register(imapIntegrationRoutes)
afterAll(() => app.close())
beforeEach(() => { vi.clearAllMocks(); state.sync.mockResolvedValue({ success: true, results: {} }) })

const cases = [
  { label: 'legacy missing flag', stored: undefined, email: { months_back: 9 }, expected: true },
  { label: 'enabled partial request', stored: true, email: { months_back: 9 }, expected: true },
  { label: 'disabled partial request', stored: false, email: { months_back: 9 }, expected: false },
  { label: 'explicit opt-out', stored: true, email: { download_attachments: false }, expected: false },
  { label: 'explicit opt-in', stored: false, email: { download_attachments: true }, expected: true },
]
describe.each(['google', 'microsoft', 'imap'])('%s attachment preference request normalization', provider => {
  it.each(cases)('honors $label', async ({ stored, email, expected }) => {
    state.profile.mockResolvedValue({ calendar_preferences: {}, contacts_preferences: {}, email_preferences: {
      range_mode: 'months', months_back: 6, max_results: 20000,
      ...(stored === undefined ? {} : { download_attachments: stored }),
    } })
    const response = await app.inject({ method: 'POST', url: `/api/integrations/${provider}/sync`,
      payload: { type: 'email', account_scope: 'primary', email } })
    expect(response.statusCode).toBe(200)
    expect(state.sync).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-a', userId: 'user-a', provider,
      request: expect.objectContaining({ email_preferences: expect.objectContaining({ download_attachments: expected }) }),
    }))
  })
})
