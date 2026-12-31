import { randomUUID } from 'node:crypto'
import { CompiledQuery, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../../config/database'
import { createTestDb } from '../../../../tests/heartbeat/test-fixtures'

const ports = vi.hoisted(() => ({ execute: vi.fn(), bindings: vi.fn(), generate: vi.fn(), native: vi.fn(), context: {} as any }))
vi.mock('../../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: ports.execute } }))
vi.mock('../../../../services/ProactivePolicy', async original => ({
  ...(await original<typeof import('../../../../services/ProactivePolicy')>()),
  readProactiveOperationBindings: ports.bindings, proactiveOperationRefusal: async () => null,
}))
vi.mock('../../../../services/ProactiveResponsibility', () => ({
  readBackgroundReplyThread: async () => '00000000-0000-4000-8000-000000000005',
  findOpenBackgroundThreadDraft: async () => null,
}))
vi.mock('../../../../services/EmailMessageAssessmentRead', () => ({
  readCurrentMailAssessments: async (_db: unknown, _tenant: string, _user: string, refs: string[]) =>
    new Map(refs.map(ref => [ref, { status: 'complete', important: true, needs_decision: true }])),
}))
vi.mock('../../sources/mail-compose/context', async () => ({
  MailComposeError: (await import('../../sources/mail-compose/errors')).MailComposeError,
  loadMailComposeContext: async () => ports.context,
  mailSentEvidenceForModel: (evidence: unknown) => evidence,
}))
vi.mock('../../../../ai-runtime/gateway', () => ({
  AIModelGateway: class { generate = ports.generate; evaluateNativeIntent = ports.native }, rebindResolvedProfileToModel: vi.fn(),
}))
vi.mock('../../../../ai-runtime/profiles', () => ({
  runtimeProfileResolver: { resolve: async () => ({ profile: { model: 'fixture', max_tokens: 2048 } }) },
}))
vi.mock('../../../../ai-runtime/workloads', () => ({
  persistentAIWorkloadResolver: { resolve: async () => ({ metadata: { model: 'fixture' } }) },
}))
vi.mock('./references', () => ({ getReferenceStore: () => ({}) }))
vi.mock('./principalMailExposure', () => ({ principalMailRefusal: async () => null, recordPrincipalMailRead: vi.fn() }))
vi.mock('./shared', async () => ({ ...(await import('./errors')), isChatThreadTenantVisible: async () => false,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE: 'mail unavailable' }))
vi.mock('../../../../services/outbound/delivery/OutboundHardGateSettingService', () => ({
  evaluateOutboundGateForSender: async () => ({ allowed: true }),
}))
import { executeCanonicalAgentEmailDraftTool } from './emailDraftTools'
import type { CanonicalAgentExecutorContext } from './shared'

const postgres = createTestDb()
afterAll(() => postgres.destroy())
const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`
const tenant = id(1), user = id(2), account = id(4), thread = id(5), draftId = id(12), traceId = id(13)
const recipient = 'sara.test_user+82@gmail.com'
const subject = 'TEST 10.72 reply'
const body = 'Hi,\n\nTEST: Thank you for the request.'
const alternatives = [
  { label: 'Decline', subject: 'TEST 10.72 decline', body_text: 'Hi,\n\nTEST: I cannot accept the request.' },
  { label: 'Ask first', subject: 'TEST 10.72 question', body_text: 'Hi,\n\nTEST: Could you clarify the request?' },
]
const reasons = ['Andere Antwort bevorzugt', 'Anfrage noch offen', 'Antwort zu verbindlich']

beforeEach(() => {
  vi.clearAllMocks()
  ports.context = {
    recipient, user_language: 'de', settings: { instruction: { effective_text: '' }, rules: [], supporting_read_timeout_ms: 15_000 },
    me: { name: 'Owner', display_name: 'Owner', email: recipient },
    counterpart: { name: 'Recipient', email: recipient,
      knowledge: { contact: { status: 'unavailable', reason: 'No fixture contact knowledge.', receipts: [] }, companies: [] } },
    contact: { formality: 'du' },
    confirmed_profile: { formality: 'du', salutation: 'Hi', closing: '', tone_note: 'TEST fixture' },
    recent_sent: { examples: [], continuation: { token: null } }, reply: null, conversation: null,
    identity: 'Owner', signature: 'Owner', base_communication_tone: null, phase_timings_ms: { total_ms: 0 },
    reply_thread_state: { latest_message: null, latest_own_message: null, latest_counterpart_message: null },
    appointment_counterpart_text: '', calendar_availability: { coverage_complete: true, slots: [] },
  }
  // Keep the real writer, option validation and tool persistence connected. Only provider I/O
  // and context/source admission (covered by the adjacent source suite) are fixtures.
  ports.native.mockReset().mockImplementation(async request => {
    const choices: Record<string, string> = { address_form: 'own_du', address_form_consistency: 'consistent',
      appointment_request: 'other', owner_requests_decline: 'other', appointment_integrity: 'consistent', closing: 'keep' }
    return { status: 'completed', trace_id: id(14), model: 'fixture',
      answers: Object.fromEntries(Object.entries(request.questions).map(([key, value]) => {
        const question = value as { criteria: Record<string, string> }
        const choice = key.startsWith('draft_sentence_') ? 'supported' : choices[key]
        if (!choice || !Object.hasOwn(question.criteria, choice)) throw new Error(`Unexpected fixture judgment: ${key}`)
        return [key, { type: 'choice', choice, confidence: 1 }]
      })) }
  })
  ports.generate.mockReset().mockImplementation(async request => {
    const purpose = request.runtime_context.metadata.call_purpose
    const output = purpose === 'writing' ? {
      subject, body_text: body,
      profile: { formality: 'du', salutation: 'Hi', closing: '', tone_note: 'TEST fixture' },
      style_check: { no_sarcasm: true, no_stock_phrases: true, uses_recipient_voice: true },
      requested_character_checks: [], alternatives, rejection_reasons: reasons,
      thread_grounding: { intent_corrections: [], appointment_action: 'none', appointment_choices: [], appointment_proposal_paragraphs: [] },
      decision_option_checks: {
        alternatives: alternatives.map(() => ({ grounded: true, formality_matches: true, language_matches: true })),
        rejection_reasons: reasons.map(() => ({ language_matches: true })),
      },
    } : { faithful: true, gaps: [] }
    return { final_text: JSON.stringify(output), stop_reason: 'final', model: 'fixture', provider: 'fixture', trace_id: traceId }
  })
})

describe('10.72 background options from the writing call to Postgres', () => {
  it.each([
    { name: 'background draft', background: true, mode: 'draft', surface: 'chat', options: 'full', count: 2, stored: true },
    { name: 'chat draft', background: false, mode: 'draft', surface: 'chat', options: 'reasons', count: 0, stored: true },
    { name: 'background preview', background: true, mode: 'preview', surface: 'chat', options: 'none', count: 0, stored: false },
    { name: 'task preview', background: false, mode: 'preview', surface: 'task', options: 'none', count: 0, stored: false },
  ] as const)('$name', async ({ background, mode, surface, options, count, stored }) => {
    // The integration runner permits only its isolated test database. These two scratch tables
    // exercise the production INSERT/SELECT without creating domain fixtures or claiming RLS proof.
    const schema = `test_1072_${randomUUID().replaceAll('-', '')}`
    await postgres.schema.createSchema(schema).execute()
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: (query: CompiledQuery) => postgres.executeQuery(CompiledQuery.raw(
        query.sql.replaceAll('public.outbound_draft', `"${schema}".outbound_draft`)
          .replaceAll('public.decision_option_set', `"${schema}".decision_option_set`), query.parameters)),
      streamQuery: async function* () { throw new Error('No streaming in option persistence') },
    }) as never
    const db = new Kysely<Database>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
      createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
    try {
      await sql`CREATE TABLE ${sql.id(schema, 'outbound_draft')} (
        id uuid, tenant_id uuid, user_id uuid, version integer, state text, subject text, body_text text, body_html text
      )`.execute(postgres)
      await sql`CREATE TABLE ${sql.id(schema, 'decision_option_set')} (
        id uuid DEFAULT gen_random_uuid(), tenant_id uuid, user_id uuid, target_type text, target_id uuid,
        target_version integer, alternatives jsonb, rejection_reasons jsonb, producer text, prompt_id text, trace_id uuid, model text,
        UNIQUE(tenant_id,target_type,target_id,target_version)
      )`.execute(postgres)
      ports.bindings.mockResolvedValue(background ? [{ userId: user, settings: { prepare_mail_drafts: true } }] : [])
      ports.execute.mockReset().mockImplementation(async intent => {
        const payload = intent.raw_intent.payload
        // The canonical owner returns only after its exact saved snapshot is committed.
        await sql`INSERT INTO ${sql.id(schema, 'outbound_draft')}
          VALUES (${draftId}::uuid,${tenant}::uuid,${user}::uuid,1,'draft',${payload.subject},${payload.body_text},${payload.body_html})`.execute(postgres)
        return { status: 'success', execution: { status: 'success' }, data: [{
          type: 'email.draft.create.result', state: 'created', draft_id: draftId,
          provider_draft: { id: 'TEST fixture', provider: 'google', account_id: account, account_email: recipient },
          draft_snapshot: { id: draftId, version: 1, subject: payload.subject, body_text: payload.body_text,
            body_html: payload.body_html, source_account_id: account, thread_id: thread, reply_message_id: id(9),
            to_addrs: [{ email: recipient }], cc_addrs: [], bcc_addrs: [], attachments: [] },
        }] }
      })
      const ctx: CanonicalAgentExecutorContext = { db,
        input: { tenantId: tenant, userId: user, agentId: id(3), toolName: 'email_draft_create', payload: {},
          runtime: { sessionId: id(6), runId: id(7), stepId: id(11), readSurface: surface } },
        parsed: { data: { mode, subject, body_text: 'TEST source intent', reply_message_id: id(9), to_addrs: [{ email: recipient }] } },
      }
      // Preview resolves the original mailbox through the ordinary scoped reader.
      if (!stored) {
        await sql`CREATE TABLE ${sql.id(schema, 'email_message')} (
          id uuid, tenant_id uuid, user_id uuid, thread_id uuid, source_account_id uuid, deleted_at timestamptz
        )`.execute(postgres)
        await sql`INSERT INTO ${sql.id(schema, 'email_message')}
          VALUES (${id(9)}::uuid,${tenant}::uuid,${user}::uuid,${thread}::uuid,${account}::uuid,NULL)`.execute(postgres)
      }
      // Unqualified Kysely preview reads use the same scratch schema as the raw persistence SQL.
      const scopedDb = db.withSchema(schema)
      const result = JSON.parse((await executeCanonicalAgentEmailDraftTool({ ...ctx, db: scopedDb }))!)
      expect(result).toMatchObject({ state: stored ? 'created' : 'preview', saved: stored, sent: false })
      const rows = await sql<Record<string, unknown>>`SELECT * FROM ${sql.id(schema, 'decision_option_set')}`.execute(postgres)
      expect(rows.rows).toHaveLength(stored ? 1 : 0)
      if (stored) {
        expect(result.decision_options_storage).toMatchObject({ state: 'stored', option_set_id: rows.rows[0]!.id })
        expect(rows.rows[0]).toMatchObject({ tenant_id: tenant, user_id: user, target_id: draftId, target_version: 1,
          producer: background ? 'background' : 'chat', alternatives: count ? alternatives : [],
          rejection_reasons: reasons, trace_id: traceId, model: 'fixture', prompt_id: result.composition.prompt_id })
        expect(ports.execute).toHaveBeenCalledOnce()
      } else expect(ports.execute).not.toHaveBeenCalled()
      const requests = ports.generate.mock.calls.map(([request]) => request)
      expect(requests.map(request => request.runtime_context.metadata.call_purpose)).toEqual(['writing', 'intent_check'])
      const writerInput = JSON.parse(requests[0].messages[1].content[0].text)
      if (options === 'none') expect(writerInput).not.toHaveProperty('decision_options')
      else expect(writerInput.decision_options).toEqual({ mode: options, user_language: 'de' })
      expect(requests[0].runtime_context.metadata.compose_trace_id).toEqual(expect.any(String))
      expect(requests[1].runtime_context.metadata.compose_trace_id).toBe(requests[0].runtime_context.metadata.compose_trace_id)
    } finally {
      await db.destroy()
      await postgres.schema.dropSchema(schema).cascade().execute()
    }
  })
})
