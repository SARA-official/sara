import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveRuntimeProfile } from '../../../ai-runtime/RuntimeProfileResolverFacade'
import { agentRuntimeService } from '../../../services/AgentRuntimeService'
import { readProactiveBinding } from '../../../services/ProactivePolicy'
import { TenantEffectiveAISettingsResolver } from '../../../services/TenantEffectiveAISettingsResolver'
import { readChatTurnModel } from '../../../services/chat/ChatTurnLifecycleService'
import { resolveRunSettings } from '../sources/shared/runSettings'
import { prepareLoopBootstrap } from './loopBootstrap'
import { refreshLoopContext, resolveSourceRuntime } from './loopLifecycle'

vi.mock('../../../ai-runtime/RuntimeProfileResolverFacade', () => ({ resolveRuntimeProfile: vi.fn() }))
vi.mock('../../../services/AgentRuntimeService', () => ({
  agentRuntimeService: { resolveAgentModelRuntimeForUser: vi.fn() },
}))
vi.mock('../../../services/ProactivePolicy', async importOriginal => ({
  ...await importOriginal<typeof import('../../../services/ProactivePolicy')>(),
  readProactiveBinding: vi.fn(),
}))
vi.mock('../../../services/chat/ChatTurnLifecycleService', async importOriginal => ({
  ...await importOriginal<typeof import('../../../services/chat/ChatTurnLifecycleService')>(),
  readChatTurnModel: vi.fn(),
}))
vi.mock('../sources', () => ({ getCanonicalAgentSourceAdapter: () => ({}) }))
vi.mock('./loopLifecycle', async importOriginal => ({
  ...await importOriginal<typeof import('./loopLifecycle')>(),
  refreshLoopContext: vi.fn(),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = 'agent'
const requestedByUserId = 'requester'
const threadId = 'thread'
const chatSourceMessageId = 'message'
const stopAfterUsage = new Error('test reached capability read')
const modelSelection = vi.mocked(readChatTurnModel)
const modelRuntime = vi.mocked(agentRuntimeService.resolveAgentModelRuntimeForUser)
const contextLoad = vi.mocked(refreshLoopContext)

function setup() {
  const usageRead = vi.fn().mockResolvedValue(undefined)
  const usageQuery = {
    leftJoin: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    executeTakeFirst: usageRead,
  }
  const db = {
    selectFrom(table: string) {
      if (table === 'ai_provider_attempt as attempt') return usageQuery
      if (table === 'model_capability_observation') throw stopAfterUsage
      throw new Error(`Unexpected table in bootstrap test: ${table}`)
    },
  } as unknown as Parameters<typeof prepareLoopBootstrap>[0]['db']
  const input = {
    tenantId, agentId, requestedByUserId, chatSourceMessageId, chatThreadId: threadId,
    sourceType: 'chat', source: 'manual', versionId: 'canonical',
    triggerId: null, reason: 'test', overrideVersionId: null,
  } as const
  const timings: Record<string, number> = {}
  const start = () => prepareLoopBootstrap({
    input, db, sourceRuntime: resolveSourceRuntime(input), runSettings: resolveRunSettings('chat'),
    turnRuntimeTimings: timings, loopEnteredAt: Date.now(),
  })
  return { db, start, timings, usageRead }
}

describe('chat loop bootstrap startup reads', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(readProactiveBinding).mockResolvedValue(null)
    vi.mocked(resolveRuntimeProfile).mockResolvedValue(null)
    vi.spyOn(TenantEffectiveAISettingsResolver.prototype, 'resolveAIRuntimeSettings')
      .mockRejectedValue(new Error('no fallback settings in fixture'))
    modelRuntime.mockResolvedValue({
      source: 'settings_standard', user_id: requestedByUserId,
      provider: 'openai', provider_name: 'openai', model: 'gpt-4.1-mini',
      apiKey: 'fixture', baseURL: 'https://example.test', maxTokens: null,
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('marks successful adoption after reading both early results for the same principal', async () => {
    const { start, timings, usageRead } = setup()
    modelSelection.mockResolvedValueOnce(null)
    contextLoad.mockImplementationOnce(async () => {
      expect(modelSelection).toHaveBeenCalledTimes(1)
      expect(usageRead).toHaveBeenCalledTimes(1)
      expect(modelRuntime).not.toHaveBeenCalled()
      return { thread: { id: threadId }, principal: { authUserId: requestedByUserId, profileId: null } }
    })

    await expect(start()).rejects.toBe(stopAfterUsage)

    expect(timings['turn.start.runtime_prefetch_used']).toBe(1)
    expect(modelSelection).toHaveBeenCalledTimes(1)
    expect(usageRead).toHaveBeenCalledTimes(1)
  })

  it('discards the early reads when the loaded principal differs', async () => {
    const { db, start, timings, usageRead } = setup()
    const activeUserId = 'actual-auth-user'
    const ignored = new Error('discarded usage read failed')
    modelSelection.mockResolvedValueOnce('discarded-model').mockResolvedValueOnce(null)
    usageRead.mockRejectedValueOnce(ignored)
    contextLoad.mockImplementationOnce(async () => {
      expect(modelSelection).toHaveBeenCalledWith(db, tenantId, threadId, chatSourceMessageId)
      expect(usageRead).toHaveBeenCalledTimes(1)
      return { thread: { id: threadId }, principal: { authUserId: activeUserId, profileId: null } }
    })

    await expect(start()).rejects.toBe(stopAfterUsage)

    expect(timings['turn.start.runtime_prefetch_used']).toBe(0)
    expect(modelSelection).toHaveBeenCalledTimes(2)
    expect(modelRuntime).toHaveBeenCalledWith(tenantId, agentId, activeUserId, null)
    expect(usageRead).toHaveBeenCalledTimes(2)
  })

  it('starts no early reads for a Proactive-bound turn', async () => {
    const { start, usageRead } = setup()
    const model = 'proactive-model'
    const runtimeError = new Error('test reached the original runtime call')
    modelRuntime.mockRejectedValueOnce(runtimeError)
    vi.mocked(readProactiveBinding).mockResolvedValueOnce({
      userId: requestedByUserId,
      settings: {} as NonNullable<Awaited<ReturnType<typeof readProactiveBinding>>>['settings'],
      agentLoopVersion: 'canonical',
    })
    contextLoad.mockImplementationOnce(async () => {
      expect(modelSelection).not.toHaveBeenCalled()
      expect(modelRuntime).not.toHaveBeenCalled()
      expect(usageRead).not.toHaveBeenCalled()
      return { thread: { id: threadId }, proactive_snapshot: { model } }
    })

    await expect(start()).rejects.toBe(runtimeError)

    expect(modelSelection).not.toHaveBeenCalled()
    expect(modelRuntime).toHaveBeenCalledWith(tenantId, agentId, requestedByUserId, model)
  })

  it('surfaces the model-selection failure at its original place', async () => {
    const { start, usageRead } = setup()
    const selectionError = new Error('model selection failed')
    modelSelection.mockRejectedValueOnce(selectionError)
    usageRead.mockRejectedValueOnce(new Error('usage also failed'))
    contextLoad.mockImplementationOnce(async () => {
      expect(modelSelection).toHaveBeenCalledTimes(1)
      expect(usageRead).toHaveBeenCalledTimes(1)
      return { thread: { id: threadId } }
    })

    await expect(start()).rejects.toBe(selectionError)

    expect(modelRuntime).not.toHaveBeenCalled()
    expect(resolveRuntimeProfile).not.toHaveBeenCalled()
  })
})
