// The files of a chat: which ones hang on its messages. chatFileRights.ts decides which of them SARA may use,
// chatFileText.ts reads what is in them. A file that fails the gate is only counted, its name stays here.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readableAssets, type ChatFileScope } from './chatFileRights'
import { withheldChatSource } from './chatSource'

export type ChatFile = {
  messageId?: string
  assetId: string; versionId: string; name: string; mime: string; bytes: number | null; sentAt: string
  /** The version the file reader opens. Another one than `versionId` when the file was replaced since. */
  currentVersionId: string | null
  /** The file and the mails it came from. */
  refs: string[]
  /** It hangs on the message right before the current one. */
  justBefore?: boolean
}

/** The files of the current message and those of the earlier ones, newest first. Null when the chat has none. */
export async function readChatFiles(db: Kysely<Database>, scope: ChatFileScope, messageId: string) {
  const { rows: links } = await sql<{ messageId: string; id: string; version: string | null; now: boolean; justBefore: boolean; sentAt: Date }>`
    SELECT m.id AS "messageId", a.ref_id AS id, a.asset_version_id AS version, m.id = now.id AS now, m.created_at = before.at AS "justBefore", m.created_at AS "sentAt"
    FROM public.chat_messages now
    JOIN public.chat_threads t ON t.id = now.thread_id AND t.tenant_id = ${scope.tenantId}::uuid AND t.owner_user_id = ${scope.userId}::uuid
    CROSS JOIN LATERAL (SELECT max(p.created_at) AS at FROM public.chat_messages p WHERE p.thread_id = t.id AND p.role = 'user'
      AND p.created_at < now.created_at AND p.deleted_at IS NULL AND p.superseded_by_message_id IS NULL) before
    JOIN public.chat_messages m ON m.thread_id = t.id AND m.created_at <= now.created_at AND m.role = 'user'
      AND m.deleted_at IS NULL AND m.superseded_by_message_id IS NULL AND m.ai_context_enabled IS TRUE
    JOIN public.chat_message_attachments a ON a.message_id = m.id AND a.tenant_id = t.tenant_id AND a.type = 'asset'
    WHERE now.id = ${messageId}::uuid AND now.thread_id = ${scope.threadId}::uuid
      AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = t.tenant_id
        AND withheld.object_type = 'chat_message' AND withheld.object_id = m.id AND ${withheldChatSource(scope.userId)})
    ORDER BY m.id = now.id DESC, m.created_at DESC, a.display_order, a.id
  `.execute(db)
  if (!links.length) return null
  const assets = await readableAssets(db, scope, links.map(link => link.id))
  const seen = new Set<string>()
  const current: ChatFile[] = [], earlier: ChatFile[] = [], withheld = { current: 0, earlier: 0 }
  // The current message comes first, so a file that is attached again is not listed twice.
  for (const { messageId, id, version, now, justBefore, sentAt } of links) {
    if (seen.has(version ?? id)) continue
    seen.add(version ?? id)
    const versions = assets.filter(row => row.id === id), latest = versions.find(row => row.current)
    const file = version ? versions.find(row => row.version === version) : latest
    if (!file) { withheld[now ? 'current' : 'earlier']++; continue }
    (now ? current : earlier).push({ messageId, assetId: id, versionId: file.version, currentVersionId: latest?.version ?? null, name: file.original_filename,
      mime: file.mime, bytes: file.size_bytes === null ? null : Number(file.size_bytes), sentAt: sentAt.toISOString(), refs: file.refs,
      ...(justBefore && { justBefore }) })
  }
  return { current, earlier, withheld }
}
export type ChatFiles = NonNullable<Awaited<ReturnType<typeof readChatFiles>>>
