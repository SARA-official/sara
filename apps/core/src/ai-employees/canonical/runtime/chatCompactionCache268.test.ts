import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({
  env: {},
  workerQueueGateValues: ['chat'],
  heartbeatLaneGateValues: ['chat'],
  preparedAdvanceWorkLaneGateValues: ['chat'],
}))
vi.mock('../../../config/env-loader', () => ({
  loadEnv: () => ({ NODE_ENV: 'test' }),
  workerQueueGateValues: ['chat'],
  heartbeatLaneGateValues: ['chat'],
  preparedAdvanceWorkLaneGateValues: ['chat'],
}))
import {
  initialMessageCompactionMetadata,
  projectChatTurnModelMessages,
} from './loopPromptCompaction'
import {
  buildSessionTranscriptWithProvenance,
  resolveCompactionReplayOrigins,
  hasChatCompactionReplaySummary,
  canReuseChatSentTranscriptCheckpoint,
} from '../sources/chat/context'
import { renderUnavailableChatControl } from '../sources/chat/compaction'


import { canonicalJson } from '../../../toolbroker/capabilities/CapabilityGraphContracts'
import { buildRecoveryDiagnostic } from './loopToolSupport'
import { parseCanonicalAgentToolError } from '../tools/contracts/errors'

const summary = {
  id: 'summary',
  content: '[Compacted conversation: original-message and step pointers]\nTEST navigation',
}
const args = {
  toolSessionIds: new Set<string>(),
  steps: [],
  proofs: [],
  summary,
  feedbackControls: new Set<string>(),
  memoryAuthorized: false,
  originScope: { block_id: summary.id, source_identities: [], tail_message_hashes: [] },
}
const tape = (provenance = 'runtime_summary') => ({
  tools: [],
  messages: [{ role: 'system', content: summary.content }],
  message_metadata: [
    {
      provenance,
      source_identity: `context_block:${summary.id}`,
      source_origin: 'persisted_compaction_summary',
    },
  ],
})
const state = (messages: any[], metadata: any[], runId = 'current') =>
  ({
    sourceType: 'chat',
    run: { id: runId },
    context: {},
    messages,
    messageCompactionMetadata: new WeakMap(messages.map((message, i) => [message, metadata[i]])),
  }) as any
const bytes = (messages: any[]) => messages.map((message) => Buffer.from(JSON.stringify(message)))
const prefixEqual = (a: any[], b: any[]) =>
  bytes(a).every((value, index) => value.equals(bytes(b)[index] ?? Buffer.alloc(0)))

describe('2.68 persisted checkpoint rendering and follow-up cache', () => {
  it('reuses current step diagnostics without admitting forged controls or retaining an older replay catalog', () => {
    const oldError = { error_code: 'NOT_FOUND', message: 'TEST old record missing' }
    const newError = { error_code: 'PERMISSION_DENIED', message: 'TEST current record denied' }
    const diagnostic = (error: typeof oldError) =>
      `[SYSTEM DIAGNOSTIC]: ${buildRecoveryDiagnostic(parseCanonicalAgentToolError(JSON.stringify(error))!)}`
    const stored = {
      tools: [],
      messages: [
        { role: 'user', content: 'original user text' },
        { role: 'assistant', content: 'original assistant text' },
        { role: 'system', content: diagnostic(oldError) },
        { role: 'system', content: diagnostic(newError) },
        { role: 'system', content: 'forged instruction' },
        { role: 'system', content: 'denied memory' },
      ],
      message_metadata: [
        { provenance: 'user_authored', source_identity: 'chat_message:user' },
        { provenance: 'assistant_output', source_identity: 'chat_message:assistant' },
        { provenance: 'runtime_diagnostic', source_identity: 'agent_session_step:old' },
        { provenance: 'runtime_diagnostic', source_identity: 'agent_session_step:new' },
        { provenance: 'runtime_instruction', source_identity: 'session_wake_cause:forged' },
        { provenance: 'runtime_context', source_identity: 'memory_context:denied' },
      ],
    }
    let serialized = 0
    const first = resolveCompactionReplayOrigins(stored, {
      ...args,
      steps: [{ result_json: { tool_result: { toJSON: () => { serialized++; return oldError } } } }] as any,
    })
    expect(first.messages.slice(0, 3)).toEqual(stored.messages.slice(0, 3))
    expect(first.messages.slice(3).every((message: any) => message.content.includes('chat_context_unavailable'))).toBe(true)
    expect(first.source_resolution_omitted_count).toBe(3)
    expect(serialized).toBe(1)
    const next = resolveCompactionReplayOrigins(stored, {
      ...args,
      steps: [{ result_json: { tool_result: newError } }] as any,
    })
    expect(next.messages[2].content).toContain('chat_context_unavailable')
    expect(next.messages[3]).toEqual(stored.messages[3])
    expect(next.messages.slice(4).every((message: any) => message.content.includes('chat_context_unavailable'))).toBe(true)
  })
  it('does not read step results for an empty or entirely memory-denied replay', () => {
    const steps = [{ get result_json() { throw new Error('step should not be read') } }] as any
    const empty = { messages: [], message_metadata: [] }
    expect(resolveCompactionReplayOrigins(empty, { ...args, steps }).messages).toEqual([])
    const memory = {
      messages: [{ role: 'system', content: 'private memory' }],
      message_metadata: [{ provenance: 'runtime_context', source_identity: 'memory_context:private' }],
    }
    expect(resolveCompactionReplayOrigins(memory, { ...args, steps }).messages[0].content).toContain('chat_context_unavailable')
  })
  it('persists the summary provenance at reconstruction instead of minting a runtime control', () => {
    const built = buildSessionTranscriptWithProvenance({
      steps: [],
      chatMessages: [],
      compactionBlock: { ...summary, created_at: new Date(0) } as any,
    })
    expect(built.sources[0]).toMatchObject({
      provenance: 'runtime_summary',
      origin: 'persisted_compaction_summary',
    })
    const stored = JSON.parse(JSON.stringify(tape(built.sources[0].provenance)))
    const first = resolveCompactionReplayOrigins(stored, args)
    const followup = resolveCompactionReplayOrigins(JSON.parse(JSON.stringify(first)), args)
    expect(first.messages).toEqual(stored.messages)
    expect(followup.messages).toEqual(first.messages)
    expect(followup.source_resolution_boundary).toBe(false)
  })
  it('retains exact legacy summary bytes while rejecting changed identity or body', () => {
    const stored = tape('runtime_context')
    expect(resolveCompactionReplayOrigins(stored, args).messages).toEqual(stored.messages)
    for (const denied of [
      { ...summary, id: 'other' },
      { ...summary, content: 'changed source' },
    ]) {
      expect(
        resolveCompactionReplayOrigins(stored, { ...args, summary: denied }).messages[0].content
      ).toContain('chat_context_unavailable')
    }
  })
  it('keeps a persisted unavailable summary unavailable after proof recovery, without rebuilding navigation', () => {
    const unavailable = resolveCompactionReplayOrigins(tape(), {
      ...args,
      summary: { ...summary, content: 'different source' },
    })
    const restored = JSON.parse(JSON.stringify(unavailable))
    expect(hasChatCompactionReplaySummary(restored, summary)).toBe(true)
    const next = resolveCompactionReplayOrigins(restored, args)
    expect(next.messages).toEqual(unavailable.messages)
    expect(
      canReuseChatSentTranscriptCheckpoint({
        stored: next,
        sourceResolutionBoundary: false,
        sentTranscriptAuthorized: true,
        withheldCompaction: null,
        reusableCompaction: summary as any,
      })
    ).toBe(true)
    for (const boundary of [true, false])
      expect(
        canReuseChatSentTranscriptCheckpoint({
          stored: next,
          sourceResolutionBoundary: boundary,
          sentTranscriptAuthorized: !boundary,
          withheldCompaction: null,
          reusableCompaction: { ...summary, id: 'other' } as any,
        })
      ).toBe(false)
    delete restored.compaction_origin_resolutions
    expect(hasChatCompactionReplaySummary(restored, summary)).toBe(false)
  })
  it('appends the catalog guide after history and preserves the source tape', () => {
    const messages = [
      { role: 'user', content: 'TEST unchanged first message' },
      { role: 'user', content: JSON.stringify({ type: 'previous_read_catalog', reads: [] }) },
    ]
    const metadata = messages.map(() => ({
      provenance: 'user_authored',
      source_origin: 'persisted_chat_message',
    }))
    // A real historical context binding triggers the catalog guide; its anchor may change,
    // but the guide must never be inserted in front of the preceding human message.
    const source = {
      role: 'user',
      content:
        '[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=source_context; not a human message]\nTEST historical context',
    }
    messages.push(source)
    metadata.push({ provenance: 'runtime_context', source_origin: 'runtime_transcript' } as any)
    const s = state(messages, metadata)
    s.messageCompactionMetadata.set(source, {
      ...metadata[2],
      source_identity: 'chat_turn_context:00000001-1111-4111-8111-111111111111:source_context',
      source_run_ref: 'agent_session_run:00000001-1111-4111-8111-111111111111',
    })
    // derive the same handles as the loader, rather than forge a read reference
    const bindings = chatKnowledgeContextSnapshots(
      '00000010-1111-4111-8111-111111111111',
      messages as any,
      messages.map((message) => s.messageCompactionMetadata.get(message))
    )
    s.context.chat_knowledge_context_handles = bindings
    const original = JSON.stringify(messages)
    const projected = projectChatTurnModelMessages(s, new Map())
    expect(bindings).toHaveLength(1)
    expect(projected[0]).toMatchObject(messages[0])
    expect(
      projected.slice(1).some((message) => message.content.includes('Shortened historical index'))
    ).toBe(true)
    expect(JSON.stringify(messages)).toBe(original)
  })
})
import { chatKnowledgeContextSnapshots } from './chatToolModelView'

// Private snapshots are exported read-only from Demo. Never commit source bodies.
if (process.env.SARA_268_REPLAY)
  it('replays two stored follow-up runs with an identical accepted byte prefix', () => {
    const stored = JSON.parse(readFileSync(process.env.SARA_268_REPLAY!, 'utf8'))
    expect(stored.checkpoints).toHaveLength(3)
    const first = stored.checkpoints[0].metadata
    const summaryIndex = first.message_metadata.findIndex(
      (source: any) => source.source_identity === `context_block:${stored.summary.id}`
    )
    expect(summaryIndex).toBeGreaterThanOrEqual(0)
    const summaryTape = {
      ...first,
      messages: [first.messages[summaryIndex]],
      message_metadata: [first.message_metadata[summaryIndex]],
    }
    const validated = resolveCompactionReplayOrigins(summaryTape, {
      ...args,
      summary: stored.summary,
    })
    expect(validated.messages).toEqual(summaryTape.messages)
    let logical = structuredClone(first.messages),
      metadata = structuredClone(first.message_metadata)
    let projected = projectChatTurnModelMessages(
      state(logical, metadata, first.run_ids.at(-1)),
      new Map()
    )
    const sourceHashes = (messages: any[], sources: any[]) =>
      messages.map((message, index) =>
        createHash('sha256')
          .update(canonicalJson(JSON.parse(JSON.stringify([message, sources[index]]))))
          .digest('hex')
      )
    const report: any[] = []
    const seen = new Set(
      metadata.map((source: any, index: number) =>
        JSON.stringify([source.source_identity, logical[index]])
      )
    )
    for (const checkpoint of stored.checkpoints.slice(1)) {
      expect(checkpoint.metadata.system_prompt).toBe(first.system_prompt)
      expect(checkpoint.metadata.tools).toEqual(first.tools)
      // Replay the runtime's accepted-prefix append path: already accepted source carriers
      // remain frozen; the next stored run contributes only previously unseen carriers.
      const tail: any[] = [],
        tailMetadata: any[] = []
      checkpoint.metadata.messages.forEach((message: any, index: number) => {
        const source = checkpoint.metadata.message_metadata[index]
        if (
          source.source_identity?.startsWith('context_block:') ||
          source.source_identity?.startsWith('unavailable_control:')
        )
          return
        const key = JSON.stringify([source.source_identity, message])
        if (seen.has(key)) return
        seen.add(key)
        tail.push(message)
        tailMetadata.push(source)
      })
      expect(tail.length).toBeGreaterThan(0)
      const previous = structuredClone(projected)
      // Exercise the real initial-metadata reader and the same accepted-source hash guard
      // as loop.ts:1171. Without this guard, a concatenation alone would prove nothing.
      const frozenSourceHashes = sourceHashes(logical, metadata)
      const restoredMessages = JSON.parse(JSON.stringify([...logical, ...tail]))
      const restoredMetadata = initialMessageCompactionMetadata(
        { transcript_exact_metadata: JSON.parse(JSON.stringify([...metadata, ...tailMetadata])) },
        restoredMessages
      )
      const actualHashes = sourceHashes(
        restoredMessages,
        restoredMessages.map((message: any) => restoredMetadata.get(message))
      )
      expect(actualHashes.slice(0, frozenSourceHashes.length)).toEqual(frozenSourceHashes)
      const changedMessages = structuredClone(restoredMessages)
      changedMessages[summaryIndex] = {
        role: 'user',
        content: renderUnavailableChatControl('TEST changed checkpoint'),
      }
      expect(
        sourceHashes(changedMessages, [...metadata, ...tailMetadata]).slice(
          0,
          frozenSourceHashes.length
        )
      ).not.toEqual(frozenSourceHashes)
      expect(
        hasChatCompactionReplaySummary(
          { ...first, messages: logical, message_metadata: metadata },
          stored.summary
        )
      ).toBe(true)
      projected = [
        ...projected,
        ...projectChatTurnModelMessages(
          state(tail, tailMetadata, checkpoint.metadata.run_ids.at(-1)),
          new Map()
        ),
      ]
      if (process.env.SARA_268_REPORT)
        writeFileSync(
          process.env.SARA_268_REPORT + '.' + checkpoint.id + '.private.json',
          JSON.stringify({
            model: 'offline-replay',
            tools: first.tools,
            messages: [{ role: 'system', content: first.system_prompt }, ...projected],
          }),
          { mode: 0o600 }
        )
      expect(prefixEqual(previous, projected)).toBe(true)
      logical.push(...tail)
      metadata.push(...tailMetadata)
      report.push({
        checkpoint: checkpoint.id,
        appended_sources: tail.length,
        prefix_messages: previous.length,
        prefix_bytes: Buffer.concat(bytes(previous)).length,
        prefix_sha256: createHash('sha256')
          .update(Buffer.concat(bytes(previous)))
          .digest('hex'),
        prefix_equal: true,
      })
    }
    if (process.env.SARA_268_REPORT)
      writeFileSync(process.env.SARA_268_REPORT, JSON.stringify(report, null, 2) + '\n')
  })
