import {sql, type Kysely} from 'kysely'
import {ordinaryChatThreadVisibility, uncategorizedChatThread} from '../ProactivePrivacy'
import type {Database} from '../../config/database'
import type {BriefingStarter, LagebildScope} from './types'

/** One actor/AI-context predicate for background selection and current cache disclosure.
 * Aliases message/thread refer to their real source tables; no content is loaded on read. */
export function starterQuestionPredicate(scope:LagebildScope) {
  return sql<boolean>`thread.tenant_id=${scope.tenantId}::uuid AND thread.owner_user_id=${scope.userId}::uuid
    AND ${ordinaryChatThreadVisibility('thread')}
    AND ${uncategorizedChatThread('thread')}
    AND NOT thread.is_archived AND message.role='user' AND message.ai_context_enabled
    AND message.superseded_by_message_id IS NULL
    AND EXISTS(SELECT 1 FROM public.chat_turn turn WHERE turn.tenant_id=thread.tenant_id
      AND turn.user_message_id=message.id AND turn.requested_by_user_id=${scope.userId}::uuid)
    AND NOT EXISTS(SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id=thread.tenant_id
      AND ((ref.object_type='chat_thread' AND ref.object_id=thread.id AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))
        OR (ref.object_type='chat_message' AND ref.object_id=message.id AND (
          ref.no_ai_usage OR ref.deleted_at IS NOT NULL
          OR ref.source_kind IS NOT NULL AND ref.source_kind<>'user_created'
          OR ref.source_provider IS NOT NULL AND ref.source_provider<>'sara-chat'
          OR ref.privacy_flags->>'ai_context_enabled' IS NOT NULL AND ref.privacy_flags->>'ai_context_enabled'<>'true'
          OR ref.privacy_flags->>'chat_visibility' IS NOT NULL AND ref.privacy_flags->>'chat_visibility'<>thread.visibility
          OR thread.visibility='private' AND ref.visibility_scope IS NOT NULL AND ref.visibility_scope<>'scope'))))`
}

export async function visibleStarterSources(db:Kysely<Database>,scope:LagebildScope,starters:BriefingStarter[]) {
  const ids=[...new Set(starters.flatMap(starter=>{
    const match=/^chat_message:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(starter.source_ref ?? '')
    return match ? [match[1]] : []
  }))]
  if (!ids.length) return starters.filter(starter=>!starter.source_ref?.startsWith('chat_message:'))
  try {
    const allowed=await db.selectFrom('chat_messages as message').innerJoin('chat_threads as thread','thread.id','message.thread_id')
      .select('message.id').where('message.id','in',ids).where(starterQuestionPredicate(scope)).execute()
    const refs=new Set(allowed.map(row=>`chat_message:${row.id}`))
    return starters.filter(starter=>!starter.source_ref?.startsWith('chat_message:') || refs.has(starter.source_ref))
  } catch {
    // No current authority => no question disclosure. Other saved chips remain usable;
    // the caller marks the smaller result stale instead of claiming a complete ready result.
    return starters.filter(starter=>!starter.source_ref?.startsWith('chat_message:'))
  }
}
