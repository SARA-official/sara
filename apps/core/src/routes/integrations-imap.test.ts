import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  authenticated: true,
  validate: vi.fn(), upsert: vi.fn(), reconnect: vi.fn(), accounts: vi.fn(),
  folders: vi.fn(), profile: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({ requireAuth: async (request: any, reply: any) => {
  if (!state.authenticated) return reply.status(401).send({ error: 'Unauthorized' })
  request.user = { id: 'authenticated-user', tenant_id: 'authenticated-tenant' }
  request.tenantId = 'authenticated-tenant'
} }))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../services/IntegrationAccountService', () => ({ integrationAccountService: {
  upsertImapAccount: state.upsert, reconnectImapAccount: state.reconnect, getActiveAccounts: state.accounts,
} }))
vi.mock('../services/IntegrationSyncProfileService', () => ({ integrationSyncProfileService: {
  upsertProfile: state.profile, buildDefaultProfile: () => ({ email_preferences: {} }),
} }))
vi.mock('../services/IntegrationSyncService', () => ({ integrationSyncService: {} }))
vi.mock('../services/ImapBackgroundSyncService', () => ({ enqueueImapBackgroundSync: vi.fn() }))
vi.mock('../services/ExternalSyncService', () => ({ externalSyncService: { upsertImapFolderContainers: state.folders } }))
vi.mock('../services/ImapMailboxService', () => ({ imapMailboxService: { validateAndDiscover: state.validate } }))

import { imapIntegrationRoutes } from './integrations-imap'
const app = Fastify()
await app.register(imapIntegrationRoutes)
const warn = vi.spyOn(app.log, 'warn'), errorLog = vi.spyOn(app.log, 'error')
afterAll(() => app.close())
const payload = {
  account_label: 'Fixture', host: 'imap.example.test', port: 993, secure: true,
  username: 'fixture-user@example.test', password: 'fixture-password-not-real',
}
const wire = Buffer.from(`\0${payload.username}\0${payload.password}`).toString('base64')
const rejection = (extra: Record<string, unknown> = {}) => Object.assign(
  new Error(`1 NO [AUTHENTICATIONFAILED] ${payload.username} ${payload.password} ${wire}`),
  { authenticationFailed: true, responseStatus: 'NO', serverResponseCode: 'AUTHENTICATIONFAILED',
    response: `1 NO [AUTHENTICATIONFAILED] ${wire}`, executedCommand: `1 AUTHENTICATE PLAIN ${wire}`, ...extra },
)
const connect = (body: Record<string, unknown> = {}) => app.inject({
  method: 'POST', url: '/api/integrations/imap/connect', payload: { ...payload, ...body },
})
function expectNoSecrets(response: {body: string}) {
  const text = response.body + JSON.stringify(warn.mock.calls) + JSON.stringify(errorLog.mock.calls)
  for (const secret of [payload.username, payload.password, wire, 'AUTHENTICATE PLAIN', 'AUTHENTICATIONFAILED'])
    expect(text).not.toContain(secret)
}
beforeEach(() => {
  vi.clearAllMocks()
  state.authenticated = true
  state.validate.mockReset().mockResolvedValue([])
  const account = { id: 'owned-account', provider: 'imap', account_label: 'Fixture', status: 'active' }
  state.accounts.mockResolvedValue([account])
  state.upsert.mockResolvedValue({ account })
  state.profile.mockResolvedValue({ email_preferences: {} })
})

describe('IMAP connection error boundary', () => {
  it('returns actionable German 400, logs scope only, and does not save rejected credentials', async () => {
    state.validate.mockRejectedValueOnce(rejection())
    const response = await connect({ tenant_id: 'foreign-tenant', user_id: 'foreign-user' })
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toContain('Der Mailserver hat die Anmeldung abgelehnt.')
    expect(response.json().error).toContain('Bitte prüfe')
    expect(warn).toHaveBeenCalledWith({ tenant_id: 'authenticated-tenant', user_id: 'authenticated-user',
      imap_host: 'imap.example.test', port: 993, reason: 'imap_login_rejected' }, 'Failed to connect IMAP account')
    expect(errorLog).not.toHaveBeenCalled()
    expect(state.validate).toHaveBeenCalledWith({ host: payload.host, port: payload.port, secure: true,
      username: payload.username, password: payload.password })
    expect(state.upsert).not.toHaveBeenCalled()
    expect(state.profile).not.toHaveBeenCalled()
    expect(state.folders).not.toHaveBeenCalled()
    expectNoSecrets(response)
  })

  it.each([
    { authenticationFailed: true, responseStatus: 'NO', serverResponseCode: 'CONTACTADMIN' },
    { authenticationFailed: true, responseStatus: 'BAD' },
    { serverResponseCode: 'AUTHORIZATIONFAILED' },
    { code: 'EAUTH' },
    { response: '1 NO [LOGINDISABLED] Login unavailable' },
  ])('recognizes other authentication refusals without returning provider text: %j', async failure => {
    state.validate.mockRejectedValueOnce(failure)
    expect((await connect()).statusCode).toBe(400)
    expect(state.upsert).not.toHaveBeenCalled()
  })

  it.each([
    ['imap.mail.me.com', undefined, 'iCloud', 'app-spezifisches Passwort'],
    ['imap.icloud.com', undefined, 'iCloud', 'app-spezifisches Passwort'],
    ['imap.mac.com', undefined, 'iCloud', 'app-spezifisches Passwort'],
    ['imap.gmail.com', undefined, 'Gmail', 'App-Passwort'],
    ['outlook.office365.com', undefined, 'Outlook', 'App-Passwort'],
    ['imap.example.test', 'fixture413@example.invalid', 'iCloud', 'app-spezifisches Passwort'],
  ])('adds the known-provider hint for %s / %s', async (host, account_email, provider, hint) => {
    state.validate.mockRejectedValueOnce(rejection())
    const response = await connect({host, ...(account_email ? {account_email} : {})})
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toContain(provider)
    expect(response.json().error).toContain(hint)
    expectNoSecrets(response)
  })

  it('does not recognize an attacker suffix as a provider or log URL userinfo', async () => {
    state.validate.mockRejectedValueOnce(rejection())
    const response = await connect({host: `imap://${payload.username}:${payload.password}@me.com.example.test`})
    expect(response.json().error).not.toContain('iCloud')
    expect(warn.mock.calls[0]?.[0]).toMatchObject({imap_host: 'me.com.example.test'})
    expectNoSecrets(response)
  })

  it('keeps connection loss distinct from a login denial and hides raw errors', async () => {
    state.validate.mockRejectedValueOnce(Object.assign(new Error(`socket ${payload.password} ${wire}`),
      {authenticationFailed: true, code: 'ETIMEDOUT'}))
    const response = await connect()
    expect(response.statusCode).toBe(500)
    expect(response.json().error).toBe('Das IMAP-Konto konnte nicht verbunden werden. Bitte versuche es erneut.')
    expect(state.upsert).not.toHaveBeenCalled()
    expect(errorLog.mock.calls[0]?.[0]).toMatchObject({tenant_id: 'authenticated-tenant',
      user_id: 'authenticated-user', imap_host: payload.host, port: payload.port})
    expectNoSecrets(response)
  })

  it('uses the same safe rejection for an owned reconnect without changing credentials', async () => {
    state.validate.mockRejectedValueOnce(rejection())
    const response = await app.inject({method:'POST',url:'/api/integrations/imap/accounts/owned-account/reconnect',payload})
    expect(response.statusCode).toBe(400)
    expect(state.accounts).toHaveBeenCalledWith('authenticated-tenant','authenticated-user','imap')
    expect(state.reconnect).not.toHaveBeenCalled()
    expectNoSecrets(response)
  })

  it('preserves successful connection and server-owned persistence scope', async () => {
    const response = await connect()
    expect(response.statusCode).toBe(200)
    expect(response.json().success).toBe(true)
    expect(state.upsert).toHaveBeenCalledWith(expect.objectContaining({tenantId:'authenticated-tenant',
      userId:'authenticated-user',username:payload.username,password:payload.password}))
    expect(warn).not.toHaveBeenCalled()
    expect(errorLog).not.toHaveBeenCalled()
  })

  it('refuses anonymous calls before the provider or credential store', async () => {
    state.authenticated = false
    expect((await connect()).statusCode).toBe(401)
    expect(state.validate).not.toHaveBeenCalled()
    expect(state.upsert).not.toHaveBeenCalled()
  })

  it('does not log raw client error events either', async () => {
    const { ImapMailboxService } = await vi.importActual<typeof import('../services/ImapMailboxService')>('../services/ImapMailboxService')
    const logged = vi.spyOn(console,'warn').mockImplementation(() => {})
    const client = new ImapMailboxService().createClient(payload)
    try {
      client.emit('error',rejection())
      expect(logged).toHaveBeenCalledWith('[ImapMailboxService] IMAP connection error',{authenticationFailed:true})
      const output = JSON.stringify(logged.mock.calls)
      for (const secret of [payload.username,payload.password,wire]) expect(output).not.toContain(secret)
    } finally { client.close(); logged.mockRestore() }
  })
})
