import { getThreadLastAgentRun } from '../../../db/repositories/chat'
import { acknowledgeWakeSessionSchedule, advanceWakeBoundarySchedule, agentSessionScope, getLatestWakeSessionRun, getWakeCurrentRunFinalTaskResult, getWakeSessionIdentity, lockWakeAcknowledgementRun, lockWakeAcknowledgementSession, lockWakeBoundaryRunLease, lockWakeBoundarySession, lockWakeTerminalRun, lockWakeTerminalSession } from '../../../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { type RunLeaseFencePredicate } from './runTerminalGuards'
import { isAgentRuntimeDurabilityReady } from './schemaReadiness'
import { claimPresentationCompletionWake, hasPersistedPresentationCompletion }
  from '../../../services/chat/PresentationCompletionDeliveryService'
import { pinnedProactiveWakeText } from '../../../services/ProactiveWakeText'
import { readProactiveWakeDetail } from '../../../services/ProactiveWakeDetail'

export const SESSION_WAKE_CAUSE_SCHEMA = 'sara.session-wake-cause.v1' as const
export const SESSION_WAKE_CAUSE_PAYLOAD_KEY = 'session_wake_cause' as const
export const SESSION_WAKE_CAUSE_APPLICATION_KEY = 'session_wake_cause_application' as const
export const SESSION_WAKE_CAUSE_SUPERSESSION_KEY = 'session_wake_cause_supersession' as const
export const SESSION_WAKE_CAUSE_PRE_RUN_FENCE_KEY = 'pre_run_claim_fence' as const
export const SESSION_WAKE_CAUSE_PRE_RUN_FENCE_SCHEMA =
  'sara.ai-employee-pre-run-claim-fence.v1' as const

const TERMINAL_SESSION_STATUSES = new Set([
  'done',
  'completed',
  'cancelled',
  'failed',
  'paused',
  'escalated',
])
const ABORTIVE_SESSION_STATUSES = new Set(['cancelled', 'paused'])
const TERMINAL_SESSION_STATUSES_REQUIRING_WAKE_SUCCESSOR = new Set(['done', 'failed', 'escalated'])
const WAKE_REASON_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/

export interface SessionWakeCauseMarker {
  schema: typeof SESSION_WAKE_CAUSE_SCHEMA
  cause_id: string
  tenant_id: string
  session_id: string
  source_run_id: string | null
  reason: string
  available_at: string
}

export interface SessionWakeCauseMarkerInput {
  causeId: string
  tenantId: string
  sessionId: string
  sourceRunId: string | null
  reason: string
  availableAt: Date
}

export interface SessionWakeCause {
  causeId: string
  eventType: string
  sourceRunId: string | null
  reason: string
  availableAt: Date
  createdAt: Date
  payload: Record<string, unknown>
}

export interface SessionWakePreRunClaimFence {
  schema: typeof SESSION_WAKE_CAUSE_PRE_RUN_FENCE_SCHEMA
  cause_id: string
  release_sha: string
  failure_fingerprint: string
  consecutive_failures: number
  blocked: boolean
  blocked_at: string | null
  reason: 'deterministic_agent_session_fk_setup_failure' | 'chat_timer_requester_unavailable'
}

export interface SessionWakeCauseTranscriptEntry {
  message: { role: 'user'; content: string }
  provenance: 'runtime_instruction'
  sourceIdentity: string
  observedAt: Date
}

export type LoadDueSessionWakeCausesResult =
  | { outcome: 'ready'; causes: SessionWakeCause[] }
  | { outcome: 'none' | 'fenced'; causes: [] }

export type AcknowledgeSessionWakeCausesResult =
  | { outcome: 'acknowledged'; causeIds: string[] }
  | { outcome: 'not_terminal' | 'fenced'; causeIds: [] }

export interface SupersedeFutureSessionTimerWakeCausesResult {
  supersededCauseIds: string[]
  supersededAvailableAt: Date[]
  earliestRemainingCauseAt: Date | null
}

export function nextSessionWakeAtAfterTimerSupersession(input: {
  currentNextRecheckAt: Date | null
  requestedNextRecheckAt: Date
  supersededAvailableAt: readonly Date[]
  earliestRemainingCauseAt: Date | null
}): Date {
  const currentScheduleWasSuperseded = Boolean(
    input.currentNextRecheckAt &&
    input.supersededAvailableAt.some(
      (availableAt) => availableAt.getTime() === input.currentNextRecheckAt!.getTime()
    )
  )
  const candidates = [
    currentScheduleWasSuperseded ? null : input.currentNextRecheckAt,
    input.requestedNextRecheckAt,
    input.earliestRemainingCauseAt,
  ].filter((candidate): candidate is Date => Boolean(candidate))
  return candidates.reduce((earliest, candidate) =>
    candidate.getTime() < earliest.getTime() ? candidate : earliest
  )
}

export interface OldestDueSessionWakeCause {
  causeId: string
  availableAt: Date
  blockedForRelease?: boolean
  taskDueSource?: TaskDueWakeSourceVersion
  /** Set when this cause is the person's answer to a question SARA asked. */
  saraDecisionNotificationId?: string
}

type WakeCauseRow = {
  id: string
  event_type: string
  event_payload: unknown
  created_at: Date
}

export const TASK_DUE_WAKE_SOURCE_SCHEMA = 'sara.task-due-source.v1' as const

export interface TaskDueWakeSourceVersion {
  taskId: string
  dueDateToken: string
  assignmentVersion: string
  mandateVersion: string | null
  taskUpdatedAtToken: string
}

export function taskDueWakeSourceFromPayload(
  payload: Record<string, unknown>
): TaskDueWakeSourceVersion | null {
  const source = payload.task_due_source
  if (
    !isRecord(source) ||
    !hasExactKeys(source, [
      'schema',
      'due_date_token',
      'assignment_version',
      'mandate_version',
      'task_updated_at_token',
    ]) ||
    source.schema !== TASK_DUE_WAKE_SOURCE_SCHEMA ||
    typeof payload.task_id !== 'string' ||
    typeof source.due_date_token !== 'string' ||
    typeof source.assignment_version !== 'string' ||
    (source.mandate_version !== null && typeof source.mandate_version !== 'string') ||
    typeof source.task_updated_at_token !== 'string'
  ) {
    return null
  }
  return {
    taskId: payload.task_id,
    dueDateToken: source.due_date_token,
    assignmentVersion: source.assignment_version,
    mandateVersion: source.mandate_version,
    taskUpdatedAtToken: source.task_updated_at_token,
  }
}

export function taskDueWakeBusinessSourceMatches(
  payload: Record<string, unknown>,
  expected: TaskDueWakeSourceVersion | null
): boolean {
  if (!expected || payload.task_id !== expected.taskId) return false
  const source = taskDueWakeSourceFromPayload(payload)
  if (!source) return false
  return (
    source.dueDateToken === expected.dueDateToken &&
    source.assignmentVersion === expected.assignmentVersion &&
    source.mandateVersion === expected.mandateVersion
  )
}

export function taskDueWakeSourceMatches(
  payload: Record<string, unknown>,
  expected: TaskDueWakeSourceVersion | null
): boolean {
  const source = taskDueWakeSourceFromPayload(payload)
  return Boolean(
    source &&
    expected &&
    source.taskId === expected.taskId &&
    source.dueDateToken === expected.dueDateToken &&
    source.assignmentVersion === expected.assignmentVersion &&
    source.mandateVersion === expected.mandateVersion &&
    source.taskUpdatedAtToken === expected.taskUpdatedAtToken
  )
}

export function withTaskDueWakeSourceObservation(
  payload: Record<string, unknown>,
  expected: TaskDueWakeSourceVersion,
  observedAt: Date
): Record<string, unknown> {
  const previous = taskDueWakeSourceFromPayload(payload)
  if (!previous || !taskDueWakeBusinessSourceMatches(payload, expected)) {
    throw new Error('Cannot rebind an incompatible Task due wake source observation.')
  }
  return {
    ...payload,
    task_due_source: {
      schema: TASK_DUE_WAKE_SOURCE_SCHEMA,
      due_date_token: expected.dueDateToken,
      assignment_version: expected.assignmentVersion,
      mandate_version: expected.mandateVersion,
      task_updated_at_token: expected.taskUpdatedAtToken,
    },
    task_due_source_observation_rebind: {
      from: previous.taskUpdatedAtToken,
      to: expected.taskUpdatedAtToken,
      at: observedAt.toISOString(),
    },
  }
}

/** Canonical state-patch rule shared by generic and chat-specific terminal writers. */
export function retainPendingSessionWakeCauseInStatePatch(
  sessionPatch: Record<string, unknown>,
  input: {
    targetStatus: string
    currentNextRecheckAt: Date | null
    requestedNextRecheckAt: Date | null
    pendingWakeAt: Date | null
  }
): Record<string, unknown> {
  if (!input.pendingWakeAt || ABORTIVE_SESSION_STATUSES.has(input.targetStatus)) {
    return sessionPatch
  }
  const nextRecheckAt = [
    input.currentNextRecheckAt,
    input.requestedNextRecheckAt,
    input.pendingWakeAt,
  ]
    .filter((candidate): candidate is Date => Boolean(candidate))
    .reduce((earliest, candidate) => (candidate < earliest ? candidate : earliest))
  return {
    ...sessionPatch,
    next_recheck_at: nextRecheckAt,
    ...(TERMINAL_SESSION_STATUSES_REQUIRING_WAKE_SUCCESSOR.has(input.targetStatus)
      ? {
          status: 'yielding',
          decision_state: 'wake_successor_pending',
          awaiting_input: false,
          lock_status: 'idle',
        }
      : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return (
    keys.length === sortedExpected.length &&
    keys.every((key, index) => key === sortedExpected[index])
  )
}

function markerFromPayload(payload: unknown): SessionWakeCauseMarker | null {
  if (!isRecord(payload)) return null
  const marker = payload[SESSION_WAKE_CAUSE_PAYLOAD_KEY]
  if (!isRecord(marker) || marker.schema !== SESSION_WAKE_CAUSE_SCHEMA) return null
  if (
    !hasExactKeys(marker, [
      'schema',
      'cause_id',
      'tenant_id',
      'session_id',
      'source_run_id',
      'reason',
      'available_at',
    ]) ||
    typeof marker.cause_id !== 'string' ||
    !marker.cause_id ||
    typeof marker.tenant_id !== 'string' ||
    !marker.tenant_id ||
    typeof marker.session_id !== 'string' ||
    !marker.session_id ||
    (marker.source_run_id !== null &&
      (typeof marker.source_run_id !== 'string' || !marker.source_run_id)) ||
    typeof marker.reason !== 'string' ||
    !WAKE_REASON_PATTERN.test(marker.reason) ||
    typeof marker.available_at !== 'string' ||
    !Number.isFinite(Date.parse(marker.available_at))
  ) {
    throw new Error('Malformed session wake cause marker.')
  }
  return marker as unknown as SessionWakeCauseMarker
}

export function preRunClaimFenceFromPayload(payload: unknown): SessionWakePreRunClaimFence | null {
  if (!isRecord(payload)) return null
  if (!Object.prototype.hasOwnProperty.call(payload, SESSION_WAKE_CAUSE_PRE_RUN_FENCE_KEY)) {
    return null
  }
  const fence = payload[SESSION_WAKE_CAUSE_PRE_RUN_FENCE_KEY]
  if (
    !isRecord(fence) ||
    fence.schema !== SESSION_WAKE_CAUSE_PRE_RUN_FENCE_SCHEMA ||
    !hasExactKeys(fence, [
      'schema',
      'cause_id',
      'release_sha',
      'failure_fingerprint',
      'consecutive_failures',
      'blocked',
      'blocked_at',
      'reason',
    ]) ||
    typeof fence.cause_id !== 'string' ||
    !fence.cause_id ||
    typeof fence.release_sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(fence.release_sha) ||
    typeof fence.failure_fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(fence.failure_fingerprint) ||
    !Number.isSafeInteger(fence.consecutive_failures) ||
    Number(fence.consecutive_failures) < 1 ||
    typeof fence.blocked !== 'boolean' ||
    (fence.blocked &&
      (typeof fence.blocked_at !== 'string' || !Number.isFinite(Date.parse(fence.blocked_at)))) ||
    (!fence.blocked && fence.blocked_at !== null) ||
    fence.blocked !== Number(fence.consecutive_failures) >= 2 ||
    (fence.reason !== 'deterministic_agent_session_fk_setup_failure' && fence.reason !== 'chat_timer_requester_unavailable')
  ) {
    throw new Error('Malformed pre-run session wake claim fence marker.')
  }
  return fence as unknown as SessionWakePreRunClaimFence
}

export function withPreRunClaimFence(
  payload: Record<string, unknown>,
  fence: SessionWakePreRunClaimFence
): Record<string, unknown> {
  return { ...payload, [SESSION_WAKE_CAUSE_PRE_RUN_FENCE_KEY]: fence }
}

export function advancePreRunClaimFence(input: {
  previous: SessionWakePreRunClaimFence | null
  causeId: string
  releaseSha: string
  failureFingerprint: string
  at: Date
  reason?: SessionWakePreRunClaimFence['reason']
}): SessionWakePreRunClaimFence {
  if (
    !input.causeId ||
    !/^[a-f0-9]{40}$/.test(input.releaseSha) ||
    !/^[a-f0-9]{64}$/.test(input.failureFingerprint) ||
    (input.reason !== undefined && input.reason !== 'deterministic_agent_session_fk_setup_failure' &&
      input.reason !== 'chat_timer_requester_unavailable') ||
    !Number.isFinite(input.at.getTime())
  ) {
    throw new Error('Invalid pre-run session wake claim fence input.')
  }
  const sameFailure =
    input.previous?.cause_id === input.causeId &&
    input.previous.release_sha === input.releaseSha &&
    input.previous.failure_fingerprint === input.failureFingerprint
  const consecutiveFailures =
    sameFailure && input.previous ? input.previous.consecutive_failures + 1 : 1
  const blocked = consecutiveFailures >= 2
  return {
    schema: SESSION_WAKE_CAUSE_PRE_RUN_FENCE_SCHEMA,
    cause_id: input.causeId,
    release_sha: input.releaseSha,
    failure_fingerprint: input.failureFingerprint,
    consecutive_failures: consecutiveFailures,
    blocked,
    blocked_at: blocked ? input.at.toISOString() : null,
    reason: input.reason ?? 'deterministic_agent_session_fk_setup_failure',
  }
}

export function isPreRunClaimFenceActiveForRelease(
  fence: SessionWakePreRunClaimFence | null,
  releaseSha?: string | null
): boolean {
  const releaseIsVerifiable = Boolean(releaseSha && /^[a-f0-9]{40}$/.test(releaseSha))
  return Boolean(fence?.blocked && (!releaseIsVerifiable || fence.release_sha === releaseSha))
}

function domainPayload(payload: unknown): Record<string, unknown> {
  if (!isRecord(payload)) return {}
  return Object.fromEntries(
    Object.entries(payload).filter(
      ([key]) =>
        key !== SESSION_WAKE_CAUSE_PAYLOAD_KEY &&
        key !== SESSION_WAKE_CAUSE_APPLICATION_KEY &&
        key !== SESSION_WAKE_CAUSE_SUPERSESSION_KEY &&
        key !== SESSION_WAKE_CAUSE_PRE_RUN_FENCE_KEY
    )
  )
}

function parseWakeCause(
  row: WakeCauseRow,
  expected: { tenantId: string; sessionId: string }
): SessionWakeCause | null {
  const marker = markerFromPayload(row.event_payload)
  if (!marker) return null
  if (
    marker.cause_id !== row.id ||
    marker.tenant_id !== expected.tenantId ||
    marker.session_id !== expected.sessionId
  ) {
    throw new Error(`Session wake cause ${row.id} has mismatched authority fields.`)
  }
  const preRunFence = preRunClaimFenceFromPayload(row.event_payload)
  if (
    preRunFence &&
    (preRunFence.cause_id !== row.id ||
      row.event_type !== 'session.timer_wake' ||
      marker.reason !== 'timer.recheck')
  ) {
    throw new Error(`Session wake cause ${row.id} has a mismatched pre-run claim fence.`)
  }
  if (row.event_type === 'chat.knowledge.pending' && isRecord(row.event_payload) &&
      row.event_payload.state === 'blocked_dependency') return null
  if (row.event_type === 'session.presentation_finished' && isRecord(row.event_payload) &&
      row.event_payload.presentation_completion_blocked === 'legacy_association_unknown') return null
  return {
    causeId: row.id,
    eventType: row.event_type,
    sourceRunId: marker.source_run_id,
    reason: marker.reason,
    availableAt: new Date(marker.available_at),
    createdAt: row.created_at,
    payload: domainPayload(row.event_payload),
  }
}

/** Adds the exact allowlisted marker while leaving the producer's domain payload intact. */
export function withSessionWakeCause(
  payload: Record<string, unknown>,
  input: SessionWakeCauseMarkerInput
): Record<string, unknown> {
  if (
    Object.prototype.hasOwnProperty.call(payload, SESSION_WAKE_CAUSE_PAYLOAD_KEY) ||
    Object.prototype.hasOwnProperty.call(payload, SESSION_WAKE_CAUSE_APPLICATION_KEY) ||
    Object.prototype.hasOwnProperty.call(payload, SESSION_WAKE_CAUSE_SUPERSESSION_KEY) ||
    Object.prototype.hasOwnProperty.call(payload, SESSION_WAKE_CAUSE_PRE_RUN_FENCE_KEY)
  ) {
    throw new Error('Session wake cause payload uses a reserved key.')
  }
  if (
    !input.causeId ||
    !input.tenantId ||
    !input.sessionId ||
    (input.sourceRunId !== null && !input.sourceRunId) ||
    !WAKE_REASON_PATTERN.test(input.reason) ||
    !Number.isFinite(input.availableAt.getTime())
  ) {
    throw new Error('Invalid session wake cause marker input.')
  }
  const marker: SessionWakeCauseMarker = {
    schema: SESSION_WAKE_CAUSE_SCHEMA,
    cause_id: input.causeId,
    tenant_id: input.tenantId,
    session_id: input.sessionId,
    source_run_id: input.sourceRunId,
    reason: input.reason,
    available_at: input.availableAt.toISOString(),
  }
  return { ...payload, [SESSION_WAKE_CAUSE_PAYLOAD_KEY]: marker }
}

/** Parses and orders every marker; malformed allowlisted rows fail closed instead of disappearing. */
export function sessionWakeCausesFromRows(
  rows: readonly WakeCauseRow[],
  expected: { tenantId: string; sessionId: string }
): SessionWakeCause[] {
  const causes = rows
    .map((row) => parseWakeCause(row, expected))
    .filter((cause): cause is SessionWakeCause => Boolean(cause))

  causes.sort((left, right) => {
    const byAvailableAt = left.availableAt.getTime() - right.availableAt.getTime()
    if (byAvailableAt !== 0) return byAvailableAt
    const byCreatedAt = left.createdAt.getTime() - right.createdAt.getTime()
    if (byCreatedAt !== 0) return byCreatedAt
    return left.causeId.localeCompare(right.causeId)
  })
  return causes
}

/** Returns due markers only; malformed allowlisted rows fail closed instead of being skipped. */
export function dueSessionWakeCausesFromRows(
  rows: readonly WakeCauseRow[],
  expected: { tenantId: string; sessionId: string; now: Date }
): SessionWakeCause[] {
  return sessionWakeCausesFromRows(rows, expected).filter(
    (cause) => cause.eventType !== 'chat.user_message.interject' && cause.availableAt.getTime() <= expected.now.getTime()
  )
}

async function loadPendingWakeCauseRows(
  db: Kysely<Database> | Transaction<Database>,
  input: { tenantId: string; sessionId: string; forUpdate?: boolean }
): Promise<WakeCauseRow[]> {
  let query = db
    .selectFrom('agent_session_pending_event')
    .select(['id', 'event_type', 'event_payload', 'created_at'])
    .where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', input.sessionId)
    .where('processed_at', 'is', null)
    .where(
      sql<boolean>`event_payload -> ${sql.lit(
        SESSION_WAKE_CAUSE_PAYLOAD_KEY
      )} ->> 'schema' = ${SESSION_WAKE_CAUSE_SCHEMA}`
    )
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
  if (input.forUpdate) query = query.forUpdate()
  return query.execute()
}

/**
 * A newer terminal wake schedule replaces only a future timer scheduled by a prior run. Due
 * causes stay pending for the current run's post-outcome acknowledgement, and unrelated causes
 * remain available for the canonical successor.
 */
export async function supersedeFutureSessionTimerWakeCauses(params: {
  db: Kysely<Database> | Transaction<Database>
  tenantId: string
  sessionId: string
  supersedingRunId: string
  supersessionReason?: 'newer_timer_recheck' | 'task_due_date_wait' | 'task_final_result'
  supersededAt?: Date
}): Promise<SupersedeFutureSessionTimerWakeCausesResult> {
  if (!params.supersedingRunId) throw new Error('A superseding run id is required.')
  const supersededAt = params.supersededAt ?? new Date()
  if (!Number.isFinite(supersededAt.getTime())) throw new Error('Invalid supersession time.')

  const rows = await loadPendingWakeCauseRows(params.db, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    forUpdate: true,
  })
  const causes = sessionWakeCausesFromRows(rows, params)
  const superseded = causes.filter(
    (cause) =>
      cause.eventType === 'session.timer_wake' &&
      cause.reason === 'timer.recheck' &&
      cause.sourceRunId !== null &&
      cause.sourceRunId !== params.supersedingRunId &&
      cause.availableAt.getTime() > supersededAt.getTime()
  )

  for (const cause of superseded) {
    const row = rows.find((candidate) => candidate.id === cause.causeId)!
    const payload = row.event_payload as Record<string, unknown>
    const updated = await params.db
      .updateTable('agent_session_pending_event')
      .set({
        processed_at: supersededAt,
        disposition: 'superseded',
        event_payload: {
          ...payload,
          [SESSION_WAKE_CAUSE_SUPERSESSION_KEY]: {
            run_id: params.supersedingRunId,
            superseded_at: supersededAt.toISOString(),
            reason: params.supersessionReason ?? 'newer_timer_recheck',
          },
        },
      })
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', params.sessionId)
      .where('id', '=', cause.causeId)
      .where('processed_at', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!updated) {
      throw new Error(`Session timer wake cause ${cause.causeId} lost its supersession fence.`)
    }
  }

  const supersededIds = new Set(superseded.map((cause) => cause.causeId))
  const earliestRemaining = causes
    .filter((cause) => cause.eventType !== 'chat.user_message.interject' && !supersededIds.has(cause.causeId))
    .reduce<Date | null>(
      (earliest, cause) =>
        !earliest || cause.availableAt.getTime() < earliest.getTime()
          ? cause.availableAt
          : earliest,
      null
    )

  return {
    supersededCauseIds: superseded.map((cause) => cause.causeId),
    supersededAvailableAt: superseded.map((cause) => cause.availableAt),
    earliestRemainingCauseAt: earliestRemaining,
  }
}

/**
 * A committed terminal subprocess result makes its own recheck timers obsolete, including a due
 * timer whose wake started the current run. Run/session and result identity are checked while the
 * caller holds the session lock; non-timer wake causes are never consumed here.
 */
export async function supersedeTerminalSubprocessTimerWakeCauses(params: {
  db: Transaction<Database>
  tenantId: string
  sessionId: string
  terminalRunId: string
  supersededAt?: Date
}): Promise<string[]> {
  const at = params.supersededAt ?? new Date()
  const session = await lockWakeTerminalSession(agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId })
  if (
    !session ||
    session.active_run_id !== params.terminalRunId ||
    session.source_entity_type !== 'agent_subprocess_dispatch'
  ) {
    throw new Error('Terminal subprocess timer supersession lost its session fence.')
  }
  const result = await params.db
    .selectFrom('agent_subprocess_result')
    .select('id')
    .where('tenant_id', '=', params.tenantId)
    .where('subprocess_id', '=', session.source_entity_id)
    .executeTakeFirst()
  if (!result) throw new Error('Terminal subprocess timer supersession requires a result.')
  const run = await lockWakeTerminalRun(agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId, runId: params.terminalRunId })
  if (!run?.finished_at) {
    throw new Error('Terminal subprocess timer supersession requires a finished run.')
  }

  const rows = await loadPendingWakeCauseRows(params.db, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    forUpdate: true,
  })
  const timers = sessionWakeCausesFromRows(rows, params).filter(
    (cause) => cause.eventType === 'session.timer_wake' && cause.reason === 'timer.recheck'
  )
  for (const timer of timers) {
    const row = rows.find((candidate) => candidate.id === timer.causeId)!
    const updated = await params.db
      .updateTable('agent_session_pending_event')
      .set({
        processed_at: at,
        disposition: 'superseded',
        event_payload: {
          ...(row.event_payload as Record<string, unknown>),
          [SESSION_WAKE_CAUSE_SUPERSESSION_KEY]: {
            run_id: params.terminalRunId,
            superseded_at: at.toISOString(),
            reason: 'terminal_subprocess_result',
          },
        },
      })
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', params.sessionId)
      .where('id', '=', timer.causeId)
      .where('processed_at', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!updated) throw new Error('Terminal subprocess timer supersession lost its row fence.')
  }
  return timers.map((timer) => timer.causeId)
}

/**
 * Resolves the stable queue-window leader without claiming or processing it. Every allowlisted row
 * is validated before ordering so a malformed cause cannot disappear behind a valid leader.
 */
export async function loadOldestDueSessionWakeCause(params: {
  db: Kysely<Database> | Transaction<Database>
  tenantId: string
  sessionId: string
  now?: Date
  releaseSha?: string | null
  forUpdate?: boolean
}): Promise<OldestDueSessionWakeCause | null> {
  const rows = await loadPendingWakeCauseRows(params.db, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    forUpdate: params.forUpdate,
  })
  const due = dueSessionWakeCausesFromRows(rows, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    now: params.now ?? new Date(),
  })
  const runnable = due.filter(
    (cause) =>
      !isPreRunClaimFenceActiveForRelease(
        preRunClaimFenceFromPayload(rows.find((row) => row.id === cause.causeId)?.event_payload),
        params.releaseSha
      )
  )
  const [leader] = runnable
  if (leader) {
    const row = rows.find((candidate) => candidate.id === leader.causeId)
    const taskDueSource =
      row?.event_type === 'session.task_due_wake' && isRecord(row.event_payload)
        ? taskDueWakeSourceFromPayload(row.event_payload)
        : null
    const decision = row?.event_type === 'wait.resolved' && isRecord(row.event_payload)
      ? row.event_payload.sara_decision_notification_id : null
    return {
      causeId: leader.causeId,
      availableAt: leader.availableAt,
      ...(taskDueSource ? { taskDueSource } : {}),
      ...(typeof decision === 'string' ? { saraDecisionNotificationId: decision } : {}),
    }
  }

  const [blocked] = due
  return blocked
    ? { causeId: blocked.causeId, availableAt: blocked.availableAt, blockedForRelease: true }
    : null
}

/** Read the active-release fence for one exact pending cause before a queued run enters setup. */
export async function isSessionWakeCausePreRunFenced(params: {
  db: Kysely<Database> | Transaction<Database>
  tenantId: string
  sessionId: string
  causeId: string
  releaseSha?: string | null
}): Promise<boolean> {
  const row = await params.db
    .selectFrom('agent_session_pending_event')
    .select(['id', 'event_type', 'event_payload'])
    .where('tenant_id', '=', params.tenantId)
    .where('session_id', '=', params.sessionId)
    .where('id', '=', params.causeId)
    .where('processed_at', 'is', null)
    .limit(1)
    .executeTakeFirst()
  if (!row) return false
  const marker = markerFromPayload(row.event_payload)
  if (!marker) return false
  if (
    marker.cause_id !== row.id ||
    marker.tenant_id !== params.tenantId ||
    marker.session_id !== params.sessionId
  ) {
    throw new Error(`Session wake cause ${row.id} has mismatched authority fields.`)
  }
  const fence = preRunClaimFenceFromPayload(row.event_payload)
  return Boolean(
    fence &&
    fence.cause_id === params.causeId &&
    row.event_type === 'session.timer_wake' &&
    marker.reason === 'timer.recheck' &&
    isPreRunClaimFenceActiveForRelease(fence, params.releaseSha)
  )
}

/** Returns the earliest pending marker, including future causes, without changing its state. */
export async function loadOldestPendingSessionWakeCause(params: {
  db: Kysely<Database> | Transaction<Database>
  tenantId: string
  sessionId: string
}): Promise<OldestDueSessionWakeCause | null> {
  const rows = await loadPendingWakeCauseRows(params.db, params)
  const leader = sessionWakeCausesFromRows(rows, params).find(cause => cause.eventType !== 'chat.user_message.interject')
  return leader ? { causeId: leader.causeId, availableAt: leader.availableAt } : null
}

export function buildSessionWakeCauseTranscript(
  causes: readonly SessionWakeCause[],
  represented: readonly {
    message: { role: string; content: string }
    source?: { provenance?: string; source_identity?: string; source_origin?: string }
  }[] = [],
  instructionProjections: ReadonlyMap<string, string> = new Map()
): SessionWakeCauseTranscriptEntry[] {
  return causes.flatMap((cause) => {
    const pinnedText = instructionProjections.get(`session_wake_cause:${cause.causeId}`) ??
      (cause.eventType === 'proactive.wakeup' ? pinnedProactiveWakeText(cause.payload) : null)
    // Only a versioned durable cause and its exact authorized identity may suppress a new
    // append. Existing messages and historical provider bytes are never removed or changed.
    if (pinnedText !== null && represented.some(({ message, source }) =>
      message.content === pinnedText && source?.provenance === 'runtime_instruction' && (
        (message.role === 'system' && source.source_origin === 'persisted_chat_message' && typeof cause.payload.message_id === 'string' &&
          source.source_identity === `chat_message:${cause.payload.message_id}`) ||
        (message.role === 'user' && source.source_origin === 'runtime_transcript' && source.source_identity === `session_wake_cause:${cause.causeId}`)
      ))) return []
    return [{
      message: {
        role: 'user' as const,
        content: cause.eventType === 'chat.user_message.interject'
          ? `[USER MESSAGE ARRIVED DURING THIS RUN] The user wrote the following while you were working. Read it now. Continue, change course or stop as it requires, and answer it in your final reply together with the original request. If it asks you to stop or wait, take no further tool step and finish with one short chat_message_create. User message: ${cause.payload.message_text}`
          : pinnedText ?? `[RUNTIME WAKE CAUSE]: ${JSON.stringify({
          cause_id: cause.causeId,
          event_type: cause.eventType,
          reason: cause.reason,
          available_at: cause.availableAt.toISOString(),
          details: cause.eventType === 'proactive.wakeup' ? cause.payload.proactive_instruction : cause.payload,
        })}`,
      },
      provenance: 'runtime_instruction' as const,
      sourceIdentity: `session_wake_cause:${cause.causeId}`,
      observedAt: cause.availableAt,
    }]
  })
}

async function resolveWakeCauseLeaseFence(params: {
  db: Kysely<Database>
  runLeaseOwner: string
  runLeaseGeneration: number
}): Promise<RunLeaseFencePredicate | null> {
  return (await isAgentRuntimeDurabilityReady({ db: params.db }))
    ? { owner: params.runLeaseOwner, generation: params.runLeaseGeneration }
    : null
}

/**
 * Loads every due cause under the exact live run without acknowledging it. A crash at any point
 * before a durable run outcome therefore leaves the cause replayable by the canonical successor.
 */
export async function loadDueSessionWakeCausesForRun(params: {
  db: Kysely<Database>
  tenantId: string
  sessionId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  /** Cause IDs already staged by this exact run; only these can survive Task completion. */
  presentedCauseIds?: readonly string[]
  now?: () => Date
}): Promise<LoadDueSessionWakeCausesResult> {
  const now = params.now ?? (() => new Date())
  const leaseFence = await resolveWakeCauseLeaseFence(params)

  return params.db.transaction().execute(async (trx) => {
    // Read the source identity without a lock first. Task-due producers and TaskService updates
    // take Task before Mandate before Session; locking Session first here would invert that order.
    const observedSession = await getWakeSessionIdentity(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId })
    if (!observedSession) return { outcome: 'fenced' as const, causes: [] as [] }

    let taskDueSource: TaskDueWakeSourceVersion | null = null
    let taskDueSourceCompletedByCurrentRun = false
    const hasPendingTaskDueCause =
      observedSession.session_type === 'task' &&
      observedSession.source_entity_type === 'task' &&
      Boolean(
        await trx
          .selectFrom('agent_session_pending_event')
          .select('id')
          .where('tenant_id', '=', params.tenantId)
          .where('session_id', '=', params.sessionId)
          .where('event_type', '=', 'session.task_due_wake')
          .where('processed_at', 'is', null)
          .limit(1)
          .executeTakeFirst()
      )
    if (hasPendingTaskDueCause) {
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
        .where('tenant_id', '=', params.tenantId)
        .where('id', '=', observedSession.source_entity_id)
        .forUpdate()
        .executeTakeFirst()
      if (task) {
        const mandate = await trx
          .selectFrom('task_responsibility_mandate')
          .select(sql<string>`mandate_version::text`.as('mandate_version'))
          .where('tenant_id', '=', params.tenantId)
          .where('task_id', '=', task.id)
          .forUpdate()
          .executeTakeFirst()
        const taskStillOwnsSession =
          task.deleted_at === null &&
          task.status !== 'cancelled' &&
          task.control_state === 'active' &&
          task.assigned_agent_id === observedSession.agent_id &&
          task.agent_loop_version === observedSession.agent_loop_version
        let hasCurrentRunFinalTaskResult = false
        if (
          taskStillOwnsSession &&
          task.status === 'done' &&
          (params.presentedCauseIds?.length ?? 0) > 0
        ) {
          const finalResult = await getWakeCurrentRunFinalTaskResult(agentSessionScope(params.tenantId, trx), {
            sessionId: params.sessionId, runId: params.runId, agentId: observedSession.agent_id, taskId: task.id,
          })
          hasCurrentRunFinalTaskResult = Boolean(finalResult)
        }
        if (
          taskStillOwnsSession &&
          task.due_date_token &&
          (task.status !== 'done' || hasCurrentRunFinalTaskResult)
        ) {
          taskDueSource = {
            taskId: task.id,
            dueDateToken: task.due_date_token,
            assignmentVersion: task.assignment_version,
            mandateVersion: mandate?.mandate_version ?? null,
            taskUpdatedAtToken: task.task_updated_at_token,
          }
          taskDueSourceCompletedByCurrentRun =
            task.status === 'done' && hasCurrentRunFinalTaskResult
        }
      }
    }

    const session = await lockWakeBoundarySession(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId })
    if (
      !session ||
      session.session_type !== observedSession.session_type ||
      session.source_entity_type !== observedSession.source_entity_type ||
      session.source_entity_id !== observedSession.source_entity_id ||
      session.agent_id !== observedSession.agent_id ||
      session.agent_loop_version !== observedSession.agent_loop_version ||
      session.active_run_id !== params.runId ||
      TERMINAL_SESSION_STATUSES.has(session.status)
    ) {
      return { outcome: 'fenced' as const, causes: [] as [] }
    }

    const boundaryTime = now()
    const run = await lockWakeBoundaryRunLease(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId, runId: params.runId, leaseFence: leaseFence, now: boundaryTime })
    if (!run || run.finished_at) {
      return { outcome: 'fenced' as const, causes: [] as [] }
    }

    const rows = await loadPendingWakeCauseRows(trx, { ...params, forUpdate: true })
    const pendingCauses = sessionWakeCausesFromRows(rows, {
      tenantId: params.tenantId,
      sessionId: params.sessionId,
    })
    const presentedCauseIds = new Set(params.presentedCauseIds ?? [])
    const staleTaskDueCauses = pendingCauses.filter(
      (cause) =>
        cause.eventType === 'session.task_due_wake' &&
        (!taskDueWakeBusinessSourceMatches(cause.payload, taskDueSource) ||
          (taskDueSourceCompletedByCurrentRun && !presentedCauseIds.has(cause.causeId)))
    )
    const reboundTaskDueCauses = pendingCauses.filter(
      (cause) =>
        cause.eventType === 'session.task_due_wake' &&
        !staleTaskDueCauses.some((stale) => stale.causeId === cause.causeId) &&
        taskDueWakeBusinessSourceMatches(cause.payload, taskDueSource) &&
        !taskDueWakeSourceMatches(cause.payload, taskDueSource)
    )
    for (const cause of staleTaskDueCauses) {
      const row = rows.find((candidate) => candidate.id === cause.causeId)!
      const source = cause.payload.task_due_source
      const reason = !isRecord(source)
        ? 'legacy_task_due_source_unpinned'
        : taskDueSourceCompletedByCurrentRun &&
            taskDueWakeBusinessSourceMatches(cause.payload, taskDueSource) &&
            !presentedCauseIds.has(cause.causeId)
          ? 'task_final_result_unpresented_due_cause'
          : taskDueSource
            ? 'task_due_source_version_changed'
            : 'task_due_source_unavailable'
      const updated = await trx
        .updateTable('agent_session_pending_event')
        .set({
          processed_at: boundaryTime,
          disposition: 'superseded',
          event_payload: {
            ...(row.event_payload as Record<string, unknown>),
            [SESSION_WAKE_CAUSE_SUPERSESSION_KEY]: {
              run_id: params.runId,
              superseded_at: boundaryTime.toISOString(),
              reason,
            },
          },
        })
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', params.sessionId)
        .where('id', '=', cause.causeId)
        .where('processed_at', 'is', null)
        .returning('id')
        .executeTakeFirst()
      if (!updated) {
        throw new Error(`Stale Task due wake cause ${cause.causeId} lost its retirement fence.`)
      }
    }

    for (const cause of reboundTaskDueCauses) {
      const row = rows.find((candidate) => candidate.id === cause.causeId)!
      const updatedPayload = withTaskDueWakeSourceObservation(
        row.event_payload as Record<string, unknown>,
        taskDueSource!,
        boundaryTime
      )
      const updated = await trx
        .updateTable('agent_session_pending_event')
        .set({ event_payload: updatedPayload })
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', params.sessionId)
        .where('id', '=', cause.causeId)
        .where('processed_at', 'is', null)
        .returning('id')
        .executeTakeFirst()
      if (!updated) {
        throw new Error(`Task due wake observation ${cause.causeId} lost its rebind fence.`)
      }
      row.event_payload = updatedPayload
      // The persisted payload carries canonical wake/receipt metadata. Keep the model-facing
      // cause payload projected to domain fields even after rebinding its observation pin.
      cause.payload = domainPayload(updatedPayload)
    }

    if (staleTaskDueCauses.length && session.next_recheck_at) {
      const scheduleWasOwnedByStaleCause = staleTaskDueCauses.some(
        (cause) => cause.availableAt.getTime() === session.next_recheck_at!.getTime()
      )
      if (scheduleWasOwnedByStaleCause) {
        const staleIds = new Set(staleTaskDueCauses.map((cause) => cause.causeId))
        const earliestRemaining = pendingCauses
          .filter((cause) => cause.eventType !== 'chat.user_message.interject' && !staleIds.has(cause.causeId))
          .reduce<Date | null>(
            (earliest, cause) =>
              !earliest || cause.availableAt < earliest ? cause.availableAt : earliest,
            null
          )
        if (earliestRemaining?.getTime() !== session.next_recheck_at.getTime()) {
          const scheduleUpdated = await advanceWakeBoundarySchedule(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId, runId: params.runId, nextRecheckAt: earliestRemaining, now: boundaryTime, previousUpdatedAt: session.updated_at })
          if (!scheduleUpdated) {
            throw new Error('Stale Task due wake retirement lost its session schedule fence.')
          }
        }
      }
    }

    const dueCauses = pendingCauses.filter(
      (cause) =>
        (cause.eventType !== 'proactive.wakeup' || cause.payload.chat_turn_id === run.chat_turn_id) &&
        !staleTaskDueCauses.some((stale) => stale.causeId === cause.causeId) &&
        cause.availableAt.getTime() <= boundaryTime.getTime()
    )
    const causes: SessionWakeCause[] = []
    const presentationJobs = new Set<string>()
    for (const cause of dueCauses) {
      if (cause.eventType === 'chat.user_message.interject') {
        if (cause.sourceRunId !== params.runId) continue
        const { claimChatInterjection } = await import('../../../services/chat/ChatTurnLifecycleService')
        const messageText = await claimChatInterjection(trx, { tenantId: params.tenantId,
          sessionId: params.sessionId, runId: params.runId, pendingId: cause.causeId })
        if (messageText === null) continue
        cause.payload = { ...cause.payload, message_text: messageText }
      }
      if (cause.eventType === 'chat.knowledge.pending') {
        const { claimChatKnowledgeContinuation } = await import('../../../services/chat/ChatTurnLifecycleService')
        if (!await claimChatKnowledgeContinuation(trx, { tenantId: params.tenantId, sessionId: params.sessionId,
          runId: params.runId, pendingId: cause.causeId })) continue
      }
      if (cause.eventType === 'session.presentation_finished') {
        const row = rows.find(candidate => candidate.id === cause.causeId)!
        if (!(await claimPresentationCompletionWake(trx, {
          tenantId: params.tenantId, sessionId: params.sessionId, runId: params.runId,
          cause: { ...row, session_id: params.sessionId }, now: boundaryTime,
        }))) continue
        const jobId = String(cause.payload.job_id)
        if (presentationJobs.has(jobId)) continue
        presentationJobs.add(jobId)
      }
      causes.push(cause.eventType === 'proactive.wakeup' ? { ...cause,
        payload: await readProactiveWakeDetail(trx, params.tenantId, {
          id: cause.causeId, event_payload: cause.payload,
        }),
      } : cause)
    }
    return causes.length
      ? { outcome: 'ready' as const, causes }
      : { outcome: 'none' as const, causes: [] as [] }
  })
}

/**
 * Acknowledges causes only after the caller has durably terminalized the exact run. If the process
 * crashes before this transaction, the untouched rows drive a canonical successor instead.
 */
export async function acknowledgeSessionWakeCausesForDurableRunOutcome(params: {
  db: Kysely<Database>
  tenantId: string
  sessionId: string
  runId: string
  applications: readonly { causeId: string; iteration: number }[]
  acknowledgedAt?: Date
}): Promise<AcknowledgeSessionWakeCausesResult> {
  if (!params.applications.length) return { outcome: 'acknowledged', causeIds: [] }
  const uniqueIds = new Set(params.applications.map((item) => item.causeId))
  if (
    uniqueIds.size !== params.applications.length ||
    params.applications.some(
      (item) => !item.causeId || !Number.isInteger(item.iteration) || item.iteration < 1
    )
  ) {
    throw new Error('Invalid session wake cause acknowledgement set.')
  }
  const acknowledgedAt = params.acknowledgedAt ?? new Date()

  return params.db.transaction().execute(async (trx) => {
    const session = await lockWakeAcknowledgementSession(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId })
    if (
      !session ||
      (session.active_run_id !== params.runId &&
        !(session.active_run_id === null && session.status === 'completed'))
    ) {
      return { outcome: 'fenced' as const, causeIds: [] as [] }
    }
    const run = await lockWakeAcknowledgementRun(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId, runId: params.runId })
    if (!run?.finished_at) return { outcome: 'not_terminal' as const, causeIds: [] as [] }
    if (session.active_run_id === null) {
      if (session.source_entity_type === 'chat_thread') {
        const thread = await getThreadLastAgentRun(agentSessionScope(params.tenantId, trx), session.source_entity_id)
        if (thread?.last_agent_run_id !== params.runId) {
          return { outcome: 'fenced' as const, causeIds: [] as [] }
        }
      } else {
        const latestRun = await getLatestWakeSessionRun(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId })
        if (latestRun?.id !== params.runId) {
          return { outcome: 'fenced' as const, causeIds: [] as [] }
        }
      }
    }

    const pendingRows = await loadPendingWakeCauseRows(trx, { ...params, forUpdate: true })
    const pendingCauses = sessionWakeCausesFromRows(pendingRows, params)
    const pendingById = new Map(pendingCauses.map((cause) => [cause.causeId, cause]))
    // Proactive's exact canonical reply writer seals its cause atomically with the reply.
    // Treat that precise durable winner as an idempotent acknowledgement after a crash/replay.
    const committedProactive = await trx.selectFrom('agent_session_pending_event').select('id')
      .where('tenant_id', '=', params.tenantId).where('session_id', '=', params.sessionId)
      .where('id', 'in', [...uniqueIds]).where('event_type', '=', 'proactive.wakeup')
      .where('processed_at', 'is not', null)
      .where(sql<boolean>`event_payload->>'outcome' IN ('completed', 'failed', 'cancelled') AND event_payload->>'completed_run_id' = ${params.runId}`)
      .execute()
    const committedInterjections = await trx.selectFrom('agent_session_pending_event').select('id')
      .where('tenant_id', '=', params.tenantId).where('session_id', '=', params.sessionId)
      .where('id', 'in', [...uniqueIds]).where('event_type', '=', 'chat.user_message.interject')
      .where('processed_at', 'is not', null).where('disposition', 'in', ['consumed', 'superseded'])
      .where(sql<boolean>`event_payload->>'applied_run_id' = ${params.runId}`).execute()
    const committedIds = new Set([...committedProactive, ...committedInterjections].map(row => row.id))
    for (const causeId of uniqueIds) {
      if (committedIds.has(causeId)) continue
      if (!pendingById.has(causeId)) {
        throw new Error(`Session wake cause ${causeId} is not pending for durable acknowledgement.`)
      }
    }
    const earliestBefore = pendingCauses.find(cause => cause.eventType !== 'chat.user_message.interject') ?? null
    const wakeScheduleOwned = Boolean(
      earliestBefore && session.next_recheck_at?.getTime() === earliestBefore.availableAt.getTime()
    )

    const acknowledgedIds = new Set<string>(committedIds)
    for (const application of params.applications) {
      if (committedIds.has(application.causeId)) continue
      const row = pendingRows.find((candidate) => candidate.id === application.causeId)!
      if (row.event_type === 'chat.user_message.interject') {
        // Only the atomic final-reply transaction may consume an interjection.
        continue
      }
      if (row.event_type === 'chat.knowledge.pending') {
        const payload = row.event_payload as Record<string, unknown>
        if (payload.continuation_run_id !== params.runId ||
            !['delivered', 'no_useful_addition'].includes(String(payload.state))) continue
      }
      if (row.event_type === 'session.presentation_finished' &&
          !(await hasPersistedPresentationCompletion(trx, params.tenantId,
            { ...row, session_id: params.sessionId }))) continue
      const updated = await trx
        .updateTable('agent_session_pending_event')
        .set({
          processed_at: acknowledgedAt,
          disposition: 'consumed',
          event_payload: {
            ...(row.event_payload as Record<string, unknown>),
            [SESSION_WAKE_CAUSE_APPLICATION_KEY]: {
              run_id: params.runId,
              iteration: application.iteration,
              applied_at: acknowledgedAt.toISOString(),
              durable_outcome: true,
            },
          },
        })
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', params.sessionId)
        .where('id', '=', application.causeId)
        .where('processed_at', 'is', null)
        .returning('id')
        .executeTakeFirst()
      if (!updated) {
        throw new Error(`Session wake cause ${application.causeId} lost its acknowledgement fence.`)
      }
      acknowledgedIds.add(application.causeId)
    }

    const remaining = pendingCauses.filter((cause) => cause.eventType !== 'chat.user_message.interject' && !acknowledgedIds.has(cause.causeId))
    const remainingWakeAt = remaining[0]?.availableAt ?? null
    const retainedExistingSchedule = wakeScheduleOwned ? null : session.next_recheck_at
    const nextRecheckAt = remainingWakeAt
      ? !retainedExistingSchedule || remainingWakeAt < retainedExistingSchedule
        ? remainingWakeAt
        : retainedExistingSchedule
      : retainedExistingSchedule
    if (nextRecheckAt?.getTime() !== session.next_recheck_at?.getTime()) {
      await acknowledgeWakeSessionSchedule(agentSessionScope(params.tenantId, trx), {
        sessionId: params.sessionId, nextRecheckAt, acknowledgedAt,
        activeRunId: session.active_run_id === null ? null : params.runId,
      })
    }

    return { outcome: 'acknowledged' as const, causeIds: [...acknowledgedIds] }
  })
}
