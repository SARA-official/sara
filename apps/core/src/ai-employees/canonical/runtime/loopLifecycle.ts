import { markLogolyticsChatFirstText } from '../../../observability/logolytics'
import { findForegroundTurn } from '../../../db/repositories/chat'
import * as loopSessionRepository from '../../../db/repositories/agentSession'
import type { TenantScope as LoopLifecycleTenantScope } from '../../../db/base'
import type { Transaction as LoopLifecycleTransaction } from 'kysely'
import type { Database as LoopLifecycleDatabase } from '../../../config/database'
import { emitChatWorkingStateEvents, type ChatWorkingStateEventInput } from './DeferredChatWorkingState'
import { confirmedReplyWithdrawal } from './verifiedReplyWithdrawal'
import { initializeRunReadHistory } from '../../../services/chat/ChatRunReadHistory'
import { CHAT_MESSAGE_WAKE_CHANNEL } from '../../../services/chat/ChatMessageWakeListener'
import * as crypto from 'crypto'
import { sql } from 'kysely'
import type { getDatabase } from '../../../config/database'
import { withDatabaseConnectionScope } from '../../../config/database-connection-scope'
import type { NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import { publishTaskRealtimeEvent } from '../../../services/TaskRealtimeService'
import { resetTerminalChatSessionForNextRun } from '../../../services/chat/ChatSessionRecoveryService'
import { RESEARCH_RESULT_SUBMIT_TOOL_NAME } from '../subprocess/childTerminalization'
import { getCanonicalAgentToolRegistryEntry, type ExposedCanonicalAgentToolName } from '../tools'
import { pinChatToolSurface, readChatToolSurface, buildWithheldToolScopeRecord } from '../tools/surfaces/resolver'
import { updateRunStopState, updateSessionState } from './run/sessionRunState'
import { WaitRequestService, type WaitKind, type WaitRequest } from './WaitRequestService'
import { RunLeaseLostError, RunLeaseService } from './RunLeaseService'
import { readRunCancellationState, RunRecordMissingError } from './runTerminalGuards'
import { createRunStopState, runStopStateFor } from './runStopState'
import { recordStopCheckSelect, recordStopCheckShared } from './stepTimings'
import { isAgentRuntimeDurabilityReady } from './schemaReadiness'
import {
  createRuntimeEventFanoutErrorReporter,
  fanoutRuntimeEvent,
  persistRuntimeEventInTransaction,
  runtimeEventDedupId,
  type RuntimeEventFanout,
} from './emitRuntimeEvent'
import { runtimeEventDraftForWaitTransition } from './WaitRequestRuntime'
import {
  nextSessionWakeAtAfterTimerSupersession,
  supersedeFutureSessionTimerWakeCauses,
  taskDueWakeSourceMatches,
  withSessionWakeCause,
} from './SessionWakeInbox'
import type { RuntimeEventEnvelope } from './runtimeEvents'
import type { CanonicalAgentContextBundle } from '../sources/task/context'
import { pinRunOwnerPrompt } from '../sharedVoice'
import type { CanonicalAgentSourceAdapter } from '../sources/types'
import { loadTaskHumanAuthors, type TaskHumanAuthor } from '../sources/taskHumanAuthors'
import { loadProvenCanonicalTaskStatusMoveAttributions } from '../sources/taskStatusMoveAttribution'
import type {
  AgentLoopRunInput,
  AgentLoopSessionType,
  AgentLoopSourceEntityType,
  AgentLoopSourceType,
} from '../../types'
import { StaleScheduledWakeClaimError, CHAT_TEST_ACTOR_PATTERN } from '../../types'
import { resolveCanonicalAiEmployeeSourceTuple } from '../../sourceAdapter'
import {
  loadTaskDailyRunLimitState,
  reportTaskDailyRunLimitReached,
  TaskDailyRunLimitReachedError,
} from '../../taskDailyRunLimit'
import type { LoopState, ParsedToolError, RunRecord, SessionRecord } from './loop'

type Db = ReturnType<typeof getDatabase>

function withLoopLifecycleRepositoryScope<T>(db: Db, tenantId: string, fn: (scope: LoopLifecycleTenantScope) => Promise<T>): Promise<T> {
  if (db.isTransaction) return fn({ tenantId, trx: db as LoopLifecycleTransaction<LoopLifecycleDatabase> })
  return db.transaction().execute(trx => fn({ tenantId, trx }))
}
type SessionRecordWithFailureFingerprint = SessionRecord & {
  failure_fingerprint: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export const VERSION_ID = 'canonical' as const

const TERMINAL_CHAT_SESSION_DECISIONS = new Set<string>([
  'runtime_timeout',
  'stale_progress_timeout',
  'queue_wait_timeout',
  'worker_failed',
  'cancelled_by_user',
])

function isTerminalChatSessionRecord(session: SessionRecord): boolean {
  return (
    session.status === 'failed' ||
    session.status === 'cancelled' ||
    session.status === 'escalated' ||
    (typeof session.decision_state === 'string' &&
      TERMINAL_CHAT_SESSION_DECISIONS.has(session.decision_state))
  )
}

export function disabledAssistantRunIdsFromChatContext(context: unknown): Set<string> {
  const candidate =
    context && typeof context === 'object' ? (context as Record<string, unknown>) : {}
  const messages = Array.isArray(candidate.messages) ? candidate.messages : []
  const runIds = new Set<string>()
  for (const message of messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) continue
    const row = message as Record<string, unknown>
    if (
      row.role === 'assistant' &&
      row.semantic_type !== 'understanding' &&
      row.ai_context_enabled === false &&
      typeof row.agent_session_run_id === 'string'
    ) {
      runIds.add(row.agent_session_run_id)
    }
  }
  return runIds
}

export function renderToolBrokerSessionBinding(sessionId: string): string {
  return [
    '[TOOL BROKER SESSION]',
    `session_id=${sessionId}`,
    'Use connected_result_read only for a stable record_ref returned by this session. Do not invent record references or provider mechanics.',
  ].join('\n')
}

export function hashText(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function buildTaskSnapshotHash(context: {
  task: { id: string; updated_at: Date }
  subtasks: ReadonlyArray<{ id: string }>
  comments: ReadonlyArray<{ id: string }>
  results: ReadonlyArray<{ id: string }>
}): string {
  return hashText(
    JSON.stringify({
      task: context.task.id,
      updated_at: context.task.updated_at.toISOString(),
      subtasks: context.subtasks.map((item) => item.id),
      comments: context.comments.map((item) => item.id),
      results: context.results.map((item) => item.id),
    })
  )
}

/** A final task result parks a review/done Task until genuinely new human or child input arrives. */
export async function hasFinalTaskResultWithoutNewInput(params: {
  db: Db
  tenantId: string
  taskId: string
  sessionId: string
}): Promise<boolean> {
  const task = await params.db
    .selectFrom('task')
    .select('status')
    .where('tenant_id', '=', params.tenantId)
    .where('id', '=', params.taskId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!task || !['review', 'done'].includes(task.status)) return false

  const result = await params.db
    .selectFrom('task_result')
    .select(['created_at', 'updated_at', 'created_by_agent_id'])
    .where('tenant_id', '=', params.tenantId)
    .where('task_id', '=', params.taskId)
    .where('status', '=', 'final')
    .where('deleted_at', 'is', null)
    .orderBy('updated_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (!result) return false

  const finalAt = new Date(Math.max(result.created_at.getTime(), result.updated_at.getTime()))
  return !(await hasNewTaskInputAfterFinalResult({
    db: params.db,
    tenantId: params.tenantId,
    taskId: params.taskId,
    sessionId: params.sessionId,
    resultAgentId: result.created_by_agent_id,
    finalAt,
  }))
}

/** A final result from this exact run can park its timer even while the Task remains todo. */
export async function hasCurrentRunFinalTaskResultWithoutNewInput(params: {
  db: Db
  tenantId: string
  taskId: string
  sessionId: string
  runId: string
}): Promise<boolean> {
  const task = await params.db
    .selectFrom('task')
    .select('id')
    .where('tenant_id', '=', params.tenantId)
    .where('id', '=', params.taskId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!task) return false

  const result = await params.db
    .selectFrom('task_result')
    .select(['created_at', 'updated_at', 'created_by_agent_id'])
    .where('tenant_id', '=', params.tenantId)
    .where('task_id', '=', params.taskId)
    .where('agent_session_run_id', '=', params.runId)
    .where('status', '=', 'final')
    .where('deleted_at', 'is', null)
    .orderBy('updated_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (!result) return false

  const finalAt = new Date(Math.max(result.created_at.getTime(), result.updated_at.getTime()))
  return !(await hasNewTaskInputAfterFinalResult({
    db: params.db,
    tenantId: params.tenantId,
    taskId: params.taskId,
    sessionId: params.sessionId,
    resultAgentId: result.created_by_agent_id,
    finalAt,
  }))
}

async function hasNewTaskInputAfterFinalResult(params: {
  db: Db
  tenantId: string
  taskId: string
  sessionId: string
  resultAgentId: string | null
  finalAt: Date
}): Promise<boolean> {
  // This author set includes Owner comments, human edits in the audit trail, and human-created
  // subtasks/results. Unknown authors fail open. The privacy loader remains authoritative; only an
  // exact author change also independently proven as this result's employee status move is removed.
  const authors = await loadTaskHumanAuthors(
    params.db,
    params.tenantId,
    params.taskId,
    params.finalAt
  )
  const provenMoves = params.resultAgentId
    ? await loadProvenCanonicalTaskStatusMoveAttributions(params.db, {
        tenantId: params.tenantId,
        taskId: params.taskId,
        sessionId: params.sessionId,
        agentId: params.resultAgentId,
        after: params.finalAt,
        mustSpanAt: params.finalAt,
      })
    : []

  const keyFor = (author: TaskHumanAuthor) =>
    author.kind === 'change' &&
    author.userId &&
    author.at instanceof Date &&
    Number.isFinite(author.at.getTime())
      ? `${author.userId}:${author.at.getTime()}`
      : null
  const authorCounts = new Map<string, number>()
  for (const author of authors) {
    const key = keyFor(author)
    if (key) authorCounts.set(key, (authorCounts.get(key) ?? 0) + 1)
  }
  const provenCounts = new Map<string, number>()
  for (const move of provenMoves) {
    const key = `${move.agentId}:${move.auditAt.getTime()}`
    provenCounts.set(key, (provenCounts.get(key) ?? 0) + 1)
  }
  const remainingAuthors = authors.filter((author) => {
    const key = keyFor(author)
    const matchedCount = key ? (provenCounts.get(key) ?? 0) : 0
    return !key || matchedCount === 0 || matchedCount !== authorCounts.get(key)
  })
  if (remainingAuthors.length > 0) {
    return true
  }

  // A child can finish or change after this result without a human author. That is new context
  // for its parent; do not apply this fence until the parent has seen the child update.
  const changedChild = await params.db
    .selectFrom('task as child')
    .select('child.id')
    .where('child.tenant_id', '=', params.tenantId)
    .where('child.parent_task_id', '=', params.taskId)
    .where('child.updated_at', '>', params.finalAt)
    .limit(1)
    .executeTakeFirst()
  return Boolean(changedChild)
}

/** ACK only scheduled causes; unrelated human/child wake causes remain available. */
export async function retireFinalTaskSessionWakeCauses(params: {
  db: Db
  tenantId: string
  sessionId: string
  at: Date
}): Promise<void> {
  await params.db
    .updateTable('agent_session_pending_event')
    .set({ processed_at: params.at, disposition: 'session_ended' })
    .where('tenant_id', '=', params.tenantId)
    .where('session_id', '=', params.sessionId)
    .where('processed_at', 'is', null)
    .where('event_type', 'in', ['session.task_due_wake', 'session.timer_wake'])
    .execute()
  await withLoopLifecycleRepositoryScope(params.db, params.tenantId, scope => loopSessionRepository.loopLifecycleClearSessionWake(scope, params.sessionId, params.at))
}

/** True when no scheduled wake can start this session. An escalated Task session also closes its
 * stored scheduled causes, so the heartbeat does not take them up again. */
export async function closeScheduledWakeOfEndedSession(
  db: Db,
  session: { id: string; tenant_id: string; status: string; session_type: string; source_entity_type: string },
  at: Date
): Promise<boolean> {
  if (!loopSessionRepository.isEndedForScheduledWake(session)) return false
  if (session.status === 'escalated' && session.session_type === 'task') {
    await retireFinalTaskSessionWakeCauses({ db, tenantId: session.tenant_id, sessionId: session.id, at })
  }
  return true
}

export function shouldCreateCanonicalTimerWake(params: {
  isTimer: boolean
  finalTaskAwaitingInput: boolean
}): boolean {
  return params.isTimer && !params.finalTaskAwaitingInput
}

function hasNewTaskSnapshot(session: SessionRecord, context: CanonicalAgentContextBundle): boolean {
  return Boolean(
    session.last_task_snapshot_hash &&
    session.last_task_snapshot_at &&
    context.task.updated_at.getTime() >= session.last_task_snapshot_at.getTime() &&
    session.last_task_snapshot_hash !== buildTaskSnapshotHash(context)
  )
}

export function reportCanonicalAgentAtomicContextHostFailure(
  input: Readonly<{ tenantId: string; chatThreadId: string }>,
  error: unknown
): void {
  console.warn('[Canonical agent runtime] Atomic context host load failed', {
    event: 'canonical_agent_atomic_context_host_failed',
    tenant_ref_hash: hashText(input.tenantId),
    chat_thread_ref_hash: hashText(input.chatThreadId),
    error_name: error instanceof Error ? error.name.slice(0, 120) : 'UnknownError',
    error_message: error instanceof Error ? error.message.trim().slice(0, 240) : 'Unknown failure',
  })
}

export function addMinutes(base: Date, minutes: number): Date {
  return new Date(base.getTime() + minutes * 60_000)
}

export interface SourceRuntimeDescriptor {
  sourceType: AgentLoopSourceType
  sessionType: AgentLoopSessionType
  sourceEntityType: AgentLoopSourceEntityType
  sourceEntityId: string
}

export function resolveSourceRuntime(input: AgentLoopRunInput): SourceRuntimeDescriptor {
  const source = resolveCanonicalAiEmployeeSourceTuple({
    sourceType: input.sourceType,
    sessionType: input.sessionType,
    sourceEntityType: input.sourceEntityType,
  })
  if (!source) {
    throw new Error('AI_EMPLOYEE_SOURCE_TUPLE_INVALID: runtime source discriminators conflict')
  }

  const sourceEntityId =
    input.sourceEntityId ?? input.taskId ?? input.chatThreadId ?? input.choreId ?? ''

  return {
    sourceType: source.sourceType as AgentLoopSourceType,
    sessionType: source.sessionType as AgentLoopSessionType,
    sourceEntityType: source.sourceEntityType as AgentLoopSourceEntityType,
    sourceEntityId,
  }
}

type WorkingEvent = ChatWorkingStateEventInput & { db: Db }

// The atomic reply writer calls back after commit, before control returns to the loop.
// Stop only progress here. Lease renewal and failure cleanup still belong to the loop.
interface RunProgress {
  stop: () => void
  closed: boolean
  running: Set<Promise<void>>
  delivered?: Promise<void>
}

const activeProgress = new Map<string, RunProgress>()
const progressRunKey = (scope: Pick<WorkingEvent, 'tenantId' | 'runId'>) => `${scope.tenantId}:${scope.runId}`

export function trackChatRunProgress(scope: Pick<WorkingEvent, 'tenantId' | 'runId'>, stop: () => void) {
  const key = progressRunKey(scope)
  const progress: RunProgress = {
    closed: false, running: new Set(),
    stop() {
      if (!progress.closed) {
        progress.closed = true
        stop()
      }
    },
  }
  activeProgress.set(key, progress)
  return () => {
    if (activeProgress.get(key) === progress) activeProgress.delete(key)
  }
}

async function writeWorkingEvent(params: WorkingEvent): Promise<void> {
  // A tool step, a run end and a heartbeat are the section borders of one chat answer: whatever
  // answer or thinking text is still buffered for this run is stored before this frame appears.
  // Share the checkout only for these adjacent writes. The stream still commits first, so
  // a rejected working frame cannot roll back text already released to the user.
  await withDatabaseConnectionScope(async () => {
    await flushChatReplyStreamBuffers({ tenantId: params.tenantId, runId: params.runId,
      ...(params.chatTurnId ? { turnId: params.chatTurnId } : {}) })
    await emitChatWorkingStateEvents({ db: params.db, events: [params] })
  })
}

export async function emitChatWorkingStateEvent(params: WorkingEvent): Promise<void> {
  const progress = activeProgress.get(progressRunKey(params))
  if (params.toolName === 'chat_reply_delivered' && params.phase === 'completed' && params.status === 'complete') {
    if (progress?.delivered) return progress.delivered
    const deliver = async () => {
      if (progress) {
        progress.stop()
        await Promise.allSettled(progress.running)
      }
      await writeWorkingEvent(params)
    }
    const delivered = deliver().catch(error => {
      // A failure in the activity trace must not reject an already committed answer.
      console.warn('chat_terminal_progress_failed', { run_ref_hash: hashText(params.runId),
        error_name: error instanceof Error ? error.name : 'UnknownError' })
      if (progress) progress.delivered = undefined
    })
    if (progress) progress.delivered = delivered
    return delivered
  }
  if (!progress || params.status !== 'running') return writeWorkingEvent(params)
  if (progress.closed) return
  const pending = writeWorkingEvent(params)
  progress.running.add(pending)
  try {
    await pending
  } finally {
    progress.running.delete(pending)
  }
}

// Re-entry may not have observed the original commit callback. Consult the same
// three durable streams as the trace reader only when no delivery was observed.
export async function finishChatProgress(input: Pick<WorkingEvent,
  'db' | 'tenantId' | 'sessionId' | 'runId' | 'threadId' | 'stepIndex'>): Promise<void> {
  const progress = activeProgress.get(progressRunKey(input))
  if (progress?.delivered) return progress.delivered
  progress?.stop()
  try {
    if (progress) await Promise.allSettled(progress.running)
    const db = input.db.withTables<{ agent_session_progress_event_archive: LoopLifecycleDatabase['agent_session_progress_event'] }>()
    const frames = (table: 'agent_session_pending_event' | 'agent_session_progress_event' | 'agent_session_progress_event_archive') =>
      db.selectFrom(table).select(['created_at', 'id', 'event_payload'])
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('event_type', '=', 'chat.progress')
        .where(sql<boolean>`event_payload->>'run_id' = ${input.runId} AND event_payload ? 'phase' AND event_payload ? 'status'`)
    const latest = await frames('agent_session_progress_event').unionAll(frames('agent_session_pending_event'))
      .unionAll(frames('agent_session_progress_event_archive')).orderBy('created_at', 'desc').orderBy('id', 'desc')
      .limit(1).executeTakeFirst()
    const frame = latest?.event_payload as { phase?: string; status?: string } | undefined
    if (frame && (frame.phase !== 'started' || frame.status !== 'running')) {
      if (progress) progress.delivered = Promise.resolve()
      return
    }
    // A prior delivery may precede the very heartbeat being closed. The writer
    // deduplicates identical keys, so bind this closure to that open frame.
    await emitChatWorkingStateEvent({ ...input, toolName: 'chat_reply_delivered', presentationScope: 'primary',
      ...(latest ? { progressKey: `close:${latest.id}` } : {}),
      phase: 'completed', status: 'complete', detail: 'The assistant reply is persisted and visible.' })
  } catch (error) {
    console.warn('chat_terminal_progress_failed', { run_ref_hash: hashText(input.runId),
      error_name: error instanceof Error ? error.name : 'UnknownError' })
  }
}

export interface ChatReplyStreamScope {
  db: Db
  tenantId: string
  threadId: string
  userMessageId: string
  turnId: string
  sessionId: string
  runId: string
  streamId: string
  /** Unicode code points already released, not bytes or UTF-16 units. */
  offset: number
  /**
   * The turn's single legacy guard read. Without it a scope keeps the exact-id read for this event.
   */
  legacyReplyStreamIds?: () => Promise<ReadonlySet<string>>
}

/**
 * Reply rows before the 2026-10-27 progress-event cutover (564666d465) live in
 * `agent_session_pending_event` with the same `chat.reply.stream:<run>:<stream>:<offset>:<kind>`
 * dedupe key. One session read per turn answers the guard of every answer part; a failed read is
 * retried by the next part instead of being remembered.
 */
export function createChatReplyStreamLegacyLookup(input: {
  db: Db
  tenantId: string
  sessionId: string
}): () => Promise<ReadonlySet<string>> {
  let pending: Promise<ReadonlySet<string>> | undefined
  return () => {
    pending ??= input.db.selectFrom('agent_session_pending_event').select('id')
      .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
      .where('dedupe_key', 'like', 'chat.reply.stream:%')
      .execute()
      .then(rows => new Set(rows.map(row => row.id)))
      .catch(error => { pending = undefined; throw error })
    return pending
  }
}

/**
 * One answer arrives as hundreds of small parts. Each part stays its own replayable row with its
 * own offset, but the rows of one section are written in one multi-row insert instead of one
 * statement per part. A section ends at the next working-state frame (tool step, run end), at a
 * switch between thinking and answer text, at a terminal stream marker, and at the latest after
 * this interval.
 */
const CHAT_REPLY_STREAM_FLUSH_MS = 500
const CHAT_REPLY_STREAM_IDLE_MS = 10 * 60_000

interface PendingChatReplyPart {
  id: string
  kind: 'reply_delta' | 'reply_stream_interrupted' | 'reply_stream_replaced' | 'reasoning_delta'
  streamId: string
  offset: number
  payload: Record<string, unknown>
  createdAt: Date
}

interface ChatReplyStreamBuffer {
  db: Db
  tenantId: string
  threadId: string
  sessionId: string
  turnId: string
  runId: string
  parts: PendingChatReplyPart[]
  /** Durable identity already accepted for this turn, buffered or committed. */
  seen: Set<string>
  timer: ReturnType<typeof setTimeout> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  chain: Promise<void>
  failure: unknown
}

const chatReplyStreamBuffers = new Map<string, ChatReplyStreamBuffer>()

function chatReplyStreamBufferKey(scope: { tenantId: string; turnId: string; runId: string }): string {
  return JSON.stringify([scope.tenantId, scope.turnId, scope.runId])
}

async function drainChatReplyStreamBuffer(key: string): Promise<void> {
  const buffer = chatReplyStreamBuffers.get(key)
  if (!buffer) return
  if (buffer.timer) { clearTimeout(buffer.timer); buffer.timer = null }
  const parts = buffer.parts.splice(0, buffer.parts.length)
  if (!parts.length) return
  try {
    await buffer.db.insertInto('agent_session_progress_event').values(parts.map(part => ({
      id: part.id,
      tenant_id: buffer.tenantId, session_id: buffer.sessionId,
      event_type: 'chat.progress',
      dedupe_key: `chat.reply.stream:${buffer.runId}:${part.streamId}:${part.offset}:${part.kind}`,
      merge_key: 'chat.reply.stream', event_payload: part.payload, created_at: part.createdAt,
      // UI output is never pending runtime input: all runtime pending reads require processed_at NULL.
      // SSE replay deliberately reads these processed rows, independently of runtime consumption.
      processed_at: part.createdAt,
    }))).onConflict(conflict => conflict.column('id').doNothing())
      .returning(sql`pg_notify(${CHAT_MESSAGE_WAKE_CHANNEL}, ${JSON.stringify({ event_type: 'chat.progress',
        tenant_id: buffer.tenantId, thread_id: buffer.threadId, session_id: buffer.sessionId,
        run_id: buffer.runId })})`.as('wake')).execute()
  } catch (error) {
    // A lost receipt need not mean a lost INSERT. Only an exact, durable marker
    // can discharge the uncertainty for this atomic batch.
    const marker = parts.find(part => part.kind === 'reply_stream_replaced')
    if (marker && await confirmedReplyWithdrawal(buffer.db, marker.id, marker.payload).catch(() => false)) return
    // A section that never committed was never replayable either. The next part and the run end
    // surface the failure instead of retrying text the provider has already moved past.
    for (const part of parts) buffer.seen.delete(part.id)
    buffer.failure = error
  }
}

async function flushChatReplyStreamBuffer(key: string): Promise<void> {
  const buffer = chatReplyStreamBuffers.get(key)
  if (!buffer) return
  const flushed = buffer.chain.then(() => drainChatReplyStreamBuffer(key))
  buffer.chain = flushed.catch(() => undefined)
  await flushed
  const current = chatReplyStreamBuffers.get(key)
  if (current && current.parts.length === 0 && !current.timer) {
    // Keep the accepted identities for the rest of the turn, but do not hold an idle buffer forever.
    if (current.idleTimer) clearTimeout(current.idleTimer)
    current.idleTimer = setTimeout(() => {
      const idle = chatReplyStreamBuffers.get(key)
      if (idle && idle.parts.length === 0 && !idle.timer) chatReplyStreamBuffers.delete(key)
    }, CHAT_REPLY_STREAM_IDLE_MS)
    current.idleTimer.unref?.()
  }
}

/** Stores everything buffered for one run (or one turn) before the next section is written. */
export async function flushChatReplyStreamBuffers(scope: {
  tenantId: string
  runId: string
  turnId?: string | null
}): Promise<void> {
  const keys: string[] = []
  for (const [key, buffer] of chatReplyStreamBuffers) {
    if (buffer.tenantId !== scope.tenantId || buffer.runId !== scope.runId) continue
    if (scope.turnId && buffer.turnId !== scope.turnId) continue
    keys.push(key)
  }
  await Promise.all(keys.map(key => flushChatReplyStreamBuffer(key)))
}

async function publishChatReplyStreamEvent(
  params: ChatReplyStreamScope,
  kind: 'reply_delta' | 'reply_stream_interrupted' | 'reply_stream_replaced' | 'reasoning_delta',
  content?: string
): Promise<boolean> {
  if (!Number.isSafeInteger(params.offset) || params.offset < 0 ||
      [params.tenantId, params.threadId, params.userMessageId, params.turnId, params.sessionId,
        params.runId, params.streamId].some(value => !value.trim())) throw new Error('Invalid Chat reply stream scope')
  const now = new Date()
  const payload = { kind, tenant_id: params.tenantId, thread_id: params.threadId,
    user_message_id: params.userMessageId, chat_turn_id: params.turnId, session_id: params.sessionId,
    run_id: params.runId, stream_id: params.streamId, offset: params.offset,
    ...(content === undefined ? { stream_partial: params.offset > 0 } : { content }) }
  const eventId = runtimeEventDedupId('chat.reply.stream', params.tenantId, params.turnId, params.runId,
    params.streamId, String(params.offset), kind)
  // A resumed stream may already have committed this exact output before the storage cutover. The
  // turn hands in one memoized session read, so this guard costs no query per part.
  const legacyIds = params.legacyReplyStreamIds
    ? await params.legacyReplyStreamIds()
    : new Set((await params.db.selectFrom('agent_session_pending_event').select('id')
      .where('tenant_id', '=', params.tenantId).where('session_id', '=', params.sessionId)
      .where('id', '=', eventId).execute()).map(row => row.id))
  if (legacyIds.has(eventId)) return false
  const key = chatReplyStreamBufferKey(params)
  let buffer = chatReplyStreamBuffers.get(key)
  if (!buffer) {
    buffer = { db: params.db, tenantId: params.tenantId, threadId: params.threadId,
      sessionId: params.sessionId, turnId: params.turnId, runId: params.runId,
      parts: [], seen: new Set(), timer: null, idleTimer: null, chain: Promise.resolve(), failure: null }
    chatReplyStreamBuffers.set(key, buffer)
  }
  if (buffer.failure) throw buffer.failure
  if (buffer.seen.has(eventId)) return false
  const terminal = kind === 'reply_stream_interrupted' || kind === 'reply_stream_replaced'
  // Thinking and answer text are separate sections: the row order of a section never mixes them.
  if (!terminal && buffer.parts.length && buffer.parts[buffer.parts.length - 1]!.kind !== kind) {
    await flushChatReplyStreamBuffer(key)
    if (buffer.failure) throw buffer.failure
  }
  buffer.seen.add(eventId)
  buffer.parts.push({ id: eventId, kind, streamId: params.streamId, offset: params.offset,
    payload, createdAt: now })
  if (terminal) {
    await flushChatReplyStreamBuffer(key)
    if (buffer.failure) throw buffer.failure
    return true
  }
  if (!buffer.timer) {
    buffer.timer = setTimeout(() => { void flushChatReplyStreamBuffer(key) }, CHAT_REPLY_STREAM_FLUSH_MS)
    buffer.timer.unref?.()
  }
  return true
}

/** Only safe, public answer text released by the canonical Chat producer may call this. */
export async function emitChatReplyDelta(params: ChatReplyStreamScope & { content: string }): Promise<boolean> {
  if (typeof params.content !== 'string') throw new Error('Chat reply delta must be public text')
  if (!params.content) return false
  const written = await publishChatReplyStreamEvent(params, 'reply_delta', params.content)
  if (written && !params.db.isTransaction) markLogolyticsChatFirstText(params.turnId)
  return written
}

export async function emitChatReplyStreamInterrupted(params: ChatReplyStreamScope): Promise<boolean> {
  return publishChatReplyStreamEvent(params, 'reply_stream_interrupted')
}

/** Thinking text as it arrives. Never answer text, never a first-text measurement. */
export async function emitChatReasoningDelta(params: ChatReplyStreamScope & { content: string }): Promise<boolean> {
  if (typeof params.content !== 'string') throw new Error('Chat reasoning delta must be text')
  if (!params.content) return false
  return publishChatReplyStreamEvent(params, 'reasoning_delta', params.content)
}

export async function emitChatReplyStreamReplaced(params: ChatReplyStreamScope): Promise<boolean> {
  return publishChatReplyStreamEvent(params, 'reply_stream_replaced')
}

export function capabilityGraphSnapshotIdFromContext(context: any): string | null {
  const manifest = context?.tool_broker_manifest
  const snapshotRef =
    manifest && typeof manifest === 'object' && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>).snapshot_ref
      : null
  if (!snapshotRef || typeof snapshotRef !== 'object' || Array.isArray(snapshotRef)) return null
  const id = (snapshotRef as Record<string, unknown>).id
  return typeof id === 'string' && id.trim() ? id : null
}

export async function persistRuntimeContextBlock(params: {
  db: Db
  id?: string
  sessionId: string
  tenantId: string
  blockType: string
  content: string
  metadata: Record<string, unknown>
}) {
  let insert = params.db
    .insertInto('agent_session_context_block')
    .values({
      id: params.id ?? crypto.randomUUID(),
      session_id: params.sessionId,
      tenant_id: params.tenantId,
      block_type: params.blockType,
      generation: 0,
      content: params.content.slice(0, 16_000),
      metadata: params.metadata,
      created_at: new Date(),
    })
  if (params.id) insert = insert.onConflict(conflict => conflict.column('id').doNothing())
  await insert.execute()
}

const TASK_MUTATION_REPAIR_TOOLS = new Set(['task_create', 'task_subtask_create'])

function uuidOrNull(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function repairRecordFromParsedToolError(
  error: ParsedToolError | null
): Record<string, unknown> | null {
  return recordOrNull(recordOrNull(error?.detected)?.repair)
}

export async function leaveSystemComment(params: {
  db: Db
  task: CanonicalAgentContextBundle['task']
  tenantId: string
  agentId: string
  body: string
}): Promise<void> {
  try {
    const now = new Date()
    const created = await params.db
      .insertInto('task_comment')
      .values({
        id: crypto.randomUUID(),
        task_id: params.task.id,
        tenant_id: params.tenantId,
        parent_comment_id: null,
        body: params.body.trim(),
        author_user_profile_id: null,
        author_agent_id: params.agentId,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    const requesterUserProfileId =
      params.task.created_by_user_profile_id || params.task.assignee_user_profile_id || null
    if (requesterUserProfileId) {
      await params.db
        .insertInto('task_comment_mention')
        .values({
          id: crypto.randomUUID(),
          tenant_id: params.tenantId,
          task_comment_id: created.id,
          mentioned_user_profile_id: requesterUserProfileId,
          mentioned_agent_id: null,
          created_at: now,
        })
        .execute()
    }

    publishTaskRealtimeEvent({
      tenantId: params.tenantId,
      taskId: params.task.id,
      kind: 'task.comment.created',
      source: 'version_c.loop.system_fallback_comment',
      payload: {
        comment_id: created.id,
        system_fallback: true,
      },
    })
  } catch {
    // Best-effort escalation note; do not let comment persistence hide the original failure.
  }
}

export const HEADLESS_TASK_MODEL_UNAVAILABLE_NOTE =
  '⚠️ SARA kann diese Aufgabe nicht ausführen: Für diesen Workspace ist kein Standard-KI-Modell konfiguriert. Bitte ein Modell unter Einstellungen > AI Runtime festlegen.'

export async function reportHeadlessTaskModelUnavailable(params: {
  db: Db
  context: Pick<CanonicalAgentContextBundle, 'task' | 'comments'>
  tenantId: string
  agentId: string
}): Promise<void> {
  // A failed model lookup may be retried. Keep the Task-visible refusal to one comment.
  if (
    params.context.comments.some(
      (comment) =>
        comment.author_agent_id === params.agentId &&
        comment.body === HEADLESS_TASK_MODEL_UNAVAILABLE_NOTE
    )
  ) {
    return
  }
  await leaveSystemComment({
    db: params.db,
    task: params.context.task,
    tenantId: params.tenantId,
    agentId: params.agentId,
    body: HEADLESS_TASK_MODEL_UNAVAILABLE_NOTE,
  })
}

export function buildChoreOriginSessionWakePatch(input: {
  status: string
  nextRecheckAt: Date | null
  activeRunId: string | null
  lockStatus: SessionRecord['lock_status']
  now: Date
}) {
  const abortive = input.status === 'cancelled' || input.status === 'paused'
  return {
    next_recheck_at: abortive
      ? input.nextRecheckAt
      : input.nextRecheckAt && input.nextRecheckAt < input.now
        ? input.nextRecheckAt
        : input.now,
    lock_status: input.activeRunId ? input.lockStatus : 'idle',
    // A completed Chore can arrive after its origin run terminalized. Keep cancellation and
    // pause authoritative, but give other closed sessions a runnable successor envelope.
    ...(['done', 'failed', 'escalated'].includes(input.status)
      ? {
          status: 'yielding',
          decision_state: 'wake_successor_pending',
          awaiting_input: false,
        }
      : {}),
    updated_at: input.now,
  }
}

export async function finalizeChoreState(params: {
  db: Db
  chore: any
  outcome: 'done' | 'failed'
  resultJson?: unknown | null
  errorJson?: unknown | null
  runId: string
  sessionId: string
}): Promise<void> {
  const now = new Date()
  const originSessionId = params.chore?.origin_session_id ?? null
  const choreUpdate: Record<string, unknown> = {
    status: params.outcome,
    completed_at: now,
    updated_at: now,
  }
  if (params.outcome === 'done') {
    choreUpdate.result_json = params.resultJson ?? params.chore.result_json ?? null
    choreUpdate.error_json = null
  } else {
    choreUpdate.error_json = params.errorJson ??
      params.chore.error_json ?? {
        message: 'AI chore failed',
      }
  }

  await params.db.transaction().execute(async (trx) => {
    const originSession = originSessionId
      ? await withLoopLifecycleRepositoryScope(trx, params.chore.tenant_id, scope => loopSessionRepository.lockAgentSession(scope, originSessionId!))
      : null

    const lockedChore = await trx
      .selectFrom('ai_chore')
      .selectAll()
      .where('tenant_id', '=', params.chore.tenant_id)
      .where('id', '=', params.chore.id)
      .forUpdate()
      .executeTakeFirstOrThrow()
    if ((lockedChore.origin_session_id ?? null) !== originSessionId) {
      throw new Error(`AI chore ${params.chore.id} changed its origin session.`)
    }

    await trx
      .updateTable('ai_chore')
      .set(choreUpdate)
      .where('tenant_id', '=', params.chore.tenant_id)
      .where('id', '=', params.chore.id)
      .execute()

    if (!originSessionId || !originSession) return

    const dedupeKey = `ai_chore:${params.chore.id}:${params.outcome}`
    const existingCause = await trx
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', params.chore.tenant_id)
      .where('session_id', '=', originSessionId)
      .where('dedupe_key', '=', dedupeKey)
      .executeTakeFirst()
    if (existingCause) return

    const causeId = crypto.randomUUID()
    const eventType = `ai_chore.${params.outcome}`
    await trx
      .insertInto('agent_session_pending_event')
      .values({
        id: causeId,
        session_id: originSessionId,
        tenant_id: params.chore.tenant_id,
        event_type: eventType,
        dedupe_key: dedupeKey,
        merge_key: eventType,
        event_payload: withSessionWakeCause(
          {
            chore_id: lockedChore.id,
            chore_title: lockedChore.title,
            outcome: params.outcome,
            result_json: params.resultJson ?? lockedChore.result_json ?? null,
            error_json: params.errorJson ?? lockedChore.error_json ?? null,
            origin_source_type: lockedChore.origin_source_type ?? null,
            origin_source_id: lockedChore.origin_source_id ?? null,
            origin_message_id: lockedChore.origin_message_id ?? null,
          },
          {
            causeId,
            tenantId: params.chore.tenant_id,
            sessionId: originSessionId,
            sourceRunId: params.runId,
            reason: eventType,
            availableAt: now,
          }
        ),
        created_at: now,
        processed_at: null,
      })
      .execute()

    await withLoopLifecycleRepositoryScope(trx, params.chore.tenant_id, scope => loopSessionRepository.loopLifecycleSetChoreWake(scope, originSessionId!, buildChoreOriginSessionWakePatch({
          status: originSession.status,
          nextRecheckAt: originSession.next_recheck_at,
          activeRunId: originSession.active_run_id,
          lockStatus: originSession.lock_status,
          now,
        })))
  })
}

export async function markChoreInProgress(params: { db: Db; chore: any }): Promise<void> {
  if (String(params.chore?.status ?? '') !== 'pending') {
    return
  }

  const now = new Date()
  await params.db
    .updateTable('ai_chore')
    .set({
      status: 'in_progress',
      updated_at: now,
    })
    .where('tenant_id', '=', params.chore.tenant_id)
    .where('id', '=', params.chore.id)
    .where('status', '=', 'pending')
    .execute()
}

export function buildPromptHash(systemPrompt: string): string {
  return hashText(systemPrompt)
}

export function buildToolScopeHash(
  context: CanonicalAgentContextBundle,
  sourceAdapter: CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>,
  // Callers that already have the tool list (e.g. because they also need
  // `buildToolScopeSnapshot`'s output) pass it in so `getToolDefinitions` --
  // which re-derives every tool's schema -- isn't run a second time for the
  // same turn. Defaulted so existing call sites are unaffected.
  toolDefinitions: NativeToolDefinition[] = sourceAdapter.getToolDefinitions(context)
): string {
  return hashText(
    JSON.stringify(
      toolDefinitions.map((tool) => ({
        name: tool.name,
        description: tool.description,
      }))
    )
  )
}

function buildWithheldToolRecord(
  context: CanonicalAgentContextBundle,
  sourceAdapter: CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>
): Record<string, unknown> {
  const chatProbes = (context as any).chat_capabilities?.capabilityProbeReports
  const taskProbe = context.tool_capabilities?.publicWebSearchReadiness
  const memoryProbe = context.tool_capabilities?.memoryFirewallReadiness
  const probes = [
    ...(Array.isArray(chatProbes) ? chatProbes : []),
    ...(taskProbe && typeof taskProbe === 'object' ? [taskProbe] : []),
    ...(memoryProbe ? [memoryProbe] : []),
  ]
  return buildWithheldToolScopeRecord(sourceAdapter.getWithheldTools?.(context) ?? [], probes)
}

export function buildToolScopeSnapshot(
  context: CanonicalAgentContextBundle,
  sourceAdapter: CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>,
  toolDefinitions: NativeToolDefinition[] = sourceAdapter.getToolDefinitions(context)
): Record<string, unknown> {
  return {
    schema: 'canonical_agent_tool_scope_snapshot.v1',
    source_type: sourceAdapter.sourceType,
    ...(sourceAdapter.sourceType === 'task' && context.effectiveAiPolicy
      ? { effective_ai_policy_id: context.effectiveAiPolicy.id }
      : {}),
    ...buildWithheldToolRecord(context, sourceAdapter),
    ...(sourceAdapter.getRunSnapshotFields?.(context) ?? {}),
    tools: toolDefinitions.map((tool) => {
      const isResearchResultSubmission =
        sourceAdapter.sourceType === 'research' && tool.name === RESEARCH_RESULT_SUBMIT_TOOL_NAME
      const registryEntry = isResearchResultSubmission
        ? null
        : getCanonicalAgentToolRegistryEntry(tool.name as ExposedCanonicalAgentToolName)
      return {
        name: tool.name,
        description: tool.description,
        status: 'available',
        schema_hash: hashText(JSON.stringify(tool.inputSchema ?? {})),
        handler_kind: registryEntry?.handlerKind ?? 'canonical_agent_native',
        coreengine_intent: registryEntry?.coreEngineIntent ?? null,
        aliases: registryEntry?.aliases ?? [],
        scopes: registryEntry?.scopes ?? ['research'],
        side_effects: registryEntry?.metadata.side_effects ?? true,
        concurrency_class: registryEntry?.metadata.concurrency_class ?? 'mutation',
      }
    }),
  }
}

async function loadSessionRow(
  db: Db,
  tenantId: string,
  sourceEntityId: string | null | undefined,
  agentId: string,
  sessionType: AgentLoopSessionType,
  sourceEntityType: AgentLoopSourceEntityType
): Promise<SessionRecordWithFailureFingerprint | null> {
  if (!sourceEntityId) {
    return null
  }
  const row = await withLoopLifecycleRepositoryScope(db, tenantId, scope => loopSessionRepository.loopLifecycleReadSourceSession(scope, { sourceEntityId, agentId, sessionType, sourceEntityType, loopVersion: VERSION_ID }))
  return row ?? null
}

/** Share dispatchNext's session mutex; inspect turns only after acquiring it, without
 * taking a turn lock in the inverse order of claimRun's turn -> session locks. */
async function lockBackgroundChatAdmission(
  db: Db,
  input: AgentLoopRunInput,
  sessionId: string,
  threadId: string,
  bootstrap?: SessionRecord
): Promise<void> {
  const locked = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope =>
    loopSessionRepository.loopLifecycleLockBackgroundChatAdmission(scope, {
      sessionId, threadId, agentId: input.agentId, loopVersion: VERSION_ID,
      bootstrap: bootstrap ? { sessionVersion: bootstrap.session_version, updatedAt: bootstrap.updated_at } : undefined,
    }))
  if (!locked) throw new StaleScheduledWakeClaimError()
  // A separate statement sees a dispatch committed while the mutex acquisition waited.
  const foreground = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope => findForegroundTurn(scope, threadId))
  if (foreground) throw new StaleScheduledWakeClaimError()
  if (locked.active_run_id) {
    const active = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope => loopSessionRepository.getAgentSessionRunInSession(scope, sessionId, locked.active_run_id!))
    if (!active?.finished_at) throw new StaleScheduledWakeClaimError()
  }
}

export async function ensureSessionRow(
  db: Db,
  input: AgentLoopRunInput,
  context: CanonicalAgentContextBundle,
  systemPrompt: string,
  modelId: string | null,
  sourceRuntime: SourceRuntimeDescriptor,
  sourceAdapter: CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>,
  toolDefinitions: NativeToolDefinition[] = sourceAdapter.getToolDefinitions(context)
): Promise<{ session: SessionRecord; previousSnapshotAt: Date | null; created: boolean }> {
  const claim = input.scheduledWakeClaim
  const scheduledTaskDueSource = input.scheduledWakeClaim?.taskDueSource
  if (
    claim?.causeId &&
    !scheduledTaskDueSource &&
    sourceRuntime.sourceType === 'task' &&
    sourceRuntime.sessionType === 'task' &&
    sourceRuntime.sourceEntityType === 'task' &&
    sourceRuntime.sourceEntityId === input.taskId
  ) {
    // Old published Task-due jobs carry a cause ID but no immutable source pin. A cause row's
    // event type is immutable, so classify it even after processing: stale Task-due jobs must
    // not fall through to the legacy session-only CAS. Human and timer causes keep their
    // existing admission path.
    const cause = await db
      .selectFrom('agent_session_pending_event')
      .select('event_type')
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', claim.sessionId)
      .where('id', '=', claim.causeId)
      .executeTakeFirst()
    if (cause?.event_type === 'session.task_due_wake') {
      throw new StaleScheduledWakeClaimError()
    }
  }
  if (scheduledTaskDueSource) {
    const claim = input.scheduledWakeClaim!
    if (
      sourceRuntime.sessionType !== 'task' ||
      sourceRuntime.sourceEntityType !== 'task' ||
      sourceRuntime.sourceEntityId !== scheduledTaskDueSource.taskId ||
      input.taskId !== scheduledTaskDueSource.taskId ||
      !claim.causeId
    ) {
      throw new StaleScheduledWakeClaimError()
    }
    return db.transaction().execute(async (trx) => {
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
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', scheduledTaskDueSource.taskId)
        .forUpdate()
        .executeTakeFirst()
      const mandate = task
        ? await trx
            .selectFrom('task_responsibility_mandate')
            .select(sql<string>`mandate_version::text`.as('mandate_version'))
            .where('tenant_id', '=', input.tenantId)
            .where('task_id', '=', task.id)
            .forUpdate()
            .executeTakeFirst()
        : undefined
      const session = await withLoopLifecycleRepositoryScope(trx, input.tenantId, scope => loopSessionRepository.lockAgentSession(scope, claim.sessionId))
      const pendingCause = await trx
        .selectFrom('agent_session_pending_event')
        .select(['id', 'event_type', 'event_payload'])
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', '=', claim.sessionId)
        .where('id', '=', claim.causeId)
        .where('processed_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      const currentSource = task
        ? {
            taskId: task.id,
            dueDateToken: task.due_date_token,
            assignmentVersion: task.assignment_version,
            mandateVersion: mandate?.mandate_version ?? null,
            taskUpdatedAtToken: task.task_updated_at_token,
          }
        : null
      if (
        !task ||
        !currentSource ||
        task.deleted_at !== null ||
        task.status === 'done' ||
        task.status === 'cancelled' ||
        task.control_state !== 'active' ||
        task.assigned_agent_id !== input.agentId ||
        task.agent_loop_version !== VERSION_ID ||
        !task.due_date_token ||
        currentSource.dueDateToken !== scheduledTaskDueSource.dueDateToken ||
        currentSource.assignmentVersion !== scheduledTaskDueSource.assignmentVersion ||
        currentSource.mandateVersion !== scheduledTaskDueSource.mandateVersion ||
        currentSource.taskUpdatedAtToken !== scheduledTaskDueSource.taskUpdatedAtToken ||
        !session ||
        session.session_type !== 'task' ||
        session.source_entity_type !== 'task' ||
        session.source_entity_id !== task.id ||
        session.agent_id !== input.agentId ||
        session.agent_loop_version !== VERSION_ID ||
        !pendingCause ||
        pendingCause.event_type !== 'session.task_due_wake' ||
        !isRecord(pendingCause.event_payload) ||
        !taskDueWakeSourceMatches(pendingCause.event_payload, scheduledTaskDueSource)
      ) {
        throw new StaleScheduledWakeClaimError()
      }

      // Keep Task→Mandate→Session→Pending locks through the existing session CAS. The private
      // helper avoids re-running the public legacy-claim classifier after this pin was validated.
      return ensureSessionRowWithSessionCas(
        trx as unknown as Db,
        input,
        context,
        systemPrompt,
        modelId,
        sourceRuntime,
        sourceAdapter,
        toolDefinitions
      )
    })
  }

  if (sourceRuntime.sourceType === 'chat' && !input.chatTurnId && input.scheduledWakeClaim) {
    const admit = async (writer: Db) => {
      await lockBackgroundChatAdmission(writer, input, input.scheduledWakeClaim!.sessionId,
        sourceRuntime.sourceEntityId || context.task.id)
      return ensureSessionRowWithSessionCas(writer, input, context, systemPrompt, modelId,
        sourceRuntime, sourceAdapter, toolDefinitions)
    }
    return db.isTransaction ? admit(db) : db.transaction().execute(trx => admit(trx as unknown as Db))
  }
  return ensureSessionRowWithSessionCas(
    db,
    input,
    context,
    systemPrompt,
    modelId,
    sourceRuntime,
    sourceAdapter,
    toolDefinitions
  )
}

async function ensureSessionRowWithSessionCas(
  db: Db,
  input: AgentLoopRunInput,
  context: CanonicalAgentContextBundle,
  systemPrompt: string,
  modelId: string | null,
  sourceRuntime: SourceRuntimeDescriptor,
  sourceAdapter: CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>,
  toolDefinitions: NativeToolDefinition[]
): Promise<{ session: SessionRecord; previousSnapshotAt: Date | null; created: boolean }> {
  const now = new Date()
  const sourceEntityId = sourceRuntime.sourceEntityId || context.task.id
  if (sourceRuntime.sourceType === 'chat' && input.agentSessionId && !input.scheduledWakeClaim) {
    const routed = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope => loopSessionRepository.loopLifecycleReadRoutedChatSession(scope, input.agentSessionId!, sourceEntityId, input.agentId, VERSION_ID))
    if (!routed) {
      throw new Error(
        `CHAT_TURN_SESSION_MISSING: could not load routed chat session ${input.agentSessionId}`
      )
    }
    const recovered = await resetTerminalChatSessionForNextRun({
      db,
      tenantId: input.tenantId,
      session: routed as SessionRecord,
      now,
    })
    return {
      session: recovered,
      previousSnapshotAt: routed.last_task_snapshot_at,
      created: false,
    }
  }
  const loadedExisting = input.scheduledWakeClaim
    ? await withLoopLifecycleRepositoryScope(db, input.tenantId, scope => loopSessionRepository.getAgentSession(scope, input.scheduledWakeClaim!.sessionId))
    : await loadSessionRow(
        db,
        input.tenantId,
        sourceEntityId,
        input.agentId,
        sourceRuntime.sessionType,
        sourceRuntime.sourceEntityType
      )
  const existing =
    loadedExisting && sourceRuntime.sourceType === 'chat' && !input.scheduledWakeClaim
      ? await resetTerminalChatSessionForNextRun({
          db,
          tenantId: input.tenantId,
          session: loadedExisting,
          now,
        })
      : loadedExisting
  const reenterFailedTaskSession = Boolean(
    existing &&
    !input.scheduledWakeClaim &&
    sourceRuntime.sourceType === 'task' &&
    sourceRuntime.sessionType === 'task' &&
    sourceRuntime.sourceEntityType === 'task' &&
    sourceRuntime.sourceEntityId === context.task.id &&
    input.taskId === context.task.id &&
    existing.status === 'failed' &&
    existing.decision_state !== 'cancelled_by_user' &&
    hasNewTaskSnapshot(existing, context)
  )
  const reusableExisting =
    existing &&
    (sourceRuntime.sourceType === 'chat' ||
      !isTerminalChatSessionRecord(existing) ||
      reenterFailedTaskSession)
      ? existing
      : null
  if (input.scheduledWakeClaim && !reusableExisting) {
    throw new StaleScheduledWakeClaimError()
  }
  if (
    existing &&
    sourceRuntime.sourceType === 'task' &&
    isTerminalChatSessionRecord(existing) &&
    !reenterFailedTaskSession
  ) {
    throw new Error(
      `TASK_SESSION_REENTRY_NOT_AUTHORIZED: terminal session ${existing.id} has no new task snapshot`
    )
  }
  if (input.saraDecisionResume && reusableExisting?.active_run_id === input.saraDecisionResume.askingRunId) {
    return { session: reusableExisting as SessionRecord, previousSnapshotAt: reusableExisting.last_task_snapshot_at, created: false }
  }
  if (reusableExisting) {
    const previousSnapshotAt = reusableExisting.last_task_snapshot_at
    const updated = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope => loopSessionRepository.loopLifecycleReuseSession(scope, input, reusableExisting, sourceRuntime, sourceEntityId, reenterFailedTaskSession, context.task, {
        status: 'active',
        decision_state:
          sourceRuntime.sourceType === 'chat' || reenterFailedTaskSession
            ? null
            : reusableExisting.decision_state,
        awaiting_input: false,
        last_prompt_hash: buildPromptHash(systemPrompt),
        lock_status: 'processing',
        active_run_id: null,
        lock_acquired_at: now,
        lock_expires_at: null,
        next_recheck_at: null,
        failure_fingerprint:
          sourceRuntime.sourceType === 'chat' || reenterFailedTaskSession
            ? null
            : reusableExisting.failure_fingerprint,
        consecutive_failures:
          sourceRuntime.sourceType === 'chat' || reenterFailedTaskSession
            ? 0
            : reusableExisting.consecutive_failures,
        last_forced_yield_reason:
          sourceRuntime.sourceType === 'chat' || reenterFailedTaskSession
            ? null
            : reusableExisting.last_forced_yield_reason,
        // This FK references taskslab_policy, not the separate ai_policy authority.
        policy_id: context.policy?.id ?? null,
        model_id: modelId ?? reusableExisting.model_id ?? null,
        last_task_snapshot_hash: buildTaskSnapshotHash(context),
        last_task_snapshot_at: context.task.updated_at,
        updated_at: now,
        ...(input.scheduledWakeClaim || reenterFailedTaskSession
          ? { session_version: reusableExisting.session_version + 1 }
          : {}),
      }))
    if (!updated) {
      if (input.scheduledWakeClaim) throw new StaleScheduledWakeClaimError()
      throw new Error(
        `${reenterFailedTaskSession ? 'TASK' : 'CHAT'}_SESSION_REUSE_UPDATE_EMPTY: could not reset session ${reusableExisting.id} for ${sourceRuntime.sourceEntityType}:${sourceEntityId}`
      )
    }
    return {
      session: updated as SessionRecord,
      previousSnapshotAt,
      created: false,
    }
  }

  const session = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope => loopSessionRepository.loopLifecycleInsertSession(scope, {
      id: crypto.randomUUID(),
      session_type: sourceRuntime.sessionType,
      source_entity_type: sourceRuntime.sourceEntityType,
      source_entity_id: sourceEntityId,
      agent_id: input.agentId,
      agent_loop_version: VERSION_ID,
      policy_id: context.policy?.id ?? null,
      model_id: modelId,
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      last_prompt_hash: buildPromptHash(systemPrompt),
      last_action_log_id: null,
      next_recheck_at: null,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: null,
      lock_acquired_at: now,
      lock_expires_at: null,
      last_task_snapshot_hash: hashText(
        JSON.stringify({
          task: context.task.id,
          updated_at: context.task.updated_at.toISOString(),
          subtasks: context.subtasks.map((item) => item.id),
          comments: context.comments.map((item) => item.id),
          results: context.results.map((item) => item.id),
        })
      ),
      last_task_snapshot_at: context.task.updated_at,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      last_compacted_at: null,
      failure_fingerprint: null,
      consecutive_failures: 0,
      last_forced_yield_reason: null,
      active_tool_scope_hash: buildToolScopeHash(context, sourceAdapter, toolDefinitions),
      focus_subtask_id: context.latestSession?.focus_subtask_id ?? null,
      focus_subtask_title: context.latestSession?.focus_subtask_title ?? null,
      created_at: now,
      updated_at: now,
    }))
  if (!session) {
    throw new Error(
      `CHAT_SESSION_CREATE_EMPTY: could not create session for ${sourceRuntime.sourceEntityType}:${sourceEntityId}`
    )
  }
  return {
    session: session as SessionRecord,
    previousSnapshotAt: null,
    created: true,
  }
}

interface LeasedRunRecordInput {
  runId: string
  tenantId: string
  sessionId: string
  runType: string
  decisionStateBefore: string | null
  promptHash: string | null
  policyId: string | null
  modelId: string | null
  toolScopeHash: string
  toolScopeSnapshot: Record<string, unknown>
  provenanceEventId?: string | null
  taskProvenance?: { taskId: string; createdAt: Date; agentId: string }
  continuationProvenance?: {
    eventId: string
    threadId: string
    sourceMessageId: string
    requestedByUserId: string
  }
  chatTurnId?: string | null
  ingressEnvironment?: AgentLoopRunInput['ingressEnvironment']
  ingressReleaseSha?: string | null
  workerEnvironment?: AgentLoopRunInput['workerEnvironment']
  workerReleaseSha?: string | null
  requireDurableLease?: boolean
  now: Date
}

/** One applied-column/lease writer shared by provider runs and zero-provider delivery receipts. */
async function insertLeasedRunRecord(db: Db, input: LeasedRunRecordInput): Promise<RunRecord> {
  const { now, runId } = input
  const lease = new RunLeaseService(db).newLease(runId, now)
  // E08 Phase B. The lease triple is persisted when — and only when — the durability gate says the
  // three `agent_session_run.lease_*` columns are applied and activation is on. Naming them
  // otherwise raises 42703 on the creation of every run, which is precisely the failure that took
  // the AI-employee product down for three days (TD-034) and caused the 2026-08-17 withdrawal.
  //
  // The triple is attached to the returned `RunRecord` either way, because the opt-in CoreEngine
  // authority takes it as a typed argument. What this flag decides is whether it also fences
  // anything durable.
  const durableLeaseColumns = (await isAgentRuntimeDurabilityReady({ db }))
    ? {
        lease_owner: lease.owner,
        lease_expires_at: lease.expiresAt,
        lease_generation: lease.generation,
      }
    : {}
  if (input.requireDurableLease && !durableLeaseColumns.lease_owner) {
    throw new RunLeaseLostError(runId)
  }
  // Consume the transport-only marker in the SAME statement as the durable snapshot insert.
  // No extra round trip before the model, and a crash cannot lose the provenance between writes.
  // Feedback publication locks turn -> event. Acquire the INSERT's existing FK lock before
  // consuming the event too, otherwise its UPDATE -> FK check can deadlock with feedback.
  const snapshot = initializeRunReadHistory(input.toolScopeSnapshot)
  const toolScopeSnapshot = loopSessionRepository.loopLifecycleToolScopeSnapshot(
    { tenantId: input.tenantId }, input, snapshot, now)
  const run = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope =>
    loopSessionRepository.loopLifecycleInsertRun(scope, {
      id: runId,
      session_id: input.sessionId,
      run_type: input.runType,
      execution_mode: 'native',
      agent_loop_version: VERSION_ID,
      decision_state_before: input.decisionStateBefore,
      decision_state_after: null,
      stop_reason: null,
      prompt_hash: input.promptHash,
      policy_id: input.policyId,
      model_id: input.modelId,
      tool_scope_hash: input.toolScopeHash,
      tool_scope_snapshot_json: toolScopeSnapshot,
      action_log_id: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      error_json: null,
      chat_turn_id: input.chatTurnId ?? null,
      ingress_environment: input.ingressEnvironment ?? null,
      ingress_release_sha: input.ingressReleaseSha ?? null,
      last_worker_environment: input.workerEnvironment ?? null,
      last_worker_release_sha: input.workerReleaseSha ?? null,
      started_at: now,
      finished_at: null,
      created_at: now,
      updated_at: now,
      // The only spread in this literal, and the only way a non-applied column can enter this
      // insert. `appliedSchemaBoundary.test.ts` pins both halves: the keys above against the
      // applied column set, and this extension against the readiness gate that guards it.
      ...durableLeaseColumns,
    }, input.provenanceEventId, input.chatTurnId))

  // The in-memory triple. When the gate was open the same three values are now also on the row, so
  // this is a copy rather than the only carrier; when it was closed this is still the only carrier,
  // and it fences nothing. Either way the shape the callers see is identical.
  return {
    ...(run as Omit<RunRecord, 'lease_owner' | 'lease_expires_at' | 'lease_generation'>),
    lease_owner: lease.owner,
    lease_expires_at: lease.expiresAt,
    lease_generation: lease.generation,
  } as RunRecord
}

export async function createRunRecord(
  db: Db,
  input: AgentLoopRunInput,
  session: SessionRecord,
  context: CanonicalAgentContextBundle,
  systemPrompt: string,
  modelId: string | null,
  sourceAdapter: CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>,
  toolDefinitions: NativeToolDefinition[] = sourceAdapter.getToolDefinitions(context),
  contextWindowTokens?: number
): Promise<RunRecord> {
  if (input.saraDecisionResume && input.scheduledWakeClaim?.causeId) {
    const claim = input.scheduledWakeClaim
    const resume = input.saraDecisionResume
    const causeId = input.scheduledWakeClaim.causeId
    return db.transaction().execute(async writer => {
      const scope = loopSessionRepository.agentSessionScope(input.tenantId, writer)
      const current = await loopSessionRepository.lockAgentSession(scope, session.id)
      if (current?.active_run_id !== resume.askingRunId || current.agent_id !== input.agentId ||
          current.session_version !== claim.sessionVersion || current.lock_status !== 'processing' ||
          current.updated_at.toISOString() !== claim.updatedAt || current.next_recheck_at?.toISOString() !== claim.nextRecheckAt)
        throw new StaleScheduledWakeClaimError()
      const lease = new RunLeaseService(writer).newLease(resume.askingRunId, new Date())
      const resumed = await writer.updateTable('agent_session_run')
        .set({ lease_owner: lease.owner, lease_expires_at: lease.expiresAt,
          lease_generation: sql<number>`lease_generation + 1`, finished_at: null,
          stop_reason: null, decision_state_after: null, updated_at: new Date(),
          last_worker_environment: input.workerEnvironment ?? null, last_worker_release_sha: input.workerReleaseSha ?? null })
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', session.id)
        .where('id', '=', resume.askingRunId).where('stop_reason', '=', 'sara_decision_question')
        .where('finished_at', 'is not', null)
        .where(sql<boolean>`EXISTS (SELECT 1 FROM agent_session_pending_event pending
          WHERE pending.tenant_id=agent_session_run.tenant_id AND pending.session_id=agent_session_run.session_id
            AND pending.id=${causeId}::uuid AND pending.processed_at IS NULL AND pending.event_type='wait.resolved'
            AND pending.event_payload->>'sara_decision_notification_id'=${resume.notificationId}
            AND pending.event_payload->>'answer_event_id'=${resume.answerEventId})`)
        .returningAll().executeTakeFirst()
      if (!resumed) throw new StaleScheduledWakeClaimError()
      await writer.updateTable('agent_session').set({ awaiting_input: false, updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId).where('id', '=', session.id).execute()
      return {
        ...resumed,
        // PostgreSQL returns the bigint as text, but runtime lease fences compare a number.
        lease_generation: Number(resumed.lease_generation),
      } as RunRecord
    })
  }
  const insert = async (writer: Db): Promise<RunRecord> => {
    // Allocate started_at only after the task-row admission lock. A contender waiting across the
    // creator's local midnight must belong to the newly admitted day, never the day it queued.
    const now = new Date()
    // Resolve provenance from this turn's committed user message, so queued admission,
    // idempotent HTTP replay and worker restart all use the same durable source.
    const message = input.chatTurnId && session.session_type === 'chat' &&
      session.source_entity_type === 'chat_thread' && session.source_entity_id
      ? await withLoopLifecycleRepositoryScope(writer, input.tenantId, scope =>
          loopSessionRepository.loopLifecycleReadRunMessageProvenance(scope, {
            chatTurnId: input.chatTurnId!, sessionId: session.id, threadId: session.source_entity_id,
          }))
      : undefined
    const origin = message?.message_params?.origin
    const testActor = typeof message?.test_actor === 'string' && CHAT_TEST_ACTOR_PATTERN.test(message.test_actor)
      ? message.test_actor : null
    const run = await insertLeasedRunRecord(writer, {
      runId: crypto.randomUUID(),
      tenantId: input.tenantId,
      sessionId: session.id,
      provenanceEventId: testActor || origin === 'acceptance' || origin === 'lane_test' ? message?.provenance_event_id : null,
      taskProvenance: !input.chatTurnId && session.session_type === 'task' &&
        session.source_entity_type === 'task' && session.source_entity_id === context.task.id &&
        (input.taskId ?? input.sourceEntityId) === context.task.id
        ? { taskId: context.task.id, createdAt: context.task.created_at, agentId: input.agentId }
        : undefined,
      continuationProvenance: !input.chatTurnId && input.chatSourceMessageId && input.requestedByUserId &&
        input.reason === 'scheduled_recheck' && input.scheduledWakeClaim?.causeId &&
        input.scheduledWakeClaim.sessionId === session.id && session.session_type === 'chat' &&
        session.source_entity_type === 'chat_thread' && session.source_entity_id
        ? { eventId: input.scheduledWakeClaim.causeId, threadId: session.source_entity_id,
            sourceMessageId: input.chatSourceMessageId, requestedByUserId: input.requestedByUserId }
        : undefined,
      runType: input.source,
      decisionStateBefore: session.decision_state,
      promptHash: buildPromptHash(systemPrompt),
      policyId: context.policy?.id ?? null,
      modelId,
      toolScopeHash: buildToolScopeHash(context, sourceAdapter, toolDefinitions),
      toolScopeSnapshot: {
        ...buildToolScopeSnapshot(context, sourceAdapter, toolDefinitions),
        ...(contextWindowTokens ? { context_budget: { context_window_tokens: contextWindowTokens } } : {}),
        ...(origin === 'acceptance' || origin === 'lane_test' ? { origin } : {}),
        ...(testActor ? { test_actor: testActor } : {}),
      },
      chatTurnId: input.chatTurnId,
      ingressEnvironment: input.ingressEnvironment,
      ingressReleaseSha: input.ingressReleaseSha,
      workerEnvironment: input.workerEnvironment,
      workerReleaseSha: input.workerReleaseSha,
      now,
    })
    if (!input.chatTurnId && session.session_type === 'task' &&
        session.source_entity_type === 'task' && session.source_entity_id === context.task.id &&
        (input.taskId ?? input.sourceEntityId) === context.task.id && context.run_owner_prompt) {
      const prepared = context.run_owner_prompt
      const pinned = await pinRunOwnerPrompt(writer, {
        tenantId: input.tenantId, sessionId: session.id, runId: run.id, agentId: input.agentId,
        sourceEntityId: context.task.id, profileId: prepared.profileId,
        ownerPrefix: prepared.ownerPrefix, generation: session.compaction_generation,
      })
      // The prompt and hash already use the prepared bytes; a different winner cannot be sent.
      if (pinned.ownerPrefix !== prepared.ownerPrefix) throw new Error('RUN_OWNER_PROMPT_PREFIX_MISMATCH')
      prepared.sourceRef = pinned.sourceRef
    }
    if (!input.chatTurnId) {
      const claimed = await withLoopLifecycleRepositoryScope(writer, input.tenantId, scope =>
        loopSessionRepository.loopLifecycleClaimRunPointer(scope, session.id, run.id, now,
          session.session_type === 'chat' ? { sessionVersion: session.session_version, updatedAt: session.updated_at } : undefined))
      if (session.session_type === 'chat' && !claimed) throw new StaleScheduledWakeClaimError()
    }
    return run
  }

  if (!input.chatTurnId && session.session_type === 'chat') {
    const admit = async (writer: Db) => {
      if (!session.source_entity_id) throw new StaleScheduledWakeClaimError()
      await lockBackgroundChatAdmission(writer, input, session.id, session.source_entity_id, session)
      return insert(writer)
    }
    return db.isTransaction ? admit(db) : db.transaction().execute(trx => admit(trx as unknown as Db))
  }
  const taskId = input.sessionType === 'task' ? (input.taskId ?? input.sourceEntityId) : null
  if (!taskId) return insert(db)

  try {
    return await db.transaction().execute(async (trx) => {
      const state = await loadTaskDailyRunLimitState({
        db: trx,
        tenantId: input.tenantId,
        taskId,
        forUpdate: true,
      })
      if (!state) throw new Error('TASK_DAILY_RUN_LIMIT_TASK_NOT_FOUND')
      if (state.startedRuns >= state.limit) {
        throw new TaskDailyRunLimitReachedError(
          input.tenantId,
          taskId,
          input.agentId,
          state.limit
        )
      }
      return insert(trx as unknown as Db)
    })
  } catch (error) {
    if (error instanceof TaskDailyRunLimitReachedError) {
      await reportTaskDailyRunLimitReached({
        db,
        tenantId: error.tenantId,
        taskId: error.taskId,
        agentId: error.agentId,
      })
    }
    throw error
  }
}

/** The caller owns the result-binding checks and the enclosing message/inbox/ACK transaction. */
export async function createZeroProviderChatReceiptRunRecord(
  db: Db,
  input: Pick<
    LeasedRunRecordInput,
    | 'runId'
    | 'tenantId'
    | 'sessionId'
    | 'decisionStateBefore'
    | 'ingressEnvironment'
    | 'ingressReleaseSha'
    | 'workerEnvironment'
    | 'workerReleaseSha'
    | 'now'
  > & { deliveryReceipt: Record<string, unknown> }
): Promise<RunRecord> {
  return insertLeasedRunRecord(db, {
    ...input,
    runType: 'chat',
    promptHash: null,
    policyId: null,
    modelId: null,
    toolScopeHash: hashText(JSON.stringify([])),
    toolScopeSnapshot: {
      schema: 'canonical_agent_tool_scope_snapshot.v1',
      source_type: 'chat',
      tools: [],
      delivery_receipt: input.deliveryReceipt,
    },
    requireDurableLease: true,
  })
}

/** Reusable Chat commit fence: exact live lease, DB time, and no already-terminal run replay. */
export async function assertChatRunCommitLease(
  db: Db,
  input: {
    tenantId: string
    sessionId: string
    runId: string
    leaseOwner: string
    leaseGeneration: number
  }
): Promise<void> {
  if (!(await isAgentRuntimeDurabilityReady({ db }))) throw new RunLeaseLostError(input.runId)
  const run = await withLoopLifecycleRepositoryScope(db, input.tenantId, scope =>
    loopSessionRepository.loopLifecycleLockUnfinishedCommitRun(scope, input.sessionId, input.runId, input.leaseOwner, input.leaseGeneration))
  if (!run) throw new RunLeaseLostError(input.runId)
}

export async function recordTaskMutationRepair(params: {
  db: Db
  sourceType: AgentLoopSourceType
  tenantId: string
  sessionId: string
  runId: string
  stepId: string
  toolCallId: string | null
  toolName: string
  inputJson: Record<string, unknown>
  normalizedInputJson: Record<string, unknown>
  toolResult: string
  parsedToolError: ParsedToolError | null
  contextTaskId?: string | null
}): Promise<void> {
  if (params.sourceType !== 'task' || !TASK_MUTATION_REPAIR_TOOLS.has(params.toolName)) {
    return
  }

  const repairRecord = repairRecordFromParsedToolError(params.parsedToolError)
  const parentTaskId =
    uuidOrNull(repairRecord?.parent_task_id) ||
    uuidOrNull(params.normalizedInputJson.parent_task_id) ||
    uuidOrNull(params.inputJson.parent_task_id) ||
    uuidOrNull(params.normalizedInputJson.task_id) ||
    uuidOrNull(params.inputJson.task_id) ||
    uuidOrNull(params.contextTaskId)
  const targetTaskId =
    uuidOrNull(repairRecord?.target_task_id) ||
    uuidOrNull(repairRecord?.result_entity_id) ||
    uuidOrNull(params.normalizedInputJson.task_id) ||
    uuidOrNull(params.inputJson.task_id) ||
    uuidOrNull(params.contextTaskId)
  const resultEntityId = uuidOrNull(repairRecord?.result_entity_id) || targetTaskId
  const retryable = params.parsedToolError
    ? (params.parsedToolError.runtime_retryable ?? false) ||
      (params.parsedToolError.planner_retryable ?? false) ||
      params.parsedToolError.error_code === 'OCC_ERROR'
    : true
  const now = new Date()

  try {
    await params.db
      .insertInto('agent_tool_mutation_repair')
      .values({
        id: crypto.randomUUID(),
        tenant_id: params.tenantId,
        session_id: params.sessionId,
        run_id: params.runId,
        step_id: params.stepId,
        tool_call_id: params.toolCallId,
        tool_name: params.toolName,
        source_type: 'task',
        parent_task_id: parentTaskId,
        target_task_id: targetTaskId,
        result_entity_type:
          typeof repairRecord?.result_entity_type === 'string'
            ? repairRecord.result_entity_type
            : null,
        result_entity_id: resultEntityId,
        original_input_json: params.inputJson,
        normalized_input_json: params.normalizedInputJson,
        error_json: {
          tool_result: params.toolResult,
          parsed_error: params.parsedToolError,
        },
        status: retryable ? 'pending' : 'blocked',
        attempts: 0,
        max_attempts: retryable ? 3 : 0,
        next_retry_at: retryable ? now : null,
        last_attempt_at: null,
        resolved_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
  } catch {
    // Best effort only; losing the repair note must not hide the original tool error.
  }
}

export async function parkCanonicalSessionForWait(params: {
  db: Db
  tenantId: string
  state: LoopState
  kind: Extract<WaitKind, 'human_question' | 'dependency' | 'timer'>
  payload: Record<string, unknown>
  wakeAt?: Date | null
  stepId?: string | null
  callId?: string | null
  status: string
  decisionState: string
  awaitingInput: boolean
  stopReason: string
  lastForcedYieldReason: string
  promptTokens: number
  completionTokens: number
  consecutiveFailures?: number
  failureFingerprint?: string | null
  /**
   * Optional WorkPlanner serialization fence for the explicitly bound Evidence Research child.
   * It is acquired inside this function's transaction, before the child-session lock, so the
   * handoff terminalizer can decide whether a dependency wait exists without a lost-wake race.
   */
  workplannerDependencyFence?: { workplannerRunId: string }
  saraDecision?: { userId: string; questions: { notificationId: string; stepId: string; callId: string }[] }
  eventFanout: RuntimeEventFanout
}): Promise<{ outcome: 'parked' } | { outcome: 'already_terminal'; plannerStatus: string } | { outcome: 'decision_answered' }> {
  const transactionOutcome = await params.db.transaction().execute(async (trx) => {
    if (params.workplannerDependencyFence) {
      if (params.kind !== 'dependency') {
        throw new Error('WorkPlanner dependency fence requires a dependency park.')
      }
      const dependency =
        params.payload.workplanner_dependency &&
        typeof params.payload.workplanner_dependency === 'object' &&
        !Array.isArray(params.payload.workplanner_dependency)
          ? (params.payload.workplanner_dependency as Record<string, unknown>)
          : null
      if (
        dependency?.schema !== 'sara.agent-session-wait.workplanner-dependency.v1' ||
        dependency.workplanner_run_id !== params.workplannerDependencyFence.workplannerRunId ||
        ![
          'broker_run_id',
          'evidence_research_run_id',
          'dispatch_id',
          'child_session_id',
          'child_run_id',
        ].every((key) => typeof dependency[key] === 'string' && dependency[key])
      ) {
        throw new Error('WorkPlanner dependency wait binding is incomplete or mismatched.')
      }
      const planner = await trx
        .selectFrom('workplanner_run')
        .select(['id', 'status'])
        .where('tenant_id', '=', params.tenantId)
        .where('id', '=', params.workplannerDependencyFence.workplannerRunId)
        .forUpdate()
        .executeTakeFirst()
      if (!planner) throw new Error('Bound WorkPlanner dependency run is missing.')
      if (
        new Set(['partial', 'completed', 'failed', 'cancelled', 'timed_out']).has(
          String(planner.status)
        )
      ) {
        // The terminalizer may have won before this producer acquired the Planner fence. Do not
        // park a finished child or create a zombie wait; the caller invokes that same terminalizer
        // after this transaction releases the lock.
        return { outcome: 'already_terminal' as const, plannerStatus: String(planner.status) }
      }
    }

    const decisionQuestions: NonNullable<typeof params.saraDecision>['questions'] = []
    if (params.saraDecision) {
      // The reply writer uses the notification lock before deciding whether work has parked.
      const questions = await trx.selectFrom('user_notification').select(['id', 'metadata'])
        .where('tenant_id', '=', params.tenantId).where('user_id', '=', params.saraDecision.userId)
        .where('id', 'in', params.saraDecision.questions.map(question => question.notificationId))
        .where('type', '=', 'sara.info').orderBy('id').forUpdate().execute()
      for (const call of params.saraDecision.questions) {
        const question = questions.find(row => row.id === call.notificationId)
        const origins = question?.metadata?.decision_origins as import('../../../services/NotificationService').SaraDecisionOrigin[] | undefined
        if (!origins?.some(origin => origin.session_id === params.state.session.id &&
            origin.run_id === params.state.run.id && origin.step_id === call.stepId))
          throw new Error('SARA_DECISION_WAIT_SCOPE_MISMATCH')
        if (!question?.metadata?.decision_reply && !decisionQuestions.some(item => item.notificationId === call.notificationId))
          decisionQuestions.push(call)
      }
      if (!decisionQuestions.length) return { outcome: 'decision_answered' as const }
    }
    const lockedSession = await withLoopLifecycleRepositoryScope(trx, params.tenantId, scope => loopSessionRepository.lockAgentSession(scope, params.state.session.id))
    if (!lockedSession) {
      throw new Error(`Cannot park missing agent session ${params.state.session.id}.`)
    }
    if (params.kind === 'timer' && !params.wakeAt) {
      throw new Error('Timer park requires an exact wake time.')
    }
    const parkedAt = new Date()
    const taskTimerPark =
      params.kind === 'timer' && params.state.session.source_entity_type === 'task'
    const currentRunFinalTaskAwaitingInput = taskTimerPark
      ? await hasCurrentRunFinalTaskResultWithoutNewInput({
          db: trx,
          tenantId: params.tenantId,
          taskId: params.state.session.source_entity_id,
          sessionId: params.state.session.id,
          runId: params.state.run.id,
        })
      : false
    const previouslyFinalTaskAwaitingInput =
      taskTimerPark &&
      !currentRunFinalTaskAwaitingInput &&
      (await hasFinalTaskResultWithoutNewInput({
        db: trx,
        tenantId: params.tenantId,
        taskId: params.state.session.source_entity_id,
        sessionId: params.state.session.id,
      }))
    const finalTaskAwaitingInput =
      currentRunFinalTaskAwaitingInput || previouslyFinalTaskAwaitingInput
    if (previouslyFinalTaskAwaitingInput) {
      await retireFinalTaskSessionWakeCauses({
        db: trx,
        tenantId: params.tenantId,
        sessionId: params.state.session.id,
        at: parkedAt,
      })
    }
    const createTimerWake = shouldCreateCanonicalTimerWake({
      isTimer: params.kind === 'timer',
      finalTaskAwaitingInput,
    })
    const timerWakeSupersession =
      createTimerWake || currentRunFinalTaskAwaitingInput
        ? await supersedeFutureSessionTimerWakeCauses({
            db: trx,
            tenantId: params.tenantId,
            sessionId: params.state.session.id,
            supersedingRunId: params.state.run.id,
            ...(currentRunFinalTaskAwaitingInput
              ? { supersessionReason: 'task_final_result' as const }
              : {}),
            supersededAt: parkedAt,
          })
        : null
    const currentScheduleWasSuperseded = Boolean(
      lockedSession.next_recheck_at &&
      timerWakeSupersession?.supersededAvailableAt.some(
        (availableAt) => availableAt.getTime() === lockedSession.next_recheck_at!.getTime()
      )
    )
    const retainedSchedule = currentScheduleWasSuperseded ? null : lockedSession.next_recheck_at
    const nextTimerSchedule = finalTaskAwaitingInput
      ? null
      : timerWakeSupersession && params.wakeAt
        ? nextSessionWakeAtAfterTimerSupersession({
            currentNextRecheckAt: lockedSession.next_recheck_at,
            requestedNextRecheckAt: params.wakeAt,
            supersededAvailableAt: timerWakeSupersession.supersededAvailableAt,
            earliestRemainingCauseAt: timerWakeSupersession.earliestRemainingCauseAt,
          })
        : (params.wakeAt ?? retainedSchedule)
    if (currentScheduleWasSuperseded) {
      // Clear the retired schedule before updateSessionState re-applies its pending-cause fence.
      // That fence can then choose a still-pending unrelated/due cause or the new timer, rather
      // than retaining the old timer merely because it was previously the session's schedule.
      await withLoopLifecycleRepositoryScope(trx, params.tenantId, scope => loopSessionRepository.loopLifecycleSetSessionWake(scope, params.state.session.id, nextTimerSchedule))
    }
    // Timer rechecks use the existing wake inbox and next_recheck_at. Replies and dependency
    // transitions use durable waits, so they can deliver to the exact run after a worker restart.
    const waits: WaitRequest[] = []
    if (params.saraDecision) {
      const waitService = new WaitRequestService(trx)
      for (const question of decisionQuestions) {
        const opened = await waitService.openWait({
          kind: 'human_question',
          refs: { tenantId: params.tenantId, sessionId: params.state.session.id, runId: params.state.run.id,
            stepId: question.stepId, callId: question.callId },
          requestId: question.stepId, payload: { notification_id: question.notificationId },
          deadlineAt: null, escalation: 'none', now: parkedAt,
        })
        if (opened.outcome !== 'opened') throw new Error('SARA_DECISION_WAIT_UNAVAILABLE')
        waits.push(opened.wait)
      }
    } else if (params.kind !== 'timer') {
      waits.push(await resolveDurableWait(trx, { ...params, kind: params.kind }))
    }
    const wait = waits[0] ?? null

    await updateRunStopState({
      db: trx,
      tenantId: params.tenantId,
      runId: params.state.run.id,
      leaseOwner: params.state.run.lease_owner,
      leaseGeneration: params.state.run.lease_generation,
      stopReason: params.stopReason,
      decisionState: params.decisionState,
      persistTurnTimings: params.state.chatMessagesCreated === 0,
      cumulativePromptTokens: params.promptTokens,
      cumulativeCompletionTokens: params.completionTokens,
      executedActionCount: params.state.toolCallsExecuted,
    })
    await updateSessionState({ tenantId: params.tenantId,
      db: trx,
      sessionId: params.state.session.id,
      status: params.status,
      decisionState: params.decisionState,
      awaitingInput: params.awaitingInput,
      // With a durable wait, the wait row is the source of why/when the session resumes and the
      // heartbeat turns a resolved/expired row into `next_recheck_at` only after winning the wait
      // transition. Without one, the wake time is the recheck.
      nextRecheckAt: wait
        ? null
        : finalTaskAwaitingInput
          ? null
          : timerWakeSupersession
            ? nextTimerSchedule
            : lockedSession.next_recheck_at &&
                params.wakeAt &&
                lockedSession.next_recheck_at < params.wakeAt
              ? lockedSession.next_recheck_at
              : (params.wakeAt ?? null),
      lastForcedYieldReason: params.lastForcedYieldReason,
      promptHash: buildPromptHash(params.state.systemPrompt),
      lastTaskSnapshotHash: buildTaskSnapshotHash(params.state.context),
      lastTaskSnapshotAt: params.state.context.task.updated_at,
      consecutiveFailures: params.consecutiveFailures ?? params.state.session.consecutive_failures,
      failureFingerprint: params.failureFingerprint,
      compactionGeneration: params.state.session.compaction_generation,
      lastCompactedAt: params.state.session.last_compacted_at,
      cumulativePromptTokens: params.promptTokens,
      cumulativeCompletionTokens: params.completionTokens,
      activeRunId: params.state.run.id,
    })

    if (createTimerWake) {
      const wakeAt = params.wakeAt!
      const causeId = crypto.randomUUID()
      const dedupeKey = [
        'session.wake',
        'timer',
        params.state.run.id,
        params.state.session.session_version,
        wakeAt.toISOString(),
      ].join(':')
      const existingWake = await trx
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', params.state.session.id)
        .where('dedupe_key', '=', dedupeKey)
        .executeTakeFirst()
      if (!existingWake) {
        await trx
          .insertInto('agent_session_pending_event')
          .values({
            id: causeId,
            tenant_id: params.tenantId,
            session_id: params.state.session.id,
            event_type: 'session.timer_wake',
            dedupe_key: dedupeKey,
            merge_key: 'session.timer_wake',
            event_payload: withSessionWakeCause(params.payload, {
              causeId,
              tenantId: params.tenantId,
              sessionId: params.state.session.id,
              sourceRunId: params.state.run.id,
              reason: 'timer.recheck',
              availableAt: wakeAt,
            }),
            created_at: parkedAt,
            processed_at: null,
          })
          .execute()
      }
    }

    const events: RuntimeEventEnvelope[] = []
    if (params.kind !== 'human_question' || params.saraDecision) {
      for (const opened of waits) {
        const event = await persistRuntimeEventInTransaction(trx, runtimeEventDraftForWaitTransition(opened, 'wait.opened'))
        events.push(event.event)
      }
    }
    events.push(
      (
        await persistRuntimeEventInTransaction(trx, {
          // Without a wait row the run is the stable identity for "this session parked once".
          event_id: runtimeEventDedupId(
            'session',
            params.state.session.id,
            'waiting',
            wait?.requestId ?? params.state.run.id
          ),
          tenant_id: params.tenantId,
          session_id: params.state.session.id,
          run_id: params.state.run.id,
          step_id: params.stepId ?? null,
          type: 'session.waiting',
          payload_json: {
            status_key: params.awaitingInput ? 'needs_input' : 'paused',
            state: params.decisionState,
            reason: {
              message_key: `runtime.wait.${params.kind}`,
              params: {},
            },
            // `wait_ref` is optional on `SessionWaitingPayload`; a timer park has no wait to point
            // at, and inventing a ref would be a dangling reference.
            ...(wait ? { wait_ref: { ref_kind: 'session_wait', ref_id: wait.requestId } } : {}),
          },
        })
      ).event
    )
    return { outcome: 'parked' as const, events }
  })

  if (transactionOutcome.outcome === 'already_terminal') {
    return { outcome: 'already_terminal', plannerStatus: transactionOutcome.plannerStatus }
  }

  if (transactionOutcome.outcome === 'decision_answered') return transactionOutcome

  // The parked session/run state, the wait row when there is one, and the typed events committed as
  // one unit.
  for (const event of transactionOutcome.events) {
    await fanoutRuntimeEvent(event, {
      fanout: params.eventFanout,
      onFanoutError: createRuntimeEventFanoutErrorReporter('canonical_loop_wait_park'),
    })
  }
  return { outcome: 'parked' }
}

/**
 * Open (or, for `human_question`, verify) the durable wait row a non-timer park needs.
 *
 * Every path through here reads or writes `agent_session_wait`, which is not applied, so
 * `WaitRequestService` refuses with `AgentRuntimeSchemaUnavailableError`. Nothing calls this today:
 * the only `parkCanonicalSessionForWait` call site passes `kind: 'timer'`. It is kept, fenced and
 * intact, for when the P07 schema lands.
 */
async function resolveDurableWait(
  trx: Db,
  params: {
    tenantId: string
    state: LoopState
    kind: Extract<WaitKind, 'human_question' | 'dependency'>
    payload: Record<string, unknown>
    wakeAt?: Date | null
    stepId?: string | null
    callId?: string | null
  }
): Promise<WaitRequest> {
  const waitService = new WaitRequestService(trx)
  if (params.kind === 'human_question') {
    // The ask writer owns question content and creates this wait in the same transaction as the
    // ask row. The loop only verifies that durable contract before it releases the run.
    const openWaits = await waitService.listOpenWaits({
      tenantId: params.tenantId,
      sessionId: params.state.session.id,
    })
    const matchingWait = openWaits.find(
      (wait) => wait.kind === 'human_question' && wait.callId === params.callId
    )
    if (!matchingWait) {
      throw new Error(
        `Cannot park agent session ${params.state.session.id}: human_question wait is missing`
      )
    }
    return matchingWait
  }

  const opened = await waitService.openWait({
    kind: params.kind,
    refs: {
      tenantId: params.tenantId,
      sessionId: params.state.session.id,
      runId: params.state.run.id,
      stepId: params.stepId ?? null,
      callId: params.callId ?? null,
    },
    payload: params.payload,
    wakeAt: params.wakeAt ?? null,
    expectedSessionVersion: params.state.session.session_version,
  })
  if (opened.outcome !== 'opened') {
    throw new Error(
      `Cannot park agent session ${params.state.session.id}: ${params.kind} wait ${opened.outcome}`
    )
  }
  return opened.wait
}

export async function refreshLoopContext(
  input: AgentLoopRunInput,
  db: Db,
  sourceAdapter: CanonicalAgentSourceAdapter<any>,
  runPin: object = input,
  chatStartup?: import('../sources/chat/context').ChatStartup,
): Promise<any> {
  if (!input.sourceEntityId) {
    throw new Error('Source entity ID is required for the current canonical agent runtime adapter')
  }
  const surface = sourceAdapter.sourceType === 'chat'
    ? await pinChatToolSurface(runPin, () => readChatToolSurface(db, input.tenantId, {
        chatTurnId: input.chatTurnId, threadId: input.sourceEntityId, userId: input.requestedByUserId,
      })) : null
  const context = await sourceAdapter.loadContext(
    {
      ...input,
      ...(chatStartup ? { chatStartup } : {}),
      versionId: input.overrideVersionId ?? input.versionId,
      requestedByUserId: input.requestedByUserId ?? null,
    },
    db
  )
  if (!surface) return context
  const bind = (value: any): any => {
    const loadFull = value.chat_load_full_context
    return Object.assign(value, { chat_tool_surface: surface,
      ...(loadFull ? { chat_load_full_context: async () => bind(await loadFull()) } : {}) })
  }
  return bind(context)
}

export class CanonicalAgentUserCancelledError extends Error {
  constructor() {
    super('Chat run was cancelled by the user.')
    this.name = 'CanonicalAgentUserCancelledError'
  }
}

export class CanonicalAgentRuntimeDeadlineError extends Error {
  constructor() {
    super('Chat run exceeded its runtime deadline.')
    this.name = 'CanonicalAgentRuntimeDeadlineError'
  }
}

async function throwIfRunCancelled(params: {
  db: Db
  tenantId: string
  sessionId: string
  runId: string
  leaseOwner: string
  leaseGeneration: number
}, onRead?: (run: { leaseExpiresAtMs?: number }) => void): Promise<void> {
  // The gate decides before the read whether the guard may verify the run's lease generation.
  const durabilityReady = await isAgentRuntimeDurabilityReady({ db: params.db })
  const run = await readRunCancellationState({
    db: params.db,
    tenantId: params.tenantId,
    runId: params.runId,
    sessionId: params.sessionId,
    onSelect: () => recordStopCheckSelect('agent_session_run'),
    leaseFence: durabilityReady
      ? { owner: params.leaseOwner, generation: params.leaseGeneration }
      : null,
  })
  onRead?.(run)

  if (
    run.session_status === 'cancelled' ||
    run.session_decision_state === 'cancelled_by_user' ||
    run.decision_state_after === 'cancelled' ||
    run.stop_reason === 'cancelled_by_user'
  ) {
    throw new CanonicalAgentUserCancelledError()
  }

  const recoveredStopReasons = new Set([
    'runtime_timeout',
    'stale_progress_timeout',
    'queue_wait_timeout',
    'worker_failed',
  ])
  if (
    (run.session_decision_state && recoveredStopReasons.has(run.session_decision_state)) ||
    (run.stop_reason && recoveredStopReasons.has(run.stop_reason))
  ) {
    throw new CanonicalAgentRuntimeDeadlineError()
  }
}

export async function throwIfRunStopped(params: {
  db: Db
  tenantId: string
  sessionId: string
  runId: string
  leaseOwner: string
  leaseGeneration: number
  deadlineAt?: string | null
}): Promise<void> {
  // One shared read per run and second (`runStopState.ts`): the session/run/lease
  // read forms one finite DB step whose checkout is released before the caller resumes tool or
  // model work. The lease expiry is compared with the current clock on every call; writes still
  // fence the lease in their own statement.
  const state = runStopStateFor(
    `${params.tenantId}|${params.runId}|${params.leaseOwner}|${params.leaseGeneration}`,
    () => createRunStopState({
      isStopError: error => error instanceof CanonicalAgentUserCancelledError ||
        error instanceof CanonicalAgentRuntimeDeadlineError ||
        error instanceof RunLeaseLostError || error instanceof RunRecordMissingError,
      leaseLostError: () => new RunLeaseLostError(params.runId),
    }),
  )
  const before = state.readCalls
  try {
    await state.current(() => withDatabaseConnectionScope(async () => {
      let leaseExpiresAtMs: number | null = null
      await throwIfRunCancelled(params, run => { leaseExpiresAtMs = run.leaseExpiresAtMs ?? null })
      return { leaseExpiresAtMs }
    }))
  } finally {
    recordStopCheckShared(state.readCalls > before)
  }
  if (!params.deadlineAt) return
  const deadlineMs = Date.parse(params.deadlineAt)
  if (!Number.isFinite(deadlineMs)) return
  if (Date.now() >= deadlineMs) {
    throw new CanonicalAgentRuntimeDeadlineError()
  }
}
