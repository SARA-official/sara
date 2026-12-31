import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../../config/database'
import type { CanonicalAgentExecutorInput } from '../../tools/executor'
import { createChatAttemptHints, dispatchCanonicalAgentOperation, restoreCanonicalAgentModelCall, type CanonicalAgentOperationContext } from './canonicalToolDispatch'
import { ChatReplyStream } from '../chatReplyStream'
import { validateRecoveredChatReply } from '../chatReplyStreamRecovery'
import { admitChatExecutionCarrier } from '../toolSchemaProjection'
import { enforceCanonicalAgentToolResultBudget } from '../toolResultBudget'
import type { ChatReadCoverageCount, ChatSourceCoverageRead } from '../loopToolSupport'
import { validationError } from '../../tools/executor/errors'
import { executeCanonicalAgentChatTool } from '../../tools/executor/chatTools'
import { coreEngine } from '../../../../coreengine/coreEngine'
import { formatToolBrokerError } from '../../tools/executor/toolBrokerTools'
import { normalizeToolBrokerError, ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { GenericHttpAdapter } from '../../../../connectors/adapters/GenericHttpAdapter'
import { UniversalConnectorHttpClient } from '../../../../services/uconnector/UniversalConnectorHttpClient'
import * as proactivePolicy from '../../../../services/ProactivePolicy'
import * as proactiveJudgment from '../../../../services/ProactiveSourceClaimJudgment'

vi.mock('../../../../services/ProactiveSourceClaimJudgment', async () => {
  const { recordClaimQualityFailure, appendChatClaimFailureNotice } = await vi.importActual<typeof proactiveJudgment>('../../../../services/ProactiveSourceClaimJudgment')
  return { recordClaimQualityFailure, appendChatClaimFailureNotice, repairChatSourceClaims: vi.fn(async (_db: unknown, input: { content: string; details?: string }) => ({ content: input.content, ...(input.details === undefined ? {} : { details: input.details }) })), judgeProactiveSourceClaims: vi.fn(async (_db: unknown, input: Parameters<typeof proactiveJudgment.judgeProactiveSourceClaims>[1]) => ({
    unsupportedSources: [], judgments: (['content', 'details'] as const).flatMap(field => {
      const content = input[field] ?? ''
      return [...new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(content)].flatMap(segment => {
        const sentence = segment.segment.trim()
        if (!sentence) return []
        const start = segment.index + segment.segment.indexOf(sentence)
        return [...new Set((Array.isArray(input.deltas) ? input.deltas : []).flatMap(delta =>
          delta?.status === 'unavailable' && typeof delta.source === 'string' ? [delta.source as string] : []))]
          .map(source => ({ sentence, start, end: start + sentence.length, sentenceHash: createHash('sha256').update(sentence).digest('hex'),
            source, field, score: 0, decision: 'no' as const, mode: 'jev' as const }))
      })
    }),
  })) }
})

const recoveryPorts = vi.hoisted(() => ({ owner: vi.fn(async () => ({ ownerPrefix: 'Owner' })), createAI: vi.fn(() => { throw new Error('REGENERATION_FORBIDDEN') }) }))
vi.mock('../../sharedVoice', async importOriginal => ({
  ...await importOriginal<typeof import('../../sharedVoice')>(), loadSourceTurnOwnerPrompt: recoveryPorts.owner,
}))

vi.mock('../../../../services/AIService', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../services/AIService')>(), createProfiledAIService: recoveryPorts.createAI,
}))

const qualityGateway = vi.hoisted(() => ({ native: vi.fn(), generate: vi.fn(), trace: vi.fn() }))
vi.mock('../../../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class {
  evaluateNativeIntent = qualityGateway.native; generate = qualityGateway.generate
} }))
vi.mock('../../../../ai-runtime/traces/AICallTraceService', () => ({ AICallTraceService: class { record = qualityGateway.trace } }))

const customChange = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock('../customRecordChange', () => ({ executeCustomRecordChange: customChange.execute }))

const coverageCalls = vi.hoisted(() => ({ select: vi.fn(() => []) }))
vi.mock('../loopToolSupport', () => ({
  OPEN_CHAT_READ_STATE: 'open_chat_read_continuations',
  currentOpenChatReadState: (value: unknown) => value,
  chatSourceCoverageReadsForFinalization: coverageCalls.select,
  injectHiddenOccTimestamps: async ({ payload }: { payload: Record<string, unknown> }) => payload,
}))
vi.mock('../../tools/executor/principalMailExposure', () => ({
  labelPrincipalMailDerivedPayload: async ({ payload }: { payload: Record<string, unknown> }) => payload,
}))
vi.mock('../../tools/executor/references', async importOriginal => ({
  ...await importOriginal<typeof import('../../tools/executor/references')>(),
  resolveKnowledgePageCursor: () => ({ kind: 'unavailable' }),
}))
vi.mock('../chatSourceAttachment', () => ({ attachAutoSourcesToChatPayload: (payload: unknown) => payload }))
vi.mock('./payloadEnrichment', async importOriginal => ({
  ...await importOriginal<typeof import('./payloadEnrichment')>(),
  enrichChatMessageCreatePayload: ({ payload }: { payload: unknown }) => payload,
  enrichWorkspaceEvidenceReportPayload: ({ payload }: { payload: unknown }) => payload,
  readPendingUserMessageIds: () => [],
}))

const selectors = { domain: 'document', read_mode: 'enumeration', answer_contract: 'list',
  selectors: [{ type: 'filename_or_title', text: 'Original literal terms' }] }
const deadline = { result: { status: 'partial', records: [{ ref: 'authorized-partial' }],
  read_adapter_meta: { read_outcome: { status: 'deadline', retryable: true },
    coverage: { status: 'partial', complete_for_request: false } } } }

interface History {
  id: string
  normalized_input_json: unknown
  input_json: unknown
  result_status: string
  result_json: unknown
}
function history(result: unknown = deadline, payload: unknown = selectors): History {
  return { id: randomUUID(), normalized_input_json: payload, input_json: { ignored: 'raw carrier' },
    result_status: 'success', result_json: { tool_result: JSON.stringify(result) } }
}
function fixture(rows: History[] = [], overrides: Partial<CanonicalAgentOperationContext> = {}) {
  const queries: CompiledQuery[] = []
  const checkpoints = new Map<string, any>()
  const checkpointEvents: string[] = []
  const checkpointSnapshots: Array<{ key: string; value: any }> = []
  let checkpointWrites = true, crashAfterCheckpoint = false
  let queryOverride: ((query: CompiledQuery) => Record<string, any>[] | undefined) | undefined
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('chat_reply_checkpoint')) {
      if (!checkpointWrites) return { rows: [] }
      const key = query.parameters.find(value => typeof value === 'string' && value.startsWith('chat_')) as string
      const raw = query.parameters.find(value => typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) as string
      checkpoints.set(key, JSON.parse(raw)); checkpointSnapshots.push({ key, value: structuredClone(checkpoints.get(key)) }); checkpointEvents.push(key + ':' + (checkpoints.get(key)?.quality ?? 'receipt'))
      if (crashAfterCheckpoint) { crashAfterCheckpoint = false; throw new Error('INJECTED_CRASH_AFTER_DRAFT_CHECKPOINT') }
      return { rows: [{ id: 'step' }] }
    }
    return { rows: queryOverride?.(query) ?? rows }
  } }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const executeTool = vi.fn(async (_input: CanonicalAgentExecutorInput) => JSON.stringify({ result: { status: 'success', records: [{ ref: 'actual-read' }] } }))
  const context: CanonicalAgentOperationContext = {
    db, tenantId: 'tenant', agentId: 'agent', userId: 'actor', chatTurnId: 'turn', sourceType: 'chat',
    state: { session: { id: 'session' }, run: { id: 'current-run' }, context: {} as never, referenceStore: {} as never },
    sourceAdapter: { injectHiddenFields: vi.fn(), executeTool }, ...overrides,
  }
  const dispatch = async (payload: Record<string, unknown> = selectors, toolName = 'workspace_read') => {
    const operation = await dispatchCanonicalAgentOperation(context, toolName, payload, null)
    return JSON.parse(await operation.execute({})) as Record<string, unknown>
  }
  return { context, queries, executeTool, dispatch, checkpoints, checkpointEvents, checkpointSnapshots, overrideQueries: (callback: typeof queryOverride) => { queryOverride = callback }, crashAfterPin: () => { crashAfterCheckpoint = true }, denyCheckpoint: () => { checkpointWrites = false } }
}

describe('Answer Core delivery of a copied legacy heading', () => {
  it.each(['clean', 'one head', 'two heads', 'source-only repair', 'changed after review'])('%s', async kind => {
    const { context, executeTool, checkpoints } = fixture()
    const head = '[SARA REPLY · 2026-12-03 09:25:00 GMT+01:00 Europe/Vienna]\n'
    const answer = 'The requested report is ready.'
    const expected = kind === 'two heads' || kind === 'source-only repair' ? head + answer : answer
    const raw = kind === 'clean' ? answer : head + expected
    const review = Object.assign(vi.fn(async (content: string, repairAllowed: boolean) =>
      kind === 'source-only repair' && repairAllowed ? { content, sources: [] } : null),
    { assertActive: vi.fn(), admitDelivery: vi.fn(), signal: new AbortController().signal, wait: async <T>(work: Promise<T>) => work })
    context.answerCoreReview = review
    const write = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as Awaited<ReturnType<typeof coreEngine.execute>>)
    executeTool.mockImplementationOnce(async input => {
      const payload = kind === 'changed after review' ? { ...input.payload, content: 'Different content.' } : input.payload
      return (await executeCanonicalAgentChatTool({ input, db: context.db, parsed: { data: payload } }))!
    })
    const routing = { thread_id: randomUUID(), agent_session_id: randomUUID(), agent_session_run_id: randomUUID(), chat_turn_id: randomUUID() }
    try {
      const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', { ...routing, content: raw }, null)
      const result = await operation.execute({ runtime: { sessionId: routing.agent_session_id, runId: routing.agent_session_run_id,
        chatTurnId: routing.chat_turn_id, stepId: randomUUID(), runLeaseOwner: 'lease-owner', runLeaseGeneration: 2 } })
      expect(review.mock.calls.map(([content]) => content)).toEqual(kind === 'source-only repair' ? [expected, expected] : [expected])
      expect(review.admitDelivery).toHaveBeenCalledOnce()
      if (kind === 'changed after review') {
        expect(result).toContain('ANSWER_CORE_DELIVERY_CHANGED')
        expect(write).not.toHaveBeenCalled()
        expect(checkpoints.get('chat_final_draft')).toMatchObject({ answer_core_reviewed: true, payload: { content: expected } })
      } else {
        expect(result).not.toContain('ANSWER_CORE_DELIVERY_CHANGED')
        expect(write).toHaveBeenCalledOnce()
        expect(write.mock.calls[0]?.[0].raw_intent).toMatchObject({ payload: { content: expected } })
      }
    } finally { write.mockRestore(); await context.db.destroy() }
  })
})

describe('streamed Chat source links', () => {
  it('accepts the authored selector pair and gives the canonical writer the resolved reply', async () => {
    const { context, executeTool } = fixture()
    context.state.run.tool_scope_snapshot_json = { open_chat_read_continuations: { count_reads: [], coverage_reads: [] } }
    const scope = {
      tenantId: context.tenantId, actorId: 'actor', sessionId: context.state.session.id,
      runId: context.state.run.id, turnId: 'turn',
    }
    const threadId = 'c5a1a206-8130-4b61-89ef-c84e6ce0b219'
    const messageId = '7305786d-7251-4adf-9cad-f9ea70dec283'
    const conversation = 'broker_reference_27'
    const message = 'broker_reference_28'
    const modelReferences = new Map([
      [conversation, { ...scope, handle: conversation, value: threadId }],
      [message, { ...scope, handle: message, value: messageId }],
    ])
    const reply = (thread: string, source: string) => [
      '| Quelle | Hinweis |',
      '| --- | --- |',
      `| [Hintergrundnachricht](/chat?conversation=${thread}&message=${source}) | Die Nachricht stammt aus dem Gespräch. |`,
    ].join('\n')
    const call = { id: 'reply-call', name: 'chat_message_create', arguments: {
      content: reply(conversation, message), details: 'Die Details bleiben erhalten.',
    } }
    let prefix = ''
    const filterText = (text: string) => text
    const wrapperToolName = 'capability_use'
    const stream = new ChatReplyStream({
      wrapperToolName, filterText, beforeRelease: async () => undefined,
      release: async delta => { prefix += delta.content; return true },
    })
    await stream.consume({ type: 'start', attemptId: 'attempt' })
    await stream.consume({ type: 'tool_call', index: 0, id: call.id, name: call.name,
      arguments: JSON.stringify(call.arguments) })
    expect(prefix).toContain(`message=${message}`)

    const restored = restoreCanonicalAgentModelCall(call, { modelReferences }, scope)
    expect(() => stream.assertComplete([restored])).not.toThrow()
    await validateRecoveredChatReply({ prefix, calls: [restored], outputLimit: false, wrapperToolName, filterText })

    const operation = await dispatchCanonicalAgentOperation(context, restored.name, restored.arguments, null)
    await operation.execute({})
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ content: reply(threadId, messageId), details: call.arguments.details }),
    }))
  })
})

describe('proactive unavailable-source reply finalization', () => {
  it('keeps the durable draft identity before quality checks and executes one coverage-labelled reply', async () => {
    const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue([
      { source: 'mail', status: 'unavailable', count: null },
    ])
    try {
      const { context, executeTool } = fixture([])
      context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
      const draft = { thread_id: 'thread', content: 'Die Aufgabe ist erledigt.\nAndere Arbeit bleibt erhalten.',
        sources: [{ ref: 'already-selected-source' }] }
      const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', draft, null)
      expect(read).not.toHaveBeenCalled()
      expect(operation.payload).toEqual(draft)
      await operation.execute({ runtime: { sessionId: 'session', runId: 'current-run', toolCallId: 'reply-call',
        stepId: 'step', runLeaseOwner: 'lease-owner', runLeaseGeneration: 2 } })
      expect(read).toHaveBeenCalledWith(context.db, { tenantId: 'tenant', userId: 'actor', threadId: 'thread', turnId: 'turn' })
      expect(executeTool).toHaveBeenCalledOnce()
      const written = executeTool.mock.calls[0]![0] as any
      expect(written.payload.content).toBe(draft.content)
      expect(written.payload.content).not.toContain('Posteingang konnte nicht geprüft werden.')
      expect(written.runtime.chatReplySourceStatusNotice).toContain('Posteingang konnte nicht geprüft werden.')
      expect(written.runtime.chatReplySourceStatusNotice).toContain('sind nicht bestätigt.')
      expect(written.runtime.chatReplySourceStatusNotice).not.toContain(draft.content)
      expect(written.payload.sources).toEqual(draft.sources)
      expect(written.runtime.chatReplyDraftIdentity.payload).toEqual(draft)
      expect(operation.payload).toEqual(draft)
    } finally { read.mockRestore() }
  })
  it('refuses the captured mixed-source zero claim and details-only variants before any writer call, then accepts a corrected report', async () => {
    const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue([
      { source: 'mail', status: 'unavailable', count: null }, { source: 'calendar', status: 'complete', count: 0 },
    ])
    try {
      const { context, executeTool, queries } = fixture([])
      context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
      for (const draft of [
        { content: 'Die Änderungszeitscheibe meldete für Kalender, Aufgaben, Posteingang, Wissen und Routineergebnisse null Einträge.' },
        { content: 'Posteingang: 0 neue Einträge.' },
        { content: 'Die Aufgabe ist erledigt.', details: 'Im Posteingang gab es keine neuen Mails.' },
        { content: '### Inbox\n0 entries' },
      ]) {
        const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', { thread_id: 'thread', ...draft }, null)
        const result = JSON.parse(await operation.execute({}))
        expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
        expect(result.detected).toMatchObject({ core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM',
          unavailable_sources: ['mail'], counts_known: false })
        expect(result.message).toContain('NOT been sent')
        expect(result.corrective_action).toContain('one corrected chat_message_create call')
        expect(result).toMatchObject({ runtime_retryable: false, planner_retryable: true })
        expect(executeTool).not.toHaveBeenCalled()
      }
      expect(queries).toHaveLength(0)
      const corrected = await dispatchCanonicalAgentOperation(context, 'chat_message_create', {
        thread_id: 'thread', content: 'Der geprüfte Kalender hat 0 Einträge. Posteingang konnte nicht geprüft werden.',
      }, null)
      await corrected.execute({})
      expect(executeTool).toHaveBeenCalledOnce()
      expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({
        content: 'Der geprüfte Kalender hat 0 Einträge. Posteingang konnte nicht geprüft werden.',
      }) }))
    } finally { read.mockRestore() }
  })
  it('does not query or label ordinary chat replies from model-supplied wake-like fields', async () => {
    const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas')
    try {
      const { context } = fixture([])
      const draft = { thread_id: 'thread', content: 'Hallo!',
        proactive_snapshot: { schema: 'sara.proactive.run.v1', source_turn_id: 'another-turn' },
        deltas: [{ source: 'mail', status: 'unavailable' }] }
      const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', draft, null)
      expect(operation.payload.content).toBe('Hallo!')
      expect(read).not.toHaveBeenCalled()
    } finally { read.mockRestore() }
  })
  it('uses the Jev verdict rather than independently refusing an action-list regex match', async () => {
    const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue([
      { source: 'mail', status: 'unavailable', count: null },
    ])
    const judge = vi.mocked(proactiveJudgment.judgeProactiveSourceClaims)
    judge.mockResolvedValueOnce({ unsupportedSources: [], judgments: [] })
    try {
      const { context, executeTool } = fixture([])
      context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
      const content = 'Bewusst nichts getan: kein Termin verschoben, kein Anruf, keine Mail, keine Aufgabe.'
      const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', {
        thread_id: 'thread', content,
      }, null)
      await operation.execute({})
      expect(judge).toHaveBeenLastCalledWith(context.db, expect.objectContaining({
        tenantId: 'tenant', userId: 'actor', runId: 'current-run', threadId: 'thread', content,
      }))
      expect(executeTool).toHaveBeenCalledOnce()
      const written = (executeTool.mock.calls[0]![0] as any).payload
      expect(written.content).toBe(content)
      expect(written.content).not.toContain('Posteingang konnte nicht geprüft werden.')
    } finally { read.mockRestore() }
  })
})

describe('1.73 persist-fail notice delivery', () => {
  it.each([
    { name: 'unsure-only first draft', spent: false, decisions: ['unsure', 'no'] as const, sent: true },
    { name: 'clear yes first draft', spent: false, decisions: ['yes'] as const, sent: false },
    { name: 'mixed yes and unsure first draft', spent: false, decisions: ['unsure', 'yes'] as const, sent: false },
    { name: 'clear yes after the server correction allowance', spent: true, decisions: ['yes'] as const, sent: true },
  ])('$name retains the answer/notice or the first clear-yes refusal', async ({ spent, decisions, sent }) => {
    const lane = fixture(); let correctionUsed = false
    Object.defineProperty(lane.context, 'chatReplySchemaCorrectionUsed', { get: () => correctionUsed })
    lane.context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
    const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue([{ source: 'mail', status: 'unavailable', count: null }])
    const judgments = decisions.map(decision => ({ sentence: 'Geprüftes Ergebnis.', start: 0, end: 19,
      sentenceHash: 'fixture', source: 'mail', field: 'content' as const, mode: 'jev' as const,
      decision, score: decision === 'yes' ? 0.8 : decision === 'no' ? 0.2 : 0.5 }))
    vi.mocked(proactiveJudgment.judgeProactiveSourceClaims).mockResolvedValueOnce({ unsupportedSources: ['mail'], judgments })
    const draft = { thread_id: 'thread', content: 'Geprüftes Ergebnis bleibt erhalten.', details: 'Vollständige Belege bleiben erhalten.',
      // A tool argument cannot spend the server-owned allowance.
      ...(!sent ? { chatReplySchemaCorrectionUsed: true } : {}) }
    try {
      const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', draft, null)
      correctionUsed = spent // Read at execution, not captured when the operation was prepared.
      const result = JSON.parse(await operation.execute({}))
      expect(lane.executeTool).toHaveBeenCalledTimes(sent ? 1 : 0)
      if (sent) {
        const payload = (lane.executeTool.mock.calls[0]![0] as any).payload
        expect(payload.content).toBe(draft.content)
        expect(payload.content).not.toContain('Posteingang konnte nicht geprüft werden.')
        expect(payload.details).toBe(draft.details)
      } else expect(result.detected.core_error_code).toBe('PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM')
      expect(operation.payload).toEqual(draft)
    } finally { read.mockRestore(); await lane.context.db.destroy() }
  })

  it.skipIf(!process.env.SARA_PERSISTFAIL_REPLAY_FILE)('delivers both stored refused-turn drafts with their original notice and content', async () => {
    const source = JSON.parse(readFileSync(process.env.SARA_PERSISTFAIL_REPLAY_FILE!, 'utf8'))
    expect(source.cases).toHaveLength(4)
    const report: unknown[] = [], nativeCalls = qualityGateway.native.mock.calls.length
    for (const c of source.cases) {
      const lane = fixture([], { tenantId: c.turn.tenant_id, userId: c.turn.actor_id, chatTurnId: c.turn.turn_id,
        chatReplySchemaCorrectionUsed: c.correction_used })
      lane.context.state.run.id = c.run
      lane.context.state.session.id = c.draft.agent_session_id
      lane.context.state.context.proactive_snapshot = c.proactive_snapshot
      const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue(c.deltas)
      vi.mocked(proactiveJudgment.judgeProactiveSourceClaims).mockResolvedValueOnce({
        unsupportedSources: [...new Set(c.judgments.filter((j: any) => j.decision !== 'no').map((j: any) => j.source))] as string[],
        judgments: c.judgments,
      })
      try {
        const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', c.draft, null)
        const result = JSON.parse(await operation.execute({}))
        expect(result.error_code).toBeUndefined()
        expect(lane.executeTool).toHaveBeenCalledOnce()
        const payload = (lane.executeTool.mock.calls[0]![0] as any).payload
        expect(payload.content).toBe(c.draft.content)
        expect(payload.content).not.toContain('Posteingang konnte nicht geprüft werden.')
        expect(payload.details).toBe(c.draft.details)
        expect(payload.sources).toEqual(c.draft.sources)
        expect(operation.payload).toEqual(c.draft)
        report.push({ run: c.run, step: c.step_index, sent_to_existing_writer: true,
          original_content_preserved: true, original_details_preserved: true, source_notice: true,
          content_sha256: createHash('sha256').update(c.draft.content).digest('hex') })
      } finally { read.mockRestore(); await lane.context.db.destroy() }
    }
    expect(qualityGateway.native.mock.calls.length).toBe(nativeCalls)
    if (process.env.SARA_PERSISTFAIL_REPLAY_REPORT) writeFileSync(process.env.SARA_PERSISTFAIL_REPLAY_REPORT,
      JSON.stringify({ cases: report, provider_calls: 0, scope: 'Actual dispatcher, stored original judgments/deltas; writer is an offline shadow port, no live insert.' }, null, 2) + '\n')
  })
})

describe('chat attempt hints', () => {
  it('executes each read and compares results independently of argument order and activity text', async () => {
    const annotate = createChatAttemptHints('turn', {})
    const { context, dispatch, executeTool } = fixture()
    // agentSessionScope uses the injected connection only inside a transaction.
    await context.db.transaction().execute(async trx => {
      context.db = trx
      const read = async (step: number, args: Record<string, unknown>) =>
        JSON.parse(annotate('workspace_read', args, step, JSON.stringify(await dispatch(args)), false))
      expect(await read(3, selectors)).not.toHaveProperty('repeat_of_step')
      expect(await read(5, { status_message: 'Reading again', ...selectors })).toMatchObject({
        repeat_of_step: 3, repeat_hint: 'Same as step 3, result unchanged',
      })
      executeTool.mockResolvedValueOnce(JSON.stringify({ result: { status: 'success', records: [{ ref: 'new' }] } }))
      expect(await read(6, selectors)).toMatchObject({
        repeat_of_step: 5, repeat_hint: 'Changed since step 5', result: { records: [{ ref: 'new' }] },
      })
      expect(await read(7, { ...selectors, page: 'next' })).not.toHaveProperty('repeat_of_step')
      expect(executeTool).toHaveBeenCalledTimes(4)
    })
  })

  it('keeps the first failure across retries, including writes, without marking writes as reads', () => {
    const annotate = createChatAttemptHints('turn', {})
    const write = (step: number, result: object, failed: boolean) =>
      JSON.parse(annotate('task_create', { title: 'Review' }, step, JSON.stringify(result), failed))
    const first = { error_code: 'VALIDATION_ERROR', message: 'Missing field' }
    expect(write(1, first, true)).toEqual(first)
    expect(write(2, { message: 'Second failure' }, true).previous_failure).toEqual(first)
    expect(write(3, { status: 'success' }, false)).toEqual({ status: 'success', previous_failure: first })
    expect(write(4, { status: 'success' }, false)).not.toHaveProperty('repeat_of_step')
  })

  it.each([
    'gleich wie Schritt 1, Ergebnis unverändert',
    'geändert seit Schritt 1',
    'Same as step 1, result unchanged',
    'Changed since step 1',
  ])('resumes only the same turn and ignores the stored hint "%s" when comparing results', previousHint => {
    const body = { result: { status: 'success', records: [{ ref: 'A' }] } }
    const row = { ...history({ ...body, repeat_of_step: 1, repeat_hint: previousHint }),
      context_turn_id: 'turn', tool_key: 'workspace_read', step_index: 4 }
    const resume = (turn: string) => createChatAttemptHints(turn, { chat_turn_steps: () => [row as never] })
    const raw = JSON.stringify(body)
    expect(JSON.parse(resume('turn')('workspace_read', selectors, 5, raw, false))).toMatchObject({
      repeat_of_step: 4, repeat_hint: 'Same as step 4, result unchanged',
    })
    const changed = JSON.stringify({ result: { status: 'success', records: [{ ref: 'B' }] } })
    expect(JSON.parse(resume('turn')('workspace_read', selectors, 5, changed, false))).toMatchObject({
      repeat_of_step: 4, repeat_hint: 'Changed since step 4', result: { records: [{ ref: 'B' }] },
    })
    expect(resume('other')('workspace_read', selectors, 1, raw, false)).toBe(raw)
    expect(resume('turn')('connected_system_read', selectors, 5, raw, false)).toBe(raw)
  })
})

describe('canonical dispatcher repeated unsuccessful search admission', () => {
  it('refuses a third identical model search after two persisted deadlines without reading again', async () => {
    const { dispatch, executeTool, queries } = fixture([history(), history()])
    const result = await dispatch()
    expect(result).toMatchObject({ schema: 'canonical_agent_tool_error.v1',
      error_code: 'REPEATED_UNSUCCESSFUL_SEARCH', status: 'not_executed', executed: false,
      runtime_retryable: false })
    expect(result.corrective_action).toContain('Preserve earlier partial facts')
    expect(executeTool).not.toHaveBeenCalled()
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).not.toMatch(/\blimit\b/iu)
  })

  it('counts settled empty searches and ignores a prior host refusal instead of resetting the limit', async () => {
    const empty = history({ result: { status: 'success', records: [] } })
    const refusal = history({ schema: 'canonical_agent_tool_error.v1', error_code: 'REPEATED_UNSUCCESSFUL_SEARCH',
      status: 'not_executed', executed: false, message: 'The third call was not executed.' })
    refusal.result_status = 'error'
    const { dispatch, executeTool } = fixture([refusal, empty, history()])
    expect(await dispatch()).toMatchObject({ executed: false })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('ignores only presentation status and object key order, retaining exact query/selector identity', async () => {
    const equivalent = { selectors: selectors.selectors, status_message: 'Different presentation',
      answer_contract: 'list', read_mode: 'enumeration', domain: 'document' }
    const { dispatch, executeTool } = fixture([history(deadline, equivalent), history()])
    expect(await dispatch({ ...selectors, status_message: 'Reading' })).toMatchObject({ executed: false })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it.each([
    { ...selectors, selectors: [{ type: 'filename_or_title', text: 'Different literal terms' }] },
    { ...selectors, document_cursor: 'actual-returned-cursor' },
    { ...selectors, answer_contract: 'fact' },
  ])('allows a genuinely changed selector/cursor/contract: %j', async changed => {
    const { dispatch, executeTool } = fixture([history(), history()])
    await dispatch(changed)
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('uses normalized selectors, falling back to raw input only when normalization is absent', async () => {
    const raw = { ...history(), normalized_input_json: null, input_json: selectors }
    const { dispatch, executeTool } = fixture([raw, history()])
    expect(await dispatch()).toMatchObject({ executed: false })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it.each([
    { result: { status: 'success', records: [{ ref: 'found' }] } },
    { result: { status: 'partial', records: [{ ref: 'useful-partial' }] } },
    { result: { status: 'success', records: [{ read_outcome: { status: 'deadline' }, body: 'source content' }] } },
  ])('a later nonempty result breaks the unsuccessful sequence without mining source content', async result => {
    // Newest first: only one unsuccessful read happened after this actual successful read.
    const { dispatch, executeTool } = fixture([history(), history(result), history(), history()])
    await dispatch()
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('allows the first two attempts and looks up settled history only when execute is called', async () => {
    const { context, executeTool, queries } = fixture([history()])
    const prepared = await dispatchCanonicalAgentOperation(context, 'workspace_read', selectors, null)
    expect(queries).toHaveLength(0)
    await prepared.execute({})
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('leaves the backend input/result unchanged when there is no settled history', async () => {
    const { dispatch, executeTool } = fixture()
    expect(await dispatch()).toMatchObject({ result: { records: [{ ref: 'actual-read' }] } })
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant', userId: 'actor', payload: selectors, toolName: 'workspace_read',
    }))
  })

  it('fences chat history by tenant, actor, session and exact turn while allowing continuation runs', async () => {
    const { dispatch, queries } = fixture([], { tenantId: 'current-tenant', userId: 'current-actor', chatTurnId: 'current-turn' })
    await dispatch()
    const query = queries[0]
    for (const column of ['"step"."tenant_id"', '"step"."session_id"', '"history_run"."tenant_id"',
      '"history_run"."session_id"', '"history_turn"."id"', '"history_turn"."tenant_id"',
      '"history_turn"."requested_by_user_id"']) expect(query.sql).toContain(`${column} =`)
    expect(query.parameters).toEqual(expect.arrayContaining(['current-tenant', 'current-actor', 'session', 'current-turn']))
    expect(query.parameters).not.toContain('current-run')
    expect(query.sql).toContain('"history_run"."chat_turn_id"')
    expect(query.sql).toContain('"step"."completed_at" is not null')
  })

  it('keeps task history in its current server-owned run and null chat actors explicitly null', async () => {
    const task = fixture([], { sourceType: 'task', userId: null })
    await task.dispatch()
    expect(task.queries[0].parameters).toContain('current-run')
    expect(task.queries[0].sql).toContain('"history_run"."id" =')
    expect(task.queries[0].sql).not.toContain('history_turn')
    const chat = fixture([], { userId: null })
    await chat.dispatch()
    expect(chat.queries[0].sql).toContain('"history_turn"."requested_by_user_id" is null')
  })

  it('does not impose a search limit on writes or guess a chat turn when none is authoritative', async () => {
    const write = fixture([history(), history()])
    await write.dispatch({ title: 'Actual write' }, 'task_create')
    expect(write.queries).toHaveLength(1)
    expect(write.executeTool).toHaveBeenCalledOnce()
    const noTurn = fixture([history(), history()], { chatTurnId: null })
    await noTurn.dispatch()
    expect(noTurn.queries).toHaveLength(0)
    expect(noTurn.executeTool).toHaveBeenCalledOnce()
  })
})

describe('stage D named failures through the canonical dispatcher', () => {
  it.each([
    [401, 'PROVIDER_AUTH_REJECTED', 'PROVIDER_AUTH_REJECTED', false, false, 'refresh_connection_credential'],
    [429, 'PROVIDER_RATE_LIMITED', 'PROVIDER_REQUEST_FAILED', true, true, 'retry_or_use_another_semantic_read'],
    [500, 'PROVIDER_REQUEST_FAILED', 'PROVIDER_REQUEST_FAILED', true, true, 'retry_or_use_another_semantic_read'],
  ] as const)('preserves the HTTP %i producer classification, consequence and retry authority', async (
    status, upstreamCode, brokerCode, runtimeRetryable, plannerRetryable, strategy,
  ) => {
    // Script only HTTP/DNS transport. Real connector admission, HTTP status classification,
    // Broker normalization and executor projection run unchanged; there is no real egress.
    const transport = vi.fn(async () => new Response('private-provider-body', {
      status, headers: { 'content-type': 'text/plain', 'retry-after': '2' },
    }))
    const binding = { connection_id: 'test-connection', capability_id: 'crm.contact.search',
      capability_version: '1.0.0', definition_id: 'test-definition', definition_hash: 'a'.repeat(64),
      operation_key: 'customer.list', adapter_id: 'test-adapter', adapter_version: '1.0.0',
      config_revision: 1, credential_revision: 1 }
    const http = new UniversalConnectorHttpClient(async () => [{ address: '93.184.216.34', family: 4 }], transport)
    const adapter = new GenericHttpAdapter({ resolveRead: async () => ({
      connection: { id: binding.connection_id, tenantId: 'tenant', connectorKey: 'test-provider',
        definitionRevisionId: binding.definition_id, baseOrigin: 'https://fixture.example.test',
        configRevision: 1, credentialRevision: 1 },
      auth: { mode: 'bearer' as const, apiKey: 'test-only-never-egress' },
      compiledDefinition: {
        revision: { id: binding.definition_id, owner_scope: 'tenant' as const, tenant_id: 'tenant',
          connector_key: 'test-provider', version: '1.0.0', content_hash: binding.definition_hash },
        auth_profiles: [{ kind: 'bearer' as const }], require_https: true,
        operations: { 'customer.list': { key: 'customer.list', method: 'GET' as const,
          path: '/contacts', path_parameters: [], query_parameters: [], response_root_path: 'data',
          pagination: { kind: 'none' as const }, bindings: [{
            capability_id: binding.capability_id, capability_version: binding.capability_version,
            normalized_schema: 'crm.contact.v1', adapter_id: binding.adapter_id,
            adapter_version: binding.adapter_version, adapter_manifest_hash: 'b'.repeat(64),
            operation: binding.operation_key,
            field_maps: [{ field_key: 'external_id', external_path: 'id', value_type: 'string' as const }],
            filter_strategy: 'scan_authorized_pages_then_filter' as const, unsupported_filters: 'surface_as_unsupported' as const,
          }] } },
      },
    }) }, http)
    const { context, executeTool, dispatch } = fixture()
    let projected = ''
    executeTool.mockImplementationOnce(async () => {
      try {
        await adapter.executeRead({ context: { tenant_id: 'tenant', principal: { kind: 'human', id: 'actor',
          on_behalf_of_user_id: null }, hat_id: null, trace_id: 'fixture', server_run_lineage_id: null },
          binding, parameters: {}, cursor: null })
      } catch (error) {
        projected = formatToolBrokerError(normalizeToolBrokerError(error, { provider: 'test-provider', entity: 'contact' }))
        return projected
      }
      throw new Error('The scripted transport must fail')
    })
    const result = await dispatch()
    expect(result).toEqual(JSON.parse(projected))
    expect(result).toMatchObject({ runtime_retryable: runtimeRetryable, planner_retryable: plannerRetryable,
      detected: { provider: 'test-provider', broker_error_code: brokerCode,
        tool_broker_error: { error_class: upstreamCode }, safe_details: { status } },
      recovery: { strategy } })
    expect(result.message).toEqual(expect.any(String))
    expect(String(result.message).length).toBeGreaterThan(20)
    expect(result).not.toHaveProperty('records')
    expect(JSON.stringify(result)).not.toContain('private-provider-body')
    expect(JSON.stringify(result)).not.toContain('raw_message')
    expect(JSON.stringify(result)).not.toContain('test-only-never-egress')
    expect(transport).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ tenantId: context.tenantId, userId: context.userId }))
  })

  it.each([
    normalizeToolBrokerError(Object.assign(new Error('private-wiki-diagnostic'), {
      code: 'WIKI_SAFE_PAGE_UNAVAILABLE', reason: 'SOURCE_ADMISSION_CHANGED',
    }), { provider: 'knowledge' }),
    new ToolBrokerError({ code: 'INVALID_EXECUTION_CONTEXT',
      message: 'The pinned capability graph does not admit this connection; no provider request was sent.',
      retryable: false, safe_details: { failed_dimension: 'capability_graph', provider_request_sent: false },
      raw_message: 'private-connection-diagnostic' }),
  ])('keeps a named wiki/context failure distinct from an empty read: $code', async error => {
    const { executeTool, dispatch } = fixture()
    const formatted = formatToolBrokerError(error)
    executeTool.mockResolvedValueOnce(formatted)
    expect(await dispatch()).toEqual(JSON.parse(formatted))
    const result = JSON.parse(formatted)
    expect(result.detected.tool_broker_error.code).toBe(error.code)
    expect(result.detected.tool_broker_error.error_class).toBe(error.error_class)
    expect(result.recovery.strategy).toEqual(expect.any(String))
    expect(result.runtime_retryable).toBe(error.runtime_retryable)
    expect(result.planner_retryable).toBe(error.planner_retryable)
    expect(result.detected.safe_details).toEqual(error.safe_details)
    expect(formatted).not.toContain('private-')
    expect(executeTool).toHaveBeenCalledOnce()
  })
})

describe('stored repair accounting uses applied receipts, not display language', () => {
  it.each([
    [{ kind: 'chat_reply_undeclared_fields_removed', detail: 'Removed undeclared fields.' }, 1],
    [{ kind: 'schema_enum_alias', detail: 'angepasst: Eindeutiger Auswahlwert.' }, 1],
    [{ kind: 'context_uuid_copy', detail: 'angepasst: Suggested correction.', execution: 'not_executed' }, 0],
    [{ kind: 'email_draft_recipient_alias_rejected', detail: 'Alias was rejected.' }, 0],
  ] as const)('accounts for %j without counting an unapplied proposal', async (receipt, writes) => {
    const { context, queries } = fixture()
    context.sourceAdapter.executeTool = async input => {
      await input.runtime?.recordArgumentRepairs?.([receipt])
      return JSON.stringify({ result: { status: 'success' } })
    }
    const operation = await dispatchCanonicalAgentOperation(context, 'calculate', {}, null)
    await operation.execute({ runtime: { sessionId: 'session', runId: 'current-run', stepId: 'step' } })
    expect(queries).toHaveLength(writes)
    if (writes) expect(queries[0].sql).toContain('canonical_dispatch_repaired_call')
  })
})


describe('5.48 task write identity at the shared dispatcher', () => {
  const payload = { title: 'QA-CM Prüfen T0148', description: 'Original description' }
  const task = { id: 'task-id', status: 'todo', title: payload.title }
  const landed = () => history({ task, status: 'success' }, payload)

  it('returns the same identity without a second effect, and rejects changed content with conflict', async () => {
    const rows: History[] = []
    const lane = fixture(rows)
    let tasks = 0
    lane.executeTool.mockImplementation(async () => {
      tasks += 1
      return JSON.stringify({ task, status: 'success' })
    })
    const first = await lane.dispatch(payload, 'task_create')
    expect(first.execution_provenance).toMatchObject({source: 'chat',
      executor: {type: 'ai_employee'}, principal: {type: 'user'}})
    expect(first.execution_provenance.recorded_at).toEqual(expect.any(String))
    rows.push(history(first, payload))
    const duplicate = await lane.dispatch({ description: payload.description,
      title: `  ${payload.title}  `, status_message: 'Another presentation' }, 'task_create')
    expect(duplicate).toMatchObject({ outcome: 'executed_no_effect', id: task.id, what: 'task', transition: null })
    expect(duplicate.message).toContain('bereits vorhanden')
    expect(duplicate).not.toHaveProperty('task_create_postconditions')
    expect(duplicate).not.toHaveProperty('status', 'success')
    expect(await lane.dispatch({ ...payload, description: 'Changed' }, 'task_create'))
      .toMatchObject({ outcome: 'rejected', code: 'conflict', id: task.id })
    expect(tasks).toBe(1)
    expect(lane.executeTool).toHaveBeenCalledOnce()
  })

  it('returns the committed description with shared executor and requester provenance', async () => {
    const lane = fixture()
    const id = '11111111-1111-4111-8111-111111111111'
    lane.executeTool.mockResolvedValue(JSON.stringify({status:'updated',outcome:'executed',what:'task',id,task_id:id,record_ref:`task:${id}`,
      display_labels:{de:{name:'TEST Aufgabe'},en:{name:'TEST Aufgabe'}},
      state_after:{description:'TEST changed'},transition:'updated'}))
    const result = await lane.dispatch({task_id:id,description:'TEST changed'}, 'task_update')
    expect(result.state_after).toEqual({description:'TEST changed'})
    expect(result.execution_provenance).toMatchObject({source:'chat',executor:{type:'ai_employee'},principal:{type:'user'}})
    expect(result.execution_provenance.recorded_at).toEqual(expect.any(String))
    expect(result.display_labels).toMatchObject({de:{name:'TEST Aufgabe',status:'geändert',transition:'geändert',
      references:{[`task:${id}`]:'TEST Aufgabe'}}})
    expect(lane.context.state.referenceStore.currentTurnWriteDisplays).toMatchObject({tenantId:'tenant',userId:'actor',
      turnId:'turn',runId:'current-run',receipts:{[id]:{outcome:'executed',display_labels:result.display_labels}}})
    expect(lane.executeTool).toHaveBeenCalledOnce()
  })

  it('does not repeat a status change when only the host OCC timestamp differs', async () => {
    const id = '11111111-1111-4111-8111-111111111111'
    const payload = {task_ids:[id],status:'done',expected_task_updated_at_by_task_id:{[id]:'2026-11-06T20:00:00.000Z'}}
    const previous = {status:'success',task:{id,status:'done'}}
    const lane = fixture([history(previous,payload)])
    lane.context.state.context = {task:{id,updated_at:new Date('2026-11-06T20:01:00.000Z')}} as never
    const result = await lane.dispatch({...payload,expected_task_updated_at_by_task_id:{[id]:'2026-11-06T20:01:00.000Z'}},'task_status_move')
    expect(result).toMatchObject({outcome:'executed_no_effect',id})
    expect(lane.executeTool).not.toHaveBeenCalled()
  })

  it.each([
    ['initiative_create',{name:'TEST initiative',definition:'Original'},{definition:'Changed'}, {status:'created',initiative_id:'initiative-id'}],
    ['note_create',{title:'TEST note',initial_markdown:'Original'},{initial_markdown:'Changed'}, {status:'success',note:{id:'note-id',state:'active'}}],
  ])('rejects changed content under the same name for %s', async (tool,args,changes,receipt) => {
    const lane = fixture([history(receipt,args)])
    expect(await lane.dispatch({...args,...changes},tool)).toMatchObject({outcome:'rejected',code:'conflict'})
    expect(lane.executeTool).not.toHaveBeenCalled()
  })

  it('uses the same entry for another registered business write without replaying the effect', async () => {
    const args = { title: 'TEST 5.48 note', initial_markdown: 'TEST content' }
    const lane = fixture([history({ status: 'success', note: { id: 'note-id', state: 'active' } }, args)])
    expect(await lane.dispatch(args, 'note_create')).toMatchObject({ outcome: 'executed_no_effect', id: 'note-id', what: 'note' })
    expect(lane.executeTool).not.toHaveBeenCalled()
    expect(lane.queries[0].parameters).toContain('note_create')
  })

  it('binds previous receipts to tenant, session, requesting user and exact turn', async () => {
    const lane = fixture([landed()])
    await lane.dispatch(payload, 'task_create')
    const query = lane.queries[0]
    expect(query.parameters).toEqual(expect.arrayContaining(['tenant', 'session', 'actor', 'turn', 'task_create']))
    expect(query.sql).toContain('"history_turn"."requested_by_user_id" =')
    expect(query.sql).not.toMatch(/\boffset\b/iu)
  })

  it('never blindly retries an uncertain previous write or replays a failed attempt as success', async () => {
    const pending = { ...landed(), result_status: 'running', result_json: null }
    const lane = fixture([pending])
    expect(await lane.dispatch(payload, 'task_create')).toMatchObject({
      code: 'WRITE_OUTCOME_UNCERTAIN', outcome: 'rejected',
      corrective_action: expect.stringContaining('Do not repeat the write'),
      runtime_retryable: false, planner_retryable: false,
    })
    expect(lane.executeTool).not.toHaveBeenCalled()
    expect(await lane.dispatch({ ...payload, description: 'Changed while uncertain' }, 'task_create'))
      .toMatchObject({ code: 'WRITE_OUTCOME_UNCERTAIN', outcome: 'rejected' })
    expect(lane.executeTool).not.toHaveBeenCalled()
    const unclear = fixture([history({ status: 'success' }, payload)])
    expect(await unclear.dispatch(payload, 'task_create')).toMatchObject({ code: 'WRITE_OUTCOME_UNCERTAIN' })
    expect(unclear.executeTool).not.toHaveBeenCalled()
  })

  it('projects an actual pre-executor admission refusal through the same prepared result owner', async () => {
    const lane = fixture()
    const call = admitChatExecutionCarrier({ id: '548-denied', name: 'execute',
      arguments: { operation: 'task_create', arguments: { title: 'TEST not offered' } } }, {
      authorizedTools: [{ name: 'task_create' }], loadedTools: [], executeOffered: true,
      catalogOperations: new Map(),
    })
    expect(call.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    const prepared = await dispatchCanonicalAgentOperation(lane.context, call.name, call.arguments, null)
    const projected = JSON.parse(prepared.projectResult!(
      validationError(call.validationError!.message), call.validationError!.code))
    expect(projected).toMatchObject({ outcome: 'not_offered', code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
      what: null, where: null, id: null, state_after: null, transition: null })
    expect(projected.message).toContain('Einstellungen > Verbindungen')
    expect(lane.executeTool).not.toHaveBeenCalled()
    expect(lane.queries).toHaveLength(0)
  })

  it('leaves memory_commit on its existing internal executor path', async () => {
    const lane = fixture([landed()])
    await lane.dispatch({ statements: ['TEST canary'] }, 'memory_commit')
    expect(lane.queries).toHaveLength(0)
    expect(lane.executeTool).toHaveBeenCalledOnce()
  })
})


describe('5.50 exact write denial replay', () => {
  const title = 'TEST 5.50 task'
  const args = { title, description: 'Original request' }
  const outcome = {
    outcome: 'rejected', error_code: 'PERMISSION_DENIED', code: 'PERMISSION_DENIED',
    message: 'The current role does not allow creating this task.', runtime_retryable: false,
  }
  const denied = (result: unknown, payload: unknown) => ({ ...history(result, payload), result_status: 'error' })

  it.each(['native', 'execute'] as const)('returns the original %s denial after recovery through the other carrier', async firstCarrier => {
    const rows: History[] = []
    const lane = fixture(rows)
    const admission = { authorizedTools: [{ name: 'task_create' }], loadedTools: ['task_create'],
      executeOffered: true, catalogOperations: new Map() }
    const admit = (carrier: 'native' | 'execute', id: string, arguments_: typeof args) =>
      admitChatExecutionCarrier(carrier === 'execute'
        ? { id, name: 'execute', arguments: { operation: 'task_create', arguments: arguments_ } }
        : { id, name: 'task_create', arguments: arguments_ }, admission)
    lane.executeTool.mockResolvedValueOnce(JSON.stringify(outcome))
    const first = admit(firstCarrier, 'first-call', args)
    expect(first.validationError).toBeUndefined()
    const savedDenial = await lane.dispatch(first.arguments, first.name)
    const savedStep = { ...denied(savedDenial, first.arguments), action_log_id: 'original-action' }
    rows.push(savedStep)

    const repeat = admit(firstCarrier === 'native' ? 'execute' : 'native', 'repeat-call', { ...args, title: `  ${title}  ` })
    expect(repeat.validationError).toBeUndefined()
    lane.context.state.run.id = 'recovered-run'
    const priorAttemptRef = `agent_session_step:${savedStep.id}`
    const replay = await lane.dispatch(repeat.arguments, repeat.name)
    expect(replay).toEqual({ ...savedDenial, action_log_id: 'original-action', prior_attempt_ref: priorAttemptRef,
      evidence_refs: [priorAttemptRef] })
    rows.unshift({ ...denied(replay, repeat.arguments),
      result_json: { tool_result: JSON.stringify(replay), prior_attempt_ref: priorAttemptRef } })
    expect(await lane.dispatch(args, 'task_create')).toEqual(replay)
    expect(lane.executeTool).toHaveBeenCalledOnce()

    await lane.dispatch({ ...args, description: 'Different effect' }, 'task_create')
    expect(lane.executeTool).toHaveBeenCalledTimes(2)
    lane.overrideQueries(query => query.parameters.includes('new-turn') ? [] : undefined)
    lane.context.chatTurnId = 'new-turn'
    await lane.dispatch(args, 'task_create')
    expect(lane.executeTool).toHaveBeenCalledTimes(3)
  })

  it('keeps the original attempt reference when the refusal body exceeds the delivery budget', () => {
    const prior_attempt_ref = `agent_session_step:${randomUUID()}`
    const result = enforceCanonicalAgentToolResultBudget({
      toolName: 'task_create',
      result: JSON.stringify({ ...outcome, prior_attempt_ref, extra: 'x'.repeat(2048) }),
      maxResultBytes: 256,
    })
    expect(JSON.parse(result)).toMatchObject({ error_code: outcome.error_code, prior_attempt_ref })
  })

  it('lets the writer validate malformed arguments and handle a corrected request', async () => {
    const malformed = { ...args, description: 4 }
    const lane = fixture([denied(outcome, args), denied({ error_code: 'SCHEMA_VALIDATION_FAILED' }, malformed)])
    await lane.dispatch(malformed, 'task_create')
    expect(lane.executeTool).toHaveBeenCalledOnce()

    const corrected = fixture([denied(outcome, malformed)])
    await corrected.dispatch(args, 'task_create')
    expect(corrected.executeTool).toHaveBeenCalledOnce()

    const rejectedCarrier = { ...denied({ error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' }, args),
      error_json: { refusal_kind: 'invalid_provider_arguments' } }
    const acceptedCarrier = fixture([rejectedCarrier])
    await acceptedCarrier.dispatch(args, 'task_create')
    expect(acceptedCarrier.executeTool).toHaveBeenCalledOnce()
  })

  it('keeps a retryable failure on the unknown-effect path', async () => {
    const lane = fixture([denied({ ...outcome, runtime_retryable: true }, args)])
    expect(await lane.dispatch(args, 'task_create')).toMatchObject({ error_code: 'WRITE_OUTCOME_UNCERTAIN' })
    expect(lane.executeTool).not.toHaveBeenCalled()
  })

  it('checks a specialist denial before the writer but lets that writer own effect replay', async () => {
    const report = { topic: 'TEST 5.50 report', wording: 'TEST report', steps: [], evidence_refs: [] }
    const first = denied({ ...outcome, error_code: 'POLICY_DENIED', code: 'PLANNER_REPORT_WRITE_DISABLED' }, report)
    const lane = fixture([first])
    expect(await lane.dispatch(report, 'planner_report')).toMatchObject({
      error_code: 'POLICY_DENIED', code: 'PLANNER_REPORT_WRITE_DISABLED', prior_attempt_ref: `agent_session_step:${first.id}`,
    })
    expect(lane.executeTool).not.toHaveBeenCalled()

    const settled = fixture([history({ outcome: 'executed', id: 'planner-note' }, report)])
    await settled.dispatch(report, 'planner_report')
    expect(settled.executeTool).toHaveBeenCalledOnce()
  })

  it('does not re-enter the custom record writer for an exact persisted denial', async () => {
    const payload = { operation: 'data.change', arguments: { entity: 'custom_entity_record', fields: {
      entity_type_id: '10000000-0000-4000-8000-000000000001', title: 'TEST 5.50 record',
    } } }
    const first = denied(outcome, payload)
    const lane = fixture([first])
    customChange.execute.mockClear()
    expect(await lane.dispatch(payload, 'execute')).toMatchObject({
      error_code: outcome.error_code, prior_attempt_ref: `agent_session_step:${first.id}`,
    })
    expect(customChange.execute).not.toHaveBeenCalled()
    expect(lane.executeTool).not.toHaveBeenCalled()
  })
})

describe('Partial read coverage in the delivered Chat reply', () => {
  const chatRead: ChatSourceCoverageRead = {
    identity: 'chat-read',
    tool: 'workspace_read',
    request: { domain: 'chat' },
    source: { domain: 'chat' },
    coverage: null,
    answerability: null,
    read_adapter_meta: { has_more: true, shown: 11, total: 226 },
  }

  function coverageFixture(coverageReads = [chatRead], countReads: ChatReadCoverageCount[] = []) {
    const lane = fixture()
    lane.context.state.run.tool_scope_hash = 'pinned-scope'
    lane.context.state.run.tool_scope_snapshot_json = {
      open_chat_read_continuations: { coverage_reads: coverageReads, count_reads: countReads },
    }
    lane.overrideQueries(query => query.sql.startsWith('update "agent_session_run"') ? [{ id: 'current-run' }] : [])
    return lane
  }

  it.each([
    ['de', 'Hier ist der Zwischenstand.',
      'Ich habe 11 von 226 Einträgen aus dem Chatverlauf gelesen und lese den Rest auf Zuruf weiter.'],
    ['en', 'Here is what I found so far.',
      'I read 11 of 226 entries from the chat history and can read the rest on request.'],
  ])('delivers the domain, exact counts and continuation in %s', async (language, content, sentence) => {
    const { context, dispatch, executeTool } = coverageFixture()
    const review = Object.assign(vi.fn(async () => null), {
      assertActive: vi.fn(), admitDelivery: vi.fn(), signal: new AbortController().signal,
      wait: async <T>(work: Promise<T>) => work,
    })
    if (language === 'en') context.answerCoreReview = review
    try {
      await dispatch({ thread_id: 'thread', content, response_language: language }, 'chat_message_create')
      const expected = content + '\n\n' + sentence
      expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ content: expected }) }))
      if (language === 'en') expect(review).toHaveBeenCalledWith(expected, true, [], undefined, expect.any(Function), '\n\n' + sentence)
      expect(context.state.run.tool_scope_snapshot_json.coverage_count_review).toEqual({
        verdict: 'appended',
        history: [{ verdict: 'appended', counts: [{ domain: 'chat', shown: 11, total: 226, superseded: null }] }],
      })
    } finally { await context.db.destroy() }
  })

  it('joins all reads into one sentence and preserves the superseded count', async () => {
    const { context, dispatch, executeTool } = coverageFixture([chatRead, {
      ...chatRead,
      identity: 'knowledge-read',
      request: { domain: 'knowledge' },
      source: { domain: 'knowledge' },
      read_adapter_meta: { has_more: true, shown: 10, total: 49, current_count: 46, superseded_count: 3 },
    }], [{ domain: 'connected_system', shown: 8, total: 25, superseded: null }])
    const content = 'Hier ist der Zwischenstand.'
    try {
      await dispatch({ thread_id: 'thread', content, response_language: 'de' }, 'chat_message_create')
      expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({
        content: content + '\n\nIch habe 8 von 25 Einträgen aus dem verbundenen System, ' +
          '11 von 226 Einträgen aus dem Chatverlauf und 10 von 46 Einträgen aus dem Wissensbestand (3 ersetzt) gelesen und lese den Rest auf Zuruf weiter.',
      }) }))
    } finally { await context.db.destroy() }
  })

  it('does not append a sentence when the total is already in the visible reply', async () => {
    const { context, dispatch, executeTool } = coverageFixture()
    const content = 'Der Chatverlauf umfasst 226 Einträge.'
    try {
      await dispatch({ thread_id: 'thread', content, response_language: 'de' }, 'chat_message_create')
      expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ content }) }))
      expect(context.state.run.tool_scope_snapshot_json.coverage_count_review).toEqual({
        verdict: 'passed', history: [{ verdict: 'passed', counts: [] }],
      })
    } finally { await context.db.destroy() }
  })
})

describe('5.62 normal Chat claim correction before write-ahead', () => {
  it('passes full document coverage and user_language, then persists settlement before the same writer despite a quality timeout', async () => {
    const { context, executeTool, queries } = fixture([])
    const coverage = [
      { identity: 'partial', source: { domain: 'document' }, request: { filter: [{ field: 'text', value: 'full phrase' }] },
        coverage: { has_more: true, absence_proven: false, omitted: 25 } },
      { identity: 'narrow', source: { domain: 'document' }, request: { filter: [{ field: 'title', value: 'literal title' }] },
        coverage: { has_more: false, absence_proven: true, examined: 1, returned: 1 } },
      { identity: 'other-source', source: { domain: 'note' }, coverage: { has_more: true } },
    ]
    context.state.context.user_language = { primary_language: 'en' } as never
    context.state.run.tool_scope_snapshot_json = { open_chat_read_continuations: { coverage_reads: coverage } }
    coverageCalls.select.mockReturnValueOnce(coverage.slice(0, 2) as never)
    const original = 'The file is a PDF. No further matches exist.'
    const replacement = 'The file is a PDF.\n\nI have not fully completed my search across files; I cannot rule out further matches.'
    const audit = [{ field: 'content' as const, sentence: 'No further matches exist.', sentence_hash: 'hash',
      judgments: [{ source: 'document', decision: 'yes' as const, score: 0.99, mode: 'jev' as const }],
      replacement: replacement.split('\n\n')[1], replacement_judgments: [] }]
    const repair = vi.mocked(proactiveJudgment.repairChatSourceClaims)
    repair.mockResolvedValueOnce({ content: replacement, repairs: audit,
      quality_failures: [{ code: 'CLAIM_JUDGMENT_FAILED', error_code: 'TIMEOUT_ERROR' }] })
    const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', { thread_id: 'thread', content: original }, null)
    executeTool.mockImplementationOnce(async () => {
      expect(queries.some(query => query.parameters.includes(JSON.stringify(audit)))).toBe(true)
      return JSON.stringify({ status: 'success' })
    })
    await operation.execute({ runtime: { runId: 'current-run', sessionId: 'session', toolCallId: 'reply-call',
      runLeaseOwner: 'lease-owner', runLeaseGeneration: 2 } })
    expect(repair).toHaveBeenLastCalledWith(context.db, expect.objectContaining({ sources: ['document'], coverage, userLanguage: 'en' }))
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ content: replacement }) }))
    expect(operation.payload.content).toBe(original)
  })

  it('passes executed mail restrictions to the shared judge and writes its replacement without refusal', async () => {
    const { context, executeTool, queries } = fixture([])
    context.state.context.chat_source_message_id = 'source-message'
    context.state.run.tool_scope_snapshot_json = { open_chat_read_continuations: {
      anchor: { turn_id: 'turn', source_message_id: 'source-message' }, open: [], notified: [], coverage_reads: [{
        identity: 'mail-read', tool: 'workspace_read', request: { domain: 'email', read_mode: 'list' },
        source: { domain: 'email' }, coverage: { negative_claims_allowed: false }, answerability: null, read_adapter_meta: null,
      }],
    } }
    coverageCalls.select.mockReturnValueOnce([{ source: { domain: 'email' }, coverage: { negative_claims_allowed: false } }] as never)
    const replacement = 'Ob noch eine Antwort aussteht, ist nicht sicher belegt.'
    const repair = vi.mocked(proactiveJudgment.repairChatSourceClaims)
    const audit = [{ field: 'content' as const, sentence: 'Mail-Verlauf: nichts Unbeantwortetes', sentence_hash: 'hash',
      judgments: [{ source: 'mail', decision: 'yes' as const, score: 0.97, mode: 'jev' as const }], replacement,
      replacement_judgments: [{ source: 'mail', decision: 'no' as const, score: 0.01, mode: 'jev' as const }] }]
    repair.mockResolvedValueOnce({ content: replacement, repairs: audit })
    const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', {
      thread_id: 'thread', content: 'Mail-Verlauf: nichts Unbeantwortetes',
    }, null)
    expect(operation.payload.content).toBe('Mail-Verlauf: nichts Unbeantwortetes')
    vi.stubEnv('AI_PROVIDER_TRACE_ENABLED', 'false')
    try {
      executeTool.mockImplementationOnce(async () => {
        expect(queries.some(query => query.parameters.includes('chat_source_claim_repairs'))).toBe(true)
        return JSON.stringify({ status: 'success' })
      })
      // Direct-text replies have an existing write-ahead tool_call_id, without runtime.stepId.
      await operation.execute({ runtime: { runId: 'current-run', sessionId: 'session', toolCallId: 'reply-call',
        runLeaseOwner: 'lease-owner', runLeaseGeneration: 2 } })
    } finally { vi.unstubAllEnvs() }
    expect(repair).toHaveBeenLastCalledWith(context.db, expect.objectContaining({
      sources: ['mail'], tenantId: 'tenant', userId: 'actor', turnId: 'turn',
      content: 'Mail-Verlauf: nichts Unbeantwortetes', coverage: [expect.objectContaining({ coverage: { negative_claims_allowed: false } })],
    }))
    expect(operation.payload).not.toHaveProperty('repairs')
    const checkpoint = queries.find(query => query.parameters.includes('chat_source_claim_repairs'))!
    expect(checkpoint.sql).toContain('step.tool_call_id')
    expect(checkpoint.sql).toContain('step.tenant_id')
    expect(checkpoint.sql).toContain('lease_expires_at > clock_timestamp()')
    expect(checkpoint.parameters).toContain(JSON.stringify(audit))
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ content: replacement }) }))
    expect(operation.payload.content).toBe('Mail-Verlauf: nichts Unbeantwortetes')
  })
})


describe('10.57 durable final draft and nonfatal technical quality failures', () => {
  const runtime = { sessionId: 'session', runId: 'current-run', stepId: 'step', toolCallId: 'draft-reply',
    runLeaseOwner: 'lease-owner', runLeaseGeneration: 2 }
  beforeEach(() => {
    vi.clearAllMocks()
    coverageCalls.select.mockReturnValue([])
    qualityGateway.trace.mockResolvedValue(undefined)
    vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue([{ source: 'mail', status: 'unavailable', count: null }])
  })
  afterEach(() => vi.restoreAllMocks())
  it('replays the finished B draft with the old repair TypeError: pending first, one reply and coded log', async () => {
    const source = process.env.SARA_DRAFT_REPLAY_FILE
      ? JSON.parse(readFileSync(process.env.SARA_DRAFT_REPLAY_FILE, 'utf8')) : null
    const modelDraft = source?.call.args ?? { content: 'Die fertige Auswertung und Entscheidung bleiben erhalten.',
      details: 'Mail-Verlauf: nichts Unbeantwortetes' }
    const draft = { ...modelDraft, thread_id: 'thread' }
    const lane = fixture()
    lane.context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
    coverageCalls.select.mockReturnValue([{ source: { domain: 'email' }, coverage: { negative_claims_allowed: false } }])
    const real = await vi.importActual<typeof proactiveJudgment>('../../../../services/ProactiveSourceClaimJudgment')
    vi.mocked(proactiveJudgment.repairChatSourceClaims).mockImplementationOnce(real.repairChatSourceClaims)
    const receipts = (source?.verdicts ?? []).map((row: any) => row.response_summary)
    const originalVerdicts = [...receipts]
    let missedReceipt = 0, pendingBeforeCrash = false
    qualityGateway.native.mockImplementation(async ({ state }) => {
      const hash = createHash('sha256').update(state.sentence).digest('hex')
      const index = receipts.findIndex((row: any) => row.sentence_hash === hash && row.source === state.source)
      const row = index < 0 ? null : receipts.splice(index, 1)[0]
      if (source && !row) missedReceipt++
      return row?.mode === 'fallback' ? { status: 'unavailable', reason: row.fallback_reason } : {
        status: 'completed', model: 'recorded-verdict-replay', answers: { asserts_source_absence: {
          type: 'noul', noul: row?.score ?? (state.sentence === modelDraft.details ? 0.97 : 0.01) } } }
    })
    qualityGateway.generate.mockImplementation(async () => {
      pendingBeforeCrash = lane.checkpoints.get('chat_final_draft')?.quality === 'pending'
      throw new TypeError('(blocks || []).filter is not a function')
    })
    const messages = new Map<string, any>()
    lane.executeTool.mockImplementationOnce(async (input: any) => {
      messages.set('same-message', { id: 'same-message', ...structuredClone(input.payload) })
      return JSON.stringify({ status: 'success', message_id: 'same-message' })
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', draft, null)
      expect(qualityGateway.native).not.toHaveBeenCalled()
      expect(operation.payload).toEqual(draft)
      const result = JSON.parse(await operation.execute({ runtime }))
      expect(result.message_id).toBe('same-message')
      expect(pendingBeforeCrash).toBe(true)
      expect(lane.checkpointEvents[0]).toBe('chat_final_draft:pending')
      expect(lane.checkpoints.get('chat_final_draft')).toMatchObject({ quality: 'failed',
        quality_failures: [expect.objectContaining({ code: 'CLAIM_REPAIR_FAILED', error_code: 'TYPE_ERROR' })] })
      expect(lane.executeTool).toHaveBeenCalledOnce(); expect(messages.size).toBe(1)
      expect(lane.checkpointSnapshots[0].value.payload).toEqual(draft)
      let preservedSegments = 0, rejectedSegments = 0
      for (const field of ['content', 'details'] as const) {
        const text = modelDraft[field] ?? ''
        for (const segment of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)) {
          const sentence = segment.segment.trim()
          if (!sentence) continue
          const hash = createHash('sha256').update(sentence).digest('hex')
          const rejected = source ? originalVerdicts.some((row: any) => row.field === field && row.sentence_hash === hash && row.decision !== 'no')
            : field === 'details'
          if (rejected) { expect(messages.get('same-message')[field]).not.toContain(sentence); rejectedSegments++ }
          else { expect(messages.get('same-message')[field]).toContain(sentence); preservedSegments++ }
        }
      }
      expect(preservedSegments).toBeGreaterThan(0); expect(rejectedSegments).toBeGreaterThan(0)
      expect(messages.get('same-message').content).not.toContain('Posteingang konnte nicht geprüft werden.')
      expect((lane.executeTool.mock.calls[0]![0] as any).runtime.chatReplySourceStatusNotice)
        .toContain('Posteingang konnte nicht geprüft werden.')
      expect(messages.get('same-message')).not.toHaveProperty('quality_failures')
      expect(operation.payload).toEqual(draft)
      expect((lane.executeTool.mock.calls[0]![0] as any).runtime.chatReplyDraftIdentity.payload).toEqual(draft)
      expect(qualityGateway.generate).toHaveBeenCalledOnce(); expect(missedReceipt).toBe(0)
      expect(warn.mock.calls.some(call => JSON.stringify(call).includes('CLAIM_REPAIR_FAILED'))).toBe(true)
      if (process.env.SARA_DRAFT_REPLAY_REPORT) writeFileSync(process.env.SARA_DRAFT_REPLAY_REPORT, JSON.stringify({
        source_run: source?.run.id ?? 'synthetic', draft_sha256: createHash('sha256').update(JSON.stringify(modelDraft)).digest('hex'),
        content_chars: modelDraft.content.length, details_chars: modelDraft.details?.length ?? 0,
        pending_before_failure: pendingBeforeCrash, final_message_count: messages.size, canonical_write_calls: lane.executeTool.mock.calls.length,
        captured_verdicts_replayed: qualityGateway.native.mock.calls.length, missing_verdicts: missedReceipt,
        failure_code: 'CLAIM_REPAIR_FAILED', failure_class: 'TYPE_ERROR', provider_calls: 0,
        draft_identity_unchanged: true, original_draft_persisted_exactly: true, preserved_unflagged_segments: preservedSegments, rejected_segments_not_delivered: rejectedSegments,
        storage_scope: 'offline canonical-dispatch replay with shadow writer/SQL driver; no shared DB write',
      }, null, 2) + '\n')
    } finally { warn.mockRestore(); info.mockRestore(); await lane.context.db.destroy() }
  })
  it('recovers the actual B draft after checkpoint crash through the unchanged final writer exactly once', async () => {
    const source = process.env.SARA_DRAFT_REPLAY_FILE ? JSON.parse(readFileSync(process.env.SARA_DRAFT_REPLAY_FILE, 'utf8')) : null
    const original = source?.call.args ?? { content: 'The completed TEST report survives.', details: 'Complete TEST details.' }
    const draft = { ...original, thread_id: 'thread', agent_session_id: 'session',
      agent_session_run_id: 'current-run', chat_turn_id: 'turn' }
    const lane = fixture(); lane.context.state.context.chat_source_message_id = 'source-message'
    lane.context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
    coverageCalls.select.mockReturnValue([{ source: { domain: 'email' }, coverage: { negative_claims_allowed: false } }])
    lane.crashAfterPin()
    const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', draft, null)
    await expect(operation.execute({ runtime })).rejects.toThrow('INJECTED_CRASH_AFTER_DRAFT_CHECKPOINT')
    expect(lane.executeTool).not.toHaveBeenCalled(); expect(qualityGateway.native).not.toHaveBeenCalled()
    expect(qualityGateway.generate).not.toHaveBeenCalled()
    const pin = lane.checkpoints.get('chat_final_draft')
    expect(pin.payload).toEqual(draft); expect(pin.quality).toBe('pending')
    expect(pin.source_status_notice).toContain('Posteingang konnte nicht geprüft werden.')
    const turn: any = { id: 'turn', tenant_id: 'tenant', thread_id: 'thread', user_message_id: 'source-message',
      requested_by_user_id: 'actor', agent_id: 'agent', agent_session_id: 'session', active_run_id: 'current-run',
      status: 'running', final_message_id: null, cancel_requested_at: null }
    const messages = new Map<string, any>()
    lane.overrideQueries(query => {
      const text = query.sql
      if (text.startsWith('select') && text.includes('from "agent_session_step"')) {
        if (!query.parameters.includes('chat_message_create') || !text.includes('checkpoint_json'))
          throw new Error('RAW_HISTORY_MUST_NOT_BE_LOADED')
        return [{ id: 'step', tenant_id: 'tenant', session_id: 'session', run_id: 'current-run', step_index: 58,
          tool_key: 'chat_message_create', status: 'running', result_status: 'running', input_json: draft,
          normalized_input_json: draft, result_json: null, checkpoint_json: { chat_final_draft: pin } }]
      }
      if (text.startsWith('select') && text.includes('from "agent_session_run"')) return text.includes('"finished_at" is null')
        ? [] : [{ id: 'current-run', tenant_id: 'tenant', session_id: 'session', chat_turn_id: 'turn' }]
      if (text.startsWith('select') && text.includes('from "chat_turn"')) return [structuredClone(turn)]
      if (text.startsWith('select') && text.includes('from "chat_messages"')) return [...messages.values()]
      if (text.startsWith('insert into "chat_messages"')) {
        const columns = text.match(/^insert into "chat_messages" \((.*?)\) values/)![1].split(',').map(value => value.trim().replaceAll('"', ''))
        expect(columns).toHaveLength(query.parameters.length)
        const row = Object.fromEntries(columns.map((column, i) => [column, query.parameters[i]]))
        expect(messages.size).toBe(0); messages.set(row.id as string, row); return [row]
      }
      if (text.startsWith('update "chat_turn"')) {
        const assignments = text.slice(text.indexOf(' set ') + 5, text.indexOf(' where '))
        for (const match of assignments.matchAll(/"([a-z_]+)" = \$(\d+)/g)) turn[match[1]] = query.parameters[Number(match[2]) - 1]
        return [structuredClone(turn)]
      }
      return []
    })
    const { ChatTurnLifecycleService } = await import('../../../../services/chat/ChatTurnLifecycleService')
    const service = new ChatTurnLifecycleService(lane.context.db, null, {} as any, null, false)
    // Isolate unrelated terminal bookkeeping/queues; the actual message/turn writer and final-slot guards run unchanged.
    ;(service as any).completeTerminalState = vi.fn(async () => undefined)
    const input = { tenantId: 'tenant', threadId: 'thread', turnId: 'turn', sessionId: 'session', runId: 'current-run',
      reason: 'worker_failed' as const, message: 'This failure notice must not replace the pinned draft.' }
    try {
      const first = await service.finalizeFailure(input)
      expect(first?.kind).toBe('created')
      expect(first?.message?.content).toBe(original.content)
      expect((first?.message?.message_params as any)?.source_status_notice)
        .toBe(JSON.stringify({ lines: pin.source_status_notice.split('\n').filter(Boolean) }))
      expect((first?.message?.message_params as any)?.details).toBe(original.details)
      expect(messages.size).toBe(1); expect(turn.status).toBe('completed')
      const second = await service.finalizeFailure(input)
      expect(second?.kind).toBe('already_finalized'); expect(second?.message?.id).toBe(first?.message?.id)
      expect(messages.size).toBe(1); expect(qualityGateway.native).not.toHaveBeenCalled(); expect(qualityGateway.generate).not.toHaveBeenCalled()
      expect(recoveryPorts.owner).toHaveBeenCalled(); expect(recoveryPorts.createAI).not.toHaveBeenCalled()
      if (process.env.SARA_DRAFT_RECOVERY_REPORT) writeFileSync(process.env.SARA_DRAFT_RECOVERY_REPORT, JSON.stringify({
        source_run: source?.run.id ?? 'synthetic', draft_sha256: createHash('sha256').update(JSON.stringify(original)).digest('hex'),
        crash_point: 'after committed pending checkpoint, before judge or writer', original_writer_calls: lane.executeTool.mock.calls.length,
        recovery_writer: 'ChatTurnLifecycleService.finalizeFailure (production method unchanged)',
        visible_message_count: messages.size, same_message_on_second_recovery: second?.message?.id === first?.message?.id,
        exact_pinned_content_plus_notice: true, exact_pinned_details: true, raw_history_reads: 0, provider_calls: 0,
        storage_scope: 'offline shadow SQL; real recovery collector and unchanged recovery message writer; unrelated terminal bookkeeping stubbed',
      }, null, 2) + '\n')
    } finally { await lane.context.db.destroy() }
  })

  it('delivers the draft plus source notice if the proactive judge itself throws', async () => {
    const lane = fixture(); lane.context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
    const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue([{ source: 'mail', status: 'unavailable', count: null }])
    vi.mocked(proactiveJudgment.judgeProactiveSourceClaims).mockRejectedValueOnce(new TypeError('private provider body'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', { thread_id: 'thread', content: 'Geprüftes Ergebnis bleibt erhalten.' }, null)
      await operation.execute({ runtime })
      expect(lane.executeTool).toHaveBeenCalledOnce()
      const written = (lane.executeTool.mock.calls[0]![0] as any)
      expect(written.payload.content).toContain('Geprüftes Ergebnis bleibt erhalten.')
      expect(written.payload.content).not.toContain('Posteingang konnte nicht geprüft werden.')
      expect(written.runtime.chatReplySourceStatusNotice).toContain('Posteingang konnte nicht geprüft werden.')
      expect(lane.checkpoints.get('chat_final_draft')).toMatchObject({ quality: 'failed', quality_failures: [{ code: 'CLAIM_JUDGMENT_FAILED', error_code: 'TYPE_ERROR' }] })
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private provider body')
    } finally { read.mockRestore(); warn.mockRestore(); await lane.context.db.destroy() }
  })
  it('keeps a real proactive rejection and its draft without sending it', async () => {
    const lane = fixture(); lane.context.state.context.proactive_snapshot = { schema: 'sara.proactive.run.v1', source_turn_id: 'turn' }
    const read = vi.spyOn(proactivePolicy, 'readProactiveReplyDeltas').mockResolvedValue([{ source: 'mail', status: 'unavailable', count: null }])
    vi.mocked(proactiveJudgment.judgeProactiveSourceClaims).mockResolvedValueOnce({ unsupportedSources: ['mail'], judgments: [] })
    try {
      const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', { thread_id: 'thread', content: 'Keine neuen Mails.' }, null)
      const result = JSON.parse(await operation.execute({ runtime }))
      expect(result.detected.core_error_code).toBe('PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM')
      expect(lane.executeTool).not.toHaveBeenCalled()
      expect(lane.checkpoints.get('chat_final_draft').quality).toBe('rejected')
    } finally { read.mockRestore(); await lane.context.db.destroy() }
  })
  it('does not bypass a denied draft lease/checkpoint or call a quality provider', async () => {
    const lane = fixture(); lane.denyCheckpoint()
    coverageCalls.select.mockReturnValue([{ source: { domain: 'email' }, coverage: { negative_claims_allowed: false } }])
    const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', { thread_id: 'thread', content: 'A finished draft.' }, null)
    await expect(operation.execute({ runtime })).rejects.toThrow('CHAT_REPLY_DRAFT_NOT_PERSISTED')
    expect(lane.executeTool).not.toHaveBeenCalled(); expect(qualityGateway.native).not.toHaveBeenCalled()
    const query = lane.queries[0]
    for (const fence of ['step.tenant_id', 'step.session_id', 'step.run_id', 'lease_expires_at > clock_timestamp()', "step.result_status = 'running'"]) expect(query.sql).toContain(fence)
    expect(query.parameters).toEqual(expect.arrayContaining(['tenant', 'session', 'current-run', 'lease-owner', 2, 'step']))
    await lane.context.db.destroy()
  })
})


describe('4.21 normal Chat dispatch never inserts B wake text on technical failure', () => {
  it('fails closed without a final writer when the claim repair boundary throws', async () => {
    const lane = fixture()
    const draft = { thread_id: 'thread', content: 'The completed answer remains available.', details: 'Existing details.' }
    coverageCalls.select.mockReturnValueOnce([{ source: { domain: 'email' }, coverage: { negative_claims_allowed: false } }])
    vi.mocked(proactiveJudgment.repairChatSourceClaims).mockRejectedValueOnce(new Error('repair unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const operation = await dispatchCanonicalAgentOperation(lane.context, 'chat_message_create', draft, null)
      const result = JSON.parse(await operation.execute({ runtime: { sessionId: 'session', runId: 'current-run', stepId: 'step', toolCallId: 'reply-call', runLeaseOwner: 'lease-owner', runLeaseGeneration: 2 } }))
      expect(result.error_code).toBe('CHAT_REPLY_CLAIM_REPAIR_FAILED')
      expect(result).toMatchObject({ runtime_retryable: false, planner_retryable: false,
        detected: { reason: 'claim_repair_exception' } })
      expect(lane.executeTool).not.toHaveBeenCalled()
      expect(JSON.stringify(result)).not.toContain('The completed answer remains available.')
      expect(lane.checkpoints.get('chat_final_draft')).toMatchObject({ quality: 'failed',
        quality_failures: [{ code: 'CLAIM_REPAIR_FAILED', error_code: 'QUALITY_STEP_ERROR' }] })
      expect(JSON.stringify(result)).not.toMatch(/Weckruf|Änderungsfeed/iu)
      expect(vi.mocked(proactiveJudgment.repairChatSourceClaims)).toHaveBeenLastCalledWith(lane.context.db, expect.objectContaining({ proactive: false }))
    } finally { warn.mockRestore(); await lane.context.db.destroy() }
  })
})


describe('custom record data.change at the existing durable dispatcher', () => {
  it('waits for execute after preparation and returns a named receipt without adding a native tool', async () => {
    const id = '20000000-0000-4000-8000-000000000001'
    const payload = { operation: 'data.change', arguments: { entity: 'custom_entity_record', fields: {
      entity_type_id: '10000000-0000-4000-8000-000000000001', title: 'TEST Lead', value: 5000,
    } } }
    const lane = fixture()
    customChange.execute.mockReset().mockResolvedValue(JSON.stringify({ outcome: 'executed', what: 'custom_entity_record',
      id, status: 'created', state_after: 'created', display_labels: { de: { name: 'TEST Lead' }, en: { name: 'TEST Lead' } } }))
    const operation = await dispatchCanonicalAgentOperation(lane.context, 'execute', payload, null)
    expect(customChange.execute).not.toHaveBeenCalled()
    const runtime = { sessionId: 'session', runId: 'current-run', stepId: 'step', dataChangeContract: true,
      chatThreadId: 'thread', chatTurnId: 'turn' }
    const receipt = JSON.parse(await operation.execute({ runtime }))
    expect(customChange.execute).toHaveBeenCalledWith(lane.context.db, expect.objectContaining({
      tenantId: 'tenant', userId: 'actor', toolName: 'board_create', payload, runtime,
    }))
    expect(lane.executeTool).not.toHaveBeenCalled()
    expect(receipt.display_labels.de).toMatchObject({ name: 'TEST Lead', operation: 'Datenänderung', state: 'angelegt',
      references: { [`custom_entity_record:${id}`]: 'TEST Lead' } })
    expect(receipt.execution_provenance.principal.id).toBe('actor')
    const repeatLane = fixture([history(receipt, payload)])
    const repeated = JSON.parse(await (await dispatchCanonicalAgentOperation(repeatLane.context, 'execute', payload, null)).execute({ runtime }))
    expect(repeated.outcome).toBe('executed_no_effect')
    expect(customChange.execute).toHaveBeenCalledTimes(1)
  })
})
