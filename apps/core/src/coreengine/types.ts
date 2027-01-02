import type { ChatAnsweredBy } from '@sara/contracts'
import type { ChatMessageTable } from '../config/database'
import type { ChatOverrides } from '../ai-runtime/profiles/chatSettings'
import type { RequestActorContext } from '../services/logging/types'
import type { CoreCommandEnvelope } from './commandEnvelope'

export type CoreEngineSource = 'chat' | 'agent' | 'automation' | 'ui'
export type CoreEngineLane = 'chat' | 'execution' | 'advisor'
export type CoreActorType = 'user' | 'agent' | 'system'
export type CorePrincipalType = 'human' | 'agent' | 'system'
export type CoreGate = 'instant' | 'confirm' | 'proposal_required'
export type CoreExecutionContractStatus = 'success' | 'failed' | 'denied' | 'needs_input' | 'queued'

export interface CoreEngineActor {
  type: CoreActorType
  id: string
}

export interface CoreEngineCommand {
  source: CoreEngineSource
  lane: CoreEngineLane
  tenant_id: string
  actor?: CoreEngineActor
  principal_type?: CorePrincipalType
  principal_id?: string
  thread_id?: string
  active_hat_id?: string | null
  message_text?: string | null
  raw_intent?: unknown
  command_envelope?: CoreCommandEnvelope | unknown
  tool_schema_hash?: string | null
  idempotency_key?: string | null
  execution_mode?: 'live' | 'dry_run'
  dry_run_approval_requested?: boolean
}

export interface CoreSystemAction {
  type: string
  entity_type?: string
  entity_id?: string
  summary?: string
  details?: Record<string, unknown>
}

export interface CorePresentedSystemAction {
  action: string
  entity_type: string
  entity_id: string
  label: string
  href?: string
  type?: string
  summary?: string
  details?: Record<string, unknown>
}

export interface CoreEngineLink {
  type: string
  id: string
  url?: string
}

export interface CoreEngineError {
  code: string
  message: string
  details?: unknown
}

export interface CoreEngineExecution {
  status: 'noop' | 'queued' | 'executed' | 'error'
  mutation_count: number
}

export interface CoreAnchorRef {
  entity_type: string
  entity_id: string
}

export interface CoreAnchors {
  last_email_thread_id?: string | null
  last_task_id?: string | null
  last_run_id?: string | null
  last_entity_refs: CoreAnchorRef[]
}

export interface CoreEngineResult {
  status: CoreExecutionContractStatus
  action_log_id: string | null
  result_json: Record<string, unknown> | null
  error_json: unknown | null
  assistant_text: string
  gate: CoreGate
  proposal_id?: string
  plan?: unknown
  data?: unknown[]
  anchors: CoreAnchors
  schema_version: string
  schema_hash: string
  execution: CoreEngineExecution
  system_actions: CorePresentedSystemAction[]
  links: CoreEngineLink[]
  errors: CoreEngineError[]
  trace_id: string
  /** Internal proof that CoreEngine atomically settled this canonical chat reply step. */
  runtime_authority?: { step_id: string; step_settled: true }
}

export interface ResolvedCoreContext {
  tenant_id: string
  hat_id: string
  actor: CoreEngineActor
  principal: {
    type: CorePrincipalType
    id: string
  }
  thread_id?: string
}

/**
 * A `chat_threads` row the caller has already loaded and authorized.
 *
 * The admission path loaded this row to answer "does this thread exist for this user" before it
 * ever reached CoreEngine, and three layers below re-ran the same SELECT to answer the same
 * question. Carrying the row lets them skip the round trip without any of them trusting it: every
 * consumer re-checks that the row is the thread it was asked about, in the tenant it was asked
 * about, and falls back to its own query when it is not. A preloaded row can therefore make the
 * path shorter and can never make an authorization decision that the query would not have made.
 *
 * Structural on purpose: consumers need identity and hat binding, and widening this to the full
 * table type would make every caller that wants to shorten the path load every column first.
 */
export interface PreloadedChatThread {
  id: string
  tenant_id: string
  hat_id: string | null
}

export const CHAT_SOURCE_OMISSION_REASONS = [
  'no_match', 'ambiguous', 'alias_conflict', 'document_handle_unavailable', 'link_not_issued',
] as const

export type ChatSourceOmission = {
  family: string
  reason: typeof CHAT_SOURCE_OMISSION_REASONS[number]
  /** Opaque identity of this unavailable destination; only stored in internal receipts. */
  receipt_key?: string
}

export interface CanonicalChatRunCommitAuthority {
  /** Trusted in-process continuation, never derived from model arguments. */
  settleChatMemory?: {
    callIds: readonly string[]
    drain: (replyStepIndex: number) => Promise<number>
  }
  tenantId: string
  turnId: string
  sessionId: string
  runId: string
  stepId?: string | null
  toolCallId: string
  leaseOwner: string
  leaseGeneration: number
  providerTurnUsage?: { prompt_tokens?: number; completion_tokens?: number } | null
  /** Captured by the server dispatch, never accepted from tool or client payloads. */
  answeredBy?: ChatAnsweredBy | null
  /** Masked thinking shown while the reply was made. Stored on the reply row, never sent to a model again. */
  replyThinking?: string | null
  onboardingWebsiteDeclined?: boolean
  focusTaskDerived?: true
  sourceOmissions?: readonly ChatSourceOmission[]
  /** Exact server-authored notice line, null when no line was inserted. */
  sourceOmissionNames?: string[] | null
  /** Server-authored unavailable-source notice; stored as message_params, never in the content. */
  sourceStatusNotice?: string | null
  /** What the turn saved before its answer, in the server's words. Beside the answer, never in it. */
  rememberReceipts?: readonly string[]
  /** The options of a choice that cannot be shown as buttons. */
  missingChoices?: readonly string[]
}

/** Audit-only work prepared by the canonical Lean writer; never execution authority. */
export interface PreparedCanonicalChatJournalMeta {
  tenantId: string
  agentId: string
  hatId: string
  turnId: string
  sessionId: string
  runId: string
  injectionHash: string
}

export interface CoreEngineRequestContext {
  /** Resolved by the owner approval handler. Never accepted from an intent or model. */
  approvedCalendarDecision?: import('../services/calendarDecision').CalendarDecision
  approvedCalendarCleanup?: import('../services/googleCalendarCleanup').PreparedGoogleSeriesCleanup
  traceId?: string
  authenticatedTenantId?: string
  /**
   * Authenticated human requester for trusted in-process Chat tools. Never copied from a model
   * payload; CoreEngine uses it to bind a human principal to the session that initiated a write.
   */
  authenticatedUserId?: string
  /** Current owner-originated Chat turn, injected from canonical runtime context. */
  authenticatedChatTurnId?: string
  /** Trusted in-process commit authority supplied by the canonical runtime, never model input. */
  canonicalChatRunCommitAuthority?: CanonicalChatRunCommitAuthority
  /**
   * Server-resolved identity for the Company Setup Task currently executing a canonical agent
   * tool. Never populated from the model payload or an external API request.
   */
  companySetupTaskContext?: CompanySetupTaskContext
  actorContext?: RequestActorContext
  /**
   * Only ever an optimization. See {@link PreloadedChatThread}: it is re-checked before use and
   * ignored when it does not match the command, so passing a wrong row costs a query, not safety.
   */
  preloadedChatThread?: PreloadedChatThread | null
  /** In-process promise only; fresh Core context and exact run binding are checked before reuse. */
  preparedAgentJournalMeta?: Promise<PreparedCanonicalChatJournalMeta | null>
  /** Server-classified HTTP sender for an authenticated user write. */
  chatUserSenderClass?: 'owner' | 'owner_delegate'
  resolveRawChatSender?: () => Promise<'owner' | 'owner_delegate'>
  /** Owner-authorized HTTP ingress metadata; never copied from an intent/model payload. */
  chatRunOrigin?: 'acceptance' | 'lane_test'
  /** Validated product conversation choice from HTTP ingress; never model/command payload. */
  chatAiSettings?: ChatOverrides
  /** Authorized original user message for copying its attachments into an explicit answer variant. */
  chatAnswerRetrySource?: { threadId: string; messageId: string }
  /** Page resolved against the private Companion binding. The selected quote grants no authority. */
  selectedAnswerId?: string
  companionContext?: { pageId: string; todayCard?: { id: string; text: string } }
  /** Authenticated thumb click from the dedicated HTTP route, never from an intent payload. */
  chatOwnerFeedback?: import('../services/chat/ChatOwnerFeedbackService').ChatOwnerFeedbackIngress
  /** Trusted HTTP admission signal after the user-message transaction commits; never model input. */
  /** A returned promise holds back the question's registration as a source until it resolves. */
  onCommittedChatUserMessage?: (message: Pick<ChatMessageTable, 'id' | 'thread_id' | 'role' | 'created_at'>) => void | Promise<void>
}

export interface CompanySetupTaskContext {
  taskId: string
  companyId: string
  creatorUserId: string
  sessionId: string
  runId: string
  actorContext: RequestActorContext
}
