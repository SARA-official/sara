// Admit a stored transcript only against the current actor, generation and retained source rows.
// The broker performs RLS-scoped reads before this validation. A hash is never a permission.
import type { Selectable } from 'kysely'
import type { Database } from '../../../../config/database'
import { chatMessageReplayFingerprint } from '../../runtime/loopToolSupport'

type TranscriptInput = {
  stored: Record<string, unknown>
  threadId: string
  actorUserId: string | null
  generation: number
  messages: Selectable<Database['chat_messages']>[]
  runIds: ReadonlySet<string>
  stepIds: ReadonlySet<string>
}

export function isAuthorizedChatSentTranscript(input: TranscriptInput): boolean {
  const { stored: record, threadId, actorUserId, generation } = input
  if (record.schema !== 'sara.chat-sent-transcript.v1' || record.thread_id !== threadId ||
      record.actor_user_id !== actorUserId || Number(record.compaction_generation) !== generation ||
      typeof record.system_prompt !== 'string' || typeof record.owner_prefix !== 'string' ||
      !Array.isArray(record.tools)) return false
  const { messages, message_metadata: origins, covered_messages: sources, run_ids: runs, covered_step_ids: steps } = record
  if (!Array.isArray(messages) || !Array.isArray(origins) || messages.length !== origins.length ||
      !Array.isArray(sources) || !sources.length || !Array.isArray(runs) || !runs.length ||
      !Array.isArray(steps) || steps.some(id => typeof id !== 'string' || !input.stepIds.has(id))) return false

  const active = new Map<string, string>()
  const blocked = new Set<string>()
  for (const row of input.messages) {
    if (row.thread_id !== threadId) continue
    if (row.ai_context_enabled === false || row.deleted_at || row.superseded_by_message_id) {
      if (row.role === 'assistant' && row.semantic_type !== 'understanding' && row.agent_session_run_id) {
        blocked.add(row.agent_session_run_id)
      }
    } else active.set(row.id, chatMessageReplayFingerprint(row))
  }
  if (runs.some(id => typeof id !== 'string' || !input.runIds.has(id) || blocked.has(id))) return false
  const covered = new Set<string>()
  for (const source of sources) {
    if (typeof source?.id !== 'string' || typeof source.fingerprint !== 'string' ||
        active.get(source.id) !== source.fingerprint) return false
    covered.add('chat_message:' + source.id)
  }
  const runRefs = new Set(runs.map(id => 'agent_session_run:' + id))
  return messages.every((entry, index) => {
    const origin = origins[index]
    if (!origin || typeof origin.provenance !== 'string' || typeof entry?.content !== 'string' ||
        !['user', 'assistant', 'system'].includes(entry.role) || 'imageInput' in entry) return false
    if (entry.image_ref && (entry.role !== 'user' || typeof entry.image_ref.asset_id !== 'string' ||
        typeof entry.image_ref.asset_version_id !== 'string')) return false
    if (origin.source_run_ref && !runRefs.has(origin.source_run_ref)) return false
    return origin.source_origin !== 'persisted_chat_message' || covered.has(origin.source_identity)
  })
}
