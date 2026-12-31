import { sql } from 'kysely'
import { afterAll, expect, it } from 'vitest'
import { createTestDb } from '../../../../tests/heartbeat/test-fixtures'
import { loadPinnedRunToolSurface } from './capabilityTools'

const db = createTestDb()
afterAll(() => db.destroy())

it('keeps the pinned surface for queued memory between reply persistence and run close', async () => {
  await db.transaction().execute(async trx => {
    await sql`
      CREATE TEMP TABLE agent_session_run (
        id text, tenant_id text, session_id text, chat_turn_id text, finished_at timestamptz,
        tool_scope_snapshot_json jsonb
      ) ON COMMIT DROP;
      CREATE TEMP TABLE agent_session (
        id text, tenant_id text, agent_id text, session_type text, source_entity_type text,
        source_entity_id text, active_run_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE chat_turn (
        id text, tenant_id text, thread_id text, agent_id text, agent_session_id text,
        requested_by_user_id text, active_run_id text, status text, terminal_reason text, final_message_id text
      ) ON COMMIT DROP;
      INSERT INTO agent_session_run VALUES ('run','tenant','session','turn',NULL,
        '{"schema":"canonical_agent_tool_scope_snapshot.v1","source_type":"chat","chat_tool_surface":"two_rail",
          "tools":[{"name":"knowledge_remember","status":"available"},{"name":"knowledge_correct","status":"available"}],
          "withheld_tools":[]}');
      INSERT INTO agent_session VALUES ('session','tenant','agent','chat','chat_thread','thread','run');
      INSERT INTO chat_turn VALUES ('turn','tenant','thread','agent','session','user','run','running',NULL,NULL);
    `.execute(trx)

    const binding = { sessionId: 'session', runId: 'run', chatThreadId: 'thread', chatTurnId: 'turn' }
    const queued = { ...binding, queuedMemoryAfterReply: true }
    const probe = (runtime: typeof binding & { queuedMemoryAfterReply?: boolean },
      toolName: 'knowledge_remember' | 'knowledge_correct' | 'chat_message_create' = 'knowledge_remember',
      userId = 'user', tenantId = 'tenant', agentId = 'agent') =>
      loadPinnedRunToolSurface({ db: trx, input: { tenantId, agentId, userId, toolName, runtime,
        payload: { queuedMemoryAfterReply: true } } })
    const unavailable = { status: 'unknown', reason: 'chat_run_tool_surface_unavailable' }
    const original = await probe(binding)
    expect(original).toMatchObject({ status: 'pinned', chatToolSurface: 'two_rail',
      availableToolKeys: ['knowledge_remember', 'knowledge_correct'] })
    expect(await probe(queued)).toEqual(unavailable)

    await sql`UPDATE chat_turn SET active_run_id = NULL, status = 'completed',
      terminal_reason = 'assistant_reply_persisted', final_message_id = 'reply'`.execute(trx)
    expect(await probe(queued)).toEqual(original)
    expect(await probe(queued, 'knowledge_correct')).toEqual(original)
    expect(await probe(binding)).toEqual(unavailable)
    expect(await probe(queued, 'chat_message_create')).toEqual(unavailable)
    expect(await probe(queued, 'knowledge_remember', 'other')).toEqual(unavailable)
    expect(await probe(queued, 'knowledge_remember', 'user', 'other')).toEqual(unavailable)
    expect(await probe(queued, 'knowledge_remember', 'user', 'tenant', 'other')).toEqual(unavailable)
    for (const key of Object.keys(binding)) {
      expect(await probe({ ...queued, [key]: 'other' })).toEqual(unavailable)
    }

    await sql`UPDATE chat_turn SET final_message_id = NULL`.execute(trx)
    expect(await probe(queued)).toEqual(unavailable)
    await sql`UPDATE chat_turn SET final_message_id = 'reply', terminal_reason = 'cancelled'`.execute(trx)
    expect(await probe(queued)).toEqual(unavailable)
    await sql`UPDATE chat_turn SET terminal_reason = 'assistant_reply_persisted', status = 'failed'`.execute(trx)
    expect(await probe(queued)).toEqual(unavailable)
    await sql`UPDATE chat_turn SET status = 'completed'; UPDATE agent_session SET active_run_id = 'other'`.execute(trx)
    expect(await probe(queued)).toEqual(unavailable)
    await sql`UPDATE agent_session SET active_run_id = 'run'; UPDATE agent_session_run SET finished_at = now()`.execute(trx)
    expect(await probe(queued)).toEqual(unavailable)
  })
})
