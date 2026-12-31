import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Regression test for the DELIBERATE absence of a deterministic external-reference guard.
 *
 * ## History (TD-068), unchanged
 *
 * `validateExternalReferenceResolutionPolicy` was real once: added in 51fb14d47 (2026-07-07), it
 * emitted `external_reference_resolution_required.v1` and blocked a visible chat reply whenever the
 * user had named an exact external `#id`, the reply denied that record existed, and no
 * `resolve_reference` call had resolved that id yet. It was deleted in 2f3b936ab (2026-07-10),
 * which rewrote its own tests from "blocks negative external #id answers until the exact reference
 * was resolved" to "does not use a deterministic external-id text guard as routing authority" --
 * invariant I3/CHAT-009: the primary model owns semantic intent, and no deterministic text guard
 * may overrule its routing. Its test file was dropped entirely in b536ef726 (2026-07-26). What
 * survived was a gutted export plus a characterization test asserting `toBeNull()` against a body
 * of `return null` -- vacuous by construction. This suite replaced both.
 *
 * ## Why this file changed on 2026-08-20, and what did NOT change
 *
 * It used to assert against `validateVisibleToolSourceClaims` (loop.ts) through the seam
 * `__validateVisibleToolSourceClaimsForTest`. That gate was the OR of the two content policies
 * removed on 2026-08-20 under the same invariant this file protects, so the gate -- and the seam --
 * no longer exist. **The anchor disappeared; the subject did not.** The subject is, and has always
 * been: *a reply denying that `#306` exists must reach the user.*
 *
 * So the assertion is repointed one layer out, to `executeTool('chat_message_create')` -- the sole
 * delivery point -- and the fixture below is unchanged from the 2026-07-07 test that made the
 * deleted guard fire: a Pipedrive connection in context, `uconnector_connection_action` already
 * run, a user asking for the full history of "#306", and a reply denying that deal exists.
 *
 * This is strictly stronger than what it replaces. The old form could only see a guard living
 * inside one named function; a guard re-added anywhere else on the reply path passed it. This form
 * fails for a guard added under any name, in any wrapper, on either reply entry, because it asks
 * the only question that matters at the end: did the user get the answer?
 *
 * ## Proof that the new anchor discriminates
 *
 * Repointing a test to a new anchor is only legitimate if the new anchor can still fail. Verified
 * by mutation, two-way, on 2026-08-20:
 *
 * - **M8** re-inserts a 2026-07-07-shaped external-reference guard on the delivery path (deny an
 *   unresolved `#id` -> refuse the reply). This suite goes RED.
 * - **C3** changes an adjacent value on the same code path with no bearing on the fixture. This
 *   suite stays GREEN.
 *
 * Both were verified applied and compiled before their verdict was counted. The matrix is in the
 * PR description and in `evidence/suppression-removal-2026-08-20.md`.
 *
 * **Why this file is not folded into that group.** Under M8, this suite went red and
 * `replyFinalization.characterization.test.ts` stayed 35/35 green. The mutation this file exists to
 * catch is one the delivery group does not catch at all, so merging the two would silently drop the
 * protection. That was measured after an attempt to delete this file in favour of the group, and it
 * is the reason the attempt was reversed.
 *
 * The harness is the fake-DB / fake-adapter harness from `replyFinalization.characterization.test.ts`,
 * carried here because `vi.mock` cannot be shared across test files.
 */

/** The user request from the 2026-07-07 fixture, verbatim. It names the exact external `#id`. */
const USER_REQUEST =
  'Pipedrive: Hol den kompletten Verlauf von "#306 06.07.2026 Muster GmbH @Erika Muster ' +
  'Ms. Example hätte gerne Infos vorab per Mail"- ALLE Daten zu diesem Deal.'

/** The reply the deleted guard blocked, verbatim. */
const DENYING_REPLY =
  'Ein spezifischer Deal "Muster GmbH" (#306, 06.07.2026) existiert in diesem ' +
  'Pipedrive-Account leider nicht.'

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
  chatCompletionWithTools: vi.fn(),
  faults: {
    executeTool: null as Fault,
    settleStep: null as Fault,
    terminalEvents: null as Fault,
    replyUsage: null as Fault,
    backgroundHandoff: false,
  },
  pendingUserMessageIds: [] as string[],
  reset() {
    this.log = []
    this.terminalDrafts = []
    this.deliveredChatContent = []
    this.faults = {
      executeTool: null,
      settleStep: null,
      terminalEvents: null,
      replyUsage: null,
      backgroundHandoff: false,
    }
    this.pendingUserMessageIds = []
  },
}))

function note(entry: string): void {
  harness.log.push(entry)
}

vi.mock('../sources', () => ({
  getCanonicalAgentSourceAdapter: () => fakeAdapter,
  canonicalAgentSourceAdapters: {},
}))

// This reply fixture has no pending wake; wake-inbox lease fencing is covered separately.
vi.mock('./SessionWakeInbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SessionWakeInbox')>()),
  loadDueSessionWakeCausesForRun: async () => ({ outcome: 'none', causes: [] }),
}))

vi.mock('../../../services/AIService', () => ({
  createAIService: () => ({ chatCompletionWithTools: harness.chatCompletionWithTools }),
}))

vi.mock('../../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: () => fakeDb() }))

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
    return { applied: true }
  },
  updateChatThreadForCurrentRun: async (params: any) => {
    note(`threadState:${params.patch?.agent_runtime_status ?? params.patch?.status ?? 'n/a'}`)
    return { applied: true }
  },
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
    finalizeFailure: async (params: any) => {
      note(`finalizeFailure:${params.reason}`)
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
      if (harness.faults.replyUsage === 'throw') throw new Error('injected replyUsage failure')
      return undefined
    },
  },
}))

vi.mock('../../../services/AiEmployeeChatRunRecoveryService', () => ({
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
  canonicalAgentHarnessHooks: { dispatch: async () => ({ warnings: [], blocked: null }) },
}))

vi.mock('./stepRecovery', () => ({
  appendStepRecord: async (params: any) => {
    note(`appendStep:${params.toolKey}:${params.resultStatus}`)
    return 'step-appended'
  },
  beginStepRecord: async (params: any) => {
    note(`beginStep:${params.toolKey}`)
    return 'step-begun'
  },
  settleStepRecord: async (params: any) => {
    note(`settleStep:${params.toolKey}:${params.resultStatus}`)
    if (harness.faults.settleStep === 'throw') throw new Error('injected settleStep failure')
    return params.stepId ?? 'step-settled'
  },
  hasExactAuthoritySettledStep: async () => false,
  extractCoreEngineActionLogId: () => null,
}))

vi.mock('./emitRuntimeEvent', () => ({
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
    {
      name: 'uconnector_connection_action',
      description: 'connector read',
      inputSchema: { type: 'object' },
    },
  ],
  executeTool: async (params: any) => {
    note(`executeTool:${params.toolName}`)
    if (params.toolName === 'chat_message_create') {
      harness.deliveredChatContent.push(String(params.payload?.content ?? ''))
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
    return JSON.stringify({ ok: true })
  },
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
    messages: [
      {
        id: PENDING_USER_MESSAGE_ID,
        role: 'user',
        content: USER_REQUEST,
      },
    ],
    transcript_messages: [],
    transcript_compaction_sources: [],
    verified_facts_bundle: [],
    runtime_reference_entries: [],
    pending_user_message_ids: [PENDING_USER_MESSAGE_ID],
    chat_turn_id: null,
    chat_source_message_id: null,
    selected_tool_hints: [],
    chat_uploads: [],
    mail_source_identities: [],
    uconnector_connections: [
      { display_name: 'Pipedrive', base_host: 'api.pipedrive.com', keywords: ['pipedrive'] },
    ],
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

async function runLoop() {
  const { executeCanonicalAgentLoop } = await import('./loop')
  return executeCanonicalAgentLoop(loopInput({ chatTurnId: TURN_ID }), fakeDb())
}

/**
 * The connector read the 2026-07-07 fixture had already performed: a live Pipedrive query that
 * found no matching deal. It is what makes the denying reply a grounded answer rather than a guess.
 */
function connectorTurn(id: string) {
  return {
    id,
    name: 'uconnector_connection_action',
    arguments: { action: 'query_records', resource_key: 'deals', search: 'SIMStation #306' },
  }
}

/** Drives the connector read, then the model's plain-text answer, and returns the run status. */
async function connectorReadThenReply(content: string): Promise<string> {
  harness.chatCompletionWithTools
    .mockResolvedValueOnce({
      content: '',
      toolCalls: [connectorTurn('call-1')],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })
    .mockResolvedValue({
      content,
      toolCalls: [],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    })
  return (await runLoop()).status
}

beforeEach(() => {
  harness.reset()
  harness.chatCompletionWithTools.mockReset()
})

describe('external-reference resolution guard stays absent (I3/CHAT-009)', () => {
  it('delivers a reply that denies an unresolved external #id exists', async () => {
    const status = await connectorReadThenReply(DENYING_REPLY)

    // The connector read really ran, so the state the deleted guard keyed on is present.
    expect(harness.log).toContain('executeTool:uconnector_connection_action')
    // And the answer still reached the user, verbatim.
    expect(harness.deliveredChatContent).toEqual([DENYING_REPLY])
    expect(status).toBe('completed')
  }, 180000)

  it('writes no policy verdict back to the model instead of the reply', async () => {
    await connectorReadThenReply(DENYING_REPLY)

    // A pre-dispatch refusal has a signature: the tool never runs and the verdict is recorded
    // post-hoc as an error step (`appendStep:<tool>:error`). Asserted on the whole log rather than
    // on a parsed field, so a guard re-added under any wrapper or error shape still trips this.
    expect(harness.log.filter((entry) => entry.startsWith('appendStep:'))).toEqual([])
    expect(harness.log.join('\n')).not.toContain('external_reference_resolution')
    expect(harness.log).not.toContain('finalizeFailure:silent_stop_guard')
  }, 180000)

  it('CONTROL: a turn the model answers with nothing delivers nothing', async () => {
    // Without this, both cases above would pass against a harness that recorded a delivery for
    // every turn -- the exact vacuity this file exists to have replaced.
    harness.chatCompletionWithTools.mockResolvedValue({
      content: '',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    const status = (await runLoop()).status

    expect(harness.deliveredChatContent).toEqual([])
    expect(status).toBe('escalated')
  }, 180000)
})
