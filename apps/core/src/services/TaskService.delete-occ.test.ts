import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const EXACT_UPDATED_AT = '2026-09-01 10:11:12.123456+00'

const state = vi.hoisted(() => ({ database: null as unknown, whereClauses: [] as unknown[][] }))

vi.mock('../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: () => state.database }))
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
  getKnowledgeJobService: () => ({ invalidatePrimaryEntity: vi.fn(async () => undefined) }),
}))
vi.mock('./TaskRealtimeService', () => ({ publishTaskRealtimeEvent: vi.fn() }))
vi.mock('./BoardMembershipService', () => ({
  boardMembershipService: { tombstoneTask: vi.fn(async () => undefined) },
}))
vi.mock('./prepared-metadata', () => ({
  PreparedObjectRegistrationService: class {},
  preparedObjectRegistrationService: { registerTask: vi.fn(async () => undefined) },
}))
vi.mock('./NotificationService', () => ({ notificationService: {} }))

import { taskService } from './TaskService'

const task = {
  id: TASK_ID,
  tenant_id: TENANT_ID,
  title: 'Historical microsecond Task',
  status: 'todo',
  updated_at: new Date('2026-09-01T10:11:12.123Z'),
  deleted_at: null,
}

function fakeDatabase() {
  const select = {
    selectAll: () => select,
    select: () => select,
    where: () => select,
    executeTakeFirst: vi.fn(async () => ({ ...task, updated_at_version: EXACT_UPDATED_AT })),
  }
  const update = {
    set: () => update,
    where: (...args: unknown[]) => {
      state.whereClauses.push(args)
      return update
    },
    returningAll: () => update,
    executeTakeFirst: vi.fn(async () => ({ ...task, deleted_at: new Date() })),
  }
  const trx = {
    selectFrom: () => select,
    updateTable: () => update,
  }
  return { transaction: () => ({ execute: (run: (db: typeof trx) => unknown) => run(trx) }) }
}

describe('TaskService.delete exact version fence', () => {
  beforeEach(() => {
    state.database = fakeDatabase()
    state.whereClauses = []
  })

  it('compares the database microsecond token instead of the truncated JS Date', async () => {
    await taskService.delete(TASK_ID, TENANT_ID, {
      actorType: 'user',
      actorId: '22222222-2222-4222-8222-222222222222',
      tenantId: TENANT_ID,
      source: 'api',
      traceId: 'task-delete-occ-test',
    })
    const exactClause = state.whereClauses.find(([first]) =>
      Boolean(first && typeof first === 'object' && 'toOperationNode' in first)
    )
    expect(exactClause).toBeDefined()
    const raw = (
      exactClause?.[0] as {
        toOperationNode: () => {
          sqlFragments: string[]
          parameters: Array<{ kind: string; value: unknown }>
        }
      }
    ).toOperationNode()
    expect(raw.sqlFragments.join('')).toContain('updated_at = ')
    expect(raw.parameters[0]).toEqual({ kind: 'ValueNode', value: EXACT_UPDATED_AT })
    expect(raw.parameters[0]?.value).not.toEqual(task.updated_at)
  })
})
