import type { Transaction } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import {
  assertDelegationAuthorityNarrowing,
  delegateWorkRequestSchema,
  type DelegationAuthority,
} from '../coordination/delegation'
import type { Database } from '../config/database'
import {
  delegationAdmissionPolicyAuthority,
  loadCoreEngineDelegationAdmissionSnapshotInTransaction,
} from './delegationAdmissionSnapshot'
import type { CoreEngineDelegateWorkCommand } from './delegationAuthority'

const BUDGET: DelegationAuthority['budget'] = {
  inputTokens: 100,
  outputTokens: 80,
  toolCalls: 5,
  costMicros: 1_200,
}

function command(workKind: 'accountable_task' | 'background_chore'): CoreEngineDelegateWorkCommand {
  return {
    tenantId: '20000000-0000-4000-8000-000000000001',
    actorEmployeeId: '20000000-0000-4000-8000-000000000003',
    activeHatId: '20000000-0000-4000-8000-000000000005',
    sessionId: '20000000-0000-4000-8000-000000000006',
    expectedSessionVersion: 4,
    runId: '20000000-0000-4000-8000-000000000007',
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: '20000000-0000-4000-8000-000000000008',
    toolCallId: 'delegate-call-1',
    subprocessId: null,
    request: delegateWorkRequestSchema.parse({
      target_employee_id: '20000000-0000-4000-8000-000000000004',
      work_kind: workKind,
      title: 'Prepare source review',
      objective: 'Prepare a source-backed review.',
      definition_of_done: ['Return a cited result.'],
      expected_output_schema_json: { type: 'object' },
      mandate_scopes: [],
      allowed_tools: ['task_lookup_one'],
      denied_tools: [],
      data_scopes: [],
      write_scopes: [],
      budget_requested: {
        input_tokens: 50,
        output_tokens: 40,
        tool_calls: 3,
        cost_micros: 600,
      },
      deadline_at: '2099-08-15T12:00:00.000Z',
    }),
  }
}

function delegatedAuthority(overrides: Partial<DelegationAuthority> = {}): DelegationAuthority {
  return {
    mandateScopes: [],
    allowedTools: ['task_lookup_one'],
    deniedTools: [],
    dataScopes: [],
    writeScopes: [],
    budget: { inputTokens: 50, outputTokens: 40, toolCalls: 3, costMicros: 600 },
    ...overrides,
  }
}

function snapshotTransaction(
  fixtures: Record<string, readonly Record<string, unknown>[]>,
  trace: string[] = []
): Transaction<Database> {
  return {
    selectFrom: (table: string) => {
      const filters: Array<{ field: string; operator: string; value: unknown }> = []
      let lockRows = false
      const matchingRows = () =>
        (fixtures[table] ?? []).filter((row) =>
          filters.every((filter) => {
            const actual = row[filter.field]
            if (filter.operator === 'in') {
              return Array.isArray(filter.value) && filter.value.includes(actual)
            }
            return actual === filter.value
          })
        )
      const builder: Record<string, unknown> = {
        select: () => builder,
        selectAll: () => builder,
        where: (field: string, operator: string, value: unknown) => {
          filters.push({ field, operator, value })
          return builder
        },
        orderBy: () => builder,
        forUpdate: () => {
          lockRows = true
          return builder
        },
        forNoKeyUpdate: () => {
          lockRows = true
          return builder
        },
        execute: async () => {
          trace.push(`${table}${lockRows ? ' FOR UPDATE' : ''} ${JSON.stringify(filters)}`)
          return matchingRows()
        },
        executeTakeFirst: async () => {
          trace.push(`${table}${lockRows ? ' FOR UPDATE' : ''} ${JSON.stringify(filters)}`)
          return matchingRows()[0]
        },
      }
      return builder
    },
  } as unknown as Transaction<Database>
}

function admissionFixtures(input: {
  command: CoreEngineDelegateWorkCommand
  responsibleAllowedTools: string[]
}): Record<string, readonly Record<string, unknown>[]> {
  const { command: value } = input
  const requesterPolicyId = '20000000-0000-4000-8000-000000000021'
  const requesterTaskslabPolicyId = '20000000-0000-4000-8000-000000000031'
  const responsiblePolicyId = '20000000-0000-4000-8000-000000000022'
  const teamId = '20000000-0000-4000-8000-000000000023'
  const parentTaskId = '20000000-0000-4000-8000-000000000024'
  return {
    agent_session: [
      {
        id: value.sessionId,
        tenant_id: value.tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: parentTaskId,
        agent_id: value.actorEmployeeId,
        agent_loop_version: 'canonical',
        policy_id: requesterTaskslabPolicyId,
        session_version: value.expectedSessionVersion,
        active_run_id: value.runId,
      },
    ],
    agent_session_run: [
      {
        id: value.runId,
        session_id: value.sessionId,
        tenant_id: value.tenantId,
        agent_loop_version: 'canonical',
        policy_id: requesterTaskslabPolicyId,
        tool_scope_snapshot_json: {
          schema: 'canonical_agent_tool_scope_snapshot.v1',
          source_type: 'task',
          effective_ai_policy_id: requesterPolicyId,
        },
        finished_at: null,
        lease_owner: value.runLeaseOwner,
        lease_generation: value.runLeaseGeneration,
        lease_expires_at: new Date('2099-08-15T13:00:00.000Z'),
      },
    ],
    agent_session_step: [
      {
        id: value.stepId,
        run_id: value.runId,
        tenant_id: value.tenantId,
        tool_call_id: value.toolCallId,
      },
    ],
    task: [
      {
        id: parentTaskId,
        tenant_id: value.tenantId,
        parent_task_id: null,
        hat_id: value.activeHatId,
        assigned_agent_id: value.actorEmployeeId,
        due_date: new Date('2099-08-16T12:00:00.000Z'),
        deleted_at: null,
      },
    ],
    team_config: [
      {
        id: teamId,
        version: 7,
        hash: 'sha256:team-v7',
        tenant_id: value.tenantId,
        status: 'active',
      },
    ],
    agent_team_membership: [
      { team_config_id: teamId, agent_id: value.actorEmployeeId, is_enabled: true },
      { team_config_id: teamId, agent_id: value.request.target_employee_id, is_enabled: true },
    ],
    agent: [
      {
        id: value.actorEmployeeId,
        tenant_id: value.tenantId,
        status: 'active',
        policy_id: requesterPolicyId,
        hat_id: value.activeHatId,
      },
      {
        id: value.request.target_employee_id,
        tenant_id: value.tenantId,
        status: 'active',
        policy_id: responsiblePolicyId,
        hat_id: null,
      },
    ],
    policy_assignment: [],
    ai_policy: [
      {
        id: requesterPolicyId,
        tenant_id: value.tenantId,
        allowed_tools: ['task_lookup_one', 'task_result_create'],
        data_scope: { projects: ['project-1'], companies: [] },
        is_default: false,
      },
      {
        id: responsiblePolicyId,
        tenant_id: value.tenantId,
        allowed_tools: input.responsibleAllowedTools,
        data_scope: { projects: ['project-1', 'project-2'] },
        is_default: false,
      },
    ],
    agent_subprocess_budget_policy: [
      {
        id: '20000000-0000-4000-8000-000000000025',
        scope: 'tenant',
        tenant_id: value.tenantId,
        enabled: true,
        per_subprocess_input_tokens: 100,
        per_subprocess_output_tokens: 80,
        per_subprocess_tool_calls: 5,
        per_subprocess_cost_micros: 1_200,
      },
    ],
    agent_work_delegation: [],
  }
}

describe('CoreEngine delegation admission snapshot', () => {
  it('denies a missing effective ai_policy run pin but accepts an assigned policy with a separate Taskslab FK', async () => {
    const inputCommand = command('accountable_task')
    const requesterPolicyId = '20000000-0000-4000-8000-000000000021'
    const responsiblePolicyId = '20000000-0000-4000-8000-000000000022'
    const base = admissionFixtures({
      command: inputCommand,
      responsibleAllowedTools: ['task_lookup_one'],
    })
    const assignedPolicyRows = {
      ...base,
      agent: base.agent.map((row) => ({ ...row, policy_id: null })),
      policy_assignment: [
        {
          tenant_id: inputCommand.tenantId,
          principal_type: 'agent',
          principal_id: inputCommand.actorEmployeeId,
          policy_id: requesterPolicyId,
          scope_hat_id: null,
          created_at: new Date('2026-10-01T22:00:00.000Z'),
        },
        {
          tenant_id: inputCommand.tenantId,
          principal_type: 'agent',
          principal_id: inputCommand.request.target_employee_id,
          policy_id: responsiblePolicyId,
          scope_hat_id: null,
          created_at: new Date('2026-10-01T22:00:00.000Z'),
        },
      ],
    }
    const missingRuntimePins = {
      ...assignedPolicyRows,
      agent_session_run: assignedPolicyRows.agent_session_run.map((row) => ({
        ...row,
        tool_scope_snapshot_json: {
          schema: 'canonical_agent_tool_scope_snapshot.v1',
          source_type: 'task',
        },
      })),
    }
    const options = {
      authorityRelationsReady: async () => true,
      assertCapacityAvailable: async () => undefined,
      runLeaseIsCurrent: async () => true,
    }

    await expect(
      loadCoreEngineDelegationAdmissionSnapshotInTransaction(
        snapshotTransaction(missingRuntimePins),
        inputCommand,
        options
      )
    ).resolves.toBeNull()

    await expect(
      loadCoreEngineDelegationAdmissionSnapshotInTransaction(
        snapshotTransaction(assignedPolicyRows),
        inputCommand,
        options
      )
    ).resolves.toMatchObject({
      requesterEligibility: {
        effectiveAuthority: expect.objectContaining({
          allowedTools: expect.arrayContaining(['task_lookup_one', 'task_result_create']),
        }),
      },
      responsibleEligibility: {
        effectiveAuthority: expect.objectContaining({ allowedTools: ['task_lookup_one'] }),
      },
    })

    const assignedWithoutTaskslab = {
      ...assignedPolicyRows,
      agent_session: assignedPolicyRows.agent_session.map((row) => ({ ...row, policy_id: null })),
      agent_session_run: assignedPolicyRows.agent_session_run.map((row) => ({
        ...row,
        policy_id: null,
      })),
    }
    await expect(
      loadCoreEngineDelegationAdmissionSnapshotInTransaction(
        snapshotTransaction(assignedWithoutTaskslab),
        inputCommand,
        options
      )
    ).resolves.toMatchObject({
      requesterEligibility: {
        effectiveAuthority: expect.objectContaining({
          allowedTools: expect.arrayContaining(['task_lookup_one', 'task_result_create']),
        }),
      },
    })

    const changedAssignment = {
      ...assignedPolicyRows,
      policy_assignment: assignedPolicyRows.policy_assignment.map((row) =>
        row.principal_id === inputCommand.actorEmployeeId
          ? { ...row, policy_id: responsiblePolicyId }
          : row
      ),
    }
    await expect(
      loadCoreEngineDelegationAdmissionSnapshotInTransaction(
        snapshotTransaction(changedAssignment),
        inputCommand,
        options
      )
    ).resolves.toBeNull()

    const mismatchedTaskslabRows = {
      ...assignedPolicyRows,
      agent_session_run: assignedPolicyRows.agent_session_run.map((row) => ({
        ...row,
        policy_id: '20000000-0000-4000-8000-000000000032',
      })),
    }
    await expect(
      loadCoreEngineDelegationAdmissionSnapshotInTransaction(
        snapshotTransaction(mismatchedTaskslabRows),
        inputCommand,
        options
      )
    ).resolves.toBeNull()
  })

  it('derives each task tool ceiling from ai_policy and the canonical task surface', () => {
    const requester = delegationAdmissionPolicyAuthority({
      policyAllowedTools: ['task_lookup_one', 'task_result_create', 'chat_message_create'],
      policyDataScope: { projects: ['project-1'], companies: [] },
      budget: BUDGET,
    })
    const responsible = delegationAdmissionPolicyAuthority({
      policyAllowedTools: ['task_lookup_one', 'chat_message_create'],
      policyDataScope: { projects: ['project-1', 'project-2'] },
      budget: BUDGET,
    })

    expect(requester.allowedTools).toContain('task_lookup_one')
    expect(requester.allowedTools).toContain('task_result_create')
    expect(requester.allowedTools).not.toContain('chat_message_create')
    expect(responsible.allowedTools).toEqual(['task_lookup_one'])
    expect(requester.dataScopes).toEqual(['projects'])
    expect(requester.writeScopes).toEqual([])
    expect(requester.budget).toEqual(BUDGET)

    expect(() =>
      assertDelegationAuthorityNarrowing({
        delegated: delegatedAuthority(),
        requester,
        responsible,
      })
    ).not.toThrow()
  })

  it('denies a requested tool outside either side of the requester/target intersection', () => {
    const requester = delegationAdmissionPolicyAuthority({
      policyAllowedTools: ['task_lookup_one', 'task_result_create'],
      policyDataScope: {},
      budget: BUDGET,
    })
    const responsible = delegationAdmissionPolicyAuthority({
      policyAllowedTools: ['task_lookup_one'],
      policyDataScope: {},
      budget: BUDGET,
    })

    expect(() =>
      assertDelegationAuthorityNarrowing({
        delegated: delegatedAuthority({ allowedTools: ['task_result_create'] }),
        requester,
        responsible,
      })
    ).toThrowError(
      expect.objectContaining({
        code: 'DELEGATION_SCOPE_WIDENING',
      })
    )
  })

  it('loads the allow and deny snapshot from one transaction-locked tenant roster and DB policies', async () => {
    const inputCommand = command('accountable_task')
    const leaseExpiresAt = Date.parse('2099-08-15T13:00:00.000Z')
    let simulatedNow = leaseExpiresAt - 1
    const order: string[] = []
    const capacityCheck = vi.fn(async () => {
      order.push('capacity-lock')
    })
    const runLeaseIsCurrent = vi.fn(async () => {
      order.push('lease-check')
      return simulatedNow < leaseExpiresAt
    })
    const queryTrace: string[] = []
    const snapshot = await loadCoreEngineDelegationAdmissionSnapshotInTransaction(
      snapshotTransaction(
        admissionFixtures({
          command: inputCommand,
          responsibleAllowedTools: ['task_lookup_one'],
        }),
        queryTrace
      ),
      inputCommand,
      {
        authorityRelationsReady: async () => true,
        assertCapacityAvailable: capacityCheck,
        runLeaseIsCurrent,
      }
    )

    if (!snapshot) {
      throw new Error(
        `expected a complete authoritative admission snapshot; queries: ${queryTrace.join('; ')}`
      )
    }
    expect(snapshot.requesterEligibility).toMatchObject({
      teamConfigId: '20000000-0000-4000-8000-000000000023',
      teamConfigVersion: 7,
      teamConfigHash: 'sha256:team-v7',
    })
    expect(snapshot.responsibleEligibility).toMatchObject({
      teamConfigId: snapshot.requesterEligibility.teamConfigId,
      teamConfigVersion: snapshot.requesterEligibility.teamConfigVersion,
      teamConfigHash: snapshot.requesterEligibility.teamConfigHash,
      effectiveAuthority: { allowedTools: ['task_lookup_one'], dataScopes: ['projects'] },
    })
    expect(snapshot.requesterEligibility.effectiveAuthority.allowedTools).toContain(
      'task_result_create'
    )
    expect(snapshot.requesterEligibility.effectiveAuthority.budget).toEqual(BUDGET)
    expect(snapshot.responsibleEligibility.effectiveAuthority.budget.costMicros).toBe(1_200)
    expect(snapshot.reviewerEmployeeId).toBe(inputCommand.actorEmployeeId)
    expect(snapshot.responseOwnerEmployeeId).toBe(inputCommand.actorEmployeeId)
    expect(snapshot.backgroundChoreAllowed).toBe(false)
    expect(snapshot.parentWorkRef.id).toBe('20000000-0000-4000-8000-000000000024')
    expect(snapshot.rootWorkRef).toEqual(snapshot.parentWorkRef)
    expect(snapshot.ancestorResponsibleEmployeeIds).toEqual([inputCommand.actorEmployeeId])
    expect(capacityCheck).toHaveBeenCalledTimes(1)
    expect(runLeaseIsCurrent).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['capacity-lock', 'lease-check'])
    const parentTaskLock = queryTrace.findIndex((query) => query.startsWith('task FOR UPDATE '))
    const tenantBudgetRead = queryTrace.findIndex((query) =>
      query.startsWith('agent_subprocess_budget_policy ')
    )
    expect(parentTaskLock).toBeGreaterThanOrEqual(0)
    expect(tenantBudgetRead).toBeGreaterThan(parentTaskLock)
    expect(queryTrace[tenantBudgetRead]).not.toContain('FOR UPDATE')
    const lineageReads = queryTrace
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => query.startsWith('agent_work_delegation '))
    expect(lineageReads.length).toBeGreaterThan(0)
    expect(lineageReads[0]!.index).toBeGreaterThan(parentTaskLock)
    expect(lineageReads.every(({ query }) => !query.includes('FOR UPDATE'))).toBe(true)

    const allowedRequest = delegatedAuthority({ allowedTools: ['task_lookup_one'] })
    expect(() =>
      assertDelegationAuthorityNarrowing({
        delegated: allowedRequest,
        requester: snapshot.requesterEligibility.effectiveAuthority,
        responsible: snapshot.responsibleEligibility.effectiveAuthority,
      })
    ).not.toThrow()
    expect(() =>
      assertDelegationAuthorityNarrowing({
        delegated: delegatedAuthority({ allowedTools: ['task_result_create'] }),
        requester: snapshot.requesterEligibility.effectiveAuthority,
        responsible: snapshot.responsibleEligibility.effectiveAuthority,
      })
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_SCOPE_WIDENING' }))
  })

  it('reads the platform budget fallback without a row lock after locking the parent Task', async () => {
    const inputCommand = command('accountable_task')
    const baseFixtures = admissionFixtures({
      command: inputCommand,
      responsibleAllowedTools: ['task_lookup_one'],
    })
    const fixtures = {
      ...baseFixtures,
      agent_subprocess_budget_policy: [
        {
          ...baseFixtures.agent_subprocess_budget_policy[0]!,
          scope: 'platform',
          tenant_id: null,
        },
      ],
    }
    const queryTrace: string[] = []
    const snapshot = await loadCoreEngineDelegationAdmissionSnapshotInTransaction(
      snapshotTransaction(fixtures, queryTrace),
      inputCommand,
      {
        authorityRelationsReady: async () => true,
        assertCapacityAvailable: async () => undefined,
        runLeaseIsCurrent: async () => true,
      }
    )

    expect(snapshot).not.toBeNull()
    const parentTaskLock = queryTrace.findIndex((query) => query.startsWith('task FOR UPDATE '))
    const platformBudgetRead = queryTrace.findIndex(
      (query) => query.startsWith('agent_subprocess_budget_policy ') && query.includes('"platform"')
    )
    expect(parentTaskLock).toBeGreaterThanOrEqual(0)
    expect(platformBudgetRead).toBeGreaterThan(parentTaskLock)
    expect(queryTrace[platformBudgetRead]).not.toContain('FOR UPDATE')
    expect(
      queryTrace
        .filter((query) => query.startsWith('agent_work_delegation '))
        .every((query) => !query.includes('FOR UPDATE'))
    ).toBe(true)
  })

  it('fails closed for nested delegation because TaskService forbids children of child tasks', async () => {
    const inputCommand = command('accountable_task')
    const baseFixtures = admissionFixtures({
      command: inputCommand,
      responsibleAllowedTools: ['task_lookup_one'],
    })
    const rootTaskId = '20000000-0000-4000-8000-000000000026'
    const fixtures = {
      ...baseFixtures,
      task: [
        {
          ...baseFixtures.task[0]!,
          parent_task_id: rootTaskId,
        },
        {
          ...baseFixtures.task[0]!,
          id: rootTaskId,
          parent_task_id: null,
        },
      ],
    }
    const capacityCheck = vi.fn(async () => undefined)
    const snapshot = await loadCoreEngineDelegationAdmissionSnapshotInTransaction(
      snapshotTransaction(fixtures),
      inputCommand,
      {
        authorityRelationsReady: async () => true,
        assertCapacityAvailable: capacityCheck,
        runLeaseIsCurrent: async () => true,
      }
    )

    expect(snapshot).toBeNull()
    expect(capacityCheck).not.toHaveBeenCalled()
  })

  it('fails closed when the lease expires while waiting for target capacity', async () => {
    const inputCommand = command('accountable_task')
    const leaseExpiresAt = Date.parse('2099-08-15T13:00:00.000Z')
    let simulatedNow = leaseExpiresAt - 1
    const order: string[] = []
    const capacityCheck = vi.fn(async () => {
      order.push('capacity-lock')
      simulatedNow = leaseExpiresAt + 1
    })
    const runLeaseIsCurrent = vi.fn(async () => {
      order.push('lease-check')
      return simulatedNow < leaseExpiresAt
    })
    const snapshot = await loadCoreEngineDelegationAdmissionSnapshotInTransaction(
      snapshotTransaction(
        admissionFixtures({
          command: inputCommand,
          responsibleAllowedTools: ['task_lookup_one'],
        })
      ),
      inputCommand,
      {
        authorityRelationsReady: async () => true,
        assertCapacityAvailable: capacityCheck,
        runLeaseIsCurrent,
      }
    )

    expect(snapshot).toBeNull()
    expect(capacityCheck).toHaveBeenCalledTimes(1)
    expect(runLeaseIsCurrent).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['capacity-lock', 'lease-check'])
  })

  it('denies cost above the per-subprocess ceiling without consulting daily remaining totals', () => {
    const requester = delegationAdmissionPolicyAuthority({
      policyAllowedTools: [],
      policyDataScope: {},
      budget: BUDGET,
    })
    const responsible = delegationAdmissionPolicyAuthority({
      policyAllowedTools: ['*'],
      policyDataScope: {},
      budget: BUDGET,
    })

    expect(requester.budget.costMicros).toBe(1_200)
    expect(() =>
      assertDelegationAuthorityNarrowing({
        delegated: delegatedAuthority({
          budget: { inputTokens: 50, outputTokens: 40, toolCalls: 3, costMicros: 1_201 },
        }),
        requester,
        responsible,
      })
    ).toThrowError(
      expect.objectContaining({
        code: 'DELEGATION_BUDGET_EXCEEDED',
      })
    )
  })

  it('fails closed for unsupported background_chore before reading authority or capacity', async () => {
    const trx = {} as Transaction<Database>
    const relationProbe = vi.fn(async () => true)
    const capacityCheck = vi.fn(async () => undefined)

    await expect(
      loadCoreEngineDelegationAdmissionSnapshotInTransaction(trx, command('background_chore'), {
        authorityRelationsReady: relationProbe,
        assertCapacityAvailable: capacityCheck,
      })
    ).resolves.toBeNull()
    expect(relationProbe).not.toHaveBeenCalled()
    expect(capacityCheck).not.toHaveBeenCalled()
  })

  it('fails closed when the canonical delegation or subprocess-ceiling relation is absent', async () => {
    const trx = {} as Transaction<Database>
    const capacityCheck = vi.fn(async () => undefined)

    await expect(
      loadCoreEngineDelegationAdmissionSnapshotInTransaction(trx, command('accountable_task'), {
        authorityRelationsReady: async () => false,
        assertCapacityAvailable: capacityCheck,
      })
    ).resolves.toBeNull()
    expect(capacityCheck).not.toHaveBeenCalled()
  })
})
