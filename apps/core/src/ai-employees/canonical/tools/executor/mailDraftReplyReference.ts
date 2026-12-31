import { resolveRecordChangeReference } from './recordChangeReferences'
import type { CanonicalAgentExecutorInput } from './shared'

/** Restore observed reply selectors before UUID validation; fresh source ACL checks still follow. */
export function normalizeMailDraftReplyReference(input: CanonicalAgentExecutorInput): unknown {
  if (input.toolName !== 'email_draft_create' || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) return input.payload
  const payload = input.payload as Record<string, unknown>
  const selector = payload.reply_message_id
  if (typeof selector !== 'string') return input.payload
  const typed = /^email_message:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(selector)
  if (typed) return { ...payload, reply_message_id: typed[1] }
  if (!/^record_[a-z_]+_[1-9][0-9]*$/.test(selector)) return input.payload
  const binding = resolveRecordChangeReference(input, selector, 'email_message')
  if (!binding?.read) throw new Error('The reply source handle is unavailable, foreign or stale. Re-read the original mail; no draft was saved.')
  return { ...payload, reply_message_id: binding.id }
}
