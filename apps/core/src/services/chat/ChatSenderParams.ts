import type { ApiErrorParam } from '@sara/contracts'
import type { ChatSenderClass } from './ChatMessageSender'

/** Attach server-owned provenance to the existing JSON message metadata. */
export function withChatSender(params: Record<string, ApiErrorParam> | undefined, sender: { class: ChatSenderClass; role?: string }): Record<string, ApiErrorParam> {
  return { ...params, sender } as unknown as Record<string, ApiErrorParam>
}
