import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const HAT_ID = '44444444-4444-4444-8444-444444444444'

const state = vi.hoisted(() => ({
  database: null as unknown,
  updateData: null as Record<string, unknown> | null,
}))

vi.mock('../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => state.database,
}))

vi.mock('./logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))

vi.mock('./logging/TelemetryService', () => ({
  telemetryService: { logConflict: vi.fn(async () => undefined) },
}))

vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn(async () => undefined) },
}))

vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn(async () => undefined) }),
}))

vi.mock('./TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: vi.fn(),
}))

vi.mock('./prepared-metadata', () => ({
  PreparedObjectRegistrationService: class {
    async registerAIProposalById() {
      return { ok: true }
    }
  },
  preparedObjectRegistrationService: { registerTask: vi.fn(async () => undefined) },
}))

vi.mock('./NotificationService', () => ({
  notificationService: {
    notifyTaskReviewReady: vi.fn(async () => undefined),
    getSourceRunOrigin: vi.fn(async (input: { sourceRunId?: string }) => input.sourceRunId ? 'acceptance' : undefined),
    resolveTaskReviewNotifications: vi.fn(async () => undefined),
  },
}))

import { taskService } from './TaskService'

const existingTask = {
  id: TASK_ID,
  parent_task_id: null,
  contact_id: null,
  person_id: null,
  company_id: null,
  board_id: null,
  goal_id: null,
  project_id: null,
  initiative_id: null,
  hat_id: HAT_ID,
  assignee_user_profile_id: null,
  assigned_agent_id: null,
  created_by_user_profile_id: USER_ID,
  created_by_agent_id: null,
  origin_proposal_id: null,
  agent_loop_version: 'task_execution_v1',
  title: 'Task with due date',
  description: null,
  status: 'todo',
  control_state: 'active',
  paused_at: null,
  stopped_at: null,
  due_date: new Date('2026-09-01T00:00:00.000Z'),
  priority: 'medium',
  completed_at: null,
  tenant_id: TENANT_ID,
  created_at: new Date('2026-08-01T00:00:00.000Z'),
  updated_at: new Date('2026-08-14T00:00:00.000Z'),
  deleted_at: null,
}

function createFakeDatabase() {
  const selectQuery = {
    selectAll: () => selectQuery,
    select: () => selectQuery,
    where: () => selectQuery,
    executeTakeFirst: vi.fn(async () => ({
      ...existingTask,
      updated_at_version: '2026-08-14 00:00:00+00',
    })),
  }
  const updateQuery = {
    set: (updateData: Record<string, unknown>) => {
      state.updateData = updateData
      return updateQuery
    },
    where: () => updateQuery,
    returningAll: () => updateQuery,
    executeTakeFirst: vi.fn(async () => ({ ...existingTask, ...state.updateData })),
  }
  const transactionExecutor = {
    selectFrom: vi.fn(() => selectQuery),
    updateTable: vi.fn(() => updateQuery),
  }

  return {
    transaction: () => ({
      execute: (callback: (transaction: typeof transactionExecutor) => unknown) =>
        callback(transactionExecutor),
    }),
  }
}

describe('TaskService due-date persistence', () => {
  beforeEach(() => {
    state.updateData = null
    state.database = createFakeDatabase()
    ;(taskService as unknown as { taskAssigneeColumnCache: string }).taskAssigneeColumnCache =
      'contact_id'
  })

  it('omits the due-date column when the update value is undefined', async () => {
    const updated = await taskService.update(
      TASK_ID,
      { dueDate: undefined },
      {
        actorType: 'user',
        actorId: USER_ID,
        tenantId: TENANT_ID,
        source: 'api',
        traceId: 'trace-omit-task-due-date',
      },
      TENANT_ID
    )

    expect(state.updateData).not.toHaveProperty('due_date')
    expect(updated.due_date).toBe('2026-09-01T00:00:00.000Z')
  })

  it('persists an explicit null instead of omitting the due-date update', async () => {
    const updated = await taskService.update(
      TASK_ID,
      { dueDate: null },
      {
        actorType: 'user',
        actorId: USER_ID,
        tenantId: TENANT_ID,
        source: 'api',
        traceId: 'trace-clear-task-due-date',
      },
      TENANT_ID
    )

    expect(state.updateData).toHaveProperty('due_date', null)
    expect(updated.due_date).toBeNull()
  })
})


describe('Task review notification provenance', () => {
  beforeEach(() => vi.clearAllMocks())
it('forwards only the producing run after a committed task review, preserving manual requests', async () => {
  const { notificationService } = await import('./NotificationService')
  const task = { ...existingTask, tenant_id: TENANT_ID, status: 'review' }
  await taskService.afterTaskUpdateCommitted(task as any, 'in_progress', undefined, 'exact-producing-run')
  expect(notificationService.getSourceRunOrigin).toHaveBeenCalledWith({ tenantId: TENANT_ID, sourceRunId: 'exact-producing-run' })
  expect(notificationService.notifyTaskReviewReady).toHaveBeenLastCalledWith(expect.objectContaining({ origin: 'acceptance' }))
  await taskService.afterTaskUpdateCommitted(task as any, 'in_progress', undefined)
  expect(notificationService.notifyTaskReviewReady).toHaveBeenLastCalledWith(expect.objectContaining({ origin: undefined }))
})


it('keeps a committed Task successful and logs an unavailable explicit source without notifying as Owner', async () => {
  const { notificationService } = await import('./NotificationService')
  vi.mocked(notificationService.getSourceRunOrigin).mockRejectedValueOnce(new Error('NOTIFICATION_SOURCE_RUN_UNAVAILABLE'))
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    await expect(taskService.afterTaskUpdateCommitted({ ...existingTask, tenant_id: TENANT_ID, status: 'review' } as any,
      'in_progress', undefined, 'unreadable-run')).resolves.toBeUndefined()
    await new Promise(resolve => setImmediate(resolve))
    expect(notificationService.notifyTaskReviewReady).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledTimes(1)
  } finally { error.mockRestore() }
})

})
