import { agentSessionScope, resumeWaitRequestSession } from '../../../db/repositories/agentSession'
import { randomUUID } from 'crypto'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  fanoutRuntimeEvent,
  persistRuntimeEventInTransaction,
  runtimeEventDedupId,
  type RuntimeEventFanout,
} from './emitRuntimeEvent'
import type { AnyRuntimeEventDraft, RuntimeEventEnvelope } from './runtimeEvents'
import { withSessionWakeCause } from './SessionWakeInbox'
import { WaitRequestService, type ResolveWaitResult, type WaitRequest } from './WaitRequestService'

type RuntimeWaitDb = Kysely<Database> | Transaction<Database>

export interface RuntimeWaitSweepInput {
  tenantId?: string | null
  limit?: number
  now?: Date
  /** Post-commit only. The caller owns which legacy channels receive the durable events. */
  eventFanout?: RuntimeEventFanout
  onEventFanoutError?: (
    error: unknown,
    context: { stage: keyof RuntimeEventFanout; eventId: string }
  ) => void
  /** Caller-owned transaction sink; injectable to prove that transition and event roll back together. */
  persistEventInTransaction?: (
    trx: Transaction<Database>,
    draft: AnyRuntimeEventDraft
  ) => Promise<{ event: RuntimeEventEnvelope }>
}

export interface RuntimeWaitSweepResult {
  scanned: number
  timersResolved: number
  dependenciesResolved: number
  expired: number
  sessionsWoken: number
}

type DependencyResolution = {
  dependency_task_id?: string
  dependency_task_status?: string
  dependency_subtask_id?: string
  dependency_subtask_status?: string
  subprocess_id?: string
  result_id?: string
  subprocess_status?: string
  outcome: 'completed' | 'cancelled' | 'missing' | 'subprocess_result_available'
}

function waitRef(wait: WaitRequest) {
  return { ref_kind: 'session_wait' as const, ref_id: wait.requestId }
}

function waitKindForEnvelope(
  wait: WaitRequest
): 'human_input' | 'approval' | 'external_event' | 'schedule' {
  if (wait.kind === 'human_question') return 'human_input'
  if (wait.kind === 'human_approval') return 'approval'
  if (wait.kind === 'timer' || wait.kind === 'rate_limit') return 'schedule'
  return 'external_event'
}

/** Maps a successful P07 transition to the closed P08 payload without copying wait content. */
export function runtimeEventDraftForWaitTransition(
  wait: WaitRequest,
  type: 'wait.opened' | 'wait.resolved' | 'wait.expired',
  occurredAt: Date = wait.updatedAt
): AnyRuntimeEventDraft {
  const base = {
    event_id: runtimeEventDedupId('wait', wait.requestId, type),
    tenant_id: wait.tenantId,
    session_id: wait.sessionId,
    run_id: wait.runId,
    step_id: wait.stepId,
    occurred_at: occurredAt.toISOString(),
  }
  if (type === 'wait.opened') {
    return {
      ...base,
      type,
      payload_json: {
        status_key:
          wait.kind === 'human_question' || wait.kind === 'human_approval'
            ? 'needs_input'
            : 'paused',
        wait_kind: waitKindForEnvelope(wait),
        wait_ref: waitRef(wait),
        question: {
          message_key: `runtime.wait.${wait.kind}`,
          params: {},
        },
        ...(wait.deadlineAt ? { expires_at: wait.deadlineAt.toISOString() } : {}),
      },
    }
  }
  if (type === 'wait.resolved') {
    const replyCommentId = recordString(wait.resolution?.reply_comment_id)
    return {
      ...base,
      type,
      payload_json: {
        status_key: 'running',
        wait_ref: waitRef(wait),
        resolved_by: wait.kind === 'human_question' ? 'user' : 'system',
        ...(replyCommentId
          ? { answer_ref: { ref_kind: 'comment' as const, ref_id: replyCommentId } }
          : {}),
      },
    }
  }
  return {
    ...base,
    type,
    payload_json: {
      status_key: 'failed',
      wait_ref: waitRef(wait),
      retryable: false,
      error_code: 'WAIT_DEADLINE_EXCEEDED',
      expired_at: occurredAt.toISOString(),
    },
  }
}

function recordString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

const LEGACY_SUBPROCESS_WAIT_PAIR =
  /\bdispatch\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*,\s*child session\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi

function legacySubprocessWaitBinding(
  reason: unknown
): { dispatchId: string; childId: string } | null {
  if (typeof reason !== 'string') return null
  const matches = [...reason.matchAll(LEGACY_SUBPROCESS_WAIT_PAIR)]
  if (matches.length !== 1) return null
  return { dispatchId: matches[0][1], childId: matches[0][2] }
}

/** Resume only a structurally bound subprocess wait, or an older wait that names BOTH immutable
 * dispatch and child IDs exactly. An unscoped reason without this pair is not authority. */
export async function inspectSubprocessDependency(
  db: RuntimeWaitDb,
  wait: WaitRequest
): Promise<DependencyResolution | null> {
  if (!wait.runId) return null
  const structuredDispatchId = recordString(wait.payload.dependency_subprocess_id)
  const legacyBinding = structuredDispatchId
    ? null
    : legacySubprocessWaitBinding(wait.payload.reason)
  const dispatchId = structuredDispatchId ?? legacyBinding?.dispatchId
  if (!dispatchId) return null
  return runWithDatabaseTenantContext(
    {
      tenantId: wait.tenantId,
      userId: null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    async () => {
      const dispatch = await db
        .selectFrom('agent_subprocess_dispatch')
        .select(['id', 'child_session_id'])
        .where('tenant_id', '=', wait.tenantId)
        .where('id', '=', dispatchId)
        .where('parent_session_id', '=', wait.sessionId)
        .where('parent_run_id', '=', wait.runId)
        .where('created_at', '<=', wait.createdAt)
        .executeTakeFirst()
      if (!dispatch || (legacyBinding && dispatch.child_session_id !== legacyBinding.childId)) {
        return null
      }

      const result = await db
        .selectFrom('agent_subprocess_result')
        .select(['id', 'terminal_status'])
        .where('tenant_id', '=', wait.tenantId)
        .where('subprocess_id', '=', dispatch.id)
        .where('outbox_state', '=', 'delivered')
        .executeTakeFirst()
      if (!result) return null
      return {
        outcome: 'subprocess_result_available',
        subprocess_id: dispatch.id,
        result_id: result.id,
        subprocess_status: result.terminal_status,
      }
    }
  )
}

async function inspectDependency(
  db: RuntimeWaitDb,
  wait: WaitRequest
): Promise<DependencyResolution | null> {
  const dependencyTaskId = recordString(wait.payload.dependency_task_id)
  const dependencySubtaskId = recordString(wait.payload.dependency_subtask_id)
  if (!dependencyTaskId && !dependencySubtaskId) {
    return inspectSubprocessDependency(db, wait)
  }

  const task = dependencyTaskId
    ? await db
        .selectFrom('task')
        .select(['id', 'status'])
        .where('tenant_id', '=', wait.tenantId)
        .where('id', '=', dependencyTaskId)
        .executeTakeFirst()
    : null
  const subtask = dependencySubtaskId
    ? await db
        .selectFrom('task_subtask')
        .select(['id', 'status', 'completed'])
        .where('tenant_id', '=', wait.tenantId)
        .where('id', '=', dependencySubtaskId)
        .executeTakeFirst()
    : null

  const taskTerminal = !dependencyTaskId || !task || ['done', 'cancelled'].includes(task.status)
  const subtaskTerminal =
    !dependencySubtaskId ||
    !subtask ||
    subtask.completed ||
    ['completed', 'done', 'cancelled'].includes(subtask.status)
  if (!taskTerminal || !subtaskTerminal) return null

  const missing = (dependencyTaskId && !task) || (dependencySubtaskId && !subtask)
  const cancelled = task?.status === 'cancelled' || subtask?.status === 'cancelled'
  return {
    ...(dependencyTaskId ? { dependency_task_id: dependencyTaskId } : {}),
    ...(task ? { dependency_task_status: task.status } : {}),
    ...(dependencySubtaskId ? { dependency_subtask_id: dependencySubtaskId } : {}),
    ...(subtask ? { dependency_subtask_status: subtask.status } : {}),
    outcome: missing ? 'missing' : cancelled ? 'cancelled' : 'completed',
  }
}

/**
 * Canonical post-transition session wake. Call only inside the transaction that won the wait
 * transition; this function deliberately does not enqueue or fan out before commit.
 */
export async function wakeSessionForWaitInTransaction(params: {
  db: RuntimeWaitDb
  wait: WaitRequest
  eventType: 'wait.resolved' | 'wait.expired'
  payload: Record<string, unknown>
  now: Date
}): Promise<boolean> {
  const updated = await resumeWaitRequestSession(agentSessionScope(params.wait.tenantId, params.db), { sessionId: params.wait.sessionId, now: params.now, expectedVersion: params.wait.expectedSessionVersion })

  // A stale or terminal session must not be reactivated by a late timer/deadline. The wait row is
  // still terminal and therefore cannot be delivered again, but there is no new model turn.
  if (!updated) return false

  const dedupeKey = `${params.eventType}:${params.wait.requestId}`
  const existing = await params.db
    .selectFrom('agent_session_pending_event')
    .select('id')
    .where('session_id', '=', params.wait.sessionId)
    .where('dedupe_key', '=', dedupeKey)
    .where('processed_at', 'is', null)
    .executeTakeFirst()

  if (!existing) {
    const causeId = randomUUID()
    await params.db
      .insertInto('agent_session_pending_event')
      .values({
        id: causeId,
        session_id: params.wait.sessionId,
        tenant_id: params.wait.tenantId,
        event_type: params.eventType,
        dedupe_key: dedupeKey,
        merge_key: params.eventType,
        event_payload: withSessionWakeCause(
          {
            request_id: params.wait.requestId,
            kind: params.wait.kind,
            ...params.payload,
          },
          {
            causeId,
            tenantId: params.wait.tenantId,
            sessionId: params.wait.sessionId,
            sourceRunId: params.wait.runId,
            reason: params.eventType,
            availableAt: params.now,
          }
        ),
        created_at: params.now,
        processed_at: null,
      })
      .execute()
  }

  return true
}

function resolvedWait(result: ResolveWaitResult): WaitRequest | null {
  return result.outcome === 'resolved' ? result.wait : null
}

/**
 * Existing `ai_employee.runtime_reentry` due-work extension. The caller must invoke this only
 * after P06 interrupted-step recovery has completed; only then may a timer/dependency resolution
 * make a session visible to the normal `next_recheck_at` dispatcher.
 */
export async function processDueAgentSessionWaits(
  db: Kysely<Database>,
  input: RuntimeWaitSweepInput = {}
): Promise<RuntimeWaitSweepResult> {
  const now = input.now ?? new Date()
  const limit = input.limit ?? 50
  const persistEvent = input.persistEventInTransaction ?? persistRuntimeEventInTransaction

  const committed = await db.transaction().execute(async (trx) => {
    const service = new WaitRequestService(trx)
    const events: RuntimeEventEnvelope[] = []
    const result: RuntimeWaitSweepResult = {
      scanned: 0,
      timersResolved: 0,
      dependenciesResolved: 0,
      expired: 0,
      sessionsWoken: 0,
    }

    // Deadline wins over a simultaneous wake. Expire first so the later timer/dependency guarded
    // resolve cannot consume a row that already reached its hard stop.
    const expiry = await service.expireDueWaits({
      now,
      limit,
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    })
    result.scanned += expiry.expired.length
    result.expired = expiry.expired.length
    for (const wait of expiry.expired) {
      const woke = await wakeSessionForWaitInTransaction({
        db: trx,
        wait,
        eventType: 'wait.expired',
        payload: {
          error_code: 'WAIT_DEADLINE_EXCEEDED',
          retryable: false,
          deadline_at: wait.deadlineAt?.toISOString() ?? null,
        },
        now,
      })
      if (woke) {
        result.sessionsWoken += 1
        events.push(
          (await persistEvent(trx, runtimeEventDraftForWaitTransition(wait, 'wait.expired', now)))
            .event
        )
      }
    }

    const dueTimers = await service.listDueWakes({
      now,
      kinds: ['timer'],
      limit,
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    })
    result.scanned += dueTimers.length
    for (const candidate of dueTimers) {
      const wait = resolvedWait(
        await service.resolveWaitAsSystem({
          requestId: candidate.requestId,
          tenantId: candidate.tenantId,
          mechanic: 'timer',
          resolution: { outcome: 'timer_fired', fired_at: now.toISOString() },
          now,
        })
      )
      if (!wait) continue
      result.timersResolved += 1
      const woke = await wakeSessionForWaitInTransaction({
        db: trx,
        wait,
        eventType: 'wait.resolved',
        payload: { outcome: 'timer_fired', fired_at: now.toISOString() },
        now,
      })
      if (woke) {
        result.sessionsWoken += 1
        events.push(
          (await persistEvent(trx, runtimeEventDraftForWaitTransition(wait, 'wait.resolved', now)))
            .event
        )
      }
    }

    const dependencies = await service.listOpenWaitsByKind({
      kinds: ['dependency'],
      limit,
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    })
    result.scanned += dependencies.length
    for (const candidate of dependencies) {
      const dependency = await inspectDependency(trx, candidate)
      if (!dependency) continue
      const wait = resolvedWait(
        await service.resolveWaitAsSystem({
          requestId: candidate.requestId,
          tenantId: candidate.tenantId,
          mechanic: 'dependency',
          resolution: dependency,
          now,
        })
      )
      if (!wait) continue
      result.dependenciesResolved += 1
      const woke = await wakeSessionForWaitInTransaction({
        db: trx,
        wait,
        eventType: 'wait.resolved',
        payload: dependency,
        now,
      })
      if (woke) {
        result.sessionsWoken += 1
        events.push(
          (await persistEvent(trx, runtimeEventDraftForWaitTransition(wait, 'wait.resolved', now)))
            .event
        )
      }
    }

    return { result, events }
  })

  // The transition and event rows have committed. Only now may legacy observers hear about them.
  for (const event of committed.events) {
    await fanoutRuntimeEvent(event, {
      fanout: input.eventFanout,
      onFanoutError: input.onEventFanoutError,
    })
  }
  return committed.result
}
