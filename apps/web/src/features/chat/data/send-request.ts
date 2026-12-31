/**
 * One turn, as the streaming transport wants it.
 *
 * Pure: it builds the request and nothing else, so the shape the backend receives can be proven
 * without a network, a session or a screen. The stream request is the transport's own
 * `StreamChatOptions` minus its callbacks — the session owns those.
 *
 * Two decisions are worth naming:
 *
 * - **The turn is keyed to the persisted user message.** `message_id` is the row the backend just
 *   wrote, which is also what the resume header re-attaches to. A turn without it would start a
 *   second run on retry instead of rejoining the first.
 * - **Only messages with text travel.** A semantic row addressed by `message_key` has no body of
 *   its own — its sentence is assembled in the reader's language at render time — so sending it
 *   would put one locale's chrome into the model's history. It is left out rather than flattened.
 */

import type { AuthSessionGetter } from '@/lib/auth-utils'

import type { ChatMessageRole, ChatMessageView } from '../model/read-model'
import type { ComposerEnginePresetKey } from '../panes/composer/contract'
import type { ChatStreamRequest } from './stream-session'

/** Reported to the backend as the surface the turn came from. */
export const CHAT_CLIENT_ROUTE = '/chat'

export interface StreamHistoryEntry {
  role: Extract<ChatMessageRole, 'user' | 'assistant'>
  content: string
}

/** The conversation so far plus the turn being sent, as role/content pairs. */
export function toStreamHistory(
  history: readonly ChatMessageView[],
  text: string
): StreamHistoryEntry[] {
  const previous = history.flatMap((message) => {
    // Public ingress accepts conversational roles only. Core owns persisted SYSTEM context.
    if (message.role !== 'user' && message.role !== 'assistant') return []
    const content = message.content?.trim() ? message.content : null
    return content ? [{ role: message.role, content }] : []
  })

  return [...previous, { role: 'user', content: text }]
}

export interface StreamRequestInput {
  threadId: string
  /** The persisted user message this turn answers. */
  messageId?: string
  /** Same Idempotency-Key as the concurrently submitted message. */
  messageRequestKey?: string
  history: readonly ChatMessageView[]
  text: string
  /** Request-scoped only. It never changes the workspace default. */
  enginePresetKey: ComposerEnginePresetKey | null
  /**
   * Passed straight through, uninvoked, to the stream request. This function stays pure -- it does
   * not call the getter or touch a session itself, it only carries the reference the caller already
   * holds so the stream's own auth-header fetch can reuse it. See `createSessionMemo`.
   */
  sessionGetter?: AuthSessionGetter
}

export function toStreamRequest(input: StreamRequestInput): ChatStreamRequest {
  return {
    threadId: input.threadId,
    ...(input.messageId ? { message_id: input.messageId } : {}),
    ...(input.messageRequestKey ? { message_request_key: input.messageRequestKey } : {}),
    messages: toStreamHistory(input.history, input.text),
    /* `/chat` carries no entity context of its own; the thread is the context. */
    context_type: 'none',
    context_id: null,
    client_route: CHAT_CLIENT_ROUTE,
    sessionGetter: input.sessionGetter,
    /* Omitted rather than sent as null: the transport defaults the mode, and a preset the workspace
       has not configured is not a preset this screen may invent. */
    ...(input.enginePresetKey ? { engine_preset: input.enginePresetKey } : {}),
  }
}
