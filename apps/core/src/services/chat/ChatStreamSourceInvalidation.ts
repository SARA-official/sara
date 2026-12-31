import { subscribeChatStreamSourceChanges } from '../../ai-runtime/RuntimeConfigurationRevision'

export interface ChatStreamSourceWatchInput {
  tenantId: string
  userId: string
  threadId: string
  turnId: string
  sessionId: string
  userMessageId: string
  before: Date
  priorMessageIds: readonly string[]
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const identity = (value: unknown): value is string => typeof value === 'string' && uuid.test(value)

/** Notifications can only revoke this attempt. The two SQL boundaries still provide authority. */
export function watchChatStreamSourceInvalidation(input: ChatStreamSourceWatchInput): {
  readyAtRegistration: boolean
  assertUnchanged(): void
  close(): void
} {
  let invalid = false
  const messages = new Set([input.userMessageId, ...input.priorMessageIds].map(id => id.toLowerCase()))
  const currentMessage = input.userMessageId.toLowerCase()
  const thread = input.threadId.toLowerCase()
  const turn = input.turnId.toLowerCase()
  const session = input.sessionId.toLowerCase()
  const tenant = input.tenantId.toLowerCase()
  const actor = input.userId.toLowerCase()
  const before = input.before.getTime()
  const dedupeKey = `chat:user_message:${input.threadId}:${input.userMessageId}`
  const subscription = subscribeChatStreamSourceChanges(payload => {
    if (payload === null) { invalid = true; return }
    try {
      const hint: unknown = JSON.parse(payload)
      if (!hint || typeof hint !== 'object' || Array.isArray(hint)) throw new Error('invalid hint')
      const event = hint as Record<string, unknown>
      if (event.v !== 1 || !(event.tenant_id === null || identity(event.tenant_id))) throw new Error('invalid scope')
      if (typeof event.tenant_id === 'string' && event.tenant_id.toLowerCase() !== tenant) return
      const same = (key: string, expected: string) => {
        if (!identity(event[key])) throw new Error('invalid identity')
        return (event[key] as string).toLowerCase() === expected
      }
      switch (event.kind) {
        case 'thread': invalid ||= same('thread_id', thread); break
        case 'turn': invalid ||= same('turn_id', turn); break
        case 'session': invalid ||= same('session_id', session); break
        case 'member': invalid ||= same('user_id', actor); break
        case 'receipt':
          if (typeof event.dedupe_key !== 'string') throw new Error('invalid receipt')
          invalid ||= same('session_id', session) && event.dedupe_key === dedupeKey
          break
        case 'object_ref': {
          if (!identity(event.object_id)) throw new Error('invalid object')
          const id = event.object_id.toLowerCase()
          if (event.object_type === 'chat_thread') invalid ||= id === thread
          else if (event.object_type === 'chat_turn') invalid ||= id === turn
          else if (event.object_type === 'chat_message') invalid ||= messages.has(id)
          else throw new Error('invalid object type')
          break
        }
        case 'message': {
          if (!identity(event.message_id) || !identity(event.thread_id) ||
              (typeof event.context_only !== 'boolean' || typeof event.historical_candidate !== 'boolean')) throw new Error('invalid message')
          if (event.thread_id.toLowerCase() !== thread) break
          const id = event.message_id.toLowerCase()
          if (event.context_only) { invalid ||= id === currentMessage; break }
          if (messages.has(id)) { invalid = true; break }
          // Deleting/editing a previously superseded row cannot change this history.
          // Its unsuperseded NEW identity emits a separate candidate hint if it re-enters.
          if (!event.historical_candidate) break
          if (typeof event.created_at !== 'string' || !['user', 'assistant', 'system'].includes(String(event.role))) {
            throw new Error('invalid message ordering')
          }
          const createdAt = new Date(event.created_at).getTime()
          if (!Number.isFinite(createdAt)) throw new Error('invalid message timestamp')
          // A newly inserted historical row may join the original snapshot. Future progress,
          // queued user messages and the eventual answer are outside this request's cutoff.
          invalid ||= event.role !== 'system' && (createdAt < before || createdAt === before && id < currentMessage)
          break
        }
        default: throw new Error('invalid kind')
      }
    } catch { invalid = true }
  })
  return {
    readyAtRegistration: subscription.readyAtRegistration,
    assertUnchanged() { if (invalid) throw new Error('CHAT_LEAN_SOURCE_CHANGED') },
    close: subscription.close,
  }
}
