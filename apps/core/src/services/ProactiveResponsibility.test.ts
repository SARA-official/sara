import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const state = vi.hoisted(() => ({ records: [] as Array<Record<string, unknown>>, metadata: [] as Array<Record<string, unknown>>,
  drafts: [] as Array<Record<string, unknown>>, queries: [] as CompiledQuery[], read: vi.fn(), metadataRead: vi.fn(),
  bindings: [] as Array<Record<string, unknown>>, compose: vi.fn(), persist: vi.fn() }))
vi.mock('./read-adapters/ReadAdapterRegistry', () => ({
  createDefaultReadAdapterRegistry: () => ({}),
  readWorkspaceDomain: async (_registry: unknown, input: Record<string, unknown>) => {
    state.read(input)
    return { records: state.records, meta: { coverage: { has_more: false }, answerability: { answerability: 'AUTHORITATIVE' } } }
  },
}))
vi.mock('./retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class {
  async readSourceTitleMetadata(input: Record<string, unknown>) { state.metadataRead(input); return state.metadata }
} }))
vi.mock('./EmailReplyJudgmentService', () => ({ EmailReplyJudgmentService: class { async latest() { return null } } }))
// Exercise the actual draft handler and its real register helpers. Only model/persistence and
// unrelated full-executor ports are inert; no mail, provider call or real database is involved.
vi.mock('../coreengine/coreEngine', () => ({ coreEngine: { execute: state.persist } }))
vi.mock('./ProactivePolicy', () => ({ readProactiveOperationBindings: async () => state.bindings }))
vi.mock('./TenantAccessService', () => ({ tenantAccessService: { resolveTenantContextFresh: vi.fn() } }))
vi.mock('./DefaultIntegrationAccountService', () => ({ defaultIntegrationAccountService: { resolveDefaultAccount: vi.fn() } }))
vi.mock('../ai-employees/canonical/sources/mail-compose/compose', () => ({ previewMailCompose: state.compose }))
vi.mock('../ai-employees/canonical/sources/mail-compose/context', () => ({ MailComposeError: class extends Error {} }))
vi.mock('../ai-employees/canonical/sources/mail-compose/settings', () => ({
  proposeMailComposeRule: vi.fn(), mailComposePreviewSchema: { parse: () => { throw new Error('Preview is outside these cases') } },
}))
vi.mock('../ai-employees/canonical/tools/executor/references', () => ({ getReferenceStore: () => ({}) }))
vi.mock('../ai-employees/canonical/tools/executor/principalMailExposure', () => ({
  principalMailRefusal: async () => null, recordPrincipalMailRead: vi.fn(),
}))
vi.mock('../ai-employees/canonical/tools/executor/shared', async () => ({
  ...(await import('../ai-employees/canonical/tools/executor/errors')),
  isChatThreadTenantVisible: async () => false, MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE: 'Private mail is unavailable here.',
}))
import { PROACTIVE_RESPONSIBILITIES, findOpenBackgroundThreadDraft, readBackgroundReplyThread, readProactiveResponsibility } from './ProactiveResponsibility'
import { executeCanonicalAgentEmailDraftTool } from '../ai-employees/canonical/tools/executor/emailDraftTools'
import type { CanonicalAgentExecutorContext } from '../ai-employees/canonical/tools/executor/shared'
const tenantId = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
const userId = '18dc33a9-0000-4000-8000-000000000001'
const messageId = '11111111-1111-4111-8111-111111111111'
const threadId = '22222222-2222-4222-8222-222222222222'
const scope = { tenantId, userId }
function database() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    state.queries.push(query)
    if (query.sql.includes('from "outbound_draft"')) return { rows: state.drafts.slice(0, 1) }
    if (query.sql.includes('from "email_message"')) return { rows: [{ thread_id: threadId }] }
    return { rows: [] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  return new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
}
beforeEach(() => {
  state.records = []; state.metadata = []; state.drafts = []; state.queries = []
  state.read.mockClear(); state.metadataRead.mockClear()
  state.bindings = []
  state.compose.mockReset().mockImplementation(async (input: { subject: string; intent: string }) => ({
    subject: input.subject, body_text: input.intent, workload: 'mail.compose', model: 'fixture',
    prompt_id: 'fixture', trace_id: 'fixture', formality_source: 'proposal',
  }))
  state.persist.mockReset().mockResolvedValue({ status: 'success', execution: { status: 'success' }, data: [{
    type: 'email.draft.create.result', state: 'created', draft_id: 'new',
    provider_draft: { id: 'native', provider: 'google', account_id: 'account', account_email: 'owner@example.com' },
  }] })
})
describe('9.8 responsibility ownership and one-thread-one-draft state', () => {
  it('lists the ten measured owners without inventing unbuilt mail routines or object-state proof', async () => {
    const rows = await readProactiveResponsibility({} as never, scope)
    expect(PROACTIVE_RESPONSIBILITIES).toHaveLength(10)
    expect(rows.find(row => row.case_type === 'outgoing_missing_reply')).toMatchObject({ plan: '8.7 B', built: false, responsibility: 'free', state: 'not_built' })
    expect(rows.find(row => row.case_type === 'incoming_reply_draft')).toMatchObject({ plan: '8.3', built: false, responsibility: 'free', state: 'not_built' })
    expect(rows.filter(row => row.built).every(row => row.state === 'not_checked' && row.state_scope === 'register_only')).toBe(true)
    expect(state.read).not.toHaveBeenCalled()
  })
  it('reports an existing draft of any origin only after canonical admission of the selected thread', async () => {
    const db = database()
    state.records = [{ ref: `email_thread:${threadId}` }]
    state.drafts = [{ id: 'a-human-draft', thread_id: threadId }]
    const rows = await readProactiveResponsibility(db, { ...scope, recordRef: `email_thread:${threadId}` })
    expect(state.read).toHaveBeenCalledWith(expect.objectContaining({ domain: 'email', readMode: 'thread', threadRef: `email_thread:${threadId}`, ...scope }))
    expect(rows.find(row => row.case_type === 'incoming_reply_draft')).toMatchObject({ responsibility: 'free', current_state: {
      routine: 'not_built', existing_draft_ref: 'outbound_draft:a-human-draft', rule: 'one_thread_one_draft; do not create another draft when one exists' }, state_scope: 'admitted_object' })
    const query = state.queries.find(query => query.sql.includes('from "outbound_draft"'))!
    expect(query.parameters).toEqual(expect.arrayContaining([tenantId, userId, threadId, 'draft']))
    expect(query.sql).not.toContain('created_by_agent')
    expect(query.sql).not.toContain('subject')
    await db.destroy()
  })
  it('does not inspect draft state when the exact thread is not currently admitted', async () => {
    const db = database()
    await expect(readProactiveResponsibility(db, { ...scope, recordRef: `email_thread:${threadId}` })).rejects.toThrow('not currently readable')
    expect(state.queries).toEqual([])
    await db.destroy()
  })
  it('reauthorizes a reply message body-free before resolving its own thread', async () => {
    const db = database()
    state.metadata = [{ ref: `email_message:${messageId}` }]
    expect(await readBackgroundReplyThread(db, { ...scope, replyMessageId: messageId })).toBe(threadId)
    expect(state.metadataRead).toHaveBeenCalledWith({ ...scope, recordRefs: [`email_message:${messageId}`] })
    const query = state.queries[0]
    expect(query.parameters).toEqual(expect.arrayContaining([tenantId, userId, messageId]))
    expect(query.sql).toContain('"deleted_at" is null')
    expect(query.sql).not.toContain('body')
    await db.destroy()
  })
  it('does not resolve a foreign or withdrawn reply message when the canonical mail reader denies it', async () => {
    const db = database()
    await expect(readBackgroundReplyThread(db, { ...scope, replyMessageId: messageId })).rejects.toThrow('not currently readable')
    expect(state.queries).toEqual([])
    await db.destroy()
  })
  it('selects only an open own-user own-tenant draft without assuming its origin', async () => {
    const db = database()
    state.drafts = [{ id: 'existing', thread_id: threadId }]
    expect(await findOpenBackgroundThreadDraft(db, { ...scope, threadId })).toMatchObject({ id: 'existing' })
    const query = state.queries[0]
    expect(query.sql).toContain('"tenant_id" =')
    expect(query.sql).toContain('"user_id" =')
    expect(query.sql).toContain('"thread_id" =')
    expect(query.sql).toContain('"state" =')
    expect(query.parameters).toEqual(expect.arrayContaining([tenantId, userId, threadId, 'draft']))
    await db.destroy()
  })
  const draftContext = (db: Kysely<any>): CanonicalAgentExecutorContext => ({
    db: db as never, input: { ...scope, agentId: 'agent', toolName: 'email_draft_create', payload: {},
      runtime: { sessionId: 'session', runId: 'run', stepId: 'step' } },
    parsed: { data: { subject: 'TEST 9.8', body_text: 'Please reply.', reply_message_id: messageId } },
  })
  it('returns the existing B thread draft without composition, persistence or a send', async () => {
    const db = database()
    state.bindings = [{ userId }]; state.metadata = [{ ref: `email_message:${messageId}` }]
    state.drafts = [{ id: 'existing', thread_id: threadId }]
    const result = JSON.parse((await executeCanonicalAgentEmailDraftTool(draftContext(db)))!)
    expect(result).toMatchObject({ outcome: 'executed_no_effect', canonical_receipt: true, draft_ref: 'outbound_draft:existing', sent: false, saved: false })
    expect(state.compose).not.toHaveBeenCalled()
    expect(state.persist).not.toHaveBeenCalled()
    await db.destroy()
  })
  it('rechecks B immediately before persistence when a human draft appeared during composition', async () => {
    const db = database()
    state.bindings = [{ userId }]; state.metadata = [{ ref: `email_message:${messageId}` }]
    state.compose.mockImplementation(async () => {
      state.drafts = [{ id: 'appeared-during-compose', thread_id: threadId }]
      return { subject: 'TEST 9.8', body_text: 'Prepared text.' }
    })
    const result = JSON.parse((await executeCanonicalAgentEmailDraftTool(draftContext(db)))!)
    expect(result).toMatchObject({ outcome: 'executed_no_effect', draft_ref: 'outbound_draft:appeared-during-compose', sent: false })
    expect(state.compose).toHaveBeenCalledOnce()
    expect(state.persist).not.toHaveBeenCalled()
    await db.destroy()
  })
  it('leaves ordinary chat draft creation unchanged even when a thread has an open draft', async () => {
    const db = database()
    state.drafts = [{ id: 'another-draft', thread_id: threadId }]
    const result = JSON.parse((await executeCanonicalAgentEmailDraftTool(draftContext(db)))!)
    expect(result).toMatchObject({ draft_ref: 'outbound_draft:new', sent: false })
    expect(state.compose).toHaveBeenCalledOnce()
    expect(state.persist).toHaveBeenCalledOnce()
    expect(state.metadataRead).not.toHaveBeenCalled()
    expect(state.queries).toEqual([])
    await db.destroy()
  })
  it('does not create or compose a B draft after the original source was withdrawn', async () => {
    const db = database()
    state.bindings = [{ userId }]
    const result = JSON.parse((await executeCanonicalAgentEmailDraftTool(draftContext(db)))!)
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(state.compose).not.toHaveBeenCalled()
    expect(state.persist).not.toHaveBeenCalled()
    expect(state.queries).toEqual([])
    await db.destroy()
  })
  it('translates the atomic canonical-owner refusal into B no-effect instead of retrying persistence', async () => {
    const db = database()
    state.bindings = [{ userId }]; state.metadata = [{ ref: `email_message:${messageId}` }]
    state.persist.mockResolvedValue({ status: 'success', execution: { status: 'noop' }, data: [{
      type: 'email.draft.create.result', state: 'refused', sent: false,
      error: { code: 'PROACTIVE_THREAD_DRAFT_EXISTS', status: 409,
        existing_draft_id: 'atomic-existing', thread_id: threadId },
    }] })
    const result = JSON.parse((await executeCanonicalAgentEmailDraftTool(draftContext(db)))!)
    expect(result).toMatchObject({ outcome: 'executed_no_effect', canonical_receipt: true, draft_ref: 'outbound_draft:atomic-existing', sent: false })
    expect(state.persist).toHaveBeenCalledOnce()
    await db.destroy()
  })
})
