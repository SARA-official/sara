import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { isLockedForAi } from './aiLock'
import { HOLDS_BACK } from './orderState'
import { runsNotAvailable } from './runsNotAvailable'

/** Has the owner released it: its milestone, or its Thema for a single order; an incident needs no release. */
export const RELEASED = sql<boolean>`EXISTS (SELECT 1 FROM work_topic topic
      LEFT JOIN initiative_deliverable milestone
        ON milestone.id = task.milestone_id AND milestone.tenant_id = task.tenant_id
      WHERE topic.id = task.work_topic_id AND topic.tenant_id = task.tenant_id AND topic.archived_at IS NULL
        AND milestone.status IS DISTINCT FROM 'done'
        AND (milestone.released_at IS NOT NULL
          OR (task.milestone_id IS NULL AND (task.is_incident OR topic.released_at IS NOT NULL))))`

const PREDECESSORS_DONE = sql<boolean>`NOT EXISTS (SELECT 1 FROM task_link l JOIN task p ON p.id = l.other_task_id AND p.tenant_id = l.tenant_id
      WHERE l.tenant_id = task.tenant_id AND l.task_id = task.id AND l.kind = 'after' AND ${HOLDS_BACK})`

/**
 * May SARA's own loop work on this task now? A boolean over a relation named `task`.
 *
 * Never on one that is locked for AI. Ordinary tasks else always (their own rules stay where they are). An order starts only when it left
 * the Eingang, has a main Thema and at least one check, is released (its milestone, or its Thema
 * for a single order; an incident needs no release), waits for nobody, and every predecessor is
 * accepted, or also released by the owner where the link asks for it. Work that already began goes
 * on. Apart from that release the same rules as `nextStartable` in
 * `scripts/test-db/work-orders/queries.mjs`, which serves external employees.
 */
export const taskMayStartSql = sql<boolean>`(NOT ${isLockedForAi('task')} AND (task.order_no IS NULL OR (
  task.review_state IS DISTINCT FROM 'not_reviewed'
  AND task.waiting_for_object_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM task_board_status waiting
    WHERE waiting.tenant_id = task.tenant_id AND waiting.board_id = task.board_id AND waiting.id = task.status_id
      AND waiting.status_group = 'waiting')
  AND (task.status NOT IN ('backlog', 'todo') OR (
    ${RELEASED}
    AND EXISTS (SELECT 1 FROM task_acceptance_criterion criterion
      WHERE criterion.tenant_id = task.tenant_id AND criterion.task_id = task.id)
    AND ${PREDECESSORS_DONE}
  ))
)))`

/** What keeps an order from beginning that only the owner takes away, and whether it left "open". */
export interface StartFacts { id: string; projectId: string | null; guarded: boolean; released: boolean; free: boolean; begun: boolean; closed: boolean; held: boolean }

/** `guarded`: neither in the Eingang nor held; there the owner's own step comes before any beginning. */
export async function startFacts(db: Kysely<Database>, tenantId: string, orderIds: readonly string[]): Promise<StartFacts[]> {
  if (!orderIds.length) return []
  const { rows } = await sql<StartFacts>`SELECT task.id, task.initiative_id AS "projectId",
      task.review_state IS DISTINCT FROM 'not_reviewed' AND task.control_state = 'active' AS guarded,
      ${RELEASED} AS released, ${PREDECESSORS_DONE} AS free, task.status IN ('in_progress', 'review') AS begun, task.outcome IS NOT NULL AS closed,
      task.review_state IS DISTINCT FROM 'not_reviewed' AND task.control_state <> 'active' AS held
    FROM task WHERE task.tenant_id = ${tenantId}::uuid AND task.id = ANY (${orderIds}::uuid[]) AND task.order_no IS NOT NULL`.execute(db)
  return rows
}

/** The employee of the task runs in SARA itself. A boolean over a relation named `task`. */
export const assignedToOwnEmployeeSql = sql<boolean>`NOT EXISTS (SELECT 1 FROM agent external
  WHERE external.tenant_id = task.tenant_id AND external.id = task.assigned_agent_id AND external.harness <> 'sara')`

export type StartRefusal = 'external_harness' | 'order_not_startable' | 'runs_not_available'

/**
 * Asked once, right before a run, by the only runnable loop: every way to start work ends there.
 * null = go ahead.
 */
export async function findStartRefusal(
  db: Kysely<Database>,
  input: { tenantId: string; agentId: string; taskId: string | null; chat?: boolean }
): Promise<StartRefusal | null> {
  const { rows } = await sql<{ external: boolean; blocked: boolean }>`SELECT
    EXISTS (SELECT 1 FROM agent WHERE agent.tenant_id = ${input.tenantId}::uuid AND agent.id = ${input.agentId}::uuid
      AND agent.harness <> 'sara') AS external,
    EXISTS (SELECT 1 FROM task WHERE task.tenant_id = ${input.tenantId}::uuid AND task.id = ${input.taskId}::uuid
      AND NOT ${taskMayStartSql}) AS blocked`.execute(db)
  if (rows[0]?.external) return 'external_harness'
  if (!input.chat && runsNotAvailable()) return 'runs_not_available'
  return rows[0]?.blocked ? 'order_not_startable' : null
}
