import { describe, expect, it, vi } from 'vitest'
import { dispatchCommittedHumanTask, resolveHeartbeatTriggerActor } from './agentTrigger'
import * as sessions from '../db/repositories/agentSession'
import * as authors from './canonical/sources/taskHumanAuthors'
import * as statusMoves from './canonical/sources/taskStatusMoveAttribution'
import * as dailyLimit from './taskDailyRunLimit'
import * as registry from './registry'
import * as queues from '../queues'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const TASK_ID = '20000000-0000-4000-8000-000000000001'
const OWNER_AUTH_ID = '30000000-0000-4000-8000-000000000001'
const MEMBER_AUTH_ID = '31000000-0000-4000-8000-000000000001'
const LAST_RUN = new Date('2026-09-25T10:00:00Z')

interface Fixture {
  lastRunStartedAt?: Date | null
  /** Human comments on the task, each with its author's auth id (null: author not resolvable). */
  comments?: Array<{ at: Date; authorUserId: string | null }>
  /** User actors in the audit trail of the task and its subtasks. */
  changes?: Array<{ at: Date; actorId: string }>
  creatorUserId?: string | null
}

/** Read-only double: the task's last run, its human comments and audit actors after a cutoff. */
function database(fixture: Fixture): any {
  return {
    selectFrom(table: string) {
      let after: Date | null = null
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'where')
              return (column: unknown, op: unknown, value: unknown) => {
                if (
                  (column === 'comment.created_at' || column === 'activity.created_at') &&
                  op === '>'
                )
                  after = value as Date
                return query
              }
            if (key === 'executeTakeFirst')
              return async () => {
                if (table === 'agent_session_run as run' && fixture.lastRunStartedAt)
                  return { started_at: fixture.lastRunStartedAt }
                if (table === 'task as task' && fixture.creatorUserId !== undefined)
                  return {
                    created_by_user_profile_id: 'creator-profile',
                    creator_user_id: fixture.creatorUserId,
                    created_at: new Date('2026-01-01T00:00:00Z'),
                  }
                return undefined
              }
            if (key === 'execute')
              return async () => {
                const since = (at: Date) => !after || at > after
                if (table === 'task_comment as comment')
                  return (fixture.comments ?? [])
                    .filter((comment) => since(comment.at))
                    .map((comment) => ({
                      author_user_id: comment.authorUserId,
                      created_at: comment.at,
                    }))
                if (table === 'audit_revisions as revision') {
                  const latest = new Map<string, Date>()
                  for (const change of fixture.changes ?? []) {
                    if (!since(change.at)) continue
                    const seen = latest.get(change.actorId)
                    if (!seen || change.at > seen) latest.set(change.actorId, change.at)
                  }
                  return [...latest].map(([actor_id, created_at]) => ({ actor_id, created_at }))
                }
                return []
              }
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
  }
}

const task = { id: TASK_ID, tenant_id: TENANT_ID }
const after = (minutes: number) => new Date(LAST_RUN.getTime() + minutes * 60_000)

describe('heartbeat trigger actor', () => {
  it('is the member whose comment woke the task (Y comments on X task)', async () => {
    const db = database({
      lastRunStartedAt: LAST_RUN,
      comments: [{ at: after(1), authorUserId: MEMBER_AUTH_ID }],
    })
    expect(await resolveHeartbeatTriggerActor(db, task)).toBe(MEMBER_AUTH_ID)
  })

  it('is the owner when only the owner commented and edited (X comments)', async () => {
    const db = database({
      lastRunStartedAt: LAST_RUN,
      comments: [{ at: after(1), authorUserId: OWNER_AUTH_ID }],
      changes: [{ at: after(2), actorId: OWNER_AUTH_ID }],
    })
    expect(await resolveHeartbeatTriggerActor(db, task)).toBe(OWNER_AUTH_ID)
  })

  it('is nobody when two different humans touched the task since the last run', async () => {
    const db = database({
      lastRunStartedAt: LAST_RUN,
      comments: [{ at: after(1), authorUserId: MEMBER_AUTH_ID }],
      changes: [{ at: after(2), actorId: OWNER_AUTH_ID }],
    })
    expect(await resolveHeartbeatTriggerActor(db, task)).toBeNull()
  })

  it('sees every audit actor since the last run, not only the latest change', async () => {
    const db = database({
      lastRunStartedAt: LAST_RUN,
      changes: [
        { at: after(1), actorId: MEMBER_AUTH_ID },
        { at: after(5), actorId: OWNER_AUTH_ID },
      ],
    })
    expect(await resolveHeartbeatTriggerActor(db, task)).toBeNull()
  })

  it('ignores comments and changes from before the last run began', async () => {
    const db = database({
      lastRunStartedAt: LAST_RUN,
      comments: [
        { at: after(-5), authorUserId: MEMBER_AUTH_ID },
        { at: after(1), authorUserId: OWNER_AUTH_ID },
      ],
      changes: [{ at: after(-3), actorId: MEMBER_AUTH_ID }],
    })
    expect(await resolveHeartbeatTriggerActor(db, task)).toBe(OWNER_AUTH_ID)
  })

  it('is nobody without human activity (agent or system changes are not in the trail)', async () => {
    expect(
      await resolveHeartbeatTriggerActor(database({ lastRunStartedAt: LAST_RUN }), task)
    ).toBeNull()
  })

  it('fails closed when a comment author cannot be resolved to an auth id', async () => {
    const db = database({
      lastRunStartedAt: LAST_RUN,
      comments: [
        { at: after(1), authorUserId: OWNER_AUTH_ID },
        { at: after(2), authorUserId: null },
      ],
    })
    expect(await resolveHeartbeatTriggerActor(db, task)).toBeNull()
  })

  it('counts the whole lifetime, creator included, on a task that never ran', async () => {
    const owner = database({
      lastRunStartedAt: null,
      creatorUserId: OWNER_AUTH_ID,
      comments: [{ at: after(-60), authorUserId: OWNER_AUTH_ID }],
    })
    expect(await resolveHeartbeatTriggerActor(owner, task)).toBe(OWNER_AUTH_ID)

    const createdByMember = database({
      lastRunStartedAt: null,
      creatorUserId: MEMBER_AUTH_ID,
      comments: [{ at: after(-60), authorUserId: OWNER_AUTH_ID }],
    })
    expect(await resolveHeartbeatTriggerActor(createdByMember, task)).toBeNull()
  })
})


describe('committed human task dispatch', () => {
  it.each([
    ['sole creator', OWNER_AUTH_ID, [OWNER_AUTH_ID], true],
    ['creator without user', null, [], false],
    ['two human authors', OWNER_AUTH_ID, [OWNER_AUTH_ID, MEMBER_AUTH_ID], false],
  ])('%s', async (_label, creator, humanIds, dispatched) => {
    const now = new Date()
    const candidate = { ...task, assigned_agent_id: 'agent', agent_loop_version: 'canonical',
      updated_at: now, latest_human_activity_at: now, status: 'in_progress',
      deleted_at: null, work_capture_handover: null, creator_user_id: creator }
    let trigger: any = null
    const queueAdd = vi.fn().mockResolvedValue({ id: 'job' })
    const db: any = {
      isTransaction: true,
      selectFrom(table: string) {
        const query: any = new Proxy({}, { get: (_target, key) => {
          if (key === 'executeTakeFirst') return async () =>
            table === 'task as task' ? candidate : table === 'ai_employee_task_trigger' ? trigger : undefined
          if (key === 'execute') return async () => []
          if (key === 'then') return undefined
          return () => query
        } })
        return query
      },
      insertInto() { return mutation() },
      updateTable() { return mutation() },
    }
    function mutation(): any {
      let values: any = {}
      const query: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'values' || key === 'set') return (v: any) => { values = v; return query }
        if (key === 'executeTakeFirst') return async () => (trigger = { ...trigger, ...values })
        if (key === 'execute') return async () => { trigger = { ...trigger, ...values } }
        if (key === 'then') return undefined
        return () => query
      } })
      return query
    }
    const spies = [
      vi.spyOn(registry, 'listRunnableAgentLoopVersions').mockReturnValue([{ id: 'canonical' }] as any),
      vi.spyOn(registry, 'resolveRunnableAgentLoopVersionId').mockReturnValue('canonical' as any),
      vi.spyOn(sessions, 'listTriggerCandidateTasksPage').mockResolvedValue({ rows: [candidate], next: null } as any),
      vi.spyOn(sessions, 'getLatestTaskAgentRunForTrigger').mockResolvedValue(undefined as any),
      vi.spyOn(sessions, 'getOpenTaskSessionWaitForTrigger').mockResolvedValue(undefined as any),
      vi.spyOn(sessions, 'getTaskSessionSnapshotForTrigger').mockResolvedValue(undefined as any),
      vi.spyOn(authors, 'loadTaskHumanAuthors').mockResolvedValue(humanIds.map(userId => ({ userId, at: now, kind: 'creator' as const }))),
      vi.spyOn(statusMoves, 'loadLatestSuccessfulTaskStatusMoveAt').mockResolvedValue(null),
      vi.spyOn(dailyLimit, 'reportTaskDailyRunLimitReached').mockResolvedValue(false),
      vi.spyOn(queues, 'resolveAiEmployeeRunQueueForJob').mockResolvedValue({ getJob: vi.fn(), add: queueAdd } as any),
    ]
    try {
      const result = await dispatchCommittedHumanTask({ tenantId: TENANT_ID, taskId: TASK_ID }, db)
      expect(result?.dispatched ?? false).toBe(dispatched)
      if (dispatched) expect(queueAdd).toHaveBeenCalledWith('process-run', expect.objectContaining({
        trigger_actor_user_id: OWNER_AUTH_ID, source: 'heartbeat', reason: 'heartbeat_stable_snapshot',
      }), expect.anything())
      else expect(queueAdd).not.toHaveBeenCalled()
    } finally { spies.forEach(spy => spy.mockRestore()) }
  })
})
