import { sql, type RawBuilder } from 'kysely'
import type { WorkRule, WorkRuleMatch, WorkRules } from '@sara/contracts'

import { getDatabase } from '../../config/database'
import { withKnowledgeReadMode } from '../../db/repositories/knowledgeRead'
import { TENANT_WORKSPACE_KEY } from '../atomic-units/AtomicUnitStoreDomain'
import { recordedAuthor } from '../DatabaseTenantContext'
import { auditLogService } from '../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../logging/types'
import { ObjectRelationshipService } from '../ObjectRelationshipService'
import { assertMemberMayShape } from './ownerDecides'
import { readableUnits, signedInReader } from './readableRules'
import { WorkError, withReadableWorkErrors } from './workErrors'

/**
 * Rules and decisions that apply to a Thema and everything below it. They stay where SARA keeps
 * what she knows; a Thema only links to them (`object_relationships`, Thema "references" unit).
 *
 * A link names a rule, not a wording: when SARA replaces the rule, the reading follows to the
 * newest wording, so nobody has to link it again and nobody reads the old one. A rule that was
 * withdrawn, has run out or that this reader may not see is only counted (`missing`).
 */
const LINKABLE = ['decision', 'constraint', 'preference', 'requirement']
const SEARCH_PAGE = 30

/** `u`: atomic_unit. A sensitive value is stored encrypted and has no text here. */
const TEXT = sql<string | null>`CASE WHEN jsonb_typeof(u.value_json->'value') = 'string' THEN u.value_json->>'value'
  ELSE u.value_json#>>'{fields,summary}' END`
const KIND = sql<WorkRule['kind']>`CASE WHEN u.unit_type = 'decision' THEN 'decision' ELSE 'rule' END`
/** `workspace_key` is the second column of the index of the transitions: without it every unit scans the tenant's. */
const VALID = sql<boolean>`((u.valid_until IS NULL OR u.valid_until > now()) AND (SELECT e.next_state FROM atomic_unit_transition e
  WHERE e.tenant_id = u.tenant_id AND e.workspace_key = u.workspace_key AND e.unit_id = u.id ORDER BY e.unit_sequence DESC LIMIT 1) = 'active')`

const LINK = (tenantId: string) => sql`r.tenant_id = ${tenantId}::uuid AND r.workspace_id = ${tenantId}::uuid AND r.deleted_at IS NULL
  AND r.source_object_type = 'work_topic' AND r.target_object_type = 'atomic_unit'`

/** What applies to a Thema: linked to it or to one of its main parents, the nearest first. */
export async function readTopicRules(tenantId: string, topicId: string | null): Promise<WorkRules> {
  if (!topicId) return { items: [], missing: 0 }
  const linked = (await sql<{ id: string; unitId: string; topic: WorkRule['topic'] }>`
    WITH RECURSIVE up AS (
      SELECT t.id, t.name, 0 AS distance FROM work_topic t WHERE t.tenant_id = ${tenantId}::uuid AND t.id = ${topicId}::uuid
      UNION ALL
      SELECT above.id, above.name, up.distance + 1 FROM up
      JOIN work_topic_link place ON place.tenant_id = ${tenantId}::uuid AND place.child_topic_id = up.id AND place.is_main
      JOIN work_topic above ON above.id = place.parent_topic_id AND above.tenant_id = place.tenant_id
    ) SELECT r.id, r.target_object_id AS "unitId", jsonb_build_object('id', up.id, 'name', up.name) AS topic
    FROM up JOIN object_relationships r ON r.source_object_id = up.id AND ${LINK(tenantId)}
    ORDER BY up.distance, r.created_at, r.id`.execute(getDatabase())).rows
  // Most Themen have none yet, and the knowledge is the expensive half.
  if (!linked.length) return { items: [], missing: 0 }

  const current = await withKnowledgeReadMode(getDatabase(), 'point', async (db) => (await sql<{
    linked: string; id: string; kind: WorkRule['kind']; text: string | null; at: Date
  }>`
    WITH RECURSIVE step AS (
      SELECT id AS linked, id AS unit_id, ARRAY[id] AS seen FROM unnest(${linked.map((link) => link.unitId)}::uuid[]) AS id
      UNION ALL
      SELECT step.linked, next.unit_id, step.seen || next.unit_id
      FROM step CROSS JOIN LATERAL (
        SELECT (array_agg(e.superseding_unit_id ORDER BY e.unit_sequence DESC) FILTER (WHERE e.superseding_unit_id IS NOT NULL))[1] AS unit_id,
          (array_agg(e.next_state ORDER BY e.unit_sequence DESC))[1] AS state
        FROM atomic_unit_transition e WHERE e.tenant_id = ${tenantId}::uuid AND e.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND e.unit_id = step.unit_id
      ) next WHERE next.state = 'superseded' AND next.unit_id <> ALL (step.seen)
    ), newest AS (SELECT DISTINCT ON (linked) linked, unit_id FROM step ORDER BY linked, cardinality(seen) DESC)
    SELECT newest.linked, u.id, ${KIND} AS kind, ${TEXT} AS text, u.observed_at AS at
    FROM newest JOIN atomic_unit u ON u.tenant_id = ${tenantId}::uuid AND u.id = newest.unit_id
    WHERE ${VALID}`.execute(db)).rows)

  const readable = new Set(await readableUnits(tenantId, signedInReader(), [...new Set(current.map((unit) => unit.id))]))
  const byLink = new Map(current.filter((unit) => readable.has(unit.id)).map((unit) => [unit.linked, unit]))
  const items: WorkRule[] = []
  const shown = new Set<string>()
  let missing = 0
  for (const { id, unitId, topic } of linked) {
    const unit = byLink.get(unitId)
    if (!unit?.text) missing += 1
    // The same rule linked at two levels, or once before and once after it was replaced, applies once.
    else if (!shown.has(unit.id)) {
      shown.add(unit.id)
      items.push({ id, unitId: unit.id, kind: unit.kind, text: unit.text, at: new Date(unit.at).toISOString(), topic })
    }
  }
  return { items, missing }
}

/** Finds rules and decisions SARA knows and may show this person, by words (the beginning of a word is enough) or by their id. */
export async function findRules(tenantId: string, userId: string | null, query: string): Promise<{ items: WorkRuleMatch[]; more: boolean }> {
  const text = query.trim()
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? []
  const filter: RawBuilder<unknown> = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(text) ? sql`u.id = ${text}::uuid`
    : words.length ? sql`u.search_tsv @@ to_tsquery('simple', ${words.map((word) => `${word.toLowerCase()}:*`).join(' & ')})` : sql`true`
  // Every match as an id: the reader may be refused many of them, so the page is cut after the checks.
  // Whether a match still applies is dear to ask, so it is asked part by part with the admission.
  const matches = await withKnowledgeReadMode(getDatabase(), 'point', async (db) => (await sql<{ id: string }>`
    SELECT u.id FROM atomic_unit u
    WHERE u.tenant_id = ${tenantId}::uuid AND u.unit_type = ANY (${LINKABLE}::text[]) AND ${filter} AND ${TEXT} IS NOT NULL
    ORDER BY u.observed_at DESC, u.id`.execute(db)).rows)
  const applying = async (part: string[]) => {
    const valid = new Set(await withKnowledgeReadMode(getDatabase(), 'point', async (db) => (await sql<{ id: string }>`
      SELECT u.id FROM atomic_unit u WHERE u.tenant_id = ${tenantId}::uuid AND u.id = ANY (${part}::uuid[]) AND ${VALID}`.execute(db)).rows.map((row) => row.id)))
    return part.filter((id) => valid.has(id))
  }
  const ids = await readableUnits(tenantId, userId, matches.map((match) => match.id), SEARCH_PAGE + 1, applying)
  const rows = await withKnowledgeReadMode(getDatabase(), 'point', async (db) => (await sql<Omit<WorkRuleMatch, 'at'> & { at: Date }>`
    SELECT u.id, ${KIND} AS kind, ${TEXT} AS text, u.observed_at AS at FROM atomic_unit u
    WHERE u.tenant_id = ${tenantId}::uuid AND u.id = ANY (${ids.slice(0, SEARCH_PAGE)}::uuid[])
    ORDER BY u.observed_at DESC, u.id`.execute(db)).rows)
  return {
    items: rows.map((row) => ({ ...row, at: new Date(row.at).toISOString() })),
    more: ids.length > SEARCH_PAGE,
  }
}

/** Links a rule or decision SARA knows to a Thema. Linking it twice changes nothing. */
export async function linkRule(tenantId: string, topicId: string, unitId: string, actor: RequestActorContext): Promise<void> {
  await requireTopic(tenantId, topicId)
  const { items: [rule] } = await findRules(tenantId, signedInReader(), unitId)
  if (!rule) throw new WorkError('SARA knows no such rule or decision, or it is no longer valid.', 'WORK_RULE_NOT_FOUND', 404)
  await withReadableWorkErrors(() => getDatabase().transaction().execute(async (trx) => {
    await assertMemberMayShape(trx, tenantId, null, actor)
    const byPerson = recordedAuthor(actor.actorType, actor.actorId).actorType === 'user'
    const link = await new ObjectRelationshipService(trx).createRelationship({
      tenantId, sourceObjectType: 'work_topic', sourceObjectId: topicId, relationshipType: 'references',
      targetObjectType: 'atomic_unit', targetObjectId: unitId, source: 'user_action', confirmedByUser: byPerson,
      createdByActorType: byPerson ? 'human_user' : 'sara_ai', createdByUserId: actor.actorType === 'user' ? actor.actorId : null,
    }, trx)
    await auditLink(trx, tenantId, topicId, actor, { rule_linked: unitId, link: link.id })
  }))
}

/** Takes the rule off the Thema. The rule itself stays what it is. */
export async function unlinkRule(tenantId: string, topicId: string, linkId: string, actor: RequestActorContext): Promise<void> {
  await getDatabase().transaction().execute(async (trx) => {
    await assertMemberMayShape(trx, tenantId, null, actor)
    const { rows: [removed] } = await sql<{ unit: string }>`UPDATE object_relationships r SET deleted_at = now(), updated_at = now()
      WHERE r.id = ${linkId}::uuid AND r.source_object_id = ${topicId}::uuid AND ${LINK(tenantId)}
      RETURNING r.target_object_id AS unit`.execute(trx)
    if (!removed) throw new WorkError('This rule is not linked here.', 'WORK_RULE_NOT_FOUND', 404)
    await auditLink(trx, tenantId, topicId, actor, { rule_unlinked: removed.unit, link: linkId })
  })
}

async function requireTopic(tenantId: string, topicId: string): Promise<void> {
  const found = await getDatabase().selectFrom('work_topic').select('id')
    .where('tenant_id', '=', tenantId).where('id', '=', topicId).executeTakeFirst()
  if (!found) throw new WorkError('Thema not found', 'WORK_TOPIC_NOT_FOUND', 404)
}

async function auditLink(
  trx: Parameters<typeof auditLogService.logMutation>[0], tenantId: string, topicId: string, actor: RequestActorContext,
  change: Record<string, unknown>
): Promise<void> {
  await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
    action: 'update', entityType: 'work_topic', entityId: topicId,
    revisions: [{ tableName: 'object_relationships', recordPk: String(change.link), op: 'rule_linked' in change ? 'I' : 'U', after: change }],
  })
}
