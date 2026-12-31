import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import { currentExplicitCorrection } from './atomicUnitCorrectionSelectors'

export function readCorrectedUnitSourcesPage(
  db: Kysely<Database>,
  input: { tenantId: string; unitId: string },
  after?: string | null
) {
  const rows = sql<{ object_ref_id: string; actor_user_id: string }>`(
      SELECT DISTINCT lineage.source_object_ref_id::text AS object_ref_id,
        corrected.creation_origin_ref AS actor_user_id
      ${readKnowledge('unit').from} AS corrected ${readKnowledge('source').join} AS lineage
        ON lineage.tenant_id=corrected.tenant_id AND lineage.workspace_key=corrected.workspace_key
          AND lineage.unit_id=corrected.id
      WHERE corrected.tenant_id=${input.tenantId}::uuid AND corrected.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND corrected.id::text=${input.unitId}
        AND ${currentExplicitCorrection(sql`${input.tenantId}::uuid`, sql`${input.unitId}`)}
    )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select(['object_ref_id', 'actor_user_id'])
  return keysetPage({ query, key: ['object_ref_id', 'actor_user_id'], after })
}
