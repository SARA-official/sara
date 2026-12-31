import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import type { CandidateSourceRow } from '../../services/atomic-units/AtomicUnitContractionInvalidationService'

export function readContractionSourcesPage(
  db: Kysely<Database>,
  tenantId: string,
  objectType: string,
  limit: number,
  after?: string | null
) {
  const rows = sql<CandidateSourceRow>`(
      SELECT
        object_ref.id::text,
        object_ref.object_id,
        object_ref.source_version::text,
        object_ref.source_hash
      FROM public.object_ref AS object_ref
      WHERE object_ref.tenant_id = ${tenantId}::uuid
        AND object_ref.object_type = ${objectType}
        AND EXISTS (
          SELECT 1
          ${readKnowledge('source').from} AS derivation
          WHERE derivation.tenant_id = object_ref.tenant_id
            AND derivation.source_object_ref_id = object_ref.id
          UNION ALL
          SELECT 1
          ${readKnowledge('evidence').from} AS evidence
          WHERE evidence.tenant_id = object_ref.tenant_id
            AND evidence.evidence_object_ref_id = object_ref.id
        )
      ORDER BY object_ref.id ASC
      LIMIT ${limit}
    )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select(['id', 'object_id', 'source_version', 'source_hash'])
  return keysetPage({ query, key: 'id', after })
}

export function appendContractionOutbox(
  db: Kysely<Database>,
  tenantId: string,
  workspaceKey: string,
  operationId: string,
  sourceIds: string[],
  eventHash: Buffer,
  now: Date
) {
  return sql`
      INSERT INTO public.atomic_unit_outbox (
        tenant_id, workspace_key, operation_id, event_type, source_object_ref_ids,
        event_hash, created_at
      ) VALUES (
        ${tenantId}::uuid,
        ${workspaceKey}::uuid,
        ${operationId}::uuid,
        'source_invalidated',
        ${sourceIds}::uuid[],
        ${eventHash},
        ${now}
      )
      ON CONFLICT DO NOTHING
    `.execute(connection(db, tenantId))
}
