import { calendarOccurrenceId, calendarOccurrenceRows } from '../../../../services/calendarOccurrenceRows'
import { readCompactCalendarInventory, type CalendarBusySpan } from '../../../../services/lagebild/CalendarSeriesInventory'
import { googleReminderPolicy } from '../../../../services/googleReminderPolicy'
import type { TaskOrigin } from '@sara/contracts'
import { calendarItemVisibleSql, calendarActiveSql, calendarOwnerSettingsSchema, effectiveCalendarSettings, calendarWeightSql, calendarPriorityContext } from '../../../../services/CalendarOwnerSettings'
import { withExecutorStopCheckSite, type ExecutorStopCheckSite } from '../../runtime/stepTimings'
import type { DataChangeObservationContract } from '../../runtime/dataChangeProvenance'
import type { ArtifactReadCoverage } from '../../../../artifacts/types'
import type { ChatAnsweredBy } from '@sara/contracts'
import { isPrivateCalendarEvent, PRIVATE_EVENT_TITLE, privateCalendarEvent } from '../../../../db/repositories/privateCalendarEvents'
import { connectorContactAiVisibilityPredicate } from '../../../../connectors/ConnectorSourceAuthorization'
import { isLockedForAi } from '../../../../services/work/aiLock'
import { commentAuthor } from '../../../../services/work/ownerDecides'
import { extractContactAddresses } from '../../../../services/retrieval/contactAddresses'
import { contactMayHaveAddress } from '../../../../services/contacts/read/contactAddress'
import { contactChannelTexts } from '../../../../services/contacts/read/contactChannelTexts'
import type { CanonicalChatRunCommitAuthority, PreparedCanonicalChatJournalMeta } from '../../../../coreengine/types'
import type { ToolBrokerRunConstants } from '../../../../toolbroker/ToolBrokerRunConstants'
import crypto from 'crypto'
import { sql, type Selectable } from 'kysely'
import { getDatabase, type Database } from '../../../../config/database'
import { redactCalendarEventForDebug } from '../calendar/debugRedaction'
import { detectCalendarConflicts } from '../calendar/conflictDetection'
import {
  calendarPreparedSemanticsService,
  type CalendarPreparedSemantics,
} from '../../../../services/CalendarPreparedSemanticsService'
import type { CanonicalAgentToolName } from '..'
import type { RegisteredInternalWriteName } from '../../../../toolbroker/writes/PlannerReportCapability'
import type { EvidenceResearchProgressReporter } from '../../../../services/evidence-research/evidenceSource'
import type { ToolBrokerReplayExecutionObservation } from '../../../../toolbroker/rollout/types'
import type { CanonicalAgentRawConnectorFallbackPolicy } from '../surfaces/fallbackPolicy'
import {
  calendarEventRef,
  calendarRef,
  calendarSeriesRef,
  resolveCalendarIds,
  type CanonicalAgentToolReferenceStore,
} from './references'
import {
  formatStructuredError,
  occError,
  validationError,
  type StructuredToolError,
} from './errors'

export {
  actingUserRefusalError,
  executionError,
  formatStructuredError,
  formatStructuredErrorWithDerivedRecovery,
  multiEntityLookupError,
  normalizeExecutorError,
  notFoundError,
  occError,
  resultPayloadString,
  upstreamError,
  upstreamUnavailableError,
  validationError,
  type StructuredToolError,
  type StructuredToolErrorCode,
} from './errors'

export { crypto, sql, calendarPreparedSemanticsService }

export type Db = ReturnType<typeof getDatabase>

/**
 * One owner for the exact CoreEngine idempotency identity used by canonical tools and durable-step
 * recovery. Keeping the projection here prevents a recovery-only mirror from drifting away from
 * the executor and mistaking a different journal row for this step.
 */
export function computeCanonicalCoreEngineIdempotencyKey(
  toolName: string,
  payload: Record<string, unknown>
): string | null {
  let identity: Record<string, unknown>
  switch (toolName) {
    case 'task_create':
      identity = {
        // Match the existing task schema on identity only. The write-ahead payload remains exact;
        // recovery and the parsed writer must hash the same strings even with model whitespace.
        title: typeof payload.title === 'string' ? payload.title.trim() : payload.title,
        parent_task_id: payload.parent_task_id ?? null,
        description: typeof payload.description === 'string' ? payload.description.trim() : payload.description ?? null,
        status: payload.status ?? null,
        priority: payload.priority ?? null,
        due_date: payload.due_date ?? null,
        assignee_user_profile_id: payload.assignee_user_profile_id ?? null,
        assigned_agent_id: payload.assigned_agent_id ?? null,
        agent_loop_version: payload.agent_loop_version ?? null,
        board_id: payload.board_id ?? null,
        goal_id: payload.goal_id ?? null,
        hat_id: payload.hat_id ?? null,
        project_id: payload.project_id ?? null,
        initiative_id: payload.initiative_id ?? null,
      }
      break
    case 'chat_message_create':
      identity = {
        thread_id: payload.thread_id,
        // The writer's execution schema trims content. Write-ahead and recovery must hash the
        // same representation or the finalizer cannot match its exact durable step.
        content: typeof payload.content === 'string' ? payload.content.trim() : payload.content,
        reasoning_content: payload.reasoning_content ?? null,
        used_snippets: payload.used_snippets ?? null,
        sources: payload.sources ?? null,
        ...(payload.response_choices ? { response_choices: payload.response_choices } : {}),
        ...(typeof payload.details === 'string' && payload.details.trim() ? { details: payload.details } : {}),
        reply_to_user_message_ids: payload.reply_to_user_message_ids ?? null,
        agent_session_id: payload.agent_session_id ?? null,
        agent_session_run_id: payload.agent_session_run_id ?? null,
        chat_turn_id: payload.chat_turn_id ?? null,
      }
      break
    default:
      return null
  }
  return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

export interface CanonicalAgentExecutorInput {
  tenantId: string
  agentId: string
  userId?: string | null
  toolName: CanonicalAgentToolName | RegisteredInternalWriteName
  payload: unknown
  referenceStore?: CanonicalAgentToolReferenceStore
  progress?: EvidenceResearchProgressReporter
  runtime?: CanonicalAgentExecutorRuntime
  /**
   * Private, in-process replay context used only by locked Tool Broker fixture
   * execution. It is never part of a model-call schema or an HTTP payload.
   * The canonical executor still performs normal Canonical-agent schema validation
   * and dispatch before returning this bounded observation.
   */
  fixtureReplay?: CanonicalAgentFixtureReplayContext
}

export interface CanonicalAgentFixtureReplayContext {
  schema: 'sara.canonical-agent.fixture-replay.v1'
  fixture_key: string
  fixture_version: string
  fixture_hash: string
  deterministic_input_hash: string
  tool_name: CanonicalAgentToolName
  network_access: 'forbidden'
  persistence: 'forbidden'
  observation: ToolBrokerReplayExecutionObservation
}

const trustedFixtureReplayContexts = new WeakSet<object>()

export function createCanonicalAgentFixtureReplayContext(
  input: CanonicalAgentFixtureReplayContext
): CanonicalAgentFixtureReplayContext {
  const context = Object.freeze({ ...input })
  trustedFixtureReplayContexts.add(context)
  return context
}

export function isTrustedCanonicalAgentFixtureReplayContext(
  value: unknown
): value is CanonicalAgentFixtureReplayContext {
  return Boolean(value && typeof value === 'object' && trustedFixtureReplayContexts.has(value))
}

export const ANSWER_CORE_DELIVERY_CHANGED = 'ANSWER_CORE_DELIVERY_CHANGED'

export interface CanonicalAgentExecutorRuntime {
  delegationHandover?: import('../../../../coordination/delegation/handover').DelegationReceipt
  /** Server-pinned pending Chat write identity. Quality corrections may change its text, never
   * its durable step key; the finalizer still checks the exact stored step/lease/action log. */
  chatReplyDraftIdentity?: { payload: Record<string, unknown>; answerCoreReviewed?: true }
  /** Server-authored unavailable-source notice; the writer stores it beside the reply, never in it. */
  chatReplySourceStatusNotice?: string
  /** Only the broker may report the authorized mailbox scope, before any guest projection. */
  recordMailboxStatus?: (status: import('../../../../services/read-adapters/ReadAdapter').MailboxReadStatus) => void
  /** Original user text bound to this reply, never supplied by the tool. */
  chatReplyRequestText?: string
  /** Profile language from the authenticated chat start. */
  profileLanguage?: string | null
  profileTimeZone?: string | null
  /** Stored creation time (ISO, UTC) of the user message bound to this turn, never supplied by the tool. */
  chatSourceSentAt?: string
  /** Frozen server-owned read outcomes from the artifact-authoring MAIN checkpoint. */
  artifactReadCoverage?: ArtifactReadCoverage
  /** Server-owned run scope, never accepted from model/tool payloads. */
  readSurface?: 'chat' | 'task'
  /** Authorized broker receipt supplied by the server-side SDK host, never by the model. */
  dataQueryResumeId?: string
  /** Server-only SDK collection contract; guest arguments cannot set it. */
  sdkCollectionRead?: { singlePage: boolean; query?: string }
  /** In-process guest response budget and abort signal. Never stored in Broker intent. */
  sdkCollectionBudget?: { signal: AbortSignal; reserve: (value: unknown, transcriptPosition?: string) => boolean }
  /** Server-confirmed open-work read scope; never a model-facing selector. */
  openWorkChatThreadId?: string
  /** Existing Task comment path, bound to this run's Task and deduplicated in its loop. */
  recordMissingReadPrincipal?: (message: string) => Promise<void>
  /** Server-owned representational repairs already applied before the write-ahead step. */
  normalizationRepairs?: readonly { kind: string; detail: string }[]
  /** Server-owned same-run receipts, never tool/model authority; no database read on finalization. */
  recordArgumentRepairs?: (repairs: readonly { kind: string; detail: string }[]) => void | Promise<void>
  argumentRepairDetails?: () => readonly string[]
  sessionId: string
  runId: string
  /** Exact durable step and session OCC identity required by CoreEngine runtime authority. */
  stepId?: string | null
  expectedSessionVersion?: number | null
  runLeaseOwner?: string | null
  runLeaseGeneration?: number | null
  /** Trusted in-process continuation, never derived from model arguments. */
  settleChatMemory?: CanonicalChatRunCommitAuthority['settleChatMemory']
  /** Resolved provider usage for the current model turn; passed only through trusted runtime context. */
  providerTurnUsage?: { prompt_tokens?: number; completion_tokens?: number } | null
  /** Captured by the server dispatch, never accepted from tool or client payloads. */
  answeredBy?: ChatAnsweredBy | null
  /** Masked thinking shown while the reply was made. Stored on the reply row, never sent to a model again. */
  replyThinking?: string | null
  /** Bound audit preparation only; it carries neither content nor permission decisions. */
  preparedAgentJournalMeta?: Promise<PreparedCanonicalChatJournalMeta | null>
  /** Actual served MAIN binding and freshly rechecked delivered-content safety, never tool data. */
  knowledgeWriteContext?: {
    classifierRuntime: { provider: string; model: string; promptVersion: string }
    readRunSafety: () => Promise<{ runId: string; foreignContentRead: boolean }>
  }
  /** Minted only at canonical pre-handler schema rejection, never from handler/provider error text. */
  recordSchemaValidationCarrier?: (receipt: {
    schema: 'sara.schema-validation-carrier.v1'
    toolCallId: string
    toolName: string
    payloadJson: string
    result: string
  }) => void
  /** Exact Core-produced get_my_capabilities carrier; consumed only by Chat's byte receipt. */
  recordGetMyCapabilitiesCarrier?: (receipt: {
    schema: 'sara.get-my-capabilities-carrier.v1'
    toolCallId: string
    payloadJson: string
    result: string
  }) => void
  /**
   * Provider tool-call id of the call currently being executed, when the caller knows it.
   * Executors that persist runtime rows keyed by tool call — the canonical ask path writes
   * `agent_session_ask.tool_call_id` — use it for traceability and fall back to a generated id
   * when it is absent.
   */
  toolCallId?: string | null
  toolBrokerSessionId?: string | null
  chatThreadId?: string | null
  /** Verified source of a Task requested through this run. */
  taskOrigin?: TaskOrigin
  chatTurnId?: string | null
  toolBrokerRunConstants?: ToolBrokerRunConstants
  capabilityGraphSnapshotId?: string | null
  /** Server-owned proof that this native command was admitted under the loaded data.change contract. */
  dataChangeContract?: boolean | DataChangeObservationContract
  /** The arguments were built by a program. Their names can carry source text just like their values. */
  calledByProgram?: boolean
  /** Issued by the Chat loop for a call admitted through the execute carrier. */
  routineStateExecuteAdmitted?: boolean
  rawConnectorFallbackPolicy?: CanonicalAgentRawConnectorFallbackPolicy | null
  sourceMessageId?: string | null
  activeHatId?: string | null
  deadlineAt?: string | null
  /** Why this run has no principal, shown when a mail reader is refused for that reason. */
  principalRefusal?: string | null
  /**
   * Re-checks, before a mail read, whether the run may still read its principal's mail (the task
   * content rule); resolves to the refusal reason, or null. Supplied by the loop.
   */
  mailAccessCheck?: () => Promise<string | null>
  throwIfStopped?: () => Promise<void> | void
}

/**
 * What every tool call of a chat turn has to carry. Without these fields a tool still works, only slower, and nothing
 * says so: that is how the replacement of loop.ts on 22.12.2026 lost them unnoticed. A runtime that has no chat turn,
 * such as a task or a script, keeps the optional form.
 */
export type ChatTurnExecutorRuntime = CanonicalAgentExecutorRuntime & Required<Pick<CanonicalAgentExecutorRuntime,
  'toolBrokerRunConstants' | 'throwIfStopped'>>

export class CanonicalAgentExecutorRuntimeStoppedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CanonicalAgentExecutorRuntimeStoppedError'
  }
}

export async function throwIfExecutorRuntimeStopped(
  input: CanonicalAgentExecutorInput,
  site: ExecutorStopCheckSite = 'other'
): Promise<void> {
  await withExecutorStopCheckSite(site, () => input.runtime?.throwIfStopped?.())
  const deadlineAt = input.runtime?.deadlineAt
  if (!deadlineAt) return
  const deadlineMs = Date.parse(deadlineAt)
  if (!Number.isFinite(deadlineMs)) return
  if (Date.now() >= deadlineMs) {
    throw new CanonicalAgentExecutorRuntimeStoppedError('Chat run exceeded its runtime deadline.')
  }
}

/**
 * Decided 2026-09-25 (B): a chat thread with `visibility = 'tenant'` is readable by
 * every tenant member (`ChatService.listThreads` / `getThreadById`), so a mail read run inside one
 * would hand every member another member's mail through whichever agent happens to be running.
 * Every chat-scope tool that reads mail content must refuse with this exact reason before it runs
 * any mail-touching statement, in threads with this visibility. Private threads are unaffected.
 */
export const MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE =
  'mail access is disabled in shared threads; use a private thread'

/**
 * Resolves thread visibility server-side, from the `chat_threads` row of the CURRENT run
 * (`runtime.chatThreadId`, set by `loop.ts` from the canonical Chat identity -- never a tool
 * argument the model can supply), in the tool's own `ctx.db` connection. A run with no chat
 * thread (task/chore scope) is outside this gate. Once a Chat thread id is present, however, the
 * lookup fails closed: a missing row or tenant mismatch must refuse mail access just like a
 * tenant-visible thread, because neither condition proves that the current run is private.
 */
export async function isChatThreadTenantVisible(ctx: {
  db: CanonicalAgentExecutorContext['db']
  input: { tenantId: string; runtime?: { chatThreadId?: string | null } }
}): Promise<boolean> {
  const threadId = ctx.input.runtime?.chatThreadId
  if (!threadId) return false
  const thread = await ctx.db
    .selectFrom('chat_threads')
    .select(['visibility'])
    .where('id', '=', threadId)
    .where('tenant_id', '=', ctx.input.tenantId)
    .executeTakeFirst()
  return thread?.visibility !== 'private'
}

export interface OccCheck {
  label: string
  expected: string
  current: Date
}

export function sourceLabelFromUrl(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

export function stripHtml(value: string | null | undefined): string | null {
  if (!value) return null
  const text = value
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim()

  return text || null
}

export function assertOcc(check: OccCheck): string | null {
  const actual = check.current.toISOString()
  if (actual !== check.expected) {
    return occError(
      `${check.label} changed during generation. expected=${check.expected} current=${actual}`
    )
  }
  return null
}

export async function loadTask(
  db: Db,
  tenantId: string,
  taskId: string
): Promise<{ id: string; updated_at: Date; status: string } | null> {
  return (await db
    .selectFrom('task')
    .select(['id', 'updated_at', 'status'])
    .where('id', '=', taskId)
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()) as { id: string; updated_at: Date; status: string } | null
}

export async function loadSubtask(
  db: Db,
  tenantId: string,
  taskId: string,
  subtaskId: string
): Promise<{
  id: string
  updated_at: Date
  status: string
  completed: boolean
  completed_at: Date | null
  title: string
  blocked_reason: string | null
} | null> {
  return (await db
    .selectFrom('task_subtask')
    .select(['id', 'updated_at', 'status', 'completed', 'completed_at', 'title', 'blocked_reason'])
    .where('id', '=', subtaskId)
    .where('task_id', '=', taskId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()) as {
    id: string
    updated_at: Date
    status: string
    completed: boolean
    completed_at: Date | null
    title: string
    blocked_reason: string | null
  } | null
}

export async function loadResult(
  db: Db,
  tenantId: string,
  taskId: string,
  resultId: string
): Promise<{
  id: string
  task_id: string
  result_type: string
  updated_at: Date
  status: string
  title: string
  content: string | null
  content_json: unknown
  created_by_agent_id: string | null
  created_by_user_profile_id: string | null
} | null> {
  return (await db
    .selectFrom('task_result')
    .select([
      'id',
      'task_id',
      'result_type',
      'updated_at',
      'status',
      'title',
      'content',
      'content_json',
      'created_by_agent_id',
      'created_by_user_profile_id',
    ])
    .where('id', '=', resultId)
    .where('task_id', '=', taskId)
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()) as {
    id: string
    task_id: string
    result_type: string
    updated_at: Date
    status: string
    title: string
    content: string | null
    content_json: unknown
    created_by_agent_id: string | null
    created_by_user_profile_id: string | null
  } | null
}

export async function ensureTaskVersion(
  db: Db,
  tenantId: string,
  taskId: string,
  expected: string,
  label = 'Task'
): Promise<{ id: string; updated_at: Date; updated_at_token: string; status: string }> {
  const task = await db
    .selectFrom('task')
    .select(['id', 'updated_at', 'status', sql<string>`updated_at::text`.as('updated_at_token')])
    .select(isLockedForAi('task').as('locked'))
    .where('id', '=', taskId)
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst()
  if (!task) {
    throw new Error(`NOT_FOUND: ${label} not found`)
  }
  if (task.locked) throw new Error('POLICY_DENIED: The selected task is not available to this workspace AI context.')
  const occ = assertOcc({ label, expected, current: task.updated_at })
  if (occ) throw new Error(occ)
  return task
}

export async function insertCommentWithMentions(params: {
  trx: Db
  tenantId: string
  taskId: string
  agentId: string
  body: string
  parentCommentId?: string | null
  mentions?: Array<{ user_profile_id?: string | null; agent_id?: string | null }>
}): Promise<string> {
  const now = new Date()
  const comment = await params.trx
    .insertInto('task_comment')
    .values({
      id: crypto.randomUUID(),
      task_id: params.taskId,
      tenant_id: params.tenantId,
      parent_comment_id: params.parentCommentId ?? null,
      body: params.body.trim(),
      ...await commentAuthor(params.trx, params.tenantId, params.taskId, params.agentId),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow()

  const mentionRows = (params.mentions ?? []).flatMap((mention) => {
    if (mention.user_profile_id && mention.agent_id) {
      throw new Error(
        validationError('Mention target can be either a user or AI employee, not both')
      )
    }
    if (!mention.user_profile_id && !mention.agent_id) return []
    return [{
      id: crypto.randomUUID(),
      tenant_id: params.tenantId,
      task_comment_id: comment.id,
      mentioned_user_profile_id: mention.user_profile_id ?? null,
      mentioned_agent_id: mention.agent_id ?? null,
      created_at: now,
    }]
  })
  if (mentionRows.length > 0) {
    await params.trx.insertInto('task_comment_mention').values(mentionRows).execute()
  }

  return comment.id
}

export async function verifyAgentBelongsToTenant(db: Db, tenantId: string, agentId: string) {
  const agent = await db
    .selectFrom('agent')
    .select(['id'])
    .where('id', '=', agentId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()
  if (!agent) {
    throw new Error('VALIDATION_ERROR: AI employee not found for tenant')
  }
}

export async function verifyUserProfileBelongsToTenant(
  db: Db,
  tenantId: string,
  userProfileId: string
) {
  const profile = await db
    .selectFrom('user_profiles' as any)
    .select(['id'])
    .where('id', '=', userProfileId as any)
    .where('tenant_id', '=', tenantId as any)
    .executeTakeFirst()
  if (!profile) {
    throw new Error('VALIDATION_ERROR: User profile not found for tenant')
  }
}

/**
 * The workspace user used to authorize a model-selected `task_create` parent: its human creator,
 * else its human assignee. `null` means the parent has no ownership boundary of its own. This is
 * deliberately narrower in scope than the task run principal: task context may act only for the
 * task's own human creator, never an assignee or inherited parent owner.
 */
export function taskPrincipalUserProfileId(
  task: {
    created_by_user_profile_id?: string | null
    assignee_user_profile_id?: string | null
  } | null
): string | null {
  return task?.created_by_user_profile_id ?? task?.assignee_user_profile_id ?? null
}

/** The parent ownership boundary for `task_create`, read by `taskPrincipalUserProfileId`. */
export async function loadTaskPrincipalUserProfileId(
  db: Db,
  tenantId: string,
  taskId: string | null | undefined
): Promise<string | null> {
  if (!taskId) return null
  const row = await db
    .selectFrom('task')
    .select(['created_by_user_profile_id', 'assignee_user_profile_id'])
    .where('id', '=', taskId)
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return taskPrincipalUserProfileId(row ?? null)
}

/**
 * Whether a user-profile reference and the run's acting user are the same workspace user. The two
 * can be spelled as `user_profiles.id` or `user_profiles.user_id`, so both are compared.
 */
export async function isSameWorkspaceUser(
  db: Db,
  tenantId: string,
  userProfileId: string,
  actingUserId: string | null | undefined
): Promise<boolean> {
  const acting = actingUserId?.trim().toLowerCase()
  if (!acting) return false
  if (userProfileId.trim().toLowerCase() === acting) return true
  const profile = (await (db as any)
    .selectFrom('user_profiles')
    .select(['id', 'user_id'])
    .where('tenant_id', '=', tenantId)
    .where((eb: any) => eb.or([eb('id', '=', userProfileId), eb('user_id', '=', userProfileId)]))
    .executeTakeFirst()) as { id: string; user_id: string | null } | undefined
  return Boolean(
    profile &&
    [profile.id, profile.user_id].some((value) => String(value ?? '').toLowerCase() === acting)
  )
}

export async function verifySubtaskOwnership(
  db: Db,
  tenantId: string,
  taskId: string,
  subtaskId: string,
  expected: string
) {
  const subtask = await loadSubtask(db, tenantId, taskId, subtaskId)
  if (!subtask) {
    throw new Error('NOT_FOUND: Subtask not found for task')
  }
  const occ = assertOcc({ label: 'Subtask', expected, current: subtask.updated_at })
  if (occ) throw new Error(occ)
  return subtask
}

export async function verifyResultOwnership(
  db: Db,
  tenantId: string,
  taskId: string,
  resultId: string,
  expected: string
) {
  const result = await loadResult(db, tenantId, taskId, resultId)
  if (!result) {
    throw new Error('NOT_FOUND: Task result not found')
  }
  const occ = assertOcc({ label: 'Task result', expected, current: result.updated_at })
  if (occ) throw new Error(occ)
  return result
}

function contactAiReadablePredicate() {
  return sql<boolean>`p.deleted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.object_ref contact_ref
    WHERE contact_ref.tenant_id = p.tenant_id AND contact_ref.object_type = 'contact'
      AND contact_ref.object_id = p.id AND (contact_ref.no_ai_usage OR contact_ref.deleted_at IS NOT NULL)
  ) AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}`
}

export function extractContactEmails(
  contacts: Record<string, unknown> | null | undefined
): string[] {
  return extractContactAddresses(contacts)
}

export function normalizeEmailAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed ? trimmed : null
}

export function extractContactPhone(
  contacts: Record<string, unknown> | null | undefined
): string | null {
  const phoneValue = contacts?.phone
  if (typeof phoneValue === 'string' && phoneValue.trim()) {
    return phoneValue.trim()
  }
  return null
}

interface CurrentContactCompany {
  id: string
  company_link_id?: string
  name: string
  role?: string | null
  department?: string | null
  is_primary: boolean
}

/** Correlated projection: company links must never multiply contact identity candidates. */
function currentContactCompanies() {
  return sql<CurrentContactCompany[]>`coalesce((
    SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'company_link_id', cc.id,
      'role', cc.role_title, 'department', cc.department, 'is_primary', coalesce(cc.is_primary, false))
      ORDER BY cc.is_primary DESC, cc.created_at DESC, c.id)
    FROM public.contact_company cc
    JOIN public.company c ON c.id = cc.company_id AND c.tenant_id = cc.tenant_id
    WHERE cc.tenant_id = p.tenant_id AND cc.contact_id = p.id AND cc.is_current = true
  ), '[]'::jsonb)`.as('companies')
}

export function contactResponseFromRow(row: {
  id: string
  first_name: string
  last_name: string | null
  nickname?: string | null
  record_version: number
  contacts: unknown
  companies?: CurrentContactCompany[]
}) {
  const companies = row.companies ?? []
  const primary = companies.find((company) => company.is_primary) ?? null
  const contactData = (row.contacts as Record<string, unknown> | null | undefined) ?? {}
  return {
    id: row.id,
    record_version: row.record_version,
    first_name: row.first_name,
    last_name: row.last_name,
    nickname: row.nickname ?? null,
    emails: extractContactEmails(contactData),
    phone: extractContactPhone(contactData),
    ...contactChannelTexts(contactData),
    company_id: primary?.id ?? null,
    company_name: primary?.name ?? null,
    primary_company: primary,
    companies,
  }
}

export type ContactSelector =
  | { selector_type: 'contact_id'; contact_id: string }
  | { selector_type: 'email_address'; email_address: string }
  | { selector_type: 'name'; first_name: string; last_name?: string | null }

export type ResolvedParticipantSelector = {
  contactId: string | null
  emails: string[]
  source: 'crm_contact' | 'email_address'
}

function normalizeContactNamePart(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function selectorDisplayName(selector: Extract<ContactSelector, { selector_type: 'name' }>) {
  return [selector.first_name, selector.last_name].filter(Boolean).join(' ').trim()
}

function contactDisplayName(row: {
  first_name: string | null
  last_name: string | null
  nickname?: string | null
}) {
  return [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || row.nickname || ''
}

async function fuzzyLoadContactByName(
  db: Db,
  tenantId: string,
  selector: Extract<ContactSelector, { selector_type: 'name' }>
): Promise<Array<ReturnType<typeof contactResponseFromRow>>> {
  const firstName = normalizeContactNamePart(selector.first_name)
  const lastName = normalizeContactNamePart(selector.last_name)
  const fullName = selectorDisplayName(selector).toLowerCase()
  const reversedName = [selector.last_name, selector.first_name]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  const firstPattern = `%${firstName}%`
  const lastPattern = lastName ? `%${lastName}%` : null
  const fullPattern = fullName ? `%${fullName}%` : firstPattern
  const reversedPattern = reversedName ? `%${reversedName}%` : null

  const rows = await db
    .selectFrom('contact as p')
    .select([
      'p.id',
      'p.first_name',
      'p.last_name',
      'p.nickname',
      'p.record_version',
      'p.contacts',
      currentContactCompanies(),
    ])
    .where('p.tenant_id', '=', tenantId)
    .where(contactAiReadablePredicate())
    .where((eb) => {
      const clauses = [
        eb('p.first_name', 'ilike', firstPattern),
        eb('p.last_name', 'ilike', firstPattern),
        eb('p.nickname', 'ilike', firstPattern),
        sql<boolean>`concat_ws(' ', p.first_name, p.last_name) ilike ${fullPattern}`,
        sql<boolean>`cast(coalesce(p.contacts, '{}'::jsonb) as text) ilike ${firstPattern}`,
      ]
      if (lastPattern) {
        clauses.push(
          eb('p.first_name', 'ilike', lastPattern),
          eb('p.last_name', 'ilike', lastPattern),
          eb('p.nickname', 'ilike', lastPattern),
          sql<boolean>`cast(coalesce(p.contacts, '{}'::jsonb) as text) ilike ${lastPattern}`
        )
      }
      if (reversedPattern) {
        clauses.push(
          sql<boolean>`concat_ws(' ', p.first_name, p.last_name) ilike ${reversedPattern}`
        )
      }
      return eb.or(clauses)
    })
    .limit(10)
    .execute()

  const scored = rows
    .map((row) => {
      const first = normalizeContactNamePart(row.first_name)
      const last = normalizeContactNamePart(row.last_name)
      const nick = normalizeContactNamePart(row.nickname)
      const display = normalizeContactNamePart(contactDisplayName(row))
      const contacts = JSON.stringify(row.contacts ?? {}).toLowerCase()
      let score = 0
      if (first && first === firstName) score += 8
      if (lastName && last && last === lastName) score += 10
      if (display === fullName || (reversedName && display === reversedName)) score += 14
      if (nick && (nick === fullName || nick.includes(fullName))) score += 8
      if (first && first.includes(firstName)) score += 3
      if (lastName && last && last.includes(lastName)) score += 4
      if (contacts.includes(firstName)) score += 1
      if (lastName && contacts.includes(lastName)) score += 1
      return { row, score }
    })
    .filter((item) => item.score >= (lastName ? 8 : 5))
    .sort((left, right) => right.score - left.score)

  const topScore = scored[0]?.score ?? 0
  return scored
    .filter((item) => item.score === topScore)
    .map((item) => contactResponseFromRow(item.row as any))
}

export type CalendarEventLookupManyPayload = {
  range: { start: string; end: string }
  intent?: 'overview' | 'preparation' | 'availability' | 'find'
  timezone?: string
  query_text?: string
  calendar_refs?: string[]
  participant_email?: string
  /** Server only: any of these addresses. */
  participant_emails?: string[]
  participant_name?: string
  status?: 'confirmed' | 'tentative' | 'cancelled' | 'all'
  include_cancelled?: boolean
  include_hidden?: boolean
  include_all_day?: boolean
  visibility?: 'default' | 'public' | 'private' | 'confidential' | 'all'
  debug?: boolean
  limit: number
}

export type CalendarEventRow = {
  id: string
  tenant_id: string
  user_id: string
  source_provider: string
  source_account_id: string
  source_object_id: string
  ical_uid: string | null
  calendar_container_id: string | null
  title: string | null
  description: string | null
  location: string | null
  is_all_day: boolean
  start_time: Date | null
  end_time: Date | null
  start_date: string | null
  end_date: string | null
  status: string | null
  visibility: string | null
  recurrence_rule: string | null
  recurrence_raw: unknown
  series_master_source_object_id: string | null
  recurrence_id: string | null
  original_start_time: Date | null
  conference: unknown
  raw: unknown
  created_at: Date
  updated_at: Date
  source_last_modified_at: Date | null
  ai_summary: string | null
  ai_action_items: unknown
  calendar_name: string | null
  calendar_owner_settings?: Record<string, unknown> | null
  calendar_source_container_id: string | null
  calendar_attributes: unknown
  account_label: string | null
  account_email: string | null
  account_status: string | null
  series_master_title?: string | null
  provider_cancelled_at?: Date | null
  total_count?: number | string | bigint
  occurrence_count?: number
  occurrence_step_ms?: number | null
}

export type CalendarEventIntent = NonNullable<CalendarEventLookupManyPayload['intent']>
export type CalendarDisplayPolicy = 'show' | 'redacted' | 'omit'

export type CalendarAttendeeRow = {
  id: string
  calendar_event_id: string
  name: string | null
  email: string | null
  role: string | null
  response_status: string | null
  is_organizer: boolean
  is_self: boolean
}

export type CalendarPreparationCategory =
  | 'candidate'
  | 'maybe'
  | 'low_information'
  | 'travel_or_buffer'
  | 'holiday_or_calendar_marker'
  | 'private_or_social'
  | 'cancelled_or_tentative'

export function requireCalendarUserId(input: CanonicalAgentExecutorInput): string {
  if (!input.userId) {
    throw new Error(
      formatStructuredError({
        error_code: 'PERMISSION_DENIED',
        message: 'Calendar tools require an active user context.',
        runtime_retryable: false,
        planner_retryable: true,
      })
    )
  }
  return input.userId
}

export function truncateText(value: string | null | undefined, maxChars: number): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(0, maxChars - 3))}...` : trimmed
}

export function getRawObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function pickCalendarMeetingUrl(conference: unknown): string | null {
  const data = getRawObject(conference)
  for (const key of ['meeting_url', 'hangoutLink', 'joinUrl', 'join_url', 'url']) {
    const value = data[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

export function dateLikeToIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return value
}

function calendarDateText(value: Date | string | null): string | null {
  if (!(value instanceof Date)) return value
  // PostgreSQL DATE is decoded as local midnight in the Core process.
  const year = String(value.getFullYear()).padStart(4, '0')
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function calendarEventStart(row: CalendarEventRow): string | null {
  return row.is_all_day ? calendarDateText(row.start_date) : dateLikeToIso(row.start_time)
}

export function calendarEventEnd(row: CalendarEventRow): string | null {
  return row.is_all_day ? calendarDateText(row.end_date) : dateLikeToIso(row.end_time)
}

export function normalizeCalendarTitle(value: string | null | undefined): string | null {
  const title = value?.trim()
  if (!title || /^(untitled|untitled event|ohne titel)$/i.test(title)) return null
  return title
}

const CALENDAR_WEEKDAY_FORMAT = new Intl.DateTimeFormat('de-AT', {
  weekday: 'long', timeZone: 'Europe/Vienna',
})

/** Date-only calendar values keep their civil date; instants use Vienna including DST. */
export function calendarWeekday(value: string | null): string | null {
  if (!value) return null
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00Z` : value)
  return Number.isFinite(date.getTime()) ? CALENDAR_WEEKDAY_FORMAT.format(date) : null
}

const CALENDAR_CIVIL_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/Vienna',
})

function calendarCivilDay(value: string | Date | null): number | null {
  if (!value) return null
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`)
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
      ? date.getTime() / 86_400_000 : null
  }
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  const parts = CALENDAR_CIVIL_DATE_FORMAT.formatToParts(date)
  const part = (kind: Intl.DateTimeFormatPartTypes) => Number(parts.find(item => item.type === kind)?.value)
  const civil = new Date(0)
  civil.setUTCFullYear(part('year'), part('month') - 1, part('day'))
  return civil.getTime() / 86_400_000
}

/** Start-date relation in Vienna civil days, not elapsed 24-hour periods (DST-safe). */
export function calendarDateRelation(value: string | null, now: Date = new Date()) {
  const eventDay = calendarCivilDay(value)
  const today = calendarCivilDay(now)
  if (eventDay === null || today === null) return { relative_to_now: null, days_from_now: null }
  const days = eventDay - today
  return { relative_to_now: days < 0 ? 'past' : days > 0 ? 'future' : 'today', days_from_now: days }
}

export function buildCalendarTimeLabel(row: CalendarEventRow): string {
  const start = calendarEventStart(row)
  const end = calendarEventEnd(row)
  if (!start && !end) return 'Time unavailable'
  if (row.is_all_day) return end && start !== end ? `${start} through ${end}` : `${start}`
  return end ? `${start} to ${end}` : `${start}`
}

export function resolveCalendarIntent(
  payload: CalendarEventLookupManyPayload
): CalendarEventIntent {
  return payload.intent ?? 'overview'
}

export function resolveCalendarIncludeAllDay(payload: CalendarEventLookupManyPayload): boolean {
  if (payload.include_all_day != null) return payload.include_all_day
  return resolveCalendarIntent(payload) !== 'preparation'
}

export const isSensitiveCalendarEvent = (row: CalendarEventRow): boolean => isPrivateCalendarEvent(row)

export function resolveCalendarDisplayPolicy(row: CalendarEventRow): CalendarDisplayPolicy {
  return isSensitiveCalendarEvent(row) ? 'redacted' : 'show'
}

export function sanitizeCalendarLabel(row: CalendarEventRow): string | null {
  const ownerName = calendarOwnerSettingsSchema.parse(row.calendar_owner_settings ?? {}).display_name
  if (ownerName) return ownerName
  const candidates = [row.calendar_name, row.account_label].filter((value): value is string =>
    Boolean(value?.trim())
  )

  for (const candidate of candidates) {
    const withoutEmail = candidate
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '')
      .replace(/\s*[/|:;-]\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!withoutEmail) continue
    if (/^[a-f0-9-]{24,}$/i.test(withoutEmail)) continue
    if (/^(calendar|kalender)$/i.test(withoutEmail) && candidate !== withoutEmail) continue
    return truncateText(withoutEmail, 80)
  }

  return null
}

export function classifyCalendarEvent(params: {
  row: CalendarEventRow
  title: string | null
  cleanedDescription: string | null
  attendees: CalendarAttendeeRow[]
  meetingUrl: string | null
}): {
  category: CalendarPreparationCategory
  reasons: string[]
} {
  const { row, title, cleanedDescription, attendees, meetingUrl } = params
  const text = `${title ?? ''} ${row.location ?? ''}`.toLowerCase()
  const reasons: string[] = []

  if (row.status === 'cancelled' || row.status === 'tentative') {
    return {
      category: 'cancelled_or_tentative',
      reasons: [row.status === 'cancelled' ? 'event is cancelled' : 'event is tentative'],
    }
  }

  if (text.match(/\b(holiday|feiertag|week\s+\d+|kw\s+\d+)\b/)) {
    return {
      category: 'holiday_or_calendar_marker',
      reasons: ['calendar marker or holiday'],
    }
  }

  if (text.match(/\b(anfahrt|rückfahrt|rueckfahrt|fahrt|travel|drive|buffer|blocker)\b/)) {
    reasons.push('travel, buffer, or blocker wording')
    if (!cleanedDescription && attendees.length === 0 && !meetingUrl) {
      return {
        category: 'travel_or_buffer',
        reasons,
      }
    }
  }

  if (!title) {
    return {
      category: 'low_information',
      reasons: ['missing meaningful title'],
    }
  }

  if (cleanedDescription) reasons.push('description available')
  if (attendees.length > 0) reasons.push('attendees available')
  if (row.location) reasons.push('location available')
  if (meetingUrl) reasons.push('meeting link available')
  if (text.match(/\b(gmbh|ag|kg|inc|llc|ltd|corp|company|kunde|client|partner|projekt)\b/)) {
    reasons.push('business context in title or location')
  }

  const evidenceScore = [
    Boolean(cleanedDescription),
    attendees.length > 0,
    Boolean(row.location),
    Boolean(meetingUrl),
    Boolean(text.match(/\b(gmbh|ag|kg|inc|llc|ltd|corp|company|kunde|client|partner|projekt)\b/)),
  ].filter(Boolean).length

  if (evidenceScore >= 2) {
    return {
      category: 'candidate',
      reasons,
    }
  }

  return {
    category: evidenceScore === 1 ? 'maybe' : 'low_information',
    reasons: reasons.length ? reasons : ['limited preparation evidence'],
  }
}

export function groupCalendarAttendees(
  rows: CalendarAttendeeRow[]
): Map<string, CalendarAttendeeRow[]> {
  const grouped = new Map<string, CalendarAttendeeRow[]>()
  for (const row of rows) {
    const list = grouped.get(row.calendar_event_id) ?? []
    list.push(row)
    grouped.set(row.calendar_event_id, list)
  }
  return grouped
}

export async function loadCalendarAttendeesByEventIds(
  db: Db,
  eventIds: string[]
): Promise<Map<string, CalendarAttendeeRow[]>> {
  if (eventIds.length === 0) return new Map()
  const rows = (await db
    .selectFrom('calendar_attendee')
    .select([
      'id',
      'calendar_event_id',
      'name',
      'email',
      'role',
      'response_status',
      'is_organizer',
      'is_self',
    ])
    .where('calendar_event_id', 'in', eventIds)
    .execute()) as CalendarAttendeeRow[]
  return groupCalendarAttendees(rows)
}

export function calendarAttendeePreview(attendees: CalendarAttendeeRow[], max = 8) {
  return attendees.slice(0, max).map((attendee) => ({
    name: attendee.name ?? null,
    email: attendee.email ?? null,
    role: attendee.role ?? null,
    response_status: attendee.response_status ?? null,
    is_organizer: Boolean(attendee.is_organizer),
    is_self: Boolean(attendee.is_self),
  }))
}

export function buildCalendarEventEnrichment(params: {
  row: CalendarEventRow
  cleanedDescription: string | null
  attendees: CalendarAttendeeRow[]
  meetingUrl: string | null
  classification: { reasons: string[] }
}) {
  const { row, cleanedDescription, attendees, meetingUrl, classification } = params
  const hasActionItems = Array.isArray(row.ai_action_items)
    ? row.ai_action_items.length > 0
    : Boolean(row.ai_action_items)
  const hasAgenda = Boolean(cleanedDescription || row.ai_summary || hasActionItems)
  const externalAttendeeCount = attendees.filter((attendee) => !attendee.is_self).length

  return {
    attendee_count: attendees.length,
    has_attendees: attendees.length > 0,
    has_agenda: hasAgenda,
    has_location: Boolean(row.location),
    is_recurring: Boolean(row.recurrence_rule || row.recurrence_raw),
    is_external: externalAttendeeCount > 0,
    has_conference_link: Boolean(meetingUrl),
    preparation_signals: classification.reasons,
  }
}

export function isPreparationCandidate(params: {
  row: CalendarEventRow
  displayPolicy: CalendarDisplayPolicy
  classification: { category: CalendarPreparationCategory }
  enrichment: ReturnType<typeof buildCalendarEventEnrichment>
  prepared?: CalendarPreparedSemantics | null
}): boolean {
  const { row, displayPolicy, classification, enrichment, prepared } = params
  if (displayPolicy !== 'show') return false
  if (
    prepared?.semantic_source === 'subscription_noise' ||
    prepared?.display_policy === 'show_if_user_asks_complete_schedule' ||
    prepared?.display_policy === 'omit_from_preparation' ||
    prepared?.display_policy === 'omit'
  ) {
    return false
  }
  if (row.is_all_day) return false
  if (row.status === 'cancelled') return false
  if (classification.category === 'holiday_or_calendar_marker') return false

  if (prepared) {
    const inferredEntityCount =
      prepared.inferred_persons.length +
      prepared.inferred_companies.length +
      prepared.inferred_topics.length
    if (prepared.preparation_status === 'ready') return true
    if (inferredEntityCount > 0 && prepared.preparation_status !== 'missing') return true
    if (
      prepared.calendar_intent_type === 'confirmed_meeting' ||
      prepared.calendar_intent_type === 'tentative_meeting' ||
      prepared.calendar_intent_type === 'scheduling_option'
    ) {
      return true
    }
    if (
      prepared.detail_required &&
      prepared.preparation_status === 'weak' &&
      (enrichment.has_agenda || enrichment.has_location || inferredEntityCount > 0)
    ) {
      return true
    }
  }

  if (classification.category === 'travel_or_buffer') {
    return enrichment.has_agenda || enrichment.has_attendees || enrichment.has_location
  }

  return (
    enrichment.has_agenda ||
    enrichment.has_attendees ||
    enrichment.has_location ||
    enrichment.has_conference_link ||
    enrichment.is_external
  )
}

export function calendarEventResponse(
  input: CanonicalAgentExecutorInput,
  row: CalendarEventRow,
  attendees: CalendarAttendeeRow[],
  detail: boolean,
  prepared?: CalendarPreparedSemantics | null,
  now: Date = new Date(),
  /** A list that holds everything a reader needs, so that no second read of an entry is necessary. */
  complete = false
) {
  const cleanedDescription = stripHtml(row.description)
  const organizer = attendees.find((attendee) => attendee.is_organizer) ?? null
  const self = attendees.find((attendee) => attendee.is_self) ?? null
  const meetingUrl = pickCalendarMeetingUrl(row.conference)
  const title = normalizeCalendarTitle(row.title) || normalizeCalendarTitle(row.series_master_title)
  const preparation = classifyCalendarEvent({
    row,
    title,
    cleanedDescription,
    attendees,
    meetingUrl,
  })
  const displayPolicy = resolveCalendarDisplayPolicy(row)
  const enrichment = buildCalendarEventEnrichment({
    row,
    cleanedDescription,
    attendees,
    meetingUrl,
    classification: preparation,
  })

  const ref = calendarEventRef(input, row.id)

  if (displayPolicy === 'redacted') {
    return {
      ...calendarPreparedToolFields(input, prepared, ref),
      // The prepared names come from the title, the text and the people, which a private event does not show.
      semantic_matches: [], semantic_interpretations: [], inferred_persons: [], inferred_companies: [], inferred_topics: [],
      ref,
      title: PRIVATE_EVENT_TITLE,
      display_policy: displayPolicy,
      time_label: buildCalendarTimeLabel(row),
      starts_at: calendarEventStart(row),
      ends_at: calendarEventEnd(row),
      start_weekday: calendarWeekday(calendarEventStart(row)),
      end_weekday: calendarWeekday(calendarEventEnd(row)),
      weekday_timezone: 'Europe/Vienna',
      ...calendarDateRelation(calendarEventStart(row), now),
      timezone: null,
      is_all_day: Boolean(row.is_all_day),
      status: row.status ?? 'confirmed',
      calendar_label: sanitizeCalendarLabel(row),
    }
  }

  const calendarSettings = effectiveCalendarSettings({ name: row.calendar_name ?? '', owner_settings: row.calendar_owner_settings ?? {} })
  return {
    ref,
    title,
    has_meaningful_title: Boolean(title),
    time_label: buildCalendarTimeLabel(row),
    starts_at: calendarEventStart(row),
    ends_at: calendarEventEnd(row),
    start_weekday: calendarWeekday(calendarEventStart(row)),
    end_weekday: calendarWeekday(calendarEventEnd(row)),
    weekday_timezone: 'Europe/Vienna',
    ...calendarDateRelation(calendarEventStart(row), now),
    start: calendarEventStart(row),
    end: calendarEventEnd(row),
    timezone: null,
    start_time: dateLikeToIso(row.start_time),
    end_time: dateLikeToIso(row.end_time),
    start_date: row.is_all_day ? calendarDateText(row.start_date) : row.start_date,
    end_date: row.is_all_day ? calendarDateText(row.end_date) : row.end_date,
    is_all_day: Boolean(row.is_all_day),
    status: row.status ?? 'confirmed',
    visibility: row.visibility ?? 'default',
    location: row.location ?? null,
    meeting_url: meetingUrl,
    calendar_ref: row.calendar_container_id ? calendarRef(input, row.calendar_container_id) : null,
    calendar_label: sanitizeCalendarLabel(row),
    calendar_description: calendarSettings.description,
    calendar_weight: calendarSettings.weight,
    calendar_priority_context: calendarPriorityContext(calendarSettings.weight),
    ...(row.source_provider === 'google' ? { reminder_policy: googleReminderPolicy(
      (row.raw as { reminders?: unknown } | null)?.reminders,
      (row.calendar_attributes as { defaultReminders?: unknown } | null)?.defaultReminders,
    ) } : {}),
    attendee_count: attendees.length,
    organizer: organizer
      ? {
          name: organizer.name ?? null,
          email: organizer.email ?? null,
        }
      : null,
    self_response_status: self?.response_status ?? null,
    attendees: detail || complete
      ? calendarAttendeePreview(attendees, 100)
      : calendarAttendeePreview(attendees),
    ai_summary: row.ai_summary ?? null,
    ai_action_items: detail ? row.ai_action_items : undefined,
    recurrence_rule: detail ? row.recurrence_rule : undefined,
    description_text: detail ? truncateText(cleanedDescription, 12_000) : undefined,
    description_summary: truncateText(row.ai_summary || cleanedDescription, detail ? 2_000 : 500),
    description_preview: detail ? undefined : truncateText(cleanedDescription, complete ? 12_000 : 500),
    enrichment,
    ...calendarPreparedToolFields(input, prepared, ref),
  }
}

export function calendarPreparedToolFields(
  input: CanonicalAgentExecutorInput,
  prepared: CalendarPreparedSemantics | null | undefined,
  ref: string
) {
  if (!prepared) {
    return {
      semantic_source: 'event',
      semantic_inherited: false,
      series_ref: null,
      series_refresh_state: 'missing',
      display_policy: 'show',
      attendee_source_state: 'unknown',
      attendee_count_source: 0,
      attendee_count_inferred: 0,
      calendar_intent_type: 'unknown',
      confirmation_state: 'unknown',
      availability_semantics: 'unknown',
      semantic_matches: [],
      semantic_interpretations: [],
      inferred_persons: [],
      inferred_companies: [],
      inferred_topics: [],
      preparation_status: 'unknown',
      importance_score: 0,
      urgency_score: 0,
      preparation_score: 0,
      confidence_score: 0,
      missing_data_flags: ['prepared_metadata_missing'],
      ambiguity_flags: ['prepared_metadata_missing'],
      detail_required: true,
      detail_reason: 'Prepared calendar metadata is missing.',
      safe_to_answer_from_overview: false,
      recommended_next_tool_calls: [
        {
          tool: 'calendar_event_lookup_one',
          reason: 'Prepared calendar metadata is missing.',
          payload_preview: { selector_type: 'event_ref', event_ref: ref },
        },
      ],
    }
  }

  return {
    semantic_source: prepared.semantic_source,
    semantic_inherited: prepared.semantic_inherited,
    series_ref: calendarSeriesRef(input, prepared.series_key),
    series_refresh_state: prepared.series_refresh_state,
    display_policy: prepared.display_policy,
    attendee_source_state: prepared.attendee_source_state,
    attendee_count_source: prepared.attendee_count_source,
    attendee_count_inferred: prepared.attendee_count_inferred,
    calendar_intent_type: prepared.calendar_intent_type,
    confirmation_state: prepared.confirmation_state,
    availability_semantics: prepared.availability_semantics,
    semantic_matches: prepared.semantic_matches,
    semantic_interpretations: prepared.semantic_matches,
    inferred_persons: prepared.inferred_persons,
    inferred_companies: prepared.inferred_companies,
    inferred_topics: prepared.inferred_topics,
    preparation_status: prepared.preparation_status,
    importance_score: prepared.importance_score,
    urgency_score: prepared.urgency_score,
    preparation_score: prepared.preparation_score,
    confidence_score: prepared.confidence_score,
    missing_data_flags: prepared.missing_data_flags,
    ambiguity_flags: prepared.ambiguity_flags,
    detail_required: prepared.detail_required,
    detail_reason: prepared.detail_reason,
    safe_to_answer_from_overview: prepared.safe_to_answer_from_overview,
    recommended_next_tool_calls: prepared.recommended_next_tool_calls.map((call) => ({
      ...call,
      payload_preview: {
        ...((call.payload_preview as Record<string, unknown> | undefined) ?? {}),
        selector_type: 'event_ref',
        event_ref: ref,
      },
    })),
  }
}

/**
 * Keep literal text/wildcard search; title lexemes also match German compounds in either direction.
 * Partial lexemes need three characters: the measured Notartermin probe otherwise matched 98
 * unrelated rows through one/two-letter initials. Whole short lexemes still match exactly.
 * A private event is matched by what a reader of it sees, its placeholder title. Found by its real title, text or
 * place, "Private event, 10:00" would tell what it is about.
 */
export function calendarQueryPredicate(queryText: string, titleOnly = false) {
  const pattern = `%${queryText}%`
  const visibleTitle = sql`case when ${privateCalendarEvent('ce')} then ${sql.lit(PRIVATE_EVENT_TITLE)} else ce.title end`
  // Only an open event reads its series, and only an open series has words for it.
  const series = (column: 'title' | 'description' | 'location') =>
    sql`case when ${privateCalendarEvent('series_master')} then null else ${sql.ref(`series_master.${column}`)} end`
  const title = titleOnly ? visibleTitle : sql`case when ${privateCalendarEvent('ce')} then ${sql.lit(PRIVATE_EVENT_TITLE)} else concat_ws(' ', ce.title, ${series('title')}) end`
  const literalMatch = titleOnly
    ? sql`${visibleTitle} ILIKE ${pattern}`
    : sql`case when ${privateCalendarEvent('ce')} then ${sql.lit(PRIVATE_EVENT_TITLE)} ILIKE ${pattern} else (
      ce.title ILIKE ${pattern} OR ce.description ILIKE ${pattern}
      OR ce.location ILIKE ${pattern} OR ce.ai_summary ILIKE ${pattern}
      OR ${series('title')} ILIKE ${pattern} OR ${series('description')} ILIKE ${pattern}
      OR ${series('location')} ILIKE ${pattern}) end`
  return sql<boolean>`(
    ${literalMatch}
    OR EXISTS (
      SELECT 1
      FROM unnest(tsvector_to_array(to_tsvector('german', ${queryText}))) AS q(term)
      CROSS JOIN unnest(tsvector_to_array(to_tsvector('german', coalesce(${title}, '')))) AS t(term)
      WHERE q.term = t.term OR (
        char_length(q.term) >= 3 AND char_length(t.term) >= 3
        AND (strpos(q.term, t.term) > 0 OR strpos(t.term, q.term) > 0)
      )
    )
  )`
}

function calendarProviderCancellationProof(raw: string) {
  return sql<boolean>`(
    ${sql.ref(raw)}->>'isCancelled' = 'true'
    OR ${sql.ref(raw)}->>'status' = 'cancelled'
    OR ${sql.ref(raw)}->'@removed'->>'reason' = 'deleted'
  )`
}

export async function loadCalendarEventRows(
  db: Db,
  input: CanonicalAgentExecutorInput,
  payload: CalendarEventLookupManyPayload,
  options: { completeAvailability?: boolean; page?: { at: string; id: string } | null; until?: Date } = {}
): Promise<{ rows: CalendarEventRow[]; hasDisabledMatches: boolean; hiddenCount: number }> {
  const userId = requireCalendarUserId(input)
  const start = new Date(payload.range.start)
  const end = new Date(payload.range.end)
  const limit = Math.max(1, Math.min(payload.limit ?? 20, 50))
  // A derived availability read must inspect every busy event, not the event-preview limit.
  // This server-only option is never accepted by a public tool or workspace schema.
  const completeAvailability = options.completeAvailability === true && payload.intent === 'availability'
  const includeAllDay = resolveCalendarIncludeAllDay(payload)
  const includeProviderCancellations = options.page !== undefined &&
    (payload.status === 'cancelled' || payload.include_cancelled === true) &&
    Boolean(payload.participant_name || payload.participant_email)

  // The inventory splits on overrides, access and owner preferences. Split again
  // at both inclusive range edges and either side of the cursor millisecond, so
  // the existing predicates are constant over each remaining run of equal slots.
  const owner = { tenantId: input.tenantId, userId }
  const cursor = options.page && Date.parse(options.page.at)
  const boundaries = [start.getTime() - 1, end.getTime() + 1]
  if (typeof cursor === 'number') boundaries.push(cursor, cursor + 1)
  const inventory = await readCompactCalendarInventory(db, owner, boundaries, null, options.page !== undefined, options.until)
  const slots: { id: string; weight: number; step: number }[] = []
  for (const row of inventory) {
    if (row.start_time > end || row.end_time < start) continue
    const { anchor, count, step_ms, original } = row.occurrences
    // No single run can contribute more than the page size to the global
    // ordered page. Carry the remaining count through the same SQL filters.
    // Free/busy consumes whole runs, including gaps between short events.
    const take = completeAvailability ? 1 : Math.min(count, limit)
    for (let i = 0; i < take; i++) {
      slots.push({ id: calendarOccurrenceId(anchor, Date.parse(original) + i * step_ms),
        weight: i === 0 ? count - take + 1 : 1, step: step_ms })
    }
  }
  const events = sql<Selectable<Database['calendar_event']>>`(
    select event.*, coalesce(span.weight, 1) as slot_weight, span.step as slot_step
    from ${calendarOccurrenceRows(owner, { virtualIds: slots.map(s => s.id) })} event
    left join jsonb_to_recordset(${JSON.stringify(slots)}::jsonb) span(id uuid, weight bigint, step bigint)
      on span.id=event.id
  )`
  let query: any = db
    .selectFrom(events.as('ce'))
    .leftJoin('external_container as ec', 'ec.id', 'ce.calendar_container_id')
    .leftJoin('integration_account as ia', 'ia.id', 'ce.source_account_id')
    .leftJoin('calendar_event as series_master', (join) =>
      join
        .onRef('series_master.tenant_id', '=', 'ce.tenant_id')
        .onRef('series_master.user_id', '=', 'ce.user_id')
        .onRef('series_master.source_provider', '=', 'ce.source_provider')
        .onRef('series_master.source_account_id', '=', 'ce.source_account_id')
        .onRef('series_master.source_object_id', '=', 'ce.series_master_source_object_id')
        .on('series_master.deleted_at', 'is', null)
    )
    .select([
      'ce.id',
      'ce.tenant_id',
      'ce.user_id',
      'ce.source_provider',
      'ce.source_account_id',
      'ce.source_object_id',
      'ce.ical_uid',
      'ce.calendar_container_id',
      'ce.title',
      'ce.description',
      'ce.location',
      'ce.is_all_day',
      'ce.start_time',
      'ce.end_time',
      'ce.start_date',
      'ce.end_date',
      'ce.status',
      'ce.visibility',
      'ce.recurrence_rule',
      'ce.recurrence_raw',
      'ce.series_master_source_object_id',
      'ce.recurrence_id',
      'ce.original_start_time',
      'ce.conference',
      'ce.raw',
      'ce.created_at',
      'ce.updated_at',
      'ce.source_last_modified_at',
      'ce.ai_summary',
      'ce.ai_action_items',
      'ec.name as calendar_name',
      'ec.owner_settings as calendar_owner_settings',
      'ec.source_container_id as calendar_source_container_id',
      'ec.attributes as calendar_attributes',
      'ia.account_label',
      'ia.account_email',
      'ia.status as account_status',
      'series_master.title as series_master_title',
      sql<number>`sum(ce.slot_weight) over()`.as('total_count'),
    ])
    .where('ce.tenant_id', '=', input.tenantId)
    .where('ce.user_id', '=', userId)
    .where(completeAvailability
      ? sql<boolean>`(
          COALESCE(ce.start_time, ce.start_date::timestamp AT TIME ZONE ${payload.timezone ?? 'UTC'}) <= ${end}
          AND COALESCE(ce.end_time, (COALESCE(ce.end_date, ce.start_date) + 1)::timestamp AT TIME ZONE ${payload.timezone ?? 'UTC'}) >= ${start}
        )`
      : sql<boolean>`(
          COALESCE(ce.start_time, ce.start_date::timestamptz) <= ${end}
          AND COALESCE(ce.end_time, ce.end_date::timestamptz) >= ${start}
        )`
    )

  if (completeAvailability) query = query.select([
    sql<number>`ce.slot_weight::float8`.as('occurrence_count'),
    sql<number | null>`ce.slot_step::float8`.as('occurrence_step_ms'),
  ])
  if (includeProviderCancellations) {
    // A provider cancellation is historical evidence. A sync reconciliation that only found an
    // item missing, a local deletion, or a projected series head is insufficient.
    query = query
      .select(sql<Date | null>`case when ce.deleted_at is not null then coalesce(
        (ce.raw->'sara_provider_deletion'->>'provider_received_at')::timestamptz, ce.deleted_at
      ) end`.as('provider_cancelled_at'))
      .where(sql<boolean>`(
        ce.deleted_at IS NULL OR (
          ce.status = 'cancelled' AND ce.sync_state = 'tombstoned'
          AND ce.raw->'sara_provider_deletion'->>'reason' IN ('provider_deleted', 'provider_series_deleted')
          AND (
            ${calendarProviderCancellationProof('ce.raw')} OR (
              ce.raw->'sara_provider_deletion'->>'reason' = 'provider_series_deleted'
              AND EXISTS (
                SELECT 1 FROM calendar_event AS cancelled_series
                WHERE cancelled_series.tenant_id = ce.tenant_id
                  AND cancelled_series.user_id = ce.user_id
                  AND cancelled_series.source_provider = ce.source_provider
                  AND cancelled_series.source_account_id = ce.source_account_id
                  AND cancelled_series.calendar_container_id = ce.calendar_container_id
                  AND cancelled_series.source_object_id = ce.series_master_source_object_id
                  AND cancelled_series.deleted_at IS NOT NULL
                  AND cancelled_series.status = 'cancelled'
                  AND cancelled_series.raw->'sara_provider_deletion'->>'deleted_at' =
                      ce.raw->'sara_provider_deletion'->>'deleted_at'
                  AND ${calendarProviderCancellationProof('cancelled_series.raw')}
              )
            )
          )
        )
      )`)
  } else {
    query = query.where('ce.deleted_at', 'is', null)
  }

  if (!includeAllDay) {
    query = query.where('ce.is_all_day', '=', false)
  }

  const status = payload.status ?? 'all'
  if (status !== 'all') {
    query = query.where('ce.status', '=', status)
  } else if (payload.include_cancelled !== true) {
    query = query.where('ce.status', '!=', 'cancelled')
  }

  const visibility = payload.visibility ?? 'all'
  if (visibility !== 'all') {
    query = query.where('ce.visibility', '=', visibility)
  }

  const calendarIds = resolveCalendarIds(input, payload.calendar_refs)
  if (payload.calendar_refs?.length && calendarIds.length !== payload.calendar_refs.length) {
    throw new Error(
      validationError('One or more calendar_refs are unknown in this run.', {
        provided_refs: payload.calendar_refs,
      })
    )
  }
  if (calendarIds.length) {
    query = query.where('ce.calendar_container_id', 'in', calendarIds)
  }

  if (payload.query_text?.trim()) {
    const queryText = payload.query_text.trim()
    const activeMatch = calendarQueryPredicate(queryText)
    query = query.where(includeProviderCancellations
      ? sql<boolean>`(
          (ce.deleted_at IS NULL AND ${activeMatch})
          OR (ce.deleted_at IS NOT NULL AND ${calendarQueryPredicate(queryText, true)})
        )`
      : activeMatch)
  }

  // Who takes part in a private event is not shown, so asking for a person does not find it either.
  if (payload.participant_email?.trim() || payload.participant_name?.trim() || payload.participant_emails)
    query = query.where(sql<boolean>`not ${privateCalendarEvent('ce')}`)

  if (payload.participant_email?.trim()) {
    const email = payload.participant_email.trim().toLowerCase()
    query = query.where((eb: any) =>
      eb.exists(
        eb
          .selectFrom('calendar_attendee as ca')
          .select((qb: any) => qb.val(1))
          .whereRef('ca.calendar_event_id', '=', 'ce.id')
          .where(sql<boolean>`lower(ca.email) = ${email}`)
      )
    )
  }

  if (payload.participant_emails) {
    const emails = payload.participant_emails
    query = query.where((eb: any) =>
      eb.exists(
        eb
          .selectFrom('calendar_attendee as ca')
          .select((qb: any) => qb.val(1))
          .whereRef('ca.calendar_event_id', '=', 'ce.id')
          .where('ca.email_norm', 'in', emails)
      )
    ).where((eb: any) => eb.not(eb.exists(
      eb.selectFrom('object_ref as policy').select((qb: any) => qb.val(1))
        .whereRef('policy.tenant_id', '=', 'ce.tenant_id')
        .where('policy.object_type', '=', 'calendar_event')
        .whereRef('policy.object_id', '=', 'ce.id')
        .where((qb: any) => qb.or([qb('policy.no_ai_usage', '=', true), qb('policy.deleted_at', 'is not', null)]))
    )))
  }

  if (payload.participant_name?.trim()) {
    const name = `%${payload.participant_name.trim()}%`
    query = query.where((eb: any) =>
      eb.exists(
        eb
          .selectFrom('calendar_attendee as ca')
          .select((qb: any) => qb.val(1))
          .whereRef('ca.calendar_event_id', '=', 'ce.id')
          .where('ca.name', 'ilike', name)
      )
    )
  }

  // Check only existence under the same range and filters, before adding the keyset
  // position. Disabled-calendar content is never selected, including when zero rows are visible.
  const disabledMatch = options.page !== undefined
    ? db.selectNoFrom(eb => eb.exists(
        query.clearSelect()
          .whereRef('ec.tenant_id', '=', 'ce.tenant_id')
          .whereRef('ec.user_id', '=', 'ce.user_id')
          .where(sql<boolean>`not ${calendarActiveSql('ec')}`)
          .select(sql<number>`1`.as('match'))
      ).as('has_disabled_matches')).executeTakeFirstOrThrow()
    : undefined
  query = query.where(calendarActiveSql('ec'))
  // A personal display preference cannot release a busy slot. Exact searches
  // can include hidden items while disabled calendars remain inaccessible.
  const hidden = payload.intent !== 'availability' && payload.include_hidden !== true
    ? query.clearSelect().where(sql<boolean>`not ${calendarItemVisibleSql('ce','ec')}`)
      .select(sql<number>`coalesce(sum(ce.slot_weight),0)::float8`.as('count')).executeTakeFirst()
    : undefined
  if (hidden) query = query.where(calendarItemVisibleSql('ce','ec'))

  if (options.page !== undefined) {
    const startKey = sql`COALESCE(ce.start_time, ce.start_date::timestamptz)`
    query = query.select(sql<string>`to_char(${startKey} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('cursor_start'))
    if (options.page) query = query.where(sql<boolean>`(${startKey}, ce.id) > (${options.page.at}::timestamptz, ${options.page.id}::uuid)`)
    query = query.orderBy(startKey, 'asc').orderBy('ce.id', 'asc')
  } else {
    query = query.orderBy('ce.start_time', 'asc').orderBy('ce.start_date', 'asc')
      .orderBy(calendarWeightSql('ec'), 'desc')
  }
  if (!completeAvailability) query = query.limit(limit)
  const [rows, scope, omitted] = await Promise.all([query.execute() as Promise<CalendarEventRow[]>, disabledMatch, hidden])
  return { rows, hasDisabledMatches: scope?.has_disabled_matches === true, hiddenCount: omitted?.count ?? 0 }
}

/** The one rule for which exact events this user may read. Detail read and source check share it. */
export function readableCalendarEvents(
  db: Db, input: CanonicalAgentExecutorInput, eventIds: readonly string[],
) {
  return db
    .selectFrom(calendarOccurrenceRows({ tenantId: input.tenantId, userId: requireCalendarUserId(input) }, { ids: eventIds }).as('ce'))
    .leftJoin('external_container as ec', 'ec.id', 'ce.calendar_container_id')
    .where('ce.tenant_id', '=', input.tenantId)
    .where('ce.user_id', '=', requireCalendarUserId(input))
    .where(sql<boolean>`ce.id = ANY(${eventIds}::uuid[])`)
    .where('ce.deleted_at', 'is', null)
    .where(calendarActiveSql('ec'))
}

function calendarEventRows(db: Db, input: CanonicalAgentExecutorInput, eventIds: readonly string[]) {
  return readableCalendarEvents(db, input, eventIds)
    .leftJoin('integration_account as ia', 'ia.id', 'ce.source_account_id')
    .leftJoin('calendar_event as series_master', (join) =>
      join
        .onRef('series_master.tenant_id', '=', 'ce.tenant_id')
        .onRef('series_master.user_id', '=', 'ce.user_id')
        .onRef('series_master.source_provider', '=', 'ce.source_provider')
        .onRef('series_master.source_account_id', '=', 'ce.source_account_id')
        .onRef('series_master.source_object_id', '=', 'ce.series_master_source_object_id')
        .on('series_master.deleted_at', 'is', null)
    )
    .select([
      'ce.id',
      'ce.tenant_id',
      'ce.user_id',
      'ce.source_provider',
      'ce.source_account_id',
      'ce.source_object_id',
      'ce.ical_uid',
      'ce.calendar_container_id',
      'ce.title',
      'ce.description',
      'ce.location',
      'ce.is_all_day',
      'ce.start_time',
      'ce.end_time',
      'ce.start_date',
      'ce.end_date',
      'ce.status',
      'ce.visibility',
      'ce.recurrence_rule',
      'ce.recurrence_raw',
      'ce.series_master_source_object_id',
      'ce.recurrence_id',
      'ce.original_start_time',
      'ce.conference',
      'ce.raw',
      'ce.created_at',
      'ce.updated_at',
      'ce.source_last_modified_at',
      'ce.ai_summary',
      'ce.ai_action_items',
      'ec.name as calendar_name',
      'ec.owner_settings as calendar_owner_settings',
      'ec.source_container_id as calendar_source_container_id',
      'ec.attributes as calendar_attributes',
      'ia.account_label',
      'ia.account_email',
      'ia.status as account_status',
      'series_master.title as series_master_title',
    ])
}

export async function loadCalendarEventById(
  db: Db,
  input: CanonicalAgentExecutorInput,
  eventId: string
): Promise<CalendarEventRow | null> {
  return (await calendarEventRows(db, input, [eventId]).executeTakeFirst()) as CalendarEventRow | null
}

/** The same exact read for several events in one statement. An event this user may not read has no row. */
export async function loadCalendarEventsByIds(
  db: Db, input: CanonicalAgentExecutorInput, eventIds: readonly string[],
): Promise<CalendarEventRow[]> {
  return eventIds.length ? await calendarEventRows(db, input, eventIds).execute() as CalendarEventRow[] : []
}

export function calendarRowStartDate(row: CalendarEventRow): Date | null {
  const value = row.is_all_day ? row.start_date : row.start_time
  if (!value) return null
  const date =
    value instanceof Date ? value : new Date(row.is_all_day ? `${value}T00:00:00Z` : value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function calendarRowEndDate(row: CalendarEventRow): Date | null {
  const value = row.is_all_day ? row.end_date : row.end_time
  if (!value) return null
  const date =
    value instanceof Date ? value : new Date(row.is_all_day ? `${value}T00:00:00Z` : value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function addOmittedReason(reasons: Map<string, number>, reason: string): void {
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
}

export function formatOmittedReasons(reasons: Map<string, number>): string[] {
  return Array.from(reasons.entries()).map(([reason, count]) => `${reason}: ${count}`)
}

export function computeFreeRanges(
  payload: CalendarEventLookupManyPayload,
  rows: CalendarEventRow[],
  occupied: CalendarBusySpan[] = []
): Array<{ start: string; end: string; timezone: string | null }> {
  const rangeStart = new Date(payload.range.start)
  const rangeEnd = new Date(payload.range.end)
  if (Number.isNaN(rangeStart.getTime()) || Number.isNaN(rangeEnd.getTime())) return []

  const busyRanges = rows
    .filter((row) => {
      const raw = row.raw && typeof row.raw === 'object' && !Array.isArray(row.raw)
        ? row.raw as Record<string, unknown> : {}
      return row.status !== 'cancelled' && raw.transparency !== 'transparent' && raw.showAs !== 'free'
    })
    .flatMap((row) => {
      const start = calendarRowStartDate(row)
      const end = calendarRowEndDate(row)
      if (!start || !end) return []
      return [{ start: start.getTime(), end: end.getTime(), step: row.occurrence_step_ms ?? 0,
        count: row.occurrence_count ?? 1 }]
    })
    .concat(occupied)
    .flatMap(({ start, end, step, count }) => {
      const contiguous = end - start >= step
      const intervals = []
      for (let i = 0; i < (contiguous ? 1 : count); i++) {
        const from = Math.max(start + i * step, rangeStart.getTime())
        const to = Math.min(end + (contiguous ? count - 1 : i) * step, rangeEnd.getTime())
        if (to > from) intervals.push({ start: new Date(from), end: new Date(to) })
      }
      return intervals
    })
    .sort((a, b) => a.start.getTime() - b.start.getTime())

  const merged: Array<{ start: Date; end: Date }> = []
  for (const busy of busyRanges) {
    const last = merged.at(-1)
    if (last && busy.start <= last.end) {
      if (busy.end > last.end) last.end = busy.end
      continue
    }
    merged.push({ ...busy })
  }

  const free: Array<{ start: string; end: string; timezone: string | null }> = []
  let cursor = rangeStart
  for (const busy of merged) {
    if (busy.start > cursor) {
      free.push({
        start: cursor.toISOString(),
        end: busy.start.toISOString(),
        timezone: payload.timezone ?? null,
      })
    }
    if (busy.end > cursor) cursor = busy.end
  }
  if (cursor < rangeEnd) {
    free.push({
      start: cursor.toISOString(),
      end: rangeEnd.toISOString(),
      timezone: payload.timezone ?? null,
    })
  }
  return free
}

export function buildCalendarLookupManyResult(
  input: CanonicalAgentExecutorInput,
  payload: CalendarEventLookupManyPayload,
  rows: CalendarEventRow[],
  attendeesByEvent: Map<string, CalendarAttendeeRow[]>,
  preparedByEvent: Map<string, CalendarPreparedSemantics>,
  now: Date = new Date(),
  preserveAllRows = false,
  complete = false
) {
  const intent = resolveCalendarIntent(payload)
  const debug = payload.debug === true
  const omittedReasons = new Map<string, number>()
  let redactedCount = 0
  let dedupedCount = 0
  const seen = new Set<string>()
  const events: unknown[] = []
  const rangeConflictEvents: unknown[] = []
  const totalCount = Number(rows[0]?.total_count ?? rows.length)

  for (const row of rows) {
    if (row.provider_cancelled_at) {
      const cancellation = {
        status: 'cancelled',
        starts_at: calendarEventStart(row),
        cancelled_at: dateLikeToIso(row.provider_cancelled_at),
        title: isSensitiveCalendarEvent(row) ? PRIVATE_EVENT_TITLE : normalizeCalendarTitle(row.title),
      }
      events.push(debug ? redactCalendarEventForDebug(cancellation) : cancellation)
      continue
    }

    const attendees = attendeesByEvent.get(row.id) ?? []
    const cleanedDescription = stripHtml(row.description)
    const meetingUrl = pickCalendarMeetingUrl(row.conference)
    const title =
      normalizeCalendarTitle(row.title) || normalizeCalendarTitle(row.series_master_title)
    const classification = classifyCalendarEvent({
      row,
      title,
      cleanedDescription,
      attendees,
      meetingUrl,
    })
    const displayPolicy = resolveCalendarDisplayPolicy(row)
    const enrichment = buildCalendarEventEnrichment({
      row,
      cleanedDescription,
      attendees,
      meetingUrl,
      classification,
    })
    const dedupeKey = `${title ?? ''}|${calendarEventStart(row) ?? ''}|${calendarEventEnd(row) ?? ''}`
    if (!preserveAllRows && !title && seen.has(dedupeKey)) {
      dedupedCount += 1
      addOmittedReason(omittedReasons, 'duplicate low-information event')
      continue
    }
    seen.add(dedupeKey)

    if (displayPolicy === 'redacted') {
      redactedCount += 1
    }

    const event = calendarEventResponse(input, row, attendees, false, preparedByEvent.get(row.id), now, complete)
    rangeConflictEvents.push(event)

    if (intent === 'preparation') {
      const prepared = preparedByEvent.get(row.id)
      const candidate = isPreparationCandidate({
        row,
        displayPolicy,
        classification,
        enrichment,
        prepared,
      })
      if (!candidate) {
        addOmittedReason(omittedReasons, classification.category)
        continue
      }
    }

    events.push(debug ? redactCalendarEventForDebug(event) : event)
  }

  const conflicts = detectCalendarConflicts(events)
  const rangeConflicts = detectCalendarConflicts(rangeConflictEvents)
  const result: Record<string, unknown> = {
    range: payload.range,
    ...(payload.query_text?.trim() ? { search: {
      query: payload.query_text.trim(),
      terms: payload.query_text.trim().match(/[\p{L}\p{N}]+/gu) ?? [],
      matching: 'literal_text_or_german_title_compound',
      compound_min_chars: 3,
    } } : {}),
    timezone: payload.timezone ?? null,
    intent,
    total_count: totalCount,
    returned_count: events.length,
    redacted_count: redactedCount || undefined,
    conflicts,
    range_conflicts: intent === 'preparation' ? rangeConflicts : undefined,
    events,
  }

  if (intent === 'availability') {
    result.free_ranges = computeFreeRanges(payload, rows)
  }

  if (debug) {
    const omittedCount = Array.from(omittedReasons.values()).reduce((sum, count) => sum + count, 0)
    result.omitted_count = omittedCount
    result.omitted_reasons = formatOmittedReasons(omittedReasons)
    result.shaping_trace = {
      total_count: totalCount,
      returned_count: events.length,
      omitted_count: omittedCount,
      redacted_count: redactedCount,
      deduped_count: dedupedCount,
      returned_conflict_count: conflicts.length,
      range_conflict_count: rangeConflicts.length,
      include_all_day: resolveCalendarIncludeAllDay(payload),
      limit: Math.max(1, Math.min(payload.limit ?? 20, 50)),
      event_content_redacted: true,
    }
  }

  return result
}

export async function loadContactBySelector(
  db: Db,
  tenantId: string,
  selector: ContactSelector
): Promise<
  | { ok: true; value: ReturnType<typeof contactResponseFromRow> }
  | {
      ok: false
      error: StructuredToolError
    }
> {
  let query = db
    .selectFrom('contact as p')
    .select([
      'p.id',
      'p.first_name',
      'p.last_name',
      'p.nickname',
      'p.record_version',
      'p.contacts',
      currentContactCompanies(),
    ])
    .where('p.tenant_id', '=', tenantId)
    .where(contactAiReadablePredicate())

  const email = selector.selector_type === 'email_address' ? normalizeEmailAddress(selector.email_address) : null
  if (selector.selector_type === 'contact_id') {
    query = query.where('p.id', '=', selector.contact_id)
  } else if (selector.selector_type === 'email_address') {
    if (!email) {
      return {
        ok: false,
        error: {
          error_code: 'SCHEMA_VALIDATION_FAILED',
          message: 'email_address is required for selector_type=email_address.',
          runtime_retryable: false,
          planner_retryable: true,
        },
      }
    }
    query = query.where(contactMayHaveAddress('p', [email]))
  } else {
    query = query.where(
      sql<boolean>`lower(p.first_name) = ${selector.first_name.trim().toLowerCase()}`
    )
    if (selector.last_name) {
      query = query.where(
        sql<boolean>`lower(p.last_name) = ${selector.last_name.trim().toLowerCase()}`
      )
    }
  }

  let contacts = await (email ? query : query.limit(3)).execute()
  if (email) {
    // Whose main address it is decides before somebody who also has it.
    const holders = contacts.filter(contact => extractContactAddresses(contact.contacts).includes(email))
    const main = holders.filter(contact => extractContactAddresses(contact.contacts)[0] === email)
    contacts = main.length ? main : holders
  }
  if (!contacts.length) {
    if (selector.selector_type === 'name') {
      const fuzzyContacts = await fuzzyLoadContactByName(db, tenantId, selector)
      if (fuzzyContacts.length === 1) {
        return {
          ok: true,
          value: fuzzyContacts[0],
        }
      }
      if (fuzzyContacts.length > 1) {
        return {
          ok: false,
          error: {
            error_code: 'AMBIGUOUS_MATCH',
            message: 'Multiple contacts matched the name selector.',
            detected: {
              selector_type: selector.selector_type,
              requested_name: selectorDisplayName(selector),
              match_count: fuzzyContacts.length,
              candidates: fuzzyContacts.map((contact) => ({
                contact_id: contact.id,
                name: contactDisplayName(contact),
                emails: contact.emails,
                company_name: contact.company_name,
              })),
            },
            recovery: {
              strategy: 'ask_user_to_choose_contact_or_retry_with_email',
              example: {
                instruction:
                  'Ask the user which contact they mean, or use crm_contact_search_text to inspect candidates before continuing.',
              },
            },
            runtime_retryable: false,
            planner_retryable: true,
          },
        }
      }
    }
    return {
      ok: false,
      error: {
        error_code: 'NOT_FOUND',
        message: 'Contact not found',
        detected:
          selector.selector_type === 'name'
            ? {
                selector_type: selector.selector_type,
                requested_name: selectorDisplayName(selector),
              }
            : { selector_type: selector.selector_type },
        recovery: {
          strategy:
            selector.selector_type === 'name'
              ? 'continue_with_name_or_ask_user_for_email_if_exact_contact_required'
              : 'ask_user_for_a_different_contact_identifier',
          example: {
            instruction:
              selector.selector_type === 'name'
                ? 'For evidence search, continue with the literal name/email terms. Only ask the user if the exact CRM contact record is required.'
                : 'Ask the user for the correct contact id or email address.',
          },
        },
        runtime_retryable: false,
        planner_retryable: true,
      },
    }
  }
  if (contacts.length > 1 && selector.selector_type !== 'contact_id') {
    return {
      ok: false,
      error: {
        error_code: 'AMBIGUOUS_MATCH',
        message: 'Multiple contacts matched the exact selector.',
        detected: {
          selector_type: selector.selector_type,
          match_count: contacts.length,
        },
        runtime_retryable: false,
        planner_retryable: true,
      },
    }
  }

  return {
    ok: true,
    value: contactResponseFromRow(contacts[0] as any),
  }
}

export async function resolveParticipantSelectors(
  db: Db,
  tenantId: string,
  selectors: ContactSelector[]
): Promise<
  | {
      ok: true
      value: ResolvedParticipantSelector[]
    }
  | {
      ok: false
      error: StructuredToolError
    }
> {
  const resolved: ResolvedParticipantSelector[] = []

  for (const selector of selectors) {
    if (selector.selector_type === 'email_address') {
      const email = normalizeEmailAddress(selector.email_address)
      if (!email) {
        return {
          ok: false,
          error: {
            error_code: 'SCHEMA_VALIDATION_FAILED',
            message: 'email_address is required for selector_type=email_address.',
            runtime_retryable: false,
            planner_retryable: true,
          },
        }
      }
      resolved.push({
        contactId: null,
        emails: [email],
        source: 'email_address',
      })
      continue
    }

    const contact = await loadContactBySelector(db, tenantId, selector)
    if (!contact.ok) {
      return contact
    }

    const emails = contact.value.emails
      .map((value) => normalizeEmailAddress(value))
      .filter((value): value is string => Boolean(value))

    resolved.push({
      contactId: contact.value.id,
      emails: Array.from(new Set(emails)),
      source: 'crm_contact',
    })
  }

  return {
    ok: true,
    value: resolved,
  }
}

export async function resolveParticipantSelectorsTolerant(
  db: Db,
  tenantId: string,
  selectors: ContactSelector[]
): Promise<
  | {
      ok: true
      value: ResolvedParticipantSelector[]
      warnings: StructuredToolError[]
    }
  | {
      ok: false
      error: StructuredToolError
    }
> {
  const resolved: ResolvedParticipantSelector[] = []
  const warnings: StructuredToolError[] = []

  for (const selector of selectors) {
    if (selector.selector_type === 'email_address') {
      const email = normalizeEmailAddress(selector.email_address)
      if (!email) {
        return {
          ok: false,
          error: {
            error_code: 'SCHEMA_VALIDATION_FAILED',
            message: 'email_address is required for selector_type=email_address.',
            runtime_retryable: false,
            planner_retryable: true,
          },
        }
      }
      resolved.push({
        contactId: null,
        emails: [email],
        source: 'email_address',
      })
      continue
    }

    const contact = await loadContactBySelector(db, tenantId, selector)
    if (!contact.ok) {
      if (contact.error.error_code === 'NOT_FOUND') {
        warnings.push(contact.error)
        continue
      }
      return contact
    }

    const emails = contact.value.emails
      .map((value) => normalizeEmailAddress(value))
      .filter((value): value is string => Boolean(value))

    resolved.push({
      contactId: contact.value.id,
      emails: Array.from(new Set(emails)),
      source: 'crm_contact',
    })
  }

  return {
    ok: true,
    value: resolved,
    warnings,
  }
}

export interface CanonicalAgentParsedToolPayload {
  data: any
}

export interface CanonicalAgentExecutorContext {
  input: CanonicalAgentExecutorInput
  db: Db
  parsed: CanonicalAgentParsedToolPayload
  /** Original write-ahead call and its key, captured before executor argument repairs. */
  journalIdentityPayload?: Record<string, unknown>
  journalIdentityKey?: string | null
  /** Lossless normalization notes carried into the existing artifact repair receipt. */
  argumentRepairs?: { kind: string; detail: string }[]
}
