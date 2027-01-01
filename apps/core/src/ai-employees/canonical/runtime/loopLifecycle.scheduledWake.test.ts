import { describe, expect, it } from 'vitest'

import type { ScheduledWakeClaim } from '../../../queues'
import { StaleScheduledWakeClaimError, type AgentLoopRunInput } from '../../types'
import {
  ensureSessionRow,
  hashText,
  shouldCreateCanonicalTimerWake,
  VERSION_ID,
} from './loopLifecycle'

const tenantId = 'tenant-1'
const sessionId = 'session-1'
const agentId = 'agent-1'
const taskId = 'task-1'
const assignedPolicyId = 'ai-policy-grace-1'
const taskslabPolicyId = 'taskslab-policy-grace-1'
const dispatchedAt = new Date('2026-09-29T09:00:00.000Z')
const dueAt = new Date('2026-09-29T08:59:00.000Z')
const previousSnapshotAt = new Date('2026-09-29T08:30:00.000Z')

const scheduledWakeClaim: ScheduledWakeClaim = {
  sessionId,
  causeId: 'cause-1',
  nextRecheckAt: dueAt.toISOString(),
  sessionVersion: 7,
  updatedAt: dispatchedAt.toISOString(),
}

const taskDueSource = {
  taskId,
  dueDateToken: '2026-09-29 08:59:00.000001+00',
  assignmentVersion: '12',
  mandateVersion: '4',
  taskUpdatedAtToken: '2026-09-29 09:00:00.000001+00',
}

describe('final review Task recheck admission', () => {
  it('retires timer rechecks for an unchanged final Task but keeps ordinary timer wakes', () => {
    expect(shouldCreateCanonicalTimerWake({ isTimer: true, finalTaskAwaitingInput: true })).toBe(
      false
    )
    expect(shouldCreateCanonicalTimerWake({ isTimer: true, finalTaskAwaitingInput: false })).toBe(
      true
    )
    expect(shouldCreateCanonicalTimerWake({ isTimer: false, finalTaskAwaitingInput: false })).toBe(
      false
    )
  })
})

function sessionRow() {
  return {
    id: sessionId,
    tenant_id: tenantId,
    session_type: 'task',
    source_entity_type: 'task',
    source_entity_id: taskId,
    agent_id: agentId,
    agent_loop_version: VERSION_ID,
    status: 'active',
    decision_state: null,
    last_task_snapshot_at: previousSnapshotAt,
    session_version: scheduledWakeClaim.sessionVersion,
    updated_at: dispatchedAt,
    next_recheck_at: dueAt,
  }
}

function database(options: {
  taskAuthority: boolean
  updateMatches: boolean
  causeEventType?: string
  causeProcessed?: boolean
}) {
  const currentSession = sessionRow()
  const updateConditions: unknown[][] = []
  const taskExistsPredicates: Array<{ table: string; conditions: unknown[][] }> = []
  const causeQueryConditions: unknown[][] = []
  let updateValues: Record<string, unknown> | null = null
  let insertCalls = 0

  const expressionBuilder = {
    selectFrom(table: string) {
      const conditions: unknown[][] = []
      const subquery = {
        table,
        conditions,
        select() {
          return this
        },
        where(...args: unknown[]) {
          conditions.push(args)
          return this
        },
      }
      return subquery
    },
    exists(subquery: { table: string; conditions: unknown[][] }) {
      const predicate = { kind: 'exists', ...subquery }
      taskExistsPredicates.push(subquery)
      return predicate
    },
  }

  const updateQuery: any = {
    set(values: Record<string, unknown>) {
      updateValues = values
      return this
    },
    where(...args: unknown[]) {
      if (typeof args[0] === 'function') {
        updateConditions.push([
          'expression',
          (args[0] as (eb: typeof expressionBuilder) => unknown)(expressionBuilder),
        ])
      } else {
        updateConditions.push(args)
      }
      return this
    },
    $if(condition: boolean, callback: (query: any) => unknown) {
      if (condition) callback(this)
      return this
    },
    returningAll() {
      return this
    },
    async executeTakeFirst() {
      if (!options.updateMatches || !options.taskAuthority) return undefined
      return { ...currentSession, ...updateValues }
    },
  }

  const db = {
    selectFrom(table: string) {
      const conditions: unknown[][] = []
      const selectQuery: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'where') {
              return (...args: unknown[]) => {
                conditions.push(args)
                return selectQuery
              }
            }
            if (key === 'executeTakeFirst')
              return async () => {
                if (table === 'agent_session_pending_event') {
                  causeQueryConditions.push(...conditions)
                  return options.causeEventType
                    ? {
                        id: scheduledWakeClaim.causeId,
                        event_type: options.causeEventType,
                        processed_at: options.causeProcessed ? dispatchedAt : null,
                      }
                    : undefined
                }
                return currentSession
              }
            if (key === 'then') return undefined
            return () => selectQuery
          },
        }
      )
      return selectQuery
    },
    updateTable() {
      return updateQuery
    },
    insertInto() {
      insertCalls += 1
      throw new Error('A scheduled wake claim must not fall through to a new session insert.')
    },
  }

  return {
    db,
    updateConditions,
    taskExistsPredicates,
    causeQueryConditions,
    get updateValues() {
      return updateValues
    },
    get insertCalls() {
      return insertCalls
    },
  }
}

function taskDueAdmissionDatabase(options: {
  taskOverrides?: Record<string, unknown>
  mandateVersion?: string | null
  causeSourceOverrides?: Record<string, unknown>
  updateMatches?: boolean
}) {
  const currentSession = sessionRow()
  const currentTask = {
    id: taskId,
    tenant_id: tenantId,
    assigned_agent_id: agentId,
    agent_loop_version: VERSION_ID,
    status: 'in_progress',
    control_state: 'active',
    deleted_at: null,
    due_date_token: taskDueSource.dueDateToken,
    assignment_version: taskDueSource.assignmentVersion,
    task_updated_at_token: taskDueSource.taskUpdatedAtToken,
    ...options.taskOverrides,
  }
  const pendingCause = {
    id: 'cause-1',
    event_type: 'session.task_due_wake',
    event_payload: {
      task_id: taskId,
      task_due_source: {
        schema: 'sara.task-due-source.v1',
        due_date_token: taskDueSource.dueDateToken,
        assignment_version: taskDueSource.assignmentVersion,
        mandate_version: taskDueSource.mandateVersion,
        task_updated_at_token: taskDueSource.taskUpdatedAtToken,
        ...options.causeSourceOverrides,
      },
    },
  }
  const lockOrder: string[] = []
  const updateHistory: Array<Record<string, unknown>> = []
  const currentMandate = { mandate_version: options.mandateVersion ?? taskDueSource.mandateVersion }
  const trx: any = {
    selectFrom(table: string) {
      let values: unknown[] = []
      const query: any = {
        select: () => query,
        selectAll: () => query,
        where: (...args: unknown[]) => {
          values.push(args)
          return query
        },
        forUpdate: () => {
          lockOrder.push(table)
          return query
        },
        forNoKeyUpdate: () => {
          lockOrder.push(table)
          return query
        },
        executeTakeFirst: async () => {
          if (table === 'task') return currentTask
          if (table === 'task_responsibility_mandate') return currentMandate
          if (table === 'agent_session') return currentSession
          if (table === 'agent_session_pending_event') return pendingCause
          return undefined
        },
      }
      return query
    },
    updateTable(table: string) {
      let values: Record<string, unknown> = {}
      const query: any = {
        set: (next: Record<string, unknown>) => {
          values = next
          return query
        },
        where: (arg: unknown) => {
          if (typeof arg === 'function') {
            const subquery = { select: () => subquery, where: () => subquery }
            ;(arg as (expressionBuilder: unknown) => unknown)({
              selectFrom: () => subquery,
              exists: (predicate: unknown) => predicate,
            })
          }
          return query
        },
        $if: (condition: boolean, callback: (target: any) => unknown) => {
          if (condition) callback(query)
          return query
        },
        returningAll: () => query,
        executeTakeFirst: async () => {
          if (table !== 'agent_session' || options.updateMatches === false) return undefined
          updateHistory.push(values)
          Object.assign(currentSession, values)
          return currentSession
        },
      }
      return query
    },
    insertInto() {
      throw new Error('A stale task-due claim must not insert a replacement session.')
    },
  }
  const db: any = {
    transaction: () => ({ execute: (run: (transaction: unknown) => unknown) => run(trx) }),
  }
  return { db, currentSession, currentTask, lockOrder, updateHistory, pendingCause }
}

function snapshotHash(updatedAt: Date, commentIds: string[]) {
  return hashText(
    JSON.stringify({
      task: taskId,
      updated_at: updatedAt.toISOString(),
      subtasks: [],
      comments: commentIds,
      results: [],
    })
  )
}

function failedTaskSession(overrides: Record<string, unknown> = {}) {
  return {
    ...sessionRow(),
    status: 'failed',
    decision_state: 'worker_failed',
    last_action_log_id: 'completed-action-1',
    session_version: 3,
    last_task_snapshot_hash: snapshotHash(previousSnapshotAt, ['old-comment']),
    last_task_snapshot_at: previousSnapshotAt,
    failure_fingerprint: 'worker-dispatch-failed',
    consecutive_failures: 2,
    last_forced_yield_reason: 'worker_failed',
    ...overrides,
  }
}

function taskCommentInput(): AgentLoopRunInput {
  return {
    ...input(),
    scheduledWakeClaim: undefined,
    reason: 'task_comment_created',
  }
}

function taskCommentContext(updatedAt = dispatchedAt, commentIds = ['old-comment', 'new-comment']) {
  return {
    ...context,
    task: { id: taskId, updated_at: updatedAt },
    comments: commentIds.map((id) => ({ id })),
  }
}

function reentryDatabase(options: {
  session: Record<string, any> | null
  taskAuthority?: boolean
  updateMatches?: boolean
}) {
  let currentSession = options.session ? { ...options.session } : null
  const selectConditions: unknown[][] = []
  const updateHistory: Array<{ conditions: unknown[][]; values: Record<string, unknown> }> = []
  const taskExistsPredicates: Array<{ table: string; conditions: unknown[][] }> = []
  const inserts: Array<Record<string, unknown>> = []

  const matches = (row: Record<string, any>, conditions: unknown[][]) =>
    conditions.every(([column, operator, value]) => {
      if (column === 'expression') return options.taskAuthority !== false
      const key = String(column).replace(/^task\./, '')
      if (operator === '=') {
        const actual = row[key]
        return actual instanceof Date && value instanceof Date
          ? actual.getTime() === value.getTime()
          : actual === value
      }
      if (operator === 'not in') return !Array.isArray(value) || !value.includes(row[key])
      if (operator === 'is') return value === null ? row[key] === null : row[key] === value
      return true
    })

  const expressionBuilder = {
    selectFrom(table: string) {
      const conditions: unknown[][] = []
      const subquery = {
        table,
        conditions,
        select() {
          return this
        },
        where(...args: unknown[]) {
          conditions.push(args)
          return this
        },
      }
      return subquery
    },
    exists(subquery: { table: string; conditions: unknown[][] }) {
      taskExistsPredicates.push(subquery)
      return { kind: 'exists', ...subquery }
    },
  }

  const selectQuery: any = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'where') {
          return (...args: unknown[]) => {
            selectConditions.push(args)
            return selectQuery
          }
        }
        if (key === 'executeTakeFirst') {
          return async () =>
            currentSession && matches(currentSession, selectConditions) ? currentSession : undefined
        }
        if (key === 'then') return undefined
        return () => selectQuery
      },
    }
  )

  const db = {
    selectFrom() {
      selectConditions.length = 0
      return selectQuery
    },
    updateTable() {
      const conditions: unknown[][] = []
      let values: Record<string, unknown> = {}
      const query: any = {
        set(nextValues: Record<string, unknown>) {
          values = nextValues
          return this
        },
        where(...args: unknown[]) {
          if (typeof args[0] === 'function') {
            const predicate = (args[0] as (eb: typeof expressionBuilder) => unknown)(
              expressionBuilder
            )
            conditions.push(['expression', predicate])
          } else {
            conditions.push(args)
          }
          return this
        },
        $if(condition: boolean, callback: (query: any) => unknown) {
          if (condition) callback(this)
          return this
        },
        returningAll() {
          return this
        },
        async executeTakeFirst() {
          updateHistory.push({ conditions: [...conditions], values: { ...values } })
          if (
            !currentSession ||
            options.updateMatches === false ||
            !matches(currentSession, conditions)
          ) {
            return undefined
          }
          currentSession = { ...currentSession, ...values }
          return currentSession
        },
      }
      return query
    },
    insertInto() {
      let values: Record<string, unknown> = {}
      const query: any = {
        values(nextValues: Record<string, unknown>) {
          values = nextValues
          return this
        },
        returningAll() {
          return this
        },
        async executeTakeFirst() {
          inserts.push(values)
          return values
        },
      }
      return query
    },
  }

  return { db, selectConditions, updateHistory, taskExistsPredicates, inserts }
}

function input(): AgentLoopRunInput {
  return {
    tenantId,
    taskId,
    sessionType: 'task',
    sourceType: 'task',
    sourceEntityType: 'task',
    sourceEntityId: taskId,
    agentId,
    versionId: VERSION_ID,
    source: 'heartbeat',
    requestedByUserId: null,
    triggerId: sessionId,
    reason: 'scheduled_recheck',
    overrideVersionId: VERSION_ID,
    scheduledWakeClaim,
  }
}

const context = {
  effectiveAiPolicy: { id: assignedPolicyId, source: 'assignment' as const },
  policy: { id: taskslabPolicyId },
  task: { id: taskId, updated_at: dispatchedAt },
  subtasks: [],
  comments: [],
  results: [],
  latestSession: null,
}

const sourceRuntime = {
  sourceType: 'task',
  sessionType: 'task',
  sourceEntityType: 'task',
  sourceEntityId: taskId,
}

describe('ensureSessionRow scheduled wake claim', () => {
  it.each([
    { state: 'pending unpinned', causeProcessed: false },
    { state: 'already processed', causeProcessed: true },
  ])(
    'rejects a legacy Task-due claim without a source pin when its cause is $state',
    async ({ causeProcessed }) => {
      const fixture = database({
        taskAuthority: true,
        updateMatches: true,
        causeEventType: 'session.task_due_wake',
        causeProcessed,
      })

      await expect(
        ensureSessionRow(
          fixture.db as never,
          input(),
          context as never,
          'legacy task-due prompt',
          null,
          sourceRuntime as never,
          {} as never,
          []
        )
      ).rejects.toBeInstanceOf(StaleScheduledWakeClaimError)

      expect(fixture.causeQueryConditions).toEqual([
        ['tenant_id', '=', tenantId],
        ['session_id', '=', sessionId],
        ['id', '=', scheduledWakeClaim.causeId],
      ])
      expect(fixture.updateValues).toBeNull()
      expect(fixture.insertCalls).toBe(0)
    }
  )

  it.each(['task.snapshot.changed', 'session.timer_wake'])(
    'keeps legacy non-Task-due claim type %s on the existing admission path',
    async (causeEventType) => {
      const fixture = database({
        taskAuthority: true,
        updateMatches: true,
        causeEventType,
      })

      await ensureSessionRow(
        fixture.db as never,
        input(),
        context as never,
        'legacy non-Task-due prompt',
        null,
        sourceRuntime as never,
        {} as never,
        []
      )

      expect(fixture.causeQueryConditions).toEqual([
        ['tenant_id', '=', tenantId],
        ['session_id', '=', sessionId],
        ['id', '=', scheduledWakeClaim.causeId],
      ])
      expect(fixture.updateValues).toMatchObject({ status: 'active', lock_status: 'processing' })
    }
  )

  it('admits only a current exact Task-due source pin under Task→Mandate→Session→Pending locks', async () => {
    const fixture = taskDueAdmissionDatabase({})
    const dueInput = {
      ...input(),
      scheduledWakeClaim: { ...scheduledWakeClaim, taskDueSource },
    }

    const result = await ensureSessionRow(
      fixture.db,
      dueInput,
      context as never,
      'scheduled task-due prompt',
      null,
      sourceRuntime as never,
      {} as never,
      []
    )

    expect(result).toMatchObject({
      session: { id: sessionId, session_version: scheduledWakeClaim.sessionVersion + 1 },
      previousSnapshotAt,
      created: false,
    })
    expect(fixture.lockOrder).toEqual([
      'task',
      'task_responsibility_mandate',
      'agent_session',
      'agent_session_pending_event',
    ])
    expect(fixture.updateHistory).toHaveLength(1)
  })

  const staleTaskDueVersions: Array<
    [string, Record<string, unknown> | undefined, string | null | undefined]
  > = [
    ['raw Task revision', { task_updated_at_token: '2026-09-29 09:00:00.000002+00' }, undefined],
    ['due timestamp', { due_date_token: '2026-09-29 08:59:00.000002+00' }, undefined],
    ['assignment revision', { assignment_version: '13' }, undefined],
    ['mandate revision', undefined, '5'],
  ]
  it.each(staleTaskDueVersions)(
    'rejects a queued task-due claim when the current %s differs before session mutation',
    async (_name, taskOverrides, mandateVersion) => {
      const fixture = taskDueAdmissionDatabase({ taskOverrides, mandateVersion })
      const dueInput = {
        ...input(),
        scheduledWakeClaim: { ...scheduledWakeClaim, taskDueSource },
      }

      await expect(
        ensureSessionRow(
          fixture.db,
          dueInput,
          context as never,
          'scheduled task-due prompt',
          null,
          sourceRuntime as never,
          {} as never,
          []
        )
      ).rejects.toBeInstanceOf(StaleScheduledWakeClaimError)

      expect(fixture.updateHistory).toEqual([])
    }
  )

  it('leaves the Taskslab FK null when only an effective ai_policy is assigned', async () => {
    const fixture = database({ taskAuthority: true, updateMatches: true })

    await ensureSessionRow(
      fixture.db as never,
      input(),
      { ...context, policy: null } as never,
      'assigned ai_policy prompt',
      null,
      sourceRuntime as never,
      {} as never,
      []
    )

    expect(fixture.updateValues).toMatchObject({ policy_id: null })
  })

  it('consumes the claimed session version with tuple, timestamp, due-time, and task-owner CAS predicates', async () => {
    const fixture = database({ taskAuthority: true, updateMatches: true })

    const result = await ensureSessionRow(
      fixture.db as never,
      input(),
      context as never,
      'scheduled prompt',
      null,
      sourceRuntime as never,
      {} as never,
      []
    )

    expect(result).toMatchObject({
      session: { id: sessionId, session_version: scheduledWakeClaim.sessionVersion + 1 },
      previousSnapshotAt,
      created: false,
    })
    expect(fixture.updateValues).toMatchObject({
      status: 'active',
      lock_status: 'processing',
      session_version: scheduledWakeClaim.sessionVersion + 1,
      policy_id: taskslabPolicyId,
    })
    expect(fixture.updateConditions).toEqual(
      expect.arrayContaining([
        ['id', '=', sessionId],
        ['tenant_id', '=', tenantId],
        ['session_version', '=', scheduledWakeClaim.sessionVersion],
        ['updated_at', '=', dispatchedAt],
        ['next_recheck_at', '=', dueAt],
        ['source_entity_type', '=', 'task'],
        ['source_entity_id', '=', taskId],
        ['agent_id', '=', agentId],
        ['agent_loop_version', '=', VERSION_ID],
      ])
    )
    expect(fixture.taskExistsPredicates).toEqual([
      expect.objectContaining({
        table: 'task',
        conditions: expect.arrayContaining([
          ['task.tenant_id', '=', tenantId],
          ['task.id', '=', taskId],
          ['task.assigned_agent_id', '=', agentId],
          ['task.agent_loop_version', '=', VERSION_ID],
          ['task.control_state', '=', 'active'],
          ['task.deleted_at', 'is', null],
        ]),
      }),
    ])
    expect(fixture.insertCalls).toBe(0)
  })

  it('treats a task-owner change as stale and never inserts a replacement session', async () => {
    const fixture = database({ taskAuthority: false, updateMatches: true })

    await expect(
      ensureSessionRow(
        fixture.db as never,
        input(),
        context as never,
        'scheduled prompt',
        null,
        sourceRuntime as never,
        {} as never,
        []
      )
    ).rejects.toBeInstanceOf(StaleScheduledWakeClaimError)

    expect(fixture.taskExistsPredicates).toHaveLength(1)
    expect(fixture.insertCalls).toBe(0)
  })

  it('treats a duplicate job that loses the claim CAS as stale without inserting', async () => {
    const fixture = database({ taskAuthority: true, updateMatches: false })

    await expect(
      ensureSessionRow(
        fixture.db as never,
        input(),
        context as never,
        'scheduled prompt',
        null,
        sourceRuntime as never,
        {} as never,
        []
      )
    ).rejects.toBeInstanceOf(StaleScheduledWakeClaimError)

    expect(fixture.updateConditions).toContainEqual([
      'session_version',
      '=',
      scheduledWakeClaim.sessionVersion,
    ])
    expect(fixture.insertCalls).toBe(0)
  })
})

describe('ensureSessionRow failed Task-session reentry', () => {
  it('reuses a failed same-task session only for a changed snapshot and invalidates stale OCC state', async () => {
    const fixture = reentryDatabase({ session: failedTaskSession() })

    const result = await ensureSessionRow(
      fixture.db as never,
      taskCommentInput(),
      taskCommentContext() as never,
      'task prompt after human comment',
      null,
      sourceRuntime as never,
      {} as never,
      []
    )

    expect(result).toMatchObject({
      session: {
        id: sessionId,
        status: 'active',
        decision_state: null,
        session_version: 4,
        policy_id: taskslabPolicyId,
        failure_fingerprint: null,
        consecutive_failures: 0,
        last_forced_yield_reason: null,
        last_action_log_id: 'completed-action-1',
      },
      previousSnapshotAt,
      created: false,
    })
    expect(fixture.updateHistory).toHaveLength(1)
    expect(fixture.updateHistory[0]?.values).toMatchObject({ policy_id: taskslabPolicyId })
    expect(fixture.updateHistory[0]?.conditions).toEqual(
      expect.arrayContaining([
        ['tenant_id', '=', tenantId],
        ['session_type', '=', 'task'],
        ['source_entity_type', '=', 'task'],
        ['source_entity_id', '=', taskId],
        ['agent_id', '=', agentId],
        ['agent_loop_version', '=', VERSION_ID],
        ['status', '=', 'failed'],
        ['session_version', '=', 3],
        ['last_task_snapshot_hash', '=', snapshotHash(previousSnapshotAt, ['old-comment'])],
      ])
    )
    const taskPredicate = fixture.taskExistsPredicates[0]
    expect(taskPredicate).toMatchObject({ table: 'task' })
    expect(taskPredicate?.conditions).toEqual(
      expect.arrayContaining([
        ['task.tenant_id', '=', tenantId],
        ['task.id', '=', taskId],
        ['task.assigned_agent_id', '=', agentId],
        ['task.agent_loop_version', '=', VERSION_ID],
        ['task.status', 'not in', ['done', 'cancelled']],
        ['task.control_state', '=', 'active'],
        ['task.deleted_at', 'is', null],
      ])
    )
    const timestampFence = taskPredicate?.conditions.find(
      (condition) =>
        condition.length === 1 &&
        typeof condition[0] === 'object' &&
        condition[0] !== null &&
        'toOperationNode' in condition[0]
    )?.[0] as
      | { toOperationNode: () => { sqlFragments: string[]; parameters: Array<{ value: unknown }> } }
      | undefined
    expect(timestampFence).toBeDefined()
    const timestampFenceNode = timestampFence!.toOperationNode()
    expect(timestampFenceNode.sqlFragments.join('')).toBe(
      "date_trunc('milliseconds', task.updated_at) = "
    )
    expect(timestampFenceNode.parameters[0]?.value).toEqual(dispatchedAt)
    expect(fixture.inserts).toHaveLength(0)
  })

  it('does not retry the identical failed snapshot or fall through to a duplicate insert', async () => {
    const sameContext = taskCommentContext(previousSnapshotAt, ['old-comment'])
    const fixture = reentryDatabase({
      session: failedTaskSession({
        last_task_snapshot_hash: snapshotHash(previousSnapshotAt, ['old-comment']),
      }),
    })

    await expect(
      ensureSessionRow(
        fixture.db as never,
        taskCommentInput(),
        sameContext as never,
        'same task prompt',
        null,
        sourceRuntime as never,
        {} as never,
        []
      )
    ).rejects.toThrow('TASK_SESSION_REENTRY_NOT_AUTHORIZED')
    expect(fixture.updateHistory).toHaveLength(0)
    expect(fixture.inserts).toHaveLength(0)
  })

  it.each([
    ['tenant', { tenant_id: 'other-tenant' }],
    ['agent', { agent_id: 'other-agent' }],
    ['source', { session_type: 'chat', source_entity_type: 'chat_thread' }],
  ])('does not reuse a failed row from a different %s tuple', async (_scope, tuple) => {
    const fixture = reentryDatabase({ session: failedTaskSession(tuple) })

    const result = await ensureSessionRow(
      fixture.db as never,
      taskCommentInput(),
      taskCommentContext() as never,
      'task prompt after human comment',
      null,
      sourceRuntime as never,
      {} as never,
      []
    )

    expect(result.created).toBe(true)
    expect(result.session.id).not.toBe(sessionId)
    expect(fixture.updateHistory).toHaveLength(0)
    expect(fixture.inserts).toHaveLength(1)
    expect(fixture.inserts[0]).toMatchObject({
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: taskId,
      agent_id: agentId,
      policy_id: taskslabPolicyId,
    })
  })

  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['escalated', { status: 'escalated' }],
    ['cancelled decision', { decision_state: 'cancelled_by_user' }],
  ])('keeps terminal %s Task sessions closed', async (_reason, terminalState) => {
    const fixture = reentryDatabase({ session: failedTaskSession(terminalState) })

    await expect(
      ensureSessionRow(
        fixture.db as never,
        taskCommentInput(),
        taskCommentContext() as never,
        'task prompt after human comment',
        null,
        sourceRuntime as never,
        {} as never,
        []
      )
    ).rejects.toThrow('TASK_SESSION_REENTRY_NOT_AUTHORIZED')
    expect(fixture.updateHistory).toHaveLength(0)
    expect(fixture.inserts).toHaveLength(0)
  })

  it('fails closed when the current Task is no longer assigned to the failed session agent', async () => {
    const fixture = reentryDatabase({ session: failedTaskSession(), taskAuthority: false })

    await expect(
      ensureSessionRow(
        fixture.db as never,
        taskCommentInput(),
        taskCommentContext() as never,
        'task prompt after human comment',
        null,
        sourceRuntime as never,
        {} as never,
        []
      )
    ).rejects.toThrow('TASK_SESSION_REUSE_UPDATE_EMPTY')
    expect(fixture.taskExistsPredicates).toHaveLength(1)
    expect(fixture.inserts).toHaveLength(0)
  })

  it('leaves terminal Chat-session recovery on its existing path', async () => {
    const chatSession = failedTaskSession({
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: 'thread-1',
      last_task_snapshot_hash: null,
      last_task_snapshot_at: null,
    })
    const fixture = reentryDatabase({ session: chatSession })
    const chatRuntime = {
      sourceType: 'chat',
      sessionType: 'chat',
      sourceEntityType: 'chat_thread',
      sourceEntityId: 'thread-1',
    }

    const result = await ensureSessionRow(
      fixture.db as never,
      { ...taskCommentInput(), sourceType: 'chat', sessionType: 'chat' },
      taskCommentContext() as never,
      'chat prompt',
      null,
      chatRuntime as never,
      {} as never,
      []
    )

    expect(result).toMatchObject({ session: { id: sessionId, status: 'active' }, created: false })
    expect(fixture.updateHistory).toHaveLength(2)
    expect(fixture.updateHistory[0]?.values).toMatchObject({
      status: 'active',
      decision_state: null,
      lock_status: 'idle',
      last_action_log_id: null,
    })
    expect(fixture.updateHistory[1]?.values).toMatchObject({
      status: 'active',
      lock_status: 'processing',
    })
    expect(fixture.inserts).toHaveLength(0)
  })
})
