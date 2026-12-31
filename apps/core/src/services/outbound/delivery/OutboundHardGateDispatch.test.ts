import { PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  execute: vi.fn(),
  googleSend: vi.fn(),
  graphPost: vi.fn(),
  graphGet: vi.fn(),
  graphPatch: vi.fn(),
  graphDelete: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('./OutboundHardGateSettingService', () => ({ evaluateOutboundGateForSender: mocks.gate }))
vi.mock('./OutboundSendNotification', () => ({ syncOutboundSendNotification: mocks.notify }))
vi.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: class { setCredentials = vi.fn() } },
    gmail: () => ({ users: { messages: { send: mocks.googleSend } } }),
  },
}))
vi.mock('@microsoft/microsoft-graph-client', () => ({
  RetryHandlerOptions: class {},
  Client: { initWithMiddleware: () => ({
    api: (path: string) => {
      const request = {
        middlewareOptions: () => request,
        select: () => request,
        post: (body: unknown) => mocks.graphPost(path, body),
        get: () => mocks.graphGet(path),
        patch: (body: unknown) => mocks.graphPatch(path, body),
        delete: () => mocks.graphDelete(path),
      }
      return request
    },
  }) },
}))

import { OutboundSendService } from '../../OutboundSendService'
import { evaluateOutboundGate, OutboundGateBlockedError } from './OutboundHardGate'
import type { evaluateOutboundGateForSender } from './OutboundHardGateSettingService'

const sender = { email: 'test8490@example.invalid', name: 'TEST-Absender' }
const recipients = {
  to_addrs: [{ email: 'test8491@example.invalid' }],
  cc_addrs: [{ email: 'test8492@example.invalid' }],
  bcc_addrs: [{ email: 'test8493@example.invalid' }],
}
const row = {
  initiated_by: 'human_click', approval_hash: 'a'.repeat(64), draft_id: 'TEST draft', draft_version: 1,
  id: 'TEST send', tenant_id: 'TEST tenant', user_id: 'TEST user', source_account_id: 'TEST account',
  request_id: 'TEST request', provider: 'google', from_addr: sender, ...recipients,
  subject: 'TEST 8.49 1203 delivery', body_text: 'TEST body', body_html: null, attachments: [],
  reply_message_id: null, thread_id: null, forward_message_id: null, retry_count: 1, attempt_id: 'TEST attempt',
  lease_owner: 'TEST worker', lease_until: new Date('2030-01-01'),
} as const

const blocked = (reason_code: 'hard_off' | 'mode_off') => ({
  allowed: false as const, reason_code, offending: [],
})
type GateInput = Parameters<typeof evaluateOutboundGateForSender>[1]

function prepare() {
  const subject = new OutboundSendService() as any
  const compiler = new PostgresQueryCompiler()
  const db = {
    getExecutor: () => ({
      transformQuery: (query: unknown) => query,
      compileQuery: compiler.compileQuery.bind(compiler),
      executeQuery: mocks.execute,
    }),
    transaction: () => ({ execute: async (run: (tx: unknown) => unknown) => run(db) }),
  }
  subject.db = db
  subject.getAccountRecord = vi.fn().mockResolvedValue({
    id: 'TEST account', account_email: sender.email, enabled_products: { mail: true },
  })
  subject.accessToken = vi.fn().mockResolvedValue('TEST provider dummy')
  subject.replyContext = vi.fn().mockResolvedValue(null)
  subject.forwardContext = vi.fn().mockResolvedValue(null)
  subject.quotedGmailOriginal = vi.fn().mockResolvedValue(null)
  subject.resolveAttachmentPayloads = vi.fn().mockResolvedValue([])
  subject.findMicrosoftSentMessage = vi.fn().mockResolvedValue(null)
  return subject
}

function expectNoSendEffects(path: string) {
  expect({
    sendRows: mocks.execute.mock.calls.filter(([query]) => /INSERT INTO public\.outbound_send\b/.test(query.sql)).length,
    google: mocks.googleSend.mock.calls.length,
    microsoft: mocks.graphPost.mock.calls.length + mocks.graphGet.mock.calls.length +
      mocks.graphPatch.mock.calls.length + mocks.graphDelete.mock.calls.length,
  }, path).toEqual({ sendRows: 0, google: 0, microsoft: 0 })
}

function allowStoredApproval(
  stored: Record<string, unknown> = row,
  currentDraftVersion = row.draft_version + 1,
) {
  mocks.execute.mockImplementation(async ({ sql, parameters }: CompiledQuery) => {
    expect(sql).toContain('outbound_send_approval_hash(message)')
    expect(sql).toContain('outbound_send_approval_hash(\n            jsonb_populate_record')
    expect(sql).toContain('draft.version = message.draft_version + 1')
    expect(sql).toContain('draft.source_account_id = message.source_account_id')
    expect(sql).toContain('draft.tenant_id = message.tenant_id')
    expect(sql).toContain('draft.user_id = message.user_id')
    for (const field of ['to_addrs', 'cc_addrs', 'bcc_addrs', 'subject', 'attachments']) {
      expect(sql).toContain(`draft.${field} = message.${field}`)
    }
    for (const field of ['body_text', 'body_html', 'reply_message_id', 'thread_id', 'forward_message_id']) {
      expect(sql).toContain(`draft.${field} IS NOT DISTINCT FROM message.${field}`)
    }
    const [hash, origin, payload, id, tenant, user, lease, attempt] = parameters
    const approvedSnapshot = JSON.parse(String(payload))
    const matches = hash === stored.approval_hash && origin === stored.initiated_by &&
      id === stored.id && tenant === stored.tenant_id && user === stored.user_id &&
      lease === stored.lease_owner && attempt === stored.attempt_id &&
      currentDraftVersion === Number(stored.draft_version) + 1 &&
      Object.entries(stored).every(([key, value]) => JSON.stringify(approvedSnapshot[key]) === JSON.stringify(value))
    return { rows: [{ matches }] }
  })
}

const paths = [
  { path: 'Google new mail', provider: 'google', kind: 'new' },
  { path: 'Google reply', provider: 'google', kind: 'reply' },
  { path: 'Google forward', provider: 'google', kind: 'forward' },
  { path: 'Microsoft new mail', provider: 'microsoft', kind: 'new', graphPath: '/me/sendMail' },
  { path: 'Microsoft reply', provider: 'microsoft', kind: 'reply', graphPath: '/me/messages/TEST-original/reply' },
  { path: 'Microsoft forward', provider: 'microsoft', kind: 'forward', graphPath: '/me/messages/TEST-forward-draft/send' },
] as const

function prepareProviderPath({ provider, kind }: (typeof paths)[number]) {
  const service = prepare()
  const approved = {
    ...row, provider,
    reply_message_id: kind === 'reply' ? 'TEST reply source' : null,
    thread_id: kind === 'reply' ? 'TEST thread' : null,
    forward_message_id: kind === 'forward' ? 'TEST forward source' : null,
  }
  if (kind === 'reply') service.replyContext.mockResolvedValue({
    sourceProvider: provider, providerMessageId: 'TEST-original', providerThreadId: 'TEST-thread',
    inReplyTo: '<test-original@example.invalid>', references: [],
  })
  if (kind === 'forward') {
    service.forwardContext.mockResolvedValue({
      provider_message_id: 'TEST-original', from_addr: sender, to_addrs: recipients.to_addrs,
      subject: 'TEST 8.49 1203 original', sent_at: new Date('2026-12-01'),
      body_html: null, body_text: 'TEST original body',
    })
    let graphDraft: unknown
    mocks.graphPost.mockImplementation(async (path: string) => path.endsWith('/createForward')
      ? { id: 'TEST-forward-draft', body: { contentType: 'HTML', content: '<p>TEST original body</p>' } }
      : {})
    mocks.graphPatch.mockImplementation(async (_path: string, snapshot: unknown) => { graphDraft = snapshot })
    mocks.graphGet.mockImplementation(async (path: string) => path.endsWith('/attachments') ? { value: [] } : graphDraft)
  }
  allowStoredApproval(approved)
  return { service, approved }
}

describe('outbound hard gate provider dispatch', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv('OUTBOUND_MAIL_HARD_OFF', '')
    mocks.googleSend.mockResolvedValue({ data: { id: 'TEST Gmail message' } })
    mocks.graphPost.mockResolvedValue({})
    mocks.gate.mockImplementation(async (_db: unknown, input: GateInput) => evaluateOutboundGate({
      ...input, mode: 'normal', hardOff: false, ownAddresses: [sender.email],
    }))
    allowStoredApproval()
  })

  afterEach(() => vi.unstubAllEnvs())

  it.each([
    ['mode off', 'off', false, 'mode_off'],
    ['host hard-off', 'normal', true, 'hard_off'],
  ] as const)('blocks %s before provider contact', async (path, mode, hardOff, reason) => {
    if (hardOff) vi.stubEnv('OUTBOUND_MAIL_HARD_OFF', 'true')
    mocks.gate.mockImplementation(async (_db: unknown, input: GateInput) => evaluateOutboundGate({
      ...input, mode, hardOff, ownAddresses: [sender.email],
    }))
    const service = prepare()

    await expect(service.deliverOutbound(row)).rejects.toMatchObject({
      name: 'OutboundGateBlockedError', decision: blocked(reason),
    })
    expect(mocks.gate).toHaveBeenCalledTimes(hardOff ? 0 : 1)
    expectNoSendEffects(path)
  })

  it('refuses a stored system origin for own TEST addresses before provider selection', async () => {
    const systemSend = { ...row, initiated_by: 'ai_or_system' as const }
    allowStoredApproval(systemSend)
    const service = prepare()

    await expect(service.deliverOutbound(systemSend)).rejects.toMatchObject({
      decision: { allowed: false, reason_code: 'approval_hash_mismatch' },
    })
    expect(service.getAccountRecord).not.toHaveBeenCalled()
    expectNoSendEffects('stored system origin for own TEST addresses')
  })

  it.each(paths)('$path rechecks the exact approval immediately before the SDK boundary', async route => {
    const { service, approved } = prepareProviderPath(route)
    mocks.execute.mockResolvedValueOnce({ rows: [{ matches: true }] })
      .mockResolvedValueOnce({ rows: [{ matches: false }] })

    await expect(service.deliverOutbound(approved)).rejects.toMatchObject({
      decision: { allowed: false, reason_code: 'approval_hash_mismatch' },
    })
    expectNoSendEffects(route.path)
  })

  it.each(paths)('$path dispatches its approved TEST envelope once to the dummy', async route => {
    const { service, approved } = prepareProviderPath(route)

    await expect(service.deliverOutbound(approved)).resolves.toMatchObject({
      provider_result: { accepted: true, provider: route.provider },
    })
    const gateCheck = expect.objectContaining({ initiatedBy: 'human_click', approvalMatches: true,
      recipients: { to: recipients.to_addrs, cc: recipients.cc_addrs, bcc: recipients.bcc_addrs } })
    expect(mocks.gate).toHaveBeenCalledTimes(route.provider === 'microsoft' && route.kind === 'forward' ? 3 : 2)
    expect(mocks.gate).toHaveBeenLastCalledWith(expect.anything(), gateCheck)
    if (route.provider === 'google') {
      expect(mocks.googleSend).toHaveBeenCalledOnce()
      expect(mocks.graphPost).not.toHaveBeenCalled()
      if (route.kind === 'reply') {
        expect(mocks.googleSend).toHaveBeenCalledWith(expect.objectContaining({
          requestBody: expect.objectContaining({ threadId: 'TEST-thread' }),
        }))
      }
    } else {
      const sendCalls = mocks.graphPost.mock.calls.filter(([path]) => /\/(?:sendMail|reply|send)$/.test(path))
      expect(sendCalls.map(([path]) => path)).toEqual([route.graphPath])
      expect(mocks.googleSend).not.toHaveBeenCalled()
    }
  })

  it('re-reads the gate after distributor admission and blocks a changed mode before SDK dispatch', async () => {
    mocks.gate.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce(blocked('mode_off'))
    const service = prepare()

    await expect(service.deliverOutbound(row)).rejects.toBeInstanceOf(OutboundGateBlockedError)
    expect(mocks.gate).toHaveBeenCalledTimes(2)
    expectNoSendEffects('mode changed after claim')
  })

  const changedAddress = [{ email: 'test8494@example.invalid' }]
  it.each([
    { path: 'missing approval', changed: { approval_hash: null } },
    { path: 'foreign tenant', changed: { tenant_id: 'TEST other tenant' } },
    { path: 'foreign owner', changed: { user_id: 'TEST other user' } },
    { path: 'foreign mailbox', changed: { source_account_id: 'TEST other account' } },
    { path: 'changed To', changed: { to_addrs: changedAddress } },
    { path: 'changed Cc', changed: { cc_addrs: changedAddress } },
    { path: 'changed Bcc', changed: { bcc_addrs: changedAddress } },
    { path: 'changed body', changed: { body_text: 'TEST unapproved body' } },
    { path: 'stale draft version', changed: { draft_version: 2 } },
  ])('refuses $path before provider selection', async ({ path, changed }) => {
    const service = prepare()
    await expect(service.deliverOutbound({ ...row, ...changed })).rejects.toMatchObject({
      decision: { allowed: false, reason_code: 'approval_hash_mismatch' },
    })
    expect(service.getAccountRecord).not.toHaveBeenCalled()
    expectNoSendEffects(path)
  })

  it('refuses an advanced stored draft version even when the claimed row is unchanged', async () => {
    allowStoredApproval(row, row.draft_version + 2)
    const service = prepare()
    await expect(service.deliverOutbound(row)).rejects.toMatchObject({
      decision: { reason_code: 'approval_hash_mismatch' },
    })
    expectNoSendEffects('advanced stored draft version')
  })

  it('blocks Microsoft forward when approval changes after dummy draft preparation', async () => {
    const route = paths[5]
    const { service, approved } = prepareProviderPath(route)
    mocks.execute.mockResolvedValueOnce({ rows: [{ matches: true }] })
      .mockResolvedValueOnce({ rows: [{ matches: true }] })
      .mockResolvedValueOnce({ rows: [{ matches: false }] })

    await expect(service.deliverOutbound(approved)).rejects.toMatchObject({
      decision: { reason_code: 'approval_hash_mismatch' },
    })
    expect(mocks.graphPost.mock.calls.map(([path]) => path)).toEqual(['/me/messages/TEST-original/createForward'])
    expect(mocks.graphDelete).toHaveBeenCalledTimes(1)
    expect(mocks.graphDelete).toHaveBeenCalledWith('/me/messages/TEST-forward-draft')
    expect(mocks.googleSend).not.toHaveBeenCalled()
  })

  function oneClaim(service: ReturnType<typeof prepare>, claimed: object) {
    service.expireAbandonedLeases = vi.fn().mockResolvedValue(undefined)
    service.claimNext = vi.fn().mockResolvedValueOnce(claimed).mockResolvedValueOnce(null)
    service.completeClaim = vi.fn()
    mocks.execute.mockImplementation(async ({ sql }: CompiledQuery) => {
      if (sql.includes('AS matches')) return { rows: [{ matches: true }] }
      return { rows: [{ id: row.id }] }
    })
  }

  it('blocks a restarted queue retry with a missing approval and emits the blocked result', async () => {
    const service = prepare()
    oneClaim(service, { ...row, retry_count: 2, approval_hash: null })

    await expect(service.processQueued({ tenant_id: row.tenant_id, user_id: row.user_id })).resolves.toEqual({
      processed: 0, failed: 1,
    })
    expect(service.completeClaim).not.toHaveBeenCalled()
    expect(service.getAccountRecord).not.toHaveBeenCalled()
    expect(mocks.execute.mock.calls[0][0].parameters.slice(0, 4)).toEqual([
      'blocked', null, false, expect.stringContaining('approval_hash_mismatch'),
    ])
    expect(mocks.notify).toHaveBeenLastCalledWith({ tenantId: row.tenant_id, userId: row.user_id, sendId: row.id })
    expectNoSendEffects('queue restart / retry without approval')
  })

  it('reports an intentional dummy failure without success or an automatic resend', async () => {
    const service = prepare()
    oneClaim(service, row)
    mocks.googleSend.mockRejectedValueOnce({ response: { status: 503 } })

    await expect(service.processQueued({ tenant_id: row.tenant_id, user_id: row.user_id })).resolves.toEqual({
      processed: 0, failed: 1,
    })
    expect(service.completeClaim).not.toHaveBeenCalled()
    expect(mocks.execute.mock.calls[2][0].parameters.slice(0, 4)).toEqual([
      'delivery_unknown', null, false, expect.stringContaining('PROVIDER_SERVER_ERROR'),
    ])
    expect(mocks.notify).toHaveBeenLastCalledWith({ tenantId: row.tenant_id, userId: row.user_id, sendId: row.id })
    expect(mocks.googleSend).toHaveBeenCalledOnce()
    expect(() => expectNoSendEffects('negative control: Google dummy contacted')).toThrow('negative control: Google dummy contacted')
  })
})
