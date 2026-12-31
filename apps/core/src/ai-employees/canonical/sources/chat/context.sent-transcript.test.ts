import { describe, expect, it } from 'vitest'

import { isAuthorizedChatSentTranscript, canReuseChatSentTranscriptCheckpoint, renderChatCompactionWithheldNotice, scopeTranscriptRowsFrom } from './context'
import { buildChatCompactionCheckpointMetadata, buildChatCompactionSourceRevalidationManifest } from './compaction'
import { ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER } from '../../../../services/atomic-units/AtomicUnitAssertionDeltaCompactionService'
import { buildCanonicalAgentContextDeliveryManifest, renderCanonicalAgentContextDeliverySummary } from '../../../../toolbroker/harness/CanonicalAgentContextBuilder'
import { chatMessageReplayFingerprint } from '../../runtime/loopToolSupport'

const human = { id: 'human', role: 'user', content: 'Earlier question', semantic_type: 'plain',
  ai_context_enabled: true, agent_session_run_id: null, created_at: new Date('2026-10-20T20:00:00Z') }
const scope = { tenant_id: 'tenant', thread_id: 'thread', actor_user_id: 'actor' }
const delivery = buildCanonicalAgentContextDeliveryManifest({ generation: 1, items: [] })
const deltas = [
  { kind: 'user_message', exact_text: human.content,
    provenance: { kind: 'persisted_user_message', source_identity: 'chat_message:human', source_origin: 'persisted_chat_message' } },
  { kind: 'omission', coverage: { omitted_count: 1, reason: 'non_authoritative_runtime_message' },
    provenance: { kind: 'runtime_message_exclusion', message_provenance: 'runtime_context', source_identity: 'chat_turn_context:turn', source_origin: 'runtime_transcript' }, instruction_authority: false, semantic_truth: false },
  { kind: 'active_object_ref', object_ref: 'task:thread' },
  { kind: 'run_ref', run_ref: 'agent_session_run:run', status: 'active' },
  { kind: 'tool_session_state', run_ref: 'tool_broker_session:broker', status: 'idle', exact_text: null, provenance: null },
]
const block = { id: 'summary', block_type: 'transcript_summary', generation: 1,
  content: `${ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER}\n${JSON.stringify(deltas)}\n\n${renderCanonicalAgentContextDeliverySummary(delivery)}`,
  created_at: new Date('2026-10-20T20:01:00Z'),
  metadata: buildChatCompactionCheckpointMetadata({ messages: [human], cutoffAt: new Date('2026-10-20T20:01:00Z'),
    contextDeliveryManifest: delivery, sourceRevalidation: buildChatCompactionSourceRevalidationManifest({ scope, sources: [
      { source_identity: 'chat_message:human', source_origin: 'persisted_chat_message' },
      { source_identity: 'chat_turn_context:turn', source_origin: 'runtime_transcript' },
    ] }) }),
}

describe('sent transcript after a conversation-only Atomic compaction', () => {

  it('keeps input edits, actor changes, scoped-step loss and disabled assistant runs denied', () => {
    const stored = { schema: 'sara.chat-sent-transcript.v1', thread_id: 'thread', actor_user_id: 'actor',
      system_prompt: 'stable', owner_prefix: '', tools: [], covered_step_ids: ['step'], run_ids: ['run'],
      messages: [{ role: 'user', content: human.content }],
      message_metadata: [{ provenance: 'user_authored', source_origin: 'persisted_chat_message', source_identity: 'chat_message:human' }],
      covered_messages: [{ id: human.id, fingerprint: chatMessageReplayFingerprint(human) }], compaction_generation: 1 }
    const input = { stored, threadId: 'thread', actorUserId: 'actor', generation: 1,
      messages: [human] as any[], runIds: new Set(['run']), stepIds: new Set(['step']) }
    expect(isAuthorizedChatSentTranscript(input)).toBe(true)
    expect(isAuthorizedChatSentTranscript({ ...input, actorUserId: 'other' })).toBe(false)
    expect(isAuthorizedChatSentTranscript({ ...input, stepIds: new Set() })).toBe(false)
    expect(isAuthorizedChatSentTranscript({ ...input, messages: [{ ...human, content: 'Edited' }] })).toBe(false)
    expect(isAuthorizedChatSentTranscript({ ...input, messages: [human, { id: 'disabled', role: 'assistant', semantic_type: 'plain', ai_context_enabled: false, agent_session_run_id: 'run' }] as any[] })).toBe(false)
  })
})

// The negative egress matrix uses the canonical backing-proof seam; a denied proof must
// remove the whole issued read payload, including fields the body compactor does not know.
import { vi } from 'vitest'
import * as readProof from '../../runtime/readWorkingSummary'
import { revalidateCompactionReplayReads, revalidatedCompactionReplayControls, resolveCompactionReplayOrigins, loadChatCompactionSourceTurns, buildSessionTranscriptWithProvenance } from './context'
import { recentChatUserTurnMessages } from '../../runtime/chatCompactionTurnBlocks'

it('resolves legacy tail turn age only through exact tenant/session/thread scoped metadata', async () => {
  const step = '11111111-1111-4111-8111-111111111111', run = '22222222-2222-4222-8222-222222222222', turn = '33333333-3333-4333-8333-333333333333'
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  let available = true
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    const scoped = ['tenant', 'session', 'thread', step].every(value => query.parameters.includes(value))
    return { rows: available && scoped ? [{ id: step, run_id: run, turn_id: turn }] : [] }
  } }) as never
  const db = new Kysely<any>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const input = { tenantId: 'tenant', sessionId: 'session', threadId: 'thread', sources: [
    { source_identity: `agent_session_step:${step}:tool_call` }, { source_identity: `agent_session_step:${step}:tool_result` },
  ] }
  try {
    const resolved = await loadChatCompactionSourceTurns(db, input)
    for (const source of input.sources) expect(resolved.get(source.source_identity)).toEqual({
      source_run_ref: `agent_session_run:${run}`, source_turn_ref: `chat_turn:${turn}` })
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toEqual(expect.arrayContaining(['tenant', 'session', 'thread', step]))
    expect(queries[0].sql).toContain('inner join "chat_turn" as "turn"')
    expect(queries[0].sql).not.toContain('result_json')
    expect((await loadChatCompactionSourceTurns(db, { ...input, tenantId: 'foreign' })).size).toBe(0)
    expect((await loadChatCompactionSourceTurns(db, { ...input, sources: [{
      source_identity: 'agent_session_step:ffffffff-ffff-4fff-8fff-ffffffffffff:tool_result',
    }] })).size).toBe(0)
    available = false
    expect((await loadChatCompactionSourceTurns(db, input)).size).toBe(0)
    expect(queries.every(query => /^select /i.test(query.sql))).toBe(true)
  } finally { await db.destroy() }
})

it('protects fresh user inputs together with their canonical recovery replies, without changing transcript bytes', async () => {
  const uuid = (kind: string, n: number) => `${kind.repeat(8)}-${kind.repeat(4)}-4${kind.repeat(3)}-8${kind.repeat(3)}-${n.toString(16).padStart(12, '0')}`
  const rows: any[] = [], bindings: Array<{ id: string; user_message_id: string }> = []
  const recovery = 'TEST recovery: stopped before a valid answer could be sent. '.padEnd(591, 'x')
  for (let n = 0; n < 14; n++) {
    const user = uuid('1', n), turn = uuid('2', n), run = uuid('3', n)
    bindings.push({ id: turn, user_message_id: user })
    const base = { semantic_type: 'plain', ai_context_enabled: true, message_params: {}, reasoning_content: null }
    // The persisted user input has no turn/run column; only chat_turn.user_message_id binds it.
    rows.push({ ...base, id: user, role: 'user', content: `TEST question ${n}`, chat_turn_id: null,
      agent_session_run_id: null, created_at: new Date(n * 10000) })
    rows.push({ ...base, id: uuid('4', n), role: 'assistant', content: n === 10 ? recovery : `TEST answer ${n}`,
      chat_turn_id: turn, agent_session_run_id: run, created_at: new Date(n * 10000 + 1000) })
    rows.push({ ...base, id: uuid('5', n), role: 'system', content: `TEST wake ${n}`,
      message_params: { proactive_wake_id: uuid('6', n) }, chat_turn_id: uuid('7', n),
      agent_session_run_id: uuid('8', n), created_at: new Date(n * 10000 + 2000) })
  }
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    const scoped = ['tenant', 'session', 'thread'].every(value => query.parameters.includes(value))
    return { rows: scoped ? bindings.filter(row => query.parameters.includes(row.user_message_id)) : [] }
  } }) as never
  const db = new Kysely<any>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const input = { tenantId: 'tenant', sessionId: 'session', threadId: 'thread', sources: bindings.map(row => ({
    source_identity: `chat_message:${row.user_message_id}`,
  })) }
  const build = (sourceTurns?: Awaited<ReturnType<typeof loadChatCompactionSourceTurns>>) =>
    buildSessionTranscriptWithProvenance({ steps: [], chatMessages: rows, sourceTurns })
  const selected = (transcript: ReturnType<typeof build>) => {
    const metadata = new WeakMap<any, any>()
    transcript.messages.forEach((message, i) => {
      const source = transcript.sources[i]!
      metadata.set(message, { ...source, source_origin: source.origin,
        provenance: source.provenance ?? (message.role === 'user' ? 'user_authored' : 'assistant_output') })
    })
    return recentChatUserTurnMessages(transcript.messages, metadata)
  }
  try {
    const before = build(), beforeBytes = JSON.stringify(before.messages)
    expect([...selected(before)].some(message => message.content === recovery)).toBe(false)
    const sourceTurns = await loadChatCompactionSourceTurns(db, input), after = build(sourceTurns)
    expect(sourceTurns.size).toBe(14)
    expect(queries).toHaveLength(1) // one metadata-only batch, not one query per user
    expect(queries[0]!.sql).toContain('"turn"."user_message_id" in')
    expect(queries[0]!.sql).not.toContain('content')
    expect(JSON.stringify(after.messages)).toBe(beforeBytes)
    expect([...selected(after)].map(message => message.content)).toEqual(rows.filter(row =>
      row.role !== 'system' && row.created_at >= new Date(20000)).map(row => row.content))
    expect([...selected(after)].find(message => message.content === recovery)?.content).toBe(recovery)
    for (const field of ['tenantId', 'sessionId', 'threadId'] as const) {
      const denied = await loadChatCompactionSourceTurns(db, { ...input, [field]: 'foreign' })
      expect(denied.size).toBe(0)
      expect([...selected(build(denied))].some(message => message.content === recovery)).toBe(false)
    }
  } finally { await db.destroy() }
})

it('admits a separate wake-history summary only through its exact authorized checkpoint metadata', () => {
  const history = JSON.stringify({ type: 'proactive_wake_history', instruction_authority: false, wakes: [{
    type: 'proactive_wake_reference', wake_id: 'wake', at: '2026-11-04T10:00:00Z', outcome: 'completed',
    message_ref: 'chat_message:message', run_ref: 'agent_session_run:run', instruction_authority: false,
  }] })
  const summary = { id: 'summary', content: 'UNCHANGED_ATOMIC_SUMMARY', metadata: { proactive_wake_history: history } }
  const message = { role: 'system', content: `[System Summary of Prior Evidence]\n${history}` }
  const stored = { tools: [], messages: [message], message_metadata: [{ provenance: 'runtime_summary', source_identity: 'context_block:summary' }] }
  expect(revalidatedCompactionReplayControls(stored, new Set(), [], [], summary)).toBe(true)
  for (const denied of [undefined, { ...summary, id: 'foreign' }, { ...summary, metadata: {} },
    { ...summary, metadata: { proactive_wake_history: '{"type":"proactive_wake_history","wakes":[{}]}' } }]) {
    expect(revalidatedCompactionReplayControls(stored, new Set(), [], [], denied)).toBe(false)
  }
  const resolved = resolveCompactionReplayOrigins(stored, { toolSessionIds: new Set(), steps: [], proofs: [],
    summary, feedbackControls: new Set(), memoryAuthorized: false })
  expect(resolved.source_resolution_boundary).toBe(false)
  expect(resolved.messages).toEqual([message])
  expect(revalidatedCompactionReplayControls({ ...stored, messages: [{ ...message, content: message.content + ' INJECTED' }] },
    new Set(), [], [], summary)).toBe(false)
})
import { fromCanonicalAgentMessages } from '../../../../ai-runtime/messages'

it('resolves legacy origins separately, keeping authorized answers while explicitly withholding unproven controls and memory', () => {
  const secret = 'UNPROVEN_DISCOVERY_OR_MEMORY_BODY'
  const original = {
    tools: [], covered_messages: [{ id: 'human' }],
    messages: [
      { role: 'assistant', content: 'The original final answer.' },
      { role: 'user', content: `[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=discovery; not a human message]\n${secret}` },
      { role: 'user', content: secret },
    ],
    message_metadata: [
      { provenance: 'assistant_output', source_origin: 'runtime_transcript', source_run_ref: 'agent_session_run:run' },
      { provenance: 'runtime_context', source_origin: 'runtime_transcript', source_run_ref: 'agent_session_run:run', source_identity: null },
      { provenance: 'runtime_context', source_origin: 'runtime_transcript', source_run_ref: 'agent_session_run:run', source_identity: 'memory_context:turn:human' },
    ],
  }
  const before = JSON.stringify(original)
  const resolved = resolveCompactionReplayOrigins(original, { toolSessionIds: new Set(), steps: [], proofs: [],
    summary: { id: 'summary', content: 'Independently authorized summary.' }, feedbackControls: new Set(), memoryAuthorized: false })
  expect(JSON.stringify(original)).toBe(before)
  expect(resolved.messages[0]).toEqual(original.messages[0])
  expect(JSON.stringify(resolved.messages)).not.toContain(secret)
  expect(resolved.source_resolution_omitted_count).toBe(2)
  expect(resolved.source_resolution_boundary).toBe(true)
  expect(resolved.messages[1].content).toContain('CURRENT_ORIGIN_PROOF_UNAVAILABLE')
  expect(resolved.messages[2].content).toContain('memory_context:carrier:2:')
  expect(revalidatedCompactionReplayControls(resolved, new Set(), [], [])).toBe(true)
  const again = resolveCompactionReplayOrigins(resolved, { toolSessionIds: new Set(), steps: [], proofs: [],
    summary: { id: 'summary', content: 'Independently authorized summary.' }, feedbackControls: new Set(), memoryAuthorized: false })
  expect(again.source_resolution_boundary).toBe(false)
  expect(again.messages).toEqual(resolved.messages)
})

it('keeps the original scope separate while denying later composites, memory and feedback without a current proof', () => {
  const denied = 'DENIED_LATE_MEMORY_OR_FEEDBACK'
  const oldControl = { role: 'user', content: 'Old unproven discovery.' }
  const laterControl = { role: 'user', content: 'Ordinary later discovery stays on its existing replay path.' }
  const stored = { tools: [], covered_messages: [], messages: [oldControl, laterControl,
    { role: 'user', content: denied }, { role: 'user', content: denied }], message_metadata: [
      { provenance: 'runtime_context', source_identity: 'chat_turn_context:old:discovery' },
      { provenance: 'runtime_context', source_identity: 'chat_turn_context:new:discovery' },
      { provenance: 'runtime_context', source_identity: 'memory_context:new:human', observed_at: '2026-10-21T12:00:00Z' },
      { provenance: 'runtime_context', source_identity: 'chat_feedback:new:human:0', observed_at: '2026-10-21T12:00:00Z' },
    ] }
  const resolved = resolveCompactionReplayOrigins(stored, { toolSessionIds: new Set(), steps: [], proofs: [],
    summary: { id: 'summary', content: 'Authorized summary.' }, feedbackControls: new Set(), memoryAuthorized: false,
    originScope: { block_id: 'summary', source_identities: ['chat_turn_context:old:discovery'], tail_message_hashes: [] } })
  expect(resolved.messages[1].content).toContain('CURRENT_ORIGIN_PROOF_UNAVAILABLE')
  expect(JSON.stringify(resolved.messages)).not.toContain(denied)
  expect(resolved.source_resolution_omitted_count).toBe(4)
  expect(resolved.compaction_origin_resolutions[0].source_identities).toEqual(['chat_turn_context:old:discovery'])
})

it('withholds changed, unknown and primitive read payloads before provider serialization', async () => {
  const secret = 'DENIED_SOURCE_BODY_MUST_NOT_REACH_PROVIDER'
  const originals = [
    { result: { records: [], unrecognized_source_field: secret } },
    { result: { records: [{ ref: 'company:00000000-0000-4000-8000-000000000099', summary_short: secret }] } },
    secret,
    { broker_run_id: 'broker-run', trace_id: 'trace', capability: 'knowledge', result: { status: 'success', intent: 'AUTHORIZED_EMPTY_SIBLING', records: [], read_adapter_meta: { source_refs: [] }, coverage: {}, freshness: {}, provenance: {}, trust: {}, warnings: [], local_time_zone: 'UTC' }, suggested_sources: [], tool_broker_session_id: 'broker' },
  ]
  const prepare = vi.spyOn(readProof, 'prepareReadSummaryProof').mockResolvedValue(null)
  const validate = vi.spyOn(readProof, 'validateReadSummaryProofs').mockResolvedValue(new Set())
  try {
    const reads = originals.map((result, index) => ({ read_id: `denied-${index}`, status: 'success', payload: { domain: 'knowledge' }, result }))
    const messages = [{ role: 'user' as const, content: JSON.stringify({ type: 'tool_result', tool: 'workspace_read', tool_use_id: 'outer', status: 'success', payload: {}, result: { reads } }) }]
    // Replay reads use the existing batch loader; return its durable call/result bindings.
    const query: any = { select: () => query, where: () => query,
      execute: async () => originals.map((result, index) => ({ id: `step-${index}`, run_id: 'run',
        tool_key: 'workspace_read', tool_call_id: `denied-${index}`, result_json: { tool_result: result },
        normalized_input_json: { domain: 'knowledge' } })) }
    const checked = await revalidateCompactionReplayReads({ selectFrom: () => query } as any,
      { tenantId: 'tenant', userId: 'actor', threadId: 'thread', sessionId: 'session' }, messages)
    expect(checked.deniedIds.size).toBe(3)
    const sanitized = readProof.rewriteReadSummaryMessages(messages, new Map([...checked.deniedIds].map(id => [id, {
      error: { code: 'READ_SUMMARY_SOURCE_UNAVAILABLE' }, coverage: { status: 'unknown', reason: 'source_access_or_revision_changed' },
    }])))
    expect(JSON.stringify(sanitized).includes(secret)).toBe(false)
    expect(JSON.stringify(sanitized).includes('AUTHORIZED_EMPTY_SIBLING')).toBe(true)
    const outgoing = JSON.stringify(fromCanonicalAgentMessages(sanitized, { toolReplayMode: 'strict_text_fallback' }).value)
    expect(outgoing.includes(secret)).toBe(false)
    expect(outgoing.includes('AUTHORIZED_EMPTY_SIBLING')).toBe(true)
    expect(outgoing.includes('READ_SUMMARY_SOURCE_UNAVAILABLE')).toBe(true)
    for (const kind of ['knowledge_tool_result', 'asset_reading_result', 'source_context', 'image_reading']) {
      const unknown = { tools: [], messages: [{ role: 'user', content: `[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=${kind}; not a human message]\n${secret}` }],
        message_metadata: [{ provenance: 'runtime_context', source_origin: 'runtime_transcript', source_run_ref: 'agent_session_run:run', source_identity: `${kind}:source` }] }
      expect(revalidatedCompactionReplayControls(unknown, new Set(), [], [])).toBe(false)
    }
  } finally { prepare.mockRestore(); validate.mockRestore() }
})

import { captureChatPromptSourceBinding, revalidateChatPromptSourceBindings, revalidateChatFeedbackControls, revalidateCompactionReplayMemory, revalidateChatResponseInstructionControls, withResultFirstPreferenceOrganizationContract } from './context'
import { renderCanonicalAgentChatPrompt } from './prompt'
import { splitChatPromptForAppendOnlyHistory } from '../../runtime/loopToolSupport'
import { getCanonicalAgentChatToolDefinitions } from '../../tools/surfaces/chat'
import { buildToolScopeSnapshot } from '../../runtime/loopLifecycle'
import { KnowledgePreferenceService, activeUserResponseInstructions, KNOWLEDGE_PREFERENCE_PRECEDENCE, renderActiveUserResponseInstructionTail } from '../../../../services/atomic-units/KnowledgePreferenceService'
import { KnowledgeWorkingNoteService } from '../../../../services/atomic-units/KnowledgeWorkingNoteService'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { buildChatTurnFeedbackRequest, renderChatFeedbackTapeMessages, renderChatFeedbackContinuation } from '../../../../services/chat/chatSemanticMessages'
import { currentTurnResponseInstructionRefresh } from '../../runtime/chatResponseInstructions'
import * as sharedVoice from '../../sharedVoice'
vi.mock('../../../../artifacts/templates/ArtifactTemplateService', () => ({
  getArtifactTemplateService: () => ({ catalogue: async () => [] }),
}))

it('authorizes the live memory replay target before accepting its original source proof', async () => {
  const target = { tenantId: 'tenant', userId: 'actor', threadId: 'thread', sessionId: 'session' }
  const source = { tenant_id: target.tenantId, actor_user_id: target.userId, thread_id: target.threadId,
    turn_id: 'turn', source_message_id: 'human' }
  const preferences = { preferences: [], weekly_priorities: [], complete: true, omitted_count: 0,
    inactive_count: 0, limitations: [], precedence: KNOWLEDGE_PREFERENCE_PRECEDENCE, application_scope: 'chat_and_tasks' as const,
    mail_style_source: 'mail_compose_only' as const }
  const notes: Awaited<ReturnType<KnowledgeWorkingNoteService['readCurrent']>> = { notes: [{
    unit_id: 'working-note', sentence: 'Use the current source', reason: 'Source evidence can change',
    observed_at: '2026-11-01T00:00:00Z', kind: 'working_method', lineage: null,
    provenance: { source: null, form: null, origin: null },
  }], complete: true, omitted_count: 0, inactive_count: 0, limitations: [], precedence: KNOWLEDGE_PREFERENCE_PRECEDENCE,
    application: 'working_hint_only', may_exclude_sources: false, may_change_permissions_or_sending: false }
  const originalOwner = { ownerPrefix: '', sourceMessage: '', sourceMessageId: 'human', sourceRef: 'context_block:source', turnId: 'turn' }
  const ownerProof = new Map([[sharedVoice.sourceTurnOwnerPromptKey({
    ...target, actorUserId: target.userId, sourceMessageId: 'human', turnId: 'turn',
  }), originalOwner]])
  const message = { role: 'user' as const, content: renderActiveUserResponseInstructionTail(activeUserResponseInstructions(preferences),
    { type: 'current_memory_context', source, preferences, working_notes: notes }) }
  const metadata = [{ source_identity: 'memory_context:turn:human' }]
  let visible = true
  const query = { select: () => query, where: () => query,
    executeTakeFirst: async () => visible ? { id: target.threadId } : undefined }
  const db = { isTransaction: true, selectFrom: vi.fn(() => query) } as never
  const prefer = vi.spyOn(KnowledgePreferenceService.prototype, 'readCurrent').mockResolvedValue(preferences)
  const note = vi.spyOn(KnowledgeWorkingNoteService.prototype, 'readCurrent').mockResolvedValue(notes)
  try {
    const validate = (proof = ownerProof) => runWithDatabaseTenantContext(target, () =>
      revalidateCompactionReplayMemory(db, target, [message], metadata, proof))
    expect(await validate()).toBe(true)
    prefer.mockClear()
    note.mockClear()
    visible = false
    expect(await validate()).toBe(false)
    expect(prefer).not.toHaveBeenCalled()
    expect(note).not.toHaveBeenCalled()
    visible = true
    expect(await validate(new Map())).toBe(false)
    note.mockResolvedValueOnce({ ...notes, notes: [] })
    expect(await validate()).toBe(false)
  } finally { prefer.mockRestore(); note.mockRestore() }
})

it('keeps newly bound prompt and full asset carriers stable after one legacy repair, with current scoped readers on every replay', async () => {
  const bindingScope = { ...scope, actor_user_id: 'actor', session_id: 'session', run_id: 'run', turn_id: 'turn', source_message_id: 'human' }
  const context: any = { loadedAt: new Date('2026-10-20T20:00:00Z'), transcript_messages: [], transcript_compaction_sources: [{ origin: 'persisted_chat_message', source_identity: 'chat_message:human' }], tenantId: 'tenant', thread: { id: 'thread' }, chat_turn_id: 'turn', chat_source_message_id: 'human',
    messages: [human], selected_tool_hints: [], chat_uploads: [],
    conversation_files: { status: 'available', files: [], unavailable_reference_count: 0 },
    presentation_templates: { status: 'available', templates: [] }, currentInteraction: null, user_language: undefined,
    chat_capabilities: {}, mail_source_identities: [], workspace_identity_block: null,
    uconnector_connections: [], uconnector_connections_load_state: { status: 'loaded' },
    tool_broker_manifest: { snapshot_ref: { id: 'f1bacbb9-5ad3-4ee9-8e95-7f108067601c', generated_at: '2026-10-20T23:24:52.433Z',
      schema: 'capability-graph', graph_hash: 'same-authorized-graph', manifest_hash: 'same-authorized-manifest', source_fingerprint: 'unchanged' }, snapshot_verified_at: 'old observation' } }
  const discovery: any = { ...context, tool_broker_manifest: { ...context.tool_broker_manifest, snapshot_ref: { ...context.tool_broker_manifest.snapshot_ref,
    id: 'e8af935d-bb43-4a4c-8e77-e1e95ae3c3f0', generated_at: '2026-10-20T23:26:04.977Z' }, snapshot_verified_at: 'fresh observation' } }
  const expectedScope = { tenantId: 'tenant', userId: 'actor', threadId: 'thread', sessionId: 'session' }
  const sourceIdentity = 'chat_turn_context:run:discovery'
  const tools = getCanonicalAgentChatToolDefinitions(context.chat_capabilities, 'tenant')
  const toolScope: any = buildToolScopeSnapshot(context, { sourceType: 'chat', getToolDefinitions: () => tools } as any, tools)
  const promptMessage = { role: 'user' as const, content: splitChatPromptForAppendOnlyHistory(renderCanonicalAgentChatPrompt({ context, toolDefinitions: tools, currentDate: '2026-10-20T20:00:00Z' })).context }
  const assetMessage = { role: 'user' as const, content: 'The full authorized contract, all six clauses.' }
  const versionRef = { asset_id: 'asset', asset_version_id: 'version', content_hash: 'unchanged' }
  const assetSnapshot = { id: 'asset', version_id: 'version', content_hash: 'unchanged', asset_updated_at: 'original' }
  const snapshot = vi.spyOn(readProof, 'snapshotReadSummarySourceBatch').mockImplementation(async (_db, given, refs) => {
    expect(given).toEqual(expectedScope)
    return new Map(refs.map(ref => [ref, { ...assetSnapshot }]))
  })
  const owner = vi.spyOn(sharedVoice, 'loadSourceTurnOwnerPrompt').mockResolvedValue({ ownerPrefix: '' } as any)
  const preferences: any = { complete: true, omitted_count: 0, limitations: [], preferences: [{ unit_id: 'preference', sentence: 'PRIVATE_PREFERENCE_LITERAL', label_key: 'user.communication_preference' }], weekly_priorities: [] }
  const notes: any = { notes: [] }
  const preferenceReader = vi.spyOn(KnowledgePreferenceService.prototype, 'readCurrent').mockResolvedValue(preferences)
  const noteReader = vi.spyOn(KnowledgeWorkingNoteService.prototype, 'readCurrent').mockResolvedValue(notes)
  const queries: Array<{ table: string; conditions: Array<[string, unknown]> }> = []
  const db: any = { getExecutor: () => ({ transformQuery: (node: any) => node, compileQuery: (node: any) => ({ query: node, sql: '', parameters: [] }), executeQuery: async () => ({ rows: [] }) }), selectFrom: (table: string) => {
    const conditions: Array<[string, unknown]> = []; queries.push({ table, conditions })
    const query: any = { select: () => query, selectAll: () => query, orderBy: () => query, innerJoin: () => query, limit: () => query,
      where: (key: string, _operator: unknown, value: unknown) => { conditions.push([key, value]); return query },
      execute: async () => [], executeTakeFirst: async () => table === 'chat_turn' ?
        Object.entries({ tenant_id: 'tenant', thread_id: 'thread', id: 'turn', user_message_id: 'human', agent_session_id: 'session', requested_by_user_id: 'actor' })
          .every(([key, expected]) => conditions.some(([name, value]) => name === key && value === expected))
          ? { id: 'turn', user_message_id: 'human', agent_id: 'agent', created_at: human.created_at } : undefined :
        table === 'chat_messages as message' ? conditions.some(([key, value]) => key === 'message.id' && value === 'human')
          ? { content: human.content, created_at: human.created_at, has_context_references: false } : undefined : table === 'agent_session_run' &&
        ['tenant_id', 'session_id', 'id', 'chat_turn_id'].every(key =>
          conditions.some(([name, value]) => name === key && value === ({ tenant_id: 'tenant', session_id: 'session', id: 'run', chat_turn_id: 'turn' } as any)[key]))
          ? { id: 'run', tool_scope_snapshot_json: toolScope } : undefined }
    return query
  } }
  const replayTarget = { select: () => replayTarget, where: () => replayTarget,
    executeTakeFirst: async () => ({ id: expectedScope.threadId }) }
  const replayDb = { ...db, isTransaction: true, selectFrom: (table: string) =>
    table === 'chat_threads as thread' ? replayTarget : db.selectFrom(table) }
  const checkMemory = (stored: Parameters<typeof revalidateCompactionReplayMemory>[2], metadata: Record<string, any>[]) =>
    runWithDatabaseTenantContext(expectedScope, () => revalidateCompactionReplayMemory(replayDb, expectedScope, stored, metadata))
  try {
    const promptBinding = await captureChatPromptSourceBinding(db, { context, scope: bindingScope,
      sourceIdentity, message: promptMessage, tools })
    const assetBinding = await captureChatPromptSourceBinding(db, { context, scope: bindingScope,
      sourceIdentity: 'pdf_reading:version', message: assetMessage, assetRefs: [versionRef] })
    expect(promptBinding).toBeDefined(); expect(assetBinding?.assets).toHaveLength(2)
    expect(await captureChatPromptSourceBinding(db, { context: { ...context,
      tool_broker_manifest: { ...context.tool_broker_manifest, snapshot_ref: { id: 'missing-version' } } },
      scope: bindingScope, sourceIdentity, message: promptMessage, tools })).toBeUndefined()
    const original = { tools: [], covered_messages: [{ id: 'human' }], messages: [
      { role: 'assistant', content: 'The original final once.' }, { role: 'user', content: 'UNPROVEN_LEGACY_BODY' }, promptMessage, assetMessage,
    ], message_metadata: [ { provenance: 'assistant_output' }, { provenance: 'runtime_context', source_identity: 'chat_turn_context:UNPROVEN_LEGACY_BODY' },
      { provenance: 'runtime_context', source_origin: 'runtime_transcript', source_run_ref: 'agent_session_run:run', source_identity: sourceIdentity, prompt_source_binding: promptBinding },
      { provenance: 'runtime_context', source_origin: 'runtime_transcript', source_run_ref: 'agent_session_run:run', source_identity: 'pdf_reading:version', prompt_source_binding: assetBinding } ] }
    // Actual producers for every other runtime control observed in the saved case.
    const append = (message: any, metadata: any) => { original.messages.push(message); original.message_metadata.push(metadata) }
    append({ role: 'user', content: human.content }, { provenance: 'user_authored', source_identity: 'chat_message:human', source_origin: 'persisted_chat_message' })
    const memory = { type: 'current_memory_context', instruction_authority: false,
      source: { ...scope, turn_id: 'turn', source_message_id: 'human' }, preferences, working_notes: notes }
    append({ role: 'user', content: renderActiveUserResponseInstructionTail(activeUserResponseInstructions(preferences), memory) },
      { provenance: 'runtime_context', source_identity: 'memory_context:turn:human', source_origin: 'runtime_transcript' })
    const feedbackInput: any = { tenantId: 'tenant', threadId: 'thread', turnId: 'turn', userMessageId: 'human', userId: 'actor',
      agentId: 'agent', sessionId: 'session', turnCreatedAt: human.created_at, ownerSystemPromptPrefix: '', allowSocialReply: true, socialContextPending: false }
    const prepared = await buildChatTurnFeedbackRequest(db, feedbackInput)
    expect(prepared).toBeTruthy()
    renderChatFeedbackTapeMessages(prepared!.messages, '').forEach((message, ordinal) => append(message,
      { provenance: 'runtime_context', source_identity: `chat_feedback:turn:human:${ordinal}`, source_origin: 'runtime_transcript' }))
    append({ role: 'user', content: renderChatFeedbackContinuation(true) },
      { provenance: 'runtime_context', source_identity: 'chat_feedback_complete:human', source_origin: 'runtime_transcript' })
    const directory = (await import('../../runtime/toolSchemaProjection')).projectChatToolSchemas({ authorizedTools: tools,
      persistedNames: [], runId: 'run', sessionId: 'session', trustedResults: [] }).directory
    for (const kind of ['capability_schemas', 'runtime']) append({ role: 'user', content:
      `[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=${kind}; not a human message]\n${directory}` },
      { provenance: 'runtime_context', source_identity: `chat_turn_context:run:${kind}`, source_origin: 'runtime_transcript' })
    append({ role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'chat_message_create', result: { success: true } }) },
      { provenance: 'structured_tool_result', source_origin: 'runtime_transcript' })
    const refresh = currentTurnResponseInstructionRefresh({ messages: original.messages,
      metadataFor: message => original.message_metadata[original.messages.indexOf(message)],
      binding: { tenantId: 'tenant', actorUserId: 'actor', threadId: 'thread', turnId: 'turn', sourceMessageId: 'human' } })!
    expect(refresh).toBeTruthy()
    append({ role: 'user', content: refresh.content }, { provenance: 'runtime_context', source_identity: refresh.sourceIdentity, source_origin: 'runtime_transcript' })
    const check = (stored: any, changes: any = {}) => revalidateChatPromptSourceBindings(db, { scope: expectedScope,
      stored, messages: [human] as any, identity: context, loadDiscovery: async () => discovery, ...changes })
    const proof = await check(original)
    expect(proof.size).toBe(2)
    const memoryAuthorized = await checkMemory(original.messages, original.message_metadata)
    expect(memoryAuthorized).toBe(true)
    const currentFormat = structuredClone(original)
    const memoryIndex = currentFormat.message_metadata.findIndex((metadata: any) =>
      metadata.source_identity === 'memory_context:turn:human')
    const previousFormat = structuredClone(original)
    previousFormat.messages[memoryIndex].content = renderActiveUserResponseInstructionTail({
      ...activeUserResponseInstructions(preferences),
      organization_contract: {
        result_first: {
          applies_when: 'an item in preferences asks to put the result first',
          first_sentence: 'State the key point that answers what the user asked.',
          mail_first_sentence: 'State what the mail says or wants.',
          mail_metadata_afterward: ['sender', 'date', 'subject'],
        },
      },
    }, memory)
    expect(await checkMemory(previousFormat.messages, previousFormat.message_metadata)).toBe(true)
    currentFormat.messages[memoryIndex].content = renderActiveUserResponseInstructionTail(
      withResultFirstPreferenceOrganizationContract(activeUserResponseInstructions(preferences)), memory)
    expect(await checkMemory(currentFormat.messages, currentFormat.message_metadata)).toBe(true)
    currentFormat.messages[memoryIndex].content += ' '
    expect(await checkMemory(currentFormat.messages, currentFormat.message_metadata)).toBe(false)
    const feedbackControls = await revalidateChatFeedbackControls(db, expectedScope, original)
    expect(feedbackControls.size).toBe(3)
    const legacy = structuredClone(original)
    const tailIndex = legacy.message_metadata.findIndex((metadata: any) => metadata.source_identity === 'chat_feedback:turn:human:2')
    expect(tailIndex).toBeGreaterThan(-1)
    legacy.messages.splice(tailIndex, 1)
    legacy.message_metadata.splice(tailIndex, 1)
    const legacyBefore = JSON.stringify(legacy)
    expect((await revalidateChatFeedbackControls(db, expectedScope, legacy)).size).toBe(2)
    expect(JSON.stringify(legacy)).toBe(legacyBefore)
    expect(legacy.messages.some((message: any) => message.content.includes('kind=chat_feedback_output;'))).toBe(false)
    const wrongTail = structuredClone(original)
    wrongTail.messages[tailIndex].content += ' '
    expect((await revalidateChatFeedbackControls(db, expectedScope, wrongTail)).size).toBe(2)
    const duplicate = structuredClone(original)
    duplicate.messages.push(duplicate.messages[tailIndex])
    duplicate.message_metadata.push(duplicate.message_metadata[tailIndex])
    expect((await revalidateChatFeedbackControls(db, expectedScope, duplicate)).size).toBe(0)
    const unknown = structuredClone(original)
    unknown.message_metadata[tailIndex].source_identity = 'chat_feedback:turn:human:3'
    expect((await revalidateChatFeedbackControls(db, expectedScope, unknown)).size).toBe(2)
    const wrongTurn = structuredClone(original)
    for (const metadata of wrongTurn.message_metadata) {
      if (metadata.source_identity?.startsWith('chat_feedback:')) metadata.source_identity = metadata.source_identity.replace('chat_feedback:turn:', 'chat_feedback:other:')
    }
    expect((await revalidateChatFeedbackControls(db, expectedScope, wrongTurn)).size).toBe(0)
    for (const key of ['tenantId', 'userId', 'threadId', 'sessionId']) {
      expect((await revalidateChatFeedbackControls(db, { ...expectedScope, [key]: 'other' }, original)).size).toBe(0)
    }
    for (const control of await revalidateChatResponseInstructionControls(db, expectedScope, original, memoryAuthorized)) feedbackControls.add(control)
    expect(feedbackControls.size).toBe(4)
    const args = { toolSessionIds: new Set<string>(), steps: [], proofs: [], summary: { id: 'summary', content: 'Authorized summary.' },
      feedbackControls, memoryAuthorized, promptControls: proof }
    const legacyControls = await revalidateChatFeedbackControls(db, expectedScope, legacy)
    for (const control of await revalidateChatResponseInstructionControls(db, expectedScope, legacy, memoryAuthorized)) legacyControls.add(control)
    const replayedLegacy = resolveCompactionReplayOrigins(legacy, { ...args, feedbackControls: legacyControls })
    expect(replayedLegacy.messages.some((message: any) => message.content.includes('kind=chat_feedback_output;'))).toBe(false)
    expect((await revalidateChatFeedbackControls(db, expectedScope, replayedLegacy)).size).toBe(2)
    const before = JSON.stringify(original)
    const repaired = resolveCompactionReplayOrigins(original, args)
    expect(repaired.source_resolution_boundary).toBe(true)
    expect(repaired.messages[2]).toEqual(promptMessage); expect(repaired.messages[3]).toEqual(assetMessage)
    expect(JSON.stringify(repaired.messages)).not.toContain('UNPROVEN_LEGACY_BODY')
    expect(JSON.stringify(original)).toBe(before)
    for (let replay = 0; replay < 2; replay++) {
      const controls = await check(repaired)
      const currentMemory = await checkMemory(repaired.messages, repaired.message_metadata)
      const currentFeedback = await revalidateChatFeedbackControls(db, expectedScope, repaired)
      for (const control of await revalidateChatResponseInstructionControls(db, expectedScope, repaired, currentMemory)) currentFeedback.add(control)
      const next = resolveCompactionReplayOrigins(repaired, { ...args, promptControls: controls, memoryAuthorized: currentMemory, feedbackControls: currentFeedback })
      expect(next.source_resolution_boundary).toBe(false)
      expect(next.messages).toEqual(repaired.messages)
      expect(next.messages.filter((message: any) => message.content === 'The original final once.')).toHaveLength(1)
    }
    for (const [key, value] of Object.entries({ tenantId: 'other', userId: 'other', threadId: 'other', sessionId: 'other' }))
      expect((await check(original, { scope: { ...expectedScope, [key]: value } })).size).toBe(0)
    for (const changed of [{ ...human, ai_context_enabled: false }, { ...human, content: 'edited' },
      { ...human, used_snippets: [{ hidden: 'changed dependency' }] }, { ...human, created_at: new Date('2030-01-01') }])
      expect((await check(original, { messages: [changed] })).size).toBe(0)
    for (const key of ['run_id', 'turn_id', 'source_message_id']) {
      const changed = structuredClone(original)
      changed.message_metadata[2].prompt_source_binding.scope[key] = 'other'
      expect((await check(changed)).size).toBe(1)
    }
    for (const malformed of [null, {}, { ...promptBinding, messages: [null] }, { ...promptBinding, assets: [null] },
      { ...promptBinding, scope: null }, { ...promptBinding, source_identity: 42 }, { ...promptBinding, prompt: { tools: [null] } }]) {
      const changed = structuredClone(original); changed.message_metadata[2].prompt_source_binding = malformed
      expect((await check(changed)).size).toBe(1)
    }
    expect((await check(original, { loadDiscovery: async () => ({ ...discovery,
      chat_capabilities: { ...context.chat_capabilities, chore_create_ready: false } }) })).size).toBe(1)
    expect((await check(original, { loadDiscovery: async () => ({ ...discovery,
      tool_broker_manifest: { ...discovery.tool_broker_manifest, snapshot_ref: {
        ...discovery.tool_broker_manifest.snapshot_ref, source_fingerprint: 'changed-current-source-revision' } } }) })).size).toBe(1)
    const missingVersion = structuredClone(original)
    delete missingVersion.message_metadata[2].prompt_source_binding.prompt.tools
    expect((await check(missingVersion)).size).toBe(1)
    const changedBody = structuredClone(original); changedBody.messages[2].content = 'UNKNOWN_BODY'
    expect((await check(changedBody)).size).toBe(1)
    // The canonical reader's null result is the privacy/deletion/no-AI deny result; the test does not replace its SQL policy.
    for (const denied of ['private', 'deleted', 'no_ai_usage', 'version_changed']) {
      snapshot.mockImplementationOnce(async (_db, _scope, refs) => new Map(refs.map(ref => [ref,
        denied === 'version_changed' ? { ...assetSnapshot, version_id: 'changed' } : null])))
      snapshot.mockImplementationOnce(async (_db, _scope, refs) => new Map(refs.map(ref => [ref,
        denied === 'version_changed' ? { ...assetSnapshot, version_id: 'changed' } : null])))
      const controls = await check(original)
      expect(controls.size).toBe(1)
      const deniedTape = resolveCompactionReplayOrigins(original, { ...args, promptControls: controls })
      expect(JSON.stringify(deniedTape.messages)).not.toContain(assetMessage.content)
    }
    preferenceReader.mockResolvedValueOnce({ ...preferences, preferences: [] })
    const retracted = await checkMemory(original.messages, original.message_metadata)
    expect(retracted).toBe(false)
    const deniedInstructions = await revalidateChatResponseInstructionControls(db, expectedScope, original, retracted)
    const retractedTape = resolveCompactionReplayOrigins(original, { ...args, memoryAuthorized: retracted, feedbackControls: deniedInstructions })
    expect(JSON.stringify(retractedTape.messages)).not.toContain('PRIVATE_PREFERENCE_LITERAL')
    expect(owner).toHaveBeenCalledWith(db, expect.objectContaining({ tenantId: 'tenant', actorUserId: 'actor', threadId: 'thread', sessionId: 'session', turnId: 'turn', sourceMessageId: 'human' }))
    expect(queries.some(query => query.table === 'agent_session_run' && query.conditions.length === 4)).toBe(true)
  } finally { snapshot.mockRestore(); owner.mockRestore(); preferenceReader.mockRestore(); noteReader.mockRestore() }
})

import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { loadChatUploads } from './context'

it('gates typed and legacy uploads before the first utility and MAIN projection and keeps unchanged blocked controls replayable', async () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const uploadScope = { tenantId: id(100), actorUserId: id(101), threadId: id(102) }
  const source = { ...human, id: id(103), thread_id: uploadScope.threadId, sources: [], used_snippets: [{ type: 'chat_uploads', uploaded_assets: [
    { asset_id: id(8), asset_version_id: id(18), filename: 'DENIED_LEGACY_FILENAME', error: { body: 'DENIED_LEGACY_ERROR_BODY' } },
    { asset_id: id(9), asset_version_id: id(19), filename: 'Owned legacy reference' },
  ] }] }
  const full = '1. Scope\n2. Term\n3. Duties\n4. Exact owner clause\n5. Payment\n6. Signature'
  const attachments = [1, 2, 3, 4, 5, 6].map(n => ({ message_id: source.id, ref_id: id(n), asset_version_id: id(n + 10),
    display_order: n, created_at: human.created_at, filename_snapshot: n === 1 ? 'Owner contract.pdf' : `DENIED_TYPED_FILENAME_${n}`,
    mime_snapshot: 'application/pdf', size_bytes_snapshot: 400, metadata_json: {} }))
  const queries: CompiledQuery[] = []
  let denyAll = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('from "chat_message_attachments"')) return { rows: attachments }
      if (query.sql.includes('from "asset_text"')) return { rows: attachments.map((attachment, index) => ({
        asset_version_id: attachment.asset_version_id, text_plain: index === 0 ? full : `DENIED_TYPED_SOURCE_BODY_${index}`,
        char_count: index === 0 ? full.length : 26, coverage_status: 'complete_for_request' })) }
      if (query.sql.includes('from "asset_processing_jobs"')) return { rows: [] }
      if (query.sql.includes('from "asset_versions" as "version"')) return { rows: attachments.map(attachment => ({
        id: attachment.asset_version_id, asset_id: attachment.ref_id, mime: 'application/pdf', status: 'ready',
        no_ai_usage: attachment.ref_id === id(3), asset_deleted_at: attachment.ref_id === id(4) ? human.created_at : null,
        version_deleted_at: attachment.ref_id === id(5) ? human.created_at : null })) }
      if (query.sql.includes('from "chat_threads"')) {
        expect(query.parameters).toContain(uploadScope.threadId); expect(query.parameters).toContain(uploadScope.tenantId)
        return { rows: [{ visibility: 'tenant' }] }
      }
      if (query.sql.includes('from "assets" as "asset"')) {
        // Compile the real canonical work-capture/shared-mail predicate, not a mock replacement.
        expect(query.sql).toContain('"asset"."tenant_id" =')
        expect(query.sql).toContain('"asset"."deleted_at" is null')
        expect(query.sql).toContain('"version"."deleted_at" is null')
        expect(query.sql).toContain('"asset"."no_ai_usage" =')
        expect(query.sql).toContain('"asset"."work_capture_id"')
        expect(query.sql).toContain('"asset"."owner_id"')
        expect(query.sql).toContain('email_attachment')
        expect(query.parameters).toContain(uploadScope.tenantId); expect(query.parameters).toContain(uploadScope.actorUserId)
        expect(query.parameters).toContain(id(11)); expect(query.parameters).toContain(false)
        // This synthetic source population supplies an own admitted file and own legacy ref;
        // omitted rows model private/shared-mail, no-AI, deletion, version loss and foreign-tenant denial.
        return { rows: denyAll ? [] : [{ asset_id: id(1), version_id: id(11) }, { asset_id: id(9), version_id: id(19) }] }
      }
      if (query.sql.includes('from "agent_session_run"')) return { rows: [{ id: id(104), tool_scope_snapshot_json: { tools: [] } }] }
      return { rows: [] }
    },
    streamQuery: async function* () { throw new Error('unused') },
  })
  const db = new Kysely<any>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: value => new PostgresIntrospector(value), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const owner = vi.spyOn(sharedVoice, 'loadSourceTurnOwnerPrompt').mockResolvedValue({ ownerPrefix: '' } as any)
  try {
    const load = (actorUserId: string | null = uploadScope.actorUserId) => loadChatUploads(db as never,
      { ...uploadScope, actorUserId }, [source] as any, new Set([source.id]))
    const uploads = await load()
    expect(uploads).toHaveLength(8)
    const admitted = uploads.find(upload => upload.asset_id === id(1))!
    expect(admitted).toMatchObject({ text_excerpt: full, excerpt_char_count: full.length,
      full_text_char_count: full.length, has_more: false, coverage_status: 'complete_for_request' })
    expect(uploads.find(upload => upload.asset_id === id(9))?.filename).toBe('Owned legacy reference')
    const blocked = uploads.filter(upload => upload.readiness === 'blocked')
    expect(blocked).toHaveLength(6)
    for (const upload of blocked) {
      expect(upload.source_text_hash).toBeUndefined()
      expect(upload).toMatchObject({ text_excerpt: null,
      audio: null, title: null, mime: null, excerpt_char_count: null, full_text_char_count: null,
      has_more: null, coverage_status: 'unavailable', error: { code: 'CHAT_UPLOAD_SOURCE_UNAVAILABLE' } })
    }
    const context = (chat_uploads: any[]): any => ({ tenantId: uploadScope.tenantId, thread: { id: uploadScope.threadId },
      loadedAt: human.created_at, messages: [source], transcript_messages: [], selected_tool_hints: [], chat_uploads,
      conversation_files: { status: 'available', files: [], unavailable_reference_count: 0 }, presentation_templates: { status: 'available', templates: [] },
      currentInteraction: null, user_language: undefined, chat_turn_id: id(105), chat_source_message_id: source.id,
      chat_capabilities: {}, mail_source_identities: [], workspace_identity_block: null, uconnector_connections: [],
      uconnector_connections_load_state: { status: 'not_loaded', reason: 'pending_chat_feedback' }, tool_broker_manifest: null })
    const project = (chat_uploads: any[]) => {
      const parts = splitChatPromptForAppendOnlyHistory(renderCanonicalAgentChatPrompt({ context: context(chat_uploads), toolDefinitions: [] }))
      return fromCanonicalAgentMessages([{ role: 'system', content: parts.prefix },
        { role: 'user', content: parts.context }, { role: 'user', content: source.content }], { toolReplayMode: 'strict_text_fallback' }).value
    }
    for (const workload of ['chat.utility', 'canonical_agent.chat']) {
      const firstRequest = JSON.stringify({ workload, messages: project(uploads) })
      expect(firstRequest).toContain('Exact owner clause')
      expect(firstRequest).not.toContain('DENIED_')
      expect(firstRequest).toContain('CHAT_UPLOAD_SOURCE_UNAVAILABLE')
      expect(firstRequest).toContain('<has_more>null</has_more>')
    }
    const noActor = await load(null)
    expect(noActor.every(upload => upload.readiness === 'blocked')).toBe(true)
    expect(JSON.stringify(project(noActor))).not.toContain('Exact owner clause')
    // Unchanged denied projections have no disclosed asset source to fabricate a proof for.
    // Their exact selectors/status are reread through this same canonical merged loader.
    denyAll = true
    const denied = await load()
    const deniedContext = context(denied)
    const marker = { role: 'user' as const, content: 'current context\n' + JSON.stringify(project(denied)) }
    const sourceIdentity = `chat_turn_context:${id(104)}:discovery`
    const binding = await captureChatPromptSourceBinding(db as never, { context: deniedContext, message: marker,
      sourceIdentity, tools: [], scope: { tenant_id: uploadScope.tenantId, actor_user_id: uploadScope.actorUserId,
        thread_id: uploadScope.threadId, session_id: id(106), run_id: id(104), turn_id: id(105), source_message_id: source.id } })
    expect(binding?.assets).toEqual([])
    const stored = { messages: [marker], message_metadata: [{ provenance: 'runtime_context', source_origin: 'runtime_transcript',
      source_run_ref: `agent_session_run:${id(104)}`, source_identity: sourceIdentity, prompt_source_binding: binding }] }
    expect((await revalidateChatPromptSourceBindings(db as never, { stored, messages: [source] as any,
      scope: { tenantId: uploadScope.tenantId, userId: uploadScope.actorUserId, threadId: uploadScope.threadId, sessionId: id(106) },
      identity: deniedContext, loadDiscovery: async () => deniedContext })).size).toBe(1)
  } finally { owner.mockRestore(); await db.destroy() }
})


describe('exact sent checkpoint already withholding an unavailable older summary', () => {
  const withheldCompaction = { block: { id: 'old-summary' }, reason: 'SOURCE_REVALIDATION_UNAVAILABLE' as const }
  const marker = { role: 'system', content: renderChatCompactionWithheldNotice(withheldCompaction.reason) }
  const markerMetadata = { provenance: 'runtime_diagnostic', source_origin: 'persisted_runtime_context',
    source_identity: 'context_block:old-summary:withheld' }
  const stored = { schema: 'sara.chat-sent-transcript.v1', thread_id: 'thread', actor_user_id: 'actor',
    system_prompt: 'stable original bytes', owner_prefix: '', tools: [], covered_step_ids: ['step'], run_ids: ['run'],
    messages: [marker, { role: 'user', content: human.content }],
    message_metadata: [markerMetadata, { provenance: 'user_authored', source_origin: 'persisted_chat_message', source_identity: 'chat_message:human' }],
    covered_messages: [{ id: human.id, fingerprint: chatMessageReplayFingerprint(human) }], compaction_generation: 1 }
  const authorization = { stored, threadId: 'thread', actorUserId: 'actor', generation: 1,
    messages: [human] as any[], runIds: new Set(['run']), stepIds: new Set(['step']) }
  const reuse = (checkpoint = stored, authorized = true, sourceResolutionBoundary = false) =>
    canReuseChatSentTranscriptCheckpoint({ stored: checkpoint, withheldCompaction,
      sentTranscriptAuthorized: authorized, sourceResolutionBoundary })

  it('reuses the complete already-withheld tape without changing one byte or ignoring a fresh boundary', () => {
    const before = JSON.stringify(stored)
    expect(isAuthorizedChatSentTranscript(authorization)).toBe(true)
    expect(reuse(stored, isAuthorizedChatSentTranscript(authorization))).toBe(true)
    expect(JSON.stringify(stored)).toBe(before)
    expect(reuse(stored, true, true)).toBe(false)
    expect(reuse(stored, false)).toBe(false)
  })

  it('refuses an original denied-summary carrier even beside a valid marker, and refuses forged or stale markers', () => {
    const originalCarrier = { ...stored, messages: [...stored.messages, { role: 'system', content: 'denied summary body' }],
      message_metadata: [...stored.message_metadata, { provenance: 'runtime_summary', source_origin: 'persisted_compaction_summary', source_identity: 'context_block:old-summary' }] }
    expect(reuse(originalCarrier)).toBe(false)
    expect(reuse({ ...stored, messages: stored.messages.slice(1), message_metadata: stored.message_metadata.slice(1) })).toBe(false)
    for (const patch of [{ provenance: 'runtime_context' }, { source_origin: 'runtime_transcript' },
      { source_identity: 'context_block:old-summary:source_revalidation:1' }, { source_identity: 'context_block:other:withheld' }]) {
      expect(reuse({ ...stored, message_metadata: [{ ...markerMetadata, ...patch }, stored.message_metadata[1]] })).toBe(false)
    }
    expect(reuse({ ...stored, messages: [{ ...marker, content: renderChatCompactionWithheldNotice('SOURCE_ACCESS_REVOKED') }, stored.messages[1]] })).toBe(false)
  })

  it('does not turn changed/revoked source messages, actor scope or lost step proof into an authorized tape', () => {
    for (const changed of [
      { ...authorization, actorUserId: 'other' },
      { ...authorization, messages: [{ ...human, content: 'edited source' }] },
      { ...authorization, messages: [{ ...human, ai_context_enabled: false }] },
      { ...authorization, stepIds: new Set<string>() },
      { ...authorization, runIds: new Set<string>() },
    ]) {
      expect(isAuthorizedChatSentTranscript(changed)).toBe(false)
      expect(reuse(stored, isAuthorizedChatSentTranscript(changed))).toBe(false)
    }
  })
})

it('4.21 replays only exact source-free typed deadline metadata, never hidden source data', async () => {
  const request = { domain: 'knowledge', read_mode: 'search', answer_contract: 'fact', question: 'TEST founding year?' }
  const outcome = { status: 'deadline', retryable: true, timeout_ms: 15000, cancellation: 'requested_not_confirmed' }
  const original = () => ({ broker_run_id: 'broker', trace_id: 'trace', capability: { id: 'workspace.read' },
    result: { status: 'partial', records: [], read_adapter_meta: { source_refs: [] as string[],
      coverage: { status: 'unknown', complete_for_request: false, negative_claims_allowed: false },
      limitations: ['The search did not finish.'], query_shape: 'knowledge.deadline_unserved',
      read_outcome: { ...outcome }, answerability: { answerability: 'INSUFFICIENT', reason_code: 'read_deadline_exceeded' } } },
    suggested_sources: [], tool_broker_session_id: 'broker-session' })
  const prepare = vi.spyOn(readProof, 'prepareReadSummaryProof').mockResolvedValue(null)
  const validate = vi.spyOn(readProof, 'validateReadSummaryProofs').mockResolvedValue(new Set())
  try {
    async function check(stored: unknown, sent: unknown = stored) {
      const where: unknown[][] = []
      const query: any = { select: () => query, where: (...args: unknown[]) => { where.push(args); return query },
        execute: async () => [{ id: 'step', run_id: 'run', tenant_id: 'tenant', session_id: 'session', tool_key: 'workspace_read',
          tool_call_id: 'read', result_status: 'success', result_json: { tool_result: stored }, normalized_input_json: request }] }
      const result = await revalidateCompactionReplayReads({ selectFrom: () => query } as any,
        { tenantId: 'tenant', userId: 'actor', threadId: 'thread', sessionId: 'session' },
        [{ role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'workspace_read', tool_use_id: 'read', status: 'success', payload: request, result: sent }) }])
      expect(where).toContainEqual(['tenant_id', '=', 'tenant'])
      expect(where).toContainEqual(['session_id', '=', 'session'])
      return result
    }
    expect((await check(original())).deniedIds.size).toBe(0)
    expect(prepare).not.toHaveBeenCalled()
    for (const update of [
      { status: 'not_a_canonical_outcome' }, { timeout_ms: -1 }, { required_next_domain: 'private_provider_path' },
      { hidden_record: { text: 'UNAUTHORIZED_SOURCE_TEXT' } },
    ]) {
      const body = original(); Object.assign(body.result.read_adapter_meta.read_outcome, update)
      expect((await check(body)).deniedIds.has('read')).toBe(true)
    }
    const backed = original(); backed.result.read_adapter_meta.source_refs.push('atomic_unit:backing-source')
    expect((await check(backed)).deniedIds.has('read')).toBe(true)
    const changed = original(); changed.result.read_adapter_meta.read_outcome.timeout_ms = 16000
    expect((await check(original(), changed)).deniedIds.has('read')).toBe(true)
  } finally { prepare.mockRestore(); validate.mockRestore() }
})

describe('knowledge continuation transcript window', () => {
  const at = (iso: string) => ({ created_at: new Date(iso) })
  const rows = [
    at('2026-12-11T09:56:41Z'), at('2026-12-11T09:58:33Z'), at('2026-12-11T10:31:21Z'),
    at('2026-12-11T10:32:37Z'),
  ]

  it('keeps the source message, its answer and the same-turn rows only', () => {
    const scope = scopeTranscriptRowsFrom(rows, rows[2]!.created_at)
    expect(scope.rows).toEqual(rows.slice(2))
    expect(scope.omitted).toBe(2)
  })

  it('is a no-op without a floor and counts every omitted row', () => {
    expect(scopeTranscriptRowsFrom(rows, null)).toEqual({ rows, omitted: 0 })
    expect(scopeTranscriptRowsFrom(rows, new Date('2030-01-01T00:00:00Z'))).toEqual({ rows: [], omitted: 4 })
  })
})
