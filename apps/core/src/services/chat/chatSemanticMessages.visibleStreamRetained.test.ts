import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
import { testResolvedProfile } from '../../ai-runtime/testHelpers'
import { collectStoppedChatReply } from './chatSemanticMessages'

const mocks = vi.hoisted(() => ({ model: vi.fn(), thread: vi.fn(), tenantAccess: vi.fn() }))
vi.mock('../../ai-runtime/workloads', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-runtime/workloads')>(),
  persistentAIWorkloadResolver: { resolve: async () => ({ execution: {
    provider: 'deepseek', provider_name: 'deepseek', model: 'deepseek-v4-flash',
  } }) },
}))
vi.mock('../../ai-runtime/RuntimeProfileResolverFacade', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-runtime/RuntimeProfileResolverFacade')>(),
  resolveRuntimeProfile: async () => testResolvedProfile(),
}))
vi.mock('../AIService', async importOriginal => ({
  ...await importOriginal<typeof import('../AIService')>(),
  createProfiledAIService: async () => ({ chatCompletionWithTools: mocks.model }),
}))
vi.mock('../../ai-employees/canonical/chatBehavior', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-employees/canonical/chatBehavior')>(),
  loadChatBehavior: async () => ({ instruction: { effective_text: 'Fixture voice.' } }),
}))
vi.mock('../../ai-employees/canonical/sharedVoice', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-employees/canonical/sharedVoice')>(),
  loadSourceTurnOwnerPrompt: async () => ({
    ownerPrefix: '', sourceMessage: 'Bitte prüfe die Aufgabe.', sourceMessageId: 'message',
    sourceRef: 'context_block:fixture', turnId: 'turn',
  }),
}))
vi.mock('../../ai-employees/canonical/runtime/chatMemoryPassWire', () => ({
  historicalAnswerSourceReferences: () => new Set(),
  readChatMemoryPassLogicalCheckpoint: async () => null,
}))
vi.mock('../../ai-employees/canonical/runtime/readWorkingSummary', () => ({
  issuedReadReferences: () => [], readSummaryLeaves: () => [], snapshotReadSummarySource: async () => null,
}))
vi.mock('../../ai-employees/canonical/tools/executor/chatTools', () => ({
  createCanonicalChatReplyPresenter: () => ({ present: (text: string) => ({ text, omitted: false }) }),
  resolveCanonicalChatReplySources: () => ({ sources: [], omitted: false }),
}))
vi.mock('../../ai-employees/canonical/tools/executor/references', () => ({
  getReferenceStore: () => ({}), hydrateReferenceStore: () => undefined, selectLatestRuntimeReferenceEntry: () => [],
}))
vi.mock('../../ai-employees/canonical/sharedVoice', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-employees/canonical/sharedVoice')>(),
  loadSourceTurnOwnerPrompt: async () => ({ ownerPrefix: '', sourceMessage: 'Bitte prüfe die Aufgabe.' }),
}))
vi.mock('../../ai-employees/canonical/runtime/chatMemoryPassWire', () => ({
  historicalAnswerSourceReferences: () => new Set(),
  readChatMemoryPassLogicalCheckpoint: async () => null,
}))
vi.mock('../ChatService', () => ({
  ChatService: class { getThreadById = mocks.thread },
}))
vi.mock('../TenantAccessService', () => ({
  TenantAccessService: class { resolveTenantContextFresh = mocks.tenantAccess },
}))

const input = { tenantId: 'tenant', threadId: 'thread', userMessageId: 'message', runId: 'run', userId: 'owner' }
const turn = { id: 'turn', tenant_id: input.tenantId, thread_id: input.threadId, user_message_id: input.userMessageId,
  requested_by_user_id: input.userId, agent_session_id: 'session', active_run_id: input.runId,
  status: 'running', final_message_id: null }
const readStep = { tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: true } }

function delta(streamId: string, offset: number, content: string) {
  return { session_id: turn.agent_session_id, event_payload: {
    kind: 'reply_delta', tenant_id: input.tenantId, session_id: turn.agent_session_id,
    chat_turn_id: turn.id, thread_id: input.threadId, user_message_id: input.userMessageId,
    run_id: input.runId, stream_id: streamId, offset, content,
  } }
}

function fixture(options: { deltas?: ReturnType<typeof delta>[]; request?: string; blockedSource?: boolean } = {}) {
  const queries: CompiledQuery[] = []
  const request = options.request ?? 'Bitte prüfe die Aufgabe.'
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const { sql } = query
      if (sql.includes('from "agent_session_progress_event"')) return { rows: options.deltas ?? [] }
      if (sql.includes('from "agent_session_run"')) {
        return { rows: [{ id: input.runId, tenant_id: input.tenantId, session_id: turn.agent_session_id, chat_turn_id: turn.id }] }
      }
      if (sql.includes('from "chat_turn" as "turn"')) return { rows: [{ ...turn, content: request }] }
      if (sql.includes('from "chat_turn"')) return { rows: [turn] }
      if (sql.includes('from "chat_messages"')) return { rows: [{ content: request, role: 'user' }] }
      if (sql.includes('from "user_settings"')) return { rows: [] }
      if (sql.includes('from "object_ref"')) return { rows: options.blockedSource ? [{ id: 'no-ai' }] : [] }
      throw new Error(`Unexpected stopped reply query: ${sql}`)
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.model.mockResolvedValue({ content: 'Interim result.', stopReason: 'stop' })
  mocks.thread.mockResolvedValue({ id: input.threadId })
})

describe('visible Chat stream retention', () => {
  it.each([
    ['worker_failed', 'Bitte prüfe die Aufgabe.', 'Die Antwort wurde unterbrochen. Der bereits sichtbare Teil bleibt erhalten; diese Antwort ist unvollständig.'],
    ['cancelled_by_user', 'Please explain the result.', 'The reply was interrupted. The visible part is retained; this answer is incomplete.'],
  ])('retains the exact latest contiguous prefix on %s without calling a model', async (reason, request, notice) => {
    const cancelledAt = reason === 'cancelled_by_user' ? new Date() : undefined
    const { db, queries } = fixture({ request, deltas: [
      delta('latest', 13, 'after a gap'), delta('latest', 3, ' text '),
      delta('latest', 0, 'Hi🙂'), delta('earlier', 0, 'older stream'),
    ] })
    const { reply, allowed } = await db.transaction().execute(async trx => {
      const reply = await collectStoppedChatReply(trx, { ...input, cancelledAt }, reason, [])
      return { reply, allowed: await reply?.revalidateDisclosure?.(trx) }
    })
    // The words are the model's beginning alone. That it is only one is said by the stop line, or beside a failure.
    expect(reply?.said).toEqual(cancelledAt ? undefined : [notice])
    expect(reply?.note).toBe(cancelledAt ? undefined : 'interrupted')
    expect(reply).toMatchObject({
      content: 'Hi🙂 text ',
      sources: [], usedSnippets: [],
      messageParams: { sara_writer: 'visible_stream_retained', sara_writer_source: 'agent_session_run:run' },
    })
    expect(queries[0].parameters).toEqual(['tenant', 'chat.reply.stream', 'run', 'thread', 'message',
      ...(cancelledAt ? [cancelledAt] : [])])
    if (cancelledAt) expect(queries[0].sql).toContain('"created_at" <= $6')
    expect(allowed).toBe(true)
    expect(mocks.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('preserves the NoAI disclosure check before committing retained text', async () => {
    const { db } = fixture({ deltas: [delta('latest', 0, 'Visible prefix.')], blockedSource: true })
    const { reply, allowed } = await db.transaction().execute(async trx => {
      const reply = await collectStoppedChatReply(trx, input, 'worker_failed', [])
      return { reply, allowed: await reply?.revalidateDisclosure?.(trx) }
    })
    expect(allowed).toBe(false)
    expect(reply?.disclosureFailure?.refusalNotice).toBe(true)
    expect(mocks.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('keeps interim synthesis when no visible deltas exist', async () => {
    const { db } = fixture()
    const reply = await db.transaction().execute(trx => collectStoppedChatReply(trx, input, 'worker_failed', [readStep]))
    // The server says why the turn ended, in its own line, so the words can never pass for a finished answer.
    expect(reply).toMatchObject({
      content: 'Interim result.', said: ['Zwischenstand: Der Lauf endete vor der Zustellung der Antwort.'], cause: 'ended',
      messageParams: { sara_writer: 'interim_reply' },
    })
    expect(mocks.model).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('returns the finished chat_message_create draft before reading any visible deltas', async () => {
    const { db, queries } = fixture({ deltas: [delta('latest', 0, 'Visible prefix.')] })
    const draft = { id: 'step', tenant_id: input.tenantId, run_id: input.runId, session_id: turn.agent_session_id,
      tool_key: 'chat_message_create', result_status: 'success', result_json: null,
      normalized_input_json: { content: 'Die fertige Antwort.', response_language: 'de' } }
    const reply = await db.transaction().execute(trx => collectStoppedChatReply(trx, input, 'worker_failed', [draft]))
    expect(reply).toMatchObject({ content: 'Die fertige Antwort.', finished: true,
      messageParams: { server_notes: '["retained"]', retained_cause: 'ended' } })
    expect(queries.some(query => query.sql.includes('agent_session_progress_event'))).toBe(false)
    expect(mocks.model).not.toHaveBeenCalled()
    await db.destroy()
  })
})
