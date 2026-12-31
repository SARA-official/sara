import { sql } from 'kysely'
import type { WorkOrderBasis } from '@sara/contracts'

import { getDatabase } from '../../config/database'
import { readableUnits, signedInReader } from './readableRules'
import { readTopicRules } from './topicRules'
import { WorkError } from './workErrors'
import { workReadService } from './WorkReadService'

/**
 * What an order is judged by besides its own text: rules and decisions linked to its Thema or above
 * it; decisions SARA knows about it, its Thema, its Meilenstein and its old cards; what the Stand of the Thema says under "Entscheidungen" or
 * "Regeln"; and what somebody has linked. Only what exists is collected. Notes of lanes are left
 * out on purpose: they are reports of builders, not rules.
 */
export async function readOrderBasis(tenantId: string, orderId: string): Promise<WorkOrderBasis> {
  const db = getDatabase()
  const order = await db.selectFrom('task').select(['work_topic_id', 'milestone_id'])
    .where('tenant_id', '=', tenantId).where('id', '=', orderId).where('order_no', 'is not', null)
    .where('deleted_at', 'is', null).executeTakeFirst()
  if (!order) throw new WorkError('Order not found', 'WORK_ORDER_NOT_FOUND', 404)
  const places = [
    { type: 'task', id: orderId, about: 'Auftrag' },
    ...(order.milestone_id ? [{ type: 'milestone', id: order.milestone_id, about: 'Meilenstein' }] : []),
    ...(order.work_topic_id ? [{ type: 'work_topic', id: order.work_topic_id, about: 'Thema' }] : []),
  ]
  const [rules, decisions, stand, ...links] = await Promise.all([
    readTopicRules(tenantId, order.work_topic_id),
    sql<{ id: string; text: string; about: string; observed_at: Date }>`
      WITH place AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(places)}::jsonb) AS p(type text, id uuid, about text)
        UNION ALL
        SELECT 'dev_card', r.source_object_id, NULL FROM object_relationships r
        WHERE r.tenant_id = ${tenantId}::uuid AND r.workspace_id = ${tenantId}::uuid AND r.deleted_at IS NULL
          AND r.source_object_type = 'dev_card' AND r.relationship_type = 'converted_to'
          AND r.target_object_type = 'task' AND r.target_object_id = ${orderId}::uuid
      )
      SELECT u.id, u.value_json->>'value' AS text, coalesce(place.about, 'Karte ' || o.source_external_id) AS about, u.observed_at
      FROM place JOIN object_ref o ON o.tenant_id = ${tenantId}::uuid AND o.object_id = place.id AND o.deleted_at IS NULL
        AND NOT coalesce(o.no_ai_usage, false)
        AND o.object_type = CASE place.type WHEN 'milestone' THEN 'initiative_deliverable' ELSE place.type END
      JOIN atomic_unit u ON u.tenant_id = o.tenant_id AND u.subject_object_ref_id = o.id AND u.unit_type = 'decision'
      WHERE jsonb_typeof(u.value_json->'value') = 'string' AND (u.valid_until IS NULL OR u.valid_until > now())
        AND (SELECT e.next_state FROM atomic_unit_transition e WHERE e.tenant_id = u.tenant_id
          AND e.workspace_key = u.workspace_key AND e.unit_id = u.id
          ORDER BY e.unit_sequence DESC LIMIT 1) = 'active'
      ORDER BY u.observed_at DESC, text, u.id`.execute(db),
    order.work_topic_id ? workReadService.listStand(tenantId, order.work_topic_id, true) : [],
    ...places.map((place) => workReadService.freeLinks(tenantId, place.type, place.id)),
  ])
  const latest = stand[0]
  const sections = latest ? rulesOfStand(latest.body) : ''
  const linked = new Set(rules.items.map((rule) => rule.text))
  // Only what the reader may see; the same words about the same place, stored twice at once, are said once.
  const readable = new Set(await readableUnits(tenantId, signedInReader(), decisions.rows.map((row) => row.id)))
  const said = (row: { text: string; about: string; observed_at: Date }) => JSON.stringify([row.text, row.about, row.observed_at])
  const unlinked = decisions.rows.filter(({ text }) => !linked.has(text))
  const shown = new Map(unlinked.filter((row) => readable.has(row.id)).map((row) => [said(row), row]))
  const hidden = new Set(unlinked.map(said).filter((key) => !shown.has(key))).size
  return {
    rules,
    // What is linked as a rule already is not said twice.
    decisions: [...shown.values()].map(({ text, about }) => ({ text, about })),
    ...(hidden ? { decisionsHidden: hidden } : {}),
    stand: latest && sections ? { version: latest.version, body: sections } : null,
    // Where the order lies and which cards it comes from is shown at the order already.
    links: places.flatMap((place, index) => links[index]!
      .filter((link) => link.type !== 'belongs_to' && link.type !== 'converted_to')
      .map(({ type, object }) => ({ about: place.about, type, object }))),
  }
}

/** The sections of a Stand whose heading says that they hold decisions or rules, headings included. */
export function rulesOfStand(body: string): string {
  const kept: string[] = []
  let depth = 0
  for (const line of body.split('\n')) {
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line)
    if (heading && (!depth || heading[1]!.length <= depth)) {
      depth = /\b(?:entscheidung(?:en)?|regeln?)\b/iu.test(heading[2]!) ? heading[1]!.length : 0
    }
    if (depth) kept.push(line)
  }
  return kept.join('\n').trim()
}
