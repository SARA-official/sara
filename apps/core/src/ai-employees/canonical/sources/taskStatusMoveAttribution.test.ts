import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { loadTaskHumanAuthors } from './taskHumanAuthors'
import { loadLatestSuccessfulTaskStatusMoveAt, loadProvenCanonicalTaskStatusMoveAttributions } from './taskStatusMoveAttribution'

const params = { tenantId: 'tenant', taskId: 'target-task', agentId: 'agent', sessionId: 'session' }
const time = new Date('2026-11-04T04:00:00Z')
const proof = { agentId: params.agentId, activityId: 'activity', revisionId: 'revision', auditAt: time, stepStartedAt: time, stepCompletedAt: time }

/** Compile the real PostgreSQL query; synthetic results exercise only its result projection. */
function database(rows: Record<string, unknown>[] = []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => { queries.push(query); return { rows } },
    streamQuery: async function* () { yield { rows: [] } },
  })
  const db = new Kysely<any>({ dialect: {
    createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: value => new PostgresIntrospector(value), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries }
}

describe('canonical status move attribution', () => {
  it('keeps lifecycle status lookup Task-only without Chat joins', async () => {
    const { db, queries } = database([{ completed_at: time }])
    expect(await loadLatestSuccessfulTaskStatusMoveAt(db, params)).toEqual(time)
    expect(queries[0].parameters).toEqual(expect.arrayContaining(['task', params.taskId, params.agentId]))
    expect(queries[0].parameters).not.toContain('chat')
    expect(queries[0].sql).toContain('"session"."source_entity_id" =')
    expect(queries[0].sql).not.toContain('chat_turn')
    expect(queries[0].sql).not.toContain('chat_threads')
  })

  it.each(['owner', 'another-member'])('retains the authenticated Chat requester %s with exact status-only proof guards', async requesterUserId => {
    const { db, queries } = database([{ ...proof, requesterUserId }])
    expect(await loadProvenCanonicalTaskStatusMoveAttributions(db, { ...params, chat: true })).toEqual([{ ...proof, requesterUserId }])
    const { sql, parameters } = queries[0]
    expect(parameters).toEqual(expect.arrayContaining([params.tenantId, params.agentId, params.sessionId, params.taskId,
      JSON.stringify([params.taskId]), 'chat', 'chat_thread', 'task_status_move', 'completed', 'success', 'ai_employee', 'canonical-agent', true]))
    for (const guard of [
      '"run"."id" = "step"."run_id"', '"run"."session_id" = "session"."id"',
      '"run"."tenant_id" = "session"."tenant_id"',
      '"status_turn"."id" = "run"."chat_turn_id"',
      '"status_turn"."agent_session_id" = "session"."id"',
      '"status_turn"."tenant_id" = "session"."tenant_id"',
      '"status_thread"."id" = "status_turn"."thread_id"',
      '"status_thread"."tenant_id" = "session"."tenant_id"',
      'session.source_entity_id::text = status_thread.id::text',
      '"status_turn"."requested_by_user_id" is not null',
      "step.normalized_input_json -> 'task_ids' @>",
      "revision.changed_fields <@ ARRAY['status', 'updated_at', 'completed_at']::text[]",
      "revision.after ->> 'status' = step.normalized_input_json ->> 'status'",
      "revision.before ->> 'status' = 'done'",
      "revision.after ->> 'status' <> 'done'",
      "jsonb_typeof(revision.before -> 'completed_at') = 'string'",
      "revision.after -> 'completed_at' = 'null'::jsonb",
      '"activity"."created_at" >= "step"."started_at"',
      '"activity"."created_at" <= "step"."completed_at"',
      '"step"."status" =', '"step"."result_status" =',
      '"revision"."record_pk" =', '"activity"."entity_id" =',
      '"step"."tenant_id" =', '"session"."tenant_id" =', '"revision"."tenant_id" =', '"activity"."tenant_id" =',
    ]) expect(sql).toContain(guard)
  })

  it.each([
    { ...proof, requesterUserId: null },
    { ...proof, requesterUserId: 'owner', stepStartedAt: null },
    { ...proof, requesterUserId: 'owner', stepCompletedAt: null },
  ])('refuses Chat rows without durable requester or step bounds', async row => {
    const { db } = database([row])
    expect(await loadProvenCanonicalTaskStatusMoveAttributions(db, { ...params, chat: true })).toEqual([])
  })

  it('restricts Chat author candidates to root or tenant-bound direct child targets', async () => {
    const { db, queries } = database()
    await loadTaskHumanAuthors(db, params.tenantId, params.taskId)
    const query = queries.find(query => query.sql.includes('from "agent_session_step" as "step"'))!
    expect(query.sql).toContain('status_target.tenant_id =')
    expect(query.sql).toContain('status_target.parent_task_id =')
    expect(query.sql).toContain("step.normalized_input_json -> 'task_ids' @> jsonb_build_array(status_target.id::text)")
    expect(query.parameters).toEqual(expect.arrayContaining([params.tenantId, params.taskId,
      JSON.stringify([params.taskId]), 'chat', 'chat_thread', 'task_status_move']))
  })

  it('preserves the Task attribution shape and Task source filter', async () => {
    const { db, queries } = database([{ ...proof, requesterUserId: 'ignored' }])
    expect(await loadProvenCanonicalTaskStatusMoveAttributions(db, params)).toEqual([proof])
    expect(queries[0].parameters).toContain('task')
    expect(queries[0].parameters).not.toContain('chat_thread')
    expect(queries[0].parameters).toContain(false)
    expect(queries[0].parameters).not.toContain(true)
    expect(queries[0].sql).toContain('"session"."source_entity_id" =')
  })
})
