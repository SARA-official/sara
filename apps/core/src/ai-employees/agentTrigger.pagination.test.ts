import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const mocks = vi.hoisted(() => ({
  cutoff: undefined as string | undefined,
  queueAdd: vi.fn(),
  getDatabase: vi.fn(),
  resolveReadiness: vi.fn(),
  recoverSteps: vi.fn(),
  recoverBookkeeping: vi.fn(),
  processWaits: vi.fn(),
  processResults: vi.fn(),
  processMailboxDeliveries: vi.fn(),
  tickWake: vi.fn(),
  archive: vi.fn(),
}))

vi.mock('../services/ProactiveService', () => ({ ProactiveService: class { tickWake = mocks.tickWake } }))
vi.mock('../services/ProactiveWakeDetailArchive', () => ({ archiveProactiveWakeDetails: mocks.archive }))
vi.mock('../config/database', () => ({ getDatabase: mocks.getDatabase }))
vi.mock('../queues', () => ({
  getAiEmployeeRunQueue: () => ({ getJob: vi.fn(), add: mocks.queueAdd }),
  resolveAiEmployeeRunQueueForJob: async () => ({ getJob: vi.fn(), add: mocks.queueAdd }),
}))
vi.mock('../config/env', async importOriginal => ({
  ...await importOriginal<typeof import('../config/env')>(),
  env: { get SARA_BACKGROUND_PROCESSING_CUTOFF_UTC() { return mocks.cutoff } },
}))
vi.mock('./registry', () => ({
  listRunnableAgentLoopVersions: () => [{ id: 'canonical' }],
  resolveRunnableAgentLoopVersionId: () => 'canonical',
}))
vi.mock('./canonical/runtime/schemaReadiness', () => ({
  resolveAgentRuntimeSchemaReadiness: mocks.resolveReadiness,
}))
vi.mock('./canonical/runtime/stepRecovery', () => ({
  recoverInterruptedAgentRunSteps: mocks.recoverSteps,
}))
vi.mock('./canonical/runtime/WaitRequestRuntime', () => ({
  processDueAgentSessionWaits: mocks.processWaits,
}))
vi.mock('./canonical/subprocess/resultDelivery', () => ({
  processDueSubprocessResultDeliveries: mocks.processResults,
}))
vi.mock('../coreengine/mailboxPersistencePorts', () => ({
  processDueMailboxDeliveries: mocks.processMailboxDeliveries,
}))
vi.mock('./canonical/runtime/runtimeEventDualWrite', () => ({
  createRuntimeEventDualWriteFanout: vi.fn(),
}))
vi.mock('./canonical/runtime/emitRuntimeEvent', () => ({
  createRuntimeEventFanoutErrorReporter: vi.fn(),
  recoverChatRuntimeBookkeeping: mocks.recoverBookkeeping,
}))

import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { enqueueDueSession, loadDueSessions, processAiEmployeeRuntimeReentry } from './agentTrigger'
import * as proactivePolicy from '../services/ProactivePolicy'
import { NotificationService } from '../services/NotificationService'

interface QueryObservation {
  table: string
  filters: Array<[unknown, unknown, unknown]>
  orderBy: Array<[unknown, unknown]>
  limit: number | undefined
}

function database(tasks: any[], dueSessions: any[] = [], proactiveBindings: any[] = []) {
  let bindingPage = 0
  const queries: QueryObservation[] = [], inserts: any[] = []
  const db: any = {
    selectFrom(table: string) {
      const observation: QueryObservation = { table, filters: [], orderBy: [], limit: undefined }
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'where')
              return (column: unknown, operator: unknown, value: unknown) => {
                if (typeof column !== 'function')
                  observation.filters.push([column, operator, value])
                return query
              }
            if (key === 'orderBy')
              return (column: unknown, direction: unknown) => {
                observation.orderBy.push([column, direction])
                return query
              }
            if (key === 'limit')
              return (limit: number) => {
                observation.limit = limit
                return query
              }
            if (key === 'execute')
              return async () => {
                queries.push(observation)
                if (table === 'user_settings as binding') {
                  const offset = bindingPage++ * 50
                  return proactiveBindings.slice(offset, offset + 50)
                }
                if (table === 'task') {
                  const cursor = observation.filters.find(
                    ([column]) =>
                      column === 'id' &&
                      observation.filters.some((filter) => filter[0] === 'id' && filter[1] === '>')
                  )?.[2]
                  return tasks
                    .filter((task) => !cursor || task.id > cursor)
                    .filter((task) => {
                      const tenant = observation.filters.find(
                        ([column]) => column === 'tenant_id'
                      )?.[2]
                      return !tenant || task.tenant_id === tenant
                    })
                    .slice()
                    .sort((a, b) => a.id.localeCompare(b.id))
                    .slice(0, observation.limit)
                }
                return table === 'agent_session as session' ? dueSessions : []
              }
            if (key === 'executeTakeFirst') return async () => undefined
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
    insertInto() {
      let values: any
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'values')
              return (value: any) => {
                values = value
                inserts.push(value)
                return query
              }
            if (key === 'executeTakeFirstOrThrow') return async () => values
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
  }
  return { db, queries, inserts }
}

function configureRuntimeMocks() {
  mocks.recoverBookkeeping.mockResolvedValue({ errors: 0 })
  mocks.resolveReadiness.mockResolvedValue({
    activationEnabled: true,
    schemaReady: true,
    ready: true,
    reason: 'ready',
    missingRequirements: [],
  })
  mocks.recoverSteps.mockResolvedValue({
    scannedRuns: 0,
    recoveredSteps: 0,
    blockedRuns: [],
    asksRaised: 0,
    outcomes: [],
  })
  mocks.processWaits.mockResolvedValue({
    scanned: 0,
    timersResolved: 0,
    dependenciesResolved: 0,
    expired: 0,
    sessionsWoken: 0,
  })
  mocks.processResults.mockResolvedValue({
    scanned: 0,
    leased: 0,
    delivered: 0,
    deliveryBlocked: 0,
    retried: 0,
    deferred: 0,
    waitsResolved: 0,
    sessionsWoken: 0,
    eventsPersisted: 0,
    errors: 0,
  })
  mocks.processMailboxDeliveries.mockResolvedValue({
    scanned: 0,
    leased: 0,
    delivered: 0,
    deliveryBlocked: 0,
    retried: 0,
    errors: 0,
  })
}

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`

interface TaskSweepPage {
  changed: boolean
  after: string | null
  rows: any[]
  cutoff?: Date
}

// Script only database results, not the sweep: real Kysely compiles each selector and the
// production runtime owns cursor transitions, deduplication, cutoff checks and observations.
function taskSweepDatabase(pages: TaskSweepPage[]) {
  const pending = [...pages]
  const receipts: any[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      if (query.sql.includes('from "task"')) {
        const page = pending.shift()
        expect(page, 'unexpected task query').toBeDefined()
        if (!page) throw new Error('Unexpected task query')
        expect(query.sql).toContain('order by')
        expect(query.sql).toContain('"id" asc')
        expect(query.parameters.at(-1)).toBe(page.changed ? 50 : 4)
        expect(query.sql.includes('FROM ai_employee_task_trigger observed')).toBe(page.changed)
        if (page.changed) {
          expect(query.sql).toContain('observed.last_seen_task_updated_at = task.updated_at')
          expect(query.sql).toContain('observed.agent_loop_version = task.agent_loop_version')
        }
        const cursorParameter = query.sql.match(/"id" > \$(\d+)/)?.[1]
        expect(cursorParameter ? query.parameters[Number(cursorParameter) - 1] : null).toBe(page.after)
        if (page.cutoff) {
          expect(query.sql).toMatch(/greatest\([\s\S]*\) > \$\d+/)
          expect(query.parameters).toContainEqual(page.cutoff)
        }
        return { rows: page.rows }
      }
      if (query.sql.startsWith('insert into "ai_employee_task_trigger"')) {
        const columns = query.sql.match(/\(([^)]+)\) values/)![1]!
          .split(',').map(column => column.trim().replaceAll('"', ''))
        const row = Object.fromEntries(columns.map((column, index) => [column, query.parameters[index]]))
        receipts.push(row)
        return { rows: [row] }
      }
      if (query.sql.startsWith('update "ai_employee_task_trigger"')) {
        const row = receipts.find(receipt => receipt.id === query.parameters.at(-1))
        expect(row).toBeDefined()
        for (const match of query.sql.matchAll(/"([^" ]+)" = \$(\d+)/g)) {
          if (match[1] !== 'id') row[match[1]!] = query.parameters[Number(match[2]) - 1]
        }
        return { rows: [row] }
      }
      if (query.sql.includes('from "ai_employee_task_trigger"')) {
        return { rows: receipts.filter(row => query.parameters.includes(row.task_id)) }
      }
      return { rows: [] }
    },
    streamQuery: async function* () { yield { rows: [] } },
  }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  mocks.getDatabase.mockReturnValue(db)
  return { db, receipts, pending }
}

describe('AI employee heartbeat task pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.cutoff = undefined
    configureRuntimeMocks()
    mocks.tickWake.mockResolvedValue({ status: 'not_due', wake_id: null })
    mocks.archive.mockResolvedValue({ archived: 0, remaining_inline: 0, envelope_only: 12, original_unavailable: 0 })
  })

  it('reaches tasks beyond the first 50, wraps after a short page, and has no page duplicates', async () => {
    const tasks = Array.from({ length: 87 }, (_, index) => ({
      id: id(index + 1),
      tenant_id: '20000000-0000-4000-8000-000000000001',
      assigned_agent_id: '30000000-0000-4000-8000-000000000001',
      agent_loop_version: 'canonical',
      status: 'in_progress',
      control_state: 'active',
      updated_at: new Date(index),
    }))
    const { db, queries } = database(tasks)
    mocks.getDatabase.mockReturnValue(db)

    const first = await processAiEmployeeRuntimeReentry({ limit: 50 })
    const firstIds = first.results.map((result) => result.taskId)
    expect(firstIds).toEqual(tasks.slice(0, 50).map((task) => task.id))
    expect(new Set(firstIds).size).toBe(50)
    expect(first.nextTaskCursor).toBe(id(50))

    const second = await processAiEmployeeRuntimeReentry({
      limit: 50,
      taskCursor: first.nextTaskCursor,
    })
    expect(second.results.map((result) => result.taskId)).toEqual(
      tasks.slice(50).map((task) => task.id)
    )
    expect(second.nextTaskCursor).toBeNull()

    const wrapped = await processAiEmployeeRuntimeReentry({
      limit: 50,
      taskCursor: second.nextTaskCursor,
    })
    expect(wrapped.results.map((result) => result.taskId)).toEqual(
      tasks.slice(0, 50).map((task) => task.id)
    )
    expect(wrapped.nextTaskCursor).toBe(id(50))
    expect(queries.filter((query) => query.table === 'task').map((query) => query.orderBy)).toEqual(
      [[['id', 'asc']], [['id', 'asc']], [['id', 'asc']]]
    )
  })

  describe('Task safety sweep', () => {
    const now = Date.parse('2026-11-15T12:00:00Z')
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const task = (n: number) => ({
      id: id(n), tenant_id: id(1000), assigned_agent_id: id(2000),
      agent_loop_version: 'canonical', status: 'in_progress', control_state: 'active',
      updated_at: new Date('2026-09-28T12:00:00Z'), due_date: null,
      latest_human_activity_at: new Date('2026-09-28T12:00:00Z'),
    })
    const cursor = (after: string | null, next: number, active: boolean) =>
      `task-v1:${JSON.stringify({ after, next, active })}`
    const state = (value: string | null) => {
      expect(value).toMatch(/^task-v1:/)
      return JSON.parse(value!.slice(8))
    }

    beforeEach(() => {
      mocks.cutoff = cutoff.toISOString()
      vi.spyOn(Date, 'now').mockReturnValue(now)
    })
    afterEach(() => { vi.restoreAllMocks() })

    it('checks exactly four unchanged tasks and continues the active sweep', async () => {
      const tasks = [1, 2, 3, 4].map(task)
      const fixture = taskSweepDatabase([
        { changed: true, after: null, rows: [], cutoff },
        { changed: false, after: null, rows: tasks },
        { changed: true, after: null, rows: [], cutoff },
        { changed: false, after: id(4), rows: [5, 6, 7, 8].map(task) },
      ])
      try {
        const first = await processAiEmployeeRuntimeReentry({ taskSafetySweepSeconds: 900 })
        expect(first).toMatchObject({ taskCandidates: 4, taskSafetyCandidates: 4, errors: 0 })
        expect(state(first.nextTaskCursor)).toEqual({ after: id(4), next: 0, active: true })
        const second = await processAiEmployeeRuntimeReentry({
          taskSafetySweepSeconds: 900, taskCursor: first.nextTaskCursor,
        })
        expect(second.results.map(result => result.taskId)).toEqual([5, 6, 7, 8].map(id))
        expect(state(second.nextTaskCursor)).toEqual({ after: id(8), next: 0, active: true })
        expect(fixture.pending).toEqual([])
      } finally { await fixture.db.destroy() }
    })

    it('finishes a short page, rests until next, and then starts at the beginning', async () => {
      const fixture = taskSweepDatabase([
        { changed: true, after: null, rows: [], cutoff },
        { changed: false, after: id(4), rows: [task(5), task(6)] },
        { changed: true, after: null, rows: [], cutoff },
        { changed: true, after: null, rows: [], cutoff },
        { changed: false, after: null, rows: [1, 2, 3, 4].map(task) },
      ])
      try {
        const finished = await processAiEmployeeRuntimeReentry({
          taskSafetySweepSeconds: 900, taskCursor: cursor(id(4), 0, true),
        })
        expect(finished).toMatchObject({ taskCandidates: 2, taskSafetyCandidates: 2, errors: 0 })
        expect(state(finished.nextTaskCursor)).toEqual({ after: id(6), next: now + 900_000, active: false })
        vi.mocked(Date.now).mockReturnValue(now + 899_999)
        const resting = await processAiEmployeeRuntimeReentry({
          taskSafetySweepSeconds: 900, taskCursor: finished.nextTaskCursor,
        })
        expect(resting).toMatchObject({ taskCandidates: 0, taskSafetyCandidates: 0, results: [] })
        expect(resting.nextTaskCursor).toBe(finished.nextTaskCursor)
        vi.mocked(Date.now).mockReturnValue(now + 900_000)
        const restarted = await processAiEmployeeRuntimeReentry({
          taskSafetySweepSeconds: 900, taskCursor: resting.nextTaskCursor,
        })
        expect(restarted).toMatchObject({ taskCandidates: 4, taskSafetyCandidates: 4 })
        expect(state(restarted.nextTaskCursor)).toMatchObject({ after: id(4), active: true })
        expect(fixture.pending).toEqual([])
      } finally { await fixture.db.destroy() }
    })

    it('continues a legacy UUID cursor and rejects invalid cursors and intervals', async () => {
      const fixture = taskSweepDatabase([
        { changed: true, after: null, rows: [], cutoff },
        { changed: false, after: id(4), rows: [5, 6, 7, 8].map(task) },
      ])
      try {
        const continued = await processAiEmployeeRuntimeReentry({
          taskSafetySweepSeconds: 900, taskCursor: id(4),
        })
        expect(state(continued.nextTaskCursor)).toEqual({ after: id(8), next: 0, active: true })
        for (const invalid of [
          'task-v1:{', cursor('not-a-uuid', 0, true),
          'task-v1:{"after":null,"next":"later","active":true}',
          'task-v1:{"after":null,"next":0,"active":"yes"}',
        ]) {
          await expect(processAiEmployeeRuntimeReentry({
            taskSafetySweepSeconds: 900, taskCursor: invalid,
          })).rejects.toThrow()
        }
        for (const seconds of [59, 86401]) {
          await expect(processAiEmployeeRuntimeReentry({ taskSafetySweepSeconds: seconds }))
            .rejects.toThrow('Task safety sweep interval must be between 60 and 86400 seconds')
        }
        expect(fixture.pending).toEqual([])
      } finally { await fixture.db.destroy() }
    })

    it('observes a changed task beyond the safety cursor once and sees a status change while resting', async () => {
      const changed = { ...task(6), updated_at: new Date(now), latest_human_activity_at: new Date(now) }
      const updated = { ...changed, status: 'review', updated_at: new Date(now + 1) }
      const fixture = taskSweepDatabase([
        { changed: true, after: null, rows: [changed], cutoff },
        { changed: false, after: id(4), rows: [task(5), changed] },
        { changed: true, after: null, rows: [updated], cutoff },
      ])
      try {
        const first = await processAiEmployeeRuntimeReentry({
          taskSafetySweepSeconds: 900, taskCursor: cursor(id(4), 0, true),
        })
        expect(first).toMatchObject({ taskCandidates: 2, taskSafetyCandidates: 2, errors: 0, dispatched: 0 })
        expect(first.results.filter(result => result.taskId === changed.id))
          .toEqual([expect.objectContaining({ skippedReason: 'first_observation' })])
        expect(fixture.receipts).toHaveLength(1)
        expect(fixture.receipts[0]).toMatchObject({ task_id: changed.id, last_seen_task_updated_at: changed.updated_at })
        const second = await processAiEmployeeRuntimeReentry({
          taskSafetySweepSeconds: 900, taskCursor: first.nextTaskCursor,
        })
        expect(second).toMatchObject({ taskCandidates: 1, taskSafetyCandidates: 0, errors: 0, dispatched: 0 })
        expect(second.results).toEqual([expect.objectContaining({ taskId: changed.id, skippedReason: 'debouncing_change' })])
        expect(fixture.receipts[0].last_seen_task_updated_at).toEqual(updated.updated_at)
        expect(second.nextTaskCursor).toBe(first.nextTaskCursor)
        expect(fixture.pending).toEqual([])
      } finally { await fixture.db.destroy() }
    })

    it('excludes pre-cutoff backlog from events but reports it in the safety sweep without a run', async () => {
      const fixture = taskSweepDatabase([
        { changed: true, after: null, rows: [], cutoff },
        { changed: false, after: null, rows: [task(1)] },
      ])
      try {
        const result = await processAiEmployeeRuntimeReentry({ taskSafetySweepSeconds: 900 })
        expect(result).toMatchObject({ taskCandidates: 1, taskSafetyCandidates: 1, dispatched: 0, errors: 0 })
        expect(result.results).toEqual([expect.objectContaining({
          taskId: id(1), skippedReason: 'before_processing_cutoff', dispatched: false,
        })])
        expect(fixture.receipts).toEqual([])
        expect(mocks.queueAdd).not.toHaveBeenCalled()
        expect(fixture.pending).toEqual([])
      } finally { await fixture.db.destroy() }
    })
  })

  it('keeps due-session selection independent of the task cursor', async () => {
    const dueSession = {
      id: id(900),
      tenant_id: '20000000-0000-4000-8000-000000000001',
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: id(901),
      assigned_agent_id: '30000000-0000-4000-8000-000000000001',
      agent_loop_version: 'canonical',
      status: 'active',
      updated_at: new Date(0),
      next_recheck_at: new Date(0),
      session_version: 1,
    }
    const { db, queries } = database([], [dueSession])

    await expect(loadDueSessions(db, { limit: 50, taskCursor: id(500) })).resolves.toEqual([
      dueSession,
    ])
    const dueQuery = queries.find((query) => query.table === 'agent_session as session')
    expect(dueQuery?.filters).not.toContainEqual(['id', '>', id(500)])
    expect(dueQuery?.orderBy).toEqual([['session.next_recheck_at', 'asc']])
  })
  it('9.8 W1 visits every B binding beyond a full task page and enters its tenant context', async () => {
    const bindings = Array.from({ length: 51 }, (_, index) => ({
      tenant_id: id(1000), user_id: id(index + 1), id: id(index + 100), source_entity_id: id(index + 200),
      agent_loop_version: 'canonical', agent_id: id(999), source_entity_type: 'chat_thread',
      value: { enabled: true, activated_at: '2026-11-06T09:00:00Z' },
    }))
    const { db, queries } = database([], [], bindings)
    mocks.getDatabase.mockReturnValue(db)
    mocks.tickWake.mockImplementation(async (tenantId: string) => {
      expect(getDatabaseTenantContext()?.tenantId).toBe(tenantId)
      expect(getDatabaseTenantContext()?.tenantRole).toBe('worker')
      return { status: 'not_due', wake_id: null }
    })
    const result = await processAiEmployeeRuntimeReentry({ limit: 1 })
    expect(result.results).toHaveLength(51)
    expect(mocks.tickWake).toHaveBeenCalledTimes(51)
    expect(new Set(mocks.tickWake.mock.calls.map(call => call[1])).size).toBe(51)
    const pages = queries.filter(query => query.table === 'user_settings as binding')
    expect(pages).toHaveLength(2)
    const cursor = pages[1]!.filters.find(([column]) => column && typeof column === 'object')?.[0] as any
    expect(JSON.stringify(cursor.toOperationNode())).toContain(bindings[49]!.user_id)
  })

  it('9.8 W1 logs a paused loop version without making it runnable', async () => {
    const binding = { tenant_id: id(1000), user_id: id(1), id: id(100), source_entity_id: id(200),
      agent_loop_version: 'unreviewed-loop', agent_id: id(999), source_entity_type: 'chat_thread',
      value: { enabled: true, activated_at: '2026-11-06T09:00:00Z' } }
    const { db, inserts } = database([], [], [binding])
    db.isTransaction = true
    mocks.getDatabase.mockReturnValue(db)
    await processAiEmployeeRuntimeReentry({ tenantId: binding.tenant_id })
    expect(mocks.tickWake).not.toHaveBeenCalled()
    expect(mocks.archive).toHaveBeenCalledTimes(1)
    expect(mocks.archive).toHaveBeenCalledWith(db, binding.tenant_id)
    expect(inserts).toContainEqual(expect.objectContaining({ event_type: 'proactive.tick',
      tenant_id: binding.tenant_id, session_id: binding.id,
      event_payload: {
        decision: 'not_due', reason: 'proactive_loop_not_runnable',
        wake_detail_archive: { archived: 0, remaining_inline: 0, envelope_only: 12, original_unavailable: 0 },
      } }))
  })

  it.each([
    ['heartbeat', '81d0c5d3-fd55-4670-a4b7-6a6491dcac54', '18dc33a9-818a-44db-ad9f-5734de4dc306', 'e49b747c-e6d7-4a6a-a839-163d2f0eee66'],
    ['due-session', '81d0c5d3-fd55-4670-a4b7-6a6491dcac54', '18dc33a9-818a-44db-ad9f-5734de4dc306', 'e49b747c-e6d7-4a6a-a839-163d2f0eee66'],
    ['heartbeat', '00000000-0000-4000-8000-000000000001', '84485db2-0c69-411a-bb35-39eeb31349f1', 'b08688cc-339d-464b-89df-891aa3b4402a'],
    ['due-session', '00000000-0000-4000-8000-000000000001', '84485db2-0c69-411a-bb35-39eeb31349f1', 'b08688cc-339d-464b-89df-891aa3b4402a'],
  ])('9.11 %s carries the authorized recipient through an alarm in tenant %s', async (entry, tenantId, userId, sessionId) => {
    // Frozen recipient facts from the 08.11 read-only incident: both profiles have home
    // tenant 1. Membership alone cannot expose the other-home profile to a NULL-user worker.
    const home = '00000000-0000-4000-8000-000000000001'
    const wakeId = '29fdf018-8870-4d31-8951-e9d3410e25e2'
    const notifications: Record<string, any>[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
      if (q.sql.includes('from user_profiles p')) {
        expect(q.parameters).toEqual([userId, tenantId])
        expect(q.sql).toContain('user_roles')
        const context = getDatabaseTenantContext()
        return { rows: context?.tenantId === home || context?.userId === userId ? [{ id: userId }] : [] }
      }
      if (q.sql.includes('SELECT wake.id FROM agent_session_pending_event')) {
        return { rows: JSON.stringify(q.parameters) === JSON.stringify([userId, tenantId, sessionId, wakeId, userId]) ? [{ id: wakeId }] : [] }
      }
      if (q.sql.startsWith('insert into "user_notification"')) {
        const columns = q.sql.match(/\(([^)]+)\) values/)![1].split(',').map(column => column.trim().replaceAll('"', ''))
        notifications.push(Object.fromEntries(columns.map((column, index) => [column, q.parameters[index]])))
        return { rows: [], numAffectedRows: 1n }
      }
      if (q.sql.includes('from "user_notification"')) return { rows: notifications }
      return { rows: [], numAffectedRows: 0n }
    }, streamQuery: async function* () { yield { rows: [] } } }) as never
    const notificationDb = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
    const binding = { tenant_id: tenantId, user_id: userId, id: sessionId, source_entity_id: id(200),
      source_entity_type: 'chat_thread', agent_loop_version: 'canonical', agent_id: id(999),
      value: { enabled: true, activated_at: '2026-11-06T09:00:00Z' } }
    const { db } = database([], [], [binding])
    const bindingRead = vi.spyOn(proactivePolicy, 'readProactiveBinding').mockResolvedValue({ userId,
      settings: { agent_id: binding.agent_id } } as never)
    mocks.getDatabase.mockReturnValue(db)
    mocks.tickWake.mockImplementation(async (actualTenant: string, actualUser: string) => {
      expect([actualTenant, actualUser]).toEqual([tenantId, userId])
      expect(getDatabaseTenantContext()).toMatchObject({ tenantId, tenantRole: 'worker', isPlatformAdmin: false })
      const receipt = await new NotificationService(notificationDb).notifySaraInfo({ tenantId, userId,
        title: 'B konnte nicht geweckt werden', message: 'Offline replay of the stored alarm.',
        sourceKey: `proactive.wakeup:${wakeId}`, sourceLabel: 'Mein Weckruf',
        entityType: 'proactive_wake_failure', entityId: wakeId, href: '/settings/sara/proactive',
        urgency: 'time_critical', needsDecision: false,
        provenance: { actor: 'proactive_scheduler', requested_by_user_id: userId, session_id: sessionId, wake_id: wakeId } })
      expect(receipt.created).toBe(true)
      return { status: 'not_due', wake_id: null }
    })
    try {
      if (entry === 'heartbeat') await processAiEmployeeRuntimeReentry({ limit: 1 })
      else await enqueueDueSession({ db, session: binding as never, releaseSha: 'a'.repeat(40) })
      expect(mocks.tickWake).toHaveBeenCalledTimes(1)
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({ tenant_id: tenantId, user_id: userId, type: 'sara.info' })
    } finally { bindingRead.mockRestore(); await notificationDb.destroy() }
  })

})
