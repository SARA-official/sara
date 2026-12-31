import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))

const { emitLifecycle, emitActivity } = vi.hoisted(() => ({
  emitLifecycle: vi.fn(async () => undefined),
  emitActivity: vi.fn(async () => undefined),
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: {
    emitObjectLifecycleEventBestEffort: emitLifecycle,
    emitActivityEventBestEffort: emitActivity,
  },
}))

import type { Database } from '../config/database'
import { TaskSupportService } from './TaskSupportService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const TASK = '33333333-3333-4333-8333-333333333333'

const activeTask = {
  id: TASK,
  title: 'Important task',
  hat_id: null,
  friction_reason: null,
  friction_source: 'system_rule',
  support_level: 1,
  support_source: 'system_rule',
}

function database(selectResults: unknown[], updateResults: unknown[] = []) {
  type MockFunction = (...args: unknown[]) => unknown
  type MockBuilder = Record<string, MockFunction>
  const selects: MockBuilder[] = []
  const updates: MockBuilder[] = []
  const updateExpressions: unknown[] = []
  const db = {
    selectFrom: vi.fn(() => {
      const builder: MockBuilder = {}
      for (const method of ['select', 'selectAll', 'where', 'forUpdate']) {
        builder[method] = vi.fn((..._args: unknown[]) => builder)
      }
      builder.executeTakeFirst = vi.fn(
        async (..._args: unknown[]) => selectResults.shift() ?? undefined
      )
      selects.push(builder)
      return builder
    }),
    updateTable: vi.fn(() => {
      const builder: MockBuilder = {}
      const expressionBuilder = Object.assign(
        (...args: unknown[]) => ({ type: 'comparison', args }),
        { or: (args: unknown[]) => ({ type: 'or', args }) }
      )
      for (const method of ['set', 'returningAll', 'returning']) {
        builder[method] = vi.fn((..._args: unknown[]) => builder)
      }
      builder.where = vi.fn((...args: unknown[]) => {
        if (typeof args[0] === 'function') updateExpressions.push(args[0](expressionBuilder))
        return builder
      })
      builder.executeTakeFirst = vi.fn(async (..._args: unknown[]) => {
        const result = updateResults.shift()
        if (result instanceof Error) throw result
        return result === undefined ? { ...activeTask } : result
      })
      updates.push(builder)
      return builder
    }),
  }
  ;(db as any).transaction = vi.fn(() => ({
    execute: async (callback: (trx: unknown) => unknown) => callback(db),
  }))
  return { db: db as unknown as Kysely<Database>, selects, updates, updateExpressions }
}

describe('TaskSupportService authorization and active-row guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('retains internal source precedence while writing only active tasks', async () => {
    const { db, updates } = database(
      [{ ...activeTask }],
      [{ ...activeTask, friction_reason: 'too_big' }]
    )
    const service = new TaskSupportService(db)

    await expect(
      service.updateTaskFrictionReason({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        reason: 'too_big',
        source: 'manual_admin',
      })
    ).resolves.toMatchObject({ changed: true })

    expect(updates[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(updates[0].where).toHaveBeenCalledWith(expect.any(Function))
    expect(emitLifecycle).toHaveBeenCalledOnce()
  })

  it('does not return stale deleted data when the guarded friction UPDATE loses its active row', async () => {
    const { db, updates } = database([{ ...activeTask }], [null])
    const service = new TaskSupportService(db)

    await expect(
      service.updateTaskFrictionReason({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        reason: 'too_big',
        source: 'user_explicit',
      })
    ).rejects.toThrow('Task not found')

    expect(updates[0].where).toHaveBeenCalledWith(expect.any(Function))
    expect(emitLifecycle).not.toHaveBeenCalled()
  })

  it('does not overwrite when a higher-ranked source wins the guarded UPDATE race', async () => {
    const { db, updates } = database([{ ...activeTask }], [null])
    const service = new TaskSupportService(db)

    await expect(
      service.updateTaskSupportLevel({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        supportLevel: 5,
        source: 'manual_admin',
      })
    ).rejects.toThrow('Task not found')

    expect(updates[0].where).toHaveBeenCalledWith(expect.any(Function))
    expect(emitLifecycle).not.toHaveBeenCalled()
  })

  it('does not return stale deleted data when the guarded support UPDATE loses its active row', async () => {
    const { db, updates } = database([{ ...activeTask }], [null])
    const service = new TaskSupportService(db)

    await expect(
      service.updateTaskSupportLevel({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        supportLevel: 5,
        source: 'user_explicit',
      })
    ).rejects.toThrow('Task not found')

    expect(updates[0].where).toHaveBeenCalledWith(expect.any(Function))
    expect(emitLifecycle).not.toHaveBeenCalled()
  })

  it('loses to a higher-ranked source without writing or emitting', async () => {
    const { db, updates } = database([{ ...activeTask, support_source: 'manual_admin' }])
    const service = new TaskSupportService(db)

    const result = await service.updateTaskSupportLevel({
      tenantId: TENANT,
      userId: USER,
      taskId: TASK,
      supportLevel: 5,
      source: 'system_rule',
    })

    expect(result).toEqual({
      changed: false,
      task: { ...activeTask, support_source: 'manual_admin' },
    })
    expect(updates).toHaveLength(0)
    expect(emitLifecycle).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'equal-rank friction update',
      method: 'friction' as const,
      existing: { ...activeTask, friction_reason: 'old', friction_source: 'manual_admin' },
      updated: { ...activeTask, friction_reason: 'new', friction_source: 'manual_admin' },
      expected: { previous_friction_reason: 'old', previous_friction_source: 'manual_admin' },
    },
    {
      name: 'lower-ranked existing support update',
      method: 'support' as const,
      existing: { ...activeTask, support_level: 3, support_source: 'system_rule' },
      updated: { ...activeTask, support_level: 4, support_source: 'manual_admin' },
      expected: { support_level_before: 3, support_level_after: 4 },
    },
  ])('uses the locked pre-update row for $name event metadata', async (testCase) => {
    const { db, selects } = database([testCase.existing], [testCase.updated])
    const service = new TaskSupportService(db)

    if (testCase.method === 'friction') {
      await service.updateTaskFrictionReason({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        reason: 'new',
        source: 'manual_admin',
      })
    } else {
      await service.updateTaskSupportLevel({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        supportLevel: 4,
        source: 'manual_admin',
      })
    }

    expect(emitLifecycle).toHaveBeenLastCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining(testCase.expected) })
    )
    expect(selects[0].forUpdate).toHaveBeenCalledOnce()
  })

  it('does not write or emit for a soft-deleted task', async () => {
    const { db } = database([undefined])
    const service = new TaskSupportService(db)

    await expect(
      service.updateTaskSupportLevel({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        supportLevel: 4,
        source: 'user_explicit',
      })
    ).rejects.toThrow('Task not found')

    await expect(
      service.recordSupportOutcome({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        eventType: 'sara.support.offered',
        supportType: 'reminder',
        supportLevel: 2,
      })
    ).rejects.toThrow('Task not found')

    expect(db.updateTable).not.toHaveBeenCalled()
    expect(emitLifecycle).not.toHaveBeenCalled()
    expect(emitActivity).not.toHaveBeenCalled()
  })

  it('does not emit when an active-row update loses its row before returning', async () => {
    const { db, updates } = database(
      [{ ...activeTask }],
      [new Error('no active task row returned')]
    )
    const service = new TaskSupportService(db)

    await expect(
      service.updateTaskSupportLevel({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        supportLevel: 4,
        source: 'user_explicit',
      })
    ).rejects.toThrow('no active task row returned')

    expect(updates[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(emitLifecycle).not.toHaveBeenCalled()
  })

  it('does not emit ignored support after deletion between the read and event-boundary guard', async () => {
    const { db } = database([{ ...activeTask }], [null])
    const service = new TaskSupportService(db)

    await expect(
      service.recordSupportOutcome({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        eventType: 'sara.support.ignored',
        supportType: 'reminder',
        supportLevel: 2,
      })
    ).rejects.toThrow('Task not found')

    expect(emitActivity).not.toHaveBeenCalled()
  })
})
