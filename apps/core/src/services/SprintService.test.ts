import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))

const { emitLifecycle } = vi.hoisted(() => ({
  emitLifecycle: vi.fn(async () => undefined),
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: emitLifecycle },
}))
vi.mock('./ObjectRelationshipService', () => ({
  objectRelationshipService: { createRelationship: vi.fn() },
}))

import type { Database } from '../config/database'
import { SprintService } from './SprintService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const SPRINT = '33333333-3333-4333-8333-333333333333'

const activeSprint = {
  id: SPRINT,
  tenant_id: TENANT,
  user_id: USER,
  hat_id: null,
  title: 'Focus sprint',
  primary_object_type: 'task',
  primary_object_id: null,
  started_at: new Date('2026-09-21T10:00:00.000Z'),
  friction_reason: null,
  energy_after: null,
  actual_duration_ms: 0,
  status: 'active',
  outcome: null,
  planned_duration_minutes: 15,
}

function database(selectResults: unknown[] = [], updateResults: unknown[] = []) {
  type MockFunction = (...args: unknown[]) => unknown
  type MockBuilder = Record<string, MockFunction>
  const selects: MockBuilder[] = []
  const updates: MockBuilder[] = []
  const db = {
    selectFrom: vi.fn(() => {
      const builder: MockBuilder = {}
      for (const method of ['select', 'selectAll', 'where']) {
        builder[method] = vi.fn((..._args: unknown[]) => builder)
      }
      builder.executeTakeFirstOrThrow = vi.fn(async (..._args: unknown[]) => {
        const result = selectResults.shift()
        if (result instanceof Error) throw result
        if (result === undefined) throw new Error('no active sprint row')
        return result
      })
      selects.push(builder)
      return builder
    }),
    updateTable: vi.fn(() => {
      const builder: MockBuilder = {}
      for (const method of ['set', 'where', 'returningAll']) {
        builder[method] = vi.fn((..._args: unknown[]) => builder)
      }
      builder.executeTakeFirstOrThrow = vi.fn(async (..._args: unknown[]) => {
        const result = updateResults.shift()
        if (result instanceof Error) throw result
        if (result === undefined) throw new Error('no active sprint row')
        return result
      })
      updates.push(builder)
      return builder
    }),
  }
  return { db: db as unknown as Kysely<Database>, selects, updates }
}

describe('SprintService active-row lifecycle guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does not start a soft-deleted sprint or emit an event', async () => {
    const { db, updates } = database([], [new Error('no active sprint row')])
    const service = new SprintService(db)

    await expect(
      service.startSprint({ tenantId: TENANT, userId: USER, sprintId: SPRINT })
    ).rejects.toThrow('no active sprint row')

    expect(updates[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(emitLifecycle).not.toHaveBeenCalled()
  })

  it('does not complete a soft-deleted sprint or emit outcome events', async () => {
    const { db, selects } = database([undefined])
    const service = new SprintService(db)

    await expect(
      service.completeSprint({
        tenantId: TENANT,
        userId: USER,
        sprintId: SPRINT,
        outcome: 'completed',
      })
    ).rejects.toThrow('no active sprint row')

    expect(selects[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(db.updateTable).not.toHaveBeenCalled()
    expect(emitLifecycle).not.toHaveBeenCalled()
  })

  it('emits lifecycle events only after a guarded successful completion', async () => {
    const completed = { ...activeSprint, status: 'completed', outcome: 'completed' }
    const { db, selects, updates } = database([activeSprint], [completed])
    const service = new SprintService(db)

    await expect(
      service.completeSprint({
        tenantId: TENANT,
        userId: USER,
        sprintId: SPRINT,
        outcome: 'completed',
      })
    ).resolves.toEqual(completed)

    expect(selects[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(updates[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(emitLifecycle).toHaveBeenCalledTimes(2)
  })

  it('does not emit completion events when the guarded UPDATE fails after the active read', async () => {
    const { db, selects, updates } = database([activeSprint], [new Error('no active sprint row')])
    const service = new SprintService(db)

    await expect(
      service.completeSprint({
        tenantId: TENANT,
        userId: USER,
        sprintId: SPRINT,
        outcome: 'completed',
      })
    ).rejects.toThrow('no active sprint row')

    expect(selects[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(updates[0].where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(emitLifecycle).not.toHaveBeenCalled()
  })
})
