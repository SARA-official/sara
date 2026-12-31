import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * L3 discriminating runtime test for the single-vs-batch `chat_message_create` divergence.
 *
 * `toolCallPipelineDuplication.characterization.test.ts` (L0) pins this divergence as *source
 * text* and says so in its own comment: "L3 must decide, and prove, which behavior the unified
 * pipeline keeps." This file is that proof: it drives the real `executeCanonicalAgentLoop` with a
 * fake database and a fake source adapter and counts how many times `chat_message_create` actually
 * reaches `sourceAdapter.executeTool` — i.e. how many visible replies the runtime would really
 * write for one wakeup.
 */

const THREAD_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'

const harness = vi.hoisted(() => ({
  executeTool: vi.fn(),
  chatCompletionWithTools: vi.fn(),
  appendStepRecord: vi.fn(),
  settleStepRecord: vi.fn(),
}))

vi.mock('../sources', () => ({
  getCanonicalAgentSourceAdapter: () => fakeAdapter,
  canonicalAgentSourceAdapters: {},
}))

// These reply tests have no pending wake. Their permissive DB does not model a persisted
// session/run read, which the independent wake-inbox fence now requires before dispatch.
vi.mock('./SessionWakeInbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SessionWakeInbox')>()),
  loadDueSessionWakeCausesForRun: async () => ({ outcome: 'none', causes: [] }),
}))

vi.mock('../../../services/AIService', () => ({
  createAIService: () => ({ chatCompletionWithTools: harness.chatCompletionWithTools }),
}))

vi.mock('../../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => fakeDb(),
}))

vi.mock('../../../services/AgentRuntimeService', () => ({
  agentRuntimeService: {
    resolveAgentModelRuntime: async () => ({
      provider: 'deepseek',
      model: 'chat',
      maxTokens: 4096,
    }),
    resolveAgentModelRuntimeForUser: async () => ({
      provider: 'deepseek',
      model: 'chat',
      maxTokens: 4096,
    }),
  },
}))

vi.mock('../../../ai-runtime/RuntimeProfileResolverFacade', () => ({
  resolveRuntimeProfile: async () => null,
}))

vi.mock('../../../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ canonicalAgentContextHost: null }),
}))

vi.mock('../../../services/chat/ChatSessionRecoveryService', () => ({
  resetTerminalChatSessionForNextRun: async (params: any) => params.session,
}))

vi.mock('../../../services/chat/ChatRunStateFence', () => ({
  updateAgentSessionForCurrentRun: async () => ({ applied: true }),
  updateChatThreadForCurrentRun: async () => ({ applied: true }),
}))

vi.mock('../../../services/chat/ChatTurnLifecycleService', () => ({
  readChatTurnModel: async () => null,
  ChatTurnLifecycleService: class {
    async claimRun() {
      return { kind: 'claimed', sessionVersion: 2 }
    }
    async dispatchNext() {
      return undefined
    }
  },
  chatTurnLifecycleService: {
    claimRun: async () => ({ kind: 'claimed', sessionVersion: 2 }),
    finalizeFailure: async () => ({ kind: 'finalized' }),
    dispatchNext: async () => undefined,
    markBackgroundDependency: async () => undefined,
    updateReplyUsage: async () => undefined,
  },
}))

vi.mock('../../../services/AiEmployeeChatRunRecoveryService', () => ({
  AiEmployeeChatRunRecoveryService: class {
    async recoverInterruptedRuns() {
      return []
    }
    async finalizeChatRun() {
      return undefined
    }
  },
}))

vi.mock('../../../services/TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: () => undefined,
}))

vi.mock('../../../queues', () => ({
  getWorkPlannerQueue: () => null,
}))

vi.mock('../../../toolbroker/ToolBrokerSessionService', () => ({
  ToolBrokerSessionService: class {
    async startOrReuse() {
      return null
    }
    async loadActiveForThread() {
      return null
    }
    async cancelActive() {
      return null
    }
  },
}))

vi.mock('../../../toolbroker/ToolBrokerRunService', () => ({
  ToolBrokerRunService: class {
    async abort() {
      return null
    }
  },
}))

vi.mock('../../../toolbroker/harness/CanonicalAgentContextBuilder', () => ({
  canonicalAgentContextBuilder: { build: async () => ({ items: [], enabled: false }) },
}))

vi.mock('../../../toolbroker/harness/CanonicalAgentHarnessHooks', () => ({
  canonicalAgentHarnessHooks: { dispatch: async () => ({ warnings: [], blocked: null }) },
}))

vi.mock('./stepRecovery', () => ({
  appendStepRecord: async (params: any) => {
    harness.appendStepRecord(params)
    return 'step-appended'
  },
  beginStepRecord: async () => 'step-begun',
  settleStepRecord: async (params: any) => {
    harness.settleStepRecord(params)
    return params.stepId ?? 'step-settled'
  },
  hasExactAuthoritySettledStep: async () => false,
  extractCoreEngineActionLogId: () => null,
}))

vi.mock('./emitRuntimeEvent', () => ({
  createRuntimeEventFanoutErrorReporter: () => () => undefined,
  createTerminalRuntimeEventWriter: () => async () => undefined,
  emitAnyRuntimeEvent: async () => undefined,
  emitRuntimeEvents: async () => [],
  fanoutRuntimeEvent: async () => undefined,
  persistRuntimeEventInTransaction: async () => undefined,
  runtimeEventDedupId: (...parts: unknown[]) => parts.join(':'),
}))

vi.mock('./runTerminalGuards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runTerminalGuards')>()),
  readRunCancellationState: async () => ({ cancelled: false, stopReason: null, finishedAt: null }),
  reportRefusedDoubleTerminalization: () => undefined,
  writeRunTerminalState: async () => ({ applied: true }),
}))

vi.mock('./runtimeEventDualWrite', () => ({
  createRuntimeEventDualWriteFanout: () => ({ publish: async () => undefined }),
}))

vi.mock('./CommandInbox', () => ({
  buildRedirectCurrentRunTranscript: () => [],
  consumeRedirectCurrentRunCommands: async () => [],
  withPendingRunInputTerminalFence: async (_params: any, run: any) => run(),
}))

vi.mock('../subprocess/resultPendingInput', () => ({
  buildSubprocessResultRuntimeMessage: () => null,
  consumeSubprocessResultPendingInputs: async () => [],
}))

vi.mock('../../../ai-runtime/usage/RuntimeFailureDiagnostics', () => ({
  compactRepeatedRuntimeToolFailureForModel: (input: any) => ({
    payload: input.payload,
    result: input.result,
  }),
  compactRuntimeFailureDiagnosticsForModel: () => [],
  detectRuntimeFailures: () => ({ diagnostics: [] }),
  KyselyAgentSessionRuntimeDiagnosticEventAdapter: class {
    async persistNewDiagnostics() {
      return []
    }
  },
  runtimeFailureDiagnosticIdempotencyKey: () => 'idem',
}))

const fakeAdapter: any = {
  sourceType: 'chat',
  loadContext: async () => buildContext(),
  renderPrompt: () => 'system prompt',
  getToolDefinitions: () => [
    { name: 'chat_message_create', description: 'reply', inputSchema: { type: 'object' } },
    { name: 'crm_contact_search_text', description: 'search', inputSchema: { type: 'object' } },
  ],
  executeTool: harness.executeTool,
  buildInitialTranscript: () => [{ role: 'user', content: 'hi' }],
  injectHiddenFields: async () => ({ thread_id: THREAD_ID }),
  finalizeNoToolTurn: async () => ({ kind: 'end_turn' }),
}

function buildContext(): any {
  const now = new Date()
  return {
    agent: { id: AGENT_ID, name: 'SARA' },
    availableAgents: [],
    policy: null,
    task: {
      id: THREAD_ID,
      tenant_id: TENANT_ID,
      title: 'Chat thread',
      description: 'Chat thread',
      status: 'todo',
      priority: 'medium',
      created_at: now,
      updated_at: now,
      deleted_at: null,
    },
    currentInteraction: null,
    childTasks: [],
    subtasks: [],
    comments: [],
    history: [],
    results: [],
    latestSession: null,
    sessionRuns: [],
    sessionAsks: [],
    sessionContextBlocks: [],
    loadedAt: now,
    tenantId: TENANT_ID,
    taskId: THREAD_ID,
    agentId: AGENT_ID,
    versionId: 'canonical',
    thread: { id: THREAD_ID, tenant_id: TENANT_ID, updated_at: now, created_at: now },
    messages: [],
    transcript_messages: [],
    transcript_compaction_sources: [],
    verified_facts_bundle: [],
    runtime_reference_entries: [],
    pending_user_message_ids: [],
    chat_turn_id: null,
    chat_source_message_id: null,
    selected_tool_hints: [],
    chat_uploads: [],
    mail_source_identities: [],
    uconnector_connections: [],
    tool_broker_manifest: null,
    sidecar_decision: null,
    chat_capabilities: null,
    source: {
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: THREAD_ID,
    },
  }
}

function sessionRow(): any {
  const now = new Date()
  return {
    id: SESSION_ID,
    tenant_id: TENANT_ID,
    status: 'active',
    decision_state: null,
    awaiting_input: false,
    last_prompt_hash: null,
    last_action_log_id: null,
    next_recheck_at: null,
    lock_status: 'processing',
    session_version: 1,
    active_run_id: null,
    model_id: 'chat',
    last_task_snapshot_hash: null,
    last_task_snapshot_at: null,
    cumulative_prompt_tokens: 0,
    cumulative_completion_tokens: 0,
    compaction_generation: 0,
    last_compacted_at: null,
    consecutive_failures: 0,
    failure_fingerprint: null,
    last_forced_yield_reason: null,
    focus_subtask_id: null,
    focus_subtask_title: null,
    created_at: now,
    updated_at: now,
  }
}

function runRow(): any {
  const now = new Date()
  return {
    id: RUN_ID,
    session_id: SESSION_ID,
    tenant_id: TENANT_ID,
    run_type: 'chat',
    execution_mode: 'foreground',
    agent_loop_version: 'canonical',
    decision_state_before: null,
    decision_state_after: null,
    stop_reason: null,
    prompt_hash: null,
    policy_id: null,
    model_id: 'chat',
    tool_scope_hash: null,
    tool_scope_snapshot_json: {},
    action_log_id: null,
    cumulative_prompt_tokens: 0,
    cumulative_completion_tokens: 0,
    executed_action_count: 0,
    error_json: null,
    lease_owner: 'test-owner',
    lease_expires_at: new Date(Date.now() + 600_000),
    lease_generation: 1,
    started_at: now,
    finished_at: null,
    created_at: now,
    updated_at: now,
  }
}

/**
 * A permissive Kysely-shaped stub. Selects find nothing (so the loop bootstraps a fresh session and
 * run); inserts and updates return the row shape the loop needs to keep going. Nothing an assertion
 * depends on is recorded here — the assertions are about `sourceAdapter.executeTool` — so the stub
 * only has to be permissive enough for the loop to reach tool dispatch.
 */
function fakeDb(): any {
  const rowFor = (table: string) => {
    if (table === 'agent_session') return sessionRow()
    if (table === 'agent_session_run') return runRow()
    return {}
  }
  const builder = (op: 'select' | 'write', table: string): any =>
    new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'execute') return async () => (op === 'select' ? [] : [rowFor(table)])
          if (prop === 'executeTakeFirst')
            return async () => (op === 'select' ? undefined : rowFor(table))
          if (prop === 'executeTakeFirstOrThrow') return async () => rowFor(table)
          if (prop === 'then') return undefined
          return () => builder(op, table)
        },
      }
    )
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'transaction') return () => ({ execute: async (cb: any) => cb(fakeDb()) })
        if (prop === 'then') return undefined
        if (prop === 'selectFrom') return (table: string) => builder('select', table)
        if (prop === 'fn') return { countAll: () => ({ as: () => ({}) }) }
        return (table: string) => builder('write', table)
      },
    }
  )
}

function loopInput(): any {
  return {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    chatThreadId: THREAD_ID,
    sourceType: 'chat',
    sourceEntityType: 'chat_thread',
    sourceEntityId: THREAD_ID,
    versionId: 'canonical',
    source: 'manual',
    requestedByUserId: null,
    triggerId: null,
    reason: 'test',
    overrideVersionId: null,
  }
}

function dispatchedToolNames(): string[] {
  return harness.executeTool.mock.calls.map((call: any[]) => call[0]?.toolName)
}

function chatMessageCreateDispatches(): unknown[] {
  return dispatchedToolNames().filter((name) => name === 'chat_message_create')
}

/** Every step row written for a tool call that never reached `executeTool`. */
function refusedChatReplySteps(): any[] {
  return harness.appendStepRecord.mock.calls
    .map((call: any[]) => call[0])
    .filter((params: any) => params?.toolKey === 'chat_message_create')
}

function chatMessageCreateTurn(id: string, content: string) {
  return { id, name: 'chat_message_create', arguments: { content } }
}

describe('one visible chat reply per wakeup, on both tool-call paths', () => {
  beforeEach(() => {
    harness.executeTool.mockReset()
    harness.executeTool.mockResolvedValue(JSON.stringify({ ok: true }))
    harness.chatCompletionWithTools.mockReset()
    harness.appendStepRecord.mockReset()
    harness.settleStepRecord.mockReset()
  })

  async function runLoop() {
    const { executeCanonicalAgentLoop } = await import('./loop')
    return executeCanonicalAgentLoop(loopInput(), fakeDb())
  }

  it('SINGLE path: a second chat_message_create in a later iteration is refused before dispatch', async () => {
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [chatMessageCreateTurn('call-1', 'first')],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [chatMessageCreateTurn('call-2', 'second')],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    await runLoop()

    expect(chatMessageCreateDispatches()).toHaveLength(1)
  }, 120000)

  it('BATCH path: two chat_message_create calls in one batch produce exactly one visible reply', async () => {
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          chatMessageCreateTurn('call-1', 'first'),
          chatMessageCreateTurn('call-2', 'second'),
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    await runLoop()

    expect(chatMessageCreateDispatches()).toHaveLength(1)
  }, 120000)

  it('BATCH path: the refused duplicate is reported to the model as a typed error step, not dropped', async () => {
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          chatMessageCreateTurn('call-1', 'first'),
          chatMessageCreateTurn('call-2', 'second'),
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    await runLoop()

    const refused = refusedChatReplySteps()
    expect(refused).toHaveLength(1)
    expect(refused[0].resultStatus).toBe('error')
    expect(JSON.stringify(refused[0].resultJson)).toContain('VALIDATION_ERROR')
  }, 120000)

  // Measured, not assumed: this passes with and without the guard, because a successful
  // `chat_message_create` returns `completeChatRunAfterVisibleReply` and ends the run before a
  // second iteration can happen. It is kept as a control that documents *why* the cross-iteration
  // half of the rule is currently unreachable — it is not evidence that the guard works.
  it('CONTROL: the run ends after the first visible reply, so no later iteration can add one', async () => {
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [chatMessageCreateTurn('call-1', 'first')],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'call-2', name: 'crm_contact_search_text', arguments: { query: 'x' } },
          chatMessageCreateTurn('call-3', 'second'),
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    await runLoop()

    expect(chatMessageCreateDispatches()).toHaveLength(1)
  }, 120000)

  it('CONTROL: a batch of two non-reply tools still dispatches both', async () => {
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'call-1', name: 'crm_contact_search_text', arguments: { query: 'a' } },
          { id: 'call-2', name: 'crm_contact_search_text', arguments: { query: 'b' } },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    await runLoop()

    expect(dispatchedToolNames().filter((name) => name === 'crm_contact_search_text')).toHaveLength(
      2
    )
  }, 120000)

  it('CONTROL: one chat_message_create in a batch alongside another tool still dispatches', async () => {
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'call-1', name: 'crm_contact_search_text', arguments: { query: 'a' } },
          chatMessageCreateTurn('call-2', 'only reply'),
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    await runLoop()

    expect(chatMessageCreateDispatches()).toHaveLength(1)
  }, 120000)
})
