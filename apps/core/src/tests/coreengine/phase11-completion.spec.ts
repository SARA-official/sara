import { afterEach, describe, expect, it, vi } from 'vitest'

const createActionLogEntry = vi.fn(async () => 'action-log-id')
const updateActionLogEntry = vi.fn(async () => undefined)
const reserveIdempotentRun = vi.fn(async () => ({ kind: 'reserved', actionLogId: 'action-log-id' }))
const getIdempotencyLookup = vi.fn(async () => ({ kind: 'none' }))
const buildPlanFromIntent = vi.fn(() => ({
  intent: 'tasks.create',
  actions: [{ type: 'tasks.create', payload: { title: 'Phase11 completion task' } }],
}))
const executePlan = vi.fn(async () => ({
  execution: { status: 'executed', mutation_count: 1 },
  system_actions: [],
  links: [],
  data: [],
}))
const buildCoreEngineResponse = vi.fn(() => ({
  assistant_text: 'done',
  gate: 'instant',
  execution: { status: 'executed', mutation_count: 1 },
  system_actions: [],
  links: [],
  errors: [],
  trace_id: 'trace-phase11-complete',
  plan: {
    intent: 'tasks.create',
    actions: [{ type: 'tasks.create', payload: { title: 'Phase11 completion task' } }],
  },
}))

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const AGENT_ID = '11111111-1111-4111-8111-111111111111'
const HAT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

let resolvedPreview = {
  injection_hash: 'preview-hash-initial',
  resolved: {
    system_core_prompt: 'core',
    user_overlay_prompt: null as string | null,
    hat_prompt_injection: 'hat',
    hat_agent_overlay: null as string | null,
    final_prompt: 'core\n\nhat',
  },
  effective_policy_id: null as string | null,
  effective_model_config_id: null as string | null,
}

vi.mock('../../coreengine/context/resolveContext', () => ({
  resolveCoreContext: vi.fn(async () => ({
    tenant_id: TENANT_ID,
    hat_id: HAT_ID,
    actor: { type: 'agent', id: AGENT_ID },
    principal: { type: 'agent', id: AGENT_ID },
  })),
}))

vi.mock('../../coreengine/intents/parseIntent', () => ({
  parseIntent: vi.fn(() => ({
    ok: true,
    intent: { intent: 'tasks.create', payload: { title: 'Phase11 completion task' } },
  })),
}))

vi.mock('../../coreengine/policy/policyEngine', () => ({
  resolvePolicyDecision: vi.fn(async () => ({ gate: 'instant', reason: 'ok' })),
}))

vi.mock('../../coreengine/planner/buildPlan', () => ({
  buildPlanFromIntent,
}))

vi.mock('../../coreengine/executor/executePlan', () => ({
  executePlan,
}))

vi.mock('../../coreengine/journal/writeActionLog', () => ({
  createActionLogEntry,
  updateActionLogEntry,
}))

vi.mock('../../coreengine/journal/writeTimeline', () => ({
  writeCoreTimelineEvent: vi.fn(async () => undefined),
}))

vi.mock('../../coreengine/journal/writeAudit', () => ({
  writeCoreAuditEvent: vi.fn(async () => undefined),
}))

vi.mock('../../coreengine/idempotency/idempotencyStore', () => ({
  buildInProgressIdempotencyResult: vi.fn(),
  getIdempotencyLookup,
  isIdempotencyRequired: vi.fn(() => true),
  reserveIdempotentRun,
}))

vi.mock('../../coreengine/presenter/buildResponse', () => ({
  buildCoreEngineResponse,
}))

const seedForTenant = vi.fn(async () => ({
  total: 21,
  created: 21,
  updated: 0,
  skipped: 0,
  agent_ids: [AGENT_ID],
}))

const upsertOverride = vi.fn(
  async (
    _tenantId: string,
    _agentId: string,
    input: { model_config_override_id?: string | null }
  ) => {
    resolvedPreview = {
      ...resolvedPreview,
      injection_hash: 'preview-hash-overridden',
      effective_model_config_id: input.model_config_override_id ?? null,
    }
    return {
      id: 'override-1',
      tenant_id: TENANT_ID,
      agent_id: AGENT_ID,
      enabled: true,
      model_config_override_id: input.model_config_override_id ?? null,
    }
  }
)

const getResolvedPromptPreview = vi.fn(async () => resolvedPreview)

vi.mock('../../services/StandardEmployeeSeedService', () => ({
  standardEmployeeSeedService: {
    seedForTenant,
  },
}))

vi.mock('../../services/AgentRuntimeService', () => ({
  agentRuntimeService: {
    upsertOverride,
    getResolvedPromptPreview,
  },
}))

describe('Phase 11 completion integration flow', () => {
  afterEach(() => {
    vi.clearAllMocks()
    resolvedPreview = {
      injection_hash: 'preview-hash-initial',
      resolved: {
        system_core_prompt: 'core',
        user_overlay_prompt: null,
        hat_prompt_injection: 'hat',
        hat_agent_overlay: null,
        final_prompt: 'core\n\nhat',
      },
      effective_policy_id: null,
      effective_model_config_id: null,
    }
  })

  it('seed + hat select + override + agent mutation keeps preview model/hash aligned', async () => {
    const { standardEmployeeSeedService } =
      await import('../../services/StandardEmployeeSeedService')
    const { agentRuntimeService } = await import('../../services/AgentRuntimeService')
    const { CoreEngine } = await import('../../coreengine/coreEngine')

    const seedSummary = await standardEmployeeSeedService.seedForTenant(TENANT_ID)
    expect(seedSummary.agent_ids).toContain(AGENT_ID)

    const selectedHatId = HAT_ID
    expect(selectedHatId).toBe(HAT_ID)

    await agentRuntimeService.upsertOverride(TENANT_ID, AGENT_ID, {
      model_config_override_id: 'model-override-123',
    })

    const previewBeforeExecute = await agentRuntimeService.getResolvedPromptPreview(
      TENANT_ID,
      AGENT_ID,
      selectedHatId
    )
    expect(previewBeforeExecute.effective_model_config_id).toBe('model-override-123')
    expect(previewBeforeExecute.injection_hash).toBe('preview-hash-overridden')

    const engine = new CoreEngine()
    await engine.execute({
      source: 'agent',
      lane: 'execution',
      tenant_id: TENANT_ID,
      principal_type: 'agent',
      principal_id: AGENT_ID,
      active_hat_id: selectedHatId,
      idempotency_key: 'idem-phase11-complete-1',
      raw_intent: { intent: 'tasks.create', payload: { title: 'Phase11 completion task' } },
    })

    expect(updateActionLogEntry).toHaveBeenCalledWith(
      'action-log-id',
      expect.objectContaining({
        agent_id: AGENT_ID,
        hat_id: HAT_ID,
        injection_hash: previewBeforeExecute.injection_hash,
      })
    )

    expect(getResolvedPromptPreview).toHaveBeenCalledWith(TENANT_ID, AGENT_ID, HAT_ID)
    expect(previewBeforeExecute.effective_model_config_id).toBe('model-override-123')
  })
})
