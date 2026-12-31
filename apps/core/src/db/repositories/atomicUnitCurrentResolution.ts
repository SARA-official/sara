import { readKnowledge } from './knowledgeRead'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { withKeptPlan } from '../operations/keptPlan'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

type UnitScope = { tenantId: string; unitIds: readonly string[]; actionPoint?: boolean }

type NoCurrentUnitReason = 'retracted' | 'expired' | 'never_active' | 'not_yet_valid' |
  'missing_successor' | 'cycle' | 'unit_unavailable' | 'inactive'

export type CurrentUnitResolution = { hops: number } & (
  | { state: 'current'; current_unit_id: string; reason: null }
  | { state: 'none'; current_unit_id: null; reason: NoCurrentUnitReason }
  | { state: 'contested'; current_unit_id: null; reason: 'contradiction_group'; contested_unit_ids: string[] }
)

/** Resolve lifecycle metadata only. The caller must admit sources before exposing an endpoint. */
export async function resolveCurrentUnits(
  trx: Transaction<Database>,
  { tenantId, unitIds, includePath, actionPoint }: UnitScope & { includePath?: true },
) {
  const resolved = new Map<string, CurrentUnitResolution & { path?: string[] }>()
  if (!unitIds.length) return resolved
  const transitionsForUnit = (unitId: string) => sql`
    t.tenant_id = ${tenantId}::uuid AND t.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND t.unit_id = ${sql.ref(unitId)}
  `
  // Same-state events can attach evidence in superseding_unit_id or reassess a contested member.
  // The event that entered the state owns the corresponding replacement or conflict relation.
  const latestTransition = (unitId: string) => sql`
    SELECT latest.next_state,
      COALESCE(entered.transition_type, latest.transition_type) AS transition_type,
      CASE WHEN latest.previous_state IS DISTINCT FROM latest.next_state THEN latest.superseding_unit_id
        ELSE entered.superseding_unit_id END AS superseding_unit_id,
      COALESCE(latest.contradiction_group_id, entered.contradiction_group_id) AS contradiction_group_id
    FROM (
      SELECT t.previous_state, t.next_state, t.transition_type, t.superseding_unit_id, t.contradiction_group_id
      ${readKnowledge('transition', 'local').from} t
      WHERE ${transitionsForUnit(unitId)}
      ORDER BY t.unit_sequence DESC LIMIT 1
    ) latest
    LEFT JOIN LATERAL (
      SELECT t.transition_type, t.superseding_unit_id, t.contradiction_group_id
      ${readKnowledge('transition', 'local').from} t
      WHERE latest.previous_state IS NOT DISTINCT FROM latest.next_state
        AND ${transitionsForUnit(unitId)}
        AND t.next_state = latest.next_state AND t.previous_state IS DISTINCT FROM t.next_state
      ORDER BY t.unit_sequence DESC LIMIT 1
    ) entered ON true
  `
  // Keep the terminal key correlated even when PostgreSQL selects a generic plan.
  const terminalKey = sql`u.tenant_id = ${tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND u.id = terminal.unit_id`
  const query = sql<{
    start_id: string
    unit_id: string
    outcome: 'current' | 'contested' | NoCurrentUnitReason
    hops: number
    contested_unit_ids: string[]
    path?: string[]
  }>`${actionPoint ? sql`/* named_plan:knowledge_action_terminal_v1 */` : includePath ? sql`/* named_plan:unit_resolution_path_v1 */` : sql`/* named_plan:unit_resolution_v1 */`}
    WITH RECURSIVE chain AS (
      SELECT id AS start_id, id AS unit_id, ARRAY[id] AS visited, 0 AS hops
      FROM (SELECT DISTINCT unnest(${unitIds}::uuid[]) AS id) requested
      UNION ALL
      SELECT chain.start_id, edge.superseding_unit_id, chain.visited || edge.superseding_unit_id, chain.hops + 1
      FROM chain
      CROSS JOIN LATERAL (${latestTransition('chain.unit_id')}) edge
      WHERE edge.next_state = 'superseded'
        AND edge.superseding_unit_id <> ALL(chain.visited)
    ), terminal AS (
      SELECT DISTINCT ON (start_id) start_id, unit_id, hops, visited
      FROM chain
      ORDER BY start_id, hops DESC
    )
    SELECT terminal.start_id, terminal.unit_id, terminal.hops,
      ${includePath ? sql`terminal.visited AS path,` : sql``}
      CASE
        WHEN u.id IS NULL THEN 'unit_unavailable'
        WHEN latest.transition_type IN ('user_retract', 'user_forget', 'retracted') OR EXISTS (
          SELECT 1 ${readKnowledge('trash', 'local').from} trash
          WHERE trash.tenant_id = u.tenant_id AND trash.workspace_key = u.workspace_key
            AND trash.unit_id = u.id AND trash.deleted_at IS NOT NULL
        ) THEN 'retracted'
        WHEN latest.next_state = 'superseded' THEN
          CASE WHEN latest.superseding_unit_id IS NULL THEN 'missing_successor' ELSE 'cycle' END
        WHEN latest.next_state = 'expired' OR u.valid_until <= now() THEN 'expired'
        WHEN latest.next_state IN ('invalidated', 'archived') THEN 'inactive'
        WHEN u.valid_from > now() THEN 'not_yet_valid'
        WHEN latest.next_state = 'contradicted' THEN
          CASE WHEN latest.contradiction_group_id IS NOT NULL THEN 'contested' ELSE 'inactive' END
        WHEN latest.next_state = 'active' OR EXISTS (
          SELECT 1 ${readKnowledge('head', 'local').from} head
          WHERE head.tenant_id = u.tenant_id AND head.workspace_key = u.workspace_key
            AND head.current_unit_id = u.id AND head.exposure_state = 'active'
        ) THEN 'current'
        ELSE 'never_active'
      END AS outcome,
      ARRAY(
        SELECT DISTINCT member.unit_id
        ${readKnowledge('transition', 'local').from} member
        CROSS JOIN LATERAL (${latestTransition('member.unit_id')}) member_latest
        WHERE latest.next_state = 'contradicted'
          AND member.tenant_id = u.tenant_id AND member.workspace_key = u.workspace_key
          AND member.contradiction_group_id = latest.contradiction_group_id
          AND member_latest.next_state = 'contradicted'
          AND member_latest.contradiction_group_id = latest.contradiction_group_id
        ORDER BY member.unit_id
      ) AS contested_unit_ids
    FROM terminal
    ${actionPoint ? sql`LEFT JOIN LATERAL (
      SELECT u.* ${readKnowledge('unit', 'local').from} u
      WHERE ${terminalKey} OFFSET 0
    ) u ON true` : sql`LEFT ${readKnowledge('unit', 'local').join} u ON ${terminalKey}`}
    LEFT JOIN LATERAL (${latestTransition('u.id')}) latest ON true
  `
  const result = includePath ? await withKeptPlan(trx, () => query.execute(trx)) : await query.execute(trx)

  for (const { start_id, unit_id, outcome, hops, contested_unit_ids, path } of result.rows) {
    const lineage = path ? { hops, path } : { hops }
    if (outcome === 'current') resolved.set(start_id, { state: 'current', current_unit_id: unit_id, reason: null, ...lineage })
    else if (outcome === 'contested') resolved.set(start_id, {
      state: 'contested', current_unit_id: null, reason: 'contradiction_group', contested_unit_ids, ...lineage,
    })
    else resolved.set(start_id, { state: 'none', current_unit_id: null, reason: outcome, ...lineage })
  }
  return resolved
}

/** Point each receiving unit to the units that were directly superseded by it. */
export async function readDirectPredecessors(trx: Transaction<Database>, { tenantId, unitIds, actionPoint }: UnitScope) {
  const predecessors = new Map<string, string[]>()
  if (!unitIds.length) return predecessors
  const result = await sql<{ unit_id: string; predecessor_id: string }>`${actionPoint ? sql`/* named_plan:knowledge_action_predecessors_v1 */` : sql``}
    SELECT DISTINCT t.superseding_unit_id AS unit_id, t.unit_id AS predecessor_id
    ${readKnowledge('transition', 'local').from} t
    WHERE t.tenant_id = ${tenantId}::uuid AND t.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND t.superseding_unit_id = ANY(${unitIds}::uuid[]) AND t.superseding_unit_id <> t.unit_id
      AND t.next_state = 'superseded' AND t.previous_state IS DISTINCT FROM t.next_state
    ORDER BY unit_id, predecessor_id
  `.execute(trx)
  for (const { unit_id, predecessor_id } of result.rows) {
    const direct = predecessors.get(unit_id) ?? []
    direct.push(predecessor_id)
    predecessors.set(unit_id, direct)
  }
  return predecessors
}
