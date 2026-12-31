import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
export function readMailArchiveKnowledgeCounts(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  accountId: string,
  sourceReferences: RawBuilder<unknown>
) {
  return sql<{ mails: string; attachments: string; threads: string; knowledge_units: string }>`
      WITH source_refs AS (
        ${sourceReferences}
        UNION SELECT r.id FROM public.object_ref r WHERE r.tenant_id=${tenantId}::uuid AND r.object_type='asset'
          AND EXISTS (SELECT 1 FROM public.email_attachment a WHERE a.tenant_id=r.tenant_id
            AND a.user_id=${userId}::uuid AND a.source_account_id=${accountId}::uuid AND a.asset_id=r.object_id)
      ), citing_units AS (
        SELECT unit_id ${readKnowledge('evidence').from} WHERE tenant_id=${tenantId}::uuid
          AND evidence_object_ref_id IN (SELECT id FROM source_refs)
        UNION SELECT unit_id ${readKnowledge('source').from} WHERE tenant_id=${tenantId}::uuid
          AND source_object_ref_id IN (SELECT id FROM source_refs)
        UNION SELECT unit_id ${readKnowledge('link').from} WHERE tenant_id=${tenantId}::uuid
          AND object_ref_id IN (SELECT id FROM source_refs)
      )
      SELECT
        (SELECT count(*) FROM public.email_message WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND source_account_id=${accountId}::uuid) mails,
        (SELECT count(*) FROM public.email_attachment WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND source_account_id=${accountId}::uuid) attachments,
        (SELECT count(*) FROM public.email_thread WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND source_account_id=${accountId}::uuid) threads,
        (SELECT count(*) FROM citing_units) knowledge_units`.execute(
    db.isTransaction ? db : resolveTenantConnection(tenantId)
  )
}
