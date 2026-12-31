// Confirm that a replay already authorized by the chat adapter belongs to the validated pair.
// This check never reads a transcript, authorizes replay, or repairs a missing source.
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import type { readChatContinuity } from '../../../db/operations/chatContinuity'

type Exchange = Awaited<ReturnType<typeof readChatContinuity>>

export function checkPrecedingCheckpoint(
  source: ChatSourceKey, exchange: Exchange, checkpoint?: Readonly<Record<string, unknown>> | null,
) {
  if (!checkpoint) return
  if (exchange?.status !== 'available' || !exchange.request || !exchange.answer ||
      checkpoint.schema !== 'sara.chat-sent-transcript.v1' ||
      checkpoint.actor_user_id !== source.actorId || checkpoint.thread_id !== source.threadId ||
      checkpoint.source_message_id !== exchange.request.id || checkpoint.source_message_id === source.messageId ||
      !Array.isArray(checkpoint.messages) || !checkpoint.messages.length ||
      !Array.isArray(checkpoint.message_metadata) || checkpoint.message_metadata.length !== checkpoint.messages.length) {
    throw new Error('CHAT_START_CHECKPOINT_MISMATCH')
  }
}
