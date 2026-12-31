import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { createTenantContextTestDb, createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { TenantSettingsService } from '../../TenantSettingsService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { CHAT_MEMORY_PASS_SETTING_KEY } from '../../../settings/paretoRegistry'

// Real ledger, executor, proposal checkpoint, journal and RLS boundary. Only the model, the
// candidate search and the knowledge writer behind one entry are replaced.
const m = vi.hoisted(() => ({ commit: vi.fn(), model: vi.fn(), wait: undefined as unknown }))
// The isolated runner has no built release. The failure line still has to name one.
vi.mock('../../RuntimeInstanceHeartbeatService', async importOriginal => {
  const original = await importOriginal<typeof import('../../RuntimeInstanceHeartbeatService')>()
  return { ...original, getRuntimeBuildMetadata: () => ({ ...original.getRuntimeBuildMetadata(), build_commit: 'c'.repeat(40) }) }
})
vi.mock('./ChatMemoryPassModel', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassModel')>(), runChatMemoryPassModel: m.model }))
vi.mock('./ChatMemoryPassCandidateBlock', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassCandidateBlock')>(),
  buildChatMemoryPassCandidateBlock: async () => ({ sources: [], objects: [], memories: [], envelope: '' }) }))
vi.mock('./ChatMemoryPassNeighbors', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassNeighbors')>(),
  finishChatMemoryPassRepresentations: async (_db: unknown, input: { onCheck: (check: unknown, judgments: unknown[]) => void; onWait: (wait: unknown) => void }) => {
    input.onCheck({ eligible_new_fact_anchors: 0, status: m.wait ? 'deferred' : 'not_applicable', reason: m.wait ? 'representation_deferred' : 'no_comparable_new_entry', judgments: 0 }, [])
    if (m.wait) input.onWait(m.wait)
    return []
  } }))
vi.mock('../../atomic-units/MemoryCommitService', async importOriginal => ({ ...await importOriginal<typeof import('../../atomic-units/MemoryCommitService')>(),
  MemoryCommitService: class { commit = m.commit } }))
import { dispatchChatMemoryPassAfterCommit, ensureChatMemoryPassJob, listRunningChatMemoryPasses, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { ChatMemoryPassExecutor } from './ChatMemoryPassExecutor'

const tenantId = id(), unitA = id(), unitB = id()
const admin = createTestDb()
let db: Kysely<Database>, userId: string, source: ChatMemoryPassSource
const proposal = (ref: string, value: string) => ({ ref, kind: 'chat_note', value, language: 'en', derivation: 'sara_research', wording: 'inferred', relation: 'new', sources: [] })
const proposals = { entries: [proposal('e1', 'PRIVATE first'), proposal('e2', 'PRIVATE second')] }
const entry = (ordinal: number, unit: string, action = 'stored') => ({ ref: `e${ordinal + 1}`, proposal_ordinal: ordinal, unit_id: unit, action,
  outcome: action === 'stored' ? 'executed' : 'executed_no_effect', kind: 'chat_note', value: 'PRIVATE', derivation: 'sara_research', wording: 'inferred',
  relation: 'new', target_unit_id: null, sources: [], subject: { type: 'chat_thread', label: '', resolved: true }, instruction_message_id: null })
const partial = (...entries: unknown[]) => async (input: { onCommitted: (entries: unknown[]) => void }) => {
  input.onCommitted(entries)
  throw Object.assign(new Error('canceling statement: SELECT PRIVATE sql'), { code: '57014' })
}
const whole = (...entries: unknown[]) => async () => ({ entries, open_question: undefined, question_no_store: 0, reply_promise_unbacked: false })
const within = <T>(work: () => T): T => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
const job = () => admin.selectFrom('prepared_job').selectAll().where('tenant_id', '=', tenantId)
  .where('idempotency_key', '=', `chat-memory-pass:${source.turnId}`).executeTakeFirstOrThrow()
const receipts = async () => (await admin.selectFrom('agent_session_context_block').select('metadata').where('tenant_id', '=', tenantId)
  .where('session_id', '=', source.sessionId).where('block_type', '=', 'chat_memory_proposal_applied').execute())
  .map(row => row.metadata as Record<string, unknown>).sort((a, b) => Number(a.proposal_ordinal) - Number(b.proposal_ordinal))
const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 25_000, interval: 100 })
/** One attempt by the ordinary worker path, at a chosen observation time. */
async function attempt(now = new Date()) {
  const ledger = new PreparedWorkLedgerService(db), row = await job(), workerId = 'isolated-worker'
  const claim = await ledger.claim({ tenantId, preparedJobId: row.id, workerId, leaseSeconds: 60, now })
  expect(claim.claimed, claim.reason).toBe(true)
  return new ChatMemoryPassExecutor(db).executeClaimed({ tenantId, preparedJobId: row.id, workerId, leaseGeneration: claim.envelope!.leaseGeneration })
}

beforeAll(async () => {
  db = createTenantContextTestDb()
  await ensureTenant(admin, tenantId)
  userId = id()
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${userId + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,'user')`.execute(admin)
  await new TenantSettingsService(admin).upsertSetting({ tenantId, key: CHAT_MEMORY_PASS_SETTING_KEY,
    value: { enabled: true, dry_run: false, catalog_variant: true }, actorKind: 'service', reason: 'Isolated retry fixture' })
}, 120_000)
afterAll(async () => { await Promise.all([db?.destroy(), admin.destroy()]) })

beforeEach(async () => {
  m.commit.mockReset(); m.model.mockReset(); m.wait = undefined
  m.model.mockResolvedValue({ proposals, rawArguments: proposals, model: 'isolated', protocol: 'openai_chat_completions',
    usage: { input_tokens: 1, output_tokens: 1 }, cacheBoundary: 'no_main_wire', snapshotSha256: null })
  const now = new Date(), agentId = id()
  source = { tenantId, turnId: id(), threadId: id(), sessionId: id(), sourceRunId: id(), requestedByUserId: userId, userMessageId: id(), replyMessageId: id() }
  await admin.insertInto('agent').values({ id: agentId, tenant_id: tenantId, name: 'Retry fixture', agent_key: `retry-${agentId}`,
    display_name: 'Retry fixture', role: 'communicator', status: 'active', created_by: 'system' } as never).execute()
  await admin.insertInto('chat_threads').values({ id: source.threadId, tenant_id: tenantId, owner_user_id: userId, title: 'TEST retry', visibility: 'private' } as never).execute()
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

it('finishes a conflicted pass in the same process with one receipt per entry', async () => {
  const actors: unknown[] = []
  m.commit.mockImplementationOnce(async input => { actors.push(getDatabaseTenantContext()); return partial(entry(0, unitA))(input) })
    .mockImplementationOnce(async () => { actors.push(getDatabaseTenantContext()); return whole(entry(0, unitA, 'unchanged'), entry(1, unitB))() })
  await within(() => dispatchChatMemoryPassAfterCommit(db, source))
  await until(async () => expect((await job()).status).toBe('retry_scheduled'))
  const waiting = await job()
  // The first entry is already receipted although the retry may never run.
  expect(await receipts()).toMatchObject([{ proposal_ordinal: 0, unit_id: unitA }])
  const failures = [{ attempt: 1, code: '57014', stage: 'commit', worker_release: expect.anything(), source_locations: expect.any(Array), failed_at: expect.any(String) }]
  expect((waiting.metrics_json as any).memory_pass.attempt_failures).toEqual(failures)
  await until(async () => expect(listRunningChatMemoryPasses()).toEqual([]))
  // The sleeping retry keeps no transaction or client open.
  const open = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`.execute(admin)
  expect(open.rows[0]!.n).toBe(0)
  await until(async () => expect((await job()).status).toBe('completed'))
  const done = await job()
  expect(done).toMatchObject({ attempt: 2 })
  expect(m.commit).toHaveBeenCalledTimes(2)
  expect(m.model).toHaveBeenCalledTimes(1)
  expect(actors[1]).toEqual(actors[0])
  expect(await receipts()).toMatchObject([{ proposal_ordinal: 0, unit_id: unitA }, { proposal_ordinal: 1, unit_id: unitB }])
  expect((done.metrics_json as any).memory_pass).toMatchObject({ status: 'completed', attempt_failures: failures })
  expect(JSON.stringify(done.metrics_json)).not.toMatch(/PRIVATE|SELECT/)
}, 90_000)

it('does not execute beside another worker that took the job first', async () => {
  m.commit.mockImplementationOnce(partial(entry(0, unitA)))
  await within(() => dispatchChatMemoryPassAfterCommit(db, source))
  await until(async () => expect((await job()).status).toBe('retry_scheduled'))
  const row = await job()
  const taken = await within(() => new PreparedWorkLedgerService(db).claim({ tenantId, preparedJobId: row.id, workerId: 'old-worker',
    leaseSeconds: 60, now: new Date(new Date(row.run_after).getTime() + 1) }))
  expect(taken.claimed).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 7_000))
  expect(m.commit).toHaveBeenCalledTimes(1)
  expect(await job()).toMatchObject({ status: 'running', lease_owner: 'old-worker', attempt: 2 })
}, 60_000)

it('leaves a deferred neighbour check to the ordinary worker', async () => {
  m.wait = { jobs: [id()], objects: [], saved: [] }
  m.commit.mockImplementation(whole(entry(0, unitA), entry(1, unitB)))
  await within(() => dispatchChatMemoryPassAfterCommit(db, source))
  await until(async () => expect((await job()).metrics_json).toHaveProperty('neighbor_wait'))
  await new Promise(resolve => setTimeout(resolve, 1_500))
  expect(await job()).toMatchObject({ status: 'pending', attempt: 0, lease_owner: null })
  expect(m.commit).toHaveBeenCalledTimes(1)
}, 60_000)

it('ends a pass whose retry answers with another unit for an already receipted entry', () => within(async () => {
  // Replacement and subject judgments are model answers. A second attempt may merge into another unit.
  await ensureChatMemoryPassJob(db, source)
  m.commit.mockImplementationOnce(partial(entry(0, unitA))).mockImplementation(whole(entry(0, unitB, 'unchanged'), entry(1, unitB)))
  await attempt()
  const outcomes: unknown[] = []
  for (let round = 0; round < 2 && (await job()).status === 'retry_scheduled'; round++) {
    outcomes.push(await attempt(new Date(new Date((await job()).run_after).getTime() + 1)).then(result => result.metrics.memory_pass_status, error => `threw ${error.message}`))
  }
  const row = await job()
  expect({ status: row.status, attempt: row.attempt, outcomes, receipts: (await receipts()).length })
    .toEqual({ status: 'permanent_error', attempt: 3, outcomes: ['retry_scheduled', 'permanent_error'], receipts: 2 })
}), 90_000)
