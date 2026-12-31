import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const state = vi.hoisted(() => ({ db: null as any, authenticated: true, account: null as any,
  validate: vi.fn(), upsert: vi.fn(), reconnect: vi.fn(), profile: vi.fn(), enqueue: vi.fn() }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('../middleware/auth', () => ({ requireAuth: async (request: any, reply: any) => {
  if (!state.authenticated) return reply.status(401).send({ error: 'Unauthorized' })
  request.user = { id: 'user-a', tenant_id: 'tenant-a' }; request.tenantId = 'tenant-a'
} }))
vi.mock('../services/IntegrationAccountService', () => ({ integrationAccountService: {
  upsertImapAccount: state.upsert, reconnectImapAccount: state.reconnect,
  getActiveAccounts: vi.fn(async () => [state.account]),
  getProviderStatus: vi.fn(async () => ({ connected: true, accounts: [state.account] })),
} }))
const preferences = { range_mode: 'months', months_back: 6, max_results: 20000, folder_mode: 'default',
  selected_folder_source_ids: [], include_sent: true, include_excluded_folder_roles: [], resume_mode: 'continue',
  download_attachments: false, max_attachment_bytes: 26214400 }
vi.mock('../services/IntegrationSyncProfileService', () => ({ integrationSyncProfileService: {
  getProfile: vi.fn(async () => ({ email_preferences: preferences, calendar_preferences: {}, contacts_preferences: {} })),
  upsertProfile: state.profile,
  buildDefaultProfile: () => ({ email_preferences: preferences, calendar_preferences: {}, contacts_preferences: {} }),
} }))
vi.mock('../services/ExternalSyncService', () => ({ externalSyncService: { upsertImapFolderContainers: vi.fn() } }))
vi.mock('../services/IntegrationSyncService', () => ({ integrationSyncService: {} }))
vi.mock('../services/ImapMailboxService', () => ({ imapMailboxService: { validateAndDiscover: state.validate } }))
vi.mock('../services/ImapBackgroundSyncService', () => ({ enqueueImapBackgroundSync: state.enqueue }))
const queries: CompiledQuery[] = []
const driver = new DummyDriver()
driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
  queries.push(query); return { rows: [], numAffectedRows: 1n }
}, streamQuery: async function* () { yield { rows: [] } } }) as never
state.db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
  createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
const { imapIntegrationRoutes } = await import('./integrations-imap')
const app = Fastify(); await app.register(imapIntegrationRoutes)
afterAll(async () => { await app.close(); await state.db.destroy() })
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const payload = { account_label: 'Testkonto', host: 'imap.example.test', port: 993, secure: true,
  username: 'fixture@example.test', password: 'fixture-password-not-real' }
beforeEach(() => {
  vi.clearAllMocks(); queries.length = 0; state.authenticated = true
  state.account = { id, provider: 'imap', status: 'active', account_label: 'Testkonto', capabilities: {} }
  state.validate.mockResolvedValue([]); state.upsert.mockResolvedValue({ account: state.account })
  state.reconnect.mockResolvedValue(state.account)
  state.profile.mockResolvedValue({ email_preferences: preferences, calendar_preferences: {}, contacts_preferences: {} })
  state.enqueue.mockReset().mockResolvedValue(['fixture-import-job'])
})
describe('IMAP immediate import and per-account range', () => {
  it.each([6, 12])('queues one scoped initial import with %i months even without periodic opt-in', async months => {
    const response = await app.inject({ method: 'POST', url: '/api/integrations/imap/connect',
      payload: { ...payload, email_sync_enabled: false, tenant_id: 'foreign', origin: 'acceptance',
        ...(months === 12 ? { email: { range_mode: 'months', months_back: 12 } } : {}) } })
    expect(response.statusCode).toBe(200)
    expect(response.json().import).toEqual({ status: 'queued', job_ids: ['fixture-import-job'] })
    expect(state.enqueue).toHaveBeenCalledTimes(1)
    expect(state.enqueue).toHaveBeenCalledWith({ tenantId: 'tenant-a', userId: 'user-a', request: expect.objectContaining({
      account_scope: 'selected', selected_account_id: id, products: ['email'], dry_run: false, origin: 'acceptance',
      email_preferences: expect.objectContaining({ range_mode: 'months', months_back: months }),
    }) })
    expect(state.upsert.mock.calls[0][0].capabilities.mail_import_preferences.months_back).toBe(months)
    // Changing this account does not replace the provider-wide period of other accounts.
    expect(state.profile.mock.calls[0][3]).not.toHaveProperty('email_preferences')
  })
  it('keeps a saved connection and reports queue failure separately without exposing the exception', async () => {
    state.enqueue.mockRejectedValueOnce(new Error('private queue details must stay private'))
    const response = await app.inject({ method: 'POST', url: '/api/integrations/imap/connect', payload })
    expect(response.statusCode).toBe(200); expect(response.json().success).toBe(true)
    expect(response.json().import).toMatchObject({ status: 'failed' })
    expect(response.body).toContain('Das Konto ist verbunden')
    expect(response.body).not.toContain('private queue details')
    expect(state.upsert).toHaveBeenCalledTimes(1)
  })
  it('starts the same owned reconnect using its saved period', async () => {
    state.account.capabilities.mail_import_preferences = { ...preferences, months_back: 9 }
    const response = await app.inject({ method: 'POST', url: `/api/integrations/imap/accounts/${id}/reconnect`, payload })
    expect(response.statusCode).toBe(200)
    expect(state.enqueue).toHaveBeenCalledWith(expect.objectContaining({ request: expect.objectContaining({
      selected_account_id: id, email_preferences: expect.objectContaining({ months_back: 9 }),
    }) }))
  })
  it('updates only the owned account period while preserving folder and sent choices', async () => {
    state.account.capabilities.mail_import_preferences = { ...preferences, folder_mode: 'selected',
      selected_folder_source_ids: ['custom-inbox'], include_sent: false }
    const response = await app.inject({ method: 'PATCH', url: `/api/integrations/imap/accounts/${id}/settings`,
      payload: { email: { range_mode: 'months', months_back: 4 }, tenant_id: 'foreign', user_id: 'foreign' } })
    expect(response.statusCode).toBe(200)
    const update = queries.find(q => q.sql.startsWith('update "integration_account"'))!
    expect(update.parameters).toEqual(expect.arrayContaining([id, 'tenant-a', 'user-a', 'imap']))
    const saved = JSON.parse(update.parameters.find(p => typeof p === 'string' && p.startsWith('{')) as string)
    expect(saved.mail_import_preferences).toMatchObject({ months_back: 4, folder_mode: 'selected',
      selected_folder_source_ids: ['custom-inbox'], include_sent: false })
    expect(state.enqueue).not.toHaveBeenCalled()
  })
  it('uses the selected account period for a manual start without replacing an explicit continuation scope', async () => {
    state.account.capabilities.mail_import_preferences = { ...preferences, months_back: 4 }
    const start = await app.inject({ method: 'POST', url: '/api/integrations/imap/sync', payload: {
      account_scope: 'selected', selected_account_id: id, background: true,
    } })
    expect(start.statusCode).toBe(200)
    expect(state.enqueue.mock.calls[0][0].request.email_preferences.months_back).toBe(4)
    const continuation = await app.inject({ method: 'POST', url: '/api/integrations/imap/sync', payload: {
      account_scope: 'selected', selected_account_id: id, background: true,
      email: { ...preferences, months_back: 9, resume_mode: 'continue' },
    } })
    expect(continuation.statusCode).toBe(200)
    expect(state.enqueue.mock.calls[1][0].request.email_preferences.months_back).toBe(9)
  })
  it('denies a foreign account before changing its preferences or queueing anything', async () => {
    const response = await app.inject({ method: 'PATCH', url: '/api/integrations/imap/accounts/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/settings',
      payload: { email: { range_mode: 'all' } } })
    expect(response.statusCode).toBe(404); expect(queries).toHaveLength(0); expect(state.enqueue).not.toHaveBeenCalled()
  })
  it('rejects anonymous connect before discovery, saved credentials or import', async () => {
    state.authenticated = false
    expect((await app.inject({ method: 'POST', url: '/api/integrations/imap/connect', payload })).statusCode).toBe(401)
    expect(state.validate).not.toHaveBeenCalled(); expect(state.upsert).not.toHaveBeenCalled(); expect(state.enqueue).not.toHaveBeenCalled()
  })
  it('returns effective synchronization health per account even when its stored switch is on', async () => {
    Object.assign(state.account, { heartbeat_sync_enabled: true, effective_sync_enabled: false,
      sync_health: 'not_scheduled', sync_health_reason: 'TENANT_NOT_ADMITTED',
      sync_health_since: '2026-11-01T12:00:00Z' })
    const response = await app.inject({ method: 'GET', url: '/api/integrations/imap/status' })
    expect(response.statusCode).toBe(200)
    expect(response.json().accounts[0]).toMatchObject({ id, heartbeat_sync_enabled: true,
      effective_sync_enabled: false, sync_health: 'not_scheduled', sync_health_reason: 'TENANT_NOT_ADMITTED',
      sync_health_since: '2026-11-01T12:00:00Z' })
    expect(response.json().future_sync_enabled_count).toBe(0)
    expect(queries).toHaveLength(0)
    expect(state.enqueue).not.toHaveBeenCalled()
  })

})
