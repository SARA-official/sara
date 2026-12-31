import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../ai-employees/registry', () => ({
  getDefaultNewTaskAgentLoopVersionId: () => 'canonical',
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const BOARD_ID = '22222222-2222-4222-8222-222222222222'
const EXPLICIT_INITIATIVE_ID = '33333333-3333-4333-8333-333333333333'
const BOARD_INITIATIVE_ID = '44444444-4444-4444-8444-444444444444'
const HAT_ID = '55555555-5555-4555-8555-555555555555'

const state = vi.hoisted(() => {
  const context: {
    boardContext: {
      projectId: null
      initiativeId: string | null
      goalId: null
      hatId: string
    } | null
  } = { boardContext: null }
  return {
    context,
    getTaskContextForBoard: vi.fn(() => context.boardContext),
  }
})

vi.mock('./TaskBoardService', () => ({
  taskBoardService: { getTaskContextForBoard: state.getTaskContextForBoard },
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
vi.mock('./NotificationService', () => ({ notificationService: {} }))
vi.mock('./BoardMembershipService', () => ({
  boardMembershipService: { syncTaskMemberships: vi.fn(async () => undefined) },
}))

import { TaskService } from './TaskService'

function fakeTransaction() {
  let insertedTask: Record<string, unknown> | undefined
  const transaction = {
    insertInto(table: string) {
      if (table !== 'task') throw new Error(`Unexpected insert: ${table}`)
      let values: Record<string, unknown>
      const query = {
        values(input: Record<string, unknown>) {
          values = input
          return query
        },
        returningAll: () => query,
        executeTakeFirstOrThrow: async () => {
          insertedTask = values
          return values
        },
      }
      return query
    },
  }
  return {
    transaction,
    getInsertedTask: () => insertedTask,
  }
}

async function createTask(initiativeId?: string) {
  const { transaction, getInsertedTask } = fakeTransaction()
  const service = new TaskService()
  ;(service as unknown as { taskAssigneeColumnCache: 'contact_id' }).taskAssigneeColumnCache =
    'contact_id'
  const internalMethods = service as unknown as {
    recordTaskTimelineEvent: (...args: never[]) => Promise<void>
    emitTaskActivityEvent: (...args: never[]) => Promise<void>
  }
  internalMethods.recordTaskTimelineEvent = vi.fn(async () => undefined)
  internalMethods.emitTaskActivityEvent = vi.fn(async () => undefined)

  await service.createWithinTransaction(
    transaction as never,
    {
      tenantId: TENANT_ID,
      title: 'Initiative-associated task',
      boardId: BOARD_ID,
      ...(initiativeId === undefined ? {} : { initiativeId }),
    },
    {
      actorType: 'system',
      actorId: '00000000-0000-0000-0000-000000000000',
      source: 'initiative-task-create-test',
      traceId: 'initiative-task-create-test',
    }
  )

  return getInsertedTask()
}

describe('TaskService task creation Initiative association', () => {
  beforeEach(() => {
    state.context.boardContext = {
      projectId: null,
      initiativeId: BOARD_INITIATIVE_ID,
      goalId: null,
      hatId: HAT_ID,
    }
    state.getTaskContextForBoard.mockClear()
  })

  it('preserves an explicit Initiative when the selected Board has another Initiative context', async () => {
    const insertedTask = await createTask(EXPLICIT_INITIATIVE_ID)

    expect(insertedTask).toMatchObject({
      board_id: BOARD_ID,
      initiative_id: EXPLICIT_INITIATIVE_ID,
      ai_assignment_mode: 'explicit',
      ai_routing_keys: [],
      ai_assignment_source: 'explicit',
    })
    expect(insertedTask).not.toHaveProperty('ai_assignment_version')
    expect(state.getTaskContextForBoard).toHaveBeenCalledWith(
      expect.anything(),
      BOARD_ID,
      TENANT_ID
    )
  })

  it('uses the Board Initiative context when no explicit Initiative is supplied', async () => {
    const insertedTask = await createTask()

    expect(insertedTask).toMatchObject({
      board_id: BOARD_ID,
      initiative_id: BOARD_INITIATIVE_ID,
      ai_assignment_mode: 'explicit',
      ai_routing_keys: [],
      ai_assignment_source: 'explicit',
    })
  })
})
