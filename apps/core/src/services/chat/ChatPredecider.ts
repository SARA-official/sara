import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ChatTurnUnderstandingInput } from './chatSemanticMessages'

export async function readAuthorizedConversation(
  db: Kysely<Database>, input: ChatTurnUnderstandingInput, before: Date, currentMessageId: string
) {
  const [thread, membership] = await Promise.all([
    db.selectFrom('chat_threads').select(['owner_user_id', 'visibility', 'is_archived'])
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.threadId).executeTakeFirst(),
    db.selectFrom('user_roles').select('role').where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId).executeTakeFirst(),
  ])
  if (!thread || thread.is_archived || !membership || !['admin', 'user'].includes(membership.role) ||
      (thread.visibility === 'private' && thread.owner_user_id !== input.userId)) return null

  const prior = await db.selectFrom('chat_messages as message')
    .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
    .leftJoin('object_ref as ref', join => join.onRef('ref.object_id', '=', 'message.id')
      .on('ref.object_type', '=', 'chat_message').onRef('ref.tenant_id', '=', 'thread.tenant_id'))
    .select(['message.id', 'message.role', 'message.ai_context_enabled', 'message.superseded_by_message_id',
      'ref.object_id as ref_object_id', 'ref.no_ai_usage', 'ref.deleted_at', 'ref.source_kind', 'ref.source_provider', 'ref.visibility_scope', 'ref.privacy_flags',
      'thread.visibility as thread_visibility', 'thread.owner_user_id as thread_owner_user_id'])
    .where('thread.tenant_id', '=', input.tenantId).where('message.thread_id', '=', input.threadId)
    .where('message.role', 'in', ['user', 'assistant']).where('message.id', '!=', currentMessageId)
    // Internal understanding snapshots are deliberately not model conversation context.
    .where(sql<boolean>`(message.role <> 'assistant' OR message.semantic_type IS DISTINCT FROM 'understanding')`)
    .where(sql<boolean>`message.deleted_at IS NULL`)
    .where('message.superseded_by_message_id', 'is', null)
    .where((eb) => eb.or([
      eb('message.created_at', '<', before),
      eb.and([eb('message.created_at', '=', before), eb('message.id', '<', currentMessageId)]),
    ])).orderBy('message.created_at', 'asc').orderBy('message.id', 'asc').execute()
  const denied = prior.some(message => {
    const expectedSourceKind = message.role === 'user' ? 'user_created' : 'agent_created'
    const privacy = message.privacy_flags as Record<string, unknown> | null
    return message.ai_context_enabled !== true || message.no_ai_usage === true || message.deleted_at != null ||
      (message.source_kind !== null && message.source_kind !== undefined && message.source_kind !== expectedSourceKind) ||
      (message.source_provider !== null && message.source_provider !== undefined && message.source_provider !== 'sara-chat') ||
      (message.thread_visibility === 'private' && message.thread_owner_user_id !== input.userId) ||
      (privacy?.ai_context_enabled !== undefined && privacy.ai_context_enabled !== true) ||
      (privacy?.chat_visibility !== undefined && privacy.chat_visibility !== message.thread_visibility) ||
      (message.thread_visibility === 'private' && message.ref_object_id && message.visibility_scope !== 'scope')
  })
  if (denied) return null
  if (!prior.length) return { messages: [], ids: [] as string[] }

  // Reapply reference policy in SQL before selecting any historical content, so a concurrent
  // no-AI/deletion change cannot expose a body between the metadata and content reads.
  const visible = await db.selectFrom('chat_messages as message')
    .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
    .select(['message.id', 'message.role', 'message.content'])
    .where('thread.tenant_id', '=', input.tenantId).where('message.thread_id', '=', input.threadId)
    .where('message.role', 'in', ['user', 'assistant']).where('message.id', '!=', currentMessageId)
    // Internal understanding snapshots are deliberately not model conversation context.
    .where(sql<boolean>`(message.role <> 'assistant' OR message.semantic_type IS DISTINCT FROM 'understanding')`)
    .where(sql<boolean>`message.deleted_at IS NULL`)
    .where('message.ai_context_enabled', '=', true).where('message.superseded_by_message_id', 'is', null)
    .where((eb) => eb.or([
      eb('message.created_at', '<', before),
      eb.and([eb('message.created_at', '=', before), eb('message.id', '<', currentMessageId)]),
    ]))
    .where((eb) => eb.or([
      eb('thread.visibility', '!=', 'private'), eb('thread.owner_user_id', '=', input.userId),
    ]))
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM public.object_ref AS ref
      WHERE ref.tenant_id = ${input.tenantId} AND ref.object_type = 'chat_message'
        AND ref.object_id = message.id
        AND (
          ref.no_ai_usage OR ref.deleted_at IS NOT NULL
          OR (ref.source_kind IS NOT NULL AND ref.source_kind <> CASE WHEN message.role = 'user' THEN 'user_created' ELSE 'agent_created' END)
          OR (ref.source_provider IS NOT NULL AND ref.source_provider <> 'sara-chat')
          OR (ref.privacy_flags->>'ai_context_enabled' IS NOT NULL AND ref.privacy_flags->>'ai_context_enabled' <> 'true')
          OR (ref.privacy_flags->>'chat_visibility' IS NOT NULL AND ref.privacy_flags->>'chat_visibility' <> thread.visibility)
          OR (thread.visibility = 'private' AND ref.visibility_scope IS NOT NULL AND ref.visibility_scope <> 'scope')
        )
    )`)
    .orderBy('message.created_at', 'asc').orderBy('message.id', 'asc').execute()
  if (visible.length !== prior.length || visible.some((message, index) => message.id !== prior[index]?.id)) return null
  return { messages: visible.map(({ role, content }) => ({ role, content })), ids: prior.map(message => message.id) }
}
