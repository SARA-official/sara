import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/** AC-P13-CHORE-COMPLETION: drive the real loop with a source/DB double, following
 * duplicateVisibleReply.test.ts. Observe chore writes and persisted follow-up state. */

const CHORE_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'

const harness = vi.hoisted(() => ({
  executeTool: vi.fn(),
  chatCompletionWithTools: vi.fn(),
  appendStepRecord: vi.fn(),
  settleStepRecord: vi.fn(),
  sessionUpdates: vi.fn(),
  terminalEvents: vi.fn(),
  pendingEventWrites: vi.fn(),
  choreWrites: vi.fn(),
  choreStatus: 'pending',
  choreOriginSessionId: null as string | null,
  failures: 0,
}))

vi.mock('../sources', () => ({
  getCanonicalAgentSourceAdapter: () => fakeAdapter,
  canonicalAgentSourceAdapters: {},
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
  updateAgentSessionForCurrentRun: async (params: any) => {
    harness.sessionUpdates(params)
    return { applied: true }
  },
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
  createTerminalRuntimeEventWriter: () => async (drafts: any[]) => {
    harness.terminalEvents(drafts)
  },
  emitAnyRuntimeEvent: async () => undefined,
  emitRuntimeEvents: async () => [],
  fanoutRuntimeEvent: async () => undefined,
  persistRuntimeEventInTransaction: async (_db: any, draft: any) => ({ event: draft }),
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

vi.mock('./SessionWakeInbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SessionWakeInbox')>()),
  // This Chore completion fixture has no pending wake cause. Its generic DB double deliberately
  // has no durable session/lease reads; wake-cause authority is covered by the integration suite.
  loadDueSessionWakeCausesForRun: async () => ({ outcome: 'none', causes: [] }),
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
  sourceType: 'chore',
  loadContext: async () => buildContext(),
  renderPrompt: () => 'system prompt',
  getToolDefinitions: () => [
    { name: 'chat_message_create', description: 'reply', inputSchema: { type: 'object' } },
    { name: 'crm_contact_search_text', description: 'search', inputSchema: { type: 'object' } },
  ],
  executeTool: harness.executeTool,
  buildInitialTranscript: () => [{ role: 'user', content: 'hi' }],
  injectHiddenFields: async () => ({}),
  finalizeNoToolTurn: async () => ({ kind: 'end_turn' }),
}

function buildContext(): any {
  const now = new Date()
  return {
    chore: {
      id: CHORE_ID,
      tenant_id: TENANT_ID,
      status: harness.choreStatus,
      origin_session_id: harness.choreOriginSessionId,
    },
    agent: { id: AGENT_ID, name: 'SARA' },
    availableAgents: [],
    policy: null,
    task: {
      id: CHORE_ID,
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
    taskId: CHORE_ID,
    agentId: AGENT_ID,
    versionId: 'canonical',
    thread: { id: CHORE_ID, tenant_id: TENANT_ID, updated_at: now, created_at: now },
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
      session_type: 'chore',
      source_entity_type: 'ai_chore',
      source_entity_id: CHORE_ID,
    },
  }
}

function sessionRow(activeRunId: string | null = null): any {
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
    active_run_id: activeRunId,
    model_id: 'chat',
    last_task_snapshot_hash: null,
    last_task_snapshot_at: null,
    cumulative_prompt_tokens: 0,
    cumulative_completion_tokens: 0,
    compaction_generation: 0,
    last_compacted_at: null,
    consecutive_failures: harness.failures,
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
    run_type: 'chore',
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
 * A Kysely-shaped persistence double: reads bootstrap a session/run, while chore
 * writes and fenced session patches are observed. The pending-to-in-progress
 * write preserves its production status predicate so it cannot erase tool completion.
 */
function fakeDb(): any {
  const rowFor = (table: string) => {
    if (table === 'agent_session') return sessionRow()
    if (table === 'agent_session_run') return runRow()
    if (table === 'ai_chore') {
      return {
        id: CHORE_ID,
        tenant_id: TENANT_ID,
        status: harness.choreStatus,
        origin_session_id: harness.choreOriginSessionId,
      }
    }
    return {}
  }
  const builder = (op: 'select' | 'write', table: string, locked = false): any =>
    new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'set')
            return (values: any) => {
              if (table === 'ai_chore') {
                harness.choreWrites(values)
                // markChoreInProgress writes only WHERE status = 'pending'.
                if (
                  values.status &&
                  (values.status !== 'in_progress' || harness.choreStatus === 'pending')
                ) {
                  harness.choreStatus = values.status
                }
              }
              if (table === 'agent_session') harness.sessionUpdates(values)
              return builder(op, table)
            }
          if (prop === 'values')
            return (values: any) => {
              if (table === 'agent_session_pending_event') harness.pendingEventWrites(values)
              return builder(op, table)
            }
          if (prop === 'execute') return async () => (op === 'select' ? [] : [rowFor(table)])
          if (prop === 'executeTakeFirst')
            return async () => {
              if (op !== 'select') return rowFor(table)
              if (table !== 'agent_session' || !locked) return undefined
              // The bootstrap double returns RUN_ID for the inserted run; the locked read must
              // reflect that same active run, as the real session row does.
              return sessionRow(RUN_ID)
            }
          if (prop === 'executeTakeFirstOrThrow') return async () => rowFor(table)
          if ((prop === 'forUpdate' || prop === 'forNoKeyUpdate')) return () => builder(op, table, true)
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
    choreId: CHORE_ID,
    sourceType: 'chore',
    sourceEntityType: 'ai_chore',
    sourceEntityId: CHORE_ID,
    versionId: 'canonical',
    source: 'manual',
    requestedByUserId: null,
    triggerId: null,
    reason: 'test',
    overrideVersionId: null,
  }
}

let executeLoop: typeof import('./loop').executeCanonicalAgentLoop

// Import the full runtime once before cases; the existing loop harness allows 120 s
// for its module graph. Per-case assertions retain Vitest's default timeout.
beforeAll(async () => {
  executeLoop = (await import('./loop')).executeCanonicalAgentLoop
}, 120000)

async function runLoop() {
  return executeLoop(loopInput(), fakeDb())
}

function toolTurn(names: string[]) {
  return {
    content: '',
    toolCalls: names.map((name, index) => ({ id: `call-${index}`, name, arguments: {} })),
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }
}

function sessionStates(): any[] {
  return harness.sessionUpdates.mock.calls.map(([value]) => value.patch ?? value)
}

beforeEach(() => {
  harness.executeTool.mockReset().mockResolvedValue(JSON.stringify({ ok: true }))
  harness.chatCompletionWithTools.mockReset().mockResolvedValue({
    content: 'This turn has ended.',
    toolCalls: [],
    usage: null,
    stopReason: 'end_turn',
  })
  harness.appendStepRecord.mockReset()
  harness.settleStepRecord.mockReset()
  harness.sessionUpdates.mockReset()
  harness.terminalEvents.mockReset()
  harness.pendingEventWrites.mockReset()
  harness.choreWrites.mockReset()
  harness.choreStatus = 'pending'
  harness.choreOriginSessionId = null
  harness.failures = 0
})

describe('canonical persisted Chore completion', () => {
  it.each([
    ['single read', ['crm_contact_search_text']],
    ['batch reads', ['crm_contact_search_text', 'crm_contact_search_text']],
    ['successful mutation without completion', ['task_status_move']],
  ] as const)('%s is progress, not completion', async (_label, tools) => {
    harness.chatCompletionWithTools.mockResolvedValueOnce(toolTurn([...tools]))
    const before = Date.now()
    const result = await runLoop()
    const after = Date.now()
    expect(harness.executeTool).toHaveBeenCalledTimes(tools.length)
    expect(result.status).toBe('yielded')
    expect(harness.choreWrites.mock.calls.some(([row]) => row.status === 'done')).toBe(false)
    const parked = sessionStates().find((row) => row.status === 'yielding')
    expect(parked).toMatchObject({ decision_state: 'needs_follow_up', consecutive_failures: 1 })
    expect(parked.next_recheck_at.getTime()).toBeGreaterThanOrEqual(before + 5 * 60_000)
    expect(parked.next_recheck_at.getTime()).toBeLessThanOrEqual(after + 5 * 60_000)
  })

  it('persisted done is positive completion even without tool success', async () => {
    harness.choreStatus = 'done'
    const result = await runLoop()
    expect(result.status).toBe('completed')
    expect(harness.executeTool).not.toHaveBeenCalled()
    expect(harness.choreWrites).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }))
  })

  it('persisted failed remains a failed Chore outcome', async () => {
    harness.choreStatus = 'failed'
    const result = await runLoop()
    expect(result.status).toBe('failed')
    expect(harness.choreWrites.mock.calls.some(([row]) => row.status === 'done')).toBe(false)
    expect(harness.choreWrites).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
  })

  it('persisted cancelled stays cancelled and terminalizes the run/session as cancellation', async () => {
    harness.choreStatus = 'cancelled'
    harness.choreOriginSessionId = SESSION_ID
    const result = await runLoop()

    expect(result.status).toBe('yielded')
    expect(harness.choreStatus).toBe('cancelled')
    expect(harness.choreWrites.mock.calls.some(([row]) => row.status === 'failed')).toBe(false)
    expect(
      harness.pendingEventWrites.mock.calls.some(([row]) => row.event_type === 'ai_chore.failed')
    ).toBe(false)
    expect(sessionStates()).toContainEqual(
      expect.objectContaining({
        status: 'cancelled',
        decision_state: 'cancelled',
        last_forced_yield_reason: 'chore_cancelled',
      })
    )
    const terminalDrafts = harness.terminalEvents.mock.calls.flatMap(([drafts]) => drafts)
    expect(terminalDrafts).toContainEqual(
      expect.objectContaining({
        type: 'run.cancelled',
        payload_json: expect.objectContaining({
          status_key: 'cancelled',
          cancelled_by: 'system',
          reason: { message_key: 'runtime.run.chore_cancelled', params: {} },
        }),
      })
    )
    expect(terminalDrafts.some((draft: any) => draft.type === 'run.failed')).toBe(false)
  })

  it('retains the second scheduled follow-up without new progress', async () => {
    harness.failures = 1
    const before = Date.now()
    const result = await runLoop()
    expect(result.status).toBe('yielded')
    const parked = sessionStates().find((row) => row.status === 'yielding')
    expect(parked).toMatchObject({ decision_state: 'needs_follow_up', consecutive_failures: 2 })
    expect(parked.next_recheck_at.getTime()).toBeGreaterThanOrEqual(before + 24 * 60 * 60_000)
  })

  it('retains escalation after the existing follow-up attempts are exhausted', async () => {
    harness.failures = 2
    const result = await runLoop()
    expect(result.status).toBe('escalated')
    expect(harness.choreWrites).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
    expect(harness.choreWrites.mock.calls.some(([row]) => row.status === 'done')).toBe(false)
    expect(sessionStates()).toContainEqual(
      expect.objectContaining({
        status: 'escalated',
        next_recheck_at: null,
        consecutive_failures: 3,
      })
    )
  })

  it('uses refreshed persisted done after the completing tool executes', async () => {
    harness.executeTool.mockImplementation(async () => {
      harness.choreStatus = 'done'
      return JSON.stringify({ ok: true })
    })
    harness.chatCompletionWithTools.mockResolvedValueOnce(toolTurn(['task_status_move']))
    const result = await runLoop()
    expect(result.status).toBe('completed')
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
    expect(harness.choreWrites).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }))
  })

  it('retains the existing first follow-up when no tool executes', async () => {
    const result = await runLoop()
    expect(result.status).toBe('yielded')
    expect(harness.executeTool).not.toHaveBeenCalled()
    expect(sessionStates()).toContainEqual(
      expect.objectContaining({
        status: 'yielding',
        decision_state: 'needs_follow_up',
        consecutive_failures: 1,
      })
    )
  })
})
