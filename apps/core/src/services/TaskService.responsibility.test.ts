import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const TASK_ID = '44444444-4444-4444-8444-444444444444'
const EMPLOYEE_ID = '55555555-5555-4555-8555-555555555555'
const NEXT_EMPLOYEE_ID = '66666666-6666-4666-8666-666666666666'
const HAT_ID = '77777777-7777-4777-8777-777777777777'
const PREALLOCATED_TASK_ID = '88888888-8888-4888-8888-888888888888'

const state = vi.hoisted(() => ({
  audit: vi.fn(),
  mandate: null as Record<string, unknown> | null,
  mandateWrites: 0,
  taskOverrides: {} as Record<string, unknown>,
  taskUpdate: null as Record<string, unknown> | null,
  employeeActive: true,
  employeeTenant: '11111111-1111-4111-8111-111111111111',
}))

vi.mock('./logging/AuditLogService', () => ({
  auditLogService: { logMutation: state.audit },
}))
vi.mock('./logging/TelemetryService', () => ({
  telemetryService: { logConflict: vi.fn(async () => undefined) },
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn(async () => undefined) },
}))
vi.mock('./TaskRealtimeService', () => ({ publishTaskRealtimeEvent: vi.fn() }))
vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn(async () => undefined) }),
}))
vi.mock('./prepared-metadata', () => ({
  PreparedObjectRegistrationService: class {
    async registerAIProposalById() {
      return { ok: true }
    }
  },
  preparedObjectRegistrationService: { registerTask: vi.fn(async () => undefined) },
}))
vi.mock('./BoardMembershipService', () => ({
  boardMembershipService: { syncTaskMemberships: vi.fn(async () => undefined) },
}))

import { TaskService } from './TaskService'
import { boardMembershipService } from './BoardMembershipService'

const task = {
  id: TASK_ID,
  parent_task_id: null,
  contact_id: null,
  company_id: null,
  board_id: null,
  goal_id: null,
  project_id: null,
  initiative_id: null,
  hat_id: '77777777-7777-4777-8777-777777777777',
  assignee_user_profile_id: null,
  assigned_agent_id: null,
  created_by_user_profile_id: USER_ID,
  created_by_agent_id: null,
  origin_proposal_id: null,
  agent_loop_version: 'task_execution_v1',
  title: 'Owned Task',
  description: null,
  status: 'todo',
  control_state: 'active',
  paused_at: null,
  stopped_at: null,
  due_date: null,
  priority: 'medium',
  completed_at: null,
  tenant_id: TENANT_ID,
  created_at: new Date('2026-09-01T00:00:00Z'),
  updated_at: new Date('2026-09-01T00:00:00Z'),
  deleted_at: null,
}

function fakeTransaction() {
  let requestedEmployeeId: string | undefined
  let requestedTenantId: string | undefined
  let expectedVersion: string | undefined
  const read = (table: string) => {
    const query = {
      selectAll: () => query,
      select: () => query,
      forUpdate: () => query,
      forNoKeyUpdate: () => query,
      $if: (condition: boolean, callback: (query: any) => unknown) => condition ? callback(query) : query,
      where: (column: string, _operator: string, value: unknown) => {
        if (column === 'id' && table === 'agent') requestedEmployeeId = String(value)
        if (column === 'tenant_id' && table === 'agent') requestedTenantId = String(value)
        return query
      },
      executeTakeFirst: async () => {
        if (table === 'task') {
          return {
            ...task,
            ...state.taskOverrides,
            updated_at_version: '2026-09-01 00:00:00+00',
          }
        }
        if (table === 'user_profiles') return { id: USER_ID }
        if (table === 'agent') {
          return state.employeeActive &&
            requestedTenantId === state.employeeTenant &&
            [EMPLOYEE_ID, NEXT_EMPLOYEE_ID].includes(requestedEmployeeId ?? '')
            ? { id: requestedEmployeeId }
            : undefined
        }
        if (table === 'task_responsibility_mandate') return state.mandate
        throw new Error(`Unexpected read: ${table}`)
      },
    }
    return query
  }
  const update = (table: string) => {
    let values: Record<string, unknown> = {}
    const query = {
      set: (input: Record<string, unknown>) => {
        values = input
        return query
      },
      where: (column: string, _operator: string, value: unknown) => {
        if (column === 'mandate_version') expectedVersion = String(value)
        return query
      },
      returningAll: () => query,
      executeTakeFirst: async () => {
        if (table === 'task') {
          state.taskUpdate = values
          return { ...task, ...state.taskOverrides, ...values }
        }
        if (table === 'task_responsibility_mandate') {
          if (!state.mandate || String(state.mandate.mandate_version) !== expectedVersion) {
            return undefined
          }
          state.mandateWrites += 1
          state.mandate = { ...state.mandate, ...values }
          return state.mandate
        }
        throw new Error(`Unexpected update: ${table}`)
      },
    }
    return query
  }
  const insert = (table: string) => {
    let values: Record<string, unknown> = {}
    const query = {
      values: (input: Record<string, unknown>) => {
        values = input
        return query
      },
      onConflict: () => query,
      returningAll: () => query,
      executeTakeFirst: async () => {
        if (table !== 'task_responsibility_mandate') throw new Error(`Unexpected insert: ${table}`)
        if (state.mandate) return undefined
        state.mandateWrites += 1
        state.mandate = values
        return values
      },
    }
    return query
  }
  return {
    selectFrom: read,
    updateTable: update,
    insertInto: insert,
  }
}

function actor(tenantId = TENANT_ID, actorType: 'user' | 'ai_employee' = 'user') {
  return { actorType, actorId: USER_ID, tenantId, source: 'api', traceId: 'task-mandate-test' }
}

async function update(
  input: Parameters<TaskService['updateWithinTransaction']>[2],
  context = actor()
) {
  const service = new TaskService()
  ;(service as unknown as { taskAssigneeColumnCache: string }).taskAssigneeColumnCache =
    'contact_id'
  return service.updateWithinTransaction(
    fakeTransaction() as never,
    TASK_ID,
    input,
    context,
    TENANT_ID
  )
}

describe('TaskService explicit responsibility mandate', () => {
  beforeEach(() => {
    state.audit.mockReset().mockResolvedValue(undefined)
    vi.mocked(boardMembershipService.syncTaskMemberships).mockClear()
    state.mandate = null
    state.mandateWrites = 0
    state.taskOverrides = {}
    state.taskUpdate = null
    state.employeeActive = true
    state.employeeTenant = TENANT_ID
  })

  it('moves only status without membership resync while retaining the task audit and mandate', async () => {
    state.mandate = { responsible_employee_id: EMPLOYEE_ID, mandate_version: 7 }
    const originalMandate = { ...state.mandate }
    await update({ status: 'review', expectedUpdatedAt: task.updated_at })
    expect(state.taskUpdate).toMatchObject({ status: 'review' })
    expect(boardMembershipService.syncTaskMemberships).not.toHaveBeenCalled()
    expect(state.mandate).toEqual(originalMandate)
    expect(state.mandateWrites).toBe(0)
    expect(state.audit).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ tenantId: TENANT_ID }),
      expect.objectContaining({ revisions: [expect.objectContaining({ tableName: 'task', op: 'U' })] })
    )
  })

  it('retains membership sync when a status move also changes assignment', async () => {
    await update({ status: 'review', assignedAgentId: EMPLOYEE_ID })
    expect(boardMembershipService.syncTaskMemberships).toHaveBeenCalledOnce()
    expect(state.taskUpdate).toMatchObject({ status: 'review', assigned_agent_id: EMPLOYEE_ID })
  })

  it('rejects a stale status move before membership or audit writes', async () => {
    await expect(update({ status: 'review', expectedUpdatedAt: '2020-01-01T00:00:00Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    expect(boardMembershipService.syncTaskMemberships).not.toHaveBeenCalled()
    expect(state.audit).not.toHaveBeenCalled()
  })

  it('creates version 1 only through explicit responsibility input and audits it', async () => {
    await update({ assignedAgentId: EMPLOYEE_ID })
    expect(state.mandateWrites).toBe(0)

    await update({
      responsibility: { responsibleEmployeeId: EMPLOYEE_ID, expectedMandateVersion: 0 },
    })
    expect(state.mandate).toMatchObject({
      tenant_id: TENANT_ID,
      task_id: TASK_ID,
      responsibility_ref: `responsibility:${TASK_ID}`,
      responsible_employee_id: EMPLOYEE_ID,
      mandate_version: 1,
    })
    expect(state.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        revisions: expect.arrayContaining([
          expect.objectContaining({ tableName: 'task_responsibility_mandate', op: 'I' }),
        ]),
      })
    )
  })

  it('transitions a queued Task to explicit assignment when the existing UI assigns an agent', async () => {
    state.taskOverrides = {
      ai_assignment_mode: 'team_queue',
      ai_assignment_source: 'explicit',
      ai_routing_keys: ['research'],
      assigned_agent_id: null,
      assignee_user_profile_id: null,
    }

    await update({ assignedAgentId: EMPLOYEE_ID })

    expect(state.taskUpdate).toMatchObject({
      assigned_agent_id: EMPLOYEE_ID,
      ai_assignment_mode: 'explicit',
      ai_assignment_source: 'explicit',
      ai_routing_keys: [],
    })
  })

  it('transfers only with the exact current mandate version', async () => {
    state.mandate = {
      tenant_id: TENANT_ID,
      task_id: TASK_ID,
      responsibility_ref: `responsibility:${TASK_ID}`,
      responsible_employee_id: EMPLOYEE_ID,
      mandate_version: '2',
    }
    await expect(
      update({
        responsibility: { responsibleEmployeeId: NEXT_EMPLOYEE_ID, expectedMandateVersion: 1 },
      })
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(state.mandateWrites).toBe(0)

    await update({
      responsibility: { responsibleEmployeeId: NEXT_EMPLOYEE_ID, expectedMandateVersion: 2 },
    })
    expect(state.mandate).toMatchObject({
      responsible_employee_id: NEXT_EMPLOYEE_ID,
      mandate_version: 3,
    })
    expect(state.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        revisions: expect.arrayContaining([
          expect.objectContaining({ tableName: 'task_responsibility_mandate', op: 'U' }),
        ]),
      })
    )
  })

  it('does not treat version zero as permission to replace an existing mandate', async () => {
    state.mandate = {
      tenant_id: TENANT_ID,
      task_id: TASK_ID,
      responsibility_ref: `responsibility:${TASK_ID}`,
      responsible_employee_id: EMPLOYEE_ID,
      mandate_version: '1',
    }
    await expect(
      update({
        responsibility: { responsibleEmployeeId: NEXT_EMPLOYEE_ID, expectedMandateVersion: 0 },
      })
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(state.mandateWrites).toBe(0)
  })

  it('refuses a cross-tenant actor or employee, disabled employee, and non-user actor', async () => {
    await expect(
      update(
        { responsibility: { responsibleEmployeeId: EMPLOYEE_ID, expectedMandateVersion: 0 } },
        actor(OTHER_TENANT_ID)
      )
    ).rejects.toMatchObject({ statusCode: 403 })
    state.employeeTenant = OTHER_TENANT_ID
    await expect(
      update({ responsibility: { responsibleEmployeeId: EMPLOYEE_ID, expectedMandateVersion: 0 } })
    ).rejects.toMatchObject({ statusCode: 404 })
    state.employeeTenant = TENANT_ID
    state.employeeActive = false
    await expect(
      update({ responsibility: { responsibleEmployeeId: EMPLOYEE_ID, expectedMandateVersion: 0 } })
    ).rejects.toMatchObject({ statusCode: 404 })
    state.employeeActive = true
    await expect(
      update(
        { responsibility: { responsibleEmployeeId: EMPLOYEE_ID, expectedMandateVersion: 0 } },
        actor(TENANT_ID, 'ai_employee')
      )
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(state.mandateWrites).toBe(0)
  })

  it('uses a CoreEngine-preallocated id only through the transaction-owned canonical writer', async () => {
    let insertedTask: Record<string, unknown> | undefined
    const transaction = {
      selectFrom(table: string) {
        let requestedId: string | undefined
        let requestedTenantId: string | undefined
        const query = {
          selectAll: () => query,
          select: () => query,
          where: (column: string, _operator: string, value: unknown) => {
            if (column === 'id') requestedId = String(value)
            if (column === 'tenant_id') requestedTenantId = String(value)
            return query
          },
          executeTakeFirst: async () => {
            if (table === 'hats') {
              return requestedId === HAT_ID && requestedTenantId === TENANT_ID
                ? { id: HAT_ID }
                : undefined
            }
            if (table === 'agent') {
              return requestedTenantId === TENANT_ID &&
                [EMPLOYEE_ID, NEXT_EMPLOYEE_ID].includes(requestedId ?? '')
                ? { id: requestedId, tenant_id: TENANT_ID }
                : undefined
            }
            throw new Error(`Unexpected read: ${table}`)
          },
        }
        return query
      },
      insertInto(table: string) {
        let values: Record<string, unknown> = {}
        const query = {
          values: (input: Record<string, unknown>) => {
            values = input
            return query
          },
          returningAll: () => query,
          executeTakeFirstOrThrow: async () => {
            if (table !== 'task') throw new Error(`Unexpected insert: ${table}`)
            insertedTask = values
            return values
          },
        }
        return query
      },
    }
    const service = new TaskService()
    ;(service as unknown as { taskAssigneeColumnCache: string }).taskAssigneeColumnCache =
      'contact_id'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      const result = await service.createWithinTransaction(
        transaction as never,
        {
          tenantId: TENANT_ID,
          title: 'Delegated task',
          hatId: HAT_ID,
          assignedAgentId: NEXT_EMPLOYEE_ID,
          status: 'todo',
        },
        {
          actorType: 'ai_employee',
          actorId: EMPLOYEE_ID,
          tenantId: TENANT_ID,
          source: 'canonical-agent',
          traceId: 'delegation-task-id-test',
        } as never,
        { taskId: PREALLOCATED_TASK_ID }
      )

      expect(result).toEqual({ id: PREALLOCATED_TASK_ID, created: true })
      expect(insertedTask).toMatchObject({
        id: PREALLOCATED_TASK_ID,
        tenant_id: TENANT_ID,
        assigned_agent_id: NEXT_EMPLOYEE_ID,
        created_by_agent_id: EMPLOYEE_ID,
        title: 'Delegated task',
      })

      const invalidIdTransaction = {
        selectFrom: vi.fn(),
        insertInto: vi.fn(),
      }
      await expect(
        new TaskService().createWithinTransaction(
          invalidIdTransaction as never,
          { tenantId: TENANT_ID, title: 'Invalid ID task' },
          undefined,
          { taskId: 'not-a-uuid' }
        )
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      expect(invalidIdTransaction.selectFrom).not.toHaveBeenCalled()
      expect(invalidIdTransaction.insertInto).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
