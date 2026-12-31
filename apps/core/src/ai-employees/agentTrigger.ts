import { listTenantsWithWork } from '../db/repositories/tenantWork'
import { ProactiveService } from '../services/ProactiveService'
import { readProactiveBinding } from '../services/ProactivePolicy'
import { archiveProactiveWakeDetails } from '../services/ProactiveWakeDetailArchive'
import { ChatTurnLifecycleService } from '../services/chat/ChatTurnLifecycleService'
import { recoverChatRuntimeBookkeeping } from './canonical/runtime/emitRuntimeEvent'
import crypto from 'crypto'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../config/database'
import type { TenantScope } from '../db/base'
import { getDatabase } from '../config/database'
import {
  listProactiveAgentSessionBindingsPage,
  listTriggerCandidateTasksPage,
  listTaskSessionRetirementCandidatesPage,
  listDueAgentSessionsPage,
  getTriggerSubprocessParentRun,
  getDurableTaskWakeReceiptForTrigger,
  latestHumanTaskActivityExpression,
  getOpenTaskSessionWaitForTrigger,
  getTaskSessionSnapshotForTrigger,
  lockTaskSessionForDueTrigger,
  getPostDueTaskRunForTrigger,
  updateAgentSessionTriggerSchedule,
  getAgentSession,
  parkUnauthenticatedChatTimerForTrigger,
  claimDueAgentSessionForTrigger,
  lockAgentSessionForTrigger,
  blockAgentSessionAfterTriggerFailure,
  getLatestTaskAgentRunForTrigger,
  getActiveUnfinishedSessionRunForTrigger,
  isEndedForScheduledWake,
} from '../db/repositories/agentSession'
import { env } from '../config/env'
import { OperationError } from '../utils/errors'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  getAiEmployeeRunQueue,
  resolveAiEmployeeRunQueueForJob,
  type AiEmployeeRunJobData,
  type ScheduledWakeClaim,
} from '../queues'
import {
  processDueAgentSessionWaits,
  type RuntimeWaitSweepResult,
} from './canonical/runtime/WaitRequestRuntime'
import { listRunnableAgentLoopVersions, resolveRunnableAgentLoopVersionId } from './registry'
import {
  recoverInterruptedAgentRunSteps,
  type StepRecoverySweepResult,
} from './canonical/runtime/stepRecovery'
import { createRuntimeEventDualWriteFanout } from './canonical/runtime/runtimeEventDualWrite'
import { createRuntimeEventFanoutErrorReporter } from './canonical/runtime/emitRuntimeEvent'
import {
  resolveAgentRuntimeSchemaReadiness,
  type AgentRuntimeSchemaReadiness,
} from './canonical/runtime/schemaReadiness'
import {
  processDueSubprocessResultDeliveries,
  type SubprocessResultDeliverySweepResult,
} from './canonical/subprocess/resultDelivery'
import { ChatTimerRequesterUnavailableError, type AgentLoopRunResult, type RunnableAgentLoopVersionId } from './types'
import { resolveCanonicalAiEmployeeSourceTuple } from './sourceAdapter'
import { loadTaskHumanAuthors } from './canonical/sources/taskHumanAuthors'
import { loadLatestSuccessfulTaskStatusMoveAt } from './canonical/sources/taskStatusMoveAttribution'
import {
  advancePreRunClaimFence,
  loadOldestDueSessionWakeCause,
  loadOldestPendingSessionWakeCause,
  preRunClaimFenceFromPayload,
  sessionWakeCausesFromRows,
  SESSION_WAKE_CAUSE_PAYLOAD_KEY,
  taskDueWakeBusinessSourceMatches,
  taskDueWakeSourceFromPayload,
  taskDueWakeSourceMatches,
  withSessionWakeCause,
  withTaskDueWakeSourceObservation,
  withPreRunClaimFence,
  type TaskDueWakeSourceVersion,
  type SessionWakePreRunClaimFence,
} from './canonical/runtime/SessionWakeInbox'
import {
  buildTaskSnapshotHash,
  closeScheduledWakeOfEndedSession,
  hasFinalTaskResultWithoutNewInput,
  retireFinalTaskSessionWakeCauses,
} from './canonical/runtime/loopLifecycle'
import { findStartRefusal } from '../services/work/orderStart'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import { isReleaseSha } from '../queues/runtimeQueueNames'
import { reportTaskDailyRunLimitReached } from './taskDailyRunLimit'
import { failedJobRetention } from '../queues/failedRetention'

type Db = ReturnType<typeof getDatabase>

/** Retain injected transaction identity while repository connections stay behind the resolver. */
async function readTriggerSessionRepository<T>(tenantId: string, db: Db, read: (scope: TenantScope) => Promise<T>): Promise<T> {
  if (db.isTransaction) return read({ tenantId, trx: db as Transaction<Database> })
  return db.transaction().execute(trx => read({ tenantId, trx }))
}

export interface AgentTriggerHeartbeatInput {
  tenantId?: string | null
  limit?: number
  taskCursor?: string | null
  /** Heartbeat uses durable task snapshots as change signals; direct callers keep full scans. */
  taskSafetySweepSeconds?: number
  changedTasksOnly?: boolean
}

export interface AgentTriggerDispatchResult {
  taskId: string
  triggerId: string
  selectedVersionId: string
  dispatched: boolean
  skippedReason: string | null
  actorId: string | null
  actorType: string | null
  runResult: AgentLoopRunResult | null
  queuedJobId?: string | null
  errorMessage?: string | null
}

const PRE_RUN_CLAIM_FENCE_REASON = 'deterministic_agent_session_fk_setup_failure' as const
const PRE_RUN_CLAIM_FENCE_MESSAGE =
  'This scheduled wake is blocked after two identical deterministic session setup failures. A new human wake or code release can retry it.'

type DeterministicSessionSetupFailure = {
  fingerprint: string
  constraint: string | null
  reason: SessionWakePreRunClaimFence['reason']
  errorClass: string
}

function postgresErrorFields(error: unknown): {
  code?: unknown
  table?: unknown
  constraint?: unknown
  cause?: unknown
} | null {
  if (!error || typeof error !== 'object') return null
  return error as {
    code?: unknown
    table?: unknown
    constraint?: unknown
    cause?: unknown
  }
}

/** Only known deterministic session setup failures are fenceable; transient errors retry normally. */
export function classifyDeterministicSessionSetupFailure(
  error: unknown
): DeterministicSessionSetupFailure | null {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof ChatTimerRequesterUnavailableError) return {
      constraint: null,
      reason: 'chat_timer_requester_unavailable',
      errorClass: current.name,
      fingerprint: crypto.createHash('sha256').update(current.code).digest('hex'),
    }
    const fields = postgresErrorFields(current)
    if (!fields) return null
    if (fields.code === '23503' && fields.table === 'agent_session') {
      const constraint = typeof fields.constraint === 'string' ? fields.constraint : ''
      if (!constraint) return null
      return {
        constraint,
        reason: PRE_RUN_CLAIM_FENCE_REASON,
        errorClass: 'DeterministicSessionSetupForeignKeyFailure',
        fingerprint: crypto
          .createHash('sha256')
          .update(JSON.stringify({ code: fields.code, table: fields.table, constraint }))
          .digest('hex'),
      }
    }
    current = fields.cause
  }
  return null
}

/**
 * Count only identical, known deterministic setup failures for the exact pending timer
 * cause and exact productive worker release. The second repeat visibly parks that cause.
 */
export async function recordScheduledWakePreRunFailure(input: {
  data: Pick<AiEmployeeRunJobData, 'tenant_id' | 'source' | 'reason' | 'scheduled_wake_claim'>
  workerReleaseSha: string
  error: unknown
  now?: Date
}): Promise<{ recorded: boolean; blocked: boolean; consecutiveFailures: number }> {
  const claim = input.data.scheduled_wake_claim
  const failure = classifyDeterministicSessionSetupFailure(input.error)
  if (
    input.data.source !== 'heartbeat' ||
    input.data.reason !== 'scheduled_recheck' ||
    !claim?.causeId ||
    !failure ||
    !isReleaseSha(input.workerReleaseSha)
  ) {
    return { recorded: false, blocked: false, consecutiveFailures: 0 }
  }

  // Bind the narrowed id: a property narrowing does not survive into the transaction callback.
  const causeId = claim.causeId
  const now = input.now ?? new Date()
  return runWithDatabaseTenantContext(
    {
      tenantId: input.data.tenant_id,
      userId: null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    () =>
      getDatabase()
        .transaction()
        .execute(async (trx) => {
          const session = await lockAgentSessionForTrigger({ tenantId: input.data.tenant_id, trx }, claim.sessionId)
          if (!session) return { recorded: false, blocked: false, consecutiveFailures: 0 }

          const row = await trx
            .selectFrom('agent_session_pending_event')
            .select(['id', 'event_type', 'event_payload', 'created_at', 'processed_at'])
            .where('tenant_id', '=', input.data.tenant_id)
            .where('session_id', '=', claim.sessionId)
            .where('id', '=', causeId)
            .where('processed_at', 'is', null)
            .forUpdate()
            .executeTakeFirst()
          if (!row) return { recorded: false, blocked: false, consecutiveFailures: 0 }

          const [cause] = sessionWakeCausesFromRows([row], {
            tenantId: input.data.tenant_id,
            sessionId: claim.sessionId,
          })
          if (
            !cause ||
            cause.eventType !== 'session.timer_wake' ||
            cause.reason !== 'timer.recheck'
          ) {
            return { recorded: false, blocked: false, consecutiveFailures: 0 }
          }

          const previous = preRunClaimFenceFromPayload(row.event_payload)
          if (previous?.blocked && previous.release_sha === input.workerReleaseSha) {
            return {
              recorded: true,
              blocked: true,
              consecutiveFailures: previous.consecutive_failures,
            }
          }
          const fence = advancePreRunClaimFence({
            previous,
            causeId,
            releaseSha: input.workerReleaseSha,
            failureFingerprint: failure.fingerprint,
            at: now,
            reason: failure.reason,
          })
          const consecutiveFailures = fence.consecutive_failures
          const blocked = fence.blocked
          const updatedCause = await trx
            .updateTable('agent_session_pending_event')
            .set({
              event_payload: withPreRunClaimFence(
                row.event_payload as Record<string, unknown>,
                fence
              ),
            })
            .where('tenant_id', '=', input.data.tenant_id)
            .where('session_id', '=', claim.sessionId)
            .where('id', '=', causeId)
            .where('processed_at', 'is', null)
            .returning('id')
            .executeTakeFirst()
          if (!updatedCause) return { recorded: false, blocked: false, consecutiveFailures: 0 }

          if (blocked) {
            await blockAgentSessionAfterTriggerFailure(
              { tenantId: input.data.tenant_id, trx }, claim.sessionId, failure.reason, now,
            )
            await trx
              .insertInto('agent_session_event')
              .values({
                id: crypto.randomUUID(),
                session_id: claim.sessionId,
                tenant_id: input.data.tenant_id,
                run_id: null,
                event_type: 'session.force_yield',
                event_payload: {
                  error_class: failure.errorClass,
                  message: PRE_RUN_CLAIM_FENCE_MESSAGE,
                  reason: failure.reason,
                  cause_id: causeId,
                  failure_fingerprint: failure.fingerprint,
                  consecutive_failures: consecutiveFailures,
                  worker_release_sha: input.workerReleaseSha,
                },
                created_at: now,
              })
              .execute()
          }

          return { recorded: true, blocked, consecutiveFailures }
        })
  )
}

export interface AiEmployeeRuntimeReentryResult {
  scanned: number
  dispatched: number
  skipped: number
  errors: number
  nextTaskCursor: string | null
  taskCandidates: number
  taskSafetyCandidates: number
  /** Existing due-discovery batch omitted candidates reachable through repository continuation. */
  dueSessionHasMore?: boolean
  results: AgentTriggerDispatchResult[]
  /**
   * Outcome of the durable step contract's recovery sweep, which runs before any resume is
   * dispatched. Present so an operator can see that recovery happened and what it decided, rather
   * than having to infer it from step rows.
   */
  stepRecovery: StepRecoverySweepResult
  waitSweep: RuntimeWaitSweepResult
  /** Explicit activation plus a read-only census; false means no durable-runtime query ran. */
  schemaReadiness: AgentRuntimeSchemaReadiness
  resultDeliverySweep: SubprocessResultDeliverySweepResult
}

interface TaskRow {
  id: string
  tenant_id: string
  assigned_agent_id: string | null
  agent_loop_version: string
  status: string
  control_state: string
  updated_at: Date
  due_date: Date | null
  latest_human_activity_at?: Date | string | null
}


export interface DueSessionRow {
  id: string
  tenant_id: string
  session_type: 'task' | 'chat' | 'chore' | 'research' | 'routine'
  source_entity_type: 'task' | 'chat_thread' | 'ai_chore' | 'agent_subprocess_dispatch' | 'automation_run'
  source_entity_id: string
  assigned_agent_id: string | null
  agent_loop_version: string
  status: string
  updated_at: Date
  next_recheck_at: Date | null
  session_version: number
  active_run_id?: string | null
  source_human_activity_at?: Date | string | null
  taskWakeRetirementCandidate?: true
}

export type RuntimeReentryCutoff =
  | { configured: false }
  | { configured: true; epochMs: number | null }

export function runtimeReentryCutoff(): RuntimeReentryCutoff {
  const value = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  if (!value) return { configured: false }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) {
    return { configured: true, epochMs: null }
  }
  const epochMs = Date.parse(value)
  return { configured: true, epochMs: Number.isFinite(epochMs) ? epochMs : null }
}

export function runtimeReentryCutoffSkipReason(
  sourceActivity: Date | string | null | undefined,
  cutoff: RuntimeReentryCutoff
): 'before_processing_cutoff' | 'invalid_processing_cutoff' | null {
  if (!cutoff.configured) return null
  if (cutoff.epochMs === null) return 'invalid_processing_cutoff'
  const sourceEpoch =
    sourceActivity instanceof Date
      ? sourceActivity.getTime()
      : typeof sourceActivity === 'string'
        ? Date.parse(sourceActivity)
        : Number.NaN
  return Number.isFinite(sourceEpoch) && sourceEpoch > cutoff.epochMs
    ? null
    : 'before_processing_cutoff'
}

interface TriggerRow {
  id: string
  tenant_id: string
  task_id: string
  agent_id: string
  agent_loop_version: string
  first_seen_at: Date
  last_seen_task_updated_at: Date
  last_observed_actor_type: string | null
  last_observed_actor_id: string | null
  stable_heartbeat_count: number
  last_dispatched_at: Date | null
  last_dispatch_reason: string | null
  created_at: Date
  updated_at: Date
}

interface TaskActorRow {
  actor_type: string | null
  actor_id: string | null
  created_at: Date | null
}

interface TaskCommentActorRow {
  author_user_profile_id: string | null
  author_agent_id: string | null
  created_at: Date
}

interface TaskResultActorRow {
  created_by_agent_id: string | null
  created_at: Date
  updated_at: Date
}

type TaskSessionSnapshotFence = {
  status: string
  decision_state: string | null
  last_task_snapshot_at: Date | null
  last_task_snapshot_hash: string | null
}

const TERMINAL_TASK_SESSION_DECISIONS = new Set([
  'runtime_timeout',
  'stale_progress_timeout',
  'queue_wait_timeout',
  'worker_failed',
  'cancelled_by_user',
])

/** Keep a terminal Task session out of the queue when the runtime would reject this wake. */
export function isUnchangedTerminalTaskSnapshot(input: {
  session: TaskSessionSnapshotFence | null
  taskUpdatedAt: Date
  currentSnapshotHash: string | null
}): boolean {
  const { session } = input
  if (!session) return false
  const terminal =
    ['failed', 'cancelled', 'escalated'].includes(session.status) ||
    (session.decision_state !== null && TERMINAL_TASK_SESSION_DECISIONS.has(session.decision_state))
  if (!terminal) return false
  // A cancelled/escalated session is never re-enterable. Only a failed Task session may resume,
  // and only after a genuinely new Task snapshot, using the runtime's exact hash contract.
  if (session.status !== 'failed' || session.decision_state === 'cancelled_by_user') return true
  if (!session.last_task_snapshot_at || !session.last_task_snapshot_hash) return true
  return Boolean(
    input.taskUpdatedAt.getTime() < session.last_task_snapshot_at.getTime() ||
    (input.currentSnapshotHash !== null &&
      input.currentSnapshotHash === session.last_task_snapshot_hash)
  )
}

const COMMENT_TASK_UPDATE_SKEW_MS = 10_000
// Compare source timestamps, not heartbeat wall time: a queued worker can observe its own
// result several minutes after it was written, and that observation is not a new human request.
const SELF_MUTATION_TASK_UPDATE_SKEW_MS = 10_000
export const DUE_SESSION_SOURCE_ENTITY_TYPES = [
  'task',
  'chat_thread',
  'ai_chore',
  'agent_subprocess_dispatch',
  'automation_run',
] as const

interface AiEmployeeQueuePayload {
  tenant_id: string
  task_id?: string | null
  session_type?: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  source_type?: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  source_entity_type?: 'task' | 'chat_thread' | 'ai_chore' | 'agent_subprocess_dispatch' | 'automation_run' | 'email_message'
  source_entity_id?: string | null
  chat_thread_id?: string | null
  chore_id?: string | null
  routine_text?: string | null
  agent_id: string
  version_id: string
  source: 'heartbeat' | 'manual' | 'webhook' | 'system'
  requested_by_user_id: string | null
  trigger_actor_user_id?: string | null
  trigger_id: string | null
  reason: string
  override_version_id: string | null
  queue_job_id: string
  scheduled_wake_claim?: ScheduledWakeClaim
}

async function loadLatestTaskActors(
  db: Db,
  tasks: readonly Pick<TaskRow, 'id' | 'tenant_id'>[]
): Promise<Map<string, TaskActorRow>> {
  const rows = await db
    .selectFrom(sql<{ tenant_id: string; task_id: string; table_name: string; record_pk: string }>`(
      /* agent_trigger_audit_revisions_v3 */
      with candidate_tasks as (
        select tenant_id, task_id
        from unnest(
          ${tasks.map(task => task.tenant_id)}::uuid[],
          ${tasks.map(task => task.id)}::uuid[]
        ) as candidate(tenant_id, task_id)
      )
      select tenant_id, task_id, 'task' as table_name, task_id::text as record_pk
      from candidate_tasks
      union all
      select candidate.tenant_id, candidate.task_id, 'task_subtask', subtask.id::text
      from candidate_tasks as candidate
      join task_subtask as subtask on subtask.task_id = candidate.task_id
    )`.as('revision_key'))
    .innerJoin('audit_revisions as revision', join => join
      .onRef('revision.tenant_id', '=', 'revision_key.tenant_id')
      .onRef('revision.table_name', '=', 'revision_key.table_name')
      .onRef('revision.record_pk', '=', 'revision_key.record_pk')
    )
    .innerJoin('audit_activity as activity', join => join
      .onRef('activity.created_at', '=', 'revision.activity_created_at')
      .onRef('activity.id', '=', 'revision.activity_id')
    )
    .distinctOn(['revision_key.tenant_id', 'revision_key.task_id'])
    .select([
      'revision_key.task_id',
      'activity.actor_type',
      'activity.actor_id',
      'activity.created_at',
    ])
    .orderBy('revision_key.tenant_id')
    .orderBy('revision_key.task_id')
    .orderBy('activity.created_at', 'desc')
    .orderBy('revision.created_at', 'desc')
    .execute()

  return new Map(rows.map(({ task_id, ...actor }) => [task_id, actor]))
}

async function loadLatestTaskCommentActor(
  db: Db,
  tenantId: string,
  taskId: string
): Promise<TaskCommentActorRow | null> {
  const row = await db
    .selectFrom('task_comment')
    .select(['author_user_profile_id', 'author_agent_id', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('task_id', '=', taskId)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()

  return (row as TaskCommentActorRow | undefined) ?? null
}

async function verifyRecentSelfMutation(
  db: Db,
  tenantId: string,
  taskId: string,
  agentId: string | null,
  taskUpdatedAt: Date,
  latestAuditActor: TaskActorRow | null
): Promise<boolean> {
  if (!agentId) {
    return false
  }

  const [latestComment, latestResult] = await Promise.all([
    db
      .selectFrom('task_comment')
      .select(['author_user_profile_id', 'author_agent_id', 'created_at'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom('task_result')
      .select(['created_by_agent_id', 'created_at', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .orderBy('updated_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
  ])

  const comment = (latestComment as TaskCommentActorRow | undefined) ?? null
  const result = (latestResult as TaskResultActorRow | undefined) ?? null
  // The current Task audit row can be absent or can still name the earlier human event: the
  // assigned employee's task_status_move is durably attributed by its successful session step.
  // Always consult that ledger; isSelfAuthoredTaskSnapshot still lets any later human comment or
  // audited user edit veto suppression.
  const latestTaskStatusMoveAt = await loadLatestSuccessfulTaskStatusMoveAt(db, {
    tenantId,
    taskId,
    agentId,
  })

  return isSelfAuthoredTaskSnapshot({
    agentId,
    taskUpdatedAt,
    latestAuditActor,
    latestComment: comment,
    latestResult: result,
    latestTaskStatusMoveAt,
  })
}

export function isSelfAuthoredTaskSnapshot(input: {
  agentId: string
  taskUpdatedAt: Date
  latestAuditActor: TaskActorRow | null
  latestComment: TaskCommentActorRow | null
  latestResult: TaskResultActorRow | null
  latestTaskStatusMoveAt?: Date | null
}): boolean {
  const selfMutationAt = [
    input.latestComment?.author_agent_id === input.agentId
      ? input.latestComment.created_at.getTime()
      : null,
    input.latestResult?.created_by_agent_id === input.agentId
      ? input.latestResult.updated_at.getTime()
      : null,
    input.latestTaskStatusMoveAt?.getTime() ?? null,
  ]
    .filter((time): time is number => time !== null)
    .reduce((latest, time) => Math.max(latest, time), -Infinity)

  if (!Number.isFinite(selfMutationAt)) return false
  // A later human comment or audited Task edit wins, even if it lands within the same second.
  if (
    input.latestComment?.author_user_profile_id &&
    input.latestComment.created_at.getTime() > selfMutationAt
  ) {
    return false
  }
  if (
    input.latestAuditActor?.actor_type === 'user' &&
    input.latestAuditActor.created_at &&
    input.latestAuditActor.created_at.getTime() > selfMutationAt
  ) {
    return false
  }
  return (
    Math.abs(input.taskUpdatedAt.getTime() - selfMutationAt) <= SELF_MUTATION_TASK_UPDATE_SKEW_MS
  )
}

/**
 * The human who started a heartbeat task run, recorded server-side for the principal rule (a task
 * acts for its owner only on a run its owner started). The candidates are every human who wrote
 * into the task since its last run began — all distinct user actors in the audit trail of the task
 * and its subtasks, and the authors of human comments — or, before a first run, over the task's
 * lifetime including its creator. Exactly one distinct human is the trigger actor; none, only
 * agent or system changes, an unresolvable comment author, or two different humans resolve to
 * `null`, which the payload records as "no single human started this run" (fail closed).
 */
export async function resolveHeartbeatTriggerActor(
  db: Db,
  task: Pick<TaskRow, 'id' | 'tenant_id'>
): Promise<string | null> {
  const lastRun = await readTriggerSessionRepository(task.tenant_id, db, scope =>
    getLatestTaskAgentRunForTrigger(scope, task.id),
  )

  const authors = await loadTaskHumanAuthors(
    db,
    task.tenant_id,
    task.id,
    lastRun?.started_at ?? null
  )
  if (authors.some((author) => !author.userId)) return null
  const humans = new Set(authors.map((author) => author.userId as string))
  return humans.size === 1 ? ([...humans][0] ?? null) : null
}

export function buildTaskQueueJobId(task: TaskRow, reason: string): string {
  const normalizedReason = reason.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `ai_employee_task_${task.id}_${task.updated_at.getTime()}_${task.agent_loop_version}_${normalizedReason}`
}

/**
 * A task wake is durably consumed only after the canonical runtime has both observed the exact
 * task snapshot and started a run for it. The queue job is deliberately not the receipt: BullMQ
 * may lose its volatile state, while a completed job is intentionally removed.
 */
export async function hasDurableTaskWakeReceipt(
  db: Db,
  task: TaskRow,
  dispatchedAt: Date,
  currentSnapshotHash?: string | null
): Promise<boolean> {
  const receipt = await readTriggerSessionRepository(task.tenant_id, db, scope =>
    getDurableTaskWakeReceiptForTrigger(scope, task, dispatchedAt, currentSnapshotHash),
  )
  return Boolean(receipt)
}

/** Match the Task context's ID ordering and limits before applying its one canonical hash. */
async function loadCurrentTaskSnapshotHash(db: Db, task: TaskRow): Promise<string> {
  const [subtasks, comments, results] = await Promise.all([
    db
      .selectFrom('task_subtask')
      .select('id')
      .where('tenant_id', '=', task.tenant_id)
      .where('task_id', '=', task.id)
      .orderBy('sort_order', 'asc')
      .orderBy('created_at', 'asc')
      .execute(),
    db
      .selectFrom('task_comment')
      .select('id')
      .where('tenant_id', '=', task.tenant_id)
      .where('task_id', '=', task.id)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .limit(20)
      .execute(),
    db
      .selectFrom('task_result')
      .select('id')
      .where('tenant_id', '=', task.tenant_id)
      .where('task_id', '=', task.id)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .limit(10)
      .execute(),
  ])
  return buildTaskSnapshotHash({ task, subtasks, comments, results })
}

export function buildDueSessionQueueJobId(
  session: Pick<DueSessionRow, 'id' | 'next_recheck_at'>,
  causeId?: string | null
): string {
  if (!causeId && !session.next_recheck_at) {
    throw new Error('A scheduled recheck without a durable wake cause needs its timestamp.')
  }
  return causeId
    ? `ai_employee_session_${session.id}_cause_${causeId}`
    : `ai_employee_session_${session.id}_${session.next_recheck_at!.getTime()}`
}

export async function hasUnfinishedActiveSessionRun(
  db: Db,
  tenantId: string,
  sessionId: string,
  activeRunId: string | null | undefined
): Promise<boolean> {
  if (!activeRunId) return false
  const run = await readTriggerSessionRepository(tenantId, db, scope =>
    getActiveUnfinishedSessionRunForTrigger(scope, sessionId, activeRunId),
  )
  return Boolean(run)
}

function buildRuntimeDispatchKey(params: {
  sourceEntityType: DueSessionRow['source_entity_type']
  sourceEntityId: string
  agentId: string
  agentLoopVersion: string
}): string {
  return `${params.sourceEntityType}:${params.sourceEntityId}:${params.agentId}:${params.agentLoopVersion}`
}

export async function isSessionWakeCausePending(
  db: Db,
  tenantId: string,
  sessionId: string,
  causeId: string
): Promise<boolean> {
  const cause = await db
    .selectFrom('agent_session_pending_event')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', sessionId)
    .where('id', '=', causeId)
    .where('processed_at', 'is', null)
    .executeTakeFirst()
  return Boolean(cause)
}

export async function enqueueAiEmployeeRun(params: {
  tenantId: string
  taskId?: string | null
  sessionType: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  sourceType: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  sourceEntityType: 'task' | 'chat_thread' | 'ai_chore' | 'agent_subprocess_dispatch' | 'automation_run' | 'email_message'
  sourceEntityId: string
  agentId: string
  versionId: string
  triggerId: string
  reason: string
  queueJobId: string
  chatThreadId?: string | null
  choreId?: string | null
  routineText?: string | null
  /** A routine run is never retried: the run reports its failure instead. */
  singleAttempt?: boolean
  /** Without these two a run stays what it always was: a heartbeat with no requester. */
  source?: 'heartbeat' | 'system'
  requestedByUserId?: string | null
  triggerActorUserId?: string | null
  scheduledWakeClaim?: ScheduledWakeClaim
  completedWakeCause?: { db: Db; tenantId: string; sessionId: string; causeId: string }
  queueOverride?: ReturnType<typeof getAiEmployeeRunQueue>
}): Promise<string> {
  // BullMQ rejects a custom ID with one colon; retain the business key in queue_job_id.
  const transportJobId = params.sourceType === 'mail_routine' ? params.queueJobId.replace(':', '_') : params.queueJobId
  const queue = params.queueOverride ?? await resolveAiEmployeeRunQueueForJob(params.sourceType, transportJobId)
  const existingJob = await queue.getJob(transportJobId)
  if (existingJob) {
    if (params.sourceType === 'mail_routine') return existingJob.id || transportJobId
    const state = await existingJob.getState()
    if (state === 'completed' && params.completedWakeCause) {
      const cause = params.completedWakeCause
      if (
        !(await isSessionWakeCausePending(cause.db, cause.tenantId, cause.sessionId, cause.causeId))
      ) {
        // A completed job is an idempotency tombstone for a consumed durable cause. A delayed
        // heartbeat publisher must not erase it and start the same business wake a second time.
        return existingJob.id || params.queueJobId
      }
    }
    if (state === 'failed' || state === 'completed') {
      await existingJob.remove()
    }
  }
  const payload: AiEmployeeQueuePayload = {
    tenant_id: params.tenantId,
    task_id: params.taskId ?? null,
    session_type: params.sessionType,
    source_type: params.sourceType,
    source_entity_type: params.sourceEntityType,
    source_entity_id: params.sourceEntityId,
    chat_thread_id: params.chatThreadId ?? null,
    chore_id: params.choreId ?? null,
    ...(params.routineText ? { routine_text: params.routineText } : {}),
    agent_id: params.agentId,
    version_id: params.versionId,
    source: params.source ?? 'heartbeat',
    requested_by_user_id: params.requestedByUserId ?? null,
    // Tri-state: absent = not recorded (a due-session resume), null = recorded that no single
    // human started the run, a string = that human.
    ...(params.triggerActorUserId !== undefined
      ? { trigger_actor_user_id: params.triggerActorUserId }
      : {}),
    trigger_id: params.triggerId,
    reason: params.reason,
    override_version_id: null,
    queue_job_id: params.queueJobId,
    ...(params.scheduledWakeClaim ? { scheduled_wake_claim: params.scheduledWakeClaim } : {}),
  }

  const job = await queue.add('process-run', payload, {
    jobId: transportJobId,
    ...(params.singleAttempt ? { attempts: 1 } : {}),
    // Due-cause IDs need the queue's bounded 7-day/1000-job completed tombstones. Task snapshot
    // jobs retain their previous eager cleanup semantics and use their own durable run receipt.
    ...(params.sourceType === 'mail_routine'
      ? { removeOnComplete: { age: 48 * 60 * 60 }, removeOnFail: { age: 48 * 60 * 60 } }
      : { ...(params.completedWakeCause ? {} : { removeOnComplete: true }), removeOnFail: failedJobRetention() }),
  })

  return job.id || params.queueJobId
}

async function loadTriggerRow(
  db: Db,
  tenantId: string,
  taskId: string,
  agentId: string,
  agentLoopVersion: string
): Promise<TriggerRow | null> {
  const row = await db
    .selectFrom('ai_employee_task_trigger')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('task_id', '=', taskId)
    .where('agent_id', '=', agentId)
    .where('agent_loop_version', '=', agentLoopVersion)
    .executeTakeFirst()
  return (row as TriggerRow | undefined) ?? null
}

async function upsertTriggerRow(params: {
  db: Db
  tenantId: string
  task: TaskRow
  actor: TaskActorRow | null
  existing: TriggerRow | null
  stableHeartbeatCount: number
  lastDispatchedAt: Date | null
  lastDispatchReason: string | null
}): Promise<TriggerRow> {
  const now = new Date()
  const values = {
    tenant_id: params.tenantId,
    task_id: params.task.id,
    agent_id: params.task.assigned_agent_id ?? '',
    agent_loop_version: params.task.agent_loop_version,
    first_seen_at: params.existing?.first_seen_at ?? now,
    last_seen_task_updated_at: params.task.updated_at,
    last_observed_actor_type: params.actor?.actor_type ?? null,
    last_observed_actor_id: params.actor?.actor_id ?? null,
    stable_heartbeat_count: params.stableHeartbeatCount,
    last_dispatched_at: params.lastDispatchedAt,
    last_dispatch_reason: params.lastDispatchReason,
    created_at: params.existing?.created_at ?? now,
    updated_at: now,
  }

  const query = params.existing
    ? params.db
        .updateTable('ai_employee_task_trigger')
        .set(values)
        .where('id', '=', params.existing.id)
        .returningAll()
    : params.db
        .insertInto('ai_employee_task_trigger')
        .values({
          id: crypto.randomUUID(),
          ...values,
        })
        .onConflict(conflict => conflict.columns(['tenant_id', 'task_id', 'agent_id']).doNothing())
        .returningAll()

  const row = await query.executeTakeFirst()
  if (row) return row as TriggerRow
  // A racing first observer owns its receipt/state. Reuse only this exact version; an older
  // version under the existing unique key is not permission to reset or repair it here.
  const winner = !params.existing ? await loadTriggerRow(params.db, params.tenantId, params.task.id,
    params.task.assigned_agent_id ?? '', params.task.agent_loop_version) : null
  if (!winner) throw new Error('TASK_TRIGGER_VERSION_OR_ROW_CONFLICT')
  return winner
}

async function loadCandidateTasks(
  db: Db,
  input: AgentTriggerHeartbeatInput,
  cutoff: RuntimeReentryCutoff,
  exactTaskId?: string
): Promise<TaskRow[]> {
  const runnableVersionIds = listRunnableAgentLoopVersions().map(version => version.id)
  if (!runnableVersionIds.length) return []
  const limit = input.limit ?? 50
  if (limit === 0) return []
  const candidates: (TaskRow & { candidate_priority: string })[] = []
  const readTenant = async (tenantId: string) => {
    await runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      async () => {
        let after: string | null = null
        let read = 0
        do {
          const page = await readTriggerSessionRepository(tenantId, db, scope =>
            listTriggerCandidateTasksPage(scope, { ...input, runnableVersionIds }, cutoff, exactTaskId,
              { after, size: Math.min(500, limit - read) }))
          candidates.push(...page.rows)
          read += page.rows.length
          after = page.next
        } while (after && read < limit)
      },
    )
  }
  if (input.tenantId) await readTenant(input.tenantId)
  else {
    for (const tenantId of await listTenantsWithWork('employee_tasks')) await readTenant(tenantId)
  }
  // Preserve the scheduler's global batch and ordering; its existing cursor/round-robin
  // observations retain the complete continuation beyond this batch.
  candidates.sort((left, right) => {
    if (input.changedTasksOnly && left.candidate_priority !== right.candidate_priority) {
      return left.candidate_priority < right.candidate_priority ? -1 : 1
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
  return candidates.slice(0, limit).map(({ candidate_priority: _priority, ...task }) => task)
}

export function buildTaskDueWakeCauseId(input: {
  tenantId: string
  taskId: string
  sessionId: string
  dueDateToken: string
  assignmentVersion: string
  mandateVersion: string | null
}): string {
  const digest = crypto
    .createHash('sha1')
    .update(
      JSON.stringify([
        'sara.session-wake-cause.v2:task.due_date',
        input.tenantId,
        input.taskId,
        input.sessionId,
        input.dueDateToken,
        input.assignmentVersion,
        input.mandateVersion,
      ])
    )
    .digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function legacyTaskDueCauseCoversDate(payload: unknown, taskId: string, dueAt: Date): boolean {
  if (!isRecord(payload) || payload.task_id !== taskId || typeof payload.due_date !== 'string') {
    return false
  }
  const observedDueAt = new Date(payload.due_date)
  return Number.isFinite(observedDueAt.getTime()) && observedDueAt.getTime() === dueAt.getTime()
}

export type TaskDueWakeSchedulingResult =
  | { outcome: 'scheduled' | 'already_pending' | 'already_consumed'; causeId: string; dueAt: Date }
  | { outcome: 'skipped'; reason: string }

/**
 * Persists one independent wake cause for the current due timestamp of an active AI-assigned
 * Task. The deterministic event identity survives retries and processed rows, so a heartbeat
 * cannot manufacture a new wake on every tick. Task/session locks make the authority check and
 * schedule update atomic with the pending event insert.
 */
export async function ensureTaskDueDateWake(params: {
  db: Db
  task: TaskRow
  cutoff: RuntimeReentryCutoff
}): Promise<TaskDueWakeSchedulingResult> {
  if (!params.task.due_date) return { outcome: 'skipped', reason: 'task_has_no_due_date' }
  const cutoffSkip = runtimeReentryCutoffSkipReason(
    params.task.latest_human_activity_at,
    params.cutoff
  )
  if (cutoffSkip) return { outcome: 'skipped', reason: cutoffSkip }

  // Heartbeat may call the due producer from a platform-wide task scan. The Task row is already
  // selected and carries the tenant binding, so re-enter as a non-admin tenant worker before
  // BEGIN; mandate RLS must see the same tenant as the surrounding Task/session locks.
  return runWithDatabaseTenantContext(
    {
      tenantId: params.task.tenant_id,
      userId: null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    () =>
      params.db.transaction().execute(async (trx) => {
        const currentTask = await trx
          .selectFrom('task')
          .select([
            'due_date',
            'updated_at',
            sql<string>`due_date::text`.as('due_date_source_token'),
            sql<string>`ai_assignment_version::text`.as('assignment_version_token'),
            sql<string>`updated_at::text`.as('task_updated_at_token'),
          ])
          .where('tenant_id', '=', params.task.tenant_id)
          .where('id', '=', params.task.id)
          .where('assigned_agent_id', '=', params.task.assigned_agent_id)
          .where('agent_loop_version', '=', params.task.agent_loop_version)
          .where('deleted_at', 'is', null)
          .where('status', 'not in', ['done', 'cancelled'])
          .where('control_state', '=', 'active')
          .forUpdate()
          .executeTakeFirst()
        if (!currentTask) {
          return { outcome: 'skipped' as const, reason: 'task_no_longer_active_or_assigned' }
        }
        if (!currentTask.due_date || !Number.isFinite(currentTask.due_date.getTime())) {
          return { outcome: 'skipped' as const, reason: 'task_has_no_due_date' }
        }
        const dueAt = currentTask.due_date
        const dueDateToken = currentTask.due_date_source_token
        const assignmentVersion = currentTask.assignment_version_token
        const taskUpdatedAtToken = currentTask.task_updated_at_token
        if (!dueDateToken || !/^[0-9]+$/.test(assignmentVersion)) {
          throw new Error('Task due wake source revision is missing from the locked Task row.')
        }
        if (!taskUpdatedAtToken) {
          throw new Error('Task due wake observation revision is missing from the locked Task row.')
        }
        const mandate = await trx
          .selectFrom('task_responsibility_mandate')
          .select(sql<string>`mandate_version::text`.as('mandate_version_token'))
          .where('tenant_id', '=', params.task.tenant_id)
          .where('task_id', '=', params.task.id)
          .forUpdate()
          .executeTakeFirst()
        const mandateVersion = mandate?.mandate_version_token ?? null
        if (mandateVersion !== null && !/^[0-9]+$/.test(mandateVersion)) {
          throw new Error('Task due wake mandate revision is invalid.')
        }
        const sourceVersion: TaskDueWakeSourceVersion = {
          taskId: params.task.id,
          dueDateToken,
          assignmentVersion,
          mandateVersion,
          taskUpdatedAtToken,
        }
        const session = await lockTaskSessionForDueTrigger(
          { tenantId: params.task.tenant_id, trx }, params.task.id, params.task.assigned_agent_id, params.task.agent_loop_version,
        )

        if (!session || isEndedForScheduledWake({ status: session.status, source_entity_type: 'task' })) {
          return { outcome: 'skipped' as const, reason: 'matching_runnable_task_session_not_found' }
        }

        if (
          await hasFinalTaskResultWithoutNewInput({
            db: trx,
            tenantId: params.task.tenant_id,
            taskId: params.task.id,
            sessionId: session.id,
          })
        ) {
          await retireFinalTaskSessionWakeCauses({
            db: trx,
            tenantId: session.tenant_id,
            sessionId: session.id,
            at: new Date(),
          })
          return { outcome: 'skipped' as const, reason: 'task_final_result_waiting_for_input' }
        }

        // A completed run that started after this due time and finished after the current Task
        // snapshot has already seen the deadline. Replaying the old date would spend again without
        // any new human cause (observed on Demo 2026-09-30). A still-running post-due run gets first
        // chance to finish; the next tick rechecks its terminal outcome.
        const postDueRun = await getPostDueTaskRunForTrigger({ tenantId: session.tenant_id, trx }, session.id, dueAt)
        if (postDueRun) {
          if (!postDueRun.finished_at) {
            return { outcome: 'skipped' as const, reason: 'post_due_run_in_progress' }
          }
          if (postDueRun.finished_at >= currentTask.updated_at) {
            return { outcome: 'skipped' as const, reason: 'due_already_covered_by_run' }
          }
        }

        const causeId = buildTaskDueWakeCauseId({
          tenantId: params.task.tenant_id,
          taskId: params.task.id,
          sessionId: session.id,
          dueDateToken,
          assignmentVersion,
          mandateVersion,
        })
        const ensureDueCauseMarker = (
          payload: Record<string, unknown>,
          rowId: string
        ): Record<string, unknown> => {
          if (Object.prototype.hasOwnProperty.call(payload, SESSION_WAKE_CAUSE_PAYLOAD_KEY)) {
            return payload
          }
          return withSessionWakeCause(payload, {
            causeId: rowId,
            tenantId: session.tenant_id,
            sessionId: session.id,
            sourceRunId: null,
            reason: 'task.due_date',
            availableAt: dueAt,
          })
        }
        const existingDueRows = await trx
          .selectFrom('agent_session_pending_event')
          .select(['id', 'event_type', 'event_payload', 'created_at', 'processed_at'])
          .where('tenant_id', '=', session.tenant_id)
          .where('session_id', '=', session.id)
          .where('event_type', '=', 'session.task_due_wake')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .forUpdate()
          .execute()

        const updateNextRecheckAt = async (nextRecheckAt: Date | null) => {
          if ((session.next_recheck_at?.getTime() ?? null) === (nextRecheckAt?.getTime() ?? null)) {
            return
          }
          await updateAgentSessionTriggerSchedule(
            { tenantId: session.tenant_id, trx }, session.id, nextRecheckAt,
            new Date(Math.max(Date.now(), session.updated_at.getTime() + 1)),
          )
        }

        let outdatedDueCauseOwnedSchedule = false
        const processedCurrent = existingDueRows.find((row) => {
          if (
            !row.processed_at ||
            !isRecord(row.event_payload) ||
            isRecord(row.event_payload.session_wake_cause_supersession)
          ) {
            return false
          }
          const prior = taskDueWakeSourceFromPayload(row.event_payload)
          return prior
            ? taskDueWakeBusinessSourceMatches(row.event_payload, sourceVersion)
            : legacyTaskDueCauseCoversDate(row.event_payload, params.task.id, dueAt)
        })
        if (processedCurrent) {
          const payload = isRecord(processedCurrent.event_payload)
            ? processedCurrent.event_payload
            : {}
          const marker = payload.session_wake_cause
          const markerAvailableAt =
            isRecord(marker) && typeof marker.available_at === 'string'
              ? new Date(marker.available_at)
              : typeof payload.due_date === 'string'
                ? new Date(payload.due_date)
                : null
          if (
            session.next_recheck_at &&
            markerAvailableAt &&
            Number.isFinite(markerAvailableAt.getTime()) &&
            markerAvailableAt.getTime() === session.next_recheck_at.getTime()
          ) {
            const remainingWake = await loadOldestPendingSessionWakeCause({
              db: trx,
              tenantId: session.tenant_id,
              sessionId: session.id,
            })
            await updateNextRecheckAt(remainingWake?.availableAt ?? null)
          }
          return { outcome: 'already_consumed' as const, causeId: processedCurrent.id, dueAt }
        }

        let retainedPendingId: string | null = null
        for (const row of existingDueRows) {
          const payload = isRecord(row.event_payload) ? row.event_payload : {}
          if (row.processed_at) {
            // A previously consumed due cause can still own next_recheck_at. If the business source
            // has since changed, that schedule is no longer a reason to run; recompute it below from
            // the still-pending causes and the current due cause without reopening the old receipt.
            const causeMarker = payload.session_wake_cause
            const markerAvailableAt =
              isRecord(causeMarker) && typeof causeMarker.available_at === 'string'
                ? new Date(causeMarker.available_at)
                : typeof payload.due_date === 'string'
                  ? new Date(payload.due_date)
                  : null
            if (
              !taskDueWakeBusinessSourceMatches(payload, sourceVersion) &&
              session.next_recheck_at &&
              markerAvailableAt &&
              Number.isFinite(markerAvailableAt.getTime()) &&
              markerAvailableAt.getTime() === session.next_recheck_at.getTime()
            ) {
              outdatedDueCauseOwnedSchedule = true
            }
            continue
          }
          if (taskDueWakeBusinessSourceMatches(payload, sourceVersion)) {
            if (retainedPendingId) {
              const duplicate = await trx
                .updateTable('agent_session_pending_event')
                .set({
                  processed_at: new Date(),
                  disposition: 'superseded',
                  event_payload: {
                    ...payload,
                    session_wake_cause_supersession: {
                      superseded_at: new Date().toISOString(),
                      reason: 'duplicate_task_due_source',
                    },
                  },
                })
                .where('tenant_id', '=', session.tenant_id)
                .where('session_id', '=', session.id)
                .where('id', '=', row.id)
                .where('processed_at', 'is', null)
                .returning('id')
                .executeTakeFirst()
              if (!duplicate) throw new Error('Duplicate Task due wake lost its pending row fence.')
              continue
            }
            retainedPendingId = row.id
            let retainedPayload = payload
            if (!taskDueWakeSourceMatches(payload, sourceVersion)) {
              retainedPayload = withTaskDueWakeSourceObservation(
                retainedPayload,
                sourceVersion,
                new Date()
              )
            }
            // Legacy pending rows can predate the canonical inbox marker. Restore it only when
            // absent; a present but malformed marker remains fail-closed for the inbox reader.
            retainedPayload = ensureDueCauseMarker(retainedPayload, row.id)
            if (retainedPayload !== payload) {
              const rebound = await trx
                .updateTable('agent_session_pending_event')
                .set({
                  event_payload: retainedPayload,
                })
                .where('tenant_id', '=', session.tenant_id)
                .where('session_id', '=', session.id)
                .where('id', '=', row.id)
                .where('processed_at', 'is', null)
                .returning('id')
                .executeTakeFirst()
              if (!rebound) throw new Error('Task due wake observation lost its pending row fence.')
            }
            continue
          }

          const causeMarker = payload.session_wake_cause
          const markerAvailableAt =
            isRecord(causeMarker) && typeof causeMarker.available_at === 'string'
              ? new Date(causeMarker.available_at)
              : typeof payload.due_date === 'string'
                ? new Date(payload.due_date)
                : null
          if (
            session.next_recheck_at &&
            markerAvailableAt &&
            Number.isFinite(markerAvailableAt.getTime()) &&
            markerAvailableAt.getTime() === session.next_recheck_at.getTime()
          ) {
            outdatedDueCauseOwnedSchedule = true
          }
          const updated = await trx
            .updateTable('agent_session_pending_event')
            .set({
              processed_at: new Date(),
              disposition: 'superseded',
              event_payload: {
                ...payload,
                session_wake_cause_supersession: {
                  superseded_at: new Date().toISOString(),
                  reason: taskDueWakeSourceFromPayload(payload)
                    ? 'task_due_business_source_changed'
                    : 'legacy_task_due_source_unpinned',
                },
              },
            })
            .where('tenant_id', '=', session.tenant_id)
            .where('session_id', '=', session.id)
            .where('id', '=', row.id)
            .where('processed_at', 'is', null)
            .returning('id')
            .executeTakeFirst()
          if (!updated) throw new Error('Superseded Task due wake lost its pending row fence.')
        }

        if (retainedPendingId) {
          const remainingWake = outdatedDueCauseOwnedSchedule
            ? await loadOldestPendingSessionWakeCause({
                db: trx,
                tenantId: session.tenant_id,
                sessionId: session.id,
              })
            : null
          const nextRecheckAt = outdatedDueCauseOwnedSchedule
            ? (remainingWake?.availableAt ?? null)
            : session.next_recheck_at
              ? new Date(Math.min(session.next_recheck_at.getTime(), dueAt.getTime()))
              : dueAt
          await updateNextRecheckAt(nextRecheckAt)
          return { outcome: 'already_pending' as const, causeId: retainedPendingId, dueAt }
        }

        const inserted = await trx
          .insertInto('agent_session_pending_event')
          .values({
            id: causeId,
            tenant_id: session.tenant_id,
            session_id: session.id,
            event_type: 'session.task_due_wake',
            dedupe_key: `task_due_date:${params.task.id}:${assignmentVersion}:${mandateVersion ?? 'none'}:${dueDateToken}`,
            merge_key: `task_due_date:${params.task.id}`,
            event_payload: withSessionWakeCause(
              {
                task_id: params.task.id,
                due_date: dueAt.toISOString(),
                task_due_source: {
                  schema: 'sara.task-due-source.v1',
                  due_date_token: dueDateToken,
                  assignment_version: assignmentVersion,
                  mandate_version: mandateVersion,
                  task_updated_at_token: taskUpdatedAtToken,
                },
              },
              {
                causeId,
                tenantId: session.tenant_id,
                sessionId: session.id,
                sourceRunId: null,
                reason: 'task.due_date',
                availableAt: dueAt,
              }
            ),
            created_at: new Date(),
            processed_at: null,
          })
          .onConflict((conflict) => conflict.column('id').doNothing())
          .returning('id')
          .executeTakeFirst()

        if (!inserted) {
          const existing = await trx
            .selectFrom('agent_session_pending_event')
            .select(['tenant_id', 'session_id', 'event_type', 'processed_at', 'event_payload'])
            .where('id', '=', causeId)
            .forUpdate()
            .executeTakeFirst()
          if (
            !existing ||
            existing.tenant_id !== session.tenant_id ||
            existing.session_id !== session.id ||
            existing.event_type !== 'session.task_due_wake'
          ) {
            throw new Error(
              `Task due wake cause identity ${causeId} is already owned by another event.`
            )
          }
          if (existing.processed_at) {
            const existingPayload = isRecord(existing.event_payload) ? existing.event_payload : null
            const supersession = isRecord(existingPayload?.session_wake_cause_supersession)
              ? existingPayload.session_wake_cause_supersession
              : null
            if (
              existingPayload &&
              supersession?.reason === 'task_due_business_source_changed' &&
              taskDueWakeBusinessSourceMatches(existingPayload, sourceVersion)
            ) {
              // Supersession retires a pending cause; it is not evidence that a run consumed it. If
              // the exact deterministic business source returns, restore that same identity without
              // reopening genuinely consumed rows (which have no supersession marker).
              const reactivatedPayload = withTaskDueWakeSourceObservation(
                existingPayload,
                sourceVersion,
                new Date()
              )
              delete reactivatedPayload.session_wake_cause_supersession
              const restoredPayload = ensureDueCauseMarker(reactivatedPayload, causeId)
              const reactivated = await trx
                .updateTable('agent_session_pending_event')
                .set({ processed_at: null, disposition: null, event_payload: restoredPayload })
                .where('tenant_id', '=', session.tenant_id)
                .where('session_id', '=', session.id)
                .where('id', '=', causeId)
                .where('processed_at', 'is not', null)
                .returning('id')
                .executeTakeFirst()
              if (!reactivated) {
                throw new Error(
                  'Superseded Task due wake lost its deterministic reactivation fence.'
                )
              }
            } else {
              return { outcome: 'already_consumed' as const, causeId, dueAt }
            }
          }
        }

        const remainingWake = outdatedDueCauseOwnedSchedule
          ? await loadOldestPendingSessionWakeCause({
              db: trx,
              tenantId: session.tenant_id,
              sessionId: session.id,
            })
          : null
        const nextRecheckAt = outdatedDueCauseOwnedSchedule
          ? (remainingWake?.availableAt ?? null)
          : session.next_recheck_at
            ? new Date(Math.min(session.next_recheck_at.getTime(), dueAt.getTime()))
            : dueAt
        await updateNextRecheckAt(nextRecheckAt)

        return {
          outcome: inserted ? ('scheduled' as const) : ('already_pending' as const),
          causeId,
          dueAt,
        }
      })
  )
}

/** Ensure the existing deterministic due-date cause for one exact Task using candidate-load cutoff semantics. */
export async function ensureTaskDueDateWakeForTask(params: {
  db: Db
  tenantId: string
  taskId: string
}): Promise<TaskDueWakeSchedulingResult> {
  const cutoff = runtimeReentryCutoff()
  const task = await params.db
    .selectFrom('task')
    .select([
      'id',
      'tenant_id',
      'assigned_agent_id',
      'agent_loop_version',
      'status',
      'control_state',
      'updated_at',
      'due_date',
      latestHumanTaskActivityExpression('task').as('latest_human_activity_at'),
    ])
    .where('tenant_id', '=', params.tenantId)
    .where('id', '=', params.taskId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!task) return { outcome: 'skipped', reason: 'task_not_found' }
  if (!task.due_date || task.due_date.getTime() <= Date.now()) {
    return { outcome: 'skipped', reason: 'task_due_date_not_future' }
  }
  return ensureTaskDueDateWake({ db: params.db, task, cutoff })
}

async function loadDueSessionPage(
  db: Db,
  input: AgentTriggerHeartbeatInput,
  cutoff: RuntimeReentryCutoff = runtimeReentryCutoff()
): Promise<{ rows: DueSessionRow[]; hasMore: boolean }> {
  const runnableVersionIds = listRunnableAgentLoopVersions().map((version) => version.id)

  if (!runnableVersionIds.length) {
    return { rows: [], hasMore: false }
  }

  const limit = input.limit ?? 50
  type Candidate = DueSessionRow & { ordering_token: string }
  const retirementCandidates: Candidate[] = []
  const dueSessions: Candidate[] = []
  let hasMore = false

  async function loadTenantDiscovery(tenantId: string) {
    await runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      () => readTriggerSessionRepository(tenantId, db, async scope => {
        // Retain the existing operation budget, while every repository page has a next cursor.
        const candidateBudget = Math.max(1, limit)
        let after: string | null = null
        let collected = 0
        do {
          const page = await listTaskSessionRetirementCandidatesPage(
            scope, runnableVersionIds, { after, size: Math.min(500, candidateBudget - collected) },
          )
          retirementCandidates.push(...page.rows as unknown as Candidate[])
          collected += page.rows.length
          after = page.next
        } while (after !== null && collected < candidateBudget)
        hasMore ||= after !== null

        after = null
        collected = 0
        do {
          const page = await listDueAgentSessionsPage(
            scope, runnableVersionIds, DUE_SESSION_SOURCE_ENTITY_TYPES, cutoff.configured,
            { after, size: Math.min(500, candidateBudget - collected) },
          )
          dueSessions.push(...page.rows as unknown as Candidate[])
          collected += page.rows.length
          after = page.next
        } while (after !== null && collected < candidateBudget)
        hasMore ||= after !== null
      }),
    )
  }

  if (input.tenantId) {
    await loadTenantDiscovery(input.tenantId)
  } else {
    for (const tenantId of await listTenantsWithWork('employee_sessions')) await loadTenantDiscovery(tenantId)
  }
  // UTC microsecond tokens preserve database ordering across tenant pages; ID settles exact ties.
  const compareCandidates = (left: Candidate, right: Candidate) =>
    left.ordering_token < right.ordering_token ? -1 : left.ordering_token > right.ordering_token ? 1
      : left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  retirementCandidates.sort(compareCandidates)
  dueSessions.sort(compareCandidates)
  const sessions: DueSessionRow[] = []
  const selectedSessionIds = new Set<string>()
  for (const candidate of retirementCandidates) {
    if (selectedSessionIds.has(candidate.id)) continue
    selectedSessionIds.add(candidate.id)
    const { ordering_token: _order, ...row } = candidate
    sessions.push({ ...row, taskWakeRetirementCandidate: true })
  }
  for (const dueSession of dueSessions) {
    if (selectedSessionIds.has(dueSession.id)) continue
    selectedSessionIds.add(dueSession.id)
    const { ordering_token: _order, ...row } = dueSession
    if (!cutoff.configured) delete row.source_human_activity_at
    sessions.push(row)
  }
  hasMore ||= sessions.length > limit
  sessions.length = Math.min(sessions.length, limit)
  if (cutoff.configured) {
    for (const session of sessions) {
      if (
        session.session_type !== 'research' ||
        session.source_entity_type !== 'agent_subprocess_dispatch'
      ) {
        continue
      }

      // Recheck the immutable source binding for this selected child as a tenant worker
      // before using the parent run's timestamp as cutoff authority.
      const parentRun = await runWithDatabaseTenantContext(
        {
          tenantId: session.tenant_id,
          userId: null,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        () =>
          readTriggerSessionRepository(session.tenant_id, db, scope =>
            getTriggerSubprocessParentRun(scope, session.source_entity_id, session.id),
          )
      )

      // Missing or mismatched lineage stays null and therefore fails the configured cutoff.
      session.source_human_activity_at = parentRun?.started_at ?? null
    }
  }

  return { rows: sessions, hasMore }
}

/** Compatibility entry point; runtime reporting uses the page summary below. */
export async function loadDueSessions(
  db: Db,
  input: AgentTriggerHeartbeatInput,
  cutoff: RuntimeReentryCutoff = runtimeReentryCutoff(),
): Promise<DueSessionRow[]> {
  return (await loadDueSessionPage(db, input, cutoff)).rows
}

export async function enqueueDueSession(params: {
  db: Db
  session: DueSessionRow
  releaseSha?: string
}): Promise<AgentTriggerDispatchResult> {
  // Use the immutable runtime build identity already published by Core; never invent a separate
  // environment switch for release-scoped claim fences.
  const releaseSha = params.releaseSha ?? getRuntimeBuildMetadata().build_commit
  // The scheduler selected this exact session from its platform-wide scan. Establish the
  // session tenant before opening the transaction so Task mandate RLS can validate the due pin.
  const prepared = await runWithDatabaseTenantContext(
    {
      tenantId: params.session.tenant_id,
      userId: null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    async () => {
      if (params.session.source_entity_type === 'chat_thread') {
        const binding = await readProactiveBinding(params.db, params.session.tenant_id, params.session.source_entity_id)
        if (binding) {
          const receipt = await runWithDatabaseTenantContext({ tenantId: params.session.tenant_id,
            userId: binding.userId, tenantRole: 'worker', isPlatformAdmin: false }, () =>
            new ProactiveService(params.db).tickWake(params.session.tenant_id, binding.userId))
          return { taskId: params.session.source_entity_id, triggerId: params.session.id,
            selectedVersionId: params.session.agent_loop_version, dispatched: receipt.status === 'queued',
            skippedReason: receipt.status === 'queued' ? null : receipt.status, actorId: binding.settings.agent_id,
            actorType: 'agent' as const, runResult: null }
        }
      }
      return params.db.transaction().execute(async (trx) => {
        // Lock only for the durable decision. Redis publication happens after commit so a rolled-back
        // DB decision cannot leak a visible job and a slow queue cannot hold the session row lock.
        const observed = await getAgentSession({ tenantId: params.session.tenant_id, trx }, params.session.id)
        const skipped = (reason: string): AgentTriggerDispatchResult => ({
          taskId: params.session.source_entity_id,
          triggerId: params.session.id,
          selectedVersionId: params.session.agent_loop_version,
          dispatched: false,
          skippedReason: reason,
          actorId: params.session.assigned_agent_id,
          actorType: 'agent',
          runResult: null,
        })
        const now = new Date()
        const taskWakeRetirementCandidate = params.session.taskWakeRetirementCandidate === true
        const mayHaveTaskDueWake = Boolean(
          observed?.session_type === 'task' &&
          observed.source_entity_type === 'task' &&
          (await trx
            .selectFrom('agent_session_pending_event')
            .select('id')
            .where('tenant_id', '=', params.session.tenant_id)
            .where('session_id', '=', params.session.id)
            .where('event_type', '=', 'session.task_due_wake')
            .where('processed_at', 'is', null)
            .limit(1)
            .executeTakeFirst())
        )
        let lockedTaskDueSource: TaskDueWakeSourceVersion | null = null
        let lockedTaskSourceIsTerminal = false
        if (observed?.session_type === 'task' && observed.source_entity_type === 'task') {
          const task = await trx
            .selectFrom('task')
            .select([
              'id',
              'tenant_id',
              'assigned_agent_id',
              'agent_loop_version',
              'status',
              'control_state',
              'deleted_at',
              sql<string | null>`due_date::text`.as('due_date_token'),
              sql<string>`ai_assignment_version::text`.as('assignment_version'),
              sql<string>`updated_at::text`.as('task_updated_at_token'),
            ])
            .where('tenant_id', '=', params.session.tenant_id)
            .where('id', '=', observed.source_entity_id)
            .forUpdate()
            .executeTakeFirst()
          lockedTaskSourceIsTerminal =
            !task ||
            task.deleted_at != null ||
            task.status === 'done' ||
            task.status === 'cancelled'
          if (task) {
            const mandate =
              mayHaveTaskDueWake && !lockedTaskSourceIsTerminal && task.due_date_token
                ? await trx
                    .selectFrom('task_responsibility_mandate')
                    .select(sql<string>`mandate_version::text`.as('mandate_version'))
                    .where('tenant_id', '=', params.session.tenant_id)
                    .where('task_id', '=', task.id)
                    .forUpdate()
                    .executeTakeFirst()
                : undefined
            if (
              task.deleted_at === null &&
              task.status !== 'done' &&
              task.status !== 'cancelled' &&
              task.control_state === 'active' &&
              task.assigned_agent_id === observed.agent_id &&
              task.agent_loop_version === observed.agent_loop_version &&
              task.due_date_token
            ) {
              lockedTaskDueSource = {
                taskId: task.id,
                dueDateToken: task.due_date_token,
                assignmentVersion: task.assignment_version,
                mandateVersion: mandate?.mandate_version ?? null,
                taskUpdatedAtToken: task.task_updated_at_token,
              }
            }
          }
        }

        let current = await lockAgentSessionForTrigger({ tenantId: params.session.tenant_id, trx }, params.session.id)
        if (!current) return skipped('session_no_longer_due')
        if (
          observed &&
          (current.session_type !== observed.session_type ||
            current.source_entity_type !== observed.source_entity_type ||
            current.source_entity_id !== observed.source_entity_id ||
            current.agent_id !== observed.agent_id ||
            current.agent_loop_version !== observed.agent_loop_version)
        ) {
          return skipped('session_source_changed')
        }
        if (
          observed?.session_type === 'task' &&
          observed.source_entity_type === 'task' &&
          lockedTaskSourceIsTerminal
        ) {
          await retireFinalTaskSessionWakeCauses({
            db: trx,
            tenantId: current.tenant_id,
            sessionId: current.id,
            at: now,
          })
          return skipped('task_source_terminal')
        }
        if (await closeScheduledWakeOfEndedSession(trx, current, now)) {
          return skipped('session_no_longer_due')
        }
        if (current.source_entity_type === 'task' && current.session_type === 'task') {
          const refusal = await findStartRefusal(trx, {
            tenantId: current.tenant_id, agentId: current.agent_id, taskId: current.source_entity_id,
          })
          // External employees never run here. A temporary block can lift without a task edit.
          if (refusal === 'external_harness') {
            await retireFinalTaskSessionWakeCauses({ db: trx, tenantId: current.tenant_id, sessionId: current.id, at: now })
            return skipped('session_no_longer_due')
          }
          if (refusal) return skipped(refusal)
        }
        if (taskWakeRetirementCandidate) {
          if (current.session_type !== 'task' || current.source_entity_type !== 'task') {
            return skipped('session_source_changed')
          }
          return skipped('task_source_still_active')
        }
        if (mayHaveTaskDueWake && current.session_type === 'task') {
          const dueRows = await trx
            .selectFrom('agent_session_pending_event')
            .select(['id', 'event_payload', 'created_at'])
            .where('tenant_id', '=', current.tenant_id)
            .where('session_id', '=', current.id)
            .where('event_type', '=', 'session.task_due_wake')
            .where('processed_at', 'is', null)
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .forUpdate()
            .execute()
          const staleRows = [] as typeof dueRows
          let retainedSourceCause = false
          for (const row of dueRows) {
            const payload = isRecord(row.event_payload) ? row.event_payload : {}
            if (!taskDueWakeBusinessSourceMatches(payload, lockedTaskDueSource)) {
              staleRows.push(row)
              continue
            }
            if (retainedSourceCause) {
              staleRows.push(row)
              continue
            }
            retainedSourceCause = true
            if (!taskDueWakeSourceMatches(payload, lockedTaskDueSource)) {
              const rebound = await trx
                .updateTable('agent_session_pending_event')
                .set({
                  event_payload: withTaskDueWakeSourceObservation(
                    payload,
                    lockedTaskDueSource!,
                    now
                  ),
                })
                .where('tenant_id', '=', current.tenant_id)
                .where('session_id', '=', current.id)
                .where('id', '=', row.id)
                .where('processed_at', 'is', null)
                .returning('id')
                .executeTakeFirst()
              if (!rebound)
                throw new Error('Task due wake observation lost its dispatch rebind fence.')
            }
          }
          for (const row of staleRows) {
            const payload = isRecord(row.event_payload) ? row.event_payload : {}
            const updated = await trx
              .updateTable('agent_session_pending_event')
              .set({
                processed_at: now,
                disposition: 'superseded',
                event_payload: {
                  ...payload,
                  session_wake_cause_supersession: {
                    superseded_at: now.toISOString(),
                    reason: taskDueWakeSourceFromPayload(payload)
                      ? 'task_due_business_source_changed'
                      : 'legacy_task_due_source_unpinned',
                  },
                },
              })
              .where('tenant_id', '=', current.tenant_id)
              .where('session_id', '=', current.id)
              .where('id', '=', row.id)
              .where('processed_at', 'is', null)
              .returning('id')
              .executeTakeFirst()
            if (!updated) throw new Error('Stale Task due wake lost its dispatch retirement fence.')
          }
          if (staleRows.length && current.next_recheck_at) {
            const currentNextRecheckAt = current.next_recheck_at
            const earliestRemaining = await loadOldestPendingSessionWakeCause({
              db: trx,
              tenantId: current.tenant_id,
              sessionId: current.id,
            })
            if (
              staleRows.some((row) => {
                const payload = row.event_payload
                if (!isRecord(payload) || !isRecord(payload.session_wake_cause)) return false
                const availableAt = new Date(String(payload.session_wake_cause.available_at))
                return (
                  Number.isFinite(availableAt.getTime()) &&
                  availableAt.getTime() === currentNextRecheckAt.getTime()
                )
              })
            ) {
              const nextAt = earliestRemaining?.availableAt ?? null
              const updatedSession = await updateAgentSessionTriggerSchedule(
                { tenantId: current.tenant_id, trx }, current.id, nextAt,
                new Date(Math.max(now.getTime(), current.updated_at.getTime() + 1)),
              )
              if (!updatedSession)
                throw new Error('Stale Task due schedule lost its dispatch fence.')
              current = updatedSession
            }
          }
        }
        if (!current.next_recheck_at || current.next_recheck_at > now) {
          return skipped('session_no_longer_due')
        }
        if (
          current.source_entity_type === 'task' &&
          (await hasFinalTaskResultWithoutNewInput({
            db: trx,
            tenantId: current.tenant_id,
            taskId: current.source_entity_id,
            sessionId: current.id,
          }))
        ) {
          await retireFinalTaskSessionWakeCauses({
            db: trx,
            tenantId: current.tenant_id,
            sessionId: current.id,
            at: now,
          })
          return skipped('task_final_result_waiting_for_input')
        }
        if (
          await hasUnfinishedActiveSessionRun(
            trx,
            params.session.tenant_id,
            params.session.id,
            current.active_run_id
          )
        ) {
          return skipped('active_run_unfinished')
        }
        const leader = await loadOldestDueSessionWakeCause({
          db: trx,
          tenantId: params.session.tenant_id,
          sessionId: params.session.id,
          now,
          releaseSha,
          forUpdate: true,
        })
        if (current.session_type === 'routine' && !leader?.saraDecisionNotificationId) return skipped('session_source_changed')
        if (leader?.blockedForRelease) {
          return skipped('pre_run_claim_fenced')
        }
        if (!leader && current.session_type === 'chat' && current.source_entity_type === 'chat_thread') {
          // Legacy next_recheck_at-only Chat timers have no source that can authorize a
          // requester. Do not republish them forever into the two interactive worker slots.
          // Retain every pending cause, including a future verified continuation's schedule.
          const pending = await loadOldestPendingSessionWakeCause({
            db: trx, tenantId: current.tenant_id, sessionId: current.id,
          })
          await parkUnauthenticatedChatTimerForTrigger(
            { tenantId: current.tenant_id, trx }, current.id, pending?.availableAt ?? null, Boolean(pending), now,
          )
          await trx.insertInto('agent_session_event').values({
            id: crypto.randomUUID(), tenant_id: current.tenant_id, session_id: current.id, run_id: null,
            event_type: 'session.force_yield', created_at: now,
            event_payload: { reason: 'chat_timer_requester_unavailable',
              message: 'This automatic follow-up has no verified requesting user. Send a new message to continue; pending follow-ups remain scheduled.',
              next_recheck_at: pending?.availableAt.toISOString() ?? null },
          }).execute()
          return skipped('chat_timer_requester_unavailable')
        }
        // A repeated heartbeat must retain the same claim while an earlier queue publication is
        // pending. Do not advance session_version here: open waits use it as an OCC fence, and a Redis
        // publication failure must not invalidate them before any new run has actually started.
        const claimed =
          current.lock_status === 'processing'
            ? current
            : await claimDueAgentSessionForTrigger(
                { tenantId: current.tenant_id, trx }, current.id,
                new Date(Math.max(now.getTime(), current.updated_at.getTime() + 1)),
              )
        const session: DueSessionRow = {
          ...params.session,
          session_type: claimed.session_type as DueSessionRow['session_type'],
          source_entity_type: claimed.source_entity_type as DueSessionRow['source_entity_type'],
          source_entity_id: claimed.source_entity_id,
          assigned_agent_id: claimed.agent_id,
          agent_loop_version: claimed.agent_loop_version,
          status: claimed.status,
          updated_at: claimed.updated_at,
          next_recheck_at: claimed.next_recheck_at!,
          session_version: claimed.session_version,
          active_run_id: claimed.active_run_id,
        }
        const queueJobId = buildDueSessionQueueJobId(session, leader?.causeId)

        return {
          session,
          queueJobId,
          causeId: leader?.causeId ?? null,
          taskDueSource: leader?.taskDueSource,
        }
      })
    }
  )
  if ('dispatched' in prepared) return prepared

  // The due cause (or legacy next_recheck_at) remains durable if queue publication fails. The
  // next heartbeat rechecks current authority and republishes the same stable job identity.
  if (
    prepared.causeId &&
    !(await isSessionWakeCausePending(
      params.db,
      prepared.session.tenant_id,
      prepared.session.id,
      prepared.causeId
    ))
  ) {
    return {
      taskId: prepared.session.source_entity_id,
      triggerId: prepared.session.id,
      selectedVersionId: prepared.session.agent_loop_version,
      dispatched: false,
      skippedReason: 'wake_cause_already_consumed',
      actorId: prepared.session.assigned_agent_id,
      actorType: 'agent',
      runResult: null,
    }
  }
  const queuedJobId = await enqueueAiEmployeeRun({
    ...buildDueSessionRunRequest(
      prepared.session,
      prepared.queueJobId,
      prepared.causeId,
      prepared.taskDueSource
    ),
    ...(prepared.causeId
      ? {
          completedWakeCause: {
            db: params.db,
            tenantId: prepared.session.tenant_id,
            sessionId: prepared.session.id,
            causeId: prepared.causeId,
          },
        }
      : {}),
  })
  return {
    taskId: prepared.session.source_entity_id,
    triggerId: prepared.session.id,
    selectedVersionId: prepared.session.agent_loop_version,
    dispatched: true,
    skippedReason: null,
    actorId: prepared.session.assigned_agent_id,
    actorType: 'agent',
    runResult: null,
    queuedJobId,
  }
}

export function buildDueSessionRunRequest(
  session: DueSessionRow,
  queueJobId: string,
  causeId: string | null = null,
  taskDueSource?: TaskDueWakeSourceVersion
) {
  if (!session.next_recheck_at) {
    throw new Error('Cannot dispatch an AI employee session without a scheduled recheck.')
  }
  const source = resolveCanonicalAiEmployeeSourceTuple({
    sessionType: session.session_type,
    sourceEntityType: session.source_entity_type,
  })
  if (!source) {
    throw new Error('AI_EMPLOYEE_SOURCE_TUPLE_INVALID: due session source discriminators conflict')
  }

  return {
    tenantId: session.tenant_id,
    taskId: session.source_entity_type === 'task' ? session.source_entity_id : null,
    sessionType: source.sessionType,
    sourceType: source.sourceType,
    sourceEntityType: source.sourceEntityType,
    sourceEntityId: session.source_entity_id,
    agentId: session.assigned_agent_id ?? '',
    versionId: session.agent_loop_version,
    triggerId: session.id,
    reason: 'scheduled_recheck',
    queueJobId,
    chatThreadId: session.source_entity_type === 'chat_thread' ? session.source_entity_id : null,
    choreId: session.source_entity_type === 'ai_chore' ? session.source_entity_id : null,
    scheduledWakeClaim: {
      sessionId: session.id,
      causeId,
      nextRecheckAt: session.next_recheck_at.toISOString(),
      sessionVersion: session.session_version,
      updatedAt: session.updated_at.toISOString(),
      ...(taskDueSource ? { taskDueSource } : {}),
    } satisfies ScheduledWakeClaim,
  }
}

/** Only a committed, still-untouched human handover may skip first-observation debounce.
 * This is not an API override or another executor. Actor, WaitRequest, snapshot, daily budget,
 * worker lease/version and queue deduplication remain owned by the normal task trigger below. */
export async function dispatchCommittedWorkCaptureHandover(input: {
  tenantId: string; taskId: string
}, db: Db = getDatabase()): Promise<AgentTriggerDispatchResult | null> {
  const task = await db.selectFrom('task as task')
    .leftJoin('user_profiles as creator', join => join
      .onRef('creator.id', '=', 'task.created_by_user_profile_id').onRef('creator.tenant_id', '=', 'task.tenant_id'))
    .select(['task.id', 'task.tenant_id', 'task.assigned_agent_id', 'task.agent_loop_version',
      'task.updated_at', 'task.deleted_at', 'task.work_capture_handover', 'creator.user_id as creator_user_id'])
    .where('task.id', '=', input.taskId).where('task.tenant_id', '=', input.tenantId).executeTakeFirst()
  const object = (value: unknown): Record<string, unknown> | null => value !== null &&
    typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  const origin = object(task?.work_capture_handover)
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
  if (!task || task.deleted_at !== null || !task.assigned_agent_id || !task.creator_user_id ||
      !origin || origin.touched !== false || typeof origin.capture_id !== 'string' || !uuid.test(origin.capture_id) ||
      typeof origin.request_id !== 'string' || !uuid.test(origin.request_id)) return null
  const capture = await db.selectFrom('work_capture').select(['tenant_id', 'owner_user_id', 'state',
    'destination_task_id', 'deleted_at', 'archived_at', 'handover_history'])
    .where('id', '=', origin.capture_id).where('tenant_id', '=', input.tenantId).executeTakeFirst()
  if (!capture || capture.owner_user_id !== task.creator_user_id || capture.state !== 'handed_over' ||
      capture.destination_task_id !== task.id || capture.deleted_at !== null || capture.archived_at !== null ||
      !Array.isArray(capture.handover_history)) return null
  const accepted = capture.handover_history.flatMap(entry => {
    const receipt = object(object(entry)?.receipt)
    return receipt?.request_id === origin.request_id ? [receipt] : []
  })
  if (accepted.length !== 1) return null
  const receipt = accepted[0]!, destination = object(receipt.task), recipient = object(receipt.recipient)
  if (destination?.id !== task.id || recipient?.kind !== 'agent' || recipient.id !== task.assigned_agent_id ||
      receipt.undone_at !== null) return null
  const cutoff = runtimeReentryCutoff()
  const candidate = (await loadCandidateTasks(db, { tenantId: input.tenantId, limit: 1 }, cutoff, task.id))[0]
  if (!candidate || candidate.updated_at.getTime() !== task.updated_at.getTime() ||
      candidate.assigned_agent_id !== task.assigned_agent_id ||
      candidate.agent_loop_version !== task.agent_loop_version ||
      runtimeReentryCutoffSkipReason(candidate.latest_human_activity_at, cutoff)) return null
  // No actor override, self-authored bypass, last-dispatch bypass, alternative reason or job ID.
  return processOneTask(db, candidate, { bypassDebounce: true, verifiedWorkCaptureHandover: true })
}

/** Immediately observe only an unchanged task created by its sole human author. */
export async function dispatchCommittedHumanTask(input: {
  tenantId: string; taskId: string
}, db: Db = getDatabase()): Promise<AgentTriggerDispatchResult | null> {
  const task = await db.selectFrom('task as task')
    .leftJoin('user_profiles as creator', join => join
      .onRef('creator.id', '=', 'task.created_by_user_profile_id').onRef('creator.tenant_id', '=', 'task.tenant_id'))
    .select(['task.id', 'task.tenant_id', 'task.assigned_agent_id', 'task.agent_loop_version',
      'task.updated_at', 'task.deleted_at', 'task.work_capture_handover', 'creator.user_id as creator_user_id'])
    .where('task.id', '=', input.taskId).where('task.tenant_id', '=', input.tenantId).executeTakeFirst()
  if (!task || task.deleted_at !== null || !task.assigned_agent_id || !task.creator_user_id ||
      task.work_capture_handover != null) return null
  const cutoff = runtimeReentryCutoff()
  const candidate = (await loadCandidateTasks(db, { tenantId: input.tenantId, limit: 1 }, cutoff, task.id))[0]
  if (!candidate || candidate.updated_at.getTime() !== task.updated_at.getTime() ||
      candidate.assigned_agent_id !== task.assigned_agent_id ||
      candidate.agent_loop_version !== task.agent_loop_version ||
      runtimeReentryCutoffSkipReason(candidate.latest_human_activity_at, cutoff) ||
      await resolveHeartbeatTriggerActor(db, candidate) !== task.creator_user_id) return null
  return processOneTask(db, candidate, { bypassDebounce: true, verifiedImmediateStart: true })
}

async function processOneTask(
  db: Db,
  task: TaskRow,
  options: {
    actorOverride?: TaskActorRow | null
    bypassDebounce?: boolean
    verifiedWorkCaptureHandover?: true
    verifiedImmediateStart?: true
    bypassSelfAuthored?: boolean
    bypassLastDispatchCheck?: boolean
    dispatchReason?: string
    queueJobId?: string
  } = {}
): Promise<AgentTriggerDispatchResult> {
  const actor =
    options.actorOverride === undefined
      ? (await loadLatestTaskActors(db, [task])).get(task.id) ?? null
      : options.actorOverride
  let existing = await loadTriggerRow(
    db,
    task.tenant_id,
    task.id,
    task.assigned_agent_id ?? '',
    task.agent_loop_version
  )
  const openSessionWait = await readTriggerSessionRepository(task.tenant_id, db, scope =>
    getOpenTaskSessionWaitForTrigger(scope, task),
  )
  if (openSessionWait) {
    // WaitRequest is authoritative for a parked session. A normal task snapshot observation must
    // not bypass its resume token/OCC transition and re-acquire compute early.
    return {
      taskId: task.id,
      triggerId: existing?.id ?? '',
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'session_wait_open',
      actorId: actor?.actor_id ?? null,
      actorType: actor?.actor_type ?? null,
      runResult: null,
    }
  }
  const now = new Date()

  if (!existing) {
    existing = await upsertTriggerRow({
      db,
      tenantId: task.tenant_id,
      task,
      actor,
      existing: null,
      stableHeartbeatCount: 0,
      lastDispatchedAt: null,
      lastDispatchReason: 'observed',
    })
    if (!options.verifiedWorkCaptureHandover && !options.verifiedImmediateStart) return {
      taskId: task.id,
      triggerId: existing.id,
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'first_observation',
      actorId: actor?.actor_id ?? null,
      actorType: actor?.actor_type ?? null,
      runResult: null,
    }
  }

  const session = await readTriggerSessionRepository(task.tenant_id, db, scope =>
    getTaskSessionSnapshotForTrigger(scope, task),
  )
  const needsSnapshotHash =
    session?.status === 'failed' &&
    session.decision_state !== 'cancelled_by_user' &&
    session.last_task_snapshot_at !== null &&
    session.last_task_snapshot_hash !== null
  const currentSnapshotHash = needsSnapshotHash ? await loadCurrentTaskSnapshotHash(db, task) : null
  if (
    isUnchangedTerminalTaskSnapshot({
      session: session ?? null,
      taskUpdatedAt: task.updated_at,
      currentSnapshotHash,
    })
  ) {
    if (
      existing.last_dispatch_reason !== 'terminal_session_snapshot_unchanged' ||
      existing.last_seen_task_updated_at.getTime() !== task.updated_at.getTime()
    ) {
      await upsertTriggerRow({
        db,
        tenantId: task.tenant_id,
        task,
        actor,
        existing,
        stableHeartbeatCount: 0,
        lastDispatchedAt: existing.last_dispatched_at,
        lastDispatchReason: 'terminal_session_snapshot_unchanged',
      })
    }
    return {
      taskId: task.id,
      triggerId: existing.id,
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'terminal_session_snapshot_unchanged',
      actorId: actor?.actor_id ?? null,
      actorType: actor?.actor_type ?? null,
      runResult: null,
    }
  }

  const sameSnapshot = existing.last_seen_task_updated_at.getTime() === task.updated_at.getTime()
  const actorId = actor?.actor_id ?? null
  const actorType = actor?.actor_type ?? null
  const observedActorId = actorId ?? existing.last_observed_actor_id
  const recentSelfMutation = await verifyRecentSelfMutation(
    db,
    task.tenant_id,
    task.id,
    task.assigned_agent_id,
    task.updated_at,
    actor
  )
  const latestComment =
    task.status === 'review' ? await loadLatestTaskCommentActor(db, task.tenant_id, task.id) : null
  const latestCommentCreatedAtMs = latestComment?.created_at.getTime() ?? null
  const actorCreatedAtMs = actor?.created_at?.getTime() ?? null
  const taskUpdatedAtMs = task.updated_at.getTime()
  const existingSnapshotMs = existing.last_seen_task_updated_at.getTime()
  const hasNewerAuditActorThanLatestComment = Boolean(
    latestCommentCreatedAtMs !== null &&
    actorCreatedAtMs !== null &&
    actorCreatedAtMs > latestCommentCreatedAtMs + COMMENT_TASK_UPDATE_SKEW_MS
  )
  const latestCommentIsSelfAuthored = Boolean(
    latestComment?.author_agent_id &&
    latestComment.author_agent_id === task.assigned_agent_id &&
    !hasNewerAuditActorThanLatestComment &&
    latestCommentCreatedAtMs !== null &&
    latestCommentCreatedAtMs >= existingSnapshotMs - COMMENT_TASK_UPDATE_SKEW_MS &&
    Math.abs(taskUpdatedAtMs - latestCommentCreatedAtMs) <= COMMENT_TASK_UPDATE_SKEW_MS
  )
  const isSelfAuthored =
    recentSelfMutation ||
    Boolean(
      task.assigned_agent_id &&
      ((latestCommentIsSelfAuthored && task.status === 'review') ||
        existing.last_observed_actor_id === task.assigned_agent_id ||
        (observedActorId && observedActorId === task.assigned_agent_id)) &&
      actor?.created_at &&
      (latestCommentIsSelfAuthored ||
        actor.created_at.getTime() >= existing.first_seen_at.getTime())
    )

  if (latestCommentIsSelfAuthored && task.status === 'review') {
    const updated = await upsertTriggerRow({
      db,
      tenantId: task.tenant_id,
      task,
      actor,
      existing,
      stableHeartbeatCount: 0,
      lastDispatchedAt: existing.last_dispatched_at,
      lastDispatchReason: 'self_review_comment_ignored',
    })
    return {
      taskId: task.id,
      triggerId: updated.id,
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'self_authored_review_comment',
      actorId: latestComment?.author_agent_id ?? null,
      actorType: 'agent',
      runResult: null,
    }
  }

  if (!options.bypassDebounce && !sameSnapshot) {
    const updated = await upsertTriggerRow({
      db,
      tenantId: task.tenant_id,
      task,
      actor,
      existing,
      stableHeartbeatCount: 0,
      lastDispatchedAt: null,
      lastDispatchReason: 'observed_change',
    })
    return {
      taskId: task.id,
      triggerId: updated.id,
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'debouncing_change',
      actorId,
      actorType,
      runResult: null,
    }
  }

  if (!options.bypassSelfAuthored && isSelfAuthored) {
    const updated = await upsertTriggerRow({
      db,
      tenantId: task.tenant_id,
      task,
      actor,
      existing,
      stableHeartbeatCount: 0,
      lastDispatchedAt: existing.last_dispatched_at,
      lastDispatchReason: 'self_update_ignored',
    })
    return {
      taskId: task.id,
      triggerId: updated.id,
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'self_authored_update',
      actorId,
      actorType,
      runResult: null,
    }
  }

  if (
    !options.bypassLastDispatchCheck &&
    existing.last_dispatched_at &&
    (await hasDurableTaskWakeReceipt(db, task, existing.last_dispatched_at, currentSnapshotHash))
  ) {
    return {
      taskId: task.id,
      triggerId: existing.id,
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'already_dispatched_for_snapshot',
      actorId,
      actorType,
      runResult: null,
    }
  }

  const marked = await upsertTriggerRow({
    db,
    tenantId: task.tenant_id,
    task,
    actor,
    existing,
    stableHeartbeatCount: existing.stable_heartbeat_count,
    lastDispatchedAt: existing.last_dispatched_at,
    lastDispatchReason: options.dispatchReason ?? 'dispatch_attempting',
  })

  let runnableVersionId: RunnableAgentLoopVersionId
  try {
    runnableVersionId = resolveRunnableAgentLoopVersionId(task.agent_loop_version)
  } catch {
    return {
      taskId: task.id,
      triggerId: marked.id,
      selectedVersionId: task.agent_loop_version,
      dispatched: false,
      skippedReason: 'unregistered_version',
      actorId,
      actorType,
      runResult: null,
    }
  }

  try {
    if (
      await reportTaskDailyRunLimitReached({
        db,
        tenantId: task.tenant_id,
        taskId: task.id,
        agentId: task.assigned_agent_id ?? '',
      })
    ) {
      await db
        .updateTable('ai_employee_task_trigger')
        .set({ last_dispatch_reason: 'daily_run_limit_reached', updated_at: new Date() })
        .where('id', '=', marked.id)
        .execute()
      return {
        taskId: task.id,
        triggerId: marked.id,
        selectedVersionId: runnableVersionId,
        dispatched: false,
        skippedReason: 'daily_run_limit_reached',
        actorId,
        actorType,
        runResult: null,
      }
    }
    const queueJobId =
      options.queueJobId ||
      buildTaskQueueJobId(task, options.dispatchReason ?? 'heartbeat_stable_snapshot')
    const triggerActorUserId = await resolveHeartbeatTriggerActor(db, task)
    const queuedJobId = await enqueueAiEmployeeRun({
      tenantId: task.tenant_id,
      taskId: task.id,
      triggerActorUserId,
      sessionType: 'task',
      sourceType: 'task',
      sourceEntityType: 'task',
      sourceEntityId: task.id,
      agentId: task.assigned_agent_id ?? '',
      versionId: runnableVersionId,
      triggerId: marked.id,
      reason: options.dispatchReason ?? 'heartbeat_stable_snapshot',
      queueJobId,
    })

    await db
      .updateTable('ai_employee_task_trigger')
      .set({
        // Preserve the first durable cause timestamp while recovering a lost queue job. This lets
        // a run started by any idempotent re-enqueue prove consumption of the original wake.
        last_dispatched_at: existing.last_dispatched_at ?? now,
        last_dispatch_reason: `queued:${options.dispatchReason ?? 'heartbeat_stable_snapshot'}`,
        updated_at: new Date(),
      })
      .where('id', '=', marked.id)
      .execute()

    return {
      taskId: task.id,
      triggerId: marked.id,
      selectedVersionId: runnableVersionId,
      dispatched: true,
      skippedReason: null,
      actorId,
      actorType,
      runResult: null,
      queuedJobId,
    }
  } catch (error) {
    await db
      .updateTable('ai_employee_task_trigger')
      .set({
        last_dispatch_reason: 'dispatch_failed:error',
        last_dispatched_at: null,
        updated_at: new Date(),
      })
      .where('id', '=', marked.id)
      .execute()
    throw error
  }
}

async function processAiEmployeeHeartbeatPage(
  input: AgentTriggerHeartbeatInput = {}
): Promise<{ results: AgentTriggerDispatchResult[]; nextTaskCursor: string | null; taskCandidates: number; taskSafetyCandidates: number; dueSessionHasMore: boolean }> {
  const db = getDatabase()
  const cutoff = runtimeReentryCutoff()
  const dueSessionPage = await loadDueSessionPage(db, input, cutoff)
  const dueSessions = dueSessionPage.rows
  const limit = input.limit ?? 50
  let tasks: TaskRow[]
  let taskSafetyCandidates = 0
  let nextTaskCursor: string | null
  if (input.taskSafetySweepSeconds !== undefined) {
    const seconds = input.taskSafetySweepSeconds
    if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86400) {
      throw new Error('Task safety sweep interval must be between 60 and 86400 seconds')
    }
    // Persist continuation and schedule in the existing lane cursor, surviving worker restarts.
    // Legacy UUID cursors continue their current sweep; a short page no longer resets the cursor.
    let state: { after: string | null; next: number; active: boolean } = {
      after: input.taskCursor ?? null, next: 0, active: true,
    }
    if (input.taskCursor?.startsWith('task-v1:')) {
      state = JSON.parse(input.taskCursor.slice(8))
      if (!state || (state.after !== null && !/^[0-9a-f-]{36}$/i.test(state.after)) ||
          !Number.isFinite(state.next) || typeof state.active !== 'boolean') {
        throw new Error('Invalid task safety sweep cursor')
      }
    }
    const changed = await loadCandidateTasks(db, { ...input, taskCursor: null, changedTasksOnly: true }, cutoff)
    let safety: TaskRow[] = []
    if (state.active || Date.now() >= state.next) {
      const after = state.active ? state.after : null
      // Four tasks per idle tick, with complete keyset continuation rather than a hidden limit.
      safety = await loadCandidateTasks(db, { ...input, taskCursor: after, changedTasksOnly: false, limit: 4 }, cutoff)
      state.after = safety.at(-1)?.id ?? state.after
      state.active = safety.length === 4
      if (!state.active) state.next = Date.now() + seconds * 1000
    }
    taskSafetyCandidates = safety.length
    tasks = [...new Map([...changed, ...safety].map(task => [task.id, task])).values()]
    nextTaskCursor = `task-v1:${JSON.stringify(state)}`
  } else {
    tasks = await loadCandidateTasks(db, input, cutoff)
    nextTaskCursor = tasks.length < limit ? null : (tasks[tasks.length - 1]?.id ?? null)
  }
  const results: AgentTriggerDispatchResult[] = []
  const processedKeys = new Set<string>()

  // Scan the existing B bindings with keyset pagination. Not-due/failed B sessions must not
  // disappear from confirmation or diagnostics, and a task-page limit cannot hide a B slot.
  async function* proactiveBindingsForTenant(tenantId: string) {
    let after: string | null = null
    do {
      const page = await runWithDatabaseTenantContext(
        { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
        () => readTriggerSessionRepository(tenantId, db, scope =>
          listProactiveAgentSessionBindingsPage(scope, { after, size: 50 }),
        ),
      )
      for (const binding of page.rows) yield binding
      after = page.next
    } while (after !== null)
  }
  async function* proactiveBindings() {
    if (input.tenantId) {
      yield* proactiveBindingsForTenant(input.tenantId)
    } else {
      for (const tenantId of await listTenantsWithWork('proactive_bindings')) yield* proactiveBindingsForTenant(tenantId)
    }
  }
  for await (const binding of proactiveBindings()) {
      await runWithDatabaseTenantContext({ tenantId: binding.tenant_id, userId: binding.user_id,
        tenantRole: 'worker', isPlatformAdmin: false }, async () => {
        let phase = 'binding_precheck'
        try {
          // Retain the existing runtime cutoff; this scheduler cannot enlarge live execution authority.
          const source = await db.selectFrom('chat_messages').select('created_at')
            .where('thread_id', '=', binding.source_entity_id).where('role', '=', 'user')
            .where('deleted_at', 'is', null).orderBy('created_at', 'desc').executeTakeFirst()
          const activation = (binding.value as { activated_at?: string }).activated_at
          const sourceAt = Math.max(source?.created_at.getTime() ?? 0, activation ? Date.parse(activation) : 0)
          const skipped = listRunnableAgentLoopVersions().some(version => version.id === binding.agent_loop_version)
            ? runtimeReentryCutoffSkipReason(sourceAt ? new Date(sourceAt) : null, cutoff) : 'proactive_loop_not_runnable'
          if (skipped) {
            phase = 'wake_detail_archive'
            const wakeDetailArchive = await archiveProactiveWakeDetails(db, binding.tenant_id)
            await db.insertInto('agent_session_pending_event').values({ id: crypto.randomUUID(),
              tenant_id: binding.tenant_id, session_id: binding.id, event_type: 'proactive.tick',
              dedupe_key: null, merge_key: null,
              event_payload: { decision: 'not_due', reason: skipped, wake_detail_archive: wakeDetailArchive },
              created_at: new Date(), processed_at: new Date(), disposition: 'record_only' }).execute()
            return
          }
          phase = 'tickWake'
          const receipt = await new ProactiveService(db).tickWake(binding.tenant_id, binding.user_id)
          results.push({ taskId: binding.source_entity_id, triggerId: binding.id,
            selectedVersionId: binding.agent_loop_version, dispatched: receipt.status === 'queued',
            skippedReason: receipt.status === 'queued' ? null : receipt.status,
            actorId: binding.agent_id, actorType: 'agent', runResult: null })
        } catch (error) {
          const errorCode = error instanceof OperationError ? error.code : 'PROACTIVE_TICK_FAILED'
          const occurredAt = new Date()
          await db.insertInto('agent_session_pending_event').values({ id: crypto.randomUUID(),
            tenant_id: binding.tenant_id, session_id: binding.id, event_type: 'proactive.tick',
            dedupe_key: null, merge_key: null,
            event_payload: { decision: 'error', phase, error_code: errorCode, at: occurredAt.toISOString() },
            created_at: occurredAt, processed_at: occurredAt, disposition: 'record_only' }).execute()
          console.error('[Proactive tick error]', { session_id: binding.id,
            error: error instanceof Error ? error.message : String(error) })
          results.push({ taskId: binding.source_entity_id, triggerId: binding.id,
            selectedVersionId: binding.agent_loop_version, dispatched: false, skippedReason: 'dispatch_error',
            actorId: binding.agent_id, actorType: 'agent', runResult: null,
            errorMessage: error instanceof Error ? error.message : String(error) })
        }
      })
  }

  for (const dueSession of dueSessions) {
    const cleanupOnly = dueSession.taskWakeRetirementCandidate === true
    if (!dueSession.assigned_agent_id && !cleanupOnly) {
      continue
    }
    const key = cleanupOnly
      ? `task-wake-retirement:${dueSession.id}`
      : buildRuntimeDispatchKey({
          sourceEntityType: dueSession.source_entity_type,
          sourceEntityId: dueSession.source_entity_id,
          agentId: dueSession.assigned_agent_id!,
          agentLoopVersion: dueSession.agent_loop_version,
        })
    if (processedKeys.has(key)) {
      continue
    }
    processedKeys.add(key)
    const cutoffSkip = cleanupOnly
      ? null
      : runtimeReentryCutoffSkipReason(dueSession.source_human_activity_at, cutoff)
    if (cutoffSkip) {
      results.push({
        taskId: dueSession.source_entity_id,
        triggerId: dueSession.id,
        selectedVersionId: dueSession.agent_loop_version,
        dispatched: false,
        skippedReason: cutoffSkip,
        actorId: dueSession.assigned_agent_id,
        actorType: 'agent',
        runResult: null,
      })
      continue
    }
    try {
      const result = await enqueueDueSession({
        db,
        session: dueSession,
      })
      results.push(result)
    } catch (error) {
      results.push({
        taskId: dueSession.source_entity_id,
        triggerId: '',
        selectedVersionId: dueSession.agent_loop_version,
        dispatched: false,
        skippedReason: 'dispatch_error',
        actorId: null,
        actorType: null,
        runResult: null,
        errorMessage: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const taskDispatchCandidates = tasks.flatMap(task => {
    if (!task.assigned_agent_id) {
      return []
    }
    const key = buildRuntimeDispatchKey({
      sourceEntityType: 'task',
      sourceEntityId: task.id,
      agentId: task.assigned_agent_id,
      agentLoopVersion: task.agent_loop_version,
    })
    if (processedKeys.has(key)) {
      return []
    }
    return [{
      task,
      key,
      cutoffSkip: runtimeReentryCutoffSkipReason(task.latest_human_activity_at, cutoff),
    }]
  })
  let latestTaskActors: Promise<Map<string, TaskActorRow>> | undefined
  for (const { task, key, cutoffSkip } of taskDispatchCandidates) {
    if (processedKeys.has(key)) {
      continue
    }
    if (cutoffSkip) {
      processedKeys.add(key)
      results.push({
        taskId: task.id,
        triggerId: '',
        selectedVersionId: task.agent_loop_version,
        dispatched: false,
        skippedReason: cutoffSkip,
        actorId: task.assigned_agent_id,
        actorType: 'agent',
        runResult: null,
      })
      continue
    }
    try {
      try {
        await ensureTaskDueDateWake({ db, task, cutoff })
      } catch (error) {
        results.push({
          taskId: task.id,
          triggerId: '',
          selectedVersionId: task.agent_loop_version,
          dispatched: false,
          skippedReason: 'due_wake_schedule_error',
          actorId: task.assigned_agent_id,
          actorType: 'agent',
          runResult: null,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
      }
      // Share the audit read while keeping its failure in the per-task dispatch error path.
      latestTaskActors ??= loadLatestTaskActors(
        db,
        taskDispatchCandidates.filter(candidate => !candidate.cutoffSkip).map(candidate => candidate.task)
      )
      const actor = (await latestTaskActors).get(task.id) ?? null
      const result = await processOneTask(db, task, { actorOverride: actor })
      processedKeys.add(key)
      results.push(result)
    } catch (error) {
      processedKeys.add(key)
      results.push({
        taskId: task.id,
        triggerId: '',
        selectedVersionId: task.agent_loop_version,
        dispatched: false,
        skippedReason: 'dispatch_error',
        actorId: null,
        actorType: null,
        runResult: null,
        errorMessage: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { results, nextTaskCursor, taskCandidates: tasks.length, taskSafetyCandidates, dueSessionHasMore: dueSessionPage.hasMore }
}

export async function processAiEmployeeHeartbeat(
  input: AgentTriggerHeartbeatInput = {}
): Promise<AgentTriggerDispatchResult[]> {
  const page = await processAiEmployeeHeartbeatPage(input)
  return page.results
}

export async function processAiEmployeeRuntimeReentry(
  input: AgentTriggerHeartbeatInput = {}
): Promise<AiEmployeeRuntimeReentryResult> {
  const db = getDatabase()
  const schemaReadiness = await resolveAgentRuntimeSchemaReadiness({ db })
  if (!schemaReadiness.ready) {
    return {
      schemaReadiness,
      stepRecovery: {
        scannedRuns: 0,
        recoveredSteps: 0,
        blockedRuns: [],
        asksRaised: 0,
        outcomes: [],
      },
      waitSweep: {
        scanned: 0,
        timersResolved: 0,
        dependenciesResolved: 0,
        expired: 0,
        sessionsWoken: 0,
      },
      resultDeliverySweep: {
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
      },
      scanned: 0,
      dispatched: 0,
      skipped: 0,
      errors: 0,
      nextTaskCursor: input.taskCursor ?? null,
      taskCandidates: 0,
      taskSafetyCandidates: 0,
      results: [],
    }
  }

  // Replay retained Chat bookkeeping before existing interrupted-step recovery.
  // The canonical recovery component owns exact-tenant and active-run fences.
  const bookkeepingRecovery = await recoverChatRuntimeBookkeeping({ db, tenantId: input.tenantId ?? null })
  if (bookkeepingRecovery.errors) console.error('[Chat bookkeeping] Recovery retained failed groups', {
    event: 'chat_bookkeeping_recovery_failed', errors: bookkeepingRecovery.errors,
  })

  // Recovery and wait consumption are deliberately ordered before normal dispatch. A resume that
  // overtakes step recovery can duplicate a mutation; a dispatch that overtakes wait consumption
  // can bypass the wait's transition token and session-version fence.
  const stepRecovery: StepRecoverySweepResult = {
    hasMore: false, scannedRuns: 0, recoveredSteps: 0, blockedRuns: [], asksRaised: 0, outcomes: [],
  }
  async function recoverTenantSteps(tenantId: string) {
    const recovered = await runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      () => recoverInterruptedAgentRunSteps({ tenantId }),
    )
    stepRecovery.hasMore ||= recovered.hasMore ?? false
    stepRecovery.scannedRuns += recovered.scannedRuns
    stepRecovery.recoveredSteps += recovered.recoveredSteps
    stepRecovery.blockedRuns.push(...recovered.blockedRuns)
    stepRecovery.asksRaised += recovered.asksRaised
    stepRecovery.outcomes.push(...recovered.outcomes)
  }
  if (input.tenantId) {
    await recoverTenantSteps(input.tenantId)
  } else {
    for (const tenantId of await listTenantsWithWork('run_recovery')) await recoverTenantSteps(tenantId)
  }
  const eventFanout = createRuntimeEventDualWriteFanout(db)
  const waitSweep = await processDueAgentSessionWaits(db, {
    tenantId: input.tenantId ?? null,
    limit: input.limit,
    eventFanout,
    onEventFanoutError: createRuntimeEventFanoutErrorReporter('agent_runtime_reentry_wait_sweep'),
  })
  // P07 consumes due/expired waits first. P11 may then deliver a result without resurrecting an
  // already-expired wait, and the single normal dispatcher below sees at most one due session.
  const resultDeliverySweep = await processDueSubprocessResultDeliveries(db, {
    tenantId: input.tenantId ?? null,
    limit: input.limit,
    eventFanout,
    onEventFanoutError: createRuntimeEventFanoutErrorReporter(
      'agent_runtime_reentry_subprocess_result_delivery'
    ),
  })
  // Mailbox delivery is a post-commit optimization plus a durable Heartbeat recovery path. Keep
  // it before normal dispatch so an expired delivery lease cannot be overtaken by another run of
  // the recipient session. The dynamic import keeps the mailbox composition owned by CoreEngine.
  const { processDueMailboxDeliveries } = await import('../coreengine/mailboxPersistencePorts')
  const mailboxDeliverySweep = await processDueMailboxDeliveries(db, {
    tenantId: input.tenantId ?? null,
    limit: input.limit,
  })
  const { results, nextTaskCursor, taskCandidates, taskSafetyCandidates, dueSessionHasMore } = await processAiEmployeeHeartbeatPage(input)
  return {
    schemaReadiness,
    stepRecovery,
    waitSweep,
    resultDeliverySweep,
    scanned: results.length,
    dispatched: results.filter((item) => item.dispatched).length,
    skipped: results.filter((item) => !item.dispatched && item.skippedReason !== 'dispatch_error')
      .length,
    errors:
      bookkeepingRecovery.errors + mailboxDeliverySweep.errors +
      results.filter(
        (item) => item.runResult?.status === 'failed' || item.skippedReason === 'dispatch_error'
      ).length,
    nextTaskCursor,
    taskCandidates,
    taskSafetyCandidates,
    dueSessionHasMore,
    results,
  }
}
