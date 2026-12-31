import { randomBytes } from 'node:crypto'
import Fastify, { type InjectOptions } from 'fastify'
import { SignJWT } from 'jose'
import type { CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { legacySendService, deliveryCommands, effects } = vi.hoisted(() => ({
  deliveryCommands: { listForContact: vi.fn() },
  legacySendService: { list: vi.fn(), processQueued: vi.fn() },
  effects: { mailSql: vi.fn(), enqueue: vi.fn(), google: vi.fn(), microsoft: vi.fn() },
}))

vi.mock('../services/GuestAccessService', async (original) => ({ ...await original<object>(), guestAccessService: { mailLimit: async () => 'all', assertOwnDecision: async () => undefined } }))
vi.mock('../config/database', async () => {
  const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
    await import('kysely')
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async ({ sql, parameters }) => {
      if (sql.includes('"platform_admins"')) return { rows: [] }
      if (sql.includes('"user_roles"')) {
        expect([actor.userId, otherUserId]).toContain(parameters[0])
        return { rows: [{ tenant_id: actor.tenantId, role: 'user' }] } as never
      }
      return effects.mailSql({ sql, parameters })
    },
    async *streamQuery() { throw new Error('Unexpected query stream in outbound tests') },
  })
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: connection => new PostgresIntrospector(connection),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { getDatabase: () => db }
})

vi.mock('../security/SupabaseJwtVerifier', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../security/SupabaseJwtVerifier')>()
  return { ...actual, verifySupabaseAccessToken: (token: string) => actual.verifySupabaseAccessToken(token, authConfig) }
})
vi.mock('../services/OutboundSendService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/OutboundSendService')>(),
  outboundSendService: legacySendService,
}))
vi.mock('../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    getActiveAccount: async () => account,
    getValidAccessToken: async () => 'TEST provider dummy',
  },
}))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: () => ({}) }))
vi.mock('../queues', () => ({ enqueueOutboundSendDue: effects.enqueue }))
vi.mock('../services/outbound/delivery/OutboundSendNotification', () => ({
  syncOutboundSendNotification: async () => undefined,
}))
vi.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: class { setCredentials() {} } },
    gmail: () => ({ users: { messages: { send: effects.google } } }),
  },
}))
vi.mock('@microsoft/microsoft-graph-client', () => ({
  Client: { initWithMiddleware: effects.microsoft },
  RetryHandlerOptions: class {},
}))
vi.mock('./outbound-delivery', () => ({ outboundDeliveryRoutes: async () => undefined }))
vi.mock('../services/outbound/delivery/OutboundDeliveryCommands', () => ({
  outboundDeliveryCommands: deliveryCommands,
}))

import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { OutboundSendService } from '../services/OutboundSendService'
import { outboundDraftService as draftService } from '../services/outbound/drafts/OutboundDraftService'
import { hasHumanSendClick } from '../services/outbound/delivery/HumanSendApproval'
import { outboundSendRoutes } from './outbound-send'

const send = {
  draft_id: '00000000-0000-4000-8000-000000000003',
  expected_version: 1,
  request_id: '00000000-0000-4000-8000-000000000004',
}

const actor = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
}
const otherUserId = '00000000-0000-4000-8000-000000000009'
const account = {
  id: '00000000-0000-4000-8000-000000000007',
  account_email: 'test8490@example.invalid',
  provider: 'google',
  status: 'active',
  enabled_products: { mail: true },
}
const testDraft = {
  id: send.draft_id,
  tenant_id: actor.tenantId,
  user_id: actor.userId,
  source_account_id: account.id,
  version: 1,
  state: 'draft',
  subject: 'TEST 8.49 1203 approval',
  body_text: 'TEST frozen body',
  to_addrs: [{ email: 'test8491@example.invalid' }],
  cc_addrs: [{ email: 'test8492@example.invalid' }],
  bcc_addrs: [{ email: 'test8493@example.invalid' }],
  attachments: [],
}
const authConfig = {
  issuer: 'https://auth.example.invalid/auth/v1',
  legacyHs256Enabled: true,
  legacyHs256Secret: randomBytes(32).toString('hex'),
}

async function testAuthorization(userId = actor.userId) {
  const token = await new SignJWT({ app_metadata: { tenant_id: actor.tenantId } })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(authConfig.issuer)
    .setAudience('authenticated')
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(authConfig.legacyHs256Secret))
  return `Bearer ${token}`
}

function effectCounts() {
  return {
    sendRows: effects.mailSql.mock.calls.filter(([query]) => query.sql.includes('INSERT INTO public.outbound_send')).length,
    queueJobs: effects.enqueue.mock.calls.length,
    providerCalls: effects.google.mock.calls.length + effects.microsoft.mock.calls.length,
  }
}
const noEffects = { sendRows: 0, queueJobs: 0, providerCalls: 0 }

function storeDraft({ mailboxExists = true, mode = 'normal' } = {}) {
  const sendId = send.request_id
  let stored: Record<string, unknown> | undefined
  let approvalHash: string | null = null
  let draftVersion = testDraft.version
  let draftState = testDraft.state
  effects.mailSql.mockImplementation(async ({ sql, parameters }: CompiledQuery) => {
    const rows = (items: unknown[] = []) => ({ rows: items })
    if (sql.includes('pg_advisory_xact_lock') || sql.includes('public.outbound_draft_request')) return rows()
    if (sql.includes('SELECT * FROM public.outbound_draft')) {
      const expected = [send.draft_id, actor.tenantId, actor.userId]
      if (!expected.every((value, index) => parameters[index] === value)) return rows()
      return rows([{ ...testDraft, version: draftVersion, state: draftState }])
    }
    if (sql.includes('FROM public.outbound_hard_gate_setting'))
      return rows([{ mode, updated_by: actor.userId, updated_at: new Date() }])
    if (sql.includes('"user_profiles"')) return rows()
    if (sql.includes('FROM public.integration_account')) return rows([{ account_email: account.account_email }])
    if (sql.includes('from "integration_account"')) {
      expect(parameters).toEqual([account.id, actor.tenantId, actor.userId])
      return rows(mailboxExists ? [account] : [])
    }
    if (sql.includes('INSERT INTO public.outbound_send')) {
      const fields = ['tenant_id', 'user_id', 'source_account_id', 'provider', 'from_addr', 'to_addrs', 'cc_addrs',
        'bcc_addrs', 'subject', 'body_text', 'body_html', 'attachments', 'draft_id', 'draft_version', 'request_id',
        'reply_message_id', 'thread_id', 'forward_message_id']
      const jsonFields = new Set(['from_addr', 'to_addrs', 'cc_addrs', 'bcc_addrs', 'attachments'])
      stored = Object.fromEntries(fields.map((field, index) => [
        field, jsonFields.has(field) ? JSON.parse(String(parameters[index])) : parameters[index],
      ]))
      expect(sql).toContain("'human_click'")
      stored = { ...stored, id: sendId, initiated_by: 'human_click', attempt_id: 'TEST attempt', retry_count: 1,
        lease_owner: 'TEST worker' }
      return rows([{ id: sendId, next_retry_at: new Date() }])
    }
    if (sql.includes('SET approval_hash = public.outbound_send_approval_hash')) {
      expect(parameters).toEqual([sendId, actor.tenantId, actor.userId])
      approvalHash = 'a'.repeat(64)
      return rows()
    }
    if (sql.includes("UPDATE public.outbound_draft SET state = 'queued'")) {
      draftState = 'queued'
      draftVersion += 1
      return rows([{ ...testDraft, version: draftVersion, state: draftState }])
    }
    if (sql.includes('AS matches') && stored) {
      const claimed = JSON.parse(String(parameters[2]))
      const matches = approvalHash !== null && parameters[0] === approvalHash && parameters[1] === 'human_click' &&
        draftState === 'queued' && draftVersion === Number(stored.draft_version) + 1 &&
        Object.entries(stored).every(([key, value]) => JSON.stringify(claimed[key]) === JSON.stringify(value))
      return rows([{ matches }])
    }
    throw new Error(`Unexpected SQL for TEST outbound route: ${sql}`)
  })
  return {
    approvedRow() {
      expect(stored).toMatchObject({
        draft_id: send.draft_id, draft_version: send.expected_version, initiated_by: 'human_click',
        to_addrs: testDraft.to_addrs, cc_addrs: testDraft.cc_addrs, bcc_addrs: testDraft.bcc_addrs,
        body_text: testDraft.body_text, subject: testDraft.subject,
      })
      expect(approvalHash).toBeTruthy()
      return { ...stored, approval_hash: approvalHash }
    },
  }
}

describe('canonical outbound send route', () => {
  let app: ReturnType<typeof Fastify>
  let auth: string
  const inject = (options: InjectOptions) => app.inject({ ...options, headers: { authorization: auth, ...options.headers } })

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.stubEnv('OUTBOUND_MAIL_HARD_OFF', '')
    effects.mailSql.mockReset().mockRejectedValue(new Error('Unexpected SQL access by outbound route'))
    effects.google.mockResolvedValue({ data: { id: 'TEST provider message' } })
    auth = await testAuthorization()
    app = Fastify()
    app.decorateRequest('user', undefined)
    app.decorateRequest('tenantId', undefined)
    await app.register(outboundSendRoutes)
  })
  afterEach(async () => {
    await app.close()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('admits one verified TEST human and delivers that exact version once to the Google dummy', async () => {
    const fixture = storeDraft()
    const originalSend = draftService.send.bind(draftService)
    const sendDraft = vi.spyOn(draftService, 'send').mockImplementation(async (owner, draftId, input) => {
      expect(hasHumanSendClick({ ...owner, draftId, requestId: input.request_id })).toBe(true)
      return originalSend(owner, draftId, input)
    })

    const response = await inject({ method: 'POST', url: '/api/outbound/send', payload: send })
    expect(response.statusCode, response.body).toBe(202)
    expect(response.json()).toEqual({ id: send.request_id, draft_id: send.draft_id, status: 'queued' })
    expect(sendDraft).toHaveBeenCalledWith(actor, send.draft_id, send)
    expect(effectCounts()).toEqual({ sendRows: 1, queueJobs: 1, providerCalls: 0 })
    expect(effects.enqueue).toHaveBeenCalledWith({ ...actor, sendId: send.request_id, holdUntil: expect.any(Date) })

    const dispatcher = new OutboundSendService() as unknown as {
      deliverOutbound(row: object): Promise<unknown>
    }
    await expect(dispatcher.deliverOutbound(fixture.approvedRow())).resolves.toMatchObject({
      provider_result: { accepted: true, provider: 'google' },
    })
    expect(effectCounts()).toEqual({ sendRows: 1, queueJobs: 1, providerCalls: 1 })
    expect(effects.microsoft).not.toHaveBeenCalled()
    const mime = Buffer.from(effects.google.mock.calls[0][0].requestBody.raw, 'base64url').toString()
    expect(mime).toContain('Subject: TEST 8.49 1203 approval')
    for (const [header, [contact]] of [['To', testDraft.to_addrs], ['Cc', testDraft.cc_addrs], ['Bcc', testDraft.bcc_addrs]] as const) {
      expect(mime).toContain(`${header}: ${contact.email}`)
    }
  })

  it.each([
    ['nonhuman actor', { 'x-actor-type': 'ai_employee' }],
    ['system actor', { 'x-actor-type': 'system' }],
    ['canonical agent', { 'x-source': 'canonical-agent' }],
    ['broker', { 'x-source': 'tool-broker' }],
    ['service key', { 'x-service-role-key': 'TEST non-secret invalid key' }],
  ] as const)('refuses %s at the HTTP route with zero queue or dummy effects', async (_path, headers) => {
    const sendDraft = vi.spyOn(draftService, 'send')
    const response = await inject({ method: 'POST', url: '/api/outbound/send', headers, payload: send })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ error: { code: 'OUTBOUND_BLOCKED', reason_code: 'human_click_required' } })
    expect(sendDraft).not.toHaveBeenCalled()
    expect(effectCounts()).toEqual(noEffects)
  })

  it.each(['main chat', 'B wakeup', 'task', 'routine', 'test run'])(
    'refuses a %s principal at the shared draft-to-send boundary before any effect',
    async path => {
      await expect(runWithDatabaseTenantContext({
        ...actor,
        canonicalAgentOperation: {
          ...actor, agentId: 'TEST agent', sessionId: `TEST ${path}`, runId: 'TEST run',
          threadId: null, turnId: null, leaseOwner: null, leaseGeneration: null,
        },
      }, () => draftService.send(actor, send.draft_id, send))).rejects.toMatchObject({
        code: 'OUTBOUND_BLOCKED', details: { reason_code: 'human_click_required' },
      })
      expect(effects.mailSql).not.toHaveBeenCalled()
      expect(effectCounts()).toEqual(noEffects)
    }
  )

  it('requires authenticated user authority before reaching the queue', async () => {
    const sendDraft = vi.spyOn(draftService, 'send')
    for (const headers of [{}, { authorization: 'Bearer TEST invalid' }]) {
      const response = await app.inject({ method: 'POST', url: '/api/outbound/send', headers, payload: send })
      expect(response.statusCode).toBe(401)
      expect(effectCounts()).toEqual(noEffects)
    }
    expect(sendDraft).not.toHaveBeenCalled()
  })

  it.each([
    ['foreign tenant', 403, 'Requested tenant is not available to this user'],
    ['foreign draft owner', 404, 'DRAFT_NOT_FOUND'],
    ['foreign mailbox', 403, 'SENDER_NOT_PERMITTED'],
    ['stale draft version', 409, 'DRAFT_VERSION_CONFLICT'],
    ['disabled delivery', 409, 'OUTBOUND_BLOCKED'],
  ] as const)('refuses %s before the send row, queue job or provider call', async (path, status, code) => {
    storeDraft({ mailboxExists: path !== 'foreign mailbox', mode: path === 'disabled delivery' ? 'off' : 'normal' })
    const response = await inject({
      method: 'POST', url: '/api/outbound/send',
      headers: path === 'foreign tenant' ? { 'x-sara-tenant-id': otherUserId } :
        path === 'foreign draft owner' ? { authorization: await testAuthorization(otherUserId) } : {},
      payload: path === 'stale draft version' ? { ...send, expected_version: 2 } : send,
    })
    expect(response.statusCode, response.body).toBe(status)
    expect(response.json()).toMatchObject({
      error: path === 'foreign tenant' ? code :
        path === 'disabled delivery' ? { code, details: { reason_code: 'mode_off' } } : { code },
    })
    expect(effectCounts()).toEqual(noEffects)
  })

  it('rejects body-supplied initiator/hash before granting any click scope', async () => {
    const sendDraft = vi.spyOn(draftService, 'send')
    const response = await inject({ method: 'POST', url: '/api/outbound/send',
      payload: { ...send, initiated_by: 'human_click', approval_hash: 'TEST invalid hash' } })
    expect(response.statusCode).toBe(400)
    expect(sendDraft).not.toHaveBeenCalled()
    expect(effectCounts()).toEqual(noEffects)
  })

  it('rejects the former raw send payload before any queue writer runs', async () => {
    const sendDraft = vi.spyOn(draftService, 'send')
    const response = await inject({
      method: 'POST',
      url: '/api/outbound/send',
      payload: { source_account_id: send.draft_id, from_addr: { email: account.account_email } },
    })
    expect(response.statusCode).toBe(400)
    expect(sendDraft).not.toHaveBeenCalled()
    expect(effectCounts()).toEqual(noEffects)
  })

  it('lists the presented sends of one contact with an exact total', async () => {
    deliveryCommands.listForContact.mockResolvedValue({ items: [], total: 3 })
    const contactId = '00000000-0000-4000-8000-000000000005'
    const response = await inject({
      method: 'GET',
      url: `/api/outbound/send?contact_id=${contactId}&limit=2`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ items: [], total: 3 })
    expect(deliveryCommands.listForContact).toHaveBeenCalledWith(
      {
        tenantId: '00000000-0000-4000-8000-000000000001',
        userId: '00000000-0000-4000-8000-000000000002',
      },
      contactId,
      2,
      {}
    )
    expect(legacySendService.list).not.toHaveBeenCalled()
  })

  it("narrows one contact's sends to open states and pages on with an offset cursor", async () => {
    deliveryCommands.listForContact.mockResolvedValue({
      items: [],
      total: 2,
      counts: { queued: 1, sending: 0, sent: 4, failed: 1, delivery_unknown: 0, cancelled: 0 },
      next_cursor: null,
    })
    const contactId = '00000000-0000-4000-8000-000000000005'
    const response = await inject({
      method: 'GET',
      url: `/api/outbound/send?contact_id=${contactId}&states=queued,failed&cursor=20`,
    })
    expect(response.statusCode).toBe(200)
    expect(deliveryCommands.listForContact).toHaveBeenLastCalledWith(
      expect.anything(),
      contactId,
      20,
      { states: ['queued', 'failed'], offset: 20 }
    )
    for (const url of [
      `/api/outbound/send?contact_id=${contactId}&states=bogus`,
      `/api/outbound/send?contact_id=${contactId}&cursor=-1`,
      '/api/outbound/send?states=queued',
    ]) {
      const refused = await inject({ method: 'GET', url })
      expect(refused.statusCode, url).toBe(400)
    }
  })

  it('refuses to process the queue until delivery is activated for the environment', async () => {
    vi.stubEnv('HEARTBEAT_OUTBOUND_DRAIN_ENABLED', '')
    const refused = await inject({
      method: 'POST',
      url: '/api/outbound/send/process',
      payload: {},
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error.code).toBe('OUTBOUND_DELIVERY_NOT_ACTIVATED')
    expect(legacySendService.processQueued).not.toHaveBeenCalled()
    vi.stubEnv('HEARTBEAT_OUTBOUND_DRAIN_ENABLED', 'true')
    legacySendService.processQueued.mockResolvedValue({ processed: 0, failed: 0 })
    const allowed = await inject({
      method: 'POST',
      url: '/api/outbound/send/process',
      payload: {},
    })
    expect(allowed.statusCode).toBe(200)
    expect(legacySendService.processQueued).toHaveBeenCalledWith({
      tenant_id: '00000000-0000-4000-8000-000000000001',
      user_id: '00000000-0000-4000-8000-000000000002',
      limit: 10,
    })
    vi.unstubAllEnvs()
  })
})
