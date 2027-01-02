import { OWNER_FEEDBACK_NO_REPLY } from '../../services/chat/ChatOwnerFeedbackSource'
import { beginLogolyticsSpan, captureLogolytics, isLogolyticsChatSummaryEnabled, recordLogolyticsChatBrowser } from '../../observability/logolytics'
import * as agentSessionRepository from '../../db/repositories/agentSession'
/**
 * Chat Stream Routes
 *
 * Handles streaming chat completions using Server-Sent Events (SSE)
 */

import { chatProgressEvents } from '../../services/chat/chatProgressEvents'

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { createAIService, ChatMessage, type AIProvider } from '../../services/AIService'
import { getDatabase } from '../../config/database'
import { setDatabaseScopeChatTurnId, withDatabaseConnectionScope } from '../../config/database-connection-scope'
import { sql } from 'kysely'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth'
import { telemetryService } from '../../services/logging/TelemetryService'
import { getRequestActorContext } from '../../middleware/request-context'
import { chatService } from '../../services/ChatService'
import { guestAccessService } from '../../services/GuestAccessService'
import { deliverToStream, gateGuestStream, streamDelivered } from './guestStreamGate'
import {
  chatToolProgressKey,
  chatToolSourceFromParams,
  chatToolSourceFromResult,
  chatToolSourceParams,
  describeChatToolActivity,
  normalizeChatToolName,
  workspaceReadActivityParams,
} from '../../services/ChatRuntimeToolDisplay'
import { listenForChatMessageWake } from '../../services/chat/ChatMessageWakeListener'
import {
  listenForChatPhases,
  subscribeChatPhaseRealtimeEvents,
  type ChatPhaseRealtimeEvent,
} from '../../services/chat/ChatPhaseRealtimeService'
import { resolveChatMessageIdempotencyKey } from '../../services/chat/ChatAdmissionService'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { readChatQueueBacklog, turnsAheadOf } from '../../services/chat/ChatQueueBacklog'
import { hasFreshAiEmployeeWorkerOwner } from '../../services/chat/ChatWorkerHealthRegistry'
import { isDemoRequestChatExecutionEnabled } from '../../config/demoRequestChatExecution'
import { isDemoHot } from '../../config/demoHot'
import { demoRequestChatExecutor } from '../../services/chat/DemoRequestChatExecutor'
import {
  ChatCanonicalRuntimeProjectionService,
  type ChatCanonicalRuntimeSnapshot,
} from '../../services/chat/ChatCanonicalRuntimeProjection'
import { evidenceResearchRunService } from '../../services/EvidenceResearchRunService'
import { persistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import {
  aiModelRuntimeResolver,
  type ResolvedAIModelRuntime,
  type ResolvedAIProvider,
} from '../../services/AIModelRuntimeResolver'
import {
  runtimeProfileResolver,
  runtimeProfileService,
  type ResolvedRuntimeProfile,
} from '../../ai-runtime/profiles'
import {
  readChatThreadThinking,
  readChatTurnSettings,
} from '../../ai-runtime/profiles/chatThreadThinking'
import { companionWorkspaceProfile } from '../../ai-runtime/profiles/companionProfile'
import { CHAT_SETTINGS_JSON_SCHEMA } from '../../ai-runtime/profiles/chatSettings'
import { getCapabilityByModel } from '../../ai-runtime/capabilities/modelRegistry'
import {
  chatThinkingChoices,
  configuredThinkingBudget,
  currentThinkingState,
  chatThinkingOptions,
} from '../../ai-runtime/capabilities/thinkingLevel'
import {
  listChatProcedureSkills,
  readChatEnginePresetSelection,
  resolveChatSettings,
  resolveChatEnginePresetOverride,
  type ChatEnginePresetKey,
} from './chatEnginePresets'
import { CHAT_PRESET_KEYS, listPreviewChatModels, listSelectableChatModels } from './chatSelectableModels'
import { listTenantCatalogModels } from '../../services/ApiKeyService'
import { findAIBudgetExceededError } from '../../ai-runtime/usage/budget'
import type { ApiErrorParam, ChatRuntimePresentationScope, ErrorCode } from '@sara/contracts'
import {
  CHAT_API_ERROR_SCHEMA,
  CHAT_STEP_FAILED_CODE,
  CHAT_STEP_TIMED_OUT_CODE,
  chatStepFailureContract,
  registerChatErrorContract,
  writeChatSseEvent,
  writeChatSseFailure,
} from './threadSchemas'
import {
  backgroundHandoffSemanticFields,
  persistChatSemanticNotice,
  runStoppedSemanticFields,
  runtimeStatusSemanticFields,
} from '../../services/chat/chatSemanticMessages'

function toAIServiceProvider(provider: ResolvedAIProvider): AIProvider {
  return provider === 'anthropic' ? 'anthropic' : 'openai'
}

// ============================================================================
// Schemas
// ============================================================================

const streamRequestSchema = z.object({
  thread_id: z.string().uuid(),
  message_id: z.string().uuid().optional().nullable(),
  message_request_key: z.string().trim().min(8).max(200).optional(),
  messages: z.array(
    z.object({
      role: z.enum(['user', 'assistant']),
      content: z.string(),
    })
  ),
  context_type: z
    .enum(['none', 'inbox', 'task', 'contact', 'project', 'company'])
    .nullable()
    .optional(),
  context_id: z.string().uuid().nullable().optional(),
  context_data: z.any().optional(),
  selected_tool_hints: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        category: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
        tool_keys: z.array(z.string()).optional(),
      })
    )
    .optional(),
  mode: z
    .enum(['standard', 'general', 'brainstorm', 'research', 'structure', 'fact_check'])
    .optional(),
  model: z.string().optional(),
  // Request-scoped chat engine preset (see resolveChatEnginePresetOverride).
  // Changes which model/effort answers THIS request only -- never persisted,
  // never affects the workspace default or other users.
  engine_preset: z.enum(['auto', 'fast', 'deep']).optional(),
  persisted_messages: z.literal('all-v1').optional(),
})

function readHeaderString(request: FastifyRequest, headerName: string): string | null {
  const raw = request.headers[headerName]
  if (!raw) {
    return null
  }
  const value = Array.isArray(raw) ? raw[0] : raw
  const trimmed = value?.trim()
  return trimmed || null
}

async function resolveChatRuntime(
  userId: string | undefined,
  tenantId?: string | null,
  enginePreset?: ChatEnginePresetKey
): Promise<{
  runtime: ResolvedAIModelRuntime
  resolvedProfile: ResolvedRuntimeProfile | null
} | null> {
  if (!userId) {
    return null
  }

  if (enginePreset) {
    const preset = await resolveChatEnginePresetOverride(userId, tenantId, enginePreset)
    if (preset) {
      return { runtime: preset.runtime, resolvedProfile: preset.resolvedProfile }
    }
  }

  const { execution } = await persistentAIWorkloadResolver.resolve({
    workload: 'chat.primary',
    userId,
    tenantId,
    legacyRuntimeKey: 'global.default',
  })
  return execution ? { runtime: execution, resolvedProfile: null } : null
}


/**
 * Send SSE event
 */
function sendSSEEvent(
  reply: FastifyReply,
  event: string,
  data: any,
  presentationScope?: ChatRuntimePresentationScope
) {
  if (presentationScope) {
    data = { ...data, presentation_scope: presentationScope }
  }
  if (event === 'working_state') {
    const toolName = normalizeChatToolName(data?.tool_name)
    if (!toolName) return
    data = {
      ...data,
      tool_name: toolName,
      progress_key: chatToolProgressKey(toolName, data.progress_key),
    }
  }
  deliverToStream(reply, () => writeChatSseEvent(reply, event, data))
}

/**
 * Send SSE done event
 */
function finishSSE(reply: FastifyReply, outcome?: 'no_reply' | 'cancelled') {
  sendSSEEvent(reply, 'done', outcome ? { outcome } : {}, 'primary')
  deliverToStream(reply, () => reply.raw.end())
}

const AI_EMPLOYEE_WORKER_UNAVAILABLE_MESSAGE =
  'SARA cannot start this reply because the AI employee worker is not currently active. An admin needs to enable the ai_employee worker lane and restart the worker.'

/**
 * Test-only override for the chat foreground budget (`waitForCanonicalAgentChatReply`'s
 * `params.timeoutMs`, default 180_000 — see `chatForegroundBudget.test.ts`).
 *
 * Nobody passes `timeoutMs` in the ordinary request path; this is the seam a test uses to force a
 * background handoff on demand instead of waiting up to three minutes for one to occur naturally
 * (docs/agent0826/handoff-nightly-test — the acceptance test for the background-handoff /
 * re-attach path, added 2026-08-19).
 *
 * Inert by default: requires `SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED=1` on the server process
 * (never set in production or on the deployed dev-preview process by default) AND the request
 * header below. It can only ever *shorten* the budget, never extend it past the real default, so
 * it cannot be used to make a turn wait longer than an ordinary request would.
 */
export const CHAT_TEST_TIMEOUT_OVERRIDE_HEADER = 'x-sara-chat-test-timeout-ms'
export const CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS = 180_000

export function readChatTestForegroundTimeoutOverrideMs(
  request: FastifyRequest
): number | undefined {
  if (process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED !== '1') {
    return undefined
  }
  const raw = readHeaderString(request, CHAT_TEST_TIMEOUT_OVERRIDE_HEADER)
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined
  }
  return Math.min(parsed, CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS)
}

/** Read only the journal/turn belonging to this exact user submit; never infer the latest turn. */
async function waitForChatMessageRequestTurn(params: {
  db: ReturnType<typeof getDatabase>
  tenantId: string
  threadId: string
  userId: string
  messageRequestKey: string
  deadline: number
  signal: AbortSignal
  /**
   * For Stop, which may name a submit that never arrived or that gets no turn: instead of waiting for the
   * turn to appear, answer what is known. `false` nothing is under this key, `true` the message is stored
   * without a turn, `null` its acceptance did not end in a known way.
   */
  withoutTurn?: (stored: boolean | null) => void
}): Promise<Awaited<ReturnType<typeof chatTurnLifecycleService.getByUserMessage>>> {
  const idempotencyKey = resolveChatMessageIdempotencyKey({
    tenantId: params.tenantId, threadId: params.threadId, userId: params.userId,
    bodyValue: params.messageRequestKey, fallbackTraceId: params.messageRequestKey,
  })
  const acceptedTurn = async (messageId: string) => {
    const turn = await chatTurnLifecycleService.getByUserMessage(params.tenantId, params.threadId, messageId)
    if (params.signal.aborted || !turn) return null
    if (turn.tenant_id !== params.tenantId || turn.thread_id !== params.threadId ||
        turn.user_message_id !== messageId || turn.requested_by_user_id !== params.userId) {
      throw new Error('The accepted chat turn did not match the requested message.')
    }
    if (!await chatService.getThreadById(params.threadId, params.tenantId, params.userId)) {
      throw new Error('Thread access revoked')
    }
    return params.signal.aborted ? null : turn
  }
  while (!params.signal.aborted) {
    if (!await chatService.getThreadById(params.threadId, params.tenantId, params.userId)) {
      throw new Error('Thread access revoked')
    }
    if (params.signal.aborted) return null
    if (isDemoHot) {
      // Hot writes this submit key with the message and its turn in one transaction. A visible row
      // is the durable acceptance, so the status does not wait for the command journal behind it.
      const bound = (await sql<{ user_message_id: string }>`SELECT user_message_id FROM public.chat_turn
        WHERE tenant_id = ${params.tenantId}::uuid AND demo_hot_request_key = ${idempotencyKey}
          AND thread_id = ${params.threadId}::uuid AND requested_by_user_id = ${params.userId}::uuid`
        .execute(params.db)).rows[0]
      if (params.signal.aborted) return null
      const turn = bound && await acceptedTurn(bound.user_message_id)
      if (turn) return turn
      if (params.signal.aborted) return null
    }
    const action = await params.db.selectFrom('action_log')
      .select(['tenant_id', 'source', 'actor_type', 'actor_id', 'idempotency_key', 'status', 'result_json'])
      .where('tenant_id', '=', params.tenantId).where('source', '=', 'chat')
      .where('actor_type', '=', 'user').where('actor_id', '=', params.userId)
      .where('idempotency_key', '=', idempotencyKey).executeTakeFirst()
    if (params.signal.aborted) return null
    if (action) {
      if (action.tenant_id !== params.tenantId || action.source !== 'chat' ||
          action.actor_type !== 'user' || action.actor_id !== params.userId ||
          action.idempotency_key !== idempotencyKey) {
        throw new Error('The requested message correlation did not match.')
      }
      if (action.status === 'error') {
        if (!params.withoutTurn) throw new Error('The requested message could not be accepted.')
        params.withoutTurn(null)
        return null
      }
      if (action.status === 'success') {
        const data = action.result_json?.data
        const created = Array.isArray(data) ? data.find((item: any) =>
          item && typeof item === 'object' && item.type === 'chat.message.create.result') : null
        const message = created?.message
        if (!message || message.role !== 'user' || message.thread_id !== params.threadId ||
            typeof message.id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(message.id)) {
          throw new Error('The accepted command did not create the requested user message.')
        }
        const turn = await acceptedTurn(message.id)
        if (turn) return turn
        if (params.signal.aborted) return null
        // The command succeeds only after the turn of its message is admitted, so none is coming.
        if (params.withoutTurn) {
          params.withoutTurn(true)
          return null
        }
      }
    } else if (params.withoutTurn) {
      params.withoutTurn(false)
      return null
    }
    if (Date.now() >= params.deadline) break
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        params.signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, Math.min(isDemoHot ? 250 : 1000, Math.max(0, params.deadline - Date.now())))
      params.signal.addEventListener('abort', finish, { once: true })
      if (params.signal.aborted) finish()
    })
  }
  if (params.signal.aborted) return null
  if (params.withoutTurn) {
    params.withoutTurn(null)
    return null
  }
  throw new Error('The requested message was not accepted before the foreground wait ended.')
}
export { waitForChatMessageRequestTurn }

interface ChatReplyDeltaEvent {
  tenant_id: string
  thread_id: string
  user_message_id: string
  chat_turn_id: string
  session_id: string
  run_id: string
  stream_id: string
  offset: number
  content: string
}

async function relayChatReplyStreamEvents(params: {
  db: ReturnType<typeof getDatabase>
  tenantId: string; threadId: string; userMessageId: string
  turnId: string; sessionId: string; runId: string
  delivered: Set<string>; signal?: AbortSignal
  /**
   * Newest progress timestamp this connection read in an earlier round. The query starts there
   * instead of reading every part of the run again; null on a fresh attach, which replays from
   * zero by design. Inclusive, because a flush can share the boundary millisecond and `delivered`
   * already drops every row this connection has seen.
   */
  since: Date | null
  onDelta: (event: ChatReplyDeltaEvent) => void
  onReasoningDelta?: (event: ChatReplyDeltaEvent) => void
  onInterrupted?: (event: Omit<ChatReplyDeltaEvent, 'content'> & { stream_partial: boolean }) => void
  onReplaced?: (event: Omit<ChatReplyDeltaEvent, 'content'>) => void
}): Promise<Date | null> {
  let query = chatProgressEvents(params.db, params.tenantId)
    .select(['id', 'event_payload', 'created_at'])
    .where('tenant_id', '=', params.tenantId).where('session_id', '=', params.sessionId)
    .where('event_type', '=', 'chat.progress')
    .where(sql<boolean>`event_payload ->> 'kind' IN ('reply_delta', 'reasoning_delta', 'reply_stream_interrupted', 'reply_stream_replaced')`)
    .where(sql<boolean>`event_payload ->> 'thread_id' = ${params.threadId}`)
    .where(sql<boolean>`event_payload ->> 'user_message_id' = ${params.userMessageId}`)
    .where(sql<boolean>`event_payload ->> 'chat_turn_id' = ${params.turnId}`)
    .where(sql<boolean>`event_payload ->> 'run_id' = ${params.runId}`)
    // The run ended because its source check refused. Its stored thinking can quote that source.
    .where(sql<boolean>`(event_payload ->> 'kind' <> 'reasoning_delta' OR NOT EXISTS (
      SELECT 1 FROM agent_session_run AS refused WHERE refused.id = ${params.runId}::uuid
        AND refused.tenant_id = ${params.tenantId}::uuid
        AND refused.error_json #>> '{cause,evidence_refused}' = 'true'))`)
  if (params.since) query = query.where('created_at', '>=', params.since)
  const events = await query.orderBy('created_at', 'asc').orderBy('id', 'asc').execute()
  const newestAt = events.reduce<Date | null>((latest, row) =>
    !latest || row.created_at.getTime() > latest.getTime() ? row.created_at : latest, null)
  // These processed UI output rows remain replayable from zero on a new connection. They never
  // become pending model input. Offset ordering also handles several writes in one millisecond.
  events.sort((a, b) => {
    const left = a.event_payload as any, right = b.event_payload as any
    return left?.stream_id === right?.stream_id
      ? Number(left?.offset) - Number(right?.offset) ||
        Number(left?.kind === 'reply_stream_interrupted') - Number(right?.kind === 'reply_stream_interrupted')
      : a.created_at.getTime() - b.created_at.getTime()
  })
  for (const row of events) {
    if (params.signal?.aborted) return newestAt
    if (params.delivered.has(row.id)) continue
    const payload = row.event_payload as Partial<ChatReplyDeltaEvent> & { kind?: string; stream_partial?: boolean }
    if (!payload || payload.tenant_id !== params.tenantId || payload.thread_id !== params.threadId ||
        payload.user_message_id !== params.userMessageId || payload.chat_turn_id !== params.turnId ||
        payload.session_id !== params.sessionId || payload.run_id !== params.runId ||
        typeof payload.stream_id !== 'string' || !payload.stream_id ||
        !Number.isSafeInteger(payload.offset) || Number(payload.offset) < 0 ||
        (payload.kind !== 'reply_delta' && payload.kind !== 'reasoning_delta' &&
          payload.kind !== 'reply_stream_interrupted' && payload.kind !== 'reply_stream_replaced')) continue
    if ((payload.kind === 'reply_delta' || payload.kind === 'reasoning_delta') && typeof payload.content !== 'string') continue
    // The round authorized this thread once for the whole batch: listTurnMessages throws for a
    // revoked thread on the modern path, the fresh thread read covers the legacy path. A refresh
    // per part turned one flush of N parts into N thread reads (54 reads for 40 parts).
    if (params.signal?.aborted) return newestAt
    const scope = { tenant_id: params.tenantId, thread_id: params.threadId,
      user_message_id: params.userMessageId, chat_turn_id: params.turnId, session_id: params.sessionId,
      run_id: params.runId, stream_id: payload.stream_id, offset: Number(payload.offset) }
    if (payload.kind === 'reply_delta') params.onDelta({ ...scope, content: payload.content! })
    else if (payload.kind === 'reasoning_delta') params.onReasoningDelta?.({ ...scope, content: payload.content! })
    else if (payload.kind === 'reply_stream_replaced') params.onReplaced?.(scope)
    else params.onInterrupted?.({ ...scope, stream_partial: payload.stream_partial === true })
    params.delivered.add(row.id)
  }
  return newestAt
}

/**
 * The producer commits its last reply_delta in the same flush as the persisted answer. A plain
 * terminal answer makes the delta relay above skip (it is authoritative on a fresh attach), so a
 * connection that already streamed a strict prefix would lose the rest of the buffer. Return that
 * missing suffix as one reply_delta at the next Unicode offset; a fresh attach streamed nothing and
 * keeps bypassing obsolete deltas. Anything but a strict prefix stays untouched: the persisted row
 * remains authoritative.
 */
function pendingReplyDelta(
  streamed: string,
  persisted: string,
  scope: ChatReplyDeltaEvent
): ChatReplyDeltaEvent | null {
  if (!streamed) return null
  const sent = Array.from(streamed)
  const full = Array.from(persisted)
  if (full.length <= sent.length || full.slice(0, sent.length).join('') !== streamed) return null
  const content = full.slice(sent.length).join('')
  return content ? { ...scope, offset: sent.length, content } : null
}

let activeCanonicalSseStreams = 0

async function waitForCanonicalAgentChatReply(params: {
  db: ReturnType<typeof getDatabase>
  tenantId: string
  threadId: string
  afterMessageId: string | null
  userId: string
  allPersistedMessages?: boolean
  onReplyDelta?: (event: ChatReplyDeltaEvent) => void
  onReasoningDelta?: (event: ChatReplyDeltaEvent) => void
  onReplyInterrupted?: (event: Omit<ChatReplyDeltaEvent, 'content'> & { stream_partial: boolean }) => void
  onReplyReplaced?: (event: Omit<ChatReplyDeltaEvent, 'content'>) => void
  signal?: AbortSignal
  onPersistedMessage?: (message: Awaited<ReturnType<typeof chatService.listMessages>>[number], terminal: boolean) => void
  turnId?: string | null
  sessionId?: string | null
  runId?: string | null
  enforceRunAttribution?: boolean
  runStartedAt?: Date | null
  onWorkingState?: (event: {
    thread_id: string
    session_id: string
    run_id: string
    tool_name: string
    presentation_scope: ChatRuntimePresentationScope
    label: string
    phase: 'started' | 'completed' | 'errored'
    status: 'running' | 'complete' | 'error'
    step_index: number
    detail?: string | null
    params?: Record<string, ApiErrorParam>
    error?: string | null
    /**
     * Named on every errored event. Without it `buildChatRuntimeEvent` falls back to
     * `CHAT_STREAM_INTERRUPTED`, which would report a failed step as a reply that was cut off.
     */
    error_code?: ErrorCode | null
    retryable?: boolean
    progress_key?: string | null
    canonical_runtime?: ChatCanonicalRuntimeSnapshot | null
    created_at: string
  }) => void
  onHeartbeat?: (event: {
    thread_id: string
    session_id: string
    run_id: string
    created_at: string
  }) => void
  timeoutMs?: number
}): Promise<
  | {
      kind: 'reply'
      /** What the loop called the reply step, or null if this request never saw it. */
      replyStepIndex: number | null
      projectedMessage?: Awaited<ReturnType<typeof chatService.listMessages>>[number]
      reply: {
        id: string
        thread_id: string
        role: 'assistant'
        content: string
        reasoning_content: string | null
        used_snippets: unknown[] | null
        sources: unknown[] | null
        agent_session_id: string | null
        agent_session_run_id: string | null
        created_at: Date
      }
    }
  | {
      kind: 'terminal_failure'
      status: 'failed' | 'escalated' | 'blocked'
      detail: string
      sessionId: string
      runId: string | null
    }
  | {
      kind: 'cancelled'
      detail: string
      sessionId: string
      runId: string | null
    }
  | { kind: 'no_reply' }
  | null
> {
  // Keep the foreground request bounded. The durable turn continues through
  // the worker after this window and the client receives an explicit
  // background handoff instead of holding an apparently hung request open.
  const timeoutMs = params.timeoutMs ?? 180_000
  const deadline = Date.now() + timeoutMs
  const checkpoint = params.afterMessageId
    ? await params.db
        .selectFrom('chat_messages')
        .select(['created_at'])
        .where('thread_id', '=', params.threadId)
        .where('id', '=', params.afterMessageId)
        .executeTakeFirst()
    : null
  const afterAt = checkpoint?.created_at ?? new Date()
  // Turn-bound context work may start before its run row. Keep those exact source stages;
  // the query below still fences run-owned rows by run and early rows by turn + message.
  const progressSince = params.turnId ? afterAt
    : params.runStartedAt && params.runStartedAt.getTime() > afterAt.getTime()
      ? params.runStartedAt : afterAt
  let lastProgressCreatedAt: Date | null = null
  let lastProgressId: string | null = null
  /** The index the canonical loop gave the reply step, when this request saw it forwarded. */
  let observedReplyStepIndex: number | null = null
  let lastHeartbeatAt = Date.now()
  let observedRunId = params.runId ?? ''
  let preparationRetryOriginRunId: string | null = null
  let preparationRetryNoticeForwarded = false
  const preparationRetryNoticeKey = params.turnId ? `chat:preparation-retry:${params.turnId}` : null
  const followPreparationRetry = async (candidateRunId: string | null | undefined) => {
    const originRunId = params.runId ?? observedRunId
    if (!originRunId || !candidateRunId || originRunId === candidateRunId ||
        !params.turnId || !params.sessionId || !params.afterMessageId) return
    // An exact durable retry receipt, never the session's newest run, authorizes this
    // one attribution change. Fresh listMessages/thread authorization still gates content.
    const retry = await agentSessionRepository.streamReadPreparationRetry(agentSessionRepository.agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId, turnId: params.turnId, afterMessageId: params.afterMessageId, threadId: params.threadId }, originRunId, candidateRunId)
    if (!retry) return
    preparationRetryOriginRunId = originRunId
    params.runId = candidateRunId
    params.runStartedAt = retry.started_at
    observedRunId = candidateRunId
    observedReplyStepIndex = null
  }
  let lastCanonicalFingerprint = ''
  let eventsEmitted = 0
  let wakeReason = 'initial'

  const emitHeartbeat = () => {
    if (!params.sessionId || !params.onHeartbeat) {
      return
    }

    const now = Date.now()
    if (now - lastHeartbeatAt < 10_000) {
      return
    }

    lastHeartbeatAt = now
    eventsEmitted += 1
    params.onHeartbeat({
      thread_id: params.threadId,
      session_id: params.sessionId,
      run_id: observedRunId,
      created_at: new Date(now).toISOString(),
    })
  }

  const emitProgressEvents = async () => {
    if (!params.sessionId || !params.onWorkingState) {
      return
    }

    let expectedRunId = params.runId ?? observedRunId
    if (!expectedRunId && params.turnId) {
      const activeTurn = await params.db
        .selectFrom('chat_turn')
        .select('active_run_id')
        .where('id', '=', params.turnId)
        .executeTakeFirst()
      expectedRunId = activeTurn?.active_run_id ?? ''
    }
    // Before the run is claimed, this exact turn's own preparation stages are readable.
    if (!expectedRunId && !(params.turnId && params.afterMessageId)) return
    if (expectedRunId) observedRunId = expectedRunId

    // Before the claim the only rows of this turn are its stage rows, all in the progress table: read
    // that one table by tenant, session and time (index) instead of the three-store union (~11k buffers).
    let query = (expectedRunId ? chatProgressEvents(params.db, params.tenantId)
      : params.db.selectFrom('agent_session_progress_event').where('tenant_id', '=', params.tenantId) as unknown as
        ReturnType<typeof chatProgressEvents>)
      .select(['id', 'dedupe_key', 'event_payload', 'created_at'])
      .where('session_id', '=', params.sessionId)
      .where('event_type', '=', 'chat.progress')
      .where('processed_at', 'is', null)
      .where('created_at', '>=', progressSince)
      .where(eb => eb.or([
        ...(expectedRunId ? [sql<boolean>`event_payload ->> 'run_id' = ${expectedRunId}`] : []),
        ...(preparationRetryOriginRunId && preparationRetryNoticeKey && !preparationRetryNoticeForwarded ? [eb.and([
          eb('dedupe_key', '=', preparationRetryNoticeKey),
          sql<boolean>`event_payload ->> 'run_id' = ${preparationRetryOriginRunId}`,
          sql<boolean>`event_payload ->> 'tool_name' = 'chat_preparation_retry'`,
          sql<boolean>`event_payload ->> 'chat_turn_id' = ${params.turnId}`,
          sql<boolean>`event_payload ->> 'source_message_id' = ${params.afterMessageId}`,
        ])] : []),
        ...(params.turnId && params.afterMessageId ? [eb.and([
          sql<boolean>`event_payload ->> 'run_id' = ''`,
          sql<boolean>`event_payload ->> 'chat_turn_id' = ${params.turnId}`,
          sql<boolean>`event_payload ->> 'user_message_id' = ${params.afterMessageId}`,
        ])] : []),
      ]))

    if (lastProgressCreatedAt && lastProgressId) {
      query = query.where((eb) =>
        eb.or([
          eb('created_at', '>', lastProgressCreatedAt),
          eb.and([eb('created_at', '=', lastProgressCreatedAt), eb('id', '>', lastProgressId)]),
          // This one receipt may have committed after a later timestamp was observed.
          // Keep it reachable across the exact retry handback without rewinding the cursor.
          ...(preparationRetryOriginRunId && preparationRetryNoticeKey && !preparationRetryNoticeForwarded
            ? [eb('dedupe_key', '=', preparationRetryNoticeKey)] : []),
        ])
      )
    }

    const progressEvents = await query.orderBy('created_at', 'asc').orderBy('id', 'asc').execute()

    for (const event of progressEvents) {
      if (!lastProgressCreatedAt || event.created_at.getTime() > lastProgressCreatedAt.getTime() ||
          (event.created_at.getTime() === lastProgressCreatedAt.getTime() && (!lastProgressId || event.id > lastProgressId))) {
        lastProgressCreatedAt = event.created_at
        lastProgressId = event.id
      }

      const payload = (event.event_payload ?? {}) as Record<string, unknown>
      const threadId = typeof payload.thread_id === 'string' ? payload.thread_id : params.threadId
      const sessionId =
        typeof payload.session_id === 'string' ? payload.session_id : params.sessionId
      // Context stages can begin before a run exists. Only the exact current source turn may
      // bind that server-produced stage to its subsequently admitted run; never another turn.
      const runId = payload.run_id === '' && params.turnId &&
        payload.chat_turn_id === params.turnId && payload.user_message_id === params.afterMessageId
        ? expectedRunId : typeof payload.run_id === 'string' ? payload.run_id : ''
      const isPreparationRetryNotice = event.dedupe_key === preparationRetryNoticeKey &&
        payload.tool_name === 'chat_preparation_retry' && payload.chat_turn_id === params.turnId &&
        payload.source_message_id === params.afterMessageId
      if (runId !== expectedRunId && !(isPreparationRetryNotice && runId === preparationRetryOriginRunId &&
          !preparationRetryNoticeForwarded)) continue
      const toolName = normalizeChatToolName(payload.tool_name)
      if (!toolName) continue
      const label =
        typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : toolName
      const phase =
        payload.phase === 'completed' || payload.phase === 'errored' ? payload.phase : 'started'
      const status =
        payload.status === 'complete' || payload.status === 'error' ? payload.status : 'running'
      const stepIndex = Number(payload.step_index ?? 0)
      /*
       * The loop numbers its own steps; this request later synthesises a `completed` for the reply
       * step and used to hard-code index 0 for it. Two indices for one step made the timeline
       * render it twice, and after collapsing, render the unfinished half. Remember what the loop
       * called it so the synthetic event can agree (#492 follow-up).
       */
      if (toolName === 'chat_message_create' && Number.isFinite(stepIndex)) {
        observedReplyStepIndex = stepIndex
      }
      const detail = typeof payload.detail === 'string' ? payload.detail : null
      const error = typeof payload.error === 'string' ? payload.error : null
      const progressKey =
        typeof payload.progress_key === 'string' && payload.progress_key.trim()
          ? payload.progress_key.trim()
          : null
      const presentationScope: ChatRuntimePresentationScope =
        payload.presentation_scope === 'primary' ? 'primary' : 'debug'

      // Keep internal chat recovery mechanics out of the user-facing trace, but
      // broadcast started/completed/errored events so the UI does not infer
      // successful work from a started event alone.
      if (toolName === 'chat_session_recovery') {
        continue
      }

      /* A step that failed is reported as the step failure it is. Left unnamed, the runtime-event
         contract falls back to `CHAT_STREAM_INTERRUPTED` and the reader is told the reply was cut
         off — while the same stream goes on to deliver the complete reply. */
      const failure = phase === 'errored' ? chatStepFailureContract(error) : null

      const step = Number.isSafeInteger(stepIndex) && runId
        ? await agentSessionRepository.streamReadToolStep(agentSessionRepository.agentSessionScope(params.tenantId, params.db), runId, stepIndex, toolName)
        : undefined
      const readActivity = workspaceReadActivityParams(toolName, step?.normalized_input_json ?? step?.input_json, phase)
      const eventSource = chatToolSourceFromParams(payload.params)
      const actualSource = phase === 'completed' || phase === 'errored'
        ? chatToolSourceFromResult(step?.result_json, eventSource) : null
      const source = actualSource ?? eventSource
      const sourceDisplay = describeChatToolActivity(
        toolName, step?.normalized_input_json ?? step?.input_json, source, phase
      )
      const sourceOwnsLabel = Boolean(source) ||
        ['connected_system_read', 'connected_result_read'].includes(toolName)

      eventsEmitted += 1
      params.onWorkingState({
        thread_id: threadId,
        session_id: sessionId || params.sessionId || '',
        run_id: runId,
        tool_name: toolName,
        presentation_scope: presentationScope,
        label: sourceOwnsLabel ? sourceDisplay.label : readActivity.status_message ?? label,
        params: {
          ...(payload.params as Record<string, ApiErrorParam> ?? {}),
          ...readActivity,
          ...chatToolSourceParams(source),
          runtime_event_id: event.id,
        },
        phase,
        status,
        step_index: Number.isFinite(stepIndex) ? stepIndex : 0,
        progress_key: progressKey,
        detail,
        error,
        ...(failure ? { error_code: failure.error_code, retryable: failure.retryable } : {}),
        created_at: event.created_at.toISOString(),
      })
      if (isPreparationRetryNotice) preparationRetryNoticeForwarded = true
    }

    if (!expectedRunId) return
    const canonical = await new ChatCanonicalRuntimeProjectionService(params.db as any)
      .loadOne({ tenantId: params.tenantId, agentSessionRunId: expectedRunId })
      .catch(() => null)
    if (!canonical) return

    const currentReadStep = await agentSessionRepository.streamReadCurrentStep(agentSessionRepository.agentSessionScope(params.tenantId, params.db), expectedRunId)
    const currentReadActivity = currentReadStep ? workspaceReadActivityParams(
      currentReadStep.tool_key, currentReadStep.normalized_input_json ?? currentReadStep.input_json,
      currentReadStep.result_status === 'error' ? 'errored' : currentReadStep.result_status === 'success' ? 'completed' : 'started'
    ) : {}
    const currentSource = currentReadStep
      ? chatToolSourceFromResult(currentReadStep.result_json) : null

    const fingerprint = JSON.stringify({
      read_activity: currentReadActivity, read_step_index: currentReadStep?.step_index,
      state: canonical.state,
      updated_at: canonical.updated_at,
      artifact: canonical.artifact?.ref ?? null,
      needs_input: canonical.needs_input?.message ?? null,
      coverage_gaps: canonical.coverage_gaps,
      read_coverage: canonical.read_coverage,
      atomic_injection: canonical.atomic_injection,
      read_compaction: canonical.read_compaction,
      nodes: canonical.planner?.active_nodes ?? [],
      write_proposals: canonical.write_proposals.map((proposal) => ({
        id: proposal.id,
        status: proposal.status,
        proposal_hash: proposal.proposal_hash,
        command_id: proposal.command_id,
        updated_at: proposal.updated_at,
      })),
    })
    if (fingerprint === lastCanonicalFingerprint) return
    lastCanonicalFingerprint = fingerprint

    const isError = canonical.state === 'failed' || canonical.state === 'timed_out'
    const isActive = canonical.cancellable
    eventsEmitted += 1
    params.onWorkingState({
      thread_id: params.threadId,
      session_id: params.sessionId,
      run_id: expectedRunId,
      // A run snapshot cannot assign its failure or phase to the most recent content step.
      // Actual step events and terminal turn notices retain their own visible outcomes.
      tool_name: canonical.planner ? 'workplanner_runtime' : 'tool_broker_runtime',
      presentation_scope: 'debug',
      label: canonical.title,
      params: chatToolSourceParams(currentSource),
      phase: isError ? 'errored' : isActive ? 'started' : 'completed',
      status: isError ? 'error' : isActive ? 'running' : 'complete',
      step_index: currentReadStep?.step_index ?? 0,
      progress_key: `canonical:${canonical.state}`,
      detail: canonical.detail,
      error: isError ? canonical.detail : null,
      /* Same reason as the step events above: the runtime reaching a terminal failure state is not
         the stream ending, and `canonical.detail` is prose, so the state itself names the code.
         `retryable` is deliberately left to the contract's own default — the snapshot carries
         nothing that says whether repeating the run would help, and inventing an answer here would
         be the guess this surface forbids. */
      ...(isError
        ? {
            error_code:
              canonical.state === 'timed_out' ? CHAT_STEP_TIMED_OUT_CODE : CHAT_STEP_FAILED_CODE,
          }
        : {}),
      canonical_runtime: canonical,
      created_at: canonical.updated_at,
    })
  }

  const loadTerminalOutcome = async (): Promise<
    | {
        kind: 'terminal_failure'
        status: 'failed' | 'escalated' | 'blocked'
        detail: string
        sessionId: string
        runId: string | null
      }
    | {
        kind: 'cancelled'
        detail: string
        sessionId: string
        runId: string | null
      }
    | { kind: 'no_reply' }
    | null
  > => {
    if (params.turnId) {
      const turn = await params.db
        .selectFrom('chat_turn')
        .select(['status', 'terminal_reason', 'agent_session_id', 'active_run_id'])
        .where('id', '=', params.turnId)
        .executeTakeFirst()
      if (!turn) return null
      await followPreparationRetry(turn.active_run_id)
      if (turn.status === 'completed' && turn.terminal_reason === OWNER_FEEDBACK_NO_REPLY) return { kind: 'no_reply' }
      if (turn.status === 'cancelled') {
        return {
          kind: 'cancelled',
          detail: 'Stopped by user.',
          sessionId: turn.agent_session_id ?? params.sessionId ?? '',
          runId: turn.active_run_id ?? params.runId ?? null,
        }
      }
      if (turn.status === 'failed') {
        return {
          kind: 'terminal_failure',
          status: 'failed',
          detail: 'The chat run ended before producing a completed reply.',
          sessionId: turn.agent_session_id ?? params.sessionId ?? '',
          runId: turn.active_run_id ?? params.runId ?? null,
        }
      }
    }
    if (!params.sessionId) {
      return null
    }

    const session = await agentSessionRepository.streamReadTerminalSessionAndActiveRun(
      agentSessionRepository.agentSessionScope(params.tenantId, params.db),
      params.sessionId,
    )

    if (!session) {
      return null
    }

    if (session.status === 'cancelled' || session.decision_state === 'cancelled_by_user') {
      return {
        kind: 'cancelled',
        detail: 'Stopped by user.',
        sessionId: session.id,
        runId: session.active_run_id ?? params.runId ?? null,
      }
    }

    if (session.status === 'failed' || session.status === 'escalated') {
      return {
        kind: 'terminal_failure',
        status: session.status,
        detail:
          session.status === 'failed'
            ? 'The canonical agent runtime chat run failed before producing a reply.'
            : 'The canonical agent runtime chat run was escalated before producing a reply.',
        sessionId: session.id,
        runId: session.active_run_id,
      }
    }

    if (session.decision_state === 'blocked') {
      return {
        kind: 'terminal_failure',
        status: 'blocked',
        detail: 'The canonical agent runtime chat run was blocked before producing a reply.',
        sessionId: session.id,
        runId: session.active_run_id,
      }
    }

    if (!session.run_id) {
      return null
    }

    if (session.run_decision_state_after === 'blocked') {
      const message = (session.run_error_json as Record<string, unknown> | null)?.message
      const detail =
        typeof message === 'string'
          ? message
          : 'The canonical agent runtime chat run was blocked before producing a reply.'
      return {
        kind: 'terminal_failure',
        status: 'blocked',
        detail,
        sessionId: session.id,
        runId: session.run_id,
      }
    }

    return null
  }

  let closeLivePhase: (() => void) | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let replayingLivePhase = false
  const emittedLivePhaseIds = new Set<string>()
  const emitLivePhase = (event: ChatPhaseRealtimeEvent) => {
    if (!params.onWorkingState || emittedLivePhaseIds.has(event.eventId)) return
    if (event.threadId !== params.threadId ||
        (params.turnId && event.chatTurnId !== params.turnId) ||
        (params.sessionId && event.sessionId !== params.sessionId) ||
        (params.afterMessageId && event.sourceMessageId && event.sourceMessageId !== params.afterMessageId)) return
    if (event.read && (params.signal?.aborted || event.read.userId !== params.userId ||
        (params.runId && params.runId !== event.read.runId))) return
    emittedLivePhaseIds.add(event.eventId)
    eventsEmitted += 1
    // A reconnect replays the last phase it missed; date it now so it replaces the deterministic
    // preflight frame that this same attach already sent instead of sorting behind it.
    params.onWorkingState(chatLiveStatusWorkingState(replayingLivePhase
      ? { ...event, createdAt: new Date().toISOString() } : event))
  }
  const wake = params.turnId ? await listenForChatMessageWake({
    tenant_id: params.tenantId, thread_id: params.threadId, chat_turn_id: params.turnId,
    session_id: params.sessionId ?? undefined, run_id: params.runId ?? undefined,
  }) : null
  const closeWake = () => wake?.close()
  params.signal?.addEventListener('abort', closeWake, { once: true })
  const emitted = new Set<string>()
  const deliveredReplyEvents = new Set<string>()
  /** Newest reply-stream row this connection read; the next round starts there. */
  let lastReplyStreamEventAt: Date | null = null
  /**
   * Public text this connection already sent, in order, and the stream it belongs to. Completion
   * compares it with the authoritative row: the producer commits the last delta in the same flush
   * as that row, so this connection can still be missing the tail when the plain answer arrives.
   */
  let streamedReplyContent = ''
  let lastReplyDeltaScope: ChatReplyDeltaEvent | null = null
  let lastProgressMs = 0
  let endReconcile: ReturnType<typeof beginLogolyticsSpan>
  let previousEvents = 0
  const finishReconcile = (failed = false) => {
    endReconcile?.({
      'sara.sse.wake_reason': wakeReason,
      'sara.sse.events_emitted': eventsEmitted - previousEvents,
      'sara.sse.active_streams': activeCanonicalSseStreams,
    }, failed)
    endReconcile = undefined
  }
  const waitForNextWake = async (wakeVersion: number) => {
    const endWait = beginLogolyticsSpan('sara.chat.sse.wait')
    const wasReady = wake?.ready

    if (wake) await wake.wait(wakeVersion, 1000)
    else await new Promise((resolve) => setTimeout(resolve, 1000))

    wakeReason = params.signal?.aborted ? 'abort' : wake && wake.version !== wakeVersion
      ? 'notification' : wasReady && !wake?.ready ? 'disconnect' : 'timer'
    endWait?.({ 'sara.sse.wake_reason': wakeReason })
  }
  /** The wake row seen before the latest timer-driven full read; unset after any other read. */
  let reconciledTurnVersion: string | null = null
  activeCanonicalSseStreams += 1
  if (params.onHeartbeat) {
    // A slow DB read must not silence the stream: the client's idle timer would reconnect.
    heartbeatTimer = setInterval(() => { emitHeartbeat() }, 1000)
    heartbeatTimer.unref?.()
  }
  try {
    // Reconcile once more after the deadline: a final reply/progress update can commit while
    // the foreground wait is waking. Timeout is not evidence that the turn is still running.
    while (!params.signal?.aborted) {
      const wakeVersion = wake?.version ?? 0
      // The ping belongs to the round's entry, not its tail: a round that stalls in a query or a
      // slow await has already sent it, so the browser idle timer never waits on that work. The
      // 10 s cadence stays in emitHeartbeat itself.
      emitHeartbeat()
      // A timer wake carries no news, so one statement decides whether the full read is due.
      // The first pass, a notification, a lost listener and the pass after the deadline read all.
      if (params.turnId && wake?.ready && wakeReason === 'timer' && Date.now() < deadline) {
        const row = await agentSessionRepository.streamReadTurnWakeVersion(
          agentSessionRepository.agentSessionScope(params.tenantId, params.db), params.turnId)
        const turnVersion = row ? JSON.stringify(row) : null
        if (turnVersion !== null && turnVersion === reconciledTurnVersion) {
          // Nothing is delivered here; every delivery stays behind the access checks below.
          await waitForNextWake(wakeVersion)
          continue
        }
        // Taken before the full read, so a commit during that read differs on the next tick.
        reconciledTurnVersion = turnVersion
      } else {
        reconciledTurnVersion = null
      }
      endReconcile = beginLogolyticsSpan('sara.chat.sse.reconcile')
      previousEvents = eventsEmitted
      // Modern projections check actor/thread access in listMessages below. Legacy consumers
      // need the same fresh gate before progress or content, including after a notification wake.
      if (!(params.allPersistedMessages && params.turnId) &&
          !await chatService.getThreadById(params.threadId, params.tenantId, params.userId)) {
        throw new Error('Thread access revoked')
      }
      if (!closeLivePhase && params.turnId && params.sessionId && params.onWorkingState) {
        replayingLivePhase = true
        try {
          closeLivePhase = subscribeChatPhaseRealtimeEvents({
            userId: params.userId,
            tenantId: params.tenantId,
            threadId: params.threadId,
            sessionId: params.sessionId,
            chatTurnId: params.turnId,
            sourceMessageId: params.afterMessageId,
          }, emitLivePhase)
        } finally {
          replayingLivePhase = false
        }
      }
      // Same authorized complete projection as GET; notifications are only wake hints.
      const projectionStartedAt = Date.now()
      const [projectedTurn, projectedMessages] = await withDatabaseConnectionScope(() => Promise.all([
        params.allPersistedMessages && params.afterMessageId
          ? chatTurnLifecycleService.getByUserMessage(params.tenantId, params.threadId, params.afterMessageId)
          : Promise.resolve(null),
        params.allPersistedMessages && params.turnId
          ? chatService.listTurnMessages(params.threadId, params.tenantId, params.userId, params.turnId)
          : Promise.resolve(null),
      ]))
      if (projectedTurn && projectedTurn.id === params.turnId && projectedTurn.agent_session_id === params.sessionId) {
        const finalRunId = projectedMessages?.find(message => message.id === projectedTurn.final_message_id &&
          message.chat_turn_id === params.turnId && message.chat_turn_user_message_id === params.afterMessageId &&
          message.agent_session_id === params.sessionId)?.agent_session_run_id
        await followPreparationRetry(projectedTurn.active_run_id ?? finalRunId)
      }
      const projected = projectedMessages
        ? projectedMessages.filter(
            (message) => message.role === 'assistant' && message.chat_turn_id === params.turnId &&
              message.chat_turn_user_message_id === params.afterMessageId &&
              projectedTurn && projectedTurn.id === params.turnId &&
              (message.semantic_type === 'understanding' || message.id === projectedTurn.final_message_id) &&
              message.created_at > afterAt &&
              (!params.enforceRunAttribution || (message.agent_session_id === params.sessionId &&
                (!params.runId || message.agent_session_run_id === params.runId)))
          )
        : null
      const projectedAt = Date.now()
      const projectedTerminal = projected?.find(message => message.semantic_type !== 'understanding')
      // A failed turn releases active_run_id. Its exact final message still carries the committed
      // run attribution; never select another session/thread run to recover a visible prefix.
      const replyRunId = params.runId ?? projectedTurn?.active_run_id ??
        (projectedTerminal?.agent_session_id === params.sessionId ? projectedTerminal?.agent_session_run_id : null) ??
        observedRunId
      if ((params.onReplyDelta || params.onReasoningDelta) && params.turnId && params.afterMessageId && params.sessionId && replyRunId &&
          projectedTerminal?.semantic_type !== 'plain') {
        const newestReplyStreamEventAt = await relayChatReplyStreamEvents({ db: params.db, tenantId: params.tenantId,
          threadId: params.threadId, userMessageId: params.afterMessageId,
          turnId: params.turnId, sessionId: params.sessionId, runId: replyRunId,
          delivered: deliveredReplyEvents, signal: params.signal, since: lastReplyStreamEventAt,
          onDelta: event => {
            eventsEmitted += 1
            streamedReplyContent += event.content
            lastReplyDeltaScope = event
            params.onReplyDelta?.(event)
          },
          onReasoningDelta: params.onReasoningDelta,
          onInterrupted: params.onReplyInterrupted,
          onReplaced: event => {
            // The producer abandoned that draft; a later tail must not patch onto it.
            streamedReplyContent = ''
            lastReplyDeltaScope = null
            params.onReplyReplaced?.(event)
          } })
        if (newestReplyStreamEventAt) lastReplyStreamEventAt = newestReplyStreamEventAt
      }
      /**
       * A plain terminal row skips the relay above because it is authoritative on a fresh attach.
       * On a stream this connection already followed, that same row arrives with the producer's
       * final delta flush, so the skipped relay is where the rest of the buffer would be lost.
       * Send the missing suffix of the authoritative text as one reply_delta with the next Unicode
       * offset before the persisted_message below; a fresh attach has no streamed prefix and keeps
       * bypassing obsolete deltas.
       */
      if (params.onReplyDelta && lastReplyDeltaScope &&
          projectedTerminal?.semantic_type === 'plain' && typeof projectedTerminal.content === 'string') {
        const tail = pendingReplyDelta(streamedReplyContent, projectedTerminal.content, lastReplyDeltaScope)
        if (tail) {
          eventsEmitted += 1
          streamedReplyContent += tail.content
          params.onReplyDelta(tail)
        }
      }
      // Replay a failed provider's public checkpoint BEFORE its error notice on a fresh attach.
      // A valid complete plain answer above bypasses obsolete deltas and remains authoritative.
      for (const message of projected ?? []) {
        if (emitted.has(message.id)) continue
        emitted.add(message.id)
        if (params.onPersistedMessage) {
          eventsEmitted += 1
          params.onPersistedMessage(message, message.semantic_type !== 'understanding')
        }
        if (message.semantic_type !== 'understanding') console.info('[Chat SSE delivery]', {
          tenant_id: params.tenantId, turn_id: params.turnId, run_id: replyRunId,
          message_id: message.id, projection_started_unix_ms: projectionStartedAt,
          projected_unix_ms: projectedAt, emitted_unix_ms: Date.now(),
          message_wake_unix_ms: wake?.messageNotification?.messageId === message.id
            ? wake.messageNotification.at : null, wake_ready: wake?.ready ?? false,
          previous_progress_ms: lastProgressMs,
        })
      }
      const progressStartedAt = Date.now()
      await emitProgressEvents()
      lastProgressMs = Date.now() - progressStartedAt

      let replyQuery = params.db
        .selectFrom('chat_messages')
        .select([
          'id',
          'thread_id',
          'role',
          'content',
          'reasoning_content',
          'used_snippets',
          'sources',
          'agent_session_id',
          'agent_session_run_id',
          'created_at',
        ])
        .where('thread_id', '=', params.threadId)
        .where('role', '=', 'assistant')
        .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
        .where(sql<boolean>`semantic_type is distinct from ${'understanding'}`)

      if (params.turnId) {
        replyQuery = replyQuery.where('chat_turn_id', '=', params.turnId)
      }

      if (params.enforceRunAttribution && params.sessionId) {
        replyQuery = replyQuery.where('agent_session_id', '=', params.sessionId)
        if (params.runId) {
          replyQuery = replyQuery.where('agent_session_run_id', '=', params.runId)
        }
      }

      const projectedMessage = projected?.find((message) => message.semantic_type !== 'understanding')
      const reply = projected !== null ? projectedMessage : await replyQuery
        .where('created_at', '>', afterAt)
        .orderBy('created_at', 'asc')
        .limit(1)
        .executeTakeFirst()

      if (reply?.content != null) {
        await emitProgressEvents()
        return {
          kind: 'reply',
          replyStepIndex: observedReplyStepIndex,
          ...(projectedMessage ? { projectedMessage } : {}),
          reply: {
            id: reply.id,
            thread_id: reply.thread_id,
            role: 'assistant',
            content: reply.content,
            reasoning_content: reply.reasoning_content ?? null,
            used_snippets: reply.used_snippets ?? null,
            sources: reply.sources ?? null,
            agent_session_id: reply.agent_session_id ?? null,
            agent_session_run_id: reply.agent_session_run_id ?? null,
            created_at: reply.created_at,
          },
        }
      }

      const terminalOutcome = await loadTerminalOutcome()
      if (terminalOutcome) {
        await emitProgressEvents()
        return terminalOutcome
      }

      finishReconcile()
      if (Date.now() >= deadline) break
      await waitForNextWake(wakeVersion)
    }
    return null
  } catch (error) {
    finishReconcile(true)
    throw error
  } finally {
    finishReconcile()
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    closeLivePhase?.()
    activeCanonicalSseStreams -= 1
    params.signal?.removeEventListener('abort', closeWake)
    closeWake()
  }
}

async function loadCanonicalAgentChatRuntime(params: {
  db: ReturnType<typeof getDatabase>
  tenantId: string
  threadId: string
  turnId?: string | null
}): Promise<{
  agent_id: string
  session_id: string
  run_id: string | null
  run_started_at: Date | null
  agent_loop_version: string | null
  status: string | null
  decision_state: string | null
  turn_status: string | null
  final_message_id: string | null
  cancel_requested_at: Date | null
} | null> {
  const turn = params.turnId
    ? await params.db
        .selectFrom('chat_turn')
        .select(['agent_session_id', 'active_run_id', 'status', 'final_message_id', 'cancel_requested_at'])
        .where('tenant_id', '=', params.tenantId)
        .where('thread_id', '=', params.threadId)
        .where('id', '=', params.turnId)
        .executeTakeFirst()
    : null
  if (params.turnId && !turn) return null

  const session = await agentSessionRepository.streamReadSessionBinding(agentSessionRepository.agentSessionScope(params.tenantId, params.db), params.threadId, turn?.agent_session_id)

  if (!session) {
    return null
  }

  const resolvedRunId = turn ? turn.active_run_id : session.active_run_id
  const run = resolvedRunId
    ? await agentSessionRepository.streamReadRunStart(agentSessionRepository.agentSessionScope(params.tenantId, params.db), session.id, resolvedRunId)
    : null

  return {
    agent_id: session.agent_id,
    session_id: session.id,
    run_id: run?.id ?? resolvedRunId ?? null,
    run_started_at: run?.started_at ?? session.updated_at ?? null,
    agent_loop_version: session.agent_loop_version,
    status: session.status ?? null,
    decision_state: session.decision_state ?? null,
    turn_status: turn?.status ?? null,
    final_message_id: turn?.final_message_id ?? null,
    cancel_requested_at: turn?.cancel_requested_at ?? null,
  }
}

/** One factual admission row; never a claim that a selected tool has started. */
function sendChatTurnAdmission(reply: FastifyReply, input: {
  threadId: string; sessionId: string | null; runId: string | null;
  turn?: { id: string; user_message_id: string; status: string;
    final_message_id: string | null; cancel_requested_at: Date | null } | null;
  queueBacklog?: Awaited<ReturnType<typeof readChatQueueBacklog>> | null;
}): void {
  if (input.turn && (input.turn.final_message_id || input.turn.cancel_requested_at ||
      !['queued', 'dispatching', 'running'].includes(input.turn.status))) return
  sendSSEEvent(reply, 'working_state', {
    thread_id: input.threadId, session_id: input.sessionId ?? '', run_id: input.runId ?? '',
    ...(input.turn ? { chat_turn_id: input.turn.id, user_message_id: input.turn.user_message_id } : {}),
    tool_name: 'chat_turn_admission', label: input.runId ? 'SARA is working' : 'Turn accepted',
    phase: 'started', status: 'running', status_key: input.runId ? 'running' : 'queued', step_index: 0,
    detail: input.runId ? 'The AI employee worker is processing this turn.' : 'The turn is queued for the AI employee worker.',
    error: null,
    ...(input.queueBacklog?.blocked ? { state: 'queued_behind_active_runs',
      active_runs: input.queueBacklog.activeRuns, worker_slots: input.queueBacklog.workerSlots,
      turns_ahead: turnsAheadOf(input.queueBacklog) } : {}),
    created_at: new Date().toISOString(),
  }, 'debug')
}

/** Maps one ephemeral preparation phase to the existing primary working_state contract. */
function chatLiveStatusWorkingState(event: ChatPhaseRealtimeEvent) {
  const progressKey = event.progressKey ?? chatToolProgressKey(event.toolName)
  return {
    thread_id: event.threadId,
    session_id: event.sessionId,
    run_id: '',
    chat_turn_id: event.chatTurnId,
    ...(event.sourceMessageId ? { user_message_id: event.sourceMessageId } : {}),
    tool_name: event.toolName,
    presentation_scope: 'primary' as const,
    label: event.label ?? describeChatToolActivity(event.toolName).label,
    phase: event.phase,
    status: event.status,
    ...(event.read ? { liveness: 'healthy' as const } : {}),
    ...(event.read && event.phase === 'errored' ? chatStepFailureContract(null) : {}),
    step_index: 0,
    progress_key: progressKey,
    detail: event.detail,
    error: null,
    params: {
      runtime_event_id: event.eventId,
      ...(event.read ? { read_number: String(event.read.number) } : {}),
      ...(event.read?.key ? { workspace_read_key: event.read.key } : {}),
      status_source: event.preflight ? 'preflight' : 'live',
      ...(event.preflight ? { preflight: 'true' } : {}),
      ...(event.statusMessage ? { status_message: event.statusMessage } : {}),
    },
    created_at: event.createdAt,
  }
}

/**
 * Deterministic first visible status: emitted on SSE attach without waiting for a worker phase
 * or a database row. The stable runtime_event_id lets a reconnect deduplicate this hint.
 */
function sendChatPreflightStatus(reply: FastifyReply, input: {
  threadId: string
  sessionId: string
  chatTurnId: string
  userMessageId?: string | null
  now?: string
}) {
  const payload = {
    thread_id: input.threadId,
    session_id: input.sessionId,
    run_id: '',
    chat_turn_id: input.chatTurnId,
    ...(input.userMessageId ? { user_message_id: input.userMessageId } : {}),
    tool_name: 'chat_context_sources',
    presentation_scope: 'primary' as const,
    label: describeChatToolActivity('chat_context_sources').label,
    phase: 'started' as const,
    status: 'running' as const,
    step_index: 0,
    progress_key: chatToolProgressKey('chat_context_sources'),
    detail: null,
    error: null,
    params: {
      runtime_event_id: `chat.preflight:${input.chatTurnId}:${input.userMessageId ?? 'no-message'}`,
      status_source: 'preflight',
      preflight: 'true',
    },
    created_at: input.now ?? new Date().toISOString(),
  }
  sendSSEEvent(reply, 'working_state', payload, 'primary')
  return payload
}

/** A bound, accepted turn can keep waiting through a temporary worker outage. */
function isAcceptedTurnAwaitingReply(turn: {
  status: string; final_message_id: string | null; cancel_requested_at: Date | null
} | null): boolean {
  return !!turn && !turn.final_message_id && !turn.cancel_requested_at &&
    ['queued', 'dispatching', 'running'].includes(turn.status)
}

// ============================================================================
// Routes
// ============================================================================

export async function chatStreamRoutes(fastify: FastifyInstance): Promise<void> {
  registerChatErrorContract(fastify)
  let stopPhases: (() => void) | undefined
  fastify.addHook('onReady', async () => { stopPhases = listenForChatPhases() })
  fastify.addHook('onClose', async () => { stopPhases?.() })
  const clientTimingParams = z.object({ turnId: z.string().uuid() })
  const clientTimingBody = z.object({
    message_request_key: z.string().min(8).max(200).optional(),
    first_text_received_ms: z.number().finite().nonnegative().nullable(),
    first_text_rendered_ms: z.number().finite().nonnegative().nullable(),
    first_text_rendered_at_ms: z.number().finite().nonnegative().nullable().optional(),
    reconnects: z.number().int().nonnegative(),
  })

  fastify.post('/api/chat/turns/:turnId/client-timing', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = clientTimingParams.safeParse(request.params)
    const body = clientTimingBody.safeParse(request.body)
    if (!params.success || !body.success) {
      return reply.code(400).send({ error: 'Invalid chat client timing' })
    }
    const tenantId = request.tenantId ?? request.user?.tenant_id
    if (!tenantId) return reply.code(204).send()

    const {
      message_request_key: messageRequestKey, first_text_received_ms: received,
      first_text_rendered_ms: rendered, reconnects,
    } = body.data
    await captureLogolytics('chat', {
      tenantId, turnId: params.data.turnId, messageRequestKey,
    }, 'sara.chat.client.first_text', async end => {
      end({
        ...(received === null ? {} : { 'sara.client.first_text_received_ms': received }),
        ...(rendered === null ? {} : { 'sara.client.first_text_rendered_ms': rendered }),
        'sara.client.reconnects': reconnects,
      })
    })
    const userId = request.user?.id
    if (userId && isLogolyticsChatSummaryEnabled()) {
      const turnId = params.data.turnId.toLowerCase()
      // Scope the durable client sample to its actual turn owner. The detailed trace above is unchanged.
      const turn = await chatTurnLifecycleService.get(tenantId, turnId).catch(() => null)
      if (turn?.requested_by_user_id === userId) {
        setDatabaseScopeChatTurnId(turn.id)
        await recordLogolyticsChatBrowser({ turnId, tenantId, userId, messageRequestKey, received, rendered, reconnects,
          renderedAtMs: body.data.first_text_rendered_at_ms })
      }
    }
    return reply.code(204).send()
  })

  /**
   * POST /api/chat/stream
   *
   * Stream a chat completion using Server-Sent Events
   */
  fastify.post(
    '/api/chat/stream',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Stream chat completion',
        description: 'Stream AI responses using Server-Sent Events (SSE)',
        tags: ['Chat', 'AI'],
        body: {
          type: 'object',
          properties: {
            thread_id: { type: 'string', format: 'uuid' },
            message_id: { type: 'string', format: 'uuid' },
            message_request_key: { type: 'string', minLength: 8, maxLength: 200 },
            persisted_messages: { type: 'string', enum: ['all-v1'] },
            messages: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string', enum: ['user', 'assistant'] },
                  content: { type: 'string' },
                },
                required: ['role', 'content'],
              },
            },
            context_type: {
              type: 'string',
              enum: ['none', 'inbox', 'task', 'contact', 'project', 'company'],
              nullable: true,
            },
            context_id: { type: 'string', format: 'uuid', nullable: true },
            context_data: { type: 'object' },
            mode: {
              type: 'string',
              enum: ['standard', 'general', 'brainstorm', 'research', 'structure', 'fact_check'],
            },
          },
          required: ['thread_id', 'messages'],
        },
        response: {
          200: {
            description: 'SSE stream',
            type: 'string',
            contentType: 'text/event-stream',
          },
          400: CHAT_API_ERROR_SCHEMA,
          500: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId || request.user?.tenant_id
      const isResumeRequest = readHeaderString(request, 'x-chat-stream-resume') === '1'
      let sessionId: string | null = null
      let sseStarted = false

      const logTelemetryEvent = async (
        eventType: string,
        payload: Record<string, unknown>,
        metrics?: Record<string, unknown>
      ) => {
        if (!sessionId || !tenantId) {
          return
        }
        await telemetryService.logEventBestEffort({
          tenantId,
          sessionId,
          traceId: actorContext.traceId,
          actorType: actorContext.actorType,
          actorId: actorContext.actorId,
          eventType,
          payload,
          metrics: metrics ?? null,
        })
      }

      const closeTelemetrySession = async () => {
        if (!sessionId) {
          return
        }
        try {
          await telemetryService.endSession(sessionId)
        } catch (error) {
          fastify.log.warn({ error }, 'Failed to end telemetry session')
        } finally {
          sessionId = null
        }
      }

      try {
        // Validate request body
        const body = streamRequestSchema.parse(request.body)
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const thread = await chatService.getThreadById(body.thread_id, tenantId, userId)
        if (!thread) {
          return reply.status(404).send({ error: 'Thread not found' })
        }

        const db = getDatabase()
        const guest = request.user?.guest
        if (guest) gateGuestStream(reply, () => guestAccessService.sessionStillCounts(guest.accessId, request.user?.signed_in))
        const startSSE = () => {
          reply.raw.setHeader('Content-Type', 'text/event-stream')
          reply.raw.setHeader('Cache-Control', 'private, no-store')
          reply.raw.setHeader('Connection', 'keep-alive')
          reply.raw.setHeader('X-Accel-Buffering', 'no')
          sendSSEEvent(reply, 'connected', { thread_id: body.thread_id }, 'debug')
          sseStarted = true
        }
        let requestKeyTurn: Awaited<ReturnType<typeof chatTurnLifecycleService.getByUserMessage>> = null
        let acceptanceDeadline: number | undefined
        if (body.message_request_key) {
          // Open at submit, before the other HTTP request has finished its canonical journal.
          startSSE()
          acceptanceDeadline = Date.now() +
            (readChatTestForegroundTimeoutOverrideMs(request) ?? CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS)
          const acceptanceClosed = new AbortController()
          const abortAcceptance = () => acceptanceClosed.abort()
          reply.raw.once('close', abortAcceptance)
          request.raw.once('aborted', abortAcceptance)
          try {
            if (reply.raw.destroyed || request.raw.aborted) acceptanceClosed.abort()
            requestKeyTurn = await waitForChatMessageRequestTurn({
              db, tenantId, threadId: body.thread_id, userId,
              messageRequestKey: body.message_request_key, deadline: acceptanceDeadline,
              signal: acceptanceClosed.signal,
            })
            if (acceptanceClosed.signal.aborted || reply.raw.destroyed) return
            if (!requestKeyTurn) throw new Error('The requested message has no accepted chat turn.')
            if (body.message_id && body.message_id !== requestKeyTurn.user_message_id) {
              throw new Error('The requested message ID did not match its submit key.')
            }
            setDatabaseScopeChatTurnId(requestKeyTurn.id)
            body.message_id = requestKeyTurn.user_message_id
            const chatSettings = await readChatTurnSettings(
              tenantId, body.thread_id, requestKeyTurn.user_message_id
            )
            sendSSEEvent(reply, 'turn_accepted', {
              tenant_id: tenantId, thread_id: body.thread_id, chat_turn_id: requestKeyTurn.id,
              user_message_id: requestKeyTurn.user_message_id, message_request_key: body.message_request_key,
              ...(chatSettings ? { chat_settings: chatSettings } : {}),
            }, 'debug')
          } finally {
            reply.raw.removeListener('close', abortAcceptance)
            request.raw.removeListener('aborted', abortAcceptance)
          }
        }
        const requestedTurn = body.message_id
          ? requestKeyTurn ?? await chatTurnLifecycleService.getByUserMessage(
              tenantId,
              body.thread_id,
              body.message_id
            )
          : null
        if (requestedTurn && !requestKeyTurn) setDatabaseScopeChatTurnId(requestedTurn.id)
        if (!sseStarted) startSSE()

        // The exact authorized turn is already accepted. Telemetry, evidence/runtime
        // hydration and queue diagnostics must not hold its first visible status.
        if (requestedTurn) sendChatTurnAdmission(reply, {
          threadId: body.thread_id, sessionId: requestedTurn.agent_session_id,
          runId: requestedTurn.status === 'running' ? requestedTurn.active_run_id : null,
          turn: requestedTurn,
        })

        const messages: ChatMessage[] = body.messages.map((msg) => ({
          role: msg.role,
          content: msg.content,
        }))
        const lastUserMessage = messages.filter((m) => m.role === 'user').pop()

        if (tenantId && request.user?.id) {
          try {
            sessionId = await telemetryService.startSession({
              tenantId,
              userId: request.user.id,
              channel: 'app',
            })
          } catch (error) {
            fastify.log.warn({ error }, 'Failed to start telemetry session')
          }
        }

        if (lastUserMessage) {
          await logTelemetryEvent('user_message', {
            thread_id: body.thread_id,
            message_id: `${body.thread_id}:user:${Date.now()}`,
            text: lastUserMessage.content,
            ui_context: {
              context_type: body.context_type ?? 'none',
              context_id: body.context_id ?? null,
              mode: body.mode ?? 'standard',
            },
          })
        }

        if (body.message_id) {
          const evidenceRun = await evidenceResearchRunService.getRunBySourceMessage(
            tenantId,
            body.message_id
          )
          if (evidenceRun?.handoff_message_id) {
            const evidenceHandoff = await db
              .selectFrom('chat_messages')
              .selectAll()
              .where('thread_id', '=', body.thread_id)
              .where('id', '=', evidenceRun.handoff_message_id)
              .where('semantic_type', '=', 'evidence_research_handoff')
              .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
              .executeTakeFirst()

            if (evidenceHandoff) {
              sendSSEEvent(
                reply,
                'evidence_research_started',
                {
                  run_id: evidenceRun.id,
                  status: evidenceRun.status,
                  mode: evidenceRun.mode,
                  question: evidenceRun.question,
                  progress_label: evidenceRun.progress_label,
                  progress_label_key: evidenceRun.progress_label_key,
                  progress_label_params: evidenceRun.progress_label_params,
                },
                'debug'
              )

              const backgroundHandoff = requestedTurn
                ? await db
                    .selectFrom('chat_messages')
                    .selectAll()
                    .where('thread_id', '=', body.thread_id)
                    .where('chat_turn_id', '=', requestedTurn.id)
                    .where('semantic_type', '=', 'background_handoff')
                    .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
                    .orderBy('created_at', 'desc')
                    .limit(1)
                    .executeTakeFirst()
                : null
              const excludedPlaceholderIds = new Set(
                [evidenceHandoff.id, backgroundHandoff?.id].filter((id): id is string =>
                  Boolean(id)
                )
              )
              const finalCandidateIds: string[] = []
              for (const candidateId of [
                requestedTurn?.final_message_id,
                backgroundHandoff?.superseded_by_message_id,
              ]) {
                if (
                  candidateId &&
                  !excludedPlaceholderIds.has(candidateId) &&
                  !finalCandidateIds.includes(candidateId)
                ) {
                  finalCandidateIds.push(candidateId)
                }
              }

              const persistedReply = await (async () => {
                for (const candidateId of finalCandidateIds) {
                  let candidateQuery = db
                    .selectFrom('chat_messages')
                    .selectAll()
                    .where('thread_id', '=', body.thread_id)
                    .where('id', '=', candidateId)
                    .where('role', '=', 'assistant')
                    .where('id', '!=', evidenceHandoff.id)
                    .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
                  if (backgroundHandoff) {
                    candidateQuery = candidateQuery.where('id', '!=', backgroundHandoff.id)
                  }
                  const candidate = await candidateQuery.executeTakeFirst()
                  if (candidate) return candidate
                }
                return null
              })()

              // Failure notices must use the common replay path so a fresh attach sees its public checkpoint.
              if (persistedReply && persistedReply.semantic_type !== 'error_notice') {
                sendSSEEvent(
                  reply,
                  'persisted_message',
                  {
                    message: {
                      ...persistedReply,
                      created_at: persistedReply.created_at.toISOString(),
                    },
                  },
                  'primary'
                )
                finishSSE(reply)
                await closeTelemetrySession()
                return
              }
            }
          }
        }

        if (requestedTurn?.status === 'completed' && requestedTurn.terminal_reason === OWNER_FEEDBACK_NO_REPLY) {
          finishSSE(reply, 'no_reply')
          await closeTelemetrySession()
          return
        }

        if (!body.message_request_key && requestedTurn && isDemoRequestChatExecutionEnabled()) {
          const turnAlreadyExecuting =
            requestedTurn.active_run_id !== null ||
            requestedTurn.status === 'running' ||
            requestedTurn.status === 'background' ||
            demoRequestChatExecutor.hasInFlight(requestedTurn.id)
          const requestDispatch = turnAlreadyExecuting
            ? null
            : requestedTurn.status === 'queued' && requestedTurn.agent_session_id
              ? await chatTurnLifecycleService.dispatchNext({
                  tenantId,
                  threadId: body.thread_id,
                  sessionId: requestedTurn.agent_session_id,
                })
              : requestedTurn.status === 'dispatching'
                ? await chatTurnLifecycleService.getRequestDispatchForTurn({
                    tenantId,
                    threadId: body.thread_id,
                    turnId: requestedTurn.id,
                  })
                : null
          if (requestDispatch) {
            demoRequestChatExecutor.start(requestDispatch, {
              trigger: 'stream_attach',
              traceId: actorContext.traceId,
              messagePersistedAt: requestedTurn.created_at,
            })
          }
        }
        const canonicalAgentRuntime = await loadCanonicalAgentChatRuntime({
          db,
          tenantId,
          threadId: body.thread_id,
          turnId: requestedTurn?.id ?? null,
        })
        if (!canonicalAgentRuntime) {
          sendSSEEvent(
            reply,
            'error',
            {
              error: isResumeRequest
                ? 'No active chat run could be resumed for this thread.'
                : 'The canonical chat runtime is not available for this turn.',
              error_code: isResumeRequest
                ? 'CHAT_RESUME_NOT_AVAILABLE'
                : 'CHAT_CANONICAL_RUNTIME_NOT_AVAILABLE',
              retryable: !isResumeRequest,
              status_key: 'failed',
              state: isResumeRequest ? 'resume_not_available' : 'canonical_runtime_not_available',
            },
            'primary'
          )
          finishSSE(reply)
          await closeTelemetrySession()
          return
        }

        {
          const canonicalAgentRuntimeIsTerminal =
            canonicalAgentRuntime.status === 'failed' ||
            canonicalAgentRuntime.status === 'cancelled' ||
            canonicalAgentRuntime.status === 'escalated' ||
            [
              'blocked',
              'runtime_timeout',
              'stale_progress_timeout',
              'queue_wait_timeout',
              'worker_failed',
              'cancelled_by_user',
            ].includes(canonicalAgentRuntime.decision_state ?? '')

          if (!canonicalAgentRuntimeIsTerminal) {
            // The first visible status is deterministic and needs neither a worker phase nor a DB
            // status row. Send it before the optional queue-backlog read can hold the stream.
            if (requestedTurn && canonicalAgentRuntime.session_id &&
                isAcceptedTurnAwaitingReply(requestedTurn)) {
              sendChatPreflightStatus(reply, {
                threadId: body.thread_id,
                sessionId: canonicalAgentRuntime.session_id,
                chatTurnId: requestedTurn.id,
                userMessageId: body.message_id ?? requestedTurn.user_message_id,
              })
            }
            // A turn with no run yet is queued — but "queued" covered two very different waits:
            // 15 ms until a free worker slot picks it up, or a whole turn (35 s p50, measured)
            // behind turns that already hold every slot. Both rendered the same chip, so a user
            // stuck behind two other conversations could not tell they were queued at all rather
            // than watching a slow model. Read the backlog so the two are distinguishable.
            const queueBacklog =
              canonicalAgentRuntime.run_id || isDemoRequestChatExecutionEnabled()
                ? null
                : await import('../../queues').then(({ getAiEmployeeRunQueue }) =>
                    readChatQueueBacklog(getAiEmployeeRunQueue('chat'))
                  )

            sendChatTurnAdmission(reply, {
              threadId: body.thread_id, sessionId: canonicalAgentRuntime.session_id,
              runId: canonicalAgentRuntime.run_id, turn: requestedTurn, queueBacklog,
            })
          }

          if (
            !isDemoRequestChatExecutionEnabled() &&
            !canonicalAgentRuntime.run_id &&
            !canonicalAgentRuntimeIsTerminal
          ) {
            let aiEmployeeWorkerAvailable = true
            try {
              aiEmployeeWorkerAvailable = await hasFreshAiEmployeeWorkerOwner({ db })
            } catch (error) {
              fastify.log.warn(
                { error, trace_id: actorContext.traceId, thread_id: body.thread_id },
                'Failed to check AI employee worker availability before waiting for chat reply'
              )
            }

            if (!aiEmployeeWorkerAvailable && !isAcceptedTurnAwaitingReply(requestedTurn)) {
              sendSSEEvent(
                reply,
                'working_state',
                {
                  thread_id: body.thread_id,
                  session_id: canonicalAgentRuntime.session_id,
                  run_id: '',
                  tool_name: 'chat_runtime_worker',
                  label: 'AI employee worker unavailable',
                  phase: 'errored',
                  status: 'error',
                  step_index: 0,
                  detail: AI_EMPLOYEE_WORKER_UNAVAILABLE_MESSAGE,
                  error: AI_EMPLOYEE_WORKER_UNAVAILABLE_MESSAGE,
                  error_code: 'CHAT_WORKER_UNAVAILABLE',
                  retryable: true,
                  status_key: 'failed',
                  state: 'worker_unavailable',
                  liveness: 'stale',
                  created_at: new Date().toISOString(),
                },
                'primary'
              )
              sendSSEEvent(
                reply,
                'error',
                {
                  error: AI_EMPLOYEE_WORKER_UNAVAILABLE_MESSAGE,
                  error_code: 'CHAT_WORKER_UNAVAILABLE',
                  retryable: true,
                  status_key: 'failed',
                  state: 'worker_unavailable',
                },
                'primary'
              )
              finishSSE(reply)
              await closeTelemetrySession()
              return
            }
          }

          const enforceCanonicalAgentRunAttribution =
            canonicalAgentRuntime.agent_loop_version === 'canonical'

          const testForegroundTimeoutOverrideMs = readChatTestForegroundTimeoutOverrideMs(request)

          const allPersistedMessages = body.persisted_messages === 'all-v1'
          const messageScope = {
            tenant_id: tenantId, thread_id: body.thread_id,
            chat_turn_id: requestedTurn?.id, user_message_id: requestedTurn?.user_message_id,
            ...(body.message_request_key ? { message_request_key: body.message_request_key } : {}),
          }
          const streamClosed = new AbortController()
          const abortStreamWait = () => streamClosed.abort()
          reply.raw.once('close', abortStreamWait)
          try {
            const canonicalAgentReply = await captureLogolytics('chat', {
              tenantId, turnId: requestedTurn?.id, requestId: request.id,
            }, 'sara.chat.sse', async end => {
              const result = await waitForCanonicalAgentChatReply({
                db,
                userId,
                allPersistedMessages,
                signal: streamClosed.signal,
                onReplyDelta: (event) => {
                  if (!streamClosed.signal.aborted) sendSSEEvent(reply, 'reply_delta', event, 'primary')
                },
                onReasoningDelta: (event) => {
                  if (!streamClosed.signal.aborted) sendSSEEvent(reply, 'reasoning_delta', event, 'primary')
                },
                onReplyInterrupted: (event) => {
                  if (!streamClosed.signal.aborted) sendSSEEvent(reply, 'working_state', {
                    ...event, tool_name: 'chat_message_create', phase: 'errored', status: 'error',
                    step_index: 0, label: 'Reply stream interrupted', error: 'Reply stream interrupted',
                    error_code: 'CHAT_STREAM_INTERRUPTED', retryable: false, created_at: new Date().toISOString(),
                  }, 'primary')
                },
                onReplyReplaced: (event) => {
                  if (!streamClosed.signal.aborted) sendSSEEvent(reply, 'working_state', {
                    ...event, tool_name: 'chat_message_create', phase: 'running', status: 'running',
                    step_index: 0, label: 'Answer revision', progress_key: 'chat.reply.replacement', created_at: new Date().toISOString(),
                  }, 'primary')
                },
                onPersistedMessage: (message, terminal) => {
                  if (streamClosed.signal.aborted) return
                  sendSSEEvent(reply, 'persisted_message', {
                    ...messageScope, message, terminal,
                    ...(terminal ? {} : { phase: 'running', status: 'running' }),
                  }, 'primary')
                },
                tenantId,
                threadId: body.thread_id,
                afterMessageId: body.message_id ?? null,
                turnId: requestedTurn?.id ?? null,
                sessionId: canonicalAgentRuntime.session_id,
                runId: canonicalAgentRuntime.run_id,
                enforceRunAttribution: enforceCanonicalAgentRunAttribution,
                runStartedAt: enforceCanonicalAgentRunAttribution
                  ? canonicalAgentRuntime.run_started_at
                  : null,
                onWorkingState: (event) => {
                  sendSSEEvent(reply, 'working_state', event)
                },
                onHeartbeat: (event) => {
                  sendSSEEvent(reply, 'ping', event, 'debug')
                },
                ...(acceptanceDeadline !== undefined
                  ? { timeoutMs: Math.max(0, acceptanceDeadline - Date.now()) }
                  : testForegroundTimeoutOverrideMs !== undefined
                    ? { timeoutMs: testForegroundTimeoutOverrideMs }
                    : {}),
              })
              end({ 'sara.sse.outcome': streamClosed.signal.aborted ? 'abort' : result?.kind ?? 'timeout' })
              return result
            })

            if (streamClosed.signal.aborted || reply.raw.destroyed) {
              await closeTelemetrySession()
              return
            }

            if (canonicalAgentReply?.kind === 'no_reply') {
              finishSSE(reply, 'no_reply')
              await closeTelemetrySession()
              return
            }

            if (canonicalAgentReply?.kind === 'reply') {
              // A persisted failure notice ends the transport, not a completed public answer.
              if (canonicalAgentReply.projectedMessage?.semantic_type !== 'error_notice') sendSSEEvent(
                reply,
                'working_state',
                {
                  thread_id: body.thread_id,
                  session_id:
                    canonicalAgentReply.reply.agent_session_id ?? canonicalAgentRuntime.session_id,
                  run_id:
                    canonicalAgentReply.reply.agent_session_run_id ??
                    canonicalAgentRuntime.run_id ??
                    '',
                  tool_name: 'chat_message_create',
                  label: 'Reply ready',
                  phase: 'completed',
                  status: 'complete',
                  /*
                   * The index the loop gave this step, not a constant. Hard-coding 0 here while the
                   * loop numbered the same step 1 put two indices on one step: the timeline rendered it
                   * twice, and once collapsed, showed the unfinished half beside a finished reply.
                   * Falls back to 0 only when this request never saw the loop's own event.
                   */
                  step_index: canonicalAgentReply.replyStepIndex ?? 0,
                  detail: 'Final assistant reply persisted.',
                  created_at: new Date().toISOString(),
                },
                'primary'
              )
              if (!canonicalAgentReply.projectedMessage) sendSSEEvent(
                reply,
                'persisted_message',
                {
                  ...(allPersistedMessages ? { ...messageScope, terminal: true } : {}),
                  message: canonicalAgentReply.projectedMessage ?? {
                    ...canonicalAgentReply.reply,
                    created_at: canonicalAgentReply.reply.created_at.toISOString(),
                  },
                },
                'primary'
              )
              finishSSE(reply)
              await closeTelemetrySession()
              return
            }

            if (canonicalAgentReply?.kind === 'terminal_failure') {
              sendSSEEvent(
                reply,
                'working_state',
                {
                  thread_id: body.thread_id,
                  session_id: canonicalAgentReply.sessionId,
                  run_id: canonicalAgentReply.runId ?? '',
                  tool_name: 'chat_message_create',
                  label: 'Chat run terminated',
                  phase: 'errored',
                  status: 'error',
                  step_index: 0,
                  detail: canonicalAgentReply.detail,
                  error: canonicalAgentReply.detail,
                  error_code: 'CHAT_RUNTIME_TERMINATED',
                  retryable: false,
                  status_key: 'failed',
                  state: 'runtime_terminated',
                  created_at: new Date().toISOString(),
                },
                'primary'
              )
              sendSSEEvent(
                reply,
                'error',
                {
                  error: canonicalAgentReply.detail,
                  error_code: 'CHAT_RUNTIME_TERMINATED',
                  retryable: false,
                  status_key: 'failed',
                  state: 'runtime_terminated',
                },
                'primary'
              )
              /* The SSE pair above lives only as long as this request. The row is what a reload and
                 the thread history read, and it is skipped when the turn already finalized a message
                 of its own. */
              await persistChatSemanticNotice({
                db,
                threadId: body.thread_id,
                sessionId: canonicalAgentReply.sessionId,
                runId: canonicalAgentReply.runId,
                turnId: requestedTurn?.id ?? null,
                fields: runtimeStatusSemanticFields(
                  canonicalAgentReply.status,
                  canonicalAgentReply.runId
                ),
              }).catch((error) => {
                fastify.log.warn(
                  { error, trace_id: actorContext.traceId, thread_id: body.thread_id },
                  'Failed to persist the terminal chat runtime status notice'
                )
                return null
              })
              finishSSE(reply)
              await closeTelemetrySession()
              return
            }

            if (canonicalAgentReply?.kind === 'cancelled') {
              sendSSEEvent(
                reply,
                'working_state',
                {
                  thread_id: body.thread_id,
                  session_id: canonicalAgentReply.sessionId,
                  run_id: canonicalAgentReply.runId ?? '',
                  tool_name: 'chat_user_cancelled',
                  label: 'Stopped by user',
                  phase: 'completed',
                  status: 'complete',
                  step_index: 0,
                  detail: canonicalAgentReply.detail,
                  error: null,
                  created_at: new Date().toISOString(),
                },
                'primary'
              )
              /* A stop the reader asked for is still an outcome, and without a row the thread reloads
                 as a turn that simply ended with nothing said about it. */
              await persistChatSemanticNotice({
                db,
                threadId: body.thread_id,
                sessionId: canonicalAgentReply.sessionId,
                runId: canonicalAgentReply.runId,
                turnId: requestedTurn?.id ?? null,
                fields: runStoppedSemanticFields(canonicalAgentReply.runId),
              }).catch((error) => {
                fastify.log.warn(
                  { error, trace_id: actorContext.traceId, thread_id: body.thread_id },
                  'Failed to persist the stopped-run chat notice'
                )
                return null
              })
              finishSSE(reply, 'cancelled')
              await closeTelemetrySession()
              return
            }

            const latestRuntimeForHandoff = await loadCanonicalAgentChatRuntime({
              db,
              tenantId,
              threadId: body.thread_id,
              turnId: requestedTurn?.id ?? null,
            }).catch((error) => {
              fastify.log.warn({ error, thread_id: body.thread_id }, 'Failed to reconcile chat handoff runtime')
              return null
            })
            // Current canonical identity and lifecycle are required. Missing/failed reads cannot
            // turn elapsed foreground time into a claim that background work is running.
            if (streamClosed.signal.aborted || reply.raw.destroyed || !requestedTurn?.id ||
                !latestRuntimeForHandoff || latestRuntimeForHandoff.final_message_id ||
                latestRuntimeForHandoff.cancel_requested_at ||
                (latestRuntimeForHandoff.turn_status !== 'running' &&
                  latestRuntimeForHandoff.turn_status !== 'background') ||
                !latestRuntimeForHandoff.run_id) {
              finishSSE(reply)
              await closeTelemetrySession()
              return
            }
            const handoffSessionId = latestRuntimeForHandoff.session_id
            const handoffRunId = latestRuntimeForHandoff.run_id
            const handoffNotice = await persistChatSemanticNotice({
              db,
              tenantId,
              signal: streamClosed.signal,
              threadId: body.thread_id,
              sessionId: handoffSessionId,
              runId: handoffRunId,
              turnId: requestedTurn.id,
              fields: backgroundHandoffSemanticFields(handoffRunId),
            }).catch((error) => {
              fastify.log.warn(
                { error, trace_id: actorContext.traceId, thread_id: body.thread_id },
                'Failed to persist the background handoff chat notice'
              )
              return null
            })
            if (!handoffNotice || streamClosed.signal.aborted || reply.raw.destroyed) {
              finishSSE(reply)
              await closeTelemetrySession()
              return
            }
            sendSSEEvent(
              reply,
              'working_state',
              {
                thread_id: body.thread_id,
                session_id: handoffSessionId,
                run_id: handoffRunId ?? '',
                tool_name: 'chat_background_handoff',
                label: 'Continuing in background',
                phase: 'started',
                status: 'running',
                step_index: 0,
                detail: null,
                error: null,
                created_at: new Date().toISOString(),
              },
              'debug'
            )
            // End this request after the handoff; the client resumes the same durable turn.
            // A done event alone leaves fetch waiting until its body-idle timeout.
            finishSSE(reply)
            await closeTelemetrySession()
            return
          } finally {
            reply.raw.removeListener('close', abortStreamWait)
          }
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error'
        fastify.log.error({ error: errorMessage }, 'Error in chat stream')
        await logTelemetryEvent('error', {
          error_type: 'route_error',
          stage: 'chat_stream',
          message: errorMessage,
        })
        await closeTelemetrySession()

        if (!sseStarted && !reply.raw.headersSent) {
          return reply.status(500).send({
            error: 'Internal server error',
          })
        }

        await streamDelivered(reply)
        if (!reply.raw.writableEnded) {
          // Try to send error via SSE
          try {
            writeChatSseFailure(reply, {
              message: 'Reply stream interrupted',
              error_code: 'CHAT_STREAM_INTERRUPTED',
              retryable: true,
              state: 'stream_interrupted',
            })
          } catch {
            // Connection already closed
          }
          reply.raw.end()
        }
      } finally {
        await streamDelivered(reply)
      }
    }
  )

  /**
   * GET /api/chat/engine-presets
   *
   * Read-only list of the workspace-admin-defined chat engine presets
   * (Settings > AI Runtime > Chat engine presets). Any authenticated user
   * can read these -- unlike the rest of /api/ai-runtime/*, which requires
   * workspace.ai_runtime.read/manage (tenant-admin only) -- but only the
   * safe display fields are returned, never credential-adjacent data. The same read supplies
   * resolver-authorized model choices and active Capability Engine procedure metadata.
   */
  fastify.get(
    '/api/chat/engine-presets',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'List configured chat engine presets',
        description:
          'Returns the (0-3) admin-configured Auto/Fast/Deep chat engine presets and the effective default runtime for this tenant.',
        tags: ['Chat', 'AI'],
        response: {
          200: {
            type: 'object',
            properties: {
              chat_settings: CHAT_SETTINGS_JSON_SCHEMA,
              presets: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    preset: { type: 'string' },
                    selection: {
                      type: ['object', 'null'],
                      properties: {
                        model: { type: 'string' },
                        thinking: { type: 'string', enum: ['on', 'off'] },
                        effort: { type: ['string', 'null'] },
                      },
                      additionalProperties: false,
                    },
                    label: { type: 'string' },
                    model: { type: 'string' },
                    provider: { type: 'string' },
                    reasoning_effort: { type: ['string', 'null'] },
                    thinking_enabled: { type: 'boolean' },
                    reasoning_enabled: { type: 'boolean' },
                    thinking_config: { type: 'object', additionalProperties: true },
                  },
                },
              },
              default_preset: { type: 'string', enum: ['auto'] },
              effective_default: {
                type: ['object', 'null'],
                properties: {
                  model: { type: 'string' },
                  provider: { type: 'string' },
                  thinking_enabled: { type: 'boolean' },
                  reasoning_enabled: { type: 'boolean' },
                  reasoning_effort: { type: ['string', 'null'] },
                  thinking_config: { type: 'object', additionalProperties: true },
                },
                required: ['model', 'provider'],
                additionalProperties: false,
              },
              models: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    model: { type: 'string' },
                    native_model: { type: 'string' },
                    label: { type: 'string' },
                    provider: { type: 'string' },
                    provider_label: { type: ['string', 'null'] },
                    capabilities_verified: { type: 'boolean' },
                  },
                  required: ['model', 'native_model', 'label', 'provider', 'capabilities_verified'],
                  additionalProperties: false,
                },
              },
              unavailable_models: { type: 'integer', minimum: 0 },
              skills: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                    slug: { type: 'string' },
                    description: { type: 'string' },
                    version: { type: 'number' },
                  },
                  required: ['id', 'name', 'slug', 'description', 'version'],
                  additionalProperties: false,
                },
              },
            },
            required: ['presets', 'effective_default'],
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      if (!request.tenantId || !userId) {
        return reply.send({ presets: [], effective_default: null })
      }
      const [profiles, readiness, skills] = await Promise.all([
        runtimeProfileService.listProfiles(request.tenantId),
        aiModelRuntimeResolver.getReadiness({
          tenantId: request.tenantId,
          userId,
          runtimeKey: 'canonical_agent.chat',
        }),
        listChatProcedureSkills(getDatabase(), request.tenantId),
      ])
      const catalogRead = listTenantCatalogModels({ tenantId: request.tenantId })
      const [models, catalog] = await Promise.all([
        listSelectableChatModels(request.tenantId, userId, profiles, catalogRead),
        catalogRead,
      ])
      const selectableIds = new Set(models.map((model) => model.model))
      const unavailableModels = catalog.filter((row) =>
        row.selection_model === null || !selectableIds.has(row.selection_model)
      ).length
      // What choosing this preset sets on a conversation, resolved by the same code that checks a
      // selection, so the segment the composer highlights and the settings a send resolves agree.
      const presetSelections = new Map<string, { model: string; thinking: 'on' | 'off'; effort: string | null }>()
      for (const preset of CHAT_PRESET_KEYS) {
        const profile = profiles.find((row) => row.profile_key === `chat_preset.${preset}` && row.is_enabled)
        if (!profile) continue
        try {
          const { chat_settings: presetSettings } = await resolveChatSettings({
            tenantId: request.tenantId, userId, selection: null, models, workspaceProfile: profile,
          })
          presetSelections.set(preset, presetSettings.effective_selection)
        } catch {
          // A preset whose model cannot be resolved is offered without a selection; the composer disables it.
        }
      }
      const presets = CHAT_PRESET_KEYS.flatMap((preset) => {
        const profile = profiles.find(
          (row) => row.profile_key === `chat_preset.${preset}` && row.is_enabled
        )
        if (!profile) return []
        return [
          {
            preset,
            selection: presetSelections.get(preset) ?? null,
            label: profile.label,
            model: profile.model,
            provider: profile.provider,
            reasoning_effort: profile.reasoning_effort,
            thinking_enabled: profile.thinking_enabled,
            reasoning_enabled: profile.reasoning_enabled,
            thinking_config: profile.thinking_config,
          },
        ]
      })
      const coreProfile = readiness.model && readiness.provider
        ? await runtimeProfileResolver.resolve({
            tenantId: request.tenantId, userId, runtimeKey: 'canonical_agent.chat',
          })
        : null
      const effectiveDefault =
        readiness.model && readiness.provider && coreProfile
          ? {
              model: readiness.model, provider: readiness.provider,
              thinking_enabled: coreProfile.profile.thinking_enabled,
              reasoning_enabled: coreProfile.profile.reasoning_enabled,
              reasoning_effort: coreProfile.profile.reasoning_effort,
              thinking_config: coreProfile.profile.thinking_config,
            }
          : null
      const { chat_settings } = await resolveChatSettings({
        tenantId: request.tenantId,
        userId,
        selection: null,
        models,
        workspaceProfile: profiles.find((profile) => profile.profile_key === 'chat_preset.auto') ?? null,
      })
      return reply.send({
        presets,
        effective_default: effectiveDefault,
        default_preset: 'auto',
        models: models.map((model) => {
          if (model.capabilities_verified !== undefined) return model
          // Older activations and preset models can come directly from the registry.
          const capability = getCapabilityByModel(model.model)
          return { ...model, capabilities_verified: Boolean(capability && !capability.readIn) }
        }),
        unavailable_models: unavailableModels,
        skills,
        chat_settings,
      })
    }
  )

  /**
   * GET /api/chat/thinking-options
   *
   * What the composer's "Denken" control may offer for one conversation: the choices the
   * effective model really has (from its capability record), what the workspace profile says
   * ("Standard"), and the choice this conversation last sent. Read-only; the choice itself is
   * written with the next message (see ai-runtime/profiles/chatThreadThinking.ts). A model
   * without thinking — or one that cannot think while tools are on, which chat always has —
   * answers `supported: false` and the control is not rendered.
   */
  fastify.get(
    '/api/chat/thinking-options',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Thinking choices for one chat conversation',
        tags: ['Chat', 'AI'],
        querystring: {
          type: 'object',
          properties: {
            thread_id: { type: 'string' },
            model: { type: 'string' },
            thinking: { type: 'string', enum: ['on', 'off'] },
            effort: { type: ['string', 'null'] },
            engine_preset: { type: 'string', enum: ['auto', 'fast', 'deep'] },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId
      const unsupported = {
        supported: false,
        model: null,
        provider: null,
        thread_choice: 'default',
        thread_preset: null,
        thread_model: null,
        selected_preset: null,
        options: [],
        profile: null,
      }
      if (!tenantId || !userId) return reply.send(unsupported)
      const query = z
        .object({
          thread_id: z.string().uuid().optional(),
          model: z.string().trim().min(1).max(1000).optional(),
          thinking: z.enum(['on', 'off']).optional(),
          effort: z.string().min(1).nullable().optional(),
          engine_preset: z.enum(['auto', 'fast', 'deep']).optional(),
        })
        .safeParse(request.query)
      if (!query.success) {
        return reply.status(400).send({
          error: { code: 'INVALID_INPUT', message: 'Die Auswahl für Modell, Denken oder Aufwand ist ungültig.' },
        })
      }

      // The same guard the message list uses: owner, or a tenant-visible conversation.
      const thread = query.data.thread_id
        ? await chatService.getThreadById(query.data.thread_id, tenantId, userId)
        : null
      if (query.data.thread_id && !thread) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Dieses Gespräch ist nicht verfügbar.' },
        })
      }
      // A read-only preview of what a model supports: any chat model the workspace's credentials
      // serve may be inspected (the Settings card previews before it saves); selecting it for a
      // conversation is still checked against the offered list when it is saved or sent.
      const { chat_settings } = await resolveChatSettings({
        tenantId,
        userId,
        selection: thread?.ai_settings ?? null,
        workspaceProfile: await companionWorkspaceProfile({ tenantId, userId, threadId: thread?.id }),
        models: await listPreviewChatModels(tenantId, userId),
        overrides: {
          ...(query.data.model !== undefined ? { model: query.data.model } : {}),
          ...(query.data.thinking !== undefined ? { thinking: query.data.thinking } : {}),
          ...(query.data.effort !== undefined ? { effort: query.data.effort } : {}),
        },
      })
      const resolved = await runtimeProfileResolver
        .resolve({
          tenantId,
          runtimeKey: 'canonical_agent.chat',
          userId,
          agentId: thread?.assigned_agent_id ?? undefined,
          sourceType: 'chat',
          state: thread
            ? { source_entity_type: 'chat_thread', source_entity_id: thread.id }
            : undefined,
        })
        .catch(() => null)
      if (!resolved) return reply.send({ ...unsupported, chat_settings })

      const presetSelection = query.data.engine_preset
        ? await readChatEnginePresetSelection(tenantId, query.data.engine_preset)
        : null
      if (query.data.engine_preset && query.data.engine_preset !== 'auto' && !presetSelection) {
        return reply.status(400).send({ error: { code: 'CHAT_PRESET_UNAVAILABLE', message: 'The selected chat preset is unavailable.' } })
      }
      const stored = thread
        ? await readChatThreadThinking(tenantId, thread.id)
        : null
      const selectedModel = presetSelection?.model ??
        (query.data.engine_preset ? null : query.data.model ?? stored?.model)
      const capability =
        (selectedModel ? getCapabilityByModel(selectedModel) : null) ?? resolved.capability
      const blockedByTools =
        capability.requiresReasoningReplayForToolCalls && !capability.preservesNativeToolTranscript
      const choices = blockedByTools ? [] : chatThinkingChoices(capability)
      if (choices.length === 0) {
        return reply.send({
          ...unsupported,
          chat_settings,
          model: capability.model,
          provider: capability.provider,
          thread_preset: stored?.preset ?? null,
          thread_model: stored?.model ?? null,
          selected_preset: query.data.engine_preset ?? null,
        })
      }
      const profileFields = presetSelection?.thinking ?? {
        thinking_enabled: resolved.profile.thinking_enabled,
        reasoning_enabled: resolved.profile.reasoning_enabled,
        reasoning_effort: resolved.profile.reasoning_effort,
        thinking_config: resolved.profile.thinking_config,
      }
      return reply.send({
        chat_settings,
        supported: true,
        model: capability.model,
        provider: capability.provider,
        thread_preset: stored?.preset ?? null,
        thread_model: stored?.model ?? null,
        selected_preset: query.data.engine_preset ?? null,
        thread_choice:
          stored && stored.choice !== 'default' && choices.includes(stored.choice)
            ? stored.choice
            : 'default',
        options: chatThinkingOptions(capability),
        profile: {
          state: currentThinkingState(profileFields, capability),
          budget: capability.thinkingBudget
            ? configuredThinkingBudget(profileFields.thinking_config)
            : null,
          effort: profileFields.reasoning_enabled ? profileFields.reasoning_effort : null,
          provider_default_budget: capability.thinkingBudget?.providerDefault ?? null,
        },
      })
    }
  )

  /**
   * GET /api/chat/ai/test
   *
   * Test AI service connection
   */
  fastify.get(
    '/api/chat/ai/test',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Test AI connection',
        description: 'Test the connection to Claude AI',
        tags: ['Chat', 'AI'],
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              model: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const resolved = await resolveChatRuntime(request.user?.id, request.tenantId)
        if (!resolved) {
          return reply.status(400).send({
            status: 'error',
            error:
              'No AI runtime available. Please set a standard model and matching provider key in Settings.',
          })
        }
        const { runtime } = resolved
        const aiService = createAIService({
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
          workload: 'chat.connection_test',
          runtimeKey: 'chat.connection_test',
          lane: 'control-plane',
          resolvedProvider: runtime.provider_name,
          credentialId: runtime.credentialId,
          provider: toAIServiceProvider(runtime.provider),
          model: runtime.model,
          apiKey: runtime.apiKey,
          baseURL: runtime.baseURL || undefined,
          maxTokens: runtime.maxTokens ?? undefined,
        })
        const isConnected = await aiService.testConnection()

        return reply.send({
          status: isConnected ? 'ok' : 'error',
          model: runtime.model,
        })
      } catch (error) {
        const budgetDenial = findAIBudgetExceededError(error)
        if (budgetDenial) {
          return reply.status(budgetDenial.statusCode).send({
            status: 'error',
            error: budgetDenial.message,
            code: budgetDenial.code,
          })
        }
        const errorMessage = error instanceof Error ? error.message : 'Unknown error'
        fastify.log.error({ error: errorMessage }, 'Error testing AI connection')
        return reply.status(500).send({
          status: 'error',
          error: error instanceof Error ? error.message : 'Unknown error',
        })
      }
    }
  )
}
