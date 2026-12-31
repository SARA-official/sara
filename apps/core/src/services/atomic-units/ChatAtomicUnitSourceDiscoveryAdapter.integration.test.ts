import { randomUUID } from 'node:crypto'

import { sql, type Transaction } from 'kysely'
import { afterAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
  CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
} from '../chat/ChatAtomicUnitMaterializationContract'
import { ChatAtomicUnitMaterializationTriggerService } from '../chat/ChatAtomicUnitMaterializationTrigger'
import { createChatAtomicUnitSourceRegistrationService } from '../chat/ChatAtomicUnitSourceRegistrationService'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { AtomicUnitSourceDiscoveryService } from './AtomicUnitSourceDiscoveryService'
import { reenqueueChatSources } from '../../scripts/atomic-units-reenqueue-chat-sources'
import {
  CHAT_SOURCE_HISTORY_BOUNDARY,
  ChatAtomicUnitSourceDiscoveryAdapter,
  reopenRestoredChatDiscovery,
} from './ChatAtomicUnitSourceDiscoveryAdapter'

const db = createTestDb()
const COMPLETED_AT = new Date('2026-09-09T10:00:00.000Z')
const SCAN_FLOOR = new Date('2026-09-09T09:00:00.000Z')

interface Fixture {
  tenantId: string
  otherTenantId: string
  userId: string
  agentId: string
  threadId: string
  sessionId: string
  runId: string
  userMessageId: string
  finalMessageId: string
  turnId: string
  sourceId: string
}

async function seedTurn(
  trx: Transaction<Database>,
  owner: Pick<Fixture, 'tenantId' | 'otherTenantId' | 'userId' | 'agentId'>
): Promise<Fixture> {
  const fixture: Fixture = {
    ...owner,
    threadId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    userMessageId: randomUUID(),
    finalMessageId: randomUUID(),
    turnId: randomUUID(),
    sourceId: randomUUID(),
  }
  const f = fixture
  await sql`
    INSERT INTO public.chat_threads (id, tenant_id, owner_user_id, title)
    VALUES (${f.threadId}::uuid, ${f.tenantId}::uuid, ${f.userId}::uuid, 'Discovery fixture')
  `.execute(trx)
  await sql`
    INSERT INTO public.agent_session
      (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id)
    VALUES (${f.sessionId}::uuid, ${f.tenantId}::uuid, 'chat', 'chat_thread',
            ${f.threadId}::uuid, ${f.agentId}::uuid)
  `.execute(trx)
  await sql`
    INSERT INTO public.chat_messages (id, thread_id, role, content)
    VALUES (${f.userMessageId}::uuid, ${f.threadId}::uuid, 'user', 'Remember this explicit statement.')
  `.execute(trx)
  await sql`
    INSERT INTO public.chat_turn
      (id, tenant_id, thread_id, user_message_id, requested_by_user_id, agent_id,
       agent_session_id, status, terminal_reason, completed_at, active_run_id)
    VALUES (${f.turnId}::uuid, ${f.tenantId}::uuid, ${f.threadId}::uuid,
            ${f.userMessageId}::uuid, ${f.userId}::uuid, ${f.agentId}::uuid,
            ${f.sessionId}::uuid, 'completed', 'assistant_reply_persisted', ${COMPLETED_AT}, NULL)
  `.execute(trx)
  await sql`
    INSERT INTO public.agent_session_run
      (id, session_id, tenant_id, run_type, chat_turn_id, finished_at)
    VALUES (${f.runId}::uuid, ${f.sessionId}::uuid, ${f.tenantId}::uuid, 'chat',
            ${f.turnId}::uuid, ${COMPLETED_AT})
  `.execute(trx)
  await sql`
    INSERT INTO public.chat_messages
      (id, thread_id, role, content, agent_session_run_id, chat_turn_id)
    VALUES (${f.finalMessageId}::uuid, ${f.threadId}::uuid, 'assistant', 'Recorded.',
            ${f.runId}::uuid, ${f.turnId}::uuid)
  `.execute(trx)
  await sql`
    UPDATE public.chat_turn SET final_message_id = ${f.finalMessageId}::uuid
    WHERE id = ${f.turnId}::uuid
  `.execute(trx)
  await sql`
    INSERT INTO public.object_ref
      (id, tenant_id, object_type, object_id, source_hash, source_version)
    VALUES (${f.sourceId}::uuid, ${f.tenantId}::uuid, 'chat_message',
            ${f.userMessageId}::uuid, ${'a'.repeat(64)}, 1)
  `.execute(trx)
  return fixture
}

/** Real canonical tables and constraints, with every fixture rolled back even on assertion failure. */
async function withFixture(run: (trx: Transaction<Database>, fixture: Fixture) => Promise<void>) {
  const rollback = new Error('rollback successful discovery fixture')
  try {
    await db.transaction().execute(async (trx) => {
      const tenantId = randomUUID()
      const otherTenantId = randomUUID()
      const agentId = randomUUID()
      const user = await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY id LIMIT 1`
        .execute(trx)
        .then((result) => result.rows[0])
      if (!user) throw new Error('The isolated integration baseline must contain an auth user.')
      await sql`
        INSERT INTO public.tenant (id, name)
        VALUES (${tenantId}::uuid, 'discovery owner'), (${otherTenantId}::uuid, 'discovery other')
      `.execute(trx)
      await sql`
        INSERT INTO public.agent (id, tenant_id, name, role, agent_key, display_name)
        VALUES (${agentId}::uuid, ${tenantId}::uuid, 'discovery', 'communicator',
                ${`discovery-${agentId}`}, 'Discovery')
      `.execute(trx)
      await run(trx, await seedTurn(trx, { tenantId, otherTenantId, userId: user.id, agentId }))
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
}

function reader(trx: Transaction<Database>, f: Fixture) {
  const dispatch = vi.fn().mockResolvedValue({ status: 'queued', idempotent: false })
  const adapter = new ChatAtomicUnitSourceDiscoveryAdapter(trx, { admission: { dispatch } })
  const input = {
    tenantId: f.tenantId,
    scanFloorAt: SCAN_FLOOR,
    cursorAt: null,
    cursorSourceId: null,
    limit: 100,
  }
  return { adapter, dispatch, input }
}

afterAll(async () => db.destroy())

describe('Chat Atomic Unit completed-source discovery', () => {
  it('accounts for archived turns, preserves registration failures and reopens an old restore once', async () => {
    await withFixture(async (trx, f) => {
      await sql`INSERT INTO user_roles (tenant_id, user_id, role)
        VALUES (${f.tenantId}::uuid, ${f.userId}::uuid, 'admin')`.execute(trx)
      const archived = [f]
      while (archived.length < 9) archived.push(await seedTurn(trx, f))
      const active = await seedTurn(trx, f)
      await trx.updateTable('chat_turn').set({ completed_at: new Date(+COMPLETED_AT + 1) })
        .where('id', '=', active.turnId).execute()
      const adapter = new ChatAtomicUnitSourceDiscoveryAdapter(trx, {
        admission: new ChatAtomicUnitMaterializationTriggerService(trx, {
          sourceRegistration: createChatAtomicUnitSourceRegistrationService(trx),
          ledger: new PreparedWorkLedgerService(trx),
        }),
      })
      const discovery = new AtomicUnitSourceDiscoveryService(trx, { adapters: [adapter] })
      const tick = (now: Date, sourceCutoffAt?: Date) =>
        discovery.recoverChat({ tenantIds: [f.tenantId], limit: 10, now, sourceCutoffAt })
      const { input } = reader(trx, f)
      const first = (await adapter.readCandidates(input))[0]!
      await trx.updateTable('chat_threads').set({ is_archived: true })
        .where('id', 'in', archived.map(row => row.threadId)).execute()
      expect(await adapter.dispatch(first)).toMatchObject({ status: 'skipped', reason: 'thread_archived' })
      expect(await adapter.dispatch({ ...first, row: { ...first.row, run_id: randomUUID() } }))
        .toMatchObject({ status: 'failed', reason: 'source_not_registered' })
      await trx.updateTable('object_ref').set({ no_ai_usage: true })
        .where('object_id', '=', first.row.user_message_id).execute()
      expect(await adapter.dispatch(first)).toMatchObject({ status: 'skipped', reason: 'source_policy_blocked' })
      await trx.updateTable('object_ref').set({ no_ai_usage: false })
        .where('object_id', '=', first.row.user_message_id).execute()

      await sql`INSERT INTO tenant_settings (tenant_id, key, value)
        VALUES (${f.tenantId}::uuid, 'chat.memory_pass', '{"enabled":true,"dry_run":false,"catalog_variant":true}'::jsonb)`.execute(trx)
      const livePage = await adapter.readCandidates(input)
      const outcomes = []
      for (const candidate of livePage) outcomes.push(await adapter.dispatch(candidate))
      expect(outcomes.slice(0, 9)).toEqual(Array(9).fill({ status: 'skipped', idempotent: false, reason: 'thread_archived' }))
      expect(outcomes[9]).toMatchObject({ status: 'skipped', reason: 'memory_pass_owns_knowledge' })
      expect(await trx.selectFrom('prepared_job').select('id').where('tenant_id', '=', f.tenantId).execute()).toEqual([])
      await trx.deleteFrom('tenant_settings').where('tenant_id', '=', f.tenantId).where('key', '=', 'chat.memory_pass').execute()

      const later = new Date('2027-01-19T10:00:00Z')
      expect(await tick(new Date(+COMPLETED_AT + 60_000))).toMatchObject({ examined: 10, admitted: 1, skipped: 9, failed: 0 })
      expect(await tick(later)).toMatchObject({ examined: 0, failed: 0 })
      const restore = async (threadId: string) => {
        await trx.updateTable('chat_threads').set({ is_archived: false }).where('id', '=', threadId).execute()
        await reopenRestoredChatDiscovery(trx, f.tenantId, threadId)
      }
      // A scanner already holding an empty page must not close a concurrently reopened window.
      await trx.updateTable('semantic_source_admission_checkpoint').set({ coverage_state: 'scanning' })
        .where('tenant_id', '=', f.tenantId).where('source_family', '=', 'chat').execute()
      const readPage = adapter.readCandidates.bind(adapter)
      vi.spyOn(adapter, 'readCandidates').mockImplementationOnce(async args => {
        const page = await readPage(args)
        await restore(f.threadId)
        return page
      })
      expect(await tick(later)).toMatchObject({ hasMore: true, failed: 0 })
      expect(await tick(later)).toMatchObject({ admitted: 1, failed: 0 })
      expect(await tick(later)).toMatchObject({ examined: 0, admitted: 0 })
      await restore(archived[1]!.threadId)
      expect(await tick(later, COMPLETED_AT)).toMatchObject({ admitted: 0, failed: 0 })
      const jobs = await trx.selectFrom('prepared_job').select('source_job_id')
        .where('tenant_id', '=', f.tenantId).execute()
      expect(jobs.map(job => job.source_job_id).sort()).toEqual([active.turnId, f.turnId].sort())
    })
  })

  it('uses outstanding turns across the former age boundary and respects an explicit caller floor', async () => {
    await withFixture(async (trx, f) => {
      const atFloor = await seedTurn(trx, f)
      const older = await seedTurn(trx, f)
      const now = new Date('2027-01-19T10:00:00Z')
      await sql`INSERT INTO user_roles (tenant_id, user_id, role)
        VALUES (${f.tenantId}::uuid, ${f.userId}::uuid, 'admin')`.execute(trx)
      await trx
        .updateTable('chat_turn')
        .set({ completed_at: new Date(COMPLETED_AT.getTime() + 1) })
        .where('id', '=', f.turnId)
        .execute()
      await trx
        .updateTable('chat_turn')
        .set({ completed_at: new Date(COMPLETED_AT.getTime() - 1) })
        .where('id', '=', older.turnId)
        .execute()
      const { adapter, dispatch } = reader(trx, f)
      expect(adapter.historyBoundary.kind).toBe('processing_state')
      expect(dispatch).not.toHaveBeenCalled()
      const selected = await adapter.readCandidates({
        tenantId: f.tenantId,
        scanFloorAt: COMPLETED_AT,
        cursorAt: null,
        cursorSourceId: null,
        limit: 100,
      })
      expect(selected.map((candidate) => candidate.sourceId)).toEqual([atFloor.turnId, f.turnId])
      expect(selected.some((candidate) => candidate.sourceId === older.turnId)).toBe(false)
      const manual = await reenqueueChatSources({
        tenantId: f.tenantId,
        live: false,
        limit: 500,
        now,
        adapter,
      })
      expect(manual.counts.candidates).toBe(3)
      expect(manual.selection.scan_floor_at).toBeNull()
      expect(manual.selection_boundary.kind).toBe('no_age_predicate')
      expect(manual.automatic_backfill_boundary).toEqual(CHAT_SOURCE_HISTORY_BOUNDARY)
      expect(manual.selection.full_history_complete).toBe(false)
      const discovery = new AtomicUnitSourceDiscoveryService(trx, { adapters: [adapter] })
      const tick = () => discovery.recoverChat({ tenantIds: [f.tenantId], limit: 2, now })
      expect(await tick()).toMatchObject({ examined: 2, hasMore: true, failed: 0 })
      expect(await tick()).toMatchObject({ examined: 1, hasMore: false, failed: 0 })
      expect(await tick()).toMatchObject({ examined: 0, hasMore: false, failed: 0 })
      expect(dispatch.mock.calls.map(([input]) => input.turnId)).toEqual([older.turnId, atFloor.turnId, f.turnId])
      // A late commit sorts before the last drained cursor and must still be discoverable.
      const late = await seedTurn(trx, f)
      await trx.updateTable('chat_turn').set({ completed_at: new Date(+COMPLETED_AT - 2) })
        .where('id', '=', late.turnId).execute()
      expect(await tick()).toMatchObject({ examined: 1, failed: 0 })
      expect(dispatch.mock.calls.at(-1)?.[0].turnId).toBe(late.turnId)
      expect(await tick()).toMatchObject({ examined: 0, failed: 0 })
    })
  })

  it('the actual re-enqueue consumer reads multiple SQL pages without any existing unit or derivation', async () => {
    await withFixture(async (trx, f) => {
      const turns = [f.turnId]
      for (let index = 0; index < 101; index += 1) turns.push((await seedTurn(trx, f)).turnId)
      // Include a never-registered primary source. The selector must not require an ObjectRef,
      // much less a successful prior Atomic Unit, before canonical admission can register it.
      await trx.deleteFrom('object_ref').where('id', '=', f.sourceId).execute()
      expect(
        await trx
          .selectFrom('atomic_unit')
          .select('id')
          .where('tenant_id', '=', f.tenantId)
          .execute()
      ).toEqual([])
      const { adapter, dispatch } = reader(trx, f)
      const reads = vi.spyOn(adapter, 'readCandidates')
      const report = await reenqueueChatSources({
        tenantId: f.tenantId,
        live: true,
        limit: 500,
        now: COMPLETED_AT,
        adapter,
      })
      expect(reads).toHaveBeenCalledTimes(2)
      expect(dispatch).toHaveBeenCalledTimes(102)
      expect(dispatch.mock.calls.map(([input]) => input.turnId)).toEqual(turns.sort())
      expect(report.counts).toMatchObject({ candidates: 102, queued: 102, failed: 0 })
      expect(report.selection).toMatchObject({
        pages_read: 2,
        has_more: false,
        full_history_complete: false,
        snapshot_consistency: 'not_certified',
      })
      // This test proves physical source selection and canonical dispatch handoff, not provider
      // execution or source-population snapshot safety. The injected admission port is explicit.
    })
  })

  it('discovers and dispatches a completed turn after active_run_id was cleared', async () => {
    await withFixture(async (trx, f) => {
      const { adapter, dispatch, input } = reader(trx, f)
      const candidates = await adapter.readCandidates(input)
      expect(candidates).toHaveLength(1)
      expect(candidates[0]).toMatchObject({
        tenantId: f.tenantId,
        sourceId: f.turnId,
        cursorAt: COMPLETED_AT,
        row: { run_id: f.runId, final_message_id: f.finalMessageId },
      })
      expect(await adapter.dispatch(candidates[0]!)).toEqual({
        status: 'queued',
        idempotent: false,
      })
      expect(dispatch).toHaveBeenCalledWith({
        tenantId: f.tenantId,
        threadId: f.threadId,
        turnId: f.turnId,
        runId: f.runId,
        sessionId: f.sessionId,
        userMessageId: f.userMessageId,
        finalMessageId: f.finalMessageId,
        requestedByUserId: f.userId,
        discoveredCompletion: COMPLETED_AT,
      })
      expect(await adapter.readCandidates({ ...input, tenantId: f.otherTenantId })).toEqual([])
    })
  })

  it('the canonical schema refuses two persisted assistant replies for one non-null turn', async () => {
    await withFixture(async (trx, f) => {
      const { adapter, input } = reader(trx, f)
      expect(await adapter.readCandidates(input)).toHaveLength(1)
      await sql`SAVEPOINT duplicate_assistant_probe`.execute(trx)
      await expect(
        sql`
        INSERT INTO public.chat_messages (id, thread_id, role, content, chat_turn_id)
        VALUES (${randomUUID()}::uuid, ${f.threadId}::uuid, 'assistant', 'Duplicate forbidden', ${f.turnId}::uuid)
      `.execute(trx)
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'idx_chat_messages_one_assistant_reply_per_turn',
      })
      await sql`ROLLBACK TO SAVEPOINT duplicate_assistant_probe`.execute(trx)
      await sql`RELEASE SAVEPOINT duplicate_assistant_probe`.execute(trx)
      expect(
        await trx
          .selectFrom('chat_messages')
          .select('id')
          .where('chat_turn_id', '=', f.turnId)
          .where('role', '=', 'assistant')
          .execute()
      ).toEqual([{ id: f.finalMessageId }])
      expect(await adapter.readCandidates(input)).toHaveLength(1)
    })
  })

  it.each([
    'message_thread',
    'message_turn',
    'message_role',
    'run_turn',
    'run_tenant',
    'thread_tenant',
  ])('rejects mismatched durable provenance: %s', async (mismatch) => {
    await withFixture(async (trx, f) => {
      const { adapter, input } = reader(trx, f)
      expect(await adapter.readCandidates(input)).toHaveLength(1)
      const other = await seedTurn(trx, f)
      if (mismatch === 'message_thread') {
        await trx
          .updateTable('chat_messages')
          .set({ thread_id: other.threadId })
          .where('id', '=', f.finalMessageId)
          .execute()
      } else if (mismatch === 'message_turn') {
        // A wrong final-message pointer is representable without inventing two assistant replies
        // for one turn. Both actual messages retain their original unique turn linkage.
        await trx
          .updateTable('chat_turn')
          .set({ final_message_id: other.finalMessageId })
          .where('id', '=', f.turnId)
          .execute()
      } else if (mismatch === 'message_role') {
        await trx
          .updateTable('chat_messages')
          .set({ role: 'user' })
          .where('id', '=', f.finalMessageId)
          .execute()
      } else if (mismatch === 'run_turn') {
        await trx
          .updateTable('agent_session_run')
          .set({ chat_turn_id: other.turnId })
          .where('id', '=', f.runId)
          .execute()
      } else if (mismatch === 'run_tenant') {
        await trx
          .updateTable('agent_session_run')
          .set({ tenant_id: f.otherTenantId })
          .where('id', '=', f.runId)
          .execute()
      } else {
        await trx
          .updateTable('chat_threads')
          .set({ tenant_id: f.otherTenantId })
          .where('id', '=', f.threadId)
          .execute()
      }
      expect((await adapter.readCandidates(input)).map((candidate) => candidate.sourceId)).toEqual([
        other.turnId,
      ])
    })
  })

  it.each(['no_ai_usage', 'deleted', 'cancel_requested', 'not_completed'])(
    'keeps source admission fences: %s',
    async (blocked) => {
      await withFixture(async (trx, f) => {
        const { adapter, input } = reader(trx, f)
        expect(await adapter.readCandidates(input)).toHaveLength(1)
        if (blocked === 'no_ai_usage') {
          await trx
            .updateTable('object_ref')
            .set({ no_ai_usage: true })
            .where('id', '=', f.sourceId)
            .execute()
        } else if (blocked === 'deleted') {
          await trx
            .updateTable('object_ref')
            .set({ deleted_at: COMPLETED_AT })
            .where('id', '=', f.sourceId)
            .execute()
        } else if (blocked === 'cancel_requested') {
          await trx
            .updateTable('chat_turn')
            .set({ cancel_requested_at: COMPLETED_AT })
            .where('id', '=', f.turnId)
            .execute()
        } else {
          await trx
            .updateTable('chat_turn')
            .set({ status: 'running' })
            .where('id', '=', f.turnId)
            .execute()
        }
        expect(await adapter.readCandidates(input)).toEqual([])
      })
    }
  )

  it('reuses current admitted work and re-admits changed processing or source generations', async () => {
    await withFixture(async (trx, f) => {
      const { adapter, input } = reader(trx, f)
      expect(await adapter.readCandidates(input)).toHaveLength(1)
      const jobId = randomUUID()
      await sql`
        INSERT INTO public.prepared_job
          (id, tenant_id, object_ref_id, source_job_table, source_job_id, lane, source_hash,
           job_version, processing_revision, source_version, idempotency_key, status)
        VALUES (${jobId}::uuid, ${f.tenantId}::uuid, ${f.sourceId}::uuid, 'chat_turn',
                ${f.turnId}, 'prepared.atomic_unit', ${'a'.repeat(64)},
                ${CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID},
                ${CHAT_ATOMIC_UNIT_PROCESSING_REVISION}, 1, ${jobId}, 'completed')
      `.execute(trx)
      expect(await adapter.readCandidates(input)).toEqual([])
      await trx
        .updateTable('prepared_job')
        .set({ processing_revision: 'b'.repeat(64), status: 'permanent_error' })
        .where('id', '=', jobId)
        .execute()
      expect(await adapter.readCandidates(input)).toHaveLength(1)
      // A prior failed/no-unit generation remains eligible; its existing row is not reset.
      expect(
        await trx
          .selectFrom('atomic_unit')
          .select('id')
          .where('tenant_id', '=', f.tenantId)
          .execute()
      ).toEqual([])
      await trx
        .updateTable('prepared_job')
        .set({ processing_revision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION })
        .where('id', '=', jobId)
        .execute()
      await trx
        .updateTable('object_ref')
        .set({ source_version: 2 })
        .where('id', '=', f.sourceId)
        .execute()
      expect(await adapter.readCandidates(input)).toHaveLength(1)
    })
  })

  it('pages equal-time completions by turn identity without skipping the second source', async () => {
    await withFixture(async (trx, f) => {
      const other = await seedTurn(trx, f)
      const { adapter, input } = reader(trx, f)
      const first = await adapter.readCandidates({ ...input, limit: 1 })
      expect(first).toHaveLength(1)
      const second = await adapter.readCandidates({
        ...input,
        limit: 1,
        cursorAt: first[0]!.cursorAt,
        cursorSourceId: first[0]!.sourceId,
      })
      expect(second).toHaveLength(1)
      expect([first[0]!.sourceId, second[0]!.sourceId]).toEqual([f.turnId, other.turnId].sort())
      expect(
        await adapter.readCandidates({
          ...input,
          scanFloorAt: new Date(COMPLETED_AT.getTime() + 1),
        })
      ).toEqual([])
    })
  })
})
