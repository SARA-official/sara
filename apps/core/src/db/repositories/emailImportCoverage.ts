/**
 * Owns ranked mail import coverage. Search chooses request filters, this module
 * computes the full authorized population and its examined subset in one snapshot.
 * Provider availability and negative-claim policy belong to the read adapter.
 */
import { sql, type RawBuilder } from 'kysely'
import { emailMessageCorrespondencePredicate } from '../../services/MailIdentityService'
import { mailboxReadAccountPredicate } from '../../services/MailboxReadAccess'
import type { EmailImportWindowCoverageRow } from '../../services/retrieval/EmailRetrievalGatewayService'

type Mailbox = { userId: string; accountIds: string[] | RawBuilder<string[]> }

/** Bind em.tenant_id in every consumer of this statement-local authority. */
export function mailPopulationAccess(tenantId: string, owner: Mailbox) {
  return {
    sets: sql`readable_accounts AS MATERIALIZED (
      SELECT ia.id,ia.tenant_id,ia.user_id FROM public.integration_account ia
      WHERE ia.tenant_id=${tenantId}::uuid AND ia.id=ANY(${owner.accountIds}::uuid[])
        AND ${mailboxReadAccountPredicate('ia', owner.userId)}
    ), excluded_message_refs AS MATERIALIZED (
      SELECT mr.object_id FROM public.object_ref mr
      WHERE mr.tenant_id=${tenantId}::uuid AND mr.object_type='email_message'
        AND (mr.no_ai_usage=TRUE OR mr.deleted_at IS NOT NULL)
    )`,
    mailbox: sql`EXISTS (SELECT 1 FROM readable_accounts ia
      WHERE ia.id=em.source_account_id AND ia.tenant_id=em.tenant_id AND ia.user_id=em.user_id)`,
    correspondence: emailMessageCorrespondencePredicate('em', { retainedTenantValue: tenantId }),
    allowed: sql`em.id NOT IN (SELECT mr.object_id FROM excluded_message_refs mr WHERE mr.object_id IS NOT NULL)`,
  }
}

export function rankedMessageImportCoverageQuery(
  input: { tenantId: string },
  owner: Mailbox,
  effectiveAt: RawBuilder<unknown>,
  requestFilters: RawBuilder<unknown>
) {
  const scope = mailPopulationAccess(input.tenantId, owner)
  return sql<EmailImportWindowCoverageRow>`
    WITH ${scope.sets}, imported_messages AS MATERIALIZED (
      SELECT em.id,em.source_account_id,em.source_provider::text AS provider,
        ${effectiveAt} AS effective_at,(${requestFilters}) AS examined
      FROM public.email_message em
      WHERE em.tenant_id=${input.tenantId}::uuid AND ${scope.mailbox}
        AND ${scope.correspondence} AND ${scope.allowed}
    ), readable_folders AS MATERIALIZED (
      SELECT folder.id,folder.source_account_id,
        COALESCE(NULLIF(folder.attributes->>'path',''),folder.name) AS name,
        folder.attributes->>'role' AS role,
        folder.attributes->'totalItemCount' AS cached_server_count,
        folder.ingested_at AS server_count_observed_at
      FROM public.external_container folder
      WHERE folder.tenant_id=${input.tenantId}::uuid
        AND folder.product='mail' AND folder.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM readable_accounts readable_folder_account
          WHERE readable_folder_account.id=folder.source_account_id
            AND readable_folder_account.tenant_id=folder.tenant_id
            AND readable_folder_account.user_id=folder.user_id)
    ), mapped_messages AS MATERIALIZED (
      SELECT em.id,em.source_account_id,em.provider,em.effective_at,em.examined,member.folder_id FROM imported_messages em
      -- The authorized population is severely underestimated by PostgreSQL. Keep each
      -- known message id as the outer point lookup instead of rescanning it per folder.
      LEFT JOIN LATERAL (
        SELECT member.external_container_id AS folder_id FROM public.email_message_container member
        WHERE member.email_message_id=em.id AND EXISTS (SELECT 1 FROM readable_folders folder
          WHERE folder.id=member.external_container_id AND folder.source_account_id=em.source_account_id)
        OFFSET 0
      ) member ON TRUE
      -- Only these accounts can produce a window. Keep *every* imported message
      -- in those accounts, including messages outside the requested time range.
      WHERE em.source_account_id=ANY(ARRAY(
        SELECT DISTINCT source_account_id FROM imported_messages WHERE examined
      ))
    ), windows AS (
      SELECT em.source_account_id,em.provider,
        min(em.effective_at) FILTER (WHERE em.examined) AS "from",
        max(em.effective_at) FILTER (WHERE em.examined) AS "to",
        count(DISTINCT em.id) FILTER (WHERE em.examined)::int AS count,
        count(DISTINCT em.id) FILTER (WHERE em.examined AND em.folder_id IS NULL)::int AS unmapped_count
      FROM mapped_messages em
      GROUP BY em.source_account_id,em.provider HAVING count(DISTINCT em.id) FILTER (WHERE em.examined)>0
    ), folder_counts AS MATERIALIZED (
      SELECT em.folder_id,em.source_account_id,count(DISTINCT em.id)::int AS imported_count,
        count(DISTINCT em.id) FILTER (WHERE em.examined)::int AS examined_count,
        min(em.effective_at) FILTER (WHERE em.examined) AS "from",
        max(em.effective_at) FILTER (WHERE em.examined) AS "to"
      FROM mapped_messages em WHERE em.folder_id IS NOT NULL GROUP BY em.folder_id,em.source_account_id
    ), folder_coverage AS (
      SELECT folder.id,folder.source_account_id,folder.name,
        CASE WHEN folder.role='drafts' THEN NULL ELSE COALESCE(counts.imported_count,0) END AS imported_count,
        COALESCE(counts.examined_count,0) AS examined_count,
        folder.cached_server_count,folder.server_count_observed_at,counts."from",counts."to"
      FROM readable_folders folder LEFT JOIN folder_counts counts
        ON counts.folder_id=folder.id AND counts.source_account_id=folder.source_account_id
    )
    SELECT windows.*,COALESCE((SELECT jsonb_agg(to_jsonb(folder)-'id'-'source_account_id' ORDER BY folder.name,folder.id)
      FROM folder_coverage folder WHERE folder.source_account_id=windows.source_account_id),'[]'::jsonb) AS folders
    FROM windows ORDER BY windows.source_account_id
  `
}
