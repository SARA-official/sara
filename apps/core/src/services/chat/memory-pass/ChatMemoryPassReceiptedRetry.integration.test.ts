import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { createTenantContextTestDb, createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { TenantSettingsService } from '../../TenantSettingsService'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { CHAT_MEMORY_PASS_SETTING_KEY } from '../../../settings/paretoRegistry'
import { MemoryCommitService, type MemoryCommitEntryResult } from '../../atomic-units/MemoryCommitService'

// Real ledger, executor, checkpoint, journal, commit loop and RLS. Only the model, the
// candidate search, the neighbour check and the storage of one single note are replaced.
const m = vi.hoisted(() => ({ model: vi.fn(), neighbours: vi.fn(), write: vi.fn(), role: vi.fn(), release: 'a'.repeat(40), deadBefore: undefined as Date | undefined }))
vi.mock('../../RuntimeInstanceHeartbeatService', async importOriginal => {
  const original = await importOriginal<typeof import('../../RuntimeInstanceHeartbeatService')>()
  return { ...original, getRuntimeBuildMetadata: () => ({ ...original.getRuntimeBuildMetadata(), build_commit: m.release }) }
})
// Only the Hot worker knows that everything before its own start is over.
vi.mock('./ChatMemoryPassHandover', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassHandover')>(), memoryPassDeadBefore: () => m.deadBefore }))
vi.mock('./ChatMemoryPassModel', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassModel')>(), runChatMemoryPassModel: m.model }))
vi.mock('./ChatMemoryPassCandidateBlock', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassCandidateBlock')>(),
  buildChatMemoryPassCandidateBlock: async (db: Kysely<Database>) => {
    m.role((await sql<{ role: string }>`SELECT public.app_current_tenant_role() AS role`.execute(db)).rows[0]!.role)
    return { sources: [], objects: [], memories: [], envelope: '' }
  } }))
vi.mock('./ChatMemoryPassNeighbors', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassNeighbors')>(),
  finishChatMemoryPassRepresentations: async (_db: unknown, input: { entries: MemoryCommitEntryResult[]; onCheck: (check: unknown, judgments: unknown[]) => void }) => {
    await m.neighbours(structuredClone(input.entries))
    input.onCheck({ eligible_new_fact_anchors: 0, status: 'not_applicable', reason: 'no_comparable_new_entry', judgments: 0 }, [])
    return []
  } }))
import { ensureChatMemoryPassJob, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { ChatMemoryPassExecutor } from './ChatMemoryPassExecutor'
import { beginMemoryPassHandover, endMemoryPassHandover } from './ChatMemoryPassHandover'
import { resumeOpenChatMemoryPasses } from './ChatMemoryPassResume'

const tenantId = id()
const admin = createTestDb()
let db: Kysely<Database>, userId: string, source: ChatMemoryPassSource
const proposal = (ref: string, value: string) => ({ ref, kind: 'chat_note', scope: 'thread', subject: { type: 'chat_thread' }, value, language: 'en',
  derivation: 'sara_note', wording: 'inferred', relation: 'new', sources: [{ ref: 'a0', quote: 'Reply.', role: 'context' }] })
const proposals = { entries: [proposal('e1', 'First note.'), proposal('e2', 'Second note.')] }
const conflict = () => Object.assign(new Error('canceling statement'), { code: '57014' })
/** The storage of one note: which unit it ends in, or a database conflict. */
const stores = (unitId: string) => async (entry: { ref: string; value: string }) => ({ ref: entry.ref, unit_id: unitId, action: 'stored', outcome: 'executed',
  activated: true, kind: 'chat_note', value: entry.value, derivation: 'sara_note', wording: 'inferred', relation: 'new', target_unit_id: null, sources: [],
  subject: { type: 'chat_thread', label: '', resolved: true }, instruction_message_id: null })
const written = () => m.write.mock.calls.map(([entry]) => entry.ref)
const seen = () => m.neighbours.mock.calls.at(-1)![0].map((entry: MemoryCommitEntryResult) => [entry.ref, entry.unit_id, entry.outcome, entry.activated])
/** An active unit with its own source. */
async function activeUnit() {
  const unitId = id(), sourceRef = id(), assessmentId = id(), operationId = id(), hash = createHash('sha256').update(unitId).digest(), at = new Date()
  await admin.insertInto('object_ref').values({ id: sourceRef, tenant_id: tenantId, object_type: 'email_message', object_id: sourceRef, source_hash: 'TEST' } as never).execute()
  await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId, subject_object_ref_id: sourceRef, primary_scope_object_ref_id: sourceRef,
    unit_type: 'fact', label_key: 'chat.source_fact', label_schema_version: 2, value_type: 'structured', qualifiers_json: {}, qualifier_schema_version: 1,
    value_json: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'TEST' } }, observed_at: at, semantic_fingerprint: hash,
    canonical_meaning_hash: hash, fingerprint_contract_version: 1, creation_origin_kind: 'candidate', creation_origin_ref: id(), creation_operation_id: id(),
    sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
  await admin.insertInto('atomic_unit_assessment').values({ id: assessmentId, tenant_id: tenantId, unit_id: unitId, support_state: 'supported',
    confirmation_state: 'user_confirmed', resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic', source_set_hash: hash, evidence_set_hash: hash,
    authority_policy_version: 'isolated-v1', label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1', assessment_operation_id: id() } as never).execute()
  const step = { tenant_id: tenantId, unit_id: unitId, reason_code: 'isolated_fixture', actor_type: 'system', effective_at: at }
  await admin.insertInto('atomic_unit_transition').values({ ...step, id: id(), unit_sequence: 1, next_state: 'inactive', transition_type: 'materialized', transition_operation_id: id() } as never).execute()
  await admin.insertInto('atomic_unit_transition').values({ ...step, id: id(), unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
    affected_head_key: hash, new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active', expected_head_version: 0,
    resulting_head_version: 1, transition_operation_id: operationId } as never).execute()
  await admin.insertInto('atomic_unit_head').values({ id: id(), tenant_id: tenantId, subject_object_ref_id: sourceRef, primary_scope_object_ref_id: sourceRef,
    label_key: 'chat.source_fact', label_semantic_major_version: 2, cardinality_key: unitId, head_key_hash: hash, current_unit_id: unitId,
    current_assessment_id: assessmentId, exposure_state: 'active', head_version: 1, winning_operation_id: operationId } as never).execute()
  return { unitId, sourceRef }
}
const within = <T>(work: () => T): T => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
const job = () => admin.selectFrom('prepared_job').selectAll().where('tenant_id', '=', tenantId)
  .where('idempotency_key', '=', `chat-memory-pass:${source.turnId}`).executeTakeFirstOrThrow()
const receipts = async () => (await admin.selectFrom('agent_session_context_block').select('metadata').where('tenant_id', '=', tenantId)
  .where('session_id', '=', source.sessionId).where('block_type', '=', 'chat_memory_proposal_applied').execute())
  .map(row => row.metadata as Record<string, unknown>).sort((a, b) => Number(a.proposal_ordinal) - Number(b.proposal_ordinal))
/** One attempt by the ordinary worker path, at a chosen observation time. */
async function attempt(now = new Date(), workerId = 'isolated-worker') {
  const ledger = new PreparedWorkLedgerService(db), row = await job()
  const claim = await ledger.claim({ tenantId, preparedJobId: row.id, workerId, leaseSeconds: 60, now })
  expect(claim.claimed, claim.reason).toBe(true)
  return new ChatMemoryPassExecutor(db).executeClaimed({ tenantId, preparedJobId: row.id, workerId, leaseGeneration: claim.envelope!.leaseGeneration })
}

const retry = async () => attempt(new Date(new Date((await job()).run_after).getTime() + 1))

beforeAll(async () => {
  db = createTenantContextTestDb()
  await ensureTenant(admin, tenantId)
  userId = id()
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${userId + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,'user')`.execute(admin)
  await new TenantSettingsService(admin).upsertSetting({ tenantId, key: CHAT_MEMORY_PASS_SETTING_KEY,
    value: { enabled: true, dry_run: false, catalog_variant: true }, actorKind: 'service', reason: 'Isolated receipt fixture' })
}, 120_000)
afterAll(async () => { await Promise.all([db?.destroy(), admin.destroy()]) })

beforeEach(async () => {
  m.release = 'a'.repeat(40); m.deadBefore = undefined
  vi.spyOn(MemoryCommitService.prototype as any, 'commitChatNote').mockImplementation((input: any) => m.write(input.entry))
  m.model.mockReset(); m.neighbours.mockReset(); m.write.mockReset(); m.role.mockReset()
  m.model.mockResolvedValue({ proposals, rawArguments: proposals, model: 'isolated', protocol: 'openai_chat_completions',
    usage: { input_tokens: 1, output_tokens: 1 }, cacheBoundary: 'no_main_wire', snapshotSha256: null })
  const now = new Date(), agentId = id()
  source = { tenantId, turnId: id(), threadId: id(), sessionId: id(), sourceRunId: id(), requestedByUserId: userId, userMessageId: id(), replyMessageId: id() }
  await admin.insertInto('agent').values({ id: agentId, tenant_id: tenantId, name: 'Receipt fixture', agent_key: `receipt-${agentId}`,
    display_name: 'Receipt fixture', role: 'communicator', status: 'active', created_by: 'system' } as never).execute()
  await admin.insertInto('chat_threads').values({ id: source.threadId, tenant_id: tenantId, owner_user_id: userId, title: 'TEST receipt', visibility: 'private' } as never).execute()
  await admin.insertInto('agent_session').values({ id: source.sessionId, tenant_id: tenantId, session_type: 'chat', source_entity_type: 'chat_thread',
    source_entity_id: source.threadId, agent_id: agentId, status: 'idle', active_run_id: null } as never).execute()
  await admin.insertInto('agent_session_run').values({ id: source.sourceRunId, tenant_id: tenantId, session_id: source.sessionId, run_type: 'manual',
    execution_mode: 'native', agent_loop_version: 'canonical', started_at: now, finished_at: now, tool_scope_snapshot_json: { kind: 'chat' } } as never).execute()
  await admin.insertInto('chat_messages').values([
    { id: source.userMessageId, thread_id: source.threadId, role: 'user', content: 'Question.', agent_session_id: source.sessionId, message_params: { origin: 'acceptance', test_actor: 'lane:kern-d' } },
    { id: source.replyMessageId, thread_id: source.threadId, role: 'assistant', content: 'Reply.', agent_session_id: source.sessionId, agent_session_run_id: source.sourceRunId },
  ] as never).execute()
  await admin.insertInto('chat_turn').values({ id: source.turnId, tenant_id: tenantId, thread_id: source.threadId, user_message_id: source.userMessageId,
    requested_by_user_id: userId, agent_id: agentId, agent_session_id: source.sessionId, status: 'completed', terminal_reason: 'assistant_reply_persisted',
    final_message_id: source.replyMessageId, completed_at: now, active_run_id: null } as never).execute()
  await admin.updateTable('agent_session_run').set({ chat_turn_id: source.turnId }).where('id', '=', source.sourceRunId).execute()
})

it('writes only the open entry when the second attempt would answer differently', () => within(async () => {
  const [first, second] = [await activeUnit(), await activeUnit()], other = id()
  await ensureChatMemoryPassJob(db, source)
  m.write.mockImplementationOnce(stores(first.unitId)).mockRejectedValueOnce(conflict())
    .mockImplementation(async entry => stores(entry.ref === 'e1' ? other : second.unitId)(entry))
  await attempt()
  expect(await job()).toMatchObject({ status: 'retry_scheduled' })
  await retry()
  expect(await job()).toMatchObject({ status: 'completed', attempt: 2 })
  expect(written()).toEqual(['e1', 'e2', 'e2'])
  expect(m.model).toHaveBeenCalledTimes(1)
  expect(await receipts()).toMatchObject([{ proposal_ordinal: 0, unit_id: first.unitId }, { proposal_ordinal: 1, unit_id: second.unitId }])
  expect(seen()).toEqual([['e1', first.unitId, 'executed', true], ['e2', second.unitId, 'executed', true]])
}), 90_000)

it('completes without any write when every entry was receipted, and leaves a withheld unit alone', () => within(async () => {
  const [first, second] = [await activeUnit(), await activeUnit()]
  await ensureChatMemoryPassJob(db, source)
  m.write.mockImplementationOnce(stores(first.unitId)).mockImplementationOnce(stores(second.unitId))
  m.neighbours.mockRejectedValueOnce(conflict())
  await attempt()
  expect(await receipts()).toHaveLength(2)
  await admin.updateTable('object_ref').set({ no_ai_usage: true }).where('id', '=', first.sourceRef).execute()
  await retry()
  expect(await job()).toMatchObject({ status: 'completed', attempt: 2 })
  expect(written()).toEqual(['e1', 'e2'])
  expect(await receipts()).toHaveLength(2)
  // Still receipted, but no longer offered to the neighbour check.
  expect(seen()).toEqual([['e1', first.unitId, 'executed', false], ['e2', second.unitId, 'executed', true]])
}), 90_000)

it('checks the thread even when nothing is left to write', () => within(async () => {
  await ensureChatMemoryPassJob(db, source)
  m.write.mockImplementation(async entry => stores(id())(entry))
  m.neighbours.mockRejectedValueOnce(conflict())
  await attempt()
  await admin.updateTable('chat_threads').set({ is_archived: true }).where('id', '=', source.threadId).execute()
  await retry()
  expect((await job()).status).not.toBe('completed')
  expect(written()).toEqual(['e1', 'e2'])
  expect(m.neighbours).toHaveBeenCalledTimes(1)
}), 90_000)

it('never adopts a receipt by its position alone', () => within(async () => {
  const unit = id()
  await ensureChatMemoryPassJob(db, source)
  m.write.mockImplementationOnce(stores(unit)).mockRejectedValueOnce(conflict()).mockImplementation(async entry => stores(unit)(entry))
  await attempt()
  await sql`UPDATE agent_session_context_block SET metadata=metadata||'{"proposal_sha256":"another proposal"}'::jsonb
    WHERE tenant_id=${tenantId}::uuid AND session_id=${source.sessionId}::uuid AND block_type='chat_memory_proposal_applied'`.execute(admin)
  await retry()
  expect(written()).toEqual(['e1', 'e2', 'e1', 'e2'])
}), 90_000)

const run = () => admin.selectFrom('agent_session_run').select(['finished_at', 'stop_reason', 'last_worker_release_sha']).where('tenant_id', '=', tenantId)
  .where('chat_turn_id', '=', source.turnId).where('id', '!=', source.sourceRunId).executeTakeFirstOrThrow()
/** The next release starts: it knows nothing but the database. */
async function nextRelease() {
  m.release = 'b'.repeat(40)
  m.deadBefore = new Date()
  await resumeOpenChatMemoryPasses(db, admin)
  await vi.waitFor(async () => expect((await job()).status).toBe('completed'), { timeout: 30_000, interval: 100 })
  expect(await run()).toMatchObject({ finished_at: expect.any(Date), stop_reason: 'memory_pass_completed', last_worker_release_sha: 'b'.repeat(40) })
}
const hotTurn = () => sql`UPDATE chat_turn SET demo_hot_generation = 1 WHERE id = ${source.turnId}::uuid`.execute(admin)
/** A pid no process can have. */
const deadWorker = 'chat-memory-pass:999999999'

it('gives the job back between two entries when the worker stops, and another release writes only the rest', () => within(async () => {
  const [first, second] = [await activeUnit(), await activeUnit()]
  await ensureChatMemoryPassJob(db, source)
  await hotTurn()
  m.write.mockImplementationOnce(async entry => { beginMemoryPassHandover(); return stores(first.unitId)(entry) }).mockImplementation(stores(second.unitId))
  try { await attempt() } finally { endMemoryPassHandover() }
  expect(written()).toEqual(['e1'])
  expect(await job()).toMatchObject({ status: 'pending', attempt: 0, lease_owner: null, error_json: null })
  expect(await run()).toMatchObject({ finished_at: null })
  await nextRelease()
  expect(written()).toEqual(['e1', 'e2'])
  expect(m.model).toHaveBeenCalledTimes(1)
  expect(await receipts()).toMatchObject([{ proposal_ordinal: 0, unit_id: first.unitId }, { proposal_ordinal: 1, unit_id: second.unitId }])
}), 90_000)

it('repeats no entry after a kill, without waiting for the lease of the dead worker', () => within(async () => {
  const [first, second] = [await activeUnit(), await activeUnit()]
  await ensureChatMemoryPassJob(db, source)
  await hotTurn()
  m.write.mockImplementationOnce(stores(first.unitId)).mockImplementationOnce(stores(second.unitId))
  // The process ends here. No handler runs and nobody returns the lease.
  m.neighbours.mockImplementationOnce(() => new Promise(() => {}))
  void attempt(new Date(), deadWorker)
  await vi.waitFor(() => expect(m.neighbours).toHaveBeenCalledTimes(1), { timeout: 30_000 })
  expect(await job()).toMatchObject({ status: 'running', lease_owner: deadWorker })
  expect(await receipts()).toHaveLength(2)
  await nextRelease()
  expect(written()).toEqual(['e1', 'e2'])
  expect(m.model).toHaveBeenCalledTimes(1)
}), 90_000)

it('asks the model again at once when the call died with its worker', () => within(async () => {
  await ensureChatMemoryPassJob(db, source)
  await hotTurn()
  m.model.mockImplementationOnce(() => new Promise(() => {}))
  m.write.mockImplementation(async entry => stores((await activeUnit()).unitId)(entry))
  void attempt(new Date(), deadWorker)
  await vi.waitFor(() => expect(m.model).toHaveBeenCalledTimes(1), { timeout: 30_000 })
  await nextRelease()
  expect(m.model).toHaveBeenCalledTimes(2)
  expect(written()).toEqual(['e1', 'e2'])
}), 90_000)

const refusal = (ref: string) => async (entry: { ref: string; value: string }) => ({ ...await stores('unused')(entry), ref,
  unit_id: null, action: 'rejected', outcome: 'rejected', activated: false, error_code: 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE' })
const receipt = async () => ((await admin.selectFrom('agent_session_step as step').innerJoin('agent_session_run as run', 'run.id', 'step.run_id')
  .select('step.result_json').where('step.tenant_id', '=', tenantId).where('run.chat_turn_id', '=', source.turnId).where('step.tool_key', '=', 'memory_commit')
  .executeTakeFirstOrThrow()).result_json as any).tool_result

it('keeps the good entry, returns the refused one to the model once and stores its correction', () => within(async () => {
  const [first, second] = [await activeUnit(), await activeUnit()]
  await ensureChatMemoryPassJob(db, source)
  m.write.mockImplementationOnce(stores(first.unitId)).mockImplementationOnce(refusal('e2')).mockImplementation(stores(second.unitId))
  await attempt()
  expect(await job()).toMatchObject({ status: 'completed', attempt: 1 })
  expect(m.model).toHaveBeenCalledTimes(2)
  expect(m.model.mock.calls[1]![1].correction.rejected).toMatchObject([{ reason: expect.stringContaining('CHAT_NOTE_QUOTE_NOT_IN_SOURCE') }])
  expect(written()).toEqual(['e1', 'e2', 'e2'])
  expect((await receipt()).pass).toMatchObject({ status: 'completed', reason: 'committed', confirmation: { confirmed: 2, unconfirmed: 0 } })
  expect(await receipts()).toMatchObject([{ proposal_ordinal: 0, unit_id: first.unitId }, { proposal_ordinal: 1, unit_id: second.unitId }])
}), 90_000)

it('completes and names what is still refused after the one correction as not saved', () => within(async () => {
  const first = await activeUnit()
  await ensureChatMemoryPassJob(db, source)
  m.write.mockImplementationOnce(stores(first.unitId)).mockImplementation(refusal('e2'))
  await attempt()
  expect(await job()).toMatchObject({ status: 'completed', attempt: 1 })
  expect(m.model).toHaveBeenCalledTimes(2)
  const stored = await receipt()
  expect(stored.pass).toMatchObject({ status: 'completed', confirmation: { confirmed: 1, unconfirmed: 0, not_saved: 1 } })
  expect(stored.entries).toMatchObject([{ ref: 'e1', unit_id: first.unitId }, { ref: 'e2', action: 'rejected', not_saved: true }])
}), 90_000)

it('reads as the person with the role their membership has, not a fixed one', () => within(async () => {
  await sql`UPDATE user_roles SET role = 'admin' WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid`.execute(admin)
  try {
    await ensureChatMemoryPassJob(db, source)
    m.write.mockImplementation(async entry => stores((await activeUnit()).unitId)(entry))
    await attempt()
    expect(m.role).toHaveBeenCalledWith('admin')
  } finally { await sql`UPDATE user_roles SET role = 'user' WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid`.execute(admin) }
}), 90_000)

it('receipts a corrected schema refusal in the writer transaction and skips it after a crash (X21)', () => within(async () => {
  const [first, second] = [await activeUnit(), await activeUnit()]
  const valid = { entries: [proposals.entries[0]] }
  m.model.mockResolvedValueOnce({ proposals: valid, rawArguments: valid, model: 'isolated', protocol: 'openai_chat_completions',
    invalidEntries: [{ ordinal: 1, proposal: { ...proposals.entries[1], scope: 'invalid' }, fields: ['scope'] }],
    usage: { input_tokens: 1, output_tokens: 1 }, cacheBoundary: 'no_main_wire', snapshotSha256: null })
  await ensureChatMemoryPassJob(db, source)
  m.write.mockImplementationOnce(stores(first.unitId)).mockImplementation(stores(second.unitId))
  m.neighbours.mockRejectedValueOnce(conflict())
  await attempt()
  expect(await job()).toMatchObject({ status: 'retry_scheduled' })
  expect(await receipts()).toMatchObject([{ proposal_ordinal: 0, unit_id: first.unitId }, { proposal_ordinal: 1, unit_id: second.unitId }])
  await retry()
  expect(await job()).toMatchObject({ status: 'completed' })
  expect(written()).toEqual(['e1', 'e2'])
  expect(m.model).toHaveBeenCalledTimes(2)
  expect(seen()).toEqual([['e1', first.unitId, 'executed', true], ['e2', second.unitId, 'executed', true]])
  expect((await receipt()).pass.confirmation).toMatchObject({ confirmed: 2, unconfirmed: 0 })
}), 90_000)

it('a stopped correction is asked again once by the next lease (X21)', () => within(async () => {
  const [first, second] = [await activeUnit(), await activeUnit()]
  await ensureChatMemoryPassJob(db, source)
  await hotTurn()
  const original = m.model.getMockImplementation()!
  m.model.mockImplementationOnce(original).mockImplementationOnce(async () => {
    beginMemoryPassHandover()
    throw new Error('interrupted provider')
  })
  m.write.mockImplementationOnce(stores(first.unitId)).mockImplementationOnce(refusal('e2'))
    .mockImplementationOnce(refusal('e2')).mockImplementation(stores(second.unitId))
  try { await attempt() } finally { endMemoryPassHandover() }
  expect(await job()).toMatchObject({ status: 'pending', attempt: 0 })
  await nextRelease()
  expect(m.model.mock.calls.map(call => !!call[1].correction)).toEqual([false, true, true])
  expect(await receipts()).toMatchObject([{ proposal_ordinal: 0, unit_id: first.unitId }, { proposal_ordinal: 1, unit_id: second.unitId }])
}), 90_000)
