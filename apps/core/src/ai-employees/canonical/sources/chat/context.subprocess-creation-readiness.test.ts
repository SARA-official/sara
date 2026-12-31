import { createRecordingKysely } from '../../../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import * as userContextPackage from './ChatUserContextPackage'
import * as lifecycle from '../../runtime/loopLifecycle'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {setTimeout as realDelay} from 'node:timers/promises'
import { ChatTurnLifecycleService } from '../../../../services/chat/ChatTurnLifecycleService'
import type { getDatabase } from '../../../../config/database'
import { resolveAgentRuntimeSchemaReadiness } from '../../runtime/schemaReadiness'
import { getCanonicalAgentChatToolSurface } from '../../tools/surfaces/chat'
import * as sharedVoice from '../../sharedVoice'
import * as proactivePolicy from '../../../../services/ProactivePolicy'
import * as proactiveDelta from '../../../../services/ProactiveDelta'
import { KnowledgeAtomicReadGateway } from '../../../../services/read-adapters/KnowledgeAtomicReadGateway'
import { loadCanonicalPromptPreferences } from '../../promptContext'
import { withStepTimings } from '../../runtime/stepTimings'

const turnFeedback = vi.hoisted(() => vi.fn())
const turnDecision = vi.hoisted(() => vi.fn())
const committedFeedback = vi.hoisted(() => vi.fn())
const leanWriter = vi.hoisted(() => vi.fn())
vi.mock('../../../../services/chat/ChatPredecider', () => ({ tryGenerateLeanChatReply: leanWriter }))

const templateLeaf = vi.hoisted(() => ({catalogue: vi.fn(async () => [])}))
vi.mock('../../../../artifacts/templates/ArtifactTemplateService', () => ({
  getArtifactTemplateService: () => ({catalogue: templateLeaf.catalogue}),
}))

vi.mock('../../runtime/schemaReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/schemaReadiness')>()),
  resolveAgentRuntimeSchemaReadiness: vi.fn(),
}))
vi.mock('../../../../toolbroker/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../toolbroker/runtime')>()),
  getToolBrokerConnectorReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    schema_ready: false,
    ready: false,
  }),
  getToolBrokerHarnessReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    shadow_enabled: false,
    schema_ready: false,
    ready: false,
    probe_status: 'determined',
    probe_error: null,
  }),
  getToolBrokerBriefReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    worker_queue_enabled: false,
    broker_schema_ready: false,
    workplanner_schema_ready: false,
    schema_ready: false,
    ready: false,
    probe_status: 'determined',
    probe_error: null,
    unavailable_reason: null,
  }),
  getOpportunityResearchReadiness: vi.fn().mockResolvedValue({
    schema_ready: false,
    ready: false,
    probe_status: 'determined',
    probe_error: null,
    unavailable_reason: null,
  }),
  getCaseResearchReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    schema_ready: false,
    ready: false,
    probe_status: 'determined',
    probe_error: null,
    unavailable_reason: null,
  }),
  getMemoryFirewallReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    worker_enabled: false,
    schema_ready: false,
    ready: false,
    probe_status: 'determined',
    probe_error: null,
  }),
}))
vi.mock('../../../../services/atomic-units/AtomicUnitProductionRollout', () => ({
  createAtomicUnitProductionRollout: () => ({
    isExecutionAllowed: vi.fn().mockResolvedValue(false),
  }),
}))
vi.mock('../../../../services/MailIdentityService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../services/MailIdentityService')>()),
  loadMailSourceIdentities: vi.fn().mockResolvedValue([]),
}))
// Fixtures that exercise legacy/no-turn contexts still resolve the active owner source.
// Keep that external service inert; source-turn tests retain their explicit pin spy below.
vi.mock('../../../../services/PromptService', () => ({
  getPromptService: () => ({ getActiveSystemPrompt: vi.fn().mockResolvedValue(null) }),
}))
vi.mock('../../../../services/OwnIdentityService', () => ({
  ownIdentityService: { getWorkspaceIdentityBlock: vi.fn().mockResolvedValue(null) },
}))
vi.mock('../../tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tools')>()),
  loadCanonicalAgentAtomicContextReadGates: vi.fn().mockResolvedValue([]),
}))

vi.mock('../../promptContext', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../promptContext')>(),
  loadCanonicalPromptPreferences: vi.fn().mockResolvedValue({ user_language: { primary_language: 'en', ui_locale: 'en' }, settings_time_zone: null }),
}))

vi.mock('../../../../services/chat/ChatTurnLifecycleService', () => ({
  ChatTurnLifecycleService: vi.fn(function () { return { runTurnFeedback: turnFeedback, waitTurnFeedbackDecision: turnDecision, readCommittedTurnFeedback: committedFeedback, readCommittedTurnLeanCandidate: committedFeedback } }),
  readChatKnowledgeContinuation: vi.fn().mockResolvedValue(null),
}))

const tenantId = '10000000-0000-4000-8000-000000000001'
const threadId = '20000000-0000-4000-8000-000000000001'
const now = new Date('2026-09-19T12:00:00Z')
const thread = {
  id: threadId,
  tenant_id: tenantId,
  assigned_agent_id: null,
  title: 'Check subprocess creation readiness',
  context_type: null,
  context_id: null,
  hat_id: null,
  agent_loop_version: 'canonical',
  created_at: now,
  updated_at: now,
}

// The real context loader reads this fixture without touching a database.
function database(messages: any[] = [], steps: any[] = [], reserved?: any, wakes?: any[], realTranscript = false) {
  const raw = createRecordingKysely(index => {
    if (!raw.queries[index]?.sql.includes("checkpoint_legacy_source_key")) throw new Error("Unexpected raw SQL in disclosure fixture")
    return [] // This fixture has no saved transcript checkpoint.
  })
  return {
    getExecutor: () => raw.db.getExecutor(),
    connection() {
      const connection = this
      return {execute: (work: (db: typeof connection) => unknown) => work(connection)}
    },
    selectFrom(table: string) {
      let role: string | null = null
      let messageId: string | null = null
      const query: any = new Proxy(
        {},
        {
          get: (target, key) => {
            if (Object.prototype.hasOwnProperty.call(target, key)) return Reflect.get(target, key)
            if (key === 'compile' && (wakes || realTranscript)) return () => ({ fixtureTable: table, fixtureRole: role })
            if (key === 'executeTakeFirst')
              return async () => {
                if (table === 'user_settings' && wakes) return { user_id: 'owner', value: { session_id: 'session-1', agent_id: 'agent-b' } }
                if (table === 'agent_session_pending_event as cause' && wakes) return wakes.find(wake => wake.event_payload.message_id === messageId)
                if (table === 'chat_threads') return thread
                if (table === 'agent') return reserved ? { id: 'agent-a', name: 'SARA' } : undefined
                if (table === 'chat_turn') return reserved
                if (table === 'chat_messages' && reserved) return messages.find(message => message.id === reserved.user_message_id)
                if (table === 'agent_session as session' && (steps.length || wakes)) return { id: 'session-1' }
                return undefined
              }
            if (key === 'execute')
              return async () => {
                if (table === 'chat_messages') {
                  const rows = messages.filter((message) => !role || message.role === role)
                  return wakes ? structuredClone(rows) : rows
                }
                if (table === 'agent_session_step as step') return steps
                if (table === 'agent_session_pending_event as wake' && wakes) return wakes.slice(-3)
                if (table === 'agent_session_pending_event' && wakes) return wakes
                return []
              }
            if (key === 'where')
              return (column: string, operator: string, value: string) => {
                if (column === 'role' && operator === '=') role = value
                if (column === 'message.id' && operator === '=') messageId = value
                return query
              }
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
    async executeQuery(compiled?: { fixtureTable?: string; fixtureRole?: string }) {
      if (compiled?.fixtureTable === 'chat_messages') return { rows: structuredClone(messages.filter(message => !compiled.fixtureRole || message.role === compiled.fixtureRole)) }
      return { rows: [{ chore_create_ready: false }] }
    },
  } as unknown as ReturnType<typeof getDatabase>
}

beforeEach(() => {
  vi.clearAllMocks()
  committedFeedback.mockReset().mockResolvedValue({ kind: 'unavailable' })
  leanWriter.mockReset()
  vi.mocked(resolveAgentRuntimeSchemaReadiness).mockReset()
  turnFeedback.mockReset().mockResolvedValue({ kind: 'skip', research_requested: false, comparison_requested: false })
  // Older complete-only owners remain a supported fallback; the new case supplies an early decision.
  turnDecision.mockReset().mockImplementation((_turn, _options, completion) => completion.then((feedback: any) =>
    feedback.kind === 'action' || feedback.kind === 'skip' ? { kind: 'full' } : feedback))
  vi.mocked(ChatTurnLifecycleService).mockReset().mockImplementation(function () { return { runTurnFeedback: turnFeedback, waitTurnFeedbackDecision: turnDecision, readCommittedTurnFeedback: committedFeedback, readCommittedTurnLeanCandidate: committedFeedback } } as any)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

import { loadCanonicalAgentChatContext, withCanonicalAgentChatPromptTurn } from './context'
import { chatMessageReplayFingerprint } from '../../runtime/loopToolSupport'

describe('chat understanding does not revoke the run tool context', () => {
  const understanding = {
    id: 'understanding-1',
    role: 'assistant',
    semantic_type: 'understanding',
    content: 'I understand the request.',
    ai_context_enabled: false,
    agent_session_run_id: 'run-1',
    created_at: now,
  }
  const step = {
    id: 'step-1',
    run_id: 'run-1',
    tool_call_id: 'call-1',
    tool_key: 'workspace_read',
    input_json: {},
    normalized_input_json: {},
    result_status: 'success',
    result_json: { tool_result: 'retained run evidence' },
    created_at: now,
  }

  it.each([
    { name: 'understanding alone', messages: [understanding], retain: true },
    {
      name: 'enabled final',
      messages: [
        understanding,
        {
          ...understanding,
          id: 'final-1',
          content: 'Final answer.',
          semantic_type: 'plain',
          ai_context_enabled: true,
        },
      ],
      retain: true,
    },
    {
      name: 'disabled final',
      messages: [
        understanding,
        { ...understanding, id: 'final-1', content: 'Final answer.', semantic_type: 'plain' },
      ],
      retain: false,
    },
    {
      name: 'disabled final before understanding',
      messages: [
        { ...understanding, id: 'final-1', content: 'Final answer.', semantic_type: 'plain' },
        understanding,
      ],
      retain: false,
    },
    {
      name: 'legacy disabled final',
      messages: [
        understanding,
        { ...understanding, id: 'final-1', content: 'Final answer.', semantic_type: null },
      ],
      retain: false,
    },
  ])('preserves context ownership for $name', async ({ messages, retain }) => {
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({
      activationEnabled: false,
      schemaReady: false,
      ready: false,
      reason: 'activation_disabled',
      missingRequirements: [],
    })
    const context = await loadCanonicalAgentChatContext(
      { tenantId, chatThreadId: threadId },
      database(messages, [step])
    )
    const transcript = JSON.stringify(context.transcript_messages)
    expect(transcript.includes('retained run evidence')).toBe(retain)
    expect(transcript).not.toContain('I understand the request.')
  })
})

describe('chat subprocessCreationReady derivation', () => {
  it.each([
    {
      name: 'durable schema ready and activated',
      ready: true,
      activationEnabled: true,
      schemaReady: true,
      reason: 'ready' as const,
    },
    {
      name: 'activation disabled',
      ready: false,
      activationEnabled: false,
      schemaReady: false,
      reason: 'activation_disabled' as const,
    },
    {
      name: 'schema inspection failed',
      ready: false,
      activationEnabled: true,
      schemaReady: false,
      reason: 'schema_inspection_failed' as const,
    },
  ])(
    'uses the runtime durability census verdict: $name',
    async ({ ready, activationEnabled, schemaReady, reason }) => {
      vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({
        activationEnabled,
        schemaReady,
        ready,
        reason,
        missingRequirements: [],
      })

      const db = database()
      const context = await loadCanonicalAgentChatContext({ tenantId, chatThreadId: threadId }, db)

      expect(context.chat_capabilities.subprocessCreationReady).toBe(ready)

      const surface = getCanonicalAgentChatToolSurface(context.chat_capabilities, tenantId)
      expect(surface.tools.some((tool) => tool.name === 'helper_run_start')).toBe(ready)
      expect(
        surface.gatedTools.some(
          (gated) =>
            gated.tool === 'helper_run_start' && gated.reason === 'subprocess_creation_unavailable'
        )
      ).toBe(!ready)
      expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledWith({ db })
    }
  )
})


describe('worker feedback overlaps full canonical Chat context assembly', () => {
  const reserved = { id: 'turn-a', tenant_id: tenantId, thread_id: threadId,
    user_message_id: 'fresh-a', requested_by_user_id: 'user-a', agent_id: 'agent-a',
    agent_session_id: 'session-a', created_at: now }
  const input = { tenantId, chatThreadId: threadId, agentId: 'agent-a', requestedByUserId: 'user-a',
    chatTurnId: 'turn-a', chatSourceMessageId: 'fresh-a', agentSessionId: 'session-a', evaluateChatFeedback: true }

  it('uses complete memory readers on a package miss without starting another cold graph', async () => {
    const owner = ownPrompt(), admitted = deferred<void>()
    const progress = deferred<void>()
    const publish = vi.spyOn(lifecycle, 'emitChatWorkingStateEvent').mockReturnValue(progress.promise)
    const matches = vi.spyOn(userContextPackage, 'chatUserContextPackageActorMatches').mockReturnValue(true)
    const accessor = vi.spyOn(userContextPackage, 'loadChatUserContextPackage').mockImplementation((_db, actor: any) =>
      actor.loadIfMissing === false ? Promise.resolve(undefined) : Promise.reject(new Error('Cold graph must not run')))
    const preferences = vi.spyOn(KnowledgePreferenceService.prototype, 'readCurrent').mockResolvedValue({
      preferences: [{ unit_id: 'pref-a', label_key: 'user.communication_preference', sentence: 'Put the result first, exactly.',
        observed_at: now.toISOString(), valid_until: null, lineage: {} }], weekly_priorities: [], complete: true, omitted_count: 0, limitations: [] } as any)
    const notes = vi.spyOn(KnowledgeWorkingNoteService.prototype, 'readCurrent').mockResolvedValue({
      notes: [{ unit_id: 'note-a', sentence: 'Preserve all references.', reason: 'accuracy', lineage: {} }],
      complete: false, omitted_count: 1, limitations: ['SOURCE_COVERAGE_UNKNOWN'] } as any)
    const locale = vi.spyOn(searchService, 'resolveSearchLocale').mockResolvedValue({ country: 'AT', language: 'de' } as any)
    turnFeedback.mockImplementation(async () => { admitted.resolve(); return skip })
    turnDecision.mockResolvedValue({ kind: 'full' })
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: true, schemaReady: true,
      activationEnabled: true, missingRequirements: [], reason: 'ready' })
    try {
      const db = database([fresh], [], reserved)
      const pending = loadCanonicalAgentChatContext(input, db)
      await admitted.promise
      expect(accessor).toHaveBeenCalledWith(db, { tenantId, userId: input.requestedByUserId, loadIfMissing: false })
      const context = await pending
      expect(accessor.mock.calls.every(([, actor]) => actor.loadIfMissing === false)).toBe(true)
      expect(preferences).toHaveBeenCalledOnce()
      expect(notes).toHaveBeenCalledOnce()
      expect(publish).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'chat_context_memory',
        chatTurnId: input.chatTurnId, sourceMessageId: input.chatSourceMessageId }))
      const memory = context.transcript_messages!.find(message => message.content?.includes('current_memory_context'))!
      expect(memory.content).toContain('Put the result first, exactly.')
      expect(memory.content).toContain('Preserve all references.')
      expect(memory.content).toContain('SOURCE_COVERAGE_UNKNOWN')
      expect(memory.content).toContain(`"source_message_id":"${input.chatSourceMessageId}"`)
      expect(memory.content).toContain(`"turn_id":"${input.chatTurnId}"`)
      await context.chat_load_discovery!()
      expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledWith({ db })
      expect(loadCanonicalPromptPreferences).toHaveBeenCalled()
    } finally { progress.resolve(); publish.mockRestore(); owner.mockRestore(); matches.mockRestore(); accessor.mockRestore(); preferences.mockRestore(); notes.mockRestore(); locale.mockRestore() }
  })

  it('retains the complete transcript and starts the admitted small feedback without creating business work', async () => {
    const owner = ownPrompt()
    try {
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: true, schemaReady: true, activationEnabled: true, missingRequirements: [], reason: 'ready' })
    const completeBody = 'Prior complete document. '.repeat(1500)
    const timings: Record<string, number> = {}
    const context = await withStepTimings(timings, () => loadCanonicalAgentChatContext(input, database([{ id: 'historic', role: 'assistant', content: completeBody,
      semantic_type: 'plain', ai_context_enabled: true, created_at: now }], [], reserved)))
    for (const key of ['turn.context.scope', 'turn.context.session', 'turn.context.transcript_inventory', 'turn.context.transcript_messages',
      'turn.context.memory', 'turn.context.research_status', 'turn.context.prompt_leaves',
      'context.memory.preferences', 'context.memory.working_notes', 'context.memory.search_locale',
      'context.prompt_leaves.uploads', 'context.prompt_leaves.files', 'context.prompt_leaves.templates']) {
      expect(timings[key], key).toEqual(expect.any(Number))
      expect(timings[key], key).toBeGreaterThanOrEqual(0)
    }
    expect(context.chat_social_reply).toBeUndefined()
    expect(context.chat_feedback_input).toMatchObject({ turnId: 'turn-a', userMessageId: 'fresh-a', userId: 'user-a', allowSocialReply: true })
    expect(context.uconnector_connections_load_state).toEqual({ status: 'not_loaded', reason: 'pending_chat_feedback' })
    const discovery = await context.chat_load_discovery!()
    expect(timings['turn.context.discovery']).toEqual(expect.any(Number))
    expect(discovery.chat_capabilities?.subprocessCreationReady).toBe(true)
    expect(JSON.stringify(context.transcript_messages)).toContain(completeBody)
    expect(turnFeedback).toHaveBeenCalledOnce()
    expect(await context.chat_feedback_result).toMatchObject({ kind: 'skip' })
    expect(ChatTurnLifecycleService).toHaveBeenCalledOnce()
    } finally { owner.mockRestore() }
  })

  it.each([false, true])('does not grant a feedback input to a different reserved actor (early finalization %s)', async allowLeanFinalizationOnly => {
    const owner = ownPrompt()
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: true, schemaReady: true,
      activationEnabled: true, missingRequirements: [], reason: 'ready' })
    try {
      const context = await loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly }, database([], [], { ...reserved, requested_by_user_id: 'other-user' }))
      expect(context.chat_feedback_input).toBeUndefined()
      expect(context.chat_context_load_state).toBeUndefined()
      expect(turnFeedback).not.toHaveBeenCalled()
      expect(ChatTurnLifecycleService).not.toHaveBeenCalled()
    } finally { owner.mockRestore() }
  })

  it('starts discovery during full context assembly without making feedback wait, and reuses its promise', async () => {
    const owner = ownPrompt()
    try {
    const readiness = deferred<Awaited<ReturnType<typeof resolveAgentRuntimeSchemaReadiness>>>()
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockReturnValueOnce(readiness.promise)
    const context = await loadCanonicalAgentChatContext(input, database([], [], reserved))
    expect(context.chat_feedback_input).toBeDefined()
    expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledOnce()
    expect(ChatTurnLifecycleService).toHaveBeenCalledOnce()
    expect(turnFeedback).toHaveBeenCalledOnce()
    const running = context.chat_load_discovery!()
    expect(context.chat_load_discovery!()).toBe(running)
    readiness.resolve({ ready: true, schemaReady: true, activationEnabled: true, missingRequirements: [], reason: 'ready' })
    expect((await running).chat_capabilities?.subprocessCreationReady).toBe(true)
    expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledOnce()
    } finally { owner.mockRestore() }
  })

  it('keeps the social input usable when unrelated capability discovery would fail, while ordinary work still fails closed', async () => {
    const owner = ownPrompt()
    try {
    const failure = new Error('capability source unavailable')
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockRejectedValueOnce(failure)
    const context = await loadCanonicalAgentChatContext(input, database([], [], reserved))
    expect(context.chat_feedback_input).toBeDefined()
    expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledOnce()
    expect(ChatTurnLifecycleService).toHaveBeenCalledOnce()
    await expect(context.chat_load_discovery!()).rejects.toBe(failure)
    } finally { owner.mockRestore() }
  })

  it('does not regenerate feedback on a context refresh', async () => {
    const owner = ownPrompt()
    try {
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: false, schemaReady: false, activationEnabled: false, missingRequirements: [], reason: 'activation_disabled' })
    const context = await loadCanonicalAgentChatContext({ ...input, evaluateChatFeedback: false }, database([], [], reserved))
    expect(context.chat_feedback_input).toBeUndefined()
    expect(turnFeedback).not.toHaveBeenCalled()
    } finally { owner.mockRestore() }
  })
  function ownPrompt() {
    return vi.spyOn(sharedVoice, 'loadOrPinSourceTurnOwnerPrompt').mockResolvedValue('Pinned voice.')
  }
  const fresh = { id: input.chatSourceMessageId, role: 'user', content: 'Current question.',
    semantic_type: 'plain', ai_context_enabled: true, created_at: now }
  const skip = { kind: 'skip' as const, research_requested: false, comparison_requested: false }
  function scoped(work: () => Promise<any>) {
    return withCanonicalAgentChatPromptTurn({ ...input, versionId: 'canonical', sourceType: 'chat',
      sourceEntityId: threadId } as any, work)
  }

  it('releases complete MAIN context and discovery on Jev while understanding is still pending', async () => {
    const owner = ownPrompt(), response = deferred<any>()
    const historicalBody = 'The complete authorized earlier conversation.'
    let feedbackComplete = false
    void response.promise.then(() => { feedbackComplete = true })
    turnFeedback.mockReturnValue(response.promise)
    turnDecision.mockResolvedValue({ kind: 'full' })
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: true, schemaReady: true,
      activationEnabled: true, missingRequirements: [], reason: 'ready' })
    try {
      const bootstrap = await loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly: true },
        database([{ ...fresh, id: 'historic', role: 'assistant', content: historicalBody }, fresh], [], reserved))
      expect(bootstrap.chat_context_load_state?.reason).toBe('pending_route_decision')
      await expect(bootstrap.chat_lean_reply!({ runId: 'route-run', onAnswerReady: vi.fn() })).resolves.toEqual({ kind: 'needs_data' })
      expect(leanWriter).not.toHaveBeenCalled()
      const context = await bootstrap.chat_load_full_context!()
      expect(context.chat_context_load_state).toBeUndefined()
      expect(context.chat_lean_reply).toBeUndefined()
      expect(JSON.stringify(context.transcript_messages)).toContain(historicalBody)
      expect(JSON.stringify(context.transcript_messages)).toContain(fresh.content)
      await expect(context.chat_feedback_decision).resolves.toEqual({ kind: 'full' })
      expect((await context.chat_load_discovery!()).chat_capabilities?.subprocessCreationReady).toBe(true)
      expect(feedbackComplete).toBe(false)
      expect(turnFeedback).toHaveBeenCalledOnce()
      expect(turnDecision).toHaveBeenCalledOnce()
      expect(turnDecision.mock.calls[0][2]).toBe(context.chat_feedback_result)
      expect(ChatTurnLifecycleService).toHaveBeenCalledOnce()
    } finally { response.resolve(skip); owner.mockRestore() }
  })

  it.each(['lean', 'lean_ready'] as const)('finalizes a %s receipt without awaiting the speculative full context', async kind => {
    const owner = ownPrompt(), response = deferred<any>(), started = deferred<void>()
    turnFeedback.mockImplementation(async () => { started.resolve(); return response.promise })
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: true, schemaReady: true, activationEnabled: true, missingRequirements: [], reason: 'ready' })
    const reads: string[] = []
    const base = database([fresh], [], reserved)
    const db = { ...base, selectFrom(table: string) {
      reads.push(table)
      const query: any = base.selectFrom(table)
      return query
    } } as any
    const timings: Record<string, number> = {}
    let returned = false
    const pending = withStepTimings(timings, () => loadCanonicalAgentChatContext({ ...input,
      allowLeanFinalizationOnly: true }, db)).then(context => { returned = true; return context })
    try {
      await started.promise
      await realDelay(0)
      expect(returned).toBe(true)
      expect(timings['turn.context.full_context_load_started']).toBe(1)
      const receipt = kind === 'lean_ready' ? { kind: 'lean_ready', conversation_hash: '1'.repeat(64),
        research_requested: false, comparison_requested: false } : { kind: 'lean', text: 'Exact MAIN-authored reply.', traceId: 'lean-trace',
        model: 'writer-model', provider: 'writer-provider', usage: { input_tokens: 123, output_tokens: 45 },
        research_requested: false, comparison_requested: false }
      committedFeedback.mockResolvedValue(receipt)
      const context = await pending
      expect(context.chat_social_reply).toBeUndefined()
      expect(context.chat_lean_reply).toBeTypeOf('function')
      expect(context.chat_load_full_context).toBeTypeOf('function')
      expect(context.chat_context_load_state).toEqual({ status: 'finalization_only', reason: 'pending_route_decision',
        not_loaded: ['history', 'memory', 'discovery', 'prompt_leaves'],
        speculative_full_context: 'retained_for_handback' })
      const delivered = vi.fn()
      const routed = context.chat_lean_reply!({ runId: 'lean-run', onAnswerReady: delivered })
      await realDelay(0)
      expect(leanWriter).not.toHaveBeenCalled()
      expect(delivered).not.toHaveBeenCalled()
      response.resolve(receipt)
      const result = await routed
      if (kind === 'lean') {
        expect(result).toMatchObject({ kind: 'answer', text: 'Exact MAIN-authored reply.', source: 'chat.primary' })
        expect(delivered).toHaveBeenCalledOnce()
        expect(committedFeedback).toHaveBeenCalledOnce()
      } else {
        expect(delivered).not.toHaveBeenCalled()
        expect(leanWriter).toHaveBeenCalledOnce()
      }
      expect(context.owner_system_prompt_prefix).toBe('Pinned voice.')
      expect(context.chat_feedback_input).toBeUndefined()
      expect(context.chat_feedback_result).toBeUndefined()
      expect(context.chat_load_discovery).toBeUndefined()
      // Speculative reads may run; none of their results are published into the Lean bootstrap.
      expect(context.messages).toEqual([])
      expect(context.transcript_messages).toEqual([])
      expect(timings['turn.context.full_context_load_started']).toBe(1)
      expect(turnFeedback).toHaveBeenCalledOnce()
    } finally {
      response.resolve(skip)
      await realDelay(0)
      owner.mockRestore()
    }
  })

  it.each(['matching', 'changed', 'unavailable', 'error'] as const)(
    'revalidates Lean egress through the active-only receipt reader without another claim: %s', async outcome => {
      const owner = ownPrompt()
      const candidate = { kind: 'lean_ready', conversation_hash: '1'.repeat(64),
        research_requested: false, comparison_requested: false }
      turnFeedback.mockResolvedValue(candidate)
      committedFeedback.mockResolvedValue(outcome === 'matching' ? candidate : outcome === 'changed'
        ? { ...candidate, conversation_hash: '2'.repeat(64) } : { kind: 'unavailable' })
      if (outcome === 'error') committedFeedback.mockRejectedValue(new Error('receipt source denied'))
      leanWriter.mockImplementation(async (_db, writer) => {
        await writer.beforeDispatch()
        return { kind: 'needs_data' }
      })
      try {
        const context = await loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly: true },
          database([fresh], [], reserved))
        const result = context.chat_lean_reply!({ runId: 'lean-run', onAnswerReady: vi.fn() })
        await expect(result).resolves.toEqual({ kind: 'needs_data' })
        const full = await context.chat_load_full_context!()
        expect(full.chat_lean_reply).toBeUndefined()
        expect(JSON.stringify(full.transcript_messages)).toContain(fresh.content)
        expect(committedFeedback).toHaveBeenCalledOnce()
        expect(committedFeedback).toHaveBeenCalledWith(expect.objectContaining({
          id: input.chatTurnId, tenant_id: tenantId, thread_id: threadId,
          user_message_id: input.chatSourceMessageId, requested_by_user_id: input.requestedByUserId,
        }), 'Pinned voice.')
        expect(turnFeedback).toHaveBeenCalledOnce()
      } finally { owner.mockRestore() }
    })

  it('hands back a mismatched historical Lean answer before delivery', async () => {
    const owner = ownPrompt(), delivered = vi.fn()
    turnFeedback.mockResolvedValue({ kind: 'lean', text: 'Old answer', traceId: 'old', model: 'model', provider: 'provider' })
    committedFeedback.mockResolvedValue({ kind: 'unavailable' })
    try {
      const context = await loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly: true },
        database([fresh], [], reserved))
      await expect(context.chat_lean_reply!({ runId: 'lean-run', onAnswerReady: delivered })).resolves.toEqual({ kind: 'needs_data' })
      expect(delivered).not.toHaveBeenCalled()
      expect(leanWriter).not.toHaveBeenCalled()
      expect((await context.chat_load_full_context!()).chat_lean_reply).toBeUndefined()
    } finally { owner.mockRestore() }
  })

  it('never hands back a failure after starting the canonical answer commit', async () => {
    const owner = ownPrompt()
    const candidate = { kind: 'lean_ready', conversation_hash: '1'.repeat(64), research_requested: false, comparison_requested: false }
    turnFeedback.mockResolvedValue(candidate)
    leanWriter.mockImplementation(async (_db, writer) => {
      await writer.onAnswerReady({ kind: 'answer', text: 'Hallo', traceId: 'writer', model: 'model', provider: 'provider', source: 'chat.primary' })
      throw new Error('CHAT_LEAN_SOURCE_CHANGED')
    })
    const delivered = vi.fn(async () => {})
    try {
      const context = await loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly: true },
        database([fresh], [], reserved))
      await expect(context.chat_lean_reply!({ runId: 'lean-run', onAnswerReady: delivered })).rejects.toThrow('CHAT_LEAN_SOURCE_CHANGED')
      expect(delivered).toHaveBeenCalledOnce()
    } finally { owner.mockRestore() }
  })

  it('starts full context once on explicit Lean handback without repeating the semantic call', async () => {
    const owner = ownPrompt()
    turnFeedback.mockResolvedValue({ kind: 'lean_ready', conversation_hash: '1'.repeat(64),
      research_requested: false, comparison_requested: false })
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: true, schemaReady: true,
      activationEnabled: true, missingRequirements: [], reason: 'ready' })
    try {
      const context = await loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly: true },
        database([fresh], [], reserved))
      expect(context.chat_lean_reply).toBeTypeOf('function')
      expect(resolveAgentRuntimeSchemaReadiness).not.toHaveBeenCalled()
      const [full, sameFull] = await Promise.all([context.chat_load_full_context!(), context.chat_load_full_context!()])
      expect(sameFull).toBe(full)
      expect(full.chat_load_discovery).toBeTypeOf('function')
      expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledOnce()
      const discovery = full.chat_load_discovery!()
      expect(full.chat_load_discovery!()).toBe(discovery)
      expect((await discovery).chat_capabilities?.subprocessCreationReady).toBe(true)
      expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledOnce()
      expect(turnFeedback).toHaveBeenCalledOnce()
      expect(JSON.stringify(full.transcript_messages)).toContain(fresh.content)
    } finally { owner.mockRestore() }
  })

  it.each(['action', 'unavailable'] as const)('starts full context after a %s receipt before handback and reuses it', async kind => {
    const owner = ownPrompt(), response = deferred<any>(), started = deferred<void>()
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({ ready: true, schemaReady: true,
      activationEnabled: true, missingRequirements: [], reason: 'ready' })
    const history = deferred<any>(), historyStarted = deferred<void>()
    let historyCalls = 0, returned = false
    turnFeedback.mockImplementation(async () => { started.resolve(); return response.promise })
    const base = database([fresh], [], reserved)
    const db = { ...base, selectFrom(table: string) {
      const query: any = base.selectFrom(table)
      if (table === 'chat_messages') query.executeTakeFirst = async () => {
        historyCalls += 1; historyStarted.resolve(); return history.promise
      }
      return query
    } } as any
    const pending = loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly: true }, db)
      .then(context => { returned = true; return context })
    try {
      await started.promise
      expect(resolveAgentRuntimeSchemaReadiness).not.toHaveBeenCalled()
      expect(historyCalls).toBe(0)
      response.resolve(kind === 'action'
        ? { kind, text: 'Checking the source.', research_requested: false, comparison_requested: false }
        : { kind })
      await historyStarted.promise
      expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledOnce()
      await realDelay(0)
      expect(returned).toBe(true)
      const bootstrap = await pending
      await expect(bootstrap.chat_lean_reply!({ runId: 'route-run', onAnswerReady: vi.fn() })).resolves.toEqual({ kind: 'needs_data' })
      expect(leanWriter).not.toHaveBeenCalled()
      let fullReturned = false
      const full = bootstrap.chat_load_full_context!().then(value => { fullReturned = true; return value })
      await realDelay(0)
      expect(fullReturned).toBe(false)
      history.resolve(fresh)
      const context = await full
      expect(context.chat_context_load_state).toBeUndefined()
      expect(await context.chat_feedback_result).toMatchObject({ kind })
      expect(historyCalls).toBe(1)
      expect(turnFeedback).toHaveBeenCalledOnce()
      expect((await context.chat_load_discovery!()).chat_capabilities?.subprocessCreationReady).toBe(true)
      expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledOnce()
    } finally { history.resolve(fresh); response.resolve(skip); owner.mockRestore() }
  })

  it.each(['action', 'unavailable'] as const)('keeps complete MAIN context for a %s receipt without another semantic call', async kind => {
    const owner = ownPrompt()
    const body = 'Complete authorized historical document. '.repeat(1500)
    turnFeedback.mockResolvedValue(kind === 'action'
      ? { kind, text: 'Checking the source.', research_requested: false, comparison_requested: false }
      : { kind })
    try {
      const bootstrap = await loadCanonicalAgentChatContext({ ...input, allowLeanFinalizationOnly: true },
        database([{ ...fresh, id: 'historic', role: 'assistant', content: body }, fresh], [], reserved))
      await expect(bootstrap.chat_lean_reply!({ runId: 'route-run', onAnswerReady: vi.fn() })).resolves.toEqual({ kind: 'needs_data' })
      const context = await bootstrap.chat_load_full_context!()
      expect(context.chat_context_load_state).toBeUndefined()
      expect(context.chat_social_reply).toBeUndefined()
      expect(JSON.stringify(context.transcript_messages)).toContain(body)
      expect(context.chat_load_discovery).toEqual(expect.any(Function))
      expect(await context.chat_feedback_result).toMatchObject({ kind })
      expect(turnFeedback).toHaveBeenCalledOnce()
    } finally { owner.mockRestore() }
  })

  it('joins the shared turn receipt before transcript assembly completes, once per turn scope', async () => {
    const owner = ownPrompt(), history = deferred<any>(), historyStarted = deferred<void>()
    const receiptStarted = deferred<void>(), discoveryStarted = deferred<void>(), response = deferred<any>()
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockImplementationOnce(async () => {
      discoveryStarted.resolve()
      return { ready: true, schemaReady: true, activationEnabled: true, missingRequirements: [], reason: 'ready' }
    })
    // Jev has admitted the full path; the Utility completion itself remains unresolved.
    turnDecision.mockResolvedValue({ kind: 'full' })
    turnFeedback.mockImplementation(async (turn, options) => {
      expect(turn).toMatchObject({ id: input.chatTurnId, tenant_id: tenantId,
        thread_id: threadId, user_message_id: input.chatSourceMessageId, requested_by_user_id: input.requestedByUserId })
      expect(options.ownerSystemPromptPrefix).toBe('Pinned voice.')
      receiptStarted.resolve(); return response.promise
    })
    const base = database([fresh], [], reserved)
    const db = { ...base, selectFrom(table: any) {
      const q: any = base.selectFrom(table)
      if (table === 'chat_messages') q.executeTakeFirst = async () => { historyStarted.resolve(); return history.promise }
      return q
    } } as any
    try {
      await scoped(async () => {
        let returned = false
        const pending = loadCanonicalAgentChatContext(input, db).then(value => { returned = true; return value })
        await Promise.all([historyStarted.promise, receiptStarted.promise, discoveryStarted.promise])
        expect(returned).toBe(false)
        response.resolve({ kind: 'action', text: 'Ich lese deine Mail.', research_requested: false, comparison_requested: false })
        expect(returned).toBe(false)
        history.resolve(fresh)
        const context = await pending
        expect(await context.chat_feedback_result).toMatchObject({ kind: 'action' })
        const refresh = await loadCanonicalAgentChatContext(input, db)
        expect(refresh.chat_feedback_result).toBe(context.chat_feedback_result)
        expect(turnFeedback).toHaveBeenCalledOnce()
      })
    } finally { history.resolve(fresh); response.resolve(skip); owner.mockRestore() }
  })

  it('drains an owned early provider before propagating a direct context load failure', async () => {
    const owner = ownPrompt(), response = deferred<any>(), started = deferred<void>(), failed = deferred<void>()
    const failure = new Error('transcript unavailable')
    turnFeedback.mockImplementation(async () => { started.resolve(); return response.promise })
    const base = database([fresh], [], reserved)
    const db = { ...base, selectFrom(table: any) {
      const q: any = base.selectFrom(table)
      if (table === 'chat_messages') q.executeTakeFirst = async () => { failed.resolve(); throw failure }
      return q
    } } as any
    let returned = false
    const pending = loadCanonicalAgentChatContext(input, db).then(value => { returned = true; return { value } },
      error => { returned = true; return { error } })
    try {
      await Promise.all([started.promise, failed.promise])
      await realDelay(0)
      expect(returned).toBe(false)
      response.resolve(skip)
      expect(await pending).toEqual({ error: failure })
    } finally { response.resolve(skip); owner.mockRestore() }
  })

  it.each([false, true])('drains its early task when the surrounding turn scope exits (failure=%s)', async fail => {
    const owner = ownPrompt(), response = deferred<any>(), contextReady = deferred<void>()
    turnFeedback.mockImplementation(async () => response.promise)
    const failure = new Error('turn stopped')
    let returned = false
    const pending = scoped(async () => {
      const context = await loadCanonicalAgentChatContext(input, database([fresh], [], reserved))
      contextReady.resolve()
      if (fail) throw failure
      return context
    }).then(value => { returned = true; return { value } }, error => { returned = true; return { error } })
    try {
      await contextReady.promise
      await realDelay(0)
      expect(returned).toBe(false)
      response.resolve(skip)
      const result = await pending
      if (fail) expect(result).toEqual({ error: failure })
      else expect(result).toEqual({ value: expect.objectContaining({ chat_feedback_result: expect.any(Promise) }) })
    } finally { response.resolve(skip); owner.mockRestore() }
  })

  it('fails closed when the canonical turn owner rejects the fresh source', async () => {
    const owner = ownPrompt()
    turnFeedback.mockRejectedValue(new Error('CHAT_UTILITY_SOURCE_NO_LONGER_AUTHORIZED'))
    try {
      const context = await loadCanonicalAgentChatContext(input, database([fresh], [], reserved))
      expect(await context.chat_feedback_result).toEqual({ kind: 'unavailable' })
      expect(turnFeedback).toHaveBeenCalledOnce()
    } finally { owner.mockRestore() }
  })

  it('preserves a completed semantic verdict received from the canonical turn owner', async () => {
    const owner = ownPrompt()
    const action = { kind: 'action' as const, text: 'Ich lese deine Mail.', research_requested: true, comparison_requested: false }
    turnFeedback.mockResolvedValue(action)
    try {
      const context = await loadCanonicalAgentChatContext(input, database([fresh], [], reserved))
      expect(await context.chat_feedback_result).toEqual(action)
    } finally { owner.mockRestore() }
  })

})


describe('Chat context independent startup reads', () => {
  it('starts the explicit agent before the thread returns, retaining thread failure precedence', async () => {
    const threadRead = deferred<any>(), agentRead = deferred<any>(), agentStarted = deferred<void>()
    const threadFailure = new Error('thread denied'), agentFailure = new Error('agent denied')
    const base = database()
    const filters: unknown[][] = []
    const db = { ...base, selectFrom(table: string) {
      if (table !== 'chat_threads' && table !== 'agent') return base.selectFrom(table as any)
      const query: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'executeTakeFirst') return () => {
          if (table === 'agent') { agentStarted.resolve(); return agentRead.promise }
          return threadRead.promise
        }
        if (key === 'where') return (...args: unknown[]) => { filters.push(args); return query }
        return () => query
      } })
      return query
    } } as any
    let returned = false
    const timings: Record<string, number> = {}
    const result = withStepTimings(timings, () => loadCanonicalAgentChatContext({ tenantId, chatThreadId: threadId, agentId: 'agent-a' }, db))
      .then(value => { returned = true; return { value } }, error => { returned = true; return { error } })
    await agentStarted.promise
    threadRead.reject(threadFailure)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(returned).toBe(false)
    agentRead.reject(agentFailure)
    expect(await result).toEqual({ error: threadFailure })
    expect(timings['turn.context.scope']).toBeGreaterThanOrEqual(0)
    expect(timings['context.scope.thread']).toBeGreaterThanOrEqual(0)
    expect(timings['context.scope.agent']).toBeGreaterThanOrEqual(0)
    expect(timings['turn.context.session']).toBeUndefined()
    expect(filters.filter(args => args[0] === 'tenant_id')).toEqual([
      ['tenant_id', '=', tenantId], ['tenant_id', '=', tenantId],
    ])
  })

  it('overlaps owner prompt, current user and explicit session while keeping source failure authoritative', async () => {
    const ownerRead = deferred<any>(), userRead = deferred<any>(), sessionRead = deferred<any>()
    const sessionStarted = deferred<void>()
    const ownerFailure = new Error('SOURCE_TURN_OWNER_PROMPT_SCOPE_DENIED')
    const owner = vi.spyOn(sharedVoice, 'loadOrPinSourceTurnOwnerPrompt').mockReturnValueOnce(ownerRead.promise)
    vi.mocked(loadCanonicalPromptPreferences).mockReturnValueOnce(userRead.promise)
    const base = database()
    const db = { ...base, selectFrom(table: string) {
      if (table !== 'agent_session as session') return base.selectFrom(table as any)
      const query: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'executeTakeFirst') return () => { sessionStarted.resolve(); return sessionRead.promise }
        return () => query
      } })
      return query
    } } as any
    let returned = false
    try {
      const timings: Record<string, number> = {}
      const result = withStepTimings(timings, () => loadCanonicalAgentChatContext({ tenantId, chatThreadId: threadId,
        chatTurnId: 'turn-a', chatSourceMessageId: 'message-a', requestedByUserId: 'user-a',
        agentSessionId: 'session-a' }, db))
        .then(value => { returned = true; return { value } }, error => { returned = true; return { error } })
      await Promise.race([sessionStarted.promise, result.then(outcome => {
        throw new Error(`Context exited before session lookup: ${'error' in outcome ? String(outcome.error) : 'unexpected success'}`)
      })])
      expect(owner).toHaveBeenCalledWith(db, expect.objectContaining({ tenantId, threadId,
        turnId: 'turn-a', actorUserId: 'user-a', sessionId: 'session-a', sourceMessageId: 'message-a' }), undefined)
      expect(loadCanonicalPromptPreferences).toHaveBeenCalledWith(db, tenantId, 'user-a')
      ownerRead.reject(ownerFailure)
      userRead.reject(new Error('user read unavailable'))
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(returned).toBe(false)
      sessionRead.reject(new Error('session read unavailable'))
      expect(await result).toEqual({ error: ownerFailure })
      for (const key of ['turn.context.scope', 'turn.context.session', 'context.session.owner_prompt',
        'context.session.user_preferences', 'context.session.row']) {
        expect(timings[key], key).toBeGreaterThanOrEqual(0)
      }
      expect(timings['turn.context.transcript_inventory']).toBeUndefined()
      expect(resolveAgentRuntimeSchemaReadiness).not.toHaveBeenCalled()
    } finally { owner.mockRestore() }
  })
})


// Resolve the runtime's dynamic modules during collection, before deferred-read tests start.
const [{KnowledgePreferenceService}, {KnowledgeWorkingNoteService}, {searchService}] = await Promise.all([
  import('../../../../services/atomic-units/KnowledgePreferenceService'),
  import('../../../../services/atomic-units/KnowledgeWorkingNoteService'),
  import('../../../../services/SearchService'),
  import('../../../../services/EvidenceResearchRunService'),
  import('../../../../workplanner/EvidenceResearchStore'),
])
describe('Chat context owned connection and independent tail reads', () => {
  const reserved = {id: 'turn-overlap', tenant_id: tenantId, thread_id: threadId,
    user_message_id: 'human-overlap', requested_by_user_id: 'user-a', agent_id: 'agent-a',
    agent_session_id: 'session-overlap', created_at: now}
  const input = {tenantId, chatThreadId: threadId, agentId: 'agent-a', requestedByUserId: 'user-a',
    chatTurnId: reserved.id, chatSourceMessageId: reserved.user_message_id,
    agentSessionId: reserved.agent_session_id, evaluateChatFeedback: true}
  const human = {id: reserved.user_message_id, role: 'user', content: 'Current question.',
    semantic_type: 'plain', ai_context_enabled: true, agent_session_run_id: null, created_at: now}
  const preferences = {preferences: [], weekly_priorities: [], complete: true, omitted_count: 0, limitations: []}
  const notes = {notes: [], complete: true, omitted_count: 0, limitations: []}
  const locale = {country: 'AT', language: 'de', ui_language: 'de-AT', country_source: 'workspace', language_source: 'workspace'}

  function memoryReaders() {
    return [vi.spyOn(KnowledgePreferenceService.prototype, 'readCurrent').mockResolvedValue(preferences as any),
      vi.spyOn(KnowledgeWorkingNoteService.prototype, 'readCurrent').mockResolvedValue(notes as any),
      vi.spyOn(searchService, 'resolveSearchLocale').mockResolvedValue(locale as any)] as const
  }

  function ownerPrompt() {
    return vi.spyOn(sharedVoice, 'loadOrPinSourceTurnOwnerPrompt').mockResolvedValue('')
  }

  it('overlaps authorized memory and prompt leaves while preserving every context byte and fresh reads', async () => {
    const owner = ownerPrompt(), readers = memoryReaders()
    const memoryRead = deferred<any>(), memoryStarted = deferred<void>(), leafRead = deferred<any>(), leafStarted = deferred<void>()
    readers[0].mockImplementationOnce(async () => {memoryStarted.resolve(); return memoryRead.promise})
    templateLeaf.catalogue.mockImplementationOnce(async () => {leafStarted.resolve(); return leafRead.promise})
    const db = database([human], [], reserved)
    const owned = {...db}
    let connectionHeld = false
    readers[2].mockImplementation(async () => {
      expect(connectionHeld, 'global locale read must finish before a one-slot memory checkout').toBe(false)
      return locale as any
    })
    const connection = vi.spyOn(db, 'connection').mockReturnValue({execute: async (work: (value: any) => Promise<unknown>) => {
      expect(connectionHeld).toBe(false)
      expect(readers[2]).toHaveBeenCalled()
      connectionHeld = true
      try {return await work(owned)} finally {connectionHeld = false}
    }} as any)
    vi.useFakeTimers({toFake: ['Date']}); vi.setSystemTime(now)
    try {
      await withCanonicalAgentChatPromptTurn({...input, versionId: 'canonical', source: 'manual',
        triggerId: null, reason: 'context scheduling test', overrideVersionId: null}, async () => {
        let returned = false
        const pending = loadCanonicalAgentChatContext(input, db).then(value => {returned = true; return value})
        await Promise.all([memoryStarted.promise, leafStarted.promise])
        expect(returned).toBe(false)
        leafRead.resolve([])
        await realDelay(0)
        expect(returned).toBe(false)
        memoryRead.resolve(preferences)
        const overlapped = await pending
        // The same fresh reads reuse an explicitly supplied transaction without a checkout.
        ;(db as any).isTransaction = true
        const immediate = await loadCanonicalAgentChatContext(input, db)
        expect(JSON.stringify(overlapped)).toBe(JSON.stringify(immediate))
        const memoryIndex = overlapped.transcript_messages.findIndex(message => message.content.includes('current_memory_context'))
        expect(memoryIndex).toBeGreaterThan(overlapped.transcript_messages.findIndex(message => message.content === human.content))
        for (const reader of readers) expect(reader).toHaveBeenCalledTimes(2)
        expect(connection).toHaveBeenCalledTimes(1)
      })
    } finally {memoryRead.resolve(preferences); leafRead.resolve([]); owner.mockRestore(); readers.forEach(reader => reader.mockRestore()); connection.mockRestore(); vi.useRealTimers()}
  })

  it('does not fetch already represented memory and keeps a caller transaction on its own connection', async () => {
    const owner = ownerPrompt(), readers = memoryReaders()
    const base = database([human], [], reserved)
    const stored = {schema: 'sara.chat-sent-transcript.v1', thread_id: threadId, actor_user_id: 'user-a',
      system_prompt: '', owner_prefix: '', tools: [], covered_step_ids: [], run_ids: ['run-before'],
      messages: [{role: 'user', content: human.content}, {role: 'user', content: 'Already represented memory.'}],
      message_metadata: [{provenance: 'user_authored', source_origin: 'persisted_chat_message', source_identity: `chat_message:${human.id}`},
        {provenance: 'runtime_context', source_identity: `memory_context:${reserved.id}:${human.id}`}],
      covered_messages: [{id: human.id, fingerprint: chatMessageReplayFingerprint(human)}], compaction_generation: 0}
    const db = {...base, isTransaction: true, selectFrom(table: string) {
      const query = base.selectFrom(table as any) as any
      if (table === 'agent_session as session') query.executeTakeFirst = async () => ({id: reserved.agent_session_id, compaction_generation: 0})
      if (table === 'agent_session_context_block') query.executeTakeFirst = async () => ({id: 'checkpoint', metadata: stored, created_at: now})
      if (table === 'agent_session_run') query.execute = async () => [{id: 'run-before', started_at: now, finished_at: now}]
      return query
    }} as any
    const connection = vi.spyOn(db, 'connection')
    const accessor = vi.spyOn(userContextPackage, 'loadChatUserContextPackage')
    try {
      const context = await runWithDatabaseTenantContext({ tenantId, userId: input.requestedByUserId,
        tenantRole: 'user', isPlatformAdmin: false }, () => loadCanonicalAgentChatContext(input, db))
      expect(context.transcript_messages.some(message => message.content === 'Already represented memory.')).toBe(true)
      for (const reader of readers) expect(reader).not.toHaveBeenCalled()
      expect(connection).not.toHaveBeenCalled()
      expect(accessor).toHaveBeenCalledOnce()
      expect(accessor).toHaveBeenCalledWith(db, { tenantId, userId: input.requestedByUserId, loadIfMissing: false })
    } finally {owner.mockRestore(); readers.forEach(reader => reader.mockRestore()); connection.mockRestore(); accessor.mockRestore()}
  })

  it('preserves unavailable memory markers when the owned checkout fails', async () => {
    const owner = ownerPrompt(), readers = memoryReaders()
    const db = database([human], [], reserved)
    const connection = vi.spyOn(db, 'connection').mockReturnValue({execute: async () => {throw new Error('pool checkout unavailable')}} as any)
    try {
      const context = await loadCanonicalAgentChatContext(input, db)
      const carrier = context.transcript_messages.find(message => message.content.includes('current_memory_context'))!
      const data = JSON.parse(carrier.content.split('\n', 1)[0]!)
      expect(data.preferences).toEqual({status: 'unavailable', reason: 'PREFERENCE_CONTEXT_UNAVAILABLE'})
      expect(data.working_notes).toEqual({status: 'unavailable', reason: 'WORKING_NOTE_CONTEXT_UNAVAILABLE'})
      expect(data.search_locale.status).toBe('available')
      expect(readers[0]).not.toHaveBeenCalled()
      expect(readers[1]).not.toHaveBeenCalled()
    } finally {owner.mockRestore(); readers.forEach(reader => reader.mockRestore()); connection.mockRestore()}
  })

  it('keeps an early upload authorization failure behind the existing memory tail and settles owned reads before release', async () => {
    const owner = ownerPrompt(), readers = memoryReaders()
    const memoryRead = deferred<any>(), memoryStarted = deferred<void>(), uploadStarted = deferred<void>()
    const failure = new Error('upload access revoked')
    readers[0].mockImplementationOnce(async () => {memoryStarted.resolve(); return memoryRead.promise})
    const base = database([human], [], reserved)
    let released = false
    const db = {...base, connection() {const owned = this; return {execute: async (work: (value: any) => Promise<unknown>) => {
      try {return await work(owned)} finally {released = true}
    }}}, selectFrom(table: string) {
      const query = base.selectFrom(table as any) as any
      if (table === 'chat_message_attachments') query.execute = async () => {uploadStarted.resolve(); throw failure}
      return query
    }} as any
    try {
      let returned = false
      const pending = loadCanonicalAgentChatContext(input, db).then(value => {returned = true; return {value}}, error => {returned = true; return {error}})
      await Promise.all([memoryStarted.promise, uploadStarted.promise])
      expect(returned).toBe(false); expect(released).toBe(false)
      memoryRead.resolve(preferences)
      expect(await pending).toEqual({error: failure})
      expect(released).toBe(true)
    } finally {owner.mockRestore(); readers.forEach(reader => reader.mockRestore())}
  })
})


describe('Proactive source disclosure per context assembly', () => {
  beforeEach(() => {
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValue({
      activationEnabled: false, schemaReady: false, ready: false, reason: 'activation_disabled', missingRequirements: [],
    })
  })
  it('never shares a source proof across actors, tenants, threads, sessions, databases or assemblies', async () => {
    const read = vi.spyOn(proactiveDelta, 'snapshotProactiveSourceDisclosure').mockResolvedValue(new Map())
    const db = database(), anotherDb = database()
    const scope = { tenantId, userId: 'owner', threadId, sessionId: 'session-1' }
    const check = proactivePolicy.createProactiveDisclosureCheck()
    try {
      expect(await check(db, scope, ['atomic_unit:missing', 'atomic_unit:missing'])).toEqual(new Map([['atomic_unit:missing', null]]))
      await check(db, scope, ['atomic_unit:missing'])
      expect(read).toHaveBeenCalledTimes(1)
      for (const changed of [{ userId: 'other' }, { tenantId: 'other' }, { threadId: 'other' }, { sessionId: 'other' }])
        await check(db, { ...scope, ...changed }, ['atomic_unit:missing'])
      await check(anotherDb, scope, ['atomic_unit:missing'])
      await proactivePolicy.createProactiveDisclosureCheck()(db, scope, ['atomic_unit:missing'])
      expect(read).toHaveBeenCalledTimes(7)
    } finally { read.mockRestore() }
  })

  it('assembles eighty historical wake carriers with fresh checks only for the newest three and withholds older source details', async () => {
    const snapshot = { schema: 'sara.proactive.run.v1', user_id: 'owner', source_turn_id: 'turn',
      config_revision: 1, system_prompt: 'Isolated Proactive fixture', model: null, tool_denylist: [], hash: 'pin' } as const
    const admit = vi.spyOn(proactivePolicy, 'admitProactiveSnapshot').mockResolvedValue(snapshot as any)
    const prefix = vi.spyOn(sharedVoice, 'pinSourceTurnOwnerPrompt').mockResolvedValue('Isolated owner prefix')
    let revision = 'current'
    const proofRead = vi.spyOn(proactiveDelta, 'snapshotProactiveSourceDisclosure').mockImplementation(async (_db, _scope, refs) =>
      new Map(refs.map(ref => [ref, { source_revision: revision, source_ref: ref }])))
    const refs = ['atomic_unit:first', 'atomic_unit:second', 'atomic_unit:third']
    const wakes = Array.from({ length: 80 }, (_, i) => ({ id: `wake-${i}`, event_payload: {
      proactive_format_version: 2, proactive_instruction_text: `Pinned wake ${i}`,
      information: { knowledge: [{ source_ref: refs[i % 3], source_refs: [refs[i % 3]] }] },
      source_proofs: [{ ref: refs[i % 3], snapshot: { source_revision: i === 79 ? 'obsolete' : 'current', source_ref: refs[i % 3] } }],
      message_id: `message-${i}`, deltas: [{ source: 'knowledge', status: 'partial' }],
    } }))
    const messages = wakes.map(wake => ({ id: wake.event_payload.message_id, role: 'system',
      content: wake.event_payload.proactive_instruction_text, ai_context_enabled: true, semantic_type: 'system_notice',
      message_params: { proactive_wake_id: wake.id }, created_at: now }))
    const db = database(messages, [], undefined, wakes)
    try {
      const loaded = await loadCanonicalAgentChatContext({ tenantId, chatThreadId: threadId, requestedByUserId: 'owner' }, db)
      expect(proofRead).not.toHaveBeenCalled()
      proofRead.mockClear()
      const projected = await proactivePolicy.projectProactiveRuntimeInstructions({
        tenantId, sourceEntityId: threadId, requestedByUserId: 'owner', sessionId: 'session-1', phase: 'revalidate',
        entries: messages.map(message => ({ sourceIdentity: `chat_message:${message.id}`, content: message.content })),
      } as any, db)
      expect(proofRead.mock.calls.flatMap(call => call[2])).toEqual([refs[2], refs[0], refs[1]])
      expect(projected.get('chat_message:message-79')).toContain('Knowledge: change feed unavailable; counts unknown.')
      const transcript = JSON.stringify(loaded.transcript_messages)
      expect(transcript).not.toContain('Pinned wake 0')
      expect(transcript).not.toContain('Pinned wake 77')
      expect(transcript).not.toContain('Pinned wake 78')
      expect(loaded.transcript_messages.filter(message => message.content.startsWith('Pinned wake '))).toHaveLength(0)
      expect(transcript).not.toContain('Pinned wake 79')
      expect(transcript).toContain('Knowledge: change feed unavailable; counts unknown.')
      revision = 'revoked'
      proofRead.mockClear()
      const next = await loadCanonicalAgentChatContext({ tenantId, chatThreadId: threadId, requestedByUserId: 'owner' }, db)
      expect(proofRead).not.toHaveBeenCalled()
      expect(JSON.stringify(next.transcript_messages)).not.toContain('Pinned wake 0')
      expect(messages[0].content).toBe('Pinned wake 0')
    } finally { admit.mockRestore(); prefix.mockRestore(); proofRead.mockRestore() }
  })

  it('leaves ordinary chat assembly outside Proactive checks and makes no additional atomic reads', async () => {
    const read = vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read')
    const disclosure = vi.spyOn(proactivePolicy, 'createProactiveDisclosureCheck')
    const proofRead = vi.spyOn(proactiveDelta, 'snapshotProactiveSourceDisclosure')
    try {
      const loaded = await loadCanonicalAgentChatContext({ tenantId, chatThreadId: threadId }, database([
        { id: 'normal', role: 'user', content: 'Ordinary chat', ai_context_enabled: true, created_at: now },
      ], [], undefined, undefined, true))
      expect(JSON.stringify(loaded.transcript_messages)).toContain('Ordinary chat')
      expect(read).not.toHaveBeenCalled()
      expect(disclosure).not.toHaveBeenCalled()
      expect(proofRead).not.toHaveBeenCalled()
    } finally { read.mockRestore(); disclosure.mockRestore(); proofRead.mockRestore() }
  })
})
