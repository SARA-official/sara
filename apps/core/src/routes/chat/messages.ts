import { hotChatAcceptance, isHotChat } from '../../services/chat/executionOwnership/runtime'
import type { Database } from '../../config/database'
import * as agentSessionRepository from '../../db/repositories/agentSession'
import { readProactiveBinding } from '../../services/ProactivePolicy'
import { withProactiveWakeRunIds, assertProactiveThreadWritable } from '../../services/ProactivePrivacy'
import { createChatSession } from '../../services/chat/createChatSession'
/**
 * Chat Messages Routes
 *
 * REST API endpoints for chat message operations
 */

import { canMarkTestProvenance, withRequestRunTestProvenance } from '../runTestProvenance'
import { readChatEnginePresetSelection, resolveChatSettings } from './chatEnginePresets'
import { CHAT_THREAD_THINKING_CHOICES, readChatTurnSettings } from '../../ai-runtime/profiles/chatThreadThinking'
import { companionWorkspaceProfile } from '../../ai-runtime/profiles/companionProfile'
import { CHAT_RESOLVED_EVENT_JSON_SCHEMA, type ChatOverrides, type ChatResolvedEvent } from '../../ai-runtime/profiles/chatSettings'
import crypto from 'crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { markStepTiming, timeStepAwait, withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'
import { aiModelRuntimeResolver } from '../../services/AIModelRuntimeResolver'
import { sql, type Updateable } from 'kysely'
import { getDatabase, type AgentSessionTable, type ChatMessageTable } from '../../config/database'
import { setDatabaseScopeChatTurnId } from '../../config/database-connection-scope'
import { coreEngine, type CoreEngineResult } from '../../coreengine'
import type { CoreEngineRequestContext } from '../../coreengine/types'
import { wroteNothing } from '../../coreengine/idempotency/idempotencyStore'
import { getRequestActorContext } from '../../middleware/request-context'
import { chatService, CHAT_MESSAGE_PAGE_MAX_LIMIT } from '../../services/ChatService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { requestPresentsServiceRoleKey } from '../../security/serviceRoleKey'
import { preparedApprovalDecisionSchema, preparedApprovalSchema } from '@sara/contracts'
import { ChatUserApprovalService } from '../../services/chat/ChatUserApprovalService'
import {
  ChatOwnerFeedbackService, UNRATED_CHAT_MESSAGE, chatOwnerFeedbackState, readFeedbackRetraction,
} from '../../services/chat/ChatOwnerFeedbackService'
import { resolveOnboardingChatContext } from '../../onboarding/onboardingChatContext'
import { ONBOARDING_THREAD_CATEGORY } from '../../onboarding/onboardingWorkspaceState'
import { isLoopbackPeer } from '../../plugins/internal-service/guard'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { CompanionContextNotice, companionSendSchema } from '../../services/CompanionContextNotice'
import { TodayChatContextNotice } from '../../services/TodayChatContextNotice'
import { buildChatSourceCommand } from '../../services/chat/ChatSourceAdapterService'
import { getDefaultNewChatAgentLoopVersionId } from '../../ai-employees/registry'
import { CHAT_TEST_ACTOR_PATTERN } from '../../ai-employees/types'
import { isPlatformAdmin, isTenantAdmin, requireAuth } from '../../middleware/auth'
import { isDemoRequestChatExecutionEnabled } from '../../config/demoRequestChatExecution'
import { OperationError } from '../../utils/errors'
import { evidenceResearchRunService } from '../../services/EvidenceResearchRunService'
import { toolBrokerRunAbortRegistry } from '../../toolbroker/BrokerRunAbortRegistry'
import { ToolBrokerRunService } from '../../toolbroker/ToolBrokerRunService'
import { ToolBrokerSessionService } from '../../toolbroker/ToolBrokerSessionService'
import { cancelWorkPlannerRunsForBrokerRun } from '../../workplanner/WorkPlannerBrokerCancellationService'
import {
  isTerminalChatSessionState,
  resetTerminalChatSessionForNextRun,
} from '../../services/chat/ChatSessionRecoveryService'
import { resolveChatCancellationTarget } from '../../services/chat/ChatCancellationState'
import {
  updateAgentSessionForCurrentRun,
  updateChatThreadForCurrentRun,
} from '../../services/chat/ChatRunStateFence'
import {
  CHAT_OWNER_FEEDBACK_MESSAGE_KEY,
  CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM,
  CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
  ChatOwnerFeedbackMessageParamsSchema,
  ChatOwnerFeedbackRequestSchema,
  ChatOwnerFeedbackVerdicts,
  type ChatOwnerFeedbackResponse,
  TIMEZONE_HEADER_NAME,
  isValidTimeZone,
} from '@sara/contracts'
import {
  chatAdmissionService,
  resolveChatMessageIdempotencyKey,
  safeChatRuntimeFailureParams,
} from '../../services/chat/ChatAdmissionService'
import { cleanupFailedProvisionalThread } from '../../services/chat/ProvisionalChatThreadCleanup'
import { demoRequestChatExecutor } from '../../services/chat/DemoRequestChatExecutor'
import { auditLogService } from '../../services/logging/AuditLogService'
import { resolveMutationContext, type MutationContext, type RequestActorContext } from '../../services/logging/types'
import {
  CHAT_API_ERROR_SCHEMA,
  isRetryableChatStatusCode,
  registerChatErrorContract,
  unexpectedChatApiError,
} from './threadSchemas'
import {
  CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS,
  readChatTestForegroundTimeoutOverrideMs,
  waitForChatMessageRequestTurn,
} from './stream'

/** Classify the authenticated HTTP sender before CoreEngine executes a user write. */
export async function resolveChatUserSenderClass(
  request: FastifyRequest,
  tenantId: string,
  userId: string
): Promise<NonNullable<CoreEngineRequestContext['chatUserSenderClass']>> {
  // A guest speaks for himself. No question to the database: the sign-in check knows him.
  if (request.user?.guest) return 'owner_delegate'
  const sessionId = request.user?.session_id
  if (sessionId) {
    // Registration can belong to any of the user's memberships, even after an active-tenant switch.
    const memberships = request.user?.memberships ?? []
    const scopes = memberships.some((membership) => membership.tenant_id === tenantId)
      ? memberships : [...memberships, { tenant_id: tenantId, role: request.tenantRole ?? 'user' }]
    for (const membership of scopes) {
      const row = await runWithDatabaseTenantContext(
        { tenantId: membership.tenant_id, userId, tenantRole: membership.role },
        () => getDatabase().selectFrom('chat_delegate_session').select('session_id')
          .where('session_id', '=', sessionId)
          .where('tenant_id', '=', membership.tenant_id)
          .where('user_id', '=', userId)
          .executeTakeFirst()
      )
      if (row) return 'owner_delegate'
    }
  }

  // Caddy also connects over loopback. Classify only direct requests using the raw peer.
  if (!isLoopbackPeer(request.raw.socket.remoteAddress) || request.headers['x-forwarded-for'] !== undefined) {
    return 'owner'
  }

  const profile = await getDatabase().selectFrom('user_profiles')
    .select(sql<boolean | null>`preferences->'is_test' = 'true'::jsonb`.as('is_test'))
    .where('user_id', '=', userId)
    .executeTakeFirst()
  return profile?.is_test === true ? 'owner' : 'owner_delegate'
}

// Direct-provider models an admin-gated acceptance/lane_test run may request without a workspace
// activation (decided 2026-10-26: performance acceptance runs on DeepSeek directly). Explicit
// allowlist only: `origin` must never become a way to reach arbitrary models.
const RUN_ORIGIN_DIRECT_MODEL_ALLOWLIST: ReadonlySet<string> = new Set(['deepseek-flash'])
// Validation schemas
const createPublicUserMessageSchema = z
  .object({
    // Transitional compatibility for callers that still send the old public payload shape.
    // Authorship itself is assigned below and is never taken from the client.
    role: z.literal('user').optional(),
    origin: z.enum(['acceptance', 'lane_test']).optional(),
    test_actor: z.string().max(53).regex(CHAT_TEST_ACTOR_PATTERN).optional(),
    chat_tool_surface: z.enum(['classic', 'two_rail']).optional(),
    content: z.string().nullable(),
    selected_answer_id: z.string().uuid().optional(),
    companion_page: companionSendSchema.optional(),
    reasoning_content: z.string().nullable().optional(),
    used_snippets: z.array(z.any()).nullable().optional(),
    sources: z.array(z.any()).nullable().optional(),
    /**
     * Character spans of `content` that the sender pasted from somewhere else. They are wrapped in
     * `<inserted_text author="…">` before the message is stored; authorship of the paste never
     * belongs to the person sending it.
     */
    pasted_blocks: z
      .array(
        z.object({
          start: z.number().int().min(0),
          end: z.number().int().min(0),
          author_label: z.string().optional(),
        })
      )
      .optional(),
    upload_draft_ids: z
      .array(z.string().uuid())
      .max(CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE)
      .optional(),
    /**
     * Existing DAM assets to attach by reference. Nothing is uploaded for these: the attachment row
     * is built from the asset's current version, and the sender must be allowed to read it.
     */
    asset_ids: z
      .array(z.string().uuid())
      .max(CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE)
      .optional(),
    provisional_thread: z.boolean().optional(),
    idempotency_key: z.string().trim().min(8).max(200).optional(),
    model: z.string().trim().min(1).optional(),
    // The conversation's thinking choice; 'default' = the runtime profile's own setting.
    thinking: z.enum([...CHAT_THREAD_THINKING_CHOICES, 'on']).optional(),
    effort: z.string().min(1).nullable().optional(),
    preserve_thread_settings: z.boolean().optional(),
    engine_preset: z.enum(['auto', 'fast', 'deep']).optional(),
  })
  .transform((data) => ({
    role: 'user' as const,
    origin: data.origin,
    test_actor: data.test_actor,
    chat_tool_surface: data.chat_tool_surface,
    content: data.content,
    selected_answer_id: data.selected_answer_id,
    companion_page: data.companion_page,
    reasoning_content: data.reasoning_content ?? null,
    used_snippets: data.used_snippets ?? null,
    sources: data.sources ?? null,
    pasted_blocks: data.pasted_blocks ?? [],
    upload_draft_ids: data.upload_draft_ids ?? [],
    asset_ids: data.asset_ids ?? [],
    provisional_thread: data.provisional_thread ?? false,
    idempotency_key: data.idempotency_key,
    model: data.model,
    thinking: data.thinking,
    effort: data.effort,
    preserve_thread_settings: data.preserve_thread_settings,
    engine_preset: data.engine_preset,
  }))

/** One `web_browse` screenshot or PDF shown under the reply that captured it. */
const chatWebCaptureResponseSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['screenshot', 'pdf'] },
    asset_id: { type: 'string' },
    asset_version_id: { type: 'string', nullable: true },
    mime: { type: 'string' },
    size_bytes: { type: 'number', nullable: true },
    title: { type: 'string', nullable: true },
    requested_url: { type: 'string', nullable: true },
    final_url: { type: 'string', nullable: true },
    fetched_at: { type: 'string', nullable: true },
  },
} as const

const chatSourceOmissionsResponseSchema = {
  type: 'object',
  nullable: true,
  required: ['count', 'notice'],
  properties: {
    count: { type: 'integer', minimum: 0, nullable: true },
    names: { type: 'array', items: { type: 'string' } },
    notice: {
      type: 'object',
      nullable: true,
      required: ['start', 'end'],
      properties: {
        start: { type: 'integer', minimum: 0 },
        end: { type: 'integer', minimum: 1 },
      },
    },
  },
} as const

const threadParamsSchema = z.object({
  threadId: z.string().uuid('Invalid thread ID format'),
})

const messageParamsSchema = z.object({
  messageId: z.string().uuid('Invalid message ID format'),
})

const messageAttachmentParamsSchema = z.object({
  messageId: z.string().uuid('Invalid message ID format'),
  attachmentId: z.string().uuid('Invalid attachment ID format'),
})

const toggleMessageContextSchema = z.object({
  ai_context_enabled: z.boolean(),
})

const addAttachmentSchema = z.object({
  type: z.literal('run'),
  run_id: z.string().uuid('Invalid run ID format'),
})

function readBrowserTimeZoneHeader(request: { headers: Record<string, unknown> }): string | null {
  const raw = request.headers[TIMEZONE_HEADER_NAME.toLowerCase()]
  const value = Array.isArray(raw) ? raw[0] : raw
  return isValidTimeZone(value) ? value : null
}

function extractCoreOutput<T>(result: CoreEngineResult, type: string, key: string, missing = 'CORE_RESULT_MISSING'): T {
  const output = (result.data || []).find(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && (item as Record<string, unknown>).type === type
  )
  const value = output?.[key]
  if (!value) {
    throw new OperationError(`CoreEngine did not return ${type}`, missing, 500)
  }
  return value as T
}

async function resolveChatAgentRuntime(
  tenantId: string,
  threadId: string,
  userId: string,
  assignedAgentId: string,
  /**
   * The row the caller already loaded for this thread. Accepted only when it is that thread in
   * that tenant, so it shortens the path without deciding anything the query would not have.
   */
  preloadedThread?: NonNullable<Awaited<ReturnType<typeof chatService.getThreadById>>> | null
) {
  const db = getDatabase()
  const thread =
    preloadedThread && preloadedThread.id === threadId && preloadedThread.tenant_id === tenantId
      ? preloadedThread
      : await chatService.getThreadById(threadId, tenantId, userId)
  if (!thread) {
    throw new OperationError('Thread not found', 'NOT_FOUND', 404)
  }

  const [, proactive] = await Promise.all([
    assertProactiveThreadWritable(db, tenantId, threadId),
    readProactiveBinding(db, tenantId, threadId, userId),
  ])
  const boundSession = proactive ? await agentSessionRepository.requireAgentSessionDetail(agentSessionRepository.agentSessionScope(tenantId, db), proactive.settings.session_id) : null
  if (proactive && !proactive.settings.system_prompt.trim() && proactive.settings.include_sara_persona !== true) throw new OperationError('Save a Proactive system prompt first.', 'PROACTIVE_NEEDS_SETUP', 409)
  if (boundSession && boundSession.agent_loop_version !== getDefaultNewChatAgentLoopVersionId()) throw new OperationError('Proactive is paused until its loop version is reviewed.', 'PROACTIVE_LOOP_UPGRADE_REQUIRED', 409)
  const agentLoopVersion = boundSession?.agent_loop_version ?? getDefaultNewChatAgentLoopVersionId()
  const now = new Date()

  const existingSession = boundSession ?? await agentSessionRepository.messagesFindReusableSession(agentSessionRepository.agentSessionScope(tenantId, db), threadId, assignedAgentId, agentLoopVersion)

  let session = existingSession ?? null
  if (existingSession && isTerminalChatSessionState(existingSession)) {
    try {
      session = await resetTerminalChatSessionForNextRun({
        db,
        tenantId,
        session: existingSession,
        now,
      })
    } catch (error) {
      throw new OperationError(
        error instanceof Error
          ? error.message
          : `Could not reset chat agent session ${existingSession.id} for thread ${threadId}`,
        'CHAT_SESSION_RESET_FAILED',
        503
      )
    }
  } else if (existingSession) {
    session = existingSession
  } else {
    const inserted = await createChatSession(db, tenantId, threadId, assignedAgentId, agentLoopVersion)
    if (!inserted) {
      throw new OperationError(
        `Could not create chat agent session for thread ${threadId}`,
        'CHAT_SESSION_CREATE_FAILED',
        503
      )
    }
    session = inserted
  }

  if (
    thread.assigned_agent_id !== assignedAgentId ||
    thread.agent_loop_version !== agentLoopVersion
  ) {
    const now = new Date()
    const chatThreadColumns = await loadChatThreadColumns(db)
    const updateData: Record<string, unknown> = {
      updated_at: now,
    }
    if (chatThreadColumns.has('assigned_agent_id')) {
      updateData.assigned_agent_id = assignedAgentId
    }
    if (chatThreadColumns.has('agent_loop_version')) {
      updateData.agent_loop_version = agentLoopVersion
    }
    if (chatThreadColumns.has('agent_status')) {
      updateData.agent_status = 'processing'
    }
    if (chatThreadColumns.has('agent_status_updated_at')) {
      updateData.agent_status_updated_at = now
    }

    await db
      .updateTable('chat_threads')
      .set(updateData)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', threadId)
      .execute()
  }

  return {
    threadId: thread.id,
    assignedAgentId,
    agentLoopVersion,
    sessionId: session?.id ?? existingSession?.id ?? null,
  }
}

let chatThreadColumnsPromise: Promise<Set<string>> | null = null

async function loadChatThreadColumns(db = getDatabase()): Promise<Set<string>> {
  if (!chatThreadColumnsPromise) {
    chatThreadColumnsPromise = sql<{ column_name: string }>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'chat_threads'
    `
      .execute(db)
      .then((result) => new Set(result.rows.map((row) => row.column_name)))
      .catch(() => new Set<string>())
  }
  return chatThreadColumnsPromise
}

async function buildSafeChatThreadRuntimeUpdate(
  db: ReturnType<typeof getDatabase>,
  updateData: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const columns = await loadChatThreadColumns(db)
  const safeUpdate: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(updateData)) {
    if (key === 'updated_at' || columns.has(key)) {
      safeUpdate[key] = value
    }
  }
  return safeUpdate
}

async function removeQueuedChatJobs(threadId: string, turnId?: string) {
  if (isDemoRequestChatExecutionEnabled()) return 0
  const { getAiEmployeeRunQueues } = await import('../../queues')
  const jobs = (await Promise.all(getAiEmployeeRunQueues().map(queue =>
    queue.getJobs(['waiting', 'delayed', 'prioritized', 'paused'], 0, 500)
  ))).flat()
  let removed = 0
  for (const job of jobs) {
    const data = job.data
    if (data.chat_thread_id !== threadId && data.source_entity_id !== threadId) {
      continue
    }
    if (turnId && data.chat_turn_id !== turnId) continue
    try {
      await job.remove()
      removed += 1
    } catch {
      // Active jobs cannot be removed here; they stop cooperatively via DB state.
    }
  }
  return removed
}

async function cancelEvidenceResearchForThread(tenantId: string, threadId: string, turnId?: string) {
  const db = getDatabase()
  const runs = await db
    .selectFrom('evidence_research_run')
    .select(['id'])
    .where('tenant_id', '=', tenantId)
    .where('thread_id', '=', threadId)
    .where('status', 'not in', ['completed', 'completed_with_warnings', 'failed', 'cancelled'])
    .$if(Boolean(turnId), query => query.where('chat_turn_id', '=', turnId!))
    .execute()

  let cancelled = 0
  for (const run of runs) {
    const result = await evidenceResearchRunService.cancel({ tenantId, runId: run.id })
    if (result) cancelled += 1
  }
  return cancelled
}

async function cancelToolBrokerRunsForThread(tenantId: string, threadId: string, turnId?: string) {
  const db = getDatabase()
  const first = await agentSessionRepository.listMessagesCancellableBrokerRunsPage(agentSessionRepository.agentSessionScope(tenantId, db), threadId, {}, turnId)
  const runs = [...first.rows]
  let after = first.next
  while (after) {
    const page = await agentSessionRepository.listMessagesCancellableBrokerRunsPage(agentSessionRepository.agentSessionScope(tenantId, db), threadId, { after }, turnId)
    runs.push(...page.rows)
    after = page.next
  }
  const service = new ToolBrokerRunService(db as any)
  for (const run of runs) {
    await service.requestCancellation(tenantId, run.id)
    await cancelWorkPlannerRunsForBrokerRun({ tenantId, brokerRunId: run.id }, db as any)
    toolBrokerRunAbortRegistry.abort(run.id, 'Chat cancellation requested by user.')
  }
  return runs.length
}

async function cancelToolBrokerSessionsForThread(tenantId: string, threadId: string, turnId?: string) {
  const db = getDatabase()
  const schema = await sql<{ ready: boolean }>`
    SELECT to_regclass('public.tool_broker_session') IS NOT NULL AS ready
  `.execute(db)
  if (!schema.rows[0]?.ready) return 0

  const sessions = await db
    .selectFrom('tool_broker_session')
    .select(['id', 'last_broker_run_id'])
    .where('tenant_id', '=', tenantId)
    .where('chat_thread_id', '=', threadId)
    .where('status', '=', 'active')
    // A later turn that takes a session over becomes its origin, so this never closes the one it works in.
    .$if(Boolean(turnId), query => query.where('origin_chat_turn_id', '=', turnId!))
    .execute()
  const sessionService = new ToolBrokerSessionService(db as any)
  const runService = new ToolBrokerRunService(db as any)
  for (const session of sessions) {
    await sessionService.close({
      tenantId,
      sessionId: session.id,
      status: 'cancelled',
      safePayload: { reason: 'chat_cancelled_by_user' },
    })
    if (session.last_broker_run_id) {
      await runService
        .requestCancellation(tenantId, session.last_broker_run_id)
        .catch(() => undefined)
      toolBrokerRunAbortRegistry.abort(
        session.last_broker_run_id,
        'Chat cancellation requested by user.'
      )
    }
  }
  return sessions.length
}

export async function resolveChatCancellationThread(
  params: { threadId: string; tenantId: string; userId: string; canManageTenantChat: boolean },
  readThread: typeof chatService.getThreadById = chatService.getThreadById.bind(chatService)
) {
  // The admin role is resolved by Core authentication, never by a client-supplied tenant or flag.
  let thread = await readThread(
    params.threadId,
    params.tenantId,
    params.canManageTenantChat ? undefined : params.userId
  )
  if (!thread && params.canManageTenantChat) thread = await readThread(params.threadId, params.tenantId, params.userId)
  if (!thread || (!params.canManageTenantChat && thread.owner_user_id !== params.userId)) {
    throw new OperationError('Thread not found', 'NOT_FOUND', 404)
  }
  return thread
}

/** Stops the turn of one submitted message, named by its Idempotency-Key, and nothing else of the chat. */
async function cancelChatMessageTurn(params: {
  tenantId: string
  threadId: string
  userId: string
  messageRequestKey: string
  /** Until when a message that is still being accepted is waited for. */
  deadline: number
  reason: 'cancelled_by_user' | 'cancelled_by_tenant_admin'
  adminAuditContext?: MutationContext
  browserTimeZone: string | null
}) {
  const { tenantId, threadId, userId, reason, adminAuditContext } = params
  const answer = {
    ok: true, cancelled: false, session_id: null as string | null, run_id: null as string | null, removed_queued_jobs: 0,
    cancelled_evidence_research_runs: 0, cancelled_tool_broker_runs: 0, cancelled_tool_broker_sessions: 0,
    cancelled_chat_turn_ids: [] as string[], message_accepted: false,
  }
  // A tenant admin may stop a foreign chat, but a submit key only ever names the caller's own message.
  if (!await chatService.getThreadById(threadId, tenantId, userId)) return answer

  const outcome: { stored: boolean | null } = { stored: false }
  const turn = await waitForChatMessageRequestTurn({
    db: getDatabase(), tenantId, threadId, userId, messageRequestKey: params.messageRequestKey,
    // A client that gave up waiting still wants the turn stopped.
    deadline: params.deadline, signal: new AbortController().signal,
    withoutTurn: stored => { outcome.stored = stored },
  })
  if (!turn) {
    if (outcome.stored === null) {
      throw new OperationError('Whether the message was accepted is not known yet.', 'CHAT_SEND_OUTCOME_UNKNOWN', 503)
    }
    return { ...answer, message_accepted: outcome.stored }
  }
  answer.message_accepted = true

  // What belongs to this turn alone is ended, and whoever waits behind it gets the session.
  const release = async (stopped: { id: string; agent_session_id: string | null }) => {
    answer.cancelled = true
    answer.cancelled_chat_turn_ids = [stopped.id]
    const [jobs, research, brokerRuns, brokerSessions] = await Promise.all([
      removeQueuedChatJobs(threadId, stopped.id),
      cancelEvidenceResearchForThread(tenantId, threadId, stopped.id),
      cancelToolBrokerRunsForThread(tenantId, threadId, stopped.id),
      cancelToolBrokerSessionsForThread(tenantId, threadId, stopped.id),
      stopped.agent_session_id
        ? chatTurnLifecycleService.dispatchNext({
            tenantId, threadId, sessionId: stopped.agent_session_id,
            browserTimeZone: params.browserTimeZone, startRequestExecution: true,
          }).catch(error => {
            console.error('[chat-stop] next-turn dispatch failed', { turn_id: stopped.id, error })
          })
        : null,
    ])
    answer.removed_queued_jobs = jobs
    answer.cancelled_evidence_research_runs = research
    answer.cancelled_tool_broker_runs = brokerRuns
    answer.cancelled_tool_broker_sessions = brokerSessions
  }

  if (await chatTurnLifecycleService.withdrawWaitingHumanTurn({ tenantId, threadId, turnId: turn.id, reason, adminAuditContext, stopped: true })) {
    await release(turn)
  } else {
    // Running, handed to the background, or already finished: a finished turn is not found and nothing changes.
    await chatTurnLifecycleService.cancelThread({
      tenantId, threadId, turnId: turn.id, reason, adminAuditContext,
      afterStop: async (_ids, [stopped]) => {
        if (!stopped) return
        answer.session_id = stopped.agent_session_id
        answer.run_id = stopped.active_run_id
        await release(stopped)
      },
    })
  }
  return answer
}

async function cancelActiveChatRuntime(params: {
  tenantId: string
  threadId: string
  userId: string
  canManageTenantChat: boolean
  actor: RequestActorContext
  waitingTurnId?: string
  message?: { requestKey: string; deadline: number; browserTimeZone: string | null }
}) {
  const db = getDatabase()
  const thread = await resolveChatCancellationThread(params)
  const adminForeign = params.canManageTenantChat && thread.owner_user_id !== params.userId
  const reason = adminForeign ? 'cancelled_by_tenant_admin' : 'cancelled_by_user'

  if (params.message) {
    return cancelChatMessageTurn({
      tenantId: params.tenantId, threadId: params.threadId, userId: params.userId,
      messageRequestKey: params.message.requestKey, deadline: params.message.deadline,
      browserTimeZone: params.message.browserTimeZone, reason,
      adminAuditContext: adminForeign ? resolveMutationContext(params.tenantId, {
        ...params.actor,
        source: 'api.chat.cancel_active.tenant_admin_requested_stop',
      }) : undefined,
    })
  }

  if (params.waitingTurnId) {
    const cancelled = await chatTurnLifecycleService.withdrawWaitingHumanTurn({
      tenantId: params.tenantId, threadId: params.threadId, turnId: params.waitingTurnId, reason,
      adminAuditContext: adminForeign ? resolveMutationContext(params.tenantId, {
        ...params.actor,
        source: 'api.chat.cancel_active.tenant_admin_requested_stop',
      }) : undefined,
    })
    return {
      ok: true, cancelled, session_id: null, run_id: null, removed_queued_jobs: 0,
      cancelled_evidence_research_runs: 0, cancelled_tool_broker_runs: 0,
      cancelled_tool_broker_sessions: 0, cancelled_chat_turn_ids: cancelled ? [params.waitingTurnId] : [],
    }
  }

  const proactive = await readProactiveBinding(db, params.tenantId, params.threadId, params.userId)
  // Everything below acts on the whole chat, so it has to be over before the next message can start a run of its own.
  // The interim answer of the stopped turn takes seconds and is written after it.
  const clearRuntime = async (cancelledTurnIds: string[]) => {
    const session = await agentSessionRepository.messagesReadCancellationSession(agentSessionRepository.agentSessionScope(params.tenantId, db), params.threadId)

    const now = new Date()
    const cancellationTarget = resolveChatCancellationTarget({
      thread_agent_status: thread.agent_status,
      thread_last_agent_run_id: thread.last_agent_run_id,
      session: session
        ? { active_run_id: session.active_run_id, lock_status: session.lock_status }
        : null,
    })
    const candidateRunId = cancellationTarget.candidate_run_id
    let runId: string | null = null

    if (candidateRunId) {
      const cancelledRun = await agentSessionRepository.messagesCancelUnfinishedRun(agentSessionRepository.agentSessionScope(params.tenantId, db), candidateRunId, now)
      runId = cancelledRun?.id ?? null
    }

    const sessionWasActive = cancellationTarget.session_was_active
    let sessionStateCancelled = false

    if (session && sessionWasActive) {
      const sessionPatch: Partial<Updateable<AgentSessionTable>> = {
        status: proactive?.settings.enabled ? 'yielding' : 'cancelled',
        decision_state: 'cancelled_by_user',
        awaiting_input: false,
        lock_status: 'idle',
        active_run_id: null,
        next_recheck_at: proactive?.settings.enabled && proactive.settings.interval_minutes ? new Date(now.getTime() + proactive.settings.interval_minutes * 60000) : null,
        last_forced_yield_reason: 'cancelled_by_user',
        updated_at: now,
      }
      if (candidateRunId) {
        sessionStateCancelled = await updateAgentSessionForCurrentRun({
          db,
          tenantId: params.tenantId,
          sessionId: session.id,
          runId: candidateRunId,
          patch: sessionPatch,
        })
      } else {
        const updated = await agentSessionRepository.messagesCancelIdleSession(agentSessionRepository.agentSessionScope(params.tenantId, db), session.id, session.lock_status, sessionPatch)
        sessionStateCancelled = Boolean(updated)
      }

      if (sessionStateCancelled && !proactive) {
        await db
          .updateTable('agent_session_pending_event')
          .set({ processed_at: now, disposition: 'session_ended' })
          .where('tenant_id', '=', params.tenantId)
          .where('session_id', '=', session.id)
          .where('processed_at', 'is', null)
          .where('created_at', '<=', now)
          .execute()
      }
    }

    const threadPatch = await buildSafeChatThreadRuntimeUpdate(db, {
      agent_status: 'idle',
      agent_status_updated_at: now,
      updated_at: now,
    })
    await db.transaction().execute(async (trx) => {
      const before = adminForeign
        ? await trx
            .selectFrom('chat_threads')
            .selectAll()
            .where('tenant_id', '=', params.tenantId)
            .where('id', '=', params.threadId)
            .forNoKeyUpdate()
            .executeTakeFirst()
        : null

      let updated = false
      if (candidateRunId) {
        updated = await updateChatThreadForCurrentRun({
          db: trx,
          tenantId: params.tenantId,
          threadId: params.threadId,
          runId: candidateRunId,
          patch: threadPatch,
        })
      } else {
        let threadUpdate = trx
          .updateTable('chat_threads')
          .set(threadPatch)
          .where('tenant_id', '=', params.tenantId)
          .where('id', '=', params.threadId)
        threadUpdate = thread.last_agent_run_id
          ? threadUpdate.where('last_agent_run_id', '=', thread.last_agent_run_id)
          : threadUpdate.where('last_agent_run_id', 'is', null)
        updated = Boolean(await threadUpdate.returning('id').executeTakeFirst())
      }

      if (adminForeign && updated && before) {
        const after = await trx
          .selectFrom('chat_threads')
          .selectAll()
          .where('tenant_id', '=', params.tenantId)
          .where('id', '=', params.threadId)
          .executeTakeFirstOrThrow()
        await auditLogService.logMutation(
          trx,
          resolveMutationContext(params.tenantId, {
            ...params.actor,
            source: 'api.chat.cancel_active.tenant_admin_requested_stop',
          }),
          {
            action: 'update',
            entityType: 'chat_thread',
            entityId: params.threadId,
            parentEntityType: 'user',
            parentEntityId: thread.owner_user_id,
            revisions: [
              {
                tableName: 'chat_threads',
                recordPk: params.threadId,
                op: 'U',
                before: before as unknown as Record<string, unknown>,
                after: after as unknown as Record<string, unknown>,
              },
            ],
          }
        )
      }
    })

    const [
      removedQueuedJobs,
      cancelledEvidenceResearchRuns,
      cancelledToolBrokerRuns,
      cancelledToolBrokerSessions,
    ] = await Promise.all([
      removeQueuedChatJobs(params.threadId),
      cancelEvidenceResearchForThread(params.tenantId, params.threadId),
      cancelToolBrokerRunsForThread(params.tenantId, params.threadId),
      cancelToolBrokerSessionsForThread(params.tenantId, params.threadId),
    ])

    return {
      ok: true,
      cancelled: Boolean(
        runId ||
        cancelledEvidenceResearchRuns > 0 ||
        cancelledToolBrokerRuns > 0 ||
        cancelledToolBrokerSessions > 0 ||
        cancelledTurnIds.length > 0 ||
        sessionStateCancelled
      ),
      session_id: session?.id ?? null,
      run_id: runId,
      removed_queued_jobs: removedQueuedJobs,
      cancelled_evidence_research_runs: cancelledEvidenceResearchRuns,
      cancelled_tool_broker_runs: cancelledToolBrokerRuns,
      cancelled_tool_broker_sessions: cancelledToolBrokerSessions,
      cancelled_chat_turn_ids: cancelledTurnIds,
    }
  }

  const cleared: Awaited<ReturnType<typeof clearRuntime>>[] = []
  await chatTurnLifecycleService.cancelThread({
    tenantId: params.tenantId, threadId: params.threadId, reason, activeOnly: Boolean(proactive),
    afterStop: async cancelledTurnIds => { cleared.push(await clearRuntime(cancelledTurnIds)) },
  })
  return cleared[0]!
}

const chatOwnerFeedbackStateSchema = {
  type: 'object',
  required: ['verdict', 'changed_at'],
  properties: {
    verdict: { type: 'string', enum: ChatOwnerFeedbackVerdicts },
    changed_at: { type: 'string', nullable: true },
  },
} as const

const chatOwnerFeedbackResponseSchema = {
  type: 'object',
  required: ['thread_id', 'message_id', 'chat_turn_id', 'owner_feedback'],
  properties: {
    thread_id: { type: 'string', format: 'uuid' },
    message_id: { type: 'string', format: 'uuid', nullable: true },
    chat_turn_id: { type: 'string', format: 'uuid', nullable: true },
    owner_feedback: chatOwnerFeedbackStateSchema,
    retraction: {
      type: 'object',
      required: ['retracted', 'total', 'failures'],
      properties: {
        retracted: { type: 'integer' },
        total: { type: 'integer' },
        failures: {
          type: 'array',
          items: { type: 'object', required: ['unit_id', 'code', 'reason'],
            properties: { unit_id: { type: 'string', format: 'uuid' }, code: { type: 'string' }, reason: { type: 'string' } } },
        },
      },
    },
  },
} as const

const chatApprovalDecisionParams = z.object({ threadId: z.string().uuid(), approvalId: z.string().uuid() })
const chatApprovalDecisionBody = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('accept'), routine_ids: z.array(z.string().uuid()) }),
  z.strictObject({ decision: z.literal('decline') }),
])
const chatApprovalEntryState = { type: 'string', enum: ['pending', 'accepted', 'declined', 'withdrawn'] } as const
const routineApprovalResponseSchema = {
  type: 'object',
  required: ['id', 'kind', 'effects', 'state', 'result', 'decided_by', 'decided_at', 'restoration'],
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', enum: ['routine_delete'] },
    effects: {
      type: 'array',
      items: {
        type: 'object',
        required: ['routine_id', 'request_id', 'name', 'reason', 'cadence', 'state', 'decided_by', 'decided_at'],
        properties: {
          routine_id: { type: 'string' },
          request_id: { type: 'string' },
          name: { type: 'string' },
          reason: { type: 'string' },
          cadence: {
            type: 'object',
            required: ['kind'],
            properties: {
              kind: { type: 'string' },
              time: { type: 'string' },
              weekdays: { type: 'array', items: { type: 'integer' } },
              day: { type: 'integer' },
            },
          },
          state: chatApprovalEntryState,
          decided_by: { type: 'string', nullable: true },
          decided_at: { type: 'string', nullable: true },
        },
      },
    },
    state: chatApprovalEntryState,
    decided_by: { type: 'string', nullable: true },
    decided_at: { type: 'string', nullable: true },
    restoration: {
      type: 'object',
      required: ['reversible', 'restore_window_days'],
      properties: {
        reversible: { type: 'boolean' },
        restore_window_days: { type: 'integer', nullable: true },
      },
    },
    result: {
      type: 'object',
      nullable: true,
      required: ['count', 'decision', 'outcome', 'entries'],
      properties: {
        count: { type: 'integer' },
        decision: { type: 'string', enum: ['accept', 'decline', 'withdraw'] },
        outcome: { type: 'string', enum: ['trashed', 'paused', 'mixed', 'withdrawn'] },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            required: ['routine_id', 'request_id', 'state'],
            properties: {
              routine_id: { type: 'string' },
              request_id: { type: 'string' },
              state: { type: 'string', enum: ['accepted', 'declined', 'withdrawn'] },
            },
          },
        },
      },
    },
  },
} as const

const preparedApprovalResponseSchema = z.toJSONSchema(preparedApprovalSchema, { target: 'draft-7' })
const chatApprovalResponseSchema = { anyOf: [routineApprovalResponseSchema, preparedApprovalResponseSchema] }

export async function messageRoutes(fastify: FastifyInstance) {
  registerChatErrorContract(fastify)
  // List messages for a thread
  // IMPORTANT: This route MUST come before /:messageId to avoid "messages" being matched as a message ID
  fastify.get(
    '/threads/:threadId/messages',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description:
          'Get one page of a thread\'s messages, oldest first: the newest `limit` messages, or the `limit` messages before `before`. ' +
          'Paging is reported in the X-Chat-* response headers (total, returned, older count, has-older, older cursor); ' +
          'follow X-Chat-Older-Cursor as `before` for the rest. Nothing is omitted without being counted.',
        params: {
          type: 'object',
          required: ['threadId'],
          properties: {
            threadId: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            limit: { type: 'integer', minimum: 1, maximum: CHAT_MESSAGE_PAGE_MAX_LIMIT },
            before: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                thread_id: { type: 'string' },
                chat_turn_id: { type: 'string', nullable: true },
                chat_turn_user_message_id: { type: 'string', nullable: true },
                role: {
                  type: 'string',
                  enum: ['user', 'assistant', 'system'],
                },
                content: { type: 'string', nullable: true },
                reasoning_content: { type: 'string', nullable: true },
                used_snippets: { type: 'array' },
                sources: { type: 'array' },
                semantic_type: { type: 'string' },
                message_key: { type: 'string', nullable: true },
                message_params: { type: 'object', additionalProperties: true },
                superseded_by_message_id: { type: 'string', nullable: true },
                agent_session_id: { type: 'string', nullable: true },
                agent_session_run_id: { type: 'string', nullable: true },
                proactive_wake_run_id: { type: 'string' },
                ai_context_enabled: { type: 'boolean' },
                ai_context_toggled_at: { type: 'string', nullable: true },
                ai_context_toggled_by: { type: 'string', nullable: true },
                attachments: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      type: { type: 'string', enum: ['run', 'evidence_research', 'asset'] },
                      ref_id: { type: 'string' },
                      asset_id: { type: 'string', nullable: true },
                      asset_version_id: { type: 'string', nullable: true },
                      filename: { type: 'string', nullable: true },
                      mime: { type: 'string', nullable: true },
                      size_bytes: { type: 'number', nullable: true },
                      thumbnail_width: { type: 'number', nullable: true },
                      thumbnail_height: { type: 'number', nullable: true },
                      display_order: { type: 'number' },
                      readiness: { type: 'string', nullable: true },
                      coverage_status: { type: 'string', nullable: true },
                      text_char_count: { type: 'number', nullable: true },
                      error: { type: 'object', nullable: true, additionalProperties: true },
                      metadata: { type: 'object', additionalProperties: true },
                      created_at: { type: 'string' },
                    },
                  },
                },
                runtime_trace: {
                  type: 'object',
                  nullable: true,
                  properties: {
                    status: { type: 'string', enum: ['running', 'complete', 'error'] },
                    currentLabel: { type: 'string', nullable: true },
                    currentToolName: { type: 'string', nullable: true },
                    currentPhase: {
                      type: 'string',
                      enum: ['started', 'running', 'completed', 'errored'],
                      nullable: true,
                    },
                    canonical_runtime: {
                      type: 'object',
                      nullable: true,
                      additionalProperties: true,
                    },
                    log: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          thread_id: { type: 'string' },
                          session_id: { type: 'string' },
                          run_id: { type: 'string' },
                          tool_name: { type: 'string' },
                          label: { type: 'string' },
                          status_key: { type: 'string' },
                          presentation_scope: {
                            type: 'string',
                            enum: ['primary', 'debug'],
                          },
                          phase: {
                            type: 'string',
                            enum: ['started', 'running', 'completed', 'errored'],
                          },
                          state: { type: 'string' },
                          liveness: {
                            type: 'string',
                            enum: ['healthy', 'quiet', 'stale', 'terminal'],
                          },
                          retryable: { type: 'boolean' },
                          error_code: { type: 'string', nullable: true },
                          params: { type: 'object', additionalProperties: true },
                          occurred_at: { type: 'string' },
                          status: { type: 'string', enum: ['running', 'complete', 'error'] },
                          step_index: { type: 'number' },
                          progress_key: { type: 'string', nullable: true },
                          detail: { type: 'string', nullable: true },
                          error: { type: 'string', nullable: true },
                          canonical_runtime: {
                            type: 'object',
                            nullable: true,
                            additionalProperties: true,
                          },
                          created_at: { type: 'string' },
                        },
                      },
                    },
                  },
                },
                web_captures: { type: 'array', items: chatWebCaptureResponseSchema },
                source_omissions: chatSourceOmissionsResponseSchema,
                chat_user_approvals: { type: 'array', items: chatApprovalResponseSchema },
                owner_feedback: chatOwnerFeedbackStateSchema,
                created_at: { type: 'string' },
              },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { threadId } = threadParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      try {
        const query = request.query as { limit?: number; before?: string }
        const { messages, page } = await chatService.listMessagesPage(threadId, tenantId, userId, {
          limit: query.limit,
          beforeMessageId: query.before,
        })
        reply.header('X-Chat-Page-Limit', String(page.limit))
        reply.header('X-Chat-Total-Count', String(page.total_count))
        reply.header('X-Chat-Returned-Count', String(page.returned_count))
        reply.header('X-Chat-Older-Count', String(page.older_count))
        reply.header('X-Chat-Has-Older', page.has_older ? 'true' : 'false')
        if (page.older_cursor) reply.header('X-Chat-Older-Cursor', page.older_cursor)
        const messageIds = messages.filter(message => message.role === 'assistant').map(message => message.id)
        const [approvals, feedback] = await runWithDatabaseTenantContext(
          { tenantId, userId, tenantRole: request.tenantRole },
          () => Promise.all([
            new ChatUserApprovalService().projectForMessages({ tenantId, userId, threadId }, messageIds),
            new ChatOwnerFeedbackService().projectForMessages({ tenantId, userId }, threadId, messageIds),
          ])
        )
        return withProactiveWakeRunIds(messages.map(message => {
          if (message.role !== 'assistant') return message
          const messageApprovals = approvals.get(message.id)
          return {
            ...message,
            ...(messageApprovals ? { chat_user_approvals: messageApprovals } : {}),
            owner_feedback: feedback.get(message.id) ?? UNRATED_CHAT_MESSAGE,
          }
        }), tenantId, userId, threadId)
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Existing Chat turns keep their URL. A Today origin has no thread to assert.
  for (const path of ['/threads/:threadId/approvals/:approvalId/decision', '/approvals/:approvalId/decision']) fastify.post(
    path,
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Decide the stored Chat approval as its authenticated owner.',
        response: {
          200: chatApprovalResponseSchema,
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          403: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      // Match the existing human-click boundary used for outbound sends.
      const source = String(request.source ?? request.headers['x-source'] ?? '').toLowerCase()
      const actor = request.actorTypeHeader ?? request.headers['x-actor-type']
      if (requestPresentsServiceRoleKey(request) || request.headers['x-service-role-key'] ||
          (actor !== undefined && actor !== 'user') || source.includes('canonical-agent') ||
          source.includes('tool_broker') || source.includes('tool-broker') ||
          getDatabaseTenantContext()?.canonicalAgentOperation ||
          (path === '/approvals/:approvalId/decision' && await resolveChatUserSenderClass(request, tenantId, userId) !== 'owner')) {
        return reply.status(403).send({
          error: { code: 'CHAT_APPROVAL_OWNER_CLICK_REQUIRED', message: 'A verified owner click is required.' },
        })
      }

      // Parse the raw body strictly. Fastify's default AJV settings can remove unknown fields.
      const service = new ChatUserApprovalService()
      const decide = () => {
        if (path === '/approvals/:approvalId/decision') {
          const { approvalId } = chatApprovalDecisionParams.pick({ approvalId: true }).parse(request.params)
          return service.decidePrepared({ tenantId, userId }, approvalId, preparedApprovalDecisionSchema.parse(request.body))
        }
        const { threadId, approvalId } = chatApprovalDecisionParams.parse(request.params)
        return service.decide({ tenantId, userId, threadId }, approvalId, chatApprovalDecisionBody.parse(request.body))
      }
      try {
        return await withRequestRunTestProvenance(request, () =>
          runWithDatabaseTenantContext({ tenantId, userId, tenantRole: request.tenantRole },
            decide),
        )
      } catch (error) {
        if (!(error instanceof OperationError)) throw error
        const { statusCode } = error
        if (statusCode !== 400 && statusCode !== 403 && statusCode !== 404 && statusCode !== 409) throw error
        return reply.status(statusCode).send({
          error: { code: error.code, message: error.message, params: error.params },
        })
      }
    },
  )

  fastify.post(
    '/threads/:threadId/cancel-active',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Withdraw one waiting chat turn, stop the turn of one submitted message, or cancel the active chat run and its background research',
        params: {
          type: 'object',
          required: ['threadId'],
          properties: {
            threadId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              cancelled: { type: 'boolean' },
              session_id: { type: 'string', nullable: true },
              run_id: { type: 'string', nullable: true },
              removed_queued_jobs: { type: 'number' },
              cancelled_evidence_research_runs: { type: 'number' },
              cancelled_tool_broker_runs: { type: 'number' },
              cancelled_tool_broker_sessions: { type: 'number' },
              cancelled_chat_turn_ids: {
                type: 'array',
                items: { type: 'string', format: 'uuid' },
              },
              message_accepted: { type: 'boolean' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { threadId } = threadParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const waitingTurnId = z.string().uuid().optional().safeParse(
        (request.body as { waiting_turn_id?: unknown } | undefined)?.waiting_turn_id
      )
      if (!waitingTurnId.success) {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid waiting turn ID.' } })
      }
      // The Idempotency-Key of a message, with the bounds the send route has for it.
      const messageRequestKey = z.string().trim().min(8).max(200).optional().safeParse(
        (request.body as { message_request_key?: unknown } | undefined)?.message_request_key
      )
      if (!messageRequestKey.success || (messageRequestKey.data !== undefined && waitingTurnId.data !== undefined)) {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR',
          message: 'Send one valid message_request_key, and no waiting_turn_id with it.' } })
      }

      try {
        return await cancelActiveChatRuntime({
          tenantId,
          threadId,
          userId,
          canManageTenantChat: isTenantAdmin(request.user),
          actor: getRequestActorContext(request, 'api.chat.cancel_active'),
          waitingTurnId: waitingTurnId.data,
          message: messageRequestKey.data === undefined ? undefined : {
            requestKey: messageRequestKey.data,
            deadline: Date.now() +
              (readChatTestForegroundTimeoutOverrideMs(request) ?? CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS),
            browserTimeZone: readBrowserTimeZoneHeader(request),
          },
        })
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Create message in a thread
  fastify.post(
    '/threads/:threadId/messages',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Send a message to a thread',
        params: {
          type: 'object',
          required: ['threadId'],
          properties: {
            threadId: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', minLength: 8, maxLength: 200 },
          },
        },
        body: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              enum: ['user'],
              description:
                'Deprecated compatibility field. Public messages are always attributed to the authenticated user.',
            },
            origin: { type: 'string', enum: ['acceptance', 'lane_test'] },
            test_actor: { type: 'string', maxLength: 53, pattern: CHAT_TEST_ACTOR_PATTERN.source },
            chat_tool_surface: { type: 'string', enum: ['classic', 'two_rail'] },
            selected_answer_id: { type: 'string', format: 'uuid' },
            companion_page: { type: 'object' },
            content: { type: 'string', nullable: true },
            model: { type: 'string', minLength: 1 },
            thinking: { type: 'string', enum: [...CHAT_THREAD_THINKING_CHOICES, 'on'] },
            effort: { type: ['string', 'null'], minLength: 1 },
            preserve_thread_settings: { type: 'boolean' },
            engine_preset: { type: 'string', enum: ['auto', 'fast', 'deep'] },
            reasoning_content: { type: 'string', nullable: true },
            used_snippets: { type: 'array' },
            sources: { type: 'array' },
            pasted_blocks: {
              type: 'array',
              items: {
                type: 'object',
                required: ['start', 'end'],
                properties: {
                  start: { type: 'integer', minimum: 0 },
                  end: { type: 'integer', minimum: 0 },
                  author_label: { type: 'string' },
                },
              },
              description:
                'Character spans of `content` the sender pasted from somewhere else. Each one is wrapped in <inserted_text author="…"> before the message is stored.',
            },
            upload_draft_ids: {
              type: 'array',
              maxItems: CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
              items: { type: 'string', format: 'uuid' },
            },
            asset_ids: {
              type: 'array',
              maxItems: CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
              items: { type: 'string', format: 'uuid' },
              description:
                'Existing DAM assets attached by reference. Nothing is uploaded for these; the sender must be allowed to read each one.',
            },
            provisional_thread: {
              type: 'boolean',
              description:
                'True only for the first message sent against the thread created by this delivery. It grants no authority and only permits empty-thread cleanup after a pre-persistence failure.',
            },
            idempotency_key: { type: 'string', minLength: 8, maxLength: 200 },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              chat_settings: CHAT_RESOLVED_EVENT_JSON_SCHEMA,
              id: { type: 'string' },
              thread_id: { type: 'string' },
              role: {
                type: 'string',
                enum: ['user', 'assistant', 'system'],
              },
              content: { type: 'string', nullable: true },
              reasoning_content: { type: 'string', nullable: true },
              used_snippets: { type: 'array' },
              sources: { type: 'array' },
              semantic_type: { type: 'string' },
              message_key: { type: 'string', nullable: true },
              message_params: { type: 'object', additionalProperties: true },
              superseded_by_message_id: { type: 'string', nullable: true },
              agent_session_id: { type: 'string', nullable: true },
              agent_session_run_id: { type: 'string', nullable: true },
              ai_context_enabled: { type: 'boolean' },
              ai_context_toggled_at: { type: 'string', nullable: true },
              ai_context_toggled_by: { type: 'string', nullable: true },
              attachments: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', enum: ['run', 'evidence_research', 'asset'] },
                    ref_id: { type: 'string' },
                    asset_id: { type: 'string', nullable: true },
                    asset_version_id: { type: 'string', nullable: true },
                    filename: { type: 'string', nullable: true },
                    mime: { type: 'string', nullable: true },
                    size_bytes: { type: 'number', nullable: true },
                    thumbnail_width: { type: 'number', nullable: true },
                    thumbnail_height: { type: 'number', nullable: true },
                    display_order: { type: 'number' },
                    readiness: { type: 'string', nullable: true },
                    coverage_status: { type: 'string', nullable: true },
                    text_char_count: { type: 'number', nullable: true },
                    error: { type: 'object', nullable: true, additionalProperties: true },
                    metadata: { type: 'object', additionalProperties: true },
                    created_at: { type: 'string' },
                  },
                },
              },
              runtime_trace: {
                type: 'object',
                nullable: true,
                properties: {
                  status: { type: 'string', enum: ['running', 'complete', 'error'] },
                  currentLabel: { type: 'string', nullable: true },
                  currentToolName: { type: 'string', nullable: true },
                  currentPhase: {
                    type: 'string',
                    enum: ['started', 'running', 'completed', 'errored'],
                    nullable: true,
                  },
                  canonical_runtime: {
                    type: 'object',
                    nullable: true,
                    additionalProperties: true,
                  },
                  log: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        thread_id: { type: 'string' },
                        session_id: { type: 'string' },
                        run_id: { type: 'string' },
                        tool_name: { type: 'string' },
                        label: { type: 'string' },
                        status_key: { type: 'string' },
                        presentation_scope: {
                          type: 'string',
                          enum: ['primary', 'debug'],
                        },
                        phase: {
                          type: 'string',
                          enum: ['started', 'running', 'completed', 'errored'],
                        },
                        state: { type: 'string' },
                        liveness: {
                          type: 'string',
                          enum: ['healthy', 'quiet', 'stale', 'terminal'],
                        },
                        retryable: { type: 'boolean' },
                        error_code: { type: 'string', nullable: true },
                        params: { type: 'object', additionalProperties: true },
                        occurred_at: { type: 'string' },
                        status: { type: 'string', enum: ['running', 'complete', 'error'] },
                        step_index: { type: 'number' },
                        progress_key: { type: 'string', nullable: true },
                        detail: { type: 'string', nullable: true },
                        error: { type: 'string', nullable: true },
                        canonical_runtime: {
                          type: 'object',
                          nullable: true,
                          additionalProperties: true,
                        },
                        created_at: { type: 'string' },
                      },
                    },
                  },
                },
              },
              web_captures: { type: 'array', items: chatWebCaptureResponseSchema },
              created_at: { type: 'string' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          403: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
          500: CHAT_API_ERROR_SCHEMA,
          503: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    (request, reply) => postChatUserMessage(request, reply)
  )

  fastify.put(
    '/messages/:messageId/feedback',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: "Set the authenticated user's feedback on an assistant message.",
        params: {
          type: 'object',
          required: ['messageId'],
          properties: { messageId: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          required: ['verdict', 'request_key'],
          properties: {
            verdict: { type: 'string', enum: ChatOwnerFeedbackVerdicts },
            request_key: { type: 'string', minLength: 1 },
          },
          additionalProperties: false,
        },
        response: {
          200: chatOwnerFeedbackResponseSchema,
          201: chatOwnerFeedbackResponseSchema,
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          403: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
          500: CHAT_API_ERROR_SCHEMA,
          503: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)

      const { messageId } = messageParamsSchema.parse(request.params)
      const input = ChatOwnerFeedbackRequestSchema.parse(request.body)
      const feedback = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: request.tenantRole },
        () => new ChatOwnerFeedbackService().prepareRequest(
          { tenantId, userId }, messageId, input, readBrowserTimeZoneHeader(request) ?? undefined
        ))
      if (feedback.kind === 'complete') return reply.send(feedback.response)
      return postChatUserMessage(request, reply, undefined, feedback)
    }
  )

  fastify.patch(
    '/messages/:messageId/context',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Toggle whether a chat message is included in future AI context',
        params: {
          type: 'object',
          required: ['messageId'],
          properties: {
            messageId: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          required: ['ai_context_enabled'],
          properties: {
            ai_context_enabled: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              thread_id: { type: 'string' },
              role: {
                type: 'string',
                enum: ['user', 'assistant', 'system'],
              },
              content: { type: 'string', nullable: true },
              reasoning_content: { type: 'string', nullable: true },
              used_snippets: { type: 'array' },
              sources: { type: 'array' },
              semantic_type: { type: 'string' },
              message_key: { type: 'string', nullable: true },
              message_params: { type: 'object', additionalProperties: true },
              superseded_by_message_id: { type: 'string', nullable: true },
              agent_session_id: { type: 'string', nullable: true },
              agent_session_run_id: { type: 'string', nullable: true },
              ai_context_enabled: { type: 'boolean' },
              ai_context_toggled_at: { type: 'string', nullable: true },
              ai_context_toggled_by: { type: 'string', nullable: true },
              attachments: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', enum: ['run', 'evidence_research', 'asset'] },
                    ref_id: { type: 'string' },
                    asset_id: { type: 'string', nullable: true },
                    asset_version_id: { type: 'string', nullable: true },
                    filename: { type: 'string', nullable: true },
                    mime: { type: 'string', nullable: true },
                    size_bytes: { type: 'number', nullable: true },
                    thumbnail_width: { type: 'number', nullable: true },
                    thumbnail_height: { type: 'number', nullable: true },
                    display_order: { type: 'number' },
                    readiness: { type: 'string', nullable: true },
                    coverage_status: { type: 'string', nullable: true },
                    text_char_count: { type: 'number', nullable: true },
                    error: { type: 'object', nullable: true, additionalProperties: true },
                    metadata: { type: 'object', additionalProperties: true },
                    created_at: { type: 'string' },
                  },
                },
              },
              runtime_trace: {
                type: 'object',
                nullable: true,
                properties: {
                  status: { type: 'string', enum: ['running', 'complete', 'error'] },
                  currentLabel: { type: 'string', nullable: true },
                  currentToolName: { type: 'string', nullable: true },
                  currentPhase: {
                    type: 'string',
                    enum: ['started', 'running', 'completed', 'errored'],
                    nullable: true,
                  },
                  canonical_runtime: {
                    type: 'object',
                    nullable: true,
                    additionalProperties: true,
                  },
                  log: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        thread_id: { type: 'string' },
                        session_id: { type: 'string' },
                        run_id: { type: 'string' },
                        tool_name: { type: 'string' },
                        label: { type: 'string' },
                        status_key: { type: 'string' },
                        presentation_scope: {
                          type: 'string',
                          enum: ['primary', 'debug'],
                        },
                        phase: {
                          type: 'string',
                          enum: ['started', 'running', 'completed', 'errored'],
                        },
                        state: { type: 'string' },
                        liveness: {
                          type: 'string',
                          enum: ['healthy', 'quiet', 'stale', 'terminal'],
                        },
                        retryable: { type: 'boolean' },
                        error_code: { type: 'string', nullable: true },
                        params: { type: 'object', additionalProperties: true },
                        occurred_at: { type: 'string' },
                        status: { type: 'string', enum: ['running', 'complete', 'error'] },
                        step_index: { type: 'number' },
                        progress_key: { type: 'string', nullable: true },
                        detail: { type: 'string', nullable: true },
                        error: { type: 'string', nullable: true },
                        canonical_runtime: {
                          type: 'object',
                          nullable: true,
                          additionalProperties: true,
                        },
                        created_at: { type: 'string' },
                      },
                    },
                  },
                },
              },
              web_captures: { type: 'array', items: chatWebCaptureResponseSchema },
              created_at: { type: 'string' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { messageId } = messageParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      const data = toggleMessageContextSchema.parse(request.body)

      try {
        return await chatService.toggleMessageContext(
          messageId,
          tenantId,
          userId,
          data.ai_context_enabled
        )
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Delete a specific message
  fastify.delete(
    '/messages/:messageId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Soft-delete a message; retain content and dependents for restoration',
        params: {
          type: 'object',
          required: ['messageId'],
          properties: {
            messageId: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            reason: { type: 'string', minLength: 1 },
          },
        },
        response: {
          204: {
            type: 'null',
            description: 'Message deleted successfully',
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { messageId } = messageParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      try {
        const { reason } = z.object({ reason: z.string().trim().min(1).optional() }).parse(request.query)
        await chatService.deleteMessage(messageId, tenantId, userId, reason)
        return reply.status(204).send()
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Restore uses the same lifecycle writer, authorization and audit as soft deletion.
  fastify.post('/messages/:messageId/restore', {
    preHandler: [requireAuth],
    schema: {
      tags: ['chat'], description: 'Restore a soft-deleted message within 30 days',
      params: { type: 'object', required: ['messageId'], properties: { messageId: { type: 'string', format: 'uuid' } } },
      response: { 204: { type: 'null' }, 401: CHAT_API_ERROR_SCHEMA, 404: CHAT_API_ERROR_SCHEMA, 409: CHAT_API_ERROR_SCHEMA },
    },
  }, async (request, reply) => {
    const { messageId } = messageParamsSchema.parse(request.params)
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    try {
      await chatService.restoreMessage(messageId, tenantId, userId)
      return reply.status(204).send()
    } catch (error: any) {
      if (error.code === 'NOT_FOUND' || error.code === 'CHAT_MESSAGE_RESTORE_WINDOW_EXPIRED')
        return reply.status(error.code === 'NOT_FOUND' ? 404 : 409).send({ error: { message: error.message, code: error.code } })
      throw error
    }
  })

  // Attach run metadata to an existing message
  fastify.post(
    '/messages/:messageId/attachments',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Attach run metadata to a chat message',
        params: {
          type: 'object',
          required: ['messageId'],
          properties: {
            messageId: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          required: ['type', 'run_id'],
          properties: {
            type: { type: 'string', enum: ['run'] },
            run_id: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              attachment: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['run'] },
                  ref_id: { type: 'string' },
                  created_at: { type: 'string' },
                },
              },
            },
          },
          401: CHAT_API_ERROR_SCHEMA,
          403: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { messageId } = messageParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      const data = addAttachmentSchema.parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const chatBundle = buildChatSourceCommand({
        tenantId,
        principalId: userId,
        lane: 'execution',
        rawIntent: {
          intent: 'chat.message.attach_run',
          payload: {
            message_id: messageId,
            run_id: data.run_id,
          },
        },
        idempotencyKey: `chat-message-attach-run:${messageId}:${data.run_id}:${userId}`,
        traceId: actorContext.traceId,
        actorContext,
      })
      const result = await coreEngine.execute(chatBundle.command, chatBundle.requestContext)
      const failure = result.errors[0]
      // An idempotency replay returns JSON details instead of the original OperationError.
      const details = failure?.details as Partial<Pick<OperationError, 'statusCode' | 'code'>> | undefined
      const status = details?.statusCode
      if (failure && typeof details?.code === 'string' &&
          (status === 401 || status === 403 || status === 404 || status === 409)) {
        return reply.status(status).send({ error: { message: failure.message, code: details.code } })
      }
      const attachment = extractCoreOutput(result, 'chat.message.attach_run.result', 'attachment', 'CHAT_INTERNAL_ERROR')

      return reply.send({
        ok: true,
        attachment,
      })
    }
  )

  fastify.post(
    '/messages/:messageId/attachments/:attachmentId/retry',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Retry text preparation for a durable chat asset attachment',
        params: {
          type: 'object',
          required: ['messageId', 'attachmentId'],
          properties: {
            messageId: { type: 'string', format: 'uuid' },
            attachmentId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const { messageId, attachmentId } = messageAttachmentParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const attachment = await chatService.retryMessageAssetAttachmentPreparation({
          messageId,
          attachmentId,
          tenantId,
          userId,
        })
        return reply.send({ ok: true, attachment })
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: { message: error.message, code: error.code },
          })
        }
        if (error.code === 'PERMISSION_DENIED') {
          return reply.status(403).send({
            error: { message: error.message, code: error.code },
          })
        }
        if (error.code === 'UNSUPPORTED_MEDIA_TYPE') {
          return reply.status(415).send({
            error: { message: error.message, code: error.code },
          })
        }
        throw error
      }
    }
  )
}

/** Text, answer retries and feedback share message persistence, admission and dispatch. */
export async function postChatUserMessage(
  request: FastifyRequest,
  reply: FastifyReply,
  retry?: Awaited<ReturnType<typeof chatService.branchForAnswerRetry>> & { clickKey: string },
  feedback?: Extract<Awaited<ReturnType<ChatOwnerFeedbackService['prepareRequest']>>, { kind: 'send' }>
) {
  const threadId = feedback?.threadId ?? retry?.thread.id ?? threadParamsSchema.parse(request.params).threadId
  const tenantId = request.tenantId
  const userId = request.user?.id

  if (!tenantId || !userId) {
    return reply.status(401).send({
      error: 'Unauthorized',
    })
  }

  const parsedMessage = createPublicUserMessageSchema.safeParse(feedback
    ? { content: feedback.content, preserve_thread_settings: true }
    : retry ? { content: retry.content, model: retry.model, preserve_thread_settings: true } : request.body)
  if (!parsedMessage.success) {
    // Keep the canonical validation code/key, but retain the typed attachment limit so the
    // client can translate the refusal without parsing Zod's English diagnostic text.
    const fileCountIssue = parsedMessage.error.issues.find((issue) =>
      issue.code === 'too_big' && issue.origin === 'array' &&
      (issue.path[0] === 'upload_draft_ids' || issue.path[0] === 'asset_ids')
    )
    if (fileCountIssue?.code === 'too_big' && typeof fileCountIssue.maximum === 'number') {
      return reply.status(400).send({
        error: {
          code: 'CHAT_VALIDATION_FAILED',
          message: parsedMessage.error.message,
          field: String(fileCountIssue.path[0]),
          params: { maxFilesPerMessage: fileCountIssue.maximum },
        },
      })
    }
    throw parsedMessage.error
  }
  const data = parsedMessage.data
  const actorContext = getRequestActorContext(request, 'api')
  let messagePersisted = false
  let onboardingThread = false
  let acceptedChatSettings: ChatResolvedEvent | null = null
  let feedbackTurnId: string | null = null

  const ingressTimings: Record<string, number> = {
    'core.ingress.origin_unix_ms': Date.now(),
    'core.ingress.framework_elapsed_ms': reply.elapsedTime,
  }
  return withStepTimings(ingressTimings, async () => {
    try {
      const thread = retry?.thread ?? await timeStepAwait('core.ingress.thread_ms',
        () => chatService.getThreadById(threadId, tenantId, userId))
      if (!thread) {
        return reply.status(404).send({
          error: {
            message: 'Thread not found',
            code: 'NOT_FOUND',
          },
        })
      }
      onboardingThread = thread.category === ONBOARDING_THREAD_CATEGORY
      const onboarding = onboardingThread
        ? await resolveOnboardingChatContext(getDatabase(), { tenantId, userId }, threadId) : null
      const [, proactiveIngress] = await Promise.all([
        assertProactiveThreadWritable(getDatabase(), tenantId, threadId),
        readProactiveBinding(getDatabase(), tenantId, threadId, userId),
      ])
      if (proactiveIngress && !proactiveIngress.settings.system_prompt.trim() && proactiveIngress.settings.include_sara_persona !== true) throw new OperationError('Save a Proactive system prompt first.', 'PROACTIVE_NEEDS_SETUP', 409)
      if (proactiveIngress && proactiveIngress.agentLoopVersion !== getDefaultNewChatAgentLoopVersionId()) throw new OperationError('Proactive is paused until its loop version is reviewed.', 'PROACTIVE_LOOP_UPGRADE_REQUIRED', 409)
      const platformAdmin = isPlatformAdmin(request.user)
      const canMarkTest = (data.origin || data.test_actor || data.chat_tool_surface !== undefined)
        ? await canMarkTestProvenance(request) : false
      if ((data.origin || data.test_actor) &&
          (thread.owner_user_id !== userId || !canMarkTest)) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Testmarkierungen sind nur für berechtigte Nutzer in eigenen Chats erlaubt.' },
        })
      }
      if (data.chat_tool_surface !== undefined &&
          (data.origin !== 'acceptance' || !data.test_actor ||
           thread.owner_user_id !== userId || !canMarkTest)) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Die Werkzeug-Oberfläche ist nur in eigenen markierten Test-Chats wählbar.' },
        })
      }
      const messageKey = resolveChatMessageIdempotencyKey({
        tenantId,
        threadId,
        userId,
        headerValue: feedback?.clickKey ?? retry?.clickKey ?? request.headers['idempotency-key'],
        bodyValue: data.idempotency_key,
        fallbackTraceId: actorContext.traceId,
      })
      const idempotencyKey = feedback ? `owner-feedback:${messageKey}` : messageKey
      const keySource = feedback ? 'owner_feedback' : retry ? 'answer_retry' : request.headers['idempotency-key'] !== undefined
        ? 'header'
        : data.idempotency_key !== undefined ? 'body' : 'trace_fallback'
      const admit = () => timeStepAwait('core.ingress.admission_ms', () => chatAdmissionService.preflight({
        tenantId,
        userId,
        assignedAgentId: thread.assigned_agent_id,
        requestId: actorContext.traceId,
        allowUnavailableWorker: true,
      }))
      const nativeSettingsRequest = data.thinking === 'on' || data.thinking === 'off' || data.effort !== undefined ||
        ((!data.engine_preset || data.model !== undefined) && (!data.thinking || data.thinking === 'default'))
      const explicitSettings: ChatOverrides = {
        ...(data.model !== undefined ? { model: data.model } : {}),
        ...(data.thinking === 'on' || data.thinking === 'off' ? { thinking: data.thinking } : {}),
        ...(data.effort !== undefined ? { effort: data.effort } : {}),
      }
      // The catalog and the sender depend only on the already authorized thread
      // and the signed-in actor. Join all reads and keep admission error precedence.
      const [admitted, selected, sender] = await Promise.allSettled([
        admit(),
        nativeSettingsRequest ? timeStepAwait('core.ingress.settings_ms', async () =>
          resolveChatSettings({ tenantId, userId, selection: thread.ai_settings ?? null,
            overrides: explicitSettings, allowDirectModel: platformAdmin && Boolean(data.origin),
            workspaceProfile: companionWorkspaceProfile({ tenantId, userId, threadId }) })) : null,
        resolveChatUserSenderClass(request, tenantId, userId),
      ])
      if (admitted.status === 'rejected') throw admitted.reason
      if (selected.status === 'rejected') throw selected.reason
      const admission = admitted.value
      const nativeSelection = selected.value
      if (nativeSelection && explicitSettings.model !== undefined && explicitSettings.effort === undefined) {
        // Keep the effective effort paired with this model if the owner saves the choice.
        explicitSettings.effort = nativeSelection.chat_settings.effective_selection.effort
      }
      const presetSelection = !nativeSelection && data.engine_preset
        ? await timeStepAwait('core.ingress.preset_ms', () => readChatEnginePresetSelection(tenantId, data.engine_preset!))
        : null
      if (!nativeSelection && data.engine_preset && data.engine_preset !== 'auto' && !presetSelection) {
        throw new OperationError('The selected chat preset is unavailable.', 'CHAT_PRESET_UNAVAILABLE', 400)
      }
      // Native conversation fields win; old preset callers retain their snapshot path.
      const selectedModel = nativeSelection?.model ?? presetSelection?.model ?? data.model
      const directRunOriginModel = Boolean(
        platformAdmin && data.origin && data.model && RUN_ORIGIN_DIRECT_MODEL_ALLOWLIST.has(data.model)
      )
      if (!nativeSelection && !presetSelection && data.model && !directRunOriginModel) {
        const choices = await aiModelRuntimeResolver.listAvailableChatModels(
          tenantId,
          userId,
          admission?.agentId
        )
        if (!choices.some((choice) => choice.model === data.model)) {
          throw new OperationError(
            'The selected model is unavailable in this workspace.',
            'CHAT_MODEL_UNAVAILABLE',
            400
          )
        }
      }
      // Append before the human message: transcript loading is fenced at its timestamp.
      // With the per-user Today-context flag OFF, the existing prompt remains unchanged.
      let companionContext: CoreEngineRequestContext['companionContext']
      if (admission && data.role === 'user' && !onboarding) {
        const companion = new CompanionContextNotice()
        if (data.companion_page) {
          const { today_card, ...page } = data.companion_page
          const notice = await companion.append(tenantId, userId, page, threadId)
          companionContext = { pageId: notice.page_id, todayCard: today_card }
        }
        await new TodayChatContextNotice().append({ tenantId, userId }, threadId)
        await companion.appendPendingHandoffs(tenantId, userId, threadId)
      }
      if (sender.status === 'rejected') throw sender.reason
      const chatUserSenderClass = sender.value
      const chatBundle = buildChatSourceCommand({
        tenantId,
        principalId: userId,
        lane: 'execution',
        threadId,
        messageText: data.content,
        rawIntent: {
          intent: 'chat.message.create',
          payload: {
            thread_id: threadId,
            role: data.role,
            content: data.content,
            reasoning_content: data.reasoning_content,
            used_snippets: data.used_snippets,
            sources: data.sources,
            pasted_blocks: data.pasted_blocks,
            upload_draft_ids: data.upload_draft_ids,
            asset_ids: data.asset_ids,
          },
        },
        idempotencyKey,
        traceId: actorContext.traceId,
        actorContext,
      })
      type CommittedMessage = Parameters<NonNullable<CoreEngineRequestContext['onCommittedChatUserMessage']>>[0]
      let signalCommittedMessage!: (message: CommittedMessage) => void
      const committedMessage = new Promise<CommittedMessage>((resolve) => {
        signalCommittedMessage = resolve
      })
      let releaseSourceRegistration!: () => void
      const turnAdmitted = new Promise<void>((resolve) => {
        releaseSourceRegistration = resolve
      })
      let committedByThisRequest = false
      let messageReadyAt = Number.NaN
      const prepareRuntime = () => timeStepAwait('core.ingress.runtime_ms', () =>
        resolveChatAgentRuntime(tenantId, threadId, userId, admission!.agentId, thread))
      const turnInput = (runtime: Awaited<ReturnType<typeof prepareRuntime>>, messageId: string):
        Parameters<typeof chatTurnLifecycleService.createOrGet>[0] => ({
          tenantId, threadId, userMessageId: messageId, requestedByUserId: userId,
          agentId: runtime.assignedAgentId, agentLoopVersion: runtime.agentLoopVersion,
          agentSessionId: runtime.sessionId, testActor: data.test_actor, chatToolSurface: data.chat_tool_surface,
          runOrigin: data.origin ?? (data.test_actor ? 'acceptance' : undefined), model: selectedModel,
          thinking: nativeSelection ? 'default' : data.thinking, enginePreset: data.engine_preset,
          presetThinking: nativeSelection?.thinking ?? presetSelection?.thinking,
          ...(nativeSelection ? { chatSettings: { phase: 'resolved', resolved: nativeSelection.chat_settings.resolved } as ChatResolvedEvent } : {}),
        })
      // A regular user submission and its dispatch intent commit together.
      // Feedback can retract a message without creating a turn.
      const hotRuntime = isHotChat && admission && data.role === 'user' && !feedback ? await prepareRuntime() : null
      const execute = () => timeStepAwait('core.ingress.command_ms', () => coreEngine.execute(chatBundle.command, {
        ...chatBundle.requestContext,
        // Admission may start after the original message commits, while canonical retrieval
        // arrival and the CoreEngine journal finish. Both remain awaited before HTTP returns.
        preloadedChatThread: thread,
        chatUserSenderClass,
        companionContext,
        selectedAnswerId: data.selected_answer_id,
        chatAnswerRetrySource: retry?.source,
        chatOwnerFeedback: feedback?.ingress,
        chatRunOrigin: data.origin ?? (data.test_actor ? 'acceptance' : undefined),
        ...(thread.owner_user_id === userId && !data.origin && !data.preserve_thread_settings &&
            nativeSelection && Object.keys(explicitSettings).length > 0
          ? { chatAiSettings: explicitSettings } : {}),
        onCommittedChatUserMessage: (message) => {
          if (chatBundle.command.source === 'chat' && typeof message.id === 'string' && message.id.length > 0 &&
              message.role === 'user' && message.thread_id === threadId &&
              chatBundle.command.tenant_id === tenantId && thread.tenant_id === tenantId) {
            committedByThisRequest = true
            ingressTimings['core.ingress.message_commit_signal_unix_ms'] = Date.now()
            if (!Number.isFinite(messageReadyAt)) {
              messageReadyAt = performance.now()
              ingressTimings['core.ingress.message_commit_ready_source'] = 1 // post-COMMIT callback
            }
            signalCommittedMessage(message)
            return turnAdmitted
          }
        },
      }))
      let insertedTurn: Awaited<ReturnType<typeof chatTurnLifecycleService.createOrGet>> | undefined
      const execution = hotRuntime ? hotChatAcceptance.run({
        tenantId, threadId, userId,
        async accept(trx, messageId) {
          const accepted = await chatTurnLifecycleService.createOrGet(turnInput(hotRuntime, messageId), trx)
          const binding = await sql`UPDATE public.chat_turn SET demo_hot_request_key=${idempotencyKey}
            WHERE tenant_id=${tenantId}::uuid AND thread_id=${threadId}::uuid AND id=${accepted.id}::uuid
              AND user_message_id=${messageId}::uuid AND demo_hot_generation>0 AND demo_dispatch_id IS NOT NULL
              AND demo_hot_request_key IS NULL RETURNING id`.execute(trx)
          if (binding.rows.length !== 1) throw new Error('HOT_CHAT_REQUEST_BINDING_FAILED')
          insertedTurn = accepted
        },
      }, execute) : execute()
      // Observe execution immediately, including rejection. Replays return an existing result
      // without creating a message, so the ordinary CoreEngine result is also the fallback.
      const completedMessage = execution.then((result) => {
        ingressTimings['core.ingress.command_result_unix_ms'] = Date.now()
        if (!Number.isFinite(messageReadyAt)) {
          messageReadyAt = performance.now()
          ingressTimings['core.ingress.message_commit_ready_source'] = 2 // idempotent result fallback
        }
        const failure = result.errors[0]
        // The refusal of the write (a file, a right) is the answer, not the missing result.
        if (failure?.details instanceof OperationError) throw failure.details
        if (feedback) {
          if (failure?.code === 'IDEMPOTENCY_IN_PROGRESS') {
            throw new OperationError(failure.message, failure.code, 409)
          }
        }
        // "Not sent" is said only for a rolled-back write. A lost or replayed answer leaves it open.
        return extractCoreOutput<ChatMessageTable>(result, 'chat.message.create.result', 'message',
          wroteNothing(failure?.details) ? 'CORE_RESULT_MISSING' : 'CHAT_SEND_OUTCOME_UNKNOWN')
      })
      ingressTimings['core.ingress.message_wait_entered_unix_ms'] = Date.now()
      const message = await timeStepAwait('core.ingress.message_commit_ms',
        () => Promise.race([committedMessage, completedMessage]))
      const resumedAt = Date.now()
      ingressTimings['core.ingress.message_wait_resumed_unix_ms'] = resumedAt
      ingressTimings['core.ingress.message_commit_resume_ms'] = performance.now() - messageReadyAt
      markStepTiming('core.ingress.message_committed_offset_ms')
      messagePersisted = true
      console.info('[Chat message ingress]', JSON.stringify({
        tenant_id: tenantId,
        thread_id: threadId,
        message_id: message.id,
        host: request.headers.host ?? null,
        key_source: keySource,
        replay: !committedByThisRequest,
        content_chars: data.content?.length ?? 0,
      }))

      let savedFeedback: Awaited<ReturnType<ChatOwnerFeedbackService['readSentMessage']>>
      try {
        if (feedback) {
          savedFeedback = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: request.tenantRole },
            () => new ChatOwnerFeedbackService().readSentMessage({ tenantId, userId }, threadId, message.id))
          if (!savedFeedback) throw new OperationError('Feedback message not found', 'NOT_FOUND', 404)
        }
        if (admission && savedFeedback?.ai_context_enabled !== false) {
          const runtime = hotRuntime ?? await prepareRuntime()
          if (!runtime.sessionId) {
            throw new OperationError(
              'The message was saved, but no durable chat session could be created.',
              'CHAT_SESSION_CREATE_FAILED',
              503
            )
          }
          const turn = await timeStepAwait('core.ingress.turn_insert_ms', () => hotRuntime
            ? committedByThisRequest && insertedTurn?.user_message_id === message.id
              ? Promise.resolve(insertedTurn)
              : chatTurnLifecycleService.getByUserMessage(tenantId, threadId, message.id)
            : chatTurnLifecycleService.createOrGet(turnInput(runtime, message.id)))
          if (!turn || (hotRuntime && (turn.agent_session_id !== runtime.sessionId ||
              turn.requested_by_user_id !== userId))) throw new Error('HOT_CHAT_ACCEPTANCE_MISSING')
          setDatabaseScopeChatTurnId(turn.id)
          if (feedback) feedbackTurnId = turn.id
          if (nativeSelection) acceptedChatSettings = hotRuntime && committedByThisRequest
            ? { phase: 'resolved', resolved: nativeSelection.chat_settings.resolved }
            : await readChatTurnSettings(tenantId, threadId, message.id)
          markStepTiming('core.ingress.turn_committed_offset_ms')
          if (turn.status === 'failed' && turn.terminal_reason === 'worker_failed') {
            await chatTurnLifecycleService.retryDispatchFailure({
              tenantId,
              turnId: turn.id,
            })
          }
          try {
            const dispatched = await chatTurnLifecycleService.dispatchNext({
              tenantId,
              threadId,
              sessionId: runtime.sessionId,
              browserTimeZone: readBrowserTimeZoneHeader(request),
            })
            const requestDispatch =
              dispatched ??
              (await chatTurnLifecycleService.getRequestDispatchForTurn({
                tenantId,
                threadId,
                turnId: turn.id,
              }))
            if (requestDispatch) {
              demoRequestChatExecutor.start(requestDispatch, {
                trigger: 'message_post',
                traceId: actorContext.traceId,
                messagePersistedAt: message.created_at,
              })
            }
          } catch (err) {
            request.log.error({ err, tenantId, threadId, turnId: turn.id }, 'chat dispatch failed')
            throw new OperationError(
              'The message was saved, but the chat worker could not accept the turn. Retry with the same Idempotency-Key.',
              'CHAT_DISPATCH_FAILED',
              503
            )
          }
        }

      } finally {
        // The accepted durable turn owns feedback and worker recovery. Its Utility sentence must
        // not delay acknowledgement; retain the canonical journal's error result on every path.
        releaseSourceRegistration()
        await execution
      }
      const completed = await completedMessage
      // Numbers only. The parts of this request were measured but never written anywhere.
      console.info('[Chat ingress timings]', JSON.stringify({ message_id: message.id, ...ingressTimings }))
      if (savedFeedback) {
        const metadata = ChatOwnerFeedbackMessageParamsSchema.safeParse(savedFeedback.message_params?.owner_feedback)
        if (savedFeedback.message_key !== CHAT_OWNER_FEEDBACK_MESSAGE_KEY || !metadata.success) {
          throw new OperationError('CoreEngine did not return the feedback message.', 'CORE_RESULT_MISSING', 500)
        }
        const withdrawn = savedFeedback.ai_context_enabled === false
        const retraction = readFeedbackRetraction(savedFeedback.message_params)
        return reply.status(withdrawn ? 200 : 201).send({
          thread_id: threadId,
          message_id: withdrawn ? null : savedFeedback.id,
          chat_turn_id: feedbackTurnId,
          owner_feedback: chatOwnerFeedbackState(withdrawn ? 'none' : metadata.data.verdict,
            withdrawn ? savedFeedback.ai_context_toggled_at ?? savedFeedback.created_at : savedFeedback.created_at),
          ...(retraction ? { retraction } : {}),
        } satisfies ChatOwnerFeedbackResponse)
      }
      return reply.status(201).send(retry?.thread ?? { ...completed, ...(acceptedChatSettings ? { chat_settings: acceptedChatSettings } : {}) })
    } catch (error: any) {
      const failureStatusCode =
        error instanceof OperationError
          ? error.statusCode
          : error instanceof z.ZodError
            ? 400
            : typeof error?.statusCode === 'number'
              ? error.statusCode
              : 500
      const provisionalThreadCleanup = await cleanupFailedProvisionalThread({
        provisionalThread: data.provisional_thread && !onboardingThread,
        messagePersisted,
        retryableFailure: isRetryableChatStatusCode(failureStatusCode),
        tenantId,
        userId,
        threadId,
        deleteEmptyOwnedThread: (scope) => chatService.deleteEmptyOwnedThread(scope),
      })
      const cleanupParams = provisionalThreadCleanup
        ? { [CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM]: provisionalThreadCleanup }
        : undefined

      if (error.code === 'NOT_FOUND') {
        return reply.status(404).send({
          error: {
            message: error.message,
            code: error.code,
            ...(cleanupParams ? { params: cleanupParams } : {}),
          },
        })
      }
      if (error instanceof OperationError) {
        const supportedStatus = [400, 401, 403, 404, 409, 503].includes(error.statusCode)
        if (!supportedStatus) throw error
        const runtimeParams = safeChatRuntimeFailureParams(error.code, error.params)
        const params = {
          // Which picked file was refused; the client knows its name.
          ...(error.code.startsWith('CHAT_ASSET_REFERENCE_') ? error.params : {}),
          ...(runtimeParams ?? {}),
          ...(cleanupParams ?? {}),
        }
        return reply.status(error.statusCode as 400 | 401 | 403 | 404 | 409 | 503).send({
          error: {
            message: error.message,
            code: error.code,
            ...(Object.keys(params).length > 0 ? { params } : {}),
          },
        })
      }
      // Both codes speak of a message that may not be stored. A saved one must not say that.
      if (cleanupParams || (messagePersisted && ['CORE_RESULT_MISSING', 'CHAT_SEND_OUTCOME_UNKNOWN'].includes(error.code))) {
        return reply.status(500).send(
          unexpectedChatApiError(error, {
            params: cleanupParams,
            traceId: actorContext.traceId,
          })
        )
      }
      throw error
    }
  })
}
