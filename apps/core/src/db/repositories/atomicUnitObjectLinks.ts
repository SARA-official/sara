import { readKnowledge } from './knowledgeRead'
import type { AtomicUnitDatabase } from './atomicUnitPersistence'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type {
  AtomicUnitObjectLinkStore,
  AtomicUnitObjectLinkRow,
} from '../../services/atomic-units/AtomicUnitObjectLinkStore'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

// Sources and changes are immutable history. An update points to a successor unit,
// never to the successor's subject. The store verifies collisions and fences heads.
export function insertAtomicRelationHistory(
  db: Kysely<AtomicUnitDatabase>,
  table: 'atomic_unit_derivation_source' | 'atomic_unit_transition',
  value: Record<string, unknown>
) {
  return db.insertInto(table).values(value).onConflict(conflict => conflict.doNothing())
    .returning('id').modifyEnd(sql`/* named_plan:atomic_insert_history_v1 */`).executeTakeFirst()
}

/** Both replacement and withdrawal address the original source, never an about link. */
export function developmentRelationTargets(
  db: Kysely<Database>, tenantId: string, workspaceKey: string,
  target: { unit_id: string } | { source_event: string }
) {
  const unit = readKnowledge('unit').selectAs(db, 'u').select(['u.id', 'u.qualifiers_json'])
    .where('u.tenant_id', '=', tenantId).where('u.workspace_key', '=', workspaceKey)
    .where('u.label_key', 'like', 'dev.%')
    .where(sql<boolean>`public.atomic_unit_visible_v1(u.tenant_id, u.workspace_key, u.id)`)
  if ('unit_id' in target) return unit.where('u.id', '=', target.unit_id)
  return unit.where(sql<boolean>`coalesce(u.qualifiers_json #>> '{fields,part_number}','1')='1'`)
    .where(({ exists, selectFrom }) => exists(selectFrom(readKnowledge('source').as('ds'))
      .innerJoin('object_ref as o', join => join.onRef('o.tenant_id', '=', 'ds.tenant_id')
        .onRef('o.id', '=', 'ds.source_object_ref_id'))
      .select('ds.unit_id').whereRef('ds.unit_id', '=', 'u.id')
      .whereRef('ds.tenant_id', '=', 'u.tenant_id').whereRef('ds.workspace_key', '=', 'u.workspace_key')
      .where('o.object_type', '=', 'dev_ledger_event').where('o.source_external_id', '=', target.source_event)))
}

export function insertAtomicObjectLinks(
  db: Kysely<Database>,
  tenantId: string,
  values: Array<{
    tenant_id: string
    workspace_key: string
    unit_id: string
    object_ref_id: string | null
    participant_email_norm: string | null
    role: AtomicUnitObjectLinkRow['role']
    origin: AtomicUnitObjectLinkRow['origin']
    operation_id: string | null
  }>
) {
  if (values.some((row) => row.tenant_id !== tenantId))
    throw new Error('Atomic Unit links must belong to one tenant')
  return connection(db, tenantId)
    .insertInto('atomic_unit_object_link')
    .values(values)
    .onConflict((conflict) => conflict.doNothing())
    .returning('id')
    .execute()
}

export async function readAtomicObjectLinksPage(
  db: Kysely<Database>,
  input: Parameters<AtomicUnitObjectLinkStore['objectsForUnits']>[0],
  _after?: string | null
) {
  const rows = sql<AtomicUnitObjectLinkRow>`(
      SELECT link.id, link.tenant_id, link.workspace_key, link.unit_id, link.object_ref_id, link.participant_email_norm, link.role, link.origin, link.operation_id, link.created_at, (ref.id IS NOT NULL AND ref.deleted_at IS NULL) AS object_active
      ${readKnowledge('link').from} AS link
      LEFT JOIN public.object_ref AS ref ON ref.tenant_id = link.tenant_id AND ref.id = link.object_ref_id
      WHERE link.tenant_id = ${input.tenantId}::uuid
        AND link.workspace_key = ${input.workspaceKey}::uuid
        AND link.unit_id = ANY(${input.unitIds}::uuid[])
        ${input.roles ? sql`AND link.role IN (${sql.join(input.roles)})` : sql``}
        ${input.objectRefsOnly === true ? sql`AND link.object_ref_id IS NOT NULL` : sql``}
        AND ${input.rlsEnforced === true
          ? sql`(current_user = 'sara_app' OR public.atomic_unit_visible_v1(link.tenant_id, link.workspace_key, link.unit_id))`
          : sql`public.atomic_unit_visible_v1(link.tenant_id, link.workspace_key, link.unit_id)`}
        AND (link.object_ref_id IS NULL OR (ref.id IS NOT NULL AND ref.no_ai_usage = FALSE
          AND (${input.includeInactiveObjects === true} OR ref.deleted_at IS NULL)))
      ORDER BY link.created_at, link.id
    )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('links'))
    .select([
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'object_ref_id',
      'participant_email_norm',
      'role',
      'origin',
      'operation_id',
      'created_at',
      'object_active',
    ])
  return { rows: await query.orderBy('created_at').orderBy('id').execute(), next: null }
}

export function readAtomicLinkedUnitsPage(
  db: Kysely<Database>,
  objectRefId: string,
  input: Parameters<AtomicUnitObjectLinkStore['unitsForObject']>[1],
  size: number,
  after?: string | null
) {
  const rows = sql<AtomicUnitObjectLinkRow>`(
      SELECT link.id, link.tenant_id, link.workspace_key, link.unit_id, link.object_ref_id, link.participant_email_norm, link.role, link.origin, link.operation_id, link.created_at, TRUE AS object_active
      ${readKnowledge('link').from} AS link
      JOIN public.object_ref AS ref ON ref.tenant_id = link.tenant_id AND ref.id = link.object_ref_id
      WHERE link.tenant_id = ${input.tenantId}::uuid
        AND link.workspace_key = ${input.workspaceKey}::uuid
        AND link.object_ref_id = ${objectRefId}::uuid
        AND ref.deleted_at IS NULL AND ref.no_ai_usage = FALSE
        AND public.atomic_unit_visible_v1(link.tenant_id, link.workspace_key, link.unit_id)
        ${input.roles ? sql`AND link.role IN (${sql.join(input.roles)})` : sql``}
        ${input.cursor ? sql`AND link.id > ${input.cursor}::uuid` : sql``}
      ORDER BY link.id ASC
    )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('links'))
    .select([
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'object_ref_id',
      'participant_email_norm',
      'role',
      'origin',
      'operation_id',
      'created_at',
      'object_active',
    ])
  return keysetPage({ query, key: 'id', after, size })
}
