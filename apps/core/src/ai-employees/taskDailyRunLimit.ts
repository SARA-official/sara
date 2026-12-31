import { agentSessionScope, measureTaskDailySessionRuns } from '../db/repositories/agentSession'
import crypto from 'crypto'
import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../config/database'
import { NotificationService } from '../services/NotificationService'
import { publishTaskRealtimeEvent } from '../services/TaskRealtimeService'

type Db = Kysely<Database> | Transaction<Database>

export interface TaskDailyRunLimitState {
  taskId: string
  title: string
  creatorProfileId: string | null
  assigneeProfileId: string | null
  assignedAgentId: string | null
  limit: number
  startedRuns: number
  localDayStartedAt: Date
  localDayEndsAt: Date
}

export class TaskDailyRunLimitReachedError extends Error {
  constructor(
    readonly tenantId: string,
    readonly taskId: string,
    readonly agentId: string,
    readonly limit: number
  ) {
    super(`TASK_DAILY_RUN_LIMIT_REACHED: task daily run limit ${limit} reached`)
    this.name = 'TaskDailyRunLimitReachedError'
  }
}

export async function loadTaskDailyRunLimitState(input: {
  db: Db
  tenantId: string
  taskId: string
  forUpdate?: boolean
}): Promise<TaskDailyRunLimitState | null> {
  let taskQuery = input.db
    .selectFrom('task')
    .select([
      'id',
      'title',
      'created_by_user_profile_id',
      'assignee_user_profile_id',
      'assigned_agent_id',
      'runs_per_day_limit',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.taskId)
    .where('deleted_at', 'is', null)
  if (input.forUpdate) taskQuery = taskQuery.forUpdate()
  const task = await taskQuery.executeTakeFirst()
  if (!task) return null

  const measured = await measureTaskDailySessionRuns(agentSessionScope(input.tenantId, input.db), input.taskId, DEFAULT_TIME_ZONE)
  const row = measured.rows[0]
  if (!row) return null

  return {
    taskId: task.id,
    title: task.title,
    creatorProfileId: task.created_by_user_profile_id,
    assigneeProfileId: task.assignee_user_profile_id,
    assignedAgentId: task.assigned_agent_id,
    limit: Number(task.runs_per_day_limit),
    startedRuns: Number(row.started_runs),
    localDayStartedAt: row.local_day_started_at,
    localDayEndsAt: row.local_day_ends_at,
  }
}

async function persistNeedsYouComment(input: {
  db: Transaction<Database>
  tenantId: string
  taskId: string
  agentId: string
  body: string
  dedupeSince: Date
  requireDailyLimitReached?: boolean
}): Promise<{ commentId: string | null; task: TaskDailyRunLimitState | null }> {
  const task = await loadTaskDailyRunLimitState({
    db: input.db,
    tenantId: input.tenantId,
    taskId: input.taskId,
    forUpdate: true,
  })
  if (!task) return { commentId: null, task: null }
  if (input.requireDailyLimitReached && task.startedRuns < task.limit) {
    return { commentId: null, task: null }
  }

  const existing = await input.db
    .selectFrom('task_comment')
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('task_id', '=', input.taskId)
    .where('author_agent_id', '=', input.agentId)
    .where('body', '=', input.body)
    .where('created_at', '>=', input.dedupeSince)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (existing) return { commentId: null, task }

  const now = new Date()
  const commentId = crypto.randomUUID()
  await input.db
    .insertInto('task_comment')
    .values({
      id: commentId,
      task_id: input.taskId,
      tenant_id: input.tenantId,
      parent_comment_id: null,
      body: input.body,
      author_user_profile_id: null,
      author_agent_id: input.agentId,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
    .execute()
  const recipientProfileId = task.creatorProfileId ?? task.assigneeProfileId
  if (recipientProfileId) {
    await input.db
      .insertInto('task_comment_mention')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        task_comment_id: commentId,
        mentioned_user_profile_id: recipientProfileId,
        mentioned_agent_id: null,
        created_at: now,
      })
      .execute()
  }
  return { commentId, task }
}

async function publishNeedsYou(input: {
  db: Kysely<Database>
  tenantId: string
  taskId: string
  agentId: string
  body: string
  dedupeKey: string
  dedupeSince: Date
  requireDailyLimitReached?: boolean
}): Promise<void> {
  const persisted = await input.db.transaction().execute((trx) =>
    persistNeedsYouComment({ ...input, db: trx })
  )
  if (!persisted.task) return
  await new NotificationService(input.db).notifyTaskNeedsYou({
    tenantId: input.tenantId,
    task: {
      id: persisted.task.taskId,
      title: persisted.task.title,
      created_by_user_profile_id: persisted.task.creatorProfileId,
      assignee_user_profile_id: persisted.task.assigneeProfileId,
    },
    body: input.body,
    dedupeKey: input.dedupeKey,
  })
  if (persisted.commentId) {
    publishTaskRealtimeEvent({
      tenantId: input.tenantId,
      taskId: input.taskId,
      kind: 'task.comment.created',
      source: 'ai_employee.task_needs_you',
      payload: { comment_id: persisted.commentId },
    })
  }
}

export async function reportTaskDailyRunLimitReached(input: {
  db: Kysely<Database>
  tenantId: string
  taskId: string
  agentId: string
}): Promise<boolean> {
  const state = await loadTaskDailyRunLimitState(input)
  if (!state || state.startedRuns < state.limit) return false
  const body = `Tageslimit ${state.limit} erreicht`
  await publishNeedsYou({
    ...input,
    body,
    dedupeSince: state.localDayStartedAt,
    requireDailyLimitReached: true,
    dedupeKey: `task.needs_you:daily_run_limit:${input.taskId}:${state.localDayStartedAt.toISOString()}`,
  })
  return true
}

export async function reportTaskBudgetExhausted(input: {
  db: Kysely<Database>
  tenantId: string
  taskId: string
  agentId: string
  runId: string
  runStartedAt: Date
}): Promise<void> {
  const body = 'KI-Budget erreicht. Diese Aufgabe benötigt deine Aufmerksamkeit.'
  await publishNeedsYou({
    ...input,
    body,
    dedupeSince: input.runStartedAt,
    dedupeKey: `task.needs_you:ai_budget_exhausted:${input.taskId}:${input.runId}`,
  })
}
