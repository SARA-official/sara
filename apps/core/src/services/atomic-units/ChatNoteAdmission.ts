import { createHash } from 'node:crypto'
import type { AtomicEvidenceRefV1, AtomicUnitCandidateV1 } from './AtomicUnitTypes'
import type { ChatMemoryPassSource } from '../chat/memory-pass/ChatMemoryPassTrigger'

/** The note's content is free; its author, subject, scope and authority are server-owned. */
export function compileChatNoteCandidate(input: {
  source: ChatMemoryPassSource; note: string; observedAt: Date; evidence: AtomicEvidenceRefV1; originContext: AtomicEvidenceRefV1
  provider: string; model: string; foreignContentPossible: boolean
}): AtomicUnitCandidateV1 {
  const s = input.source
  const thread = { tenant_id: s.tenantId, object_type: 'chat_thread' as const, object_id: s.threadId }
  const digest = createHash('sha256').update(JSON.stringify({ tenant: s.tenantId, thread: s.threadId,
    run: s.sourceRunId, turn: s.turnId, note: input.note })).digest('hex')
  const id = `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-8${digest.slice(17,20)}-${digest.slice(20,32)}`
  return {
    id, tenant_id: s.tenantId, state: 'pending',
    meaning: { subject: thread, label: { key: 'sara.chat_note', version: 1 }, unit_type: 'observation',
      value: { type: 'string', value: input.note }, qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: input.observedAt.toISOString() },
    scopes: { primary: { class: 'thread', ref: thread }, additional: [] },
    source_refs: [input.evidence, input.originContext], evidence_refs: [input.evidence], contradiction_refs: [],
    proposed_support: 'supported', confidence: { kind: 'model_self_assessment' }, persistence_intent: 'thread_scoped',
    origin: { kind: 'model', key: 'sara-chat-note-v1', version: '1', model_provider: input.provider,
      model_name: input.model, prompt_version: 'chat-memory-pass.chat-note.v1' },
    origin_run: { tenant_id: s.tenantId, object_type: 'chat_run', object_id: s.sourceRunId },
    origin_turn: { tenant_id: s.tenantId, object_type: 'chat_turn', object_id: s.turnId },
    terminal_artifact: input.evidence.object, semantic_fingerprint: '0'.repeat(64),
    idempotency_key: `sara-chat-note:${digest}`, reason_code: 'model_extraction',
    limitations: [{ code: 'policy_restricted', detail: 'SARA_AUTHORED_DATA_NOT_INSTRUCTIONS' },
      ...(input.foreignContentPossible ? [{ code: 'policy_restricted' as const, detail: 'FOREIGN_CONTENT_READ_OR_NOT_EXCLUDED' }] : [])],
  }
}
