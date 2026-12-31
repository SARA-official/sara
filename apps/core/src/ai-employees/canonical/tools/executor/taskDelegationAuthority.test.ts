import { beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalAgentToolSchemas } from '../schemas'
import { getCanonicalAgentToolRegistryEntry } from '../registry'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ACTOR_ID = '22222222-2222-4222-8222-222222222222'
const TARGET_ID = '33333333-3333-4333-8333-333333333333'
const HAT_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const STEP_ID = '77777777-7777-4777-8777-777777777777'

const state = vi.hoisted(() => ({
  execute: vi.fn(),
}))

vi.mock('../../../../coreengine/delegationAuthority', () => ({
  coreEngineDelegationAuthority: { execute: state.execute },
}))

import { executeCanonicalAgentTaskTool } from './taskTools'

const payload = {
  target_employee_id: TARGET_ID,
  title: 'Prepare customer research',
  objective: 'Find the current public positioning of the customer.',
  definition_of_done: ['Return a concise report with source references.'],
  expected_output_schema_json: { type: 'object', required: ['summary'] },
  context_refs: [],
  evidence_refs: [],
  mandate_scopes: ['research'],
  allowed_tools: ['web_search', 'web_page_read'],
  denied_tools: [],
  data_scopes: ['public_web'],
  write_scopes: [],
  budget_requested: {
    input_tokens: 1000,
    output_tokens: 1000,
    tool_calls: 4,
    cost_micros: 100,
  },
  deadline_at: '2030-01-01T00:00:00.000Z',
}

function context(overrides: { payload?: unknown; runtime?: Record<string, unknown> } = {}) {
  const parsed = canonicalAgentToolSchemas.task_delegate_employee.safeParse(
    overrides.payload ?? payload
  )
  if (!parsed.success) throw parsed.error

  return {
    input: {
      tenantId: TENANT_ID,
      agentId: ACTOR_ID,
      toolName: 'task_delegate_employee',
      payload: overrides.payload ?? payload,
      runtime: {
        sessionId: SESSION_ID,
        runId: RUN_ID,
        stepId: STEP_ID,
        expectedSessionVersion: 7,
        runLeaseOwner: 'worker-1',
        runLeaseGeneration: 3,
        toolCallId: 'call-1',
        activeHatId: HAT_ID,
        ...(overrides.runtime ?? {}),
      },
    },
    parsed: { data: parsed.data },
    db: {},
  } as any
}

describe('task_delegate_employee canonical adapter', () => {
  beforeEach(() => {
    state.execute.mockReset()
  })

  it('registers only on the Task surface and cannot request background chores', () => {
    expect(getCanonicalAgentToolRegistryEntry('task_delegate_employee')?.scopes).toEqual(['task'])
    expect(
      canonicalAgentToolSchemas.task_delegate_employee.safeParse({
        ...payload,
        work_kind: 'background_chore',
      }).success
    ).toBe(false)
  })

  it('requires a structured result schema while documenting a minimal valid example', () => {
    const payloadWithoutSchema = Object.fromEntries(
      Object.entries(payload).filter(([field]) => field !== 'expected_output_schema_json')
    )
    const parsed = canonicalAgentToolSchemas.task_delegate_employee.safeParse(payloadWithoutSchema)
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      const issueMessage = parsed.error.issues.map((issue) => issue.message).join('\n')
      expect(issueMessage).toContain('expected_output_schema_json is required')
      expect(issueMessage).toContain('"summary"')
    }
    expect(getCanonicalAgentToolRegistryEntry('task_delegate_employee')?.description).toContain(
      'expected_output_schema_json` is required'
    )
  })

  it('uses server-owned minimal authority defaults when the model omits scope arrays', async () => {
    state.execute.mockResolvedValue({
      status: 'accepted',
      actionLogId: 'action-1',
      delegationId: '88888888-8888-4888-8888-888888888888',
      delegatedWorkRef: { type: 'task', id: '99999999-9999-4999-8999-999999999999' },
      idempotencyKey: 'idempotency-1',
      correlationId: 'correlation-1',
    })
    const scopeFields = new Set(['mandate_scopes', 'allowed_tools', 'data_scopes', 'write_scopes'])
    const payloadWithoutScopes = Object.fromEntries(
      Object.entries(payload).filter(([field]) => !scopeFields.has(field))
    )

    await executeCanonicalAgentTaskTool(context({ payload: payloadWithoutScopes }))

    expect(state.execute.mock.calls[0]?.[0].command.request).toMatchObject({
      ...payloadWithoutScopes,
      work_kind: 'accountable_task',
      mandate_scopes: [],
      allowed_tools: ['task_result_create'],
      data_scopes: [],
      write_scopes: [],
    })
  })

  it('returns typed retry guidance with only the server-authoritative intersection', async () => {
    const permittedAuthorityIntersection = {
      mandate_scopes: ['research'],
      allowed_tools: ['task_result_create'],
      data_scopes: ['public_web'],
      write_scopes: [],
    }
    state.execute.mockResolvedValue({
      status: 'rejected',
      code: 'DELEGATION_POLICY_DENIED',
      message: 'Delegated allowedTools must be narrowed.',
      idempotencyKey: 'idempotency-1',
      correlationId: 'correlation-1',
      permittedAuthorityIntersection,
    })

    let thrown: unknown
    try {
      await executeCanonicalAgentTaskTool(context())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    const details = JSON.parse((thrown as Error).message)
    expect(details.detected.permitted_authority_intersection).toEqual(
      permittedAuthorityIntersection
    )
    expect(details.recovery.example.allowed_tools).toEqual(['task_result_create'])
    expect(details.recovery.example.mandate_scopes).toEqual([])
    expect(details.recovery.example.data_scopes).toEqual([])
    expect(details.recovery.example.write_scopes).toEqual([])
    expect(details.runtime_retryable).toBe(false)
    expect(details.planner_retryable).toBe(true)
  })

  it('does not invent a result tool when none is permitted and asks for another plan', async () => {
    state.execute.mockResolvedValue({
      status: 'rejected',
      code: 'DELEGATION_POLICY_DENIED',
      message: 'Delegated allowedTools must be narrowed.',
      idempotencyKey: 'idempotency-1',
      correlationId: 'correlation-1',
      permittedAuthorityIntersection: {
        mandate_scopes: [],
        allowed_tools: ['web_search'],
        data_scopes: [],
        write_scopes: [],
      },
    })

    let thrown: unknown
    try {
      await executeCanonicalAgentTaskTool(context())
    } catch (error) {
      thrown = error
    }
    const details = JSON.parse((thrown as Error).message)
    expect(details.message).toContain('No valid minimal delegation is available')
    expect(details.message).toContain('Ask the human for another plan')
    expect(details.recovery.strategy).toBe('ask_human_to_choose_another_plan')
    expect(details.recovery).not.toHaveProperty('example')
    expect(details.planner_retryable).toBe(false)
    expect(details.runtime_retryable).toBe(false)
  })

  it('forwards accountable Task delegation with the exact server-owned runtime fence', async () => {
    state.execute.mockResolvedValue({
      status: 'accepted',
      actionLogId: 'action-1',
      delegationId: '88888888-8888-4888-8888-888888888888',
      delegatedWorkRef: { type: 'task', id: '99999999-9999-4999-8999-999999999999' },
      idempotencyKey: 'idempotency-1',
      correlationId: 'correlation-1',
    })

    const result = await executeCanonicalAgentTaskTool(context())

    expect(result).toContain('delegation_id')
    expect(state.execute).toHaveBeenCalledWith({
      type: 'agent_coordination.work.delegate',
      command: {
        tenantId: TENANT_ID,
        actorEmployeeId: ACTOR_ID,
        activeHatId: HAT_ID,
        sessionId: SESSION_ID,
        expectedSessionVersion: 7,
        runId: RUN_ID,
        runLeaseOwner: 'worker-1',
        runLeaseGeneration: 3,
        stepId: STEP_ID,
        toolCallId: 'call-1',
        subprocessId: null,
        request: { ...payload, work_kind: 'accountable_task' },
      },
    })
  })

  it('surfaces the existing P16 feature-off denial without falling back to task_create', async () => {
    state.execute.mockResolvedValue({
      status: 'rejected',
      code: 'DELEGATION_FEATURE_DISABLED',
      message: 'reporting readiness is not integrated',
      idempotencyKey: 'idempotency-1',
      correlationId: 'correlation-1',
    })

    await expect(executeCanonicalAgentTaskTool(context())).rejects.toThrow(
      'DELEGATION_FEATURE_DISABLED'
    )
    expect(state.execute).toHaveBeenCalledTimes(1)
  })

  it('fails closed before the authority when the active-hat fence is missing', async () => {
    await expect(
      executeCanonicalAgentTaskTool(context({ runtime: { activeHatId: null } }))
    ).rejects.toThrow('task_delegate_employee requires the exact server-owned')
    expect(state.execute).not.toHaveBeenCalled()
  })
})
