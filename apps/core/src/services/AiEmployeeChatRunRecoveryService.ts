import { excludeExternalAgentSession } from './chat/ExternalSessionPredicate'
import { withChatSender } from './chat/ChatSenderParams'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { keysetPage } from '../db/paging'
import { readProactiveBinding } from './ProactivePolicy'
import { proactiveQueueWaitExempt } from './ProactiveRunPolicy'
import { metadataMap } from '../ai-employees/canonical/tools/metadata'
import { CanonicalAgentContextDeliveryManifestError } from '../toolbroker/harness/CanonicalAgentContextBuilder'
import { isProviderContextCapacityRejection } from '../ai-runtime/gateway/ProviderClientDispatcher'
import { describeRunFailure, RunFailureFinalizationError } from '../ai-employees/canonical/runtime/runTerminalGuards'
import { knowledgeSupplementOriginGone } from './chat/ChatKnowledgeSupplement'
import { pendingEventUuidReference } from './chat/pendingEventUuidReference'
import { ChatTurnLifecycleService, readCompletedWriteRefusal, terminalChatTurnRecoveryCandidates } from './chat/ChatTurnLifecycleService'
import { classifyProviderFailure, type ProviderFailure } from '../ai-runtime/usage/providerKeyIssue'
import { getProviderModelCapability } from '../ai-runtime/capabilities'
import { detectCurrentMessageLanguage, loadCanonicalPromptPreferences } from '../ai-employees/canonical/promptContext'
import { notifyProviderKeyIssueFromFailure, notifyTenantAIBudgetExceeded } from './ProviderKeyIssueNotifier'
import { readTenantDailyAIBudget } from '../ai-runtime/usage/budget/AIBudgetNotice'
import { CHAT_TEST_ACTOR_PATTERN } from '../ai-employees/types'
import crypto from 'crypto'
import type { Job } from 'bullmq'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { getAiEmployeeRunQueue, getAiEmployeeRunQueues, type AiEmployeeRunJobData } from '../queues'
import {
  getAiEmployeeChatRuntimeLimits,
  type AiEmployeeChatRuntimeLimits,
} from '../config/chatRuntimeLimits'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import {
  updateAgentSessionForCurrentRun,
  updateChatThreadForCurrentRun,
} from './chat/ChatRunStateFence'
import { chatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import { runEndNotice } from '../db/operations/runEndNotice'
import { runFailedSemanticFields, providerFailedSemanticFields, chatProviderFailureContent, supersedeBackgroundHandoff, type ChatProviderFailure, type ChatRunFailureLimit, type ChatSemanticMessageFields, type ChatPreparationFailureNotice, preparationFailedSemanticFields, chatReplyRetainedCopy } from './chat/chatSemanticMessages'
import { recoverPresentationCompletionWakes } from './chat/PresentationCompletionDeliveryService'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { listTenantsWithWork } from '../db/repositories/tenantWork'
import { readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime } from '../heartbeat/rollout'

type Db = ReturnType<typeof getDatabase>


/** Mechanical capacity only; never a permission/source-integrity error or arbitrary provider400. */
export function isChatContextCapacityFailure(error: unknown): boolean {
  return isProviderContextCapacityRejection(error) ||
    (error instanceof CanonicalAgentContextDeliveryManifestError && [
      'CONTEXT_DELIVERY_MANIFEST_ITEM_OVERFLOW', 'CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW',
      'CONTEXT_DELIVERY_RECEIPT_BYTE_OVERFLOW', 'CONTEXT_DELIVERY_RECEIPT_ROW_OVERFLOW',
      'CONTEXT_DELIVERY_REF_OVERFLOW',
    ].includes(error.code))
}

/** Budget admission may fail without a provider-bound attempt. The retained code is authority. */
async function loadChatRunBudgetFailure(db: Db, tenantId: string, threadId: string, runId: string, failureCode?: unknown) {
  return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: tenantId, isPlatformAdmin: false }, async () => {
  const row = await agentSessionRepository.recoveryReadBudgetFailure(agentSessionRepository.agentSessionScope(tenantId, db), threadId, runId)
  const error = row?.error_json as { code?: unknown } | null | undefined
  // The failing turn's own code counts too: its run is not yet stored as failed when this reads it.
  if (!row || (error?.code !== 'AI_BUDGET_EXCEEDED' && failureCode !== 'AI_BUDGET_EXCEEDED')) return null
  const provenance = row?.tool_scope_snapshot_json as { origin?: unknown; test_actor?: unknown } | null
  const budgetKey = provenance?.origin === 'acceptance' || provenance?.origin === 'lane_test' ||
    (typeof provenance?.test_actor === 'string' && CHAT_TEST_ACTOR_PATTERN.test(provenance.test_actor))
    ? 'ai-cost-test' : 'ai-cost-total'
  const budget = await readTenantDailyAIBudget(db, tenantId, budgetKey).catch((error) => {
    console.error('[chat] Could not read refused AI budget', { tenantId, runId, error })
    return null
  })
  const fields: ChatSemanticMessageFields = {
    semantic_type: 'error_notice',
    message_key: budgetKey === 'ai-cost-test'
      ? budget ? 'chat.notice.aiTestBudgetExceeded' : 'chat.notice.aiTestBudgetExceededUnavailable'
      : budget ? 'chat.notice.aiBudgetExceeded' : 'chat.notice.aiBudgetExceededUnavailable',
    message_params: budget ? { used: budget.used, limit: budget.limit } : {},
    superseded_by_message_id: null,
  }
  await notifyTenantAIBudgetExceeded({ tenantId, actorUserId: row!.owner_user_id, budget, budgetKey })
    .catch((error) => console.error('[chat] Could not notify AI budget refusal', { tenantId, runId, error }))
  return fields

  })
}

export type AiEmployeeChatRecoveryReason =
  | 'runtime_timeout'
  | 'stale_progress_timeout'
  | 'runtime_stalled'
  | 'queue_wait_timeout'
  | 'worker_failed'

export interface AiEmployeeChatRecoveryResult {
  scanned_active: number
  recovered_active: number
  scanned_orphaned_active: number
  recovered_orphaned_active: number
  scanned_waiting: number
  recovered_waiting: number
  scanned_background: number
  released_background: number
  cancelled_background_dependencies: number
  skipped_durable_steps: number
  scanned_queued: number
  recovered_queued: number
  errors: number
}

export interface AiEmployeeChatBackgroundWatchdogResult {
  scanned: number
  released: number
  cancel_requested: number
  errors: number
}

const TERMINAL_BROKER_RUN_STATUSES = new Set<string>([
  'partial',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
])

interface BackgroundDependencyRow {
  tenant_id: string
  turn_id: string
  thread_id: string
  agent_session_id: string | null
  active_run_id: string | null
  turn_updated_at: Date | string | null
  broker_run_id: string | null
  broker_status: string | null
  broker_semantic_progress_at: Date | string | null
  broker_started_at: Date | string | null
  broker_created_at: Date | string | null
  broker_completed_at: Date | string | null
}

function timestampMs(value: Date | string | null | undefined): number | null {
  if (!value) return null
  const parsed = value instanceof Date ? value.getTime() : Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}

export type BackgroundDependencyReleaseReason =
  | 'stale_progress'
  | 'terminal_dependency'
  | 'no_dependency'

export type BackgroundDependencyVerdict =
  | { action: 'wait' }
  | {
      action: 'release'
      reason: BackgroundDependencyReleaseReason
      cancel_run_ids: string[]
    }

/**
 * R3, the whole decision, as arithmetic over timestamps.
 *
 * A chat turn parked in `waiting_for_background_dependency` had no deadline of
 * any kind. Run 51e58d9b left one waiting 49 minutes and it was released only
 * because a human cancelled the engine by hand. Nothing in the existing sweep
 * could see it: the origin agent run is `finished_at`-stamped and the session
 * is `yielding` by the time the turn parks, so all three passes of
 * `recoverStuckChatRuns` filter it out, and `recoverReadyHandoffs` only fires
 * once the dependency has *already* terminalized.
 *
 * Three ways out, and one way to keep waiting:
 *
 * - A live dependency that is still stamping progress is working. Keep waiting,
 *   however long it takes -- the two runs that produced usable answers took
 *   3m51s and 6m16s of continuous progress, and this rule must not touch them.
 * - A live dependency whose progress clock has not moved for the whole window is
 *   the incident's shape. Cancel it and release the turn.
 * - A dependency that is terminal while the turn still waits means delivery is
 *   not coming. Release -- but only after the same window has passed since it
 *   terminalized, so the handoff sweep gets a fair chance to deliver a real
 *   answer first.
 * - A parked turn with no dependency row at all has nothing to wait for.
 *
 * Deliberately keyed on `tool_broker_run`, not on WorkPlanner: every background
 * dependency in this runtime is a broker run, so this guards evidence research,
 * chat upload preparation, case and opportunity research and briefs alike.
 */
export function judgeBackgroundDependency(input: {
  nowMs: number
  staleAfterMs: number
  turnUpdatedAtMs: number | null
  dependencies: Array<{
    run_id: string | null
    status: string | null
    last_progress_ms: number | null
    completed_at_ms: number | null
  }>
}): BackgroundDependencyVerdict {
  const waitingSinceMs = input.turnUpdatedAtMs ?? input.nowMs
  if (input.nowMs - waitingSinceMs < input.staleAfterMs) return { action: 'wait' }

  const live = input.dependencies.filter(
    (dependency) =>
      dependency.run_id && !TERMINAL_BROKER_RUN_STATUSES.has(String(dependency.status ?? ''))
  )

  if (live.length > 0) {
    const lastProgressMs = live.reduce(
      (latest, dependency) => Math.max(latest, dependency.last_progress_ms ?? waitingSinceMs),
      Number.NEGATIVE_INFINITY
    )
    if (input.nowMs - lastProgressMs < input.staleAfterMs) return { action: 'wait' }
    return {
      action: 'release',
      reason: 'stale_progress',
      cancel_run_ids: live.flatMap((dependency) => (dependency.run_id ? [dependency.run_id] : [])),
    }
  }

  if (input.dependencies.length === 0) {
    return { action: 'release', reason: 'no_dependency', cancel_run_ids: [] }
  }

  const lastCompletedMs = input.dependencies.reduce(
    (latest, dependency) =>
      Math.max(latest, dependency.completed_at_ms ?? Number.NEGATIVE_INFINITY),
    Number.NEGATIVE_INFINITY
  )
  if (Number.isFinite(lastCompletedMs) && input.nowMs - lastCompletedMs < input.staleAfterMs) {
    return { action: 'wait' }
  }
  return { action: 'release', reason: 'terminal_dependency', cancel_run_ids: [] }
}

interface ChatJobRef {
  tenantId: string
  threadId: string
  turnId?: string | null
  sessionId?: string | null
  runId?: string | null
  requestedByUserId?: string | null
}

const RECOVERED_STOP_REASONS = new Set<string>([
  'runtime_timeout',
  'stale_progress_timeout',
  'runtime_stalled',
  'queue_wait_timeout',
  'worker_failed',
  'chat_turn_replayed',
])

// `createAiEmployeeWorker` does not override BullMQ's Worker option. With the locked BullMQ
// 5.67.2 dependency the effective default is one stalled replay; the second lockless stall fails
// the job and the existing failed listener calls `finalizeChatJobFailure`.
const CHAT_WORKER_MAX_STALLED_COUNT = 1

function isChatJobData(data: unknown): data is AiEmployeeRunJobData {
  if (!data || typeof data !== 'object') return false
  const record = data as Partial<AiEmployeeRunJobData>
  return (
    record.session_type === 'chat' ||
    record.source_type === 'chat' ||
    record.source_entity_type === 'chat_thread' ||
    Boolean(record.chat_thread_id)
  )
}

function chatJobRef(job: Job<AiEmployeeRunJobData> | undefined | null): ChatJobRef | null {
  const data = job?.data
  if (!isChatJobData(data)) return null
  const tenantId = data.tenant_id?.trim()
  const threadId = (data.chat_thread_id ?? data.source_entity_id ?? data.task_id ?? '')?.trim()
  if (!tenantId || !threadId) return null
  return {
    tenantId,
    threadId,
    turnId: data.chat_turn_id ?? null,
    sessionId: data.agent_session_id ?? null,
    requestedByUserId: data.requested_by_user_id ?? null,
  }
}

async function isExternalRecoveryJob(db: Db, ref: ChatJobRef): Promise<boolean> {
  return runWithDatabaseTenantContext(
    { ...getDatabaseTenantContext(), tenantId: ref.tenantId, isPlatformAdmin: false },
    async () => {
      if (ref.turnId) {
        const externalTurn = await db.selectFrom('chat_turn as turn').select('turn.id')
          .where('turn.tenant_id', '=', ref.tenantId).where('turn.id', '=', ref.turnId)
          .where(sql<boolean>`NOT (${excludeExternalAgentSession('turn')})`).executeTakeFirst()
        if (externalTurn) return true
      }
      if (!ref.sessionId) return false
      const session = await db.selectFrom('agent_session').select('id')
        .where('tenant_id', '=', ref.tenantId).where('id', '=', ref.sessionId)
        .where('session_type', '=', 'external').executeTakeFirst()
      return Boolean(session)
    }
  )
}

async function humanChatQueueWaitExempt(db: Db, ref: ChatJobRef): Promise<boolean> {
  const { tenantId, threadId, turnId } = ref
  if (!turnId) return false
  const turn = await runWithDatabaseTenantContext(
    { ...getDatabaseTenantContext(), tenantId, isPlatformAdmin: false },
    () => db.selectFrom('chat_turn as turn')
      .innerJoin('chat_messages as source', join => join
        .onRef('source.id', '=', 'turn.user_message_id')
        .onRef('source.thread_id', '=', 'turn.thread_id'))
      .select('turn.id')
      .where('turn.tenant_id', '=', tenantId)
      .where('turn.thread_id', '=', threadId)
      .where('turn.id', '=', turnId)
      .where('source.role', '=', 'user')
      .executeTakeFirst()
  )
  return Boolean(turn)
}

/** Persisted fallback is user-facing too (copy/export/assistive and older clients). */
function recoveryMessage(reason: AiEmployeeChatRecoveryReason, language?: string | null): string {
  const copy = chatReplyRetainedCopy(language)
  switch (reason) {
    case 'queue_wait_timeout': return copy.queueWaitTimeout
    case 'runtime_stalled':
    case 'stale_progress_timeout': return copy.stalled
    case 'runtime_timeout': return copy.runtimeTimeout
    case 'worker_failed': return chatProviderFailureContent(null, language)
  }
}

function preparationFailureMessage(notice: ChatPreparationFailureNotice, language?: string | null): string {
  return chatReplyRetainedCopy(language)
    .preparationFailed(notice.attachmentCount, notice.elapsedSeconds, notice.retryState === 'exhausted')
}

/** The reader's language of a failure notice, as for provider failures: the message being answered, else the profile. */
async function failureNoticeLanguage(db: Db, tenantId: string, threadId: string, turnId?: string | null) {
  try {
    const turns = db.selectFrom('chat_turn as turn')
      .innerJoin('chat_messages as source', 'source.id', 'turn.user_message_id')
      .select(['source.content', 'turn.requested_by_user_id'])
      .where('turn.tenant_id', '=', tenantId).where('turn.thread_id', '=', threadId)
    const turn = await (turnId ? turns.where('turn.id', '=', turnId) : turns.orderBy('turn.created_at', 'desc'))
      .limit(1).executeTakeFirst()
    if (!turn?.requested_by_user_id) return null
    return detectCurrentMessageLanguage(turn.content ?? '') ??
      (await loadCanonicalPromptPreferences(db, tenantId, turn.requested_by_user_id)).user_language.primary_language
  } catch {
    return null // A notice must still be written; the catalogue's default language is used.
  }
}

function recoveryLabel(reason: AiEmployeeChatRecoveryReason): string {
  switch (reason) {
    case 'queue_wait_timeout':
      return 'Anfrage konnte nicht starten'
    case 'worker_failed':
      return 'Antwort konnte nicht abgeschlossen werden'
    case 'runtime_stalled':
    case 'stale_progress_timeout':
      return 'Bearbeitung ohne Fortschritt beendet'
    case 'runtime_timeout':
    default:
      return 'Zeitlimit der Bearbeitung erreicht'
  }
}

async function loadChatSession(db: Db, tenantId: string, threadId: string, sessionId?: string) {
  return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: tenantId, isPlatformAdmin: false }, async () => {
  return agentSessionRepository.recoveryReadChatSession(agentSessionRepository.agentSessionScope(tenantId, db), threadId, sessionId)

  })
}

async function loadLatestRunId(
  db: Db,
  tenantId: string,
  sessionId: string
): Promise<string | null> {
  return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: tenantId, isPlatformAdmin: false }, async () => {
  const row = await agentSessionRepository.recoveryReadLatestRun(agentSessionRepository.agentSessionScope(tenantId, db), sessionId)
  return row?.id ?? null

  })
}

/**
 * Keep the legacy watchdog out of the one exact same-turn replay BullMQ already owns. This is
 * deliberately not an active-job exemption: only completed successful reads may precede replay;
 * before the first stalled scan, an active job must be
 * lockless; after that one replay, an active job must hold its current lock and stay inside the
 * existing hard runtime window. Failed, removed, completed, exhausted, or ambiguous jobs fall
 * through to ordinary terminal recovery.
 */
async function shouldDeferToBullMqChatReplay(input: {
  db: Db
  queue: ReturnType<typeof getAiEmployeeRunQueue>
  tenantId: string
  threadId: string
  sessionId: string
  runId: string
  turnId: string
  nowMs: number
  hardRuntimeMs: number
}): Promise<boolean> {
  return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: input.tenantId, isPlatformAdmin: false }, async () => {
  try {
    const readOnlyToolKeys = Object.entries(metadataMap)
      .filter(([, metadata]) => metadata.side_effects === false)
      .map(([toolKey]) => toolKey)
    const candidate = await agentSessionRepository.recoveryReadBullMqReplayCandidate(agentSessionRepository.agentSessionScope(input.tenantId, input.db), input, readOnlyToolKeys)

    if (!candidate?.queue_job_id) return false
    // Re-read the queue row instead of trusting a `getJobs` snapshot: the stalled checker may
    // have moved it and incremented `stalledCounter` since the watchdog enumerated active jobs.
    let actualQueue = input.queue
    let job = await actualQueue.getJob(candidate.queue_job_id)
    if (!job) {
      for (const queue of getAiEmployeeRunQueues()) {
        if (queue === actualQueue) continue
        const candidateJob = await queue.getJob(candidate.queue_job_id)
        if (candidateJob) { actualQueue = queue; job = candidateJob; break }
      }
    }
    if (!job || job.id !== candidate.queue_job_id || Number(job.opts.attempts) !== 1) return false
    const ref = chatJobRef(job)
    if (
      !ref ||
      ref.tenantId !== input.tenantId ||
      ref.threadId !== input.threadId ||
      ref.turnId !== input.turnId ||
      ref.sessionId !== input.sessionId
    ) {
      return false
    }

    const stalledCount = Number(job.stalledCounter)
    const processedAtMs = Number(job.processedOn)
    if (
      !Number.isSafeInteger(stalledCount) ||
      stalledCount < 0 ||
      stalledCount > CHAT_WORKER_MAX_STALLED_COUNT ||
      !Number.isFinite(processedAtMs) ||
      processedAtMs <= 0 ||
      input.nowMs - processedAtMs >= input.hardRuntimeMs
    ) {
      return false
    }

    const state = await job.getState()
    if (state !== 'waiting' && state !== 'active') return false

    // `Queue.client`/`Queue.toKey` are BullMQ's public read surface. Never expose the lock token;
    // a missing lock is required for an already-requeued job and lets BullMQ's stalled checker
    // claim an active job that has not yet reached its first stalled scan.
    const redis = await actualQueue.client
    const lockPresent = (await redis.exists(actualQueue.toKey(`${job.id}:lock`))) > 0
    if (state === 'waiting') {
      // BullMQ increments the counter before returning the one stalled job to the existing wait
      // list. A waiting counter-1 job without a lock is that bounded replay, not a fresh item.
      return stalledCount === CHAT_WORKER_MAX_STALLED_COUNT && !lockPresent
    }
    if (stalledCount < CHAT_WORKER_MAX_STALLED_COUNT) return !lockPresent
    return stalledCount === CHAT_WORKER_MAX_STALLED_COUNT && lockPresent
  } catch {
    // Unknown queue or database state is not authority to defer existing terminal recovery.
    return false
  }

  })
}

/** Unsettled P06 authority stays protected; a settled unavailable continuation may finalize. */
export async function hasOpenDurableStepRecoveryState(
  db: Db,
  tenantId: string,
  sessionId: string,
  runId: string | null
): Promise<boolean> {
  return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: tenantId, isPlatformAdmin: false }, async () => {
  const session = await agentSessionRepository.recoveryReadSessionContinuation(agentSessionRepository.agentSessionScope(tenantId, db), sessionId)
  const settledContinuation = session?.decision_state === 'recovery_blocked_continuation'
  if (session?.decision_state?.startsWith('recovery_blocked') && !settledContinuation) return true
  if (!runId) return settledContinuation
  const openStep = await agentSessionRepository.recoveryReadOpenStep(agentSessionRepository.agentSessionScope(tenantId, db), sessionId, runId, settledContinuation)
  if (openStep) return true
  const recoveryAsk = await db
    .selectFrom('agent_session_ask').select('id')
    .where('tenant_id', '=', tenantId).where('session_id', '=', sessionId).where('status', '=', 'open')
    .$if(!settledContinuation, query => query.where(sql<boolean>`resume_payload -> 'recovery' ->> 'schema' = 'sara.step-recovery.confirmation.v1'`))
    .executeTakeFirst()
  if (recoveryAsk) return true
  if (!settledContinuation) return false
  if (session?.active_run_id !== runId) return true
  // P06 already settled the unavailable continuation as a nonretryable failure. It has no
  // unresolved step/ask authority left; only an expired exact current run may reach finalization.
  const settled = await agentSessionRepository.recoveryReadSettledContinuation(agentSessionRepository.agentSessionScope(tenantId, db), sessionId, runId)
  if (!settled) return true
  return hasUnexpiredChatProviderAttempt(db, tenantId, runId, new Date())

  })
}

async function loadLastRuntimeProgressAt(
  db: Db,
  tenantId: string,
  sessionId: string,
  runId: string
): Promise<Date | null> {
  const lastProgress = await db.selectFrom('agent_session_progress_event')
    .select(sql<Date>`max(created_at)`.as('last_progress_at'))
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', sessionId)
    .where('event_type', '=', 'chat.progress')
    .where(sql<boolean>`event_payload ->> 'run_id' = ${runId}`)
    .executeTakeFirst()

  return ((lastProgress as any)?.last_progress_at as Date | null | undefined) ?? null
}

/** A provider's declared deadline is progress authority while its immutable attempt has no
 * terminal outcome. Match both tenant and exact run; unrelated calls cannot keep a run alive. */
export async function hasUnexpiredChatProviderAttempt(db: Db, tenantId: string, runId: string, now: Date): Promise<boolean> {
  const attempt = await db.selectFrom('ai_provider_attempt as attempt')
    .leftJoin('ai_provider_attempt_outcome as outcome', join => join
      .onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
      .onRef('outcome.attempt_id', '=', 'attempt.id'))
    .select('attempt.id').where('attempt.tenant_id', '=', tenantId)
    .where('attempt.run_id', '=', runId).where('attempt.deadline_at', '>', now)
    .where('outcome.attempt_id', 'is', null).limit(1).executeTakeFirst()
  return Boolean(attempt)
}

/** Read only the latest exact run attempt: an older failed retry cannot override later success. */
export async function loadChatRunProviderFailure(db: Db, tenantId: string, runId: string, reported?: ProviderFailure | null) {
  return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: tenantId, isPlatformAdmin: false }, async () => {
  const attempt = await agentSessionRepository.recoveryReadLatestProviderAttempt(agentSessionRepository.agentSessionScope(tenantId, db), runId)
  if (!attempt || !['failed', 'timed_out', 'unknown'].includes(attempt.terminal_status ?? '')) return null
  // The immutable attempt outcome proves whether provider transport started, while the exact run
  // retains the caller-facing cause (for example a missing admission or an exhausted budget).
  const error = {
    code: attempt.error_code,
    httpStatus: attempt.http_status,
    cause: attempt.run_error_json,
  }
  const classified = reported ?? classifyProviderFailure(attempt.run_error_json) ??
    classifyProviderFailure(error, attempt.resolved_provider)
  if (!classified) return null
  const providerMessage = (attempt.run_error_json as { message?: unknown } | null)?.message
  // Only surface the fixed diagnosis, never the provider's raw error text.
  const reason = classified.reason === 'request_rejected' &&
    typeof providerMessage === 'string' && /\b(?:input_schema\b|tools\.)/i.test(providerMessage)
    ? 'tool_schema_rejected' : classified.reason
  const failure: ChatProviderFailure = {
    ...classified,
    reason,
    model: getProviderModelCapability({ provider: attempt.resolved_provider, model: attempt.resolved_model })?.label ??
      attempt.resolved_model,
  }
  return { failure, observation: {
    tenantId, actorUserId: attempt.actor_user_id, provider: attempt.resolved_provider,
    model: attempt.resolved_model, credentialId: attempt.credential_id, workload: attempt.workload, error,
  } }

  })
}

async function loadLastPendingUserMessageId(
  db: Db,
  tenantId: string,
  sessionId: string
): Promise<string | null> {
  const rows = await db
    .selectFrom('agent_session_pending_event')
    .select(['event_payload', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', sessionId)
    .where('event_type', '=', 'chat.message.created')
    .where('processed_at', 'is', null)
    .orderBy('created_at', 'asc')
    .execute()

  let lastMessageId: string | null = null
  for (const row of rows) {
    const payload =
      row.event_payload &&
      typeof row.event_payload === 'object' &&
      !Array.isArray(row.event_payload)
        ? (row.event_payload as Record<string, unknown>)
        : null
    if (typeof payload?.message_id === 'string' && payload.message_id.trim()) {
      lastMessageId = payload.message_id.trim()
    }
  }
  return lastMessageId
}

async function emitRecoveryProgress(params: {
  db: Db
  tenantId: string
  sessionId: string
  runId: string
  threadId: string
  reason: AiEmployeeChatRecoveryReason
  message: string
  preservedReply?: boolean
  preparationFailure?: ChatPreparationFailureNotice
}) {
  const now = new Date()
  const dedupeKey = `chat.recovery:${params.runId}:${params.reason}`
  const existing = await params.db
    .selectFrom('agent_session_pending_event')
    .select(['id'])
    .where('tenant_id', '=', params.tenantId)
    .where('session_id', '=', params.sessionId)
    .where('dedupe_key', '=', dedupeKey)
    .executeTakeFirst()
  if (existing) return

  await params.db
    .insertInto('agent_session_progress_event')
    .values({
      id: crypto.randomUUID(),
      session_id: params.sessionId,
      tenant_id: params.tenantId,
      event_type: 'chat.progress',
      dedupe_key: dedupeKey,
      merge_key: 'chat.progress',
      event_payload: {
        thread_id: params.threadId,
        session_id: params.sessionId,
        run_id: params.runId,
        step_index: 9999,
        tool_name: 'chat_runtime_recovery',
        label: recoveryLabel(params.reason),
        phase: params.preservedReply ? 'completed' : 'errored',
        status: params.preservedReply ? 'complete' : 'error',
        detail: params.preparationFailure
          ? `${params.message}\nGrund: ${params.preparationFailure.code}; Phase: ${params.preparationFailure.phase}` : params.message,
        error: params.preparationFailure ? JSON.stringify({ error_code: params.preparationFailure.code, retryable: false,
          details: { phase: params.preparationFailure.phase } }) : null,
        presentation_scope: 'debug',
        progress_key: 'chat_runtime_recovery',
      },
      created_at: now,
      processed_at: null,
    })
    .onConflict(conflict => conflict.columns(['tenant_id', 'session_id', 'dedupe_key']).doNothing())
    .execute()
}

async function insertRecoveryMessage(params: {
  db: Db
  tenantId: string
  threadId: string
  sessionId: string | null
  runId: string | null
  sourceMessageId: string | null
  message: string
  reason: AiEmployeeChatRecoveryReason
  semanticFailureReason?: 'context_capacity'
  limit?: ChatRunFailureLimit
  providerFailure?: ChatProviderFailure | null
  budgetFailure?: ChatSemanticMessageFields | null
  preparationFailure?: ChatPreparationFailureNotice
}) {
  // The keyed notice localizes the same cause as its persisted content.
  const semanticFields = params.budgetFailure ?? (params.semanticFailureReason
    ? runFailedSemanticFields(params.semanticFailureReason)
    : params.providerFailure ? providerFailedSemanticFields(params.providerFailure) : params.preparationFailure
      ? preparationFailedSemanticFields(params.preparationFailure) : runFailedSemanticFields(params.reason === 'runtime_stalled' ? 'stale_progress_timeout' : params.reason, params.limit))
  const sourceMessage = params.sourceMessageId
    ? await params.db
        .selectFrom('chat_messages')
        .select(['created_at'])
        .where('thread_id', '=', params.threadId)
        .where('id', '=', params.sourceMessageId)
        .executeTakeFirst()
    : null
  const afterSourceMessageAt = sourceMessage?.created_at ?? null

  if (params.runId) {
    // A reply of the run, or the line of the system that already ended it. There is never a second line.
    const existing = await params.db
      .selectFrom('chat_messages')
      .select(['id', 'content', 'role'])
      .where('thread_id', '=', params.threadId)
      .where(eb => eb.or([eb('role', '=', 'assistant'), runEndNotice('chat_messages')]))
      .where('semantic_type', 'is distinct from', 'understanding')
      .where('agent_session_run_id', '=', params.runId)
      .executeTakeFirst()
    if (existing) {
      if (existing.role === 'system') return
      const content = existing.content ?? ''
      const isRecoverablePlaceholder =
        content.trim() === '' ||
        content.includes('SARA is still working on this in the background') ||
        content.includes('SARA is warming up')
      if (!isRecoverablePlaceholder) return

      await params.db
        .updateTable('chat_messages')
        .set({
          role: 'system',
          content: params.message,
          reasoning_content: null,
          used_snippets: sql`'[]'::jsonb` as any,
          sources: sql`'[]'::jsonb` as any,
          ...semanticFields,
          message_params: withChatSender(semanticFields.message_params, { class: 'machine' }),
        })
        .where('id', '=', existing.id)
        .execute()
      return
    }
  }

  if (params.sessionId) {
    let existingQuery = params.db
      .selectFrom('chat_messages')
      .select(['id', 'content'])
      .where('thread_id', '=', params.threadId)
      .where('role', '=', 'assistant')
      .where('semantic_type', 'is distinct from', 'understanding')
      .where('agent_session_id', '=', params.sessionId)
      .where('agent_session_run_id', 'is', null)

    if (afterSourceMessageAt) {
      existingQuery = existingQuery.where('created_at', '>', afterSourceMessageAt)
    }

    const existing = await existingQuery.orderBy('created_at', 'asc').limit(1).executeTakeFirst()
    if (existing) {
      const content = existing.content ?? ''
      const isRecoverablePlaceholder =
        content.trim() === '' ||
        content.includes('SARA could not finish this reply') ||
        content.includes('SARA could not start') ||
        content.includes('SARA is still working on this in the background') ||
        content.includes('SARA is warming up')
      if (!isRecoverablePlaceholder) return

      await params.db
        .updateTable('chat_messages')
        .set({
          role: 'system',
          content: params.message,
          reasoning_content: null,
          used_snippets: sql`'[]'::jsonb` as any,
          sources: sql`'[]'::jsonb` as any,
          ...semanticFields,
          message_params: withChatSender(semanticFields.message_params, { class: 'machine' }),
        })
        .where('id', '=', existing.id)
        .execute()
      return
    }
  }

  const inserted = await params.db
    .insertInto('chat_messages')
    .values({
      id: crypto.randomUUID(),
      thread_id: params.threadId,
      role: 'system',
      content: params.message,
      reasoning_content: null,
      used_snippets: sql`'[]'::jsonb` as any,
      sources: sql`'[]'::jsonb` as any,
      agent_session_id: params.sessionId,
      agent_session_run_id: params.runId,
      ...semanticFields,
      message_params: withChatSender(semanticFields.message_params, { class: 'machine' }),
      created_at: new Date(),
    })
    .returning(['id'])
    .executeTakeFirst()

  /* This recovery path runs when no turn owned the run, so nothing else resolves a handoff
     placeholder the same run may have left standing. */
  if (inserted) {
    await supersedeBackgroundHandoff({
      db: params.db,
      threadId: params.threadId,
      turnId: null,
      runId: params.runId,
      supersedingMessageId: inserted.id,
    })
  }
}

/**
 * Stopping one background dependency: ask the broker run to cancel, then
 * propagate into whatever durable DAG it owns. Injected rather than imported so
 * the watchdog can be tested without a database, and so this service -- which
 * sits on the chat runtime's import path -- does not statically pull in
 * WorkPlannerService.
 */
export type BackgroundDependencyCancellationPort = (input: {
  tenantId: string
  brokerRunId: string
}) => Promise<void>

const defaultBackgroundDependencyCancellation: BackgroundDependencyCancellationPort = async (
  input
) => {
  const { toolBrokerRunService } = await import('../toolbroker/ToolBrokerRunService')
  await toolBrokerRunService.requestCancellation(input.tenantId, input.brokerRunId)
  const { cancelWorkPlannerRunsForBrokerRun } =
    await import('../workplanner/WorkPlannerBrokerCancellationService')
  await cancelWorkPlannerRunsForBrokerRun({
    tenantId: input.tenantId,
    brokerRunId: input.brokerRunId,
  })
}

const CHAT_RUN_STALL_MS = 60 * 60_000

type StalledChatRun = { tenantId: string; threadId: string; sessionId: string; runId: string }

export class AiEmployeeChatRunRecoveryService {
  constructor(
    private readonly db: Db = getDatabase(),
    private readonly cancelBackgroundDependency: BackgroundDependencyCancellationPort = defaultBackgroundDependencyCancellation
  ) {}

  async recoverStalledChatRun(
    ref: StalledChatRun,
    lease: Pick<agentSessionRepository.ChatRunStallFence, 'owner' | 'generation'>,
    now = new Date(),
  ): Promise<'renew' | 'stop' | 'recovered'> {
    const fence = { ...lease, staleBefore: new Date(now.getTime() - CHAT_RUN_STALL_MS) }
    const stalled = await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId: ref.tenantId, isPlatformAdmin: false },
      () => agentSessionRepository.recoveryReadStalledChatRun(
        agentSessionRepository.agentSessionScope(ref.tenantId, this.db), ref, fence),
    )
    if (!stalled) return 'renew'
    if (!stalled.may_finalize) return 'stop'
    const runtimeFailure = {
      checked_at: now,
      started_at: stalled.started_at,
      last_step_at: stalled.last_step_at,
      last_provider_attempt_at: stalled.last_provider_attempt_at,
      turn_completed_at: stalled.completed_at,
      lease_expires_at: stalled.lease_expires_at,
    }
    const recovered = await this.finalizeChatRun({
      ...ref, turnId: stalled.chat_turn_id, reason: 'runtime_stalled', runtimeFailure, stallFence: fence,
    })
    if (!recovered) return 'renew'
    console.info('[Chat stalled run recovered]', {
      tenant_id: ref.tenantId, session_id: ref.sessionId, run_id: ref.runId, reason: 'runtime_stalled',
      ...runtimeFailure,
    })
    return 'recovered'
  }

  async finalizeChatRun(params: {
    tenantId: string
    threadId: string
    reason: AiEmployeeChatRecoveryReason
    semanticFailureReason?: 'context_capacity'
    limit?: ChatRunFailureLimit
    errorMessage?: string | null
    providerFailure?: ProviderFailure | null
    runtimeFailure?: Record<string, unknown>
    stallFence?: agentSessionRepository.ChatRunStallFence
    turnId?: string | null
    sessionId?: string | null
    runId?: string | null
  }): Promise<boolean> {
    const context = getDatabaseTenantContext()

    return runWithDatabaseTenantContext(
      {
        tenantId: params.tenantId,
        userId: context?.userId ?? null,
        tenantRole: 'admin',
        isPlatformAdmin: false,
      },
      () => this.finalizeChatRunWithTenantContext(params)
    )
  }

  private async finalizeChatRunWithTenantContext(params: {
    tenantId: string
    threadId: string
    reason: AiEmployeeChatRecoveryReason
    semanticFailureReason?: 'context_capacity'
    limit?: ChatRunFailureLimit
    errorMessage?: string | null
    providerFailure?: ProviderFailure | null
    runtimeFailure?: Record<string, unknown>
    stallFence?: agentSessionRepository.ChatRunStallFence
    turnId?: string | null
    sessionId?: string | null
    runId?: string | null
  }): Promise<boolean> {
    const session = await loadChatSession(this.db, params.tenantId, params.threadId,
      params.stallFence ? params.sessionId ?? undefined : undefined)
    const currentRunId = session?.active_run_id
      ? session.active_run_id
      : session?.id
        ? await loadLatestRunId(this.db, params.tenantId, session.id)
        : null
    const targetRunId = params.runId ?? currentRunId
    // B owns a long-lived background session; a capacity failure never asks its owner
    // to open a user Chat. Compaction owns recovery; retain the ordinary failed-run
    // notice if that recovery itself cannot complete, under the same exact binding.
    const proactive = params.semanticFailureReason === 'context_capacity'
      ? await readProactiveBinding(this.db, params.tenantId, params.threadId) : null
    const semanticFailureReason = proactive?.settings.session_id === session?.id
      ? undefined : params.semanticFailureReason
    const now = new Date()
    const original = params.runtimeFailure?.original_error as Record<string, unknown> | undefined
    const preparationCode = original?.code
    let preparationFailure: ChatPreparationFailureNotice | undefined
    if (params.runtimeFailure?.preparation_phase === 'turn.bindings.capture' &&
        (preparationCode === 'RUN_LEASE_LOST' || preparationCode === 'CHAT_PREPARATION_TIMEOUT') &&
        targetRunId && params.turnId && session?.id) {
      const failed = await agentSessionRepository.recoveryReadFailedPreparation(agentSessionRepository.agentSessionScope(params.tenantId, this.db), targetRunId, session.id, params.turnId, params.threadId)
      if (failed) {
        const attachments = await this.db.selectFrom('chat_message_attachments').select('id')
          .where('tenant_id', '=', params.tenantId).where('message_id', '=', failed.user_message_id)
          .where('type', '=', 'asset').execute()
        const retry = await this.db.selectFrom('agent_session_pending_event').select('id')
          .where('tenant_id', '=', params.tenantId).where('session_id', '=', session.id)
          .where('dedupe_key', '=', `chat:preparation-retry:${params.turnId}`).executeTakeFirst()
        preparationFailure = { code: preparationCode, phase: 'turn.bindings.capture',
          elapsedSeconds: Math.max(1, Math.ceil((typeof params.runtimeFailure.preparation_elapsed_ms === 'number' &&
            Number.isFinite(params.runtimeFailure.preparation_elapsed_ms) && params.runtimeFailure.preparation_elapsed_ms >= 0
            ? params.runtimeFailure.preparation_elapsed_ms : now.getTime() - (timestampMs(failed.started_at) ?? now.getTime())) / 1000)),
          attachmentCount: attachments.length, retryState: retry ? 'exhausted' : 'unavailable' }
        if (preparationCode === 'RUN_LEASE_LOST' && await chatTurnLifecycleService.retryExpiredPreparationOnce({
          tenantId: params.tenantId, threadId: params.threadId, turnId: params.turnId,
          sessionId: session.id, runId: targetRunId, runtimeFailure: params.runtimeFailure!,
        })) {
          // The queued turn and once marker are durable before dispatch; the normal queued-turn
          // recovery sweep owns any crash/queue failure between this commit and enqueue.
          await chatTurnLifecycleService.dispatchNext({ tenantId: params.tenantId,
            threadId: params.threadId, sessionId: session.id, startRequestExecution: true }).catch(error => {
            console.error('[Chat preparation recovery] Retry remains queued', { event: 'chat_preparation_retry_dispatch_retained',
              runId: targetRunId, error_name: error instanceof Error ? error.name : 'UnknownError' })
          })
          return true
        }
      }
    }
    const preparationError = params.runtimeFailure?.original_error
    const preparationTimedOut = preparationError !== null && typeof preparationError === 'object' &&
      (preparationError as Record<string, unknown>).code === 'CHAT_PREPARATION_TIMEOUT'
    const effectiveLimit: ChatRunFailureLimit | undefined = params.limit ?? (preparationTimedOut
      ? { limitValue: 60, limitUnit: 'seconds' } : undefined)
    // The closed runtime_timeout key and effective limit retain the existing localized UI path.
    // Clients that display content directly receive the same notice in the reader's language.
    const noticeLanguage = await failureNoticeLanguage(this.db, params.tenantId, params.threadId, params.turnId)
    const copy = chatReplyRetainedCopy(noticeLanguage)
    const recoveryCopy = preparationFailure ? preparationFailureMessage(preparationFailure, noticeLanguage)
      : params.errorMessage?.trim() || (preparationTimedOut ? copy.preparationTimeout
        : semanticFailureReason ? copy.contextUnavailable
        : recoveryMessage(params.reason, noticeLanguage))
    const budgetFailure = targetRunId && !params.stallFence
      ? await loadChatRunBudgetFailure(this.db, params.tenantId, params.threadId, targetRunId, preparationCode) : null
    // Exact budget code first, then capacity, before any provider-attempt classification.
    const retainedProviderFailure = !params.stallFence && !budgetFailure && !semanticFailureReason && targetRunId
      ? await loadChatRunProviderFailure(this.db, params.tenantId, targetRunId, params.providerFailure) : null
    const providerFailure = budgetFailure || semanticFailureReason ? null : retainedProviderFailure?.failure ?? params.providerFailure ?? null
    const message = providerFailure ? chatProviderFailureContent(providerFailure, noticeLanguage) : recoveryCopy
    if (retainedProviderFailure && params.providerFailure == null) {
      // Recovery can win the race with the provider caller; the normal notification key still
      // collapses this with its attempt observer. A missing/failed notification cannot block closure.
      await notifyProviderKeyIssueFromFailure(retainedProviderFailure.observation).catch(() => null)
    }
    if (targetRunId && (params.reason === 'stale_progress_timeout' || params.reason === 'runtime_timeout') &&
        await hasUnexpiredChatProviderAttempt(this.db, params.tenantId, targetRunId, now)) return false

    const requiresContinuationFence = session?.decision_state === 'recovery_blocked_continuation'
    const continuationLease = requiresContinuationFence && targetRunId && session?.active_run_id === targetRunId
      ? await agentSessionRepository.recoveryReadContinuationLease(agentSessionRepository.agentSessionScope(params.tenantId, this.db), targetRunId, session.id)
      : null
    if (requiresContinuationFence && (!continuationLease?.lease_owner || !continuationLease.lease_generation)) return false

    const stalledWithoutTurn = Boolean(params.stallFence && !params.turnId)
    const turnFinalization = stalledWithoutTurn ? null : await chatTurnLifecycleService.finalizeFailure({
      tenantId: params.tenantId,
      threadId: params.threadId,
      turnId: params.turnId ?? null,
      sessionId: params.sessionId ?? session?.id ?? null,
      runId: targetRunId,
      reason: params.reason,
      semanticFailureReason: semanticFailureReason,
      limit: effectiveLimit,
      message,
      providerFailure,
      budgetFailure,
      preparationFailure,
      ...(params.runtimeFailure ? { runtimeFailure: params.runtimeFailure } : {}),
      ...(params.stallFence ? { stallFence: params.stallFence } : {}),
      ...(requiresContinuationFence && continuationLease ? { requireExpiredRunLease: { owner: continuationLease.lease_owner!, generation: Number(continuationLease.lease_generation) } } : {}),
    })
    if (requiresContinuationFence && !turnFinalization) return false
    if (turnFinalization) {
      if (
        turnFinalization.kind === 'cancelled' ||
        turnFinalization.kind === 'stale' ||
        turnFinalization.kind === 'missing'
      ) {
        return !params.stallFence
      }
      const turn = turnFinalization.turn
      const turnSessionId = turn?.agent_session_id ?? params.sessionId ?? session?.id ?? null
      const turnRunId = targetRunId
      if (turnSessionId && turnRunId) {
        await emitRecoveryProgress({
          db: this.db,
          tenantId: params.tenantId,
          sessionId: turnSessionId,
          runId: turnRunId,
          threadId: params.threadId,
          reason: params.reason,
          message,
          preservedReply: turnFinalization.message?.semantic_type === 'plain' && turn?.status === 'completed',
          preparationFailure,
        })
      }
      if (turnSessionId) {
        await chatTurnLifecycleService
          .dispatchNext({
            tenantId: params.tenantId,
            threadId: params.threadId,
            sessionId: turnSessionId,
          })
          .catch(() => null)
      }
      return true
    }
    if (params.stallFence && params.turnId) return false
    const processedUserMessageId = !stalledWithoutTurn && session?.id
      ? await loadLastPendingUserMessageId(this.db, params.tenantId, session.id)
      : null

    if (targetRunId) {
      const terminalized = await agentSessionRepository.recoveryTerminalizeRun(agentSessionRepository.agentSessionScope(params.tenantId, this.db), targetRunId, params.reason, message, params.runtimeFailure, now, params.stallFence)
      if (!terminalized) {
        if (params.stallFence) return false
        const current = await agentSessionRepository.recoveryReadRunCompletion(agentSessionRepository.agentSessionScope(params.tenantId, this.db), targetRunId)
        if (current && !current.finished_at) return false
      }
    }

    if (!session || !targetRunId) return false

    // Automatic completion has no live user turn to fail. Rearm the real result instead of
    // creating deterministic chat text or consuming a pending user message.
    if (!params.turnId && await recoverPresentationCompletionWakes(this.db, {
      tenantId: params.tenantId, sessionId: session.id, runId: targetRunId, now,
    })) {
      await updateChatThreadForCurrentRun({ db: this.db, tenantId: params.tenantId,
        threadId: params.threadId, runId: targetRunId,
        patch: { agent_status: 'idle', agent_status_updated_at: now, updated_at: now } })
      return true
    }

    const sessionUpdated = await updateAgentSessionForCurrentRun({
      db: this.db,
      tenantId: params.tenantId,
      sessionId: session.id,
      runId: targetRunId,
      patch: {
        status: params.reason === 'queue_wait_timeout' ? 'yielding' : 'failed',
        decision_state: params.reason,
        awaiting_input: false,
        lock_status: 'idle',
        active_run_id: null,
        ...(stalledWithoutTurn ? {} : { next_recheck_at: null }),
        last_forced_yield_reason: params.reason,
        updated_at: now,
      },
    })
    if (!sessionUpdated) return true

    if (!stalledWithoutTurn) {
      await this.db
        .updateTable('agent_session_pending_event')
        .set({ processed_at: now, disposition: 'session_ended' })
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', session.id)
        .where('event_type', '=', 'chat.message.created')
        .where('processed_at', 'is', null)
        .execute()
    }

    const threadUpdated = await updateChatThreadForCurrentRun({
      db: this.db,
      tenantId: params.tenantId,
      threadId: params.threadId,
      runId: targetRunId,
      patch: {
        agent_status: 'idle',
        agent_status_updated_at: now,
        last_agent_session_id: session.id,
        last_agent_run_id: targetRunId,
        ...(stalledWithoutTurn ? {} : { last_processed_user_message_id: processedUserMessageId }),
        updated_at: now,
      },
    })
    if (!threadUpdated && !stalledWithoutTurn) return true

    await emitRecoveryProgress({
      db: this.db,
      tenantId: params.tenantId,
      sessionId: session.id,
      runId: targetRunId,
      threadId: params.threadId,
      reason: params.reason,
      message,
      preparationFailure,
    })

    // A turnless stall has no reply to replace. The pending messages belong to the next dispatch.
    if (!stalledWithoutTurn) {
      const actorId = retainedProviderFailure?.observation.actorUserId
      const language = providerFailure && actorId
        ? (await loadCanonicalPromptPreferences(this.db, params.tenantId, actorId).catch(() => undefined))?.user_language.primary_language
        : null
      await insertRecoveryMessage({
        db: this.db,
        tenantId: params.tenantId,
        threadId: params.threadId,
        sessionId: session.id,
        runId: targetRunId,
        sourceMessageId: processedUserMessageId,
        preparationFailure,
        providerFailure,
        budgetFailure,
        message: providerFailure ? chatProviderFailureContent(providerFailure, language ?? noticeLanguage) : message,
        reason: params.reason,
        semanticFailureReason: semanticFailureReason,
        limit: effectiveLimit,
      })
    }

    await chatTurnLifecycleService.dispatchNext({
      tenantId: params.tenantId,
      threadId: params.threadId,
      sessionId: session.id,
    })

    return true
  }

  async finalizeChatJobFailure(
    job: Job<AiEmployeeRunJobData> | undefined,
    error: Error
  ): Promise<boolean> {
    const ref = chatJobRef(job)
    // A session-only wake does not own whichever Chat turn happens to be current when its
    // failure listener runs. Scheduled-wake pre-run recovery owns that case; this adapter may
    // terminalize only the exact turn carried by the failed queue job.
    if (!ref?.turnId) return false
    const runtimeFailure = error instanceof RunFailureFinalizationError ? error : null
    const originalError = runtimeFailure ? runtimeFailure.originalError : error
    return this.finalizeChatRun({
      tenantId: ref.tenantId,
      threadId: ref.threadId,
      reason: 'worker_failed',
      ...(isChatContextCapacityFailure(originalError) ? { semanticFailureReason: 'context_capacity' as const } : {}),
      turnId: ref.turnId,
      sessionId: ref.sessionId ?? null,
      runtimeFailure: runtimeFailure?.failureDetails ?? describeRunFailure(error),
      ...(runtimeFailure ? { runId: runtimeFailure.runId } : {}),
    })
  }

  /**
   * R3 background watchdog. Releases chat turns parked in
   * `waiting_for_background_dependency` whose dependency run has gone quiet or
   * has terminalized without delivering.
   *
   * Idempotent and race-safe by construction, not by timing. Everything the
   * method writes goes through an existing conditional writer:
   * `ToolBrokerRunService.requestCancellation` returns early on a terminal or
   * already-cancelling run, and `ChatTurnLifecycleService.finalizeFailure`
   * takes `FOR UPDATE` on the turn and re-reads it before writing -- a turn
   * that acquired a `final_message_id` in the meantime comes back
   * `already_finalized` and nothing is written. Running this twice, or
   * concurrently with the delivery path, cannot produce two notices.
   *
   * The turn also cannot end up holding both an answer and a failure notice.
   * If delivery wins, this method writes nothing. If this method wins, the
   * later `finalizeBackgroundDependencyResult` takes its repair branch,
   * overwrites the notice content in place, and clears the failure stamp back
   * to a plain reply -- so the reader sees the answer, once.
   */
  async releaseStaleBackgroundDependencies(
    options: {
      limits?: AiEmployeeChatRuntimeLimits
      limit?: number
      now?: Date
      /** Exact current canonical queue invocation, before processQueuedRun takes its lease. */
      activeInvocation?: { tenantId: string; runId: string }
      /**
       * Optional narrowing filter. Omit it for the cross-tenant sweep this
       * guard is meant to be -- a parked turn is stranded in whichever tenant
       * it happens to live in, and a sweep that only ever looks at the tenant
       * whose job happened to trigger it protects only the busy ones.
       * Measured 2026-08-31: the two turns parked since 2026-07-25 both belong
       * to a tenant whose last WorkPlanner run was 2026-08-21, so a
       * tenant-scoped sweep would not have reached them until that tenant ran
       * research again.
       *
       * `recoverStuckChatRuns`, this method's canonical home, scans every
       * tenant for the same reason.
       */
      tenantId?: string | null
    } = {}
  ): Promise<AiEmployeeChatBackgroundWatchdogResult> {
    // `chat_turn`, `agent_session_run` and `tool_broker_run` all have RLS
    // FORCED with a single `app_can_access_tenant(tenant_id)` policy, and that
    // predicate short-circuits on `app_is_platform_admin()`. Without an
    // explicit context the scan runs as `sara_app` with no tenant GUC and
    // matches nothing at all -- it would report a clean world rather than
    // fail, which is the worst way for a watchdog to be wrong. Writes are not
    // widened by this: every release re-enters its own turn's tenant context
    // through `finalizeChatRun`.
    const context = getDatabaseTenantContext()
    return runWithDatabaseTenantContext(
      {
        tenantId: options.tenantId ?? null,
        userId: context?.userId ?? null,
        tenantRole: 'admin',
        isPlatformAdmin: true,
      },
      () => this.scanStaleBackgroundDependencies({ ...options, tenantId: options.tenantId ?? null })
    )
  }

  private async scanStaleBackgroundDependencies(options: {
    limits?: AiEmployeeChatRuntimeLimits
    limit?: number
    now?: Date
    tenantId: string | null
  }): Promise<AiEmployeeChatBackgroundWatchdogResult> {
    const limits = options.limits ?? getAiEmployeeChatRuntimeLimits()
    const staleAfterMs = limits.backgroundDependencyStaleMs
    const nowMs = (options.now ?? new Date()).getTime()
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 200)
    const outcome: AiEmployeeChatBackgroundWatchdogResult = {
      scanned: 0,
      released: 0,
      cancel_requested: 0,
      errors: 0,
    }

    // A left join, so a turn parked with no discoverable dependency at all is
    // seen too rather than staying invisible forever.
    const rows: BackgroundDependencyRow[] = []
    for (const tenantId of options.tenantId ? [options.tenantId] : await listTenantsWithWork('chat_background_turns')) {
      let after: string | null = null
      do {
        const page = await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId, isPlatformAdmin: false },
          () => agentSessionRepository.listRecoveryBackgroundDependenciesPage(agentSessionRepository.agentSessionScope(tenantId, this.db), nowMs, staleAfterMs, { after, size: limit }))
        rows.push(...page.rows)
        after = page.next
      } while (after)
    }

    const byTurn = new Map<string, BackgroundDependencyRow[]>()
    for (const row of rows) {
      const key = `${row.tenant_id}:${row.turn_id}`
      const bucket = byTurn.get(key)
      if (bucket) bucket.push(row)
      else byTurn.set(key, [row])
    }
    outcome.scanned = byTurn.size

    for (const bucket of byTurn.values()) {
      const head = bucket[0]
      if (!head) continue
      const verdict = judgeBackgroundDependency({
        nowMs,
        staleAfterMs,
        turnUpdatedAtMs: timestampMs(head.turn_updated_at),
        dependencies: bucket.flatMap((row) =>
          row.broker_run_id
            ? [
                {
                  run_id: row.broker_run_id,
                  status: row.broker_status,
                  last_progress_ms:
                    timestampMs(row.broker_semantic_progress_at) ??
                    timestampMs(row.broker_started_at) ??
                    timestampMs(row.broker_created_at),
                  completed_at_ms: timestampMs(row.broker_completed_at),
                },
              ]
            : []
        ),
      })
      if (verdict.action === 'wait') continue

      const alreadyCancelling = new Set(
        bucket.flatMap((row) =>
          row.broker_run_id && row.broker_status === 'cancel_requested' ? [row.broker_run_id] : []
        )
      )

      try {
        const researchStillWorking = await runWithDatabaseTenantContext(
          {
            tenantId: head.tenant_id,
            userId: null,
            tenantRole: 'admin',
            isPlatformAdmin: false,
          },
          async () => {
            // WorkPlanner owns Research liveness and checkpoint recovery. A worker
            // restart leaves a durable nonterminal DAG without a live node lease;
            // the generic chat progress clock must not turn that gap into cancellation.
            // An existing broker cancellation remains explicit intent and must propagate.
            const protectedBrokerIds = new Set<string>()
            const researchCandidates = verdict.cancel_run_ids.filter(id => !alreadyCancelling.has(id))
            if (researchCandidates.length > 0) {
              const liveResearch = await this.db
                .selectFrom('workplanner_run as planner')
                .select('planner.parent_broker_run_id')
                .where('planner.tenant_id', '=', head.tenant_id)
                .where('planner.parent_broker_run_id', 'in', researchCandidates)
                .where('planner.capability_id', '=', 'workspace.evidence-research')
                .where('planner.status', 'in', ['queued', 'planning', 'running', 'waiting_for_background', 'waiting_for_user'])
                .where('planner.cancel_requested_at', 'is', null)
                .execute()
              for (const planner of liveResearch) {
                if (planner.parent_broker_run_id) protectedBrokerIds.add(planner.parent_broker_run_id)
              }
            }
            for (const brokerRunId of verdict.cancel_run_ids) {
              if (protectedBrokerIds.has(brokerRunId)) continue
              // Cancel before releasing. If cancelling makes a real answer
              // deliverable, the delivery path finalizes the turn first and the
              // release below becomes a no-op -- the reader gets the answer.
              await this.cancelBackgroundDependency({ tenantId: head.tenant_id, brokerRunId })
                .then(() => {
                  // `requestCancellation` returns early, without error, on a run
                  // that is already `cancel_requested`. Counting a resolved call
                  // would report a cancellation this sweep never issued, so the
                  // counter keys on the status the scan actually read. The
                  // cancel still runs: a run stuck in `cancel_requested` can
                  // have a live planner DAG that the propagation stops.
                  if (alreadyCancelling.has(brokerRunId)) return
                  outcome.cancel_requested += 1
                })
                .catch(() => undefined)
            }
            return protectedBrokerIds.size > 0
          }
        )
        if (researchStillWorking) continue

        const released = await this.finalizeChatRun({
          tenantId: head.tenant_id,
          threadId: head.thread_id,
          reason: 'stale_progress_timeout',
          turnId: head.turn_id,
          sessionId: head.agent_session_id,
          runId: head.active_run_id,
        })
        if (released) outcome.released += 1
      } catch (error) {
        outcome.errors += 1
        console.error(
          `Failed to release background chat turn ${head.turn_id} (${verdict.reason}):`,
          error instanceof Error ? error.message : String(error)
        )
      }
    }

    return outcome
  }

  private async recoverTerminalRunTurns(tenantId: string, finishedBefore: Date): Promise<number> {
    const candidates = terminalChatTurnRecoveryCandidates(this.db, tenantId, finishedBefore)
      .select(['turn.id as turn_id', 'turn.thread_id', 'session.id as session_id', 'run.id as run_id', 'run.stop_reason'])
    const query = this.db.selectFrom(candidates.as('candidate')).selectAll()
    let errors = 0
    let after: string | null = null
    do {
      const page = await keysetPage({ query, key: 'turn_id', after })
      for (const turn of page.rows) {
        try {
          const providerFailure = turn.stop_reason === 'failed'
            ? (await loadChatRunProviderFailure(this.db, tenantId, turn.run_id))?.failure : null
          await chatTurnLifecycleService.finalizeFailure({
            tenantId, threadId: turn.thread_id, turnId: turn.turn_id, sessionId: turn.session_id, runId: turn.run_id,
            reason: 'run_interrupted', message: 'SARA was interrupted. Your message is saved.',
            providerFailure, requireTerminalRunBefore: finishedBefore,
          })
        } catch (error) {
          errors += 1
          console.error(`Failed to recover Chat turn ${turn.turn_id} with a finished run:`,
            error instanceof Error ? error.message : String(error))
        }
      }
      after = page.next
    } while (after)
    return errors
  }

  async recoverOrphanedQueuedTurns(now = new Date()): Promise<{
    scanned: number; dispatched: number; errors: number
  }> {
    const { runtimeReentryCutoff } = await import('../ai-employees/agentTrigger')
    const cutoff = runtimeReentryCutoff()
    if (cutoff.configured && cutoff.epochMs === null) {
      console.error('Orphan queued Chat pickup refused: invalid_processing_cutoff')
      return { scanned: 0, dispatched: 0, errors: 1 }
    }
    const context = getDatabaseTenantContext()
    return runWithDatabaseTenantContext(
      { tenantId: null, userId: context?.userId ?? null, tenantRole: 'admin', isPlatformAdmin: true },
      async () => {
        const result = { scanned: 0, dispatched: 0, errors: 0 }
        for (const tenantId of await listTenantsWithWork('chat_waiting_turns')) {
          await runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: false }, async () => {
            // Once the exact stale owner is closed, the existing queued pickup can see its thread.
            result.errors += await this.recoverTerminalRunTurns(tenantId, new Date(now.getTime() - 60_000))
            let after: string | null = null
            do {
              const page = await agentSessionRepository.listRecoveryQueuedSessionsPage(
                agentSessionRepository.agentSessionScope(tenantId, this.db), now, cutoff, { after })
              for (const candidate of page.rows) {
                result.scanned += 1
                try {
                  if (candidate.unclaimed_job_id && candidate.unclaimed_turn_id) {
                    // Redis atomically moves the original failed job back to waiting. Never enqueue
                    // a replacement or compete with a live worker. Claim still fences cancellation.
                    for (const queue of getAiEmployeeRunQueues()) {
                      const job = await queue.getJob(candidate.unclaimed_job_id)
                      if (!job) continue
                      const ref = chatJobRef(job)
                      if (ref?.tenantId === tenantId && ref.sessionId === candidate.session_id &&
                          ref.threadId === candidate.thread_id && ref.turnId === candidate.unclaimed_turn_id &&
                          job.data.reason === 'chat_message_created' && job.failedReason === 'timeout exceeded when trying to connect' &&
                          await job.getState() === 'failed') {
                        await job.retry('failed')
                        result.dispatched += 1
                      }
                      break
                    }
                    continue
                  }
                  const dispatched = await chatTurnLifecycleService.dispatchNext({
                    tenantId: candidate.tenant_id, threadId: candidate.thread_id, sessionId: candidate.session_id,
                    startRequestExecution: true,
                  })
                  if (dispatched) result.dispatched += 1
                } catch (error) {
                  result.errors += 1
                  console.error(`Failed to dispatch orphan queued Chat session ${candidate.session_id}:`,
                    error instanceof Error ? error.message : String(error))
                }
              }
              after = page.next
            } while (after)
          })
        }
        return result
      }
    )
  }

  async recoverStuckChatRuns(
    limits: AiEmployeeChatRuntimeLimits = getAiEmployeeChatRuntimeLimits()
  ): Promise<AiEmployeeChatRecoveryResult> {
    const queues = getAiEmployeeRunQueues()
    const queue = getAiEmployeeRunQueue('chat')
    const exactJobLookup = { getJob: async (id: string) => {
      for (const candidateQueue of queues) {
        const job = await candidateQueue.getJob(id)
        if (job) return job
      }
      return undefined
    } }
    const nowMs = Date.now()
    const result: AiEmployeeChatRecoveryResult = {
      scanned_active: 0,
      recovered_active: 0,
      scanned_orphaned_active: 0,
      recovered_orphaned_active: 0,
      scanned_waiting: 0,
      recovered_waiting: 0,
      scanned_background: 0,
      released_background: 0,
      cancelled_background_dependencies: 0,
      skipped_durable_steps: 0,
      scanned_queued: 0,
      recovered_queued: 0,
      errors: 0,
    }

    // Item1.4 owns no second queue/retrieval. Exact pending origins are dropped when the
    // original execution is gone or its existing hard deadline expired; never infer absence
    // from the finite active-job census below (request bridge has no BullMQ job).
    const openKnowledge = await this.db.selectFrom('agent_session_pending_event as pending')
      // Resolve each cause through the tenant/turn UUID key; avoid re-reading all causes per turn.
      .innerJoinLateral(eb => eb.selectFrom('chat_turn as turn')
        .select(['turn.tenant_id', 'turn.thread_id', 'turn.status'])
        .where('turn.id', '=', pendingEventUuidReference('pending', 'chat_turn_id'))
        .whereRef('turn.tenant_id', '=', 'pending.tenant_id')
        .where(excludeExternalAgentSession('turn'))
        // Planner boundary only: no row limit or loss of historical yielding repairs.
        .offset(0).as('turn'), join => join.onTrue())
      .innerJoin('chat_threads as knowledge_thread', join => join.onRef('knowledge_thread.id', '=', 'turn.thread_id')
        .onRef('knowledge_thread.tenant_id', '=', 'turn.tenant_id'))
      .select(['pending.id', 'pending.tenant_id', 'pending.event_payload', 'pending.processed_at'])
      .where('pending.event_type', '=', 'chat.knowledge.pending')
      .where('pending.processed_at', 'is', null)
      .where('turn.status', 'in', ['completed', 'failed', 'cancelled']).execute()
    const yieldingKnowledge = await this.db.selectFrom('chat_threads as knowledge_thread')
      .innerJoinLateral(eb => eb.selectFrom('agent_session_pending_event as pending')
        .select(['pending.id', 'pending.tenant_id', 'pending.event_payload', 'pending.processed_at'])
        .whereRef('pending.tenant_id', '=', 'knowledge_thread.tenant_id')
        .where('pending.event_type', '=', 'chat.knowledge.pending')
        .where('pending.processed_at', 'is not', null)
        .where(sql<boolean>`knowledge_thread.last_agent_run_id::text = pending.event_payload ->> 'origin_run_id'`)
        .offset(0).as('pending'), join => join.onTrue())
      .innerJoinLateral(eb => eb.selectFrom('chat_turn as turn')
        .select(['turn.tenant_id', 'turn.thread_id', 'turn.status'])
        .where('turn.id', '=', pendingEventUuidReference('pending', 'chat_turn_id'))
        .whereRef('turn.tenant_id', '=', 'pending.tenant_id')
        .where(excludeExternalAgentSession('turn'))
        .offset(0).as('turn'), join => join.onTrue())
      .select(['pending.id', 'pending.tenant_id', 'pending.event_payload', 'pending.processed_at'])
      .where('knowledge_thread.agent_status', '=', 'yielding')
      .whereRef('knowledge_thread.id', '=', 'turn.thread_id')
      .where('turn.status', 'in', ['completed', 'failed', 'cancelled']).execute()
    const pendingKnowledge = [...new Map([...openKnowledge, ...yieldingKnowledge].map(row => [row.id, row])).values()]
    for (const pending of pendingKnowledge) {
      try {
        const scope = pending.event_payload as Record<string, any>
        // Ready source refs are owned by the durable session wake, not the already-finished origin job.
        if (!pending.processed_at && ['ready', 'blocked_dependency'].includes(String(scope.state)) &&
            Number.isFinite(Date.parse(String(scope.deadline_at))) && nowMs < Date.parse(String(scope.deadline_at))) continue
        if (pending.processed_at || await knowledgeSupplementOriginGone(scope as { deadline_at: string }, nowMs, exactJobLookup)) {
          const outcome = await new ChatTurnLifecycleService(this.db).settleKnowledgeSupplement({ tenantId: pending.tenant_id,
            pendingId: pending.id, reason: 'origin_execution_gone_or_expired' })
          console.info('[Chat knowledge]', { event: 'terminal', phase: 'recovery', reason: 'origin_execution_gone_or_expired',
            pending_id: pending.id, outcome })
        }
      } catch {
        console.warn('[Chat knowledge]', { event: 'failure', phase: 'recovery', reason: 'pending_recovery_failed', pending_id: pending.id })
        result.errors += 1
      }
    }
    const activeJobs = (await Promise.all(queues.map(candidate => candidate.getJobs(['active'], 0, 100)))).flat()
    const activeJobThreadRefs = new Set<string>()
    result.scanned_active = activeJobs.length
    for (const job of activeJobs) {
      const ref = chatJobRef(job as Job<AiEmployeeRunJobData>)
      if (!ref) continue
      if (await isExternalRecoveryJob(this.db, ref)) continue
      activeJobThreadRefs.add(`${ref.tenantId}:${ref.threadId}`)
      const processedOn = Number((job as any).processedOn ?? job.timestamp ?? nowMs)
      const activeAgeMs = Math.max(0, nowMs - processedOn)
      const session = await loadChatSession(this.db, ref.tenantId, ref.threadId)
      const runId = session?.active_run_id
      if (!runId) continue
      if (await hasOpenDurableStepRecoveryState(this.db, ref.tenantId, session.id, runId)) {
        result.skipped_durable_steps += 1
        continue
      }
      if (
        ref.turnId &&
        ref.sessionId === session.id &&
        (await shouldDeferToBullMqChatReplay({
          db: this.db,
          queue,
          tenantId: ref.tenantId,
          threadId: ref.threadId,
          sessionId: session.id,
          runId,
          turnId: ref.turnId,
          nowMs,
          hardRuntimeMs: limits.jobHardMs,
        }))
      ) {
        continue
      }
      const runRow = await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: ref.tenantId, isPlatformAdmin: false }, () => agentSessionRepository.recoveryReadRunState(agentSessionRepository.agentSessionScope(ref.tenantId, this.db), runId))
      if (
        runRow?.finished_at ||
        (runRow?.stop_reason && RECOVERED_STOP_REASONS.has(runRow.stop_reason)) ||
        runRow?.decision_state_after === 'blocked'
      ) {
        try {
          await job.remove()
        } catch {
          // Best effort: the recovery state is already terminal.
        }
        continue
      }

      const refusedWrite = readCompletedWriteRefusal(runRow?.error_json)
      if (refusedWrite && refusedWrite.runId === runId && refusedWrite.turnId === ref.turnId &&
          refusedWrite.sessionId === session.id && refusedWrite.leaseOwner === runRow?.lease_owner &&
          refusedWrite.leaseGeneration === Number(runRow?.lease_generation)) {
        try {
          if (await chatTurnLifecycleService.finalizeCompletedWriteRefusal({ tenantId: ref.tenantId,
            threadId: ref.threadId, turnId: refusedWrite.turnId, sessionId: session.id, runId })) result.recovered_active += 1
        } catch { result.errors += 1 }
        // Only this exact durable refusal bypasses provider liveness; never synthesize a retry.
        continue
      }

      // Live leases use the durable step/attempt check in the session census below.
      if ((timestampMs(runRow?.lease_expires_at) ?? 0) > nowMs) continue
      const lastProgressAt = await loadLastRuntimeProgressAt(this.db, ref.tenantId, session.id, runId)
      // Without a progress event the run's own age counts, not the BullMQ job's: the context build before the
      // run row exists can take minutes under load (B, 2026-11-10 19:33: 189 s build, run killed 9 s after it started).
      const runStartedMs = runRow?.started_at instanceof Date ? runRow.started_at.getTime() : null
      const noProgressMs = lastProgressAt
        ? Math.max(0, nowMs - lastProgressAt.getTime())
        : runStartedMs !== null ? Math.max(0, nowMs - runStartedMs) : activeAgeMs
      // A live durable run may outlast the foreground window and the old hard limit.
      // Its existing heartbeat is liveness; missing progress still recovers a lost worker.
      const reason = noProgressMs >= limits.noProgressAbortMs ? 'stale_progress_timeout' : null
      if (!reason) continue
      if (await hasUnexpiredChatProviderAttempt(this.db, ref.tenantId, runId, new Date(nowMs))) continue

      try {
        await this.finalizeChatRun({
          tenantId: ref.tenantId,
          threadId: ref.threadId,
          reason,
          limit: { limitValue: limits.noProgressAbortMs / 1000, limitUnit: 'seconds' },
          turnId: ref.turnId ?? null,
          sessionId: ref.sessionId ?? null,
          runId,
        })
        result.recovered_active += 1
      } catch (error) {
        result.errors += 1
        console.error(
          `Failed to recover active chat job ${job.id}:`,
          error instanceof Error ? error.message : String(error)
        )
      }
    }

    const orphanedActiveSessions: Awaited<ReturnType<typeof agentSessionRepository.listRecoveryOrphanActiveSessionsPage>>['rows'] = []
    for (const tenantId of await listTenantsWithWork('chat_active_sessions')) {
      let after: string | null = null
      do {
        const page = await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId, isPlatformAdmin: false },
          () => agentSessionRepository.listRecoveryOrphanActiveSessionsPage(agentSessionRepository.agentSessionScope(tenantId, this.db), { after }))
        orphanedActiveSessions.push(...page.rows)
        after = page.next
      } while (after)
    }

    result.scanned_orphaned_active = orphanedActiveSessions.length
    for (const session of orphanedActiveSessions) {
      const tenantId = session.tenant_id
      const threadId = session.source_entity_id
      const runId = session.active_run_id
      if (!tenantId || !threadId || !runId) continue
      const hasActiveJob = activeJobThreadRefs.has(`${tenantId}:${threadId}`)
      const generation = Number(session.lease_generation)
      const leaseIsLive = (timestampMs(session.lease_expires_at) ?? 0) > nowMs
      if (leaseIsLive && session.lease_owner && generation > 0) {
        try {
          const outcome = await this.recoverStalledChatRun({ tenantId, threadId, sessionId: session.session_id, runId },
            { owner: session.lease_owner, generation }, new Date(nowMs))
          if (outcome === 'recovered') {
            if (hasActiveJob) result.recovered_active += 1
            else result.recovered_orphaned_active += 1
            continue
          }
        } catch (error) {
          result.errors += 1
          console.error(`Failed to recover stalled chat run ${runId}:`, error instanceof Error ? error.message : String(error))
        }
      }
      if (hasActiveJob || leaseIsLive) continue
      if (await hasOpenDurableStepRecoveryState(this.db, tenantId, session.session_id, runId)) {
        result.skipped_durable_steps += 1
        continue
      }
      if (
        session.turn_id &&
        (await shouldDeferToBullMqChatReplay({
          db: this.db,
          queue,
          tenantId,
          threadId,
          sessionId: session.session_id,
          runId,
          turnId: session.turn_id,
          nowMs,
          hardRuntimeMs: limits.jobHardMs,
        }))
      ) {
        continue
      }
      if (
        session.finished_at ||
        (session.stop_reason && RECOVERED_STOP_REASONS.has(session.stop_reason)) ||
        session.decision_state_after === 'blocked'
      ) {
        continue
      }

      const refusedWrite = readCompletedWriteRefusal(session.error_json)
      if (refusedWrite && refusedWrite.runId === runId && refusedWrite.turnId === session.turn_id &&
          refusedWrite.sessionId === session.session_id && refusedWrite.leaseOwner === session.lease_owner &&
          refusedWrite.leaseGeneration === Number(session.lease_generation)) {
        try {
          if (await chatTurnLifecycleService.finalizeCompletedWriteRefusal({ tenantId, threadId,
            turnId: refusedWrite.turnId, sessionId: session.session_id, runId })) result.recovered_orphaned_active += 1
        } catch { result.errors += 1 }
        continue
      }

      const startedAt = session.started_at instanceof Date ? session.started_at.getTime() : nowMs
      const activeAgeMs = Math.max(0, nowMs - startedAt)
      const lastProgressAt = await loadLastRuntimeProgressAt(this.db, tenantId, session.session_id, runId)
      const noProgressMs = lastProgressAt
        ? Math.max(0, nowMs - lastProgressAt.getTime())
        : activeAgeMs
      // A live durable run may outlast the foreground window and the old hard limit.
      // Its existing heartbeat is liveness; missing progress still recovers a lost worker.
      const reason = noProgressMs >= limits.noProgressAbortMs ? 'stale_progress_timeout' : null
      if (!reason) continue
      if (await hasUnexpiredChatProviderAttempt(this.db, tenantId, runId, new Date(nowMs))) continue

      try {
        await this.finalizeChatRun({
          tenantId,
          threadId,
          reason,
          limit: { limitValue: limits.noProgressAbortMs / 1000, limitUnit: 'seconds' },
          sessionId: session.session_id,
          runId,
        })
        result.recovered_orphaned_active += 1
      } catch (error) {
        result.errors += 1
        console.error(
          `Failed to recover orphaned active chat run ${runId}:`,
          error instanceof Error ? error.message : String(error)
        )
      }
    }

    const waitingJobs = (await Promise.all(queues.map(candidate =>
      candidate.getJobs(['waiting', 'delayed', 'prioritized', 'paused'], 0, 500)
    ))).flat()
    result.scanned_waiting = waitingJobs.length
    for (const job of waitingJobs) {
      const ref = chatJobRef(job as Job<AiEmployeeRunJobData>)
      if (!ref) continue
      if (await isExternalRecoveryJob(this.db, ref)) continue
      const queuedAgeMs = Math.max(0, nowMs - Number(job.timestamp ?? nowMs))
      if (queuedAgeMs < limits.queueWaitMaxMs ||
          await humanChatQueueWaitExempt(this.db, ref) ||
          await proactiveQueueWaitExempt(this.db, ref.tenantId, ref.threadId)) continue

      const waitingSession = ref.sessionId
        ? {
            id: ref.sessionId,
            active_run_id: await loadLatestRunId(this.db, ref.tenantId, ref.sessionId),
          }
        : await loadChatSession(this.db, ref.tenantId, ref.threadId)
      if (
        waitingSession &&
        waitingSession.active_run_id &&
        ref.turnId &&
        ref.sessionId === waitingSession.id &&
        (await shouldDeferToBullMqChatReplay({
          db: this.db,
          queue,
          tenantId: ref.tenantId,
          threadId: ref.threadId,
          sessionId: waitingSession.id,
          runId: waitingSession.active_run_id,
          turnId: ref.turnId,
          nowMs,
          hardRuntimeMs: limits.jobHardMs,
        }))
      ) {
        continue
      }
      if (
        waitingSession &&
        (await hasOpenDurableStepRecoveryState(
          this.db,
          ref.tenantId,
          waitingSession.id,
          waitingSession.active_run_id
        ))
      ) {
        result.skipped_durable_steps += 1
        continue
      }

      try {
        // A prewarm or other session-only job can expire without owning a human turn.
        // Clean up that queue entry without finalizing the thread's current turn or run.
        if (ref.turnId) {
          await this.finalizeChatRun({
            tenantId: ref.tenantId,
            threadId: ref.threadId,
            reason: 'queue_wait_timeout',
            limit: { limitValue: limits.queueWaitMaxMs / 1000, limitUnit: 'seconds' },
            turnId: ref.turnId,
            sessionId: ref.sessionId ?? null,
          })
        }
        await job.remove()
        result.recovered_waiting += 1
      } catch (error) {
        result.errors += 1
        console.error(
          `Failed to recover waiting chat job ${job.id}:`,
          error instanceof Error ? error.message : String(error)
        )
      }
    }

    await this.recoverTerminalPresentationCompletions(new Date(nowMs))

    const background = await this.releaseStaleBackgroundDependencies({ limits })
    result.scanned_background = background.scanned
    result.released_background = background.released
    result.cancelled_background_dependencies = background.cancel_requested
    result.errors += background.errors

    const queued = await this.recoverOrphanedQueuedTurns(new Date(nowMs))
    result.scanned_queued = queued.scanned
    result.recovered_queued = queued.dispatched
    result.errors += queued.errors

    return result
  }

  /** Includes normal timeout, lease loss and persistence failures whose loop retained or
   * acknowledged the wake. The same canonical heartbeat already dispatches yielding sessions. */
  async recoverTerminalPresentationCompletions(now = new Date()): Promise<void> {
    const gate = resolveHeartbeatTenantGateForRuntime(getCapturedRuntimeEnvironment(), readHeartbeatTenantRolloutGate())
    if (gate.defaultDenied) return
    const { runtimeReentryCutoff, runtimeReentryCutoffSkipReason } = await import('../ai-employees/agentTrigger')
    const cutoff = runtimeReentryCutoff()
    if (cutoff.configured && cutoff.epochMs === null) return
    const context = getDatabaseTenantContext()
    await runWithDatabaseTenantContext({ tenantId: null, userId: context?.userId ?? null,
      tenantRole: 'admin', isPlatformAdmin: true }, async () => {
      const allowed = gate.allowAllTenants ? null : gate.tenantAllowlist
      for (const tenantId of await listTenantsWithWork('chat_presentations', allowed)) {
        let after: string | null = null
        do {
          const page = await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId, isPlatformAdmin: false },
            () => agentSessionRepository.listRecoveryPresentationSessionsPage(agentSessionRepository.agentSessionScope(tenantId, this.db), { after }))
          const rows = page.rows
        for (const row of rows) {
          if (runtimeReentryCutoffSkipReason(row.source_human_activity_at, cutoff)) continue
          await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: row.tenant_id, isPlatformAdmin: false }, () => recoverPresentationCompletionWakes(this.db, {
          tenantId: row.tenant_id, sessionId: row.session_id, now,
        })).catch(error => console.error('Presentation completion recovery failed:', error instanceof Error ? error.message : String(error)))
        }
          after = page.next
        } while (after)
      }
    })
  }
}

export const aiEmployeeChatRunRecoveryService = new AiEmployeeChatRunRecoveryService()
