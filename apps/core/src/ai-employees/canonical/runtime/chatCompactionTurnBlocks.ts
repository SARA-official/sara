import { createHash } from 'node:crypto'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { AtomicUnitChatCompactionMessageInput } from '../../../services/atomic-units/AtomicUnitChatCompactionHost'

type TurnMetadata = Partial<Omit<AtomicUnitChatCompactionMessageInput, 'message'>>
const ref = (value: unknown, prefix: string): string | null => typeof value === 'string' &&
  value.startsWith(prefix) && value.length > prefix.length ? value : null
const identityRef = (identity: string) => `source_identity_sha256:${createHash('sha256').update(identity).digest('hex')}`

/** Protocol/source metadata owns turn boundaries; prose and tool-result role never select a turn. */
export function buildChatCompactionTurnBlocks(messages: readonly ChatMessage[], metadata: WeakMap<ChatMessage, TurnMetadata>) {
  const messageTurns = new Map<ChatMessage, string>()
  const identityHashToTurn = new Map<string, string>()
  const runToTurn = new Map<string, string>()
  const ambiguousRuns = new Set<string>(), ambiguousIdentities = new Set<string>()
  for (const message of messages) {
    const source = metadata.get(message)
    const run = ref(source?.source_run_ref, 'agent_session_run:'), turn = ref(source?.source_turn_ref, 'chat_turn:')
    if (!run || !turn || ambiguousRuns.has(run)) continue
    if (runToTurn.has(run) && runToTurn.get(run) !== turn) {
      runToTurn.delete(run); ambiguousRuns.add(run)
    } else runToTurn.set(run, turn)
  }
  let boundary: string | null = null
  for (const message of messages) {
    const source = metadata.get(message), identity = source?.source_identity
    const run = ref(source?.source_run_ref, 'agent_session_run:')
    const explicitTurn = ref(source?.source_turn_ref, 'chat_turn:')
    if (run && !ambiguousRuns.has(run) && !runToTurn.has(run)) runToTurn.set(run, run)
    const protocolBoundary = typeof identity === 'string' && (
      (source?.provenance === 'user_authored' && message.role === 'user') ||
      (source?.provenance === 'runtime_instruction' && (identity.startsWith('session_wake_cause:') ||
        message.role === 'system' && source.source_origin === 'persisted_chat_message')))
    if (protocolBoundary) boundary = explicitTurn || (run && !ambiguousRuns.has(run) ? runToTurn.get(run) ?? run : null) || identity!
    const turn = explicitTurn || (run ? ambiguousRuns.has(run) ? null : runToTurn.get(run) ?? run :
      source?.provenance === 'runtime_summary' ? null : boundary)
    if (!turn) continue
    messageTurns.set(message, turn)
    if (typeof identity === 'string' && identity) {
      const hash = identityRef(identity)
      if (ambiguousIdentities.has(hash)) continue
      if (identityHashToTurn.has(hash) && identityHashToTurn.get(hash) !== turn) {
        identityHashToTurn.delete(hash); ambiguousIdentities.add(hash)
      } else identityHashToTurn.set(hash, turn)
    }
  }
  return { messageTurns, identityHashToTurn, runToTurn }
}

/** A user-turn floor counts only genuine persisted human sources. Runtime runs, tool-result
 * user roles and system wakes are not user turns; equal source identities count once. */
export function recentChatUserTurnMessages(messages: readonly ChatMessage[], metadata: WeakMap<ChatMessage, TurnMetadata>): Set<ChatMessage> {
  const genuine = (message: ChatMessage): string | null => {
    const source = metadata.get(message)
    return message.role === 'user' && source?.provenance === 'user_authored' && source.source_origin === 'persisted_chat_message'
      ? ref(source.source_identity, 'chat_message:') : null
  }
  const wake = (message: ChatMessage): boolean => {
    const source = metadata.get(message)
    return source?.provenance === 'runtime_instruction' && Boolean(ref(source.source_identity, 'session_wake_cause:') ||
      message.role === 'system' && source.source_origin === 'persisted_chat_message' && ref(source.source_identity, 'chat_message:'))
  }
  const blocks = buildChatCompactionTurnBlocks(messages, metadata)
  const identities = new Map<string, ChatMessage[]>()
  const runUsers = new Map<string, Set<string>>(), wakeRuns = new Set<string>()
  for (const message of messages) {
    const run = ref(metadata.get(message)?.source_run_ref, 'agent_session_run:')
    if (run && wake(message)) wakeRuns.add(run)
    const identity = genuine(message)
    if (!identity) continue
    identities.set(identity, [...(identities.get(identity) ?? []), message])
    if (run) {
      const users = runUsers.get(run) ?? new Set<string>()
      users.add(identity); runUsers.set(run, users)
    }
  }
  const sourceKeys = new Map<string, string>()
  for (const [identity, copies] of identities) {
    const explicit = new Set(copies.flatMap(message => {
      const turn = ref(metadata.get(message)?.source_turn_ref, 'chat_turn:')
      return turn ? [turn] : []
    }))
    const mapped = new Set(copies.flatMap(message => {
      const run = ref(metadata.get(message)?.source_run_ref, 'agent_session_run:')
      const turn = run && runUsers.get(run)?.size === 1 && !wakeRuns.has(run) ? ref(blocks.runToTurn.get(run), 'chat_turn:') : null
      return turn ? [turn] : []
    }))
    sourceKeys.set(identity, explicit.size === 1 ? [...explicit][0]! : explicit.size === 0 && mapped.size === 1 ? [...mapped][0]! : identity)
  }
  const ordered = [...new Set([...identities.keys()].map(identity => sourceKeys.get(identity)!))]
  const recent = new Set(ordered.slice(-12)), protectedMessages = new Set<ChatMessage>()
  let boundary: string | null = null
  for (const message of messages) {
    const source = metadata.get(message), identity = genuine(message)
    if (identity) {
      boundary = sourceKeys.get(identity)!
      if (recent.has(boundary)) protectedMessages.add(message)
      continue
    }
    if (wake(message)) { boundary = null; continue }
    if (source?.provenance === 'runtime_summary') continue
    const explicit = ref(source?.source_turn_ref, 'chat_turn:')
    const run = ref(source?.source_run_ref, 'agent_session_run:')
    const mapped = run && !wakeRuns.has(run) && (runUsers.get(run)?.size ?? 0) <= 1 ? ref(blocks.runToTurn.get(run), 'chat_turn:') : null
    const runIdentity = run && runUsers.get(run)?.size === 1 && !wakeRuns.has(run) ? [...runUsers.get(run)!][0]! : null
    const key = explicit || mapped || (runIdentity ? sourceKeys.get(runIdentity) : null) || boundary
    if (key && recent.has(key)) protectedMessages.add(message)
  }
  return protectedMessages
}

export { aggregateDeliveryItemsByTurn, type ChatCompactionTurnDeliveryGroup } from '../../../services/atomic-units/AtomicUnitCompactionTurnBlocks'
