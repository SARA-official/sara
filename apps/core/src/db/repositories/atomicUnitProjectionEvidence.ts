import { readKnowledge } from './knowledgeRead'
import type { AtomicUnitProjectionDatabase } from '../../services/atomic-units/AtomicUnitProjectionSelectionStore'
import { QueryCreator, sql, type Kysely, type QueryExecutor } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function readCurrentProjectionEvidencePage(
  db: Kysely<AtomicUnitProjectionDatabase>,
  request: { tenantId: string },
  current: { projection_row_id: string },
  after?: string | null,
  boundExecutor?: QueryExecutor
) {
  const rows = sql<{
    unit_id: string
    object_type: string
    object_id: string
    evidence_role: string
    source_hash: string
    source_version: string
    sort_hash: string
    sort_id: string
  }>`(
      SELECT evidence_record.unit_id::text, encode(evidence_record.canonical_address_hash, 'hex') AS sort_hash, evidence_record.id AS sort_id, evidence_ref.object_type, evidence_ref.object_id,
             evidence_record.evidence_role,
             encode(evidence_record.source_hash, 'hex') AS source_hash,
             evidence_record.source_version
      ${readKnowledge('projection').from} AS lineage_record
      ${readKnowledge('evidence').join} AS evidence_record
        ON evidence_record.tenant_id = lineage_record.tenant_id
       AND evidence_record.workspace_key = lineage_record.workspace_key
       AND evidence_record.unit_id = lineage_record.unit_id
      JOIN public.object_ref AS evidence_ref
        ON evidence_ref.tenant_id = evidence_record.tenant_id
       AND evidence_ref.id = evidence_record.evidence_object_ref_id
      WHERE lineage_record.tenant_id = ${request.tenantId}::uuid
        AND lineage_record.projection_id = ${current.projection_row_id}::uuid
        AND public.atomic_unit_visible_v1(
          lineage_record.tenant_id, lineage_record.workspace_key, lineage_record.unit_id
        )
      ORDER BY evidence_record.unit_id, evidence_record.canonical_address_hash
    )`
  const executor = boundExecutor ?? connection(db as unknown as Kysely<Database>, request.tenantId).getExecutor()
  const query = new QueryCreator<Database>({ executor }).selectFrom(rows.as('repository_rows'))
    .select([
      'unit_id',
      'object_type',
      'object_id',
      'evidence_role',
      'source_hash',
      'source_version',
      'sort_hash',
      'sort_id',
    ])
  return keysetPage({ query, key: ['unit_id', 'sort_hash', 'sort_id'], after })
}
