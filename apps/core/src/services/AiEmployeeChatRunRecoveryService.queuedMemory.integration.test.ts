import { afterAll, expect, it } from 'vitest'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../config/database'
import { createTestDb } from '../tests/heartbeat/test-fixtures'
import { agentSessionScope, recoveryReadStalledChatRun } from '../db/repositories/agentSession'

const db = createTestDb()
afterAll(() => db.destroy())

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const SESSION_ID = '22222222-2222-4222-8222-222222222222'
const TURN_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_ID = '44444444-4444-4444-8444-444444444444'
const TENANT_ID = 'tenant-a'

async function createHarness(trx: Transaction<Database>) {
  for (const statement of [
    sql`CREATE TEMP TABLE agent_session_run (
      id uuid, tenant_id text, session_id uuid, chat_turn_id uuid, started_at timestamptz,
      lease_expires_at timestamptz, lease_owner text, lease_generation bigint, finished_at timestamptz
    ) ON COMMIT DROP`,
    sql`CREATE TEMP TABLE agent_session (
      id uuid, tenant_id text, session_type text, source_entity_type text,
      source_entity_id uuid, active_run_id uuid, decision_state text
    ) ON COMMIT DROP`,
    sql`CREATE TEMP TABLE chat_turn (
      id uuid, tenant_id text, thread_id uuid, agent_session_id uuid,
      active_run_id uuid, status text, completed_at timestamptz
    ) ON COMMIT DROP`,
    sql`CREATE TEMP TABLE agent_session_step (
      id uuid, tenant_id text, session_id uuid, run_id uuid, step_index integer,
      tool_key text, tool_call_id text, input_json jsonb, result_json jsonb,
      status text, created_at timestamptz
    ) ON COMMIT DROP`,
    sql`CREATE TEMP TABLE agent_session_ask (
      id uuid, tenant_id text, session_id uuid, status text, resume_payload jsonb
    ) ON COMMIT DROP`,
    sql`CREATE TEMP TABLE ai_provider_attempt (
      id uuid, tenant_id text, run_id text, started_at timestamptz, deadline_at timestamptz
    ) ON COMMIT DROP`,
    sql`CREATE TEMP TABLE ai_provider_attempt_outcome (
      tenant_id text, attempt_id uuid
    ) ON COMMIT DROP`,
  ]) await statement.execute(trx)
  const now = new Date()
  const startedAt = new Date(now.getTime() - 10_000)
  await sql`INSERT INTO agent_session VALUES (${SESSION_ID}::uuid, ${TENANT_ID}, 'chat', 'chat_thread',
    ${THREAD_ID}::uuid, ${RUN_ID}::uuid, 'done_candidate')`.execute(trx)
  await sql`INSERT INTO chat_turn VALUES (${TURN_ID}::uuid, ${TENANT_ID}, ${THREAD_ID}::uuid,
    ${SESSION_ID}::uuid, ${RUN_ID}::uuid, 'completed', ${now})`.execute(trx)
  await sql`INSERT INTO agent_session_run VALUES (${RUN_ID}::uuid, ${TENANT_ID}, ${SESSION_ID}::uuid,
    ${TURN_ID}::uuid, ${startedAt}, ${new Date(now.getTime() + 60_000)}, 'worker-a', 1, NULL)`.execute(trx)
  await sql`INSERT INTO agent_session_step (id, tenant_id, session_id, run_id, step_index, tool_key, tool_call_id,
    input_json, result_json, status, created_at)
    VALUES (gen_random_uuid(), ${TENANT_ID}, ${SESSION_ID}::uuid, ${RUN_ID}::uuid, 1, 'chat_message_create',
      'call_00_reply', '{}'::jsonb,
      '{"queued_memory":{"call_ids":["call_01_remember"],"lease_generation":1}}'::jsonb,
      'completed', ${now})`.execute(trx)
  return {
    now,
    fence: { owner: 'worker-a', generation: 1, staleBefore: new Date(now.getTime() - 60 * 60_000) },
  }
}

function readStalled(trx: Transaction<Database>, fence: { owner: string; generation: number; staleBefore: Date }) {
  return recoveryReadStalledChatRun(agentSessionScope(TENANT_ID, trx), {
    runId: RUN_ID, sessionId: SESSION_ID, threadId: THREAD_ID,
  }, fence)
}

it('keeps a completed reply with pending queued memory inside its live lease', async () => {
  await db.transaction().execute(async trx => {
    const { fence, now } = await createHarness(trx)
    // The reply is already terminal, but its queued one-shot memory write has not settled yet.
    expect(await readStalled(trx, fence)).toBeUndefined()

    await sql`INSERT INTO agent_session_step (id, tenant_id, session_id, run_id, step_index, tool_key,
      tool_call_id, input_json, result_json, status, created_at)
      VALUES (gen_random_uuid(), ${TENANT_ID}, ${SESSION_ID}::uuid, ${RUN_ID}::uuid, 2, 'knowledge_remember',
        'call_01_remember', '{}'::jsonb, '{}'::jsonb, 'running', ${now})`.execute(trx)
    // A write-ahead running step is still progress, not a stalled run.
    expect(await readStalled(trx, fence)).toBeUndefined()

    // Once the queued call settles, an unclosed run may be closed by the existing recovery path.
    await sql`UPDATE agent_session_step SET status = 'completed'
      WHERE run_id = ${RUN_ID}::uuid AND tool_call_id = 'call_01_remember'`.execute(trx)
    expect(await readStalled(trx, fence)).toBeTruthy()

    // A failed drain records the original call id in the error step; it counts as settled too.
    await sql`UPDATE agent_session_step SET status = 'error', tool_call_id = 'dispatch-error:failed',
      input_json = '{"original_tool_call_id":"call_01_remember"}'::jsonb
      WHERE run_id = ${RUN_ID}::uuid`.execute(trx)
    expect(await readStalled(trx, fence)).toBeTruthy()

    await sql`UPDATE agent_session_run SET finished_at = ${now} WHERE id = ${RUN_ID}::uuid`.execute(trx)
    expect(await readStalled(trx, fence)).toBeUndefined()
  })
})

it('keeps the existing terminal-turn recovery when the reply queued no memory write', async () => {
  await db.transaction().execute(async trx => {
    const { fence } = await createHarness(trx)
    await sql`UPDATE agent_session_step SET result_json = '{}'::jsonb
      WHERE run_id = ${RUN_ID}::uuid`.execute(trx)
    expect(await readStalled(trx, fence)).toBeTruthy()
  })
})

it('still recovers pending queued memory after the existing 60-minute no-progress window', async () => {
  await db.transaction().execute(async trx => {
    const { fence, now } = await createHarness(trx)
    const stale = new Date(now.getTime() - 61 * 60_000)
    await sql`UPDATE agent_session_run SET started_at = ${stale} WHERE id = ${RUN_ID}::uuid`.execute(trx)
    await sql`UPDATE agent_session_step SET created_at = ${stale} WHERE run_id = ${RUN_ID}::uuid`.execute(trx)
    expect(await readStalled(trx, fence)).toBeTruthy()
  })
})

it('holds the pass until every call of the live reply settles, without replay after interruption', async () => {
  const { chatMemoryPassReady } = await import('../db/repositories/chatQueuedMemory')
  await db.transaction().execute(async trx => {
    const { now } = await createHarness(trx)
    const ready = async () => (await sql<{ready: boolean}>`
      SELECT ${chatMemoryPassReady('job')} AS ready FROM (SELECT ${TENANT_ID}::text tenant_id,
        'prepared.atomic_unit' AS lane, 'chat_memory_pass' AS job_version, 'chat_turn' AS source_job_table,
        ${TURN_ID}::text AS source_job_id, ${JSON.stringify({memory_pass:{session_id:SESSION_ID,source_run_id:RUN_ID}})}::jsonb AS metrics_json
      ) job`.execute(trx)).rows[0]!.ready
    expect(await ready()).toBe(false)
    await sql`UPDATE agent_session_step SET result_json = jsonb_set(result_json,
      '{queued_memory,call_ids}', '["call_01_remember","call_02_correct"]'::jsonb)`.execute(trx)
    await sql`INSERT INTO agent_session_step (id, tenant_id, session_id, run_id, step_index, tool_key, tool_call_id, status, created_at)
      VALUES (gen_random_uuid(), ${TENANT_ID}, ${SESSION_ID}::uuid, ${RUN_ID}::uuid, 2, 'knowledge_remember', 'call_01_remember', 'completed', ${now}),
        (gen_random_uuid(), ${TENANT_ID}, ${SESSION_ID}::uuid, ${RUN_ID}::uuid, 3, 'knowledge_correct', 'call_02_correct', 'running', ${now})`.execute(trx)
    expect(await ready()).toBe(false)
    await sql`UPDATE agent_session_step SET status='unknown' WHERE step_index=3`.execute(trx)
    expect(await ready()).toBe(false)
    await sql`UPDATE agent_session_step SET status='failed', tool_call_id='dispatch-error:failed',
      input_json='{"original_tool_call_id":"call_02_correct"}'::jsonb WHERE step_index=3`.execute(trx)
    expect(await ready()).toBe(true)
    await sql`DELETE FROM agent_session_step WHERE step_index=3`.execute(trx)
    expect(await ready()).toBe(false)
    await sql`UPDATE agent_session_run SET lease_generation=2`.execute(trx)
    expect(await ready()).toBe(true)
  })
})
