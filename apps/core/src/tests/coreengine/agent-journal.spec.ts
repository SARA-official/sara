import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  getIdempotencyLookup as GetIdempotencyLookup,
  IdempotencyLookup,
} from '../../coreengine/idempotency/idempotencyStore'

const createActionLogEntry = vi.fn(async () => 'action-log-id')
const updateActionLogEntry = vi.fn(async () => undefined)
const emitPermissionEvent = vi.fn(async () => 'event-id')
const reserveIdempotentRun = vi.fn(async () => ({ kind: 'reserved', actionLogId: 'action-log-id' }))
const getIdempotencyLookup = vi.fn<
  Parameters<typeof GetIdempotencyLookup>,
  Promise<IdempotencyLookup>
>(async () => ({ kind: 'none' }))
const buildPlanFromIntent = vi.fn(() => ({
  intent: 'tasks.create',
  actions: [{ type: 'tasks.create', payload: { title: 'Test' } }],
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
  trace_id: 'trace-agent-1',
  plan: { intent: 'tasks.create', actions: [{ type: 'tasks.create', payload: { title: 'Test' } }] },
}))

vi.mock('../../coreengine/context/resolveContext', () => ({
  resolveCoreContext: vi.fn(async () => ({
    tenant_id: '00000000-0000-4000-8000-000000000001',
    hat_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    actor: { type: 'agent', id: '11111111-1111-4111-8111-111111111111' },
    principal: { type: 'agent', id: '11111111-1111-4111-8111-111111111111' },
  })),
}))

vi.mock('../../coreengine/intents/parseIntent', () => ({
  parseIntent: vi.fn(() => ({
    ok: true,
    intent: { intent: 'tasks.create', payload: { title: 'Test' } },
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

vi.mock('../../services/AgentRuntimeService', () => ({
  agentRuntimeService: {
    getResolvedPromptPreview: vi.fn(async () => ({
      injection_hash: 'runtime-hash-123',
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

vi.mock('../../services/ActivityEventService', () => ({
  activityEventService: { emitPermissionEvent },
}))

describe('CoreEngine agent journaling metadata', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('writes agent_id + hat_id + injection_hash for an agent mutation run', async () => {
    const { CoreEngine } = await import('../../coreengine/coreEngine')
    const engine = new CoreEngine()

    await engine.execute({
      source: 'agent',
      lane: 'execution',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      principal_type: 'agent',
      principal_id: '11111111-1111-4111-8111-111111111111',
      idempotency_key: 'idem-agent-1',
      raw_intent: { intent: 'tasks.create', payload: { title: 'Test' } },
    })

    expect(reserveIdempotentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        agent_id: '11111111-1111-4111-8111-111111111111',
        hat_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        injection_hash: 'runtime-hash-123',
      })
    )

    expect(updateActionLogEntry).toHaveBeenCalledWith(
      'action-log-id',
      expect.objectContaining({
        agent_id: '11111111-1111-4111-8111-111111111111',
        hat_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        injection_hash: 'runtime-hash-123',
      })
    )
  })

  it('emits a permission requested event after creating a pending dry-run approval', async () => {
    const { CoreEngine } = await import('../../coreengine/coreEngine')
    const engine = new CoreEngine()

    await engine.execute({
      source: 'agent',
      lane: 'execution',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      principal_type: 'agent',
      principal_id: '11111111-1111-4111-8111-111111111111',
      idempotency_key: 'idem-agent-approval-1',
      raw_intent: { intent: 'tasks.create', payload: { title: 'Test' } },
      execution_mode: 'dry_run',
      dry_run_approval_requested: true,
    })

    expect(emitPermissionEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'sara.permission.requested',
        tenantId: '00000000-0000-4000-8000-000000000001',
        workspaceId: '00000000-0000-4000-8000-000000000001',
        actorType: 'sara_ai',
        objectId: 'action-log-id',
        destinationHref: '/approvals?approval=action-log-id',
        action: 'requested',
        metadata: expect.objectContaining({ approval_state: 'pending' }),
      })
    )
  })

  it('does not fail CoreEngine execution when approval activity emission fails', async () => {
    emitPermissionEvent.mockRejectedValueOnce(new Error('activity unavailable'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { CoreEngine } = await import('../../coreengine/coreEngine')
      const engine = new CoreEngine()

      await expect(
        engine.execute({
          source: 'agent',
          lane: 'execution',
          tenant_id: '00000000-0000-4000-8000-000000000001',
          principal_type: 'agent',
          principal_id: '11111111-1111-4111-8111-111111111111',
          idempotency_key: 'idem-agent-approval-failure-1',
          raw_intent: { intent: 'tasks.create', payload: { title: 'Test' } },
          execution_mode: 'dry_run',
          dry_run_approval_requested: true,
        })
      ).resolves.toEqual(expect.objectContaining({ status: 'success' }))
    } finally {
      consoleError.mockRestore()
    }
  })

  it('does not emit a duplicate approval event when an idempotent dry-run is replayed', async () => {
    const { CoreEngine } = await import('../../coreengine/coreEngine')
    const engine = new CoreEngine()

    const firstResult = await engine.execute({
      source: 'agent',
      lane: 'execution',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      principal_type: 'agent',
      principal_id: '11111111-1111-4111-8111-111111111111',
      idempotency_key: 'idem-agent-approval-replay-1',
      raw_intent: { intent: 'tasks.create', payload: { title: 'Test' } },
      execution_mode: 'dry_run',
      dry_run_approval_requested: true,
    })

    getIdempotencyLookup.mockResolvedValueOnce({ kind: 'replay', result: firstResult })

    await expect(
      engine.execute({
        source: 'agent',
        lane: 'execution',
        tenant_id: '00000000-0000-4000-8000-000000000001',
        principal_type: 'agent',
        principal_id: '11111111-1111-4111-8111-111111111111',
        idempotency_key: 'idem-agent-approval-replay-1',
        raw_intent: { intent: 'tasks.create', payload: { title: 'Test' } },
        execution_mode: 'dry_run',
        dry_run_approval_requested: true,
      })
    ).resolves.toEqual(firstResult)

    expect(emitPermissionEvent).toHaveBeenCalledTimes(1)
  })
})
