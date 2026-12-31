import { createHash } from 'node:crypto'
import { getChatTurnSnapshotScope } from '../../../services/chat/ChatTurnSnapshot'
import { logKnowledgeDelivery } from '../../../observability/logolytics'
import { isDeepStrictEqual } from 'node:util'

type DeliveredChatMessage = {
  id: string
  content: string
  sources?: unknown
  message_params?: unknown
}

/**
 * Project only a duplicate call payload in a newly rebuilt Chat transcript, never the original
 * ledger or an already-sent tape. The caller must resolve the exact authorized result message
 * and include its full content/Details separately in this same history. Its complete saved
 * sources remain available through that message. This helper grants no source/thread authority.
 */
export function projectDeliveredChatCallPayload(
  payload: Record<string, unknown>,
  saved: DeliveredChatMessage | null
): Record<string, unknown> {
  if (!saved || !saved.id) return payload
  let projected = payload
  if (typeof payload.content === 'string' && payload.content === saved.content) {
    projected = { ...projected }
    delete projected.content
    projected.content_delivery = { message_id: saved.id, state: 'stored_with_visible_message' }
  }
  if (Array.isArray(payload.sources) && Array.isArray(saved.sources) &&
      isDeepStrictEqual(payload.sources, saved.sources)) {
    projected = { ...projected, sources: {
      source_count: saved.sources.length,
      delivered_message_id: saved.id,
      delivery: 'stored_with_message; complete sources remain available on that message',
    } }
  }
  const params = saved.message_params && typeof saved.message_params === 'object' &&
    !Array.isArray(saved.message_params) ? saved.message_params as Record<string, unknown> : null
  if (typeof payload.details === 'string' && typeof params?.details === 'string' &&
      payload.details === params.details) {
    projected = { ...projected }
    delete projected.details
    projected.details_delivery = { message_id: saved.id, state: 'stored_with_visible_message' }
  }
  return projected
}

/** Exact legacy internal receipt envelope only; this is not an intent/workflow classifier. */
export function isLegacyDeliveredChatMarker(content: string): boolean {
  return /^\[Already delivered in message [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}; the full (?:answer appears|Details appear) separately in this conversation\.\]$/.test(content.trim())
}

// Bind only the new carrier, never a checkpoint substituted for this read. No
// diagnostic fields are put into saved messages, prompt text or user metadata.
type SectionReceipt = (wire: string) => Record<string, unknown>
const memoryPackages = new WeakMap<object, { readId: string; carrierId: string; sections?: SectionReceipt }>()
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

export function bindChatMemoryPackage(readId: string, turnId: string, carrier: string, sections?: SectionReceipt) {
  const scope = getChatTurnSnapshotScope()
  if (scope?.turnId === turnId) memoryPackages.set(scope, { readId, carrierId: digest(carrier), sections })
}

export function recordChatMemoryPackageReceipt(carrier: string, rendered: string, runId: string) {
  const scope = getChatTurnSnapshotScope()
  if (!scope) return
  const binding = memoryPackages.get(scope)
  if (!binding || binding.carrierId !== digest(carrier)) return
  memoryPackages.delete(scope)
  logKnowledgeDelivery({ readId: binding.readId, recipientId: runId, attempt: 1, page: 1 },
    'modelPackage', 'ready', 'model_package_composed', undefined,
    { revisionId: binding.carrierId, textId: digest(rendered), chars: rendered.length,
      ...(binding.sections ? { question_sections: JSON.stringify(binding.sections(rendered)) } : {}) })
}
