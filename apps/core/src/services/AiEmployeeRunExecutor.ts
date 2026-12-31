import { sql } from 'kysely'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { getAgentLoopStrategy, resolveRunnableAgentLoopVersionId } from '../ai-employees/registry'
import { withTurnTenantReadDecisions, withoutTurnTenantReadDecisions } from '../config/tenant-decision-scope'
import {
  buildDueSessionQueueJobId,
  hasUnfinishedActiveSessionRun,
  isSessionWakeCausePending,
} from '../ai-employees/agentTrigger'
import {
  ChatTimerRequesterUnavailableError,
  StaleScheduledWakeClaimError,
  type AgentLoopRunInput,
  type AgentLoopRunResult,
} from '../ai-employees/types'
import { resolveCanonicalAiEmployeeSourceTuple } from '../ai-employees/sourceAdapter'
import { CHAT_TURN_DATABASE_CONNECTIONS } from '../config/chatRuntimeLimits'
import { getDatabase } from '../config/database'
import { withIndependentDatabaseConnectionScope, withDatabaseConnectionScope, withDatabaseTrafficContext } from '../config/database-connection-scope'
import { verifyPresentationChatOrigin, PRESENTATION_TERMINAL_WAKE_EVENT,
  type AudioPresentationJobState } from './audio-presentation/audioPresentationJob'
import { dueSessionWakeCausesFromRows, loadOldestPendingSessionWakeCause } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import type { RuntimeEnvironment } from '../config/runtimeEnvironment'
import type { AiEmployeeRunJobData } from '../queues'
import { isReleaseSha } from '../queues/runtimeQueueNames'
import { chatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { recoverPresentationCompletionWakes } from './chat/PresentationCompletionDeliveryService'
import { currentStepTimingsSnapshot, recordStepTiming, timeStepAwait, withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'

export interface AiEmployeeRunExecutionProvenance {
  ingressEnvironment: RuntimeEnvironment | null
  ingressReleaseSha: string | null
  workerEnvironment: RuntimeEnvironment
  workerReleaseSha: string
}

export interface AiEmployeeRunExecutionHooks {
  updateProgress?(progress: number): void | Promise<void>
  log?(message: string): void | Promise<void>
  /** Queue adapters that already stamped the durable turn set this false. */
  recordChatTurnProvenance?: boolean
}

export function resolveAiEmployeeRunSource(data: AiEmployeeRunJobData) {
  const source = resolveCanonicalAiEmployeeSourceTuple({
    sourceType: data.source_type,
    sessionType: data.session_type,
    sourceEntityType: data.source_entity_type,
  })
  if (!source) {
    throw new Error('AI_EMPLOYEE_SOURCE_TUPLE_INVALID: queued source discriminators conflict')
  }
  const sourceEntityId =
    data.source_entity_id ??
    (source.sourceType === 'chat'
      ? (data.chat_thread_id ?? data.task_id)
      : source.sourceType === 'chore'
        ? (data.chore_id ?? data.task_id)
        : data.task_id)

  return {
    sourceType: source.sourceType,
    sourceEntityType: source.sourceEntityType,
    sourceEntityId,
    taskId: source.sourceEntityType === 'task' ? (data.task_id ?? sourceEntityId) : null,
  }
}

/** Read-only admission before the expensive loop. The loop consumes this same claim with CAS. */
export async function isScheduledWakeClaimCurrent(
  db: ReturnType<typeof getDatabase>,
  data: AiEmployeeRunJobData,
  source: ReturnType<typeof resolveAiEmployeeRunSource>,
  versionId: string
): Promise<boolean> {
  if (data.reason !== 'scheduled_recheck') return true
  const claim = data.scheduled_wake_claim
  if (
    data.source !== 'heartbeat' ||
    !claim ||
    !claim.sessionId ||
    !Number.isSafeInteger(claim.sessionVersion) ||
    claim.sessionVersion < 1 ||
    !Number.isFinite(Date.parse(claim.updatedAt)) ||
    !Number.isFinite(Date.parse(claim.nextRecheckAt)) ||
    data.trigger_id !== claim.sessionId ||
    (data.agent_session_id && data.agent_session_id !== claim.sessionId) ||
    (source.sourceEntityType === 'task' &&
      data.task_id !== undefined &&
      data.task_id !== source.sourceEntityId) ||
    (source.sourceEntityType === 'chat_thread' &&
      data.chat_thread_id !== undefined &&
      data.chat_thread_id !== source.sourceEntityId) ||
    (source.sourceEntityType === 'ai_chore' &&
      data.chore_id !== undefined &&
      data.chore_id !== source.sourceEntityId)
  ) {
    return false
  }

  const current = await agentSessionRepository.getAgentSession(agentSessionRepository.agentSessionScope(data.tenant_id, db), claim.sessionId)
  if (
    !current ||
    !current.next_recheck_at ||
    current.next_recheck_at > new Date() ||
    current.lock_status !== 'processing' ||
    ['done', 'cancelled', 'failed', 'paused'].includes(current.status) ||
    current.session_version !== claim.sessionVersion ||
    current.updated_at.toISOString() !== claim.updatedAt ||
    current.next_recheck_at.toISOString() !== claim.nextRecheckAt ||
    current.session_type !== data.session_type ||
    current.source_entity_type !== source.sourceEntityType ||
    current.source_entity_id !== source.sourceEntityId ||
    current.agent_id !== data.agent_id ||
    current.agent_loop_version !== versionId ||
    data.queue_job_id !==
      buildDueSessionQueueJobId(
        { id: current.id, next_recheck_at: current.next_recheck_at },
        claim.causeId
      )
  ) {
    return false
  }
  if (
    await hasUnfinishedActiveSessionRun(db, data.tenant_id, claim.sessionId, current.active_run_id)
  ) {
    return false
  }
  if (
    claim.causeId &&
    !(await isSessionWakeCausePending(db, data.tenant_id, claim.sessionId, claim.causeId))
  ) {
    return false
  }
  if (source.sourceEntityType === 'task') {
    const task = await db
      .selectFrom('task')
      .select(['assigned_agent_id', 'agent_loop_version', 'status', 'control_state', 'deleted_at'])
      .where('tenant_id', '=', data.tenant_id)
      .where('id', '=', source.sourceEntityId!)
      .executeTakeFirst()
    if (
      !task ||
      task.deleted_at ||
      task.assigned_agent_id !== data.agent_id ||
      task.agent_loop_version !== versionId ||
      ['done', 'cancelled'].includes(task.status) ||
      task.control_state !== 'active'
    ) {
      return false
    }
  }
  return true
}

/** A newer question permanently supersedes this supplement. Other source failures still retry. */
async function retireSupersededKnowledgeWake(data: AiEmployeeRunJobData,
  source: ReturnType<typeof resolveAiEmployeeRunSource>, versionId: string) {
  const claim = data.scheduled_wake_claim
  const causeId = claim?.causeId
  const tenantId = data.tenant_id
  if (!claim || !causeId || data.reason !== 'scheduled_recheck' || data.session_type !== 'chat' ||
      !data.chat_thread_id || data.chat_thread_id !== source.sourceEntityId || data.chat_turn_id) return false
  return getDatabase().transaction().execute(async trx => {
    const scope = agentSessionRepository.agentSessionScope(tenantId, trx)
    const session = await agentSessionRepository.lockAgentSessionForTrigger(scope, claim.sessionId)
    if (!session || !(await isScheduledWakeClaimCurrent(trx, data, source, versionId))) return true

    // Match the source reader's ordering, including simultaneous messages. Never retire
    // an unrelated marker or a continuation that a run has already claimed.
    const now = new Date()
    const retired = await trx.updateTable('agent_session_pending_event')
      .set({ processed_at: now, disposition: 'superseded',
        event_payload: sql`event_payload || '{"state":"origin_superseded","outcome":"origin_superseded"}'::jsonb` })
      .where('tenant_id', '=', tenantId).where('session_id', '=', claim.sessionId)
      .where('id', '=', causeId).where('event_type', '=', 'chat.knowledge.pending')
      .where('processed_at', 'is', null)
      .where(sql<boolean>`event_payload->>'state' = 'ready' AND event_payload->>'continuation_run_id' IS NULL
        AND event_payload->>'thread_id' = ${data.chat_thread_id}
        AND (${data.requested_by_user_id ?? null}::text IS NULL OR event_payload->>'requested_by_user_id' = ${data.requested_by_user_id ?? null}::text)
        AND EXISTS (
          SELECT 1 FROM chat_messages original
          JOIN chat_messages newer ON newer.thread_id = original.thread_id
          WHERE original.thread_id = ${data.chat_thread_id}::uuid
            AND original.id::text = agent_session_pending_event.event_payload->>'user_message_id'
            AND original.role = 'user' AND original.deleted_at IS NULL
            AND newer.role = 'user' AND newer.deleted_at IS NULL
            AND (newer.created_at, newer.id) > (original.created_at, original.id)
        )`)
      .returning('id').executeTakeFirst()
    if (!retired) return false
    const next = await loadOldestPendingSessionWakeCause({ db: trx, tenantId, sessionId: claim.sessionId })
    const released = await agentSessionRepository.updateAgentSessionTriggerSchedule(scope, claim.sessionId,
      next?.availableAt ?? null, new Date(Math.max(now.getTime(), session.updated_at.getTime() + 1)), true)
    if (!released) throw new Error('KNOWLEDGE_WAKE_RELEASE_FAILED')
    return true
  })
}

/** Resume only a committed answer to an exact question asked by this scheduled session. */
async function readSaraDecisionResume(db: ReturnType<typeof getDatabase>, data: AiEmployeeRunJobData,
  source: ReturnType<typeof resolveAiEmployeeRunSource>,
  row: { id: string; event_type: string; event_payload: any; created_at: Date; processed_at: Date | null } | null | undefined) {
  const claim = data.scheduled_wake_claim
  if (data.reason !== 'scheduled_recheck' || !claim?.causeId || !source.sourceEntityId ||
      (source.sourceType !== 'task' && source.sourceType !== 'routine') ||
      row?.event_type !== 'wait.resolved' || row.processed_at || !row.event_payload?.sara_decision_notification_id) return null
  const [wake] = dueSessionWakeCausesFromRows([row], { tenantId: data.tenant_id, sessionId: claim.sessionId, now: new Date() })
  const { sara_decision_notification_id: notificationId, answer_event_id: answerEventId, requested_by_user_id: userId } = row.event_payload
  if (!wake?.sourceRunId || typeof notificationId !== 'string' || typeof answerEventId !== 'string' ||
      typeof userId !== 'string' || (data.requested_by_user_id && data.requested_by_user_id !== userId))
    throw new StaleScheduledWakeClaimError()
  const run = await db.selectFrom('agent_session_run as run')
    .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'run.tenant_id')
      .onRef('session.id', '=', 'run.session_id').onRef('session.active_run_id', '=', 'run.id'))
    .select('run.tool_scope_snapshot_json').where('run.tenant_id', '=', data.tenant_id)
    .where('run.id', '=', wake.sourceRunId).where('run.session_id', '=', claim.sessionId)
    .where('run.stop_reason', '=', 'sara_decision_question').where('run.finished_at', 'is not', null)
    .where('session.agent_id', '=', data.agent_id).executeTakeFirst()
  const snapshot = run?.tool_scope_snapshot_json
  if (!snapshot || snapshot.run_principal?.user_id !== userId) throw new StaleScheduledWakeClaimError()
  if (source.sourceType === 'task')
    return { notificationId, answerEventId, askingRunId: wake.sourceRunId, userId, routineText: null }

  const routine = await db.selectFrom('automation_run as run')
    .innerJoin('automation', join => join.onRef('automation.tenant_id', '=', 'run.tenant_id').onRef('automation.id', '=', 'run.automation_id'))
    .select(['automation.created_by', 'run.user_id']).where('run.tenant_id', '=', data.tenant_id)
    .where('run.id', '=', source.sourceEntityId).where('run.status', '=', 'running').executeTakeFirst()
  if (routine?.created_by !== userId || routine.user_id !== userId || typeof snapshot.routine_text !== 'string')
    throw new StaleScheduledWakeClaimError()
  return { notificationId, answerEventId, askingRunId: wake.sourceRunId, userId, routineText: snapshot.routine_text as string }
}

/** Only a verified presentation cause may supply the original Chat requester. */
export async function resolvePresentationScheduledRequester(
  db: ReturnType<typeof getDatabase>, data: AiEmployeeRunJobData
): Promise<string | null> {
  const claim = data.scheduled_wake_claim
  if (data.reason !== 'scheduled_recheck' || data.session_type !== 'chat' || !claim?.causeId) return null
  const rows = await db.selectFrom('agent_session_pending_event')
    .select(['id', 'event_type', 'event_payload', 'created_at'])
    .where('tenant_id', '=', data.tenant_id).where('session_id', '=', claim.sessionId)
    .where('processed_at', 'is', null).execute()
  const causes = dueSessionWakeCausesFromRows(rows, {
    tenantId: data.tenant_id, sessionId: claim.sessionId, now: new Date(),
  })
  const presentations = causes.filter((cause) => cause.eventType === PRESENTATION_TERMINAL_WAKE_EVENT)
  if (presentations.length === 0) return null
  if (!causes.some((cause) => cause.causeId === claim.causeId)) {
    throw new Error('PRESENTATION_CHAT_RESULT_DENIED: claimed due cause is unavailable')
  }
  const recordedRequester = presentations[0]!.payload.requested_by_user_id
  for (const row of rows) {
    // ChatTurnLifecycleService owns this envelope; arbitrary result payload fields are not actors.
    if (row.event_type !== 'chat.message.created') continue
    const pending = row.event_payload as Record<string, unknown> | null
    if (typeof pending?.chat_turn_id !== 'string' || pending.thread_id !== data.chat_thread_id) {
      throw new Error('PRESENTATION_CHAT_RESULT_DENIED: pending Chat input has invalid provenance')
    }
    const turn = await db.selectFrom('chat_turn')
      .select(['requested_by_user_id', 'thread_id', 'agent_session_id', 'user_message_id'])
      .where('tenant_id', '=', data.tenant_id).where('id', '=', pending.chat_turn_id)
      .executeTakeFirst()
    if (!turn || turn.thread_id !== data.chat_thread_id || turn.agent_session_id !== claim.sessionId ||
        turn.user_message_id !== pending.message_id || turn.requested_by_user_id !== pending.requested_by_user_id ||
        turn.requested_by_user_id !== recordedRequester) {
      throw new Error('PRESENTATION_CHAT_REQUESTER_CONFLICT: pending Chat turn belongs to another actor')
    }
  }
  let requester: string | null = null
  for (const cause of causes) {
    if (cause.eventType !== PRESENTATION_TERMINAL_WAKE_EVENT) continue
    const jobId = cause.payload.job_id
    if (typeof jobId !== 'string') throw new Error('PRESENTATION_CHAT_RESULT_DENIED: job identity missing')
    const job = await db.selectFrom('ai_knowledge_job').select(['user_id', 'status', 'metadata_json'])
      .where('tenant_id', '=', data.tenant_id).where('id', '=', jobId)
      .where('job_type', '=', 'audio_presentation').executeTakeFirst()
    const state = typeof job?.metadata_json === 'string'
      ? JSON.parse(job.metadata_json) as AudioPresentationJobState : job?.metadata_json as AudioPresentationJobState | null
    if (!job?.user_id || !state || !['done', 'partial', 'failed'].includes(job.status) ||
        job.status !== cause.payload.outcome || state.origin.session_id !== claim.sessionId ||
        state.origin.conversation_id !== data.chat_thread_id || state.origin.run_id !== cause.sourceRunId ||
        state.origin.run_id !== cause.payload.source_run_id || cause.payload.requested_by_user_id !== job.user_id) {
      throw new Error('PRESENTATION_CHAT_RESULT_DENIED: wake does not match its durable originating job')
    }
    const verified = await verifyPresentationChatOrigin(db, {
      tenantId: data.tenant_id, userId: job.user_id, origin: state.origin,
    })
    if (requester && requester !== verified.userId) {
      throw new Error('PRESENTATION_CHAT_REQUESTER_CONFLICT: presentation causes belong to different actors')
    }
    requester = verified.userId
  }
  return requester
}

function assertExecutionProvenance(
  provenance: AiEmployeeRunExecutionProvenance
): AiEmployeeRunExecutionProvenance {
  if (!isReleaseSha(provenance.workerReleaseSha)) {
    throw new Error('AI employee execution release SHA is missing or invalid.')
  }
  if (
    (provenance.ingressEnvironment === null && provenance.ingressReleaseSha !== null) ||
    (provenance.ingressEnvironment !== null && !isReleaseSha(provenance.ingressReleaseSha))
  ) {
    throw new Error('AI employee ingress provenance is incomplete or invalid.')
  }
  return provenance
}

/**
 * Canonical semantic executor shared by BullMQ workers and the temporary Demo request bridge.
 * Queue ownership, retries, metrics and failure listeners stay in the worker adapter.
 */
export async function executeAiEmployeeRunJob(
  data: AiEmployeeRunJobData,
  rawProvenance: AiEmployeeRunExecutionProvenance,
  hooks: AiEmployeeRunExecutionHooks = {}
): Promise<AgentLoopRunResult> {
  const executorStarted = performance.now()
  const measuringWorkerSetup = Number.isFinite(currentStepTimingsSnapshot()['worker.pre_turn.origin_monotonic_ms'])
  const provenance = assertExecutionProvenance(rawProvenance)
  const tenantId = data.tenant_id?.trim()
  if (!tenantId) throw new Error('AI employee execution requires tenant_id.')

  const executeForTenant = () => runWithDatabaseTenantContext(
    {
      tenantId,
      userId: data.requested_by_user_id?.trim() || null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    async () => {
      if (data.source_type === 'mail_routine' || data.session_type === 'mail_routine' || data.source_entity_type === 'email_message') {
        const source = resolveAiEmployeeRunSource(data)
        if (!source.sourceEntityId || !data.requested_by_user_id || data.source !== 'system')
          throw new Error('MAIL_ROUTINE_SOURCE_INVALID')
        const { loadMailRoutineInput } = await import('./MailRoutineService')
        const admitted = await loadMailRoutineInput(getDatabase(), {
          tenantId, messageId: source.sourceEntityId, userId: data.requested_by_user_id,
        })
        const prior = await getDatabase().selectFrom('agent_session').select('id')
          .where('tenant_id', '=', tenantId).where('session_type', '=', 'mail_routine')
          .where('source_entity_type', '=', 'email_message').where('source_entity_id', '=', source.sourceEntityId)
          .executeTakeFirst()
        if (!admitted || prior) {
          await hooks.log?.(prior ? 'MAIL_ROUTINE_ALREADY_STARTED' : 'MAIL_ROUTINE_NOT_ADMITTED')
          return { sessionId: prior?.id ?? '', runId: '', versionId: 'canonical', status: 'completed', actionLogId: null }
        }
        if (admitted.agentId !== data.agent_id) throw new Error('MAIL_ROUTINE_AGENT_MISMATCH')
        data = { ...data, routine_text: admitted.text }
      }
      if (data.chat_context_prewarm !== undefined || data.reason === 'chat_context_prewarm') {
        if (data.chat_context_prewarm !== true || data.reason !== 'chat_context_prewarm' ||
            data.source !== 'system' || data.source_type !== 'chat' || data.session_type !== 'chat' ||
            data.source_entity_type !== 'chat_thread' || !data.chat_thread_id ||
            data.source_entity_id !== data.chat_thread_id || !data.requested_by_user_id?.trim() ||
            data.chat_turn_id || data.chat_source_message_id || data.agent_session_id ||
            data.task_id || data.chore_id || data.scheduled_wake_claim) {
          throw new Error('CHAT_CONTEXT_PREWARM_SCOPE_INVALID')
        }
        const db = getDatabase()
        const userId = data.requested_by_user_id.trim()
        const member = await db.selectFrom('user_roles').select(['user_id', 'role'])
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('role', 'in', ['admin', 'user']).executeTakeFirst()
        if (!member) throw new Error('CHAT_CONTEXT_PREWARM_ACTOR_UNAVAILABLE')
        const { chatService } = await import('./ChatService')
        const thread = await chatService.getThreadById(data.chat_thread_id, tenantId, userId)
        if (!thread || thread.is_archived) throw new Error('CHAT_CONTEXT_PREWARM_THREAD_UNAVAILABLE')
        const { KnowledgeAtomicReadGateway, isDevelopmentOwner } = await import('./read-adapters/KnowledgeAtomicReadGateway')
        const target = { tenantId, userId, threadId: data.chat_thread_id }
        if (isDevelopmentOwner(target)) {
          await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: member.role, isPlatformAdmin: false },
            () => withIndependentDatabaseConnectionScope(() => new KnowledgeAtomicReadGateway(db).prewarmKnowledge(target)))
        }
        await hooks.updateProgress?.(100)
        await hooks.log?.('CHAT_CONTEXT_PREWARM_COMPLETED')
        return { sessionId: '', runId: '', versionId: resolveRunnableAgentLoopVersionId(data.version_id),
          status: 'completed', actionLogId: null }
      }
      if (data.chat_turn_id && hooks.recordChatTurnProvenance !== false) {
        const turn = await chatTurnLifecycleService.recordRuntimeProvenance({
          tenantId,
          turnId: data.chat_turn_id,
          ingressEnvironment: provenance.ingressEnvironment,
          ingressReleaseSha: provenance.ingressReleaseSha,
          workerEnvironment: provenance.workerEnvironment,
          workerReleaseSha: provenance.workerReleaseSha,
        })
        if (!turn) {
          throw new Error(
            `CHAT_TURN_PROVENANCE_RECORD_FAILED: turn ${data.chat_turn_id} is missing or terminal`
          )
        }
      }
      const resolvedSource = resolveAiEmployeeRunSource(data)
      const versionId = resolveRunnableAgentLoopVersionId(data.version_id)
      const upgradedFromRetiredVersion = versionId !== data.version_id
      if (data.source === 'manual' && resolvedSource.sourceType === 'task') {
        if (!data.requested_by_user_id?.trim() || !resolvedSource.taskId) {
          throw new Error('MANUAL_TASK_REQUESTER_REQUIRED')
        }
        const task = await getDatabase()
          .selectFrom('task')
          .select(['assigned_agent_id', 'control_state', 'status'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', resolvedSource.taskId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        if (!task || task.assigned_agent_id !== data.agent_id ||
            task.control_state !== 'active' || task.status === 'done' || task.status === 'cancelled') {
          throw new Error('MANUAL_TASK_RUN_NO_LONGER_ALLOWED')
        }
      }
      const staleWakeResult = async (): Promise<AgentLoopRunResult> => {
        await hooks.log?.(`STALE_SCHEDULED_WAKE_SKIPPED: ${data.queue_job_id}`)
        return {
          sessionId: data.scheduled_wake_claim?.sessionId ?? '',
          runId: '',
          versionId,
          status: 'completed',
          actionLogId: null,
        }
      }
      if (
        data.reason === 'scheduled_recheck' &&
        !(await isScheduledWakeClaimCurrent(getDatabase(), data, resolvedSource, versionId))
      ) {
        return staleWakeResult()
      }
      const { readChatKnowledgeContinuation } = await import('./chat/ChatTurnLifecycleService')
      const knowledgeOrigin = data.reason === 'scheduled_recheck' && data.session_type === 'chat' && data.scheduled_wake_claim?.causeId
        ? await readChatKnowledgeContinuation(getDatabase(), { tenantId,
            pendingId: data.scheduled_wake_claim.causeId }) : null
      const claimedWakeEvent = data.scheduled_wake_claim?.causeId ? await getDatabase()
        .selectFrom('agent_session_pending_event').select(['id', 'event_type', 'event_payload', 'created_at', 'processed_at']).where('tenant_id', '=', tenantId)
        .where('session_id', '=', data.scheduled_wake_claim.sessionId).where('id', '=', data.scheduled_wake_claim.causeId)
        .executeTakeFirst() : null
      const saraDecision = await readSaraDecisionResume(getDatabase(), data, resolvedSource, claimedWakeEvent)
        .catch(error => {
          if (error instanceof StaleScheduledWakeClaimError) return false as const
          throw error
        })
      if (saraDecision === false) return staleWakeResult()
      const settlesRoutine = data.reason === 'routine_node_run' || Boolean(saraDecision && resolvedSource.sourceType === 'routine')
      if (claimedWakeEvent?.event_type === 'chat.knowledge.pending' && !knowledgeOrigin) {
        if (await retireSupersededKnowledgeWake(data, resolvedSource, versionId)) return staleWakeResult()
        throw new Error('KNOWLEDGE_CONTINUATION_SOURCE_UNAVAILABLE')
      }
      if (knowledgeOrigin && (knowledgeOrigin.scope.state !== 'ready' ||
          knowledgeOrigin.marker.session_id !== data.scheduled_wake_claim?.sessionId ||
          knowledgeOrigin.scope.thread_id !== data.chat_thread_id || data.chat_turn_id ||
          (data.requested_by_user_id && data.requested_by_user_id !== knowledgeOrigin.scope.requested_by_user_id))) {
        throw new Error('KNOWLEDGE_CONTINUATION_SOURCE_FENCED')
      }
      const presentationRequester = knowledgeOrigin?.scope.requested_by_user_id ?? await resolvePresentationScheduledRequester(getDatabase(), data)
      if (presentationRequester && data.requested_by_user_id && data.requested_by_user_id !== presentationRequester) {
        throw new Error('PRESENTATION_CHAT_REQUESTER_CONFLICT: queued requester differs')
      }
      if (data.source === 'heartbeat' && data.reason === 'scheduled_recheck' &&
          resolvedSource.sourceType === 'chat' && !data.requested_by_user_id?.trim() &&
          !knowledgeOrigin && !presentationRequester) {
        // Fail before loading Chat context or handing its thread surrogate to the Task model
        // resolver. The existing exact timer-cause/release fence owns repeated setup failures.
        throw new ChatTimerRequesterUnavailableError()
      }
      const payload: AgentLoopRunInput = {
        tenantId,
        ingressEnvironment: provenance.ingressEnvironment,
        ingressReleaseSha: provenance.ingressReleaseSha,
        workerEnvironment: provenance.workerEnvironment,
        workerReleaseSha: provenance.workerReleaseSha,
        taskId: resolvedSource.taskId,
        sessionType: data.session_type,
        sourceType: resolvedSource.sourceType,
        sourceEntityType: resolvedSource.sourceEntityType,
        sourceEntityId: resolvedSource.sourceEntityId,
        chatThreadId: data.chat_thread_id,
        chatTurnId: data.chat_turn_id ?? null,
        chatSourceMessageId: knowledgeOrigin?.scope.user_message_id ?? data.chat_source_message_id ?? null,
        browserTimeZone: data.browser_time_zone ?? null,
        agentSessionId: upgradedFromRetiredVersion ? null : (presentationRequester ? data.scheduled_wake_claim!.sessionId : (data.agent_session_id ?? null)),
        choreId: data.chore_id,
        routineText: saraDecision?.routineText ?? data.routine_text,
        agentId: data.agent_id,
        versionId,
        source: data.source,
        requestedByUserId: saraDecision?.userId ?? presentationRequester ?? data.requested_by_user_id,
        ...(saraDecision ? { saraDecisionResume: {
          notificationId: saraDecision.notificationId, askingRunId: saraDecision.askingRunId,
          answerEventId: saraDecision.answerEventId,
        } } : {}),
        // Tri-state, kept as recorded: undefined (not recorded) differs from null (none).
        triggerActorUserId: data.trigger_actor_user_id,
        triggerId: data.trigger_id,
        reason: data.reason,
        overrideVersionId: versionId,
        // The foreground stream has its own bounded wait. Its expiry does not cancel
        // this durable run; cancellation, leases and each provider/read deadline still apply.
        runtimeDeadlineAt: null,
        scheduledWakeClaim:
          data.reason === 'scheduled_recheck' ? (data.scheduled_wake_claim ?? null) : null,
      }

      await hooks.updateProgress?.(10)
      if (upgradedFromRetiredVersion) {
        await hooks.log?.(
          `Upgraded queued AI employee runtime ${data.version_id} to ${versionId}; legacy session identity was discarded.`
        )
      }
      await hooks.log?.(
        `Executing AI employee run for ${payload.sourceEntityType ?? 'task'} ${payload.sourceEntityId ?? payload.taskId ?? 'unknown'} using version ${payload.versionId}`
      )

      let result: AgentLoopRunResult
      try {
        if (measuringWorkerSetup) {
          const dispatchStarted = performance.now()
          recordStepTiming('worker.pre_turn.executor_prepare_ms', dispatchStarted - executorStarted)
          recordStepTiming('worker.pre_turn.strategy_dispatch_started_monotonic_ms', dispatchStarted)
        }
        const executeStrategy = () => getAgentLoopStrategy(payload.versionId).execute(payload)
        // Demo measured a peak of four scope leases per owner turn.
        // Read fan-out such as loadChatCapabilities can borrow another client when
        // existing leases are busy. Sequential reads already reuse a retained client.
        // Sharing one client across concurrent reads makes them run in sequence.
        // The turn has no enclosing transaction. Authority and commit checks still run.
        const execute = () => resolvedSource.sourceType === 'chat' && payload.chatTurnId && data.reason !== 'scheduled_recheck'
          ? withStepTimings(currentStepTimingsSnapshot(), () => timeStepAwait('worker.turn_db_scope_ms', () =>
              withDatabaseConnectionScope(() => withTurnTenantReadDecisions(executeStrategy), { maxConnectionsPerProvider: CHAT_TURN_DATABASE_CONNECTIONS })))
          : data.source === 'heartbeat'
            ? withStepTimings(currentStepTimingsSnapshot(), () => timeStepAwait('worker.turn_db_scope_ms', () =>
                withDatabaseConnectionScope(() => withoutTurnTenantReadDecisions(executeStrategy), { maxConnectionsPerProvider: 2 })))
            : withoutTurnTenantReadDecisions(executeStrategy)
        result = presentationRequester
          ? await runWithDatabaseTenantContext({ tenantId, userId: presentationRequester,
              tenantRole: 'worker', isPlatformAdmin: false },
              execute)
          : await execute()
      } catch (error) {
        if (error instanceof StaleScheduledWakeClaimError) return staleWakeResult()
        if (settlesRoutine) {
          await completeRoutineNodeRun(data, null).catch((settleError) =>
            console.error('Routine run settlement failed:', settleError instanceof Error ? settleError.message : String(settleError)))
        }
        throw error
      } finally {
        if (presentationRequester && !knowledgeOrigin) {
          await recoverPresentationCompletionWakes(getDatabase(), { tenantId,
            sessionId: data.scheduled_wake_claim!.sessionId,
          }).catch(error => console.error('Presentation completion settlement failed:',
            error instanceof Error ? error.message : String(error)))
        }
      }
      if (settlesRoutine && !result.waitingForSaraDecision) await completeRoutineNodeRun(data, result)
      await hooks.updateProgress?.(100)
      return result
    }
  )

  const chatTurnId = data.reason === 'scheduled_recheck' ? null : data.chat_turn_id ?? null
  return withDatabaseTrafficContext({ trafficClass: chatTurnId ? 'chat' : 'background', chatTurnId }, executeForTenant)
}

async function completeRoutineNodeRun(data: AiEmployeeRunJobData, result: AgentLoopRunResult | null) {
  const { workflowRuntimeService } = await import('./workflow/WorkflowRuntimeService')
  await workflowRuntimeService.completeAgentRun({
    tenantId: data.tenant_id,
    runId: data.source_entity_id!,
    agentStatus: result?.status ?? null,
    resultText: result?.resultText,
  })
}

export const aiEmployeeRunExecutorInternals = {
  assertExecutionProvenance,
}
