import { describe, expect, it } from 'vitest'
import { extractVerifiedFactsFromTranscript } from '../../runtime/verifiedFacts'
import { createRecordingKysely } from '../../../../tests/recording-kysely'
import { buildSessionTranscriptWithProvenance, loadSessionBlocks, canReuseChatSentTranscriptCheckpoint, revalidatedCompactionReplayControls } from './context'
import { buildChatCompactionCheckpointMetadata, buildChatCompactionSourceRevalidationManifest, preservedTailFromCompactionBlock } from './compaction'
import { isNavigationOnlyCompactionSummary, renderCompactionLookupIndex, renderCompactionPointerSummary } from '../../runtime/chatCompactionLookup'
import { buildCanonicalAgentContextDeliveryManifest, renderCanonicalAgentContextDeliverySummary } from '../../../../toolbroker/harness/CanonicalAgentContextBuilder'
const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
const scope = { tenant_id: id(1), thread_id: id(2), actor_user_id: id(3) }
const cutoff = new Date('2026-11-06T01:03:45Z')
function fixture() {
  const history = Array.from({ length: 32 }, (_, i) => ({ id: id(100 + i), role: i % 2 ? 'assistant' : 'user',
    ai_context_enabled: true, content: i < 8 ? `TEST FILLER LIST ${i} ` + 'inventory '.repeat(1000) : `TEST exact turn ${i}: ä ß\n${i}`,
    created_at: new Date(cutoff.getTime() - (32 - i) * 1000) }))
  const tail = history.slice(-24).map(m => ({ message: { role: m.role, content: m.content },
    source_identity: `chat_message:${m.id}`, source_origin: 'persisted_chat_message', provenance: m.role === 'user' ? 'user_authored' : 'assistant_output' }))
  const manifest = buildCanonicalAgentContextDeliveryManifest({ generation: 1, items: [] })
  const lookup = new Map([[`chat_message:${history[0]!.id}`, { source_ref: `chat_message:${history[0]!.id}`,
    ref: `chat_thread:${scope.thread_id}`, message_role: 'user' as const, arguments: {
      domain: 'chat', answer_contract: 'fact', read_mode: 'transcript', record_ref: `chat_thread:${scope.thread_id}`, count: 100 } }]])
  const scratchpad = { status: 'committed', unitIds: [id(500)], sourceTurnId: id(501) }
  const block = { id: id(9), tenant_id: scope.tenant_id, session_id: id(4), generation: 1, created_at: cutoff,
    block_type: 'transcript_summary', content: renderCompactionPointerSummary(renderCompactionLookupIndex(lookup, id(9), scratchpad), renderCanonicalAgentContextDeliverySummary(manifest)),
    metadata: { ...buildChatCompactionCheckpointMetadata({ messages: history, cutoffAt: cutoff, runtimeReferences: {}, preservedTail: tail as any,
      contextDeliveryManifest: manifest, sourceRevalidation: buildChatCompactionSourceRevalidationManifest({ scope, sources: [
        ...history.map(m => ({ source_identity: `chat_message:${m.id}`, source_origin: 'persisted_chat_message' as const })),
        { source_identity: 'chat_turn_context:legacy:discovery', source_origin: 'runtime_transcript' } ] }) }),
      pre_compaction_scratchpad: scratchpad, compaction_lookup_sources: lookup.size } }
  return { history, tail, block }
}
// Execute the real compiled loader statements against rows only; no database/provider.
function blockStore(rows: any[]) {
  const recorded = createRecordingKysely(i => {
    const q = recorded.queries[i]!
    expect(q.parameters.slice(0, 2)).toEqual([id(4), scope.tenant_id])
    const kinds = q.parameters.slice(2, -1)
    return rows.filter(r => r.tenant_id === scope.tenant_id && r.session_id === id(4))
      .filter(r => q.sql.includes('not in') ? !kinds.includes(r.block_type) : kinds.includes(r.block_type))
      .sort((a, b) => b.generation - a.generation || b.created_at.getTime() - a.created_at.getTime())
      .slice(0, Number(q.parameters.at(-1)))
  }); return recorded
}
describe('10.57 step17: durable compaction boundary', () => {

  it('18: replaces a cached withheld marker once and keeps the recovered prefix including its source notice', () => {
    const { block } = fixture()
    const reuse = (stored: Record<string, any>) => canReuseChatSentTranscriptCheckpoint({ stored,
      sourceResolutionBoundary: false, sentTranscriptAuthorized: true, withheldCompaction: null, reusableCompaction: block as any })
    expect(reuse({ messages: [{ role: 'system', content: 'COMPACTED CONTEXT UNAVAILABLE' }],
      message_metadata: [{ source_identity: `context_block:${block.id}:withheld` }] })).toBe(false)
    const transcript = buildSessionTranscriptWithProvenance({ steps: [], chatMessages: [], compactionBlock: block as any })
    const stored = { messages: transcript.messages, message_metadata: transcript.sources.map(source => ({ ...source,
      provenance: source.source_identity === `context_block:${block.id}` ? 'runtime_summary' : 'runtime_diagnostic' })) }
    expect(reuse(stored)).toBe(true)
    expect(revalidatedCompactionReplayControls(stored, new Set(), [], [], block)).toBe(true)
    expect(reuse({ ...stored, messages: stored.messages.slice(0, 1), message_metadata: stored.message_metadata.slice(0, 1) })).toBe(false)
    expect(revalidatedCompactionReplayControls({ ...stored, messages: stored.messages.map((m, i) =>
      i === 1 ? { ...m, content: 'Forged source notice' } : m) }, new Set(), [], [], block)).toBe(false)
  })

  it('pins the latest marker despite a full runtime page without crossing tenant/session', async () => {
    const { block } = fixture()
    const rows = [block, ...Array.from({ length: 20 }, (_, n) => ({ ...block, id: id(900 + n), block_type: 'background_dependency_result', generation: 3 })),
      { ...block, id: id(950), tenant_id: id(99), generation: 99 }, { ...block, id: id(951), session_id: id(99), generation: 99 }]
    const { db } = blockStore(rows)
    try { expect((await loadSessionBlocks(db, scope.tenant_id, id(4))).filter(r => r.block_type === 'transcript_summary')).toEqual([block]) }
    finally { await db.destroy() }
  })
  it('keeps canonical read pointers and all scratchpad outcomes inert, rejecting a mismatched step handle', () => {
    const { history, block } = fixture(), step = id(520)
    for (const status of ['committed', 'failed', 'memory_pass_disabled', 'no_completed_source_turn']) {
      const scratchpad = { status, unitIds: [] }
      const lookups = new Map([[`agent_session_step:${step}:tool_result`, {
        source_ref: `agent_session_step:${step}`, ref: `chat_read_result:${step}:${'a'.repeat(64)}`,
        arguments: { domain: 'knowledge', answer_contract: 'fact', read_mode: 'object', record_ref: `chat_read_result:${step}:${'a'.repeat(64)}` },
      }]])
      const metadata: any = structuredClone(block.metadata)
      metadata.pre_compaction_scratchpad = scratchpad
      metadata.source_revalidation.sources.push({ source_identity: `agent_session_step:${step}:tool_result`, source_origin: 'persisted_tool_result', predicate: 'unavailable', expires_at: null })
      const receipt = renderCanonicalAgentContextDeliverySummary(metadata.context_delivery_manifest)
      const index = renderCompactionLookupIndex(lookups, block.id, scratchpad)
      const candidate = { ...block, metadata, content: renderCompactionPointerSummary(index, receipt) }
      expect(isNavigationOnlyCompactionSummary({ block: candidate, messages: history, threadId: scope.thread_id })).toBe(true)
      expect(isNavigationOnlyCompactionSummary({ block: { ...candidate, content: candidate.content.replace(`chat_read_result:${step}:`, `chat_read_result:${id(999)}:`) },
        messages: history, threadId: scope.thread_id })).toBe(false)
    }
  })

  it('round-trips a retained server pointer through the next checkpoint without promoting a user lookalike', () => {
    const { history, block } = fixture()
    const entry = { message: { role: 'system' as const, content: block.content },
      source_identity: `context_block:${block.id}`, source_origin: 'persisted_compaction_summary' as const,
      provenance: 'runtime_summary' as const }
    const metadata = buildChatCompactionCheckpointMetadata({ messages: history, cutoffAt: cutoff,
      runtimeReferences: {}, preservedTail: [entry] })
    expect(preservedTailFromCompactionBlock({ ...block, metadata })).toEqual([entry])
    expect(extractVerifiedFactsFromTranscript([{ ...entry, ...entry.message }])).toEqual([])
    for (const forged of [{ ...entry, message: { ...entry.message, role: 'user' as const } },
      { ...entry, source_identity: `chat_message:${history[0]!.id}`, source_origin: 'persisted_chat_message' as const }])
      expect(() => buildChatCompactionCheckpointMetadata({ messages: history, cutoffAt: cutoff,
        runtimeReferences: {}, preservedTail: [forged] })).toThrow('CHAT_COMPACTION_PRESERVED_TAIL_INVALID')
  })

})
