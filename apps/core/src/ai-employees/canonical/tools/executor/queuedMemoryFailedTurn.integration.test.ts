import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, expect, it } from 'vitest'
import { knowledgeWriteTurnFence } from '../../../../db/repositories/agentSession'
import { createTestDb } from '../../../../tests/heartbeat/test-fixtures'
import { loadPinnedRunToolSurface } from './capabilityTools'

const db = createTestDb()
afterAll(() => db.destroy())

it('keeps only queued memory bound to the unfinished run after reply schema failure', async () => {
  await db.transaction().execute(async trx => {
    const runId = randomUUID()
    const binding = { sessionId: 'session', runId, chatThreadId: 'thread', chatTurnId: 'turn' }
    const queued = { ...binding, queuedMemoryAfterReply: true }
    await sql`
      CREATE TEMP TABLE agent_session_run (
        id uuid, tenant_id text, session_id text, chat_turn_id text, finished_at timestamptz,
        tool_scope_snapshot_json jsonb
      ) ON COMMIT DROP;
      CREATE TEMP TABLE agent_session (
        id text, tenant_id text, agent_id text, session_type text, source_entity_type text,
        source_entity_id text, active_run_id uuid
      ) ON COMMIT DROP;
      CREATE TEMP TABLE chat_turn (
        id text, tenant_id text, thread_id text, agent_id text, agent_session_id text,
        requested_by_user_id text, active_run_id uuid, status text, terminal_reason text, final_message_id uuid
      ) ON COMMIT DROP;
      CREATE TEMP TABLE chat_messages (id uuid, agent_session_run_id uuid) ON COMMIT DROP;
      INSERT INTO chat_turn VALUES ('turn','tenant','thread','agent','session','user',NULL,
        'failed','schema_validation_failed',NULL);
    `.execute(trx)
    await sql`INSERT INTO agent_session_run VALUES (${runId},'tenant','session','turn',NULL,
      '{"schema":"canonical_agent_tool_scope_snapshot.v1","source_type":"chat","chat_tool_surface":"two_rail",
        "tools":[{"name":"knowledge_remember","status":"available"},{"name":"knowledge_correct","status":"available"}],
        "withheld_tools":[]}')`.execute(trx)
    await sql`INSERT INTO agent_session VALUES ('session','tenant','agent','chat','chat_thread','thread',${runId})`.execute(trx)

    const probe = (runtime: typeof binding & { queuedMemoryAfterReply?: boolean },
      toolName: 'knowledge_remember' | 'knowledge_correct' | 'chat_message_create' = 'knowledge_remember',
      userId = 'user', tenantId = 'tenant', agentId = 'agent') =>
      loadPinnedRunToolSurface({ db: trx, input: { tenantId, agentId, userId, toolName, runtime,
        payload: { queuedMemoryAfterReply: true } } })
    const writable = async (queuedWrite: boolean) =>
      (await sql`SELECT 1 FROM chat_turn AS turn WHERE ${knowledgeWriteTurnFence(runId, queuedWrite)}`.execute(trx)).rows.length
    const denied = { status: 'unknown', reason: 'chat_run_tool_surface_unavailable' }
    const surface = await probe(queued)
    expect(surface).toMatchObject({ status: 'pinned', availableToolKeys: ['knowledge_remember', 'knowledge_correct'] })
    expect(await probe(queued, 'knowledge_correct')).toEqual(surface)
    expect(await writable(true)).toBe(1)
    expect(await writable(false)).toBe(0)
    expect(await probe(binding)).toEqual(denied)
    expect(await probe(queued, 'chat_message_create')).toEqual(denied)
    expect(await probe(queued, 'knowledge_remember', 'other')).toEqual(denied)
    expect(await probe(queued, 'knowledge_remember', 'user', 'other')).toEqual(denied)
    expect(await probe(queued, 'knowledge_remember', 'user', 'tenant', 'other')).toEqual(denied)
    for (const key of Object.keys(binding)) {
      expect(await probe({ ...queued, [key]: randomUUID() })).toEqual(denied)
    }
    // The live worker drains before finalizeFailure closes both run and turn.
    const draining = { ...queued, replySchemaFailed: true }
    await sql`UPDATE chat_turn SET status = 'running', terminal_reason = NULL, active_run_id = ${runId}`.execute(trx)
    expect(await probe(draining)).toEqual(surface)
    expect(await writable(true)).toBe(1)
    expect(await probe(queued)).toEqual(denied)
    await sql`UPDATE chat_turn SET active_run_id = NULL, status = 'failed', terminal_reason = 'cancelled'`.execute(trx)
    expect(await probe(draining)).toEqual(denied)
    expect(await probe(queued)).toEqual(denied)
    expect(await writable(true)).toBe(0)
    await sql`UPDATE chat_turn SET terminal_reason = 'schema_validation_failed', status = 'completed'`.execute(trx)
    expect(await probe(queued)).toEqual(denied)
    expect(await writable(true)).toBe(0)
    await sql`UPDATE chat_turn SET status = 'failed'; UPDATE agent_session SET active_run_id = NULL`.execute(trx)
    expect(await probe(queued)).toEqual(denied)
    await sql`UPDATE agent_session SET active_run_id = ${runId}`.execute(trx)
    await sql`UPDATE agent_session_run SET finished_at = now()`.execute(trx)
    expect(await probe(queued)).toEqual(denied)
    expect(await writable(true)).toBe(0)
  })
})
