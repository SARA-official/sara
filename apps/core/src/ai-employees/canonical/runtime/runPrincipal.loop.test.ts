import * as promptCompaction from './loopPromptCompaction'
import * as toolSchemaProjection from './toolSchemaProjection'
import { fromNativeToolDefinitions } from '../../../ai-runtime/messages'
import { canonicalJson } from '../../../toolbroker/capabilities/CapabilityGraphContracts'
import { CHAT_REPLY_CITATION_CONTRACT } from './chatSourceAttachment'
import { READ_COVERAGE_INSTRUCTION_REVISION } from '../../../toolbroker/ReadCoverageModelView'
import { createHash } from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolBrokerError } from '../../../toolbroker/errors/ToolBrokerError'
import { canonicalAgentToolSchemas } from '../tools'
import { formatToolBrokerError } from '../tools/executor/toolBrokerTools'
import { principalMailRefusal, recordPrincipalMailRead } from '../tools/executor/principalMailExposure'
import { computeCanonicalCoreEngineIdempotencyKey } from '../tools/executor/shared'
import { RunLeaseLostError, RunLeaseService } from './RunLeaseService'
import { markStepTiming, timeStepAwait, withStepTimings } from './stepTimings'
import { canonicalAgentHarnessHooks } from '../../../toolbroker/harness/CanonicalAgentHarnessHooks'
import { CanonicalAgentUserCancelledError } from './loopLifecycle'
import * as loopLifecycle from './loopLifecycle'
import * as schemaReadiness from './schemaReadiness'
import { ProviderVisiblePartialError, ProviderVisiblePartialRecoveryError } from '../../../ai-runtime/gateway/types'
import { OPEN_CHAT_READ_STATE } from './loopToolSupport'
import { testResolvedProfile } from '../../../ai-runtime/testHelpers'
import { bindChatCapacityWire, countNativeChatCapacityInput } from './contextBudget'
import { estimateChatImageTokens } from './compactInput'
import { ProviderCallError } from '../../../ai-runtime/gateway/ProviderClientDispatcher'

/** The acting user the real loop hands to tools is an auth id. A task knows its human only as a
 * `user_profiles` row; the loop must act as that row's `user_id`, never as its profile `id`.
 * Drives the real loop with the source/DB double from choreCompletion.characterization.test.ts. */

const CHORE_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const PROFILE_ID = '66666666-6666-4666-8666-666666666666'
const AUTH_ID = '77777777-7777-4777-8777-777777777777'
const DISPATCH_ID = '88888888-8888-4888-8888-888888888888'
const HAT_ID = '99999999-9999-4999-8999-999999999999'

describe('S31 Chat capacity admission', () => {
  const route = { provider: 'tokenplan', model: 'deepseek-v4.1-flash-1017', protocol: 'openai_chat_completions' }
  const toolsJson = '[{"type":"function"}]'
  const system = JSON.stringify({ role: 'system', content: 'System' })
  const prefix = JSON.stringify({ role: 'user', content: 'Prior native text' })
  const replaced = JSON.stringify({ role: 'assistant', content: 'Prior suffix' })
  const suffix = [
    JSON.stringify({ role: 'assistant', content: 'Changed suffix' }),
    JSON.stringify({ role: 'user', content: 'Änderung 🧪' }),
  ]
  const current = { ...route, toolsJson, messages: [system, prefix, ...suffix] }
  const recorded = { model: route.model, protocol: route.protocol, tools_json: toolsJson,
    messages_json: [system, prefix, replaced].map(segment => ({ segments: [segment], images: [] })) }

  it('charges measured input once, and exact UTF-8 bytes from the first changed native message', () => {
    const accepted = bindChatCapacityWire(recorded, route, 251_641)
    expect(countNativeChatCapacityInput(1_040_000, current, accepted)).toEqual({
      inputTokens: 251_641 + Buffer.byteLength(',' + suffix.join(','), 'utf8'),
      source: 'provider_usage_plus_utf8_suffix',
    })
    expect(countNativeChatCapacityInput(947_500, { ...current, messages: [system, prefix, replaced] }, accepted))
      .toEqual({ inputTokens: 251_641, source: 'provider_usage_plus_utf8_suffix' })
  })

  it('does not reuse the previous measured prefix when the native contract changes or contains an image', () => {
    const accepted = bindChatCapacityWire(recorded, route, 251_641)
    const fullByteCount = { inputTokens: 1_040_000, source: 'serialized_utf8_bytes' }
    for (const changed of [
      { ...current, provider: 'deepseek' }, { ...current, model: 'other' },
      { ...current, protocol: 'deepseek_chat_completions' }, { ...current, toolsJson: '[]' },
      { ...current, systemJson: '"changed instructions"' },
      { ...current, messages: [...current.messages, JSON.stringify({ role: 'developer', content: 'New policy' })] },
    ]) expect(countNativeChatCapacityInput(1_040_000, changed, accepted)).toEqual(fullByteCount)
    const imageWire = { ...recorded, messages_json: [{ segments: ['before', 'after'], images: [{}] }] }
    expect(bindChatCapacityWire(imageWire, route, 251_641)).toBeNull()
    expect(countNativeChatCapacityInput(1_040_000, current, null)).toEqual(fullByteCount)
  })
})

describe('S34 Chat capacity estimate', () => {
  it('charges provider visual patches independently of image encoding', () => {
    expect(estimateChatImageTokens('tokenplan', 'qwen3.8-flash', 1024, 1024)).toBe(1026)
    expect(estimateChatImageTokens('qwen', 'qwen3.8-flash', 512, 512)).toBe(258)
    expect(estimateChatImageTokens('deepseek', 'deepseek-flash', 4000, 4000)).toBe(994)
    expect(estimateChatImageTokens('anthropic', 'claude-haiku-4-5', 1000, 1000)).toBe(1296)
    expect(estimateChatImageTokens('openai', 'gpt-4o', 1024, 1024)).toBe(765)
    expect(estimateChatImageTokens('tokenplan', 'unknown-vision-model', 1024, 1024)).toBeNull()
  })


})

type AcknowledgeWakeCausesInput = Parameters<
  typeof import('./SessionWakeInbox').acknowledgeSessionWakeCausesForDurableRunOutcome
>[0]

const harness = vi.hoisted(() => ({
  executeTool: vi.fn(),
  claimRepair: null as null | ((db: unknown, input: any) => Promise<any>),
  chatSourceMessageId: null as string | null,
  allowChatReplyCheckpoint: false,
  knowledgeSupplement: null as any,
  prepareAgentJournalMeta: vi.fn(),
  runtimeEvents: vi.fn(),
  pendingChatWrite: vi.fn(),
  checkpointRead: vi.fn(),
  checkpointWrites: vi.fn(),
  runtimeEventGroups: vi.fn(),
  chatCompletionWithTools: vi.fn(),
  appendStepRecord: vi.fn(),
  beginStepRecord: vi.fn(),
  settleStepRecord: vi.fn(),
  terminalRunWrites: vi.fn(),
  sessionUpdates: vi.fn(),
  choreWrites: vi.fn(),
  choreStatus: 'pending',
  failures: 0,
  failureFingerprint: null as string | null,
  returnSessionOnLockedRead: false,
  currentInteraction: null as null | Record<string, unknown>,
  principal: undefined as undefined | null | { authUserId: string; profileId: string | null },
  principalRefusal: null as string | null,
  mailAccessRefusal: null as string | null,
  workingNoteFreshChatContext: false,
  workingNoteForeignInitialMessage: null as string | null,
  workingNoteUtilityWire: false,
  workingNoteMutateWireAfterFirstMain: false,
  workingNoteRetainedWire: false,
  utilityGenerate: vi.fn(),
  readBundleCommittedFeedback: vi.fn(),
  calendarCoverageReview: false,
  calendarReviewGenerate: vi.fn(),
  calendarReviewSource: vi.fn(),
  includeCalendarWorkspaceRead: false,
  frozenWireRow: null as null | Record<string, any>,
  frozenWireInsertConflict: false,
  frozenWireWinnerReads: vi.fn(),
  frozenWireArchives: vi.fn(),
  pinnedConnections: [] as any[],
  selectRows: {} as Record<string, unknown[]>,
  toolDefinitionSequence: null as any[] | null,
  toolDefinitionSequenceIndex: 0,
  toolScopeRefreshes: [] as Array<{
    values: Record<string, unknown>
    where: unknown[][]
    returnedRow: unknown
  }>,
  toolScopeEvents: [] as string[],
  toolScopeRefreshReturnsNoRow: false,
  initialRunToolScopeSnapshot: null as Record<string, unknown> | null,
  chatUploads: [] as Array<Record<string, unknown>>,
  includeWorkspaceReadTool: false,
  includeTaskResultCreate: false,
  readImageForModel: vi.fn(),
  aiServiceConfig: null as any,
  modelRuntime: {
    provider: 'deepseek',
    model: 'chat',
    maxTokens: 4096,
    provider_name: 'deepseek',
    apiKey: 'test-key',
    baseURL: '',
  } as any,
  resolvedRuntimeProfile: null as any,
  readChatTurnModel: vi.fn(),
  resolveModelForUser: vi.fn(),
  sourceType: 'task' as 'task' | 'research' | 'chat',
  chatCodePolicyText: 'system prompt',
  claimedSubprocessResultInputs: undefined as Array<Record<string, unknown>> | undefined,
  claimedSessionVersion: 2,
  claimedTurn: null as Record<string, unknown> | null,
  taskStatus: 'todo' as 'todo' | 'in_progress' | 'review' | 'blocked' | 'done',
  taskResults: [] as Array<Record<string, unknown>>,
  terminalRunWriteRefusesRepeat: false,
  researchResultCommits: vi.fn(),
  researchTerminalizationStarted: false,
  wakeCauses: [] as any[],
  workGateReadiness: vi.fn(),
  loadWakeCauses: vi.fn(),
  acknowledgeWakeCauses: vi.fn(async (_input: AcknowledgeWakeCausesInput) => ({
    outcome: 'acknowledged',
    causeIds: [],
  })),
}))

vi.mock('../../../config/env-loader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/env-loader')>()),
  loadEnv: () => ({ NODE_ENV: 'test' }),
}))

vi.mock('../sources', () => ({
  getCanonicalAgentSourceAdapter: () => fakeAdapter,
  canonicalAgentSourceAdapters: {},
}))

vi.mock('../../../coreengine/workGatesPersistencePorts', () => ({
  loadCoreEngineTaskSessionWorkGateReadiness: (...args: any[]) =>
    harness.workGateReadiness(...args),
}))

// Principal tests exercise tool authority, not wake recovery; this fixture has no pending wake.
vi.mock('./SessionWakeInbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SessionWakeInbox')>()),
  loadDueSessionWakeCausesForRun: (...args: any[]) => {
    harness.loadWakeCauses({ args, causeCount: harness.wakeCauses.length })
    return harness.wakeCauses.length
      ? Promise.resolve({ outcome: 'ready', causes: harness.wakeCauses })
      : Promise.resolve({ outcome: 'none', causes: [] })
  },
  acknowledgeSessionWakeCausesForDurableRunOutcome: harness.acknowledgeWakeCauses,
}))

vi.mock('../../../services/AIService', () => ({
  createAIService: (config: any) => {
    harness.aiServiceConfig = config
    return { chatCompletionWithTools: harness.chatCompletionWithTools }
  },
}))

vi.mock('../../../ai-runtime/gateway/AIModelGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../ai-runtime/gateway/AIModelGateway')>()
  return {
    ...actual,
    AIModelGateway: class extends actual.AIModelGateway {
      async generate(input: any) {
        if (harness.calendarCoverageReview && input.runtime_context?.metadata?.utility === 'calendar_coverage_review') {
          return harness.calendarReviewGenerate(input)
        }
        return harness.workingNoteUtilityWire
          ? harness.utilityGenerate(input)
          : super.generate(input)
      }
    },
  }
})

vi.mock('../../../services/chat/chatSemanticMessages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/chat/chatSemanticMessages')>()
  const sharedVoice = await import('../sharedVoice')
  return {
    ...actual,
    generateChatCalendarCoverageHint: async (db: any, input: any) => {
      if (!harness.calendarCoverageReview) return actual.generateChatCalendarCoverageHint(db, input)
      const request = await harness.calendarReviewSource(db, input)
      if (!request?.content) return null
      await input.beforeDispatch?.()
      return harness.calendarReviewGenerate(input)
    },
    generateChatTurnFeedback: async (db: any, input: any) => {
      if (!harness.workingNoteUtilityWire) return actual.generateChatTurnFeedback(db, input)
      const messages = [
        {
          role: 'system' as const,
          content: [{ type: 'text' as const, text:
            sharedVoice.renderSharedSaraVoicePrefix(input.ownerSystemPromptPrefix ?? '') +
            'Return the structured current-turn understanding.' }],
        },
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: JSON.stringify({
            language_preferences: {},
            authenticated_user: {
              auth_user_id: input.userId,
              display_name: null,
              full_name: null,
            },
            history_context: {
              loaded: false,
              reason: 'signal_only_stage; normal MAIN retains complete canonical history',
            },
            social_reply_allowed: false,
            pending_response_context: false,
            has_context_references: false,
            fresh_request: 'hi',
            preceding_response_offer: null,
            main_work_capabilities: {
              governed_reads: ['user_mail', 'calendar', 'contacts', 'documents'],
              scope: 'authenticated user permissions',
              conversation_history_is_not_source_inventory: true,
            },
            current_turn_response_language_authority:
              sharedVoice.currentTurnResponseLanguageAuthority(),
          }) }],
        },
      ]
      const reply = await harness.utilityGenerate({ messages, workload: 'chat.utility' })
      return JSON.parse(reply.final_text)
    },
  }
})

vi.mock('../../../db/repositories/agentSession', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../db/repositories/agentSession')>()
  return {
    ...actual,
    writeCanonicalChatReplyCheckpoint: (scope: any, input: any) =>
      harness.allowChatReplyCheckpoint
        ? Promise.resolve({ rows: [{ id: 'checkpoint-step' }] }) as any
        : actual.writeCanonicalChatReplyCheckpoint(scope, input),
  }
})

vi.mock('../../../services/ProactiveSourceClaimJudgment', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../services/ProactiveSourceClaimJudgment')>()
  return {
    ...actual,
    repairChatSourceClaims: async (db: any, input: any) =>
      harness.claimRepair ? harness.claimRepair(db, input) : actual.repairChatSourceClaims(db, input),
  }
})

vi.mock('../../../services/AssetService', () => ({
  AssetService: class {
    readImageForModel(...args: any[]) {
      return harness.readImageForModel(...args)
    }
  },
}))

vi.mock('../../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => fakeDb(),
}))

vi.mock('../../../db/connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../db/connection')>()),
  resolveTenantConnection: () => fakeDb(),
}))

vi.mock('../../../services/AgentRuntimeService', () => ({
  agentRuntimeService: {
    resolveAgentModelRuntime: async () => harness.modelRuntime,
    resolveAgentModelRuntimeForUser: (...args: any[]) => harness.resolveModelForUser(...args),
    resolveAgentModelRuntimeForDispatch: async () => harness.modelRuntime,
  },
}))

vi.mock('../../../ai-runtime/RuntimeProfileResolverFacade', () => ({
  resolveRuntimeProfile: async () => harness.resolvedRuntimeProfile,
}))

vi.mock('../../../coreengine/coreEngine', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../coreengine/coreEngine')>()),
  prepareCanonicalChatJournalMeta: (...args: unknown[]) => harness.prepareAgentJournalMeta(...args),
}))

vi.mock('../../../services/chat/ChatKnowledgeSupplement', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../services/chat/ChatKnowledgeSupplement')>()
  return { ...actual, createChatKnowledgeSupplement: (...args: Parameters<typeof actual.createChatKnowledgeSupplement>) =>
    harness.knowledgeSupplement ?? actual.createChatKnowledgeSupplement(...args) }
})

vi.mock('../../../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ canonicalAgentContextHost: harness.knowledgeSupplement ? {} : null }),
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
  readChatTurnModel: (...args: any[]) => harness.readChatTurnModel(...args),
  ChatTurnLifecycleService: class {
    async claimRun() {
      return {
        kind: 'claimed',
        sessionVersion: harness.claimedSessionVersion,
        ...(harness.claimedTurn ? { turn: harness.claimedTurn } : {}),
        ...(harness.claimedSubprocessResultInputs === undefined
          ? {}
          : { subprocessResultInputs: harness.claimedSubprocessResultInputs }),
      }
    }
    async dispatchNext() {
      return undefined
    }
    async publishUnderstanding() {
      return undefined
    }
  },
  chatTurnLifecycleService: {
    claimRun: async () => ({
      kind: 'claimed',
      sessionVersion: harness.claimedSessionVersion,
      ...(harness.claimedTurn ? { turn: harness.claimedTurn } : {}),
      ...(harness.claimedSubprocessResultInputs === undefined
        ? {}
        : { subprocessResultInputs: harness.claimedSubprocessResultInputs }),
    }),
    finalizeFailure: async () => ({ kind: 'finalized' }),
    dispatchNext: async () => undefined,
    markBackgroundDependency: async () => undefined,
    updateReplyUsage: async () => undefined,
    readCommittedTurnFeedback: (...args: any[]) => harness.readBundleCommittedFeedback(...args),
  },
}))

vi.mock('../../../services/AiEmployeeChatRunRecoveryService', () => ({
  isChatContextCapacityFailure: () => false,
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
  beginStepRecord: async (identity: any) => {
    harness.beginStepRecord(identity)
    return 'step-begun'
  },
  settleStepRecord: async (params: any) => {
    harness.settleStepRecord(params)
    return params.stepId ?? 'step-settled'
  },
  hasExactAuthoritySettledStep: async () => false,
  extractCoreEngineActionLogId: () => null,
}))

vi.mock('./emitRuntimeEvent', () => ({
  // The production loop now enqueues Chat bookkeeping before its existing flush barriers.
  // Keep that persistence adapter isolated, as in replyFinalization.characterization.test.ts.
  createChatRuntimeEventBuffer: () => ({
    append: () => undefined, deferBrokerEvent: () => undefined, deferChatWorkingState: () => undefined,
    brokerSessionBookkeeping: { append: () => undefined, beforeResult: async () => undefined, pending: () => [] },
    flush: async () => undefined,
  }),
  enqueueChatRuntimeEvents: async (drafts: any[]) => { await harness.runtimeEventGroups(drafts) },
  flushChatRuntimeBookkeeping: async () => 0,
  createRuntimeEventFanoutErrorReporter: () => () => undefined,
  createTerminalRuntimeEventWriter: () => async () => undefined,
  emitAnyRuntimeEvent: async (draft: any) => { await harness.runtimeEvents(draft) },
  emitRuntimeEvents: async (drafts: any[]) => { await harness.runtimeEventGroups(drafts); return [] },
  fanoutRuntimeEvent: async () => undefined,
  persistRuntimeEventInTransaction: async (_db: any, draft: any) => ({ event: draft }),
  runtimeEventDedupId: (...parts: unknown[]) => parts.join(':'),
}))

vi.mock('./DeferredChatWorkingState', async importOriginal => ({
  ...await importOriginal<typeof import('./DeferredChatWorkingState')>(),
  emitChatWorkingStateEvents: async () => undefined,
}))

vi.mock('./runTerminalGuards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runTerminalGuards')>()),
  readRunCancellationState: async () => ({ cancelled: false, stopReason: null, finishedAt: null }),
  reportRefusedDoubleTerminalization: () => undefined,
  writeRunTerminalState: async (params: any) => {
    harness.terminalRunWrites(params)
    if (harness.terminalRunWriteRefusesRepeat && harness.terminalRunWrites.mock.calls.length > 1) {
      throw Object.assign(new Error('Run is already terminal.'), {
        name: 'RunAlreadyTerminalError',
        code: 'RUN_ALREADY_TERMINAL',
      })
    }
    return { applied: true }
  },
}))

vi.mock('./runtimeEventDualWrite', () => ({
  createRuntimeEventDualWriteFanout: () => ({ publish: async () => undefined }),
}))

vi.mock('./CommandInbox', () => ({
  buildRedirectCurrentRunTranscript: () => [],
  // A task run crosses the redirect / subprocess-result boundary each iteration; nothing waits.
  consumeRedirectCurrentRunCommands: async () => ({ outcome: 'none', commands: [], events: [] }),
  withPendingRunInputTerminalFence: async (params: any) => ({
    outcome: 'terminalized',
    value: await params.terminalize(params.db),
  }),
}))

vi.mock('../subprocess/resultPendingInput', async (importOriginal) => {
  const original = await importOriginal<typeof import('../subprocess/resultPendingInput')>()
  return {
    ...original,
    consumeSubprocessResultPendingInputs: async () => ({ outcome: 'none', inputs: [] }),
  }
})

vi.mock('../subprocess/childTerminalization', async (importOriginal) => {
  const original = await importOriginal<typeof import('../subprocess/childTerminalization')>()
  return {
    ...original,
    commitResearchChildTerminalResult: async (input: unknown) => {
      harness.researchResultCommits(input)
      harness.researchTerminalizationStarted = true
      return {
        terminalStatus: (input as { terminalStatus: string }).terminalStatus,
        resultId: 'research-result-1',
      }
    },
  }
})

vi.mock('../subprocess/resultDelivery', () => ({
  processDueSubprocessResultDeliveries: async () => ({ errors: 0, retried: 0 }),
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
  sourceType: 'task',
  loadContext: async (input: any) => {
    const loaded = harness.sourceType === 'research' ? buildResearchContext() : buildContext()
    if (!harness.workingNoteFreshChatContext) return loaded
    const sourceMessageId = input.chatSourceMessageId
    const turnId = input.chatTurnId
    const feedbackInput = {
      ownerSystemPromptPrefix: '', tenantId: TENANT_ID, threadId: CHORE_ID,
      turnId, userMessageId: sourceMessageId, userId: AUTH_ID, agentId: AGENT_ID,
      sessionId: SESSION_ID, turnCreatedAt: new Date('2026-10-20T20:00:00Z'),
      allowSocialReply: true, socialContextPending: false,
    }
    return {
      ...loaded,
      chat_turn_id: turnId,
      chat_source_message_id: sourceMessageId,
      messages: [{
        id: sourceMessageId,
        thread_id: CHORE_ID,
        role: 'user',
        content: harness.calendarCoverageReview ? 'Wann ist der nächste Jour Fixe?' : 'hi',
        ai_context_enabled: true,
        created_at: new Date('2026-10-20T20:00:00Z'),
      }],
      transcript_compaction_sources: [{
        message_index: 0,
        source_identity: `chat_message:${sourceMessageId}`,
        origin: 'persisted_chat_message',
        provenance: 'user_authored',
      }],
      conversation_files: {
        status: 'available',
        files: [],
        unavailable_reference_count: 0,
      },
      presentation_templates: { status: 'unavailable', templates: [] },
      uconnector_connections_load_state: { status: 'loaded' },
      ...(harness.workingNoteUtilityWire && input.evaluateChatFeedback ? {
        chat_feedback_input: feedbackInput,
        chat_feedback_result: import('../../../services/chat/chatSemanticMessages').then(module =>
          module.generateChatTurnFeedback(fakeDb(), feedbackInput)).catch(() => ({ kind: 'unavailable' as const })),
      } : {}),
      ...(harness.workingNoteRetainedWire ? {
        sent_transcript_checkpoint: {
          owner_prefix: '',
          covered_messages: [],
          tools: [],
          messages: [],
          message_metadata: [],
        },
      } : {}),
    }
  },
  renderPrompt: () => harness.workingNoteFreshChatContext
    ? `${harness.chatCodePolicyText}\n# Capabilities and context\nCORE-ONLY CURRENT TURN CONTEXT`
    : harness.chatCodePolicyText,
  getToolDefinitions: () => {
    if (harness.toolDefinitionSequence) {
      const index = Math.min(
        harness.toolDefinitionSequenceIndex++,
        harness.toolDefinitionSequence.length - 1
      )
      return harness.toolDefinitionSequence[index]
    }
    return harness.sourceType === 'research'
      ? [
          { name: 'connected_system_read', description: 'read', inputSchema: { type: 'object' } },
          {
            name: 'research_result_submit',
            description: 'submit structured result',
            inputSchema: { type: 'object' },
          },
        ]
      : [
          { name: 'chat_message_create', description: 'reply', inputSchema: { type: 'object' } },
          {
            name: 'crm_contact_search_text',
            description: 'search',
            inputSchema: { type: 'object' },
          },
          {
            name: 'task_delegate_employee',
            description: 'delegate',
            inputSchema: { type: 'object' },
          },
          {
            name: 'task_comment_create',
            description: 'comment',
            inputSchema: { type: 'object' },
          },
          { name: 'task_status_move', description: 'move status', inputSchema: { type: 'object' } },
          ...(harness.includeTaskResultCreate
            ? [
                {
                  name: 'task_result_create',
                  description: 'Persist a task result.',
                  inputSchema: { type: 'object' },
                },
              ]
            : []),
          ...(harness.sourceType === 'chat' && harness.includeCalendarWorkspaceRead
            ? [{ name: 'workspace_read', description: 'Read the authenticated calendar.', inputSchema: { type: 'object' } }]
            : []),
          ...(harness.sourceType === 'chat' && harness.includeWorkspaceReadTool
            ? [
                {
                  name: 'workspace_read',
                  description: 'Read one exact workspace document.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      domain: { type: 'string' },
                      answer_contract: { type: 'string' },
                      read_mode: { type: 'string' },
                      record_ref: { type: 'string' },
                      question: { type: 'string' },
                    },
                    required: ['domain', 'answer_contract', 'read_mode', 'record_ref', 'question'],
                    additionalProperties: false,
                  },
                },
              ]
            : []),
        ]
  },
  executeTool: harness.executeTool,
  buildInitialTranscript: () => [
    { role: 'user', content: harness.calendarCoverageReview ? 'Wann ist der nächste Jour Fixe?' : 'hi' },
    ...(harness.workingNoteForeignInitialMessage
      ? [{ role: 'user', content: harness.workingNoteForeignInitialMessage }]
      : []),
  ],
  injectHiddenFields: async () => ({}),
  finalizeNoToolTurn: async () => ({ kind: 'end_turn' }),
}

function buildContext(): any {
  const now = new Date()
  return {
    chore: { id: CHORE_ID, tenant_id: TENANT_ID, status: harness.choreStatus },
    agent: { id: AGENT_ID, name: 'SARA' },
    availableAgents: [],
    policy: null,
    task: {
      id: CHORE_ID,
      tenant_id: TENANT_ID,
      hat_id: HAT_ID,
      title: 'Chat thread',
      description: 'Chat thread',
      status: harness.taskStatus,
      priority: 'medium',
      created_at: now,
      updated_at: now,
      deleted_at: null,
    },
    currentInteraction: harness.currentInteraction,
    ...(harness.principal === undefined ? {} : { principal: harness.principal }),
    principalRefusal: harness.principalRefusal,
    mailAccessRefusal: harness.mailAccessRefusal,
    childTasks: [],
    subtasks: [],
    comments: [],
    history: [],
    results: harness.taskResults,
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
    chat_source_message_id: harness.chatSourceMessageId,
    selected_tool_hints: [],
    chat_uploads: harness.chatUploads,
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

function buildResearchContext(): any {
  const context = buildContext()
  return {
    ...context,
    loadedAt: new Date(),
    source: {
      session_type: 'research',
      source_entity_type: 'agent_subprocess_dispatch',
      source_entity_id: DISPATCH_ID,
    },
    dispatch: {
      id: DISPATCH_ID,
      tenant_id: TENANT_ID,
      owner_employee_id: AGENT_ID,
      root_session_id: SESSION_ID,
      parent_session_id: SESSION_ID,
      parent_run_id: RUN_ID,
      parent_step_id: '99999999-9999-4999-8999-999999999999',
      parent_tool_call_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      child_session_id: SESSION_ID,
      objective: 'Return the finding.',
      expected_output_schema_json: {
        type: 'object',
        required: ['finding'],
        properties: { finding: { type: 'string' } },
      },
      context_refs_json: [],
      evidence_refs_json: [],
      allowed_tools_json: ['connected_system_read'],
      budget_reserved_json: {
        input_tokens: 10,
        output_tokens: 10,
        tool_calls: 10,
        cost_micros: 10,
      },
      deadline_at: new Date(Date.now() + 600_000),
    },
    result: null,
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
    consecutive_failures: harness.failures,
    failure_fingerprint: harness.failureFingerprint,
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
    tool_scope_snapshot_json: harness.initialRunToolScopeSnapshot ?? {},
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
  let wireInsertAttempted = false
  const rowFor = (table: string) => {
    if (table === 'agent_session') {
      const row = sessionRow()
      return harness.researchTerminalizationStarted
        ? {
            ...row,
            active_run_id: RUN_ID,
            source_entity_type: 'agent_subprocess_dispatch',
            source_entity_id: DISPATCH_ID,
          }
        : row
    }
    if (table === 'agent_session_run') {
      const row = runRow()
      return harness.researchTerminalizationStarted ? { ...row, finished_at: new Date() } : row
    }
    if (table === 'agent_subprocess_result') return { id: 'research-result-1' }
    if (table === 'agent_session_context_block') return harness.frozenWireRow ?? {}
    return {}
  }
  const builder = (
    op: 'select' | 'write',
    table: string,
    locked = false,
    toolScopeRefresh: (typeof harness.toolScopeRefreshes)[number] | null = null
  ): any =>
    new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'values')
            return (values: any) => {
              if (table === 'agent_session_context_block' && values.block_type === 'chat_sent_transcript') {
                return { execute: async () => {
                  await harness.checkpointWrites(values)
                  return [rowFor(table)]
                } }
              }
              if (table === 'agent_session_pending_event' || table === 'agent_session_progress_event') {
                const query = builder(op, table, locked, toolScopeRefresh)
                const observed: any = new Proxy(query, { get(target, key) {
                  if (key === 'execute') return async () => {
                    await harness.pendingChatWrite(values)
                    return ['reply_delta', 'reply_stream_interrupted'].includes(values.event_payload?.kind) ? [{ wake: '' }] : []
                  }
                  if (key === 'returning' || key === 'onConflict') return () => observed
                  return Reflect.get(target, key)
                } })
                return observed
              }
              if (table === 'agent_session_context_block' && values.block_type === 'chat_frozen_wire_segment') harness.frozenWireArchives(structuredClone(values))
              if (table === 'agent_session_context_block' && values.block_type === 'chat_frozen_wire') {
                wireInsertAttempted = true
                harness.frozenWireRow = structuredClone(harness.frozenWireInsertConflict
                  ? { ...values, metadata: { ...values.metadata, tools_json: '[]' } } : values)
              }
              return builder(op, table, locked, toolScopeRefresh)
            }
          if (prop === 'set')
            return (values: any) => {
              const refresh =
                op === 'write' &&
                table === 'agent_session_run' &&
                Object.prototype.hasOwnProperty.call(values, 'tool_scope_snapshot_json')
                  ? { values, where: [], returnedRow: undefined }
                  : toolScopeRefresh
              if (refresh && refresh !== toolScopeRefresh) harness.toolScopeRefreshes.push(refresh)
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
              if (table === 'agent_session_context_block' && harness.frozenWireRow) {
                harness.frozenWireRow = { ...harness.frozenWireRow, ...structuredClone(values) }
              }
              return builder(op, table, locked, refresh)
            }
          if (prop === 'execute')
            return async () => {
              if (op === 'select') await harness.checkpointRead(table)
              return op === 'select' ? (harness.selectRows[table] ?? []) : [rowFor(table)]
            }
          if (prop === 'executeTakeFirst')
            return async () =>
              op === 'write' && table === 'agent_session_context_block' && wireInsertAttempted && harness.frozenWireInsertConflict
                ? undefined
                : toolScopeRefresh
                ? (() => {
                    toolScopeRefresh.returnedRow = harness.toolScopeRefreshReturnsNoRow
                      ? undefined
                      : { id: RUN_ID }
                    harness.toolScopeEvents.push('refresh')
                    return toolScopeRefresh.returnedRow
                  })()
                : op === 'select'
                  ? table === 'agent_session_pending_event'
                    ? harness.selectRows[table]?.[0]
                    : table === 'agent_session_run as run' && harness.selectRows[table]
                    ? harness.selectRows[table][0]
                    : table === 'agent_session_context_block' && harness.frozenWireRow
                    ? rowFor(table)
                    : harness.returnSessionOnLockedRead && table === 'agent_session' && locked
                    ? { ...rowFor(table), active_run_id: RUN_ID }
                    : table === 'agent_session' && harness.selectRows[table]
                    ? harness.selectRows[table][0]
                    : harness.researchTerminalizationStarted &&
                        ['agent_session', 'agent_session_run', 'agent_subprocess_result'].includes(
                          table
                        )
                      ? rowFor(table)
                      : undefined
                  : rowFor(table)
          if (prop === 'executeTakeFirstOrThrow') return async () => rowFor(table)
          if (prop === 'select') return (...args: unknown[]) => {
            if (table === 'agent_session_context_block' && args[0] === 'metadata') harness.frozenWireWinnerReads()
            return builder(op, table, locked, toolScopeRefresh)
          }
          if (prop === 'where')
            return (...args: unknown[]) => {
              toolScopeRefresh?.where.push(args)
              return builder(op, table, locked, toolScopeRefresh)
            }
          if (prop === '$if' && toolScopeRefresh)
            return (condition: boolean, callback: (query: any) => any) =>
              condition
                ? callback(builder(op, table, locked, toolScopeRefresh))
                : builder(op, table, locked, toolScopeRefresh)
          if ((prop === 'forUpdate' || prop === 'forNoKeyUpdate')) return () => builder(op, table, true, toolScopeRefresh)
          if (prop === 'then') return undefined
          return (..._args: unknown[]) => builder(op, table, locked, toolScopeRefresh)
        },
      }
    )
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'isTransaction') return false
        if (prop === 'connection') return () => ({ execute: async (callback: any) => {
          const pinned = fakeDb()
          harness.pinnedConnections.push(pinned)
          return callback(pinned)
        } })
        if (prop === 'transaction') return () => ({ execute: async (cb: any) => cb(fakeDb()) })
        if (prop === 'then') return undefined
        if (prop === 'selectFrom') return (table: string) => builder('select', table)
        if (prop === 'fn') return { countAll: () => ({ as: () => ({}) }) }
        return (table: string) => builder('write', table)
      },
    }
  )
}

function testWireMessage(message: any) {
  const text = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((part: any) => part?.type === 'text' ? part.text : '').join('')
      : ''
  return {
    role: message.role,
    content: text,
    ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    ...(message.toolCalls ? { tool_calls: message.toolCalls } : {}),
    ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.name ? { name: message.name } : {}),
  }
}

async function persistTestChatWire(input: any): Promise<void> {
  const wire = input.chatWire
  if (!wire) throw new Error('Expected the append-only Chat wire in this test.')
  if (!wire.toolsJson) await wire.freezeTools('[]')
  const messagesJson = (input.messages ?? [])
    .filter((message: any) => message.role !== 'system')
    .map((message: any) => ({
      segments: [JSON.stringify(testWireMessage(message))],
      images: [],
    }))
  await wire.persistPrefix({
    messagesJson,
    systemJson: JSON.stringify(input.systemPrompt ?? 'system prompt'),
    model: 'deepseek-v4-flash',
    protocol: 'deepseek_chat_completions',
  })
}

function loopInput(overrides: Record<string, unknown>): any {
  return {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    versionId: 'canonical',
    source: 'manual',
    requestedByUserId: null,
    triggerId: null,
    reason: 'test',
    overrideVersionId: null,
    ...overrides,
  }
}

const taskInput = {
  taskId: CHORE_ID,
  sourceType: 'task',
  sourceEntityType: 'task',
  sourceEntityId: CHORE_ID,
}
const choreInput = {
  choreId: CHORE_ID,
  sourceType: 'chore',
  sourceEntityType: 'ai_chore',
  sourceEntityId: CHORE_ID,
}
const researchInput = {
  taskId: null,
  sessionType: 'research',
  sourceType: 'research',
  sourceEntityType: 'agent_subprocess_dispatch',
  sourceEntityId: DISPATCH_ID,
}

function availableWorkGateReadiness(overrides: Record<string, unknown> = {}) {
  return {
    status: 'available',
    taskStatus: 'done',
    completionInput: { reviewerSeparationRequired: false },
    completion: {
      outcome: 'allowed',
      requestedTransition: 'done',
      blockerFingerprint: null,
      blockers: [],
      recommendedTools: [],
    },
    review: { required: false, current: true, state: null },
    ...overrides,
  }
}

let executeLoop: typeof import('./loop').executeCanonicalAgentLoop
// `./stepRecovery` is doubled for the loop; recovery itself is exercised on the real reconcilers.
let ActionLogStepReconciler: typeof import('./stepRecovery').ActionLogStepReconciler
let VersionFenceStepReconciler: typeof import('./stepRecovery').VersionFenceStepReconciler

beforeAll(async () => {
  executeLoop = (await import('./loop')).executeCanonicalAgentLoop
  const recovery = await vi.importActual<typeof import('./stepRecovery')>('./stepRecovery')
  ActionLogStepReconciler = recovery.ActionLogStepReconciler
  VersionFenceStepReconciler = recovery.VersionFenceStepReconciler
}, 120000)

async function runtimeFor(input: Record<string, unknown>): Promise<any> {
  harness.chatCompletionWithTools.mockResolvedValueOnce({
    content: '',
    toolCalls: [{ id: 'call-0', name: 'crm_contact_search_text', arguments: {} }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  })
  await executeLoop(loopInput(input), fakeDb())
  return harness.executeTool.mock.calls[0][0].runtime
}

describe('foreground MAIN incremental reply bridge', () => {
  const turnId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const sourceMessageId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
  const content = 'Eine freundliche 🙂 Nachricht beschreibt einen ganz normalen Gedanken ohne technische Kennungen und ohne Erfolgsaussagen. '
  const details = 'PRIVATE DETAILS stay with the canonical writer.'
  const input = () => loopInput({ sourceType: 'chat', sessionType: 'chat',
    sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
    chatTurnId: turnId, chatSourceMessageId: sourceMessageId, requestedByUserId: AUTH_ID })
  function foreground(actor = AUTH_ID, ids: { turnId?: string; sourceMessageId?: string } = {}) {
    const currentTurnId = ids.turnId ?? turnId
    const currentSourceMessageId = ids.sourceMessageId ?? sourceMessageId
    vi.spyOn(fakeAdapter, 'injectHiddenFields').mockResolvedValue({ thread_id: CHORE_ID })
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.claimedTurn = { id: currentTurnId, tenant_id: TENANT_ID, thread_id: CHORE_ID,
      requested_by_user_id: actor, user_message_id: currentSourceMessageId,
      created_at: new Date('2026-10-20T20:00:00Z'), agent_session_id: SESSION_ID, active_run_id: RUN_ID }
  }
  const reply = () => ({ content: '', toolCalls: [{ id: 'streamed-reply', name: 'chat_message_create',
    arguments: { content, details } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })

  it.each([false, true])('persists a scoped public delta before provider EOF and preserves final ownership (abort=%s)', async abort => {
    foreground()
    let finishProvider!: () => void, deltaPublished!: () => void
    const eof = new Promise<void>(done => { finishProvider = done })
    const firstDelta = new Promise<void>(done => { deltaPublished = done })
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => { rows.push(values) })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      expect(request.onStreamDelta).toBeTypeOf('function')
      expect(await request.onStreamDelta({ type: 'start', attemptId: 'provider-attempt' })).toBe(false)
      const released = await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content, details }) })
      expect(released).toBe(true)
      deltaPublished()
      await eof
      if (abort) throw new ProviderVisiblePartialError(new Error('body aborted after visible output'))
      return reply()
    })
    let finished = false
    const pending = executeLoop(input(), fakeDb()).finally(() => { finished = true })
    await firstDelta
    const delta = rows.find(row => row.event_payload?.kind === 'reply_delta')
    expect(delta).toBeDefined()
    expect(delta.tenant_id).toBe(TENANT_ID)
    expect(delta.processed_at).toBeInstanceOf(Date)
    expect(delta.event_payload).toMatchObject({ tenant_id: TENANT_ID, thread_id: CHORE_ID,
      chat_turn_id: turnId, user_message_id: sourceMessageId, session_id: SESSION_ID, run_id: RUN_ID,
      offset: 0, stream_id: `${RUN_ID}:provider-attempt:streamed-reply` })
    expect(content.startsWith(delta.event_payload.content)).toBe(true)
    expect(delta.event_payload.content).not.toContain('PRIVATE')
    expect(delta.event_payload.content.length).toBeGreaterThan(0)
    expect(harness.executeTool).not.toHaveBeenCalled()
    expect(harness.beginStepRecord).not.toHaveBeenCalled()
    expect(finished).toBe(false)
    finishProvider()
    const result = await pending
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    if (abort) {
      expect(writers).toHaveLength(0)
      expect(result.status).toBe('failed')
      const interrupted = rows.find(row => row.event_payload?.kind === 'reply_stream_interrupted')
      expect(interrupted.event_payload).toMatchObject({ stream_id: delta.event_payload.stream_id,
        offset: Array.from(delta.event_payload.content).length, stream_partial: true })
    } else {
      expect(writers).toHaveLength(1)
      expect(writers[0]![0].payload).toMatchObject({ content, details,
        thread_id: CHORE_ID, chat_turn_id: turnId, agent_session_id: SESSION_ID, agent_session_run_id: RUN_ID })
      expect(rows.some(row => row.event_payload?.kind === 'reply_stream_interrupted')).toBe(false)
    }
  })

  it('does not interrupt a committed reply when its subsequent step settlement loses the run lease', async () => {
    foreground()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => { rows.push(values) })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'committed-reply-attempt' })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content, details }) })).toBe(true)
      return reply()
    })
    const leaseLost = new RunLeaseLostError(RUN_ID)
    harness.settleStepRecord.mockImplementationOnce(() => { throw leaseLost })

    const result = await executeLoop(input(), fakeDb())

    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(harness.settleStepRecord).toHaveBeenCalledOnce()
    expect(harness.settleStepRecord.mock.calls[0][0]).toMatchObject({
      toolKey: 'chat_message_create', resultStatus: 'success',
    })
    expect(harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')).toHaveLength(1)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_interrupted')).toBe(false)
    expect(errors).toHaveBeenCalledWith('[Canonical agent runtime] Run failure entered finalization',
      expect.objectContaining({ original_error_code: 'RUN_LEASE_LOST' }))
    expect(result.status).toBe('failed')
  })

  it.each([
    { mode: 'recovered', memoryEnabled: false, checkpointFails: false },
    { mode: 'exhausted', memoryEnabled: false, checkpointFails: false },
    { mode: 'exhausted', memoryEnabled: true, checkpointFails: false },
    { mode: 'exhausted', memoryEnabled: true, checkpointFails: true },
  ] as const)('keeps visible prefix through canonical partial recovery ($mode, memory=$memoryEnabled, write failure=$checkpointFails)', async ({
    mode, memoryEnabled, checkpointFails,
  }) => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, {
      contextWindow: 1_000_000,
      preservesNativeToolTranscript: true,
    })
    let checkpointStoredAtDelivery: boolean | undefined
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    if (memoryEnabled) {
      harness.workingNoteFreshChatContext = true
      const loadContext = fakeAdapter.loadContext.bind(fakeAdapter)
      vi.spyOn(fakeAdapter, 'loadContext').mockImplementation(async (runInput: unknown) => ({
        ...await loadContext(runInput),
        chat_memory_pass_flags: { enabled: true, dry_run: false, catalog_variant: false },
      }))
      let checkpointStored = false
      harness.checkpointWrites.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => setImmediate(resolve))
        if (checkpointFails) throw new Error('checkpoint insert failed')
        checkpointStored = true
      })
      const executeTool = harness.executeTool.getMockImplementation()!
      harness.executeTool.mockImplementationOnce((...args) => {
        checkpointStoredAtDelivery = checkpointStored
        return executeTool(...args)
      })
    }
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => { rows.push(values) })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'interrupted-attempt' })
      await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'interrupted-call',
        name: 'chat_message_create', arguments: JSON.stringify({ content, details }) })
      const published = rows.find(row => row.event_payload?.kind === 'reply_delta').event_payload.content
      expect(content.startsWith(published)).toBe(true)
      const prepared = await request.visibleReplyRecovery.prepare()
      expect(prepared.prefix).toBe(published)
      expect(JSON.parse(prepared.message.content).visible_reply_prefix).toBe(published)
      if (mode === 'exhausted') throw new ProviderVisiblePartialRecoveryError(published, new Error('stream unavailable'))
      const recovered = { ...reply(), toolCalls: [{ ...reply().toolCalls[0], id: 'recovered-call' }] }
      await request.visibleReplyRecovery.validate(recovered.toolCalls, false)
      return recovered
    })
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).not.toBe('failed')
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    expect(writers).toHaveLength(1)
    const published = rows.find(row => row.event_payload?.kind === 'reply_delta').event_payload.content
    expect(writers[0][0].payload.content.startsWith(published)).toBe(true)
    if (mode === 'exhausted') expect(writers[0][0].payload.content).toMatch(/incomplete|unvollständig/)
    else expect(writers[0][0].payload.content).toBe(content)
    expect(rows.filter(row => row.event_payload?.kind === 'reply_delta')).toHaveLength(1)
    if (memoryEnabled) {
      expect(harness.checkpointWrites).toHaveBeenCalledOnce()
      expect(harness.checkpointWrites).toHaveBeenCalledWith(expect.objectContaining({
        tenant_id: TENANT_ID,
        session_id: SESSION_ID,
        metadata: expect.objectContaining({
          schema: 'sara.chat-sent-transcript.v1',
          thread_id: CHORE_ID,
          actor_user_id: AUTH_ID,
          source_message_id: sourceMessageId,
          run_ids: [RUN_ID],
          transcript_storage: expect.objectContaining({
            values: expect.objectContaining({ transcript_kind: 'logical_source_checkpoint' }),
          }),
        }),
      }))
      expect(checkpointStoredAtDelivery).toBe(!checkpointFails)
      if (checkpointFails) {
        expect(warnings).toHaveBeenCalledWith('[Canonical chat transcript]', expect.objectContaining({
          event: 'sent_transcript_checkpoint_failed', exact_replay_available: false,
        }))
      }
    } else if (mode === 'exhausted') {
      expect(harness.checkpointWrites).not.toHaveBeenCalled()
    }
  })

  it('appends the citation contract without changing the already built prompt prefix', async () => {
    foreground()
    const append = promptCompaction.pushDiagnosticMessage
    let proof: { before: string; after: string; systemBefore: string; systemAfter: string } | undefined
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    vi.spyOn(promptCompaction, 'pushDiagnosticMessage').mockImplementation((state, message) => {
      if (message !== CHAT_REPLY_CITATION_CONTRACT) return append(state, message)
      const length = state.messages.length
      const before = hash(state.messages), systemBefore = hash(state.systemPrompt)
      append(state, message)
      proof = { before, after: hash(state.messages.slice(0, length)), systemBefore, systemAfter: hash(state.systemPrompt) }
      expect(state.messages).toHaveLength(length + 1)
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      const contracts = request.messages.filter((message: any) => message.content.includes(CHAT_REPLY_CITATION_CONTRACT))
      expect(contracts).toHaveLength(1)
      expect(request.systemPrompt).not.toContain('Native workspace reply citations:')
      expect(JSON.stringify(request.tools)).not.toContain('Native workspace reply citations:')
      expect(contracts[0].content).toContain('knowledge_citations.sources')
      expect(contracts[0].content).toContain('atomic_window.sources')
      expect(contracts[0].content).toContain('chat_message_create.sources')
      expect(contracts[0].content).toContain('empty suggested_sources')
      return reply()
    })
    await executeLoop(input(), fakeDb())
    expect(proof).toBeDefined()
    expect(proof!.before).toBe(proof!.after)
    expect(proof!.systemBefore).toBe(proof!.systemAfter)
    console.info('[b05-prefix-proof]', JSON.stringify(proof))
  })

  it('does not offer streaming for a claim belonging to a different actor', async () => {
    foreground('different-actor')
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      expect(request.onStreamDelta).toBeUndefined()
      return reply()
    })
    await executeLoop(input(), fakeDb())
    expect(harness.pendingChatWrite.mock.calls.some(([row]) => row.event_payload?.kind === 'reply_delta')).toBe(false)
  })

  const restrictedKnowledgeRead = {
    tool: 'workspace_read',
    source: { domain: 'knowledge', trace_id: 'trace', broker_run_id: 'broker' },
    request: { domain: 'knowledge', category: 'dev', question: 'Harness', read_mode: 'search',
      status_message: 'Suche im Entwicklungswissen nach Harness', answer_contract: 'list' },
    coverage: { scope: 'requested_window', status: 'partial', has_more: true, completeness: 'bounded',
      returned_count: 5, negative_claims_allowed: false },
    identity: 'knowledge-read-identity',
    answerability: null,
    read_adapter_meta: {
      coverage: { status: 'partial', has_more: true, predicate_exhausted: false,
        complete_for_request: false, negative_claims_allowed: false },
    },
  }
  const restrictedSnapshot = (anchorTurnId = turnId, anchorSourceMessageId = sourceMessageId) => ({
    [OPEN_CHAT_READ_STATE]: {
      anchor: { turn_id: anchorTurnId, source_message_id: anchorSourceMessageId },
      open: [], notified: [], coverage_reads: [restrictedKnowledgeRead],
    },
  })

  it('streams a supported chat reply while a partial knowledge read withholds absence claims', async () => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    harness.claimRepair = vi.fn(async (_db, input) => ({
      content: input.content, ...(input.details === undefined ? {} : { details: input.details }),
    }))
    const rows: any[] = []
    let streamAvailable = false
    harness.pendingChatWrite.mockImplementation(async values => {
      rows.push(...(Array.isArray(values) ? values : [values]))
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      streamAvailable = typeof request.onStreamDelta === 'function'
      if (streamAvailable) {
        await request.onStreamDelta({ type: 'start', attemptId: 'restricted-attempt' })
        expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
          name: 'chat_message_create', arguments: JSON.stringify({ content, details }) })).toBe(true)
        await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      }
      return reply()
    })
    const result = await executeLoop(input(), fakeDb())
    expect({ streamAvailable, status: result.status }).toEqual({ streamAvailable: true, status: 'completed' })
    expect(result.status).not.toBe('failed')
    const delta = rows.find(row => row.event_payload?.kind === 'reply_delta')
    expect(delta).toBeDefined()
    expect(delta.event_payload.content.length).toBeGreaterThan(0)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(false)
    expect(harness.claimRepair).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sources: ['knowledge'] }))
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    expect(writers).toHaveLength(1)
    expect(writers[0]![0].payload).toMatchObject({ content, details })
  })

  it('withdraws a streamed unsupported absence claim before terminal and persists the repaired answer', async () => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    const unsafe = 'Es gibt keine weiteren Treffer im Entwicklungswissen. Gefunden wurde der Eintrag Harness in der Entwicklungsdokumentation. Weitere Seiten wurden nicht gelesen.'
    const repaired = 'Die Suche belegt keine Aussage darüber, ob weitere Treffer existieren. Gefunden wurde der Eintrag Harness in der Entwicklungsdokumentation. Weitere Seiten wurden nicht gelesen.'
    harness.claimRepair = vi.fn(async (_db, input) => ({
      content: repaired, ...(input.details === undefined ? {} : { details: input.details }),
    }))
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => {
      rows.push(...(Array.isArray(values) ? values : [values]))
    })
    let replacedBeforeWrite = false
    harness.executeTool.mockImplementation(async (call: any) => {
      if (call.toolName === 'chat_message_create') {
        replacedBeforeWrite = rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')
      }
      return JSON.stringify({ ok: true })
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'restricted-repair-attempt' })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content: unsafe, details }) })).toBe(true)
      await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      return { ...reply(), toolCalls: [{ ...reply().toolCalls[0]!, arguments: { content: unsafe, details } }] }
    })
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).not.toBe('failed')
    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(true)
    expect(replacedBeforeWrite).toBe(true)
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    expect(writers).toHaveLength(1)
    expect(writers[0]![0].payload.content).toBe(repaired)
    expect(writers[0]![0].payload.content).not.toContain('Es gibt keine weiteren Treffer')
  })

  it('withdraws an unreviewed restricted stream on provider abort instead of recovering it', async () => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => {
      rows.push(...(Array.isArray(values) ? values : [values]))
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'restricted-abort-attempt' })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content, details }) })).toBe(true)
      await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      throw new ProviderVisiblePartialError(new Error('body aborted after visible output'))
    })
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).toBe('failed')
    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_interrupted')).toBe(false)
    expect(harness.executeTool).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  it('replaces a visible restricted draft when claim review appends only a safe qualification', async () => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    const safeDraft = 'Gefunden wurde der Eintrag Harness in der Entwicklungsdokumentation.'
    const appended = `${safeDraft} Die Suche wurde nicht vollständig abgeschlossen.`
    harness.claimRepair = vi.fn(async (_db, input) => ({
      content: appended, ...(input.details === undefined ? {} : { details: input.details }),
    }))
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => {
      rows.push(...(Array.isArray(values) ? values : [values]))
    })
    let replacedBeforeWrite = false
    harness.executeTool.mockImplementation(async (call: any) => {
      if (call.toolName === 'chat_message_create') {
        replacedBeforeWrite = rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')
      }
      return JSON.stringify({ ok: true })
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'restricted-append-attempt' })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content: safeDraft, details }) })).toBe(true)
      await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      return { ...reply(), toolCalls: [{ ...reply().toolCalls[0]!, arguments: { content: safeDraft, details } }] }
    })
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).not.toBe('failed')
    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(true)
    expect(replacedBeforeWrite).toBe(true)
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    expect(writers).toHaveLength(1)
    expect(writers[0]![0].payload.content).toBe(appended)
    expect(writers[0]![0].payload.content).not.toContain('keine weiteren Treffer')
  })

  it('refuses to write a final reply when claim repair retains the flagged unsupported absence sentence', async () => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    const unsafe = 'Es gibt keine weiteren Treffer im Entwicklungswissen.'
    const appended = `${unsafe} Gefunden wurde der Eintrag Harness.`
    harness.claimRepair = vi.fn(async (_db, input) => ({
      content: appended,
      details: input.details,
      repairs: [{ field: 'content', sentence: unsafe, sentence_hash: 'hash-unsafe',
        judgments: [{ source: 'knowledge', decision: 'yes', score: 0.99, mode: 'jev' }],
        replacement: 'Die Suche belegt keine Aussage über weitere Treffer.', replacement_judgments: [] }],
    }))
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => {
      rows.push(...(Array.isArray(values) ? values : [values]))
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'restricted-retained-unsafe-attempt' })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content: unsafe, details }) })).toBe(true)
      await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      return { ...reply(), toolCalls: [{ ...reply().toolCalls[0]!, arguments: { content: unsafe, details } }] }
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).toBe('failed')
    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(true)
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    expect(writers).toHaveLength(0)
    for (const [call] of harness.executeTool.mock.calls) {
      expect(JSON.stringify(call.payload ?? {})).not.toContain('Es gibt keine weiteren Treffer')
    }
    const settled = [...harness.settleStepRecord.mock.calls, ...harness.appendStepRecord.mock.calls]
      .map(([row]) => row).filter(row => row?.toolKey === 'chat_message_create')
    expect(JSON.stringify(settled)).toContain('CHAT_REPLY_CLAIM_REPAIR_UNSAFE_RETAINED')
    errorSpy.mockRestore()
  })

  it('fails closed and withdraws the restricted stream when claim repair throws', async () => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    const unsafe = 'Es gibt keine weiteren Treffer im Entwicklungswissen. Gefunden wurde der Eintrag Harness.'
    harness.claimRepair = vi.fn(async () => { throw new Error('repair unavailable') })
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => {
      rows.push(...(Array.isArray(values) ? values : [values]))
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'restricted-repair-throw-attempt' })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content: unsafe, details }) })).toBe(true)
      await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      return { ...reply(), toolCalls: [{ ...reply().toolCalls[0]!, arguments: { content: unsafe, details } }] }
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).toBe('failed')
    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(true)
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    expect(writers).toHaveLength(0)
    for (const [call] of harness.executeTool.mock.calls) {
      expect(JSON.stringify(call.payload ?? {})).not.toContain('Es gibt keine weiteren Treffer')
    }
    const settled = [...harness.settleStepRecord.mock.calls, ...harness.appendStepRecord.mock.calls]
      .map(([row]) => row).filter(row => row?.toolKey === 'chat_message_create')
    expect(JSON.stringify(settled)).toContain('CHAT_REPLY_CLAIM_REPAIR_FAILED')
    errorSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it.each([
    { label: 'content audit retained in details', auditField: 'content' as const, finalContent: 'Die Suche belegt keine Aussage über weitere Treffer.', finalDetails: 'Es gibt keine weiteren Treffer im Entwicklungswissen.' },
    { label: 'details audit retained in content', auditField: 'details' as const, finalContent: 'Es gibt keine weiteren Treffer im Entwicklungswissen.', finalDetails: 'Safe details.' },
  ])('refuses a cross-field retained flagged sentence: $label', async ({ auditField, finalContent, finalDetails }) => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    const unsafe = 'Es gibt keine weiteren Treffer im Entwicklungswissen.'
    harness.claimRepair = vi.fn(async () => ({
      content: finalContent,
      details: finalDetails,
      repairs: [{ field: auditField, sentence: unsafe, sentence_hash: 'hash-cross-field',
        judgments: [{ source: 'knowledge', decision: 'yes', score: 0.99, mode: 'jev' }],
        replacement: 'Die Suche belegt keine Aussage über weitere Treffer.', replacement_judgments: [] }],
    }))
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => {
      rows.push(...(Array.isArray(values) ? values : [values]))
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: `restricted-cross-field-${auditField}-attempt` })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content: finalContent, details: finalDetails }) })).toBe(true)
      await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      return { ...reply(), toolCalls: [{ ...reply().toolCalls[0]!, arguments: { content: finalContent, details: finalDetails } }] }
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).toBe('failed')
    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(true)
    const writers = harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')
    expect(writers).toHaveLength(0)
    for (const [call] of harness.executeTool.mock.calls) {
      expect(JSON.stringify(call.payload ?? {})).not.toContain('Es gibt keine weiteren Treffer')
    }
    const settled = [...harness.settleStepRecord.mock.calls, ...harness.appendStepRecord.mock.calls]
      .map(([row]) => row).filter(row => row?.toolKey === 'chat_message_create')
    expect(JSON.stringify(settled)).toContain('CHAT_REPLY_CLAIM_REPAIR_UNSAFE_RETAINED')
    errorSpy.mockRestore()
  })

  it('fails closed when the visible draft withdrawal cannot be persisted', async () => {
    foreground()
    harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
    harness.initialRunToolScopeSnapshot = restrictedSnapshot()
    harness.chatSourceMessageId = sourceMessageId
    harness.allowChatReplyCheckpoint = true
    const unsafe = 'Es gibt keine weiteren Treffer im Entwicklungswissen. Gefunden wurde der Eintrag Harness.'
    const repaired = 'Die Suche belegt keine Aussage darüber, ob weitere Treffer existieren. Gefunden wurde der Eintrag Harness.'
    harness.claimRepair = vi.fn(async (_db, input) => ({
      content: repaired, ...(input.details === undefined ? {} : { details: input.details }),
    }))
    const rows: any[] = []
    harness.pendingChatWrite.mockImplementation(async values => {
      const parts = Array.isArray(values) ? values : [values]
      if (parts.some(part => part.event_payload?.kind === 'reply_stream_replaced')) {
        throw new Error('stream replacement unavailable')
      }
      rows.push(...parts)
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async request => {
      await request.onStreamDelta({ type: 'start', attemptId: 'restricted-withdraw-failure-attempt' })
      expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
        name: 'chat_message_create', arguments: JSON.stringify({ content: unsafe, details }) })).toBe(true)
      await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
      return { ...reply(), toolCalls: [{ ...reply().toolCalls[0]!, arguments: { content: unsafe, details } }] }
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const result = await executeLoop(input(), fakeDb())
    expect(result.status).toBe('failed')
    expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
    expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(false)
    expect(harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')).toHaveLength(0)
    errorSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('keeps the old interrupt/recovery contract when CHAT_CLAIM_JUDGE=0', async () => {
    vi.stubEnv('CHAT_CLAIM_JUDGE', '0')
    try {
      const judgeOffTurnId = 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff'
      const judgeOffSourceMessageId = 'bbbbbbbb-cccc-4ddd-8eee-111111111111'
      foreground(AUTH_ID, { turnId: judgeOffTurnId, sourceMessageId: judgeOffSourceMessageId })
      harness.resolvedRuntimeProfile = testResolvedProfile({}, { contextWindow: 1_000_000, preservesNativeToolTranscript: true })
      harness.initialRunToolScopeSnapshot = restrictedSnapshot(judgeOffTurnId, judgeOffSourceMessageId)
      harness.chatSourceMessageId = judgeOffSourceMessageId
      const rows: any[] = []
      harness.pendingChatWrite.mockImplementation(async values => {
        rows.push(...(Array.isArray(values) ? values : [values]))
      })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      harness.chatCompletionWithTools.mockImplementationOnce(async request => {
        await request.onStreamDelta({ type: 'start', attemptId: 'restricted-judge-off-attempt' })
        expect(await request.onStreamDelta({ type: 'tool_call', index: 0, id: 'streamed-reply',
          name: 'chat_message_create', arguments: JSON.stringify({ content, details }) })).toBe(true)
        await loopLifecycle.flushChatReplyStreamBuffers({ tenantId: TENANT_ID, runId: RUN_ID, turnId })
        throw new ProviderVisiblePartialError(new Error('body aborted after visible output'))
      })
      const result = await executeLoop({ ...input(), chatTurnId: judgeOffTurnId,
        chatSourceMessageId: judgeOffSourceMessageId }, fakeDb())
      expect(result.status).toBe('failed')
      expect(rows.some(row => row.event_payload?.kind === 'reply_delta')).toBe(true)
      expect(rows.some(row => row.event_payload?.kind === 'reply_stream_interrupted')).toBe(true)
      expect(rows.some(row => row.event_payload?.kind === 'reply_stream_replaced')).toBe(false)
      expect(harness.executeTool).not.toHaveBeenCalled()
      errorSpy.mockRestore()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('committed Chat claim session version', () => {
  it('uses the exact version returned by the successful claim instead of the bootstrap version', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.claimedSessionVersion = 9

    const runtime = await runtimeFor({
      sourceType: 'chat',
      sessionType: 'chat',
      sourceEntityType: 'chat_thread',
      sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      requestedByUserId: AUTH_ID,
    })

    expect(runtime.expectedSessionVersion).not.toBe(sessionRow().session_version)
    expect(runtime.expectedSessionVersion).toBe(9)
  })
})

async function actingUserFor(input: Record<string, unknown>): Promise<unknown> {
  harness.chatCompletionWithTools.mockResolvedValueOnce({
    content: '',
    toolCalls: [{ id: 'call-0', name: 'crm_contact_search_text', arguments: {} }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  })
  await executeLoop(loopInput(input), fakeDb())
  expect(harness.executeTool).toHaveBeenCalledTimes(1)
  return harness.executeTool.mock.calls[0][0].userId
}

beforeEach(() => {
  harness.knowledgeSupplement = null
  harness.claimRepair = null
  harness.chatSourceMessageId = null
  harness.allowChatReplyCheckpoint = false
  harness.prepareAgentJournalMeta.mockReset().mockResolvedValue(null)
  fakeAdapter.sourceType = 'task'
  harness.sourceType = 'task'
  harness.chatCodePolicyText = 'system prompt'
  harness.toolDefinitionSequence = null
  harness.toolDefinitionSequenceIndex = 0
  harness.toolScopeRefreshes = []
  harness.toolScopeEvents = []
  harness.toolScopeRefreshReturnsNoRow = false
  harness.initialRunToolScopeSnapshot = null
  harness.claimedSubprocessResultInputs = undefined
  harness.claimedSessionVersion = 2
  harness.claimedTurn = null
  harness.taskStatus = 'todo'
  harness.taskResults = []
  harness.terminalRunWriteRefusesRepeat = false
  harness.researchTerminalizationStarted = false
  harness.wakeCauses = []
  harness.workGateReadiness.mockReset().mockResolvedValue({ status: 'not_applicable' })
  harness.loadWakeCauses.mockReset()
  harness.acknowledgeWakeCauses.mockReset().mockResolvedValue({
    outcome: 'acknowledged',
    causeIds: [],
  })
  harness.researchResultCommits.mockReset()
  harness.pendingChatWrite.mockReset().mockResolvedValue(undefined)
  harness.checkpointRead.mockReset().mockResolvedValue(undefined)
  harness.checkpointWrites.mockReset()
  harness.runtimeEvents.mockReset()
  harness.runtimeEventGroups.mockReset()
  harness.executeTool.mockReset().mockResolvedValue(JSON.stringify({ ok: true }))
  harness.chatCompletionWithTools.mockReset().mockResolvedValue({
    content: 'This turn has ended.',
    toolCalls: [],
    usage: null,
    stopReason: 'end_turn',
  })
  harness.appendStepRecord.mockReset()
  harness.beginStepRecord.mockReset()
  harness.settleStepRecord.mockReset()
  harness.terminalRunWrites.mockReset()
  harness.sessionUpdates.mockReset()
  harness.choreWrites.mockReset()
  harness.choreStatus = 'pending'
  harness.failures = 0
  harness.failureFingerprint = null
  harness.returnSessionOnLockedRead = false
  harness.currentInteraction = null
  harness.principal = undefined
  harness.principalRefusal = null
  harness.mailAccessRefusal = null
  harness.workingNoteFreshChatContext = false
  harness.workingNoteForeignInitialMessage = null
  harness.workingNoteUtilityWire = false
  harness.workingNoteMutateWireAfterFirstMain = false
  harness.workingNoteRetainedWire = false
  harness.utilityGenerate.mockReset()
  harness.readBundleCommittedFeedback.mockReset().mockResolvedValue({ kind: 'unavailable' })
  harness.calendarCoverageReview = false
  harness.includeCalendarWorkspaceRead = false
  harness.calendarReviewGenerate.mockReset()
  harness.calendarReviewSource.mockReset().mockResolvedValue({ content: 'Wann ist der nächste Jour Fixe?', created_at: new Date(), has_context_references: false })
  harness.frozenWireRow = null
  harness.frozenWireInsertConflict = false
  harness.frozenWireWinnerReads.mockReset()
  harness.frozenWireArchives.mockReset()
  harness.pinnedConnections = []
  harness.selectRows = {}
  harness.chatUploads = []
  harness.includeWorkspaceReadTool = false
  harness.includeTaskResultCreate = false
  harness.readImageForModel.mockReset().mockResolvedValue(null)
  harness.aiServiceConfig = null
  harness.modelRuntime = {
    provider: 'deepseek',
    model: 'chat',
    maxTokens: 4096,
    provider_name: 'deepseek',
    apiKey: 'test-key',
    baseURL: '',
  }
  harness.resolvedRuntimeProfile = null
  harness.readChatTurnModel.mockReset().mockResolvedValue(null)
  harness.resolveModelForUser.mockReset().mockImplementation(async () => harness.modelRuntime)
})

afterEach(() => {
  vi.restoreAllMocks()
})

const ownerProfile = {
  id: PROFILE_ID,
  user_id: AUTH_ID,
  display_name: 'Owner',
  full_name: 'Owner',
  email: 'owner@example.test',
}

const IMAGE_ASSET_ID = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa'
const IMAGE_READ_PAYLOAD = {
  domain: 'document',
  answer_contract: 'fact',
  read_mode: 'detail',
  record_ref: `asset:${IMAGE_ASSET_ID}`,
  question: 'Inspect this image.',
}
const IMAGE_BROKER_RESULT = JSON.stringify({
  broker_run_id: 'broker-run-image-read',
  trace_id: 'trace-image-read',
  capability: {
    id: 'workspace.read',
    version: '2.0.0',
    adapter_id: 'sara.workspace-read',
    adapter_version: '2.0.0',
  },
  result: {
    status: 'partial',
    records: [
      {
        ref: `asset:${IMAGE_ASSET_ID}`,
        mime: 'image/png',
        original_filename: 'Registration.png',
      },
    ],
    read_adapter_meta: { query_shape: 'document.direct_lookup' },
  },
  suggested_sources: [],
})

function workspaceReadToolTurn() {
  return {
    content: '',
    toolCalls: [
      {
        id: 'call_document_image',
        name: 'workspace_read',
        arguments: IMAGE_READ_PAYLOAD,
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 1 },
    stopReason: 'tool_calls',
  }
}

describe('canonical run principal reaching tools', () => {
  it('loads the runtime profile while model resolution is pending, before any provider dispatch', async () => {
    const profiles = await import('../../../ai-runtime/RuntimeProfileResolverFacade')
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    let releaseModel!: () => void, profileStarted!: () => void
    const modelGate = new Promise<void>(resolve => { releaseModel = resolve })
    const profileStart = new Promise<void>(resolve => { profileStarted = resolve })
    harness.resolveModelForUser.mockImplementationOnce(async () => { await modelGate; return harness.modelRuntime })
    const profile = vi.spyOn(profiles, 'resolveRuntimeProfile').mockImplementationOnce(async () => {
      profileStarted()
      return harness.resolvedRuntimeProfile
    })
    try {
      const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
        sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID }), fakeDb())
      await profileStart
      expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
      releaseModel()
      await pending
      expect(harness.resolveModelForUser).toHaveBeenCalledOnce()
      expect(profile).toHaveBeenCalledOnce()
    } finally { releaseModel(); profile.mockRestore() }
  })

  it('acts as the auth id the task loader declared for a profile-only creator', async () => {
    // This test's DB double has no task daily-counter SQL executor. Supply its admission
    // data at that read port; the real run-limit check and principal selection still run.
    const limits = await import('../../taskDailyRunLimit')
    vi.spyOn(limits, 'loadTaskDailyRunLimitState').mockResolvedValue({
      taskId: CHORE_ID, title: 'Task protocol fixture', creatorProfileId: PROFILE_ID,
      assigneeProfileId: null, assignedAgentId: AGENT_ID, limit: 10, startedRuns: 0,
      localDayStartedAt: new Date('2026-10-24T00:00:00Z'),
      localDayEndsAt: new Date('2026-10-25T00:00:00Z'),
    })
    harness.currentInteraction = ownerProfile
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const userId = await actingUserFor(taskInput)
    expect(userId).toBe(AUTH_ID)
    expect(userId).not.toBe(PROFILE_ID)
    expect(harness.aiServiceConfig).toMatchObject({
      workload: 'global.default', runtimeKey: 'global.default',
      canonicalRunSettings: expect.objectContaining({ historyConversion: 'canonical', writer: 'task_tools' }),
    })
  })

  it('has no acting user when the task loader declared no principal (assignee only)', async () => {
    harness.currentInteraction = ownerProfile
    harness.principal = null
    expect(await actingUserFor(taskInput)).toBeNull()
  })

  it('keeps a server-derived requester (an auth id) as the acting user', async () => {
    harness.currentInteraction = ownerProfile
    expect(await actingUserFor({ ...taskInput, requestedByUserId: AUTH_ID })).toBe(AUTH_ID)
  })

  it('never lets a chore without a requester act as its assignee profile', async () => {
    harness.currentInteraction = ownerProfile
    const userId = await actingUserFor(choreInput)
    expect(userId).toBeNull()
  })

  it('leaves a chore with no requester and no profile principal-less', async () => {
    expect(await actingUserFor(choreInput)).toBeNull()
  })
})

describe('current iteration native tool-surface pin', () => {
  const initialTools = [
    { name: 'crm_contact_search_text', description: 'initial tool set', inputSchema: {} },
  ]
  const refreshedTools = [
    { name: 'task_status_move', description: 'refreshed status tool', inputSchema: {} },
    { name: 'task_result_create', description: 'refreshed result tool', inputSchema: {} },
  ]

  it.each([
    { durabilityReady: true, leaseFenceExpected: true },
    { durabilityReady: false, leaseFenceExpected: false },
  ])(
    'persists the refreshed provider surface before dispatch with durability=$durabilityReady',
    async ({ durabilityReady, leaseFenceExpected }) => {
      vi.spyOn(schemaReadiness, 'isAgentRuntimeDurabilityReady').mockResolvedValue(durabilityReady)
      harness.toolDefinitionSequence = [initialTools, refreshedTools]
      harness.taskStatus = 'done'
      harness.initialRunToolScopeSnapshot = {
        origin: 'lane_test',
        schema: 'canonical_agent_tool_scope_snapshot.v1',
        source_type: 'task',
        tools: initialTools.map((tool) => ({ name: tool.name, status: 'available' })),
        withheld_tools: [],
        semantic_broker_surface: {
          schema: 'sara.semantic-tool-intent-resolution.v1',
          status: 'resolved',
          capability_graph_snapshot_id: 'immutable-graph-pin',
          capability_refs: [['workspace.read', '2.0.0']],
          actual_tool_names: initialTools.map((tool) => tool.name),
        },
        procedure_skill_selection: {
          schema: 'sara.capability-procedure-skill-selection.v1',
          source: 'test-pinned-selection',
          selected_skill_refs: [{ skill_id: 'skill-1', version: '1.0.0' }],
        },
      }
      harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
        harness.toolScopeEvents.push('provider')
        return { content: 'Finished.', toolCalls: [], usage: null, stopReason: 'end_turn' }
      })

      const result = await executeLoop(loopInput(taskInput), fakeDb())
      const refresh = harness.toolScopeRefreshes[0]
      expect(refresh?.values.tool_scope_snapshot_json).toHaveProperty('origin', 'lane_test')
      const persistedToolNames = (refresh?.values.tool_scope_snapshot_json as any)?.tools?.map(
        (tool: any) => tool.name
      )
      const providerToolNames = harness.chatCompletionWithTools.mock.calls[0]?.[0].tools.map(
        (tool: any) => tool.name
      )

      expect(result).toMatchObject({ runId: RUN_ID, status: 'completed' })
      expect(harness.toolScopeRefreshes).toHaveLength(1)
      expect(persistedToolNames).toEqual(providerToolNames)
      expect(providerToolNames).toEqual(refreshedTools.map((tool) => tool.name))
      expect(harness.toolScopeEvents).toEqual(['refresh', 'provider'])
      expect(refresh?.values.tool_scope_snapshot_json).toMatchObject({
        semantic_broker_surface: {
          capability_graph_snapshot_id: 'immutable-graph-pin',
          capability_refs: [['workspace.read', '2.0.0']],
          actual_tool_names: refreshedTools.map((tool) => tool.name),
        },
        procedure_skill_selection: {
          schema: 'sara.capability-procedure-skill-selection.v1',
          source: 'test-pinned-selection',
          selected_skill_refs: [{ skill_id: 'skill-1', version: '1.0.0' }],
        },
      })
      expect(refresh?.where).toEqual(
        expect.arrayContaining([
          ['tenant_id', '=', TENANT_ID],
          ['session_id', '=', SESSION_ID],
          ['id', '=', RUN_ID],
          ['finished_at', 'is', null],
        ])
      )
      if (leaseFenceExpected) {
        const refreshOwnerFence = refresh?.where.find(([column]) => column === 'lease_owner')
        const refreshGenerationFence = refresh?.where.find(
          ([column]) => column === 'lease_generation'
        )
        const refreshExpiryFence = refresh?.where.find(([column]) => column === 'lease_expires_at')
        const terminalLeaseFence = harness.terminalRunWrites.mock.calls[0]?.[0]?.leaseFence
        expect(terminalLeaseFence).toMatchObject({
          owner: expect.stringMatching(/\S/),
          generation: 1,
        })
        expect(refreshOwnerFence).toEqual(['lease_owner', '=', terminalLeaseFence?.owner])
        expect(refreshGenerationFence).toEqual([
          'lease_generation',
          '=',
          terminalLeaseFence?.generation,
        ])
        expect(refreshExpiryFence?.slice(0, 2)).toEqual(['lease_expires_at', '>'])
        const expiryTimestampExpression = refreshExpiryFence?.[2] as
          | {
              toOperationNode?: () => {
                kind?: string
                sqlFragments?: string[]
              }
            }
          | undefined
        const expiryTimestampNode = expiryTimestampExpression?.toOperationNode?.()
        expect(expiryTimestampNode?.kind).toBe('RawNode')
        expect(expiryTimestampNode?.sqlFragments?.join('')).toBe('statement_timestamp()')
      } else {
        expect(refresh?.where.map(([column]) => column)).not.toEqual(
          expect.arrayContaining(['lease_owner', 'lease_generation', 'lease_expires_at'])
        )
      }
    }
  )

  it('does not dispatch when the fenced refresh matches no current run row', async () => {
    vi.spyOn(schemaReadiness, 'isAgentRuntimeDurabilityReady').mockResolvedValue(true)
    harness.toolDefinitionSequence = [initialTools, refreshedTools]
    harness.toolScopeRefreshReturnsNoRow = true

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result).toMatchObject({ runId: RUN_ID, status: 'failed' })
    expect(harness.toolScopeRefreshes).toHaveLength(1)
    expect(harness.toolScopeRefreshes[0]?.returnedRow).toBeUndefined()
    expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
    expect(harness.toolScopeEvents).toEqual(['refresh'])
  })
})

describe('per-step runtime timing persistence', () => {
  it.each([false, true])('reads checkpoint inventories together and drains before publication (message failure=%s)', async messageFailure => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const deferred = () => {
      let resolve!: () => void
      const promise = new Promise<void>(done => { resolve = done })
      return { promise, resolve }
    }
    const messagesStarted = deferred(), stepsStarted = deferred(), messagesGate = deferred(), stepsGate = deferred()
    harness.checkpointRead.mockImplementation(async table => {
      // Open-read restoration also inventories steps before MAIN; hold only the checkpoint.
      if (harness.chatCompletionWithTools.mock.calls.length === 0) return
      if (table === 'chat_messages as message') {
        messagesStarted.resolve()
        await messagesGate.promise
        if (messageFailure) throw new Error('checkpoint message inventory unavailable')
      }
      if (table === 'agent_session_step') {
        stepsStarted.resolve()
        await stepsGate.promise
      }
    })
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'final', name: 'chat_message_create',
      arguments: { content: 'Completed.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
      sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
    }), fakeDb())
    await Promise.all([messagesStarted.promise, stepsStarted.promise])
    expect(harness.checkpointWrites).not.toHaveBeenCalled()
    expect(harness.executeTool).not.toHaveBeenCalled()
    messagesGate.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(harness.checkpointWrites).not.toHaveBeenCalled()
    expect(harness.executeTool).not.toHaveBeenCalled()
    stepsGate.resolve()
    await pending
    expect(harness.checkpointWrites.mock.calls.length > 0).toBe(!messageFailure)
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
  })

  it.each([false, true])('prepares exact reply audit beside each MAIN and drains earlier work (preparation failure=%s)', async fails => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const deferred = () => {
      let resolve!: () => void
      const promise = new Promise<void>(done => { resolve = done })
      return { promise, resolve }
    }
    const firstPrep = deferred(), firstProvider = deferred(), providerRelease = deferred()
    const prepStarted = deferred(), finalWriter = deferred()
    let returned = false
    harness.prepareAgentJournalMeta.mockImplementation(async binding => {
      if (harness.prepareAgentJournalMeta.mock.calls.length === 1) {
        prepStarted.resolve()
        await firstPrep.promise
        return { ...binding, hatId: HAT_ID, injectionHash: 'first-round' }
      }
      if (fails) throw new Error('audit preparation failed')
      return { ...binding, hatId: HAT_ID, injectionHash: 'second-round' }
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async () => {
      firstProvider.resolve()
      await providerRelease.promise
      return { content: '', toolCalls: [{ id: 'audit-read', name: 'crm_contact_search_text',
        arguments: { query: 'contact' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
    }).mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'audit-final', name: 'chat_message_create',
      arguments: { content: 'Completed.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    harness.executeTool.mockImplementation(async input => {
      if (input.toolName === 'chat_message_create') {
        const prepared = await input.runtime.preparedAgentJournalMeta
        expect(prepared).toEqual(fails ? null : {
          tenantId: TENANT_ID, agentId: AGENT_ID, turnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          sessionId: SESSION_ID, runId: RUN_ID, hatId: HAT_ID, injectionHash: 'second-round',
        })
        finalWriter.resolve()
      }
      return JSON.stringify({ ok: true })
    })
    const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
      sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
    }), fakeDb()).finally(() => { returned = true })
    await Promise.all([prepStarted.promise, firstProvider.promise])
    expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
    providerRelease.resolve()
    await finalWriter.promise
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.prepareAgentJournalMeta).toHaveBeenCalledTimes(2)
    expect(returned).toBe(false)
    firstPrep.resolve()
    await pending
  })

  it.each([false, true])('retains the immutable sent checkpoint and drains before reply effects (read failure=%s)', async readFailure => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    let release!: () => void, inventoriesStarted!: () => void, preparationStarted!: () => void
    const gate = new Promise<void>(done => { release = done })
    const started = new Promise<void>(done => { inventoriesStarted = done })
    const prepared = new Promise<void>(done => { preparationStarted = done })
    const injectHiddenFields = fakeAdapter.injectHiddenFields.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'injectHiddenFields').mockImplementation(async context => {
      preparationStarted()
      return injectHiddenFields(context)
    })
    harness.checkpointRead.mockImplementation(async table => {
      if (harness.chatCompletionWithTools.mock.calls.length === 0) return
      if (table !== 'chat_messages as message') return
      inventoriesStarted()
      await gate
      if (readFailure) throw new Error('checkpoint inventory failed')
    })
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{
      id: 'new-reply-not-in-sent-input', name: 'chat_message_create', arguments: { content: 'Completed.' },
    }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
      sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
    }), fakeDb())
    await Promise.all([started, prepared])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(harness.beginStepRecord).not.toHaveBeenCalled()
    expect(harness.executeTool).not.toHaveBeenCalled()
    release()
    await pending
    expect(harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'chat_message_create')).toHaveLength(1)
    if (readFailure) expect(harness.checkpointWrites).not.toHaveBeenCalled()
    else {
      const checkpoint = harness.checkpointWrites.mock.calls[0]![0].metadata
      expect(JSON.stringify(checkpoint.messages)).not.toContain('new-reply-not-in-sent-input')
      expect(checkpoint.messages).not.toHaveLength(0)
      expect(checkpoint.message_metadata).toHaveLength(checkpoint.messages.length)
      expect(checkpoint.compaction_generation).toBe(0)
      expect(harness.checkpointWrites.mock.invocationCallOrder[0]).toBeLessThan(harness.beginStepRecord.mock.invocationCallOrder[0]!)
    }
  })

  it.each(['success', 'canonical_failure', 'projection_failure', 'registration_failure'] as const)(
    'prepares reply knowledge beside display stores and drains before %s dispatch', async outcome => {
      fakeAdapter.sourceType = 'chat'
      harness.sourceType = 'chat'
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      const deferred = () => {
        let resolve!: () => void
        const promise = new Promise<void>(done => { resolve = done })
        return { promise, resolve }
      }
      const canonicalStarted = deferred(), projectionStarted = deferred(), registrationStarted = deferred()
      const canonicalGate = deferred(), projectionGate = deferred(), registrationGate = deferred()
      harness.knowledgeSupplement = {
        ensureAssets: async () => undefined, readyItems: async () => null,
        pendingContextItem: () => null, notePromptItems: () => undefined,
        observe: async () => undefined, finish: async () => undefined,
        ensureForFinal: vi.fn(async () => {
          registrationStarted.resolve()
          await registrationGate.promise
          if (outcome === 'registration_failure') throw new Error('reply registration failed')
        }),
      }
      harness.runtimeEventGroups.mockImplementation(async drafts => {
        if (drafts[0]?.type !== 'step.started') return
        canonicalStarted.resolve()
        await canonicalGate.promise
        if (outcome === 'canonical_failure') throw new Error('reply start failed')
      })
      harness.pendingChatWrite.mockImplementation(async values => {
        if (values.event_payload?.tool_name !== 'chat_message_create' || values.event_payload?.phase !== 'started') return
        projectionStarted.resolve()
        await projectionGate.promise
        if (outcome === 'projection_failure') throw new Error('reply projection failed')
      })
      harness.executeTool.mockResolvedValue(JSON.stringify({ ok: true }))
      harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{
        id: 'reply-overlap', name: 'chat_message_create', arguments: { content: 'Completed.' },
      }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      let returned = false
      const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
        sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
      }), fakeDb()).finally(() => { returned = true })
      const settled = pending.then(value => ({ value }), error => ({ error }))
      await Promise.all([canonicalStarted.promise, projectionStarted.promise, registrationStarted.promise])
      expect(harness.beginStepRecord).toHaveBeenCalledOnce()
      expect(harness.executeTool).not.toHaveBeenCalled()
      canonicalGate.resolve()
      projectionGate.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(returned).toBe(false)
      expect(harness.executeTool).not.toHaveBeenCalled()
      registrationGate.resolve()
      await settled
      const replies = harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'chat_message_create')
      expect(replies).toHaveLength(outcome === 'success' ? 1 : 0)
      expect(harness.knowledgeSupplement.ensureForFinal).toHaveBeenCalledOnce()
    }
  )

  it.each(['success', 'reader_failure', 'cancel', 'canonical_failure', 'projection_failure'] as const)(
    'runs workspace_read beside its initial stores, orders progress and drains before %s', async outcome => {
      fakeAdapter.sourceType = 'chat'
      harness.sourceType = 'chat'
      harness.includeWorkspaceReadTool = true
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      const deferred = () => {
        let resolve!: () => void
        const promise = new Promise<void>(done => { resolve = done })
        return { promise, resolve }
      }
      const initialWrite = deferred(), projectionWrite = deferred(), readerRelease = deferred()
      const readerStarted = deferred(), canonicalStarted = deferred(), projectionStarted = deferred()
      const progressStored: string[] = []
      harness.runtimeEventGroups.mockImplementation(async drafts => {
        if (drafts[0]?.type !== 'step.started') return
        canonicalStarted.resolve()
        await initialWrite.promise
        if (outcome === 'canonical_failure') throw new Error('canonical start failed')
      })
      harness.runtimeEvents.mockImplementation(async draft => {
        if (draft.type === 'tool.progress') progressStored.push(draft.payload_json.progress.label_key)
      })
      harness.pendingChatWrite.mockImplementation(async values => {
        if (values.event_payload?.tool_name !== 'workspace_read' || values.event_payload?.detail === 'Reader entered') return
        projectionStarted.resolve()
        await projectionWrite.promise
        if (outcome === 'projection_failure') throw new Error('pending start failed')
      })
      harness.executeTool.mockImplementation(async input => {
        if (input.toolName !== 'workspace_read') return JSON.stringify({ ok: true })
        await input.progress({ progressKey: 'reader.entered', label: 'Reader entered' })
        readerStarted.resolve()
        await readerRelease.promise
        if (outcome === 'reader_failure') throw new Error('reader failed')
        if (outcome === 'cancel') throw new CanonicalAgentUserCancelledError()
        return JSON.stringify({ ok: true })
      })
      harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{
        id: 'workspace-overlap', name: 'workspace_read', arguments: {
          domain: 'contact', read_mode: 'list', name: 'Jörg', answer_contract: 'list',
        },
      }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      let returned = false
      const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
        sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
      }), fakeDb()).finally(() => { returned = true })
      const settled = pending.then(value => ({ value }), error => ({ error }))
      await Promise.all([readerStarted.promise, canonicalStarted.promise, projectionStarted.promise])
      expect(harness.beginStepRecord).toHaveBeenCalled()
      expect(progressStored).toEqual([])
      expect(harness.settleStepRecord).not.toHaveBeenCalled()
      readerRelease.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(returned).toBe(false)
      initialWrite.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(returned).toBe(false)
      expect(progressStored).toEqual(outcome === 'canonical_failure' ? [] : ['reader.entered'])
      projectionWrite.resolve()
      await settled
      const read = harness.settleStepRecord.mock.calls.find(([row]) => row.toolKey === 'workspace_read')?.[0]
      expect(read?.resultStatus === 'success').toBe(outcome === 'success')
      expect(harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'workspace_read')).toHaveLength(1)
      const lifecycle = harness.runtimeEventGroups.mock.calls.find(([drafts]) => drafts[1]?.type === 'run.started')?.[0]
      expect(lifecycle?.map((draft: any) => draft.type)).toEqual([expect.stringMatching(/^session\.(started|resumed)$/), 'run.started'])
      expect(lifecycle?.every((draft: any) => draft.tenant_id === TENANT_ID && draft.session_id === SESSION_ID)).toBe(true)
    }
  )

  it.each(['success', 'canonical_failure', 'projection_failure'] as const)(
    'overlaps initial stores and drains both before dispatch or %s failure', async outcome => {
      fakeAdapter.sourceType = 'chat'
      harness.sourceType = 'chat'
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      const deferred = () => {
        let resolve!: () => void
        const promise = new Promise<void>(done => { resolve = done })
        return { promise, resolve }
      }
      const canonicalStarted = deferred(), projectionStarted = deferred()
      const canonicalWrite = deferred(), projectionWrite = deferred()
      let returned = false
      harness.runtimeEventGroups.mockImplementation(async drafts => {
        if (drafts[0]?.type !== 'step.started') return
        canonicalStarted.resolve()
        await canonicalWrite.promise
        if (outcome === 'canonical_failure') throw new Error('canonical start failed')
      })
      harness.pendingChatWrite.mockImplementation(async values => {
        if (values.event_payload?.tool_name !== 'crm_contact_search_text' ||
            values.event_payload?.phase !== 'started') return
        projectionStarted.resolve()
        await projectionWrite.promise
        if (outcome === 'projection_failure') throw new Error('pending start failed')
      })
      harness.executeTool.mockResolvedValue(JSON.stringify({ ok: true }))
      harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{
        id: 'start-overlap-read', name: 'crm_contact_search_text', arguments: { query: 'contact' },
      }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
        sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
      }), fakeDb()).finally(() => { returned = true })
      const result = pending.then(value => ({ value }), error => ({ error }))
      await Promise.all([canonicalStarted.promise, projectionStarted.promise])
      expect(harness.executeTool).not.toHaveBeenCalled()
      canonicalWrite.resolve()
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(returned).toBe(false)
      expect(harness.executeTool).not.toHaveBeenCalled()
      projectionWrite.resolve()
      await result
      const reads = harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'crm_contact_search_text')
      expect(reads).toHaveLength(outcome === 'success' ? 1 : 0)
    }
  )

  it.each(['success', 'error', 'cancel', 'projection_failure'] as const)(
    'overlaps real progress persistence with the reader and drains before %s settlement', async outcome => {
      fakeAdapter.sourceType = 'chat'
      harness.sourceType = 'chat'
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      const deferred = () => {
        let resolve!: () => void
        const promise = new Promise<void>(done => { resolve = done })
        return { promise, resolve }
      }
      const firstWrite = deferred(), groupedWrite = deferred(), reader = deferred()
      const readerStarted = deferred(), firstVisible = deferred(), groupStarted = deferred()
      const firstProjection = deferred(), lastProjection = deferred(), lastProjectionStarted = deferred()
      const projectionAttempts: string[] = []
      harness.pendingChatWrite.mockImplementation(async values => {
        const detail = values.event_payload?.detail
        if (!detail?.startsWith('Real ')) return
        projectionAttempts.push(detail)
        if (detail === 'Real resolving') await firstProjection.promise
        if (detail === 'Real normalizing') {
          lastProjectionStarted.resolve()
          await lastProjection.promise
          if (outcome === 'projection_failure') throw new Error('pending progress persistence failed')
        }
      })
      const persisted: any[] = []
      let returned = false
      harness.runtimeEvents.mockImplementation(async draft => {
        if (draft.type !== 'tool.progress') return
        await firstWrite.promise
        persisted.push(draft)
        firstVisible.resolve()
      })
      harness.runtimeEventGroups.mockImplementation(async drafts => {
        if (drafts[0]?.type !== 'tool.progress') return
        groupStarted.resolve()
        await groupedWrite.promise
        persisted.push(...drafts)
      })
      harness.executeTool.mockImplementation(async (input: any) => {
        if (input.toolName !== 'crm_contact_search_text') return JSON.stringify({ ok: true })
        for (const phase of ['resolving', 'reading', 'normalizing']) {
          await input.progress({ progressKey: `reader.${phase}`, label: `Real ${phase}` })
        }
        readerStarted.resolve()
        await reader.promise
        if (outcome === 'cancel') throw new CanonicalAgentUserCancelledError()
        if (outcome === 'error') throw new Error('reader failed')
        return JSON.stringify({ ok: true })
      })
      harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{
        id: 'overlapped-read', name: 'crm_contact_search_text', arguments: { query: 'contact' },
      }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      const pending = executeLoop(loopInput({
        sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
      }), fakeDb()).finally(() => { returned = true })
      await readerStarted.promise // neither the first durable write nor the reader has finished
      expect(persisted).toEqual([])
      expect(returned).toBe(false)
      const phaseReportedAt = Date.now()
      firstWrite.resolve()
      await Promise.all([firstVisible.promise, groupStarted.promise])
      expect(persisted.map(draft => draft.payload_json.progress.label_key)).toEqual(['reader.resolving'])
      expect(projectionAttempts).toEqual(['Real resolving'])
      expect(harness.settleStepRecord).not.toHaveBeenCalled()
      const secondGroup = harness.runtimeEventGroups.mock.calls.find(([drafts]) => drafts[0]?.type === 'tool.progress')![0]
      expect(secondGroup.map((draft: any) => draft.payload_json.progress.label_key)).toEqual([
        'reader.reading', 'reader.normalizing',
      ])
      expect(secondGroup.every((draft: any) => Date.parse(draft.occurred_at) <= phaseReportedAt)).toBe(true)
      reader.resolve()
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(returned).toBe(false)
      expect(harness.settleStepRecord).not.toHaveBeenCalled()
      groupedWrite.resolve()
      firstProjection.resolve()
      await lastProjectionStarted.promise
      expect(projectionAttempts).toEqual(['Real resolving', 'Real reading', 'Real normalizing'])
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(returned).toBe(false)
      expect(harness.settleStepRecord).not.toHaveBeenCalled()
      lastProjection.resolve()
      await pending
      expect(persisted.map(draft => draft.payload_json.progress.label_key)).toEqual([
        'reader.resolving', 'reader.reading', 'reader.normalizing',
      ])
      for (const draft of persisted) {
        expect(draft).toMatchObject({ tenant_id: TENANT_ID, session_id: SESSION_ID, run_id: RUN_ID,
          type: 'tool.progress', payload_json: { tool_key: 'crm_contact_search_text',
            tool_call_id: 'overlapped-read', progress: { completed: 0, total: 0 } } })
        expect(draft.event_id).toBe(`tool:${draft.step_id}:progress:${draft.payload_json.progress.label_key}`)
      }
      const successfulRead = harness.settleStepRecord.mock.calls.find(([row]) =>
        row.toolKey === 'crm_contact_search_text' && row.resultStatus === 'success')
      expect(Boolean(successfulRead)).toBe(outcome === 'success')
    }
  )

  it.each([true, false])('carries only marked worker pre-turn setup into real step timings (worker=%s)', async worker => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{
      id: 'worker-timed-read', name: 'crm_contact_search_text', arguments: { query: 'contact' },
    }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    const now = performance.now()
    const parent = {
      'worker.pre_turn.validate_ms': 7,
      'worker.pre_turn.tenant_context_ms': 2,
      'worker.pre_turn.provenance_ms': 11,
      'worker.pre_turn.executor_prepare_ms': 3,
      ...(worker ? { 'worker.pre_turn.origin_unix_ms': Date.now() - 30,
        'worker.pre_turn.origin_monotonic_ms': now - 30,
        'worker.pre_turn.strategy_dispatch_started_monotonic_ms': now - 1 } : {}),
      'core.ingress.unrelated_ms': 99,
    }
    await withStepTimings(parent, () => executeLoop(loopInput({
      sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      requestedByUserId: AUTH_ID,
    }), fakeDb()))
    const settled = harness.settleStepRecord.mock.calls.find(([row]) => row.toolKey === 'crm_contact_search_text')?.[0]
    expect(settled).toBeDefined()
    const timings = settled.resultJson.runtime_timings
    if (worker) {
      expect(timings).toMatchObject({ 'worker.pre_turn.validate_ms': 7,
        'worker.pre_turn.tenant_context_ms': 2, 'worker.pre_turn.provenance_ms': 11,
        'worker.pre_turn.executor_prepare_ms': 3 })
      expect(timings['worker.pre_turn.total_ms']).toBeGreaterThanOrEqual(30)
      expect(timings['worker.pre_turn.strategy_dispatch_ms']).toBeGreaterThanOrEqual(1)
    } else {
      expect(Object.keys(timings).some(key => key.startsWith('worker.pre_turn.'))).toBe(false)
    }
    expect(timings).not.toHaveProperty('worker.pre_turn.origin_monotonic_ms')
    expect(timings).not.toHaveProperty('worker.pre_turn.strategy_dispatch_started_monotonic_ms')
    expect(timings).not.toHaveProperty('core.ingress.unrelated_ms')
    expect(timings['turn.origin_unix_ms']).toBeTypeOf('number')
  })

  it('persists separate MAIN preparation subspans across rounds without changing dispatch order', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    for (const id of ['round-one-read', 'round-two-read']) {
      harness.chatCompletionWithTools.mockResolvedValueOnce({ content: '', toolCalls: [{
        id, name: 'crm_contact_search_text', arguments: { query: 'contact' },
      }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    }
    await executeLoop(loopInput({
      sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      requestedByUserId: AUTH_ID,
    }), fakeDb())
    const rows = harness.settleStepRecord.mock.calls.map(([row]) => row)
      .filter(row => row.toolKey === 'crm_contact_search_text')
    expect(rows).toHaveLength(2)
    const first = rows[0].resultJson.runtime_timings
    const second = rows[1].resultJson.runtime_timings
    for (const suffix of ['images_authorize_ms', 'readings_prepare_ms', 'prepare_read_notes_ms',
      'read_finalization_note_ms', 'context_delivery_ms', 'transcript_checkpoint_wait_ms',
      'dispatch_prelude_ms', 'preparation_ms']) {
      expect(Number.isFinite(first[`turn.round.1.${suffix}`])).toBe(true)
      expect(first).not.toHaveProperty(`turn.round.2.${suffix}`)
      expect(second[`turn.round.1.${suffix}`]).toBe(first[`turn.round.1.${suffix}`])
      expect(Number.isFinite(second[`turn.round.2.${suffix}`])).toBe(true)
    }
    for (const round of [1, 2]) {
      expect(second[`turn.round.${round}.preparation_ms`])
        .toBeGreaterThanOrEqual(second[`turn.round.${round}.dispatch_prelude_ms`])
      expect(second[`turn.round.${round}.gateway_entered_offset_ms`])
        .toBeGreaterThanOrEqual(second[`turn.round.${round}.entered_offset_ms`])
    }
    expect(harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'crm_contact_search_text')
      .map(([input]) => input.runtime.toolCallId)).toEqual(['round-one-read', 'round-two-read'])
  })

  it.each([{ count: 1, failed: false }, { count: 2, failed: false }, { count: 1, failed: true }])(
    'retains complete events and timing settlement for $count reads (failed=$failed)', async ({ count, failed }) => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const hook = vi.spyOn(canonicalAgentHarnessHooks, 'dispatch')
    const toolResult = JSON.stringify(failed
      ? { error: 'fixture read failed', error_code: 'EXECUTION_ERROR' } : { ok: true })
    harness.executeTool.mockImplementation(async (input: any) => {
      if (input.toolName !== 'crm_contact_search_text') return JSON.stringify({ ok: true })
      await input.progress({ progressKey: 'reader.chunk', label: 'Reading source' })
      await timeStepAwait('reader_ms', async () => undefined)
      markStepTiming('reader_returned_offset_ms')
      return toolResult
    })
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: '',
      toolCalls: Array.from({ length: count }, (_, index) => ({
        id: `timed-read-${index}`, name: 'crm_contact_search_text', arguments: { query: 'contact' },
      })),
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    await executeLoop(loopInput({
      sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
    }), fakeDb())

    const readBegins = harness.beginStepRecord.mock.calls.map(([row], index) => ({ row, index }))
      .filter(({ row }) => row.toolKey === 'crm_contact_search_text')
    const readSettlements = harness.settleStepRecord.mock.calls.map(([row], index) => ({ row, index }))
      .filter(({ row }) => row.toolKey === 'crm_contact_search_text')
    // Chat's final text is persisted as its own step; these assertions cover every requested read.
    expect(readBegins).toHaveLength(count)
    const readExecutions = harness.executeTool.mock.calls.map(([input], index) => ({ input, index }))
      .filter(({ input }) => input.toolName === 'crm_contact_search_text')
    expect(readExecutions).toHaveLength(count)
    const runConstants = readExecutions[0].input.runtime.toolBrokerRunConstants
    expect(runConstants).toBeDefined()
    expect(readExecutions.every(({ input }) => input.runtime.toolBrokerRunConstants === runConstants)).toBe(true)
    expect(harness.appendStepRecord).not.toHaveBeenCalled()
    expect(readSettlements).toHaveLength(count)
    const groups = harness.runtimeEventGroups.mock.calls.map(([drafts]) => drafts)
      .filter((drafts) => drafts.some((draft: any) => draft.payload_json.tool_key === 'crm_contact_search_text'))
    expect(groups).toHaveLength(count * 2)
    expect(groups.filter((drafts) => drafts[0].type === 'step.started')).toHaveLength(count)
    const terminalType = failed ? 'tool.failed' : 'tool.completed'
    expect(groups.filter((drafts) => drafts[0].type === terminalType)).toHaveLength(count)
    for (const drafts of groups) {
      expect(drafts.map((draft: any) => draft.type)).toEqual(drafts[0].type === 'step.started'
        ? ['step.started', 'tool.requested'] : failed ? ['tool.failed', 'step.failed'] : ['tool.completed', 'step.completed'])
      expect(drafts.every((draft: any) => draft.tenant_id === TENANT_ID &&
        draft.session_id === SESSION_ID && draft.run_id === RUN_ID && draft.step_id === 'step-begun')).toBe(true)
      expect(drafts[0].event_id).not.toBe(drafts[1].event_id)
    }
    const progress = harness.runtimeEvents.mock.calls.map(([draft]) => draft)
      .filter((draft) => draft.type === 'tool.progress' && draft.payload_json.tool_key === 'crm_contact_search_text')
    expect(progress).toHaveLength(count)
    expect(progress.every((draft) => draft.payload_json.progress.label_key === 'reader.chunk')).toBe(true)
    const afterHooks = hook.mock.calls.flatMap(([input], index) =>
      input.point === 'after_tool_execution' && input.toolName === 'crm_contact_search_text' ? [hook.mock.invocationCallOrder[index]!] : [])
    expect(afterHooks).toHaveLength(count)
    for (const [index, { row: settled, index: settlementIndex }] of readSettlements.entries()) {
      expect(settled).toMatchObject({
        stepId: 'step-begun', runId: RUN_ID, toolKey: 'crm_contact_search_text', resultStatus: failed ? 'error' : 'success',
        resultJson: { tool_result: toolResult },
      })
      const timings = settled.resultJson.runtime_timings
      for (const key of ['reader_ms', 'reader_returned_offset_ms', 'executor_returned_offset_ms',
        'post_executor_fence', 'knowledge_observe', 'after_tool_hook', 'tool_completed_offset_ms']) {
        expect(timings[key], key).toBeGreaterThanOrEqual(0)
      }
      expect(timings.executor_returned_offset_ms).toBeGreaterThanOrEqual(timings.reader_returned_offset_ms)
      expect(timings.tool_completed_offset_ms).toBeGreaterThanOrEqual(timings.executor_returned_offset_ms)
      expect(harness.beginStepRecord.mock.invocationCallOrder[readBegins[index]!.index]).toBeLessThan(
        harness.executeTool.mock.invocationCallOrder[readExecutions[index]!.index]!)
      expect(afterHooks[index]).toBeLessThan(harness.settleStepRecord.mock.invocationCallOrder[settlementIndex]!)
    }
    if (count === 2) {
      expect(readSettlements[0]!.row.resultJson.runtime_timings).not.toBe(
        readSettlements[1]!.row.resultJson.runtime_timings)
    }
  })
})

describe('post-dispatch tool rejection recovery boundary', () => {
  const resultPayload = {
    task_id: CHORE_ID,
    result_type: 'text',
    title: 'Draft result',
    content: 'Result body',
  }

  it('settles a rejected pure read against its begun step and stops the rest of the batch', async () => {
    harness.includeTaskResultCreate = true
    harness.executeTool.mockRejectedValueOnce(new Error('read unavailable'))
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'read-call', name: 'crm_contact_search_text', arguments: { query: 'contact' } },
          { id: 'later-write', name: 'task_result_create', arguments: resultPayload },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: 'The read did not complete.',
        toolCalls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        stopReason: 'end_turn',
      })

    await executeLoop(loopInput(taskInput), fakeDb())

    expect(harness.executeTool).toHaveBeenCalledTimes(1)
    expect(harness.executeTool.mock.calls[0][0].toolName).toBe('crm_contact_search_text')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.beginStepRecord).toHaveBeenCalledTimes(1)
    expect(harness.appendStepRecord).not.toHaveBeenCalled()
    expect(harness.settleStepRecord).toHaveBeenCalledTimes(1)
    expect(harness.settleStepRecord.mock.calls[0][0]).toMatchObject({
      stepId: 'step-begun',
      runId: RUN_ID,
      toolKey: 'crm_contact_search_text',
      resultStatus: 'error',
    })
    expect(harness.beginStepRecord.mock.calls[0][0]).toMatchObject({
      toolCallId: 'read-call',
      toolKey: 'crm_contact_search_text',
      inputJson: { query: 'contact' },
    })
  })

  it('leaves an ambiguous mutation running and fulfills the job without dispatching later calls', async () => {
    harness.includeTaskResultCreate = true
    vi.spyOn(schemaReadiness, 'isAgentRuntimeDurabilityReady').mockResolvedValue(true)
    const releaseLease = vi.spyOn(RunLeaseService.prototype, 'release').mockResolvedValue(undefined)
    const loadContext = vi.spyOn(fakeAdapter, 'loadContext')
    harness.executeTool.mockRejectedValueOnce(new Error('executor reply lost'))
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: '',
      toolCalls: [
        { id: 'result-call', name: 'task_result_create', arguments: resultPayload },
        {
          id: 'later-comment',
          name: 'task_comment_create',
          arguments: { task_id: CHORE_ID, body: 'Continue' },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result).toMatchObject({ runId: RUN_ID, status: 'yielded' })
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(1)
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
    expect(harness.executeTool.mock.calls[0][0].toolName).toBe('task_result_create')
    expect(harness.beginStepRecord).toHaveBeenCalledTimes(1)
    const begunIdentity = harness.beginStepRecord.mock.calls[0][0]
    expect(begunIdentity).toMatchObject({
      toolCallId: 'result-call',
      toolKey: 'task_result_create',
    })
    expect(harness.settleStepRecord).not.toHaveBeenCalled()
    expect(harness.appendStepRecord).toHaveBeenCalledTimes(1)
    const diagnostic = harness.appendStepRecord.mock.calls[0][0]
    expect(diagnostic).toMatchObject({
      toolKey: 'task_result_create',
      resultStatus: 'error',
      resultJson: {
        diagnostic: 'post_dispatch_outcome_unknown',
        original_tool_call_id: 'result-call',
        uncertain_step_id: 'step-begun',
      },
    })
    expect(diagnostic.toolCallId).toMatch(/^dispatch-error:/)
    expect(diagnostic.toolCallId).not.toBe('result-call')
    expect(loadContext).toHaveBeenCalledTimes(2)
    expect(harness.terminalRunWrites).not.toHaveBeenCalled()
    const sessionPatches = harness.sessionUpdates.mock.calls.map(([value]) => value.patch ?? value)
    expect(
      sessionPatches.some((patch: any) =>
        ['failed', 'cancelled', 'completed'].includes(patch.status)
      )
    ).toBe(false)
    expect(releaseLease).toHaveBeenCalledWith({
      runId: begunIdentity.runId,
      owner: begunIdentity.runLeaseOwner,
      generation: begunIdentity.runLeaseGeneration,
    }, expect.any(Date), TENANT_ID)
  })

  it('passes cancellation through the batch path to its existing terminal handler', async () => {
    harness.executeTool.mockRejectedValueOnce(new CanonicalAgentUserCancelledError())
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: '',
      toolCalls: [
        {
          id: 'cancelled-call',
          name: 'task_comment_create',
          arguments: { task_id: CHORE_ID, body: 'Do not write this.' },
        },
        {
          id: 'later-read',
          name: 'crm_contact_search_text',
          arguments: { query: 'contact' },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result).toMatchObject({ runId: RUN_ID, status: 'yielded' })
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
    expect(harness.executeTool.mock.calls[0][0].toolName).toBe('task_comment_create')
    expect(harness.settleStepRecord).not.toHaveBeenCalled()
    expect(harness.appendStepRecord).not.toHaveBeenCalled()
    expect(harness.terminalRunWrites).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          stop_reason: 'cancelled_by_user',
          decision_state_after: 'cancelled',
        }),
      })
    )
  })
})

describe('canonical background provider budget coverage', () => {
  it('places the claimed owner-bound subprocess result in the initial chat provider messages', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const resultInput = {
      contextBlockId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      pendingEventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      subprocessId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      resultId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      terminalStatus: 'completed',
      resultJson: { answer_ref: 'object:answer:initial' },
      evidenceRefs: [{ evidence_ref: 'evidence:initial', version_ref: 'v1' }],
      artifactRefs: [],
      createdRefs: [],
      unresolved: [],
      nextActions: [],
      createdAt: new Date('2026-10-04T00:00:00.000Z'),
    }
    harness.claimedSubprocessResultInputs = [resultInput, resultInput]

    await executeLoop(
      loopInput({
        sourceType: 'chat',
        sessionType: 'chat',
        sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        requestedByUserId: AUTH_ID,
      }),
      fakeDb()
    )

    const firstModelCall = harness.chatCompletionWithTools.mock.calls[0]
    expect(firstModelCall).toBeDefined()
    if (!firstModelCall) throw new Error('Chat model was not called')
    const modelInput = firstModelCall[0]
    const resultMessages = modelInput.messages.filter(
      (message: { role?: string; content?: unknown }) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.includes('subprocess_result_available')
    )
    expect(resultMessages).toHaveLength(1)
    const resultMessage = resultMessages[0]
    const resultContent = resultMessage?.content
    expect(typeof resultContent).toBe('string')
    if (typeof resultContent !== 'string')
      throw new Error('Subprocess result was not sent to model')
    expect(JSON.parse(resultContent)).toMatchObject({
      type: 'subprocess_result_available',
      subprocess_ref: { ref_kind: 'subprocess', ref_id: resultInput.subprocessId },
      result_ref: { ref_kind: 'subprocess_result', ref_id: resultInput.resultId },
      terminal_status: 'completed',
      result_json: resultInput.resultJson,
      evidence_refs: resultInput.evidenceRefs,
    })
  })

  it('does not synthesize subprocess-result context when the chat claim has no validated inputs', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }

    await executeLoop(
      loopInput({
        sourceType: 'chat',
        sessionType: 'chat',
        sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        requestedByUserId: AUTH_ID,
      }),
      fakeDb()
    )

    const firstModelCall = harness.chatCompletionWithTools.mock.calls[0]
    expect(firstModelCall).toBeDefined()
    if (!firstModelCall) throw new Error('Chat model was not called')
    expect(JSON.stringify(firstModelCall[0].messages)).not.toContain('subprocess_result_available')
  })

  it('passes authorized current-turn image bytes ephemerally with the server-derived actor', async () => {
    const assetId = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa'
    const assetVersionId = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb'
    const bytes = Buffer.from('private image bytes')
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.chatUploads = [
      {
        context_scope: 'current_turn',
        asset_id: assetId,
        asset_version_id: assetVersionId,
        filename: 'receipt.png',
        mime: 'image/png',
      },
      {
        context_scope: 'history',
        asset_id: 'cccccccc-0000-4000-8000-cccccccccccc',
        asset_version_id: 'dddddddd-0000-4000-8000-dddddddddddd',
        filename: 'old.png',
        mime: 'image/png',
      },
    ]
    harness.readImageForModel.mockResolvedValue({
      bytes,
      mime: 'image/png',
      assetId,
      assetVersionId,
      filename: 'receipt.png',
    })

    await executeLoop(
      loopInput({
        sourceType: 'chat',
        sessionType: 'chat',
        sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatSourceMessageId: 'chosen-message',
        requestedByUserId: AUTH_ID,
      }),
      fakeDb()
    )

    expect(harness.readImageForModel).toHaveBeenCalledTimes(1)
    expect(harness.readImageForModel).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: AUTH_ID,
      assetId,
      assetVersionId,
    })
    const modelInput = harness.chatCompletionWithTools.mock.calls[0]?.[0]
    expect(modelInput.imageInputs).toEqual([
      {
        role: 'user',
        content: [
          expect.objectContaining({ type: 'text' }),
          { type: 'image', media_type: 'image/png', data: bytes.toString('base64') },
        ],
      },
    ])
    expect(JSON.stringify(modelInput.messages)).not.toContain(bytes.toString('base64'))
    expect(JSON.stringify(modelInput.messages)).not.toContain('private image bytes')
  })

  it('carries a successful workspace image read from the worker loop into the DeepSeek wire request', async () => {
    const bytes = Buffer.from('private image bytes')
    const base64 = bytes.toString('base64')
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.includeWorkspaceReadTool = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.modelRuntime = {
      provider: 'openai',
      model: 'deepseek-v4-flash',
      maxTokens: 4096,
      provider_name: 'deepseek',
      apiKey: 'test-key',
      baseURL: '',
    }
    harness.readImageForModel.mockResolvedValue({
      bytes,
      mime: 'image/png',
      assetId: IMAGE_ASSET_ID,
      assetVersionId: 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb',
      filename: 'Registration.png',
    })

    const { AIService } = await vi.importActual<typeof import('../../../services/AIService')>(
      '../../../services/AIService'
    )
    const { ProviderClientDispatcher } = await vi.importActual<
      typeof import('../../../ai-runtime/gateway')
    >('../../../ai-runtime/gateway')
    const { aiCallTraceService } = await vi.importActual<
      typeof import('../../../ai-runtime/traces')
    >('../../../ai-runtime/traces')
    const { testResolvedProfile } = await vi.importActual<
      typeof import('../../../ai-runtime/testHelpers')
    >('../../../ai-runtime/testHelpers')

    harness.resolvedRuntimeProfile = testResolvedProfile(
      {
        id: PROFILE_ID,
        tenant_id: TENANT_ID,
        profile_key: 'canonical_agent.chat',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        max_tokens: 4096,
        reasoning_enabled: false,
        thinking_enabled: false,
        tool_mode: 'auto',
      },
      {
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        protocol: 'deepseek_chat_completions',
        supportsTools: true,
        preservesNativeToolTranscript: true,
      }
    )

    let realAIService: InstanceType<typeof AIService> | null = null
    harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
      realAIService ??= new AIService(harness.aiServiceConfig)
      return realAIService.chatCompletionWithTools(input)
    })

    const providerRequests: Array<Record<string, unknown>> = []
    const dispatcher = vi
      .spyOn(ProviderClientDispatcher.prototype, 'call')
      .mockImplementation(async (input) => {
        providerRequests.push(input.providerRequest.request as Record<string, unknown>)
        if (providerRequests.length === 1) {
          return {
            id: 'response-workspace-image-read',
            model: 'deepseek-v4-flash',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_document_image',
                      type: 'function',
                      function: {
                        name: 'workspace_read',
                        arguments: JSON.stringify(IMAGE_READ_PAYLOAD),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }
        }
        return {
          id: 'response-workspace-image-answer',
          model: 'deepseek-v4-flash',
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'The image is visible.' },
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }
      })
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    harness.executeTool.mockResolvedValueOnce(IMAGE_BROKER_RESULT)

    await executeLoop(
      loopInput({
        sourceType: 'chat',
        sessionType: 'chat',
        sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatSourceMessageId: 'chosen-message',
        requestedByUserId: AUTH_ID,
      }),
      fakeDb()
    )

    expect(dispatcher).toHaveBeenCalledTimes(2)
    expect(harness.executeTool.mock.calls.map(([input]) => input.toolName)).toEqual([
      'workspace_read',
      'chat_message_create',
    ])
    expect(harness.executeTool.mock.calls[0][0]).toMatchObject({
      tenantId: TENANT_ID,
      userId: AUTH_ID,
      toolName: 'workspace_read',
      payload: IMAGE_READ_PAYLOAD,
    })
    expect(harness.readImageForModel).toHaveBeenCalledTimes(1)
    expect(harness.readImageForModel).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: AUTH_ID,
      assetId: IMAGE_ASSET_ID,
      assetVersionId: null,
    })
    expect(JSON.stringify(providerRequests[0])).not.toContain('data:image/png;base64,')
    expect(providerRequests[1].model).toBe('deepseek-v4-flash')
    const wireMessages = providerRequests[1].messages as Array<Record<string, unknown>>
    const imageMessage = wireMessages.find(
      (message) =>
        message.role === 'user' &&
        Array.isArray(message.content) &&
        message.content.some((block: any) => block?.type === 'image_url')
    )
    expect(imageMessage?.content).toEqual(
      expect.arrayContaining([
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${base64}` },
        },
      ])
    )
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.chatCompletionWithTools.mock.calls[0][0]).not.toHaveProperty('imageInputs')
    expect(JSON.stringify(harness.chatCompletionWithTools.mock.calls[1][0].messages)).not.toContain(
      base64
    )
    expect(JSON.stringify(trace.mock.calls)).not.toContain(base64)
  })

  it('omits image inputs and preserves the normal call shape when an authorized read is unavailable', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.includeWorkspaceReadTool = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.chatCompletionWithTools
      .mockResolvedValueOnce(workspaceReadToolTurn())
      .mockResolvedValueOnce({
        content: 'This turn has ended.',
        toolCalls: [],
        usage: null,
        stopReason: 'end_turn',
      })
    harness.executeTool.mockResolvedValueOnce(IMAGE_BROKER_RESULT)

    await executeLoop(
      loopInput({
        sourceType: 'chat',
        sessionType: 'chat',
        sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatSourceMessageId: 'chosen-message',
        requestedByUserId: AUTH_ID,
      }),
      fakeDb()
    )

    expect(harness.readImageForModel).toHaveBeenCalledTimes(1)
    expect(harness.readImageForModel).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: AUTH_ID,
      assetId: IMAGE_ASSET_ID,
      assetVersionId: null,
    })
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    const modelInput = harness.chatCompletionWithTools.mock.calls[1]?.[0]
    expect(modelInput).not.toHaveProperty('imageInputs')
    expect(JSON.stringify(modelInput.messages)).not.toContain('image/png;base64,')
  })

  it('hands the exact chat message choice to the authorized resolver and rebinds the real gateway profile', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.readChatTurnModel.mockResolvedValue('qwen3.8-max')
    harness.modelRuntime = { ...harness.modelRuntime, provider: 'qwen', model: 'qwen3.8-max' }
    harness.resolvedRuntimeProfile = {
      profile: {
        id: PROFILE_ID,
        tenant_id: TENANT_ID,
        profile_key: 'canonical_agent.chat',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        max_tokens: 4096,
        reasoning_enabled: false,
        thinking_enabled: false,
        runtime_flags: { preserve: true },
      },
      capability: { model: 'deepseek-v4-flash', supportsTools: true, defaultMaxTokens: 4096 },
      source: 'tenant_binding',
      warnings: [],
      disabled_parameters: [],
      resolution_trace: ['approved-binding'],
    }
    const chatInput = {
      sourceType: 'chat',
      sessionType: 'chat',
      sourceEntityType: 'chat_thread',
      sourceEntityId: CHORE_ID,
      chatSourceMessageId: 'chosen-message',
      requestedByUserId: AUTH_ID,
    }
    await executeLoop(loopInput(chatInput), fakeDb())
    expect(harness.readChatTurnModel).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      CHORE_ID,
      'chosen-message'
    )
    expect(harness.resolveModelForUser).toHaveBeenCalledWith(
      TENANT_ID,
      AGENT_ID,
      AUTH_ID,
      'qwen3.8-max'
    )
    expect(harness.aiServiceConfig.apiKey).toBe('test-key')
    expect(harness.aiServiceConfig.canonicalRunSettings).toMatchObject({ historyConversion: 'canonical', writer: 'chat_writer' })
    const resolved = harness.aiServiceConfig.runtimeOptions.resolvedProfile
    expect(resolved.profile).toMatchObject({
      tenant_id: TENANT_ID,
      model: 'qwen3.8-max',
      provider: 'qwen',
      runtime_flags: { preserve: true },
    })
    expect(resolved.resolution_trace).toEqual(['approved-binding'])
    expect(resolved.warnings).toEqual([])

    harness.aiServiceConfig = null
    harness.resolveModelForUser.mockRejectedValueOnce(new Error('credential revoked'))
    await expect(executeLoop(loopInput(chatInput), fakeDb())).rejects.toThrow('credential revoked')
    expect(harness.aiServiceConfig).toBeNull()
  })
  it('sends no SARA output cap: the documented model maximum goes on the wire and the reservation holds the empirical bound', async () => {
    harness.modelRuntime = {
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      maxTokens: null,
      provider_name: 'deepseek',
      apiKey: 'test-key',
      baseURL: '',
    }
    harness.resolvedRuntimeProfile = {
      profile: {
        id: PROFILE_ID,
        tenant_id: TENANT_ID,
        profile_key: 'global.default',
        label: 'Global default',
        description: null,
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        protocol: 'deepseek_chat_completions',
        is_enabled: true,
        is_system: true,
        max_tokens: null,
        temperature: null,
        top_p: null,
        presence_penalty: null,
        frequency_penalty: null,
        response_format: {},
        reasoning_enabled: false,
        reasoning_effort: null,
        thinking_enabled: false,
        thinking_config: {},
        tool_mode: 'auto',
        runtime_flags: {},
      },
      capability: {
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        protocol: 'deepseek_chat_completions',
        maxOutputTokens: 393_216,
        omittedMaxTokens: 'lower_default',
        contextWindow: 1_000_000,
        supportedThinkingModes: ['enabled', 'disabled'],
      },
      source: 'built_in_default',
      warnings: [],
      disabled_parameters: [],
      resolution_trace: [],
    }

    await executeLoop(loopInput(taskInput), fakeDb())

    // Decided 2026-10-08: no default output cap. The loop passes no limit on; the adapter then
    // sends DeepSeek's documented maximum because DeepSeek's own omitted default is lower.
    expect(harness.aiServiceConfig.maxTokens).toBeUndefined()
    const profile = harness.aiServiceConfig.runtimeOptions.resolvedProfile
    expect(profile.profile.max_tokens).toBeNull()
    const { getProviderAdapter } = await import('../../../ai-runtime/adapters')
    const providerRequest = getProviderAdapter({
      provider: profile.capability.provider,
      protocol: profile.capability.protocol,
    }).buildInitialRequest({
      profile,
      messages: [],
      tools: [],
      tool_mode: 'none',
      runtime_context: {} as any,
    })
    expect(providerRequest.request.max_tokens).toBe(393_216)
    const { conservativeTextTokenReservation } = await import('../../../ai-runtime/usage/budget')
    expect(
      conservativeTextTokenReservation(
        JSON.stringify(providerRequest.request),
        providerRequest.request.max_tokens as number
      )
    ).toMatchObject({ complete: false, quantity: expect.any(BigInt) })
  })
})

describe('principal refusal reaching the executor', () => {
  it('hands the executor the loader reason when a run another member started has no principal', async () => {
    harness.currentInteraction = ownerProfile
    harness.principal = null
    harness.principalRefusal = 'Mail access only on runs started by the task owner.'
    const runtime = await runtimeFor(taskInput)
    expect(harness.executeTool.mock.calls[0][0].userId).toBeNull()
    expect(runtime.principalRefusal).toBe('Mail access only on runs started by the task owner.')
  })

  it('hands no refusal to a run that acts for its owner', async () => {
    harness.currentInteraction = ownerProfile
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.principalRefusal = null
    expect((await runtimeFor(taskInput)).principalRefusal).toBeNull()
  })
})

describe('Task tool hat authority', () => {
  it('uses the loaded Task hat when a heartbeat run has no hat hint', async () => {
    expect((await runtimeFor(taskInput)).activeHatId).toBe(HAT_ID)
  })

  it('does not let a queued hat hint replace the loaded Task hat', async () => {
    expect((await runtimeFor({ ...taskInput, hatId: AUTH_ID })).activeHatId).toBe(HAT_ID)
  })
})

describe('the task content rule, re-checked before each mail read', () => {
  const FOREIGN = 'Mail access only on tasks whose content comes only from the task owner.'
  const owner = () => {
    harness.currentInteraction = ownerProfile
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
  }

  it('hands the executor the refusal the loader found', async () => {
    owner()
    harness.mailAccessRefusal = FOREIGN
    const runtime = await runtimeFor(taskInput)
    expect(await runtime.mailAccessCheck()).toBe(FOREIGN)
  })

  it("re-reads the task's authors: another member's comment during the run withdraws mail", async () => {
    owner()
    const runtime = await runtimeFor(taskInput)
    harness.selectRows['task_comment as comment'] = [
      { author_user_id: AUTH_ID, created_at: new Date() },
    ]
    expect(await runtime.mailAccessCheck()).toBeNull()

    harness.selectRows['task_comment as comment'].push({
      author_user_id: '88888888-8888-4888-8888-888888888888',
      created_at: new Date(),
    })
    expect(await runtime.mailAccessCheck()).toBe(FOREIGN)
  })

  it('counts another human edit in the audit trail the same way', async () => {
    owner()
    const runtime = await runtimeFor(taskInput)
    harness.selectRows['audit_revisions as revision'] = [
      { actor_id: '88888888-8888-4888-8888-888888888888', created_at: new Date() },
    ]
    expect(await runtime.mailAccessCheck()).toBe(FOREIGN)
  })
})

describe('mail-derived output remains exact in its write-ahead step row', () => {
  const mail = JSON.stringify({ id: 'm1', subject: 'Offer', body_text: 'Private terms' })
  const TASK_UPDATED_AT = '2026-09-25T10:00:00.000Z'

  async function runMailThenWrites() {
    harness.currentInteraction = ownerProfile
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.executeTool.mockImplementation(async (input: any) => {
      if (input.toolName === 'email_message_read') {
        recordPrincipalMailRead(input, mail)
        return mail
      }
      return JSON.stringify({ ok: true })
    })
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'call-mail', name: 'email_message_read', arguments: { message_id: 'm1' } },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'call-comment',
            name: 'task_comment_create',
            arguments: {
              task_id: CHORE_ID,
              body: 'Summary of the offer',
              expected_task_updated_at: TASK_UPDATED_AT,
            },
          },
          { id: 'call-task', name: 'task_create', arguments: { title: '  Follow up  ', description: '  Terms\n' } },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
    await executeLoop(loopInput(taskInput), fakeDb())
    const executed = (tool: string) =>
      harness.executeTool.mock.calls.find(([input]) => input.toolName === tool)?.[0].payload
    const stored = (tool: string) =>
      [...harness.beginStepRecord.mock.calls, ...harness.appendStepRecord.mock.calls]
        .map(([identity]) => identity)
        .find((identity) => identity.toolKey === tool)?.normalizedInputJson
    return { executed, stored }
  }

  it('stores the exact model text without mail labels or whitespace changes', async () => {
    const { executed, stored } = await runMailThenWrites()

    expect(executed('task_comment_create').body).toBe('Summary of the offer')
    expect(stored('task_comment_create')).toEqual(executed('task_comment_create'))
    expect(executed('task_create')).toMatchObject({
      title: '  Follow up  ',
      description: '  Terms\n',
    })
    expect(stored('task_create')).toEqual(executed('task_create'))
  })

  it('lets recovery prove the task_create landing: the step key is the key CoreEngine got', async () => {
    const { executed, stored } = await runMailThenWrites()
    const writerKey = computeCanonicalCoreEngineIdempotencyKey(
      'task_create',
      canonicalAgentToolSchemas.task_create.parse(executed('task_create'))
    )
    const stepKey = computeCanonicalCoreEngineIdempotencyKey('task_create', stored('task_create'))
    expect(stepKey).toBe(writerKey)

    // The journal holds the row CoreEngine wrote under the writer's key; recovery looks it up by
    // the step's key and finds it, so it does not create the task a second time.
    const journal = recoveryDb({
      action_log: (where) =>
        where.idempotency_key === writerKey
          ? [
              {
                id: 'log-1',
                status: 'success',
                idempotency_key: writerKey,
                result_json: {
                  data: [{ type: 'task.create.result', task: { id: 'created-task' } }],
                },
              },
            ]
          : [],
      task: () => [{ id: 'created-task', assigned_agent_id: null, status: 'todo' }],
    })
    const reconcile = (normalizedInputJson: Record<string, unknown>) =>
      new ActionLogStepReconciler({ db: journal, agentId: AGENT_ID }).reconcile({
        tenantId: TENANT_ID,
        step: {
          toolKey: 'task_create',
          coreEngineIdempotencyKey: computeCanonicalCoreEngineIdempotencyKey(
            'task_create',
            normalizedInputJson
          ),
          actionLogId: null,
          normalizedInputJson,
        } as any,
      })
    expect((await reconcile(stored('task_create'))).kind).toBe('landed')
    // A genuinely different request must not claim this write's journal.
    expect((await reconcile({ title: 'Different follow up' })).kind).toBe('not_found')
  })

  it('lets recovery prove the task_comment_create landing by its stored body', async () => {
    const { executed, stored } = await runMailThenWrites()
    const writtenBody = String(executed('task_comment_create').body).trim()
    const comments = recoveryDb({
      task: () => [{ id: CHORE_ID, updated_at: new Date('2026-09-25T10:00:05.000Z') }],
      task_comment: (where) => (where.body === writtenBody ? [{ id: 'comment-1' }] : []),
    })
    const reconcile = (normalizedInputJson: Record<string, unknown>) =>
      new VersionFenceStepReconciler({ db: comments, agentId: AGENT_ID }).reconcile({
        tenantId: TENANT_ID,
        step: { toolKey: 'task_comment_create', normalizedInputJson } as any,
      })
    expect((await reconcile(stored('task_comment_create'))).kind).toBe('landed')
    // A genuinely different comment must not claim the persisted effect.
    expect(
      (
        await reconcile({
          ...stored('task_comment_create'),
          body: 'Different summary',
        })
      ).kind
    ).toBe('unsupported')
  })
})

/** A read-only double answering each table from its `where` column/value pairs. */
function recoveryDb(
  tables: Record<string, (where: Record<string, unknown>) => Array<Record<string, unknown>>>
): any {
  return {
    selectFrom(table: string) {
      const name = table.split(' ')[0]!
      const where: Record<string, unknown> = {}
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'where')
              return (column: unknown, _op: unknown, value: unknown) => {
                if (typeof column === 'string') where[column.split('.').pop()!] = value
                return query
              }
            if (key === 'execute') return async () => tables[name]?.(where) ?? []
            if (key === 'executeTakeFirst') return async () => (tables[name]?.(where) ?? [])[0]
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
  }
}

const researchCompletion = {
  result_json: { finding: 'The source confirms the value.' },
  evidence_refs: [{ evidence_ref: 'web:https://example.test/finding' }],
  artifact_refs: [],
  created_refs: [],
  unresolved: [],
  next_actions: [],
}

describe('Task repeated deterministic tool-error circuit', () => {
  const schemaFailure = JSON.stringify({
    error_code: 'SCHEMA_VALIDATION_FAILED',
    message: 'Missing expected_output_schema_json',
    runtime_retryable: false,
    planner_retryable: true,
  })
  const fenceFailure = JSON.stringify({
    error_code: 'EXECUTION_ERROR',
    message: 'The employee hat is not allowed for this task.',
    runtime_retryable: false,
    planner_retryable: false,
  })
  const noToolTurn = {
    content: 'The turn is blocked.',
    toolCalls: [],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
    stopReason: 'end_turn',
  }

  function taskToolTurn(name: string, argumentsValue: Record<string, unknown>, id: string) {
    return {
      content: '',
      toolCalls: [{ id, name, arguments: argumentsValue }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }
  }

  function sessionPatches() {
    return harness.sessionUpdates.mock.calls.map(([value]) => value.patch ?? value)
  }

  async function runDelegateThen(inputPayload: Record<string, unknown>, afterFailure?: string) {
    fakeAdapter.sourceType = 'task'
    harness.sourceType = 'task'
    harness.returnSessionOnLockedRead = true
    const toolResults = afterFailure ? [fenceFailure, JSON.stringify({ ok: true })] : [fenceFailure]
    harness.executeTool.mockReset()
    for (const result of toolResults) harness.executeTool.mockResolvedValueOnce(result)
    const turns = [taskToolTurn('task_delegate_employee', inputPayload, 'delegate-call')]
    if (afterFailure === 'report') {
      turns.push(
        taskToolTurn('task_comment_create', { body: 'I could not proceed.' }, 'report-call')
      )
    } else if (afterFailure === 'business') {
      turns.push(
        taskToolTurn(
          'task_status_move',
          { task_id: CHORE_ID, status: 'in_progress' },
          'business-call'
        )
      )
    }
    turns.push(noToolTurn)
    harness.chatCompletionWithTools.mockReset()
    for (const turn of turns) harness.chatCompletionWithTools.mockResolvedValueOnce(turn)
    return executeLoop(loopInput(taskInput), fakeDb())
  }

  async function runWithRetryablePrelude(inputPayload: Record<string, unknown>) {
    fakeAdapter.sourceType = 'task'
    harness.sourceType = 'task'
    harness.returnSessionOnLockedRead = true
    harness.executeTool
      .mockReset()
      .mockResolvedValueOnce(schemaFailure)
      .mockResolvedValueOnce(fenceFailure)
      .mockResolvedValueOnce(JSON.stringify({ ok: true }))
    harness.chatCompletionWithTools
      .mockReset()
      .mockResolvedValueOnce(
        taskToolTurn('task_delegate_employee', { task_id: CHORE_ID }, 'schema-call')
      )
      .mockResolvedValueOnce(taskToolTurn('task_delegate_employee', inputPayload, 'fence-call'))
      .mockResolvedValueOnce(
        taskToolTurn('task_comment_create', { body: 'I could not proceed.' }, 'report-call')
      )
      .mockResolvedValueOnce(noToolTurn)
    return executeLoop(loopInput(taskInput), fakeDb())
  }

  async function runReadOnlyThenFailure(toolName: string, failure: string) {
    fakeAdapter.sourceType = 'task'
    harness.sourceType = 'task'
    harness.returnSessionOnLockedRead = true
    harness.executeTool
      .mockReset()
      .mockResolvedValueOnce(JSON.stringify({ ok: true, capabilities: [] }))
      .mockResolvedValueOnce(failure)
    harness.chatCompletionWithTools
      .mockReset()
      .mockResolvedValueOnce(taskToolTurn('get_my_capabilities', {}, 'capabilities-call'))
      .mockResolvedValueOnce(
        taskToolTurn(toolName, { query: 'current task evidence' }, 'blocked-call')
      )
      .mockResolvedValueOnce(noToolTurn)
    return executeLoop(loopInput(taskInput), fakeDb())
  }

  it('parks after the second exact nonretryable fence, despite payload changes and retryable/reporting calls', async () => {
    const first = await runWithRetryablePrelude({
      task_id: CHORE_ID,
      employee_id: 'employee-a',
      title: 'First delegation wording',
      deadline: '2026-10-01T23:00:00.000Z',
      expected_output_schema_json: { type: 'object' },
    })
    expect(first.status).toBe('yielded')
    const firstPark = sessionPatches().find(
      (patch) => patch.status === 'yielding' && patch.failure_fingerprint
    )
    expect(firstPark).toMatchObject({
      consecutive_failures: 1,
      last_forced_yield_reason: 'scheduled_recheck',
    })
    expect(firstPark.next_recheck_at).toBeInstanceOf(Date)
    expect(firstPark.failure_fingerprint).toBeTruthy()

    harness.failures = firstPark.consecutive_failures
    harness.failureFingerprint = firstPark.failure_fingerprint
    harness.sessionUpdates.mockReset()
    harness.wakeCauses = [
      {
        causeId: 'wake-cause-1',
        eventType: 'timer',
        sourceRunId: null,
        reason: 'scheduled_recheck',
        availableAt: new Date(Date.now() - 60_000),
        createdAt: new Date(Date.now() - 60_000),
        payload: { reason: 'scheduled_recheck' },
      },
    ]

    const second = await runWithRetryablePrelude({
      task_id: CHORE_ID,
      employee_id: 'employee-b',
      title: 'Changed delegation wording',
      deadline: '2026-10-02T01:00:00.000Z',
      expected_output_schema_json: { type: 'object', properties: { result: { type: 'string' } } },
    })
    expect(second.status).toBe('failed')
    expect(harness.loadWakeCauses).toHaveBeenCalled()
    expect(harness.loadWakeCauses.mock.calls.some(([input]) => input.causeCount === 1)).toBe(true)
    const blocked = sessionPatches()
      .filter((patch) => patch.status === 'failed')
      .at(-1)
    expect(blocked).toMatchObject({
      status: 'failed',
      decision_state: 'blocked',
      awaiting_input: false,
      next_recheck_at: null,
      last_forced_yield_reason: 'repeated_non_retryable_tool_failure',
      consecutive_failures: 2,
      failure_fingerprint: firstPark.failure_fingerprint,
    })
    expect(
      sessionPatches().some(
        (patch) => patch.status === 'yielding' && patch.next_recheck_at instanceof Date
      )
    ).toBe(false)
    expect(harness.acknowledgeWakeCauses).toHaveBeenCalledTimes(1)
    expect(harness.acknowledgeWakeCauses.mock.calls[0]?.[0].applications).toEqual([
      { causeId: 'wake-cause-1', iteration: expect.any(Number) },
    ])
  })

  it('does not reset a deterministic failure after a successful read-only capability call', async () => {
    const deterministicFailure = JSON.stringify({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'Asset search request failed schema validation.',
      runtime_retryable: false,
      planner_retryable: false,
    })
    const first = await runReadOnlyThenFailure('document_find', deterministicFailure)
    expect(first.status).toBe('yielded')
    const firstPark = sessionPatches().find(
      (patch) => patch.status === 'yielding' && patch.failure_fingerprint
    )
    expect(firstPark).toMatchObject({
      consecutive_failures: 1,
      last_forced_yield_reason: 'scheduled_recheck',
    })
    expect(firstPark.next_recheck_at).toBeInstanceOf(Date)
    expect(firstPark.failure_fingerprint).toBeTruthy()

    harness.failures = firstPark.consecutive_failures
    harness.failureFingerprint = firstPark.failure_fingerprint
    harness.sessionUpdates.mockReset()
    const second = await runReadOnlyThenFailure('document_find', deterministicFailure)

    expect(second.status).toBe('failed')
    expect(sessionPatches().filter((patch) => patch.status === 'yielding')).toHaveLength(0)
    expect(sessionPatches().at(-1)).toMatchObject({
      status: 'failed',
      decision_state: 'blocked',
      awaiting_input: false,
      next_recheck_at: null,
      last_forced_yield_reason: 'repeated_non_retryable_tool_failure',
      consecutive_failures: 2,
      failure_fingerprint: firstPark.failure_fingerprint,
    })
  })

  it.each(['todo', 'in_progress', 'review', 'blocked'] as const)(
    'holds principal mail output blocks in %s with a safe reason and no timer',
    async (status) => {
      harness.taskStatus = status
      harness.returnSessionOnLockedRead = true
      harness.currentInteraction = ownerProfile
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      const mail = JSON.stringify({ id: 'm1', subject: 'TEST offer', body_text: 'TEST private terms' })
      const denials: Array<{ error_code: string; detected: { reason: string; tool_name: string } }> = []
      harness.executeTool.mockImplementation(async (input) => {
        const refusal = await principalMailRefusal(input)
        if (refusal) {
          denials.push(JSON.parse(refusal))
          return refusal
        }
        if (input.toolName === 'email_message_read') {
          recordPrincipalMailRead(input, mail)
          harness.selectRows['task_comment as comment'] = [
            { author_user_id: '88888888-8888-4888-8888-888888888888', created_at: new Date() },
          ]
          return mail
        }
        return JSON.stringify({ ok: true })
      })

      harness.chatCompletionWithTools
        .mockResolvedValueOnce(taskToolTurn('email_message_read', { message_id: 'm1' }, 'mail'))
        .mockResolvedValueOnce(taskToolTurn(
          'task_comment_create', { task_id: CHORE_ID, body: 'TEST comment' }, 'comment'
        ))
        .mockResolvedValueOnce(taskToolTurn(
          'person_question_ask', { task_id: CHORE_ID, question: 'TEST question?' }, 'question'
        ))
        .mockResolvedValueOnce(noToolTurn)
      const db = fakeDb()
      const result = await executeLoop(loopInput(taskInput), db)

      expect(result.status).toBe('failed')
      expect(denials.map(({ error_code, detected }) => ({ error_code, detected }))).toEqual([
        {
          error_code: 'POLICY_DENIED',
          detected: { reason: 'principal_mail_output_blocked', tool_name: 'task_comment_create' },
        },
        {
          error_code: 'POLICY_DENIED',
          detected: { reason: 'principal_mail_output_blocked', tool_name: 'person_question_ask' },
        },
      ])
      const held = sessionPatches().at(-1)
      expect(held).toMatchObject({
        status: 'failed',
        decision_state: 'blocked',
        awaiting_input: true,
        next_recheck_at: null,
        last_forced_yield_reason: 'principal_mail_output_blocked',
        consecutive_failures: 1,
      })
      expect(harness.terminalRunWrites.mock.calls.at(-1)?.[0].patch.error_json).toEqual({
        reason: 'principal_mail_output_blocked',
        detected_reason: 'principal_mail_output_blocked',
        tool_key: 'person_question_ask',
        tool_error_code: 'POLICY_DENIED',
        failure_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      expect(sessionPatches().some((patch) => patch.next_recheck_at instanceof Date)).toBe(false)
      expect(harness.pendingChatWrite).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'session.timer_wake' })
      )

      harness.selectRows['agent_session'] = [{ ...sessionRow(), ...held }]
      const ownerComment = {
        id: 'owner-followup-comment',
        author_user_id: AUTH_ID,
        body: 'TEST owner follow-up',
        created_at: new Date(held.last_task_snapshot_at.getTime() + 1),
      }
      vi.spyOn(fakeAdapter, 'loadContext').mockImplementationOnce(async () => {
        const context = buildContext()
        context.task.updated_at = ownerComment.created_at
        context.comments = [ownerComment]
        return context
      })
      harness.chatCompletionWithTools.mockResolvedValueOnce(
        taskToolTurn('get_my_capabilities', {}, 'owner-follow-up')
      )
      await executeLoop(loopInput({ ...taskInput, requestedByUserId: AUTH_ID, reason: 'manual_run' }), db)
      expect(sessionPatches()).toContainEqual(expect.objectContaining({
        status: 'active', awaiting_input: false, session_version: 2,
      }))
      expect(harness.executeTool).toHaveBeenLastCalledWith(
        expect.objectContaining({ toolName: 'get_my_capabilities', userId: AUTH_ID })
      )
    }
  )

  it('leaves retryable terminal tool failures on the existing timer path', async () => {
    fakeAdapter.sourceType = 'task'
    harness.sourceType = 'task'
    harness.returnSessionOnLockedRead = true
    harness.executeTool.mockReset().mockResolvedValueOnce(
      JSON.stringify({
        error_code: 'UPSTREAM_UNAVAILABLE',
        message: 'Provider is temporarily unavailable.',
        runtime_retryable: true,
        planner_retryable: true,
      })
    )
    harness.chatCompletionWithTools
      .mockReset()
      .mockResolvedValueOnce(
        taskToolTurn('task_delegate_employee', { task_id: CHORE_ID }, 'retryable')
      )
      .mockResolvedValueOnce(noToolTurn)

    const result = await executeLoop(loopInput(taskInput), fakeDb())
    const parked = sessionPatches().find((patch) => patch.status === 'yielding')
    expect(result.status).toBe('yielded')
    expect(parked?.next_recheck_at).toBeInstanceOf(Date)
    expect(parked?.last_forced_yield_reason).toBe('scheduled_recheck')
    expect(harness.acknowledgeWakeCauses).not.toHaveBeenCalled()
  })

  it('does not circuit-break when a business tool succeeds after the same error', async () => {
    const first = await runDelegateThen({ task_id: CHORE_ID, employee_id: 'employee-a' })
    expect(first.status).toBe('yielded')
    const firstPark = sessionPatches().find(
      (patch) => patch.status === 'yielding' && patch.failure_fingerprint
    )
    expect(firstPark?.failure_fingerprint).toBeTruthy()

    harness.failures = firstPark.consecutive_failures
    harness.failureFingerprint = firstPark.failure_fingerprint
    harness.sessionUpdates.mockReset()
    const second = await runDelegateThen(
      { task_id: CHORE_ID, employee_id: 'employee-b' },
      'business'
    )

    expect(second.status).toBe('yielded')
    const progressPark = sessionPatches().find((patch) => patch.status === 'yielding')
    expect(progressPark).toMatchObject({
      consecutive_failures: 0,
      failure_fingerprint: null,
      last_forced_yield_reason: 'scheduled_recheck',
    })
    expect(progressPark.next_recheck_at).toBeInstanceOf(Date)
  })
})

function researchSubmitTurn(argumentsValue: unknown, id: string) {
  return {
    content: '',
    toolCalls: [{ id, name: 'research_result_submit', arguments: argumentsValue }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  }
}

describe('AR01 Task persisted outcome owner', () => {
  it('does not complete an open Task from final-sounding prose and provider end_turn', async () => {
    harness.taskStatus = 'in_progress'
    harness.chatCompletionWithTools.mockResolvedValue({
      content: 'The task is finished and everything is done.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).not.toBe('completed')
    expect(harness.researchResultCommits).not.toHaveBeenCalled()
  })

  it('parks the current Task session without a timer when required root work is still open', async () => {
    harness.taskStatus = 'done'
    harness.workGateReadiness.mockResolvedValue(
      availableWorkGateReadiness({
        completionInput: { reviewerSeparationRequired: true },
        completion: {
          outcome: 'blocked',
          code: 'COMPLETION_BLOCKED',
          requestedTransition: 'done',
          blockerFingerprint: 'root-has-open-child',
          blockers: [{ code: 'REQUIRED_DELEGATION_OPEN', ref: 'task:child' }],
          recommendedTools: [],
        },
        review: { required: true, current: true, state: 'requested' },
      })
    )
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'The task is finished.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('yielded')
    expect(harness.sessionUpdates).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'yielding',
        decision_state: 'needs_follow_up',
        awaiting_input: false,
        next_recheck_at: null,
        last_forced_yield_reason: 'work_gate_blocked:REQUIRED_DELEGATION_OPEN',
      })
    )
    const sessionPatches = harness.sessionUpdates.mock.calls.map(
      (call: any[]) => call[0] as Record<string, unknown>
    )
    expect(sessionPatches.some((patch) => patch.next_recheck_at instanceof Date)).toBe(false)
    expect(harness.workGateReadiness.mock.calls[0]?.[1]).toMatchObject({
      tenantId: TENANT_ID,
      taskId: CHORE_ID,
      sessionId: SESSION_ID,
      actorEmployeeId: AGENT_ID,
      sessionVersion: harness.claimedSessionVersion,
      runId: RUN_ID,
      runLeaseOwner: 'test-owner',
      runLeaseGeneration: 1,
    })
  })

  it('parks as unavailable rather than completing or scheduling a paid retry', async () => {
    harness.taskStatus = 'done'
    harness.workGateReadiness.mockResolvedValue({ status: 'unavailable' })
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'The task is finished.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('yielded')
    expect(harness.sessionUpdates).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'yielding',
        decision_state: 'needs_follow_up',
        awaiting_input: false,
        next_recheck_at: null,
        last_forced_yield_reason: 'work_gate_unavailable',
      })
    )
    const sessionPatches = harness.sessionUpdates.mock.calls.map(
      (call: any[]) => call[0] as Record<string, unknown>
    )
    expect(sessionPatches.some((patch) => patch.next_recheck_at instanceof Date)).toBe(false)
  })

  it('does not finish a Task from an allowed completion gate with a stale required Review', async () => {
    harness.taskStatus = 'done'
    harness.workGateReadiness.mockResolvedValue(
      availableWorkGateReadiness({
        completionInput: { reviewerSeparationRequired: true },
        review: { required: true, current: false, state: 'accepted' },
      })
    )
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'The task is finished.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('yielded')
    expect(harness.sessionUpdates).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'yielding',
        decision_state: 'needs_follow_up',
        next_recheck_at: null,
        last_forced_yield_reason: 'work_gate_review_stale',
      })
    )
  })

  it('waits without a timer after Review acceptance until the separate Task completion arrives', async () => {
    harness.taskStatus = 'review'
    harness.workGateReadiness.mockResolvedValue(
      availableWorkGateReadiness({
        taskStatus: 'review',
        completionInput: { reviewerSeparationRequired: true },
        review: { required: true, current: true, state: 'accepted' },
      })
    )
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'Review is accepted.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('yielded')
    expect(harness.sessionUpdates).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'yielding',
        decision_state: 'needs_follow_up',
        awaiting_input: false,
        next_recheck_at: null,
        last_forced_yield_reason: 'work_gate_waiting_for_completion',
      })
    )
  })

  it('terminalizes only the current Task session when completion and any required Review are current', async () => {
    harness.taskStatus = 'done'
    harness.workGateReadiness.mockResolvedValue(
      availableWorkGateReadiness({
        completionInput: { reviewerSeparationRequired: true },
        review: { required: true, current: true, state: 'accepted' },
      })
    )
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'The task is finished.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('completed')
    expect(harness.sessionUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed', decision_state: 'done_candidate' })
    )
  })

  it('does not complete or schedule a timer when the fresh Task projection is not done', async () => {
    // The loop context can be stale by the time the no-tool finalizer runs. Fresh persisted
    // Task status is a required part of this read-only readiness projection.
    harness.taskStatus = 'done'
    harness.workGateReadiness.mockResolvedValue(
      availableWorkGateReadiness({ taskStatus: 'in_progress' })
    )
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'The task is finished.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('yielded')
    expect(harness.sessionUpdates).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'yielding',
        decision_state: 'needs_follow_up',
        awaiting_input: false,
        next_recheck_at: null,
        last_forced_yield_reason: 'work_gate_waiting_for_completion',
      })
    )
    const sessionPatches = harness.sessionUpdates.mock.calls.map(
      (call: any[]) => call[0] as Record<string, unknown>
    )
    expect(sessionPatches.some((patch) => patch.next_recheck_at instanceof Date)).toBe(false)
  })

  it('terminalizes a clean root Task from parent-result incorporation without requiring root Review', async () => {
    harness.taskStatus = 'done'
    harness.workGateReadiness.mockResolvedValue(
      availableWorkGateReadiness({
        completionInput: {
          workRef: `task:${CHORE_ID}`,
          requestedTransition: 'done',
          modelDeclaredDone: false,
          endTurnRequested: true,
          children: [
            {
              kind: 'delegation',
              ref: 'delegation:child-1',
              required: true,
              terminal: true,
              resultRequired: true,
              resultRef: 'result:child-1',
              resultDelivered: true,
              incorporationEvidenceRefs: ['result:root'],
            },
          ],
          businessDependencies: [],
          humanInputs: [],
          finalResultRef: 'result:root',
          definitionOfDone: [],
          requiredOutputSlots: [],
          closeReadinessPassed: true,
          reviewerSeparationRequired: false,
          requesterEmployeeId: AGENT_ID,
          responsibleEmployeeId: AGENT_ID,
          reviewerEmployeeId: null,
          unresolvedFailureRefs: [],
          occAnchorsCurrent: true,
        },
        review: { required: false, current: true, state: null },
      })
    )
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'The root task is complete.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('completed')
    expect(harness.sessionUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed', decision_state: 'done_candidate' })
    )
  })

  it('completes from the persisted Task done status without requiring a separate TaskResult', async () => {
    harness.taskStatus = 'done'
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'The task is finished.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(taskInput), fakeDb())

    expect(result.status).toBe('completed')
    expect(harness.researchResultCommits).not.toHaveBeenCalled()
  })

  it('surfaces a thrown wake acknowledgement after a completed Task commit without failing the session', async () => {
    const finalAt = new Date('2026-10-06T18:00:00.000Z')
    harness.taskStatus = 'done'
    harness.taskResults = [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        task_id: CHORE_ID,
        tenant_id: TENANT_ID,
        status: 'final',
        agent_session_run_id: RUN_ID,
        created_by_agent_id: AGENT_ID,
        created_at: finalAt,
        updated_at: finalAt,
      },
    ]
    harness.wakeCauses = [
      {
        causeId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        eventType: 'session.task_due_wake',
        sourceRunId: null,
        reason: 'task.due_date',
        availableAt: new Date(finalAt.getTime() - 60_000),
        createdAt: new Date(finalAt.getTime() - 60_000),
        payload: {
          task_id: CHORE_ID,
          due_date: finalAt.toISOString(),
          task_due_source: {
            schema: 'sara.task-due-source.v1',
            due_date_token: 'due-date-token-1',
            assignment_version: 'assignment-version-1',
            mandate_version: null,
            task_updated_at_token: 'task-updated-at-token-1',
          },
        },
      },
    ]
    harness.returnSessionOnLockedRead = true
    harness.terminalRunWriteRefusesRepeat = true
    const originalError = Object.assign(
      new Error('private task text https://private.example.test/raw'),
      { code: 'UPSTREAM_UNAVAILABLE' }
    )
    harness.acknowledgeWakeCauses.mockRejectedValueOnce(originalError)
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'Task done.',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      stopReason: 'end_turn',
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    let caught: unknown = null
    try {
      await executeLoop(loopInput(taskInput), fakeDb())
    } catch (error) {
      caught = error
    }

    expect(caught).toMatchObject({
      name: 'CommittedSessionWakeCauseAcknowledgementError',
      terminalStatus: 'completed',
      acknowledgementOutcome: 'write_failed',
      originalErrorName: 'Error',
      originalErrorCode: 'UPSTREAM_UNAVAILABLE',
    })
    expect((caught as Error).message).not.toContain('private task text')
    expect(harness.acknowledgeWakeCauses).toHaveBeenCalledTimes(1)
    expect(harness.terminalRunWrites).toHaveBeenCalledTimes(1)
    expect(harness.terminalRunWrites.mock.calls[0]?.[0]).toMatchObject({
      runId: RUN_ID,
      patch: { decision_state_after: 'done_candidate', error_json: null },
    })
    const sessionPatches = harness.sessionUpdates.mock.calls.map(
      ([value]: [any]) => value.patch ?? value
    )
    expect(sessionPatches).toContainEqual(
      expect.objectContaining({ status: 'completed', decision_state: 'done_candidate' })
    )
    expect(sessionPatches.some((patch: any) => patch.status === 'failed')).toBe(false)
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('Session wake cause acknowledgement was refused'),
      expect.objectContaining({
        event: 'canonical_agent_session_wake_cause_ack_refused',
        terminal_status: 'completed',
        acknowledgement_outcome: 'write_failed',
        original_error_name: 'Error',
        original_error_code: 'UPSTREAM_UNAVAILABLE',
      })
    )
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('private task text')
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('private.example.test')
  })
})

describe('research_result_submit in the canonical loop', () => {
  beforeEach(() => {
    harness.sourceType = 'research'
    fakeAdapter.sourceType = 'research'
  })

  it('returns a strict validation repair turn in-run, then uses the one terminal writer once', async () => {
    const invalidCompletion = { ...researchCompletion, unexpected: 'reject' }
    harness.chatCompletionWithTools
      .mockImplementationOnce(async () => researchSubmitTurn(invalidCompletion, 'bad-submit'))
      .mockImplementationOnce(async ({ messages }: { messages: unknown[] }) => {
        expect(harness.researchResultCommits).not.toHaveBeenCalled()
        expect(JSON.stringify(messages)).toContain('SCHEMA_VALIDATION_FAILED')
        return researchSubmitTurn(researchCompletion, 'good-submit')
      })

    const result = await executeLoop(loopInput(researchInput), fakeDb())

    expect(result.status).toBe('completed')
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.researchResultCommits).toHaveBeenCalledTimes(1)
    expect(harness.researchResultCommits.mock.calls[0][0]).toMatchObject({
      terminalStatus: 'completed',
      resultJson: researchCompletion.result_json,
      evidenceRefs: researchCompletion.evidence_refs,
    })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })

  it('refuses a submit bundled with another call, then accepts a sole repaired submit', async () => {
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'batched-submit', name: 'research_result_submit', arguments: researchCompletion },
          { id: 'batched-read', name: 'connected_system_read', arguments: {} },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      })
      .mockImplementationOnce(async ({ messages }: { messages: unknown[] }) => {
        expect(harness.researchResultCommits).not.toHaveBeenCalled()
        expect(JSON.stringify(messages)).toContain('must be the only tool call')
        return researchSubmitTurn(researchCompletion, 'sole-submit')
      })

    const result = await executeLoop(loopInput(researchInput), fakeDb())

    expect(result.status).toBe('completed')
    expect(harness.researchResultCommits).toHaveBeenCalledTimes(1)
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
    expect(harness.executeTool.mock.calls[0][0].toolName).toBe('connected_system_read')
  })

  it('retains the strict JSON text completion fallback', async () => {
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: JSON.stringify(researchCompletion),
      toolCalls: [],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    })

    const result = await executeLoop(loopInput(researchInput), fakeDb())

    expect(result.status).toBe('completed')
    expect(harness.researchResultCommits).toHaveBeenCalledTimes(1)
    expect(harness.researchResultCommits.mock.calls[0][0]).toMatchObject({
      terminalStatus: 'completed',
      resultJson: researchCompletion.result_json,
    })
  })

  it('persists a failed terminal result instead of completing from prose and provider end_turn', async () => {
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: 'I found the answer and the research is finished.',
      toolCalls: [],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
      stopReason: 'end_turn',
    })

    const result = await executeLoop(loopInput(researchInput), fakeDb())

    expect(result.status).toBe('failed')
    expect(harness.researchResultCommits).toHaveBeenCalledTimes(1)
    expect(harness.researchResultCommits.mock.calls[0][0]).toMatchObject({
      terminalStatus: 'failed',
      resultJson: { reason_code: 'structured_terminal_result_unavailable' },
    })
  })
})


describe('autonomous working-note assessment in the canonical loop', () => {
  it.each([false, true])('starts standalone utility before memory validation but fences MAIN and frozen tools (conflict=%s)', async conflict => {
    const chatContext = await import('../sources/chat/context')
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.workingNoteUtilityWire = true
    harness.frozenWireInsertConflict = conflict
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const { testResolvedProfile } = await vi.importActual<typeof import('../../../ai-runtime/testHelpers')>('../../../ai-runtime/testHelpers')
    harness.resolvedRuntimeProfile = testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash',
      thinking_enabled: false, reasoning_enabled: false, tool_mode: 'auto' }, {
      provider: 'deepseek', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions',
      supportsTools: true, preservesNativeToolTranscript: true,
    })
    const sourceLoad = fakeAdapter.loadContext.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'loadContext').mockImplementation(async (input: any) => ({
      ...await sourceLoad(input),
      transcript_messages: [{ role: 'user', content: 'hi' }, { role: 'user', content: 'Current memory context.' }],
      transcript_exact_metadata: [
        { provenance: 'user_authored', source_origin: 'persisted_chat_message', source_identity: `chat_message:${input.chatSourceMessageId}` },
        { provenance: 'runtime_context', source_origin: 'runtime_transcript', source_identity: `memory_context:${input.chatTurnId}:${input.chatSourceMessageId}` },
      ],
    }))
    vi.spyOn(fakeAdapter, 'buildInitialTranscript').mockImplementation((context: any) => context.transcript_messages)
    let entered!: () => void, release!: (allowed: boolean) => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const decision = new Promise<boolean>(resolve => { release = resolve })
    let denied = false
    const memory = vi.spyOn(chatContext, 'revalidateCompactionReplayMemory').mockImplementation(async (connection, scope, messages, metadata) => {
      expect(connection).toBe(harness.pinnedConnections[0])
      expect(scope).toEqual({ tenantId: TENANT_ID, userId: AUTH_ID, threadId: CHORE_ID, sessionId: SESSION_ID })
      expect(messages).toEqual([{ role: 'user', content: 'Current memory context.' }])
      expect(metadata[0]).toMatchObject({ provenance: 'runtime_context', source_origin: 'runtime_transcript' })
      entered()
      const allowed = await decision
      denied = !allowed
      return allowed
    })
    const candidate = '[{"type":"function","function":{"name":"candidate"}}]'
    harness.utilityGenerate.mockImplementation(async (input: any) => {
      expect(input).not.toHaveProperty('chatWire')
      expect(JSON.stringify(input.messages)).not.toContain('Current memory context.')
      return { final_text: JSON.stringify({ kind: 'action', text: 'Checking.', research_requested: false, comparison_requested: false }),
        final_message: { tool_calls: [] }, stop_reason: 'final' }
    })
    harness.chatCompletionWithTools.mockImplementationOnce(async (input: any) => {
      expect(denied).toBe(true)
      expect(await input.chatWire.freezeTools(candidate)).toBe(conflict ? '[]' : candidate)
      expect(input.chatWire.toolsJson).toBe(conflict ? '[]' : candidate)
      expect(JSON.stringify(input.messages)).not.toContain('"kind":"action"')
      return { content: '', toolCalls: [{ id: 'final', name: 'chat_message_create',
        arguments: { content: 'Completed.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
    })
    harness.executeTool.mockResolvedValue(JSON.stringify({ status: 'success' }))
    const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID }), fakeDb())
    await started
    expect(harness.utilityGenerate).toHaveBeenCalledOnce()
    expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
    release(false)
    await pending
    expect(memory).toHaveBeenCalledOnce()
    expect(harness.pinnedConnections).toHaveLength(1)
    expect(harness.utilityGenerate).toHaveBeenCalledOnce()
    expect(harness.frozenWireWinnerReads).toHaveBeenCalledTimes(conflict ? 1 : 0)
  })

  it.each([false, true])('starts MAIN after Jev and delivers even an early Utility result only at the next MAIN (early=%s)', async early => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.workingNoteUtilityWire = true
    harness.includeCalendarWorkspaceRead = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const { createHash } = await import('node:crypto')
    const { testResolvedProfile } = await vi.importActual<typeof import('../../../ai-runtime/testHelpers')>('../../../ai-runtime/testHelpers')
    harness.resolvedRuntimeProfile = testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash',
      thinking_enabled: false, reasoning_enabled: false, tool_mode: 'auto' }, {
      provider: 'deepseek', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions',
      supportsTools: true, preservesNativeToolTranscript: true,
    })
    const deferred = () => {
      let resolve!: () => void
      const promise = new Promise<void>(done => { resolve = done })
      return { promise, resolve }
    }
    const discoveryStarted = deferred(), discoveryGate = deferred(), utilityGate = deferred()
    const utility = { kind: 'action', text: 'Checking the complete requested scope.', research_requested: true, comparison_requested: true }
    const loadDiscovery = vi.fn(async () => {
      discoveryStarted.resolve(); await discoveryGate.promise
      return { overlapMarker: true }
    })
    const loadContext = fakeAdapter.loadContext.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'loadContext').mockImplementation(async (input: any) => ({
      ...await loadContext(input), chat_load_discovery: loadDiscovery,
      ...(input.evaluateChatFeedback ? { chat_feedback_decision: Promise.resolve({ kind: 'full' }) } : {}),
    }))
    const renderPrompt = fakeAdapter.renderPrompt.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'renderPrompt').mockImplementation((input: any) =>
      renderPrompt(input) + (input.context.overlapMarker ? '\nDISCOVERY_RESULT' : ''))
    harness.utilityGenerate.mockImplementation(async (input: any) => {
      expect(JSON.stringify(input.messages)).not.toContain('DISCOVERY_RESULT')
      await utilityGate.promise
      return { final_text: JSON.stringify(utility), final_message: { tool_calls: [] }, stop_reason: 'final' }
    })
    const captured: any[] = []
    harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
      captured.push({ messages: structuredClone(input.messages), systemPrompt: input.systemPrompt, tools: structuredClone(input.tools) })
      const n = captured.length
      if (n === 1) {
        expect(JSON.stringify(input.messages)).not.toContain('kind=late_understanding')
        expect(JSON.stringify(input.messages)).not.toContain(utility.text)
        expect(harness.toolScopeRefreshes.some(row => (row.values.tool_scope_snapshot_json as any)?.chat_research_request?.status === 'checked')).toBe(false)
        if (!early) { utilityGate.resolve(); await new Promise<void>(resolve => setImmediate(resolve)) }
      } else {
        const notes = input.messages.filter((message: any) => message.content.includes('kind=late_understanding'))
        expect(notes).toHaveLength(1)
        expect(notes[0].content).toContain(utility.text)
        expect(notes[0].content).toContain('"research_requested":true')
      }
      return { content: '', toolCalls: n < 3 ? [{ id: `read-${n}`, name: 'workspace_read',
        arguments: { domain: 'calendar', answer_contract: 'list', read_mode: 'next', question: `read ${n}` } }] : [{ id: 'final', name: 'chat_message_create',
        arguments: { content: 'Completed.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
    })
    harness.executeTool.mockResolvedValue(JSON.stringify({ status: 'success' }))
    const pending = executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID }), fakeDb())
    await discoveryStarted.promise
    if (early) { utilityGate.resolve(); await new Promise<void>(resolve => setImmediate(resolve)) }
    expect(harness.chatCompletionWithTools).not.toHaveBeenCalled()
    discoveryGate.resolve()
    await pending
    expect(loadDiscovery).toHaveBeenCalledOnce()
    expect(harness.utilityGenerate).toHaveBeenCalledOnce()
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(3)
    expect(harness.toolScopeRefreshes.some(row => (row.values.tool_scope_snapshot_json as any)?.chat_research_request?.research_requested === true)).toBe(true)
    const prefixHashes = captured.map(input => createHash('sha256').update(JSON.stringify({ system: input.systemPrompt, tools: input.tools })).digest('hex'))
    expect(new Set(prefixHashes).size).toBe(1)
    const lateIndex = captured[1].messages.findIndex((message: any) => message.content.includes('kind=late_understanding'))
    expect(lateIndex).toBeGreaterThanOrEqual(captured[0].messages.length)
    expect(captured[1].messages[lateIndex].content).toContain(JSON.stringify(utility))
    expect(captured[2].messages.filter((message: any) => message.content.includes('kind=late_understanding'))).toHaveLength(1)
  })

  it('rebuilds only MAIN at a history boundary and withholds retracted memory without repeating standalone utility', async () => {
    const chatContext = await import('../sources/chat/context')
    const { readSummaryHash } = await import('./readWorkingSummary')
    const { ProviderCallError } = await import('../../../ai-runtime/gateway/ProviderClientDispatcher')
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.workingNoteUtilityWire = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const { testResolvedProfile } = await vi.importActual<typeof import('../../../ai-runtime/testHelpers')>('../../../ai-runtime/testHelpers')
    harness.resolvedRuntimeProfile = testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash',
      thinking_enabled: false, reasoning_enabled: false, tool_mode: 'auto' }, {
      provider: 'deepseek', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions',
      supportsTools: true, preservesNativeToolTranscript: true,
    })
    const scope = { tenant_id: TENANT_ID, thread_id: CHORE_ID, actor_user_id: AUTH_ID }
    const sourceLoad = fakeAdapter.loadContext.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'loadContext').mockImplementation(async (input: any) => ({
      ...await sourceLoad(input), compaction_revalidation_scope: scope,
    }))
    const sourceTranscript = fakeAdapter.buildInitialTranscript.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'buildInitialTranscript').mockImplementation((context: any) =>
      context.transcript_messages?.length ? context.transcript_messages : sourceTranscript(context))
    const sourceRender = fakeAdapter.renderPrompt.bind(fakeAdapter)
    const renderedContexts: string[] = []
    vi.spyOn(fakeAdapter, 'renderPrompt').mockImplementation((input: any) => {
      const transcript = JSON.stringify(input.context.transcript_messages)
      renderedContexts.push(transcript)
      return sourceRender(input) + (input.context.transcript_messages?.length ? `\n${transcript}` : '')
    })
    const serverContext = ['<current_datetime>2026-10-22T12:00:00Z</current_datetime>',
      '<current_time_context>Europe/Vienna</current_time_context>',
      '<mail_identity>owner@example.test</mail_identity>', '<workspace_identity>SARA workspace</workspace_identity>',
      '<current_interaction>Owner</current_interaction>', '<response_language>de</response_language>',
      '<native_tool_catalog>{"exotic_tools":["company_create","board_create"]}</native_tool_catalog>'].join('\n')
    const priorRender = fakeAdapter.renderPrompt.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'renderPrompt').mockImplementation((input: any) => priorRender(input) + '\n' + serverContext)
    const compaction = await import('./loopPromptCompaction')
    const compact = vi.spyOn(compaction, 'persistCompactionBlock')
    const memoryBody = 'RETRACTED_WORKING_NOTE_MUST_NOT_REENTER_RENDERED_CONTEXT'
    let firstMainMessages: any[] = []
    const freshLoad = vi.spyOn(chatContext, 'loadCanonicalAgentChatContext').mockImplementation(async (input: any) => {
      expect(input.reconstructHistoryAtBoundary).toBe(true)
      const fresh = await fakeAdapter.loadContext(input)
      const feedback = [{ role: 'user', content: 'HISTORICAL_AUTHORIZED_UTILITY_CONTROL' }]
      return { ...fresh, transcript_messages: [{ role: 'user', content: 'hi' }, ...feedback, { role: 'user', content: memoryBody }],
        transcript_exact_metadata: [
          { provenance: 'user_authored', source_identity: `chat_message:${input.chatSourceMessageId}`, source_origin: 'persisted_chat_message' },
          ...feedback.map((_message: unknown, index: number) => ({ provenance: 'runtime_context', source_origin: 'runtime_transcript',
            source_identity: `chat_feedback:${input.chatTurnId}:${input.chatSourceMessageId}:${index}`, source_run_ref: `agent_session_run:${RUN_ID}` })),
          { provenance: 'runtime_context', source_origin: 'runtime_transcript', source_identity: `memory_context:${input.chatTurnId}:${input.chatSourceMessageId}` },
        ] } as any
    })
    vi.spyOn(chatContext, 'revalidateChatFeedbackControls').mockImplementation(async (_db, _scope, stored) =>
      new Set(stored.messages.map((message: any, index: number) =>
        readSummaryHash([stored.message_metadata[index].source_identity, message.content]))))
    const memoryProof = vi.spyOn(chatContext, 'revalidateCompactionReplayMemory').mockResolvedValue(false)
    harness.utilityGenerate.mockImplementation(async (input: any) => {
      expect(input).not.toHaveProperty('chatWire')
      expect(JSON.stringify(input.messages)).not.toContain(memoryBody)
      expect(JSON.stringify(input.messages)).not.toContain(serverContext)
      return { final_text: JSON.stringify({ kind: 'action', text: 'Checking.', research_requested: false, comparison_requested: false }),
        final_message: { tool_calls: [] }, stop_reason: 'final' }
    })
    harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
      if (!firstMainMessages.length) {
        firstMainMessages = structuredClone(input.messages)
        throw new ProviderCallError('CHAT_RAW_TAPE_PREFIX_CHANGED', 'Refused before egress.')
      }
      expect(freshLoad).toHaveBeenCalledOnce()
      expect(memoryProof).toHaveBeenCalledOnce()
      const outgoing = JSON.stringify(input.messages)
      expect(outgoing).not.toContain(memoryBody)
      expect(outgoing).toContain('CURRENT_ORIGIN_PROOF_UNAVAILABLE')
      expect(outgoing).toContain('CONTEXT SEGMENT BOUNDARY')
      expect(input.messages.map((message: any) => JSON.stringify(message)).join('\n')).toContain('<native_tool_catalog>')
      return { content: '', toolCalls: [{ id: 'final', name: 'chat_message_create',
        arguments: { content: 'Completed with unavailable memory disclosed.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
    })
    harness.executeTool.mockResolvedValue(JSON.stringify({ status: 'success' }))
    await executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID }), fakeDb())
    expect(harness.utilityGenerate).toHaveBeenCalledOnce()
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
    expect(compact).not.toHaveBeenCalled()
    const mainContext = harness.chatCompletionWithTools.mock.calls[1][0].messages.map((message: any) => message.content).join('\n')
    expect(mainContext).toContain(serverContext)
    expect(mainContext).toContain('<response_language')
    expect(mainContext).not.toContain('current_turn_response_language_authority')
    expect(renderedContexts.join('\n')).not.toContain(memoryBody)
    expect(JSON.stringify(harness.chatCompletionWithTools.mock.calls)).not.toContain(memoryBody)
    expect(JSON.stringify(harness.chatCompletionWithTools.mock.calls[1][0].tools)).toBe(JSON.stringify(harness.chatCompletionWithTools.mock.calls[0][0].tools))
    expect(JSON.stringify(harness.chatCompletionWithTools.mock.calls)).not.toContain('Return the structured current-turn understanding.')
    expect(mainContext).toContain('HISTORICAL_AUTHORIZED_UTILITY_CONTROL')
  })

  const availabilityResult = (rawAvailabilityReason: string) => JSON.stringify({
    status: 'partial',
    user_intent: 'invoice access',
    filters: { provider: 'ledger', connection_id: null, resource: null },
    snapshot: {
      id: 'snapshot-1', generated_at: '2026-10-20T20:00:00Z', verified_at: null,
      scope: 'captured_for_current_run',
    },
    capabilities: [{
      id: 'ledger.invoice.semantic', version: '2.0.0', provider: 'ledger', available: false,
      entities: ['invoice'], modes: ['search'], purpose: 'Read invoices',
      when_to_use: 'Use for invoice reads.', when_not_to_use: 'Do not use for writes.',
      unavailable_reason: rawAvailabilityReason,
      connection: {
        id: 'ledger-1', display_name: 'Ledger', base_host: null,
        status: 'authentication_failed',
      },
      resource: null,
      source_modes: ['live'],
      coverage: {},
    }],
    connected_systems: [],
    coverage: {
      status: 'partial', complete_for_request: false, negative_claims_allowed: false,
      offset: 0, returned_entries: 1, total_entries: 1, total_capabilities: 1,
      total_connections: 1, has_more: false, catalog_exhausted: true,
      graph_complete: false, next_omitted_entry: null,
    },
    continuation: { supported: true, token: null },
    graph_errors: [],
    limitations: [],
  })

  const readAvailabilityResult = () => formatToolBrokerError(new ToolBrokerError({
    code: 'CONNECTOR_UNAVAILABLE',
    message: 'No verified moco connection is available for this tenant.',
    provider: 'moco',
    entity: 'invoice',
  }))

  it.each(['capability', 'schema'] as const)('keeps a producer-bound %s repair prelude eligible through the availability assessment', async carrierKind => {
    const repairTool = carrierKind === 'schema' ? 'knowledge_remember' : 'get_my_capabilities'
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.workingNoteUtilityWire = true
    harness.includeWorkspaceReadTool = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const { testResolvedProfile } = await vi.importActual<
      typeof import('../../../ai-runtime/testHelpers')
    >('../../../ai-runtime/testHelpers')
    harness.resolvedRuntimeProfile = testResolvedProfile(
      {
        id: PROFILE_ID,
        tenant_id: TENANT_ID,
        profile_key: 'canonical_agent.chat',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        max_tokens: 4096,
        reasoning_enabled: false,
        thinking_enabled: false,
        tool_mode: 'auto',
      },
      {
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        protocol: 'deepseek_chat_completions',
        supportsTools: true,
        preservesNativeToolTranscript: true,
      }
    )
    harness.utilityGenerate.mockImplementation(async (input: any) => {
      expect(input).not.toHaveProperty('chatWire')
      return {
        final_text: JSON.stringify({
          kind: 'action', text: 'I am checking the requested source.',
          research_requested: false, comparison_requested: false,
        }),
        final_message: { tool_calls: [] },
        stop_reason: 'final',
      }
    })

    const capabilityHandlerError = JSON.stringify({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'The requested native schema selection is not available; correct the entire selection.',
      runtime_retryable: false,
      planner_retryable: true,
    })
    const capabilitySuccess = JSON.stringify({
      schema: 'sara.runtime-capability-snapshot.v3',
      runtime: { agent_session_run_id: RUN_ID, agent_session_id: SESSION_ID },
      native_schema_activation: {
        accepted_tool_names: ['workspace_read'],
        delivery: 'complete_native_schemas_on_next_model_request',
        inventory_filtered: false,
      },
    })
    const servedRuntime = {
      provider: 'deepseek', model: 'deepseek-v4-flash', promptVersion: 'test-main-v1',
    }
    const responses = [{
      content: '',
      toolCalls: [{
        id: 'capabilities-rejected', name: repairTool,
        arguments: carrierKind === 'schema' ? { kind: 'working_note' } : { include_schemas: true, tool_names: ['capability_use'] },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
    }, {
      content: '',
      toolCalls: [{
        id: 'capabilities-accepted', name: 'get_my_capabilities',
        arguments: { include_schemas: true, tool_names: ['workspace_read'] },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
    }, {
      content: '',
      toolCalls: [{
        id: 'explore', name: 'connected_system_operations_list',
        arguments: { user_intent: 'invoice access' },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
    }, {
      content: '',
      toolCalls: [{
        id: 'remember', name: 'knowledge_remember', arguments: {
          kind: 'working_note',
          note: 'Check canonical connection availability before planning a connector read.',
          reason: 'A failed availability check can prevent an otherwise useful read.',
          judgment: 'working_method_only',
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
    }, {
      content: '',
      toolCalls: [{
        id: 'final', name: 'chat_message_create',
        arguments: { content: 'The source is unavailable.' },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
    }]
    const persistedMainWire: Array<{
      messagesJson: any[]
      systemJson: string
      toolsJson: string
      offeredToolsJson: string
    }> = []
    harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
      await persistTestChatWire(input)
      persistedMainWire.push(structuredClone({
        messagesJson: input.chatWire.messagesJson,
        systemJson: input.chatWire.systemJson,
        toolsJson: input.chatWire.toolsJson,
        offeredToolsJson: JSON.stringify(input.tools),
      }))
      const response = responses.shift()
      if (!response) throw new Error('Unexpected extra MAIN request.')
      return response
    })

    let safetyAtWrite: unknown = null
    harness.executeTool.mockImplementation(async (input: any) => {
      let result: string
      if (carrierKind === 'schema' && input.runtime.toolCallId === 'capabilities-rejected') {
        input.runtime.recordSchemaValidationCarrier?.({
          schema: 'sara.schema-validation-carrier.v1', toolCallId: input.runtime.toolCallId,
          toolName: input.toolName, payloadJson: JSON.stringify(input.payload), result: capabilityHandlerError,
        })
        return capabilityHandlerError
      }
      if (input.toolName === 'get_my_capabilities') {
        result = input.runtime.toolCallId === 'capabilities-rejected'
          ? capabilityHandlerError : capabilitySuccess
        input.runtime.recordGetMyCapabilitiesCarrier?.({
          schema: 'sara.get-my-capabilities-carrier.v1',
          toolCallId: input.runtime.toolCallId,
          payloadJson: JSON.stringify(input.payload),
          result,
        })
        return result
      }
      if (input.toolName === 'connected_system_operations_list') {
        return availabilityResult('Connection availability failed in the canonical catalog.')
      }
      if (input.toolName === 'knowledge_remember') {
        safetyAtWrite = await input.runtime.knowledgeWriteContext.readRunSafety()
        return JSON.stringify({ status: 'activated', remembered_sentence: input.payload.note })
      }
      return JSON.stringify({ status: 'success' })
    })

    await executeLoop(loopInput({
      sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
      sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      requestedByUserId: AUTH_ID,
    }), fakeDb())

    expect(harness.executeTool.mock.calls.map(([input]) => input.toolName)).toEqual([
      repairTool, 'get_my_capabilities', 'connected_system_operations_list',
      'knowledge_remember', 'chat_message_create',
    ])
    expect(safetyAtWrite).toEqual({ runId: RUN_ID, foreignContentRead: false })
    const assessmentRequest = harness.chatCompletionWithTools.mock.calls[3]?.[0]
    const assessment = assessmentRequest.messages.find((message: any) =>
      String(message.content).includes('sara.working-note-failure-assessment.v1'))
    expect(JSON.parse(String(assessment.content)
      .slice(String(assessment.content).indexOf('{'))).write_eligibility.status).toBe('eligible')
    const beforeAssessment = persistedMainWire[2]
    const withAssessment = persistedMainWire[3]
    const sha256 = (value: unknown) => createHash('sha256')
      .update(JSON.stringify(value)).digest('hex')
    expect(withAssessment.systemJson).toBe(beforeAssessment.systemJson)
    expect(withAssessment.toolsJson).toBe(beforeAssessment.toolsJson)
    expect(JSON.parse(beforeAssessment.offeredToolsJson).length).toBeGreaterThan(0)
    expect(withAssessment.offeredToolsJson).toBe(beforeAssessment.offeredToolsJson)
    const prefixBeforeHash = sha256(beforeAssessment.messagesJson)
    const retainedPrefixHash = sha256(
      withAssessment.messagesJson.slice(0, beforeAssessment.messagesJson.length)
    )
    expect(retainedPrefixHash).toBe(prefixBeforeHash)
    console.info('[get_my_capabilities working-note carrier]', {
      prefix_before_sha256: prefixBeforeHash,
      retained_prefix_sha256: retainedPrefixHash,
      system_sha256: sha256(beforeAssessment.systemJson),
      frozen_tools_sha256: sha256(beforeAssessment.toolsJson),
      offered_tools_sha256: sha256(beforeAssessment.offeredToolsJson),
    })
  })

  it.each(['missing', 'mismatched', 'batch', 'schema-missing', 'schema-mismatched'] as const)(
    'keeps the availability assessment ineligible when capability producer authority is %s',
    async receiptMode => {
      fakeAdapter.sourceType = 'chat'
      harness.sourceType = 'chat'
      harness.workingNoteFreshChatContext = true
      harness.workingNoteUtilityWire = true
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      const { testResolvedProfile } = await vi.importActual<
        typeof import('../../../ai-runtime/testHelpers')
      >('../../../ai-runtime/testHelpers')
      harness.resolvedRuntimeProfile = testResolvedProfile(
        {
          id: PROFILE_ID, tenant_id: TENANT_ID, profile_key: 'canonical_agent.chat',
          provider: 'deepseek', model: 'deepseek-v4-flash', max_tokens: 4096,
          reasoning_enabled: false, thinking_enabled: false, tool_mode: 'auto',
        },
        {
          provider: 'deepseek', model: 'deepseek-v4-flash',
          protocol: 'deepseek_chat_completions', supportsTools: true,
          preservesNativeToolTranscript: true,
        }
      )
      harness.utilityGenerate.mockImplementation(async (input: any) => {
        expect(input).not.toHaveProperty('chatWire')
        return {
          final_text: JSON.stringify({
            kind: 'action', text: 'I am checking the requested source.',
            research_requested: false, comparison_requested: false,
          }),
          final_message: { tool_calls: [] }, stop_reason: 'final',
        }
      })
      const capabilityError = JSON.stringify({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message: 'The requested native schema selection is unavailable.',
        runtime_retryable: false,
        planner_retryable: true,
      })
      const servedRuntime = {
        provider: 'deepseek', model: 'deepseek-v4-flash', promptVersion: 'test-main-v1',
      }
      const capabilityCalls = receiptMode === 'batch'
        ? [{
            id: 'capabilities-one', name: 'get_my_capabilities',
            arguments: { include_schemas: true, tool_names: ['capability_use'] },
          }, {
            id: 'capabilities-two', name: 'get_my_capabilities',
            arguments: { include_schemas: true, tool_names: ['capability_use'] },
          }]
        : [{
            id: 'capabilities-one', name: 'get_my_capabilities',
            arguments: { include_schemas: true, tool_names: ['capability_use'] },
          }]
      const responses = [{
        content: '', toolCalls: capabilityCalls,
        usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
      }, {
        content: '',
        toolCalls: [{
          id: 'explore', name: 'connected_system_operations_list',
          arguments: { user_intent: 'invoice access' },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
      }, {
        content: '',
        toolCalls: [{
          id: 'final', name: 'chat_message_create', arguments: { content: 'Unavailable.' },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 }, servedRuntime,
      }]
      harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
        await persistTestChatWire(input)
        const response = responses.shift()
        if (!response) throw new Error('Unexpected extra MAIN request.')
        return response
      })
      harness.executeTool.mockImplementation(async (input: any) => {
        if (input.toolName === 'get_my_capabilities') {
          if (receiptMode === 'schema-mismatched') {
            input.runtime.recordSchemaValidationCarrier?.({
              schema: 'sara.schema-validation-carrier.v1', toolCallId: input.runtime.toolCallId,
              toolName: input.toolName, payloadJson: JSON.stringify(input.payload),
              result: capabilityError + 'unbound bytes',
            })
          }
          if (receiptMode !== 'missing' && !receiptMode.startsWith('schema-')) {
            input.runtime.recordGetMyCapabilitiesCarrier?.({
              schema: 'sara.get-my-capabilities-carrier.v1',
              toolCallId: input.runtime.toolCallId,
              payloadJson: JSON.stringify(input.payload),
              result: receiptMode === 'mismatched'
                ? `${capabilityError}\nmutated outside the producer` : capabilityError,
            })
          }
          return capabilityError
        }
        if (input.toolName === 'connected_system_operations_list') {
          return availabilityResult('Canonical availability failed after the capability prelude.')
        }
        return JSON.stringify({ status: 'success' })
      })

      await executeLoop(loopInput({
        sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        requestedByUserId: AUTH_ID,
      }), fakeDb())

      const assessmentRequest = harness.chatCompletionWithTools.mock.calls[2]?.[0]
      const assessment = assessmentRequest.messages.find((message: any) =>
        String(message.content).includes('sara.working-note-failure-assessment.v1'))
      expect(JSON.parse(String(assessment.content)
        .slice(String(assessment.content).indexOf('{'))).write_eligibility.status)
        .toBe('ineligible')
    }
  )

  it.each([
    { failureTool: 'connected_system_operations_list' as const, sameBatchFinal: false },
    { failureTool: 'connected_system_operations_list' as const, sameBatchFinal: true },
    { failureTool: 'connected_system_read' as const, sameBatchFinal: false },
  ])(
    'offers one semantic assessment and fences an early final carrier ($failureTool; same batch: $sameBatchFinal)',
    async ({ failureTool, sameBatchFinal }) => {
      fakeAdapter.sourceType = 'chat'
      harness.sourceType = 'chat'
      harness.workingNoteFreshChatContext = true
      harness.workingNoteUtilityWire = true
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      const { testResolvedProfile } = await vi.importActual<
        typeof import('../../../ai-runtime/testHelpers')
      >('../../../ai-runtime/testHelpers')
      harness.resolvedRuntimeProfile = testResolvedProfile(
        {
          id: PROFILE_ID,
          tenant_id: TENANT_ID,
          profile_key: 'canonical_agent.chat',
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          max_tokens: 4096,
          reasoning_enabled: false,
          thinking_enabled: false,
          tool_mode: 'auto',
        },
        {
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          protocol: 'deepseek_chat_completions',
          supportsTools: true,
          preservesNativeToolTranscript: true,
        }
      )
      const utilityFeedback = {
        kind: 'action',
        text: 'I am checking the requested source.',
        research_requested: false,
        comparison_requested: false,
      }
      harness.utilityGenerate.mockImplementation(async (input: any) => {
        expect(JSON.stringify(input.messages)).toContain('Return the structured current-turn understanding.')
        expect(input).not.toHaveProperty('chatWire')
        return {
          final_text: JSON.stringify(utilityFeedback),
          final_message: { tool_calls: [] },
          stop_reason: 'final',
        }
      })
      const rawAvailabilityReason = 'Connection verification status is a private free-text reason.'
      const exploreResult = availabilityResult(rawAvailabilityReason)
      const readResult = readAvailabilityResult()
      const servedRuntime = {
        provider: 'deepseek', model: 'deepseek-v4-flash', promptVersion: 'test-main-v1',
      }
      const mainResponses = [{
          content: '',
          toolCalls: [
            failureTool === 'connected_system_operations_list'
              ? { id: 'explore', name: failureTool, arguments: { user_intent: 'invoice access' } }
              : {
                  id: 'read', name: failureTool, arguments: {
                    operation: 'read', capability_id: 'moco.invoice.semantic',
                    capability_version: '2.0.0', provider: 'moco', entity: 'invoice',
                    mode: 'search', query: 'open invoices', count: 10,
                    coverage_goal: 'bounded', result_level: 'preview',
                  },
                },
            ...(sameBatchFinal ? [{
              id: 'too-early-final', name: 'chat_message_create',
              arguments: { content: 'The source is unavailable.' },
            }] : []),
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
          servedRuntime,
        }, {
          content: '',
          toolCalls: [{
            id: 'remember', name: 'knowledge_remember', arguments: {
              kind: 'working_note',
              note: 'Check canonical connection availability before planning a connector read.',
              reason: 'A failed availability check can prevent an otherwise useful read.',
              judgment: 'working_method_only',
            },
          }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
          servedRuntime,
        }, {
          content: '',
          toolCalls: [{
            id: 'final', name: 'chat_message_create',
            arguments: { content: 'The source is unavailable.' },
          }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
          servedRuntime,
        }]
      const persistedMainWire: Array<{
        messagesJson: any[]
        systemJson: string
        toolsJson: string
        offeredToolsJson: string
      }> = []
      harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
        await persistTestChatWire(input)
        persistedMainWire.push(structuredClone({
          messagesJson: input.chatWire.messagesJson,
          systemJson: input.chatWire.systemJson,
          toolsJson: input.chatWire.toolsJson,
          offeredToolsJson: JSON.stringify(input.tools),
        }))
        const response = mainResponses.shift()
        if (!response) throw new Error('Unexpected extra MAIN request.')
        return response
      })

      let safetyAtWrite: unknown = null
      harness.executeTool.mockImplementation(async (input: any) => {
        if (input.toolName === failureTool) {
          return failureTool === 'connected_system_operations_list' ? exploreResult : readResult
        }
        if (input.toolName === 'knowledge_remember') {
          safetyAtWrite = await input.runtime.knowledgeWriteContext.readRunSafety()
          return JSON.stringify({ status: 'activated', remembered_sentence: input.payload.note })
        }
        return JSON.stringify({ status: 'success' })
      })

      await executeLoop(loopInput({
        sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        requestedByUserId: AUTH_ID,
      }), fakeDb())

      expect(harness.executeTool.mock.calls.map(([input]) => input.toolName)).toEqual([
        failureTool, 'knowledge_remember', 'chat_message_create',
      ])
      expect(harness.utilityGenerate).toHaveBeenCalledTimes(1)
      expect(safetyAtWrite).toEqual({ runId: RUN_ID, foreignContentRead: false })
      const rememberInput = harness.executeTool.mock.calls.find(
        ([input]) => input.toolName === 'knowledge_remember'
      )?.[0]
      expect(rememberInput.payload).toMatchObject({
        kind: 'working_note',
        judgment: 'working_method_only',
        note: 'Check canonical connection availability before planning a connector read.',
      })
      expect(rememberInput.payload.source_quote).toBeUndefined()
      expect(rememberInput.runtime.runId).toBe(RUN_ID)
      const secondRequest = harness.chatCompletionWithTools.mock.calls[1]?.[0]
      const secondMessages = JSON.stringify(secondRequest.messages)
      const mainMessages = secondRequest.messages.filter((message: any) => message.role !== 'system').map(testWireMessage)
      expect(mainMessages.some((message: any) => message.content.includes('kind=chat_feedback_output;'))).toBe(false)
      expect(JSON.stringify(mainMessages)).not.toContain(JSON.stringify(utilityFeedback))
      expect(JSON.stringify(mainMessages)).not.toContain('Return the structured current-turn understanding.')
      expect(mainMessages.some((message: any) => message.content.includes('kind=chat_feedback_complete]'))).toBe(true)
      expect(secondMessages).toContain('sara.working-note-failure-assessment.v1')
      if (failureTool === 'connected_system_operations_list') {
        expect(secondMessages).toContain('ledger.invoice.semantic')
        expect(secondMessages).toContain('authentication_failed')
        expect(secondMessages).toContain(rawAvailabilityReason)
      } else {
        expect(secondMessages).toContain('CONNECTOR_UNAVAILABLE')
        const assessmentTail = String(secondRequest.messages.at(-1)?.content)
        expect(assessmentTail).toContain('sara.working-note-failure-assessment.v1')
        expect(assessmentTail).toContain('"connection_status":"unavailable"')
      }
      const diagnosticMessage = secondRequest.messages.find((message: any) =>
        String(message.content).includes('sara.working-note-failure-assessment.v1'))
      expect(JSON.stringify(diagnosticMessage)).not.toContain(rawAvailabilityReason)
      if (sameBatchFinal) {
        expect(secondMessages).toContain('working_note_failure_assessment_required')
        expect(secondMessages).toContain('too-early-final')
      }
      expect(secondRequest.systemPrompt).toBe(
        harness.chatCompletionWithTools.mock.calls[0]?.[0].systemPrompt
      )
      expect(JSON.stringify(secondRequest.tools)).toBe(JSON.stringify(
        harness.chatCompletionWithTools.mock.calls[0]?.[0].tools
      ))
      expect(JSON.stringify(harness.chatCompletionWithTools.mock.calls[2]?.[0].messages))
        .toContain('activated')
      const beforeAssessment = persistedMainWire[0]
      const withAssessment = persistedMainWire[1]
      const sha256 = (value: unknown) => createHash('sha256')
        .update(JSON.stringify(value)).digest('hex')
      expect(withAssessment.systemJson).toBe(beforeAssessment.systemJson)
      expect(withAssessment.toolsJson).toBe(beforeAssessment.toolsJson)
      expect(JSON.parse(beforeAssessment.offeredToolsJson).length).toBeGreaterThan(0)
      expect(withAssessment.offeredToolsJson).toBe(beforeAssessment.offeredToolsJson)
      expect(sha256(withAssessment.messagesJson.slice(0, beforeAssessment.messagesJson.length)))
        .toBe(sha256(beforeAssessment.messagesJson))
      expect(JSON.stringify(withAssessment.messagesJson.slice(beforeAssessment.messagesJson.length)))
        .toContain('sara.working-note-failure-assessment.v1')
    }
  )

  it('appends denial DATA but keeps a zero-asset source body ineligible at the writer', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.workingNoteForeignInitialMessage =
      '[SERVER TURN CONTEXT; kind=source_context]\nFOREIGN ATOMIC OR BACKGROUND BODY'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.chatCompletionWithTools
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{
          id: 'read', name: 'connected_system_read', arguments: {
            operation: 'read', capability_id: 'moco.invoice.semantic',
            capability_version: '2.0.0', provider: 'moco', entity: 'invoice',
            mode: 'search', query: 'open invoices', count: 10,
            coverage_goal: 'bounded', result_level: 'preview',
          },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        servedRuntime: {
          provider: 'deepseek', model: 'deepseek-v4-flash', promptVersion: 'test-main-v1',
        },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{
          id: 'remember', name: 'knowledge_remember', arguments: {
            kind: 'working_note',
            note: 'Check canonical availability before planning a connector read.',
            reason: 'The connector availability check failed in this run.',
            judgment: 'working_method_only',
          },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        servedRuntime: {
          provider: 'deepseek', model: 'deepseek-v4-flash', promptVersion: 'test-main-v1',
        },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{
          id: 'final', name: 'chat_message_create', arguments: { content: 'Unavailable.' },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        servedRuntime: {
          provider: 'deepseek', model: 'deepseek-v4-flash', promptVersion: 'test-main-v1',
        },
      })
    let safetyAtDeniedWrite: unknown = null
    harness.executeTool.mockImplementation(async (input: any) => {
      if (input.toolName === 'connected_system_read') {
        return readAvailabilityResult()
      }
      if (input.toolName === 'knowledge_remember') {
        safetyAtDeniedWrite = await input.runtime.knowledgeWriteContext.readRunSafety()
        return JSON.stringify({ status: 'denied', code: 'FOREIGN_CONTENT_READ' })
      }
      return JSON.stringify({ status: 'success' })
    })
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)

    await executeLoop(loopInput({
      sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
      sourceEntityId: CHORE_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      requestedByUserId: AUTH_ID,
    }), fakeDb())

    expect(harness.executeTool.mock.calls.map(([input]) => input.toolName)).toEqual([
      'connected_system_read', 'knowledge_remember', 'chat_message_create',
    ])
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(3)
    const deniedDiagnosticMessage = harness.chatCompletionWithTools.mock.calls[1]?.[0].messages
      .find((message: any) => String(message.content)
        .includes('sara.working-note-failure-assessment.v1'))
    expect(JSON.parse(String(deniedDiagnosticMessage.content)
      .slice(String(deniedDiagnosticMessage.content).indexOf('{'))).write_eligibility.status)
      .toBe('ineligible')
    expect(safetyAtDeniedWrite).toEqual({ runId: RUN_ID, foreignContentRead: true })
    expect(info).toHaveBeenCalledWith('[Canonical working-note assessment]', {
      event: 'working_note_failure_assessment_receipt_refused',
      run_id: RUN_ID,
      failed_predicates: expect.arrayContaining([
        'delivered_foreign_content', 'main_delivery_receipt_missing',
      ]),
    })
  })

  it.each(['retained', 'mutated'] as const)(
    'keeps an exact failure assessment ineligible with %s untrusted wire state',
    async wireState => {
      fakeAdapter.sourceType = 'chat'
      harness.sourceType = 'chat'
      harness.workingNoteFreshChatContext = true
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      if (wireState === 'retained') {
        harness.workingNoteRetainedWire = true
        harness.frozenWireRow = {
          id: 'chat-frozen-wire',
          tenant_id: TENANT_ID,
          session_id: SESSION_ID,
          block_type: 'chat_frozen_wire',
          generation: 0,
          content: '[Frozen provider wire prefix; never rendered as prompt text]',
          metadata: {
            schema: 'sara.chat-frozen-wire.v1',
            read_coverage_revision: READ_COVERAGE_INSTRUCTION_REVISION,
            chat_code_policy_revision: currentTestChatCodePolicyRevision(),
            thread_id: CHORE_ID,
            actor_user_id: AUTH_ID,
            tools_json: '[]',
            catalog: [],
            system_prompt: 'system prompt',
            owner_prefix: '',
            messages_json: [{
              segments: ['{"role":"user","content":"retained prior history"}'],
              images: [],
            }],
            system_json: '"system prompt"',
            model: 'deepseek-v4-flash',
            protocol: 'deepseek_chat_completions',
          },
        }
      }
      const responses = [{
        content: '',
        toolCalls: [{
          id: 'explore', name: 'connected_system_operations_list', arguments: { user_intent: 'invoice access' },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }, {
        content: '',
        toolCalls: [{
          id: 'final', name: 'chat_message_create', arguments: { content: 'Unavailable.' },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }]
      harness.chatCompletionWithTools.mockImplementation(async (input: any) => {
        if (wireState === 'mutated' && responses.length === 2) {
          await persistTestChatWire(input)
          input.chatWire.messagesJson[0].segments[0] += ' mutated outside the producer'
        }
        const response = responses.shift()
        if (!response) throw new Error('Unexpected extra MAIN request.')
        return response
      })
      harness.executeTool.mockImplementation(async (input: any) =>
        input.toolName === 'connected_system_operations_list'
          ? availabilityResult('Core availability reason retained in the original result.')
          : JSON.stringify({ status: 'success' }))

      await executeLoop(loopInput({
        sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        requestedByUserId: AUTH_ID,
      }), fakeDb())

      expect(harness.executeTool.mock.calls.map(([input]) => input.toolName)).toEqual([
        'connected_system_operations_list', 'chat_message_create',
      ])
      expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
      const deniedDiagnosticMessage = harness.chatCompletionWithTools.mock.calls[1]?.[0].messages
        .find((message: any) => String(message.content)
          .includes('sara.working-note-failure-assessment.v1'))
      expect(JSON.parse(String(deniedDiagnosticMessage.content)
        .slice(String(deniedDiagnosticMessage.content).indexOf('{'))).write_eligibility.status)
        .toBe('ineligible')
    }
  )
})

describe('optional MAIN working notes in the canonical loop', () => {
  it.each(['missing', 'null', 'foreign', 'malformed', 'valid', 'partial_manifest'] as const)(
    'executes valid business once with %s notes and retains originals unless issued notes are accepted', async mode => {
      const compaction = await import('./loopPromptCompaction')
      fakeAdapter.sourceType = 'chat'; harness.sourceType = 'chat'
      harness.principal = {authUserId: AUTH_ID, profileId: PROFILE_ID}
      harness.includeWorkspaceReadTool = true
      const original = 'COMPLETE ISSUED BODY REMAINS RAW WITHOUT AN ACCEPTED CHECKPOINT'
      const source = `asset:${IMAGE_ASSET_ID}`
      const proof = {id:'test-proof', tool_call_id:'issued-read', sources:[{ref:source}]} as any
      vi.spyOn(compaction,'prepareMainReadNotes').mockImplementation(async (state: any) => {
        compaction.pushLoopMessage(state, {role:'user',content:original},'runtime_diagnostic')
        return {prompt:mode === 'partial_manifest' ? '' : 'CURRENT issued manifest',
          prepared:[{leaf:{id:'issued-read'},proof}],dependencies:[proof]} as any
      })
      let retainedMessages = ''
      const consume = vi.spyOn(compaction,'consumeMainReadNotes').mockImplementation(async (state: any) => {
        retainedMessages = JSON.stringify(state.messages)
      })
      const note = {reads:[{read_id:mode === 'foreign' ? 'unissued' : 'issued-read',
        sources:[{source_ref:source,notes:'Actual model-written source note.'}]}]}
      const value = mode === 'missing' ? undefined : mode === 'null' ? null : mode === 'malformed' ? '{' : note
      const business = [
        {name:'workspace_read',arguments:{domain:'document',answer_contract:'fact',read_mode:'detail',record_ref:source,question:'Read the pinned original.'}},
        {name:'task_comment_create',arguments:{task_id:CHORE_ID,content:'One authorized effect.'}},
        {name:'chat_message_create',arguments:{content:'A single final reply.'}},
      ]
      harness.chatCompletionWithTools.mockResolvedValueOnce({content:'',toolCalls:business.map((call,index)=>({
        id:`optional-${index}`,name:call.name,arguments:{...call.arguments,...(value === undefined ? {} : {private_read_notes:index === 0 ? value : null})}})),
        usage:{prompt_tokens:1,completion_tokens:1}})
      await executeLoop(loopInput({sourceType:'chat',sessionType:'chat',sourceEntityType:'chat_thread',sourceEntityId:CHORE_ID,
        chatTurnId:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',chatSourceMessageId:'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',requestedByUserId:AUTH_ID}),fakeDb())
      expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(1)
      expect(consume).toHaveBeenCalledTimes(1)
      expect(consume.mock.calls[0][7]).toBe(mode !== 'valid')
      expect(retainedMessages).toContain(original)
      expect(harness.executeTool.mock.calls.map(call=>call[0].toolName).sort()).toEqual(business.map(call=>call.name).sort())
      expect(harness.executeTool.mock.calls.every(call=>!('private_read_notes' in call[0].payload))).toBe(true)
      expect(harness.chatCompletionWithTools.mock.calls[0][0].messages.some((m:any)=>String(m.content).includes('PRIVATE_READ_NOTES_INVALID'))).toBe(false)
    }
  )
})

describe('one Jev calendar coverage hint on actual final Chat prose', () => {
  const input = { sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
    chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID }
  const broad = { domain: 'calendar', answer_contract: 'explain', read_mode: 'range',
    question: 'Wann ist der nächste Jour Fixe?', time_range: { start: '2026-10-01T00:00:00Z', end: '2027-04-30T00:00:00Z' } }
  const narrow = { ...broad, query: 'Jour Fixe', time_range: { start: '2026-10-26T00:00:00Z', end: '2026-11-02T00:00:00Z' } }
  const response = (content: string, calls: any[] = []) => ({ content, toolCalls: calls,
    usage: { prompt_tokens: 1, completion_tokens: 1 }, stopReason: calls.length ? 'tool_calls' : 'end_turn' })
  const read = (payload: any, id = 'calendar-read') => ({ id, name: 'workspace_read', arguments: payload })
  const final = (content: string, details?: string) => ({ id: 'calendar-final', name: 'chat_message_create', arguments: { content, ...(details ? { details } : {}) } })
  const result = (complete: boolean, records: any[] = []) => JSON.stringify({ broker_run_id: complete ? 'narrow-broker' : 'partial-broker',
    result: { records, coverage: { complete_for_request: complete, negative_claims_allowed: complete, returned_count: records.length },
      read_adapter_meta: { coverage: { status: complete ? 'complete' : 'partial', negative_claims_allowed: complete, returned_count: records.length } } } })
  const hint = (facts: any[]) => ({ source: 'jev', confidence: 0.9, sentence: 'Jev flags an absence claim alongside incomplete read coverage.', coverage_facts: facts })
  async function prepare() {
    fakeAdapter.sourceType = 'chat'; harness.sourceType = 'chat'; harness.workingNoteFreshChatContext = true
    harness.calendarCoverageReview = true; harness.includeCalendarWorkspaceRead = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const { testResolvedProfile } = await vi.importActual<typeof import('../../../ai-runtime/testHelpers')>('../../../ai-runtime/testHelpers')
    harness.resolvedRuntimeProfile = testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash', thinking_enabled: false, reasoning_enabled: false, tool_mode: 'auto' }, {
      provider: 'deepseek', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions', supportsTools: true, preservesNativeToolTranscript: true })
  }
  it.each(['native', 'direct', 'batch'] as const)('offers one hint for %s finalization and lets MAIN read and qualify', async form => {
    await prepare()
    const bad = 'Es gibt keinen Jour Fixe.'
    const good = 'Der Jour Fixe ist am 30. Oktober um 10 Uhr; der übrige Zeitraum blieb unvollständig.'
    const outputs = form === 'batch' ? [response('', [read(broad), final(bad)]), response('', [read(narrow, 'narrow')]), response('', [final(good)])]
      : [response('', [read(broad)]), form === 'direct' ? response(bad) : response('', [final(bad)]), response('', [read(narrow, 'narrow')]), form === 'direct' ? response(good) : response('', [final(good)])]
    harness.chatCompletionWithTools.mockImplementation(async call => { await persistTestChatWire(call); return outputs.shift()! })
    harness.executeTool.mockImplementation(async call => call.toolName === 'workspace_read' ? result(Boolean(call.payload.query), call.payload.query ? [{ title: 'Jour Fixe', start_time: '2026-10-30T10:00:00Z' }] : []) : JSON.stringify({ status: 'success' }))
    harness.calendarReviewGenerate.mockImplementation(async call => {
      expect(call.proposed.content).toBe(bad); expect(call.settledReads[0].coverage.negative_claims_allowed).toBe(false)
      return hint(call.settledReads)
    })
    await executeLoop(loopInput(input), fakeDb())
    expect(harness.executeTool.mock.calls.map(([tool]) => tool.toolName)).toEqual(['workspace_read', 'workspace_read', 'chat_message_create'])
    expect(harness.calendarReviewGenerate).toHaveBeenCalledOnce()
    const prompt = harness.chatCompletionWithTools.mock.calls.find(([call]) => JSON.stringify(call.messages).includes('runtime_calendar_coverage_hint'))?.[0]
    expect(JSON.stringify(prompt.messages)).toContain('deliver_unchanged')
    expect(JSON.stringify(prompt.messages)).not.toContain('This reply has NOT been sent')
    expect(harness.executeTool.mock.calls.at(-1)?.[0].payload.content).toBe(good)
  })
  it('allows MAIN to deliver unchanged after exactly one hint round', async () => {
    await prepare(); const content = 'In dem gelesenen Ausschnitt wurde kein Jour Fixe gefunden.'
    harness.chatCompletionWithTools.mockResolvedValueOnce(response('', [read(broad)]))
      .mockResolvedValueOnce(response('', [final(content)])).mockResolvedValueOnce(response('', [final(content)]))
    harness.executeTool.mockImplementation(async call => call.toolName === 'workspace_read' ? result(false) : JSON.stringify({ status: 'success' }))
    harness.calendarReviewGenerate.mockImplementation(async call => hint(call.settledReads))
    await executeLoop(loopInput(input), fakeDb())
    expect(harness.calendarReviewGenerate).toHaveBeenCalledOnce()
    expect(harness.executeTool.mock.calls.map(([tool]) => tool.toolName)).toEqual(['workspace_read', 'chat_message_create'])
    expect(harness.executeTool.mock.calls.at(-1)?.[0].payload.content).toBe(content)
  })
  it.each(['positive', 'unavailable', 'complete'] as const)('delivers %s replies without an extra MAIN round', async kind => {
    await prepare(); const content = kind === 'complete' ? 'Im abgefragten Titel-/Zeitfilter kein Jour Fixe.' : 'Der gelesene Jour Fixe beginnt um 10 Uhr.'
    harness.chatCompletionWithTools.mockResolvedValueOnce(response('', [read(kind === 'complete' ? narrow : broad)]))
      .mockResolvedValueOnce(response('', [final(content)]))
    harness.executeTool.mockImplementation(async call => call.toolName === 'workspace_read' ? result(kind === 'complete', kind === 'positive' ? [{ title: 'Jour Fixe' }] : []) : JSON.stringify({ status: 'success' }))
    if (kind === 'unavailable') harness.calendarReviewGenerate.mockRejectedValue(new Error('native unavailable'))
    else harness.calendarReviewGenerate.mockResolvedValue(null)
    await executeLoop(loopInput(input), fakeDb())
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
    expect(harness.executeTool.mock.calls.at(-1)?.[0].payload.content).toBe(content)
    if (kind === 'complete') expect(harness.calendarReviewGenerate).not.toHaveBeenCalled()
  })
  it('keeps cancellation authoritative after the fresh source check', async () => {
    await prepare(); let stopped = false
    const stop = vi.spyOn(loopLifecycle, 'throwIfRunStopped').mockImplementation(async () => { if (stopped) throw new CanonicalAgentUserCancelledError() })
    harness.chatCompletionWithTools.mockResolvedValueOnce(response('', [read(broad)])).mockResolvedValueOnce(response('', [final('Es gibt keinen Jour Fixe.')]))
    harness.calendarReviewSource.mockImplementation(async () => { stopped = true; return { content: broad.question } })
    harness.executeTool.mockImplementation(async () => result(false))
    try { await executeLoop(loopInput(input), fakeDb()); expect(harness.calendarReviewGenerate).not.toHaveBeenCalled(); expect(harness.executeTool.mock.calls.filter(([tool]) => tool.toolName === 'chat_message_create')).toHaveLength(0) }
    finally { stop.mockRestore() }
  })
})


function currentTestChatCodePolicyRevision(prefix = harness.chatCodePolicyText): string {
  const tools = fromNativeToolDefinitions(toolSchemaProjection.withPrivateReadNotes(toolSchemaProjection.fixedChatToolSchemas()), 'canonical_agent')
  return createHash('sha256').update(canonicalJson({ policy: prefix,
    tool_encoding: 'native', tools })).digest('hex')
}

describe('code policy frozen Chat prefix transition', () => {
  it.each(['legacy', 'policy', 'catalog'] as const)('archives a %s revision exactly once then reuses the current segment', async change => {
    fakeAdapter.sourceType = 'chat'; harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true; harness.workingNoteRetainedWire = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const oldMessages = [{ segments: ['{"role":"user","content":"old exact physical history"}'], images: [] }]
    const oldRevision = currentTestChatCodePolicyRevision()
    const oldMetadata = { schema: 'sara.chat-frozen-wire.v1', read_coverage_revision: READ_COVERAGE_INSTRUCTION_REVISION,
      ...(change === 'legacy' ? {} : { chat_code_policy_revision: oldRevision }),
      thread_id: CHORE_ID, actor_user_id: AUTH_ID, tools_json: '[]', catalog: [], owner_prefix: '',
      system_prompt: 'system prompt', messages_json: oldMessages, system_json: '"system prompt"',
      model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions' }
    harness.frozenWireRow = { id: 'chat-frozen-wire', tenant_id: TENANT_ID, session_id: SESSION_ID,
      block_type: 'chat_frozen_wire', generation: 0, content: 'wire', metadata: structuredClone(oldMetadata) }
    if (change === 'policy') harness.chatCodePolicyText = 'system prompt with current code policy'
    if (change === 'catalog') {
      const current = toolSchemaProjection.fixedChatToolSchemas()
      vi.spyOn(toolSchemaProjection, 'fixedChatToolSchemas').mockReturnValue(current.map((tool, index) =>
        index === 0 ? { ...tool, description: `${tool.description} Current schema contract.` } : tool))
    }
    const expectedRevision = currentTestChatCodePolicyRevision()
    const final = { content: '', toolCalls: [{ id: 'final', name: 'chat_message_create', arguments: { content: 'Answer.' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 } }
    const input = loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
      sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID })
    let committed: any[] = []
    harness.chatCompletionWithTools.mockImplementationOnce(async call => {
      expect(call.chatWire.messagesJson).toEqual([])
      expect(call.chatWire.toolsJson).toBeUndefined()
      await persistTestChatWire(call)
      committed = structuredClone(call.chatWire.messagesJson)
      return final
    })
    harness.executeTool.mockResolvedValue(JSON.stringify({ status: 'success' }))
    await executeLoop(input, fakeDb())
    expect(harness.frozenWireArchives).toHaveBeenCalledTimes(1)
    const archived = harness.frozenWireArchives.mock.calls[0][0].metadata
    for (const [key, value] of Object.entries(oldMetadata)) expect(archived[key]).toEqual(value)
    expect(archived.boundary_reason).toBe('code_policy_revision')
    expect(harness.frozenWireRow!.metadata.chat_code_policy_revision).toBe(expectedRevision)
    expect(harness.frozenWireRow!.metadata.boundary).toBe('code_policy_revision')
    expect(harness.frozenWireRow!.metadata.system_prompt).toBe(harness.chatCodePolicyText)
    expect(harness.frozenWireRow!.metadata.catalog).toEqual(toolSchemaProjection.withPrivateReadNotes(toolSchemaProjection.fixedChatToolSchemas()))
    harness.chatCompletionWithTools.mockImplementationOnce(async call => {
      expect(call.chatWire.messagesJson).toEqual(committed)
      expect(call.chatWire.toolsJson).toBe(harness.frozenWireRow!.metadata.tools_json)
      await call.chatWire.persistPrefix({ messagesJson: [...committed, { segments: ['{"role":"user","content":"next turn"}'], images: [] }],
        systemJson: JSON.stringify(harness.chatCodePolicyText), model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions' })
      return final
    })
    await executeLoop(input, fakeDb())
    expect(harness.frozenWireArchives).toHaveBeenCalledTimes(1)
    expect(harness.frozenWireRow!.metadata.chat_code_policy_revision).toBe(expectedRevision)
  })
})

describe('coverage instruction frozen Chat prefix transition', () => {
  it.each([undefined, 1, READ_COVERAGE_INSTRUCTION_REVISION])('archives old instruction revision %s once and preserves current revision', async revision => {
    fakeAdapter.sourceType = 'chat'; harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true; harness.workingNoteRetainedWire = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const oldMessages = [{ segments: ['{"role":"user","content":"old physical history"}'], images: [] }]
    harness.frozenWireRow = { id: 'chat-frozen-wire', tenant_id: TENANT_ID, session_id: SESSION_ID,
      block_type: 'chat_frozen_wire', generation: 0, content: 'wire', metadata: {
        schema: 'sara.chat-frozen-wire.v1', read_coverage_revision: revision, chat_code_policy_revision: currentTestChatCodePolicyRevision(), thread_id: CHORE_ID,
        actor_user_id: AUTH_ID, tools_json: '[]', catalog: [], owner_prefix: '', system_prompt: 'system prompt',
        messages_json: oldMessages, system_json: '"system prompt"', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions',
      } }
    harness.chatCompletionWithTools.mockImplementation(async call => {
      expect(call.chatWire.messagesJson).toEqual(revision === READ_COVERAGE_INSTRUCTION_REVISION ? oldMessages : [])
      await persistTestChatWire(call)
      return { content: '', toolCalls: [{ id: 'final', name: 'chat_message_create', arguments: { content: 'Answer.' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } }
    })
    harness.executeTool.mockResolvedValue(JSON.stringify({ status: 'success' }))
    await executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
      sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID }))
    expect(harness.frozenWireArchives).toHaveBeenCalledTimes(revision === READ_COVERAGE_INSTRUCTION_REVISION ? 0 : 1)
    if (revision !== READ_COVERAGE_INSTRUCTION_REVISION) expect(harness.frozenWireArchives.mock.calls[0][0].metadata.messages_json).toEqual(oldMessages)
    expect(harness.frozenWireRow?.metadata.read_coverage_revision).toBe(READ_COVERAGE_INSTRUCTION_REVISION)
    expect(harness.frozenWireRow?.metadata.boundary ?? null).toBe(revision === READ_COVERAGE_INSTRUCTION_REVISION ? null : 'read_coverage_instruction')
  })
})

describe('frozen Chat wire logical checkpoint boundary versus concurrent writer', () => {
  const raw = (content: string) => ({ segments: [JSON.stringify({ role: 'user', content })], images: [] })
  const input = { sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
    sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID }

  function prepare() {
    fakeAdapter.sourceType = 'chat'; harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true; harness.workingNoteRetainedWire = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.frozenWireRow = { id: 'chat-frozen-wire', tenant_id: TENANT_ID, session_id: SESSION_ID,
      block_type: 'chat_frozen_wire', generation: 0, content: 'wire', metadata: {
        schema: 'sara.chat-frozen-wire.v1', read_coverage_revision: READ_COVERAGE_INSTRUCTION_REVISION,
            chat_code_policy_revision: currentTestChatCodePolicyRevision(),
        thread_id: CHORE_ID, actor_user_id: AUTH_ID, tools_json: '[]', catalog: [],
        owner_prefix: '', system_prompt: 'system prompt', messages_json: [raw('shared history'), raw('continuation tail')],
        system_json: '"system prompt"', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions',
      } }
    harness.executeTool.mockResolvedValue(JSON.stringify({ status: 'success' }))
  }
  const prefix = (messagesJson: any[]) => ({ messagesJson, systemJson: '"system prompt"',
    model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions' })
  const final = { content: '', toolCalls: [{ id: 'final', name: 'chat_message_create',
    arguments: { content: 'Answer.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }

  it.each(['changed_tail', 'shorter_checkpoint'] as const)('archives exact bytes for an unchanged row with %s and continues once', async kind => {
    prepare()
    const oldMetadata = structuredClone(harness.frozenWireRow!.metadata)
    const replacement = kind === 'changed_tail' ? [raw('shared history'), raw('new owner turn')] : [raw('shared history')]
    harness.chatCompletionWithTools.mockImplementation(async call => {
      // The authorized logical checkpoint predates the continuation; its serializer has no
      // reusable physical prefix. This is not a second writer changing the locked row.
      call.chatWire.messagesJson = []
      await call.chatWire.persistPrefix(prefix(replacement))
      await call.chatWire.persistPrefix(prefix([...replacement, raw('next request in same run')]))
      return final
    })
    await executeLoop(loopInput(input), fakeDb())
    expect(harness.frozenWireArchives).toHaveBeenCalledTimes(1)
    const archive = harness.frozenWireArchives.mock.calls[0][0].metadata
    expect(archive.messages_json).toEqual(oldMetadata.messages_json)
    expect(archive.tools_json).toBe(oldMetadata.tools_json)
    expect(archive.boundary_reason).toBe('logical_history_revision')
    expect(harness.frozenWireRow!.metadata.boundary).toBe('logical_history_revision')
    expect(harness.frozenWireRow!.metadata.messages_json).toEqual([...replacement, raw('next request in same run')])
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
  })

  it('preserves an unchanged physical prefix and appends without a new boundary', async () => {
    prepare()
    const original = structuredClone(harness.frozenWireRow!.metadata.messages_json)
    harness.chatCompletionWithTools.mockImplementation(async call => {
      await call.chatWire.persistPrefix(prefix([...original, raw('next owner message')]))
      expect(harness.frozenWireArchives).not.toHaveBeenCalled()
      return final
    })
    await executeLoop(loopInput(input), fakeDb())
    expect(harness.frozenWireRow!.metadata.messages_json.slice(0, original.length)).toEqual(original)
  })

  it.each(['change', 'advance'] as const)('refuses a genuine concurrent %s before overwriting or archiving it', async kind => {
    prepare()
    const original = structuredClone(harness.frozenWireRow!.metadata.messages_json)
    harness.chatCompletionWithTools.mockImplementation(async call => {
      const concurrent = kind === 'advance' ? [...original, raw('another writer')] : [raw('another writer'), ...original.slice(1)]
      harness.frozenWireRow!.metadata.messages_json = concurrent
      await expect(call.chatWire.persistPrefix(prefix([...original, raw('this writer')]))).rejects.toThrow('CHAT_RAW_PREFIX_CONCURRENT_CHANGE')
      expect(harness.frozenWireRow!.metadata.messages_json).toEqual(concurrent)
      expect(harness.frozenWireArchives).not.toHaveBeenCalled()
      return final
    })
    await executeLoop(loopInput(input), fakeDb())
  })
})

describe('read representation before the durable execution boundary', () => {
  it('normalizes one capability selector before write-ahead while preserving raw input and actor scope', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.toolDefinitionSequence = [[{
      name: 'get_my_capabilities', description: 'Inspect current authorized capabilities.',
      inputSchema: { type: 'object' },
    }]]
    const raw = { tool_names: 'workspace_read', include_schemas: true }
    const original = JSON.stringify(raw)
    const normalized = { tool_names: ['workspace_read'], include_schemas: true }
    harness.beginStepRecord.mockImplementationOnce(identity => {
      expect(harness.executeTool).not.toHaveBeenCalled()
      expect(identity).toMatchObject({
        tenantId: TENANT_ID, sessionId: SESSION_ID, runId: RUN_ID,
        toolKey: 'get_my_capabilities', toolCallId: 'singleton-capability-read',
        inputJson: raw, normalizedInputJson: normalized,
      })
      return 'step-begun'
    })
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: '', toolCalls: [{ id: 'singleton-capability-read', name: 'get_my_capabilities', arguments: raw }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    await executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
      sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID }), fakeDb())

    const capabilitySteps = harness.beginStepRecord.mock.calls.filter(([identity]) => identity.toolKey === 'get_my_capabilities')
    const capabilityDispatches = harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'get_my_capabilities')
    expect(capabilitySteps).toHaveLength(1)
    expect(capabilityDispatches).toHaveLength(1)
    const begun = capabilitySteps[0]![0]
    const dispatched = capabilityDispatches[0]![0]
    expect(dispatched).toMatchObject({
      tenantId: TENANT_ID, agentId: AGENT_ID, userId: AUTH_ID,
      toolName: 'get_my_capabilities', payload: normalized,
      runtime: {
        sessionId: begun.sessionId, runId: begun.runId, stepId: 'step-begun',
        runLeaseOwner: begun.runLeaseOwner, runLeaseGeneration: begun.runLeaseGeneration,
        toolCallId: 'singleton-capability-read',
        normalizationRepairs: [{ kind: 'schema_array_wrap',
          detail: 'angepasst: Die vollständig erhaltene Eingabe wurde in die vom Schema verlangte Form überführt.' }],
      },
    })
    expect(harness.beginStepRecord.mock.invocationCallOrder[0]).toBeLessThan(harness.executeTool.mock.invocationCallOrder[0]!)
    expect(JSON.stringify(raw)).toBe(original)
    expect(begun.inputJson).toEqual({ tool_names: 'workspace_read', include_schemas: true })
    expect(begun.normalizedInputJson).toEqual(dispatched.payload)
  })

  it('never repairs or dispatches a provider-truncated capability read at the durable execution boundary', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    harness.toolDefinitionSequence = [[{
      name: 'get_my_capabilities', description: 'Inspect current authorized capabilities.',
      inputSchema: { type: 'object' },
    }]]
    const raw = { tool_names: 'workspace_read', include_schemas: true }
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: '', toolCalls: [{ id: 'truncated-capability-read', name: 'get_my_capabilities', arguments: raw,
        validationError: { code: 'PROVIDER_OUTPUT_TRUNCATED', message: 'The provider stopped before its arguments were complete.' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })

    await executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat',
      sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID }), fakeDb())

    // Chat may deliver its ordinary final reply; the truncated READ itself must never begin.
    expect(harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'get_my_capabilities')).toEqual([])
    expect(harness.beginStepRecord.mock.calls.filter(([identity]) => identity.toolKey === 'get_my_capabilities')).toEqual([])
    expect(raw).toEqual({ tool_names: 'workspace_read', include_schemas: true })
  })
})

describe('open chat read continuation', () => {
  const followupRead = {
    name: 'workspace_read' as const,
    arguments: { domain: 'email', read_mode: 'list', answer_contract: 'list', question: 'TEST 1.98' },
  }
  const remember = {
    name: 'knowledge_remember' as const,
    arguments: { statement: 'TEST 1.98: I use the green notebook.' },
  }

  it.each([
    { message: 'weiter', continues: true },
    { message: 'Mach weiter.', continues: true },
    { message: 'ja, weiter', continues: true },
    { message: 'mehr', continues: true },
    { message: 'continue', continues: true },
    { message: 'weiter, und merk dir X', continues: true, followup: remember },
    { message: 'weiter und schau in den Mails nach', continues: true, followup: followupRead },
    { message: 'Weiter mit einer anderen Suche.', continues: false, followup: followupRead },
  ])('continues the saved page first and leaves later tools available ($message)', async ({ message, continues, followup }) => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.includeCalendarWorkspaceRead = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const savedRead = {
      domain: 'knowledge', read_mode: 'about_me', answer_contract: 'list', count: 5, page: 'next',
    }
    const route = { class: 'fixed_workflow', readMode: 'code', source: 'predecider', confidence: 1 }
    const loadContext = fakeAdapter.loadContext.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'loadContext').mockImplementation(async (input: any) => {
      const context = await loadContext(input)
      return {
        ...context,
        messages: [{ ...context.messages[0], content: message }],
        chat_capabilities: { ...context.chat_capabilities, agentWorkspaceV2: true },
        chat_read_continuation: { status: 'open', operation: 'workspace_read', arguments: savedRead },
        ...(input.evaluateChatFeedback ? {
          chat_feedback_decision: Promise.resolve({ kind: 'full', agentWorkspaceRoute: route }),
        } : {}),
      }
    })
    harness.executeTool.mockImplementation(async input => {
      if (input.toolName === 'workspace_read' && input.payload.page === 'next') {
        expect(harness.toolScopeRefreshes.at(-1)?.values.tool_scope_snapshot_json).toMatchObject({
          source_type: 'chat',
          tools: expect.arrayContaining([expect.objectContaining({ name: 'workspace_read', status: 'available' })]),
        })
      }
      return JSON.stringify({ ok: true })
    })
    const answerCore = vi.spyOn(await import('./answerCore'), 'runAnswerCore')
      .mockImplementation(async () => {
        expect(harness.executeTool.mock.calls.map(([input]) => input.payload)).toEqual(continues ? [savedRead] : [])
        return { kind: 'declined', reason: 'route_not_eligible' }
      })
    if (followup) {
      harness.chatCompletionWithTools.mockResolvedValueOnce({
        content: '', toolCalls: [{ id: 'followup', ...followup }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
    }
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: '', toolCalls: [{ id: 'reply', name: 'chat_message_create', arguments: { content: 'Read complete.' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })
    vi.stubEnv('SARA_AGENT_WORKSPACE_V2', 'true')
    vi.stubEnv('SARA_AGENT_CODE_RUN', 'on')
    try {
      await executeLoop(loopInput({
        sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
      }), fakeDb())
    } finally {
      vi.unstubAllEnvs()
    }

    expect(answerCore).toHaveBeenCalledOnce()
    const executions = harness.executeTool.mock.calls.map(([input]) => input)
    expect(executions.map(input => input.toolName)).toEqual([
      ...(continues ? ['workspace_read'] : []), ...(followup ? [followup.name] : []), 'chat_message_create',
    ])
    if (continues) {
      expect(executions[0]).toMatchObject({ tenantId: TENANT_ID, userId: AUTH_ID, payload: savedRead })
    }
    expect(harness.settleStepRecord.mock.calls.map(([row]) => row)
      .filter(row => row.resultStatus === 'error')).toEqual([])
  })
})

describe('Understanding-owned read bundle before MAIN', () => {
  const fixedPrefixHashes: string[] = []
  it.each([true, false, 'closure' as const, 'missing-targets' as const, 'repeat-mail' as const, 'overrun' as const])('reuses the canonical parallel reader batch only with a fresh receipt (fresh=%s)', async fresh => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.workingNoteUtilityWire = true
    harness.includeCalendarWorkspaceRead = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const { testResolvedProfile } = await vi.importActual<typeof import('../../../ai-runtime/testHelpers')>('../../../ai-runtime/testHelpers')
    harness.resolvedRuntimeProfile = testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash',
      thinking_enabled: false, reasoning_enabled: false, tool_mode: 'auto' }, {
      provider: 'deepseek', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions',
      supportsTools: true, preservesNativeToolTranscript: true,
    })
    const question = 'Was ist bei Nora offen? Lies auch die Notizen.'
    const feedback = { kind: 'action', text: 'Ich lese die passenden Bereiche.', research_requested: false,
      comparison_requested: false, ...(fresh === 'missing-targets' ? {} : { read_bundle: { purpose: 'open_work', notes_requested: true, targets: [{ kind: 'person', name: 'Nora' }] } }) }
    harness.utilityGenerate.mockResolvedValue({ final_text: JSON.stringify(feedback),
      final_message: { tool_calls: [] }, stop_reason: 'final' })
    harness.readBundleCommittedFeedback.mockResolvedValue(fresh ? feedback : { kind: 'unavailable' })
    const semanticMessages = await import('../../../services/chat/chatSemanticMessages')
    vi.spyOn(semanticMessages, 'loadChatTurnUtilityRequest').mockResolvedValue({ content: question,
      created_at: new Date('2026-10-20T20:00:00Z'), has_context_references: false })
    const loadContext = fakeAdapter.loadContext.bind(fakeAdapter)
    vi.spyOn(fakeAdapter, 'loadContext').mockImplementation(async (input: any) => ({
      ...await loadContext(input), ...(input.evaluateChatFeedback ? {
        chat_feedback_decision: Promise.resolve({ kind: 'full', read_bundle_required: true }) } : {}),
    }))
    const order: string[] = []
    const reads: any[] = []
    harness.executeTool.mockImplementation(async input => {
      if (input.toolName === 'workspace_read') {
        reads.push(input); order.push(input.payload.domain)
        if (fresh === 'closure' && input.payload.domain === 'note') {
          const ref = 'note:11111111-1111-4111-8111-111111111111'
          if (input.payload.read_mode === 'search') return JSON.stringify({ result: {
            records: [{ ref, source_excerpt_is_full_body: false,
              full_text_read: { domain: 'note', read_mode: 'detail', record_ref: ref } }],
            read_adapter_meta: { query_shape: 'note.literal_search' },
          } })
          return JSON.stringify({ result: { records: [{ ref, body_text: 'Quelle vollständig gelesen.' }],
            read_adapter_meta: { query_shape: 'note.direct_lookup', source_refs: [ref], coverage: { has_more: !input.payload.note_cursor },
              continuation: { supported: true, token: input.payload.note_cursor ? null : 'exact-next-page' } } } })
        }
      }
      return JSON.stringify({ ok: true })
    })
    harness.chatCompletionWithTools.mockImplementation(async input => {
      const hash = createHash('sha256').update(JSON.stringify({ system: input.systemPrompt, tools: input.tools })).digest('hex')
      fixedPrefixHashes.push(hash)
      console.info('[5.40 fixture MAIN prefix]', { freshBundle: fresh, sha256: hash })
      if (!fresh) expect(new Set(fixedPrefixHashes).size).toBe(1)
      order.push('MAIN')
      if (fresh && fresh !== 'missing-targets') {
        expect(reads.map(read => read.payload.domain)).toEqual(expect.arrayContaining(['email', 'calendar', 'task', 'knowledge']))
        expect(input.messages.some((message: { content: string }) => {
          try {
            const body = JSON.parse(message.content)
            return body.type === 'tool_calls' && body.tool_calls.some((call: any) => Array.isArray(call.payload?.reads))
          } catch { return false }
        })).toBe(true)
      } else expect(reads).toHaveLength(0)
      if ((fresh === 'repeat-mail' && order.filter(item => item === 'MAIN').length === 1) || fresh === 'overrun') return {
        content: '', toolCalls: [{ id: `forbidden-mail-${order.filter(item => item === 'MAIN').length}`,
          name: 'workspace_read', arguments: { domain: 'email', read_mode: 'list', answer_contract: 'list',
            email_cursor: 'already-issued-mail-page', question, status_message: 'Ich lese Mails weiter.' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }
      if (fresh === 'closure' && order.filter(item => item === 'MAIN').length === 1) {
        expect(reads.filter(read => read.payload.domain === 'note' && read.payload.read_mode === 'detail')).toHaveLength(2)
        expect(input.messages.some((message: { content: string }) => message.content.includes('exact-next-page'))).toBe(true)
        return { content: '', toolCalls: [{ id: 'selected-document', name: 'workspace_read',
          arguments: { missing_domains: ['document'], reads: [{ domain: 'document', read_mode: 'recency',
            answer_contract: 'list', question, status_message: 'Ich lese die fehlenden Dokumente.' }],
            status_message: 'Ich ergänze die fehlende Dokumentdomäne.' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 } }
      }
      return { content: '', toolCalls: [{ id: 'bundle-final', name: 'chat_message_create',
        arguments: { content: 'Die tatsächlichen Leseergebnisse sind berücksichtigt.' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } }
    })
    const bundleResult = await executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
      sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID,
      chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
    }), fakeDb())
    if (fresh === 'overrun') {
      expect(bundleResult.status).toBe('failed')
      expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(2)
      expect(reads.some(read => read.payload.email_cursor)).toBe(false)
      return
    }
    expect(bundleResult.status).not.toBe('failed')
    expect(harness.executeTool.mock.calls.some(([input]) => input.toolName === 'chat_message_create')).toBe(true)
    expect(reads.some(read => read.payload.email_cursor)).toBe(false)
    expect(harness.utilityGenerate).toHaveBeenCalledOnce()
    expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(fresh === 'closure' || fresh === 'repeat-mail' ? 2 : 1)
    expect(harness.readBundleCommittedFeedback).toHaveBeenCalledOnce()
    if (fresh === 'missing-targets') {
      expect(reads).toHaveLength(0)
      expect(order[0]).toBe('MAIN')
    }
    if (fresh && fresh !== 'missing-targets') {
      expect(order.slice(0, 2)).toEqual(['email', 'calendar'])
      expect(order.indexOf('MAIN')).toBeGreaterThanOrEqual(fresh === 'closure' ? reads.length - 1 : reads.length)
      expect(reads).toHaveLength(fresh === 'closure' ? 13 : 10)
      for (const read of reads) expect(read).toMatchObject({ tenantId: TENANT_ID, agentId: AGENT_ID, userId: AUTH_ID,
        runtime: { sessionId: SESSION_ID, runId: RUN_ID, runLeaseOwner: expect.any(String), runLeaseGeneration: expect.any(Number) } })
    }
  })
})

it('4.21 starts knowledge-deadline advice at the existing closing writer without holding delivery or adding MAIN', async () => {
  fakeAdapter.sourceType = 'chat'; harness.sourceType = 'chat'; harness.workingNoteFreshChatContext = true
  harness.calendarCoverageReview = true; harness.includeCalendarWorkspaceRead = true
  harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
  harness.toolDefinitionSequence = [[
    { name: 'workspace_read', description: 'read', inputSchema: { type: 'object' } },
    { name: 'calculate', description: 'calculate', inputSchema: { type: 'object' } },
    { name: 'chat_message_create', description: 'reply', inputSchema: { type: 'object' } },
  ]]
  const { testResolvedProfile } = await vi.importActual<typeof import('../../../ai-runtime/testHelpers')>('../../../ai-runtime/testHelpers')
  harness.resolvedRuntimeProfile = testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash', thinking_enabled: false, reasoning_enabled: false, tool_mode: 'auto' }, {
    provider: 'deepseek', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions', supportsTools: true, preservesNativeToolTranscript: true })
  const { MAX_ITERATIONS } = await import('./loopHelpers')
  const request = { domain: 'knowledge', read_mode: 'search', answer_contract: 'fact', question: 'When was the TEST company founded?' }
  const finalContent = 'The search did not finish; I do not yet know the founding year.'
  const response = (calls: any[]) => ({ content: '', toolCalls: calls,
    usage: { prompt_tokens: 1, completion_tokens: 1 }, stopReason: 'tool_calls' })
  const responses = [response([{ id: 'knowledge-deadline', name: 'workspace_read', arguments: request }]),
    ...Array.from({ length: MAX_ITERATIONS - 1 }, (_, i) => response([{ id: `calc-${i}`, name: 'calculate', arguments: { operation: 'arithmetic', expression: `${i + 1}+1` } }])),
    response([{ id: 'closing-final', name: 'chat_message_create', arguments: { content: finalContent } }])]
  harness.chatCompletionWithTools.mockImplementation(async call => {
    if (call.chatWire) await persistTestChatWire(call)
    else expect(call.tools.map((tool: any) => tool.name)).toEqual(['chat_message_create'])
    return responses.shift()!
  })
  let delivered = false, release!: () => void
  const visibleDelivery = new Promise<void>(resolve => { release = resolve })
  harness.calendarReviewGenerate.mockImplementation(async call => {
    await visibleDelivery
    expect(delivered).toBe(true)
    expect(call.settledReads[0]).toMatchObject({ source: { domain: 'knowledge' },
      read_adapter_meta: { coverage: { negative_claims_allowed: false }, answerability: { reason_code: 'read_deadline_exceeded' } } })
    return { source: 'jev', confidence: 0.9, threshold: 0.7, sentence: 'Jev recommends checking read coverage.', coverage_facts: call.settledReads }
  })
  harness.executeTool.mockImplementation(async call => {
    if (call.toolName === 'workspace_read') return JSON.stringify({ broker_run_id: 'deadline-broker', result: { status: 'partial', records: [],
      read_adapter_meta: { coverage: { status: 'unknown', complete_for_request: false, negative_claims_allowed: false, has_more: false },
        answerability: { answerability: 'INSUFFICIENT', reason_code: 'read_deadline_exceeded' }, read_outcome: { status: 'deadline', retryable: true, timeout_ms: 15000 } } } })
    if (call.toolName === 'chat_message_create') { delivered = true; release() }
    return JSON.stringify({ status: 'success' })
  })
  const outcome = await executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
    chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID }), fakeDb())
  expect(outcome.status).not.toBe('failed')
  expect(delivered).toBe(true)
  expect(harness.calendarReviewGenerate).toHaveBeenCalledOnce()
  expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(MAX_ITERATIONS + 1)
  expect(harness.executeTool.mock.calls.filter(([call]) => call.toolName === 'chat_message_create')).toHaveLength(1)
  expect(harness.executeTool.mock.calls.at(-1)?.[0].payload.content).toBe(finalContent)
})

describe('4.15 canonical research handoff before closing', () => {
  const turnId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const messageId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
  const question = 'Recherchiere alles zum ASMÖ Vereinssoftware Projekt. Alle Mails, Anhänge, Wissen, etc.'
  it.each(['confirmed', 'bundle-confirmed', 'late-before-closing', 'late-before-reply', 'broker-denied', 'not-requested', 'unavailable', 'foreign-source'] as const)(
    'dispatches only the confirmed current authorized request (%s)', async variant => {
      fakeAdapter.sourceType = 'chat'; harness.sourceType = 'chat'; harness.workingNoteFreshChatContext = true
      harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
      harness.selectRows['agent_session_run as run'] = [{ chat_turn_id: turnId, source_entity_type: 'chat_thread', source_entity_id: CHORE_ID }]
      if (variant === 'bundle-confirmed') {
        harness.workingNoteUtilityWire = true
        const feedback = { kind: 'action', text: 'Ich starte die angefragte Recherche.', research_requested: true,
          comparison_requested: false, read_bundle: { purpose: 'document', targets: [{ kind: 'topic', name: 'ASMÖ Vereinssoftware' }] } }
        harness.utilityGenerate.mockResolvedValue({ final_text: JSON.stringify(feedback), final_message: { tool_calls: [] }, stop_reason: 'final' })
        harness.readBundleCommittedFeedback.mockResolvedValue(feedback)
        const semanticMessages = await import('../../../services/chat/chatSemanticMessages')
        vi.spyOn(semanticMessages, 'loadChatTurnUtilityRequest').mockResolvedValue({ content: question,
          created_at: new Date('2026-11-08T08:47:10.054Z'), has_context_references: false })
      }
      const { buildEvidenceResearchCapability } = await import('../../../toolbroker/capabilities/InternalCapabilityCards')
      const verdict: any = { schema: 'sara.chat-research-request.v1', authority: 'chat.utility',
        status: variant.startsWith('late-') ? 'pending' : 'checked',
        research_requested: variant.startsWith('late-') ? null : variant !== 'not-requested', comparison_requested: false,
        tenant_id: TENANT_ID, actor_id: AUTH_ID, thread_id: CHORE_ID, turn_id: turnId,
        source_message_id: variant === 'foreign-source' ? 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa' : messageId }
      const capability = { ...buildEvidenceResearchCapability(), available: variant !== 'unavailable',
        invocation: { tool: 'connected_system_read', capability_id: 'workspace.evidence-research', capability_version: '2.0.0' } }
      const load = fakeAdapter.loadContext.bind(fakeAdapter)
      vi.spyOn(fakeAdapter, 'loadContext').mockImplementation(async (input: any) => ({
        ...await load(input), chat_turn_id: turnId, chat_source_message_id: messageId,
        uconnector_connections_load_state: { status: 'loaded' },
        messages: [{ id: messageId, thread_id: CHORE_ID, role: 'user', content: question,
          ai_context_enabled: true, created_at: new Date('2026-11-08T08:47:10.054Z') }],
        user_language: { primary_language: 'de', ui_locale: 'de' },
        chat_research_request: verdict, tool_broker_manifest: { capabilities: [capability] },
        ...(variant === 'bundle-confirmed' && input.evaluateChatFeedback ? {
          chat_feedback_decision: Promise.resolve({ kind: 'full', read_bundle_required: true }) } : {}),
      }))
      harness.toolDefinitionSequence = [[
        { name: 'connected_system_read', description: 'Read through the canonical Broker.', inputSchema: { type: 'object' } },
        { name: 'workspace_read', description: 'Read workspace sources.', inputSchema: { type: 'object' } },
        { name: 'chat_message_create', description: 'Reply.', inputSchema: { type: 'object' } },
      ]]
      harness.chatCompletionWithTools.mockImplementation(async () => {
        const round = harness.chatCompletionWithTools.mock.calls.length
        if (variant === 'late-before-closing' && round <= 2) {
          if (round === 2) Object.assign(verdict, { status: 'checked', research_requested: true })
          return { content: '', toolCalls: [{ id: `foreground-${round}`, name: 'workspace_read',
            arguments: { domain: 'note', answer_contract: 'list', read_mode: 'search', question: `sources ${round}` } }] }
        }
        if (variant === 'late-before-reply') Object.assign(verdict, { status: 'checked', research_requested: true })
        return { content: '', toolCalls: [{ id: 'honest-final', name: 'chat_message_create', arguments: { content: 'Research was not started.' } }] }
      })
      harness.executeTool.mockImplementation(async (input: any) => {
        if (input.toolName !== 'connected_system_read') return JSON.stringify({ status: 'success' })
        expect(input).toMatchObject({ tenantId: TENANT_ID, userId: AUTH_ID, agentId: AGENT_ID,
          payload: { capability_id: 'workspace.evidence-research', capability_version: '2.0.0', question,
            entity: 'evidence', mode: 'research', coverage_goal: 'exhaustive', user_language: 'de' },
          runtime: { runId: RUN_ID, sessionId: SESSION_ID, sourceMessageId: messageId, chatThreadId: CHORE_ID } })
        if (variant === 'broker-denied') return JSON.stringify({ status: 'failed', error_code: 'EVIDENCE_RESEARCH_NOT_AUTHORIZED', message: 'Research admission denied.' })
        return JSON.stringify({ background_handoff: { schema: 'sara.toolbroker.background-handoff.v1', state: 'queued',
          broker_run_id: 'research-broker', workplanner_run_id: 'research-workplanner' } })
      })
      const result = await executeLoop(loopInput({ sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread',
        sourceEntityId: CHORE_ID, requestedByUserId: AUTH_ID, chatTurnId: turnId, chatSourceMessageId: messageId }), fakeDb())
      const starts = harness.executeTool.mock.calls.filter(([input]) => input.toolName === 'connected_system_read')
      if (variant === 'broker-denied') {
        expect(starts).toHaveLength(1)
        expect(result.status).toBe('completed')
        expect(harness.chatCompletionWithTools).toHaveBeenCalledOnce()
      } else if (variant === 'confirmed' || variant === 'bundle-confirmed' || variant.startsWith('late-')) {
        expect(result.status).toBe('yielded')
        expect(starts).toHaveLength(1)
        if (variant === 'bundle-confirmed') expect(harness.readBundleCommittedFeedback).toHaveBeenCalledOnce()
        expect(harness.executeTool.mock.calls.some(([input]) => input.toolName === 'chat_message_create')).toBe(false)
        expect(harness.chatCompletionWithTools).toHaveBeenCalledTimes(variant === 'late-before-closing' ? 2 : variant === 'late-before-reply' ? 1 : 0)
        expect(harness.terminalRunWrites.mock.calls.some(([input]) => input.stopReason === 'max_iterations')).toBe(false)
      } else {
        expect(starts).toHaveLength(0)
        expect(result.status).toBe('completed')
      }
    })
})


describe('S18 queued memory receipt visibility', () => {
  it('publishes the canonical receipt as chat progress after a queued memory write', async () => {
    fakeAdapter.sourceType = 'chat'
    harness.sourceType = 'chat'
    harness.workingNoteFreshChatContext = true
    harness.principal = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    const { testResolvedProfile } = await vi.importActual<typeof import('../../../ai-runtime/testHelpers')>('../../../ai-runtime/testHelpers')
    harness.resolvedRuntimeProfile = testResolvedProfile({
      id: PROFILE_ID, tenant_id: TENANT_ID, profile_key: 'canonical_agent.chat',
      provider: 'deepseek', model: 'deepseek-v4-flash', max_tokens: 4096,
      reasoning_enabled: false, thinking_enabled: false, tool_mode: 'auto',
    }, {
      provider: 'deepseek', model: 'deepseek-v4-flash', protocol: 'deepseek_chat_completions',
      supportsTools: true, preservesNativeToolTranscript: true,
    })
    const agentSession = await import('../../../db/repositories/agentSession')
    const prior = vi.spyOn(agentSession, 'listPriorCanonicalWriteStepsPage')
      .mockResolvedValue({ rows: [], next: null } as any)
    const progress = vi.spyOn(loopLifecycle, 'emitChatWorkingStateEvent').mockResolvedValue(undefined)
    const receipt = 'Gemerkt: Testaussage · Fakt · Quelle: Owner · Gespeichert am 19.12.2026, 23:00'
    harness.executeTool.mockImplementation(async (input: any) => input.toolName === 'knowledge_remember'
      ? JSON.stringify({ status: 'activated', activated: true, unitId: 'unit-s18',
          canonical_receipt: receipt, receipt_locale: 'de',
          entries: [{ action: 'stored', activated: true, unit_id: 'unit-s18' }] })
      : JSON.stringify({ status: 'success' }))
    harness.chatCompletionWithTools.mockResolvedValueOnce({
      content: '', toolCalls: [
        { id: 'final', name: 'chat_message_create', arguments: { content: 'Antwort.' } },
        { id: 'remember', name: 'knowledge_remember', arguments: { statement: 'Testaussage' } },
      ], usage: { prompt_tokens: 1, completion_tokens: 1 }, stopReason: 'tool_calls',
    })
    try {
      await executeLoop(loopInput({
        sourceType: 'chat', sessionType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: CHORE_ID,
        chatTurnId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        chatSourceMessageId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', requestedByUserId: AUTH_ID,
      }), fakeDb())
      expect(harness.executeTool.mock.calls.map(([input]) => input.toolName)).toEqual([
        'chat_message_create', 'knowledge_remember',
      ])
      const events = progress.mock.calls.map(([event]) => event)
      expect(events.some(event => event.toolName === 'knowledge_remember' &&
        event.phase === 'completed' && event.label === receipt && event.detail === receipt)).toBe(true)
    } finally {
      prior.mockRestore()
      progress.mockRestore()
    }
  })
})
