import { withStepTimings } from './stepTimings'
import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
const ports = vi.hoisted(() => ({ prepare: vi.fn(), generate: vi.fn(), validate: vi.fn(), sourceStatuses: null as null | Map<string, Map<string, string>>, authority: vi.fn(), intervention: vi.fn().mockResolvedValue(undefined) }))
// Intervention transaction joins have their own unit tests; this fixture owns checkpoints.
vi.mock('./harnessInterventions', async () => ({ ...await vi.importActual('./harnessInterventions'),
  persistHarnessIntervention: ports.intervention }))
vi.mock('./readWorkingSummary', async () => ({ ...await vi.importActual('./readWorkingSummary'),
  prepareReadSummaryProof: ports.prepare, generateReadWorkingNotes: ports.generate,
  validateReadSummaryProofs: ports.validate,
  validateReadSummaryProofsDetailed: async (...args: unknown[]) => ({ valid: await ports.validate(...args), sources: ports.sourceStatuses ?? new Map() }),
  assertReadSummaryChatAuthority: ports.authority }))
vi.mock('../tools/executor/sourceDetailTools', () => ({ resolveAssetAccess: async () => ({}), assetAccessFilter: () => true }))
vi.mock('../../../services/atomic-units/AtomicContextService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../services/atomic-units/AtomicContextService')>(),
  createAtomicContextSourceDisclosureSnapshotReader: () => vi.fn() }))
vi.mock('../../../services/atomic-units/AtomicUnitProductionRuntime', () => ({ getAtomicUnitProductionRuntime: () => ({
  compaction: { compact: async (input: any) => ({ primary: 'legacy', content: input.legacy_compact() }) },
}) }))
import { prepareMainReadNotes, consumeMainReadNotes, compactChatReadRound, createCanonicalAgentToolReferenceStore, revalidateTranscriptSources, pushLoopMessage, frozenChatSegmentArchive, refreshChatHistoryAtAuthorizationBoundary } from './loopPromptCompaction'
import { issuedReadReferences, readSummaryHash, readSummaryLeaves, readSummaryMarker, rewriteReadSummaryMessages } from './readWorkingSummary'

import { resolveContextBudgetPolicy } from './contextBudget'
import { fromCanonicalAgentMessages, projectProviderProtocolStateForTarget } from '../../../ai-runtime/messages'
import { getProviderAdapter } from '../../../ai-runtime/adapters'

const asset = '11111111-1111-4111-8111-111111111111', step = '22222222-2222-4222-8222-222222222222'
const body = 'COMPLETE ORIGINAL READ BODY; NEVER SILENTLY DELETE'
function fixture(readBody = body) {
  const rows: any[] = [], operations: string[] = []
  const row = { id: step, run_id: 'run', result_json: { tool_result: body } }
  const db: any = {
    cas: true, selectFrom: () => { const q: any = { select: () => q, where: () => q, execute: async () => [{ id: asset, no_ai_usage: false }] }; return q },
    transaction: () => ({ execute: async (fn: any) => fn(db) }),
    updateTable: (table: string) => { operations.push(`update:${table}`); const q: any = { set: () => q, where: () => q, returning: () => q, executeTakeFirst: async () => db.cas ? { id: 'session' } : null }; return q },
    insertInto: (table: string) => { operations.push(`insert:${table}`); const q: any = { values: (value: any) => { rows.push(value); return q }, execute: async () => [] }; return q },
  }
  const state: any = { sourceType: 'chat', messages: [], messageCompactionMetadata: new WeakMap(),
    context: { tenantId: 'tenant', thread: { id: 'thread' }, task: { id: 'task' }, chat_turn_id: 'turn', chat_source_message_id: 'message',
      compaction_revalidation_scope: { tenant_id: 'tenant', thread_id: 'thread', actor_user_id: 'actor' },
      messages: [{ id: 'message', role: 'user', content: 'Summarize each source independently.', ai_context_enabled: true, created_at: new Date('2026-10-17T08:00:00Z') }] },
    session: { id: 'session', compaction_generation: 0 }, run: { id: 'run', tenant_id: 'tenant' }, baseSystemPrompt: 'SARA', systemPrompt: 'SARA',
    atomicContextItems: [], verifiedFactsBundle: [], runtimeToolIntentPrompt: null, openQuestions: [], dependencyWaits: [],
    referenceStore: createCanonicalAgentToolReferenceStore(), emittedRuntimeDiagnosticKeys: new Set(), toolCallsExecuted: 2,
    contextBudgetPolicy: resolveContextBudgetPolicy({ capability: { contextWindow: 1000000 } } as never) }
  pushLoopMessage(state, { role: 'user', content: 'Summarize each source independently.' }, 'user_authored', { source_identity: 'chat_message:message', source_origin: 'persisted_chat_message' })
  pushLoopMessage(state, { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [{ tool_use_id: 'outer', tool: 'workspace_read', payload: { reads: [{ domain: 'document' }] } }] }) }, 'structured_tool_call')
  pushLoopMessage(state, { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [{ tool_use_id: 'outer', tool: 'workspace_read', status: 'error', result: JSON.stringify({ reads: [
    { read_id: 'outer/read/0', payload: { domain: 'document' }, status: 'success', result: JSON.stringify({ broker_run_id: 'canonical-issued', result: { records: [{ ref: `asset:${asset}`, text_exact: readBody }], provenance: { source_refs: [`asset:${asset}`] } } }) },
    { read_id: 'outer/read/1', status: 'error', result: { error: 'UNCHANGED FAILED SIBLING' } },
  ] }) }] }) }, 'structured_tool_result')
  ports.prepare.mockImplementation(async (_db, scope, runId, leaf) => ({ id: 'a'.repeat(64), scope, step_id: step, run_id: runId,
    tool_call_id: leaf.id, tool: leaf.tool, request: leaf.request, original_hash: readSummaryHash(typeof leaf.original === 'string' ? JSON.parse(leaf.original) : leaf.original),
    sources: issuedReadReferences(leaf.original)!.map(ref => ({ ref, snapshot: {} })) }))
  ports.validate.mockImplementation(async (_db, _scope, proofs) => new Set(proofs.map((proof: any) => proof.id)))
  ports.generate.mockImplementation(async input => { await input.beforeEgress(); return new Map(input.reads.map((read: any) => [read.proof.tool_call_id,
    read.proof.sources.map((source: any) => ({ source_ref: source.ref, notes: 'Private source-specific working note, with a literal segment mark [00:10:03].' }))])) })
  ports.sourceStatuses = null
  ports.authority.mockResolvedValue(undefined)
  return { state, db, rows, operations, row }
}

beforeEach(() => vi.clearAllMocks())
it.each(['source_stale', 'dependency_stale', 'dependency_withheld'] as const)('retains only authorized stale notes across repeated dispatch validation: %s', async scenario => {
  const f = fixture()
  await compactChatReadRound(f.state, f.db, [], async () => {})
  const proof = f.state.context.read_summary_proofs[0]
  expect(proof).toBeDefined()
  ports.validate.mockResolvedValue(new Set())
  const dependency = { ...proof, id: 'b'.repeat(64), tool_call_id: 'earlier-dependency' }
  const sourceStatus = scenario === 'source_stale' ? 'stale' : 'current'
  ports.sourceStatuses = new Map([[proof.id, new Map([[`asset:${asset}`, sourceStatus]])]])
  if (scenario !== 'source_stale') {
    f.state.context.read_summary_proofs.push(dependency)
    const leaf = readSummaryLeaves(f.state.messages)[0]
    const original = typeof leaf.original === 'string' ? JSON.parse(leaf.original) : leaf.original
    original.result.working_summary.dependency_proof_ids.push(dependency.id)
    f.state.messages = rewriteReadSummaryMessages(f.state.messages, new Map([[leaf.id, original]]))
    ports.validate.mockResolvedValue(new Set([proof.id]))
    ports.sourceStatuses.set(dependency.id, new Map([[`asset:${asset}`, scenario === 'dependency_stale' ? 'stale' : 'withheld']]))
  }
  await revalidateTranscriptSources(f.state, f.db)
  let result = JSON.stringify(f.state.messages)
  if (scenario === 'dependency_withheld') {
    expect(result).toContain('READ_SUMMARY_SOURCE_UNAVAILABLE')
    expect(result).not.toContain('Private source-specific working note')
    return
  }
  expect(result).toContain('Private source-specific working note')
  expect(result).toContain('stale_source_refs')
  expect(result).not.toContain('READ_SUMMARY_SOURCE_UNAVAILABLE')
  expect(f.state.context.read_summary_proofs).toContain(proof)
  await revalidateTranscriptSources(f.state, f.db)
  result = JSON.stringify(f.state.messages)
  expect(result).toContain('Private source-specific working note')
  expect(result).not.toContain('READ_SUMMARY_SOURCE_UNAVAILABLE')
  expect(ports.generate).toHaveBeenCalledOnce()
})

describe('read-round checkpoint lifecycle', () => {

  it.each([
    { domain: 'knowledge', field: 'assertion_json', record: { ref: `atomic_unit:${asset}`, assertion_json: body, source_refs: ['S1'] },
      meta: { atomic_window: { sources: { S1: { source_ref: `email_message:${asset}` } } } } },
    { domain: 'knowledge', field: 'summary_short', record: { ref: 'K1', summary_short: body, source_ref: 'S1', excerpt_openings: [body] },
      meta: { historical_window: { sources: { S1: { source_ref: `email_message:${asset}` } } } } },
    { domain: 'email', field: 'body_text', record: { ref: `email_message:${asset}`, body_text: body, body_source: 'body_clean_text', attachment_detail: [] }, meta: {} },
    { domain: 'document', field: 'extracted_text', record: { ref: `asset:${asset}`, extracted_text: body,
      extracted_text_version_id: asset, extracted_text_content_hash: 'retained-hash', extracted_text_range: { start: 0, end: body.length, total_characters: body.length, has_more: false } }, meta: {} },
  ])('activates the existing checkpoint for string-valued canonical $domain/$field native results', async example => {
    // Redacted record/envelope keys from the actual swap128 recovery, not real source facts.
    // The populated document case covers its canonical field; measured audio derivatives were null.
    const f = fixture(), carrier = JSON.parse(f.state.messages[2].content), group = JSON.parse(carrier.tool_results[0].result)
    const result = { broker_run_id: asset, result: { status: 'partial', records: [example.record], read_adapter_meta: example.meta,
      coverage: { has_more: true, negative_claims_allowed: false } } }
    group.reads[0].payload = example.domain === 'knowledge'
      ? example.field === 'assertion_json'
        ? { domain: 'knowledge', read_mode: 'object', object_type: 'contact', record_ref: `contact:${asset}` }
        : { domain: 'knowledge', read_mode: 'search', question: 'The complete current request.' }
      : example.domain === 'email'
        ? { domain: 'email', read_mode: 'thread', thread_ref: `email_thread:${asset}` }
        : { domain: 'document', read_mode: 'detail', record_ref: `asset:${asset}` }
    group.reads[0].result = JSON.stringify(result)
    const exactOriginal = group.reads[0].result
    carrier.tool_results[0].result = JSON.stringify(group)
    f.state.messages[2].content = JSON.stringify(carrier)
    await compactChatReadRound(f.state, f.db, [], async () => {})
    expect(ports.generate).toHaveBeenCalledOnce()
    expect(ports.generate.mock.calls[0]![0].reads[0].result).toBe(exactOriginal)
    expect(f.rows).toHaveLength(1)
    const rewritten = JSON.parse(JSON.parse(f.state.messages[2].content).tool_results[0].result)
    expect(typeof rewritten.reads[0].result).toBe('string')
    const compacted = JSON.parse(rewritten.reads[0].result)
    expect(compacted.result.records[0][example.field]).toMatchObject({ compacted: true })
    expect(compacted.result.read_adapter_meta).toEqual(example.meta)
    expect(compacted.result.coverage).toEqual(result.result.coverage)
    expect(rewritten.reads[1].result).toEqual({ error: 'UNCHANGED FAILED SIBLING' })
    expect(compacted.result.working_summary.reread.verification).toContain('pinned original')
  })

  it('compacts proven swap129 body_preview leaves without metadata/unproven siblings entering utility or checkpoint state', async () => {
    const f = fixture(), carrier = JSON.parse(f.state.messages[2].content), group = JSON.parse(carrier.tool_results[0].result)
    const envelope = (records: any[]) => JSON.stringify({ broker_run_id: asset, result: { status: 'partial', records,
      read_adapter_meta: { coverage: { has_more: true }, continuation: { supported: true, token: 'unchanged-signed-cursor' } } } })
    // Canonical populated record/array shapes from both frozen swap129 native+durable carriers.
    const entry = (index: number, domain: string, records: any[]) => ({ read_id: `outer/read/${index}`, index,
      payload: { domain, read_mode: domain === 'email' ? 'detail' : 'object', record_ref: `email_message:${asset}` },
      status: 'success', result: envelope(records) })
    const metadata = entry(0, 'email', [{ ref: `email_message:${asset}`, message_id: asset, thread_ref: `email_thread:${asset}`,
      subject: 'UNPROVED METADATA TITLE', has_attachments: true, attachment_count: 1,
      attachments: [{ ref: `email_attachment:${asset}`, filename: 'UNPROVED ATTACHMENT LABEL' }], attachments_has_more: false }])
    const knowledge = entry(1, 'knowledge', [{ ref: `atomic_unit:${asset}`, assertion_json: 'UNPROVED ATOMIC BODY', source_refs: [`email_message:${asset}`], full_record_cursor_suffix: 'suffix' }])
    const email = entry(2, 'email', [{ ref: `email_message:${asset}`, message_id: asset, subject: 'PROVEN EMAIL',
      body_preview: body, body_source: 'body_clean_text', body_truncated: true, body_chars: body.length,
      quoted_text_removed: false, attachments: [], attachments_has_more: false, inline_attachments_excluded_count: 0 }])
    const unavailable = entry(3, 'email', [{ ref: `email_message:${asset}`, subject: 'UNPROVED DETAIL TITLE', body_preview: 'UNPROVED DETAIL BODY',
      attachments: [{ ref: `email_attachment:${asset}`, filename: 'UNPROVED DETAIL ATTACHMENT' }] }])
    group.reads = [metadata, knowledge, email, unavailable, { ...group.reads[1], read_id: 'outer/read/4' }]
    carrier.tool_results[0].result = JSON.stringify(group)
    f.state.messages[2].content = JSON.stringify(carrier)
    const durableOriginal = f.state.messages[2].content, prepare = ports.prepare.getMockImplementation()!
    ports.prepare.mockImplementation((db, scope, run, leaf) => leaf.id === email.read_id ? prepare(db, scope, run, leaf) : null)
    await compactChatReadRound(f.state, f.db, [], async () => {})
    expect(ports.prepare.mock.calls.map(call => call[3].id)).toEqual([knowledge.read_id, email.read_id, unavailable.read_id])
    expect(ports.generate).toHaveBeenCalledOnce()
    const input = ports.generate.mock.calls[0]![0]
    expect(input.reads).toHaveLength(1)
    expect(input.reads[0].result).toBe(email.result)
    expect(JSON.stringify(input)).not.toContain('UNPROVED')
    expect(JSON.stringify(f.rows[0].metadata.preserved_tail)).not.toContain('UNPROVED')
    expect(JSON.stringify(f.rows[0].metadata.preserved_tail)).toContain('read_source_not_in_private_state')
    expect(JSON.stringify(f.rows[0].metadata.preserved_tail)).toContain('UNCHANGED FAILED SIBLING')
    const rewritten = JSON.parse(JSON.parse(f.state.messages[2].content).tool_results[0].result)
    expect(rewritten.reads[0]).toEqual(metadata)
    expect(rewritten.reads[1]).toEqual(knowledge)
    expect(rewritten.reads[3]).toEqual(unavailable)
    expect(JSON.parse(rewritten.reads[2].result).result.records[0]).toMatchObject({ body_preview: { compacted: true }, body_truncated: true, body_chars: body.length })
    expect(durableOriginal).toContain('UNPROVED ATOMIC BODY')
    expect(durableOriginal).toContain(body)
    expect(f.rows).toHaveLength(1)
    expect(f.state.context.read_summary_proofs).toHaveLength(1)
  })

  it('runs at the first completed proven body checkpoint, without waiting for a later round number', async () => {
    const f = fixture(), completeReadRound = f.state.messages.slice(1)
    f.state.messages.splice(1)
    pushLoopMessage(f.state, { role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'workspace_read',
      tool_use_id: 'first-metadata', payload: { domain: 'email' }, status: 'success',
      result: JSON.stringify({ result: { records: [{ ref: `email_message:${asset}`, subject: 'Metadata only.' }] } }) }) }, 'structured_tool_result')
    await compactChatReadRound(f.state, f.db, [], async () => {})
    expect(ports.prepare).not.toHaveBeenCalled()
    expect(ports.generate).not.toHaveBeenCalled()
    expect(f.rows).toHaveLength(0)
    f.state.messages.push(...completeReadRound)
    f.state.toolCallsExecuted += 1
    await compactChatReadRound(f.state, f.db, [], async () => {})
    expect(ports.generate).toHaveBeenCalledOnce()
    expect(f.rows).toHaveLength(1)
    expect(f.state.session.compaction_generation).toBe(1)
    expect(readSummaryLeaves(f.state.messages).some(leaf => readSummaryMarker(leaf.original))).toBe(true)
  })

  it('commits notes through existing CAS before swapping native transcript, preserving errors and exact recovery', async () => {
    const f = fixture(), original = f.state.messages[2].content
    await compactChatReadRound(f.state, f.db, [], async () => {})
    expect(f.rows).toHaveLength(1)
    expect(f.state.session.compaction_generation).toBe(1)
    expect(readSummaryMarker(readSummaryLeaves(f.state.messages)[0]!.original)?.sources).toHaveLength(1)
    expect(JSON.stringify(f.state.messages)).not.toContain(body)
    expect(JSON.stringify(f.rows[0].metadata.preserved_tail)).toContain('UNCHANGED FAILED SIBLING')
    expect(original).toContain(body)
    expect(f.operations).toEqual(['update:agent_session', 'insert:agent_session_context_block'])
    const recovery = f.rows[0].metadata.context_delivery_manifest.items.filter((item: any) => item.refs.includes(`agent_session_step:${step}`))
    expect(recovery).toHaveLength(1)
    expect(recovery[0].recovery.ref).toBe(`agent_session_step:${step}`)
    const input = ports.generate.mock.calls[0]![0]
    expect(JSON.stringify(input.priorState.transcript)).toContain('UNCHANGED FAILED SIBLING')
    expect(JSON.stringify(input.priorState.transcript)).toContain('full_read_supplied_separately')
    expect(JSON.stringify(input.priorState.transcript)).not.toContain(body)
    expect(JSON.stringify(input.reads)).toContain(body)
  })

  it.each(['invalid_output', 'checkpoint_conflict'] as const)('retains originals and emits explicit skip on %s', async reason => {
    const f = fixture(), before = f.state.messages.map((message: any) => message.content)
    if (reason === 'invalid_output') ports.generate.mockResolvedValue(null)
    else f.db.cas = false
    await compactChatReadRound(f.state, f.db, [], async () => {})
    expect(f.rows).toHaveLength(0)
    expect(f.state.session.compaction_generation).toBe(0)
    expect(f.state.messages.slice(0, 3).map((message: any) => message.content)).toEqual(before)
    expect(f.state.messages.at(-1).content).toContain('READ COMPACTION SKIPPED')
  })

  it('lets cancellation win after model output, with no late checkpoint or transcript mutation', async () => {
    const f = fixture(); let cancelled = false
    ports.generate.mockImplementation(async input => { await input.beforeEgress(); cancelled = true; return new Map() })
    await expect(compactChatReadRound(f.state, f.db, [], async () => { if (cancelled) throw Error('cancelled') })).rejects.toThrow('cancelled')
    expect(f.rows).toHaveLength(0)
    expect(f.state.session.compaction_generation).toBe(0)
    expect(f.state.messages[2].content).toContain(body)
  })

  it('withholds a revoked/revised source from MAIN after generation without deleting the durable original', async () => {
    const f = fixture()
    ports.generate.mockImplementation(async input => { await input.beforeEgress(); ports.validate.mockResolvedValue(new Set()); return new Map() })
    await compactChatReadRound(f.state, f.db, [], async () => {})
    expect(f.rows).toHaveLength(0)
    expect(JSON.stringify(f.state.messages)).not.toContain(body)
    expect(JSON.stringify(f.state.messages)).toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
    expect(f.row.result_json.tool_result).toBe(body)
  })
})


describe('MAIN-owned source working notes', () => {
  it('uses the same MAIN output at the existing checkpoint without a utility model request', async () => {
    const f = fixture(body.repeat(500)), original = f.state.messages[2].content
    const dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    expect(dispatch).not.toBeNull()
    expect(dispatch!.prompt).toContain('same')
    expect(dispatch!.prompt).toContain('outer/read/0')
    expect(dispatch!.prompt).toContain('targeted governed original reread')
    expect(dispatch!.prompt).not.toContain('a'.repeat(64))
    await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, { reads: [{ read_id: 'outer/read/0', sources: [
      { source_ref: `asset:${asset}`, notes: 'Source-specific note; a pinned version UUID may occur in source text.' },
    ] }] })
    expect(ports.generate).not.toHaveBeenCalled()
    expect(f.rows).toHaveLength(1)
    expect(f.rows[0].metadata.read_summary_kind).toBe('model_written')
    expect(f.rows[0].metadata.input_accounting).toContain('no separate model request')
    expect(f.rows[0].metadata.read_summary_proofs).toHaveLength(1)
    const leaf = readSummaryLeaves(f.state.messages)[0]!
    expect(readSummaryMarker(leaf.original)?.dependency_proof_ids).toEqual(['a'.repeat(64)])
    expect(f.state.messages[2].content).toContain('UNCHANGED FAILED SIBLING')
    expect(original).toContain(body)
    expect(f.row.result_json.tool_result).toBe(body)
  })
  it('projects consumed proven originals on invalid notes, retaining unproved bodies in full', async () => {
    const f = fixture(body.repeat(500)), before = f.state.messages[2].content
    const dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, { reads: [{ read_id: 'forged', sources: [] }] })
    expect(f.rows).toHaveLength(1)
    expect(f.rows[0].metadata.read_summary_kind).toBe('read_reference')
    expect(ports.intervention).toHaveBeenCalledWith(f.db, expect.objectContaining({
      tenantId: 'tenant', sessionId: 'session', runId: 'run', reason: 'read_reference_projection',
      checkpointId: f.rows[0].id,
      sizeBefore: f.rows[0].metadata.estimated_prompt_tokens_before_compaction,
      sizeAfter: f.rows[0].metadata.estimated_prompt_tokens_after_compaction,
    }))
    expect(f.rows[0].metadata.context_budget_report).toMatchObject({ replacement_kind: 'pointers',
      configured_threshold_tokens: f.state.contextBudgetPolicy.compressionTriggerTokens,
      effective_threshold_tokens: f.state.contextBudgetPolicy.effectivePromptTriggerTokens,
      size_counting_source: 'estimate', count_before: {
        source: 'estimate', inputTokens: f.rows[0].metadata.estimated_prompt_tokens_before_compaction,
        cachedInputTokens: null, newInputTokens: null,
      }, estimated_after_compaction: f.rows[0].metadata.estimated_prompt_tokens_after_compaction })
    expect(readSummaryMarker(readSummaryLeaves(f.state.messages)[0]!.original)?.original_body_delivery).toBe('consumed_full_read_now_reference_and_excerpt')
    expect(before).toContain(body)
    const projected = f.state.messages[2].content
    ports.prepare.mockResolvedValue(null)
    expect(await prepareMainReadNotes(f.state, f.db, async () => {})).toBeNull()
    expect(f.state.messages[2].content).toBe(projected)
    expect(ports.generate).not.toHaveBeenCalled()
  })
  it('discards notes if a dependency changes after MAIN and preserves the original source', async () => {
    const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    ports.validate.mockResolvedValue(new Set())
    await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, { reads: [{ read_id: 'outer/read/0', sources: [{ source_ref: `asset:${asset}`, notes: 'private' }] }] })
    expect(f.rows).toHaveLength(0)
    expect(f.row.result_json.tool_result).toBe(body)
    expect(ports.generate).not.toHaveBeenCalled()
  })
})


it('does not require a notes retry or another model call to reference a consumed full read', async () => {
  const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
  await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined,
    { reason: 'missing_field', field_count: 0, non_null_count: 0 })
  expect(f.rows).toHaveLength(1)
  expect(f.rows[0].metadata.read_summary_kind).toBe('read_reference')
  expect(f.state.messages.some((message: any) => message.content.startsWith('[PRIVATE RUNTIME OUTPUT CONTRACT ERROR]'))).toBe(false)
  expect(readSummaryMarker(readSummaryLeaves(f.state.messages)[0]!.original)?.sources).toEqual([])
  expect(ports.generate).not.toHaveBeenCalled()
  const before = f.state.messages.length
  await consumeMainReadNotes(f.state, f.db, [], async () => {}, null, undefined,
    { reason: 'missing_field', field_count: 0, non_null_count: 0 })
  expect(f.state.messages).toHaveLength(before)
})


it('keeps a short complete read unchanged when its serialized reference would be larger, without checkpoint counts or markers', async () => {
  const f = fixture(), before = JSON.stringify(f.state.messages)
  const dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
  expect(dispatch).not.toBeNull()
  await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
  expect(JSON.stringify(f.state.messages.slice(0, 3))).toBe(before)
  expect(f.state.messages[3].content).toContain('skipped_reference_not_smaller_originals_retained')
  expect(f.rows).toHaveLength(0)
  expect(f.state.session.compaction_generation).toBe(0)
  expect(readSummaryMarker(readSummaryLeaves(f.state.messages)[0]!.original)).toBeNull()
  expect(ports.generate).not.toHaveBeenCalled()
})


describe('read-summary phase timing metadata', () => {
  it('emits one bounded timing entry for prepare/consume without source bodies, selectors or proof values', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const f = fixture(body.repeat(500))
      const persisted: Record<string, number> = {}
      await withStepTimings(persisted, async () => {
        const dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
        await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
      })
      expect(persisted['turn.read_summary.prepare_main.elapsed_ms']).toBeGreaterThanOrEqual(0)
      expect(persisted['turn.read_summary.consume_main.checkpoint_persist_calls']).toBe(1)
      expect(Object.values(persisted).every(Number.isFinite)).toBe(true)
      for (const excluded of [body, asset, step, 'outer/read/0', 'a'.repeat(64)])
        expect(JSON.stringify(persisted)).not.toContain(excluded)
      const timings = log.mock.calls.map(call => call[1]).filter(value => value?.event === 'read_summary_phase_timing')
      expect(timings.map(value => value.phase)).toEqual(['prepare_main', 'consume_main'])
      expect(timings.map(value => value.outcome)).toEqual(['prepared', 'completed'])
      expect(timings[1].phases.checkpoint_persist.calls).toBe(1)
      expect(timings[1].phases.projection.calls).toBe(2)
      for (const value of timings) {
        expect(value.elapsed_ms).toBeGreaterThanOrEqual(0)
        expect(Object.keys(value).sort()).toEqual(['elapsed_ms', 'event', 'generation', 'outcome', 'phase', 'phases', 'run_id', 'session_id', 'tenant_id', 'tool_calls_executed'].sort())
        for (const phase of Object.values(value.phases) as Array<{elapsed_ms: number; calls: number}>) {
          expect(Object.keys(phase).sort()).toEqual(['calls', 'elapsed_ms'])
          expect(phase.elapsed_ms).toBeGreaterThanOrEqual(0)
          expect(phase.calls).toBeGreaterThan(0)
        }
        const serialized = JSON.stringify(value)
        for (const excluded of [body, asset, step, 'outer/read/0', 'a'.repeat(64)]) expect(serialized).not.toContain(excluded)
      }
      expect(f.rows).toHaveLength(1)
      expect(ports.generate).not.toHaveBeenCalled()
    } finally { log.mockRestore() }
  })

  it('times early exits and preserves cancellation and logging-failure behavior', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const f = fixture()
      await consumeMainReadNotes(f.state, f.db, [], async () => {}, null, undefined)
      expect(log.mock.calls.at(-1)?.[1]).toMatchObject({phase: 'consume_main', outcome: 'no_dispatch', phases: {}})
      const cancelled = new Error('cancelled')
      await expect(prepareMainReadNotes(f.state, f.db, async () => { throw cancelled })).rejects.toBe(cancelled)
      expect(log.mock.calls.at(-1)?.[1]).toMatchObject({phase: 'prepare_main', outcome: 'error'})
      expect(f.rows).toHaveLength(0)
      log.mockImplementation(() => { throw new Error('log sink unavailable') })
      await expect(consumeMainReadNotes(f.state, f.db, [], async () => {}, null, undefined)).resolves.toBeUndefined()
    } finally { log.mockRestore() }
  })

  it('measures durable-step rereads even when the original read rejects, without changing fingerprints', async () => {
    const actual = await vi.importActual<typeof import('./readWorkingSummary')>('./readWorkingSummary')
    const timing: import('./readWorkingSummary').ReadSummaryTiming = {}
    const failed = new Error('original read failure'), q: any = {
      select: () => q, where: () => q, executeTakeFirst: async () => { throw failed },
    }
    const f = fixture(), leaf = readSummaryLeaves(f.state.messages)[0]!
    await expect(actual.prepareReadSummaryProof({selectFrom: () => q} as any,
      {tenantId: 'tenant', userId: 'actor', sessionId: 'session', threadId: 'thread'}, 'run', leaf, timing)).rejects.toBe(failed)
    expect(timing.step_read?.calls).toBe(1)
    expect(timing.proof_prepare?.calls).toBe(1)
    expect(actual.readSummaryHash({proof: 'inert fixture'}, timing)).toBe(actual.readSummaryHash({proof: 'inert fixture'}))
    expect(timing.fingerprint?.calls).toBe(1)
  })
})


describe('current MAIN dispatch proof reuse', () => {
  function editReads(f: ReturnType<typeof fixture>, edit: (reads: any[]) => void) {
    const carrier = JSON.parse(f.state.messages[2].content), group = JSON.parse(carrier.tool_results[0].result)
    edit(group.reads)
    carrier.tool_results[0].result = JSON.stringify(group)
    f.state.messages[2].content = JSON.stringify(carrier)
  }
  function changeBody(read: any, text = 'NEW AFTER DISPATCH') {
    const result = JSON.parse(read.result)
    result.result.records[0].text_exact = text
    read.result = JSON.stringify(result)
  }
  function freshChecks() { return ports.validate.mock.calls.filter(call => call[2].length > 0) }

  it('reuses the frozen proof without another preparation and keeps both fresh validation passes', async () => {
    const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    expect(ports.prepare).toHaveBeenCalledOnce()
    ports.prepare.mockClear(); ports.validate.mockClear()
    await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
    expect(ports.prepare).not.toHaveBeenCalled()
    expect(freshChecks()).toHaveLength(2)
    for (const call of freshChecks()) expect(call[2]).toBe(dispatch!.dependencies)
    expect(f.rows).toHaveLength(1)
    expect(f.rows[0].metadata.read_summary_proofs).toEqual(dispatch!.dependencies)
    expect(f.state.context.sent_transcript_source_resolution_boundary).not.toBe(true)
  })

  it.each(['rights', 'admission', 'source_generation', 'durable_step', 'disclosure_receipt', 'database_unknown'])(
    'withholds the exact frozen body when the first fresh check rejects %s', async reason => {
      const f = fixture(body.repeat(500))
      editReads(f, reads => { reads[0].payload = { domain: 'document', read_mode: 'detail', record_ref: `asset:${asset}` } })
      const dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
      ports.prepare.mockClear()
      ports.validate.mockImplementation(async (_db, _scope, proofs) => {
        if (proofs.length && reason === 'database_unknown') throw new Error('metadata read unavailable')
        return new Set()
      })
      await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
      const leaf = readSummaryLeaves(f.state.messages)[0]!, result = JSON.parse(String(leaf.original))
      expect(result).toMatchObject({ error: { code: 'READ_SOURCE_REVALIDATION_UNAVAILABLE' },
        coverage: { status: 'unknown', reason: 'current_source_access_or_revision_not_proven' },
        original_retained: { step_id: step } })
      expect(leaf.request).toEqual(dispatch!.prepared[0].leaf.request)
      expect(leaf.request.record_ref).toBe(`asset:${asset}`)
      expect(f.state.messages[2].content).not.toContain(body)
      expect(f.state.messages[2].content).toContain('UNCHANGED FAILED SIBLING')
      expect(f.state.messages.at(-1).content).toContain('READ SOURCES WITHHELD')
      expect(f.state.messages.at(-1).content).not.toContain('original read bodies remain in context')
      expect(f.row.result_json.tool_result).toBe(body)
      expect(f.rows).toHaveLength(0)
      expect(f.state.context.sent_transcript_source_resolution_boundary).toBe(true)
      expect(ports.prepare).not.toHaveBeenCalled()
    }
  )

  it.each(['revoked', 'database_unknown'])('withholds on a failed second fresh check: %s', async reason => {
    const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    let checks = 0
    ports.validate.mockClear()
    ports.validate.mockImplementation(async (_db, _scope, proofs) => {
      if (!proofs.length) return new Set()
      if (++checks === 2) {
        if (reason === 'database_unknown') throw new Error('current metadata unavailable')
        return new Set()
      }
      return new Set(proofs.map((proof: any) => proof.id))
    })
    await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
    expect(freshChecks()).toHaveLength(2)
    expect(f.state.messages[2].content).toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
    expect(f.state.messages[2].content).not.toContain(body)
    expect(f.rows).toHaveLength(0)
  })

  it('never prepares or consumes a new leaf introduced after the frozen dispatch', async () => {
    const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    editReads(f, reads => { reads.push({ ...reads[0], read_id: 'outer/read/new' }) })
    ports.prepare.mockClear(); ports.validate.mockClear()
    await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
    const leaves = readSummaryLeaves(f.state.messages)
    expect(readSummaryMarker(leaves[0].original)).not.toBeNull()
    expect(leaves[1].id).toBe('outer/read/new')
    expect(readSummaryMarker(leaves[1].original)).toBeNull()
    expect(String(leaves[1].original)).toContain(body)
    expect(freshChecks()).toHaveLength(2)
    expect(ports.prepare).not.toHaveBeenCalled()
  })

  it.each(['before_consume', 'first_validation', 'second_validation'])(
    'does not consume or overwrite a changed frozen leaf at %s', async boundary => {
      const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
      let checks = 0
      const change = () => editReads(f, reads => changeBody(reads[0]))
      if (boundary === 'before_consume') change()
      ports.validate.mockImplementation(async (_db, _scope, proofs) => {
        if (proofs.length && ++checks === (boundary === 'first_validation' ? 1 : 2)) change()
        return new Set(proofs.map((proof: any) => proof.id))
      })
      ports.prepare.mockClear()
      await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
      const leaf = readSummaryLeaves(f.state.messages)[0]
      expect(String(leaf.original)).toContain('NEW AFTER DISPATCH')
      expect(readSummaryMarker(leaf.original)).toBeNull()
      expect(String(leaf.original)).not.toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
      expect(f.rows).toHaveLength(0)
      expect(ports.prepare).not.toHaveBeenCalled()
    }
  )

  it.each(['before_consume', 'first_validation', 'second_validation'])(
    'withholds only a denied exact frozen leaf while preserving a changed same-ID sibling at %s', async boundary => {
      const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
      const duplicate = () => editReads(f, reads => {
        const next = { ...reads[0] }; changeBody(next, 'CHANGED SAME-ID SIBLING'); reads.push(next)
      })
      if (boundary === 'before_consume') duplicate()
      let checks = 0
      ports.validate.mockImplementation(async (_db, _scope, proofs) => {
        if (!proofs.length) return new Set()
        checks++
        const denied = boundary !== 'second_validation' || checks === 2
        if (boundary === 'first_validation' && checks === 1 || boundary === 'second_validation' && checks === 2) duplicate()
        return denied ? new Set() : new Set(proofs.map((proof: any) => proof.id))
      })
      await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
      const leaves = readSummaryLeaves(f.state.messages)
      expect(String(leaves[0].original)).toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
      expect(String(leaves[0].original)).not.toContain(body)
      expect(String(leaves[1].original)).toContain('CHANGED SAME-ID SIBLING')
      expect(String(leaves[1].original)).not.toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
      expect(readSummaryMarker(leaves[1].original)).toBeNull()
      expect(f.rows).toHaveLength(0)
    }
  )

  it.each(['scope', 'run', 'request', 'result', 'tool', 'duplicate'])(
    'does not grant reuse authority to a mismatched or malformed dispatch: %s', async field => {
      const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
      const proof = dispatch!.prepared[0].proof
      if (field === 'scope') proof.scope = { ...proof.scope, userId: 'foreign-actor' }
      if (field === 'run') proof.run_id = 'foreign-run'
      if (field === 'request') proof.request = { domain: 'email' }
      if (field === 'result') proof.original_hash = 'foreign-issued-result'
      if (field === 'tool') proof.tool = 'connected_system_read'
      if (field === 'duplicate') dispatch!.prepared.push(dispatch!.prepared[0])
      const before = f.state.messages[2].content
      ports.prepare.mockClear()
      await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
      expect(f.state.messages[2].content).toBe(before)
      expect(f.rows).toHaveLength(0)
      expect(readSummaryMarker(readSummaryLeaves(f.state.messages)[0].original)).toBeNull()
      expect(ports.prepare).not.toHaveBeenCalled()
    }
  )

  it('preserves cancellation without reconstructing or persisting a proof', async () => {
    const f = fixture(body.repeat(500)), dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    const before = f.state.messages[2].content, cancelled = new Error('cancelled')
    ports.prepare.mockClear()
    await expect(consumeMainReadNotes(f.state, f.db, [], async () => { throw cancelled }, dispatch, undefined)).rejects.toBe(cancelled)
    expect(f.state.messages[2].content).toBe(before)
    expect(f.rows).toHaveLength(0)
    expect(ports.prepare).not.toHaveBeenCalled()
  })
})

it('marks the live post-MAIN broker-read rewrite as a new segment while retaining every old provider byte', async () => {
  // Redacted shape of P510: the serialized provider tool-content field was 10,263 bytes;
  // a post-MAIN unavailable marker reduced it to 660 bytes without moving the segment.
  const sentinel = 'DELIVERED CONTRACT BODY MUST REMAIN IN ITS ORIGINAL SEGMENT '
  const f = fixture(sentinel.repeat(170)), issued = readSummaryLeaves(f.state.messages)[0]
  const payload = issued.request, tool = 'connected_system_read', id = 'outer'
  f.state.messages[1].content = JSON.stringify({ type: 'tool_call', tool_use_id: id, tool, payload })
  f.state.messages[2].content = JSON.stringify({ type: 'tool_results', tool_results: [{
    tool_use_id: id, tool, payload, status: 'success', diagnostic: 'Read completed.', result: issued.original,
  }] })
  const project = () => {
    const conversion = fromCanonicalAgentMessages([{ role: 'system', content: 'Exact stable owner prefix.' }, ...f.state.messages],
      { toolReplayMode: 'strict_text_fallback' })
    expect(conversion.warnings).toEqual([])
    const target = { provider: 'qwen', protocol: 'openai_chat_completions' } as const
    const messages = projectProviderProtocolStateForTarget({ messages: conversion.value, target }).messages
    return getProviderAdapter(target).buildInitialRequest({
      profile: { capability: { ...target, nativeModel: 'qwen-test', thinkingParamLocation: 'enable_thinking',
        reasoningParamLocation: 'none', disabledParamsWhenThinking: [], supportsToolChoice: true, supportsParallelTools: true },
      profile: { model: 'qwen-test', thinking_enabled: false, tool_mode: 'none', reasoning_enabled: false } } as any,
      messages, tools: [], tool_mode: 'none', runtime_context: { tenant_id: 'tenant', runtime_key: 'canonical_agent.chat', lane: 'chat' },
    }).request.messages as Array<{ role: string; content: string }>
  }
  const sent = project(), exact = JSON.stringify(sent)
  const oldWire = { system_prompt: 'Exact stable owner prefix.', tools_json: '[ {"name":"read"} ]',
    messages_json: sent.map(message => ({ segments: [JSON.stringify(message)], images: [] })) }
  const dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
  expect(dispatch).not.toBeNull()
  ports.validate.mockResolvedValue(new Set())
  await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
  expect(f.state.context.sent_transcript_source_resolution_boundary).toBe(true)
  expect(project()[3].content).toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
  expect(project()[3].content).not.toContain(sentinel)
  expect(JSON.stringify(sent)).toBe(exact)
  const archive = frozenChatSegmentArchive(oldWire, { nextGeneration: 0, reason: 'source_resolution', wireBlockId: 'wire' })
  await refreshChatHistoryAtAuthorizationBoundary(f.state, async () => ({
    context: { ...f.state.context }, messages: [...f.state.messages], verifiedControlHashes: new Set(),
  }))
  const next = JSON.stringify(project())
  expect(next).toContain('CONTEXT SEGMENT BOUNDARY')
  expect(next).toContain('freshly authorized history')
  expect(next).not.toContain(sentinel)
  expect(archive.messages_json.map((message: any) => JSON.parse(message.segments[0]))).toEqual(sent)
  expect(archive.system_prompt).toBe(oldWire.system_prompt)
  expect(archive.tools_json).toBe(oldWire.tools_json)
  expect(f.state.session.compaction_generation).toBe(0)
  expect(f.rows).toHaveLength(0)
})

it.each(['workspace_single', 'broker_single', 'workspace_group', 'workspace_prefixed'])(
  'keeps the existing carrier contract when withholding %s after MAIN', async format => {
    const f = fixture(body.repeat(500)), issued = readSummaryLeaves(f.state.messages)[0]
    const tool = format === 'broker_single' ? 'connected_system_read' : 'workspace_read'
    const id = 'outer', payload = issued.request
    f.state.messages[1].content = JSON.stringify({ type: 'tool_call', tool_use_id: id, tool, payload })
    const result = { type: 'tool_result', tool_use_id: id, tool, payload, status: 'success', result: issued.original }
    const envelope = format === 'workspace_group'
      ? { type: 'tool_results', tool_results: [result] } : result
    const prefix = format === 'workspace_prefixed' ? '[SYSTEM DIAGNOSTIC]: Native read outcome\nResult payload: ' : ''
    f.state.messages[2].content = prefix + JSON.stringify(envelope)
    const dispatch = await prepareMainReadNotes(f.state, f.db, async () => {})
    expect(dispatch).not.toBeNull()
    ports.validate.mockImplementation(async () => new Set())
    await consumeMainReadNotes(f.state, f.db, [], async () => {}, dispatch, undefined)
    const leaf = readSummaryLeaves(f.state.messages)[0]
    expect(leaf.tool).toBe(tool)
    expect(leaf.request).toEqual(payload)
    expect(String(leaf.original)).toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
    expect(String(leaf.original)).not.toContain(body)
    expect(f.state.messages[2].content.startsWith(prefix)).toBe(true)
    expect(f.row.result_json.tool_result).toBe(body)
    expect(f.rows).toHaveLength(0)
    expect(f.state.context.sent_transcript_source_resolution_boundary).toBe(true)
  }
)


it.each(['missing', 'null', 'foreign'] as const)('keeps %s optional-note originals raw without a checkpoint and still withholds revoked sources', async mode => {
  const f = fixture(body.repeat(500)), before = JSON.stringify(f.state.messages)
  const dispatch = await prepareMainReadNotes(f.state,f.db,async()=>{})
  const value = mode === 'foreign' ? {reads:[{read_id:'unissued',sources:[]}]} : mode === 'null' ? null : undefined
  await consumeMainReadNotes(f.state,f.db,[],async()=>{},dispatch,value,
    {reason:mode === 'null' ? 'null_only' : mode === 'missing' ? 'missing_field' : 'candidate',field_count:mode === 'missing' ? 0 : 1,non_null_count:mode === 'foreign' ? 1 : 0},true)
  expect(JSON.stringify(f.state.messages)).toBe(before)
  expect(f.rows).toHaveLength(0)
  expect(ports.validate).toHaveBeenCalled()
  expect(readSummaryMarker(readSummaryLeaves(f.state.messages)[0].original)).toBeNull()
  ports.validate.mockResolvedValue(new Set())
  await consumeMainReadNotes(f.state,f.db,[],async()=>{},dispatch,undefined,
    {reason:'missing_field',field_count:0,non_null_count:0},true)
  expect(f.rows).toHaveLength(0)
  expect(JSON.stringify(f.state.messages)).not.toContain(body)
  expect(JSON.stringify(f.state.messages)).toContain('READ_SOURCE_REVALIDATION_UNAVAILABLE')
  expect(f.row.result_json.tool_result).toBe(body)
  expect(ports.generate).not.toHaveBeenCalled()
})


describe('run-local immutable prepared proof reuse', () => {
  it('reuses an unchanged proof but repeats live validation on every MAIN and keeps originals intact', async () => {
    const f = fixture(body.repeat(20)), before = JSON.stringify(f.state.messages)
    const first = await prepareMainReadNotes(f.state, f.db, async () => {})
    const validations = ports.validate.mock.calls.length, authorities = ports.authority.mock.calls.length
    const second = await prepareMainReadNotes(f.state, f.db, async () => {})
    expect(second).toEqual(first)
    expect(ports.prepare).toHaveBeenCalledTimes(1)
    expect(ports.validate.mock.calls.length).toBeGreaterThan(validations)
    expect(ports.authority.mock.calls.length).toBeGreaterThan(authorities)
    expect(JSON.stringify(f.state.messages)).toBe(before)
    expect(f.rows).toHaveLength(0)
  })

  it('resets skipped proof preparation phases to zero on a warm round in the same timing envelope', async () => {
    const f = fixture(), original = ports.prepare.getMockImplementation()!
    ports.prepare.mockImplementation(async (...args: any[]) => {
      const proof = await original(...args)
      args[4].proof_prepare = { elapsed_ms: 10, calls: 1 }
      return proof
    })
    const timings: Record<string, number> = {}
    await withStepTimings(timings, async () => {
      await prepareMainReadNotes(f.state, f.db, async () => {})
      expect(timings['turn.read_summary.prepare_main.proof_prepare_calls']).toBe(1)
      await prepareMainReadNotes(f.state, f.db, async () => {})
      expect(timings['turn.read_summary.prepare_main.proof_prepare_calls']).toBe(0)
      expect(timings['turn.read_summary.prepare_main.proof_prepare_ms']).toBe(0)
      expect(timings['turn.read_summary.prepare_main.proof_reuse_hits']).toBe(1)
    })
  })

  it('does not reuse a grant when current source/NoAI or step validation denies the proof', async () => {
    const f = fixture()
    expect(await prepareMainReadNotes(f.state, f.db, async () => {})).not.toBeNull()
    ports.validate.mockResolvedValue(new Set())
    expect(await prepareMainReadNotes(f.state, f.db, async () => {})).toBeNull()
    expect(f.state.readSummaryProofReuse.prepared.proofs.size).toBe(0)
    expect(f.rows).toHaveLength(0)
  })

  it('retains the current actor authority fence and clears reuse on its failure', async () => {
    const f = fixture()
    await prepareMainReadNotes(f.state, f.db, async () => {})
    ports.authority.mockRejectedValueOnce(new Error('ROLE_REVOKED'))
    expect(await prepareMainReadNotes(f.state, f.db, async () => {})).toBeNull()
    expect(f.state.readSummaryProofReuse.prepared.proofs.size).toBe(0)
  })

  it.each(['run', 'scope', 'body'] as const)('rebuilds instead of crossing a changed %s binding', async changed => {
    const f = fixture()
    await prepareMainReadNotes(f.state, f.db, async () => {})
    if (changed === 'run') f.state.run.id = 'next-run'
    if (changed === 'scope') f.state.context.compaction_revalidation_scope.actor_user_id = 'other-actor'
    if (changed === 'body') f.state.messages[2].content = f.state.messages[2].content.replace(body, 'Changed complete original body')
    await prepareMainReadNotes(f.state, f.db, async () => {})
    expect(ports.prepare).toHaveBeenCalledTimes(2)
  })

  it('does not let a returned dispatch mutate the frozen proof used by a later MAIN', async () => {
    const f = fixture()
    const first = await prepareMainReadNotes(f.state, f.db, async () => {})
    const original = structuredClone(first)
    first!.prepared[0]!.proof.sources[0]!.snapshot.source_hash = 'changed'
    expect(await prepareMainReadNotes(f.state, f.db, async () => {})).toEqual(original)
  })
})
