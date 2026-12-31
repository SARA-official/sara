import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { ACCEPTANCE_GOES_ON, NAMED_ACCEPTOR, ORDER_STATE, STATUS_JOIN } from './orderState'

export interface AcceptanceTurn {
  orderId: string
  /** The employee named to accept. */
  employeeId: string
  state: 'ready' | 'running' | 'waiting'
  /** An acceptance never goes on in a session that worked on the order. These are they. */
  session: { mode: 'new'; not: string[] }
  /** The owner has switched on that the acceptor begins without being asked. Starts nobody. */
  automatic: boolean
}

/**
 * Which orders can be accepted now, by whom, and in which session. The one place that decides it:
 * the door lists by it, and whatever begins acceptances by itself one day has to ask here. Orders
 * the owner accepts himself are not in it; they stand under "Braucht dich".
 */
export async function acceptanceTurns(
  db: Kysely<Database>, of: { tenantId: string; employeeId?: string }
): Promise<AcceptanceTurn[]> {
  const { rows } = await sql<AcceptanceTurn>`SELECT * FROM (
    SELECT t.id AS "orderId", ${NAMED_ACCEPTOR} AS "employeeId",
      CASE ${ORDER_STATE} WHEN 'in_review' THEN 'ready' WHEN 'in_acceptance' THEN 'running' ELSE 'waiting' END AS state,
      jsonb_build_object('mode', 'new', 'not', (SELECT coalesce(jsonb_agg(DISTINCT r.agent_harness_session_id), '[]')
        FROM agent_session x JOIN agent_session_run r ON r.session_id = x.id AND r.tenant_id = x.tenant_id
        WHERE x.tenant_id = t.tenant_id AND x.source_entity_type = 'task' AND x.source_entity_id = t.id
          AND r.run_purpose IS DISTINCT FROM 'acceptance' AND r.agent_harness_session_id IS NOT NULL)) AS session,
      i.automatic_acceptance AS automatic
    FROM task t ${STATUS_JOIN}
    JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
    WHERE t.tenant_id = ${of.tenantId}::uuid AND t.order_no IS NOT NULL AND t.deleted_at IS NULL AND t.outcome IS NULL
      AND t.review_state IS DISTINCT FROM 'not_reviewed' AND t.control_state = 'active'
      AND (t.status = 'review' OR EXISTS (SELECT 1 FROM agent_session x
        JOIN agent_session_run r ON r.session_id = x.id AND r.tenant_id = x.tenant_id
        WHERE x.tenant_id = t.tenant_id AND x.source_entity_type = 'task' AND x.source_entity_id = t.id AND ${ACCEPTANCE_GOES_ON}))
    ) turn WHERE "employeeId" IS NOT NULL ${of.employeeId ? sql`AND "employeeId" = ${of.employeeId}::uuid` : sql``}`.execute(db)
  return rows
}
