import { beforeEach, describe, expect, it, vi } from 'vitest'
import { workspaceReadSingleSchema } from '../tools/schemas'

/**
 * L1 characterization: the chat reply **persist -> settle -> terminal-closure** sequence.
 *
 * ## What this file is for
 *
 * The loop decomposition analysis (`evidence/loop-decomposition-tree-2026-08-19.md` §7) recorded
 * that the L1 slice -- reply finalization -- has *policy-level* coverage
 * (`directChatReplyGate.characterization.test.ts`, `progressOnlyPolicy.characterization.test.ts`)
 * but **no discriminating coverage of the actual persist/settle/terminal sequence**: no test
 * exercised `persistDirectChatTextReply`, `completeChatRunAfterVisibleReply`,
 * `finalizeCurrentChatTurnFailure`, `yieldCurrentChatTurnForBackground`, `resultStatus` or
 * `emitRunTerminal` as running code. This file is that coverage, written before the cut.
 *
 * ## How it discriminates
 *
 * It drives the real `executeCanonicalAgentLoop` against a fake database and a fake source adapter
 * (the harness `duplicateVisibleReply.test.ts` introduced for L3) and records **one ordered log**
 * of every observable finalization step:
 *
 * - `beginStep:<tool>` / `settleStep:<tool>:<status>`  -- the durable step write-ahead and settle
 * - `executeTool:<tool>`                               -- the reply actually being persisted
 * - `replyUsage:finishedAt=<set|null>`                 -- the run being closed on the turn path
 * - `runTerminalState:<stop_reason>` / `sessionState:<status>` -- the legacy/no-turn closure
 * - `finalizeFailure:<reason>` / `dispatchNext`        -- chat turn lifecycle
 * - `terminalEvents:<types>`                           -- the committed terminal runtime events
 *
 * Assertions are on the **order and content of that log**, not on a source substring, so a
 * behaviour change inside an unchanged text shape turns them red. Every case below was
 * A/B-verified with a mutation; the full matrix, including the mutations that did **not**
 * discriminate, is in the PR description.
 *
 * ## The ordering invariant this file exists to protect
 *
 * `completeChatRunAfterVisibleReply` writes `finished_at` *after* `settleStepRecord` on purpose --
 * `settleStepRecord` fences on `run.finished_at is null`, so closing the run first would leave the
 * `chat_message_create` step stuck in `running` forever (the TD-034 failure shape). That ordering
 * lives in a comment in `loop.ts` today and in nothing executable. Tests A1-A4 make it executable.
 *
 * ## Group D: the divergence this file found, and now pins as fixed
 *
 * Group D originally pinned a real divergence between the two reply entries, found while writing
 * this file and deliberately not fixed in the same change (TD-082): the tool-call path failed a
 * run whose `chat_message_create` returned a typed error, the direct-text path reported
 * `completed` and, with a pending user message, re-attempted the failing write to the iteration
 * cap. D1/D2 now assert the fixed outcome, D5 asserts the two entries are byte-identical, and D6
 * is the control that separates a turn that wrote nothing (loop continues, nothing was lost) from
 * a *failed* one (run fails). What is still not endorsed is recorded on D7.
 *
 * ## Group F: what the user actually receives
 *
 * Added 2026-08-20 with the removal of the two deterministic content policies that could stop a
 * finished model reply from ever being written (invariant I3/CHAT-009). Groups A-E assert on the
 * finalization *sequence*; Group F asserts on the reply *content* at `executeTool`, which is the
 * only place a suppressed answer is distinguishable from a delivered one.
 */

const THREAD_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const TURN_ID = '66666666-6666-4666-8666-666666666666'
const PENDING_USER_MESSAGE_ID = '99999999-9999-4999-8999-999999999999'

type Fault = null | 'throw' | 'error-result' | 'throw-once'

const harness = vi.hoisted(() => ({
  log: [] as string[],
  /**
   * Every terminal runtime-event draft as written, not just its type.
   *
   * `log` deliberately records only `draft.type`, which is exactly the reader position group E
   * is about: a reader who sees the event type and nothing else. Group E needs the payload too,
   * to show *where* the distinguishing information sits today.
   */
  terminalDrafts: [] as any[],
  /**
   * The `content` of every payload that actually reached `executeTool('chat_message_create')`,
   * in order. That call is the sole delivery point: a string in here is a string the user got.
   */
  deliveredChatContent: [] as string[],
  deliveredChatPayloads: [] as Record<string, unknown>[],
  artifactToolAvailable: false,
  draftToolAvailable: false,
  finalizedFailures: [] as Array<{ reason: string; message: string }>,
  appendedSteps: [] as any[],
  schedulerEvents: [] as string[],
  startedToolCallIds: [] as string[],
  completedToolCallIds: [] as string[],
  toolCallStartedResolvers: new Map<string, () => void>(),
  toolCallCompletedResolvers: new Map<string, () => void>(),
  deferredToolCallIds: new Set<string>(),
  deferredToolResolvers: new Map<string, () => void>(),
  contextLoadCount: 0,
  socialReply: null as string | null,
  leanWriter: null as null | ((input: any) => Promise<any>),
  authorityReplySettled: false,
  socialReplyAuthority: 'chat.utility' as 'chat.utility' | 'chat.primary',
  readSourceMessageId: null as string | null,
  transcriptMessages: [] as any[],
  transcriptMetadata: [] as any[],
  restoredOpenReads: null as Record<string, unknown> | null,
  readCheckpoints: [] as any[],
  researchVerdictWrites: [] as any[],
  claimedSubprocessInputs: [] as any[],
  chatCompletionWithTools: vi.fn(),
  intentCompare: vi.fn(),
  blockedToolNames: new Set<string>(),
  databaseState: { sessionPersisted: false, activeRunId: null as string | null },
  faults: {
    executeTool: null as Fault,
    settleStep: null as Fault,
    terminalEvents: null as Fault,
    replyUsage: null as Fault,
    backgroundHandoff: false,
  },
  pendingUserMessageIds: [] as string[],
  toolResultByName: {} as Record<string, string>,
  toolResultByCallId: {} as Record<string, string>,
  preDispatchToolResultByCallId: {} as Record<string, string>,
  emitRuntimeDiagnosticAfterToolFailure: false,
  reset() {
    this.intentCompare.mockReset().mockResolvedValue({ status: 'unavailable', reason: 'privacy_disabled' })
    this.log = []
    this.terminalDrafts = []
    this.deliveredChatContent = []
    this.deliveredChatPayloads = []
    this.artifactToolAvailable = false
    this.draftToolAvailable = false
    this.finalizedFailures = []
    this.appendedSteps = []
    this.schedulerEvents = []
    this.startedToolCallIds = []
    this.completedToolCallIds = []
    this.toolCallStartedResolvers = new Map<string, () => void>()
    this.toolCallCompletedResolvers = new Map<string, () => void>()
    this.deferredToolCallIds = new Set<string>()
    this.deferredToolResolvers = new Map<string, () => void>()
    this.contextLoadCount = 0
    this.socialReply = null
    this.leanWriter = null
    this.authorityReplySettled = false
    this.socialReplyAuthority = 'chat.utility'
    this.readSourceMessageId = null
    this.transcriptMessages = []
    this.transcriptMetadata = []
    this.restoredOpenReads = null
    this.readCheckpoints = []
    this.researchVerdictWrites = []
    this.claimedSubprocessInputs = []
    this.blockedToolNames = new Set<string>()
    this.databaseState = { sessionPersisted: false, activeRunId: null }
    this.faults = {
      executeTool: null,
      settleStep: null,
      terminalEvents: null,
      replyUsage: null,
      backgroundHandoff: false,
    }
    this.pendingUserMessageIds = []
    this.toolResultByName = {}
    this.toolResultByCallId = {}
    this.preDispatchToolResultByCallId = {}
    this.emitRuntimeDiagnosticAfterToolFailure = false
  },
}))

function note(entry: string): void {
  harness.log.push(entry)
}

function markToolCallCompleted(toolCallId: string, toolName: string): void {
  harness.completedToolCallIds.push(toolCallId)
  harness.schedulerEvents.push(`complete:${toolCallId}:${toolName}`)
  harness.toolCallCompletedResolvers.get(toolCallId)?.()
  harness.toolCallCompletedResolvers.delete(toolCallId)
}

vi.mock('../sources', () => ({
  getCanonicalAgentSourceAdapter: () => fakeAdapter,
  canonicalAgentSourceAdapters: {},
}))

// Reply finalization tests have no pending wake; the wake-inbox lease fence has its own tests.
vi.mock('./SessionWakeInbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SessionWakeInbox')>()),
  loadDueSessionWakeCausesForRun: async () => ({ outcome: 'none', causes: [] }),
}))

vi.mock('../../../services/AIService', () => ({
  createAIService: () => ({ chatCompletionWithTools: harness.chatCompletionWithTools }),
}))

vi.mock('../../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: () => fakeDb() }))
vi.mock('../../../config/chatRuntimeLimits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../config/chatRuntimeLimits')>()
  return {
    ...actual,
    getAiEmployeeChatRuntimeLimits: () => ({
      foregroundSoftMs: 90_000,
      progressHeartbeatMs: 15_000,
      noProgressWarnMs: 45_000,
      noProgressAbortMs: 120_000,
      jobHardMs: 300_000,
      queueWaitMaxMs: 900_000,
      backgroundDependencyStaleMs: 300_000,
      workerConcurrency: 2,
    }),
  }
})
vi.mock('../../../config/env', () => ({
  env: {
    NODE_ENV: 'test',
    CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED: false,
  },
  workerQueueGateValues: ['ai_employee'],
  heartbeatLaneGateValues: ['ai_employee.runtime_reentry'],
  preparedAdvanceWorkLaneGateValues: ['prepared.atomic_unit'],
  isDevelopment: () => false,
  isProduction: () => false,
  isTest: () => true,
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
    note(`sessionState:${params.patch?.status}`)
    if ('active_run_id' in params.patch) {
      harness.databaseState.activeRunId = params.patch.active_run_id
    }
    return { applied: true }
  },
  updateChatThreadForCurrentRun: async (params: any) => {
    note(`threadState:${params.patch?.agent_runtime_status ?? params.patch?.status ?? 'n/a'}`)
    return { applied: true }
  },
}))

vi.mock('../../../services/chat/chatSemanticMessages', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../services/chat/chatSemanticMessages')>(),
  generateChatToolIntentAdvisory: (...args: any[]) => {
    harness.schedulerEvents.push('intentCompare')
    return harness.intentCompare(...args)
  },
}))

vi.mock('../../../services/chat/ChatTurnLifecycleService', () => ({
  readChatTurnModel: async () => null,
  ChatTurnLifecycleService: class {
    async claimRun(params: { runId: string }) {
      // Claiming a chat turn is what persists the active run identity that the terminal
      // session-state fence checks. Keep the fake database row aligned with that real claim.
      harness.databaseState.activeRunId = params.runId
      return { kind: 'claimed', sessionVersion: 2, subprocessResultInputs: harness.claimedSubprocessInputs, turn: { id: TURN_ID, user_message_id: PENDING_USER_MESSAGE_ID, created_at: new Date() } }
    }
    async dispatchNext() {
      return undefined
    }
  },
  chatTurnLifecycleService: {
    claimRun: async (params: { runId: string }) => {
      harness.databaseState.activeRunId = params.runId
      return { kind: 'claimed', sessionVersion: 2, subprocessResultInputs: harness.claimedSubprocessInputs, turn: { id: TURN_ID, user_message_id: PENDING_USER_MESSAGE_ID, created_at: new Date() } }
    },
    finalizeFailure: async (params: any) => {
      note(`finalizeFailure:${params.reason}`)
      harness.finalizedFailures.push({ reason: params.reason, message: params.message })
      return { kind: 'finalized', turn: { agent_session_id: SESSION_ID } }
    },
    dispatchNext: async () => {
      note('dispatchNext')
      return undefined
    },
    markBackgroundDependency: async () => {
      note('markBackgroundDependency')
      return undefined
    },
    updateReplyUsage: async (params: any) => {
      note(`replyUsage:finishedAt=${params.finishedAt ? 'set' : 'null'}`)
      harness.schedulerEvents.push('replyUsage')
      if (harness.faults.replyUsage === 'throw') throw new Error('injected replyUsage failure')
      return undefined
    },
  },
}))

vi.mock('../../../services/AiEmployeeChatRunRecoveryService', () => ({
  isChatContextCapacityFailure: () => false,
  AiEmployeeChatRunRecoveryService: class {
    async recoverInterruptedRuns() {
      return []
    }
    async finalizeChatRun(params: any) {
      note(`finalizeChatRun:${params.reason}`)
      return undefined
    }
  },
}))

vi.mock('../../../services/TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: () => undefined,
}))

vi.mock('../../../queues', () => ({ getWorkPlannerQueue: () => null }))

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
  canonicalAgentHarnessHooks: {
    dispatch: async (params: any) => ({
      warnings: [],
      blocked:
        params.point === 'before_tool_execution' && harness.blockedToolNames.has(params.toolName)
          ? { hook_id: 'test-pre-dispatch-refusal', message: 'blocked by the test policy hook' }
          : null,
    }),
  },
}))

vi.mock('./stepRecovery', () => ({
  appendStepRecord: async (params: any) => {
    harness.appendedSteps.push(params)
    note(`appendStep:${params.toolKey}:${params.resultStatus}`)
    harness.schedulerEvents.push(`append:${params.toolKey}:${params.resultStatus}`)
    return 'step-appended'
  },
  beginStepRecord: async (params: any) => {
    note(`beginStep:${params.toolKey}`)
    harness.schedulerEvents.push(`begin:${params.toolCallId}:${params.toolKey}`)
    return 'step-begun'
  },
  settleStepRecord: async (params: any) => {
    note(`settleStep:${params.toolKey}:${params.resultStatus}`)
    harness.schedulerEvents.push(`settle:${params.toolKey}`)
    if (harness.faults.settleStep === 'throw') throw new Error('injected settleStep failure')
    return params.stepId ?? 'step-settled'
  },
  hasExactAuthoritySettledStep: async () => harness.authorityReplySettled,
  extractCoreEngineActionLogId: () => null,
}))

vi.mock('./emitRuntimeEvent', () => ({
  // Match the current turn-local enqueue API; runtime persistence is isolated here just
  // like emitRuntimeEvents below, while the terminal writer remains observable/faultable.
  createChatRuntimeEventBuffer: () => ({
    append: () => undefined,
    deferBrokerEvent: () => undefined,
    deferChatWorkingState: () => undefined,
    brokerSessionBookkeeping: { append: () => undefined, beforeResult: async () => undefined, pending: () => [] },
    flush: async () => undefined,
  }),
  enqueueChatRuntimeEvents: async () => undefined,
  flushChatRuntimeBookkeeping: async () => 0,
  createRuntimeEventFanoutErrorReporter: () => () => undefined,
  createTerminalRuntimeEventWriter: () => async (drafts: any[]) => {
    note(`terminalEvents:${drafts.map((draft) => draft.type).join('+')}`)
    harness.terminalDrafts.push(...drafts)
    if (harness.faults.terminalEvents === 'throw') {
      throw new Error('injected terminal event persistence failure')
    }
    if (harness.faults.terminalEvents === 'throw-once') {
      harness.faults.terminalEvents = null
      throw new Error('injected terminal event persistence failure (first attempt)')
    }
    return undefined
  },
  emitAnyRuntimeEvent: async () => undefined,
  emitRuntimeEvents: async () => [],
  fanoutRuntimeEvent: async () => undefined,
  persistRuntimeEventInTransaction: async () => undefined,
  runtimeEventDedupId: (...parts: unknown[]) => parts.join(':'),
}))

vi.mock('./DeferredChatWorkingState', async importOriginal => ({
  ...await importOriginal<typeof import('./DeferredChatWorkingState')>(),
  emitChatWorkingStateEvents: async () => undefined,
}))

vi.mock('./runTerminalGuards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runTerminalGuards')>()),
  readRunCancellationState: async () => ({ cancelled: false, stopReason: null, finishedAt: null }),
  reportRefusedDoubleTerminalization: () => note('refusedDoubleTerminalization'),
  writeRunTerminalState: async (params: any) => {
    note(`runTerminalState:${params.patch?.stop_reason}`)
    return { applied: true }
  },
}))

vi.mock('./runtimeEventDualWrite', () => ({
  createRuntimeEventDualWriteFanout: () => ({ publish: async () => undefined }),
}))

vi.mock('./CommandInbox', () => ({
  buildRedirectCurrentRunTranscript: () => [],
  consumeRedirectCurrentRunCommands: async () => [],
  withPendingRunInputTerminalFence: async (_params: any, run: any) => run(),
}))

vi.mock('../subprocess/resultPendingInput', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../subprocess/resultPendingInput')>()),
  consumeSubprocessResultPendingInputs: async () => [],
}))

vi.mock('../../../ai-runtime/usage/RuntimeFailureDiagnostics', () => ({
  compactRepeatedRuntimeToolFailureForModel: (input: any) => ({
    payload: input.payload,
    result: input.result,
  }),
  compactRuntimeFailureDiagnosticsForModel: (report: any) =>
    report.diagnostics.length ? 'aggregate runtime diagnostic' : null,
  detectRuntimeFailures: (observations: any[]) => ({
    schema: 'test.runtime-diagnostics.v1',
    diagnostics:
      harness.emitRuntimeDiagnosticAfterToolFailure &&
      observations.some((observation) => observation.kind === 'tool_failure')
        ? [{ code: 'TEST_TOOL_FAILURE', count: 1, refs: ['test-ref'] }]
        : [],
    truncated: false,
  }),
  KyselyAgentSessionRuntimeDiagnosticEventAdapter: class {
    async persist() {
      return []
    }
  },
  runtimeFailureDiagnosticIdempotencyKey: (item: any) => item.code,
}))

const fakeAdapter: any = {
  sourceType: 'chat',
  loadContext: async () => {
    harness.contextLoadCount += 1
    if (harness.contextLoadCount > 1) harness.schedulerEvents.push('refreshContext')
    return buildContext()
  },
  renderPrompt: () => 'system prompt',
  getToolDefinitions: (context: any) => [
    { name: 'chat_message_create', description: 'reply', inputSchema: { type: 'object' } },
    ...(harness.artifactToolAvailable ? [{ name: 'artifact_create', description: 'artifact', inputSchema: { type: 'object' } }] : []),
    ...(harness.draftToolAvailable ? [{ name: 'email_draft_create', description: 'save mail draft', inputSchema: { type: 'object' } }] : []),
    { name: 'crm_contact_search_text', description: 'search', inputSchema: { type: 'object' } },
    { name: 'web_search', description: 'research', inputSchema: { type: 'object' } },
  ].filter(tool => !(context.chat_social_reply || context.chat_lean_reply) || tool.name === 'chat_message_create'),
  executeTool: async (params: any) => {
    const toolCallId = String(params.runtime?.toolCallId ?? '')
    harness.startedToolCallIds.push(toolCallId)
    harness.schedulerEvents.push(`execute:${toolCallId}:${params.toolName}`)
    harness.toolCallStartedResolvers.get(toolCallId)?.()
    harness.toolCallStartedResolvers.delete(toolCallId)
    note(`executeTool:${params.toolName}`)
    if (harness.deferredToolCallIds.has(toolCallId)) {
      await new Promise<void>((resolve) => {
        harness.deferredToolResolvers.set(toolCallId, resolve)
      })
    }
    if (params.toolName === 'chat_message_create') {
      const preDispatchResult = harness.preDispatchToolResultByCallId[toolCallId] ??
        harness.preDispatchToolResultByCallId['*']
      if (preDispatchResult) {
        markToolCallCompleted(toolCallId, params.toolName)
        return preDispatchResult
      }
      harness.deliveredChatContent.push(String(params.payload?.content ?? ''))
      harness.deliveredChatPayloads.push(structuredClone(params.payload))
      if (harness.faults.executeTool === 'throw') throw new Error('injected executeTool failure')
      if (harness.faults.executeTool === 'error-result') {
        return 'VALIDATION_ERROR: chat_message_create could not persist the reply'
      }
    }
    if (harness.faults.backgroundHandoff && params.toolName !== 'chat_message_create') {
      return JSON.stringify({
        ok: true,
        background_handoff: {
          schema: 'sara.toolbroker.background-handoff.v1',
          state: 'queued',
          broker_run_id: '77777777-7777-4777-8777-777777777777',
          workplanner_run_id: '88888888-8888-4888-8888-888888888888',
        },
      })
    }
    if (harness.toolResultByCallId[toolCallId]) {
      harness.completedToolCallIds.push(toolCallId)
      harness.schedulerEvents.push(`complete:${toolCallId}:${params.toolName}`)
      harness.toolCallCompletedResolvers.get(toolCallId)?.()
      harness.toolCallCompletedResolvers.delete(toolCallId)
      return harness.toolResultByCallId[toolCallId]
    }
    if (harness.toolResultByName[params.toolName]) {
      harness.completedToolCallIds.push(toolCallId)
      harness.schedulerEvents.push(`complete:${toolCallId}:${params.toolName}`)
      harness.toolCallCompletedResolvers.get(toolCallId)?.()
      harness.toolCallCompletedResolvers.delete(toolCallId)
      return harness.toolResultByName[params.toolName]
    }
    harness.completedToolCallIds.push(toolCallId)
    harness.schedulerEvents.push(`complete:${toolCallId}:${params.toolName}`)
    harness.toolCallCompletedResolvers.get(toolCallId)?.()
    harness.toolCallCompletedResolvers.delete(toolCallId)
    return JSON.stringify({ ok: true })
  },
  buildInitialTranscript: (context: any) => (context.chat_social_reply || context.chat_lean_reply) ? []
    : context.transcript_messages?.length ? context.transcript_messages : [{ role: 'user', content: 'hi' }],
  injectHiddenFields: async () => ({ thread_id: THREAD_ID }),
  finalizeNoToolTurn: async () => ({ kind: 'end_turn' }),
}

function buildContext(): any {
  const now = new Date()
  return {
    ...(harness.leanWriter && harness.contextLoadCount <= 1 ? {
      chat_lean_reply: harness.leanWriter,
      chat_context_load_state: { status: 'finalization_only', reason: 'model_lean_reply',
        not_loaded: ['history', 'memory', 'discovery', 'prompt_leaves'] },
    } : {}),
    ...(harness.socialReply && harness.contextLoadCount <= 1 ? {
      chat_social_reply: { text: harness.socialReply, trace_id: TURN_ID, authority: harness.socialReplyAuthority },
      ...(harness.socialReplyAuthority === 'chat.primary' ? {
        chat_context_load_state: { status: 'finalization_only', reason: 'model_lean_reply',
          not_loaded: ['history', 'memory', 'discovery', 'prompt_leaves'] },
      } : {}),
    } : {}),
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
    transcript_messages: harness.transcriptMessages,
    transcript_exact_metadata: harness.transcriptMetadata,
    transcript_compaction_sources: [],
    verified_facts_bundle: [],
    runtime_reference_entries: [],
    pending_user_message_ids: [...harness.pendingUserMessageIds],
    chat_turn_id: null,
    chat_source_message_id: harness.readSourceMessageId,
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
    tool_scope_snapshot_json: harness.restoredOpenReads
      ? { open_chat_read_continuations: harness.restoredOpenReads } : {},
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

function fakeDb(state = harness.databaseState): any {
  const rowFor = (table: string) => {
    if (table === 'agent_session') return { ...sessionRow(), active_run_id: state.activeRunId }
    if (table === 'agent_session_run') return runRow()
    return {}
  }
  const builder = (op: 'select' | 'write', table: string): any =>
    new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'set')
            return (values: any) => {
              if (table === 'agent_session_run' && values.tool_scope_snapshot_json?.chat_research_request) {
                harness.researchVerdictWrites.push(values.tool_scope_snapshot_json.chat_research_request)
              }
              if (table === 'agent_session_run' && values.tool_scope_snapshot_json?.open_chat_read_continuations) {
                harness.readCheckpoints.push(structuredClone(values.tool_scope_snapshot_json.open_chat_read_continuations))
              }
              if (table === 'agent_session' && 'active_run_id' in values) {
                state.activeRunId = values.active_run_id === null ? null : RUN_ID
              }
              return builder(op, table)
            }
          if (prop === 'execute') return async () => (op === 'select' ? [] : [rowFor(table)])
          if (prop === 'executeTakeFirst')
            return async () => {
              if (op === 'write' && table === 'agent_session') state.sessionPersisted = true
              return op === 'select'
                ? table === 'agent_session' && state.sessionPersisted
                  ? rowFor(table)
                  : undefined
                : rowFor(table)
            }
          if (prop === 'executeTakeFirstOrThrow')
            return async () => {
              if (op === 'write' && table === 'agent_session') state.sessionPersisted = true
              return rowFor(table)
            }
          if (prop === 'then') return undefined
          return () => builder(op, table)
        },
      }
    )
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'transaction') return () => ({ execute: async (cb: any) => cb(fakeDb(state)) })
        if (prop === 'then') return undefined
        if (prop === 'selectFrom') return (table: string) => builder('select', table)
        if (prop === 'fn') return { countAll: () => ({ as: () => ({}) }) }
        return (table: string) => builder('write', table)
      },
    }
  )
}

function loopInput(overrides: Record<string, unknown> = {}): any {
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
    ...overrides,
  }
}

async function runLoop(overrides: Record<string, unknown> = {}) {
  const { executeCanonicalAgentLoop } = await import('./loop')
  return executeCanonicalAgentLoop(loopInput(overrides), fakeDb())
}

function chatReplyTurn(id: string, content: string) {
  return { id, name: 'chat_message_create', arguments: { content } }
}

const preDispatchChatReplySchemaError = JSON.stringify({
  error_code: 'SCHEMA_VALIDATION_FAILED',
  message: 'The content field is required.',
  runtime_retryable: false,
  planner_retryable: true,
})

function searchTurn(id: string) {
  return { id, name: 'crm_contact_search_text', arguments: { query: 'x' } }
}

function releaseDeferredToolCall(id: string): void {
  const resolve = harness.deferredToolResolvers.get(id)
  if (!resolve) throw new Error(`Deferred tool call was not executing: ${id}`)
  harness.deferredToolCallIds.delete(id)
  harness.deferredToolResolvers.delete(id)
  resolve()
}

function waitForToolCallStart(id: string): Promise<void> {
  if (harness.startedToolCallIds.includes(id)) return Promise.resolve()
  return new Promise<void>((resolve) => harness.toolCallStartedResolvers.set(id, resolve))
}

function waitForToolCallCompletion(id: string): Promise<void> {
  if (harness.completedToolCallIds.includes(id)) return Promise.resolve()
  return new Promise<void>((resolve) => harness.toolCallCompletedResolvers.set(id, resolve))
}

/** A tool in `PROGRESS_ONLY_RESEARCH_TOOLS`, the precondition the progress-only policy needs. */
function researchTurn(id: string) {
  return { id, name: 'web_search', arguments: { query: 'x' } }
}

/** Index of the first log entry matching `prefix`, or -1. */
function at(prefix: string): number {
  return harness.log.findIndex((entry) => entry.startsWith(prefix))
}

async function runToCompletion(overrides: Record<string, unknown> = {}) {
  return { status: (await runLoop(overrides)).status, thrown: null as unknown }
}

async function runCatching(overrides: Record<string, unknown> = {}) {
  try {
    return { status: (await runLoop(overrides)).status, thrown: null as unknown }
  } catch (error) {
    return { status: null as string | null, thrown: error }
  }
}

function replyThenSilence(content: string, toolCalls: unknown[]) {
  harness.chatCompletionWithTools
    .mockResolvedValueOnce({
      content,
      toolCalls,
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    })
    .mockResolvedValue({ content: '', toolCalls: [], usage: null })
}

beforeEach(() => {
  harness.reset()
  harness.chatCompletionWithTools.mockReset()
})

/* ------------------------------------------------------------------------------------------- *
 * Group A -- the persist -> settle -> terminal ordering, on every entry that reaches it.
 * ------------------------------------------------------------------------------------------- */

describe('A. persist -> settle -> terminal closure ordering', () => {
  it('A1 tool-call reply on a canonical chat turn settles the step before the run is closed', async () => {
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'replyUsage:finishedAt=set',
      'dispatchNext',
      'terminalEvents:run.completed',
    ])
    // Stated separately from the array equality so a future reordering fails on the *reason*,
    // not just on "the array changed": settling fences on `run.finished_at is null`.
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('replyUsage:'))
  }, 120000)

  it('A2 direct plain-text reply reaches the identical closure sequence', async () => {
    replyThenSilence('Here is the answer in plain text.', [])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'replyUsage:finishedAt=set',
      'dispatchNext',
      'terminalEvents:run.completed',
    ])
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('replyUsage:'))
  }, 120000)

  it('A3 automatic Chat reply without a turn acknowledges completion before releasing and dispatching', async () => {
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status } = await runToCompletion({ source: 'heartbeat' })

    expect(status).toBe('completed')
    expect(harness.log.filter((entry) => !entry.startsWith('threadState:')).slice(0, 6)).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'runTerminalState:chat_message_create',
      'terminalEvents:run.completed',
      'sessionState:completed',
    ])
    expect(harness.databaseState.activeRunId).toBeNull()
    expect(harness.log.filter((entry) => entry === 'dispatchNext')).toHaveLength(1)
    expect(at('terminalEvents:')).toBeLessThan(at('sessionState:completed'))
    expect(at('sessionState:completed')).toBeLessThan(at('dispatchNext'))
    // Same fence, different writer: `runTerminalState` is what sets `finished_at` here.
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('runTerminalState:'))
    expect(harness.log.filter((entry) => entry.startsWith('replyUsage:'))).toEqual([])
  }, 120000)

  it('A4 batch path completes the read before dispatching and settling the reply mutation', async () => {
    replyThenSilence('', [searchTurn('call-1'), chatReplyTurn('call-2', 'the answer')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.log).toEqual([
      'beginStep:crm_contact_search_text',
      'executeTool:crm_contact_search_text',
      'settleStep:crm_contact_search_text:success',
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'replyUsage:finishedAt=set',
      'dispatchNext',
      'terminalEvents:run.completed',
    ])
    expect(at('settleStep:crm_contact_search_text')).toBeLessThan(
      at('beginStep:chat_message_create')
    )
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('replyUsage:'))
  }, 120000)

  it('A5 automatic completion retains ownership if its durable outcome cannot be committed', async () => {
    harness.faults.terminalEvents = 'throw'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status, thrown } = await runCatching({ source: 'heartbeat' })

    expect(status).toBeNull()
    expect(thrown).toBeInstanceOf(Error)
    expect(harness.databaseState.activeRunId).toBe(RUN_ID)
    expect(harness.log).not.toContain('sessionState:completed')
    expect(harness.log).not.toContain('dispatchNext')
  }, 120000)
})

/* ------------------------------------------------------------------------------------------- *
 * Group B -- terminal-event emission: once, with one retry, never rewritten.
 * ------------------------------------------------------------------------------------------- */

describe('B. terminal runtime events', () => {
  it('B1 a completed run emits exactly one terminal event set', async () => {
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    await runToCompletion({ chatTurnId: TURN_ID })

    expect(harness.log.filter((entry) => entry.startsWith('terminalEvents:'))).toEqual([
      'terminalEvents:run.completed',
    ])
  }, 120000)

  it('B2 a terminal-event write that fails once is retried and the run still completes', async () => {
    harness.faults.terminalEvents = 'throw-once'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status, thrown } = await runCatching({ chatTurnId: TURN_ID })

    expect(thrown).toBeNull()
    expect(status).toBe('completed')
    // Exactly two attempts: the first failure and the retry. A third would mean the outer
    // handler had re-entered terminalization on top of a committed business outcome.
    expect(harness.log.filter((entry) => entry.startsWith('terminalEvents:'))).toEqual([
      'terminalEvents:run.completed',
      'terminalEvents:run.completed',
    ])
  }, 120000)

  it('B3 a terminal-event write that never succeeds raises, and does not rewrite the committed outcome', async () => {
    harness.faults.terminalEvents = 'throw'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status, thrown } = await runCatching({ chatTurnId: TURN_ID })

    expect(status).toBeNull()
    expect((thrown as Error).name).toBe('CommittedTerminalRuntimeEventPersistenceError')
    expect(harness.log.filter((entry) => entry.startsWith('terminalEvents:'))).toHaveLength(2)
    // The run was already closed as completed before the event write failed. The outer handler
    // must not convert it to `failed` -- that would lie about the committed run/session state.
    expect(harness.log).not.toContain('runTerminalState:failed')
    expect(harness.log).not.toContain('sessionState:failed')
    expect(harness.log).toContain('replyUsage:finishedAt=set')
  }, 120000)
})

/* ------------------------------------------------------------------------------------------- *
 * Group C -- fault injection, one stage at a time.
 * ------------------------------------------------------------------------------------------- */

describe('C. fault injection across the finalization stages', () => {
  it('C1 persist throws: the run fails and the written-ahead step is never settled', async () => {
    harness.faults.executeTool = 'throw'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status, thrown } = await runCatching({ chatTurnId: TURN_ID })

    expect(thrown).toBeNull()
    expect(status).toBe('failed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'runTerminalState:failed',
      'sessionState:failed',
      'finalizeChatRun:worker_failed',
      'terminalEvents:run.failed',
    ])
    // Characterized, not endorsed: the write-ahead step row stays `running`. Crash recovery
    // (`stepRecovery.ts`) owns that signature; nothing in the reply path settles it.
    expect(harness.log.filter((entry) => entry.startsWith('settleStep:'))).toEqual([])
    expect(harness.log.filter((entry) => entry.startsWith('replyUsage:'))).toEqual([])
  }, 120000)

  it('C2 persist returns a typed error on the tool-call path: the turn is failed, the run is not closed as a success', async () => {
    harness.faults.executeTool = 'error-result'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('failed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:error',
      'finalizeFailure:chat_reply_persistence_failed',
      'dispatchNext',
      'terminalEvents:run.failed',
    ])
    expect(harness.log.filter((entry) => entry.startsWith('replyUsage:'))).toEqual([])
  }, 120000)

  it('C2a one settled pre-dispatch schema error allows one model correction in the same run', async () => {
    harness.preDispatchToolResultByCallId['reply-invalid'] = preDispatchChatReplySchemaError
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'reply-invalid', name: 'chat_message_create', arguments: {} }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [chatReplyTurn('reply-corrected', 'the corrected answer')],
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(harness.chatCompletionWithTools.mock.calls[1]?.[0].messages)).toContain(
      'The previous tool call returned SCHEMA_VALIDATION_FAILED'
    )
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:error',
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'replyUsage:finishedAt=set',
      'dispatchNext',
      'terminalEvents:run.completed',
    ])
    expect(harness.deliveredChatContent).toEqual(['the corrected answer'])
  }, 120000)

  it('C2b a second identical schema rejection is terminal and does not start another model turn', async () => {
    harness.preDispatchToolResultByCallId['reply-invalid-1'] = preDispatchChatReplySchemaError
    harness.preDispatchToolResultByCallId['reply-invalid-2'] = preDispatchChatReplySchemaError
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'reply-invalid-1', name: 'chat_message_create', arguments: {} }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'reply-invalid-2', name: 'chat_message_create', arguments: {} }],
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [chatReplyTurn('reply-too-late', 'must not be requested')],
        usage: { prompt_tokens: 11, completion_tokens: 5 },
      })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('failed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.log.filter((entry) => entry === 'beginStep:chat_message_create')).toHaveLength(2)
    // A rejected reply that stored nothing is reported with its real cause, never as a
    // persistence failure.
    expect(harness.log).toContain('finalizeFailure:schema_validation_failed')
    expect(harness.log).not.toContain('finalizeFailure:chat_reply_persistence_failed')
    expect(harness.deliveredChatContent).toEqual([])
  }, 120000)

  it('C2c a batch settles every call and exposes its full results before one schema correction turn', async () => {
    harness.preDispatchToolResultByCallId['batch-reply-invalid'] = preDispatchChatReplySchemaError
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'batch-reply-invalid', name: 'chat_message_create', arguments: {} },
          searchTurn('batch-tail-search'),
        ],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [chatReplyTurn('batch-reply-corrected', 'the corrected batch answer')],
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    const correctionMessages = harness.chatCompletionWithTools.mock.calls[1]?.[0]
      .messages as Array<{ content?: string }>
    const batchResultMessage = correctionMessages
      .map((message) => {
        try {
          return JSON.parse(message.content ?? '')
        } catch {
          return null
        }
      })
      .find((message) => message?.type === 'tool_results')
    expect(batchResultMessage?.tool_results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool_use_id: 'batch-reply-invalid',
          result: preDispatchChatReplySchemaError,
          status: 'error',
        }),
        expect.objectContaining({
          tool_use_id: 'batch-tail-search',
          result: JSON.stringify({ ok: true }),
          status: 'success',
        }),
      ])
    )
    expect(at('settleStep:crm_contact_search_text:success')).toBeLessThan(
      harness.log.lastIndexOf('beginStep:chat_message_create')
    )
    expect(
      harness.log.filter((entry) => entry === 'executeTool:crm_contact_search_text')
    ).toHaveLength(1)
    expect(harness.deliveredChatContent).toEqual(['the corrected batch answer'])
  }, 120000)

  it('C3 settle throws: the reply is already visible to the user but the run is recorded failed', async () => {
    harness.faults.settleStep = 'throw'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status, thrown } = await runCatching({ chatTurnId: TURN_ID })

    expect(thrown).toBeNull()
    expect(status).toBe('failed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'runTerminalState:failed',
      'sessionState:failed',
      'finalizeChatRun:worker_failed',
      'terminalEvents:run.failed',
    ])
    // The reply row was written before the settle raised. Characterized, not endorsed: the user
    // sees an answer for a run the runtime reports as failed.
    expect(harness.log).toContain('executeTool:chat_message_create')
    expect(harness.log.filter((entry) => entry.startsWith('replyUsage:'))).toEqual([])
  }, 120000)

  it('C4 the run close itself throws: the failure handler closes the run and no next turn is dispatched', async () => {
    harness.faults.replyUsage = 'throw'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    const { status, thrown } = await runCatching({ chatTurnId: TURN_ID })

    expect(thrown).toBeNull()
    expect(status).toBe('failed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'replyUsage:finishedAt=set',
      'runTerminalState:failed',
      'sessionState:failed',
      'finalizeChatRun:worker_failed',
      'terminalEvents:run.failed',
    ])
    // Characterized, not endorsed: `dispatchNext` runs *after* `updateReplyUsage` inside
    // `completeChatRunAfterVisibleReply`, so a queued follow-up turn is not dispatched from here.
    // `AiEmployeeChatRunRecoveryService.finalizeChatRun` is what releases the thread instead.
    expect(harness.log).not.toContain('dispatchNext')
  }, 120000)

  it('C5 the run is taken away mid-flight by a background handoff: yielded, not failed, not replied', async () => {
    harness.faults.backgroundHandoff = true
    replyThenSilence('', [searchTurn('call-1')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('yielded')
    expect(harness.log).toEqual([
      'beginStep:crm_contact_search_text',
      'executeTool:crm_contact_search_text',
      'settleStep:crm_contact_search_text:success',
      'markBackgroundDependency',
      'runTerminalState:background_tool_handoff',
      'sessionState:yielding',
      // Plan item 7.4: was `terminalEvents:run.completed`, byte-identical to B1's log line for a
      // run that genuinely finished. The whole outcome now reads off the event type.
      'terminalEvents:run.yielded',
    ])
    // `chat_background_handoff` is a designed mechanism, not a fault: the turn is handed to a
    // background dependency, so no visible reply is persisted and the turn is not failed.
    expect(harness.log.filter((entry) => entry.startsWith('finalizeFailure:'))).toEqual([])
    expect(
      harness.log.filter((entry) => entry.startsWith('executeTool:chat_message_create'))
    ).toEqual([])
  }, 120000)
})

/* ------------------------------------------------------------------------------------------- *
 * Group D -- the divergence between the two reply entries (TD-082), now pinned as fixed.
 * ------------------------------------------------------------------------------------------- */

describe('D. direct-text vs tool-call reply-persistence failure (TD-082, fixed)', () => {
  it('D1 direct-text path, reply persistence fails, nothing left to answer: the run FAILS like C2', async () => {
    harness.faults.executeTool = 'error-result'
    replyThenSilence('Here is the answer in plain text.', [])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    // C2 is the byte-identical failure on the tool-call entry. Before TD-082 this case measured
    // `completed` with `runTerminalState:end_turn` + `sessionState:completed` and no
    // `finalizeFailure:` at all -- a run that reports success while the user has no answer.
    expect(status).toBe('failed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:error',
      'finalizeFailure:chat_reply_persistence_failed',
      'dispatchNext',
      'terminalEvents:run.failed',
    ])
    // Stated separately from the array equality so a regression fails on the *reason*: the run
    // must never be closed as a successful reply (`updateReplyUsage` sets `finished_at`) when
    // nothing was persisted for the user to see.
    expect(harness.log.filter((entry) => entry.startsWith('replyUsage:'))).toEqual([])
    expect(harness.log).not.toContain('sessionState:completed')
    expect(harness.log).not.toContain('terminalEvents:run.completed')
  }, 120000)

  it('D2 direct-text path, reply persistence fails with a pending user message: ONE attempt, not thirty', async () => {
    harness.faults.executeTool = 'error-result'
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools.mockResolvedValue({
      content: 'Here is the answer in plain text.',
      toolCalls: [],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('failed')
    // Measured before TD-082 on the same fixture: 30 `executeTool:chat_message_create` attempts
    // and 30 `settleStep:chat_message_create:error` settles in one wakeup, ending
    // `escalated`/`max_iterations`. A write failing for a structural reason is not made to
    // succeed by repetition, and the model is not shown a private retry it cannot influence.
    expect(harness.log.filter((entry) => entry === 'executeTool:chat_message_create')).toHaveLength(
      1
    )
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:error',
      'finalizeFailure:chat_reply_persistence_failed',
      'dispatchNext',
      'terminalEvents:run.failed',
    ])
    expect(harness.log).not.toContain('runTerminalState:max_iterations')
    expect(harness.log).not.toContain('finalizeFailure:max_iterations')
  }, 180000)

  it('D3 CONTROL: with a pending user message and a working persist, one attempt is enough', async () => {
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools.mockResolvedValue({
      content: 'Here is the answer in plain text.',
      toolCalls: [],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.log).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:success',
      'replyUsage:finishedAt=set',
      'dispatchNext',
      'terminalEvents:run.completed',
    ])
  }, 120000)

  it('D4 CONTROL: a silent model turn with a pending user message escalates through the turn lifecycle', async () => {
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools.mockResolvedValue({
      content: '',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('escalated')
    expect(harness.log).toEqual([
      'runTerminalState:escalated',
      'sessionState:escalated',
      'finalizeFailure:silent_stop_guard',
      'dispatchNext',
      'terminalEvents:run.failed',
    ])
  }, 120000)

  it('D8 no pending user message and no persisted reply is not completed', async () => {
    harness.pendingUserMessageIds = []
    harness.chatCompletionWithTools.mockResolvedValue({
      content: '',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('escalated')
    expect(harness.log).toContain('finalizeFailure:silent_stop_guard')
    expect(harness.log).not.toContain('sessionState:completed')
    expect(harness.log).not.toContain('terminalEvents:run.completed')
  }, 120000)

  it('D5 the two reply entries produce the identical finalization sequence for the identical failure', async () => {
    // The contract TD-082 restores, stated directly rather than as two arrays that happen to
    // match: one failure shape, one outcome, regardless of which entry the model took. A future
    // change that fixes only one entry turns this red even if both entry-local arrays are updated.
    harness.faults.executeTool = 'error-result'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])
    const toolCallRun = await runToCompletion({ chatTurnId: TURN_ID })
    const toolCallLog = [...harness.log]

    harness.reset()
    harness.chatCompletionWithTools.mockReset()
    harness.faults.executeTool = 'error-result'
    replyThenSilence('Here is the answer in plain text.', [])
    const directTextRun = await runToCompletion({ chatTurnId: TURN_ID })
    const directTextLog = [...harness.log]

    expect(directTextRun.status).toBe(toolCallRun.status)
    expect(directTextLog).toEqual(toolCallLog)
    // Pin the shared value too, so the equality cannot be satisfied by both entries regressing.
    expect(directTextRun.status).toBe('failed')
    expect(directTextLog).toContain('finalizeFailure:chat_reply_persistence_failed')
  }, 180000)

  it('D6 CONTROL: a turn that writes nothing is not reported as a persistence failure', async () => {
    // REPOINTED 2026-08-20. This case used to drive the discriminator with the source-claim
    // content policy: an email claim with no email detail tool run was refused, so nothing was
    // ever written and the run had to NOT report `chat_reply_persistence_failed`. That policy is
    // gone -- the same fixture is now delivered, and is pinned that way as F2.
    //
    // The contract it guarded is unchanged and still needs a live driver: only the `failed`
    // outcome may fail the run, and a turn where nothing was written and nothing was lost must
    // not borrow the persistence-failure reason. A silent model turn is that turn.
    //
    // Recorded while repointing, deliberately not fixed here: on a chat source
    // `persistDirectChatTextReply` can no longer return `refused` at all. Every successful
    // `chat_message_create` returns from the loop, so `state.chatMessagesCreated > 0` is
    // unreachable on this entry, and the other two refusal reasons are a non-chat source and empty
    // content, which the caller already guards. The `refused` arm survives in code and is still
    // reachable from a non-chat source; on chat it is now dead.
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools.mockResolvedValue({
      content: '',
      toolCalls: [],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('escalated')
    // Nothing was written, so there is no write-ahead row and no delivery.
    expect(harness.log.filter((entry) => entry.startsWith('beginStep:'))).toEqual([])
    expect(harness.log.filter((entry) => entry.startsWith('executeTool:'))).toEqual([])
    expect(harness.log).toEqual([
      'runTerminalState:escalated',
      'sessionState:escalated',
      'finalizeFailure:silent_stop_guard',
      'dispatchNext',
      'terminalEvents:run.failed',
    ])
    expect(harness.log).not.toContain('finalizeFailure:chat_reply_persistence_failed')
  }, 180000)

  it('D7 legacy run with no chat turn: both entries fail the run, and NEITHER writes a terminal run/session row', async () => {
    // Characterized, NOT endorsed, and deliberately left as-is by the TD-082 fix. Without a
    // canonical chat turn `finalizeCurrentChatTurnFailure` is a no-op, so `resultStatus('failed')`
    // emits `run.failed` over run and session rows that were never closed. That gap predates
    // TD-082 and belongs to the tool-call entry just as much; making the direct-text entry behave
    // like the tool-call entry is the fix, inventing a third behaviour here is not.
    harness.faults.executeTool = 'error-result'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])
    const toolCallRun = await runToCompletion()
    const toolCallLog = [...harness.log]

    harness.reset()
    harness.chatCompletionWithTools.mockReset()
    harness.faults.executeTool = 'error-result'
    replyThenSilence('Here is the answer in plain text.', [])
    const directTextRun = await runToCompletion()
    const directTextLog = [...harness.log]

    expect(directTextRun.status).toBe(toolCallRun.status)
    expect(directTextLog).toEqual(toolCallLog)
    expect(directTextRun.status).toBe('failed')
    expect(directTextLog).toEqual([
      'beginStep:chat_message_create',
      'executeTool:chat_message_create',
      'settleStep:chat_message_create:error',
      'threadState:n/a',
      'terminalEvents:run.failed',
    ])
    expect(directTextLog.filter((entry) => entry.startsWith('runTerminalState:'))).toEqual([])
    expect(directTextLog.filter((entry) => entry.startsWith('sessionState:'))).toEqual([])
  }, 180000)
})

/* ------------------------------------------------------------------------------------------- *
 * Group E -- the yield/complete discriminator (plan item 7.4).
 * ------------------------------------------------------------------------------------------- */

/** Runs one turn and returns the run-level terminal draft it committed. */
async function terminalRunDraft(background: boolean): Promise<any> {
  harness.reset()
  harness.chatCompletionWithTools.mockReset()
  harness.faults.backgroundHandoff = background
  replyThenSilence('', [background ? searchTurn('call-1') : chatReplyTurn('call-1', 'the answer')])
  await runToCompletion({ chatTurnId: TURN_ID })
  const runDrafts = harness.terminalDrafts.filter((draft) => draft.type.startsWith('run.'))
  expect(runDrafts).toHaveLength(1)
  return runDrafts[0]
}

describe('E. a yielded run is distinguishable from a completed one at the top level', () => {
  it('E1 REPRODUCTION: the two runs do not share a terminal event type', async () => {
    const completed = await terminalRunDraft(false)
    const yielded = await terminalRunDraft(true)

    // Before the fix both of these are `run.completed`, so every query that groups by event type
    // -- and every reader who does not know to open `payload_json` -- counts a run that handed
    // its turn to the background as a run that finished answering the user.
    expect(yielded.type).not.toBe(completed.type)
  }, 240000)

  it('E2 the yielded run names itself at the top level, and the completed run is unchanged', async () => {
    const completed = await terminalRunDraft(false)
    const yielded = await terminalRunDraft(true)

    expect(yielded.type).toBe('run.yielded')
    expect(completed.type).toBe('run.completed')
  }, 240000)

  it('E3 the new type is a declared, emittable member of the closed union', async () => {
    const { isRuntimeEventType, isEmittableRuntimeEventType, isReservedRuntimeEventType } =
      await import('./runtimeEvents')

    // An emitter that produced a type the union does not declare would be refused at runtime by
    // `emitAnyRuntimeEvent` -- which this suite fakes out, so the suite alone would not notice.
    expect(isRuntimeEventType('run.yielded')).toBe(true)
    expect(isEmittableRuntimeEventType('run.yielded')).toBe(true)
    expect(isReservedRuntimeEventType('run.yielded')).toBe(false)
  })

  it('E4 the nested state field is preserved, so cross-era queries still work', async () => {
    const yielded = await terminalRunDraft(true)

    // Every historical `run.completed` row carries `state`, and it is the only durable field that
    // classifies them (measured: 184/184 rows, no era without it). Keeping it means a query that
    // spans rows written before and after this change can still use one predicate.
    expect(yielded.payload_json.state).toBe('yielded')
    // Held deliberately: see the comment on the yielded branch in `run/terminalEvents.ts`.
    expect(yielded.payload_json.status_key).toBe('completed')
  }, 240000)

  it('E5 CONTROL: a failing run is untouched by the yield split', async () => {
    harness.reset()
    harness.chatCompletionWithTools.mockReset()
    harness.faults.executeTool = 'throw'
    replyThenSilence('', [chatReplyTurn('call-1', 'the answer')])

    await runCatching({ chatTurnId: TURN_ID })

    const runDrafts = harness.terminalDrafts.filter((draft) => draft.type.startsWith('run.'))
    expect(runDrafts.map((draft) => draft.type)).toEqual(['run.failed'])
  }, 240000)
})

/* ------------------------------------------------------------------------------------------- *
 * Group F -- the model's reply reaches the user (invariant I3/CHAT-009).
 * ------------------------------------------------------------------------------------------- */

/**
 * `executeTool('chat_message_create')` is the sole delivery point. Whatever `content` reaches it is
 * what the user receives; a turn that never reaches it delivered nothing at all. Every case here
 * asserts on `harness.deliveredChatContent` first and never on a run status alone, because a run
 * can end `completed`, `escalated` or `failed` for reasons that say nothing about whether an answer
 * arrived -- which is exactly how the removed policies stayed invisible for four months.
 *
 * ## What this group replaces
 *
 * Two policy-level test files were deleted with the policy they tested: `sourceClaimPolicy.test.ts`
 * and `directChatReplyGate.characterization.test.ts` (which carried the owner's DS-15 nine-shape
 * regression pack). They asserted on detector return values and on `loop.ts` source substrings.
 *
 * `progressOnlyPolicy.characterization.test.ts` is deliberately NOT deleted here, and the original
 * draft's claim that it was is corrected rather than copied. The progress-only policy it covers was
 * already removed on `dev` before this branch existed - what survives there is a stubbed seam - so
 * that file is outside the scope of removing the source-claim policy, and it still asserts a true
 * property: `loop.ts` carries no progress/deflection content gate.
 * Both techniques failed here: one of them asserted
 * `not.toContain('if (progressOnlyPolicyError) return null')` and passed only because the
 * statement had been reformatted across three lines while still executing.
 *
 * A fourth file, `externalReferenceGuardAbsence.test.ts`, was NOT deleted. It is a ratchet against
 * re-adding a deterministic text guard -- the same invariant this group enforces -- so it was
 * repointed to the delivery seam and kept under its own name, where the next author will find it.
 * Its fixture is deliberately not duplicated here.
 *
 * The shapes those files covered are re-expressed below as delivery assertions through the real
 * `executeCanonicalAgentLoop`. A re-introduced content gate anywhere on either reply entry --
 * under any name, wrapper or error shape -- turns this group red.
 *
 * ## The language pairs
 *
 * F2/F3 and F4/F5 are the same content twice, in two languages. Both pattern banks that were
 * removed were German and English only, so before the removal each pair measured *differently*:
 * the matching one was destroyed, its twin delivered. The pairs stay as controls -- they are what
 * makes "no content gate" checkable rather than asserted.
 */

/** The exact reply the deleted source-claim patterns matched. English only, by construction. */
const ENGLISH_SOURCE_CLAIM = 'The email says the 2025 tax closing is complete.'
/** Same claim, same missing evidence, German. No removed pattern matched it. */
const GERMAN_SOURCE_CLAIM = 'Die E-Mail sagt, der Jahresabschluss 2025 ist abgeschlossen.'
/** The exact reply the deleted progress-only patterns matched. German. */
const GERMAN_PROGRESS_ONLY = 'Einen Moment bitte, ich schaue mir das jetzt an.'
/** Same sentence, French. No removed pattern matched it. */
const FRENCH_PROGRESS_ONLY = "Un instant, s'il vous plait, je regarde cela maintenant."
/**
 * A deflection of the shape the progress-only policy was kept for: the one genuine instance in the
 * 634-reply sample read like this. Still a poor answer, and still the model's to make.
 */
const ENGLISH_DEFLECTION = 'As I said above, the research is already done.'

describe('F. the model reply reaches the user (I3/CHAT-009)', () => {
  /** Drives one turn of plain model text and returns the run status. */
  async function directTextTurn(content: string) {
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools.mockResolvedValue({
      content,
      toolCalls: [],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    })
    return (await runToCompletion({ chatTurnId: TURN_ID })).status
  }

  /** Drives a research tool call, then plain model text, and returns the run status. */
  async function researchThenDirectTextTurn(content: string) {
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [researchTurn('call-1')],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({
        content,
        toolCalls: [],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      })
    return (await runToCompletion({ chatTurnId: TURN_ID })).status
  }

  it('F1 a plain-text greeting with no tool call at all is delivered', async () => {
    // DS-15 shape 1. The regression pin for the gate that used to reject any plain-text reply
    // while `state.successfulToolCallsExecuted <= 0`, and then blamed "you didn't call a tool".
    const greeting = 'Hallo! Ich bin SARA. Womit kann ich helfen?'

    const status = await directTextTurn(greeting)

    expect(harness.deliveredChatContent).toEqual([greeting])
    expect(status).toBe('completed')
  }, 180000)

  it('F2 an unbacked exact-source claim is delivered verbatim', async () => {
    // DS-15 shape 6, and the fixture group D6 used to pin as *suppressed*. Measured on
    // origin/dev@e6f1fe6a0 before the removal: nothing delivered, run `escalated`, terminal event
    // `run.failed`, thread closed by `silent_stop_guard` -- the user saw an empty turn.
    const status = await directTextTurn(ENGLISH_SOURCE_CLAIM)

    expect(harness.deliveredChatContent).toEqual([ENGLISH_SOURCE_CLAIM])
    expect(status).toBe('completed')
    expect(harness.log).not.toContain('finalizeFailure:silent_stop_guard')
  }, 180000)

  it('F3 CONTROL: the identical claim in German is delivered identically', async () => {
    const status = await directTextTurn(GERMAN_SOURCE_CLAIM)

    expect(harness.deliveredChatContent).toEqual([GERMAN_SOURCE_CLAIM])
    expect(status).toBe('completed')
  }, 180000)

  it('F4 a progress-only phrase after a research tool ran is delivered verbatim', async () => {
    // DS-15 shape 8/9 family. Measured before the removal: research tool ran, then nothing
    // delivered and the run ended `escalated`.
    const status = await researchThenDirectTextTurn(GERMAN_PROGRESS_ONLY)

    expect(harness.log).toContain('executeTool:web_search')
    expect(harness.deliveredChatContent).toEqual([GERMAN_PROGRESS_ONLY])
    expect(status).toBe('completed')
  }, 180000)

  it('F5 CONTROL: the identical sentence in French is delivered identically', async () => {
    const status = await researchThenDirectTextTurn(FRENCH_PROGRESS_ONLY)

    expect(harness.log).toContain('executeTool:web_search')
    expect(harness.deliveredChatContent).toEqual([FRENCH_PROGRESS_ONLY])
    expect(status).toBe('completed')
  }, 180000)

  it('F6 a deflecting reply after research is delivered, not destroyed', async () => {
    // DS-15 shape 9: the one shape the removed policy caught for a defensible reason. The reply is
    // still poor, and it is still the model's to make. A weak answer the user can read and push
    // back on beats an empty turn -- that trade is the owner ruling, not this test's opinion.
    const status = await researchThenDirectTextTurn(ENGLISH_DEFLECTION)

    expect(harness.deliveredChatContent).toEqual([ENGLISH_DEFLECTION])
    expect(status).toBe('completed')
  }, 180000)

  it('F7 a plain-text reply in a fourth language is delivered', async () => {
    // DS-15 shape 4. The removed pattern banks were DE+EN, so a language they never covered was
    // always delivered. That must stay true for the reason it is now true -- no content gate at
    // all -- rather than because no pattern happens to match this sentence.
    const italianReply = 'La capitale della Germania e Berlino.'

    const status = await directTextTurn(italianReply)

    expect(harness.deliveredChatContent).toEqual([italianReply])
    expect(status).toBe('completed')
  }, 180000)

  it('F8 the same reply sent as an explicit chat_message_create tool call is dispatched', async () => {
    // DS-15 shape 7, the second and third suppression sites (batch and sequential tool-call
    // paths). Measured before the removal: `appendStep:chat_message_create:error` -- the verdict
    // written back as a typed tool error with the tool never dispatched -- then `escalated`.
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [chatReplyTurn('call-1', ENGLISH_SOURCE_CLAIM)],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(harness.deliveredChatContent).toEqual([ENGLISH_SOURCE_CLAIM])
    expect(status).toBe('completed')
    // A pre-dispatch refusal is recorded post-hoc as an error step instead of running the tool.
    expect(harness.log.filter((entry) => entry.startsWith('appendStep:'))).toEqual([])
  }, 180000)

  it('F9 the same reply in a batch alongside another tool is dispatched', async () => {
    // The batch entry is a second, independently maintained copy of the dispatch logic ~700 lines
    // from the sequential one. Fixing only one of them is the failure mode this case exists for.
    harness.pendingUserMessageIds = [PENDING_USER_MESSAGE_ID]
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [searchTurn('call-1'), chatReplyTurn('call-2', ENGLISH_SOURCE_CLAIM)],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValue({ content: '', toolCalls: [], usage: null })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(harness.deliveredChatContent).toEqual([ENGLISH_SOURCE_CLAIM])
    expect(status).toBe('completed')
    expect(harness.log.filter((entry) => entry.startsWith('appendStep:'))).toEqual([])
  }, 180000)

  it('F10 CONTROL: a reply the model never wrote is not invented', async () => {
    // Separates "delivered" from "the harness logs something on every turn". Without this, F1-F9
    // would still pass against a fake adapter that echoed each iteration.
    const status = await directTextTurn('')

    expect(harness.deliveredChatContent).toEqual([])
    expect(status).toBe('escalated')
  }, 180000)

  it('F11 CONTROL: a delivery that genuinely fails still fails the run', async () => {
    // What was removed is a refusal, not a failure path. The write is still ATTEMPTED with the
    // model's text -- that is the removal working -- and when `chat_message_create` returns a typed
    // error the run must still fail rather than close `completed` over an empty thread. The
    // refused/failed split (TD-082, groups C2/D1/D2/D5) is untouched by this change.
    harness.faults.executeTool = 'error-result'

    const status = await directTextTurn(ENGLISH_SOURCE_CLAIM)

    expect(harness.deliveredChatContent).toEqual([ENGLISH_SOURCE_CLAIM])
    expect(status).toBe('failed')
    expect(harness.log).toContain('finalizeFailure:chat_reply_persistence_failed')
    expect(harness.log.filter((entry) => entry.startsWith('replyUsage:'))).toEqual([])
  }, 180000)
})

describe('G. provider tool-turn transcript ordering', () => {
  const retryableToolError = JSON.stringify({
    error_code: 'SCHEMA_VALIDATION_FAILED',
    message: 'The query field is required.',
    runtime_retryable: false,
    planner_retryable: true,
  })

  function structuredType(message: { content?: string }): string | null {
    const content = message.content ?? ''
    const marker = 'Result payload:'
    const candidate = content.includes(marker)
      ? content.slice(content.indexOf(marker) + marker.length).trim()
      : content
    try {
      const parsed = JSON.parse(candidate)
      return typeof parsed?.type === 'string' ? parsed.type : null
    } catch {
      return null
    }
  }

  it('G1 appends one single-call assistant carrier, its result, then ordered diagnostics', async () => {
    harness.toolResultByName.crm_contact_search_text = retryableToolError
    harness.emitRuntimeDiagnosticAfterToolFailure = true
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '  I will search once.  ',
        toolCalls: [searchTurn('call-single')],
        protocolState: {
          provider: 'deepseek',
          protocol: 'deepseek_chat_completions',
          deepseek_reasoning_content: 'opaque',
        },
        conversionWarnings: ['legacy warning one'],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: 'Final answer.',
        toolCalls: [],
        conversionWarnings: [],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })

    await runToCompletion({ chatTurnId: TURN_ID })

    const replay = harness.chatCompletionWithTools.mock.calls[1]?.[0].messages as Array<{
      role: string
      content: string
    }>
    const carrierIndex = replay.findIndex((message) => structuredType(message) === 'tool_call')
    expect(carrierIndex).toBeGreaterThanOrEqual(0)
    expect(
      replay.slice(carrierIndex, carrierIndex + 5).map((message) => structuredType(message))
    ).toEqual(['tool_call', 'tool_results', null, null, null])
    const carrier = JSON.parse(replay[carrierIndex].content)
    expect(carrier.assistant_content).toBe('  I will search once.  ')
    expect(
      replay.slice(carrierIndex + 2, carrierIndex + 5).map((message) => message.content)
    ).toEqual([
      '[SYSTEM DIAGNOSTIC]: Transcript conversion warning 1/1: legacy warning one',
      '[SYSTEM DIAGNOSTIC]: aggregate runtime diagnostic',
      expect.stringContaining(
        '[SYSTEM DIAGNOSTIC]: The previous tool call returned SCHEMA_VALIDATION_FAILED'
      ),
    ])
  }, 180000)

  it('G2 appends one batch carrier and complete result block before per-call then aggregate diagnostics', async () => {
    harness.toolResultByName.crm_contact_search_text = retryableToolError
    harness.emitRuntimeDiagnosticAfterToolFailure = true
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: 'I will search twice.',
        toolCalls: [searchTurn('call-1'), searchTurn('call-2')],
        conversionWarnings: ['legacy batch warning'],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: 'Final answer.',
        toolCalls: [],
        conversionWarnings: [],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })

    await runToCompletion({ chatTurnId: TURN_ID })

    const replay = harness.chatCompletionWithTools.mock.calls[1]?.[0].messages as Array<{
      role: string
      content: string
    }>
    const carrierIndex = replay.findIndex((message) => structuredType(message) === 'tool_calls')
    expect(carrierIndex).toBeGreaterThanOrEqual(0)
    expect(structuredType(replay[carrierIndex + 1])).toBe('tool_results')
    const results = JSON.parse(replay[carrierIndex + 1].content)
    expect(
      results.tool_results.map((result: { tool_use_id: string }) => result.tool_use_id)
    ).toEqual(['call-1', 'call-2'])
    const diagnostics = replay
      .slice(carrierIndex + 2, carrierIndex + 6)
      .map((message) => message.content)
    expect(diagnostics[0]).toBe(
      '[SYSTEM DIAGNOSTIC]: Transcript conversion warning 1/1: legacy batch warning'
    )
    expect(diagnostics[1]).toContain('SCHEMA_VALIDATION_FAILED')
    expect(diagnostics[2]).toContain('SCHEMA_VALIDATION_FAILED')
    expect(diagnostics[3]).toBe('[SYSTEM DIAGNOSTIC]: aggregate runtime diagnostic')
  }, 180000)
})

describe('H. unified execute-one refusal and uncertain-dispatch journal semantics', () => {
  function refusedCallsThenFinalAnswer(toolCalls: unknown[]) {
    harness.blockedToolNames.add('crm_contact_search_text')
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls,
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: 'Final answer after the refused read.',
        toolCalls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
  }

  function refusedSearchSteps() {
    return harness.appendedSteps.filter(
      (step) => step.toolKey === 'crm_contact_search_text' && step.resultStatus === 'error'
    )
  }

  function expectTypedPostHocRefusals(expectedCallIds: string[]) {
    const refused = refusedSearchSteps()
    expect(refused.map((step) => step.toolCallId)).toEqual(expectedCallIds)
    for (const step of refused) {
      expect(JSON.parse(step.resultJson.tool_result)).toMatchObject({
        error_code: 'EXECUTION_ERROR',
        runtime_retryable: false,
        planner_retryable: true,
      })
    }
    expect(harness.log).not.toContain('beginStep:crm_contact_search_text')
    expect(harness.log).not.toContain('executeTool:crm_contact_search_text')
  }

  it('H1 single pre-dispatch refusal is a typed post-hoc settled error with no running step', async () => {
    refusedCallsThenFinalAnswer([searchTurn('call-single-refused')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expectTypedPostHocRefusals(['call-single-refused'])
    expect(harness.log).toContain('appendStep:crm_contact_search_text:error')
  }, 180000)

  it('H2 batch pre-dispatch refusals use the identical typed post-hoc settlement contract', async () => {
    refusedCallsThenFinalAnswer([
      searchTurn('call-batch-refused-1'),
      searchTurn('call-batch-refused-2'),
    ])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expectTypedPostHocRefusals(['call-batch-refused-1', 'call-batch-refused-2'])
    expect(
      harness.log.filter((entry) => entry === 'appendStep:crm_contact_search_text:error')
    ).toHaveLength(2)
  }, 180000)

  it('H3 a thrown batch dispatch keeps its write-ahead row running for recovery', async () => {
    harness.faults.executeTool = 'throw'
    replyThenSilence('', [searchTurn('call-read'), chatReplyTurn('call-uncertain', 'answer')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('failed')
    expect(harness.log).toContain('beginStep:chat_message_create')
    expect(harness.log).toContain('executeTool:chat_message_create')
    expect(harness.log).not.toContain('settleStep:chat_message_create:error')
    // The batch reports the thrown outcome separately, but it must not settle the original running
    // row: that row is the durable unknown-effect signature consumed by step recovery.
    expect(harness.log).toContain('appendStep:chat_message_create:error')
  }, 180000)
})

describe('I. ordered batch read groups and dispatch barriers', () => {
  const workspaceGroup = (id: string, count: number) => ({ id, name: 'workspace_read', arguments: {
    reads: Array.from({ length: count }, (_, index) => ({ domain: 'knowledge', read_mode: index % 2 ? 'search' : 'object',
      object_type: 'contact', name: `model selected ${index}`, answer_contract: 'explain' })),
  } })

  it('I12 one native workspace array uses four shared slots, waits for its fifth leaf and replays one parent identity', async () => {
    for (let index = 0; index < 4; index++) harness.deferredToolCallIds.add(`outer/read/${index}`)
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [workspaceGroup('outer', 5)], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      .mockResolvedValueOnce({ content: 'Final answer.', toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    const running = runToCompletion({ chatTurnId: TURN_ID })
    await waitForToolCallStart('outer/read/3')
    expect(harness.startedToolCallIds).toEqual(['outer/read/0', 'outer/read/1', 'outer/read/2', 'outer/read/3'])
    releaseDeferredToolCall('outer/read/0'); await waitForToolCallCompletion('outer/read/0')
    expect(harness.startedToolCallIds).not.toContain('outer/read/4')
    for (let index = 1; index < 4; index++) releaseDeferredToolCall(`outer/read/${index}`)
    expect((await running).status).toBe('completed')
    expect(harness.startedToolCallIds.slice(0, 5)).toEqual(['outer/read/0', 'outer/read/1', 'outer/read/2', 'outer/read/3', 'outer/read/4'])
    const messages = harness.chatCompletionWithTools.mock.calls[1][0].messages as Array<{ role: string; content: string }>
    const carriers = messages.filter(message => message.content.startsWith('{')).map(message => JSON.parse(message.content))
    const calls = carriers.find(message => message.type === 'tool_calls')
    const results = carriers.find(message => message.type === 'tool_results')
    expect(calls.tool_calls.map((call: any) => call.tool_use_id)).toEqual(['outer'])
    expect(calls.tool_calls[0].payload.reads).toHaveLength(5)
    expect(results.tool_results.map((result: any) => result.tool_use_id)).toEqual(['outer'])
    expect(JSON.parse(results.tool_results[0].result).reads.map((entry: any) => entry.index)).toEqual([0, 1, 2, 3, 4])
  }, 180000)

  it('I13 multiple native arrays share the same four slots and retain a following mutation barrier', async () => {
    for (const id of ['a/read/0', 'a/read/1', 'a/read/2', 'b/read/0']) harness.deferredToolCallIds.add(id)
    replyThenSilence('', [workspaceGroup('a', 3), workspaceGroup('b', 2), chatReplyTurn('reply-after-arrays', 'answer')])
    const running = runToCompletion({ chatTurnId: TURN_ID })
    await waitForToolCallStart('b/read/0')
    expect(harness.startedToolCallIds).toEqual(['a/read/0', 'a/read/1', 'a/read/2', 'b/read/0'])
    expect(harness.startedToolCallIds).not.toContain('b/read/1')
    expect(harness.startedToolCallIds).not.toContain('reply-after-arrays')
    for (const id of ['a/read/0', 'a/read/1', 'a/read/2', 'b/read/0']) releaseDeferredToolCall(id)
    expect((await running).status).toBe('completed')
    expect(harness.startedToolCallIds.slice(0, 6)).toEqual(['a/read/0', 'a/read/1', 'a/read/2', 'b/read/0', 'b/read/1', 'reply-after-arrays'])
  }, 180000)

  it('I14 a stopped array reports its undispatched leaf without executing it', async () => {
    harness.faults.backgroundHandoff = true
    replyThenSilence('', [workspaceGroup('stopped-array', 5)])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('yielded')
    expect(harness.startedToolCallIds).not.toContain('stopped-array/read/4')
  }, 180000)

  it('I1 waits for a delayed read before dispatching the following mutation', async () => {
    harness.deferredToolCallIds.add('call-read')
    replyThenSilence('', [
      searchTurn('call-read'),
      chatReplyTurn('call-write', 'answer after read'),
    ])

    const runPromise = runToCompletion({ chatTurnId: TURN_ID })
    await waitForToolCallStart('call-read')

    expect(harness.startedToolCallIds).not.toContain('call-write')
    expect(harness.schedulerEvents).not.toContain('begin:call-write:chat_message_create')

    releaseDeferredToolCall('call-read')
    const { status } = await runPromise

    expect(status).toBe('completed')
    expect(
      harness.schedulerEvents.indexOf('complete:call-read:crm_contact_search_text')
    ).toBeLessThan(harness.schedulerEvents.indexOf('begin:call-write:chat_message_create'))
    expect(harness.schedulerEvents.indexOf('settle:crm_contact_search_text')).toBeLessThan(
      harness.schedulerEvents.indexOf('begin:call-write:chat_message_create')
    )
  }, 180000)

  it('I2 refreshes context after a settled mutation before dependent work starts', async () => {
    replyThenSilence('', [
      searchTurn('call-read-before'),
      chatReplyTurn('call-write', 'answer'),
      searchTurn('call-read-after'),
    ])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.schedulerEvents.indexOf('settle:chat_message_create')).toBeLessThan(
      harness.schedulerEvents.indexOf('refreshContext')
    )
    expect(harness.schedulerEvents.indexOf('refreshContext')).toBeLessThan(
      harness.schedulerEvents.indexOf('begin:call-read-after:crm_contact_search_text')
    )
  }, 180000)

  it('I3 preserves model call ids and result order when concurrent reads finish out of order', async () => {
    harness.deferredToolCallIds.add('call-read-1')
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [searchTurn('call-read-1'), searchTurn('call-read-2')],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: 'Final answer.',
        toolCalls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })

    const runPromise = runToCompletion({ chatTurnId: TURN_ID })
    await waitForToolCallStart('call-read-2')
    await waitForToolCallCompletion('call-read-2')
    expect(harness.startedToolCallIds).toEqual(['call-read-1', 'call-read-2'])
    expect(harness.completedToolCallIds).not.toContain('call-read-1')

    releaseDeferredToolCall('call-read-1')
    const { status } = await runPromise

    expect(status).toBe('completed')
    expect(harness.completedToolCallIds.slice(0, 2)).toEqual(['call-read-2', 'call-read-1'])
    const replay = harness.chatCompletionWithTools.mock.calls[1]?.[0].messages as Array<{
      content: string
    }>
    const toolResults = replay
      .map((message) => {
        try {
          return JSON.parse(message.content)
        } catch {
          return null
        }
      })
      .find((message) => message?.type === 'tool_results')
    expect(
      toolResults.tool_results.map((result: { tool_use_id: string }) => result.tool_use_id)
    ).toEqual(['call-read-1', 'call-read-2'])
  }, 180000)

  it('I4 does not dispatch calls after a read yields a background stop action', async () => {
    harness.faults.backgroundHandoff = true
    replyThenSilence('', [
      searchTurn('call-background'),
      chatReplyTurn('call-after-stop', 'must not be dispatched'),
    ])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('yielded')
    expect(harness.startedToolCallIds).toEqual(['call-background'])
    expect(harness.schedulerEvents).not.toContain('begin:call-after-stop:chat_message_create')
    expect(harness.deliveredChatContent).toEqual([])
  }, 180000)

  it('I5 preserves an uncertain mutation for recovery and suppresses its undispatched tail', async () => {
    harness.faults.executeTool = 'throw'
    replyThenSilence('', [
      searchTurn('call-read'),
      chatReplyTurn('call-uncertain', 'answer'),
      searchTurn('call-undispatched'),
    ])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('failed')
    expect(harness.log).toContain('beginStep:chat_message_create')
    expect(harness.log).toContain('appendStep:chat_message_create:error')
    expect(harness.log).not.toContain('settleStep:chat_message_create:error')
    expect(harness.startedToolCallIds).not.toContain('call-undispatched')
  }, 180000)

  it('I6 admits four same-connector chat reads independently of worker count and delays the fifth', async () => {
    harness.deferredToolCallIds.add('call-read-1')
    harness.deferredToolCallIds.add('call-read-2')
    harness.deferredToolCallIds.add('call-read-3')
    harness.deferredToolCallIds.add('call-read-4')
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          searchTurn('call-read-1'),
          searchTurn('call-read-2'),
          searchTurn('call-read-3'),
          searchTurn('call-read-4'),
          searchTurn('call-read-5'),
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: 'Final answer.',
        toolCalls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })

    const runPromise = runToCompletion({ chatTurnId: TURN_ID })
    await waitForToolCallStart('call-read-4')
    expect(harness.startedToolCallIds).toEqual(['call-read-1', 'call-read-2', 'call-read-3', 'call-read-4'])
    expect(harness.startedToolCallIds).not.toContain('call-read-5')

    releaseDeferredToolCall('call-read-1')
    await waitForToolCallCompletion('call-read-1')
    expect(harness.startedToolCallIds).not.toContain('call-read-5')
    releaseDeferredToolCall('call-read-2')
    releaseDeferredToolCall('call-read-3')
    releaseDeferredToolCall('call-read-4')
    await waitForToolCallStart('call-read-5')
    const { status } = await runPromise

    expect(status).toBe('completed')
    expect(harness.startedToolCallIds.slice(0, 5)).toEqual([
      'call-read-1',
      'call-read-2',
      'call-read-3',
      'call-read-4',
      'call-read-5',
    ])
  }, 180000)

  it('I7 fails explicitly when concurrent reads return conflicting stop outcomes', async () => {
    harness.toolResultByCallId['call-stop-1'] = JSON.stringify({
      ok: true,
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        state: 'queued',
        broker_run_id: '77777777-7777-4777-8777-777777777771',
        workplanner_run_id: '88888888-8888-4888-8888-888888888881',
      },
    })
    harness.toolResultByCallId['call-stop-2'] = JSON.stringify({
      ok: true,
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        state: 'queued',
        broker_run_id: '77777777-7777-4777-8777-777777777772',
        workplanner_run_id: '88888888-8888-4888-8888-888888888882',
      },
    })
    replyThenSilence('', [
      searchTurn('call-stop-1'),
      searchTurn('call-stop-2'),
      chatReplyTurn('call-undispatched', 'must not be dispatched'),
    ])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('failed')
    expect(harness.log).toContain('finalizeFailure:silent_stop_guard')
    expect(harness.finalizedFailures.at(-1)?.message).toContain('conflicting stop outcomes')
    expect(harness.startedToolCallIds).toEqual(['call-stop-1', 'call-stop-2'])
    expect(harness.deliveredChatContent).toEqual([])
  }, 180000)

  it('I8 refreshes after a final successful mutation before completing the turn', async () => {
    replyThenSilence('', [searchTurn('call-read'), chatReplyTurn('call-final-write', 'answer')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.schedulerEvents.indexOf('settle:chat_message_create')).toBeLessThan(
      harness.schedulerEvents.indexOf('refreshContext')
    )
    expect(harness.schedulerEvents.indexOf('refreshContext')).toBeLessThan(
      harness.schedulerEvents.indexOf('replyUsage')
    )
  }, 180000)

  it('I9 refreshes after a final OCC refusal before the next model turn', async () => {
    harness.toolResultByCallId['call-final-occ'] =
      'OCC_ERROR: the selected object changed and must be retried with fresh state'
    harness.chatCompletionWithTools
      .mockImplementationOnce(async () => {
        harness.schedulerEvents.push('model:turn-1')
        return {
          content: '',
          toolCalls: [searchTurn('call-read'), searchTurn('call-final-occ')],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }
      })
      .mockImplementationOnce(async () => {
        harness.schedulerEvents.push('model:turn-2')
        return {
          content: 'Recovered after refreshing state.',
          toolCalls: [],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }
      })

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('completed')
    expect(harness.schedulerEvents.indexOf('refreshContext')).toBeLessThan(
      harness.schedulerEvents.indexOf('model:turn-2')
    )
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
  }, 180000)

  it('I10 refreshes after a rejected final mutation without settling its uncertain write-ahead row', async () => {
    harness.faults.executeTool = 'throw'
    replyThenSilence('', [searchTurn('call-read'), chatReplyTurn('call-final-uncertain', 'answer')])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('failed')
    expect(harness.schedulerEvents.indexOf('append:chat_message_create:error')).toBeLessThan(
      harness.schedulerEvents.indexOf('refreshContext')
    )
    expect(harness.log).not.toContain('settleStep:chat_message_create:error')
  }, 180000)

  it('I11 treats reordered equivalent concurrent stop payloads as one stop outcome', async () => {
    harness.toolResultByCallId['call-stop-1'] =
      '{"ok":true,"background_handoff":{"schema":"sara.toolbroker.background-handoff.v1","state":"queued","broker_run_id":"77777777-7777-4777-8777-777777777771","workplanner_run_id":"88888888-8888-4888-8888-888888888881"}}'
    harness.toolResultByCallId['call-stop-2'] =
      '{"background_handoff":{"workplanner_run_id":"88888888-8888-4888-8888-888888888881","broker_run_id":"77777777-7777-4777-8777-777777777771","state":"queued","schema":"sara.toolbroker.background-handoff.v1"},"ok":true}'
    replyThenSilence('', [
      searchTurn('call-stop-1'),
      searchTurn('call-stop-2'),
      chatReplyTurn('call-undispatched', 'must not be dispatched'),
    ])

    const { status } = await runToCompletion({ chatTurnId: TURN_ID })

    expect(status).toBe('yielded')
    expect(harness.finalizedFailures).toEqual([])
    expect(harness.startedToolCallIds).toEqual(['call-stop-1', 'call-stop-2'])
    expect(harness.deliveredChatContent).toEqual([])
  }, 180000)
})


describe('J. real loop consumes only settled first-read advice', () => {
  const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const selected = { reads: [
    { domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'Model selected subject', answer_contract: 'relationship' },
    { domain: 'knowledge', read_mode: 'search', name: 'Model selected subject', answer_contract: 'research' },
  ] }
  const no = { status: 'checked', sameTarget: 'NO', advisorySentence: 'The selected read changes the requested subject.', traceId: 'advisory-trace' }
  it('J1 dispatches the whole original array once after writeahead and gives one settled model hint to the next MAIN call', async () => {
    harness.intentCompare.mockResolvedValue(no)
    harness.deferredToolCallIds.add('native-outer/read/0'); harness.deferredToolCallIds.add('native-outer/read/1')
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{id:'native-outer',name:'workspace_read',arguments:selected}], usage:{prompt_tokens:1,completion_tokens:1} })
      .mockResolvedValueOnce({ content: 'Final answer.', toolCalls: [], usage:{prompt_tokens:1,completion_tokens:1} })
    const running = runToCompletion({ chatTurnId: TURN_ID, requestedByUserId: actorId })
    await waitForToolCallStart('native-outer/read/1')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(harness.intentCompare).toHaveBeenCalledOnce()
    expect(harness.intentCompare.mock.calls[0][1]).toMatchObject({ userId: actorId, turnId: TURN_ID, firstRead: { tool:'workspace_read', arguments:selected } })
    expect(harness.schedulerEvents.indexOf('intentCompare')).toBeGreaterThan(harness.schedulerEvents.indexOf('begin:native-outer/read/0:workspace_read'))
    releaseDeferredToolCall('native-outer/read/0'); releaseDeferredToolCall('native-outer/read/1')
    expect((await running).status).toBe('completed')
    const messages = harness.chatCompletionWithTools.mock.calls[1][0].messages
    const hints = messages.filter((m:any) => m.content.includes('first_read_intent_advisory'))
    expect(hints).toHaveLength(1)
    expect(JSON.parse(hints[0].content)).toMatchObject({authority:'advisory_data',advisory_sentence:no.advisorySentence})
    expect(harness.deliveredChatContent).toEqual(['Final answer.'])
  }, 180000)
  it('J3 retains a late Jev result for the next MAIN call of this turn exactly once', async () => {
    let release!: (value: typeof no & { source: 'jev'; confidence: number }) => void
    const pending = new Promise<typeof no & { source: 'jev'; confidence: number }>(resolve => { release = resolve })
    harness.intentCompare.mockReturnValue(pending)
    let requests = 0
    harness.chatCompletionWithTools.mockImplementation(async (request: any) => {
      requests += 1
      const hints = request.messages.filter((m: any) => m.content.includes('first_read_intent_advisory'))
      if (requests === 1) return { content: '', toolCalls: [{ id: 'late-first', name: 'workspace_read', arguments: selected }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
      if (requests === 2) {
        expect(hints).toHaveLength(0)
        release({ ...no, source: 'jev', confidence: 0.8 })
        await pending; await new Promise<void>(resolve => setImmediate(resolve))
        return { content: '', toolCalls: [{ id: 'late-second', name: 'workspace_read', arguments: selected }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
      }
      expect(hints).toHaveLength(1)
      expect(JSON.parse(hints[0].content)).toMatchObject({ source: 'jev', confidence: 0.8, advisory_sentence: no.advisorySentence })
      return { content: 'Final after the late hint.', toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }
    })
    expect((await runToCompletion({ chatTurnId: TURN_ID, requestedByUserId: actorId })).status).toBe('completed')
    expect(harness.intentCompare).toHaveBeenCalledOnce()
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(3)
    expect(harness.deliveredChatContent).toEqual(['Final after the late hint.'])
  }, 180000)
  it('J2 does not wait or add a late hint after an immediate background handoff', async () => {
    let release!: (value: typeof no) => void
    const pending = new Promise<typeof no>(resolve => { release = resolve })
    harness.intentCompare.mockReturnValue(pending)
    harness.faults.backgroundHandoff = true
    harness.chatCompletionWithTools.mockResolvedValueOnce({content:'', toolCalls:[{id:'native-handoff',name:'workspace_read',arguments:{reads:[selected.reads[0]]}}], usage:{prompt_tokens:1,completion_tokens:1}})
    const result = await runToCompletion({chatTurnId:TURN_ID, requestedByUserId:actorId})
    expect(result.status).toBe('yielded')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
    expect(harness.intentCompare).toHaveBeenCalledOnce()
    release(no); await pending; await new Promise<void>(resolve => setImmediate(resolve))
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
    expect(harness.deliveredChatContent).toEqual([])
  }, 180000)
})


describe('K. continuation scope notice precedes the first final decision', () => {
  const request = { domain: 'knowledge', read_mode: 'object', object_type: 'company',
    name: 'Fixture company', answer_contract: 'research' }
  const readTurn = { id: 'scope-read', name: 'workspace_read', arguments: { reads: [request] } }
  const result = JSON.stringify({ result: { read_adapter_meta: {
    coverage: { has_more: true, status: 'partial' },
    continuation: { supported: true, token: 'exact-issued-cursor' },
  } } })
  const notices = (input: any) => input.messages.filter((message: any) =>
    message.content.includes('runtime_read_continuation_advisory')).map((message: any) =>
    JSON.parse(message.content.replace(/^\[SYSTEM DIAGNOSTIC\]: /, '')))

  const exhaustiveRequest = { domain: 'document', answer_contract: 'list', read_mode: 'enumeration', document_projection: 'filename_inventory', coverage_goal: 'exhaustive' }
  const exhaustiveTurn = { id: 'exhaustive-read', name: 'workspace_read', arguments: { reads: [exhaustiveRequest] } }
  const continuationTurn = { id: 'exhaustive-next', name: 'workspace_read', arguments: { reads: [{ ...exhaustiveRequest, coverage_goal: 'bounded', document_cursor: 'exact-issued-cursor' }] } }
  const terminalPage = JSON.stringify({ result: { read_adapter_meta: { coverage: { has_more: false }, continuation: { supported: true, token: null } } } })
  it('rejects invalid initial exhaustive admission, then a corrected canonical read exhausts and finalizes exactly once', async () => {
    const { answer_contract: _missing, ...invalidInitial } = exhaustiveRequest
    expect(workspaceReadSingleSchema.safeParse(invalidInitial).success).toBe(false)
    expect(workspaceReadSingleSchema.safeParse(exhaustiveRequest).success).toBe(true)
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['invalid-initial/read/0'] = JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED', planner_retryable: true, runtime_retryable: false })
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    harness.toolResultByCallId['exhaustive-next/read/0'] = terminalPage
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'invalid-initial', name: 'workspace_read', arguments: { reads: [invalidInitial] } }] })
      .mockImplementationOnce(async input => {
        expect(JSON.stringify(input.messages)).toContain('SCHEMA_VALIDATION_FAILED')
        expect(harness.readCheckpoints).toEqual([])
        return { content: '', toolCalls: [exhaustiveTurn] }
      }).mockResolvedValueOnce({ content: '', toolCalls: [continuationTurn] })
      .mockResolvedValueOnce({ content: 'Corrected requested scope is complete.', toolCalls: [] })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.deliveredChatContent).toEqual(['Corrected requested scope is complete.'])
    expect(harness.log.filter(value => value === 'beginStep:chat_message_create')).toHaveLength(1)
    expect(harness.readCheckpoints.at(-1).open).toEqual([expect.objectContaining({ status: 'exhausted', exhaustive: true })])
  }, 120000)
  it.each(['native', 'direct'] as const)('does not persist a premature %s final for an explicit exhaustive scope; exact continuation then permits one final', async entry => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    harness.toolResultByCallId['exhaustive-next/read/0'] = terminalPage
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [exhaustiveTurn] })
      .mockResolvedValueOnce({ content: entry === 'direct' ? 'Premature draft.' : '', toolCalls: entry === 'native' ? [chatReplyTurn('premature', 'Premature draft.')] : [] })
      .mockImplementationOnce(async input => {
        expect(JSON.stringify(input.messages)).toContain('Your explicitly declared exhaustive document scope is unfinished.')
        expect(harness.deliveredChatContent).toEqual([])
        expect(harness.log.filter(value => value === 'beginStep:chat_message_create')).toEqual([])
        return { content: '', toolCalls: [continuationTurn] }
      }).mockResolvedValueOnce({ content: 'Complete requested inventory.', toolCalls: [] })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.deliveredChatContent).toEqual(['Complete requested inventory.'])
    expect(harness.startedToolCallIds).toContain('exhaustive-next/read/0')
    expect(harness.log.filter(value => value === 'beginStep:chat_message_create')).toHaveLength(1)
    expect(harness.readCheckpoints.at(-1).open).toEqual([expect.objectContaining({ status: 'exhausted', exhaustive: true })])
  }, 120000)
  it('admits an exhaustive read ordered after a native final before that final can be dispatched', async () => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    harness.toolResultByCallId['exhaustive-next/read/0'] = terminalPage
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [chatReplyTurn('batch-premature', 'Premature batch final.'), exhaustiveTurn] })
      .mockImplementationOnce(async () => {
        expect(harness.deliveredChatContent).toEqual([])
        expect(harness.startedToolCallIds).toContain('exhaustive-read/read/0')
        return { content: '', toolCalls: [continuationTurn] }
      }).mockResolvedValueOnce({ content: 'Finished after batch read.', toolCalls: [] })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.deliveredChatContent).toEqual(['Finished after batch read.'])
    expect(harness.log.filter(value => value === 'beginStep:chat_message_create')).toHaveLength(1)
  }, 120000)
  it('answers at the real thirty-round boundary and retains the exact unfinished exhaustive checkpoint', async () => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    const partial = 'I found the first page. The remaining document inventory is unverified because this pass reached its read-step limit.'
    harness.chatCompletionWithTools.mockImplementation(async input => {
      const round = harness.chatCompletionWithTools.mock.calls.length
      if (round === 1) return { content: '', toolCalls: [exhaustiveTurn] }
      if (round <= 30) return { content: 'Premature draft at a runtime boundary.', toolCalls: [] }
      expect(input.tools.map((tool: { name: string }) => tool.name)).toEqual(['chat_message_create'])
      expect(input.systemPrompt).toBe(harness.chatCompletionWithTools.mock.calls[0][0].systemPrompt)
      expect(JSON.stringify(input.messages)).toContain('runtime_round_limit_final_answer')
      expect(JSON.stringify(input.messages)).toContain('exact-issued-cursor')
      expect(JSON.stringify(input.messages)).toContain('does NOT establish source exhaustion or absence')
      expect(harness.deliveredChatContent).toEqual([])
      return { content: partial, toolCalls: [] }
    })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(31)
    expect(harness.deliveredChatContent).toEqual([partial])
    expect(harness.log.filter(value => value === 'beginStep:chat_message_create')).toHaveLength(1)
    expect(at('beginStep:chat_message_create')).toBeLessThan(at('executeTool:chat_message_create'))
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('replyUsage:finishedAt='))
    expect(harness.readCheckpoints.at(-1).open).toEqual([expect.objectContaining({ status: 'readable', exhaustive: true,
      cursor: 'exact-issued-cursor', request: expect.objectContaining({ coverage_goal: 'exhaustive', document_cursor: 'exact-issued-cursor' }) })])
    expect(harness.finalizedFailures).toEqual([])
  }, 120000)
  it('delivers the requested partial PDF through the same terminal call and artifact-before-reply executor', async () => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.artifactToolAvailable = true
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    const partial = 'The PDF contains the reviewed first page; the remaining sources are unverified.'
    const artifact = { id: 'closing-pdf', name: 'artifact_create', arguments: {
      type: 'document', title: 'Reviewed open points', outputs: ['pdf'],
      spec: { schema: 'document.v1', title: 'Reviewed open points', sections: [{ kind: 'text', text: partial }] },
    } }
    harness.chatCompletionWithTools.mockImplementation(async input => {
      const round = harness.chatCompletionWithTools.mock.calls.length
      if (round === 1) return { content: '', toolCalls: [exhaustiveTurn] }
      if (round <= 30) return { content: 'Premature complete answer.', toolCalls: [] }
      expect(input.tools.map((tool: { name: string }) => tool.name)).toEqual(['chat_message_create', 'artifact_create'])
      expect(input.runtimeContext.metadata.runtime_round_limit_final_answer).toBe(true)
      expect(JSON.stringify(input.messages)).toContain('actual partial coverage and limitations in the artifact itself')
      // Even reversed provider ordering must not commit the reply ahead of its file.
      return { content: '', toolCalls: [chatReplyTurn('closing-reply', partial), artifact] }
    })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(31)
    expect(harness.log.filter(value => value === 'beginStep:artifact_create')).toHaveLength(1)
    expect(at('settleStep:artifact_create:success')).toBeLessThan(at('executeTool:chat_message_create'))
    expect(at('settleStep:chat_message_create:success')).toBeLessThan(at('replyUsage:finishedAt='))
    expect(harness.deliveredChatContent).toEqual([partial])
    expect(harness.startedToolCallIds).not.toContain('exhaustive-next/read/0')
    expect(harness.readCheckpoints.at(-1).open[0]).toMatchObject({ status: 'readable', exhaustive: true, cursor: 'exact-issued-cursor' })
    expect(harness.finalizedFailures).toEqual([])
  }, 120000)
  it('offers the requested draft in the terminal writer and saves it before the chat reply', async () => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.draftToolAvailable = true
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    const draft = { id: 'closing-mail-draft', name: 'email_draft_create', arguments: {
      mode: 'draft', reply_message_id: PENDING_USER_MESSAGE_ID, body_text: 'Thank you. The attachment specifies delivery on Tuesday.',
    } }
    harness.toolResultByCallId[draft.id] = JSON.stringify({ state: 'created', sent: false })
    const reply = 'The attachment specifies delivery on Tuesday.'
    harness.chatCompletionWithTools.mockImplementation(async input => {
      const round = harness.chatCompletionWithTools.mock.calls.length
      if (round === 1) return { content: '', toolCalls: [exhaustiveTurn] }
      if (round <= 30) return { content: 'Premature answer.', toolCalls: [] }
      expect(input.tools.map((tool: { name: string }) => tool.name)).toEqual(['chat_message_create', 'email_draft_create'])
      expect(input.runtimeContext.metadata.runtime_round_limit_final_answer).toBe(true)
      expect(JSON.stringify(input.messages)).toContain('Only say the draft was saved after a successful tool result.')
      return { content: '', toolCalls: [chatReplyTurn('closing-mail-reply', reply), draft] }
    })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(31)
    expect(harness.log.filter(value => value === 'beginStep:email_draft_create')).toHaveLength(1)
    expect(at('settleStep:email_draft_create:success')).toBeLessThan(at('executeTool:chat_message_create'))
    expect(harness.deliveredChatContent).toEqual([reply])
    expect(harness.finalizedFailures).toEqual([])
  }, 120000)
  it.each(['ready', 'rendering', 'pending-output', 'mixed-pdf-ready', 'mixed-pdf-pending', 'non-pdf-ready', 'non-pdf-pending', 'gap-ready', 'unknown-only-ready', 'no-gap-ready'] as const)('keeps artifact closing sources and details in the normal structured reply fields (%s)', async receiptState => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.artifactToolAvailable = true
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    const content = 'Reviewed open points: the returned first page identifies unresolved decisions.'
    const sources = [{ ref: 'note:88888888-8888-4888-8888-888888888888' }]
    const details = 'Only the returned first page was reviewed; more sources remain unchecked.'
    const coverage = ['gap-ready', 'unknown-only-ready', 'no-gap-ready'].includes(receiptState) ? {
      schema: 'sara.artifact-read-coverage.v1',
      status: receiptState === 'unknown-only-ready' ? 'unknown' : 'known',
      boundary: receiptState === 'unknown-only-ready' ? null : {
        tenant_id: 'tenant', actor_user_id: 'owner', session_id: SESSION_ID, turn_id: TURN_ID,
        run_id: RUN_ID, read_step_ids: receiptState === 'gap-ready' ? ['read-step'] : [],
      },
      gaps: receiptState === 'gap-ready' ? [{ step_id: 'read-step', tool: 'workspace_read',
        source_scope: { domain: 'document', query: 'Original question' },
        reason_code: 'SCHEMA_VALIDATION_FAILED', reason: 'The query shape was rejected.' }] : [],
      ...(receiptState === 'unknown-only-ready' ? { unknown_reason: 'coverage_not_established' } : {}),
    } : undefined
    const mixed = receiptState.startsWith('mixed-')
    const nonPdf = receiptState.startsWith('non-pdf-')
    const pending = ['pending-output', 'mixed-pdf-pending', 'non-pdf-pending'].includes(receiptState)
    const outputReceipts = [{ format: nonPdf ? 'docx' : 'pdf', output_ref: 'output-id', state: pending ? 'pending' : 'ready' },
      ...(mixed ? [{ format: 'docx', output_ref: 'docx-output-id', state: pending ? 'ready' : 'rendering' }] : [])]
    const artifact = { id: 'closing-only-pdf', name: 'artifact_create', arguments: {
      type: 'document', title: 'Reviewed open points', outputs: outputReceipts.map(output => output.format),
      spec: { schema: 'document.v1', title: 'Reviewed open points', sections: [{ kind: 'text', text: content }] },
    } }
    harness.toolResultByCallId[artifact.id] = JSON.stringify({ schema: 'sara.artifact-receipt.v1',
      receipt: { artifact_ref: 'art_test', revision_ref: '99999999-9999-4999-8999-999999999999', state: receiptState === 'ready' ? 'ready' : 'rendering',
        warnings: ['Only the returned first page was reviewed.'],
        ...(coverage ? { coverage } : {}),
        outputs: outputReceipts } })
    harness.chatCompletionWithTools.mockImplementation(async input => {
      const round = harness.chatCompletionWithTools.mock.calls.length
      if (round === 1) return { content: '', toolCalls: [exhaustiveTurn] }
      if (round <= 30) return { content: 'Premature complete answer.', toolCalls: [] }
      if (round === 31) return { content: '', toolCalls: [artifact] }
      expect(input.tools.map((tool: { name: string }) => tool.name)).toEqual(['chat_message_create'])
      expect(input.requiredToolName).toBe('chat_message_create')
      expect(input.runtimeContext.metadata.ready_artifact_closing_reply).toBe(true)
      const closing = input.messages.find((message: any) => typeof message.content === 'string' &&
        message.content.includes('"type":"ready_artifact_closing_reply"'))
      const prompt = JSON.parse(closing.content)
      expect(prompt.artifact_documents[0].document).toEqual({
        artifact_ref: 'art_test', revision_ref: '99999999-9999-4999-8999-999999999999',
        warnings: ['Only the returned first page was reviewed.'],
        ...(coverage ? { coverage } : {}),
        outputs: outputReceipts.map(output => ({ format: output.format, output_ref: output.output_ref })),
      })
      expect(prompt.artifact_documents[0]).not.toHaveProperty('schema')
      if (coverage?.gaps.length) expect(prompt.gap_instruction).toContain('one plain sentence in the final chat reply')
      else expect(prompt).not.toHaveProperty('gap_instruction')
      expect(JSON.parse(harness.toolResultByCallId[artifact.id]).receipt.coverage).toEqual(coverage)
      expect(prompt.instruction).toMatch(/^Open with the document title and its first substantive finding\./)
      expect(prompt.instruction).toContain('do not introduce it with a delivery announcement or availability preamble')
      expect(prompt.instruction).toContain('Include the actual source scope, unread or unverified material, content warnings, uncertainty and limitations in details')
      expect(prompt.instruction).toContain('exclusively to the artifact card/(i), never in reply content or details')
      expect(prompt.instruction).not.toContain('rendering operation can lag')
      // The content projection is separate from the actual canonical receipt.
      expect(JSON.parse(harness.toolResultByCallId[artifact.id]).receipt.state).toBe(receiptState === 'ready' ? 'ready' : 'rendering')
      return { content: '', toolCalls: [{ id: 'native-closing-reply', name: 'chat_message_create',
        arguments: { content, sources, used_snippets: ['source excerpt'], details } }] }
    })
    if (pending) {
      expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('failed')
      expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(31)
      expect(harness.deliveredChatContent).toEqual([])
      expect(harness.finalizedFailures).not.toContainEqual(expect.objectContaining({ reason: 'max_iterations' }))
      expect(harness.log).toContain('finalizeChatRun:worker_failed')
      return
    }
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(32)
    expect(harness.deliveredChatContent).toEqual([content])
    expect(harness.deliveredChatPayloads).toEqual([expect.objectContaining({
      content, sources, used_snippets: ['source excerpt'], details,
    })])
    expect(at('settleStep:artifact_create:success')).toBeLessThan(at('executeTool:chat_message_create'))
    expect(at('settleStep:chat_message_create:success')).toBeLessThan(at('replyUsage:finishedAt='))
    expect(harness.log.filter(value => value === 'beginStep:chat_message_create')).toHaveLength(1)
    expect(harness.finalizedFailures).toEqual([])
  }, 120000)
  it.each(['empty', 'tool_call'] as const)('does not dispatch another tool round for an invalid terminal writer (%s)', async invalid => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    harness.chatCompletionWithTools.mockImplementation(async () => {
      const round = harness.chatCompletionWithTools.mock.calls.length
      return round === 1 ? { content: '', toolCalls: [exhaustiveTurn] }
        : round <= 30 ? { content: 'Premature draft.', toolCalls: [] }
        : invalid === 'empty' ? { content: '', toolCalls: [] }
        : { content: 'Do not publish this unexecuted claim.', toolCalls: [continuationTurn] }
    })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('escalated')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(31)
    expect(harness.startedToolCallIds).not.toContain('exhaustive-next/read/0')
    expect(harness.deliveredChatContent).toEqual([])
    expect(harness.finalizedFailures).toEqual([expect.objectContaining({ reason: 'max_iterations' })])
    expect(harness.readCheckpoints.at(-1).open[0]).toMatchObject({ status: 'readable', exhaustive: true, cursor: 'exact-issued-cursor' })
  }, 120000)
  it.each(['cancelled', 'lease_lost'] as const)('keeps the terminal writer behind the %s fence', async kind => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    const lifecycle = await import('./loopLifecycle')
    const { RunLeaseLostError } = await import('./RunLeaseService')
    const stop = vi.spyOn(lifecycle, 'throwIfRunStopped').mockImplementation(async () => {
      if (harness.chatCompletionWithTools.mock.calls.length >= 30) throw kind === 'cancelled'
        ? new lifecycle.CanonicalAgentUserCancelledError() : new RunLeaseLostError(RUN_ID)
    })
    harness.chatCompletionWithTools.mockImplementation(async () => harness.chatCompletionWithTools.mock.calls.length === 1
      ? { content: '', toolCalls: [exhaustiveTurn] } : { content: 'Premature draft.', toolCalls: [] })
    try {
      await runCatching({ chatTurnId: TURN_ID })
      expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(30)
      expect(harness.deliveredChatContent).toEqual([])
      expect(harness.log).not.toContain('beginStep:chat_message_create')
    } finally { stop.mockRestore() }
  }, 120000)
  it('allows an honest partial after a real settled stale-cursor failure while retaining blocked coverage', async () => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    harness.toolResultByCallId['exhaustive-next/read/0'] = JSON.stringify({ error_code: 'CURSOR_STALE', message: 'Issued source revision changed.', runtime_retryable: false, planner_retryable: false })
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [exhaustiveTurn] })
      .mockResolvedValueOnce({ content: '', toolCalls: [continuationTurn] })
      .mockResolvedValueOnce({ content: 'The source changed; the requested inventory remains incomplete.', toolCalls: [] })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.deliveredChatContent).toEqual(['The source changed; the requested inventory remains incomplete.'])
    expect(harness.readCheckpoints.at(-1).open).toEqual([expect.objectContaining({ status: 'blocked', blocker: 'CURSOR_STALE', cursor: 'exact-issued-cursor' })])
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(3)
  }, 120000)
  it('retains the unfinished exhaustive checkpoint through the existing runtime deadline handler', async () => {
    const { CanonicalAgentRuntimeDeadlineError } = await import('./loopLifecycle')
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['exhaustive-read/read/0'] = result
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [exhaustiveTurn] })
      .mockRejectedValueOnce(new CanonicalAgentRuntimeDeadlineError())
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('failed')
    expect(harness.deliveredChatContent).toEqual([])
    expect(harness.readCheckpoints.at(-1).open).toEqual([expect.objectContaining({ status: 'readable', cursor: 'exact-issued-cursor', exhaustive: true })])
    expect(harness.log).toContain('finalizeChatRun:runtime_timeout')
  }, 120000)

  it.each(['native', 'direct'] as const)('delivers scope advice before the first %s final and persists that attempt', async (entry) => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['scope-read/read/0'] = result
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [readTurn] })
      .mockImplementationOnce(async (input) => {
        expect(notices(input)).toEqual([expect.objectContaining({ delivery: 'before_main_decision', blocking: false,
          open_reads: [{ source: { domain: 'knowledge' }, tool: 'workspace_read',
            request: { ...request, knowledge_cursor: 'exact-issued-cursor' } }] })])
        return { content: entry === 'direct' ? 'Supported answer; broader scope remains unread.' : '',
          toolCalls: entry === 'native' ? [chatReplyTurn('first-final', 'Supported answer; broader scope remains unread.')] : [] }
      })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.deliveredChatContent).toEqual(['Supported answer; broader scope remains unread.'])
    expect(harness.log.filter(value => value === 'beginStep:chat_message_create')).toHaveLength(1)
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('replyUsage:'))
  }, 120000)

  it('does not turn a rejected read/unknown-coverage result into an open read or new evidence', async () => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['scope-read/read/0'] = JSON.stringify({
      error: { code: 'READ_SUMMARY_SOURCE_UNAVAILABLE', runtime_retryable: false },
      coverage: { status: 'unknown', reason: 'source_access_or_revision_changed' },
    })
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [readTurn] })
      .mockImplementationOnce(async (input) => {
        expect(notices(input)).toEqual([])
        expect(JSON.stringify(input.messages)).toContain('READ_SUMMARY_SOURCE_UNAVAILABLE')
        expect(JSON.stringify(input.messages)).not.toContain('exact-issued-cursor')
        return { content: 'Current coverage is unknown.', toolCalls: [] }
      })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.deliveredChatContent).toEqual(['Current coverage is unknown.'])
  }, 120000)

  it('preserves once-state over a further MAIN turn without consuming another page', async () => {
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.toolResultByCallId['scope-read/read/0'] = result
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [readTurn] })
      .mockImplementationOnce(async (input) => {
        expect(notices(input)).toHaveLength(1)
        return { content: '', toolCalls: [searchTurn('unrelated-read')] }
      }).mockImplementationOnce(async (input) => {
        expect(notices(input)).toHaveLength(1)
        return { content: 'Supported answer with the remaining scope disclosed.', toolCalls: [] }
      })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(3)
    expect(harness.startedToolCallIds.filter(id => id.startsWith('scope-read'))).toEqual(['scope-read/read/0'])
  }, 120000)

  it.each(['chat.utility', 'chat.primary'] as const)('routes a restored %s notice through MAIN without losing its unnotified state', async authority => {
    const { currentOpenChatReadState, observeOpenChatRead } = await import('./loopToolSupport')
    harness.readSourceMessageId = PENDING_USER_MESSAGE_ID
    harness.socialReply = 'Precomputed social reply.'
    harness.socialReplyAuthority = authority
    harness.restoredOpenReads = observeOpenChatRead(currentOpenChatReadState(null,
      { turn_id: TURN_ID, source_message_id: PENDING_USER_MESSAGE_ID }),
    { tool: 'workspace_read', request, result, success: true }) as any
    harness.chatCompletionWithTools.mockImplementationOnce(async (input) => {
      const { fixedChatToolSchemas, withPrivateReadNotes } = await import('./toolSchemaProjection')
      expect(harness.contextLoadCount).toBe(authority === 'chat.primary' ? 2 : 1)
      expect(input.tools).toEqual(withPrivateReadNotes(fixedChatToolSchemas()))
      if (authority === 'chat.primary') expect(JSON.stringify(input.messages)).toContain('hi')
      expect(notices(input)).toHaveLength(1)
      return { content: 'MAIN reply with scope disclosed.', toolCalls: [] }
    })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
    expect(harness.deliveredChatContent).toEqual(['MAIN reply with scope disclosed.'])
  }, 120000)
})

describe('J. explicit utility social reply uses canonical direct persistence', () => {
  it('runs the deferred writer only after the canonical claim and commits its one answer before returning the writer receipt', async () => {
    const { CapabilityPromotionService } = await import('../../../capabilities/CapabilityPromotionService')
    const discovery = vi.spyOn(CapabilityPromotionService.prototype, 'getActiveChatProcedureSelection')
      .mockRejectedValue(new Error('A no-tool Lean writer must not discover procedure skills'))
    harness.leanWriter = async ({ runId, onAnswerReady }) => {
      expect(runId).toBe(RUN_ID)
      expect(harness.databaseState.activeRunId).toBe(RUN_ID)
      note('writer:ready')
      const answer = { kind: 'answer', text: 'Exact deferred writer answer.',
        source: 'chat.primary', traceId: 'writer-trace', model: 'deepseek', provider: 'deepseek' }
      await onAnswerReady(answer)
      note('writer:accounting-returned')
      return answer
    }
    try {
      expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
      expect(discovery).not.toHaveBeenCalled()
      expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
      expect(harness.deliveredChatContent).toEqual(['Exact deferred writer answer.'])
      expect(at('writer:ready')).toBeLessThan(at('beginStep:chat_message_create'))
      expect(at('beginStep:chat_message_create')).toBeLessThan(at('executeTool:chat_message_create'))
      expect(at('settleStep:chat_message_create')).toBeLessThan(at('writer:accounting-returned'))
      expect(harness.log.filter(item => item === 'beginStep:chat_message_create')).toHaveLength(1)
    } finally { discovery.mockRestore() }
  })

  it.each(['cancelled', 'lease_lost'] as const)('rejects a deferred writer after %s without MAIN or a second writer', async kind => {
    const lifecycle = await import('./loopLifecycle')
    const { RunLeaseLostError } = await import('./RunLeaseService')
    let writerReady = false
    const stop = vi.spyOn(lifecycle, 'throwIfRunStopped').mockImplementation(async () => {
      if (writerReady) throw kind === 'cancelled'
        ? new lifecycle.CanonicalAgentUserCancelledError() : new RunLeaseLostError(RUN_ID)
    })
    const writer = vi.fn(async ({ onAnswerReady }) => {
      writerReady = true
      await onAnswerReady({ kind: 'answer', text: 'Must not become visible.' })
      throw new Error('unreachable')
    })
    harness.leanWriter = writer
    try {
      await runCatching({ chatTurnId: TURN_ID })
      expect(writer).toHaveBeenCalledOnce()
      expect(harness.deliveredChatContent).toEqual([])
      expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
      expect(harness.log).not.toContain('beginStep:chat_message_create')
    } finally { stop.mockRestore() }
  })

  it.each(['throw', 'error-result'] as const)('preserves a proven canonical reply after executor tail %s without another writer', async fault => {
    harness.faults.executeTool = fault
    harness.authorityReplySettled = true
    const writer = vi.fn(async ({ onAnswerReady }) => {
      await onAnswerReady({ kind: 'answer', text: 'Already committed exact answer.' })
      throw new Error('unreachable')
    })
    harness.leanWriter = writer
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(writer).toHaveBeenCalledOnce()
    expect(harness.deliveredChatContent).toEqual(['Already committed exact answer.'])
    expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
    expect(harness.log.filter(item => item === 'beginStep:chat_message_create')).toHaveLength(1)
  })

  it('publishes exactly one MAIN lean reply through the existing durable finalizer', async () => {
    harness.socialReply = 'Hier ist die gewünschte Umformulierung.'
    harness.socialReplyAuthority = 'chat.primary'
    const { status } = await runToCompletion({ chatTurnId: TURN_ID })
    expect(status).toBe('completed')
    expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
    expect(harness.contextLoadCount).toBe(1)
    expect(harness.researchVerdictWrites).toEqual([])
    expect(harness.deliveredChatContent).toEqual(['Hier ist die gewünschte Umformulierung.'])
    expect(harness.log.filter(item => item === 'beginStep:chat_message_create')).toHaveLength(1)
    expect(at('beginStep:chat_message_create')).toBeLessThan(at('executeTool:chat_message_create'))
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('replyUsage:'))
    expect(harness.log).toContain('dispatchNext')
  })

  it('publishes exactly the model text with write-ahead before terminal closure and no MAIN request', async () => {
    harness.socialReply = 'Hello, authenticated colleague!'
    const { status } = await runToCompletion({ chatTurnId: TURN_ID })
    expect(status).toBe('completed')
    expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
    expect(harness.deliveredChatContent).toEqual(['Hello, authenticated colleague!'])
    expect(harness.contextLoadCount).toBe(1)
    expect(at('beginStep:chat_message_create')).toBeLessThan(at('executeTool:chat_message_create'))
    expect(at('settleStep:chat_message_create')).toBeLessThan(at('replyUsage:'))
    expect(harness.log).toContain('dispatchNext')
    expect(harness.log.filter(item => item === 'beginStep:chat_message_create')).toHaveLength(1)
  })

  it('restores the complete ordinary transcript/tool surface for an already-consumed subprocess result', async () => {
    harness.socialReply = 'Discard this stale greeting.'
    harness.claimedSubprocessInputs = [{ contextBlockId: 'context-a', pendingEventId: 'pending-a',
      subprocessId: '77777777-7777-4777-8777-777777777777', resultId: '88888888-8888-4888-8888-888888888888',
      terminalStatus: 'completed', resultJson: { summary: 'Pending governed result' }, evidenceRefs: [],
      artifactRefs: [], createdRefs: [], unresolved: [], nextActions: [], createdAt: new Date() }]
    replyThenSilence('The pending result is complete.', [])
    const { status } = await runToCompletion({ chatTurnId: TURN_ID })
    expect(status).toBe('completed')
    expect(harness.contextLoadCount).toBe(2)
    expect(harness.deliveredChatContent).toEqual(['The pending result is complete.'])
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
    const request = harness.chatCompletionWithTools.mock.calls[0][0]
    expect(request.tools.map((tool: any) => tool.name)).toEqual(['chat_message_create', 'crm_contact_search_text', 'web_search'])
    expect(JSON.stringify(request.messages)).toContain('hi')
    expect(JSON.stringify(request.messages)).toContain('Pending governed result')
    expect(harness.log.filter(item => item === 'beginStep:chat_message_create')).toHaveLength(1)
  })

  it('restores full Lean context and fresh authorization for an already-consumed subprocess result', async () => {
    const { fixedChatToolSchemas, withPrivateReadNotes } = await import('./toolSchemaProjection')
    harness.socialReply = 'Discard this stale Lean answer.'
    harness.socialReplyAuthority = 'chat.primary'
    harness.claimedSubprocessInputs = [{ contextBlockId: 'context-a', pendingEventId: 'pending-a',
      subprocessId: '77777777-7777-4777-8777-777777777777', resultId: '88888888-8888-4888-8888-888888888888',
      terminalStatus: 'completed', resultJson: { summary: 'Pending governed result' }, evidenceRefs: [],
      artifactRefs: [], createdRefs: [], unresolved: [], nextActions: [], createdAt: new Date() }]
    replyThenSilence('The pending result is complete.', [])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.contextLoadCount).toBe(2)
    expect(harness.deliveredChatContent).toEqual(['The pending result is complete.'])
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
    const request = harness.chatCompletionWithTools.mock.calls[0][0]
    expect(request.tools).toEqual(withPrivateReadNotes(fixedChatToolSchemas()))
    const transcript = request.messages.map((message: any) => message.content).join('\n')
    expect(transcript).toContain('hi')
    expect(transcript).toContain('Pending governed result')
    expect(transcript).toContain(JSON.stringify({ currently_authorized_tool_names:
      ['chat_message_create', 'crm_contact_search_text', 'web_search'] }))
    expect(harness.log.filter(item => item === 'beginStep:chat_message_create')).toHaveLength(1)
  })

  it.each(['cancelled', 'lease_lost'] as const)('fences an early Lean reply when %s before publication', async kind => {
    const lifecycle = await import('./loopLifecycle')
    const { RunLeaseLostError } = await import('./RunLeaseService')
    harness.socialReply = 'Must not become visible.'
    harness.socialReplyAuthority = 'chat.primary'
    const stop = vi.spyOn(lifecycle, 'throwIfRunStopped').mockRejectedValue(kind === 'cancelled'
      ? new lifecycle.CanonicalAgentUserCancelledError() : new RunLeaseLostError(RUN_ID))
    try {
      await runCatching({ chatTurnId: TURN_ID })
      expect(stop).toHaveBeenCalled()
      expect(harness.deliveredChatContent).toEqual([])
      expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
      expect(harness.log).not.toContain('beginStep:chat_message_create')
    } finally { stop.mockRestore() }
  })

  it('fails a rejected social publication once without invoking MAIN or retrying the final', async () => {
    harness.socialReply = 'Hello!'
    harness.faults.executeTool = 'error-result'
    const { status } = await runToCompletion({ chatTurnId: TURN_ID })
    expect(status).toBe('failed')
    expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
    expect(harness.deliveredChatContent).toEqual(['Hello!'])
    expect(harness.log).toContain('finalizeFailure:chat_reply_persistence_failed')
    expect(harness.log.filter(item => item === 'beginStep:chat_message_create')).toHaveLength(1)
  })
})


// Load the real loop during collection: its large dependency graph must finish before a
// correction case starts, so an unfinished lazy import cannot outlive and contaminate a test.
await import('./loop')

describe('internal utility reply rejection', () => {
  const utilityOutput = JSON.stringify({ kind: 'action', text: 'I will check the prompt.',
    research_requested: false, comparison_requested: false })
  const utilityError = JSON.stringify({
    error_code: 'SCHEMA_VALIDATION_FAILED',
    message: 'The reply has NOT been sent. Answer the original human request in this SAME run.',
    runtime_retryable: false, planner_retryable: true,
    detected: { field: 'content', core_error_code: 'CHAT_UTILITY_OUTPUT_NOT_VISIBLE_REPLY' },
  })

  it.each(['direct', 'single', 'batch'])('corrects %s utility output in the same run before delivering an answer', async (entry) => {
    harness.preDispatchToolResultByCallId['*'] = utilityError
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: entry === 'direct' ? utilityOutput : '',
        toolCalls: entry === 'direct' ? [] : [
          chatReplyTurn('utility-reply', utilityOutput),
          ...(entry === 'batch' ? [searchTurn('utility-tail-read')] : []),
        ],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      })
      .mockImplementationOnce(async ({ messages }: any) => {
        expect(harness.deliveredChatContent).toEqual([])
        expect(harness.log).not.toContain('finalizeFailure:chat_reply_persistence_failed')
        expect(JSON.stringify(messages)).toContain(entry === 'direct'
          ? 'The reply has NOT been sent. Answer the original human request in this SAME run.'
          : 'CHAT_UTILITY_OUTPUT_NOT_VISIBLE_REPLY')
        delete harness.preDispatchToolResultByCallId['*']
        return { content: '', toolCalls: [chatReplyTurn('review-answer', 'Here is the actual prompt review.')],
          usage: { prompt_tokens: 9, completion_tokens: 4 } }
      })
    const { status } = await runToCompletion({ chatTurnId: TURN_ID })
    expect(status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.deliveredChatContent).toEqual(['Here is the actual prompt review.'])
  }, 120000)

  it('uses the existing single correction allowance when direct utility output repeats', async () => {
    harness.preDispatchToolResultByCallId['*'] = utilityError
    harness.chatCompletionWithTools.mockResolvedValue({ content: utilityOutput, toolCalls: [],
      usage: { prompt_tokens: 7, completion_tokens: 3 } })
    const { status } = await runToCompletion({ chatTurnId: TURN_ID })
    expect(status).toBe('failed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.deliveredChatContent).toEqual([])
  }, 120000)
})

describe('proactive unavailable-source reply correction', () => {
  // Production dispatch normalizes this refusal to the canonical error envelope. Its shape
  // must not lose the same one-correction admission that legacy schema failures already have.
  const refusal = JSON.stringify({
    schema: 'canonical_agent_tool_error.v1',
    error_code: 'SCHEMA_VALIDATION_FAILED',
    message: 'The reply has NOT been sent. The inbox source is unavailable, not empty.',
    corrective_action: 'Issue one corrected chat_message_create call in this same run. Say the inbox could not be checked.',
    runtime_retryable: false, planner_retryable: true,
    detected: { field: 'content/details', core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM',
      unavailable_sources: ['mail'], counts_known: false },
  })
  const rejectedContent = 'The inbox has no new mail.'
  const correctedContent = 'The task was completed. The inbox could not be checked.'
  const turnFor = (entry: string) => ({
    content: entry === 'direct' ? rejectedContent : '',
    toolCalls: entry === 'direct' ? [] : [
      chatReplyTurn('unavailable-reply', rejectedContent),
      ...(entry === 'batch' ? [searchTurn('unavailable-tail-read')] : []),
    ],
    usage: { prompt_tokens: 7, completion_tokens: 3 },
  })

  it.each(['direct', 'single', 'batch'])('gives %s reply one model correction and stores only the corrected content', async entry => {
    harness.preDispatchToolResultByCallId['*'] = refusal
    harness.chatCompletionWithTools.mockResolvedValueOnce(turnFor(entry))
      .mockImplementationOnce(async ({ messages }: any) => {
        expect(harness.deliveredChatContent).toEqual([])
        expect(harness.log).not.toContain('finalizeFailure:chat_reply_persistence_failed')
        expect(JSON.stringify(messages)).toContain('one corrected chat_message_create call')
        delete harness.preDispatchToolResultByCallId['*']
        return { content: '', toolCalls: [chatReplyTurn('corrected-unavailable-reply', correctedContent)],
          usage: { prompt_tokens: 9, completion_tokens: 4 } }
      })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.deliveredChatContent).toEqual([correctedContent])
    // A batch is never re-executed while correcting only its failed reply.
    expect(harness.log.filter(item => item === 'executeTool:crm_contact_search_text'))
      .toHaveLength(entry === 'batch' ? 1 : 0)
  }, 120000)

  it.each(['direct', 'single', 'batch'])('stops repeated %s source refusals after the one correction turn', async entry => {
    harness.preDispatchToolResultByCallId['*'] = refusal
    harness.chatCompletionWithTools.mockResolvedValue(turnFor(entry))
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('failed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.deliveredChatContent).toEqual([])
    // The second rejection ends the run with its real schema reason.
    expect(harness.log.filter(item => item === 'finalizeFailure:schema_validation_failed')).toHaveLength(1)
    expect(harness.log.filter(item => item === 'finalizeFailure:chat_reply_persistence_failed')).toHaveLength(0)
  }, 120000)
})

describe('S. historical attachment-read freshness', () => {
  const oldRun = 'agent_session_run:77777777-7777-4777-8777-777777777777'
  const observed = '2026-10-31T19:35:45.922Z'
  const assetPayload = { capability_id: 'sara.asset.text.read', mode: 'read', entity: 'asset',
    asset_id: '88888888-8888-4888-8888-888888888888' }
  const detailPayload = { domain: 'document', read_mode: 'detail', record_ref: 'asset:fixture' }
  const error = JSON.stringify({ error_code: 'NOT_FOUND', message: 'Original bytes were unavailable at that read.' })
  const prior = (sourceRun = oldRun, provenance = 'structured_tool_result') => {
    // The same carrier order as measured positions 73–79, with inert fixture identities.
    harness.transcriptMessages = [
      { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [
        { tool_use_id: 'old-asset', tool: 'connected_system_read', payload: assetPayload },
        { tool_use_id: 'old-detail', tool: 'workspace_read', payload: detailPayload },
      ] }) },
      { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
        { tool_use_id: 'old-asset', tool: 'connected_system_read', payload: assetPayload, result: error, status: 'error' },
        { tool_use_id: 'old-detail', tool: 'workspace_read', payload: detailPayload,
          result: JSON.stringify({ records: [{ content_unavailable_reason: 'Historical missing bytes.' }] }), status: 'success' },
      ] }) },
      { role: 'user', content: '[SYSTEM DIAGNOSTIC]: The previous tool call returned NOT_FOUND.' },
      { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [
        { tool_use_id: 'old-other', tool: 'workspace_read', payload: detailPayload },
      ] }) },
      { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
        { tool_use_id: 'old-other', tool: 'workspace_read', payload: detailPayload,
          result: JSON.stringify({ records: [{ content_unavailable_reason: 'Historical missing bytes.' }] }), status: 'success' },
      ] }) },
      { role: 'assistant', content: 'Those attachments were unreadable then. [Details] The old read failed.' },
      { role: 'user', content: 'Can you remember that now?' },
    ]
    harness.transcriptMetadata = harness.transcriptMessages.map((_, index) => ({
      provenance: index === 0 || index === 3 ? 'structured_tool_call'
        : index === 1 || index === 4 ? provenance : index === 2 ? 'runtime_diagnostic'
          : index === 5 ? 'assistant_output' : 'human_message',
      source_origin: 'runtime_transcript', source_run_ref: sourceRun, observed_at: observed,
    }))
  }
  const directions = (request: any) => request.messages.filter((message: any) =>
    message.content?.includes('Earlier failed attachment reads (observed'))

  it('S1 preserves the old carrier order and gives one dated freshness direction without forcing a read', async () => {
    prior()
    const frozen = JSON.stringify(harness.transcriptMessages.slice(0, 6))
    replyThenSilence('', [chatReplyTurn('freshness-reply', 'Which part should I remember?')])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    const request = harness.chatCompletionWithTools.mock.calls[0][0]
    expect(directions(request)).toHaveLength(1)
    expect(directions(request)[0].content).toContain(observed)
    expect(directions(request)[0].content).toContain('otherwise omit that claim')
    expect(JSON.stringify(harness.transcriptMessages.slice(0, 6))).toBe(frozen)
    expect(harness.log.filter(entry => entry.startsWith('executeTool:'))).toEqual(['executeTool:chat_message_create'])
  }, 120000)

  it('S3 leaves a current-turn failure reportable without calling it historical', async () => {
    prior(`agent_session_run:${RUN_ID}`)
    replyThenSilence('', [chatReplyTurn('current-failure', 'The current authorized read failed.')])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(directions(harness.chatCompletionWithTools.mock.calls[0][0])).toHaveLength(0)
    expect(harness.deliveredChatContent).toContain('The current authorized read failed.')
  }, 120000)

  it('S3 ignores a failure-shaped payload without structured-result provenance', async () => {
    prior(oldRun, 'human_message')
    harness.transcriptMessages = [harness.transcriptMessages[1], harness.transcriptMessages[6]]
    harness.transcriptMetadata = [harness.transcriptMetadata[1], harness.transcriptMetadata[6]]
    replyThenSilence('', [chatReplyTurn('untrusted-failure', 'What would you like to know?')])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(directions(harness.chatCompletionWithTools.mock.calls[0][0])).toHaveLength(0)
  }, 120000)

  it('S3 adds nothing to a fresh turn without a prior failed read', async () => {
    replyThenSilence('', [chatReplyTurn('fresh-question', 'Here is the answer.')])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(directions(harness.chatCompletionWithTools.mock.calls[0][0])).toHaveLength(0)
    expect(harness.log.filter(entry => entry.startsWith('executeTool:'))).toEqual(['executeTool:chat_message_create'])
  }, 120000)
})


describe('T. current indexed read reply directions', () => {
  const direction = 'Every amount or date, including opening totals, rates and calculation inputs, needs its supplying page.'
  const index = { scope: 'returned_text_range', pages: [{ page_number: 1, amounts: ['120 EUR'], dates: [], positions: [] }] }
  const detail = { domain: 'document', read_mode: 'detail', record_ref: 'asset:fixture' }
  const asset = { capability_id: 'sara.asset.text.read', mode: 'read', entity: 'asset', asset_id: '88888888-8888-4888-8888-888888888888' }
  const directions = (messages: any[]) => messages.filter(message => message.content?.includes(direction))
  const seed = (shape: 'asset' | 'native' | 'projected-batch', sourceRun = `agent_session_run:${RUN_ID}`,
    provenance = 'structured_tool_result', status = 'success') => {
    const payload = shape === 'asset' ? asset : shape === 'native' ? detail : { reads: [detail] }
    const result = shape === 'asset' ? { result: { records: [{ access: { page_fact_index: index } }] } }
      : shape === 'native' ? { records: [{ page_fact_index: index }] }
        : { reads: [{ status: 'success', result: { result: { document_view: true,
          records: [{ 'Page fact index': { ...index, pages: [{ Page: 'Page 1', Amounts: ['120 EUR'] }] } }] } } }] }
    harness.transcriptMessages = [
      { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [
        { tool_use_id: 'indexed-read', tool: shape === 'asset' ? 'connected_system_read' : 'workspace_read', payload },
      ] }) },
      { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
        { tool_use_id: 'indexed-read', tool: shape === 'asset' ? 'connected_system_read' : 'workspace_read', payload,
          result: JSON.stringify(result), status },
      ] }) },
      { role: 'user', content: 'Please explain the document.' },
    ]
    harness.transcriptMetadata = harness.transcriptMessages.map((_, i) => ({
      provenance: i === 0 ? 'structured_tool_call' : i === 1 ? provenance : 'human_message',
      source_origin: 'runtime_transcript', source_run_ref: sourceRun,
    }))
  }

  it.each(['asset', 'native', 'projected-batch'] as const)('delivers the direction for a trusted current %s index', async shape => {
    seed(shape)
    replyThenSilence('', [chatReplyTurn('indexed-reply', '120 EUR (page 1).')])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(directions(harness.chatCompletionWithTools.mock.calls[0][0].messages)).toHaveLength(1)
    expect(harness.deliveredChatContent).toEqual(['120 EUR (page 1).'])
  }, 120000)

  it.each(['old-run', 'human', 'failed', 'no-index'] as const)('does not activate from %s data', async denied => {
    seed('native', denied === 'old-run' ? 'agent_session_run:77777777-7777-4777-8777-777777777777' : `agent_session_run:${RUN_ID}`,
      denied === 'human' ? 'human_message' : 'structured_tool_result', denied === 'failed' ? 'error' : 'success')
    if (denied === 'human') {
      harness.transcriptMessages = harness.transcriptMessages.slice(1)
      harness.transcriptMetadata = harness.transcriptMetadata.slice(1)
    }
    if (denied === 'no-index') harness.transcriptMessages[1].content = harness.transcriptMessages[1].content.replace('page_fact_index', 'source_text')
    replyThenSilence('', [chatReplyTurn('ordinary-reply', 'Here is the answer.')])
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(directions(harness.chatCompletionWithTools.mock.calls[0][0].messages)).toHaveLength(0)
  }, 120000)

  it('appends one direction for each MAIN after further reads and preserves the previous request prefix', async () => {
    seed('asset')
    const requests: any[][] = []
    harness.chatCompletionWithTools.mockImplementationOnce(async input => {
      requests.push(structuredClone(input.messages))
      expect(directions(input.messages)).toHaveLength(1)
      return { content: '', toolCalls: [searchTurn('further-read')], usage: { prompt_tokens: 7, completion_tokens: 3 } }
    }).mockImplementationOnce(async input => {
      requests.push(structuredClone(input.messages))
      expect(directions(input.messages)).toHaveLength(2)
      expect(input.messages.at(-1)?.content).toContain(direction)
      return { content: '', toolCalls: [chatReplyTurn('after-read-reply', '120 EUR (page 1).')],
        usage: { prompt_tokens: 9, completion_tokens: 4 } }
    })
    expect((await runToCompletion({ chatTurnId: TURN_ID })).status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(requests[1].slice(0, requests[0].length)).toEqual(requests[0])
    expect(harness.deliveredChatContent).toEqual(['120 EUR (page 1).'])
  }, 120000)
})
