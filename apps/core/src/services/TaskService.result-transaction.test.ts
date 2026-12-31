import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Kysely, Transaction } from 'kysely'

import type { Database } from '../config/database'
import type { CreateTaskResultInput, TaskResult } from './TaskService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const TASK_ID = '22222222-2222-4222-8222-222222222222'
const RESULT_ID = '33333333-3333-4333-8333-333333333333'
const TASK_UPDATED_AT = new Date('2026-10-08T10:00:00.123Z')

const state = vi.hoisted(() => ({
  committed: false,
  rolledBack: false,
  failInsert: false,
  published: [] as Array<{ event: Record<string, unknown>; afterCommit: boolean }>,
}))

vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('../ai-employees/registry', () => ({
  getDefaultNewTaskAgentLoopVersionId: () => 'canonical',
}))
vi.mock('./TaskBoardService', () => ({ taskBoardService: {} }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: { logMutation: vi.fn() } }))
vi.mock('./logging/TelemetryService', () => ({ telemetryService: { logConflict: vi.fn() } }))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn() },
}))
vi.mock('./TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: (event: Record<string, unknown>) => {
    state.published.push({ event, afterCommit: state.committed })
  },
}))
vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn() }),
}))
vi.mock('./prepared-metadata', () => ({
  PreparedObjectRegistrationService: class {},
  preparedObjectRegistrationService: { registerTask: vi.fn() },
}))
vi.mock('./NotificationService', () => ({ notificationService: {} }))
vi.mock('./BoardMembershipService', () => ({ boardMembershipService: {} }))

import { TaskService } from './TaskService'

function makeFixture() {
  const taskRow = { updated_at: TASK_UPDATED_AT }
  const existingResult = {
    id: RESULT_ID,
    task_id: TASK_ID,
    subtask_id: null,
    tenant_id: TENANT_ID,
    result_type: 'json',
    title: 'Setup run',
    content: null,
    content_json: { stage: 'draft' },
    metadata_json: { schema: 'company_setup_run.v1' },
    status: 'draft',
    created_by_user_profile_id: null,
    created_by_agent_id: null,
    agent_session_id: null,
    agent_session_run_id: null,
    agent_session_step_id: null,
    created_at: TASK_UPDATED_AT,
    updated_at: TASK_UPDATED_AT,
    deleted_at: null,
  }
  let insertedValues: Record<string, unknown> | null = null
  let updatePatch: Record<string, unknown> | null = null
  let transactionCalls = 0
  const updateWhere: unknown[][] = []

  const trx = {
    selectFrom(table: string) {
      let query: any
      query = {
        select: () => query,
        selectAll: () => query,
        where: () => query,
        executeTakeFirst: async () => (table === 'task' ? taskRow : existingResult),
      }
      return query
    },
    insertInto(table: string) {
      if (table !== 'task_result') throw new Error(`Unexpected insert table ${table}`)
      let query: any
      query = {
        values: (values: Record<string, unknown>) => {
          insertedValues = values
          return query
        },
        returningAll: () => query,
        executeTakeFirstOrThrow: async () => {
          if (state.failInsert) throw new Error('simulated result insert failure')
          if (!insertedValues) throw new Error('result insert values were not captured')
          return insertedValues
        },
      }
      return query
    },
    updateTable(table: string) {
      if (table !== 'task_result') throw new Error(`Unexpected update table ${table}`)
      let query: any
      query = {
        set: (patch: Record<string, unknown>) => {
          updatePatch = patch
          return query
        },
        where: (...clause: unknown[]) => {
          updateWhere.push(clause)
          return query
        },
        returningAll: () => query,
        executeTakeFirst: async () => (updatePatch ? { ...existingResult, ...updatePatch } : null),
      }
      return query
    },
  }

  const db = {
    selectFrom: () => {
      throw new Error('result transaction method bypassed its supplied transaction')
    },
    transaction: () => {
      transactionCalls += 1
      return {
        execute: async (work: (trx: Transaction<Database>) => Promise<unknown>) => {
          state.committed = false
          state.rolledBack = false
          try {
            const result = await work(trx as unknown as Transaction<Database>)
            state.committed = true
            return result
          } catch (error) {
            state.rolledBack = true
            throw error
          }
        },
      }
    },
  }

  return {
    db: db as unknown as Kysely<Database>,
    trx: trx as unknown as Transaction<Database>,
    updateWhere,
    getTransactionCalls: () => transactionCalls,
  }
}

function createInput(): CreateTaskResultInput {
  return {
    taskId: TASK_ID,
    tenantId: TENANT_ID,
    resultType: 'json',
    title: 'Setup run',
    contentJson: { stage: 'draft' },
    metadataJson: { schema: 'company_setup_run.v1' },
    status: 'draft',
    expectedTaskUpdatedAt: TASK_UPDATED_AT,
  }
}

describe('TaskService result transaction seam', () => {
  beforeEach(() => {
    state.committed = false
    state.rolledBack = false
    state.failInsert = false
    state.published = []
  })

  it('creates against the caller transaction and publishes only after the outer commit', async () => {
    const fixture = makeFixture()
    const service = new TaskService(fixture.db)
    let result!: TaskResult

    expect(fixture.getTransactionCalls()).toBe(0)
    await fixture.db.transaction().execute(async (trx) => {
      result = await service.createResultWithinTransaction(trx, createInput())
      expect(state.published).toHaveLength(0)
      return result
    })

    expect(fixture.getTransactionCalls()).toBe(1)
    expect(result).toMatchObject({ task_id: TASK_ID, tenant_id: TENANT_ID, status: 'draft' })
    expect(state.committed).toBe(true)
    expect(state.published).toHaveLength(0)

    service.publishResultEventAfterCommit(result, 'created')
    expect(state.published).toEqual([
      {
        afterCommit: true,
        event: {
          tenantId: TENANT_ID,
          taskId: TASK_ID,
          kind: 'task.result.created',
          source: 'task_service.createResult',
          payload: { result_id: result.id, status: 'draft' },
        },
      },
    ])
  })

  it('does not publish when the caller transaction rolls back after result creation', async () => {
    const fixture = makeFixture()
    const service = new TaskService(fixture.db)
    let createdResult: TaskResult | undefined

    await expect(
      fixture.db.transaction().execute(async (trx) => {
        createdResult = await service.createResultWithinTransaction(trx, createInput())
        expect(createdResult).toMatchObject({ task_id: TASK_ID, tenant_id: TENANT_ID })
        throw new Error('simulated outer transaction rollback')
      })
    ).rejects.toThrow('simulated outer transaction rollback')

    expect(createdResult).toBeDefined()
    expect(fixture.getTransactionCalls()).toBe(1)
    expect(state.rolledBack).toBe(true)
    expect(state.committed).toBe(false)
    expect(state.published).toHaveLength(0)
  })

  it('does not publish a created event if the public transaction rolls back', async () => {
    const fixture = makeFixture()
    const service = new TaskService(fixture.db)
    state.failInsert = true

    await expect(service.createResult(createInput())).rejects.toThrow(
      'simulated result insert failure'
    )

    expect(state.rolledBack).toBe(true)
    expect(state.committed).toBe(false)
    expect(state.published).toHaveLength(0)
  })

  it('keeps update OCC and emits the update event after commit', async () => {
    const fixture = makeFixture()
    const service = new TaskService(fixture.db)

    const result = await service.updateResult(RESULT_ID, TENANT_ID, {
      title: 'Updated setup run',
      expectedUpdatedAt: TASK_UPDATED_AT,
    })

    expect(result.title).toBe('Updated setup run')
    expect(fixture.updateWhere).toContainEqual(['updated_at', '=', TASK_UPDATED_AT])
    expect(state.committed).toBe(true)
    expect(state.published).toEqual([
      {
        afterCommit: true,
        event: {
          tenantId: TENANT_ID,
          taskId: TASK_ID,
          kind: 'task.result.updated',
          source: 'task_service.updateResult',
          payload: { result_id: RESULT_ID, status: 'draft' },
        },
      },
    ])
  })
})
