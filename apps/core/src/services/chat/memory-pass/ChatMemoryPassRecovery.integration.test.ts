import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { createTenantContextTestDb, createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { TenantSettingsService } from '../../TenantSettingsService'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { CHAT_MEMORY_PASS_SETTING_KEY } from '../../../settings/paretoRegistry'
import { MemoryCommitService } from '../../atomic-units/MemoryCommitService'

// A pass that failed while writing is recovered from its saved proposal. Ledger, executor,
// checkpoint, commit loop, recovery admission and RLS are real. Replaced: the model, the candidate
// search, the neighbour check and the storage of the note.
const m = vi.hoisted(() => ({ model: vi.fn(), note: vi.fn() }))
vi.mock('./ChatMemoryPassModel', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassModel')>(), runChatMemoryPassModel: m.model }))
vi.mock('./ChatMemoryPassCandidateBlock', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassCandidateBlock')>(),
  buildChatMemoryPassCandidateBlock: async () => ({ sources: [], objects: [], memories: [], envelope: '' }) }))
vi.mock('./ChatMemoryPassNeighbors', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassNeighbors')>(),
  finishChatMemoryPassRepresentations: async (_db: unknown, input: { onCheck: (check: unknown, judgments: unknown[]) => void }) => {
    input.onCheck({ eligible_new_fact_anchors: 0, status: 'not_applicable', reason: 'no_comparable_new_entry', judgments: 0 }, [])
    return []
  } }))
import { ensureChatMemoryPassJob, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { ChatMemoryPassExecutor } from './ChatMemoryPassExecutor'
import { recoverChatMemoryPass } from './ChatMemoryPassRecovery'

const tenantId = id()
const admin = createTestDb()
let db: Kysely<Database>, userId: string, source: ChatMemoryPassSource
const proposals = { entries: [{ ref: 'n1', kind: 'chat_note', scope: 'thread', subject: { type: 'chat_thread' }, value: 'A note.', language: 'en',
  derivation: 'sara_note', wording: 'inferred', relation: 'new', sources: [{ ref: 'a0', quote: 'Reply.', role: 'context' }] }] }
const within = <T>(work: () => T): T => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
const job = (key: string) => admin.selectFrom('prepared_job').selectAll().where('tenant_id', '=', tenantId).where('idempotency_key', '=', key).executeTakeFirstOrThrow()
const original = () => job(`chat-memory-pass:${source.turnId}`)
/** The pass as an older release left it: a saved proposal, and a write that failed without a known cause. */
async function failedPass() {
  await ensureChatMemoryPassJob(db, source)
  const row = await original(), workerId = 'isolated-worker'
  const claim = await new PreparedWorkLedgerService(db).claim({ tenantId, preparedJobId: row.id, workerId, leaseSeconds: 60, now: new Date() })
  m.note.mockRejectedValueOnce(new Error('unlisted failure'))
  await new ChatMemoryPassExecutor(db).executeClaimed({ tenantId, preparedJobId: row.id, workerId, leaseGeneration: claim.envelope!.leaseGeneration })
  expect(await original()).toMatchObject({ status: 'permanent_error', error_json: { cause_code: null, failed_reason: 'MEMORY_PASS_EXECUTION_FAILED' } })
}
const recover = () => recoverChatMemoryPass(db, { tenantId, userId, turnId: source.turnId })

beforeAll(async () => {
  db = createTenantContextTestDb()
  await ensureTenant(admin, tenantId)
  userId = id()
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${userId + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,'user')`.execute(admin)
  await new TenantSettingsService(admin).upsertSetting({ tenantId, key: CHAT_MEMORY_PASS_SETTING_KEY,
    value: { enabled: true, dry_run: false, catalog_variant: true }, actorKind: 'service', reason: 'Isolated recovery fixture' })
}, 120_000)
afterAll(async () => { await Promise.all([db?.destroy(), admin.destroy()]) })

beforeEach(async () => {
  vi.spyOn(MemoryCommitService.prototype as any, 'commitChatNote').mockImplementation((input: any) => m.note(input.entry))
  m.model.mockReset(); m.note.mockReset()
  m.model.mockResolvedValue({ proposals, rawArguments: proposals, model: 'isolated', protocol: 'openai_chat_completions',
    usage: { input_tokens: 1, output_tokens: 1 }, cacheBoundary: 'no_main_wire', snapshotSha256: null })
  const now = new Date(), agentId = id()
  source = { tenantId, turnId: id(), threadId: id(), sessionId: id(), sourceRunId: id(), requestedByUserId: userId, userMessageId: id(), replyMessageId: id() }
  await admin.insertInto('agent').values({ id: agentId, tenant_id: tenantId, name: 'Recovery fixture', agent_key: `recovery-${agentId}`,
    display_name: 'Recovery fixture', role: 'communicator', status: 'active', created_by: 'system' } as never).execute()
  await admin.insertInto('chat_threads').values({ id: source.threadId, tenant_id: tenantId, owner_user_id: userId, title: 'TEST recovery', visibility: 'private' } as never).execute()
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

it('writes the saved proposal at once, without a worker and without a new model answer', () => within(async () => {
  await failedPass()
  const note = id()
  m.note.mockImplementation(async (entry: { ref: string; value: string }) => ({ ref: entry.ref, unit_id: note, action: 'stored', outcome: 'executed', activated: true,
    kind: 'chat_note', value: entry.value, derivation: 'sara_note', wording: 'inferred', relation: 'new', target_unit_id: null, sources: [],
    subject: { type: 'chat_thread', label: '', resolved: true }, instruction_message_id: null }))
  expect(await recover()).toMatchObject({ status: 'pending', recovery_attempt: 1 })
  await vi.waitFor(async () => expect((await job(`chat-memory-pass:recovery:${source.turnId}:1`)).status).toBe('completed'), { timeout: 40_000, interval: 200 })
  expect(m.model).toHaveBeenCalledTimes(1)
  expect(await original()).toMatchObject({ status: 'permanent_error' })
  // Asking again names the finished recovery and starts nothing.
  expect(await recover()).toMatchObject({ status: 'completed' })
  expect(m.note).toHaveBeenCalledTimes(2)
}), 90_000)

it('admits no refused proposal, no archived thread and no foreign actor', () => within(async () => {
  await failedPass()
  await expect(recoverChatMemoryPass(db, { tenantId, userId: id(), turnId: source.turnId })).rejects.toMatchObject({ code: 'MEMORY_PASS_RECOVERY_NOT_FOUND' })
  await admin.updateTable('chat_threads').set({ is_archived: true }).where('id', '=', source.threadId).execute()
  await expect(recover()).rejects.toMatchObject({ code: 'MEMORY_PASS_RECOVERY_INELIGIBLE' })
  await admin.updateTable('chat_threads').set({ is_archived: false }).where('id', '=', source.threadId).execute()
  await sql`UPDATE prepared_job SET error_json=error_json||'{"cause_code":"MEMORY_PASS_UNCONFIRMED","failed_reason":"MEMORY_PASS_UNCONFIRMED"}'::jsonb
    WHERE id=${(await original()).id}::uuid`.execute(admin)
  await expect(recover()).rejects.toMatchObject({ code: 'MEMORY_PASS_RECOVERY_INELIGIBLE' })
  expect(m.note).toHaveBeenCalledTimes(1)
}), 90_000)
