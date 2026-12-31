import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderClientDispatcher } from '../../ai-runtime/gateway/ProviderClientDispatcher'
import { AIBudgetExceededError } from '../../ai-runtime/usage/budget'
import { testResolvedProfile } from '../../ai-runtime/testHelpers'
import type { ProviderAttemptStart } from '../../ai-runtime/usage/providerAttempt'
import type { EvidenceResearchChildBinding } from '../../ai-employees/canonical/subprocess/contracts'
import * as aiService from '../AIService'
import { EvidenceResearchModelRuntime } from './EvidenceResearchModelRuntime'
import { ModelEvidenceResearchAnswerSynthesizer } from './EvidenceResearchModelStages'

const TENANT_ID = '018f08d8-4c8f-7ff0-a33c-3e697eb752c7'
const ACTOR_USER_ID = 'd373b755-19e7-4ace-b087-14fa3ad78f0e'
const AGENT_ID = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3815'
const DISPATCH_ID = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3816'
const CREDENTIAL_ID = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3814'
const resolveWorkload = vi.hoisted(() => vi.fn())
const resolveProfile = vi.hoisted(() => vi.fn())
const readSettings = vi.hoisted(() => vi.fn())
const dispatcher = vi.hoisted(() => ({ current: undefined as unknown }))

vi.mock('../../config/database', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../config/env', async importOriginal => ({
  ...await importOriginal<typeof import('../../config/env')>(), env: {},
}))

vi.mock('../../ai-runtime/workloads', () => ({
  getAIWorkloadDefinition: vi.fn(() => ({ default_max_tokens: 256 })),
  persistentAIWorkloadResolver: { resolve: resolveWorkload },
  PersistentAIWorkloadResolver: class { resolve = resolveWorkload },
}))

vi.mock('../ProviderEgressPolicyService', () => ({
  providerEgressPolicyService: { resolveForTenant: vi.fn(async () => null) },
}))

vi.mock('../../ai-runtime/profiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai-runtime/profiles')>()),
  runtimeProfileResolver: { resolve: resolveProfile },
}))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: class {
    resolveAIRuntimeSettings = readSettings
    static forDatabase() { return { resolveAIRuntimeSettings: readSettings } }
  },
}))
vi.mock('../../ai-runtime/gateway/capturingProviderClientDispatcher', () => ({
  createProviderClientDispatcher: () => dispatcher.current,
}))
vi.mock('../../ai-runtime/usage/providerKeyIssue', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-runtime/usage/providerKeyIssue')>(), emitProviderFailure: vi.fn(),
}))

function runtimeInput() {
  return {
    workload: 'evidence_research.planning' as const,
    tenantId: TENANT_ID,
    actorUserId: ACTOR_USER_ID,
    requestId: 'research-request-1',
  }
}

function controlledDispatcher(
  mode: 'billing' | 'invalid' | 'budget-denied' | 'coverage-denied' | 'both-fail' = 'billing'
) {
  const sentModels: string[] = []
  const starts: ProviderAttemptStart[] = []
  const resolveCredential = vi.fn(
    async (input: { model: string; userId: string | null; agentId?: string | null }) => ({
      tenant_id: TENANT_ID,
      user_id: input.userId,
      source: 'operation_override' as const,
      provider: 'openai' as const,
      provider_name: input.model === 'qwen3.8-flash' ? 'qwen' : 'deepseek',
      model: input.model,
      credentialId: CREDENTIAL_ID,
      apiKey: 'test-provider-key',
      baseURL: 'https://provider.example/v1',
      maxTokens: 64,
      ignored_models: [],
    })
  )
  dispatcher.current = new ProviderClientDispatcher({
    credentialResolver: { resolveCredentialForModel: resolveCredential },
    ledger: {
      start: async (attempt) => {
        starts.push(attempt)
        return { attemptId: attempt.attemptId, duplicate: false }
      },
      finish: async () => ({ duplicate: false }),
    },
    budgetRequired: () => mode === 'coverage-denied',
    runtimeIdentity: () => ({ runtimeEnvironment: 'test', processName: 'unit-test' }),
    capacityAdmission: {
      acquire: async () => ({
        admitted: true,
        bypassed: true,
        waitMs: 0,
        release: async () => undefined,
      }),
    },
    egressPolicyResolver: { resolveForTenant: async () => null },
    budget: {
      reserve: async () => {
        if (mode === 'budget-denied') throw new AIBudgetExceededError()
        return {
          configured: false,
          mode: 'observe/warn',
          enforcementActive: false,
          wouldBlock: false,
          quality: 'unconfigured',
          reservations: [],
        }
      },
      settleActual: async () => [],
      retainUnknownLiability: async () => [],
      releaseNotDelivered: async () => [],
      expireStale: async () => 0,
    },
    fetchProvider: async (_url, request) => {
      const model = JSON.parse(String(request.body)).model
      sentModels.push(model)
      if (mode === 'invalid') return new Response('invalid JSON', { status: 200 })
      if (model === 'deepseek-v4-flash' || mode === 'both-fail')
        return new Response('{"error":{"message":"billing unavailable"}}', { status: 402 })
      return new Response(
        JSON.stringify({
          choices: [
            { finish_reason: 'stop', message: { role: 'assistant', content: 'research answer' } },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      )
    },
  })
  return { sentModels, starts, resolveCredential }
}

describe('EvidenceResearchModelRuntime accounted profile transport', () => {
  beforeEach(() => {
    resolveWorkload.mockReset().mockResolvedValue({
      execution: {
        tenant_id: TENANT_ID,
        user_id: ACTOR_USER_ID,
        provider: 'openai',
        provider_name: 'deepseek',
        model: 'deepseek-v4-flash',
        credentialId: CREDENTIAL_ID,
        apiKey: 'test-provider-key',
        baseURL: 'https://provider.example/v1',
        maxTokens: 64,
        ignored_models: [],
      },
      metadata: { runtime_key: 'canonical_agent.chat' },
    })
    resolveProfile.mockReset().mockResolvedValue(
      testResolvedProfile(
        {
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          protocol: 'deepseek_chat_completions',
          max_tokens: 64,
        },
        {
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          protocol: 'deepseek_chat_completions',
        }
      )
    )
    readSettings.mockReset().mockResolvedValue({ fallbackModel: 'qwen3.8-flash' })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('runs planning through one 402 primary attempt and the configured fallback', async () => {
    const harness = controlledDispatcher()
    const ai = await new EvidenceResearchModelRuntime().create(runtimeInput())
    const result = await ai.chatCompletionWithTools({
      systemPrompt: 'Plan retrieval.',
      messages: [{ role: 'user', content: 'find evidence' }],
      tools: [{ name: 'submit_plan', description: 'Plan', inputSchema: { type: 'object' } }],
      requiredToolName: 'submit_plan',
    })
    expect(result.content).toBe('research answer')
    expect(harness.sentModels).toEqual(['deepseek-v4-flash', 'qwen3.8-flash'])
    expect(harness.starts.map((attempt) => attempt.workload)).toEqual([
      'evidence_research.planning',
      'evidence_research.planning',
    ])
    expect(harness.starts[1]).toMatchObject({
      actorUserId: ACTOR_USER_ID,
      parentAttemptId: harness.starts[0].attemptId,
    })
    expect(readSettings).toHaveBeenCalledWith(TENANT_ID)
    expect(resolveProfile).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: ACTOR_USER_ID,
      agentId: undefined,
      runtimeKey: 'canonical_agent.chat',
    })
  })

  it('uses the same accounted profile path for no-tool completions', async () => {
    const harness = controlledDispatcher()
    const ai = await new EvidenceResearchModelRuntime().create(runtimeInput())
    await expect(
      ai.chatCompletion([{ role: 'user', content: 'summarize' }])
    ).resolves.toMatchObject({ content: 'research answer' })
    expect(harness.sentModels).toEqual(['deepseek-v4-flash', 'qwen3.8-flash'])
  })

  it('keeps a successfully answering fallback for later contract repair in the same instance', async () => {
    const harness = controlledDispatcher()
    const ai = await new EvidenceResearchModelRuntime().create(runtimeInput())
    await ai.chatCompletion([{ role: 'user', content: 'first contract' }])
    await ai.chatCompletion([{ role: 'user', content: 'repair delivered contract' }])
    expect(harness.sentModels).toEqual(['deepseek-v4-flash', 'qwen3.8-flash', 'qwen3.8-flash'])
    expect(harness.starts.map((attempt) => attempt.requestedModel)).toEqual(harness.sentModels)
  })

  it('does not repeat a primary that is already the configured fallback', async () => {
    readSettings.mockResolvedValue({ fallbackModel: 'deepseek-v4-flash' })
    const harness = controlledDispatcher()
    const ai = await new EvidenceResearchModelRuntime().create(runtimeInput())
    await expect(ai.chatCompletion([{ role: 'user', content: 'summarize' }])).rejects.toMatchObject(
      { code: 'PROVIDER_HTTP_ERROR', httpStatus: 402 }
    )
    expect(harness.sentModels).toEqual(['deepseek-v4-flash'])
  })

  it('does not fail over a noneligible invalid response', async () => {
    const harness = controlledDispatcher('invalid')
    const ai = await new EvidenceResearchModelRuntime().create(runtimeInput())
    await expect(ai.chatCompletion([{ role: 'user', content: 'summarize' }])).rejects.toMatchObject(
      { code: 'PROVIDER_RESPONSE_INVALID' }
    )
    expect(harness.sentModels).toEqual(['deepseek-v4-flash'])
  })

  it('keeps a budget refusal ahead of egress and does not fail over', async () => {
    const harness = controlledDispatcher('budget-denied')
    const ai = await new EvidenceResearchModelRuntime().create(runtimeInput())
    await expect(
      ai.chatCompletion([{ role: 'user', content: 'summarize' }])
    ).rejects.toBeInstanceOf(AIBudgetExceededError)
    expect(harness.sentModels).toEqual([])
    expect(harness.starts).toHaveLength(1)
  })

  it('keeps the dispatcher deny case for an unattributed headless caller', async () => {
    const harness = controlledDispatcher()
    const ai = await new EvidenceResearchModelRuntime().create({
      ...runtimeInput(),
      actorUserId: null,
    })
    await expect(ai.chatCompletion([{ role: 'user', content: 'summarize' }])).rejects.toThrow(
      'Provider call requires a user or an attributed headless run.'
    )
    expect(harness.sentModels).toEqual([])
    expect(harness.resolveCredential).not.toHaveBeenCalled()
  })

  it('stops the complete planning stage after the existing dispatcher exhausts both bindings', async () => {
    const harness = controlledDispatcher('both-fail')
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer({
      listSynthesisFindings: vi.fn().mockResolvedValue([]),
    })
    await expect(
      synthesizer.planRequest({
        ...runtimeInput(),
        actorUserId: ACTOR_USER_ID,
        researchRunId: 'research-1',
        request: { question: 'Find evidence.' },
        signal: new AbortController().signal,
      })
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILOVER_EXHAUSTED' })
    expect(harness.sentModels).toEqual(['deepseek-v4-flash', 'qwen3.8-flash'])
    expect(harness.starts).toHaveLength(2)
  })

  it('requires enforced provider-budget coverage before any provider request', async () => {
    const harness = controlledDispatcher('coverage-denied')
    const ai = await new EvidenceResearchModelRuntime().create(runtimeInput())
    await expect(ai.chatCompletion([{ role: 'user', content: 'summarize' }])).rejects.toMatchObject(
      { code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED' }
    )
    expect(harness.sentModels).toEqual([])
  })

  it('preserves native user attribution and the existing workload service principal', async () => {
    resolveWorkload.mockReset().mockResolvedValue({
      metadata: { runtime_key: 'canonical_agent.chat' },
      execution: {
        tenant_id: TENANT_ID,
        user_id: ACTOR_USER_ID,
        provider: 'openai',
        provider_name: 'openai',
        model: 'gpt-4.1',
        credentialId: CREDENTIAL_ID,
        apiKey: 'test-provider-key',
        baseURL: 'https://provider.example/v1',
        maxTokens: 64,
        ignored_models: [],
      },
    })
    const createAI = vi
      .spyOn(aiService, 'createProfiledAIService')
      .mockResolvedValue({} as unknown as aiService.AIService)

    await new EvidenceResearchModelRuntime().create({
      workload: 'evidence_research.frontier',
      tenantId: TENANT_ID,
      actorUserId: ACTOR_USER_ID,
      requestId: 'native-request-1',
    })

    expect(resolveWorkload).toHaveBeenCalledWith(
      expect.objectContaining({
        workload: 'evidence_research.frontier',
        tenantId: TENANT_ID,
        userId: ACTOR_USER_ID,
        maxTokens: 256,
        requestId: 'native-request-1',
      })
    )
    expect(resolveWorkload.mock.calls[0]?.[0]).not.toHaveProperty('agentId')
    expect(createAI).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        actorUserId: ACTOR_USER_ID,
        servicePrincipal: 'evidence-research-frontier',
        workload: 'evidence_research.frontier',
        maxTokens: 64,
        logicalRequestId: 'native-request-1',
      }),
      expect.objectContaining({
        runtimeContext: expect.objectContaining({ user_id: ACTOR_USER_ID, tenant_id: TENANT_ID }),
      })
    )
  })

  it('resolves bound children headlessly and attributes provider calls to the exact agent dispatch', async () => {
    const childBinding: EvidenceResearchChildBinding = {
      schema: 'sara.evidence-research.child-binding.v1',
      tenant_id: TENANT_ID,
      agent_id: AGENT_ID,
      dispatch_id: DISPATCH_ID,
      child_session_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3817',
      child_run_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3818',
      parent_session_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3819',
      parent_run_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3820',
      source_chat_turn_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3821',
      requested_by_user_id: ACTOR_USER_ID,
      capability_graph_snapshot_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3822',
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      data_scopes: ['email:read'],
      budget_reserved: {
        input_tokens: 100,
        output_tokens: 48,
        tool_calls: 5,
        cost_micros: 500,
      },
      deadline_at: '2026-10-06T12:00:00.000Z',
    }
    resolveWorkload.mockReset().mockResolvedValue({
      metadata: { runtime_key: 'canonical_agent.chat' },
      execution: {
        tenant_id: TENANT_ID,
        user_id: ACTOR_USER_ID,
        provider: 'openai',
        provider_name: 'deepseek',
        model: 'deepseek-v4-flash',
        credentialId: CREDENTIAL_ID,
        apiKey: 'test-provider-key',
        baseURL: 'https://provider.example/v1',
        maxTokens: 96,
        ignored_models: [],
      },
    })
    const harness = controlledDispatcher()
    const ai = await new EvidenceResearchModelRuntime().create({
      workload: 'evidence_research.frontier',
      tenantId: TENANT_ID,
      actorUserId: ACTOR_USER_ID,
      requestId: 'child-request-1',
      maximumOutputTokens: 80,
      childBinding,
    })

    expect(resolveWorkload).toHaveBeenCalledWith({
      workload: 'evidence_research.frontier',
      userId: null,
      agentId: AGENT_ID,
      tenantId: TENANT_ID,
      maxTokens: 48,
      requestId: `dispatch:${DISPATCH_ID}:child-request-1`,
    })
    await expect(
      ai.chatCompletion([{ role: 'user', content: 'summarize' }])
    ).resolves.toMatchObject({ content: 'research answer' })
    expect(harness.sentModels).toEqual(['deepseek-v4-flash', 'qwen3.8-flash'])
    expect(harness.resolveCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: null,
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
        maxTokens: 48,
      })
    )
    for (const attempt of harness.starts)
      expect(attempt).toMatchObject({
        tenantId: TENANT_ID,
        actorUserId: null,
        servicePrincipal: `agent:${AGENT_ID}`,
        agentId: AGENT_ID,
        runId: childBinding.child_run_id,
        workload: 'evidence_research.frontier',
        logicalRequestId: `dispatch:${DISPATCH_ID}`,
        requestMaxOutputTokens: 48,
      })
  })

  it('rejects malformed or cross-tenant child bindings before workload resolution', async () => {
    const childBinding: EvidenceResearchChildBinding = {
      schema: 'sara.evidence-research.child-binding.v1',
      tenant_id: TENANT_ID,
      agent_id: AGENT_ID,
      dispatch_id: DISPATCH_ID,
      child_session_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3817',
      child_run_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3818',
      parent_session_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3819',
      parent_run_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3820',
      source_chat_turn_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3821',
      requested_by_user_id: ACTOR_USER_ID,
      capability_graph_snapshot_id: '9d7570b1-4f1d-4eb3-b8df-f05adf5c3822',
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      data_scopes: ['email:read'],
      budget_reserved: {
        input_tokens: 100,
        output_tokens: 48,
        tool_calls: 5,
        cost_micros: 500,
      },
      deadline_at: '2026-10-06T12:00:00.000Z',
    }
    resolveWorkload.mockReset()
    const createAI = vi.spyOn(aiService, 'createProfiledAIService')
    const runtime = new EvidenceResearchModelRuntime()
    const baseInput = {
      workload: 'evidence_research.frontier' as const,
      tenantId: TENANT_ID,
      actorUserId: ACTOR_USER_ID,
      requestId: 'child-request-1',
      childBinding,
    }

    await expect(
      runtime.create({
        ...baseInput,
        childBinding: {
          ...childBinding,
          dispatch_id: 'not-a-uuid',
        } as unknown as EvidenceResearchChildBinding,
      })
    ).rejects.toThrow('Evidence Research child binding is invalid.')
    await expect(
      runtime.create({
        ...baseInput,
        tenantId: '20000000-0000-4000-8000-000000000001',
      })
    ).rejects.toThrow('Evidence Research child binding tenant does not match the workload tenant.')
    await expect(
      runtime.create({
        ...baseInput,
        childBinding: {
          ...childBinding,
          budget_reserved: { ...childBinding.budget_reserved, output_tokens: 0 },
        },
      })
    ).rejects.toThrow('Evidence Research child output-token reservation must be positive.')

    expect(resolveWorkload).not.toHaveBeenCalled()
    expect(createAI).not.toHaveBeenCalled()
  })
})

it.each([
  ['anchors','evidence_research.planning'],['plan','evidence_research.planning'],
  ['frontier','evidence_research.frontier'],['lead selection','evidence_research.frontier'],
  ['reduction','evidence_research.reduction'],['evaluation','evidence_research.evaluation'],['review','evidence_research.review'],
] as const)('leaves the thinking of the %s setter to its stored setting', async (_stage,workload) => {
  resolveWorkload.mockResolvedValueOnce({execution:{provider:'openai',provider_name:'tokenplan',model:'deepseek-v4-flash-0731',apiKey:'test-key',maxTokens:64},metadata:{runtime_key:'evidence_research'}})
  const create=vi.spyOn(aiService,'createProfiledAIService').mockResolvedValue({} as aiService.AIService)
  try {
    await new EvidenceResearchModelRuntime().create({workload,tenantId:TENANT_ID,actorUserId:ACTOR_USER_ID,requestId:'TEST stored setting'})
    expect(create.mock.calls[0]![0]).not.toHaveProperty('providerThinkingMode')
    expect(create.mock.calls[0]![1]).toMatchObject({ profileRuntimeKey: 'evidence_research' })
  } finally {create.mockRestore()}
})
