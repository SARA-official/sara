import { sql, type Kysely } from 'kysely'

import type { Database, ExternalHarness } from '../../config/database'
import type { AttemptPurpose } from './workAttempts'

/**
 * Which session of an external harness works on which order. The harness tells every command the id
 * of its session, `sara-auftrag` passes it on, and it is written here with each sign of life. The
 * board shows it, and after a compaction the hooks of the harness read it back.
 */

/** `raw_state` of a session only its own command has named; `collect.py` has not seen it, or keeps it private. */
export const NAMED_BY_ITSELF = 'sara-auftrag'

export interface HarnessSession { harness: ExternalHarness; externalId: string }

/** `x-sara-session: claude=<id> qwen=<id>`: a harness started from another one hands on both; the employee's own counts. */
export function presentedSession(header: string | string[] | undefined, harness: ExternalHarness): string | null {
  const text = Array.isArray(header) ? header.join(' ') : header ?? ''
  for (const part of text.split(/\s+/u)) {
    const [, name, id] = /^([a-z]+)=([A-Za-z0-9][A-Za-z0-9._:-]{0,199})$/u.exec(part) ?? []
    if (name === harness) return id!
  }
  return null
}

/** This session works on this order now. Several at once (its subagents): the one it spoke about last. */
export async function linkSession(
  trx: Kysely<Database>, of: { tenantId: string; orderId: string; employeeId: string; runId: string; session: HarnessSession }
): Promise<void> {
  const { rows: [session] } = await sql<{ id: string }>`
    INSERT INTO agent_harness_session AS h (tenant_id, agent_id, harness, external_session_id, raw_state, current_task_id, work_topic_id)
    SELECT t.tenant_id, ${of.employeeId}::uuid, ${of.session.harness}, ${of.session.externalId}, ${NAMED_BY_ITSELF}, t.id, t.work_topic_id
    FROM task t WHERE t.tenant_id = ${of.tenantId}::uuid AND t.id = ${of.orderId}::uuid
    ON CONFLICT (tenant_id, harness, external_session_id)
      DO UPDATE SET current_task_id = excluded.current_task_id, work_topic_id = excluded.work_topic_id
    RETURNING h.id`.execute(trx)
  await sql`UPDATE agent_session_run SET agent_harness_session_id = ${session!.id}::uuid
    WHERE tenant_id = ${of.tenantId}::uuid AND id = ${of.runId}::uuid
      AND agent_harness_session_id IS DISTINCT FROM ${session!.id}::uuid`.execute(trx)
}

/** The newest run of session `h` on order `orderId`, as `r`. */
const RUN_OF = (orderId: string) => sql`SELECT r.run_purpose FROM agent_session_run r
  JOIN agent_session x ON x.id = r.session_id AND x.tenant_id = r.tenant_id
  WHERE r.tenant_id = h.tenant_id AND r.agent_harness_session_id = h.id
    AND x.source_entity_type = 'task' AND x.source_entity_id = ${orderId}::uuid ORDER BY r.started_at DESC LIMIT 1`

/**
 * The order has moved on: whoever is not at work on it any more is free. `stays`: the kind of work
 * that goes on. A session with another open order shows that one again.
 */
export async function releaseSessions(db: Kysely<Database>, tenantId: string, orderId: string, stays: AttemptPurpose | null): Promise<void> {
  await sql`UPDATE agent_harness_session h SET current_task_id = (
      SELECT t.id FROM agent_session_run r JOIN agent_session x ON x.id = r.session_id AND x.tenant_id = r.tenant_id
      JOIN task t ON t.id = x.source_entity_id AND t.tenant_id = x.tenant_id
      WHERE r.tenant_id = h.tenant_id AND r.agent_harness_session_id = h.id AND r.finished_at IS NULL
        AND x.source_entity_type = 'task' AND t.id <> ${orderId}::uuid AND t.outcome IS NULL AND t.deleted_at IS NULL
      ORDER BY r.updated_at DESC LIMIT 1)
    WHERE h.tenant_id = ${tenantId}::uuid AND h.current_task_id = ${orderId}::uuid
      AND (${stays}::text IS NULL OR (${RUN_OF(orderId)}) IS DISTINCT FROM ${stays})`.execute(db)
}

/** Numbers of the orders this session builds right now; a commit belongs to one only when it is the only one. */
export async function ordersOfSession(db: Kysely<Database>, tenantId: string, session: HarnessSession): Promise<string[]> {
  const { rows } = await sql<{ number: string }>`
    SELECT DISTINCT i.order_prefix || '-' || t.order_no AS number
    FROM agent_harness_session h
    JOIN agent_session_run r ON r.tenant_id = h.tenant_id AND r.agent_harness_session_id = h.id
    JOIN agent_session x ON x.id = r.session_id AND x.tenant_id = r.tenant_id AND x.source_entity_type = 'task'
    JOIN task t ON t.id = x.source_entity_id AND t.tenant_id = x.tenant_id
    JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
    WHERE h.tenant_id = ${tenantId}::uuid AND h.harness = ${session.harness} AND h.external_session_id = ${session.externalId}
      AND r.run_purpose IS DISTINCT FROM 'acceptance' AND r.stop_reason IS DISTINCT FROM 'handed_over'
      AND r.started_at >= t.fields_locked_at AND t.status = 'in_progress' AND t.outcome IS NULL AND t.deleted_at IS NULL
    ORDER BY 1`.execute(db)
  return rows.map((row) => row.number)
}
