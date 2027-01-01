import { describe, expect, it, vi } from 'vitest'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../services/DatabaseTenantContext'

const queueMocks = vi.hoisted(() => ({
  getJob: vi.fn(async () => null),
  add: vi.fn(async (_name: string, _data: unknown, options: { jobId: string }) => ({
    id: options.jobId,
  })),
}))
const taskHumanAuthorMocks = vi.hoisted(() => ({
  authors: null as unknown[] | null,
}))
const taskStatusMoveAttributionMocks = vi.hoisted(() => ({
  attributions: [] as unknown[],
}))

const startRefusal = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null))
vi.mock('../services/work/orderStart', async importOriginal => ({
  ...await importOriginal<typeof import('../services/work/orderStart')>(),
  findStartRefusal: startRefusal,
}))

vi.mock('../queues', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../queues')>()
  return {
    ...actual,
    getAiEmployeeRunQueue: () => ({ getJob: queueMocks.getJob, add: queueMocks.add }),
    resolveAiEmployeeRunQueueForJob: async () => ({ getJob: queueMocks.getJob, add: queueMocks.add }),
  }
})

vi.mock('./canonical/sources/taskHumanAuthors', () => {
  const authors = () => taskHumanAuthorMocks.authors ?? []
  return {
    loadTaskHumanAuthors: async () => authors(),
    foreignTaskHumanAuthors: (rows: Array<{ userId: string | null }>, principalId: string) =>
      rows.filter((author) => author.userId !== principalId),
  }
})
vi.mock('./canonical/sources/taskStatusMoveAttribution', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./canonical/sources/taskStatusMoveAttribution')>()
  return {
    ...actual,
    loadProvenCanonicalTaskStatusMoveAttributions: async () =>
      taskStatusMoveAttributionMocks.attributions,
  }
})

import {
  buildDueSessionQueueJobId,
  buildDueSessionRunRequest,
  buildTaskQueueJobId,
  classifyDeterministicSessionSetupFailure,
  enqueueAiEmployeeRun,
  enqueueDueSession,
  ensureTaskDueDateWake,
  buildTaskDueWakeCauseId,
  type TaskDueWakeSchedulingResult,
  hasDurableTaskWakeReceipt,
  hasUnfinishedActiveSessionRun,
  isSelfAuthoredTaskSnapshot,
  isUnchangedTerminalTaskSnapshot,
} from './agentTrigger'
import {
  buildTaskSnapshotHash,
  hasCurrentRunFinalTaskResultWithoutNewInput,
  hasFinalTaskResultWithoutNewInput,
  shouldCreateCanonicalTimerWake,
} from './canonical/runtime/loopLifecycle'
import {
  advancePreRunClaimFence,
  withPreRunClaimFence,
  withSessionWakeCause,
} from './canonical/runtime/SessionWakeInbox'

const SNAPSHOT_AT = new Date('2026-09-28T12:00:00.000Z')
const DISPATCHED_AT = new Date('2026-09-28T12:00:01.000Z')
const SELF_RESULT_AT = new Date('2026-09-28T12:00:15.000Z')

type TaskDueWakeTaskFixture = Parameters<typeof ensureTaskDueDateWake>[0]['task'] & {
  deleted_at: Date | null
  due_date_source_token?: string | null
  assignment_version_token?: string | null
  task_updated_at_token?: string | null
}

type TaskDueWakeResultWithCause = Extract<TaskDueWakeSchedulingResult, { causeId: string }>

type PendingWakeEventFixture = {
  id: string
  tenant_id: string
  session_id: string
  event_type: string
  event_payload: Record<string, unknown>
  created_at: Date
  processed_at: Date | null
}

type AiEmployeeRunQueueAddArgs = Parameters<
  ReturnType<typeof import('../queues').getAiEmployeeRunQueue>['add']
>

function requireTaskDueWakeCause(result: TaskDueWakeSchedulingResult): TaskDueWakeResultWithCause {
  if (!('causeId' in result)) {
    throw new Error(`Expected a durable Task-due cause, got ${result.outcome}.`)
  }
  return result
}

const task: TaskDueWakeTaskFixture = {
  id: '10000000-0000-4000-8000-000000000001',
  tenant_id: '20000000-0000-4000-8000-000000000001',
  assigned_agent_id: '30000000-0000-4000-8000-000000000001',
  agent_loop_version: 'canonical',
  status: 'in_progress',
  control_state: 'active',
  updated_at: SNAPSHOT_AT,
  due_date: null,
  deleted_at: null,
}
const originalHash = buildTaskSnapshotHash({
  task,
  subtasks: [],
  comments: [],
  results: [],
})

describe('terminal Task heartbeat snapshot fence', () => {
  const failedSession = {
    status: 'failed',
    decision_state: 'worker_failed',
    last_task_snapshot_at: SNAPSHOT_AT,
    last_task_snapshot_hash: originalHash,
  }

  it('suppresses every repeat of the unchanged terminal snapshot', () => {
    for (let tick = 0; tick < 3; tick += 1) {
      expect(
        isUnchangedTerminalTaskSnapshot({
          session: failedSession,
          taskUpdatedAt: task.updated_at,
          currentSnapshotHash: originalHash,
        })
      ).toBe(true)
    }
  })

  it('permits a genuinely new Task context, including a human comment without an updated timestamp', () => {
    const commentHash = buildTaskSnapshotHash({
      task,
      subtasks: [],
      comments: [{ id: 'new-human-comment' }],
      results: [],
    })
    expect(
      isUnchangedTerminalTaskSnapshot({
        session: failedSession,
        taskUpdatedAt: task.updated_at,
        currentSnapshotHash: commentHash,
      })
    ).toBe(false)
  })

  it('keeps cancelled sessions closed and active sessions runnable', () => {
    expect(
      isUnchangedTerminalTaskSnapshot({
        session: { ...failedSession, status: 'cancelled' },
        taskUpdatedAt: new Date(SNAPSHOT_AT.getTime() + 1_000),
        currentSnapshotHash: 'new',
      })
    ).toBe(true)
    expect(
      isUnchangedTerminalTaskSnapshot({
        session: { ...failedSession, status: 'active', decision_state: null },
        taskUpdatedAt: SNAPSHOT_AT,
        currentSnapshotHash: originalHash,
      })
    ).toBe(false)
  })

  it('fails closed when a terminal session has no verifiable prior snapshot', () => {
    expect(
      isUnchangedTerminalTaskSnapshot({
        session: { ...failedSession, last_task_snapshot_hash: null },
        taskUpdatedAt: SNAPSHOT_AT,
        currentSnapshotHash: null,
      })
    ).toBe(true)
  })
})

function receiptDatabase(receipt: { id: string } | undefined, receiptSnapshotHash?: string) {
  const filters: Array<[unknown, unknown, unknown]> = []
  const query: any = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'where') {
          return (column: unknown, operator: unknown, value: unknown) => {
            filters.push([column, operator, value])
            return query
          }
        }
        if (key === 'executeTakeFirst')
          return async () => {
            const snapshotFilter = filters.find(
              ([column]) => column === 'session.last_task_snapshot_hash'
            )
            return snapshotFilter && snapshotFilter[2] !== receiptSnapshotHash ? undefined : receipt
          }
        if (key === 'then') return undefined
        return () => query
      },
    }
  )

  return {
    db: {
      selectFrom: () => query,
    },
    filters,
  }
}

function schedulerDatabase(
  initialSession: Record<string, any>,
  pendingWakeRows: Array<Record<string, any>> = []
) {
  let currentSession = { ...initialSession }
  const updates: Array<Record<string, any>> = []
  const events: Array<Record<string, any>> = []
  const db: any = {
    transaction: () => ({ execute: (run: (trx: unknown) => unknown) => run(db) }),
    selectFrom(table: string) {
      const filters: Array<[string, unknown, unknown]> = []
      const query: any = {
        select: () => query,
        selectAll: () => query,
        where: (column: string, operator: unknown, value: unknown) => {
          filters.push([column, operator, value])
          return query
        },
        orderBy: () => query,
        limit: () => query,
        forUpdate: () => query,
        forNoKeyUpdate: () => query,
        executeTakeFirst: async () => {
          if (table === 'agent_session') return currentSession
          if (table === 'task') {
            const currentTask = {
              id: initialSession.source_entity_id,
              tenant_id: initialSession.tenant_id,
              assigned_agent_id: initialSession.agent_id,
              agent_loop_version: initialSession.agent_loop_version,
              status: 'in_progress',
              control_state: 'active',
              deleted_at: null,
              due_date_token: null,
              assignment_version: '0',
              task_updated_at_token: SNAPSHOT_AT.toISOString(),
            }
            return filters.every(([column, , value]) => {
              if (column === 'tenant_id') return currentTask.tenant_id === value
              if (column === 'id') return currentTask.id === value
              return true
            })
              ? currentTask
              : undefined
          }
          if (table === 'agent_session_pending_event') {
            return pendingWakeRows.find((row) =>
              filters.every(([column, operator, value]) => {
                if (column === 'tenant_id') return row.tenant_id === value
                if (column === 'session_id') return row.session_id === value
                if (column === 'id') return row.id === value
                if (column === 'event_type') return row.event_type === value
                if (column === 'processed_at') return operator === 'is' && row.processed_at == null
                return true
              })
            )
          }
          return undefined
        },
        executeTakeFirstOrThrow: async () => {
          if (table !== 'agent_session') throw new Error(`Unexpected ${table} query`)
          return currentSession
        },
        execute: async () =>
          table === 'agent_session_pending_event'
            ? pendingWakeRows.filter((row) =>
                filters.every(([column, operator, value]) => {
                  if (column === 'tenant_id') return row.tenant_id === value
                  if (column === 'session_id') return row.session_id === value
                  if (column === 'event_type') return row.event_type === value
                  if (column === 'processed_at')
                    return operator === 'is' && row.processed_at == null
                  return true
                })
              )
            : [],
      }
      return query
    },
    updateTable(table: string) {
      let patch: Record<string, any> = {}
      const query: any = {
        set: (values: Record<string, any>) => {
          patch = values
          return query
        },
        where: () => query,
        returningAll: () => query,
        executeTakeFirstOrThrow: async () => {
          if (table !== 'agent_session') throw new Error(`Unexpected update to ${table}`)
          updates.push(patch)
          currentSession = { ...currentSession, ...patch }
          return currentSession
        },
      }
      return query
    },
    insertInto(table: string) {
      return { values: (row: Record<string, any>) => ({ execute: async () => {
        if (table !== 'agent_session_event') throw new Error(`Unexpected insert into ${table}`)
        events.push(row)
        return []
      } }) }
    },
  }
  return { db, updates, events, currentSession: () => currentSession }
}

function taskDueWakeDatabase(
  initialTask: TaskDueWakeTaskFixture,
  initialSession: Record<string, any>,
  postDueRun: { started_at: Date; finished_at: Date | null } | null = null,
  options: {
    finalResult?: {
      created_at: Date
      updated_at: Date
      created_by_agent_id?: string | null
      agent_session_run_id?: string | null
      status?: 'draft' | 'final'
    } | null
    childChanged?: boolean
    mandateVersion?: string | null
  } = {}
) {
  const currentTask: TaskDueWakeTaskFixture & {
    due_date_source_token: string | undefined
    due_date_token: string | undefined
    assignment_version_token: string
    assignment_version: string
    task_updated_at_token: string | undefined
  } = {
    ...initialTask,
    due_date_source_token: initialTask.due_date_source_token ?? initialTask.due_date?.toISOString(),
    due_date_token: initialTask.due_date_source_token ?? initialTask.due_date?.toISOString(),
    assignment_version_token: initialTask.assignment_version_token ?? '0',
    assignment_version: initialTask.assignment_version_token ?? '0',
    task_updated_at_token:
      initialTask.task_updated_at_token ?? initialTask.updated_at?.toISOString(),
  }
  const currentSession = { ...initialSession }
  const events = new Map<string, PendingWakeEventFixture>()
  const inserts: Array<Record<string, any>> = []
  const updates: Array<Record<string, any>> = []
  const transactionContexts: Array<ReturnType<typeof getDatabaseTenantContext>> = []
  const mandateReadContexts: Array<ReturnType<typeof getDatabaseTenantContext>> = []
  const db: any = {
    transaction: () => ({
      execute: (run: (trx: unknown) => unknown) => {
        transactionContexts.push(getDatabaseTenantContext())
        return run(db)
      },
    }),
    selectFrom(table: string) {
      let eventId: string | undefined
      const filters: Array<[string, unknown, unknown]> = []
      const eventMatches = (row: PendingWakeEventFixture) =>
        filters.every(([column, operator, value]) => {
          if (column === 'tenant_id') return row.tenant_id === value
          if (column === 'session_id') return row.session_id === value
          if (column === 'id') return row.id === value
          if (column === 'event_type') {
            return operator === 'in'
              ? Array.isArray(value) && value.includes(row.event_type)
              : row.event_type === value
          }
          if (column === 'processed_at') return operator === 'is' && row.processed_at == null
          return true
        })
      const query: any = {
        select: () => query,
        selectAll: () => query,
        where: (column: string, operator: unknown, value: unknown) => {
          filters.push([column, operator, value])
          if (table === 'agent_session_pending_event' && column === 'id') {
            eventId = String(value)
          }
          return query
        },
        orderBy: () => query,
        limit: () => query,
        forUpdate: () => query,
        forNoKeyUpdate: () => query,
        executeTakeFirst: async () => {
          if (table === 'task') {
            const matches = filters.every(([column, operator, value]) => {
              if (column === 'tenant_id') return currentTask.tenant_id === value
              if (column === 'id') return currentTask.id === value
              if (column === 'assigned_agent_id') return currentTask.assigned_agent_id === value
              if (column === 'agent_loop_version') return currentTask.agent_loop_version === value
              if (column === 'deleted_at')
                return operator === 'is' && currentTask.deleted_at === null
              if (column === 'status')
                return (
                  operator === 'not in' &&
                  Array.isArray(value) &&
                  !value.includes(currentTask.status)
                )
              if (column === 'control_state') return currentTask.control_state === value
              return true
            })
            return matches ? currentTask : undefined
          }
          if (table === 'task_responsibility_mandate') {
            const context = getDatabaseTenantContext()
            mandateReadContexts.push(context)
            if (
              context?.tenantId !== initialTask.tenant_id ||
              context.tenantRole !== 'worker' ||
              context.isPlatformAdmin !== false
            ) {
              return undefined
            }
            return options.mandateVersion == null
              ? undefined
              : {
                  mandate_version: options.mandateVersion,
                  mandate_version_token: options.mandateVersion,
                }
          }
          if (table === 'task_result') {
            const runFilter = filters.find(([column]) => column === 'agent_session_run_id')
            const statusFilter = filters.find(([column]) => column === 'status')
            if (runFilter && options.finalResult?.agent_session_run_id !== runFilter[2]) {
              return undefined
            }
            if (statusFilter && (options.finalResult?.status ?? 'final') !== statusFilter[2]) {
              return undefined
            }
            return options.finalResult ?? undefined
          }
          if (table === 'task as child')
            return options.childChanged ? { id: 'child-task' } : undefined
          if (table === 'agent_session') return currentSession
          if (table === 'agent_session_run') return postDueRun ?? undefined
          if (table === 'agent_session_pending_event') {
            if (eventId) {
              const event = events.get(eventId)
              return event && eventMatches(event) ? event : undefined
            }
            return Array.from(events.values()).find(eventMatches)
          }
          return undefined
        },
        execute: async () => {
          if (table !== 'agent_session_pending_event') return []
          return Array.from(events.values()).filter(eventMatches)
        },
      }
      return query
    },
    insertInto(table: string) {
      let row: PendingWakeEventFixture | undefined
      const query: any = {
        values: (values: PendingWakeEventFixture) => {
          row = values
          return query
        },
        onConflict: (configure: (conflict: any) => unknown) => {
          const conflict: any = { column: () => conflict, doNothing: () => conflict }
          configure(conflict)
          return query
        },
        returning: () => query,
        executeTakeFirst: async () => {
          if (table !== 'agent_session_pending_event') {
            throw new Error(`Unexpected insert into ${table}`)
          }
          if (events.has(row!.id)) return undefined
          events.set(row!.id, row!)
          inserts.push(row!)
          return { id: row!.id }
        },
      }
      return query
    },
    updateTable(table: string) {
      let patch: Record<string, any> = {}
      const filters: Array<[string, unknown, unknown]> = []
      const query: any = {
        set: (values: Record<string, any>) => {
          patch = values
          return query
        },
        where: (column: string, operator: unknown, value: unknown) => {
          filters.push([column, operator, value])
          return query
        },
        returning: () => query,
        returningAll: () => query,
        executeTakeFirst: async () => {
          if (table === 'agent_session') {
            updates.push(patch)
            Object.assign(currentSession, patch)
            return currentSession
          }
          for (const row of events.values()) {
            const matches = filters.every(([column, operator, value]) => {
              if (column === 'tenant_id') return row.tenant_id === value
              if (column === 'session_id') return row.session_id === value
              if (column === 'id') return row.id === value
              if (column === 'processed_at') {
                return operator === 'is'
                  ? row.processed_at == null
                  : operator === 'is not'
                    ? row.processed_at != null
                    : true
              }
              return true
            })
            if (matches) {
              Object.assign(row, patch)
              return { id: row.id }
            }
          }
          return undefined
        },
        executeTakeFirstOrThrow: async () => {
          const row = await query.executeTakeFirst()
          if (!row) throw new Error(`Unexpected empty returning update to ${table}`)
          return row
        },
        execute: async () => {
          if (table === 'agent_session_pending_event') {
            for (const row of events.values()) {
              const matches = filters.every(([column, operator, value]) => {
                if (column === 'tenant_id') return row.tenant_id === value
                if (column === 'session_id') return row.session_id === value
                if (column === 'processed_at') {
                  return operator === 'is'
                    ? row.processed_at == null
                    : operator === 'is not'
                      ? row.processed_at != null
                      : true
                }
                if (column === 'event_type')
                  return operator === 'in' && Array.isArray(value) && value.includes(row.event_type)
                return true
              })
              if (matches) Object.assign(row, patch)
            }
            return
          }
          if (table !== 'agent_session') throw new Error(`Unexpected update to ${table}`)
          updates.push(patch)
          Object.assign(currentSession, patch)
        },
      }
      return query
    },
  }
  return {
    db,
    events,
    inserts,
    updates,
    currentSession,
    currentTask,
    transactionContexts,
    mandateReadContexts,
  }
}

describe('task heartbeat wake recovery', () => {
  it('does not re-dispatch an employee result merely because heartbeat observes it minutes later', () => {
    expect(
      isSelfAuthoredTaskSnapshot({
        agentId: task.assigned_agent_id!,
        taskUpdatedAt: new Date('2026-09-28T12:00:15.797Z'),
        latestAuditActor: {
          actor_type: 'user',
          actor_id: 'owner',
          created_at: new Date('2026-09-28T12:00:00.000Z'),
        },
        latestComment: {
          author_user_profile_id: 'owner',
          author_agent_id: null,
          created_at: new Date('2026-09-28T12:00:00.000Z'),
        },
        latestResult: {
          created_by_agent_id: task.assigned_agent_id,
          created_at: SELF_RESULT_AT,
          updated_at: SELF_RESULT_AT,
        },
      })
    ).toBe(true)
  })

  it('uses successful Task status-move provenance when the latest audit actor is stale', () => {
    expect(
      isSelfAuthoredTaskSnapshot({
        agentId: task.assigned_agent_id!,
        taskUpdatedAt: new Date('2026-09-28T12:00:16.641Z'),
        latestAuditActor: {
          actor_type: 'user',
          actor_id: 'owner',
          created_at: new Date('2026-09-28T12:00:00.000Z'),
        },
        latestComment: {
          author_user_profile_id: 'owner',
          author_agent_id: null,
          created_at: new Date('2026-09-28T12:00:00.000Z'),
        },
        latestResult: null,
        latestTaskStatusMoveAt: new Date('2026-09-28T12:00:16.826Z'),
      })
    ).toBe(true)
  })

  it('uses successful Task status-move provenance when no audit actor is available', () => {
    expect(
      isSelfAuthoredTaskSnapshot({
        agentId: task.assigned_agent_id!,
        taskUpdatedAt: new Date('2026-09-28T12:00:16.641Z'),
        latestAuditActor: null,
        latestComment: {
          author_user_profile_id: 'owner',
          author_agent_id: null,
          created_at: new Date('2026-09-28T12:00:00.000Z'),
        },
        latestResult: null,
        latestTaskStatusMoveAt: new Date('2026-09-28T12:00:16.826Z'),
      })
    ).toBe(true)
  })

  it('lets a later human comment or audited Task edit wake the employee', () => {
    const base = {
      agentId: task.assigned_agent_id!,
      taskUpdatedAt: new Date('2026-09-28T12:00:17.000Z'),
      latestTaskStatusMoveAt: SELF_RESULT_AT,
      latestResult: {
        created_by_agent_id: task.assigned_agent_id,
        created_at: SELF_RESULT_AT,
        updated_at: SELF_RESULT_AT,
      },
    }
    expect(
      isSelfAuthoredTaskSnapshot({
        ...base,
        latestAuditActor: null,
        latestComment: {
          author_user_profile_id: 'owner',
          author_agent_id: null,
          created_at: new Date('2026-09-28T12:00:17.000Z'),
        },
      })
    ).toBe(false)
    expect(
      isSelfAuthoredTaskSnapshot({
        ...base,
        latestAuditActor: {
          actor_type: 'user',
          actor_id: 'owner',
          created_at: new Date('2026-09-28T12:00:17.000Z'),
        },
        latestComment: null,
      })
    ).toBe(false)
  })

  it("does not treat another employee result or a distant Task edit as this employee's write", () => {
    const base = {
      agentId: task.assigned_agent_id!,
      latestAuditActor: null,
      latestComment: null,
      latestResult: {
        created_by_agent_id: 'different-agent',
        created_at: SELF_RESULT_AT,
        updated_at: SELF_RESULT_AT,
      },
    }
    expect(isSelfAuthoredTaskSnapshot({ ...base, taskUpdatedAt: SELF_RESULT_AT })).toBe(false)
    expect(
      isSelfAuthoredTaskSnapshot({
        ...base,
        taskUpdatedAt: new Date('2026-09-28T12:05:00.000Z'),
        latestResult: { ...base.latestResult, created_by_agent_id: task.assigned_agent_id },
      })
    ).toBe(false)
  })

  it('uses one stable queue identity for repeated firing of the same durable cause', () => {
    const first = buildTaskQueueJobId(task, 'heartbeat_stable_snapshot')
    const repeated = buildTaskQueueJobId({ ...task }, 'heartbeat_stable_snapshot')

    expect(repeated).toBe(first)
    expect(
      buildTaskQueueJobId(
        { ...task, updated_at: new Date(SNAPSHOT_AT.getTime() + 1) },
        'heartbeat_stable_snapshot'
      )
    ).not.toBe(first)
  })

  it('recognizes a started canonical run as the exact durable wake receipt', async () => {
    const { db, filters } = receiptDatabase(
      { id: '40000000-0000-4000-8000-000000000001' },
      originalHash
    )

    await expect(
      hasDurableTaskWakeReceipt(db as any, task, DISPATCHED_AT, originalHash)
    ).resolves.toBe(true)
    expect(filters).toEqual(
      expect.arrayContaining([
        ['session.tenant_id', '=', task.tenant_id],
        ['session.source_entity_id', '=', task.id],
        ['session.agent_id', '=', task.assigned_agent_id],
        ['session.agent_loop_version', '=', task.agent_loop_version],
        ['session.last_task_snapshot_at', '=', SNAPSHOT_AT],
        ['session.last_task_snapshot_hash', '=', originalHash],
        ['run.started_at', '>=', DISPATCHED_AT],
      ])
    )
  })

  it('does not let a missing durable receipt suppress lost queue recovery', async () => {
    const { db } = receiptDatabase(undefined)

    await expect(hasDurableTaskWakeReceipt(db as any, task, DISPATCHED_AT)).resolves.toBe(false)
  })

  it('does not treat a prior same-timestamp snapshot receipt as the new human-comment receipt', async () => {
    const commentHash = buildTaskSnapshotHash({
      task,
      subtasks: [],
      comments: [{ id: 'new-human-comment' }],
      results: [],
    })
    const { db, filters } = receiptDatabase(
      { id: '40000000-0000-4000-8000-000000000001' },
      originalHash
    )

    await expect(
      hasDurableTaskWakeReceipt(db as any, task, DISPATCHED_AT, commentHash)
    ).resolves.toBe(false)
    expect(filters).toContainEqual(['session.last_task_snapshot_hash', '=', commentHash])
  })
})

describe('Task due-date wake producer', () => {
  const dueAt = new Date('2026-09-29T12:30:00.000Z')
  const dueTask = {
    ...task,
    due_date: dueAt,
    latest_human_activity_at: SNAPSHOT_AT,
    deleted_at: null,
  }
  const completedSession = {
    id: '40000000-0000-4000-8000-000000000002',
    tenant_id: task.tenant_id,
    session_type: 'task',
    source_entity_type: 'task',
    source_entity_id: task.id,
    agent_id: task.assigned_agent_id,
    agent_loop_version: task.agent_loop_version,
    status: 'completed',
    updated_at: SNAPSHOT_AT,
    next_recheck_at: null,
  }

  it('stores one durable due cause and schedules a completed Task session for the due timestamp', async () => {
    const {
      db,
      events,
      inserts,
      updates,
      currentSession,
      transactionContexts,
      mandateReadContexts,
    } = taskDueWakeDatabase(dueTask, completedSession, null, { mandateVersion: '1' })
    const input = { db, task: dueTask, cutoff: { configured: false } as const }
    const platformContext = {
      tenantId: null,
      userId: null,
      tenantRole: 'platform_worker',
      isPlatformAdmin: true,
    }

    const first = requireTaskDueWakeCause(
      await runWithDatabaseTenantContext(platformContext, () => ensureTaskDueDateWake(input))
    )
    const second = requireTaskDueWakeCause(
      await runWithDatabaseTenantContext(platformContext, () => ensureTaskDueDateWake(input))
    )

    expect(first).toMatchObject({ outcome: 'scheduled', dueAt })
    expect(second).toMatchObject({ outcome: 'already_pending', causeId: first.causeId, dueAt })
    expect(inserts).toHaveLength(1)
    expect(events.size).toBe(1)
    expect(transactionContexts).toEqual([
      {
        tenantId: task.tenant_id,
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      {
        tenantId: task.tenant_id,
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
    ])
    expect(mandateReadContexts).toEqual(transactionContexts.slice(0, 2))
    expect(inserts[0]).toMatchObject({
      tenant_id: task.tenant_id,
      session_id: completedSession.id,
      event_type: 'session.task_due_wake',
      dedupe_key: `task_due_date:${task.id}:0:1:${dueAt.toISOString()}`,
      event_payload: {
        task_id: task.id,
        due_date: dueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: dueAt.toISOString(),
          assignment_version: '0',
          mandate_version: '1',
          task_updated_at_token: dueTask.updated_at.toISOString(),
        },
        session_wake_cause: {
          cause_id: first.causeId,
          tenant_id: task.tenant_id,
          session_id: completedSession.id,
          reason: 'task.due_date',
          available_at: dueAt.toISOString(),
        },
      },
    })
    expect(currentSession.next_recheck_at).toEqual(dueAt)
    expect(updates).toHaveLength(1)
    expect(updates[0]).not.toHaveProperty('session_version')

    for (const event of events.values()) event.processed_at = new Date('2026-09-29T12:30:01.000Z')
    await expect(
      runWithDatabaseTenantContext(platformContext, () => ensureTaskDueDateWake(input))
    ).resolves.toMatchObject({ outcome: 'already_consumed', causeId: first.causeId })
    expect(inserts).toHaveLength(1)
    expect(currentSession.next_recheck_at).toBeNull()
    expect(updates).toHaveLength(2)
    expect(updates[1]).toMatchObject({ next_recheck_at: null })
    expect(transactionContexts).toHaveLength(3)
    expect(transactionContexts[2]).toEqual({
      tenantId: task.tenant_id,
      userId: null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    })
    expect(mandateReadContexts).toEqual(transactionContexts)
  })

  it('opens due-session preparation in the selected non-admin tenant before reading its mandate', async () => {
    const pausedSession = {
      ...completedSession,
      status: 'paused',
      next_recheck_at: dueAt,
    }
    const { db, events, transactionContexts, mandateReadContexts } = taskDueWakeDatabase(
      dueTask,
      pausedSession,
      null,
      { mandateVersion: '1' }
    )
    events.set('pending-due-wake', {
      id: 'pending-due-wake',
      tenant_id: task.tenant_id,
      session_id: completedSession.id,
      event_type: 'session.task_due_wake',
      event_payload: {},
      created_at: dueAt,
      processed_at: null,
    })

    await expect(
      runWithDatabaseTenantContext(
        {
          tenantId: null,
          userId: null,
          tenantRole: 'platform_worker',
          isPlatformAdmin: true,
        },
        () =>
          enqueueDueSession({
            db,
            session: { ...pausedSession, assigned_agent_id: task.assigned_agent_id } as any,
            releaseSha: 'a'.repeat(40),
          })
      )
    ).resolves.toMatchObject({ dispatched: false, skippedReason: 'session_no_longer_due' })

    expect(transactionContexts).toEqual([
      {
        tenantId: task.tenant_id,
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
    ])
    expect(mandateReadContexts).toEqual(transactionContexts)
    expect(queueMocks.add).not.toHaveBeenCalled()
  })

  it('restores a source-change-superseded cause only when its exact business source returns', async () => {
    const { db, events, inserts, currentSession, currentTask } = taskDueWakeDatabase(
      dueTask,
      { ...completedSession, next_recheck_at: null },
      null,
      { mandateVersion: '1' }
    )
    const currentObservation = '2026-09-29 12:32:00.000001+00'
    currentTask.updated_at = new Date('2026-09-29T12:32:00.000Z')
    currentTask.task_updated_at_token = currentObservation
    const causeId = buildTaskDueWakeCauseId({
      tenantId: task.tenant_id,
      taskId: task.id,
      sessionId: completedSession.id,
      dueDateToken: dueAt.toISOString(),
      assignmentVersion: '0',
      mandateVersion: '1',
    })
    const supersededAt = new Date('2026-09-29T12:31:00.000Z')
    const legacyReactivationPayload = withSessionWakeCause(
      {
        task_id: task.id,
        due_date: dueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: dueAt.toISOString(),
          assignment_version: '0',
          mandate_version: '1',
          task_updated_at_token: dueTask.updated_at.toISOString(),
        },
      },
      {
        causeId,
        tenantId: task.tenant_id,
        sessionId: completedSession.id,
        sourceRunId: null,
        reason: 'task.due_date',
        availableAt: dueAt,
      }
    )
    delete legacyReactivationPayload.session_wake_cause
    events.set(causeId, {
      id: causeId,
      tenant_id: task.tenant_id,
      session_id: completedSession.id,
      event_type: 'session.task_due_wake',
      event_payload: {
        ...legacyReactivationPayload,
        session_wake_cause_supersession: {
          superseded_at: supersededAt.toISOString(),
          reason: 'task_due_business_source_changed',
        },
      },
      created_at: dueAt,
      processed_at: supersededAt,
    })

    await expect(
      ensureTaskDueDateWake({ db, task: dueTask, cutoff: { configured: false } })
    ).resolves.toMatchObject({ outcome: 'already_pending', causeId, dueAt })

    const restored = events.get(causeId)!
    expect(inserts).toHaveLength(0)
    expect(restored.processed_at).toBeNull()
    expect(restored.event_payload).not.toHaveProperty('session_wake_cause_supersession')
    expect(restored.event_payload.session_wake_cause).toMatchObject({
      schema: 'sara.session-wake-cause.v1',
      cause_id: causeId,
      tenant_id: task.tenant_id,
      session_id: completedSession.id,
    })
    expect(restored.event_payload.task_due_source).toMatchObject({
      mandate_version: '1',
      task_updated_at_token: currentObservation,
    })
    expect(restored.event_payload.task_due_source_observation_rebind).toEqual({
      from: dueTask.updated_at.toISOString(),
      to: currentObservation,
      at: expect.any(String),
    })
    expect(currentSession.next_recheck_at).toEqual(dueAt)
  })

  it('uses a different stable cause identity for a changed due timestamp', () => {
    const input = {
      tenantId: task.tenant_id,
      taskId: task.id,
      sessionId: completedSession.id,
      dueDateToken: dueAt.toISOString(),
      assignmentVersion: '7',
      mandateVersion: '3',
    }
    expect(buildTaskDueWakeCauseId(input)).toBe(buildTaskDueWakeCauseId({ ...input }))
    expect(
      buildTaskDueWakeCauseId({ ...input, dueDateToken: '2026-09-29 12:30:00.000001+00' })
    ).not.toBe(buildTaskDueWakeCauseId(input))
    expect(buildTaskDueWakeCauseId({ ...input, assignmentVersion: '8' })).not.toBe(
      buildTaskDueWakeCauseId(input)
    )
    expect(buildTaskDueWakeCauseId({ ...input, mandateVersion: '4' })).not.toBe(
      buildTaskDueWakeCauseId(input)
    )
    const observationOnlyChange = { ...input, taskUpdatedAtToken: 'observation-only' }
    expect(buildTaskDueWakeCauseId(observationOnlyChange)).toBe(buildTaskDueWakeCauseId(input))
  })

  it('rebinds only the pending observation pin when the same business due cause is refreshed', async () => {
    const { db, events, inserts, currentTask } = taskDueWakeDatabase(dueTask, completedSession)
    const input = { db, task: dueTask, cutoff: { configured: false } as const }
    const first = requireTaskDueWakeCause(await ensureTaskDueDateWake(input))
    const priorObservation = currentTask.task_updated_at_token
    const legacyPendingRow = events.get(first.causeId)!
    delete legacyPendingRow.event_payload.session_wake_cause
    currentTask.updated_at = new Date('2026-09-29T12:31:00.000Z')
    currentTask.task_updated_at_token = '2026-09-29 12:31:00.000123+00'

    const refreshed = requireTaskDueWakeCause(await ensureTaskDueDateWake(input))
    const event = events.get(first.causeId)!

    expect(refreshed).toMatchObject({ outcome: 'already_pending', causeId: first.causeId })
    expect(inserts).toHaveLength(1)
    expect(event.processed_at).toBeNull()
    expect(event.event_payload.task_due_source).toMatchObject({
      due_date_token: dueAt.toISOString(),
      assignment_version: '0',
      mandate_version: null,
      task_updated_at_token: currentTask.task_updated_at_token,
    })
    expect(event.event_payload.task_due_source_observation_rebind).toEqual({
      from: priorObservation,
      to: currentTask.task_updated_at_token,
      at: expect.any(String),
    })
    expect(event.event_payload.session_wake_cause).toMatchObject({
      schema: 'sara.session-wake-cause.v1',
      cause_id: first.causeId,
      tenant_id: task.tenant_id,
      session_id: completedSession.id,
      source_run_id: null,
      reason: 'task.due_date',
      available_at: dueAt.toISOString(),
    })
  })

  it('does not enqueue early when a processed old due cause still owns the schedule after due moves forward', async () => {
    const futureDueAt = new Date(Date.now() + 24 * 60 * 60 * 1_000)
    const futureTask = { ...dueTask, due_date: futureDueAt }
    const session = {
      ...completedSession,
      lock_status: 'idle',
      active_run_id: null,
      session_version: 3,
      next_recheck_at: dueAt,
    }
    const { db, events, currentSession } = taskDueWakeDatabase(futureTask, session)
    const oldCauseId = 'processed-old-task-due'
    events.set(oldCauseId, {
      id: oldCauseId,
      tenant_id: task.tenant_id,
      session_id: session.id,
      event_type: 'session.task_due_wake',
      event_payload: withSessionWakeCause(
        {
          task_id: task.id,
          due_date: dueAt.toISOString(),
          task_due_source: {
            schema: 'sara.task-due-source.v1',
            due_date_token: dueAt.toISOString(),
            assignment_version: '0',
            mandate_version: null,
            task_updated_at_token: dueTask.updated_at.toISOString(),
          },
        },
        {
          causeId: oldCauseId,
          tenantId: task.tenant_id,
          sessionId: session.id,
          sourceRunId: null,
          reason: 'task.due_date',
          availableAt: dueAt,
        }
      ),
      created_at: dueAt,
      processed_at: new Date(dueAt.getTime() + 1),
    })

    const produced = await ensureTaskDueDateWake({
      db,
      task: futureTask,
      cutoff: { configured: false },
    })

    expect(produced.outcome).toBe('scheduled')
    expect(currentSession.next_recheck_at).toEqual(futureDueAt)
    queueMocks.getJob.mockReset().mockResolvedValue(null)
    queueMocks.add
      .mockReset()
      .mockImplementation(async (_name, _data, options) => ({ id: options.jobId }))

    await expect(
      enqueueDueSession({
        db,
        session: { ...currentSession, assigned_agent_id: task.assigned_agent_id } as any,
        releaseSha: 'a'.repeat(40),
      })
    ).resolves.toMatchObject({ dispatched: false, skippedReason: 'session_no_longer_due' })
    expect(queueMocks.add).not.toHaveBeenCalled()
    expect(events.get(oldCauseId)?.processed_at).toEqual(new Date(dueAt.getTime() + 1))
  })

  it('keeps an independent human wake eligible while moving a stale Task-due schedule forward', async () => {
    const futureDueAt = new Date(Date.now() + 24 * 60 * 60 * 1_000)
    const humanAt = new Date(Date.now() - 60 * 1_000)
    const futureTask = { ...dueTask, due_date: futureDueAt }
    const session = {
      ...completedSession,
      lock_status: 'idle',
      active_run_id: null,
      session_version: 3,
      next_recheck_at: dueAt,
    }
    const { db, events, currentSession } = taskDueWakeDatabase(futureTask, session)
    const oldCauseId = 'processed-old-task-due-with-human-wake'
    events.set(oldCauseId, {
      id: oldCauseId,
      tenant_id: task.tenant_id,
      session_id: session.id,
      event_type: 'session.task_due_wake',
      event_payload: withSessionWakeCause(
        {
          task_id: task.id,
          due_date: dueAt.toISOString(),
          task_due_source: {
            schema: 'sara.task-due-source.v1',
            due_date_token: dueAt.toISOString(),
            assignment_version: '0',
            mandate_version: null,
            task_updated_at_token: dueTask.updated_at.toISOString(),
          },
        },
        {
          causeId: oldCauseId,
          tenantId: task.tenant_id,
          sessionId: session.id,
          sourceRunId: null,
          reason: 'task.due_date',
          availableAt: dueAt,
        }
      ),
      created_at: dueAt,
      processed_at: new Date(dueAt.getTime() + 1),
    })
    const humanCauseId = 'pending-human-snapshot-change'
    events.set(humanCauseId, {
      id: humanCauseId,
      tenant_id: task.tenant_id,
      session_id: session.id,
      event_type: 'task.snapshot.changed',
      event_payload: withSessionWakeCause(
        { comment_id: 'new-human-comment' },
        {
          causeId: humanCauseId,
          tenantId: task.tenant_id,
          sessionId: session.id,
          sourceRunId: null,
          reason: 'task.human_comment',
          availableAt: humanAt,
        }
      ),
      created_at: humanAt,
      processed_at: null,
    })

    const produced = await ensureTaskDueDateWake({
      db,
      task: futureTask,
      cutoff: { configured: false },
    })

    expect(produced.outcome).toBe('scheduled')
    expect(currentSession.next_recheck_at).toEqual(humanAt)
    queueMocks.getJob.mockReset().mockResolvedValue(null)
    queueMocks.add
      .mockReset()
      .mockImplementation(async (_name, _data, options) => ({ id: options.jobId }))

    await expect(
      enqueueDueSession({
        db,
        session: { ...currentSession, assigned_agent_id: task.assigned_agent_id } as any,
        releaseSha: 'a'.repeat(40),
      })
    ).resolves.toMatchObject({ dispatched: true })
    expect(queueMocks.add).toHaveBeenCalledOnce()
    expect(queueMocks.add.mock.calls[0]?.[1]).toMatchObject({
      scheduled_wake_claim: { causeId: humanCauseId },
    })
    expect(events.get(humanCauseId)?.processed_at).toBeNull()
    expect(events.get(oldCauseId)?.processed_at).toEqual(new Date(dueAt.getTime() + 1))
  })

  it('retires an old unpinned pending cause before binding the current Task source', async () => {
    const { db, events, inserts } = taskDueWakeDatabase(dueTask, completedSession)
    const legacy: PendingWakeEventFixture = {
      id: 'legacy-due-cause',
      tenant_id: task.tenant_id,
      session_id: completedSession.id,
      event_type: 'session.task_due_wake',
      event_payload: {
        task_id: task.id,
        due_date: dueAt.toISOString(),
        session_wake_cause: {
          schema: 'sara.session-wake-cause.v1',
          cause_id: 'legacy-due-cause',
          tenant_id: task.tenant_id,
          session_id: completedSession.id,
          source_run_id: null,
          reason: 'task.due_date',
          available_at: dueAt.toISOString(),
        },
      },
      created_at: new Date('2026-09-29T12:00:00.000Z'),
      processed_at: null,
    }
    events.set(legacy.id, legacy)

    const result = requireTaskDueWakeCause(
      await ensureTaskDueDateWake({
        db,
        task: dueTask,
        cutoff: { configured: false },
      })
    )

    expect(result.outcome).toBe('scheduled')
    expect(inserts).toHaveLength(1)
    expect(legacy.processed_at).toBeInstanceOf(Date)
    expect(legacy.event_payload).toMatchObject({
      session_wake_cause_supersession: { reason: 'legacy_task_due_source_unpinned' },
    })
    expect(events.get(result.causeId)?.event_payload.task_due_source).toMatchObject({
      task_updated_at_token: dueTask.updated_at.toISOString(),
    })
  })

  it('does not replay a processed legacy due cause just because a new versioned ID would differ', async () => {
    const { db, events, inserts, currentTask } = taskDueWakeDatabase(dueTask, completedSession)
    const legacy = {
      id: 'legacy-processed-due-cause',
      tenant_id: task.tenant_id,
      session_id: completedSession.id,
      event_type: 'session.task_due_wake',
      event_payload: { task_id: task.id, due_date: dueAt.toISOString() },
      created_at: new Date('2026-09-29T12:00:00.000Z'),
      processed_at: new Date('2026-09-29T12:30:01.000Z'),
    }
    events.set(legacy.id, legacy)
    currentTask.assignment_version_token = '9'

    await expect(
      ensureTaskDueDateWake({ db, task: dueTask, cutoff: { configured: false } })
    ).resolves.toMatchObject({ outcome: 'already_consumed', causeId: legacy.id })
    expect(inserts).toEqual([])
    expect(legacy.processed_at).toEqual(new Date('2026-09-29T12:30:01.000Z'))
  })

  it('does not replay an old due date after a post-due run covered the current Task snapshot', async () => {
    const changedTask = { ...dueTask, updated_at: new Date('2026-09-29T12:40:00.000Z') }
    const { db, inserts, updates } = taskDueWakeDatabase(changedTask, completedSession, {
      started_at: new Date('2026-09-29T12:45:00.000Z'),
      finished_at: new Date('2026-09-29T12:46:00.000Z'),
    })

    await expect(
      ensureTaskDueDateWake({ db, task: changedTask, cutoff: { configured: false } })
    ).resolves.toMatchObject({ outcome: 'skipped', reason: 'due_already_covered_by_run' })
    expect(inserts).toEqual([])
    expect(updates).toEqual([])
  })

  it('defers a due wake while a post-due run is still active', async () => {
    const { db, inserts } = taskDueWakeDatabase(dueTask, completedSession, {
      started_at: new Date('2026-09-29T12:45:00.000Z'),
      finished_at: null,
    })

    await expect(
      ensureTaskDueDateWake({ db, task: dueTask, cutoff: { configured: false } })
    ).resolves.toMatchObject({ outcome: 'skipped', reason: 'post_due_run_in_progress' })
    expect(inserts).toEqual([])
  })

  it('permits one due wake when the Task changed after the post-due run finished', async () => {
    const changedTask = { ...dueTask, updated_at: new Date('2026-09-29T12:50:00.000Z') }
    const { db, inserts } = taskDueWakeDatabase(changedTask, completedSession, {
      started_at: new Date('2026-09-29T12:45:00.000Z'),
      finished_at: new Date('2026-09-29T12:46:00.000Z'),
    })

    await expect(
      ensureTaskDueDateWake({ db, task: changedTask, cutoff: { configured: false } })
    ).resolves.toMatchObject({ outcome: 'scheduled' })
    expect(inserts).toHaveLength(1)
  })

  it('does not schedule work for a pre-cutoff Task even when its due date is populated', async () => {
    const oldActivityTask = {
      ...dueTask,
      updated_at: new Date('2026-09-20T12:00:00.000Z'),
      latest_human_activity_at: new Date('2026-09-20T12:00:00.000Z'),
    }
    const { db, inserts, updates } = taskDueWakeDatabase(oldActivityTask, completedSession)

    await expect(
      ensureTaskDueDateWake({
        db,
        task: oldActivityTask,
        cutoff: { configured: true, epochMs: Date.parse('2026-09-25T00:00:00.000Z') },
      })
    ).resolves.toMatchObject({ outcome: 'skipped', reason: 'before_processing_cutoff' })
    expect(inserts).toEqual([])
    expect(updates).toEqual([])
  })

  it('does not schedule a Task session whose assignment no longer matches the candidate', async () => {
    const reassignedTask = {
      ...dueTask,
      assigned_agent_id: '30000000-0000-4000-8000-000000000099',
    }
    const { db, inserts, updates } = taskDueWakeDatabase(reassignedTask, completedSession)

    await expect(
      ensureTaskDueDateWake({
        db,
        task: dueTask,
        cutoff: { configured: false },
      })
    ).resolves.toMatchObject({ outcome: 'skipped', reason: 'task_no_longer_active_or_assigned' })
    expect(inserts).toEqual([])
    expect(updates).toEqual([])
  })

  it.each([
    { status: 'review', id: task.id, shape: 'parent' },
    { status: 'review', id: '10000000-0000-4000-8000-000000000009', shape: 'child' },
  ])('does not schedule a final $shape task without new input', async ({ status, id }) => {
    taskHumanAuthorMocks.authors = []
    try {
      const finalAt = new Date('2026-09-29T12:20:00.000Z')
      const finalTask = { ...dueTask, id, status }
      const finalSession = { ...completedSession, source_entity_id: id }
      const { db, inserts, updates, currentSession } = taskDueWakeDatabase(
        finalTask,
        { ...finalSession, next_recheck_at: dueAt },
        null,
        { finalResult: { created_at: finalAt, updated_at: finalAt } }
      )

      await expect(
        ensureTaskDueDateWake({ db, task: finalTask as any, cutoff: { configured: false } })
      ).resolves.toMatchObject({
        outcome: 'skipped',
        reason: 'task_final_result_waiting_for_input',
      })
      expect(inserts).toEqual([])
      expect(currentSession.next_recheck_at).toBeNull()
      expect(updates).toContainEqual(expect.objectContaining({ next_recheck_at: null }))
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('recognizes a final done Task as terminal even though the due producer no longer considers it active', async () => {
    taskHumanAuthorMocks.authors = []
    try {
      const finalAt = new Date('2026-09-29T12:20:00.000Z')
      const doneTask = { ...dueTask, status: 'done' }
      const { db } = taskDueWakeDatabase(doneTask, completedSession, null, {
        finalResult: { created_at: finalAt, updated_at: finalAt },
      })

      await expect(
        hasFinalTaskResultWithoutNewInput({
          db,
          tenantId: task.tenant_id,
          taskId: doneTask.id,
          sessionId: completedSession.id,
        })
      ).resolves.toBe(true)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('ignores only an exact same-employee status-move audit change proven by the session step', async () => {
    const finalAt = new Date('2026-09-29T12:20:00.000Z')
    const auditAt = new Date(finalAt.getTime() + 2_000)
    taskHumanAuthorMocks.authors = [{ userId: task.assigned_agent_id, at: auditAt, kind: 'change' }]
    taskStatusMoveAttributionMocks.attributions = [
      {
        agentId: task.assigned_agent_id,
        activityId: 'activity-status-move',
        revisionId: 'revision-status-move',
        auditAt,
        stepStartedAt: new Date(auditAt.getTime() - 500),
        stepCompletedAt: new Date(auditAt.getTime() + 500),
      },
    ]
    try {
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'review' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          created_by_agent_id: task.assigned_agent_id,
        },
      })

      await expect(
        hasFinalTaskResultWithoutNewInput({
          db,
          tenantId: task.tenant_id,
          taskId: task.id,
          sessionId: completedSession.id,
        })
      ).resolves.toBe(true)
    } finally {
      taskHumanAuthorMocks.authors = null
      taskStatusMoveAttributionMocks.attributions = []
    }
  })

  it('keeps human input before the employee status move visible after the final result', async () => {
    const finalAt = new Date('2026-09-29T12:20:00.000Z')
    const auditAt = new Date(finalAt.getTime() + 2_000)
    taskHumanAuthorMocks.authors = [
      { userId: 'owner-user', at: new Date(auditAt.getTime() - 1), kind: 'change' },
      { userId: task.assigned_agent_id, at: auditAt, kind: 'change' },
      { userId: 'owner-user', at: new Date(auditAt.getTime() + 1), kind: 'comment' },
    ]
    taskStatusMoveAttributionMocks.attributions = [
      {
        agentId: task.assigned_agent_id,
        activityId: 'activity-status-move',
        revisionId: 'revision-status-move',
        auditAt,
        stepStartedAt: new Date(auditAt.getTime() - 500),
        stepCompletedAt: new Date(auditAt.getTime() + 500),
      },
    ]
    try {
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'review' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          created_by_agent_id: task.assigned_agent_id,
        },
      })

      await expect(
        hasFinalTaskResultWithoutNewInput({
          db,
          tenantId: task.tenant_id,
          taskId: task.id,
          sessionId: completedSession.id,
        })
      ).resolves.toBe(false)
    } finally {
      taskHumanAuthorMocks.authors = null
      taskStatusMoveAttributionMocks.attributions = []
    }
  })

  it.each([
    {
      label: 'a foreign employee author',
      authors: (auditAt: Date) => [{ userId: 'foreign-agent', at: auditAt, kind: 'change' }],
      proven: true,
    },
    {
      label: 'an unproven same-employee change',
      authors: (auditAt: Date) => [{ userId: task.assigned_agent_id, at: auditAt, kind: 'change' }],
      proven: false,
    },
    {
      label: 'an ambiguous same-millisecond author collision',
      authors: (auditAt: Date) => [
        { userId: task.assigned_agent_id, at: auditAt, kind: 'change' },
        { userId: task.assigned_agent_id, at: auditAt, kind: 'change' },
      ],
      proven: true,
    },
  ])('keeps $label visible', async ({ authors, proven }) => {
    const finalAt = new Date('2026-09-29T12:20:00.000Z')
    const auditAt = new Date(finalAt.getTime() + 2_000)
    taskHumanAuthorMocks.authors = authors(auditAt)
    taskStatusMoveAttributionMocks.attributions = proven
      ? [
          {
            agentId: task.assigned_agent_id,
            activityId: 'activity-status-move',
            revisionId: 'revision-status-move',
            auditAt,
            stepStartedAt: new Date(auditAt.getTime() - 500),
            stepCompletedAt: new Date(auditAt.getTime() + 500),
          },
        ]
      : []
    try {
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'review' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          created_by_agent_id: task.assigned_agent_id,
        },
      })

      await expect(
        hasFinalTaskResultWithoutNewInput({
          db,
          tenantId: task.tenant_id,
          taskId: task.id,
          sessionId: completedSession.id,
        })
      ).resolves.toBe(false)
    } finally {
      taskHumanAuthorMocks.authors = null
      taskStatusMoveAttributionMocks.attributions = []
    }
  })

  it('keeps child-task updates visible even when the parent status move is proven', async () => {
    const finalAt = new Date('2026-09-29T12:20:00.000Z')
    const auditAt = new Date(finalAt.getTime() + 2_000)
    taskHumanAuthorMocks.authors = [{ userId: task.assigned_agent_id, at: auditAt, kind: 'change' }]
    taskStatusMoveAttributionMocks.attributions = [
      {
        agentId: task.assigned_agent_id,
        activityId: 'activity-status-move',
        revisionId: 'revision-status-move',
        auditAt,
        stepStartedAt: new Date(auditAt.getTime() - 500),
        stepCompletedAt: new Date(auditAt.getTime() + 500),
      },
    ]
    try {
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'review' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          created_by_agent_id: task.assigned_agent_id,
        },
        childChanged: true,
      })

      await expect(
        hasFinalTaskResultWithoutNewInput({
          db,
          tenantId: task.tenant_id,
          taskId: task.id,
          sessionId: completedSession.id,
        })
      ).resolves.toBe(false)
    } finally {
      taskHumanAuthorMocks.authors = null
      taskStatusMoveAttributionMocks.attributions = []
    }
  })

  it('parks a todo Task timer only for a final result durably linked to the current run', async () => {
    taskHumanAuthorMocks.authors = []
    try {
      const finalAt = new Date('2026-09-29T12:20:00.000Z')
      const currentRunId = '60000000-0000-4000-8000-000000000001'
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'todo' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          agent_session_run_id: currentRunId,
        },
      })

      const awaitingInput = await hasCurrentRunFinalTaskResultWithoutNewInput({
        db,
        tenantId: task.tenant_id,
        taskId: task.id,
        sessionId: completedSession.id,
        runId: currentRunId,
      })
      expect(awaitingInput).toBe(true)
      expect(
        shouldCreateCanonicalTimerWake({ isTimer: true, finalTaskAwaitingInput: awaitingInput })
      ).toBe(false)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('does not park a todo Task for a draft result from the current run', async () => {
    taskHumanAuthorMocks.authors = []
    try {
      const draftAt = new Date('2026-09-29T12:20:00.000Z')
      const currentRunId = '60000000-0000-4000-8000-000000000006'
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'todo' }, completedSession, null, {
        finalResult: {
          created_at: draftAt,
          updated_at: draftAt,
          agent_session_run_id: currentRunId,
          status: 'draft',
        },
      })
      const awaitingInput = await hasCurrentRunFinalTaskResultWithoutNewInput({
        db,
        tenantId: task.tenant_id,
        taskId: task.id,
        sessionId: completedSession.id,
        runId: currentRunId,
      })

      expect(awaitingInput).toBe(false)
      expect(
        shouldCreateCanonicalTimerWake({ isTimer: true, finalTaskAwaitingInput: awaitingInput })
      ).toBe(true)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('keeps a todo Task timer eligible after a human update newer than the current-run result', async () => {
    const finalAt = new Date('2026-09-29T12:20:00.000Z')
    const currentRunId = '60000000-0000-4000-8000-000000000002'
    taskHumanAuthorMocks.authors = [
      { userId: 'owner-user', at: new Date(finalAt.getTime() + 1), kind: 'comment' },
    ]
    try {
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'todo' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          agent_session_run_id: currentRunId,
        },
      })
      const awaitingInput = await hasCurrentRunFinalTaskResultWithoutNewInput({
        db,
        tenantId: task.tenant_id,
        taskId: task.id,
        sessionId: completedSession.id,
        runId: currentRunId,
      })

      expect(awaitingInput).toBe(false)
      expect(
        shouldCreateCanonicalTimerWake({ isTimer: true, finalTaskAwaitingInput: awaitingInput })
      ).toBe(true)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('keeps a todo Task timer eligible after a child update newer than the current-run result', async () => {
    taskHumanAuthorMocks.authors = []
    try {
      const finalAt = new Date('2026-09-29T12:20:00.000Z')
      const currentRunId = '60000000-0000-4000-8000-000000000005'
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'todo' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          agent_session_run_id: currentRunId,
        },
        childChanged: true,
      })
      const awaitingInput = await hasCurrentRunFinalTaskResultWithoutNewInput({
        db,
        tenantId: task.tenant_id,
        taskId: task.id,
        sessionId: completedSession.id,
        runId: currentRunId,
      })

      expect(awaitingInput).toBe(false)
      expect(
        shouldCreateCanonicalTimerWake({ isTimer: true, finalTaskAwaitingInput: awaitingInput })
      ).toBe(true)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('does not park an unfinished Task for a final result linked to another run', async () => {
    taskHumanAuthorMocks.authors = []
    try {
      const finalAt = new Date('2026-09-29T12:20:00.000Z')
      const { db } = taskDueWakeDatabase({ ...dueTask, status: 'todo' }, completedSession, null, {
        finalResult: {
          created_at: finalAt,
          updated_at: finalAt,
          agent_session_run_id: '60000000-0000-4000-8000-000000000003',
        },
      })
      const awaitingInput = await hasCurrentRunFinalTaskResultWithoutNewInput({
        db,
        tenantId: task.tenant_id,
        taskId: task.id,
        sessionId: completedSession.id,
        runId: '60000000-0000-4000-8000-000000000004',
      })

      expect(awaitingInput).toBe(false)
      expect(
        shouldCreateCanonicalTimerWake({ isTimer: true, finalTaskAwaitingInput: awaitingInput })
      ).toBe(true)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('keeps due admission open after a final result when an Owner comment arrives', async () => {
    const finalAt = new Date('2026-09-29T12:20:00.000Z')
    taskHumanAuthorMocks.authors = [
      { userId: 'owner-user', at: new Date(finalAt.getTime() + 1), kind: 'comment' },
    ]
    try {
      const ownerUpdatedTask = { ...dueTask, status: 'review' }
      const { db, inserts } = taskDueWakeDatabase(ownerUpdatedTask, completedSession, null, {
        finalResult: { created_at: finalAt, updated_at: finalAt },
      })

      await expect(
        ensureTaskDueDateWake({ db, task: ownerUpdatedTask as any, cutoff: { configured: false } })
      ).resolves.toMatchObject({ outcome: 'scheduled' })
      expect(inserts).toHaveLength(1)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('treats a child-task update after the final result as new input', async () => {
    taskHumanAuthorMocks.authors = []
    try {
      const finalAt = new Date('2026-09-29T12:20:00.000Z')
      const childUpdatedTask = { ...dueTask, status: 'review' }
      const { db, inserts } = taskDueWakeDatabase(childUpdatedTask, completedSession, null, {
        finalResult: { created_at: finalAt, updated_at: finalAt },
        childChanged: true,
      })

      await expect(
        ensureTaskDueDateWake({ db, task: childUpdatedTask as any, cutoff: { configured: false } })
      ).resolves.toMatchObject({ outcome: 'scheduled' })
      expect(inserts).toHaveLength(1)
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it('retires only scheduled causes when the same task start would be refused by the loop', async () => {
    const { db, currentSession, events } = taskDueWakeDatabase(dueTask, {
      ...completedSession, next_recheck_at: new Date(Date.now() - 1), session_version: 1,
      active_run_id: null, lock_status: 'idle',
    })
    for (const type of ['session.task_due_wake', 'session.timer_wake', 'session.human_input']) {
      events.set(type, { id: type, tenant_id: task.tenant_id, session_id: currentSession.id,
        event_type: type, event_payload: {}, created_at: SNAPSHOT_AT, processed_at: null })
    }
    queueMocks.add.mockClear()
    startRefusal.mockResolvedValueOnce('external_harness')
    await expect(enqueueDueSession({
      db, session: { ...currentSession, assigned_agent_id: task.assigned_agent_id } as any,
    })).resolves.toMatchObject({ dispatched: false, skippedReason: 'session_no_longer_due' })
    expect(queueMocks.add).not.toHaveBeenCalled()
    expect(currentSession.next_recheck_at).toBeNull()
    expect(events.get('session.task_due_wake')?.processed_at).toBeInstanceOf(Date)
    expect(events.get('session.timer_wake')?.processed_at).toBeInstanceOf(Date)
    expect(events.get('session.human_input')?.processed_at).toBeNull()
  })

  it('retires a pending due wake without queueing when its task is already final in review', async () => {
    taskHumanAuthorMocks.authors = []
    try {
      const finalAt = new Date('2026-09-29T12:20:00.000Z')
      const currentSession = {
        ...completedSession,
        next_recheck_at: new Date(Date.now() - 1),
        session_version: 1,
        active_run_id: null,
        lock_status: 'idle',
      }
      const {
        db,
        events,
        updates,
        currentSession: actualSession,
      } = taskDueWakeDatabase({ ...dueTask, status: 'review' }, currentSession, null, {
        finalResult: { created_at: finalAt, updated_at: finalAt },
      })
      const dueEvent: PendingWakeEventFixture = {
        id: 'due-event',
        tenant_id: task.tenant_id,
        session_id: currentSession.id,
        event_type: 'session.task_due_wake',
        event_payload: {},
        created_at: SNAPSHOT_AT,
        processed_at: null,
      }
      const timerEvent = { ...dueEvent, id: 'timer-event', event_type: 'session.timer_wake' }
      events.set(dueEvent.id, dueEvent)
      events.set(timerEvent.id, timerEvent)
      queueMocks.add.mockClear()

      await expect(
        enqueueDueSession({
          db,
          session: { ...currentSession, assigned_agent_id: task.assigned_agent_id } as any,
        })
      ).resolves.toMatchObject({
        dispatched: false,
        skippedReason: 'task_final_result_waiting_for_input',
      })
      expect(queueMocks.add).not.toHaveBeenCalled()
      expect(dueEvent.processed_at).toBeInstanceOf(Date)
      expect(timerEvent.processed_at).toBeInstanceOf(Date)
      expect(actualSession.next_recheck_at).toBeNull()
      expect(updates).toContainEqual(expect.objectContaining({ next_recheck_at: null }))
    } finally {
      taskHumanAuthorMocks.authors = null
    }
  })

  it.each([true, false])(
    'retires a future Task due/timer schedule before queueing when the source is terminal (candidate: %s)',
    async (cleanupCandidate) => {
      const futureAt = new Date(Date.now() + 24 * 60 * 60 * 1_000)
      const terminalTask = { ...dueTask, status: 'done' }
      const terminalSession = {
        ...completedSession,
        session_type: 'task' as const,
        source_entity_type: 'task' as const,
        status: 'active',
        next_recheck_at: futureAt,
        session_version: 1,
        active_run_id: null,
        lock_status: 'idle',
      }
      const {
        db,
        events,
        updates,
        currentSession: actualSession,
      } = taskDueWakeDatabase(terminalTask, terminalSession)
      const dueEvent: PendingWakeEventFixture = {
        id: 'retire-future-due',
        tenant_id: task.tenant_id,
        session_id: terminalSession.id,
        event_type: 'session.task_due_wake',
        event_payload: {},
        created_at: SNAPSHOT_AT,
        processed_at: null,
      }
      const timerEvent = {
        ...dueEvent,
        id: 'retire-future-timer',
        event_type: 'session.timer_wake',
      }
      const humanEvent = { ...dueEvent, id: 'preserve-human', event_type: 'session.user_message' }
      events.set(dueEvent.id, dueEvent)
      events.set(timerEvent.id, timerEvent)
      events.set(humanEvent.id, humanEvent)
      queueMocks.add.mockClear()

      await expect(
        enqueueDueSession({
          db,
          session: {
            ...terminalSession,
            assigned_agent_id: task.assigned_agent_id,
            ...(cleanupCandidate ? { taskWakeRetirementCandidate: true as const } : {}),
          },
        })
      ).resolves.toMatchObject({
        dispatched: false,
        skippedReason: 'task_source_terminal',
      })

      expect(queueMocks.add).not.toHaveBeenCalled()
      expect(dueEvent.processed_at).toBeInstanceOf(Date)
      expect(timerEvent.processed_at).toBeInstanceOf(Date)
      expect(humanEvent.processed_at).toBeNull()
      expect(actualSession.next_recheck_at).toBeNull()
      expect(updates).toContainEqual(expect.objectContaining({ next_recheck_at: null }))
    }
  )

  it('treats a stale retirement nomination as cleanup-only if the Task is active again', async () => {
    const futureAt = new Date(Date.now() + 24 * 60 * 60 * 1_000)
    const activeSession = {
      ...completedSession,
      session_type: 'task' as const,
      source_entity_type: 'task' as const,
      status: 'active',
      next_recheck_at: futureAt,
      session_version: 1,
      active_run_id: null,
      lock_status: 'idle',
    }
    const {
      db,
      events,
      updates,
      currentSession: actualSession,
    } = taskDueWakeDatabase({ ...dueTask, status: 'in_progress' }, activeSession)
    const humanEvent: PendingWakeEventFixture = {
      id: 'active-human-wake',
      tenant_id: task.tenant_id,
      session_id: activeSession.id,
      event_type: 'session.user_message',
      event_payload: {},
      created_at: SNAPSHOT_AT,
      processed_at: null,
    }
    events.set(humanEvent.id, humanEvent)
    queueMocks.add.mockClear()

    await expect(
      enqueueDueSession({
        db,
        session: {
          ...activeSession,
          assigned_agent_id: task.assigned_agent_id,
          taskWakeRetirementCandidate: true,
        },
      })
    ).resolves.toMatchObject({
      dispatched: false,
      skippedReason: 'task_source_still_active',
    })

    expect(queueMocks.add).not.toHaveBeenCalled()
    expect(humanEvent.processed_at).toBeNull()
    expect(actualSession.next_recheck_at).toEqual(futureAt)
    expect(updates).toEqual([])
  })
})

describe('session heartbeat wake recovery', () => {
  const session = {
    id: '40000000-0000-4000-8000-000000000001',
    tenant_id: task.tenant_id,
    session_type: 'task' as const,
    source_entity_type: 'task' as const,
    source_entity_id: task.id,
    assigned_agent_id: task.assigned_agent_id,
    agent_loop_version: task.agent_loop_version,
    status: 'active',
    updated_at: SNAPSHOT_AT,
    next_recheck_at: DISPATCHED_AT,
    session_version: 7,
  }

  it.each([false, true])('does not queue an unowned legacy Chat timer and retains future causes (future=%s)', async hasFuture => {
    const chat = { ...session, session_type: 'chat' as const, source_entity_type: 'chat_thread' as const,
      agent_id: session.assigned_agent_id, lock_status: 'processing', active_run_id: null }
    const availableAt = new Date(Date.now() + 60_000)
    const causeId = '50000000-0000-4000-8000-000000000009'
    const rows = hasFuture ? [{ id: causeId, tenant_id: chat.tenant_id, session_id: chat.id,
      event_type: 'session.presentation_finished', processed_at: null, created_at: DISPATCHED_AT,
      event_payload: withSessionWakeCause({}, { causeId, tenantId: chat.tenant_id, sessionId: chat.id,
        sourceRunId: null, reason: 'presentation.finished', availableAt }) }] : []
    const originalCauses = JSON.stringify(rows)
    const { db, updates, events, currentSession } = schedulerDatabase(chat, rows)
    queueMocks.add.mockClear()
    await expect(enqueueDueSession({ db, session: chat })).resolves.toMatchObject({
      dispatched: false, skippedReason: 'chat_timer_requester_unavailable',
    })
    expect(queueMocks.add).not.toHaveBeenCalled()
    expect(updates).toHaveLength(1)
    expect(currentSession().next_recheck_at).toEqual(hasFuture ? availableAt : null)
    if (!hasFuture) expect(currentSession()).toMatchObject({ decision_state: 'blocked', awaiting_input: true })
    expect(JSON.stringify(rows)).toBe(originalCauses)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ session_id: chat.id, tenant_id: chat.tenant_id,
      event_type: 'session.force_yield', event_payload: { reason: 'chat_timer_requester_unavailable' } })
  })

  it('uses the oldest durable cause rather than a mutable recheck time as queue identity', () => {
    const causeId = '50000000-0000-4000-8000-000000000001'
    const first = buildDueSessionQueueJobId(session, causeId)
    expect(
      buildDueSessionQueueJobId(
        { ...session, next_recheck_at: new Date(DISPATCHED_AT.getTime() + 10_000) },
        causeId
      )
    ).toBe(first)
    expect(buildDueSessionQueueJobId(session, '50000000-0000-4000-8000-000000000002')).not.toBe(
      first
    )
    expect(buildDueSessionQueueJobId(session)).toContain(String(DISPATCHED_AT.getTime()))
  })

  it('publishes the claimed session generation with the scheduled wake job', async () => {
    const causeId = '50000000-0000-4000-8000-000000000003'
    const queueJobId = buildDueSessionQueueJobId(session, causeId)
    const add = vi.fn(async (..._args: AiEmployeeRunQueueAddArgs) => ({ id: queueJobId }))
    const queue = { getJob: vi.fn(async () => null), add }

    await enqueueAiEmployeeRun({
      ...buildDueSessionRunRequest(session, queueJobId, causeId),
      queueOverride: queue as any,
    })

    expect(add).toHaveBeenCalledOnce()
    expect(add.mock.calls[0]?.[1]).toMatchObject({
      trigger_id: session.id,
      scheduled_wake_claim: {
        sessionId: session.id,
        causeId,
        nextRecheckAt: DISPATCHED_AT.toISOString(),
        sessionVersion: 7,
        updatedAt: SNAPSHOT_AT.toISOString(),
      },
    })
  })

  it('stamps an idle claim once and preserves its version and timestamp for a repeated heartbeat', async () => {
    queueMocks.getJob.mockReset().mockResolvedValue(null)
    queueMocks.add
      .mockReset()
      .mockImplementation(async (_name, _data, options) => ({ id: options.jobId }))
    const { db, updates, currentSession } = schedulerDatabase({
      ...session,
      agent_id: session.assigned_agent_id,
      lock_status: 'idle',
      active_run_id: null,
    })

    await expect(enqueueDueSession({ db, session })).resolves.toMatchObject({ dispatched: true })
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ lock_status: 'processing' })
    expect(updates[0]).not.toHaveProperty('session_version')
    const claimUpdatedAt = currentSession().updated_at.toISOString()
    expect(currentSession().session_version).toBe(7)
    expect(queueMocks.add.mock.calls[0]?.[1]).toMatchObject({
      scheduled_wake_claim: {
        sessionId: session.id,
        sessionVersion: 7,
        updatedAt: claimUpdatedAt,
      },
    })

    await expect(enqueueDueSession({ db, session })).resolves.toMatchObject({ dispatched: true })
    expect(updates).toHaveLength(1)
    expect(currentSession().session_version).toBe(7)
    expect(queueMocks.add.mock.calls[1]?.[1]).toMatchObject({
      scheduled_wake_claim: {
        sessionId: session.id,
        sessionVersion: 7,
        updatedAt: claimUpdatedAt,
      },
    })
  })

  it('parks after two identical setup failures without publishing a third timer job', async () => {
    const causeId = '50000000-0000-4000-8000-000000000004'
    const releaseSha = 'a'.repeat(40)
    const first = advancePreRunClaimFence({
      previous: null,
      causeId,
      releaseSha,
      failureFingerprint: 'f'.repeat(64),
      at: DISPATCHED_AT,
    })
    expect(first.blocked).toBe(false)
    const second = advancePreRunClaimFence({
      previous: first,
      causeId,
      releaseSha,
      failureFingerprint: 'f'.repeat(64),
      at: new Date(DISPATCHED_AT.getTime() + 1_000),
    })
    const eventPayload = withPreRunClaimFence(
      withSessionWakeCause(
        {},
        {
          causeId,
          tenantId: session.tenant_id,
          sessionId: session.id,
          sourceRunId: null,
          reason: 'timer.recheck',
          availableAt: DISPATCHED_AT,
        }
      ),
      first
    )
    const wakeRow = {
      id: causeId,
      tenant_id: session.tenant_id,
      session_id: session.id,
      processed_at: null,
      event_type: 'session.timer_wake',
      event_payload: eventPayload,
      created_at: DISPATCHED_AT,
    }
    queueMocks.getJob.mockReset().mockResolvedValue(null)
    queueMocks.add
      .mockReset()
      .mockImplementation(async (_name, _data, options) => ({ id: options.jobId }))
    const { db, updates } = schedulerDatabase(
      {
        ...session,
        agent_id: session.assigned_agent_id,
        lock_status: 'yielding',
        active_run_id: null,
      },
      [wakeRow]
    )

    await expect(enqueueDueSession({ db, session, releaseSha })).resolves.toMatchObject({
      dispatched: true,
      skippedReason: null,
    })
    expect(queueMocks.add).toHaveBeenCalledOnce()

    wakeRow.event_payload = withPreRunClaimFence(wakeRow.event_payload, second)
    await expect(enqueueDueSession({ db, session, releaseSha })).resolves.toMatchObject({
      dispatched: false,
      skippedReason: 'pre_run_claim_fenced',
    })
    expect(second).toMatchObject({ consecutive_failures: 2, blocked: true })
    expect(updates).toHaveLength(1)
    expect(queueMocks.add).toHaveBeenCalledOnce()
  })

  it('retries a fenced timer claim when the worker release changes', async () => {
    const causeId = '50000000-0000-4000-8000-000000000005'
    const oldRelease = 'a'.repeat(40)
    const newRelease = 'b'.repeat(40)
    const first = advancePreRunClaimFence({
      previous: null,
      causeId,
      releaseSha: oldRelease,
      failureFingerprint: 'f'.repeat(64),
      at: DISPATCHED_AT,
    })
    const fence = advancePreRunClaimFence({
      previous: first,
      causeId,
      releaseSha: oldRelease,
      failureFingerprint: 'f'.repeat(64),
      at: new Date(DISPATCHED_AT.getTime() + 1_000),
    })
    const wakeRow = {
      id: causeId,
      tenant_id: session.tenant_id,
      session_id: session.id,
      processed_at: null,
      event_type: 'session.timer_wake',
      event_payload: withPreRunClaimFence(
        withSessionWakeCause(
          {},
          {
            causeId,
            tenantId: session.tenant_id,
            sessionId: session.id,
            sourceRunId: null,
            reason: 'timer.recheck',
            availableAt: DISPATCHED_AT,
          }
        ),
        fence
      ),
      created_at: DISPATCHED_AT,
    }
    queueMocks.getJob.mockReset().mockResolvedValue(null)
    queueMocks.add
      .mockReset()
      .mockImplementation(async (_name, _data, options) => ({ id: options.jobId }))
    const { db, updates } = schedulerDatabase(
      {
        ...session,
        agent_id: session.assigned_agent_id,
        lock_status: 'yielding',
        active_run_id: null,
      },
      [wakeRow]
    )

    await expect(enqueueDueSession({ db, session, releaseSha: newRelease })).resolves.toMatchObject(
      {
        dispatched: true,
        skippedReason: null,
      }
    )
    expect(updates).toHaveLength(1)
    expect(queueMocks.add).toHaveBeenCalledOnce()
    expect(queueMocks.add.mock.calls[0]?.[1]).toMatchObject({
      scheduled_wake_claim: { causeId },
    })
  })

  it('classifies only the deterministic agent_session foreign-key setup failure, not transient errors', () => {
    expect(
      classifyDeterministicSessionSetupFailure({
        code: '23503',
        table: 'agent_session',
        constraint: 'agent_session_agent_loop_version_fkey',
      })
    ).toMatchObject({ constraint: 'agent_session_agent_loop_version_fkey' })
    expect(
      classifyDeterministicSessionSetupFailure({
        code: '40001',
        table: 'agent_session',
        constraint: 'agent_session_agent_loop_version_fkey',
      })
    ).toBeNull()
    expect(
      classifyDeterministicSessionSetupFailure({
        code: '23503',
        table: 'agent_session_run',
        constraint: 'agent_session_run_session_id_fkey',
      })
    ).toBeNull()
  })

  it('fences only an unfinished run belonging to this exact tenant and session', async () => {
    const { db, filters } = receiptDatabase({ id: '60000000-0000-4000-8000-000000000001' })
    await expect(
      hasUnfinishedActiveSessionRun(
        db as any,
        session.tenant_id,
        session.id,
        '60000000-0000-4000-8000-000000000001'
      )
    ).resolves.toBe(true)
    expect(filters).toEqual(
      expect.arrayContaining([
        ['tenant_id', '=', session.tenant_id],
        ['session_id', '=', session.id],
        ['id', '=', '60000000-0000-4000-8000-000000000001'],
        ['finished_at', 'is', null],
      ])
    )
  })

  it('allows a fresh wake if no active run exists', async () => {
    const { db } = receiptDatabase(undefined)
    await expect(
      hasUnfinishedActiveSessionRun(db as any, session.tenant_id, session.id, null)
    ).resolves.toBe(false)
    await expect(
      hasUnfinishedActiveSessionRun(db as any, session.tenant_id, session.id, 'old-run')
    ).resolves.toBe(false)
  })

  it('does not enqueue or erase the identity of an unfinished active run', async () => {
    const activeRunId = '60000000-0000-4000-8000-000000000001'
    const current = { ...session, agent_id: session.assigned_agent_id, active_run_id: activeRunId }
    const writes: unknown[] = []
    const trx: any = {
      selectFrom(table: string) {
        const query: any = new Proxy(
          {},
          {
            get: (_target, key) => {
              if (key === 'executeTakeFirst') {
                return async () => (table === 'agent_session' ? current : { id: activeRunId })
              }
              if (key === 'then') return undefined
              return () => query
            },
          }
        )
        return query
      },
      updateTable(table: string) {
        writes.push(table)
        throw new Error('active run must not be overwritten')
      },
    }
    const db: any = { transaction: () => ({ execute: (fn: (tx: unknown) => unknown) => fn(trx) }) }

    await expect(enqueueDueSession({ db, session })).resolves.toMatchObject({
      dispatched: false,
      skippedReason: 'active_run_unfinished',
    })
    expect(writes).toEqual([])
    expect(current.active_run_id).toBe(activeRunId)
  })

  it('keeps a completed queue tombstone after its exact cause was consumed', async () => {
    const causeId = '50000000-0000-4000-8000-000000000001'
    const queueJobId = buildDueSessionQueueJobId(session, causeId)
    const remove = vi.fn()
    const add = vi.fn()
    const queue = {
      getJob: vi.fn(async () => ({ id: queueJobId, getState: async () => 'completed', remove })),
      add,
    }
    const { db } = receiptDatabase(undefined)

    await expect(
      enqueueAiEmployeeRun({
        ...buildDueSessionRunRequest(session, queueJobId),
        completedWakeCause: {
          db: db as any,
          tenantId: session.tenant_id,
          sessionId: session.id,
          causeId,
        },
        queueOverride: queue as any,
      })
    ).resolves.toBe(queueJobId)
    expect(remove).not.toHaveBeenCalled()
    expect(add).not.toHaveBeenCalled()
  })

  it('recovers a completed queue job only when its exact cause remains pending', async () => {
    const causeId = '50000000-0000-4000-8000-000000000001'
    const queueJobId = buildDueSessionQueueJobId(session, causeId)
    const remove = vi.fn(async () => undefined)
    const add = vi.fn(async (..._args: AiEmployeeRunQueueAddArgs) => ({ id: queueJobId }))
    const queue = {
      getJob: vi.fn(async () => ({ id: queueJobId, getState: async () => 'completed', remove })),
      add,
    }
    const { db } = receiptDatabase({ id: causeId })

    await expect(
      enqueueAiEmployeeRun({
        ...buildDueSessionRunRequest(session, queueJobId),
        completedWakeCause: {
          db: db as any,
          tenantId: session.tenant_id,
          sessionId: session.id,
          causeId,
        },
        queueOverride: queue as any,
      })
    ).resolves.toBe(queueJobId)
    expect(remove).toHaveBeenCalledOnce()
    expect(add).toHaveBeenCalledOnce()
    expect(add.mock.calls[0]?.[2]).not.toHaveProperty('removeOnComplete')
  })
})
