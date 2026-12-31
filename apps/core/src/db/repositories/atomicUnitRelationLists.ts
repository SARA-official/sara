import { readKnowledge, withKnowledgeReadMode, withRelationRead } from './knowledgeRead'
import { type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

// Named units are checked one by one (point visibility). Without it the rights check lists
// every visible unit of the actor first. The size only picks the plan: both ways apply the same rights
// and return the same complete rows. Measured on Demo 2026-12-25 as sara_app with 47,500 units, median
// ms list/point for transitions, sources, evidence:
//   1 unit 180/21 106/20 100/16, 256 units 188/124 129/76 121/77, 512 units 238/215 156/103 164/92,
//   1024 units 421/330 246/118 153/169, 2048 units 448/615 212/221 161/193.
export const POINT_VISIBILITY_UNITS = 512

function named<T>(db: Kysely<Database>, input: { tenantId: string; unitIds: readonly string[] },
  read: (reader: Kysely<Database>) => Promise<T>): Promise<T> {
  const reader = connection(db, input.tenantId)
  return withRelationRead(reader, () => input.unitIds.length > POINT_VISIBILITY_UNITS
    ? read(reader) : withKnowledgeReadMode(reader, 'point', read))
}

// The relation view consumes the entire set of admitted units. Only the outer
// context reader owns pagination. Preserve the former cursor's exact null order.
export function readRelationTransitions(
  db: Kysely<Database>,
  input: { tenantId: string; unitIds: readonly string[] },
) {
  return named(db, input, reader => readKnowledge('transition').select(reader)
    .select([
      'unit_id',
      'next_state',
      'transition_type',
      'reason_code',
      'superseding_unit_id',
      'created_at',
      'id',
      'unit_sequence',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where((expression) =>
      expression.or([
        expression('unit_id', 'in', [...input.unitIds]),
        expression('superseding_unit_id', 'in', [...input.unitIds]),
      ])
    )
    .orderBy('unit_id', (order) => order.asc().nullsLast())
    .orderBy('unit_sequence', (order) => order.desc().nullsLast())
    .orderBy('id', (order) => order.asc().nullsLast())
    .execute())
}

export function readRelationDerivations(
  db: Kysely<Database>,
  input: { tenantId: string; unitIds: readonly string[] },
) {
  return named(db, input, reader => readKnowledge('source').select(reader)
    .select(['unit_id', 'source_object_ref_id', 'consumption_role', 'observed_at', 'id'])
    .where('tenant_id', '=', input.tenantId)
    .where('unit_id', 'in', [...input.unitIds])
    .orderBy('observed_at', (order) => order.desc().nullsLast())
    .orderBy('id', (order) => order.asc().nullsLast())
    .execute())
}

export function readRelationEvidence(
  db: Kysely<Database>,
  input: { tenantId: string; unitIds: readonly string[] },
) {
  return named(db, input, reader => readKnowledge('evidence').select(reader)
    .select(['unit_id', 'evidence_object_ref_id', 'evidence_role', 'observed_at', 'id'])
    .where('tenant_id', '=', input.tenantId)
    .where('unit_id', 'in', [...input.unitIds])
    .where('evidence_role', 'in', ['supporting', 'independent_confirmation', 'contradicting'])
    .orderBy('observed_at', (order) => order.desc().nullsLast())
    .orderBy('id', (order) => order.asc().nullsLast())
    .execute())
}
