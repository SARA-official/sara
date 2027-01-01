import { createHash } from 'node:crypto'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_USER_VALUES_RULE, CHAT_OWN_VALUE_RULE } from '../../ai-employees/canonical/sharedVoice'
import { readAuthorizedConversation, tryGenerateLeanChatReply, type LeanChatPreparedRuntime } from './ChatPredecider'

const mocks = vi.hoisted(() => ({
  request: vi.fn(), thread: vi.fn(), membership: vi.fn(), bounds: vi.fn(), conversation: vi.fn(), owner: vi.fn(), behavior: vi.fn(),
  intent: vi.fn(), generate: vi.fn(), readTurnModel: vi.fn(), resolveModel: vi.fn(),
  resolveProfile: vi.fn(), settings: vi.fn(), rebind: vi.fn(), convert: vi.fn(), validate: vi.fn(),
  getCapability: vi.fn(), getProviderCapability: vi.fn(), hydrateCapability: vi.fn(),
  readableMemoryTarget: vi.fn(), readMemoryReceipt: vi.fn(),
}))

vi.mock('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext', () => ({
  hasReadableChatMemoryTarget: mocks.readableMemoryTarget,
}))
vi.mock('./memory-pass/ChatMemoryPassReceipt', () => ({ readChatMemoryPassReceipt: mocks.readMemoryReceipt }))
vi.mock('./chatSemanticMessages', async importOriginal => {
  const actual = await importOriginal<typeof import('./chatSemanticMessages')>()
  return { ...actual, loadChatTurnUtilityRequest: mocks.request }
})
vi.mock('./ChatTurnLifecycleService', () => ({ readChatTurnModel: mocks.readTurnModel }))
vi.mock('../../ai-employees/canonical/sharedVoice', async importOriginal => {
  const actual = await importOriginal<typeof import('../../ai-employees/canonical/sharedVoice')>()
  return {
    CHAT_USER_VALUES_RULE: actual.CHAT_USER_VALUES_RULE,
    CHAT_OWN_VALUE_RULE: actual.CHAT_OWN_VALUE_RULE,
    loadSourceTurnOwnerPrompt: mocks.owner,
    renderSharedSaraVoicePrefix: (prefix: string) => `<shared-voice>${prefix}</shared-voice>`,
    currentTurnResponseLanguageAuthority: (profilePrimaryLanguage?: string | null) => ({ type: 'current_turn_response_language_authority', authoritative_source: 'current_human_message',
      explicit_language_request: 'authoritative_for_this_turn', profile_primary_language: profilePrimaryLanguage?.trim().toLowerCase() || null,
      ambiguous_message_language: 'profile_primary_language_then_fallback', fallback_language: 'de', ui_locale: 'not_response_language_authority',
      applies_to: ['status', 'understanding', 'answer', 'supplement'] }),
  }
})
vi.mock('../../ai-employees/canonical/chatBehavior', () => ({ loadChatBehavior: mocks.behavior }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: vi.fn(function () { return { evaluateNativeIntent: mocks.intent, generate: mocks.generate } }),
}))
vi.mock('../../ai-runtime/workloads', () => ({
  getAIWorkloadDefinition: () => ({ key: 'chat.primary', runtime_key: 'canonical_agent.chat', default_max_tokens: null }),
}))
vi.mock('../../ai-runtime/RuntimeProfileResolverFacade', () => ({ resolveRuntimeProfile: mocks.resolveProfile }))
vi.mock('../AgentRuntimeService', () => ({
  AgentRuntimeService: vi.fn(function () { return { resolveAgentModelRuntimeForUser: mocks.resolveModel } }),
}))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: { forDatabase: () => ({ resolveAIRuntimeSettings: mocks.settings }) },
}))
vi.mock('../../ai-runtime/gateway/adapterFeatureFlags', () => ({ rebindResolvedProfileToModel: mocks.rebind }))
vi.mock('../../ai-runtime/capabilities', () => ({
  getCapabilityByModel: mocks.getCapability,
  getProviderModelCapability: mocks.getProviderCapability,
}))
vi.mock('../ModelCapabilityService', () => ({ hydrateObservedModelCapability: mocks.hydrateCapability,
  withEndpointModelFacts: async (_tenantId: string, capability: unknown) => capability }))
vi.mock('../../ai-runtime/messages', () => ({
  fromCanonicalAgentMessages: (messages: unknown[]) => { mocks.convert(messages); return { value: messages } },
  validateCanonicalMessages: mocks.validate,
}))

function makeDb() {
  return {
    selectFrom: (table: string) => {
      let selection: string[] = []
      const query: any = {}
      query.innerJoin = () => query
      query.leftJoin = () => query
      query.select = (fields: string[] | string | unknown) => {
        selection.push(...(Array.isArray(fields) ? fields : [fields as string]))
        return query
      }
      query.where = () => query
      query.orderBy = () => query
      query.executeTakeFirst = () => table === 'chat_threads' ? mocks.thread() : mocks.membership()
      query.execute = () => selection.some(field => String(field).includes('ai_context_enabled'))
        ? mocks.bounds() : mocks.conversation()
      return query
    },
  } as never
}
const input = {
  tenantId: 'tenant-a', threadId: 'thread-a', turnId: 'turn-current', userMessageId: 'message-current',
  userId: 'user-a', agentId: 'agent-a', sessionId: 'session-a', turnCreatedAt: new Date('2026-10-23T00:00:00Z'),
}
const history = [
  { role: 'user', content: 'Hallo.' },
  { role: 'assistant', content: 'Hallo, Fabian.' },
  { role: 'user', content: 'Mach einen kurzen Witz über mich.' },
  { role: 'assistant', content: 'Ein erster Witz.' },
  { role: 'user', content: 'Erzähl noch einen.' },
  { role: 'assistant', content: 'Noch ein kurzer Witz.' },
]

describe('tryGenerateLeanChatReply', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readableMemoryTarget.mockResolvedValue(false)
    mocks.readMemoryReceipt.mockResolvedValue(null)
    mocks.request.mockResolvedValue({ content: 'Böser! :-D', created_at: input.turnCreatedAt, has_context_references: false })
    mocks.thread.mockResolvedValue({ owner_user_id: 'user-a', visibility: 'tenant', is_archived: false })
    mocks.membership.mockResolvedValue({ role: 'user' })
    mocks.bounds.mockResolvedValue(history.map((_, index) => ({ id: String(index), ai_context_enabled: true })))
    mocks.conversation.mockResolvedValue(history.map((message, index) => ({ id: String(index), ...message })))
    mocks.owner.mockResolvedValue({ ownerPrefix: 'Owner text.' })
    mocks.behavior.mockResolvedValue({ instruction: { effective_text: 'Shared personality.' } })
    mocks.intent.mockResolvedValue({ status: 'completed', trace_id: 'jev-trace', answers: {
      execution_path: { type: 'choice', choice: 'direct_text', confidence: 0.95 },
    } })
    mocks.readTurnModel.mockResolvedValue(null)
    mocks.resolveModel.mockResolvedValue({ model: 'deepseek-v4.1-flash', maxTokens: null })
    mocks.getProviderCapability.mockReturnValue({ model: 'deepseek-v4.1-flash', provider: 'openai', protocol: 'openai_responses', supportsThinking: false })
    mocks.getCapability.mockReturnValue(null)
    mocks.hydrateCapability.mockImplementation(async ({ capability }: { capability: Record<string, unknown> }) => ({ capability, observedSeesImages: null }))
    mocks.resolveProfile.mockResolvedValue({ profile: { model: 'deepseek-v4.1-flash', max_tokens: 500 }, warnings: [] })
    mocks.settings.mockResolvedValue({ fallbackModel: 'qwen3.8-flash' })
    mocks.rebind.mockImplementation(({ profile, model }) => ({ ...profile, profile: { ...profile.profile, model } }))
    mocks.validate.mockReturnValue({ ok: true, errors: [] })
    mocks.generate.mockResolvedValue({ stop_reason: 'final', final_text: 'KIND: answer\nNoch böser: ...', final_message: { tool_calls: [] }, trace_id: 'writer-trace', provider: 'openai', model: 'deepseek-v4.1-flash', usage: { input_tokens: 100 } })
  })

  it('publishes only a source-fenced confident native lean candidate before the gateway tail', async () => {
    const ready = vi.fn(async () => {})
    const source = vi.fn(async () => {})
    const judgment = { status: 'completed', answers: { execution_path: { type: 'choice', choice: 'direct_text', confidence: 1 } } }
    mocks.intent.mockImplementationOnce(async options => {
      expect(source).toHaveBeenCalledOnce()
      await options.on_judgment_ready(judgment)
      expect(ready).toHaveBeenCalledOnce()
      return judgment
    })
    const result = await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true,
      beforeDispatch: source, onLeanDecisionReady: ready })
    expect(result).toMatchObject({ kind: 'lean_ready' })
    expect(ready).toHaveBeenCalledWith(result)
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('aborts a silent Jev and releases MAIN (full loop) after two dispatched seconds without accepting a late receipt', async () => {
    vi.useFakeTimers()
    mocks.request.mockResolvedValueOnce({ content: 'Hallo', created_at: input.turnCreatedAt, has_context_references: false })
    mocks.bounds.mockResolvedValue([])
    mocks.conversation.mockResolvedValue([])
    let captured: any
    let failLate!: (error: Error) => void
    const started = new Promise<void>(resolve => {
      mocks.intent.mockImplementationOnce(options => {
        captured = options
        options.on_transport_started()
        resolve()
        return new Promise((_resolve, reject) => { failLate = reject })
      })
    })
    const ready = vi.fn(async () => {})
    const unavailable = vi.fn(async () => {})
    const pending = tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true,
      onLeanDecisionReady: ready, onDecisionUnavailable: unavailable })
    await started
    await vi.advanceTimersByTimeAsync(1999)
    expect(captured.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual({ kind: 'needs_data' })
    expect(captured.signal.aborted).toBe(true)
    expect(captured.signal.reason).toMatchObject({ code: 'PROVIDER_CANCELLED', reason_code: 'JEV_DECISION_TIMEOUT' })
    expect(unavailable).toHaveBeenCalledOnce()
    expect(unavailable).toHaveBeenCalledWith('timeout')
    await expect(captured.on_judgment_ready({ answers: {
      execution_path: { type: 'choice', choice: 'direct_text', confidence: 1 },
    } })).rejects.toBe(captured.signal.reason)
    failLate(new Error('late provider/ledger completion'))
    await Promise.resolve()
    expect(ready).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('retains the full data path when Jev times out on a data question', async () => {
    vi.useFakeTimers()
    mocks.request.mockResolvedValueOnce({ content: 'Welche Termine habe ich heute?', created_at: input.turnCreatedAt, has_context_references: false })
    const entered = new Promise<void>(resolve => {
      mocks.intent.mockImplementationOnce(options => {
        options.on_transport_started()
        resolve()
        return new Promise(() => {})
      })
    })
    const pending = tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })
    await entered
    await vi.advanceTimersByTimeAsync(2000)
    expect(await pending).toEqual({ kind: 'needs_data' })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('excludes local admission time from the 2 s window (d9b730be regression)', async () => {
    vi.useFakeTimers()
    let captured: any
    let finish!: (judgment: unknown) => void
    const entered = new Promise<void>(resolve => {
      mocks.intent.mockImplementationOnce(options => {
        captured = options
        resolve()
        return new Promise(resolve => { finish = resolve })
      })
    })
    const pending = tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })
    await entered
    // More than the old entire window can pass while admission/DNS are pending.
    await vi.advanceTimersByTimeAsync(3000)
    expect(captured.signal.aborted).toBe(false)
    captured.on_transport_started()
    await vi.advanceTimersByTimeAsync(1802)
    const judgment = { status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'direct_text', confidence: 1 },
    } }
    await captured.on_judgment_ready(judgment)
    finish(judgment)
    expect(await pending).toMatchObject({ kind: 'lean_ready' })
    expect(captured.signal.aborted).toBe(false)
  })

  it('describes developments and open-matter documents as broad source inventory', async () => {
    mocks.intent.mockResolvedValueOnce({ status: 'completed', answers: {} })
    await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })
    const criteria = mocks.intent.mock.calls[0][0].questions.read_scope.criteria
    expect(criteria.broad_source_inventory).toContain('what is new, latest developments or status about a named person, organisation or topic (including organisation abbreviations)')
    expect(criteria.broad_source_inventory).toContain('a document or PDF compiling the open matters of named organisations or topics')
    expect(criteria.none).toContain('broad source requirement is uncertain and no person, organisation or topic is named')
    expect(criteria.stored_briefing).toContain('A fresh overview explicitly framed as a daily or weekly briefing (today, tomorrow, this week, the day or week ahead, or the briefing itself) of what is coming up or open')
    expect(criteria.none).toContain('Also use none for a general question what is open, what is new, where things stand or what you thought about, without a daily or weekly frame and without a named person, organisation or topic; the full loop then reads the current state first.')
  })

  it.each([
    'Hallo',
    'Erkläre Photosynthese',
    'Hallo, wie war dein Wochenende, ich hab heute frei',
    'Welche Termine habe ich heute?',
    'Lies meine Mails',
    'Erstelle ein PDF',
  ])('hands every request to the full loop when native routing errors, with no word-list guess: %s', async content => {
    mocks.request.mockResolvedValueOnce({ content, created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockRejectedValueOnce(new Error('native provider unavailable'))
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })).toEqual({ kind: 'needs_data' })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('hands over to the full loop when the native decision is unavailable, whatever the conversation says', async () => {
    mocks.intent.mockResolvedValueOnce({ status: 'unavailable', reason: 'disabled' })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })).toEqual({ kind: 'needs_data' })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('does not run the tool-free chat.primary writer after native failure', async () => {
    mocks.intent.mockRejectedValueOnce(new Error('native provider unavailable'))
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('ends the silence window when the validated judgment arrives, preserving its durable receipt and cleanup', async () => {
    vi.useFakeTimers()
    let captured: any
    let finish!: () => void
    const ready = vi.fn(async () => {})
    const unavailable = vi.fn(async () => {})
    const judgment = { status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'direct_text', confidence: 1 },
    } }
    const judgmentReady = new Promise<void>(resolve => {
      mocks.intent.mockImplementationOnce(async options => {
        captured = options
        options.on_transport_started()
        await options.on_judgment_ready(judgment)
        resolve()
        await new Promise<void>(complete => { finish = complete })
        return judgment
      })
    })
    const pending = tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true,
      onLeanDecisionReady: ready, onDecisionUnavailable: unavailable })
    await judgmentReady
    await vi.advanceTimersByTimeAsync(3000)
    expect(captured.signal.aborted).toBe(false)
    expect(ready).toHaveBeenCalledOnce()
    finish()
    expect(await pending).toMatchObject({ kind: 'lean_ready' })
    expect(unavailable).not.toHaveBeenCalled()
  })

  it('routes a Jev-declared fresh briefing through the existing reader scheduler without a writer call', async () => {
    mocks.request.mockResolvedValue({ content: 'Was steht diese Woche an?', created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockResolvedValue({ status: 'completed', trace_id: 'jev-briefing', answers: {
      execution_path: { type: 'choice', choice: 'needs_full_loop', confidence: 0.95 },
      read_scope: { type: 'choice', choice: 'stored_briefing', confidence: 0.95 },
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data',
      read_bundle_required: true, read_bundle: { purpose: 'briefing', targets: [] } })
    expect(mocks.intent).toHaveBeenCalledTimes(1)
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('carries a semantic briefing follow-up as reuse without a second Jev or a Lean writer', async () => {
    mocks.request.mockResolvedValue({ content: 'Habe ich Mittwoch um 10 Zeit?', created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockResolvedValue({ status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'needs_full_loop', confidence: 0.99 },
      read_scope: { type: 'choice', choice: 'reuse_briefing', confidence: 0.99 },
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data',
      read_bundle_required: true, read_bundle: { purpose: 'briefing', targets: [], reuse: true } })
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('reuses only the exact loop configuration while retaining fresh source checks', async () => {
    const candidate = await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })
    if (candidate.kind !== 'lean_ready') throw new Error('candidate missing')
    const preparedRuntime: LeanChatPreparedRuntime = {
      tenantId: input.tenantId, userId: input.userId!, agentId: input.agentId,
      threadId: input.threadId, sessionId: input.sessionId, runId: 'run-current',
      selectedChatModel: null,
      profile: { profile: { model: 'deepseek-v4.1-flash', thinking_enabled: false },
        capability: { nativeModel: 'deepseek-v4.1-flash' }, warnings: [] } as unknown as LeanChatPreparedRuntime['profile'],
      fallbackModel: 'qwen3.8-flash',
    }
    mocks.resolveModel.mockRejectedValue(new Error('duplicate runtime must not run'))
    mocks.resolveProfile.mockRejectedValue(new Error('duplicate profile must not run'))
    mocks.settings.mockRejectedValue(new Error('duplicate fallback must not run'))
    const beforeDispatch = vi.fn(async () => {})
    await expect(tryGenerateLeanChatReply(makeDb(), { ...input, candidate,
      runId: 'run-current', preparedRuntime, beforeDispatch })).resolves.toMatchObject({ kind: 'answer' })
    expect(mocks.resolveModel).not.toHaveBeenCalled()
    expect(mocks.resolveProfile).not.toHaveBeenCalled()
    expect(mocks.settings).not.toHaveBeenCalled()
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(beforeDispatch).toHaveBeenCalledTimes(2)
    expect(mocks.generate.mock.calls[0][0].resolved_profile).toBe(preparedRuntime.profile)
    expect(mocks.generate.mock.calls[0][0].fallback_model).toBe('qwen3.8-flash')
    expect(mocks.generate.mock.calls[0][0]).not.toHaveProperty('tools')

    mocks.generate.mockClear()
    mocks.thread.mockResolvedValueOnce(null)
    await expect(tryGenerateLeanChatReply(makeDb(), { ...input, candidate,
      runId: 'run-current', preparedRuntime })).resolves.toEqual({ kind: 'needs_data' })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it.each(['tenantId', 'userId', 'threadId', 'sessionId', 'runId', 'selectedChatModel'] as const)(
    'rejects a prepared configuration from another %s before any provider dispatch', async key => {
      const preparedRuntime = { tenantId: input.tenantId, userId: input.userId!, agentId: input.agentId,
        threadId: input.threadId, sessionId: input.sessionId, runId: 'run-current', selectedChatModel: null,
        profile: {} as LeanChatPreparedRuntime['profile'], fallbackModel: null, [key]: 'different-scope' }
      await expect(tryGenerateLeanChatReply(makeDb(), { ...input, runId: 'run-current', preparedRuntime }))
        .rejects.toThrow('CHAT_LEAN_PREPARED_RUNTIME_SCOPE_MISMATCH')
      expect(mocks.intent).not.toHaveBeenCalled()
      expect(mocks.generate).not.toHaveBeenCalled()
    }
  )

  it('uses the full authorized conversation for Jev and a separate no-tool chat.primary writer', async () => {
    const db = makeDb()
    const beforeDispatch = vi.fn(async () => undefined)
    const result = await tryGenerateLeanChatReply(db, { ...input, beforeDispatch, profilePrimaryLanguage: 'fr' })
    expect(result).toEqual({ kind: 'answer', text: 'Noch böser: ...', traceId: 'writer-trace', source: 'chat.primary', model: 'deepseek-v4.1-flash', provider: 'openai', usage: { input_tokens: 100 } })
    expect(mocks.bounds).toHaveBeenCalledTimes(3)
    expect(mocks.conversation).toHaveBeenCalledTimes(3)
    expect(mocks.intent.mock.calls[0][0].state).toMatchObject({ current_request: 'Böser! :-D', conversation: history })
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.intent.mock.calls[0][0].questions.execution_path.criteria).toHaveProperty('direct_text')
    expect(mocks.intent.mock.calls[0][0].questions.execution_path.criteria).toHaveProperty('needs_full_loop')
    expect(mocks.intent.mock.calls[0][0].questions.execution_path.criteria.needs_full_loop).toContain('dedicated mail writer tool')
    expect(mocks.generate).toHaveBeenCalledOnce()
    const write = mocks.generate.mock.calls[0][0]
    expect(write).toMatchObject({ workload: 'chat.primary', fallback_model: 'qwen3.8-flash' })
    expect(write).not.toHaveProperty('tools')
    expect(write.messages[0].content).toContain('<shared-voice>Owner text.</shared-voice>')
    expect(write.messages[0].content).toContain('Shared personality.')
    const system = write.messages[0].content
    expect(system).toContain('dedicated mail writer tool: return exactly KIND: needs_data')
    for (const rule of [CHAT_USER_VALUES_RULE, CHAT_OWN_VALUE_RULE]) {
      expect(system.split(rule)).toHaveLength(2)
      expect(system.indexOf(rule)).toBeGreaterThan(system.indexOf('Shared personality.'))
      expect(system.indexOf(rule)).toBeLessThan(system.indexOf('Response language authority'))
    }
    expect(write.messages[0].content).toContain('current_turn_response_language_authority')
    expect(write.runtime_context.trace_id).not.toBe('turn-current')
    expect(mocks.intent.mock.calls[0][0].runtime_context.trace_id).not.toBe('turn-current')
    expect(write.runtime_context.trace_id).not.toBe(mocks.intent.mock.calls[0][0].runtime_context.trace_id)
    expect(write.messages.slice(1)).toEqual([
      ...history,
      { role: 'user', content: JSON.stringify({ authenticated_owner: { user_id: 'user-a' }, current_request: 'Böser! :-D',
        response_language_authority: { type: 'current_turn_response_language_authority', authoritative_source: 'current_human_message',
          explicit_language_request: 'authoritative_for_this_turn', profile_primary_language: 'fr',
          ambiguous_message_language: 'profile_primary_language_then_fallback', fallback_language: 'de', ui_locale: 'not_response_language_authority',
          applies_to: ['status', 'understanding', 'answer', 'supplement'] } }) },
    ])
    expect(beforeDispatch).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('delivers the complete memory receipt only for a readable chat target (%s)', async readable => {
    const db = makeDb()
    const wording = 'The original TEST wording is intact. '.repeat(16).trim()
    const reason = 'The quoted text could not be found in its source.'
    mocks.readableMemoryTarget.mockResolvedValue(readable)
    mocks.readMemoryReceipt.mockResolvedValue({ shown: 1, of: 1, passes: [{
      status: 'completed', entry_count: 2, entry_count_shown: 2, read_ref: 'memory_receipt:record-id',
      rejected: [{ code: 'QUOTE_NOT_IN_SOURCE', reason, value: wording }],
      saved: [{ kind: 'fact', scope: 'thread', value: wording + ' Saved instead.' }],
    }] })

    await expect(tryGenerateLeanChatReply(db, input)).resolves.toMatchObject({ kind: 'answer' })
    const scope = { tenantId: input.tenantId, userId: input.userId, threadId: input.threadId,
      sessionId: input.sessionId, turnId: input.turnId }
    expect(mocks.readableMemoryTarget).toHaveBeenCalledWith(db, scope)
    const messages = mocks.generate.mock.calls[0][0].messages
    const payload = JSON.parse(messages.at(-1).content)
    if (readable) {
      expect(mocks.readMemoryReceipt).toHaveBeenCalledWith(db, scope)
      const rejected = `- rejected (QUOTE_NOT_IN_SOURCE): ${reason} | proposed wording: ${wording}`
      const saved = `- saved: fact | thread | ${wording} Saved instead.`
      expect(payload.memory_receipt).toContain(rejected)
      expect(payload.memory_receipt).toContain(saved)
      expect(payload.memory_receipt.indexOf(rejected)).toBeLessThan(payload.memory_receipt.indexOf(saved))
      expect(payload.memory_receipt).toContain('read_mode:"memory_receipt",answer_contract:"list",record_ref:"k1"')
      expect(payload.memory_receipt).not.toContain('memory_receipt:record-id')
      expect(payload.memory_receipt).not.toContain('Info (i)')
    } else {
      expect(mocks.readMemoryReceipt).not.toHaveBeenCalled()
      expect(payload).not.toHaveProperty('memory_receipt')
    }
  })

  it('reuses only the admitted request while retaining fresh pre-Jev and pre-writer fences', async () => {
    mocks.request.mockRejectedValue(new Error('duplicate admission read must not run'))
    const beforeDispatch = vi.fn(async () => {})
    const admittedRequest = { content: 'Böser! :-D', created_at: input.turnCreatedAt, has_context_references: false }
    await expect(tryGenerateLeanChatReply(makeDb(), { ...input, admittedRequest, beforeDispatch })).resolves.toMatchObject({ kind: 'answer' })
    expect(mocks.request).not.toHaveBeenCalled()
    expect(beforeDispatch).toHaveBeenCalledTimes(2)
  })

  it.each([
    'Erkläre mir in einem Satz, was eine Primzahl ist.',
    'Formuliere diesen Satz freundlicher um: „Schick mir die Unterlagen heute.“',
    'Hallo!',
  ])('requests plaintext KIND output without JSON response formatting: %s', async content => {
    mocks.request.mockResolvedValueOnce({ content, created_at: input.turnCreatedAt, has_context_references: false })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toMatchObject({ kind: 'answer' })
    expect(mocks.generate).toHaveBeenCalledOnce()
    for (const [request] of mocks.generate.mock.calls) {
      expect(request).not.toHaveProperty('response_format')
      expect(request.messages[0].content).toContain('KIND: answer')
      expect(request.messages[0].content).toContain('KIND: needs_data')
      expect(request).not.toHaveProperty('tools')
    }
  })

  it('hands a hash-bound Jev choice to the leased worker without running another Jev or changing writer messages', async () => {
    const candidate = await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })
    expect(candidate).toMatchObject({ kind: 'lean_ready', conversation_hash: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.intent).toHaveBeenCalledOnce()
    if (candidate.kind !== 'lean_ready') throw new Error('candidate missing')
    const ready = vi.fn()
    await tryGenerateLeanChatReply(makeDb(), { ...input, candidate, onAnswerReady: ready })
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.generate).toHaveBeenCalledOnce()
    expect(mocks.generate.mock.calls[0][0].messages).toEqual(mocks.convert.mock.calls[0][0])
    mocks.generate.mockClear()
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input,
      candidate: { ...candidate, conversation_hash: '0'.repeat(64) } })).toEqual({ kind: 'needs_data' })
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.intent).toHaveBeenCalledOnce()
  })

  it('carries actual serialized MAIN capture through the lean writer before answer delivery', async () => {
    const candidate = await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })
    if (candidate.kind !== 'lean_ready') throw new Error('candidate missing')
    const order: string[] = []
    const serialized = { requestBody: '{"messages":[{"role":"user","content":"Exact"}]}', model: 'deepseek-v4.1-flash', protocol: 'openai_responses' }
    const output = { stop_reason: 'final', final_text: 'KIND: answer\nExact answer.',
      final_message: { tool_calls: [] }, trace_id: 'writer-trace', provider: 'openai', model: 'deepseek-v4.1-flash' }
    mocks.generate.mockImplementationOnce(async options => {
      expect(options).not.toHaveProperty('chatWire')
      await options.onSerializedRequest(serialized)
      await options.on_response_ready(output)
      return output
    })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, candidate,
      onSerializedRequest: async request => { expect(request).toBe(serialized); order.push('persisted') },
      onAnswerReady: async () => { order.push('delivered') },
    })).toMatchObject({ kind: 'answer' })
    expect(order).toEqual(['persisted', 'delivered'])
  })

  it('does not fall through to another writer after canonical delivery rejects a successful provider answer', async () => {
    const candidate = await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })
    if (candidate.kind !== 'lean_ready') throw new Error('candidate missing')
    const refused = new Error('CHAT_RUN_LEASE_LOST')
    const output = { stop_reason: 'final', final_text: 'KIND: answer\nExact answer.',
      final_message: { tool_calls: [] }, trace_id: 'writer-trace', provider: 'openai', model: 'deepseek-v4.1-flash' }
    mocks.generate.mockImplementationOnce(async options => {
      await options.on_response_ready(output)
      return output
    })
    await expect(tryGenerateLeanChatReply(makeDb(), { ...input, candidate,
      onAnswerReady: async () => { throw refused } })).rejects.toBe(refused)
    expect(mocks.generate).toHaveBeenCalledOnce()
    expect(mocks.intent).toHaveBeenCalledOnce()
  })

  it('logs the provider code and hands writer failure back without a second visible response', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mocks.generate.mockRejectedValueOnce(Object.assign(new Error('private provider response'), {
      code: 'PROVIDER_HTTP_ERROR', providerDetail: { errorStatus: 'invalid_parameter_error' },
    }))
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'unavailable' })
    expect(mocks.generate).toHaveBeenCalledOnce()
    expect(warning).toHaveBeenCalledOnce()
    expect(warning).toHaveBeenCalledWith('[Chat lean reply]', {
      event: 'lean_writer_failed', tenant_id: input.tenantId, chat_turn_id: input.turnId,
      error_code: 'PROVIDER_HTTP_ERROR', provider_code: 'invalid_parameter_error',
      run_id: null, trace_id: null, response_chars: null, response_sha256: null, model: null, stop_reason: null,
    })
    expect(JSON.stringify(warning.mock.calls)).not.toContain('private provider response')
  })

  it.each([
    [{ type: 'choice', choice: 'direct_text', confidence: 0.89 }, 'needs_data'],
    [{ type: 'choice', choice: 'needs_full_loop', confidence: 0.99 }, 'needs_data'],
  ])('falls through to the full path without a confident direct-text decision', async (answer, kind) => {
    mocks.intent.mockResolvedValueOnce({ status: 'completed', trace_id: 'jev-trace', answers: { execution_path: answer } })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind })
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.resolveModel).not.toHaveBeenCalled()
  })

  it.each([
    [{ type: 'choice', choice: 'broad_source_inventory', confidence: 0.9 }, { kind: 'needs_data', read_bundle_required: true }],
    [{ type: 'choice', choice: 'broad_source_inventory', confidence: 0.5 }, { kind: 'needs_data', read_bundle_required: true }],
    [{ type: 'choice', choice: 'broad_source_inventory', confidence: 0.49 }, { kind: 'needs_data' }],
    [{ type: 'choice', choice: 'none', confidence: 0.99 }, { kind: 'needs_data' }],
  ])('carries only the same Jev call’s confident broad-source scope into full routing', async (read_scope, expected) => {
    mocks.request.mockResolvedValueOnce({ content: 'Was ist bei Nora offen?', created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockResolvedValueOnce({ status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'needs_full_loop', confidence: 0.99 }, read_scope,
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })).toEqual(expected)
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.intent.mock.calls[0][0].questions).toHaveProperty('read_scope')
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.resolveModel).not.toHaveBeenCalled()
  })

  it('selects the correspondence bundle and optional sources in the same Jev call', async () => {
    const content = 'Summarize correspondence with Ludolf Schallmoser.'
    mocks.request.mockResolvedValueOnce({ content, created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockResolvedValueOnce({ status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'needs_full_loop', confidence: 0.99 },
      read_scope: { type: 'choice', choice: 'person_correspondence', confidence: 0.99 },
      read_calendar: { type: 'choice', choice: 'not_requested', confidence: 0.99 },
      read_notes: { type: 'choice', choice: 'not_requested', confidence: 0.99 },
      [`read_target_${content.indexOf('Ludolf')}`]: { type: 'choice', choice: 'person', confidence: 0.99 },
      [`read_target_${content.indexOf('Schallmoser')}`]: { type: 'choice', choice: 'person', confidence: 0.99 },
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })).toEqual({
      kind: 'needs_data', read_bundle_required: true, read_bundle: { purpose: 'person', calendar_requested: false,
        notes_requested: false, targets: [{ kind: 'person', name: 'Ludolf Schallmoser', honorific_prefix: [], post_nominals: [], display_name: 'Ludolf Schallmoser' }] },
    })
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.intent.mock.calls[0][0].questions).toHaveProperty('read_calendar')
    expect(mocks.intent.mock.calls[0][0].questions).toHaveProperty('read_notes')
  })

  it('returns source-literal topics from the same Jev call, without waiting for Utility', async () => {
    const content = 'Mache ein PDF mit allen Punkten zu LKV und ASMÖ die noch offen sind'
    mocks.request.mockResolvedValueOnce({ content, created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockResolvedValueOnce({ status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'needs_full_loop', confidence: 0.99 },
      read_scope: { type: 'choice', choice: 'broad_source_inventory', confidence: 0.99 },
      [`read_target_${content.indexOf('LKV')}`]: { type: 'choice', choice: 'topic', confidence: 0.99 },
      [`read_target_${content.indexOf('ASMÖ')}`]: { type: 'choice', choice: 'topic', confidence: 0.99 },
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })).toEqual({
      kind: 'needs_data', read_bundle_required: true,
      read_bundle: { purpose: 'open_work', targets: [{ kind: 'topic', name: 'LKV' }, { kind: 'topic', name: 'ASMÖ' }] },
    })
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('keeps a confident direct-text greeting on Lean even if the extra scope choice is spurious', async () => {
    mocks.request.mockResolvedValueOnce({ content: 'Hallo', created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockResolvedValueOnce({ status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'direct_text', confidence: 0.95 },
      read_scope: { type: 'choice', choice: 'broad_source_inventory', confidence: 0.99 },
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })).toMatchObject({ kind: 'lean_ready' })
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.resolveModel).not.toHaveBeenCalled()
  })

  it.each([
    'Erstelle ein PDF mit einer Tabelle für diese Werte: A 1, B 2.',
    'Speichere diese Zahlen als Excel-Datei und hänge sie an.',
    'Schicke Jörg diese Nachricht.',
  ])('hands tool requests to the canonical full loop before the no-tool writer: %s', async content => {
    mocks.request.mockResolvedValueOnce({ content, created_at: input.turnCreatedAt, has_context_references: false })
    mocks.intent.mockResolvedValueOnce({ status: 'completed', answers: {
      execution_path: { type: 'choice', choice: 'needs_full_loop', confidence: 0.99 },
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, deferWriter: true })).toEqual({ kind: 'needs_data' })
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.intent.mock.calls[0][0].state.current_request).toBe(content)
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.resolveModel).not.toHaveBeenCalled()
  })

  it('does not treat the legacy owner-data-only judgment or receipt as permission to run the writer', async () => {
    mocks.intent.mockResolvedValueOnce({ status: 'completed', answers: {
      owner_data: { type: 'choice', choice: 'no_owner_data', confidence: 1 },
    } })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    const oldState = mocks.intent.mock.calls[0][0].state
    mocks.intent.mockClear()
    const legacyHash = createHash('sha256').update(JSON.stringify(oldState)).digest('hex')
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input,
      candidate: { kind: 'lean_ready', conversation_hash: legacyHash } })).toEqual({ kind: 'needs_data' })
    expect(mocks.intent).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('defines inline-text eligibility separately from tool execution and lets the writer hand back', async () => {
    mocks.generate.mockResolvedValueOnce({ stop_reason: 'final', final_text: 'KIND: needs_data', final_message: { tool_calls: [] } })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    const question = mocks.intent.mock.calls[0][0].questions.execution_path
    expect(question.instructions).toContain('without any tool, lookup or action')
    expect(question.criteria.direct_text).toContain('No tool execution')
    expect(question.criteria.needs_full_loop).toContain('even with all input supplied')
    expect(question.criteria.needs_full_loop).toContain('PDF')
    expect(mocks.generate.mock.calls[0][0].messages[0].content).toContain('rather than claiming SARA cannot')
  })

  it('rebinds to the exact saved per-turn model and declines a mismatch', async () => {
    mocks.readTurnModel.mockResolvedValueOnce('tokenplan/deepseek-v4.1-flash')
    mocks.resolveModel.mockResolvedValueOnce({ model: 'deepseek-v4.1-flash', provider: 'openai', provider_name: 'OpenAI', selection_model: 'tokenplan/deepseek-v4.1-flash', modelMaxOutputTokens: 64000, maxTokens: null })
    const selectorCapability = { model: 'tokenplan/deepseek-v4.1-flash', provider: 'openai', protocol: 'openai_responses', supportsThinking: true }
    mocks.getCapability.mockReturnValueOnce(selectorCapability)
    mocks.hydrateCapability.mockResolvedValueOnce({ capability: { ...selectorCapability, supportsThinking: false, maxOutputTokens: 64000 }, observedSeesImages: null })
    mocks.resolveProfile.mockResolvedValueOnce({ profile: { model: 'qwen3.8-flash', max_tokens: 500 }, warnings: [] })
    mocks.generate.mockResolvedValueOnce({ stop_reason: 'final', final_text: 'KIND: answer\nNoch böser: ...', final_message: { tool_calls: [] }, trace_id: 'writer-trace', provider: 'openai', model: 'deepseek-v4.1-flash' })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toMatchObject({ kind: 'answer', model: 'deepseek-v4.1-flash' })
    expect(mocks.hydrateCapability).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'OpenAI', nativeModel: 'deepseek-v4.1-flash', capability: expect.objectContaining({ maxOutputTokens: 64000 }),
    }), expect.anything())
    expect(mocks.rebind).toHaveBeenCalledWith(expect.objectContaining({
      model: 'tokenplan/deepseek-v4.1-flash', capability: expect.objectContaining({ supportsThinking: false }),
    }))

    vi.clearAllMocks()
    mocks.request.mockResolvedValue({ content: 'Böser! :-D', created_at: input.turnCreatedAt, has_context_references: false })
    mocks.bounds.mockResolvedValue([]); mocks.conversation.mockResolvedValue(history.map((message, index) => ({ id: String(index), ...message })))
    mocks.owner.mockResolvedValue({ ownerPrefix: 'Owner text.' }); mocks.behavior.mockResolvedValue({ instruction: { effective_text: 'Shared personality.' } })
    mocks.intent.mockResolvedValue({ status: 'completed', trace_id: 'jev', answers: { execution_path: { type: 'choice', choice: 'direct_text', confidence: 0.95 } } })
    mocks.readTurnModel.mockResolvedValue('qwen3.8-flash')
    mocks.resolveModel.mockResolvedValue({ model: 'different-model', maxTokens: null })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('hands back when history is hidden or the fresh message references attachments', async () => {
    mocks.bounds.mockResolvedValueOnce([{ id: 'hidden', ai_context_enabled: false }])
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    expect(mocks.intent).not.toHaveBeenCalled()
    mocks.request.mockResolvedValueOnce({ content: 'Summarize this file.', created_at: input.turnCreatedAt, has_context_references: true })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    expect(mocks.intent).not.toHaveBeenCalled()
  })

  it.each([false, true])('publishes writer progress only after the source fence and ignores status-only failure=%s', async failProgress => {
    const source = vi.fn(async () => {})
    const onWriterStart = vi.fn(async ({turnCreatedAt}) => {
      expect(turnCreatedAt).toBe(input.turnCreatedAt)
      expect(source).toHaveBeenCalledTimes(2)
      expect(mocks.generate).not.toHaveBeenCalled()
      if (failProgress) throw new Error('diagnostic unavailable')
    })
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, beforeDispatch: source, onWriterStart })).toMatchObject({kind:'answer'})
    expect(onWriterStart).toHaveBeenCalledOnce()
    expect(mocks.generate).toHaveBeenCalledOnce()
  })

  it.each([
    ['KIND: answer\nHallihallo!', 'answer'],
    ['KIND: needs_data', 'needs_data'],
    ['Hallihallo! Ohne Marker bleibt die vollständige Antwort erhalten.', 'answer'],
  ])('accepts explicit KIND or a completed marker-free answer: %s', async (text, kind) => {
    mocks.generate.mockResolvedValueOnce({ stop_reason: 'final', final_text: text,
      final_message: { tool_calls: [] }, provider: 'deepseek', model: 'deepseek-flash', trace_id: 'raw-capture-trace' })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toMatchObject({ kind })
    expect(mocks.generate).toHaveBeenCalledOnce()
  })

  it.each(['KIND: unknown\nprivate prose', 'KIND: needs_data\nprivate prose'])('declines invalid KIND output without exposing it: %s', async text => {
    mocks.generate.mockResolvedValue({ stop_reason: 'final', final_text: text,
      final_message: { tool_calls: [] }, provider: 'deepseek', trace_id: 'raw-capture-trace' })
    const onAnswerReady = vi.fn(async () => {})
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, onAnswerReady })).toEqual({ kind: 'unavailable' })
    expect(onAnswerReady).not.toHaveBeenCalled()
  })

  it('keeps literal transport tags inside valid answer text unchanged', async () => {
    mocks.generate.mockResolvedValueOnce({ stop_reason: 'final', final_text: 'KIND: answer\nDas Tag </parameter> gehört zum Beispiel.',
      final_message: { tool_calls: [] }, provider: 'deepseek' })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toMatchObject({kind:'answer',text:'Das Tag </parameter> gehört zum Beispiel.'})
  })

  it('logs protected-capture pointers, never raw answer prose, for both unusable attempts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const body = 'KIND: unknown\nprivate malformed answer'
    const response = { stop_reason: 'final', final_text: body, final_message: { tool_calls: [] },
      provider: 'deepseek', model: 'deepseek-flash', trace_id: 'capture-trace' }
    mocks.generate.mockImplementation(async options => { await options.on_response_ready(response); return response })
    const onAnswerReady = vi.fn(async () => {})
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input, runId:'run-current', onAnswerReady })).toEqual({kind:'unavailable'})
    expect(onAnswerReady).not.toHaveBeenCalled()
    expect(mocks.generate).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith('[Chat lean reply]', expect.objectContaining({
      error_code:'LEAN_WRITER_INVALID_OUTPUT',trace_id:'capture-trace',run_id:'run-current',
      response_chars:body.length,response_sha256:createHash('sha256').update(body).digest('hex'),
    }))
    expect(JSON.stringify(warn.mock.calls)).not.toContain(body)
  })

  it('withholds the lean answer when MAIN requests data or output is empty', async () => {
    mocks.generate.mockResolvedValueOnce({ stop_reason: 'final', final_text: 'KIND: needs_data', final_message: { tool_calls: [] } })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    mocks.generate.mockResolvedValue({ stop_reason: 'final', final_text: '   ', final_message: { tool_calls: [] } })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'unavailable' })
  })

  it('keeps a visible plaintext answer with Unicode and Markdown unchanged', async () => {
    const text = 'Hallo Fabian! Vollständige Antwort 🙂 mit **Fett**.'
    const response = { stop_reason: 'final', final_text: 'KIND: answer\n' + text,
      final_message: { tool_calls: [] }, provider: 'deepseek', model: 'deepseek-flash', trace_id: 'complete-text' }
    mocks.generate.mockImplementationOnce(async options => {
      await options.on_stream_delta({ type: 'start', attemptId: 'attempt-1' })
      await options.on_stream_delta({ type: 'content', text: response.final_text })
      await options.on_response_ready(response)
      return response
    })
    const onAnswerReady = vi.fn(async () => {})
    expect(await tryGenerateLeanChatReply(makeDb(), { ...input,
      onStreamDelta: async delta => delta.type === 'content', onAnswerReady })).toMatchObject({ kind: 'answer', text })
    expect(onAnswerReady).toHaveBeenCalledOnce()
    expect(mocks.generate).toHaveBeenCalledOnce()
  })

  it.each(['', '   \n  '])('retries an invisible unusable final output once on the same input: %j', async bad => {
    mocks.generate.mockResolvedValueOnce({ stop_reason: 'final', final_text: bad, final_message: { tool_calls: [] } })
      .mockResolvedValueOnce({ stop_reason: 'final', final_text: 'KIND: answer\nHallo!',
        final_message: { tool_calls: [] }, trace_id: 'second-answer', provider: 'deepseek', model: 'deepseek-flash' })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toMatchObject({ kind: 'answer', text: 'Hallo!' })
    expect(mocks.generate).toHaveBeenCalledTimes(2)
    const [first, second] = mocks.generate.mock.calls.map(call => call[0])
    expect(second.messages).toBe(first.messages)
    expect(second.resolved_profile).toBe(first.resolved_profile)
    expect(first).not.toHaveProperty('response_format')
    expect(second).not.toHaveProperty('response_format')
    expect(second.fallback_model).toBe(first.fallback_model)
  })

  it('revalidates the source before the output retry and does not call again after authority changed', async () => {
    mocks.generate.mockImplementationOnce(async () => {
      mocks.membership.mockResolvedValue(null)
      return { stop_reason: 'final', final_text: '  ', final_message: { tool_calls: [] } }
    })
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    expect(mocks.generate).toHaveBeenCalledOnce()
  })

  it('rechecks the egress fence before each call and never writes after cancellation', async () => {
    const stopped = new Error('turn stopped')
    const beforeDispatch = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(stopped)
    await expect(tryGenerateLeanChatReply(makeDb(), { ...input, beforeDispatch })).rejects.toBe(stopped)
    expect(mocks.intent).toHaveBeenCalledOnce()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it.each(['no_ai_usage', 'deleted_at'])('rechecks %s after loading and before Jev egress', async field => {
    mocks.bounds.mockResolvedValueOnce(history.map((_, index) => ({ id: String(index), ai_context_enabled: true })))
    mocks.bounds.mockResolvedValueOnce(history.map((_, index) => ({ id: String(index), ai_context_enabled: true,
      ...(index === 2 ? { [field]: field === 'deleted_at' ? new Date() : true } : {}) })))
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    expect(mocks.conversation).toHaveBeenCalledOnce()
    expect(mocks.intent).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it.each(['no_ai_usage', 'deleted_at'])('declines the lean path if a prior message has %s', async field => {
    mocks.bounds.mockResolvedValueOnce(history.map((_, index) => ({
      id: String(index), ai_context_enabled: true,
      ...(index === 2 ? { [field]: field === 'deleted_at' ? new Date() : true } : {}),
    })))
    expect(await tryGenerateLeanChatReply(makeDb(), input)).toEqual({ kind: 'needs_data' })
    expect(mocks.conversation).not.toHaveBeenCalled()
    expect(mocks.intent).not.toHaveBeenCalled()
  })

describe('Lean streamed visibility boundary', () => {
  it('wires provider streaming only for a server-owned consumer and supplies the source guard', async () => {
    const delivered = vi.fn(async () => false)
    const result = await tryGenerateLeanChatReply(makeDb(), { ...input, onStreamDelta: delivered })
    expect(result.kind).toBe('answer')
    const request = mocks.generate.mock.calls[0]![0]
    expect(request.stream).toBe(true)
    await request.on_stream_delta({ type: 'start', attemptId: 'attempt' })
    expect(delivered).toHaveBeenCalledWith({ type: 'start', attemptId: 'attempt' }, expect.any(Function))
  })
  it.each(['transport', 'needs_data'])('never hands back after visible text and later %s', async failure => {
    mocks.generate.mockImplementation(async request => {
      await request.on_stream_delta({ type: 'start', attemptId: 'attempt' })
      await request.on_stream_delta({ type: 'content', text: 'KIND: answer\npublic prefix' })
      if (failure === 'transport') throw new Error('transport ended')
      return { stop_reason: 'final', final_text: 'KIND: needs_data', final_message: { tool_calls: [] },
        trace_id: 'trace', provider: 'deepseek', model: 'deepseek-flash' }
    })
    const onStreamDelta = vi.fn(async (_delta, assertSource) => { await assertSource(); return true })
    await expect(tryGenerateLeanChatReply(makeDb(), { ...input, onStreamDelta })).rejects.toMatchObject({
      name: 'ProviderVisiblePartialError',
    })
    expect(mocks.generate).toHaveBeenCalledOnce()
  })
})

})


describe('authorized conversation excludes internal understanding snapshots', () => {
  function fixture(change: Record<string, unknown> = {}, viewer = input.userId, replyChange: Record<string, unknown> = {}) {
    const rows = [
      {id:'source-message',role:'user',semantic_type:'plain',ai_context_enabled:true,
        content:'Merk dir: TEST X nutzt Klaviyo.',...change},
      {id:'internal-snapshot',role:'assistant',semantic_type:'understanding',ai_context_enabled:false,
        content:'Internal understanding snapshot; never model conversation.'},
      {id:'visible-reply',role:'assistant',semantic_type:'plain',ai_context_enabled:true,
        content:'Gemerkt: TEST X nutzt Klaviyo.',...replyChange},
    ]
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({executeQuery:async (query:CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('from "chat_threads"')) return {rows:[{owner_user_id:input.userId,visibility:'private',is_archived:false}]}
      if (query.sql.includes('from "user_roles"')) return {rows:[{role:'user'}]}
      if (!query.sql.includes('from "chat_messages" as "message"')) throw new Error('Unexpected query')
      // Emulate this SQL predicate on the mixed user-visible/internal fixture. Both passes
      // must apply it; dropping it from either query reproduces the real null-history failure.
      const selected=query.sql.includes("message.semantic_type IS DISTINCT FROM 'understanding'")
        ? rows.filter(row=>!(row.role==='assistant'&&row.semantic_type==='understanding')) : rows
      return {rows:selected.map(row=>({...row,thread_visibility:'private',thread_owner_user_id:input.userId}))}
    }}) as never
    const db=new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
      createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
    return {db,queries,scope:{...input,userId:viewer}}
  }

  it('returns the actual remembered statement and visible reply despite a non-AI internal snapshot', async () => {
    const {db,scope}=fixture()
    try {
      expect(await readAuthorizedConversation(db,scope,input.turnCreatedAt,input.userMessageId)).toEqual({
        ids:['source-message','visible-reply'],messages:[
          {role:'user',content:'Merk dir: TEST X nutzt Klaviyo.'},
          {role:'assistant',content:'Gemerkt: TEST X nutzt Klaviyo.'},
        ]})
    } finally {await db.destroy()}
  })

  it('retains authorized legacy assistant replies without a semantic type', async () => {
    const {db,scope}=fixture({},input.userId,{semantic_type:null})
    try {
      const conversation=await readAuthorizedConversation(db,scope,input.turnCreatedAt,input.userMessageId)
      expect(conversation?.ids).toEqual(['source-message','visible-reply'])
      expect(conversation?.messages[1]?.content).toBe('Gemerkt: TEST X nutzt Klaviyo.')
    } finally {await db.destroy()}
  })

  it.each([{ai_context_enabled:false},{no_ai_usage:true},{semantic_type:'understanding',ai_context_enabled:false}])(
    'still denies withheld user conversation before reading any body: %j', async change => {
      const {db,scope,queries}=fixture(change)
      try {
        expect(await readAuthorizedConversation(db,scope,input.turnCreatedAt,input.userMessageId)).toBeNull()
        expect(queries.some(query=>query.sql.split(' from ')[0]!.includes('"message"."content"'))).toBe(false)
      } finally {await db.destroy()}
    })

  it('keeps a foreign private conversation inaccessible', async () => {
    const {db,scope,queries}=fixture({},'another-user')
    try {
      expect(await readAuthorizedConversation(db,scope,input.turnCreatedAt,input.userMessageId)).toBeNull()
      expect(queries.some(query=>query.sql.includes('from "chat_messages"'))).toBe(false)
    } finally {await db.destroy()}
  })
})
