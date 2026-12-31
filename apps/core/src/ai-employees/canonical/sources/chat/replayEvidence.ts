// Re-authorize historical read and attachment carriers at the memory-pass boundary.
// Only verified step receipts and current authorized source snapshots can support replay.
import type { Kysely, Selectable } from 'kysely'
import type { Database } from '../../../../config/database'
import type { ChatMessage } from '../../../../ai-runtime/messages/chatTurnTypes'
import { agentSessionScope, getReplayPromptRun } from '../../../../db/repositories/agentSession'
import { loadSourceTurnOwnerPrompt } from '../../sharedVoice'
import { chatMessageReplayFingerprint } from '../../runtime/loopToolSupport'
import {
  readSummaryHash, prepareReadSummaryProof, readSummaryLeaves, snapshotReadSummarySourceBatch,
  validateReadSummaryProofs, type ReadSummaryScope, type ReadSummaryStoredStep, type ReadSummaryProof,
} from '../../runtime/readWorkingSummary'
import type { ChatPromptSourceBinding } from './compaction'

type Db = Kysely<Database>
type Message = Selectable<Database['chat_messages']>

export async function allowedReadCalls(db: Db, scope: ReadSummaryScope, messages: ChatMessage[],
  steps: readonly ReadSummaryStoredStep[]) {
  const proofs: ReadSummaryProof[] = []
  const byId = new Map(steps.map(step => [step.id, step]))
  const candidates = new Map<string, ReadSummaryStoredStep[]>()
  for (const step of steps) {
    if (!step.tool_call_id || step.result_status !== 'success') continue
    const entries = candidates.get(step.tool_call_id) ?? []
    entries.push(step)
    candidates.set(step.tool_call_id, entries)
  }
  const denied = new Set<string>()
  for (const leaf of readSummaryLeaves(messages)) {
    let bound: ReadSummaryProof | null = null
    for (const step of candidates.get(leaf.id) ?? []) {
      if (step.tool_key !== leaf.tool) continue
      bound = await prepareReadSummaryProof(db, scope, step.run_id, leaf, undefined, step).catch(() => null)
      if (bound) break
    }
    if (bound) proofs.push(bound)
    else denied.add(leaf.id)
  }
  const verified = await validateReadSummaryProofs(db, scope, proofs, undefined, undefined, byId)
  for (const proof of proofs) if (!verified.has(proof.id)) denied.add(proof.tool_call_id)
  return new Set(proofs.map(proof => proof.tool_call_id).filter(id => !denied.has(id)))
}

function activeFingerprints(messages: Message[]) {
  const blocked = new Set(messages.filter(row => row.role === 'assistant' && row.semantic_type !== 'understanding' &&
    row.ai_context_enabled === false).map(row => row.agent_session_run_id).filter(Boolean))
  const live = messages.filter(row => row.ai_context_enabled !== false && !row.deleted_at &&
    !row.superseded_by_message_id && !blocked.has(row.agent_session_run_id))
  return new Map(live.map(row => [row.id, readSummaryHash([chatMessageReplayFingerprint(row), row.used_snippets,
    row.sources, row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)])]))
}

export async function verifiedAssetCarriers(db: Db, scope: ReadSummaryScope, messages: Message[],
  carriers: Array<{ message: ChatMessage; meta: Record<string, unknown> }>) {
  const allowed = new Set<string>()
  if (!carriers.length) return allowed
  const fingerprints = activeFingerprints(messages)
  for (const { message, meta } of carriers) {
    const binding = meta.prompt_source_binding as ChatPromptSourceBinding | undefined
    if (binding?.schema !== 'sara.chat-prompt-sources.v1' || binding.kind !== 'asset_reading' ||
        binding.prompt !== undefined || meta.provenance !== 'runtime_context' || meta.source_origin !== 'runtime_transcript' ||
        binding.message_hash !== readSummaryHash(message) || binding.source_identity !== meta.source_identity ||
        !Array.isArray(binding.messages) || !Array.isArray(binding.assets) || binding.assets.length !== 2) continue
    const origin = binding.scope
    const asset = /^(?:pdf_reading|photo_reading):(.+)$/.exec(binding.source_identity)
    if (!asset || !origin || origin.tenant_id !== scope.tenantId || origin.actor_user_id !== scope.userId ||
        origin.session_id !== scope.sessionId || origin.thread_id !== scope.threadId ||
        meta.source_run_ref !== 'agent_session_run:' + origin.run_id ||
        !binding.messages.some(row => row.id === origin.source_message_id) ||
        binding.messages.some(row => !fingerprints.has(row.id) || fingerprints.get(row.id) !== row.fingerprint)) continue
    const run = await getReplayPromptRun(agentSessionScope(scope.tenantId, db), scope.sessionId, origin.run_id, origin.turn_id)
    if (!run) continue
    await loadSourceTurnOwnerPrompt(db, { tenantId: scope.tenantId, actorUserId: scope.userId,
      threadId: scope.threadId, sessionId: scope.sessionId, turnId: origin.turn_id, sourceMessageId: origin.source_message_id })
    const snapshots = await snapshotReadSummarySourceBatch(db, scope, binding.assets.map(item => item.ref))
    const version = snapshots.get('asset_version:' + asset[1])
    if (!version || !snapshots.get('asset:' + version.id)) continue
    if (binding.assets.every(item => snapshots.get(item.ref) &&
        readSummaryHash(item.snapshot) === readSummaryHash(snapshots.get(item.ref)))) {
      allowed.add(readSummaryHash([binding.source_identity, message.content]))
    }
  }
  return allowed
}

// A legacy memory carrier is a derived view. Reopen current, scoped items instead of trusting
// its old free text, topic snapshots or working notes after a correction or revocation.
export async function freshMemoryItems(db: Db, scope: ReadSummaryScope,
  source: { turnId: string; userMessageId: string }, message: ChatMessage) {
  const snapshot = JSON.parse(message.content.split('\n', 1)[0]!)
  if (snapshot?.type !== 'current_memory_context' || snapshot.source?.tenant_id !== scope.tenantId ||
      snapshot.source?.actor_user_id !== scope.userId || snapshot.source?.thread_id !== scope.threadId ||
      snapshot.source?.turn_id !== source.turnId || snapshot.source?.source_message_id !== source.userMessageId ||
      !Array.isArray(snapshot.items)) return null
  const refs = new Set(snapshot.items.map((row: { ref: string }) => row.ref))
  if (!refs.size) return null
  const memory = await import('./ChatMemoryRuleContext')
  return memory.withChatMemoryReadSnapshot(db, async trx => {
    if (!await memory.hasReadableChatMemoryTarget(trx, scope)) return null
    const rules = await memory.loadChatMemoryRuleContext(trx, scope)
    const sources = await memory.projectChatMemorySources(trx, scope, [
      ...rules.rules.map(rule => rule.assertion), ...rules.facts.map(fact => fact.assertion),
    ], rules.working_state, rules.notebook)
    const live = memory.chatMemoryItems({ source: snapshot.source, rule_representations: rules, ...sources })
    const confirmed = live.filter(item => refs.has(item.ref))
    if (!confirmed.length) return null
    return JSON.stringify({ type: 'reopened_memory_items', instruction_authority: false,
      original_carrier_replaced: true, original_coverage: 'unknown', items: confirmed })
  })
}
