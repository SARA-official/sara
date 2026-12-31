import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

export type DraftProvenance = import('@sara/contracts').OutboundDraftProvenance
export function snapshotAuthor(snapshot: Record<string, any> | null | undefined): DraftProvenance['author'] {
  if (!snapshot) return 'unknown'
  return snapshot.sara_operation?.schema === 'sara.draft-operation.v1' ||
    snapshot.sara_created_by?.schema === 'sara.draft-operation.v1' ||
    snapshot.composer_revision?.schema === 'sara.mail-compose-revision.v1' ? 'sara' : 'user'
}
export function snapshotReason(snapshot: Record<string, any> | null | undefined): string | null {
  return typeof snapshot?.composer_revision?.reason === 'string' ? snapshot.composer_revision.reason
    : typeof snapshot?.revision_reason === 'string' ? snapshot.revision_reason : null
}

/** Latest text author and original creator are distinct; receipts are the durable authority. */
export async function readDraftProvenance(
  db: Kysely<Database>, actor: { tenantId: string; userId: string }, ids: string[]
): Promise<Map<string, DraftProvenance>> {
  if (!ids.length) return new Map()
  const { rows } = await sql<{ id: string; version: number; snapshot: Record<string, any> | null;
    creator: Record<string, any> | null; authored_version: number | null; authored_at: Date | null }>`
    SELECT draft.id, draft.version, latest.result_snapshot AS snapshot,
      creator.result_snapshot AS creator, latest.result_version AS authored_version,
      latest.created_at AS authored_at
    FROM public.outbound_draft draft
    LEFT JOIN LATERAL (
      SELECT result_snapshot,result_version,created_at FROM public.outbound_draft_request receipt
      WHERE receipt.tenant_id=draft.tenant_id AND receipt.user_id=draft.user_id
        AND receipt.draft_id=draft.id AND receipt.operation IN ('create','patch')
      ORDER BY result_version DESC,created_at DESC,request_id DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT result_snapshot FROM public.outbound_draft_request receipt
      WHERE receipt.tenant_id=draft.tenant_id AND receipt.user_id=draft.user_id
        AND receipt.draft_id=draft.id AND receipt.operation='create'
      ORDER BY result_version,created_at,request_id LIMIT 1
    ) creator ON true
    WHERE draft.tenant_id=${actor.tenantId}::uuid AND draft.user_id=${actor.userId}::uuid
      AND draft.id=ANY(${ids}::uuid[])
  `.execute(db)
  return new Map(rows.map(row => [row.id, { author: snapshotAuthor(row.snapshot),
    created_by: snapshotAuthor(row.creator), reason: snapshotReason(row.snapshot),
    version: row.version, authored_version: row.authored_version,
    authored_at: row.authored_at ? new Date(row.authored_at).toISOString() : null }]))
}
