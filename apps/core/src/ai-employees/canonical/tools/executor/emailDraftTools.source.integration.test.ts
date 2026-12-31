import { CompiledQuery, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../../config/database'
import { createTestDb } from '../../../../tests/heartbeat/test-fixtures'

const ports = vi.hoisted(() => ({ execute: vi.fn(), bindings: vi.fn(), compose: vi.fn() }))
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: ports.execute } }))
vi.mock('../../../../services/ProactivePolicy', async original => ({
  ...(await original<typeof import('../../../../services/ProactivePolicy')>()),
  readProactiveOperationBindings: ports.bindings, proactiveOperationRefusal: async () => null,
}))
vi.mock('../../sources/mail-compose/compose', () => ({ previewMailCompose: ports.compose }))
vi.mock('./references', () => ({ getReferenceStore: () => ({}) }))
vi.mock('./principalMailExposure', () => ({ principalMailRefusal: async () => null, recordPrincipalMailRead: vi.fn() }))
vi.mock('./shared', async () => ({ ...(await import('./errors')), isChatThreadTenantVisible: async () => false,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE: 'mail unavailable' }))
import { executeCanonicalAgentEmailDraftTool } from './emailDraftTools'
import type { CanonicalAgentExecutorContext } from './shared'

const postgres = createTestDb()
afterAll(() => postgres.destroy())
const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`
const tenant = id(1), user = id(2), agent = id(3), account = id(4), thread = id(5)
const session = id(6), run = id(7), turn = id(8), message = id(9), wake = id(10)

/** Execute the production handler's SELECT on actual Postgres with read-only CTE fixtures.
 * No domain rows are created, no live database is used, and compose/provider effects are inert.
 * CTEs supply all joined source rows, so the real canonical wake predicate decides admission.
 */
function sourceDb(role: 'user' | 'system', validCause: boolean, foreignCarrier: boolean) {
  const driver = new DummyDriver()
  const ctes = `WITH user_settings AS (SELECT '${tenant}'::uuid tenant_id, '${user}'::uuid user_id,
      'sara.proactive'::text key, jsonb_build_object('thread_id','${thread}','session_id','${session}','agent_id','${agent}') value),
    chat_threads AS (SELECT '${thread}'::uuid id, '${tenant}'::uuid tenant_id, '${user}'::uuid owner_user_id,
      'private'::text visibility, false is_archived),
    agent_session_pending_event AS (SELECT '${wake}'::uuid id, '${tenant}'::uuid tenant_id, '${session}'::uuid session_id,
      'proactive.wakeup'::text event_type, jsonb_build_object('message_id','${message}','execution_principal','${foreignCarrier ? id(99) : user}',
        'session_wake_cause',jsonb_build_object('schema','sara.session-wake-cause.v1','cause_id','${validCause ? wake : id(99)}','session_id','${session}')) event_payload),
    chat_turn AS (SELECT '${turn}'::uuid id, '${tenant}'::uuid tenant_id, '${thread}'::uuid thread_id,
      '${message}'::uuid user_message_id, '${user}'::uuid requested_by_user_id, '${agent}'::uuid agent_id,
      '${session}'::uuid agent_session_id, '${run}'::uuid active_run_id, 'running'::text status, null::timestamptz cancel_requested_at),
    chat_messages AS (SELECT '${message}'::uuid id, '${thread}'::uuid thread_id, '${role}'::text role,
      true ai_context_enabled, null::uuid superseded_by_message_id, 'Exact durable source request'::text content) `
  driver.acquireConnection = async () => ({
    executeQuery: (query: CompiledQuery) => postgres.executeQuery(CompiledQuery.raw(ctes + query.sql, query.parameters)),
    streamQuery: async function* () { throw new Error('No streaming in source admission') },
  }) as never
  return new Kysely<Database>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
}

beforeEach(() => {
  ports.bindings.mockReset().mockResolvedValue([{ userId: user, settings: { prepare_mail_drafts: true } }])
  ports.compose.mockReset().mockResolvedValue({ subject: 'TEST writer subject', body_text: 'TEST text composed by the mail writer', recipient: 'test@example.com',
    workload: 'mail.compose', model: 'fixture', provider: 'fixture', prompt_id: 'fixture', trace_id: 'fixture', formality_source: 'proposal',
    evidence: { examples: [], sample_scope: 'owner_across_recipients' },
    thread_grounding: { reference_warnings: [], intent_corrections: [] } })
  ports.execute.mockReset().mockResolvedValue({ status: 'success', execution: { status: 'success' },
    data: [{ type: 'email.draft.create.result', state: 'created', draft_id: account,
      provider_draft: { id: 'fixture', provider: 'google', account_id: account, account_email: 'test@example.com' } }] })
})

describe('9.12 durable draft source admission on Postgres', () => {
  it.each([
    { name: 'normal user request without a wake', role: 'user' as const, validCause: false, allowed: true, prepareDrafts: true, foreignCarrier: false },
    { name: 'verified system wake carrier', role: 'system' as const, validCause: true, allowed: true, prepareDrafts: true, foreignCarrier: false },
    { name: 'forged system carrier with mismatched cause', role: 'system' as const, validCause: false, allowed: false, prepareDrafts: true, foreignCarrier: false },
    { name: 'disabled Proactive draft switch', role: 'system' as const, validCause: true, allowed: false, prepareDrafts: false, foreignCarrier: false },
    { name: 'foreign system wake principal', role: 'system' as const, validCause: true, allowed: false, prepareDrafts: true, foreignCarrier: true },
  ])('$name', async ({ role, validCause, allowed, prepareDrafts, foreignCarrier }) => {
    ports.bindings.mockResolvedValue(role === 'user' ? [] : [{ userId: user, settings: { prepare_mail_drafts: prepareDrafts } }])
    const db = sourceDb(role, validCause, foreignCarrier)
    const ctx: CanonicalAgentExecutorContext = { db,
      input: { tenantId: tenant, userId: user, agentId: agent, toolName: 'email_draft_create', payload: {},
        runtime: { sessionId: session, runId: run, stepId: id(11), toolCallId: 'fixture',
          chatTurnId: turn, chatThreadId: thread, sourceMessageId: message } },
      parsed: { data: { mode: 'draft', subject: 'TEST draft', body_text: 'TEST unsent body', to_addrs: [{ email: 'test@example.com' }] } } }
    try {
      const result = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx))!)
      if (allowed) {
        expect(result).toMatchObject({ state: 'created', sent: false })
        expect(ports.compose).toHaveBeenCalledWith(expect.objectContaining({ ownerRequest: 'Exact durable source request' }))
        expect(ports.execute).toHaveBeenCalledOnce()
        const saved = ports.execute.mock.calls[0][0].raw_intent.payload
        expect(saved.body_text).toBe('TEST text composed by the mail writer')
        expect(saved.body_text).not.toBe((ctx.parsed.data as { body_text: string }).body_text)
      } else {
        expect(result).toMatchObject({ error_code: 'POLICY_DENIED' })
        if (prepareDrafts) expect(result.message).toContain('active owner request is no longer available')
        else expect(result.detected.reason).toBe('proactive_mail_drafts_disabled')
        expect(ports.compose).not.toHaveBeenCalled()
        expect(ports.execute).not.toHaveBeenCalled()
      }
    } finally { await db.destroy() }
  })
})
