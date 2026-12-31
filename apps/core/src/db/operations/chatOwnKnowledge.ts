// Which knowledge changes came from this very turn, and what took the place of an entry that somebody replaced.
// An entry that a chat writes stores its turn. A governed correction or withdrawal stores none, but the ids of its
// transitions follow from the step that asked for it. Time decides nothing.
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { governedChatRequestId, transitionsOfGovernedRequest } from '../../services/atomic-units/GovernedChatAction'
import { resolveCurrentUnits } from '../repositories/atomicUnitCurrentResolution'
import { readKnowledge } from '../repositories/knowledgeRead'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import type { ChatSourceKey } from './chatSource'

type Latest = { id: string; origin_turn_id: string | null; superseding_unit_id: string | null; next_state: string
  operation: string; head_key: string | null }

async function latestChanges(db: Kysely<Database>, tenantId: string, units: readonly string[]) {
  const ofUnit = (alias: string) => sql`${sql.ref(alias + '.tenant_id')} = ${tenantId}::uuid
    AND ${sql.ref(alias + '.workspace_key')} = ${TENANT_WORKSPACE_KEY}::uuid AND ${sql.ref(alias + '.unit_id')} = unit.id`
  const { rows } = await sql<Latest>`
    SELECT unit.id, last.*
    FROM unnest(${units}::uuid[]) unit(id)
    CROSS JOIN LATERAL (SELECT t.origin_turn_id, t.superseding_unit_id, t.next_state, t.transition_operation_id AS operation,
        encode(t.affected_head_key, 'hex') AS head_key
      ${readKnowledge('transition').from} t WHERE ${ofUnit('t')} ORDER BY t.unit_sequence DESC LIMIT 1) last
  `.execute(db)
  return new Map(rows.map(row => [row.id, row]))
}

type TurnKey = Pick<ChatSourceKey, 'tenantId' | 'threadId' | 'sessionId' | 'turnId'>

/** The gate of every entry a turn has read, only without asking for the entry's own head. */
async function readableLineage(db: Kysely<Database>, key: TurnKey, ids: readonly string[]) {
  const userId = getDatabaseTenantContext()?.userId
  if (!userId || !ids.length) return new Set<string>()
  const { snapshotReadSummarySourceBatch } = await import('../../ai-employees/canonical/runtime/readWorkingSummary')
  const sources = await snapshotReadSummarySourceBatch(db, { ...key, userId }, ids.map(id => 'atomic_unit:' + id),
    'semantic_source', undefined, 'lineage')
  return new Set(ids.filter(id => sources.get('atomic_unit:' + id)))
}

/** Of the given entries, those that somebody hid from SARA or put into the trash, whatever else happened to them. */
async function takenAway(db: Kysely<Database>, tenantId: string, ids: readonly string[]) {
  const ofUnit = sql`tenant_id = ${tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND unit_id = ANY(${ids}::uuid[])`
  const { rows } = await sql<{ unit_id: string }>`
    SELECT unit_id FROM public.atomic_unit_sara_hidden_v1 WHERE ${ofUnit}
    UNION SELECT unit_id ${readKnowledge('trash').from} WHERE ${ofUnit} AND deleted_at IS NOT NULL
  `.execute(db)
  return new Set(rows.map(row => row.unit_id))
}

/**
 * Of the given entries, those whose current version is in `listed`, with that version. An entry is missing when it or its
 * newest version was withdrawn, hidden, put into the trash, contested or expired, when that version is not listed, or when
 * the person may no longer read everything the entry rests on.
 */
export async function readReplacedKnowledge(db: Kysely<Database>, key: TurnKey, ids: readonly string[], listed: { has(id: string): boolean }) {
  const replaced = new Map<string, string>()
  if (!ids.length) return replaced
  const newest = await resolveCurrentUnits(db as Transaction<Database>, { tenantId: key.tenantId, unitIds: ids })
  const away = await takenAway(db, key.tenantId, ids)
  const candidates = ids.filter(id => {
    const at = newest.get(id)?.current_unit_id
    return at && listed.has(at) && !away.has(id)
  })
  for (const id of await readableLineage(db, key, candidates)) replaced.set(id, newest.get(id)!.current_unit_id!)
  return replaced
}

/**
 * Of the given entries, those whose latest change this turn made: `current` are active since, `ended` are withdrawn or
 * replaced. An entry is in neither when someone else changed it or its successor afterwards, or when the person
 * may no longer read what it rests on: blocked, deleted, changed, given to someone else, or in a mailbox that was withdrawn.
 * `wrote` is true when the turn completed any knowledge write.
 */
export async function readOwnKnowledgeChanges(db: Kysely<Database>,
  key: TurnKey, ids: readonly string[]) {
  const { rows: steps } = await sql<{ id: string; run_id: string; tool_key: string; unit_id: string | null; completed: boolean }>`
    SELECT step.id, step.run_id, step.tool_key, step.status = 'completed' AND step.result_status = 'success' AS completed,
      coalesce(step.normalized_input_json->>'unit_id', step.input_json->>'unit_id') AS unit_id
    FROM public.agent_session_step step
    JOIN public.agent_session_run run ON run.tenant_id = step.tenant_id AND run.id = step.run_id
    WHERE step.tenant_id = ${key.tenantId}::uuid AND step.session_id = ${key.sessionId}::uuid
      AND run.chat_turn_id = ${key.turnId}::uuid
      AND step.tool_key IN ('knowledge_remember', 'knowledge_correct', 'knowledge_retract')
  `.execute(db)
  const current = new Set<string>(), ended = new Set<string>()
  const own = { wrote: steps.some(step => step.completed), current, ended }
  if (!steps.length || !ids.length) return own

  const requests = steps.flatMap(({ id, run_id: runId, tool_key, unit_id }) => tool_key === 'knowledge_remember' || !unit_id ? []
    : [transitionsOfGovernedRequest(key.tenantId, governedChatRequestId(tool_key === 'knowledge_correct' ? 'correct' : 'retract',
        { sessionId: key.sessionId, runId, stepId: id }, unit_id))])
  const isOwn = (change?: Latest) => change !== undefined && (change.origin_turn_id === key.turnId ||
    requests.some(wrote => wrote({ operationId: change.operation, headKeyHash: change.head_key })))

  const changes = await latestChanges(db, key.tenantId, ids)
  const successors = await latestChanges(db, key.tenantId, [...changes.values()].flatMap(change => change.superseding_unit_id ?? []))
  // A replaced entry belongs to whoever made, and last changed, the one that took its place.
  const mine = [...changes.values()].filter(change =>
    isOwn(change.superseding_unit_id ? successors.get(change.superseding_unit_id) : change))
  const readable = await readableLineage(db, key, mine.map(change => change.id))
  for (const change of mine)
    if (readable.has(change.id)) (change.next_state === 'active' ? current : ended).add(change.id)
  return own
}
