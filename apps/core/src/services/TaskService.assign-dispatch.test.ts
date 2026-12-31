import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskService } from './TaskService'
import type { RequestActorContext } from './logging/types'

const { dispatchCommittedHumanTask } = vi.hoisted(() => ({
  dispatchCommittedHumanTask: vi.fn(async () => null),
}))

vi.mock('../ai-employees/agentTrigger', () => ({ dispatchCommittedHumanTask }))
vi.mock('./logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn(async () => undefined) },
}))
vi.mock('./BoardMembershipService', () => ({
  boardMembershipService: { syncTaskMemberships: vi.fn(async () => undefined) },
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const TASK_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const AGENT_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_AGENT_ID = '55555555-5555-4555-8555-555555555555'

function setup(previousAgentId: string | null) {
  const task = {
    id: TASK_ID,
    tenant_id: TENANT_ID,
    assigned_agent_id: previousAgentId,
    title: 'Assigned task',
    status: 'in_progress',
    created_at: new Date('2026-12-01T04:00:00Z'),
    updated_at: new Date('2026-12-01T04:00:00Z'),
  }
  const readTask = {
    selectAll: () => readTask,
    select: () => readTask,
    where: () => readTask,
    $if: () => readTask,
    executeTakeFirst: async () => ({ ...task, updated_at_version: '2026-12-01 04:00:00+00' }),
  }
  const readAgent = {
    select: () => readAgent,
    where: () => readAgent,
    executeTakeFirst: async () => ({ id: AGENT_ID, tenant_id: TENANT_ID }),
  }
  const trx = {
    selectFrom: (table: string) => {
      if (table === 'task') return readTask
      if (table === 'agent') return readAgent
      throw new Error(`Unexpected table: ${table}`)
    },
    updateTable: () => ({
      set: (patch: Record<string, unknown>) => {
        const query = {
          where: () => query,
          returningAll: () => query,
          executeTakeFirst: async () => ({ ...task, ...patch }),
        }
        return query
      },
    }),
  }
  let committed = false
  const db = {
    transaction: () => ({
      execute: async <T>(callback: (transaction: typeof trx) => Promise<T>) => {
        const result = await callback(trx)
        committed = true
        return result
      },
    }),
  }
  const service = new TaskService(db as never)
  Object.assign(service, { taskAssigneeColumnCache: 'contact_id' })
  const afterUpdate = vi.spyOn(service, 'afterTaskUpdateCommitted').mockImplementation(async () => {
    expect(committed).toBe(true)
  })
  return { db, service, afterUpdate }
}

const user: RequestActorContext = {
  actorId: USER_ID,
  actorType: 'user',
  tenantId: TENANT_ID,
  source: 'api',
  traceId: 'task-assignment',
}

describe('TaskService assignment dispatch after commit', () => {
  beforeEach(() => dispatchCommittedHumanTask.mockClear())

  it.each([null, OTHER_AGENT_ID])('dispatches once after changing the assignee from %s', async (previousAgentId) => {
    const { db, service, afterUpdate } = setup(previousAgentId)
    await service.update(TASK_ID, { assignedAgentId: AGENT_ID }, user, TENANT_ID)
    await vi.dynamicImportSettled()

    expect(dispatchCommittedHumanTask).toHaveBeenCalledTimes(1)
    expect(dispatchCommittedHumanTask).toHaveBeenCalledWith({ tenantId: TENANT_ID, taskId: TASK_ID }, db)
    expect(dispatchCommittedHumanTask.mock.invocationCallOrder[0]).toBeGreaterThan(
      afterUpdate.mock.invocationCallOrder[0]!
    )
  })

  it('does not dispatch on a title-only edit to an assigned task', async () => {
    const { service } = setup(AGENT_ID)
    await service.update(TASK_ID, { title: 'Edited title' }, user, TENANT_ID)
    await vi.dynamicImportSettled()

    expect(dispatchCommittedHumanTask).not.toHaveBeenCalled()
  })

  it('does not dispatch on assignment by an AI employee', async () => {
    const { service } = setup(null)
    const agent: RequestActorContext = { ...user, actorId: OTHER_AGENT_ID, actorType: 'ai_employee' }
    await service.update(TASK_ID, { assignedAgentId: AGENT_ID }, agent, TENANT_ID)
    await vi.dynamicImportSettled()

    expect(dispatchCommittedHumanTask).not.toHaveBeenCalled()
  })
})
