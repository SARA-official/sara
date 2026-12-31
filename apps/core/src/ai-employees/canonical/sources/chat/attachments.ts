// Reopen typed and historical attachment identities under current actor and mailbox grants.
// Text stays accessible through the version-bound document reader. Never trust a saved excerpt.
import type { Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { readableAssets } from '../../../../db/operations/chatFileRights'
import type { ReadSummaryScope } from '../../runtime/readWorkingSummary'

type Link = { id: string; version: string | null }

export async function chatAttachments(db: Kysely<Database>, scope: ReadSummaryScope, messageId: string, snippets?: unknown) {
  const { tenantId, threadId, userId } = scope
  const links: Link[] = []
  const rows = await db.selectFrom('chat_message_attachments as a')
    .innerJoin('chat_messages as m', 'm.id', 'a.message_id')
    .innerJoin('chat_threads as t', 't.id', 'm.thread_id')
    .where('a.tenant_id', '=', tenantId).where('a.type', '=', 'asset')
    .where('m.id', '=', messageId).where('m.thread_id', '=', threadId)
    .where('t.tenant_id', '=', tenantId).where('t.owner_user_id', '=', userId)
    .where('m.deleted_at', 'is', null).where('m.ai_context_enabled', '=', true)
    .where('m.superseded_by_message_id', 'is', null)
    .select(['a.ref_id as id', 'a.asset_version_id as version']).orderBy('a.display_order').execute()
  for (const row of rows) if (row.id) links.push(row)
  for (const snippet of Array.isArray(snippets) ? snippets : []) {
    if (snippet?.type !== 'chat_uploads' && snippet?.source !== 'chat_input_uploads') continue
    for (const file of Array.isArray(snippet.uploaded_assets) ? snippet.uploaded_assets : []) {
      if (typeof file?.asset_id === 'string') links.push({ id: file.asset_id, version: file.asset_version_id ?? null })
    }
  }
  if (!links.length) return []
  const assets = await readableAssets(db, scope, links.map(link => link.id))
  const seen = new Set<string>()
  return links.flatMap(link => {
    const file = assets.find(row => row.id === link.id && (link.version === null ? row.current : row.version === link.version))
    const identity = file?.version ?? link.version ?? link.id
    if (seen.has(identity)) return []
    seen.add(identity)
    return [{ attached_message_id: messageId, ...(file ? {
      asset_id: file.id, asset_version_id: file.version, mime: file.mime, filename: file.original_filename,
      readiness: file.status, content: 'unread', read: 'document_text_read',
    } : { readiness: 'unavailable' }) }]
  })
}
