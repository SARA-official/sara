import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { sql } from 'kysely'

/**
 * An escalated session must not be re-published on every heartbeat, and must still react to what
 * is meant to wake it. The real runtime-reentry lane runs against a real Schema V1 database; only
 * queue publication is a fake.
 */
const published = vi.hoisted(() => [] as Array<Record<string, any>>)
vi.mock('../queues', async importOriginal => ({
  ...(await importOriginal<typeof import('../queues')>()),
  resolveAiEmployeeRunQueueForJob: async () => ({
    getJob: async () => undefined,
    add: async (_name: string, payload: Record<string, any>, options: { jobId: string }) => {
      published.push(payload)
      return { id: options.jobId }
    },
  }),
}))

import { getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { agentSessionService } from '../services/AgentSessionService'
import { enqueueDueSession, ensureTaskDueDateWake, processAiEmployeeRuntimeReentry } from './agentTrigger'
import { retainPendingSessionWakeCauseInStatePatch, withSessionWakeCause } from './canonical/runtime/SessionWakeInbox'
import { ensureSessionRow } from './canonical/runtime/loopLifecycle'

const db = getDatabase()
const tenantId = randomUUID()
const agentId = randomUUID()
const userId = randomUUID()
const profileId = userId
let hatId: string
const scoped = <T>(body: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false }, body)
const day = 86_400_000

beforeAll(async () => {
  await db.insertInto('tenant').values({ id: tenantId, name: `escalated-${tenantId}`, created_at: new Date() }).execute()
  await sql`INSERT INTO auth.users (id) VALUES (${userId})`.execute(db)
  await scoped(async () => {
    await db.insertInto('user_profiles').values({ id: profileId, user_id: userId, tenant_id: tenantId,
      email: `${userId}@example.test` } as any).execute()
    hatId = (await db.insertInto('hats').values({ tenant_id: tenantId, name: 'hat' } as any)
      .returning('id').executeTakeFirstOrThrow()).id
    await db.insertInto('agent').values({ id: agentId, tenant_id: tenantId, name: 'escalation-agent',
      display_name: 'Escalation Agent', agent_key: `escalation-${agentId.slice(0, 8)}`, role: 'project',
      capabilities: {}, active_projects: [], status: 'active', created_by: 'system',
      created_at: new Date(), updated_at: new Date() } as any).execute()
  })
})
afterAll(async () => { await db.destroy() })

async function task(dueAt: Date) {
  const id = randomUUID()
  await db.insertInto('task').values({ id, tenant_id: tenantId, hat_id: hatId, title: 'overdue',
    status: 'in_progress', control_state: 'active', assigned_agent_id: agentId, agent_loop_version: 'canonical',
    due_date: dueAt } as any).execute()
  return db.selectFrom('task').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

async function session(sourceType: 'task' | 'chat_thread', sourceId: string, status: string) {
  const id = randomUUID()
  await db.insertInto('agent_session').values({ id, tenant_id: tenantId,
    session_type: sourceType === 'task' ? 'task' : 'chat', source_entity_type: sourceType, source_entity_id: sourceId,
    agent_id: agentId, agent_loop_version: 'canonical', status, decision_state: 'escalated' } as any).execute()
  return id
}

const row = (id: string) => db.selectFrom('agent_session').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
const causes = (id: string) => db.selectFrom('agent_session_pending_event').selectAll()
  .where('session_id', '=', id).where('event_type', '=', 'session.task_due_wake').execute()
async function versions(id: string) {
  return (await sql<any>`SELECT 'session' AS t, id, xmin::text AS v FROM agent_session WHERE id = ${id}
    UNION ALL SELECT 'event', id, xmin::text FROM agent_session_pending_event WHERE session_id = ${id}
    ORDER BY 1, 2`.execute(db)).rows
}
async function heartbeat(sessionId: string) {
  const before = published.length
  const result = await processAiEmployeeRuntimeReentry({ tenantId })
  return { result, jobs: published.slice(before).filter(job => job.trigger_id === sessionId) }
}
/** What the worker does first with a published wake: take over the session row. */
async function startRun(job: Record<string, any>) {
  const current = await db.selectFrom('task').selectAll().where('id', '=', job.task_id).executeTakeFirstOrThrow()
  return ensureSessionRow(db, { tenantId, taskId: job.task_id, agentId, scheduledWakeClaim: job.scheduled_wake_claim } as any,
    { task: { id: current.id, updated_at: current.updated_at }, policy: null, subtasks: [], comments: [], results: [] } as any,
    'prompt', null,
    { sourceType: 'task', sessionType: 'task', sourceEntityType: 'task', sourceEntityId: job.task_id } as any,
    { getToolDefinitions: () => [] } as any)
}

/** The state found on Demo: a due wake stored for a session that had already escalated. */
async function stuckSession() {
  const overdue = await task(new Date(Date.now() - 30 * day))
  const id = await session('task', overdue.id, 'yielding')
  const scheduled = await ensureTaskDueDateWake({ db, task: overdue as any, cutoff: { configured: false } as any })
  expect(scheduled.outcome).not.toBe('skipped')
  await db.updateTable('agent_session').set({ status: 'escalated' }).where('id', '=', id).execute()
  expect((await causes(id)).filter(cause => !cause.processed_at)).toHaveLength(1)
  return { id, task: overdue }
}

describe('escalated sessions', () => {
  it('are not published again and again; the stored due wake is closed once', () => scoped(async () => {
    const stuck = await stuckSession()
    const first = await heartbeat(stuck.id)
    // Before the fix every beat published a wake that the worker then refused (stale claim).
    for (const job of first.jobs) await startRun(job).catch(error => console.log('worker refused:', error.name))
    const second = await heartbeat(stuck.id)
    expect([first.jobs.length, second.jobs.length]).toEqual([0, 0])
    expect((await causes(stuck.id)).map(cause => [Boolean(cause.processed_at), cause.disposition]))
      .toEqual([[true, 'session_ended']])
    expect((await row(stuck.id)).next_recheck_at).toBeNull()
    const before = await versions(stuck.id)
    expect((await heartbeat(stuck.id)).jobs).toHaveLength(0)
    expect(await versions(stuck.id)).toEqual(before)
  }))

  it('get no new due wake while escalated', () => scoped(async () => {
    const overdue = await task(new Date(Date.now() - 30 * day))
    const id = await session('task', overdue.id, 'escalated')
    const scheduled = await ensureTaskDueDateWake({ db, task: overdue as any, cutoff: { configured: false } as any })
    expect(scheduled.outcome).toBe('skipped')
    expect(await causes(id)).toHaveLength(0)
    expect((await row(id)).next_recheck_at).toBeNull()
  }))

  it('wake and run when the user answers the question', () => scoped(async () => {
    const open = await task(new Date(Date.now() + 30 * day))
    const id = await session('task', open.id, 'escalated')
    const questionId = randomUUID()
    await db.insertInto('agent_session_ask').values({ id: randomUUID(), tenant_id: tenantId, session_id: id,
      tool_call_id: 'call-1', resume_token: randomUUID(), surface_type: 'task_comment', status: 'open',
      surface_ref: { comment_id: questionId }, resume_payload: {} } as any).execute()
    const commentId = randomUUID()
    await db.insertInto('task_comment').values({ id: commentId, tenant_id: tenantId, task_id: open.id, body: 'yes',
      author_user_profile_id: profileId } as any).execute()
    expect(await agentSessionService.resolveAsksFromTaskComment({ tenantId, taskId: open.id, commentId,
      parentCommentId: questionId, body: 'yes', userId })).toEqual([id])
    const woken = await heartbeat(id)
    expect(woken.jobs).toHaveLength(1)
    expect((await startRun(woken.jobs[0]!)).session).toMatchObject({ id, status: 'active', lock_status: 'processing' })
  }))

  it('wake and run when new input is retained for them', () => scoped(async () => {
    const open = await task(new Date(Date.now() + 30 * day))
    const id = await session('task', open.id, 'escalated')
    // The rule every writer of new session input applies (delegation, chore, work gate, chat).
    const now = new Date()
    await db.updateTable('agent_session').set(retainPendingSessionWakeCauseInStatePatch({ updated_at: now },
      { targetStatus: 'escalated', currentNextRecheckAt: null, requestedNextRecheckAt: null, pendingWakeAt: now }) as any)
      .where('id', '=', id).execute()
    const woken = await heartbeat(id)
    expect(woken.jobs).toHaveLength(1)
    expect((await startRun(woken.jobs[0]!)).session).toMatchObject({ id, status: 'active' })
  }))

  it('keep a due chat session in the scan, because the runtime resumes an escalated chat', () => scoped(async () => {
    const threadId = randomUUID()
    await db.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId, owner_user_id: userId } as any).execute()
    const id = await session('chat_thread', threadId, 'escalated')
    await db.updateTable('agent_session').set({ next_recheck_at: new Date(Date.now() - 1000) }).where('id', '=', id).execute()
    const { result } = await heartbeat(id)
    expect(result.results.find(entry => entry.triggerId === id)).toBeDefined()
  }))

  it('continue a routine only for the answer to its own question', () => scoped(async () => {
    const waiting = async (payload: Record<string, unknown>, eventType: string) => {
      const id = randomUUID(), causeId = randomUUID(), availableAt = new Date(Date.now() - 1000)
      await db.insertInto('agent_session').values({ id, tenant_id: tenantId, session_type: 'routine',
        source_entity_type: 'automation_run', source_entity_id: randomUUID(), agent_id: agentId, agent_loop_version: 'canonical',
        status: 'yielding', decision_state: 'awaiting_human', next_recheck_at: availableAt } as any).execute()
      await db.insertInto('agent_session_pending_event').values({ id: causeId, tenant_id: tenantId, session_id: id,
        event_type: eventType, dedupe_key: causeId, disposition: 'wake', created_at: availableAt,
        event_payload: withSessionWakeCause(payload, { causeId, tenantId, sessionId: id, sourceRunId: null,
          reason: eventType, availableAt }) } as any).execute()
      const { result } = await heartbeat(id)
      return result.results.find(entry => entry.triggerId === id)
    }
    expect((await waiting({ sara_decision_notification_id: randomUUID() }, 'wait.resolved'))?.skippedReason).not.toBe('session_source_changed')
    expect((await waiting({}, 'wait.resolved'))?.skippedReason).toBe('session_source_changed')
  }))
})

describe('temporarily blocked task wakes', () => {
  it.each(['AI lock', 'not released', 'waiting for object', 'waiting board', 'predecessor', 'not reviewed', 'missing check'])(
    'keeps the original timer and publishes it after clearing %s', reason => scoped(async () => {
      const project = randomUUID(), topic = randomUUID(), board = randomUUID(), waiting = randomUUID()
      const taskId = randomUUID(), causeId = randomUUID(), at = new Date(Date.now() - 1000)
      const name = 'Wake ' + project
      await sql`INSERT INTO initiative(id,tenant_id,hat_id,name,type,order_rules,order_prefix,owner_user_profile_id)
        VALUES (${project},${tenantId},${hatId},${name},'ongoing',true,${'W' + project.slice(0,8).toUpperCase()},${profileId})`.execute(db)
      await sql`INSERT INTO work_topic(id,tenant_id,name) VALUES (${topic},${tenantId},${name})`.execute(db)
      const release = () => sql`UPDATE work_topic SET released_at=now(), released_by_user_profile_id=${profileId}
        WHERE id=${topic}`.execute(db)
      if (reason !== 'not released') await release()
      await sql`INSERT INTO task_board(id,tenant_id,name,owner_type,initiative_id)
        VALUES (${board},${tenantId},${name},'initiative',${project})`.execute(db)
      if (reason === 'waiting board') await sql`INSERT INTO task_board_status(id,tenant_id,board_id,label,status_group,legacy_status,sort_order)
        VALUES (${waiting},${tenantId},${board},'Waiting','waiting','in_progress',0)`.execute(db)
      await sql`INSERT INTO task(id,tenant_id,hat_id,initiative_id,board_id,work_topic_id,title,status,assigned_agent_id,
        status_id,waiting_for_object_id,origin_kind,review_state,agent_loop_version)
        VALUES (${taskId},${tenantId},${hatId},${project},${board},${topic},'Timer',${reason === 'waiting board' ? 'in_progress' : 'todo'},${agentId},
          ${reason === 'waiting board' ? waiting : null},${reason === 'waiting for object' ? randomUUID() : null},
          'other',${reason === 'not reviewed' ? 'not_reviewed' : 'reviewed'},'canonical')`.execute(db)
      const addCheck = () => sql`INSERT INTO task_acceptance_criterion(tenant_id,task_id,text,sort_order)
        VALUES (${tenantId},${taskId},'Check',0)`.execute(db)
      if (reason !== 'missing check') await addCheck()
      if (reason === 'AI lock') await sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
        VALUES (${tenantId},'task',${taskId},'test',true)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`.execute(db)
      if (reason === 'predecessor') {
        const predecessor = await task(new Date(Date.now() + day))
        await sql`INSERT INTO task_link(tenant_id,task_id,kind,other_task_id)
          VALUES (${tenantId},${taskId},'after',${predecessor.id})`.execute(db)
      }
      const id = await session('task', taskId, 'yielding')
      await db.updateTable('agent_session').set({ next_recheck_at: at }).where('id', '=', id).execute()
      await db.insertInto('agent_session_pending_event').values({ id: causeId, tenant_id: tenantId, session_id: id,
        event_type: 'session.timer_wake', dedupe_key: causeId, merge_key: 'session.timer_wake', created_at: at, processed_at: null,
        event_payload: withSessionWakeCause({}, { causeId, tenantId, sessionId: id, sourceRunId: null,
          reason: 'timer.recheck', availableAt: at }) } as any).execute()
      const enqueue = async () => enqueueDueSession({ db, releaseSha: 'a'.repeat(40),
        session: { ...await row(id), assigned_agent_id: agentId } as any })
      const before = await versions(id)
      const count = published.length
      expect(await enqueue()).toMatchObject({ dispatched: false, skippedReason: 'order_not_startable' })
      expect(published).toHaveLength(count)
      expect(await versions(id)).toEqual(before)
      switch (reason) {
        case 'AI lock': await sql`UPDATE object_ref SET no_ai_usage=false WHERE object_id=${taskId} AND tenant_id=${tenantId}`.execute(db); break
        case 'not released': await release(); break
        case 'waiting for object': await sql`UPDATE task SET waiting_for_object_id=NULL WHERE id=${taskId}`.execute(db); break
        case 'waiting board': await sql`UPDATE task SET status_id=NULL WHERE id=${taskId}`.execute(db); break
        case 'predecessor': await sql`DELETE FROM task_link WHERE task_id=${taskId}`.execute(db); break
        case 'not reviewed': await sql`UPDATE task SET review_state='reviewed' WHERE id=${taskId}`.execute(db); break
        case 'missing check': await addCheck(); break
      }
      expect((await enqueue()).dispatched).toBe(true)
      expect(published.slice(count)).toMatchObject([{ scheduled_wake_claim: { causeId, sessionId: id } }])
    })
  )
})
