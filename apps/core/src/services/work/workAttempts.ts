import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database, type ExternalHarness } from '../../config/database'
import { ACCEPTANCE_GOES_ON } from './orderState'
import { linkSession, type HarnessSession } from './sessionOrders'

/**
 * Attempts of external employees on an order. SARA's own employees get their runs from the loop;
 * these rows are written only when the employee himself says that he begins, goes on or hands over.
 */
export type AttemptPurpose = 'work' | 'acceptance'
export interface Attempt { runId: string; sessionId: string }
export interface AttemptOf { tenantId: string; orderId: string; employeeId: string; purpose: AttemptPurpose }

/**
 * The attempt an employee is still in, also while the order waits, is in review, or after the sweep
 * closed it for being silent. Work ends when the order goes back to open (that clears or renews
 * `fields_locked_at`) or somebody else has begun after him; an acceptance ends with its verdict, or
 * when the order leaves the acceptance another way.
 */
export async function currentAttempt(db: Kysely<Database>, of: AttemptOf): Promise<Attempt | null> {
  const { rows } = await sql<Attempt & { mine: boolean }>`
    SELECT r.id AS "runId", r.session_id AS "sessionId", s.agent_id = ${of.employeeId}::uuid AND s.session_type = 'external' AS mine
    FROM agent_session s JOIN agent_session_run r ON r.session_id = s.id AND r.tenant_id = s.tenant_id
    JOIN task t ON t.id = s.source_entity_id AND t.tenant_id = s.tenant_id
    WHERE s.tenant_id = ${of.tenantId}::uuid AND s.source_entity_type = 'task' AND s.source_entity_id = ${of.orderId}::uuid
      AND ${of.purpose === 'work'
        ? sql`r.run_purpose IS DISTINCT FROM 'acceptance' AND r.started_at >= t.fields_locked_at`
        : sql`${ACCEPTANCE_GOES_ON} AND s.agent_id = ${of.employeeId}::uuid`}
    ORDER BY r.started_at DESC, r.id LIMIT 1`.execute(db)
  const [latest] = rows
  return latest?.mine ? { runId: latest.runId, sessionId: latest.sessionId } : null
}

/** Goes on with the current attempt, which is also its sign of life, or begins one. */
export async function openAttempt(of: AttemptOf, harness: ExternalHarness, externalSession: string | null): Promise<Attempt> {
  const link = (trx: Kysely<Database>, runId: string) => externalSession === null ? undefined
    : linkSession(trx, { ...of, runId, session: { harness, externalId: externalSession } satisfies HarnessSession })
  return getDatabase().transaction().execute(async (trx) => {
    const now = new Date()
    const { rows: [session] } = await sql<{ id: string }>`
      INSERT INTO agent_session AS s (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id, agent_loop_version)
      VALUES (${crypto.randomUUID()}::uuid, ${of.tenantId}::uuid, 'external', 'task', ${of.orderId}::uuid, ${of.employeeId}::uuid, 'external')
      ON CONFLICT (tenant_id, session_type, source_entity_type, source_entity_id, agent_id, agent_loop_version)
        DO UPDATE SET status = 'active', updated_at = excluded.updated_at
      RETURNING s.id`.execute(trx)
    const current = await currentAttempt(trx, of)
    if (current) {
      await sql`UPDATE agent_session_run SET finished_at = NULL, stop_reason = NULL, decision_state_after = NULL, updated_at = ${now}
        WHERE tenant_id = ${of.tenantId}::uuid AND id = ${current.runId}::uuid`.execute(trx)
      await link(trx, current.runId)
      return current
    }
    const runId = crypto.randomUUID()
    await sql`INSERT INTO agent_session_run (id, session_id, tenant_id, run_type, execution_mode, agent_loop_version, run_purpose,
        tool_scope_snapshot_json, started_at, created_at, updated_at)
      VALUES (${runId}::uuid, ${session!.id}::uuid, ${of.tenantId}::uuid, 'external', 'external', 'external', ${of.purpose},
        ${JSON.stringify({ kind: 'work_order', harness })}::jsonb, ${now}, ${now}, ${now})`.execute(trx)
    await link(trx, runId)
    return { runId, sessionId: session!.id }
  })
}

export async function finishWork(db: Kysely<Database>, tenantId: string, attempt: Attempt): Promise<void> {
  await sql`UPDATE agent_session_run SET finished_at = now(), updated_at = now(), stop_reason = 'handed_over'
    WHERE tenant_id = ${tenantId}::uuid AND id = ${attempt.runId}::uuid AND finished_at IS NULL`.execute(db)
}

/**
 * The order leaves the acceptance, with the verdict of `judgedBy` or without one. Also ends an
 * acceptance the sweep has closed for being silent, so nobody goes on with it in the next run.
 */
export async function endAcceptances(db: Kysely<Database>, tenantId: string, orderId: string, judgedBy: string | null): Promise<void> {
  await sql`UPDATE agent_session_run r SET finished_at = coalesce(r.finished_at, now()), updated_at = now(),
      stop_reason = CASE WHEN x.agent_id = ${judgedBy}::uuid THEN 'verdict' ELSE 'withdrawn' END
    FROM agent_session x WHERE x.tenant_id = ${tenantId}::uuid AND x.source_entity_type = 'task' AND x.source_entity_id = ${orderId}::uuid
      AND r.session_id = x.id AND r.tenant_id = x.tenant_id AND ${ACCEPTANCE_GOES_ON}`.execute(db)
}

/** After an answer the acceptance that asked goes on, also if it was closed for being silent meanwhile. */
export async function resumeAcceptance(db: Kysely<Database>, tenantId: string, orderId: string): Promise<boolean> {
  const { rows } = await sql`UPDATE agent_session_run SET finished_at = NULL, stop_reason = NULL, updated_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND id = (SELECT r.id FROM agent_session x
      JOIN agent_session_run r ON r.session_id = x.id AND r.tenant_id = x.tenant_id
      WHERE x.tenant_id = ${tenantId}::uuid AND x.source_entity_type = 'task' AND x.source_entity_id = ${orderId}::uuid
        AND ${ACCEPTANCE_GOES_ON} ORDER BY r.started_at DESC LIMIT 1)
    RETURNING id`.execute(db)
  return rows.length > 0
}
