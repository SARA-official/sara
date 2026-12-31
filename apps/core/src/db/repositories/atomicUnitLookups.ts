import { readKnowledge } from './knowledgeRead'
import { type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function readLearningUnitSubject(db: Kysely<Database>, tenantId: string, unitId: string) {
  return readKnowledge('unit').select(connection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .select('subject_object_ref_id')

    .where('workspace_key', '=', '00000000-0000-0000-0000-000000000000')
    .where('id', '=', unitId)
    .executeTakeFirst()
}

export function readCurrentClaimHead(
  db: Kysely<Database>,
  tenantId: string,
  subjectRef: string,
  unitRef: string
) {
  return readKnowledge('head').select(connection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .select('id')
    .where('subject_object_ref_id', '=', subjectRef)
    .where('current_unit_id', '=', unitRef)
    .where('exposure_state', '=', 'active')
    .executeTakeFirst()
}

export function readMaterializationOperation(
  db: Kysely<Database>,
  tenantId: string,
  operationId: string
) {
  return readKnowledge('operation').select(connection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .select([
      'operation_id',
      'candidate_id',
      'candidate_created_at',
      'unit_id',
      'outcome',
      'created_at',
    ])

    .where('operation_id', '=', operationId)
    .executeTakeFirst()
}

export function readMemoryRejudgmentSubject(
  db: Kysely<Database>,
  tenantId: string,
  unitId: string
) {
  return readKnowledge('unit').selectAs(connection(db, tenantId), 'u')
    .where('u.tenant_id', '=', tenantId)
    .innerJoin('object_ref as o', (join) =>
      join.onRef('o.tenant_id', '=', 'u.tenant_id').onRef('o.id', '=', 'u.subject_object_ref_id')
    )
    .select(['o.object_type', 'o.object_id'])
    .where('u.id', '=', unitId)
    .where('o.deleted_at', 'is', null)
    .where('o.no_ai_usage', '=', false)
    .executeTakeFirst()
}

export function readMemoryReceiptSubject(db: Kysely<Database>, tenantId: string, unitId: string) {
  return readKnowledge('unit').selectAs(connection(db, tenantId), 'unit')
    .where('unit.tenant_id', '=', tenantId)
    .innerJoin('object_ref as subject', (join) =>
      join
        .onRef('subject.tenant_id', '=', 'unit.tenant_id')
        .onRef('subject.id', '=', 'unit.subject_object_ref_id')
    )
    .select(['subject.object_type', 'subject.object_id'])
    .where('unit.id', '=', unitId)
    .executeTakeFirst()
}

export function readReinterpretedMemoryScope(
  db: Kysely<Database>,
  tenantId: string,
  unitId: string
) {
  return readKnowledge('unit').selectAs(connection(db, tenantId), 'unit')
    .where('unit.tenant_id', '=', tenantId)
    .innerJoin('object_ref as scope', (join) =>
      join
        .onRef('scope.id', '=', 'unit.primary_scope_object_ref_id')
        .onRef('scope.tenant_id', '=', 'unit.tenant_id')
    )
    .select(['scope.object_type', 'scope.object_id'])
    .where('unit.id', '=', unitId)
    .executeTakeFirst()
}

export function readOwnerStatementHead(
  db: Kysely<Database>,
  tenantId: string,
  workspaceKey: string,
  subjectId: string,
  labelKey: string,
  cardinalityKey: string
) {
  return readKnowledge('head').select(connection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .select(['id', 'head_version', 'exposure_state', 'winning_operation_id', 'current_unit_id'])
    .where('workspace_key', '=', workspaceKey)
    .where('subject_object_ref_id', '=', subjectId)
    .where('label_key', '=', labelKey)
    .where('cardinality_key', '=', cardinalityKey)
    .executeTakeFirst()
}
