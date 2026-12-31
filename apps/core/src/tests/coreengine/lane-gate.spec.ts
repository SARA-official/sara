import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const createActionLogEntry = vi.fn(async () => 'action-log-id')
const executePlan = vi.fn(async () => ({
  execution: { status: 'executed', mutation_count: 1 },
  system_actions: [],
  links: [],
  data: [],
}))
const buildCoreEngineResponse = vi.fn(() => ({
  assistant_text: 'ok',
  gate: 'instant',
  execution: { status: 'executed', mutation_count: 1 },
  system_actions: [],
  links: [],
  errors: [],
  trace_id: 'trace-lane',
  plan: null,
}))

vi.mock('../../coreengine/context/resolveContext', () => ({
  resolveCoreContext: vi.fn(async () => ({
    tenant_id: '00000000-0000-4000-8000-000000000001',
    hat_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    actor: { type: 'user', id: '11111111-1111-4111-8111-111111111111' },
    principal: { type: 'human', id: '11111111-1111-4111-8111-111111111111' },
  })),
}))

vi.mock('../../coreengine/intents/parseIntent', () => ({
  parseIntent: vi.fn((input: { raw_intent?: unknown }) => ({
    ok: true,
    intent: (input.raw_intent || { intent: 'tasks.create', payload: { title: 'Task' } }) as {
      intent: string
      payload: Record<string, unknown>
    },
  })),
}))

vi.mock('../../coreengine/policy/policyEngine', () => ({
  resolvePolicyDecision: vi.fn(async () => ({ gate: 'instant', reason: 'ok' })),
}))

vi.mock('../../coreengine/planner/buildPlan', () => ({
  buildPlanFromIntent: vi.fn(() => ({
    actions: [{ type: 'task.create', payload: { title: 'Task' } }],
  })),
}))

vi.mock('../../coreengine/executor/executePlan', () => ({
  executePlan,
}))

vi.mock('../../coreengine/journal/writeActionLog', () => ({
  createActionLogEntry,
  updateActionLogEntry: vi.fn(async () => undefined),
}))

vi.mock('../../coreengine/journal/writeTimeline', () => ({
  writeCoreTimelineEvent: vi.fn(async () => undefined),
}))

vi.mock('../../coreengine/journal/writeAudit', () => ({
  writeCoreAuditEvent: vi.fn(async () => undefined),
}))

vi.mock('../../coreengine/idempotency/idempotencyStore', () => ({
  buildInProgressIdempotencyResult: vi.fn(),
  getIdempotencyLookup: vi.fn(async () => ({ kind: 'none' })),
  isIdempotencyRequired: vi.fn(() => false),
  reserveIdempotentRun: vi.fn(async () => ({ kind: 'reserved', actionLogId: 'action-log-id' })),
}))

vi.mock('../../coreengine/presenter/buildResponse', () => ({
  buildCoreEngineResponse,
}))

vi.mock('../../services/AgentRuntimeService', () => ({
  agentRuntimeService: {
    getResolvedPromptPreview: vi.fn(async () => ({
      injection_hash: null,
      resolved: {
        system_core_prompt: 'core',
        user_overlay_prompt: null,
        hat_prompt_injection: null,
        hat_agent_overlay: null,
        final_prompt: 'core',
      },
      effective_policy_id: null,
      effective_model_config_id: null,
    })),
  },
}))

let CoreEngine: typeof import('../../coreengine/coreEngine').CoreEngine

beforeAll(async () => {
  ;({ CoreEngine } = await import('../../coreengine/coreEngine'))
}, 60_000)

describe('CoreEngine lane policy gate', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('blocks mutation intents in chat lane', async () => {
    const engine = new CoreEngine()

    const result = await engine.execute({
      source: 'chat',
      lane: 'chat',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      principal_type: 'human',
      principal_id: '11111111-1111-4111-8111-111111111111',
      raw_intent: { intent: 'tasks.create', payload: { title: 'Blocked' } },
    })

    expect(result.execution.status).toBe('noop')
    expect(result.errors[0]?.code).toBe('LANE_POLICY_BLOCKED')
    expect(executePlan).not.toHaveBeenCalled()
    expect(createActionLogEntry).toHaveBeenCalled()
  })

  it('blocks mutation intents in advisor lane', async () => {
    const engine = new CoreEngine()

    const result = await engine.execute({
      source: 'ui',
      lane: 'advisor',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      principal_type: 'human',
      principal_id: '11111111-1111-4111-8111-111111111111',
      raw_intent: { intent: 'tasks.create', payload: { title: 'Blocked' } },
    })

    expect(result.execution.status).toBe('noop')
    expect(result.errors[0]?.code).toBe('LANE_POLICY_BLOCKED')
    expect(executePlan).not.toHaveBeenCalled()
  })

  it('allows read intents in chat lane', async () => {
    const engine = new CoreEngine()

    const result = await engine.execute({
      source: 'chat',
      lane: 'chat',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      principal_type: 'human',
      principal_id: '11111111-1111-4111-8111-111111111111',
      raw_intent: { intent: 'timeline.query', payload: { limit: 5 } },
    })

    expect(result.execution.status).toBe('executed')
    expect(executePlan).toHaveBeenCalled()
  })
})
