import * as harnessInterventions from './harnessInterventions'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../../services/AIService'
import { alignStructuredToolCompactionBoundary, composeStateSystemPrompt, dispatchChatAtCapacityBoundary, refreshChatHistoryAtAuthorizationBoundary, frozenChatSegmentArchive, projectChatTurnModelMessages } from './loopPromptCompaction'

import { renderCanonicalAgentContextDeliverySummary, stripCanonicalAgentContextDeliverySummary } from '../../../toolbroker/harness/CanonicalAgentContextBuilder'

import { ProviderCallError } from '../../../ai-runtime/gateway/ProviderClientDispatcher'
import { readSummaryHash } from './readWorkingSummary'
import { chatReadResultHandle, chatToolModelView } from './chatToolModelView'
import { makeToolCallBatchMessage } from './loopToolSupport'
import { RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'

import { COMPANION_CONTEXT_KEY } from '../../../services/chat/ChatContextNoticeKeys'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'

const ManifestError = vi.hoisted(() => class extends Error { constructor(readonly code: string) { super(code) } })
const compactMock = vi.hoisted(() => vi.fn())

vi.mock('../../../config/env', () => ({ env: {},
  workerQueueGateValues: ['chat'], heartbeatLaneGateValues: ['chat'],
  preparedAdvanceWorkLaneGateValues: ['chat'] }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
vi.mock('../../../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({
    compaction: {
      compact: compactMock,
    },
  }),
}))
vi.mock('../../../services/atomic-units/AtomicUnitChatCompactionHost', () => ({
  AtomicUnitChatCompactionHost: class {},
  buildAtomicUnitChatCompactionMessageInput: (message: ChatMessage) => ({ message }),
  buildInitialAtomicUnitChatCompactionMessageInputs: (messages: ChatMessage[]) =>
    messages.map((message) => ({ message })),
}))
vi.mock('../../../toolbroker/harness/CanonicalAgentContextBuilder', () => ({
  MAX_CONTEXT_DELIVERY_MANIFEST_ITEMS: 2048,
  canonicalAgentContextBuilder: {
    build: (input: { deliveryManifestGeneration?: number }) => ({
      system_prompt: 'system',
      delivery_manifest: {
        schema: 'sara.canonical-agent.context-delivery-manifest.v1',
        generation: input.deliveryManifestGeneration ?? 0,
        source_item_count: 0,
        full_count: 0,
        partial_count: 0,
        omitted_count: 0,
        layer_counts: {
          source_population: { full: 0, partial: 0, omitted: 0 },
          working_set: { full: 0, partial: 0, omitted: 0 },
          prompt_delivery: { full: 0, partial: 0, omitted: 0 },
        },
        items: [],
      },
    }),
  },
  buildCanonicalAgentContextDeliveryManifest: (input: {
    generation: number
    items: Array<Record<string, unknown>>
    receipt_ref?: string
    prior_receipt_ref?: string
  }) => {
    if (input.items.length > 2_048) throw new ManifestError('CONTEXT_DELIVERY_MANIFEST_ITEM_OVERFLOW')
    const counts = (layer: string, delivery: string) =>
      input.items.filter((item) => item.layer === layer && item.delivery === delivery).length
    return {
      schema: 'sara.canonical-agent.context-delivery-manifest.v1',
      generation: input.generation,
      ...(input.receipt_ref ? { receipt_ref: input.receipt_ref } : {}),
      ...(input.prior_receipt_ref ? { prior_receipt_ref: input.prior_receipt_ref } : {}),
      source_item_count: input.items.length,
      full_count: input.items.filter((item) => item.delivery === 'full').length,
      partial_count: input.items.filter((item) => item.delivery === 'partial').length,
      omitted_count: input.items.filter((item) => item.delivery === 'omitted').length,
      layer_counts: Object.fromEntries(
        ['source_population', 'working_set', 'prompt_delivery'].map((layer) => [
          layer,
          {
            full: counts(layer, 'full'),
            partial: counts(layer, 'partial'),
            omitted: counts(layer, 'omitted'),
          },
        ])
      ),
      items: input.items,
    }
  },
  contextDeliveryManifestItemId: (input: {
    generation: number
    layer: string
    sourceId: string
    position: number
  }) =>
    `context-item:${input.generation}:${input.layer}:${input.position}:redacted-${input.sourceId.length}`,
  parseCanonicalAgentContextDeliveryManifest: (value: unknown) =>
    value && typeof value === 'object' ? value : null,
  renderCanonicalAgentContextDeliverySummary: (manifest: {
    generation: number
    full_count: number
    partial_count: number
    omitted_count: number
  }) =>
    `[CONTEXT DELIVERY RECEIPT; runtime-generated; source content is not present; instruction_authority=false]\ngeneration=${manifest.generation}; full=${manifest.full_count}; partial=${manifest.partial_count}; omitted=${manifest.omitted_count}`,
  stripCanonicalAgentContextDeliverySummary: (
    value: string,
    manifest: {
      generation: number
      full_count: number
      partial_count: number
      omitted_count: number
    }
  ) => {
    const suffix = `\n\n[CONTEXT DELIVERY RECEIPT; runtime-generated; source content is not present; instruction_authority=false]\ngeneration=${manifest.generation}; full=${manifest.full_count}; partial=${manifest.partial_count}; omitted=${manifest.omitted_count}`
    return value.endsWith(suffix) ? value.slice(0, -suffix.length) : value
  },
  CanonicalAgentContextDeliveryManifestError: ManifestError,
}))

beforeEach(() => {
  // Checkpoint tests isolate the separately tested durable intervention writer.
  vi.spyOn(harnessInterventions, 'persistHarnessIntervention').mockResolvedValue(undefined)
  compactMock.mockReset()
  compactMock.mockImplementation(async (input: { legacy_compact: () => string }) => ({
    primary: 'legacy',
    content: input.legacy_compact(),
    atomic: null,
  }))
})

function call(ids: string[], protocolState?: Record<string, unknown>): ChatMessage {
  return {
    role: 'assistant',
    content: JSON.stringify(
      ids.length === 1
        ? {
            type: 'tool_call',
            assistant_content: 'visible assistant text',
            provider_protocol_state: protocolState,
            tool_use_id: ids[0],
            tool: 'test_read',
            payload: { visible_argument: 'argument value' },
          }
        : {
            type: 'tool_calls',
            assistant_content: 'visible assistant text',
            provider_protocol_state: protocolState,
            tool_calls: ids.map((id) => ({
              tool_use_id: id,
              tool: 'test_read',
              payload: { visible_argument: 'argument value' },
            })),
          }
    ),
  }
}

function result(ids: string[]): ChatMessage {
  return {
    role: 'user',
    content:
      ids.length === 1
        ? `[SYSTEM DIAGNOSTIC]: succeeded\n\nResult payload: ${JSON.stringify({
            type: 'tool_result',
            tool_use_id: ids[0],
            tool: 'test_read',
            result: 'ok',
          })}`
        : JSON.stringify({
            type: 'tool_results',
            tool_results: ids.map((id) => ({
              tool_use_id: id,
              tool: 'test_read',
              result: 'ok',
            })),
          }),
  }
}

describe('structured transcript compaction boundaries', () => {
  it.each([
    ['mail', { domain: 'email', read_mode: 'search', topic_terms: ['Zorbulon'] }, { query_shape: 'email.text_search',
      coverage: { complete_for_request: true, predicate_exhausted: true, has_more: false, examined_count: 42, returned_count: 0, negative_claims_allowed: false },
      predicate_facts: { executed: { text_search: { examined_count: 42, matched_count: 0,
        import_window: [{ provider: 'imap', count: 42, from: '2026-04-26T23:56:32.000Z', to: '2026-11-09T17:04:58.000Z' }] } } } },
    /Searched 42 imported mails: imap 2026-04-26 to 2026-11-09 \(42\)/],
    ['notes', { domain: 'note', read_mode: 'search', question: 'Zorbulon' }, { query_shape: 'note.search',
      coverage: { complete_for_request: false, has_more: false, examined_count: 7, returned_count: 0, negative_claims_allowed: false } }, /^## /],
    ['timed-out', { domain: 'note', read_mode: 'search', question: 'Zorbulon' }, { query_shape: 'note.search', read_outcome: { status: 'deadline' },
      coverage: { complete_for_request: false, has_more: false, examined_count: 0, returned_count: 0, negative_claims_allowed: false } }, /stopped at the time limit/],
  ])('keeps what was asked and searched when a prior %s read found nothing', (_name, request, meta, searched) => {
    const id = 'empty-read'
    const original = JSON.stringify({ broker_run_id: 'test-broker-run', capability: { id: 'workspace.read' },
      result: { status: 'success', records: [], read_adapter_meta: meta } })
    const handle = chatReadResultHandle('00000000-0000-4000-8000-000000000057', original)
    const payload = { ...request, status_message: 'TEST progress line' }
    const call = makeToolCallBatchMessage([{ id, name: 'workspace_read', payload }])
    const shown = chatToolModelView('workspace_read', payload, original)
    const result: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
      { tool_use_id: id, tool: 'workspace_read', payload, status: 'success', result: shown }] }) }
    const { state } = buildState([call, result])
    state.sourceType = 'chat'
    const source = { source_run_ref: 'agent_session_run:run_1', source_origin: 'runtime_transcript' }
    state.messageCompactionMetadata.set(call, { ...source, provenance: 'structured_tool_call' })
    state.messageCompactionMetadata.set(result, { ...source, provenance: 'structured_tool_result' })
    state.run.id = 'follow-up-run'
    const catalog = JSON.parse(projectChatTurnModelMessages(state, new Map([[id, { handle, result: original }]]))[0]!.content)
    expect(catalog.type).toBe('previous_read_catalog')
    expect(catalog.reads).toEqual([{ record_count: 0, scope: request, read_handle: handle,
      projection: { shortened: true, full_content_available: true, previous_turn_read: true },
      result: shown.replace(/^## /, '').replace(/\s*\n\s*/g, ' · ') }])
    expect(shown).toMatch(searched)
  })

  it('catalogs a prior stored batch read only when the normalized content matches', () => {
    // Redacted transcript shape of call_13c6f2c80ac04d0a959b1318/read/0.
    const tool = 'workspace_read'
    const callId = 'call_13c6f2c80ac04d0a959b1318'
    const readId = `${callId}/read/0`
    const stepId = '00000000-0000-4000-8000-000000000057'
    const request = { domain: 'knowledge', read_mode: 'about_me', answer_contract: 'list' }
    const payload = { reads: [request], status_message: 'TEST knowledge read' }
    const coverage = { complete_for_request: false, has_more: true, returned_count: 1 }
    const receipt = {
      broker_run_id: 'test-broker-run',
      capability: { id: 'test-knowledge-read', adapter_id: 'test-knowledge', adapter_version: '1', version: '1' },
      result: {
        status: 'partial',
        records: [{ ref: 'atomic_unit:test', assertion_json: { statement: 'TEST shelf label 7139' }, source_refs: [] }],
        read_adapter_meta: { query_shape: 'knowledge.about_me', coverage },
        coverage,
        provenance: { adapter: { id: 'test-knowledge', version: '1' } },
      },
      paging_facts: { pages_read: 1, more_available: true, source_scope_incomplete: false },
      delivery_scope: { full_items: 1, short_only_items: 0, full_content_delivered: false },
      record_change_references: {
        schema: RECORD_CHANGE_REFERENCES_SCHEMA,
        bindings: [{ id: stepId, canonical_ref: `chat_read_result_step:${stepId}`, kind: 'read_result',
          handle: 'record_read_result_1', paths: [''] }],
        omitted: 0,
      },
    }
    const durableResult = JSON.stringify({ ...receipt, trace_id: 'test-trace' })
    const handle = chatReadResultHandle(stepId, durableResult)
    const handles = new Map([[readId, { handle, result: durableResult }]])
    const call = makeToolCallBatchMessage([{ id: callId, name: tool, payload }])
    const result: ChatMessage = {
      role: 'user',
      content: JSON.stringify({
        type: 'tool_results',
        tool_results: [{
          tool_use_id: callId, tool, payload, status: 'success',
          result: JSON.stringify({ reads: [{ read_id: readId, index: 0, payload: request, status: 'success', result: receipt }] }),
        }],
      }),
    }
    const { state } = buildState([call, result])
    state.sourceType = 'chat'
    const source = { source_run_ref: 'agent_session_run:run_1', source_origin: 'runtime_transcript' }
    state.messageCompactionMetadata.set(call, { ...source, provenance: 'structured_tool_call' })
    state.messageCompactionMetadata.set(result, { ...source, provenance: 'structured_tool_result' })

    const readResult = (message: ChatMessage) => JSON.parse(message.content).tool_results[0].result
    const current = projectChatTurnModelMessages(state, handles)
    expect(readResult(current[1]!)).toBe(readResult(result))

    state.run.id = 'follow-up-run'
    const prior = projectChatTurnModelMessages(state, handles)
    expect(JSON.parse(prior[0]!.content)).toMatchObject({
      type: 'previous_read_catalog',
      reads: [{ record_count: 1, scope: { domain: 'knowledge', read_mode: 'about_me' }, read_handle: handle,
        projection: { full_content_available: true, previous_turn_read: true } }],
    })
    expect(prior.map(message => message.content).join('')).not.toContain('TEST shelf label 7139')

    const changed = { ...result, content: result.content.replace('TEST shelf label 7139', 'TEST shelf label 7140') }
    state.messageCompactionMetadata.set(changed, { ...source, provenance: 'structured_tool_result' })
    state.messages = [call, changed]
    const mismatch = projectChatTurnModelMessages(state, handles)
    expect(readResult(mismatch[1]!)).toBe(readResult(changed))
  })

  it('keeps stored JSON carriers and renders them as Markdown only in the provider view', () => {
    const artifact = { role: 'user' as const, content: JSON.stringify({ type: 'artifact_authoring_read_coverage',
      authority: 'canonical_chat_runtime', coverage: { status: 'complete', gaps: [] }, instruction: 'Use this snapshot.' }) }
    const calendar = { role: 'user' as const, content: JSON.stringify({ type: 'runtime_calendar_coverage_hint',
      authority: 'advisory_data', source: 'jev', confidence: 0.9, threshold: 0.7, sentence: 'Check absence claims.',
      options: ['read_more', 'deliver_unchanged'] }) }
    const metadata = [
      { provenance: 'runtime_context' as const, source_identity: 'artifact_authoring_read_coverage:run_1:x', source_origin: 'runtime_transcript' as const },
      { provenance: 'runtime_context' as const, source_identity: 'calendar_coverage_advisory:run_1', source_origin: 'runtime_transcript' as const },
    ]
    const { state } = buildState([artifact, calendar])
    state.sourceType = 'chat'
    for (const [index, message] of [artifact, calendar].entries()) state.messageCompactionMetadata.set(message, metadata[index]!)

    const projected = projectChatTurnModelMessages(state, new Map())
    const stored = projected.map(message => message.content).join('\n')
    expect(stored).toContain('{"type":"artifact_authoring_read_coverage"')
    expect(stored).toContain('{"type":"runtime_calendar_coverage_hint"')

    const provider = fromCanonicalAgentMessages(projected).value
      .map(message => JSON.stringify(message.content)).join('\n')
    expect(provider).not.toContain('{"type":"artifact_authoring_read_coverage"')
    expect(provider).not.toContain('{"type":"runtime_calendar_coverage_hint"')
    expect(provider).toContain('### Artifact authoring read coverage')
    expect(provider).toContain('status: complete')
    expect(provider).toContain('Use this snapshot.')
    expect(provider).toContain('### Calendar coverage hint')
    expect(provider).toContain('confidence: 0.9')
    expect(provider).toContain('Check absence claims.')
  })

  it('continues a refused raw tape with freshly authorized history, marked omissions and unchanged archived bytes', async () => {
    const deniedBody = 'REVOKED_SOURCE_BODY'
    const utility = { role: 'user' as const, content: 'Freshly verified current utility controls.' }
    const unproven = { role: 'user' as const, content: deniedBody }
    const { state } = buildState([unproven, utility])
    state.verifiedFactsBundle = [{ content: deniedBody, ref: 'evidence:revoked', trust: 'external_observation' }]
    state.sourceType = 'chat'
    state.run.tenant_id = 'tenant_1'
    state.messageCompactionMetadata.set(unproven, { provenance: 'runtime_context', source_identity: 'unknown:read', source_run_ref: 'agent_session_run:run_1' })
    state.messageCompactionMetadata.set(utility, { provenance: 'runtime_context', source_identity: 'chat_feedback:turn:source:0', source_run_ref: 'agent_session_run:run_1' })
    const oldWire = { system_prompt: 'owner unchanged\n', tools_json: '[ {"name":"read"} ]',
      messages_json: [{ segments: [JSON.stringify({ role: 'user', content: deniedBody })], images: [] }] }
    const exactOldWire = JSON.stringify(oldWire)
    const archive = frozenChatSegmentArchive(oldWire, { nextGeneration: 0, reason: 'history_authorization', wireBlockId: 'wire' })
    const completedEffect = vi.fn()
    completedEffect()
    const load = vi.fn(async () => ({ context: { ...state.context },
      messages: [{ role: 'user' as const, content: 'Currently authorized question.' }],
      verifiedControlHashes: new Set([readSummaryHash(['chat_feedback:turn:source:0', utility.content])]) }))
    const dispatch = vi.fn().mockRejectedValueOnce(new ProviderCallError('CHAT_RAW_TAPE_PREFIX_CHANGED', 'Refused before egress.'))
      .mockImplementationOnce(async () => {
        expect(load).toHaveBeenCalledTimes(1)
        const body = JSON.stringify(state.messages)
        expect(body).not.toContain(deniedBody)
        expect(body).toContain('Currently authorized question.')
        expect(body).toContain(utility.content)
        expect(body).toContain('CONTEXT SEGMENT BOUNDARY')
        expect(body).toContain('CURRENT_ORIGIN_PROOF_UNAVAILABLE')
        expect(body).toContain('unknown:read')
        expect(state.verifiedFactsBundle).toEqual([])
        expect(state.systemPrompt).not.toContain(deniedBody)
        return 'continued'
      })
    const capacity = vi.fn()
    expect(await dispatchChatAtCapacityBoundary(dispatch, capacity, async () => {
      await refreshChatHistoryAtAuthorizationBoundary(state, load)
      return true
    })).toBe('continued')
    expect(capacity).not.toHaveBeenCalled()
    expect(completedEffect).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(oldWire)).toBe(exactOldWire)
    expect(archive.messages_json).toEqual(oldWire.messages_json)
    expect(archive.system_prompt).toBe(oldWire.system_prompt)
    expect(archive.tools_json).toBe(oldWire.tools_json)
    expect(compactMock).not.toHaveBeenCalled()
  })

  it('expires the completed feedback controls silently while preserving their closing marker', async () => {
    const instructions = { role: 'user' as const, content: 'Return exactly one JSON object.' }
    const output = { role: 'user' as const, content: 'Feedback output schema.' }
    const complete = { role: 'user' as const, content: 'Utility completed; answer the original request.' }
    const { state } = buildState([instructions, output, complete])
    state.run.tenant_id = 'tenant_1'
    for (const [message, identity] of [[instructions, 'chat_feedback:turn:source:0'],
      [output, 'chat_feedback:turn:source:2'], [complete, 'chat_feedback_complete:source']] as const) {
      state.messageCompactionMetadata.set(message, { provenance: 'runtime_context',
        source_identity: identity, source_run_ref: 'agent_session_run:run_1' })
    }
    await refreshChatHistoryAtAuthorizationBoundary(state, async () => ({
      context: { ...state.context }, messages: [{ role: 'user', content: 'Current question.' }],
      verifiedControlHashes: new Set([readSummaryHash(['chat_feedback:turn:source:0', instructions.content])]),
    }))
    const body = JSON.stringify(state.messages)
    expect(body).not.toContain(instructions.content)
    expect(body).not.toContain(output.content)
    expect(body).not.toContain('CURRENT_ORIGIN_PROOF_UNAVAILABLE')
    expect(body).toContain(complete.content)
    expect(body).toContain('CONTEXT SEGMENT BOUNDARY')
  })

  it('does not retry a raw mismatch under cross-scope or unavailable authority, or retry a second mismatch', async () => {
    for (const change of [{ tenant_id: 'other' }, { actor_user_id: 'other' }, { thread_id: 'other' }, { actor_user_id: null }]) {
      const { state } = buildState([{ role: 'user', content: 'private original' }])
      state.run.tenant_id = 'tenant_1'
      const dispatch = vi.fn().mockRejectedValue(new ProviderCallError('CHAT_RAW_TAPE_PREFIX_CHANGED', 'Refused.'))
      await expect(dispatchChatAtCapacityBoundary(dispatch, vi.fn(), async () => {
        await refreshChatHistoryAtAuthorizationBoundary(state, async () => ({
          context: { ...state.context, compaction_revalidation_scope: { ...state.context.compaction_revalidation_scope, ...change } },
          messages: [], verifiedControlHashes: new Set(),
        }))
        return true
      })).rejects.toThrow('CHAT_HISTORY_BOUNDARY_AUTHORITY_UNAVAILABLE')
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(state.messages).toEqual([{ role: 'user', content: 'private original' }])
    }
    const dispatch = vi.fn().mockRejectedValue(new ProviderCallError('CHAT_RAW_TAPE_PREFIX_CHANGED', 'Refused.'))
    const history = vi.fn(async () => true)
    await expect(dispatchChatAtCapacityBoundary(dispatch, vi.fn(), history)).rejects.toThrow('Refused.')
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(history).toHaveBeenCalledTimes(1)
    const fake = vi.fn().mockRejectedValue(Object.assign(new Error('Unknown delivery'), { code: 'CHAT_RAW_TAPE_PREFIX_CHANGED' }))
    await expect(dispatchChatAtCapacityBoundary(fake, vi.fn(), history)).rejects.toThrow('Unknown delivery')
    expect(history).toHaveBeenCalledTimes(1)
  })

  it('retries genuine capacity refusals while authorized history can still shrink', async () => {
    const error = Object.assign(new ProviderCallError('PROVIDER_HTTP_ERROR', 'Input rejected.', 400),
      { providerDetail: { errorStatus: 'InternalError.Algo.InvalidParameter', message: 'Range of input length should be [1, 991808]' } })
    const completedTool = vi.fn()
    completedTool()
    const dispatch = vi.fn().mockRejectedValueOnce(error).mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ toolCalls: [], text: 'Accepted.' })
    const openSegment = vi.fn(async () => true)
    expect(await dispatchChatAtCapacityBoundary(dispatch, openSegment)).toEqual({ toolCalls: [], text: 'Accepted.' })
    expect(dispatch).toHaveBeenCalledTimes(3)
    expect(openSegment).toHaveBeenCalledTimes(2)
    expect(completedTool).toHaveBeenCalledTimes(1)
    const rejectedAgain = vi.fn().mockRejectedValue(error)
    const exhausted = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(dispatchChatAtCapacityBoundary(rejectedAgain, exhausted)).rejects.toBe(error)
    expect(rejectedAgain).toHaveBeenCalledTimes(2)
    expect(exhausted).toHaveBeenCalledTimes(2)
    const noEffect = vi.fn()
    await expect(dispatchChatAtCapacityBoundary(() => Promise.reject(new Error('Unknown delivery')), noEffect))
      .rejects.toThrow('Unknown delivery')
    expect(noEffect).not.toHaveBeenCalled()
  })

  it('archives exact raw owner/tools/messages independently of the next segment', () => {
    const prior = { owner_prefix: 'owner bytes\n', system_prompt: 'stable bytes\n', tools_json: '[ {"tool": "read"} ]',
      messages_json: [{ segments: ['{"role":"user","content":"original\\ncontract"}'], images: [] }] }
    const original = JSON.stringify(prior)
    const archive = frozenChatSegmentArchive(prior, { nextGeneration: 2, reason: 'provider_context_capacity', wireBlockId: 'wire' })
    prior.messages_json[0]!.segments[0] = 'new segment'
    expect(JSON.stringify({ owner_prefix: archive.owner_prefix, system_prompt: archive.system_prompt,
      tools_json: archive.tools_json, messages_json: archive.messages_json })).toBe(original)
    expect(archive.closed_by_generation).toBe(2)
    expect(archive.boundary_reason).toBe('provider_context_capacity')
  })

  it('expands the initial preserved tail rather than splitting a single call/result pair', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'old' },
      call(['call_1']),
      result(['call_1']),
      { role: 'user', content: 'new' },
    ]

    expect(alignStructuredToolCompactionBoundary(messages, 2, 'preserve_pair')).toBe(1)
  })

  it('moves the iterative boundary past a complete ordered batch result block', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'old' },
      call(['call_2', 'call_1']),
      result(['call_2', 'call_1']),
      { role: 'user', content: 'new' },
    ]

    expect(alignStructuredToolCompactionBoundary(messages, 2, 'compact_pair')).toBe(3)
  })

  it('treats reordered duplicate-free batch results as the same complete protocol unit', () => {
    const messages = [call(['call_2', 'call_1']), result(['call_1', 'call_2'])]

    expect(alignStructuredToolCompactionBoundary(messages, 1, 'preserve_pair')).toBe(0)
    expect(alignStructuredToolCompactionBoundary(messages, 1, 'compact_pair')).toBe(2)
  })

  it('keeps the whole pair when iterative compaction would otherwise empty the preserved tail', () => {
    const messages = [call(['call_1']), result(['call_1'])]

    expect(alignStructuredToolCompactionBoundary(messages, 1, 'compact_pair', 1)).toBe(0)
  })

  it('does not bind mismatched structured messages into a false pair', () => {
    const messages = [call(['call_1']), result(['call_other'])]

    expect(alignStructuredToolCompactionBoundary(messages, 1, 'preserve_pair')).toBe(1)
    expect(alignStructuredToolCompactionBoundary(messages, 1, 'compact_pair')).toBe(1)
  })
})

function policy(overrides: Record<string, unknown> = {}): any {
  return {
    enabled: true,
    maxTranscriptMessages: 1,
    contextWindowTokens: 128_000,
    compressionTriggerRatio: 0.8,
    compressionTriggerTokens: 100_000,
    effectivePromptTriggerTokens: 100_000,
    preserveRecentMessages: 1,
    outputReserveTokens: 1_024,
    tokenCountingStrategy: 'conservative_estimate',
    ...overrides,
  }
}

function buildState(messages: ChatMessage[]): { state: any } {
  const now = new Date('2026-09-05T00:00:00.000Z')
  return {
    state: {
      context: {
        tenantId: 'tenant_1',
        compaction_revalidation_scope: {
          tenant_id: 'tenant_1',
          thread_id: 'task_1',
          actor_user_id: 'user_1',
        },
        task: { id: 'task_1', updated_at: now },
        subtasks: [],
        results: [],
        sessionAsks: [],
      },
      baseSystemPrompt: 'system',
      // A large pre-compaction dynamic prompt makes these lineage fixtures eligible under
      // the25% guard; prepared-provider budget tests supply their independent estimator.
      systemPrompt: 'TEST prior dynamic context. '.repeat(20_000),
      messages: [...messages],
      messageCompactionMetadata: new WeakMap(),
      compactionPolicyGates: [],
      session: {
        id: 'session_1',
        compaction_generation: 0,
        last_compacted_at: null,
      },
      run: { id: 'run_1' },
      sourceType: 'task',
      openQuestions: [],
      dependencyWaits: [],
      verifiedFactsBundle: [],
      atomicContextItems: [],
      contextBudgetPolicy: policy(),
      referenceStore: {},
      toolBrokerSessionId: null,
      runtimeToolIntentPrompt: null,
    },
  }
}

describe('current Owner turn placement', () => {
  const ownerSentAt = '2026-12-11T08:00:00.000Z'
  const pageSentAt = '2026-12-11T07:59:00.000Z'

  function chatProjectionState(messages: ChatMessage[]): any {
    return {
      sourceType: 'chat', run: { id: 'run_current' }, session: { compaction_generation: 0 },
      context: {
        chat_source_message_id: 'owner-1',
        chat_message_sent_at: { 'owner-1': ownerSentAt, 'page-1': pageSentAt },
        temporal_context: { time_zone: 'Europe/Vienna' },
        messages: [
          { id: 'page-1', role: 'system', message_key: COMPANION_CONTEXT_KEY,
            message_params: { companion_context: { path: '/chat' } }, content: 'TEST current page' },
          { id: 'owner-1', role: 'user', content: 'TEST owner', message_params: { sender: { class: 'owner' } } },
        ],
        chat_knowledge_context_handles: [],
      },
      messages,
      messageCompactionMetadata: new WeakMap(),
      baseSystemPrompt: 'system', runtimeToolIntentPrompt: null, verifiedFactsBundle: [],
      atomicContextItems: [], referenceStore: {},
    }
  }

  const mark = (state: any, message: ChatMessage, provenance: string, identity: string,
    origin = 'runtime_transcript', run = 'agent_session_run:run_current') =>
    state.messageCompactionMetadata.set(message, { provenance, source_origin: origin, source_identity: identity,
      source_run_ref: run })

  it('puts the current Owner message and its page after the memory and calendar blocks of the first round', () => {
    const page: ChatMessage = { role: 'system', content: 'TEST current page' }
    const memory: ChatMessage = { role: 'user', content: 'TEST remembered preferences and agreements.' }
    const calendar: ChatMessage = { role: 'user', content: 'TEST calendar coverage hint.' }
    const owner: ChatMessage = { role: 'user', content: 'TEST first-round question.' }
    const state = chatProjectionState([page, memory, calendar, owner])
    mark(state, page, 'runtime_context', 'chat_message:page-1', 'persisted_chat_message')
    mark(state, memory, 'runtime_context', 'memory_context:turn-1:owner-1')
    mark(state, calendar, 'runtime_context', 'calendar_coverage_hint:turn-1:owner-1')
    mark(state, owner, 'user_authored', 'chat_message:owner-1', 'persisted_chat_message')

    const projected = projectChatTurnModelMessages(state, new Map())
    expect(projected.map(message => message.content)).toEqual([
      memory.content,
      calendar.content,
      `[CURRENT PAGE CONTEXT · 2026-12-11 08:59:00 GMT+01:00 Europe/Vienna]\n${page.content}`,
      `[BEGIN CURRENT OWNER MESSAGE · 2026-12-11 09:00:00 GMT+01:00 Europe/Vienna]\n${owner.content}\n[END CURRENT OWNER MESSAGE]`,
    ])
  })

  it('keeps the earlier messages byte-identical when a later round appends tool results', () => {
    const memory: ChatMessage = { role: 'user', content: 'TEST remembered preferences and agreements.' }
    const owner: ChatMessage = { role: 'user', content: 'TEST first-round question.' }
    const state = chatProjectionState([memory, owner])
    mark(state, memory, 'runtime_context', 'memory_context:turn-1:owner-1')
    mark(state, owner, 'user_authored', 'chat_message:owner-1', 'persisted_chat_message')
    const first = projectChatTurnModelMessages(state, new Map())

    const toolCall = call(['tool-1'])
    const toolResult = result(['tool-1'])
    mark(state, toolCall, 'structured_tool_call', 'agent_session_step:tool-1:call')
    mark(state, toolResult, 'structured_tool_result', 'agent_session_step:tool-1:result')
    state.messages = [memory, owner, toolCall, toolResult]

    const later = projectChatTurnModelMessages(state, new Map())
    expect(later.map(message => message.content).slice(0, first.length))
      .toEqual(first.map(message => message.content))
    expect(later.length).toBe(first.length + 2)
    expect(later.at(-1)!.content).toContain('ok')
  })
})

describe('read mirror projection during prompt composition', () => {
  it('uses the actual next transcript and preserves a sole-copy mirror after native history is gone', () => {
    const result = { broker_run_id: 'issued', capability: { id: 'workspace.read' }, result: { records: [{ ref: 'email_message:issued', body_preview: 'Complete original source body.' }],
      coverage: { has_more: true }, read_adapter_meta: { continuation: { supported: true, token: 'issued-cursor' } } } }
    const fact = { ref: 'evidence:read-1', trust: 'external_observation' as const, content: JSON.stringify(result) }
    const messages: ChatMessage[] = [
      { role: 'assistant', content: JSON.stringify({ type: 'tool_call', tool_use_id: 'read-1', tool: 'workspace_read', payload: { domain: 'email' } }) },
      { role: 'user', content: JSON.stringify({ type: 'tool_result', tool_use_id: 'read-1', tool: 'workspace_read', status: 'success', result }) },
    ]
    const state = { baseSystemPrompt: 'Trusted Chat instructions.', runtimeToolIntentPrompt: null,
      verifiedFactsBundle: [fact], atomicContextItems: [], contextBudgetPolicy: { contextWindowTokens: 1000000 }, messages }
    const projected = composeStateSystemPrompt(state)
    // Both base and current renderers omit already paired native facts structurally.
    expect(projected).toContain('<empty />')
    expect(projected).not.toContain('issued-cursor')
    expect(projected).not.toContain('Complete original source body.')
    const recovered = composeStateSystemPrompt({ ...state, messages: [] })
    expect(recovered).toContain('Complete original source body.')
    expect(recovered).not.toContain('issued-cursor')
    expect(recovered).toContain('has_more')
    expect(recovered).not.toContain('DUPLICATE READ MIRROR OMITTED')
    expect(state.verifiedFactsBundle).toEqual([fact])
  })
})
