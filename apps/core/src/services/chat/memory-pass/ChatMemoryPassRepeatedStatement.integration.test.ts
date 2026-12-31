import { commitNeighborQuestion, type finishChatMemoryPassRepresentations } from './ChatMemoryPassNeighbors'
import { WIKI_ITEM_ACTION_CONSUMER_ID, WIKI_ITEM_ACTION_PROFILE_ID, WIKI_ITEM_ACTION_SOURCE_CLASS } from '../../semantic-memory/wiki/ObjectWikiItemActionContracts'
import { KnowledgeRetractionService } from '../../atomic-units/KnowledgeRetractionService'
import { OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION } from '../../semantic-memory/wiki/ObjectWikiProjectionContracts'
import { readChatAutomaticMemoryReceipt } from './ChatAutomaticMemoryReceipt'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { createTenantContextTestDb, createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { TenantSettingsService } from '../../TenantSettingsService'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { getAtomicContextProfileContract } from '../../atomic-units/AtomicContextProfileContract'
import { GovernedChatAtomicUnitMaterializer } from '../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID, CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION } from '../ChatAtomicUnitMaterializationContract'
import { CHAT_MEMORY_PASS_SETTING_KEY } from '../../../settings/paretoRegistry'
import { withCandidatePhaseTimings, type CandidatePhaseTimes } from '../../../config/candidate-phase-timings'

// Real ledger, executor, commit loop, writer and RLS. Only the model, its judge, the candidate search and
// the neighbour check are replaced.
const m = vi.hoisted(() => ({ model: vi.fn(), check: vi.fn(), sources: [] as unknown[], memories: [] as unknown[], native: vi.fn() }))
vi.mock('./ChatMemoryPassModel', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassModel')>(), runChatMemoryPassModel: m.model }))
vi.mock('./ChatMemoryPassCandidateBlock', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassCandidateBlock')>(),
  buildChatMemoryPassCandidateBlock: async () => ({ sources: m.sources, objects: [], memories: m.memories, envelope: '' }) }))
vi.mock('./ChatMemoryPassNeighbors', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassNeighbors')>(),
  finishChatMemoryPassRepresentations: async (_db: unknown, input: { onCheck: (check: unknown, judgments: unknown[]) => void }) => {
    await m.check(input)
    input.onCheck({ eligible_new_fact_anchors: 0, status: 'not_applicable', reason: 'no_comparable_new_entry', judgments: 0 }, [])
    return []
  } }))
vi.mock('../../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = m.native },
}))
import { ensureChatMemoryPassJob, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { ChatMemoryPassExecutor } from './ChatMemoryPassExecutor'

const tenantId = id(), threadId = id(), sessionId = id(), agentId = id()
const admin = createTestDb()
let db: Kysely<Database>, userId: string
const sentence = 'The test colour is cobalt.'

beforeAll(async () => {
  process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 ??= randomBytes(32).toString('base64url')
  db = createTenantContextTestDb()
  await ensureTenant(admin, tenantId)
  userId = id()
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${userId + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES (${userId}::uuid,${userId}::uuid,${userId + '@example.test'},'Owner',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`.execute(admin)
  await sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${userId}::uuid`.execute(admin)
  await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,'user')`.execute(admin)
  await new TenantSettingsService(admin).upsertSetting({ tenantId, key: CHAT_MEMORY_PASS_SETTING_KEY,
    value: { enabled: true, dry_run: false, catalog_variant: true }, actorKind: 'service', reason: 'Isolated repeat fixture' })
  const evidence = JSON.stringify({ schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
    operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
    target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } })
  for (const [capability, version] of [[CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID, CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION],
    [OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION],
    [getAtomicContextProfileContract('current').rolloutCapabilityId, '1.0.0'],
    [getAtomicContextProfileContract('timeline').rolloutCapabilityId, '1.0.0']])
    await sql`INSERT INTO tool_broker_capability_rollout_decision(tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
      VALUES (${tenantId}::uuid,${capability},${version},${id()},'default','applied','Repeat fixture',${evidence}::jsonb,${randomBytes(32).toString('hex')})`.execute(admin)
  await sql`INSERT INTO atomic_unit_au7_governance_decision(tenant_id,consumer_id,object_family,profile_id,label_key,source_class,
    capability_id,capability_version,stage,enabled,decision_revision,evidence_hash,allowed_operations,decided_by)
    VALUES (${tenantId}::uuid,${WIKI_ITEM_ACTION_CONSUMER_ID},'chat_thread',${WIKI_ITEM_ACTION_PROFILE_ID},'chat.open_question',${WIKI_ITEM_ACTION_SOURCE_CLASS},
      ${OBJECT_WIKI_EDIT_CAPABILITY_ID},${OBJECT_WIKI_EDIT_CAPABILITY_VERSION},'default',true,'question-fixture',${randomBytes(32).toString('hex')},ARRAY['governed_update']::text[],'operator')`.execute(admin)
  await admin.insertInto('agent').values({ id: agentId, tenant_id: tenantId, name: 'Repeat fixture', agent_key: `repeat-${agentId}`,
    display_name: 'Repeat fixture', role: 'communicator', status: 'active', created_by: 'system' } as never).execute()
  await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId, owner_user_id: userId, title: 'TEST repeat', visibility: 'private' } as never).execute()
  await admin.insertInto('agent_session').values({ id: sessionId, tenant_id: tenantId, session_type: 'chat', source_entity_type: 'chat_thread',
    source_entity_id: threadId, agent_id: agentId, status: 'idle', active_run_id: null } as never).execute()
}, 120_000)
afterAll(async () => { await Promise.all([db?.destroy(), admin.destroy()]) })

/** One finished turn in which the sender says the sentence, and its memory pass. Returns how the pass ended. */
async function says(sender: 'owner_delegate' | 'agent', text = sentence, pair?: {
  direct: string; pass: string; expected: string; relation: 'new' | 'same_as'; parts: string[]
}) {
  m.memories = []
  m.native.mockReset().mockImplementation(({ questions }) => ({ status: 'completed', model: 'isolated',
    answers: { withdraw: { type: 'noul', noul: 0.01 }, foreign: { type: 'noul', noul: 0.01 },
      statement_person: { type: 'choice', choice: 'speaker_only', confidence: 0.99 },
      ...Object.fromEntries((pair?.parts ?? []).flatMap((choice, i) => {
        const ref = 'part_' + (i + 1)
        return questions[ref] ? [[ref, { type: 'choice', choice, confidence: 0.99 }]] : []
      })) } }))
  const now = new Date()
  const source: ChatMemoryPassSource = { tenantId, turnId: id(), threadId, sessionId, sourceRunId: id(), requestedByUserId: userId, userMessageId: id(), replyMessageId: id() }
  await admin.insertInto('agent_session_run').values({ id: source.sourceRunId, tenant_id: tenantId, session_id: sessionId, run_type: 'manual',
    execution_mode: 'native', agent_loop_version: 'canonical', started_at: now, finished_at: now, tool_scope_snapshot_json: { kind: 'chat' } } as never).execute()
  await admin.insertInto('chat_messages').values([
    { id: source.userMessageId, thread_id: threadId, role: 'user', content: text, agent_session_id: sessionId, message_params: { sender: { class: sender } } },
    { id: source.replyMessageId, thread_id: threadId, role: 'assistant', content: 'Understood.', agent_session_id: sessionId, agent_session_run_id: source.sourceRunId },
  ] as never).execute()
  await admin.insertInto('chat_turn').values({ id: source.turnId, tenant_id: tenantId, thread_id: threadId, user_message_id: source.userMessageId,
    requested_by_user_id: userId, agent_id: agentId, agent_session_id: sessionId, status: 'completed', terminal_reason: 'assistant_reply_persisted',
    final_message_id: source.replyMessageId, completed_at: now, active_run_id: null } as never).execute()
  await admin.updateTable('agent_session_run').set({ chat_turn_id: source.turnId }).where('id', '=', source.sourceRunId).execute()
  await admin.updateTable('chat_messages').set({ chat_turn_id: source.turnId }).where('id', '=', source.replyMessageId).execute()
  m.sources = [{ ref: 'g0', id: source.userMessageId, type: 'chat_message', role: 'agent', senderClass: sender, text }]
  const value = pair?.pass ?? text
  const proposals = { entries: [{ ref: 'f1', kind: 'fact', subject: { type: 'chat_thread' }, scope: 'thread', value, language: 'en',
    derivation: 'agent_statement', wording: 'literal', relation: pair?.relation ?? 'new', ...(pair?.relation === 'same_as' ? { target: 'm1' } : {}),
    sources: [{ ref: 'g0', role: 'statement', quote: value }] }] }
  m.model.mockResolvedValue({ proposals, rawArguments: proposals, model: 'isolated', protocol: 'openai_chat_completions',
    usage: { input_tokens: 1, output_tokens: 1 }, cacheBoundary: 'no_main_wire', snapshotSha256: null })
  return runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, async () => {
    let directId: string | undefined
    if (pair) {
      await admin.updateTable('agent_session_run').set({ finished_at: null }).where('id', '=', source.sourceRunId).execute()
      await admin.updateTable('chat_turn').set({ status: 'running', terminal_reason: null, completed_at: null,
        final_message_id: null, active_run_id: source.sourceRunId }).where('id', '=', source.turnId).execute()
      const start = text.indexOf(pair.direct)
      const direct = await new GovernedChatAtomicUnitMaterializer(db).materializeExplicitStatement({
        tenantId, requestedByUserId: userId, threadId, turnId: source.turnId, runId: source.sourceRunId,
        userMessageId: source.userMessageId, memorySourceSender: { class: sender }, memorySourceForm: 'literal',
        memoryScope: 'thread', classifier: { provider: 'isolated', model: 'fixture', promptVersion: 'fixture' },
        proposal: { assertionId: 'statement', category: 'source_fact', labelKey: 'chat.source_fact',
          summary: pair.direct, sourceQuote: pair.direct, sourceStart: start, sourceEnd: start + pair.direct.length },
      })
      if (pair.parts.length === 4 && pair.relation === 'same_as')
        expect(['activated', 'confirmed'], direct.reason).toContain(direct.status)
      else expect(direct.status, direct.reason).toBe('activated')
      expect(direct.rememberReceipt?.sourceQuote === pair.expected).toBe(true)
      expect(direct.statement === pair.expected).toBe(true)
      directId = direct.unitId
      m.memories.push({ ref: 'm1', unitId: directId, value: direct.statement, savedThisTurn: true,
        scope: 'thread', subject_type: 'chat_thread', kind: 'observation', sourceClass: 'source_explicit' })
      await admin.updateTable('agent_session_run').set({ finished_at: now }).where('id', '=', source.sourceRunId).execute()
      await admin.updateTable('chat_turn').set({ status: 'completed', terminal_reason: 'assistant_reply_persisted',
        completed_at: now, final_message_id: source.replyMessageId, active_run_id: null }).where('id', '=', source.turnId).execute()
    }
    await ensureChatMemoryPassJob(db, source)
    const job = () => admin.selectFrom('prepared_job').selectAll().where('tenant_id', '=', tenantId)
      .where('idempotency_key', '=', `chat-memory-pass:${source.turnId}`).executeTakeFirstOrThrow()
    const { id: preparedJobId } = await job(), workerId = 'isolated-worker'
    const claim = await new PreparedWorkLedgerService(db).claim({ tenantId, preparedJobId, workerId, leaseSeconds: 60 })
    await new ChatMemoryPassExecutor(db).executeClaimed({ tenantId, preparedJobId, workerId, leaseGeneration: claim.envelope!.leaseGeneration })
    const { status, error_json } = await job()
    return { status, error: error_json, directId, messageId: source.userMessageId, source, job, workerId, preparedJobId }
  })
}
/** The entries that hold the sentence, each with the messages it rests on. */
const entries = async () => (await sql<{ messages: string[] }>`SELECT array_agg(DISTINCT ref.object_id::text) AS messages FROM atomic_unit unit
  JOIN atomic_unit_head head ON head.tenant_id=unit.tenant_id AND head.current_unit_id=unit.id AND head.exposure_state='active'
  JOIN atomic_unit_evidence evidence ON evidence.tenant_id=unit.tenant_id AND evidence.unit_id=unit.id
  JOIN object_ref ref ON ref.tenant_id=evidence.tenant_id AND ref.id=evidence.evidence_object_ref_id
  WHERE unit.tenant_id=${tenantId}::uuid AND unit.value_json->>'value'=${sentence} GROUP BY unit.id`.execute(admin)).rows.map(row => row.messages.sort())

it('knows a repeated sentence and keeps every message as evidence, also one of another sender', async () => {
  const messages: string[] = []
  for (const sender of ['owner_delegate', 'owner_delegate', 'agent'] as const) {
    const pass = await says(sender)
    expect(pass, JSON.stringify(pass)).toMatchObject({ status: 'completed' })
    messages.push(pass.messageId)
    expect(await entries()).toEqual([[...messages].sort()])
  }
}, 120_000)

it.each(['direct', 'pass', 'target', 'exception-new', 'exception-same_as'] as const)(
  'uses the confirmed statement when the %s quote includes requests', async direction => {
  const multipart = direction === 'exception-new' || direction === 'exception-same_as'
  const opening = multipart ? 'Remember this: ' : 'Please keep this for this discussion: '
  const expected = multipart ? 'The gate opens at eight. Except on holidays.'
    : 'For ' + direction + ', use the blue label only if the owner agrees, except on holidays.'
  const text = opening + expected + ' Reply briefly.'
  const pass = await says('owner_delegate', text, {
    expected, direct: multipart ? text : direction === 'direct' ? opening + expected : expected,
    pass: multipart || direction === 'direct' ? expected : text,
    relation: direction === 'target' || direction === 'exception-same_as' ? 'same_as' : 'new',
    parts: multipart ? ['save_request', 'assertion', 'qualification', 'reply_request']
      : ['save_request', 'assertion', 'reply_request'],
  })
  expect(pass.status).toBe('completed')
  const rows = await sql<{ id: string }>`select distinct u.id from atomic_unit u
    join atomic_unit_head h on h.tenant_id=u.tenant_id and h.current_unit_id=u.id and h.exposure_state='active'
    join atomic_unit_evidence e on e.tenant_id=u.tenant_id and e.unit_id=u.id
    join object_ref r on r.tenant_id=e.tenant_id and r.id=e.evidence_object_ref_id
    where u.tenant_id=${tenantId}::uuid and r.object_id=${pass.messageId}::uuid and u.label_key='chat.source_fact'`.execute(admin)
  expect(rows.rows.map(row => row.id)).toEqual([pass.directId])
  const job = await pass.job()
  const step = await admin.selectFrom('agent_session_step').select('result_json').where('tenant_id', '=', tenantId)
    .where('run_id', '=', (job.metrics_json.memory_pass as {pass_run_id: string}).pass_run_id)
    .where('tool_key', '=', 'memory_commit').executeTakeFirstOrThrow()
  const { entries } = step.result_json.tool_result as { entries: Array<{ value: string; sources: {quote: string}[] }> }
  expect(entries).toHaveLength(1)
  const { value, sources, ...receipt } = entries[0]!
  expect(receipt).toMatchObject({ action: 'unchanged', outcome: 'executed_no_effect', relation: 'same_as',
    target_unit_id: pass.directId, unit_id: pass.directId, scope: 'thread', activated: true })
  expect(value === expected && sources[0]?.quote === expected).toBe(true)
}, 120_000)

it('keeps four question links after lost acknowledgement without restoring a withdrawn question', async () => {
  const others = [id(), id(), id(), id()]
  const text = 'The second test colour is teal.'
  const ids = new Set<string>()
  const questions = async ({ authority, entries }: Parameters<typeof finishChatMemoryPassRepresentations>[1]) => {
    const entry = entries[0]!
    for (const [i, otherId] of others.entries()) {
      const result = await commitNeighborQuestion(db, {
        authority, entry, unitId: entry.unit_id!, otherId, userMessageId: authority.source.userMessageId,
        sender: 'owner_delegate', provider: 'isolated', model: 'fixture', checkPair: async () => {},
        question: 'Does test colour ' + (i + 1) + ' still apply?', quote: text, start: 0,
      })
      expect(result.unitId).toBeTruthy()
      ids.add(result.unitId!)
    }
    expect(entry.neighbor_questions).toHaveLength(4)
  }
  m.check.mockImplementationOnce(async input => {
    await questions(input)
    throw Object.assign(new Error('interrupted after question commit'), { code: '55P03' })
  }).mockImplementationOnce(questions)
  const { status, source, job, preparedJobId, workerId } = await says('owner_delegate', text)
  expect(status).toBe('retry_scheduled')
  expect(ids.size).toBe(4)
  const first = await job()
  const links = first.metrics_json.neighbor_questions as Record<string, { question_unit_id: string }>
  expect(new Set(Object.values(links).map(link => link.question_unit_id))).toEqual(ids)
  await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, async () => {
    const scope = { tenantId, userId, threadId, turnId: source.turnId }
    const visible = async () => (await readChatAutomaticMemoryReceipt(db, scope)).filter(row => row.activated && ids.has(row.unit_id))
    const target = { tenantId, userId, unitId: [...ids][0]! }
    const service = new KnowledgeRetractionService(db)
    const details = await service.readReceiptUnits({ tenantId, userId }, [...ids])
    expect([...details.values()].filter(unit => unit.activated)).toHaveLength(4)
    expect(await visible()).toHaveLength(4)
    const prepared = await service.prepare(target)
    expect(await service.retract({ ...target, requestId: id(), expectedHeadVersions: prepared.expected_head_versions,
      expectedRevision: 'expected_revision' in prepared ? prepared.expected_revision : null })).toMatchObject({ state: 'completed' })
    const claim = await new PreparedWorkLedgerService(db).claim({ tenantId, preparedJobId, workerId, leaseSeconds: 60,
      now: new Date(new Date(first.run_after).getTime() + 1) })
    expect(claim.claimed).toBe(true)
    await new ChatMemoryPassExecutor(db).executeClaimed({ tenantId, preparedJobId, workerId, leaseGeneration: claim.envelope!.leaseGeneration })
    const last = await job()
    expect(last.status).toBe('completed')
    expect(last.metrics_json.neighbor_questions).toEqual(links)
    expect(ids.size).toBe(4)
    expect(await visible()).toHaveLength(3)
    const step = await admin.selectFrom('agent_session_step').select('result_json').where('tenant_id', '=', tenantId)
      .where('run_id', '=', (last.metrics_json.memory_pass as {pass_run_id: string}).pass_run_id)
      .where('tool_key', '=', 'memory_commit').executeTakeFirstOrThrow()
    const result = step.result_json.tool_result as { entries: Array<Record<string, unknown>> }
    expect(result.entries[0]!.neighbor_questions).toHaveLength(4)
    expect(result.entries[0]!.open_question).toBeUndefined()
  })
}, 120_000)

it('compares with the entries that fit, in the same number of statements however many there are', async () => {
  const { buildChatMemoryPassCandidateBlock } = await vi.importActual<typeof import('./ChatMemoryPassCandidateBlock')>('./ChatMemoryPassCandidateBlock')
  const candidates = async (source: ChatMemoryPassSource) => {
    const times: CandidatePhaseTimes = {}
    const found = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, () =>
      withCandidatePhaseTimings(times, () => buildChatMemoryPassCandidateBlock(db, source)))
    return { ...found, statements: Object.keys(times).filter(key => /known_memory.*_sql_\d+_duration_ms$|missing_target.*_sql_\d+_duration_ms$/.test(key)).length }
  }
  for (const place of ['north', 'south', 'east']) await says('owner_delegate', `The ${place} depot opens at seven.`)
  const few = await candidates((await says('owner_delegate', 'Which depot opens in the north?')).source)
  expect(few.statements).toBeGreaterThan(0)
  expect(few.memories.map(memory => memory.value)).toEqual(expect.arrayContaining(['The north depot opens at seven.', 'The east depot opens at seven.']))
  for (let shelf = 1; shelf <= 10; shelf++) await says('owner_delegate', `Shelf number ${shelf} holds spare lamps.`)
  const many = await candidates((await says('owner_delegate', 'Which depot opens in the south?')).source)
  expect(many.memories.length).toBeGreaterThan(few.memories.length)
  expect(many.memories.map(memory => memory.value)).toContain('The south depot opens at seven.')
  expect(many.statements).toBeLessThanOrEqual(few.statements)
  // Another workspace opens none of it.
  const elsewhere = { tenantId: id(), userId }
  const stranger = await runWithDatabaseTenantContext({ ...elsewhere, tenantRole: 'user', isPlatformAdmin: false }, () =>
    new KnowledgeRetractionService(db).readReceiptUnits(elsewhere, many.memories.map(memory => memory.unitId), undefined, true))
  expect(stranger.size).toBe(0)
}, 240_000)
