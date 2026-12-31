import { describe, expect, it } from 'vitest'

import { __injectHiddenOccTimestampsForTest } from './loop'

// Derived from the seam's own (now signature-locked) parameter type, not hand-declared --
// so these fakes are cast to whatever `injectHiddenOccTimestamps` actually expects today,
// not to a type this file could silently drift from. The cast itself is unavoidable: Kysely
// (`Db`) is a class with private fields, which no object literal can structurally satisfy,
// fake or otherwise.
type InjectHiddenOccTimestampsParams = Parameters<typeof __injectHiddenOccTimestampsForTest>[0]
type Db = InjectHiddenOccTimestampsParams['db']
type Context = InjectHiddenOccTimestampsParams['context']

/**
 * L0 characterization for `injectHiddenOccTimestamps` (loop.ts:1109-1197).
 *
 * This is the single function shared by BOTH the batch tool-call path (loop.ts:~4654, inside the
 * `executeBatchToolCall` closure) and the single tool-call path (loop.ts:~5315), which the analysis
 * document names as the highest-value hazard: two hand-synced ~350-line blocks around this call,
 * under the identical variable name `executionPayload`, ~660 lines apart. This suite pins what the
 * shared core actually does today so that L3 (which unifies the surrounding wrapper logic) can be
 * proven not to have changed it.
 *
 * No live database is used: a minimal fake Kysely-shaped query builder stands in for `Db`, because
 * the three lookup helpers (`loadTaskUpdatedAt`, `loadSubtaskUpdatedAt`, `loadResultUpdatedAt`) all
 * reduce to `selectFrom(table).select([...]).where(...).executeTakeFirst()`, and the batch task
 * loader (`loadTaskUpdatedAtByIds`) to the same shape ending in `.execute()` over an `in` list.
 * This keeps the suite a fast unit test with no test-database dependency, so nobody is tempted to
 * skip it.
 */

type FakeRow = { updated_at: Date }
type FakeTable = Record<string, FakeRow>

function makeFakeDb(tables: Record<string, FakeTable>, selectFromCalls?: string[]): Db {
  return {
    selectFrom(table: string) {
      selectFromCalls?.push(table)
      const filters: Record<string, unknown> = {}
      const builder = {
        select() {
          return builder
        },
        where(column: string, _op: string, value: unknown) {
          filters[column] = value
          return builder
        },
        async executeTakeFirst() {
          const id = filters.id as string | undefined
          if (!id) return undefined
          return tables[table]?.[id]
        },
        async execute() {
          const ids = filters.id
          if (!Array.isArray(ids)) return []
          return ids.flatMap((id) => (tables[table]?.[id] ? [{ id, ...tables[table][id] }] : []))
        },
      }
      return builder
    },
  } as unknown as Db
}

const TENANT = 'tenant-1'
const TASK_A = 'task-a'
const TASK_B = 'task-b'
const SUBTASK_1 = 'subtask-1'
const RESULT_1 = 'result-1'

const contextTaskUpdatedAt = new Date('2026-08-01T00:00:00.000Z')
const dbTaskBUpdatedAt = new Date('2026-08-10T00:00:00.000Z')
const contextSubtaskUpdatedAt = new Date('2026-08-02T00:00:00.000Z')
const dbSubtaskUpdatedAt = new Date('2026-08-11T00:00:00.000Z')
const dbResultUpdatedAt = new Date('2026-08-12T00:00:00.000Z')

function baseContext(): Context {
  return {
    task: { id: TASK_A, updated_at: contextTaskUpdatedAt },
    subtasks: [{ id: SUBTASK_1, updated_at: contextSubtaskUpdatedAt }],
    results: [] as { id: string; updated_at: Date }[],
  } as unknown as Context
}

const fakeDb = makeFakeDb({
  task: { [TASK_B]: { updated_at: dbTaskBUpdatedAt } },
  task_subtask: { 'other-subtask': { updated_at: dbSubtaskUpdatedAt } },
  task_result: { [RESULT_1]: { updated_at: dbResultUpdatedAt } },
})

describe('injectHiddenOccTimestamps (shared by both single and batch tool-call paths)', () => {
  it('is a passthrough for a tool not on any OCC injection list', async () => {
    const payload = { content: 'hello' }
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'chat_message_create',
      payload,
    })
    expect(result).toEqual(payload)
  })

  it('task_status_move: builds expected_task_updated_at_by_task_id, using in-context task for the current task and a DB lookup for others', async () => {
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_status_move',
      payload: { task_ids: [TASK_A, TASK_B] },
    })
    expect(result.expected_task_updated_at_by_task_id).toEqual({
      [TASK_A]: contextTaskUpdatedAt.toISOString(),
      [TASK_B]: dbTaskBUpdatedAt.toISOString(),
    })
  })

  it('task_status_move: reads 20 task states with one set query, same map and key order as the task_ids', async () => {
    const otherIds = Array.from({ length: 19 }, (_, index) => `task-${index + 1}`)
    const otherUpdatedAt = new Map(otherIds.map((id, index): [string, Date] => [id, new Date(Date.UTC(2026, 7, 10, 0, 0, index))]))
    const selectFromCalls: string[] = []
    const db = makeFakeDb({
      task: Object.fromEntries([...otherUpdatedAt].map(([id, updated_at]) => [id, { updated_at }])),
    }, selectFromCalls)
    const taskIds = [TASK_A, ...otherIds]
    const result = await __injectHiddenOccTimestampsForTest({
      db,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_status_move',
      payload: { task_ids: taskIds },
    })
    expect(selectFromCalls.filter((table) => table === 'task')).toHaveLength(1)
    const expected = Object.fromEntries(taskIds.map((id) => [
      id,
      (id === TASK_A ? contextTaskUpdatedAt : otherUpdatedAt.get(id)!).toISOString(),
    ]))
    expect(result.expected_task_updated_at_by_task_id).toEqual(expected)
    expect(Object.keys(result.expected_task_updated_at_by_task_id as Record<string, string>)).toEqual(taskIds)
  })

  it('task_status_move: prefers preflightTaskUpdatedAt over the in-context task version for the current task', async () => {
    const preflight = new Date('2026-08-19T09:00:00.000Z')
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_status_move',
      payload: { task_ids: [TASK_A] },
      preflightTaskUpdatedAt: preflight,
    })
    expect(result.expected_task_updated_at_by_task_id).toEqual({
      [TASK_A]: preflight.toISOString(),
    })
  })

  it('task_status_move: silently drops ids that resolve to no row, and CURRENT BEHAVIOR short-circuits (returns early) without evaluating task_id/subtask_id/result_id single-field injection on the same payload', async () => {
    // loop.ts:1136 `return enriched` inside the shouldInjectTaskStatusBatchOcc branch means a
    // task_status_move payload that (hypothetically) also carried task_id/subtask_id/result_id
    // keys would never reach the single-field injection checks below it. Pinned as-is.
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_status_move',
      payload: { task_ids: ['missing-task'], task_id: TASK_A },
    })
    expect(result.expected_task_updated_at_by_task_id).toBeUndefined()
    expect(result.expected_task_updated_at).toBeUndefined()
  })

  it('task_status_move: omits the map key entirely when no id resolves to a row', async () => {
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_status_move',
      payload: { task_ids: ['missing-task'] },
    })
    expect('expected_task_updated_at_by_task_id' in result).toBe(false)
  })

  it('single-task tool (e.g. task_subtask_create): uses in-context task version for the current task', async () => {
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_subtask_create',
      payload: { task_id: TASK_A },
    })
    expect(result.expected_task_updated_at).toBe(contextTaskUpdatedAt.toISOString())
  })

  it('single-task tool: falls back to a DB lookup for a task not in context', async () => {
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_subtask_create',
      payload: { task_id: TASK_B },
    })
    expect(result.expected_task_updated_at).toBe(dbTaskBUpdatedAt.toISOString())
  })

  it('subtask tool (task_subtask_update): uses in-context subtask version when present', async () => {
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_subtask_update',
      payload: { task_id: TASK_A, subtask_id: SUBTASK_1 },
    })
    expect(result.expected_subtask_updated_at).toBe(contextSubtaskUpdatedAt.toISOString())
  })

  it('subtask tool: falls back to a DB lookup for a subtask not in context', async () => {
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_subtask_update',
      payload: { task_id: TASK_A, subtask_id: 'other-subtask' },
    })
    expect(result.expected_subtask_updated_at).toBe(dbSubtaskUpdatedAt.toISOString())
  })

  it('result tool (task_result_update): falls back to a DB lookup when the result is not in context', async () => {
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_result_update',
      payload: { task_id: TASK_A, result_id: RESULT_1 },
    })
    expect(result.expected_result_updated_at).toBe(dbResultUpdatedAt.toISOString())
  })

  it('does not mutate the input payload object (returns a new enriched object)', async () => {
    const payload = { task_id: TASK_A }
    const result = await __injectHiddenOccTimestampsForTest({
      db: fakeDb,
      tenantId: TENANT,
      context: baseContext(),
      toolName: 'task_subtask_create',
      payload,
    })
    expect(result).not.toBe(payload)
    expect(payload).toEqual({ task_id: TASK_A })
  })
})
