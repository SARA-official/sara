import { describe, expect, it } from 'vitest'
import { CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA } from '../../tools/executor/references'
import {
  buildSessionTranscript,
  buildSessionTranscriptWithProvenance,
  extractRuntimeReferenceEntries,
} from './context'
import { buildChatCompactionCheckpointMetadata } from './compaction'
import {
  buildAtomicUnitChatCompactionDeltas,
  buildInitialAtomicUnitChatCompactionMessageInputs,
} from '../../../../services/atomic-units/AtomicUnitChatCompactionHost'
import { buildAtomicUnitAssertionDeltaCompaction } from '../../../../services/atomic-units/AtomicUnitAssertionDeltaCompactionService'

describe('Canonical-agent chat context compaction resume', () => {
  it('replays one persisted summary plus only recent transcript entries', () => {
    const cutoffAt = new Date('2026-07-11T12:01:00.000Z')
    const canonicalReferences = {
      schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
      snapshot_kind: 'canonical',
      workspace_sources: [{ title: 'Invoice', kind: 'invoice', entity_id: 'invoice-1' }],
    }
    const block = {
      id: 'block-1',
      session_id: 'session-1',
      tenant_id: 'tenant-1',
      block_type: 'transcript_summary',
      generation: 1,
      content: '[System Summary of Prior Evidence]\nInvoice invoice-1 remains relevant.',
      metadata: buildChatCompactionCheckpointMetadata({
        messages: [],
        cutoffAt,
        runtimeReferences: canonicalReferences,
      }),
      created_at: cutoffAt,
    }
    const recentStep = {
      tool_call_id: 'call-2',
      tool_key: 'connected_result_read',
      normalized_input_json: { refs: ['invoice-1'] },
      input_json: {},
      result_json: {
        tool_result: JSON.stringify({ status: 'success', records: [{ ref: 'invoice-1' }] }),
        runtime_references: {
          schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
          snapshot_kind: 'unchanged',
        },
      },
      result_status: 'success',
      created_at: new Date('2026-07-11T12:02:00.000Z'),
    } as any
    const recentMessage = {
      role: 'user',
      content: 'Expand invoice-1.',
      created_at: new Date('2026-07-11T12:03:00.000Z'),
    } as any

    const transcript = buildSessionTranscript({
      steps: [recentStep],
      chatMessages: [recentMessage],
      compactionBlock: block,
    })

    expect(transcript).toHaveLength(4)
    expect(transcript[0]).toMatchObject({
      role: 'system',
      content: expect.stringContaining('invoice-1'),
    })
    expect(transcript.at(-1)).toEqual({ role: 'user', content: 'Expand invoice-1.' })
    expect(extractRuntimeReferenceEntries([recentStep], block)).toEqual([canonicalReferences])
  })

  it('replays a turn-scoped background dependency result as trusted runtime context', () => {
    const transcript = buildSessionTranscript({
      steps: [],
      chatMessages: [
        {
          role: 'user',
          content: 'Continue the evidence research.',
          created_at: new Date('2026-07-12T12:00:00.000Z'),
        } as any,
      ],
      runtimeBlocks: [
        {
          id: 'background-block-1',
          session_id: 'session-1',
          tenant_id: 'tenant-1',
          block_type: 'background_dependency_result',
          generation: 0,
          content:
            '[BACKGROUND DEPENDENCY RESULT]\n{"schema":"sara.chat.background-result.v1","status":"completed"}',
          metadata: { chat_turn_id: 'turn-1' },
          created_at: new Date('2026-07-12T12:00:01.000Z'),
        },
      ],
    })

    expect(transcript).toEqual([
      { role: 'user', content: 'Continue the evidence research.' },
      {
        role: 'system',
        content: expect.stringContaining('sara.chat.background-result.v1'),
      },
    ])
  })

  it('restores genuine persisted-user provenance from stable identities after hydration', () => {
    const hydrated = buildSessionTranscriptWithProvenance({
      steps: [],
      chatMessages: [
        {
          id: 'message-after-restart',
          role: 'user',
          content: '  Keep this genuine user text exactly.\n',
          created_at: new Date('2026-07-12T12:00:00.000Z'),
        } as any,
      ],
    })
    const restartedMessages = hydrated.messages.map((message) => ({ ...message }))
    const inputs = buildInitialAtomicUnitChatCompactionMessageInputs(
      restartedMessages,
      hydrated.sources
    )
    const compacted = buildAtomicUnitAssertionDeltaCompaction(
      buildAtomicUnitChatCompactionDeltas({
        messages: inputs,
        active_object_refs: [],
        run_ref: 'agent_session_run:restart-run',
        run_status: 'completed',
      })
    )
    const rendered = JSON.parse(compacted.content.split('\n')[1] ?? '[]') as Array<
      Record<string, unknown>
    >

    expect(restartedMessages[0]).not.toBe(hydrated.messages[0])
    expect(hydrated.sources).toEqual([
      {
        message_index: 0,
        source_identity: 'chat_message:message-after-restart',
        origin: 'persisted_chat_message',
      },
    ])
    expect(inputs[0]).toMatchObject({
      provenance: 'user_authored',
      source_identity: 'chat_message:message-after-restart',
      source_origin: 'persisted_chat_message',
    })
    expect(rendered).toContainEqual({
      kind: 'user_message',
      exact_text: '  Keep this genuine user text exactly.\n',
      provenance: {
        kind: 'persisted_user_message',
        source_identity: 'chat_message:message-after-restart',
        source_origin: 'persisted_chat_message',
      },
    })
  })
})

describe('historical chat write receipts', () => {
  const payload = { content: 'Die vollständige Antwort.', details: 'Vollständige Quellenprüfung.' }
  const saved = { id: 'reply', role: 'assistant', thread_id: 'thread', content: payload.content,
    message_params: { details: payload.details, sara_writer: 'main', sara_source_turn: 'chat_turn:source' },
    created_at: new Date('2026-10-23T01:00:01Z') }
  const result = { status: 'success', action_log_id: 'journal', execution: { status: 'success' },
    message: saved, engine_ms: 7 }
  const step = (tool: string, value: unknown) => ({
    id: 'step', tool_call_id: 'call', tool_key: tool, normalized_input_json: payload, input_json: {},
    result_json: { tool_result: JSON.stringify(value) }, result_status: (value as any)?.status === 'error' ? 'error' : 'success',
    created_at: new Date('2026-10-23T01:00:00Z'),
  } as any)

  it('uses the canonical receipt for identical answer text while retaining the call, visible reply, Details and provenance', () => {
    const transcript = buildSessionTranscriptWithProvenance({ steps: [step('chat_message_create', result)], chatMessages: [saved as any] })
    const call = JSON.parse(transcript.messages[0].content)
    const replay = JSON.parse(transcript.messages[1].content)
    const receipt = JSON.parse(replay.result)
    expect(call.payload).not.toHaveProperty('content')
    expect(call.payload).not.toHaveProperty('details')
    expect(call.payload.content_delivery).toEqual({ message_id: saved.id, state: 'stored_with_visible_message' })
    expect(call.payload.details_delivery).toEqual({ message_id: saved.id, state: 'stored_with_visible_message' })
    expect(transcript.messages.filter(item => item.content.includes(payload.content))).toHaveLength(1)
    expect(replay).toMatchObject({ type: 'tool_result', tool_use_id: 'call', tool: 'chat_message_create',
      payload_delivery: 'identical_to_preceding_tool_call.payload', status: 'success' })
    expect(replay).not.toHaveProperty('payload')
    expect(receipt).toMatchObject({ status: 'success', action_log_id: 'journal', engine_ms: 7,
      message: { id: saved.id, content_delivery: `same_as_visible_chat_message:${saved.id}`,
        details_delivery: `same_as_visible_chat_message:${saved.id}`,
        message_params: { sara_writer: 'main', sara_source_turn: 'chat_turn:source' } } })
    expect(receipt.message).not.toHaveProperty('content')
    expect(receipt.message.message_params).not.toHaveProperty('details')
    expect(transcript.messages[2].content).toContain(payload.content)
    expect(JSON.parse(transcript.messages[3].content)).toEqual({
      type: 'previous_reply_metadata', source_role: 'assistant', details: payload.details,
    })
    expect(transcript.messages.filter(item => item.content.includes(payload.details))).toHaveLength(1)
    expect(transcript.sources.map(source => source.source_identity)).toEqual([
      'agent_session_step:step:tool_call', 'agent_session_step:step:tool_result', 'chat_message:reply', 'chat_message:reply',
    ])
  })

  it('keeps one authored long-answer carrier and only the real atomic ID/proof receipt without runtime diagnostics', () => {
    const longPayload = { content: 'Die lange vollständige Antwort. '.repeat(150), details: 'Die ausführliche Prüfung. '.repeat(100) }
    const atomic = { message_id: 'reply', action_log_id: 'journal',
      runtime_authority: { step_settled: true, step_id: 'step' },
      runtime_timings: { 'turn.context_ms': 741, 'turn.utility_ms': 183 }, business_provenance: { writer: 'main' } }
    const atomicStep = { ...step('chat_message_create', atomic), normalized_input_json: longPayload, result_json: atomic }
    const transcript = buildSessionTranscriptWithProvenance({ steps: [atomicStep], chatMessages: [] })
    const call = JSON.parse(transcript.messages[0].content), replay = JSON.parse(transcript.messages[1].content)
    expect(call.payload).toEqual(longPayload)
    expect(replay).toMatchObject({ tool_use_id: 'call', tool: 'chat_message_create', status: 'success',
      payload_delivery: 'identical_to_preceding_tool_call.payload' })
    expect(replay).not.toHaveProperty('payload')
    expect(transcript.messages[1].content).not.toContain(longPayload.content)
    expect(transcript.messages[1].content).not.toContain(longPayload.details)
    expect(JSON.parse(replay.result)).toEqual({ message_id: 'reply', action_log_id: 'journal',
      runtime_authority: { step_settled: true, step_id: 'step' }, business_provenance: { writer: 'main' } })
    expect(transcript.messages[1].content).not.toContain('runtime_timings')
    expect(atomic.runtime_timings).toEqual({ 'turn.context_ms': 741, 'turn.utility_ms': 183 })
  })

  it.each([
    ['rescued answer', 'chat_message_create', { ...result, message: { ...saved, content: 'Serverseitig ergänzte Antwort.' } }],
    ['server Details', 'chat_message_create', { ...result, message: { ...saved, message_params: { ...saved.message_params, details: 'Zusätzliche Server-Provenienz.' } } }],
    ['other tool', 'workspace_read', { ...result, runtime_timings: { value: 12 } }],
    ['failed write', 'chat_message_create', { ...result, status: 'error', message_id: 'reply',
      runtime_authority: { step_settled: true, step_id: 'step' }, runtime_timings: { value: 12 } }],
  ])('preserves the full %s result', (_name, tool, value) => {
    const transcript = buildSessionTranscript({ steps: [step(tool as string, value)], chatMessages: [] })
    const replay = JSON.parse(transcript[1].content)
    expect(replay.result).toBe(JSON.stringify(value))
    if (tool !== 'chat_message_create' || (value as any).status === 'error') expect(replay.payload).toEqual(payload)
  })
})
