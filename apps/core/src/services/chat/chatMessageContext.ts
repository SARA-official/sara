import { sql, type Kysely, type RawBuilder, type Updateable } from 'kysely'
import type { Database } from '../../config/database'
import { withheldChatSource } from '../../db/operations/chatSource'

/** The chat's own rule for a message SARA may read: not hidden from her, deleted or replaced, and neither the message nor
 * its chat closed to AI. The caller names the chat and its reader. */
export function readableByChat(reader: { tenantId: string; userId: string }, alias = 'chat_messages') {
  const column = (name: string) => sql.ref(`${alias}.${name}`)
  return sql<boolean>`(${column('ai_context_enabled')} AND ${column('deleted_at')} IS NULL AND ${column('superseded_by_message_id')} IS NULL
    AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = ${reader.tenantId}::uuid
      AND ${withheldChatSource(reader.userId)}
      AND ((withheld.object_type = 'chat_message' AND withheld.object_id = ${column('id')})
        OR (withheld.object_type = 'chat_thread' AND withheld.object_id = ${column('thread_id')}))))`
}

/** The messages of one chat that SARA may read now. */
export async function readChatMessageIds(db: Kysely<Database>, chat: { tenantId: string; userId: string; threadId: string }): Promise<ReadonlySet<string>> {
  const rows = await db.selectFrom('chat_messages').select('id').where('thread_id', '=', chat.threadId).where(readableByChat(chat)).execute()
  return new Set(rows.map(row => row.id))
}

/** Change the context flag and its object-ref projection after the caller has authorized and locked the message. */
export async function writeChatMessageContext(trx: Kysely<Database>, input: {
  tenantId: string
  userId: string
  threadId: string
  messageId: string
  enabled: boolean
  messageParams?: RawBuilder<Updateable<Database['chat_messages']>['message_params']>
}) {
  const after = await trx.updateTable('chat_messages')
    .set({
      ai_context_enabled: input.enabled,
      ai_context_toggled_at: new Date(),
      ai_context_toggled_by: input.userId,
      ...(input.messageParams ? { message_params: input.messageParams } : {}),
    })
    .where('id', '=', input.messageId)
    .where('thread_id', '=', input.threadId)
    .returningAll()
    .executeTakeFirstOrThrow()

  const flag = sql`to_jsonb(${after.ai_context_enabled}::boolean)`
  await trx.updateTable('object_ref')
    .set({ privacy_flags: sql`jsonb_set(privacy_flags, '{ai_context_enabled}', ${flag})` })
    .where('tenant_id', '=', input.tenantId)
    .where('object_type', '=', 'chat_message')
    .where('object_id', '=', input.messageId)
    .where(sql<boolean>`(privacy_flags->'ai_context_enabled') IS DISTINCT FROM ${flag}`)
    .execute()
  return after
}
