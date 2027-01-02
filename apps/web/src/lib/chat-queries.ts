'use client'

import { parseArtifactPreviewReady, type ArtifactPreviewReadyEvent } from './artifact-preview-ready'

/**
 * Chat API Queries
 *
 * TanStack Query hooks for chat threads and messages
 */

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import {
  useInfiniteQuery,
  useMutation,
  keepPreviousData,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { AuthContext, useAuth } from './supabase/auth-context'
import { getActiveWorkspaceId } from './active-workspace'
import { activateChatSnapshot, getChatSnapshotGeneration, loadChatSnapshot, saveChatSnapshot, clearChatSnapshot, type ChatSnapshotScope } from './chat-snapshot'
import { getAuthenticatedSession, getAuthHeaders, type AuthSessionGetter } from './auth-utils'
import { getApiBaseUrl } from './api-config'
import { extractApiErrorMessage, normalizeApiError } from './api-error'
import type { ChatAnswerVariantPage, ChatOwnerFeedbackRequest, ChatOwnerFeedbackState, ChatSourceOmissions } from '@sara/contracts'
import { UNKNOWN_ERROR_CODE } from '@sara/contracts/src/api-error'
import { getCurrentTenant } from './api/current-tenant'
import { getAiRuntimeCapabilities } from './api/ai-runtime'
import { runWithRequestDeadline } from '@/lib/api/request-deadline'
import { notifyApiTransportFailure } from './api/read-retry'
import {
  preparedApprovalDecisionSchema, preparedApprovalSchema,
  type PreparedApproval, type PreparedApprovalDecision, type TodayResponse,
} from '@sara/contracts'
import type { ChatUserApprovalDecision } from '@/features/chat/model/read-model'

const CHAT_DEBUG = process.env.NEXT_PUBLIC_CHAT_DEBUG === 'true'
const CHAT_HISTORY_PAGE_SIZE = 20
// GET /messages validates this maximum in Core before reading the page.
const CHAT_MESSAGE_PAGE_MAX_LIMIT = 1000

function chatDebug(...args: unknown[]) {
  if (CHAT_DEBUG) {
    console.debug(...args)
  }
}

// ============================================================================
// Types
// ============================================================================

export type ContextType = 'none' | 'inbox' | 'task' | 'contact' | 'project' | 'company'
export type AIMode = 'standard' | 'general' | 'brainstorm' | 'research' | 'structure' | 'fact_check'
export type MessageRole = 'user' | 'assistant' | 'system'

export interface ChatToolHint {
  key: string
  label: string
  category?: string | null
  description?: string | null
  tool_keys?: string[]
}

export interface ChatUploadAttachment {
  upload_draft_id: string
  asset_id: string
  asset_version_id: string
  filename: string
  title?: string | null
  mime: string
  size_bytes: number
  uploaded_at: string
  folder_id?: string | null
  href?: string | null
  readiness:
    | 'ready'
    | 'ready_partial'
    | 'queued_runnable'
    | 'running'
    | 'blocked'
    | 'unsupported'
    | 'cancelled'
    | 'failed'
  coverage_status?: string | null
  text_char_count?: number | null
  error?: Record<string, unknown> | null
  dedup_reused?: boolean
  duplicate_check_status?: 'checked' | 'unavailable'
  duplicate_of?: {
    asset_id: string
    name: string
    uploaded_at: string
  } | null
}

export interface ChatSendOptions {
  selectedToolHints?: ChatToolHint[]
  chatUploads?: ChatUploadAttachment[]
}

export interface ChatMessageRuntimeTrace {
  status: 'running' | 'complete' | 'error'
  currentLabel: string | null
  currentToolName: string | null
  currentPhase: 'started' | 'running' | 'completed' | 'errored' | null
  log: ChatWorkingStateEvent[]
  canonical_runtime?: ChatCanonicalRuntimeSnapshot | null
}

export interface ChatReadCompactionDisclosure {
  state: 'compacted'
  generation: number
  read_count: number
  source_count: number
  originals_retained: true
}

export type ChatControlledWriteProposalStatus =
  | 'awaiting_confirmation'
  | 'confirmed'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'ambiguous'
  | 'cancelled'
  | 'expired'
  | 'stale'

export type ChatControlledWritePreviewValue =
  | string
  | number
  | boolean
  | null
  | ChatControlledWritePreviewValue[]
  | { [key: string]: ChatControlledWritePreviewValue }

export interface ChatControlledWriteProposal {
  schema: 'sara.chat.controlled-write-proposal.v1'
  id: string
  status: ChatControlledWriteProposalStatus
  risk: 'mutation' | 'destructive' | 'external'
  capability: { id: string; version: string }
  target: { provider_key: string; resource_key: string; action_key: string }
  preview: {
    summary: string
    changes: Array<{
      field: string
      before?: ChatControlledWritePreviewValue
      after?: ChatControlledWritePreviewValue
    }>
    warnings: string[]
    affected_refs: string[]
  }
  proposal_hash: string
  command_id: string | null
  expires_at: string
  confirmed_at: string | null
  cancelled_at: string | null
  created_at: string
  updated_at: string
}

export interface ChatCanonicalRuntimeSnapshot {
  schema: 'sara.chat.canonical-runtime-state.v1'
  state:
    | 'active'
    | 'waiting_for_provider'
    | 'waiting_for_background'
    | 'needs_input'
    | 'partial'
    | 'cancel_requested'
    | 'cancelled'
    | 'completed'
    | 'failed'
    | 'timed_out'
  title: string
  detail: string | null
  semantic_progress_at: string | null
  updated_at: string
  capability: {
    id: string
    version: string
    adapter_key: string | null
    adapter_version: string | null
  }
  broker: {
    id: string
    status: string
    status_message: string | null
  }
  planner: {
    id: string
    status: string
    status_message: string | null
    budget_profile: string
    active_nodes: Array<{ key: string; type: string; status: string }>
  } | null
  artifact: {
    kind: 'dossier' | 'candidate_set' | 'record' | 'broker_result'
    ref: string
    status: string | null
    label: string
  } | null
  coverage_gaps: string[]
  /** Counts for the turn's incomplete reads, or null/absent when every read was complete. */
  read_coverage?: {
    incomplete_read_count: number
    returned_count: number
    examined_count: number
    omitted_count: number
  } | null
  /** Validated disclosure for source-body reference transport, or null when not reported. */
  read_compaction?: ChatReadCompactionDisclosure | null
  /**
   * What the canonical agent's verified-facts injection did on this turn (AU5 C13-a), or null when
   * no injection run was recorded for it. Absent means a backend that predates C13-a; null means
   * the turn recorded nothing. Neither is "nothing was left out".
   */
  atomic_injection?: {
    enabled: boolean
    rollout_cell_id: string
    rollout_stage: string
    rollout_decision_revision: string | null
    fallback_reason: string | null
    included_unit_count: number
    omitted_item_count: number
    omitted_unit_count: number
    has_continuation: boolean
    prompt_budget_cap_chars: number
  } | null
  needs_input: { message: string; node_key: string | null } | null
  partial: boolean
  cancellable: boolean
  write_proposals: ChatControlledWriteProposal[]
}

export interface ChatWaitingTurn {
  id: string
  user_message_id: string
  created_at: string
}

export interface ChatTurnState {
  user_message_id: string
  status: 'queued' | 'dispatching' | 'running' | 'background' | 'completed' | 'failed' | 'cancelled'
  final_message_id: string | null
}

export interface ChatThread {
  ai_settings?: ChatOverrides | null
  id: string
  tenant_id: string
  context_type: ContextType | null
  context_id: string | null
  detected_entities: any[] | null
  hat_id: string | null
  current_mode: AIMode
  title: string | null
  is_archived: boolean
  visibility?: 'private' | 'tenant'
  is_owner?: boolean
  last_agent_session_id?: string | null
  last_agent_run_id?: string | null
  agent_status?: 'idle' | 'processing' | 'yielding' | 'escalated' | null
  agent_status_updated_at?: string | null
  waiting_turns?: ChatWaitingTurn[]
  can_withdraw_waiting_turn?: boolean
  /** The watched turn, or the requesting actor’s active turn on a cold open. */
  turn?: ChatTurnState | null
  answer_variants?: ChatAnswerVariantPage
  created_at: string
  updated_at: string
  last_message: {
    id: string
    content: string | null
    role: MessageRole
    created_at: string
  } | null
  message_count: number
}

export interface ChatMessage {
  id: string
  thread_id: string
  role: MessageRole
  semantic_type?: string | null
  message_key?: string | null
  chat_turn_id?: string | null
  chat_turn_user_message_id?: string | null
  content: string | null
  reasoning_content: string | null
  used_snippets: any[] | null
  sources: any[] | null
  ai_context_enabled?: boolean
  ai_context_toggled_at?: string | null
  ai_context_toggled_by?: string | null
  agent_session_id?: string | null
  agent_session_run_id?: string | null
  attachments?: Array<{
    id: string
    type: 'run' | 'evidence_research' | 'asset'
    ref_id: string
    asset_id?: string | null
    asset_version_id?: string | null
    filename?: string | null
    mime?: string | null
    size_bytes?: number | null
    /** Shape of an image, from its ready thumbnail; absent while there is none. */
    thumbnail_width?: number | null
    thumbnail_height?: number | null
    display_order?: number
    readiness?:
      | 'ready'
      | 'ready_partial'
      | 'queued_runnable'
      | 'running'
      | 'blocked'
      | 'unsupported'
      | 'cancelled'
      | 'failed'
      | null
    coverage_status?: string | null
    text_char_count?: number | null
    error?: Record<string, unknown> | null
    metadata?: Record<string, unknown>
    created_at: string
  }>
  runtime_trace?: ChatMessageRuntimeTrace | null
  chat_user_approvals?: unknown[]
  owner_feedback?: ChatOwnerFeedbackState
  source_omissions?: ChatSourceOmissions | null
  /** Browser-only marker binding the per-reader projection to the authenticated session. */
  owner_feedback_actor_id?: string
  created_at: string
}

export interface ChatEmployee {
  id: string
  name: string
  display_name?: string | null
  role: string
  role_name?: string | null
  status: 'active' | 'disabled' | 'archived'
  prompt_fragment?: string | null
}

/** Browser-owned scope for one send. Core still authorizes each request. */
interface ChatSendRequestScope {
  onPosted?: () => void
  tenantId: string | null
  signal: AbortSignal
}

export interface CreateThreadInput {
  client_thread_id?: string
  sendScope?: ChatSendRequestScope
  ai_settings?: ChatOverrides | null
  context_type?: ContextType | null
  context_id?: string | null
  hat_id?: string | null
  current_mode?: AIMode
  title?: string
  detected_entities?: any[] | null
  /** Not sent to the server -- only the named fields above are serialized. See `authFetch`. */
  sessionGetter?: AuthSessionGetter
}

export interface UpdateThreadInput {
  ai_settings?: ChatOverrides | null
  title?: string | null
  is_archived?: boolean
  current_mode?: AIMode
  hat_id?: string | null
  detected_entities?: any[] | null
}

export interface CreateMessageInput {
  /** Apply model/thinking to this turn without changing the conversation selection. */
  preserve_thread_settings?: boolean
  /** Server-resolved preset; its saved model/thinking fields own this turn. */
  engine_preset?: 'auto' | 'fast' | 'deep'
  /** Request-scoped choice, validated and retained by Core before the run starts. */
  model?: string
  /**
   * The conversation's thinking choice ('default' = the workspace profile's setting). Core stores
   * it with this turn; the conversation's current choice is the one on its newest turn.
   */
  thinking?: ChatThinkingChoice | 'on'
  effort?: string | null
  /** @deprecated Public message authorship is server-owned. Omit this compatibility field. */
  role?: 'user'
  content?: string | null
  reasoning_content?: string | null
  used_snippets?: any[] | null
  sources?: any[] | null
  upload_draft_ids?: string[]
  /**
   * Existing DAM assets this turn attaches, by asset id — no upload, no draft. Both this and
   * `upload_draft_ids` may be present on one send; Core owns admission and may refuse either list.
   */
  asset_ids?: string[]
  /**
   * Mechanical first-send lifecycle marker. Core still owns admission, tenant/actor authority and
   * the empty-thread predicate; this only permits compensation of the thread created by the same
   * delivery when the message fails before persistence.
   */
  provisional_thread?: boolean
}

export interface CreateMessageMutationVariables {
  threadId: string
  data: CreateMessageInput
  idempotencyKey?: string
  sendScope?: ChatSendRequestScope
  /** Client-only identity of the optimistic cache row; never serialized into the command. */
  optimisticMessageId?: string
  /** Client-only send phase, including its existing retry and final cache reconciliation. */
  persistencePhase?: Promise<void>
  /** Not sent to the server -- `data` alone is serialized as the request body. See `authFetch`. */
  sessionGetter?: AuthSessionGetter
}

export function ensureMessageIdempotencyKey(variables: CreateMessageMutationVariables): string {
  if (variables.idempotencyKey) return variables.idempotencyKey
  const generated =
    globalThis.crypto?.randomUUID?.() ||
    `chat-message-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
  variables.idempotencyKey = generated
  return generated
}

export interface CommandSystemAction {
  action: string
  entity_type: string
  entity_id: string
  label: string
  href?: string
  type?: string
  summary?: string
  details?: Record<string, unknown>
}

export interface CommandExecution {
  status: 'noop' | 'queued' | 'executed' | 'error'
  mutation_count: number
}

export interface CommandError {
  code: string
  message: string
  details?: unknown
}

export interface CommandChatResult {
  assistant_text: string
  gate: 'instant' | 'confirm' | 'proposal_required'
  execution: CommandExecution
  anchors: {
    last_email_thread_id?: string | null
    last_task_id?: string | null
    last_run_id?: string | null
    last_entity_refs: Array<{ entity_type: string; entity_id: string }>
  }
  schema_version: string
  schema_hash: string
  system_actions: CommandSystemAction[]
  links: Array<{ type: string; id: string; url?: string }>
  errors: CommandError[]
  trace_id: string
  plan?: unknown
  proposal_id?: string
}

export interface CommandChatInput {
  thread_id: string
  message_text?: string
  raw_intent?: unknown
  command?:
    | {
        type: 'answer_only'
        answer: string
      }
    | {
        type: 'tool_call'
        intent: unknown
        tool_name?: string
        tool_schema_hash?: string
      }
    | {
        type: 'clarify'
        question: string
        options?: string[]
      }
  tool_schema_hash?: string
  source?: 'chat' | 'ui' | 'automation' | 'agent'
  principal_type?: 'human' | 'agent' | 'system'
  principal_id?: string
  active_hat_id?: string | null
  idempotency_key?: string
  client_route?: string
  ui_intent?: string
  selected_entity?: Record<string, unknown>
  last_system_action_type?: string
}

export interface AdvisorConsultInput {
  hat_id?: string | null
  run_id?: string
  question: string
  context_refs?: Array<{ type: string; id: string }>
  output_mode?: 'recommendation' | 'estimates' | 'plan_proposal'
}

export interface AdvisorConsultResult {
  recommendation: string
  estimates?: {
    steps_low?: number
    steps_high?: number
    risk_level?: 'low' | 'medium' | 'high'
    confidence?: number
    cost_microcents_low?: number
    cost_microcents_high?: number
  }
  plan_proposal?: {
    operations: Array<
      | { op: 'add'; description: string; after_id?: string }
      | { op: 'assign'; todo_id: string; assigned_agent_id: string }
      | { op: 'set_dep'; todo_id: string; dependency_ids: string[] }
    >
  }
  hat_suggestion?: { hat_id: string; score: number; reason: string }
}

export type SidecarRoute = 'internal_only' | 'web_research' | 'hybrid' | 'ask_clarify'

export interface SidecarDecisionCandidate {
  meaning_id: string
  label_user: string
  sources_needed: string[]
  proposed_jobs: string[]
  confidence: number
}

export interface SidecarDecisionEvent {
  schema_version: 'chat_decision.v1'
  decision_id: string
  trace_id: string
  thread_id: string
  message_id: string
  candidates: SidecarDecisionCandidate[]
  selected: {
    meaning_id: string
    route: SidecarRoute
    confidence: number
  }
  disambiguation_needed: boolean
  ask_style: 'none' | 'inline_options' | 'ask_question'
  reason_codes: string[]
  reasoning_short: string
  policy_input: {
    allow_external: boolean
    budget_profile: 'chat_default' | 'chat_external'
  }
  available_employees?: Array<{
    id: string
    name: string
    display_name: string
    role: string
    role_name: string | null
    department: string | null
  }>
}

export interface SidecarStatusEvent {
  status: string
  decision_id?: string
  route?: SidecarRoute
  run_id?: string | null
  gate_allowed?: boolean
  requires_user_confirmation?: boolean
  available_employee_count?: number
  selected_agent_id?: string | null
  agent_selection_policy?: string | null
  agent_selection_reason?: string | null
  model_id?: string | null
  model_provider?: string | null
  model_source?: string | null
  blocked_reasons?: string[]
  denied_tools?: string[]
  unknown_tools?: string[]
  reason?: string
}

export interface SidecarEvidenceEvent {
  decision_id: string
  run_id: string
  trace_id?: string
}

export interface ChatWorkingStateEvent {
  thread_id: string
  session_id: string
  run_id: string
  tool_name: string
  label: string
  phase: 'started' | 'running' | 'completed' | 'errored'
  status: 'running' | 'complete' | 'error'
  step_index: number
  progress_key?: string | null
  detail?: string | null
  error?: string | null
  presentation_scope?: 'primary' | 'debug'
  canonical_runtime?: ChatCanonicalRuntimeSnapshot | null
  created_at: string
  stream_partial?: boolean
  stream_id?: string
  offset?: number
  tenant_id?: string
  chat_turn_id?: string
  user_message_id?: string
}

export interface CapabilityHandoffEvent {
  demand_id: string
  run_id: string
  evaluation: {
    reason?: string
    risk_level?: string
    side_effect_level?: string
    missing_capabilities?: string[]
    detected_objects?: string[]
    detected_side_effects?: string[]
    confidence?: number
    should_start_capability_run?: boolean
  }
}

export interface CapabilityExecutionEvent {
  tool_key: string
  capability_id: string
  capability_version_id: string
  usage_id: string
  success: boolean
  duration_ms: number
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * A failed chat API response.
 *
 * `authFetch` used to throw a bare `Error`, which discarded the two things that say *why* a request
 * failed: the HTTP status and the error envelope the backend sent. A caller could then not tell a
 * permission denial from a server fault, so a surface could not honour "forbidden is not empty".
 *
 * This is additive on purpose. `message` is byte-identical to what was thrown before and the class
 * still extends `Error`, so every existing caller — including the ones that only read
 * `error.message` — behaves exactly as it did. New callers can read `status` and `payload` and put
 * them through `normalizeApiError`.
 */
export class ChatApiRequestError extends Error {
  constructor(
    message: string,
    /** The HTTP status of the failed response. */
    readonly status: number,
    /** The parsed response body, or null when it carried none. */
    readonly payload: unknown
  ) {
    super(message)
    this.name = 'ChatApiRequestError'
  }
}

/**
 * Fetch wrapper with auth
 *
 * `sessionGetter` lets a caller that already resolved (or is memoizing) an authenticated session
 * hand it in, instead of this making its own independent `getAuthHeaders()` round trip. See
 * `createSessionMemo` in `auth-utils.ts` for the intended use: several calls in one logical
 * operation sharing one session fetch.
 */
async function authFetch<T>(
  url: string,
  options?: RequestInit,
  sessionGetter?: AuthSessionGetter,
  onPosted?: () => void
): Promise<T> {
  const res = await authFetchResponse(url, options, sessionGetter, onPosted)
  if (res.status === 204) {
    return undefined as T
  }

  return res.json()
}

/** The same authenticated request and error contract as `authFetch`, for callers that read headers. */
async function authFetchResponse(
  url: string,
  options?: RequestInit,
  sessionGetter?: AuthSessionGetter,
  onPosted?: () => void
): Promise<Response> {
  const authHeaders = (await getAuthHeaders({ session: sessionGetter })) as Record<string, string>
  options?.signal?.throwIfAborted()
  const headers = new Headers(authHeaders)

  if (!options?.body) {
    headers.delete('Content-Type')
  } else if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  if (options?.headers) {
    const requestHeaders = new Headers(options.headers)
    requestHeaders.forEach((value, key) => {
      headers.set(key, value)
    })
  }

  const response = fetch(`${getApiBaseUrl()}${url}`, {
    ...options,
    headers,
  })

  onPosted?.()
  const res = await response
  if (!res.ok) {
    const error = await res.json().catch(() => null)
    throw new ChatApiRequestError(
      extractApiErrorMessage(error, res.statusText || `Request failed with status ${res.status}.`),
      res.status,
      error
    )
  }

  return res
}

export async function commandChat(input: CommandChatInput): Promise<CommandChatResult> {
  const headers = (await getAuthHeaders()) as Record<string, string>

  const idempotencyKey =
    input.idempotency_key ||
    `chat-command:${input.thread_id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`

  const body: Record<string, unknown> = {
    source: input.source || 'chat',
    thread_id: input.thread_id,
    message_text: input.message_text ?? null,
    raw_intent: input.raw_intent,
    command: input.command,
    tool_schema_hash: input.tool_schema_hash,
    active_hat_id: input.active_hat_id ?? null,
    idempotency_key: idempotencyKey,
  }

  if (input.principal_type && input.principal_id) {
    body.principal_type = input.principal_type
    body.principal_id = input.principal_id
  }

  if (input.client_route) {
    headers['X-Client-Route'] = input.client_route
  }
  if (input.ui_intent) {
    headers['X-Ui-Intent'] = input.ui_intent
  }
  if (input.selected_entity) {
    headers['X-Selected-Entity'] = JSON.stringify(input.selected_entity)
  }
  if (input.last_system_action_type) {
    headers['X-Last-System-Action-Type'] = input.last_system_action_type
  }

  const response = await fetch(`${getApiBaseUrl()}/api/chat/command`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }))
    throw new Error(error?.error?.message || error.message || `API error: ${response.statusText}`)
  }

  return response.json()
}

export async function getEvidenceResearchRun(runId: string): Promise<EvidenceResearchRunDetail> {
  const headers = await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}/api/evidence-research/runs/${runId}`, {
    headers,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }))
    throw new Error(error?.error?.message || error.message || `API error: ${response.statusText}`)
  }
  return response.json()
}

export async function cancelEvidenceResearchRun(runId: string): Promise<EvidenceResearchRunDetail> {
  const headers = await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}/api/evidence-research/runs/${runId}/cancel`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }))
    throw new Error(error?.error?.message || error.message || `API error: ${response.statusText}`)
  }
  return response.json()
}

export interface EvidenceResearchControlReceipt {
  commandId: string
  kind: 'finish_now' | 'provide_input'
  state: 'applied'
  expectedVersion: number
  acceptedVersion: number
  requestKey: string
}

export type EvidenceResearchFinishNowReceipt = EvidenceResearchControlReceipt & {
  kind: 'finish_now'
}

export type EvidenceResearchFinishNowResult = EvidenceResearchRunDetail & {
  control_receipt: EvidenceResearchFinishNowReceipt
}

export interface FinishEvidenceResearchRunInput {
  runId: string
  requestKey: string
  expectedVersion: number
}

export interface ProvideEvidenceResearchInputInput {
  runId: string
  requestKey: string
  expectedVersion: number
  inputRequestId: string
  text: string
}

export type EvidenceResearchProvideInputReceipt = EvidenceResearchControlReceipt & {
  kind: 'provide_input'
}

export type EvidenceResearchProvideInputResult = EvidenceResearchRunDetail & {
  control_receipt: EvidenceResearchProvideInputReceipt
}

/** A missing/invalid control version is never treated as version zero. */
export function isSafeEvidenceResearchControlVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isEvidenceResearchInputRequest(
  value: unknown
): value is EvidenceResearchInputRequest {
  if (typeof value !== 'object' || value === null) return false
  const request = value as Record<string, unknown>
  return (
    typeof request.request_id === 'string' &&
    request.request_id.trim().length > 0 &&
    typeof request.question === 'string' &&
    request.question.trim().length > 0 &&
    typeof request.node_id === 'string' &&
    request.node_id.trim().length > 0 &&
    typeof request.lease_generation === 'number' &&
    Number.isSafeInteger(request.lease_generation) &&
    request.lease_generation >= 0 &&
    typeof request.scope_revision === 'number' &&
    Number.isSafeInteger(request.scope_revision) &&
    request.scope_revision >= 0
  )
}

function isEvidenceResearchControlReceipt(
  value: unknown,
  kind: EvidenceResearchControlReceipt['kind']
): value is EvidenceResearchControlReceipt {
  if (typeof value !== 'object' || value === null) return false
  const receipt = value as Record<string, unknown>
  return (
    typeof receipt.commandId === 'string' &&
    receipt.commandId.length > 0 &&
    receipt.kind === kind &&
    receipt.state === 'applied' &&
    isSafeEvidenceResearchControlVersion(receipt.expectedVersion) &&
    isSafeEvidenceResearchControlVersion(receipt.acceptedVersion) &&
    typeof receipt.requestKey === 'string' &&
    receipt.requestKey.length > 0
  )
}

function normalizedFinishControlRequestKey(runId: string, requestKey: string): string {
  return `evidence-research-finish-now:${runId}:${requestKey.trim()}`
}

/**
 * Requests that the exact current evidence-research run finish. The server derives tenant and
 * actor authority from the authenticated session; this payload carries only the persisted
 * control-version fence and idempotency key.
 */
export async function finishEvidenceResearchRun(
  input: FinishEvidenceResearchRunInput
): Promise<EvidenceResearchFinishNowResult> {
  const requestKey = input.requestKey.trim()
  if (
    !input.runId.trim() ||
    !requestKey ||
    requestKey.length > 128 ||
    !isSafeEvidenceResearchControlVersion(input.expectedVersion)
  ) {
    throw new Error('Evidence research control request is not valid.')
  }
  const response = await authFetch<unknown>(
    `/api/evidence-research/runs/${encodeURIComponent(input.runId)}/control`,
    {
      method: 'POST',
      body: JSON.stringify({
        schema: 'sara.research-control.v1',
        requestKey,
        expectedVersion: input.expectedVersion,
        payload: { kind: 'finish_now' },
      }),
    }
  )

  if (typeof response !== 'object' || response === null) {
    throw new Error('Evidence research control response was not verifiable.')
  }
  const result = response as Record<string, unknown>
  if (
    typeof result.id !== 'string' ||
    typeof result.tenant_id !== 'string' ||
    !isEvidenceResearchControlReceipt(result.control_receipt, 'finish_now')
  ) {
    throw new Error('Evidence research control response was not verifiable.')
  }

  const receipt = result.control_receipt
  if (
    receipt.requestKey !== normalizedFinishControlRequestKey(input.runId, requestKey) ||
    receipt.expectedVersion !== input.expectedVersion
  ) {
    // The server may have applied the command, so callers must retain and replay the same key.
    throw new Error('Evidence research control acknowledgement did not match the request.')
  }

  return result as unknown as EvidenceResearchFinishNowResult
}

function normalizedProvideInputRequestKey(runId: string, requestKey: string): string {
  return `evidence-research-provide-input:${runId}:${requestKey.trim()}`
}

/**
 * Answers one exact current human-input request. Tenant and actor authority remain server-derived;
 * node, lease, and scope metadata from the read projection are deliberately not sent back.
 */
export async function provideEvidenceResearchInput(
  input: ProvideEvidenceResearchInputInput
): Promise<EvidenceResearchProvideInputResult> {
  const requestKey = input.requestKey.trim()
  if (
    !input.runId.trim() ||
    !requestKey ||
    requestKey.length > 128 ||
    !input.inputRequestId.trim() ||
    !input.text.trim() ||
    input.text.length > 4_000 ||
    !isSafeEvidenceResearchControlVersion(input.expectedVersion)
  ) {
    throw new Error('Evidence research input response is not valid.')
  }
  const response = await authFetch<unknown>(
    `/api/evidence-research/runs/${encodeURIComponent(input.runId)}/control`,
    {
      method: 'POST',
      body: JSON.stringify({
        schema: 'sara.research-control.v1',
        requestKey,
        expectedVersion: input.expectedVersion,
        payload: {
          kind: 'provide_input',
          inputRequestId: input.inputRequestId,
          text: input.text,
        },
      }),
    }
  )

  if (typeof response !== 'object' || response === null) {
    throw new Error('Evidence research input acknowledgement was not verifiable.')
  }
  const result = response as Record<string, unknown>
  if (
    typeof result.id !== 'string' ||
    typeof result.tenant_id !== 'string' ||
    !isEvidenceResearchControlReceipt(result.control_receipt, 'provide_input')
  ) {
    throw new Error('Evidence research input acknowledgement was not verifiable.')
  }

  const receipt = result.control_receipt
  if (
    receipt.requestKey !== normalizedProvideInputRequestKey(input.runId, requestKey) ||
    receipt.expectedVersion !== input.expectedVersion
  ) {
    // Core may already have applied the answer. The caller must retain and replay the same key.
    throw new Error('Evidence research input acknowledgement did not match the request.')
  }

  return result as unknown as EvidenceResearchProvideInputResult
}

export async function updateEvidenceResearchCoverageGoal(
  runId: string,
  coverageGoal: 'sufficient' | 'exhaustive'
): Promise<EvidenceResearchRunDetail> {
  return authFetch(`/api/evidence-research/runs/${encodeURIComponent(runId)}/coverage`, {
    method: 'POST',
    body: JSON.stringify({ coverage_goal: coverageGoal }),
  })
}

export async function cancelActiveChatRun(threadId: string, waitingTurnId?: string): Promise<{
  ok: boolean
  cancelled: boolean
  session_id: string | null
  run_id: string | null
  removed_queued_jobs: number
  cancelled_evidence_research_runs: number
}> {
  return authFetch(`/api/chat/threads/${encodeURIComponent(threadId)}/cancel-active`, {
    method: 'POST',
    body: JSON.stringify(waitingTurnId ? { waiting_turn_id: waitingTurnId } : {}),
  })
}

/** Stops the turn of one sent message, named by its Idempotency-Key, and no other turn of the chat. */
export async function stopSentChatMessage(threadId: string, messageRequestKey: string): Promise<{
  /** Something was still running and is stopped now. */
  cancelled: boolean
  /** Core holds the message. */
  message_accepted: boolean
}> {
  return authFetch(`/api/chat/threads/${encodeURIComponent(threadId)}/cancel-active`, {
    method: 'POST',
    body: JSON.stringify({ message_request_key: messageRequestKey }),
  })
}

export async function postChatUserApprovalDecision(
  threadId: string,
  approvalId: string,
  selection: ChatUserApprovalDecision,
): Promise<unknown> {
  const body = selection.decision === 'accept'
    ? { decision: selection.decision, routine_ids: selection.routineIds }
    : { decision: selection.decision }
  return authFetch(
    `/api/chat/threads/${encodeURIComponent(threadId)}/approvals/${encodeURIComponent(approvalId)}/decision`,
    { method: 'POST', body: JSON.stringify(body) },
  )
}

/** One stored choice across the paginated Today page, Companion and Chat. */
export async function postPreparedApprovalDecision(
  client: QueryClient, approvalId: string, decision: PreparedApprovalDecision,
): Promise<PreparedApproval> {
  const wire = await authFetch(`/api/chat/approvals/${encodeURIComponent(approvalId)}/decision`, {
    method: 'POST', body: JSON.stringify(preparedApprovalDecisionSchema.parse(decision)),
  })
  const saved = preparedApprovalSchema.parse(wire)
  if (saved.id !== approvalId || saved.revision !== decision.revision || saved.state === 'pending' || !saved.result)
    throw new Error('Invalid prepared approval response.')
  // Replace only this revision, preserving 's already loaded pages and cursors.
  client.setQueriesData<TodayResponse>({ queryKey: ['today'], predicate: q => q.queryKey.length === 3 }, page => {
    if (!page?.page?.items?.some(item => item.approval?.id === approvalId)) return page
    return { ...page, page: { ...page.page, items: page.page.items.map(item =>
      item.approval?.id === approvalId && item.approval.revision === saved.revision ? { ...item, approval: saved } : item) } }
  })
  client.setQueriesData<ChatMessage[]>({
    queryKey: chatQueryKeys.threads, predicate: q => q.queryKey.length === 4 && q.queryKey[3] === 'messages',
  }, rows => rows?.map(row => row.chat_user_approvals?.length ? {
    ...row, chat_user_approvals: row.chat_user_approvals.map(candidate =>
      candidate && typeof candidate === 'object' && 'id' in candidate && candidate.id === saved.id &&
      'revision' in candidate && candidate.revision === saved.revision ? saved : candidate),
  } : row))
  const affected = new Set(saved.effects.map(({ kind }) => kind === 'email_draft' ? 'outbound'
    : kind.startsWith('calendar_') ? 'calendar' : kind.startsWith('routine_') ? 'work' : 'tasks'))
  if (affected.has('calendar')) {
    void client.invalidateQueries({ queryKey: ['calendar-events'] })
    void client.invalidateQueries({ queryKey: ['calendar-linked-event'] })
    void client.invalidateQueries({ queryKey: ['briefing'] })
  }
  for (const key of affected)
    void client.invalidateQueries({ queryKey: [key] })
  return saved
}

export async function postChatTurnClientTiming(turnId: string, body: {
  message_request_key?: string
  first_accepted_channel: 'reply_delta' | 'reasoning_delta' | null
  first_text_source: 'reply_delta' | 'persisted_message' | 'content' | null
  rejected_reply_deltas: number
  rejected_reasoning_deltas: number
  first_text_received_ms: number | null
  first_text_rendered_ms: number | null
  first_text_rendered_at_ms?: number | null
  reconnects: number
}, owner: { actorId: string; tenantId: string }): Promise<void> {
  try {
    const session = await getAuthenticatedSession()
    if (session?.user.id !== owner.actorId) return
    // Keep channel diagnostics observable in the browser without recording request or owner keys.
    const { message_request_key: _key, ...metrics } = body
    performance.mark?.('sara.chat.client-timing', { detail: metrics })
    await authFetch<void>(`/api/chat/turns/${encodeURIComponent(turnId)}/client-timing`, {
      method: 'POST',
      keepalive: true,
      headers: { 'X-SARA-Tenant-ID': owner.tenantId },
      body: JSON.stringify(body),
    }, async () => session)
  } catch {
    // Timing reports are best effort and do not affect Chat.
  }
}

export async function createEvidenceResearchExport(
  runId: string,
  formats: Array<'markdown' | 'pdf'>
): Promise<EvidenceResearchExportResult> {
  return authFetch(`/api/evidence-research/runs/${encodeURIComponent(runId)}/exports`, {
    method: 'POST',
    body: JSON.stringify({ formats }),
  })
}

export async function attachRunToMessage(
  messageId: string,
  runId: string,
  tenantId: string
): Promise<{ ok: true }> {
  const headers = await getAuthHeaders()
  const response = await fetch(
    `${getApiBaseUrl()}/api/chat/messages/${messageId}/attachments?tenant_id=${tenantId}`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run',
        run_id: runId,
      }),
    }
  )
  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }))
    throw new Error(error?.error?.message || error.message || `API error: ${response.statusText}`)
  }
  return response.json()
}

export async function retryChatMessageAttachment(
  messageId: string,
  attachmentId: string
): Promise<{ ok: true; attachment: NonNullable<ChatMessage['attachments']>[number] }> {
  return authFetch(
    `/api/chat/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/retry`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function advisorConsult(input: AdvisorConsultInput): Promise<AdvisorConsultResult> {
  const headers = await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}/api/advisor/consult`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }))
    throw new Error(error?.error?.message || error.message || `API error: ${response.statusText}`)
  }
  return response.json()
}

// ============================================================================
// Query Keys
// ============================================================================

export const chatQueryKeys = {
  currentTenant: ['chat', 'current-tenant'] as const,
  threads: ['chat', 'threads'] as const,
  thread: (id: string) => ['chat', 'threads', id] as const,
  messages: (threadId: string) => ['chat', 'threads', threadId, 'messages'] as const,
  messagePage: (threadId: string) => ['chat', 'threads', threadId, 'messages', 'page'] as const,
  enginePresets: (tenantId: string) => ['chat', 'engine-presets', tenantId] as const,
  thinkingOptions: (tenantId: string, threadId: string, model: string, preset = '', selection = '') =>
    ['chat', 'thinking-options', tenantId, threadId, model, preset, selection] as const,
}

const CURRENT_TENANT_STALE_TIME_MS = 1000 * 60 * 5

async function fetchRequiredCurrentTenantId(queryClient: QueryClient): Promise<string> {
  let cause: unknown
  const tenant = await getCurrentTenant(failure => { cause = failure })
  if (tenant) {
    // The same protected response already contains the role needed by the chat settings link.
    queryClient.setQueryData(['chat', 'current-tenant-role', tenant.id], tenant)
    return tenant.id
  }
  throw new Error('Tenant context missing for authenticated user.', { cause })
}

function currentTenantQueryOptions(queryClient: QueryClient) {
  return {
    queryKey: chatQueryKeys.currentTenant,
    queryFn: () => fetchRequiredCurrentTenantId(queryClient),
    staleTime: CURRENT_TENANT_STALE_TIME_MS,
  }
}

/**
 * Resolve tenant partition data through the one browser cache owner.
 *
 * Core still derives authority from the authenticated request. The cached id only partitions
 * browser queries and fills compatibility payload fields; invalidation or a full workspace reload
 * causes the same server-owned endpoint to resolve it again.
 */
async function getCachedCurrentTenantId(queryClient: QueryClient): Promise<string> {
  return queryClient.fetchQuery(currentTenantQueryOptions(queryClient))
}

export function useCurrentChatTenantId(enabled = true) {
  const queryClient = useQueryClient()
  const auth = useContext(AuthContext)
  const ready = !auth || Boolean(auth.user && auth.session?.user.id === auth.user.id && !auth.loading)
  return useQuery({ ...currentTenantQueryOptions(queryClient), enabled: enabled && ready })
}

/** Canonical Z-KM1 request values. Model is an opaque selection from Core, never a provider id. */
export interface ChatOverrides {
  model?: string
  thinking?: 'on' | 'off'
  effort?: string | null
}

export interface ChatResolvedSettings {
  model: string
  model_label: string
  provider: string
  provider_label: string
  route: string
  route_label: string
  thinking: 'on' | 'off'
  effort: string | null
  effort_label: string
}

export interface ChatSettings {
  workspace_profile_id: string
  selection: ChatOverrides | null
  effective_selection: { model: string; thinking: 'on' | 'off'; effort: string | null }
  resolved: ChatResolvedSettings | null
  controls: {
    thinking: { enabled: boolean; values: Array<'on' | 'off'>; disabled_reason: string | null }
    effort: { enabled: boolean; options: Array<{
      value: string
      label: string
      /** Direct profile update supplied by Core; the browser never translates effort into a budget. */
      profile_patch: {
        thinking_enabled: boolean
        reasoning_enabled: boolean
        reasoning_effort: string | null
        thinking_config: Record<string, unknown>
      }
    }>; disabled_reason: string | null }
  }
}

export interface ChatSettingsSnapshot {
  phase: 'resolved' | 'sent'
  resolved: ChatResolvedSettings
}

/** Both surfaces format the same server-resolved values; no model-id or effort inference. */
export function chatSettingsLineValues(resolved: ChatResolvedSettings, on: string, off: string, providerDefault: string) {
  // Without a chosen effort the words are the interface's own, in the reader's language.
  return { model: resolved.model_label, thinking: resolved.thinking === 'on' ? on : off,
    effort: resolved.effort ? resolved.effort_label : providerDefault }
}

export interface ChatEnginePreset {
  preset: 'auto' | 'fast' | 'deep'
  /** What choosing this preset sets on a conversation; null when Core could not resolve its model. */
  selection?: { model: string; thinking: 'on' | 'off'; effort: string | null } | null
  label: string
  model: string
  provider: string
  reasoning_effort: string | null
  thinking_enabled?: boolean
  reasoning_enabled?: boolean
  thinking_config?: Record<string, unknown>
}

export interface ChatEnginePresetsResponse {
  chat_settings?: ChatSettings
  default_preset?: 'auto'
  presets: ChatEnginePreset[]
  effective_default: {
    model: string
    provider: string
    thinking_enabled?: boolean
    reasoning_enabled?: boolean
    reasoning_effort?: string | null
    thinking_config?: Record<string, unknown>
  } | null
  models?: Array<{
    model: string
    native_model: string
    label: string
    provider: string
    provider_label?: string | null
    capabilities_verified?: boolean
  }>
  unavailable_models?: number
  skills?: Array<{ id: string; name: string; slug: string; description: string; version: number }>
}

/**
 * The (0-3) workspace-admin-defined chat engine presets (Settings > AI
 * Runtime > Chat engine presets), plus the effective workspace default used when a thread has no
 * preset pinned. Only configured presets are returned -- an empty list means no admin has set any
 * up yet, not that the runtime has no effective model. The response also carries resolver-approved
 * tenant model choices and active skill metadata for the command palette.
 */
export function useChatEnginePresets() {
  const tenantQuery = useCurrentChatTenantId()
  const tenantId = tenantQuery.data ?? ''

  return useQuery({
    /* The endpoint derives authority from the authenticated active workspace. The tenant id is a
       cache partition only: a preset from the workspace the reader just left must never remain
       visible while the new workspace is loading. */
    queryKey: chatQueryKeys.enginePresets(tenantId),
    queryFn: async () => {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/chat/engine-presets`, { headers })
      if (!response.ok) {
        throw new Error('Failed to load chat engine presets')
      }
      return (await response.json()) as ChatEnginePresetsResponse
    },
    enabled: tenantQuery.isSuccess && Boolean(tenantId),
    staleTime: 5 * 60 * 1000,
  })
}

/** The same provider catalog read by settings, scoped to the authenticated workspace. */
export function useChatModelCatalog() {
  const tenant = useCurrentChatTenantId()
  return useQuery({
    queryKey: ['chat', 'model-catalog', tenant.data ?? ''],
    queryFn: async ({ signal }) => (await getAiRuntimeCapabilities(signal)).data.providers,
    enabled: tenant.isSuccess && Boolean(tenant.data),
    staleTime: 5 * 60 * 1000,
  })
}

export type ChatThinkingChoice =
  | 'default'
  | 'off'
  | 'provider_default'
  | 'low'
  | 'medium'
  | 'high'
  | 'max'

export interface ChatThinkingOptionsResponse {
  chat_settings?: ChatSettings
  /** False = the effective model has no thinking control; render nothing. */
  supported: boolean
  model: string | null
  provider: string | null
  /** What this conversation last sent; 'default' when it follows the profile. */
  thread_choice: ChatThinkingChoice
  thread_preset?: 'auto' | 'fast' | 'deep' | null
  thread_model?: string | null
  selected_preset?: 'auto' | 'fast' | 'deep' | null
  /** Only choices the model's capability record declares; `param`/`value` say what is sent. */
  options: Array<{
    choice: Exclude<ChatThinkingChoice, 'default'>
    param?: 'reasoning_effort' | 'thinking_budget'
    value?: string | number
  }>
  /** What "Standard" currently means: the workspace profile's own thinking setting. */
  profile: {
    state: Exclude<ChatThinkingChoice, 'default'> | 'custom' | null
    budget: number | null
    effort: string | null
    provider_default_budget: number | null
  } | null
}

/**
 * The thinking choices for one conversation and its effective model. `threadId` may be empty (a
 * conversation that does not exist yet): the options still load, the stored choice is 'default'.
 */
export function useChatThinkingOptions(
  threadId: string,
  model: string | null,
  enginePreset: 'auto' | 'fast' | 'deep' | null = null,
  enabled = true,
  /** The conversation's not yet saved thinking/effort choice, so the answer describes what is shown. */
  draft: { thinking?: 'on' | 'off'; effort?: string | null } = {}
) {
  const tenantQuery = useCurrentChatTenantId()
  const tenantId = tenantQuery.data ?? ''
  const draftKey = `${draft.thinking ?? ''}|${draft.effort === undefined ? '' : (draft.effort ?? 'null')}`

  return useQuery({
    queryKey: chatQueryKeys.thinkingOptions(tenantId, threadId, model ?? '', enginePreset ?? '', draftKey),
    queryFn: async () => {
      const headers = await getAuthHeaders()
      const params = new URLSearchParams()
      if (threadId) params.set('thread_id', threadId)
      if (model) params.set('model', model)
      if (enginePreset) params.set('engine_preset', enginePreset)
      if (draft.thinking) params.set('thinking', draft.thinking)
      if (draft.effort) params.set('effort', draft.effort)
      const response = await fetch(
        `${getApiBaseUrl()}/api/chat/thinking-options?${params.toString()}`,
        { headers }
      )
      if (!response.ok) throw new Error('Failed to load chat thinking options')
      return (await response.json()) as ChatThinkingOptionsResponse
    },
    enabled: enabled && tenantQuery.isSuccess && Boolean(tenantId),
    /* Always re-read on mount: the stored choice changes with every sent turn. */
    staleTime: 0,
    /* Choosing a model changes the key. The controls keep the previous model's values until the new
       model's answer arrives, so they never blink to disabled while it loads. */
    placeholderData: keepPreviousData,
  })
}

interface ChatThreadsResponse {
  threads: ChatThread[]
  total: number
}

interface ChatThreadsPage extends ChatThreadsResponse {
  offset: number
  limit: number
}

// ============================================================================
// Thread Queries
// ============================================================================

/**
 * List all chat threads
 */
export function useChatThreads(options?: {
  context_type?: ContextType
  archived?: boolean
  limit?: number
  offset?: number
}) {
  const tenantQuery = useCurrentChatTenantId()
  const tenantId = tenantQuery.data ?? ''

  return useQuery({
    queryKey: [...chatQueryKeys.threads, tenantId, options],
    queryFn: async () => {
      const params = new URLSearchParams({
        tenant_id: tenantId,
      })

      if (options?.context_type) {
        params.set('context_type', options.context_type)
      }
      if (options?.archived !== undefined) {
        params.set('archived', String(options.archived))
      }
      if (options?.limit) {
        params.set('limit', String(options.limit))
      }
      if (options?.offset) {
        params.set('offset', String(options.offset))
      }

      return authFetch<ChatThreadsResponse>(`/api/chat/threads?${params.toString()}`)
    },
    enabled: tenantQuery.isSuccess && Boolean(tenantId),
    staleTime: 1000 * 60 * 2, // 2 minutes
  })
}

export function useInfiniteChatThreads(
  options?: {
    context_type?: ContextType
    archived?: boolean
    limit?: number
  },
  enabled = true
) {
  const queryClient = useQueryClient()
  const limit = options?.limit ?? 20

  return useInfiniteQuery({
    enabled,
    queryKey: [...chatQueryKeys.threads, 'infinite', options],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const tenantId = await getCachedCurrentTenantId(queryClient)
      const offset = typeof pageParam === 'number' ? pageParam : 0
      const params = new URLSearchParams({
        tenant_id: tenantId,
        limit: String(limit),
        offset: String(offset),
      })

      if (options?.context_type) {
        params.set('context_type', options.context_type)
      }
      if (options?.archived !== undefined) {
        params.set('archived', String(options.archived))
      }

      const response = await authFetch<ChatThreadsResponse>(
        `/api/chat/threads?${params.toString()}`
      )
      return {
        ...response,
        offset,
        limit,
      } satisfies ChatThreadsPage
    },
    getNextPageParam: (lastPage, allPages) => {
      const loadedCount = allPages.reduce((sum, page) => sum + page.threads.length, 0)
      return loadedCount < lastPage.total ? loadedCount : undefined
    },
    staleTime: 1000 * 60 * 2, // 2 minutes
  })
}

/** All of this reader's visible pins, independent of the recency page or UI sort. */
export function usePinnedChatThreads(options: { archived: boolean; enabled: boolean }) {
  const tenantQuery = useCurrentChatTenantId(options.enabled)
  const tenantId = tenantQuery.data ?? ''
  const { user } = useAuth()
  return useQuery({
    queryKey: [...chatQueryKeys.threads, 'pinned', tenantId, user?.id, options.archived],
    enabled: options.enabled && tenantQuery.isSuccess && Boolean(tenantId && user?.id),
    staleTime: 1000 * 60 * 2,
    queryFn: async () => {
      const threads: ChatThread[] = []
      // Page only the pins, never walk thousands of recent conversations to find them.
      for (;;) {
        const params = new URLSearchParams({ tenant_id: tenantId, pinned_only: 'true',
          archived: String(options.archived), limit: '100', offset: String(threads.length) })
        const page = await authFetch<ChatThreadsResponse>(`/api/chat/threads?${params}`)
        threads.push(...page.threads)
        if (threads.length >= page.total) return threads
        if (!page.threads.length) throw new Error('Pinned conversation read incomplete')
      }
    },
  })
}

/** Session metadata is a cache/request hint; each existing Core GET still verifies scope. */
function chatSessionScope(auth: React.ContextType<typeof AuthContext>) {
  let sessionTenantId = ''
  const sessionReady = Boolean(auth?.user && auth.session?.user.id === auth.user.id && !auth.loading)
  if (auth?.user && sessionReady) {
    try { sessionTenantId = getActiveWorkspaceId(auth.user.id) ?? '' } catch { /* storage unavailable */ }
    const metadataTenant = auth.user.app_metadata?.tenant_id
    if (!sessionTenantId && typeof metadataTenant === 'string') sessionTenantId = metadataTenant
  }
  return { sessionTenantId, sessionReady }
}

function useChatSnapshotScope(threadId: string): ChatSnapshotScope | null {
  const auth = useContext(AuthContext)
  const queryClient = useQueryClient()
  const { sessionTenantId, sessionReady } = chatSessionScope(auth)
  // Sessions without a default-tenant claim can still save after the existing scoped Core read.
  const tenantId = queryClient.getQueryData<string>(chatQueryKeys.currentTenant) ?? sessionTenantId
  const userId = sessionReady ? auth?.user?.id : null
  return useMemo(() => userId && tenantId && threadId
    ? { userId, tenantId, threadId } : null, [userId, tenantId, threadId])
}

/** Only a scoped, previous finished snapshot may paint before current thread authority arrives. */
export function useChatSnapshotPreview(threadId: string, enabled: boolean, active = true) {
  const scope = useChatSnapshotScope(threadId)
  useLayoutEffect(() => {
    if (active && scope) return activateChatSnapshot(scope)
  }, [active, scope])
  return useMemo(() => enabled && scope
    ? loadChatSnapshot(scope)?.messages.slice(-CHAT_HISTORY_PAGE_SIZE)
    : undefined, [scope, enabled])
}

/**
 * Threads whose chat stream this tab holds open right now.
 *
 * While a stream is open its own events (`turn_accepted`, `persisted_message`, `done`) put the
 * turn into the cache, so reading the messages again with every state read only repeats what the
 * stream already answered: one 113 s turn measured 151 thread and 155 message reads that way
 * (HAR 11.12.2026). The small state read itself goes on, slowly: a stream can fall
 * silent without closing, and then only the stored state knows that the turn has ended (owner,
 * 2026-12-30). Module scope because the sender and the query hooks sit in different components.
 */
const TURN_STATE_READ_BESIDE_STREAM_MS = 10_000
const TURN_STATE_READ_MS = 2_000
/** A read on a dead socket never settles, and the next one would only wait for it. */
const TURN_STATE_DEADLINE_MS = 8_000

const openChatStreamThreads = new Set<string>()
/** The question whose turn the open session shows, per thread: the state read asks for exactly this turn. */
const watchedChatTurns = new Map<string, string>()
const openChatStreamListeners = new Set<() => void>()

/** Published by the sending side (`use-chat-send`) when its session enters or leaves flight. */
export function setChatStreamOpen(threadId: string, open: boolean): void {
  if (!threadId || open === openChatStreamThreads.has(threadId)) return
  if (open) openChatStreamThreads.add(threadId)
  else openChatStreamThreads.delete(threadId)
  for (const listener of openChatStreamListeners) listener()
}

export function isChatStreamOpen(threadId: string): boolean {
  return Boolean(threadId) && openChatStreamThreads.has(threadId)
}

/** Named by the screen that shows the turn; null when it shows none. */
export function watchChatTurn(threadId: string, userMessageId: string | null): void {
  if (userMessageId) watchedChatTurns.set(threadId, userMessageId)
  else watchedChatTurns.delete(threadId)
}

export function isThreadWorking(thread: Pick<ChatThread, 'agent_status' | 'waiting_turns'> | null | undefined): boolean {
  return Boolean(thread?.waiting_turns?.length) ||
    thread?.agent_status === 'processing' || thread?.agent_status === 'yielding'
}

function subscribeChatStreamOpen(listener: () => void): () => void {
  openChatStreamListeners.add(listener)
  return () => { openChatStreamListeners.delete(listener) }
}

/**
 * Get a single thread by ID
 */
export function useChatThread(id: string) {
  const queryClient = useQueryClient()
  const auth = useContext(AuthContext)
  const tenantQuery = useCurrentChatTenantId()
  const { sessionTenantId, sessionReady } = chatSessionScope(auth)
  const tenantId = tenantQuery.data ?? sessionTenantId
  useEffect(() => {
    if (!id || !sessionTenantId) return
    // Warm the SAME message query while tenant + detail are loading. The screen's
    // existing authoritative thread gate still decides whether those rows can render.
    void queryClient.prefetchQuery({ queryKey: chatQueryKeys.messages(id),
      queryFn: () => fetchChatMessageRows(queryClient, id, sessionTenantId), staleTime: 1000 * 60 })
  }, [id, sessionTenantId, queryClient])
  const messagesQueryKey = chatQueryKeys.messages(id)

  // Recompute the polling cadence as soon as the separately fetched message cache changes.
  useSyncExternalStore(
    (notify) =>
      queryClient.getQueryCache().subscribe((event) => {
        const eventKey = event.query.queryKey
        if (
          eventKey.length === messagesQueryKey.length &&
          messagesQueryKey.every((keyPart, index) => eventKey[index] === keyPart)
        ) {
          notify()
        }
      }),
    () => queryClient.getQueryState(messagesQueryKey)?.dataUpdatedAt ?? 0,
    () => 0
  )

  // Re-evaluate the cadence when a stream for this thread opens or closes.
  useSyncExternalStore(
    subscribeChatStreamOpen,
    () => isChatStreamOpen(id),
    () => false
  )

  return useQuery({
    /* Core still derives authority from the authenticated active workspace. Tenant is present only
       to partition browser cache state so a same-id lookup can never survive a workspace switch. */
    queryKey: [...chatQueryKeys.thread(id), 'detail', tenantId],
    queryFn: async ({ signal }) => {
      const turn = watchedChatTurns.get(id)
      try {
        return await runWithRequestDeadline(
          { signal, timeoutMs: TURN_STATE_DEADLINE_MS, timeoutMessage: 'Chat thread read timed out.' },
          (deadline) => deadline.guard(authFetch<ChatThread>(
            `/api/chat/threads/${encodeURIComponent(id)}?tenant_id=${encodeURIComponent(tenantId)}` +
              (turn ? `&turn_message_id=${encodeURIComponent(turn)}` : ''),
            { signal: deadline.signal }
          ))
        )
      } catch (error) {
        // A settled 404 is authoritative absence. Returning null lets the route fail closed while
        // transport/auth failures remain errors and therefore never collapse the current URL.
        if (error instanceof ChatApiRequestError && error.status === 404) return null
        throw error
      }
    },
    enabled: Boolean(id) && Boolean(tenantId) && (auth ? sessionReady : tenantQuery.isSuccess),
    // Global focus reads are disabled. On browser resume read canonical lifecycle first;
    // useChatMessages then reconciles durable rows from this successful status snapshot.
    // While a turn runs, `useChatMessages` asks on return instead.
    refetchOnWindowFocus: (query) =>
      isChatStreamOpen(id) || isThreadWorking(query.state.data) ? false : 'always',
    // While a turn runs, the stored state is asked for: seldom beside this tab's own stream, which
    // carries the turn itself, more often where nothing else tells of it (reloaded page, other tab).
    // A hidden page asks nothing.
    refetchInterval: (query) => {
      if (isChatStreamOpen(id)) return TURN_STATE_READ_BESIDE_STREAM_MS
      const { data: thread, error } = query.state
      // A read without an answer says nothing about the turn; a refused one ends the asking.
      const refused = error instanceof ChatApiRequestError && error.status < 500
      return !refused && thread?.id === id && thread.tenant_id === tenantId &&
        isThreadWorking(thread) ? TURN_STATE_READ_MS : false
    },
  })
}

/**
 * Create a new thread
 */
export function useCreateThread(managedDelivery = false) {
  const queryClient = useQueryClient()

  return useMutation({
    ...(managedDelivery ? { networkMode: 'always' as const, retry: false } : {}),
    mutationFn: async (data: CreateThreadInput) => {
      const tenantId = data.sendScope?.tenantId ?? await getCachedCurrentTenantId(queryClient)
      return authFetch<ChatThread>(
        '/api/chat/threads',
        {
          method: 'POST',
          signal: data.sendScope?.signal,
          body: JSON.stringify({
            tenant_id: tenantId,
            ...(data.client_thread_id ? { client_thread_id: data.client_thread_id } : {}),
            // Provide defaults for required fields
            context_type: data.context_type ?? 'none',
            context_id: data.context_id ?? null,
            hat_id: data.hat_id ?? null,
            current_mode: data.current_mode ?? 'standard',
            title: data.title ?? null,
            detected_entities: data.detected_entities ?? [],
            ...(data.ai_settings !== undefined ? { ai_settings: data.ai_settings } : {}),
          }),
        },
        data.sessionGetter,
        data.sendScope?.onPosted
      )
    },
    onSuccess: (_, data) => {
      if (data.sendScope?.signal.aborted) return
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
    },
  })
}

/**
 * Update a thread
 */
export function useUpdateThread() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      id,
      data,
      sessionGetter,
    }: {
      id: string
      data: UpdateThreadInput
      /** See `authFetch`. Not sent to the server. */
      sessionGetter?: AuthSessionGetter
    }) => {
      const tenantId = await getCachedCurrentTenantId(queryClient)
      return authFetch<ChatThread>(
        `/api/chat/threads/${id}?tenant_id=${tenantId}`,
        {
          method: 'PATCH',
          body: JSON.stringify(data),
        },
        sessionGetter
      )
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(variables.id) })
      if ('ai_settings' in variables.data) {
        queryClient.invalidateQueries({ queryKey: ['chat', 'thinking-options'] })
      }
    },
  })
}

/** Shows a new name everywhere at once: in the open conversation, the list and the pins. The write follows. */
export function renameThreadInCache(queryClient: QueryClient, id: string, title: string): void {
  const rename = <T,>(row: T): T => {
    const thread = row as { id?: unknown; title?: unknown } | null
    return thread && typeof thread === 'object' && thread.id === id && 'title' in thread ? { ...row, title } : row
  }
  queryClient.setQueriesData<unknown>({ queryKey: chatQueryKeys.threads }, (data: unknown) => {
    if (Array.isArray(data)) return data.map(rename)
    const pages = (data as { pages?: Array<{ threads?: unknown[] }> } | null | undefined)?.pages
    if (!Array.isArray(pages)) return rename(data)
    return { ...(data as object), pages: pages.map((page) => page.threads ? { ...page, threads: page.threads.map(rename) } : page) }
  })
}

export function useSetThreadSharing() {
  const queryClient = useQueryClient()
  type Visibility = NonNullable<ChatThread['visibility']>

  return useMutation({
    mutationFn: async ({ id, visibility }: { id: string; visibility: Visibility }) => {
      const tenantId = await getCachedCurrentTenantId(queryClient)
      return authFetch<{ id: string; visibility: Visibility; changed: boolean }>(
        `/api/chat/threads/${id}/sharing?tenant_id=${tenantId}`,
        { method: 'PUT', body: JSON.stringify({ visibility }) }
      )
    },
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(id) })
    },
  })
}

/**
 * Best-effort: replace a thread's still-verbatim title with a short, model-written one, once
 * there is real signal to title from (see `useChatSend` for the two call sites and why they're
 * timed the way they are). A no-op response (`updated: false`) is a normal, expected outcome —
 * callers fire this with `.catch(() => undefined)` and never surface anything from it.
 */
export function useGenerateThreadTitle() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      return authFetch<{ title: string | null; updated: boolean }>(
        `/api/chat/threads/${id}/title`,
        { method: 'POST' }
      )
    },
    onSuccess: (result, id) => {
      if (!result.updated) return
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(id) })
    },
  })
}

/** Read the remaining pages through the same thread authority as the first page. */
export function useChatAnswerVariantPages(threadId: string, tenantId: string | null | undefined, cursor: string | null) {
  const { user } = useAuth()
  return useQuery({
    queryKey: [...chatQueryKeys.thread(threadId), 'answer-variants', user?.id, tenantId, cursor],
    enabled: Boolean(user?.id && threadId && tenantId && cursor),
    queryFn: async ({ signal }) => {
      const items: ChatAnswerVariantPage['items'] = []
      let next = cursor
      while (next !== null) {
        const query = new URLSearchParams({ tenant_id: tenantId!, answer_variants_cursor: next })
        const thread = await authFetch<ChatThread>(
          `/api/chat/threads/${encodeURIComponent(threadId)}?${query}`, { signal }
        )
        if (thread.id !== threadId || thread.tenant_id !== tenantId) {
          throw new Error('Chat answer versions returned a different thread scope.')
        }
        const { ChatAnswerVariantPageSchema } = await import('./chat-answer-schemas')
        const page = ChatAnswerVariantPageSchema.parse(thread.answer_variants)
        items.push(...page.items)
        next = page.next_cursor
      }
      return items
    },
  })
}

/** Core restores the original question, model and attachments through the ordinary send path. */
export async function retryChatAnswer(
  scope: { actorId: string; threadId: string; tenantId: string; isCurrent: () => boolean },
  messageId: string,
  clickKey: string,
) {
  const session = await getAuthenticatedSession()
  if (session?.user.id !== scope.actorId || !scope.isCurrent()) return null
  const created = await authFetch<Pick<ChatThread, 'id' | 'tenant_id'>>(
    `/api/chat/threads/${encodeURIComponent(scope.threadId)}/branch?tenant_id=${encodeURIComponent(scope.tenantId)}`,
    {
      method: 'POST',
      body: JSON.stringify({ until_message_id: messageId, retry_answer: true, idempotency_key: clickKey }),
    },
    async () => session,
  )
  if (created.id !== clickKey || created.tenant_id !== scope.tenantId) {
    throw new Error('Chat answer retry returned a different thread scope.')
  }
  return created
}

/**
 * Branch a thread by copying messages up to a selected message
 */
export function useBranchThread() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      threadId,
      untilMessageId,
    }: {
      threadId: string
      untilMessageId: string
    }) => {
      return authFetch<ChatThread>(`/api/chat/threads/${threadId}/branch`, {
        method: 'POST',
        body: JSON.stringify({ until_message_id: untilMessageId }),
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
    },
  })
}

/**
 * Delete a thread
 */
export function useDeleteThread() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      await authFetch<void>(`/api/chat/threads/${id}`, {
        method: 'DELETE',
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
    },
  })
}

// ============================================================================
// Message Queries
// ============================================================================

/**
 * What the server's newest page of a thread leaves out. Read from the `X-Chat-*` response headers
 * of the message list; null when the server did not send them (it then returned every message).
 */
export interface ChatMessagePage {
  totalCount: number
  /** Messages older than the oldest one loaded; 0 when the thread's start is loaded. */
  olderCount: number
  hasOlder: boolean
  /** Message id to pass as `before` for the next older page. */
  olderCursor: string | null
}

function readChatMessagePage(headers: Headers | undefined): ChatMessagePage | null {
  if (!headers) return null
  const hasOlder = headers.get('X-Chat-Has-Older')
  if (hasOlder === null) return null
  return {
    totalCount: Number(headers.get('X-Chat-Total-Count') ?? 0),
    olderCount: Number(headers.get('X-Chat-Older-Count') ?? 0),
    hasOlder: hasOlder === 'true',
    olderCursor: headers.get('X-Chat-Older-Cursor'),
  }
}

async function readChatApprovalMessage(
  threadId: string,
  tenantId: string,
  messageId: string,
  beforeMessageId: string,
): Promise<ChatMessage | undefined> {
  const page = await authFetch<ChatMessage[]>(
    `/api/chat/threads/${encodeURIComponent(threadId)}/messages?tenant_id=${encodeURIComponent(tenantId)}` +
      `&before=${encodeURIComponent(beforeMessageId)}&limit=1`,
  )
  return page.find(row => row.id === messageId && row.thread_id === threadId && row.role === 'assistant')
}

/**
 * Reconcile a decision using the existing authenticated message cache. On rejection, also
 * read back the owner message when it sits on an older page that a newest-page refresh retains.
 */
export async function reconcileChatUserApproval(
  queryClient: QueryClient,
  threadId: string,
  messageId: string,
  approval?: { id: string; wire: unknown },
): Promise<void> {
  const queryKey = chatQueryKeys.messages(threadId)
  if (approval) {
    await queryClient.cancelQueries({ queryKey, exact: true }, { revert: false })
    queryClient.setQueryData<ChatMessage[]>(queryKey, rows => rows?.map(row =>
      row.id === messageId && row.thread_id === threadId && row.role === 'assistant'
        ? {
            ...row,
            chat_user_approvals: row.chat_user_approvals?.map(candidate =>
              candidate && typeof candidate === 'object' && 'id' in candidate && candidate.id === approval.id
                ? approval.wire : candidate),
          }
        : row,
    ))
  }
  try {
    if (!approval) {
      const rows = queryClient.getQueryData<ChatMessage[]>(queryKey) ?? []
      const index = rows.findIndex(row => row.id === messageId && row.thread_id === threadId)
      const next = index < 0 ? undefined : rows.slice(index + 1).find(row =>
        row.thread_id === threadId && !row.id.startsWith('pending-'))
      if (next) {
        const tenantId = await getCachedCurrentTenantId(queryClient)
        const saved = await readChatApprovalMessage(threadId, tenantId, messageId, next.id)
        if (saved) {
          queryClient.setQueryData<ChatMessage[]>(queryKey, rows => rows?.map(row =>
            row.id === messageId && row.thread_id === threadId
              ? { ...row, chat_user_approvals: saved.chat_user_approvals }
              : row,
          ))
        }
      }
    }
  } finally {
    await queryClient.invalidateQueries({ queryKey, exact: true })
  }
}

/** Keep answers the original question. Refresh only the matching Chat and Companion receipts,
 * including those on already loaded older message pages. */
export async function refreshPreparedApprovalMessages(client: QueryClient, approvalId: string) {
  const queries = client.getQueriesData<ChatMessage[]>({
    queryKey: chatQueryKeys.threads, predicate: q => q.queryKey.length === 4 && q.queryKey[3] === 'messages',
  })
  for (const [, rows] of queries) {
    for (const row of rows ?? []) {
      if (row.chat_user_approvals?.some(value =>
        value && typeof value === 'object' && 'id' in value && value.id === approvalId)) {
        await reconcileChatUserApproval(client, row.thread_id, row.id)
      }
    }
  }
}

/** Stamp the page projection with the reader who authenticated this exact request. */
async function readChatMessagesPage(url: string, signal?: AbortSignal) {
  const session = await getAuthenticatedSession()
  const response = await authFetchResponse(url, signal && { signal }, async () => session)
  const rows = (await response.json()) as ChatMessage[]
  return {
    headers: response.headers,
    actorId: session?.user.id,
    rows: rows.map(row => row.owner_feedback && session?.user.id
      ? { ...row, owner_feedback_actor_id: session.user.id }
      : row),
  }
}

/**
 * The stored final message of a turn, alone: it is the newest row unless somebody wrote on. Null then;
 * the ordinary read of the page has it.
 */
export async function readStoredReply(threadId: string, tenantId: string, messageId: string): Promise<ChatMessage | null> {
  const { rows } = await runWithRequestDeadline(
    { timeoutMs: TURN_STATE_DEADLINE_MS, timeoutMessage: 'Chat answer read timed out.' },
    (deadline) => deadline.guard(readChatMessagesPage(
      `/api/chat/threads/${encodeURIComponent(threadId)}/messages?tenant_id=${encodeURIComponent(tenantId)}&limit=1`,
      deadline.signal)))
  return rows.find(row => row.id === messageId && row.thread_id === threadId) ?? null
}

/** Existing canonical message read, including its optimistic-persistence race handling. */
async function fetchChatMessageRows(queryClient: QueryClient, threadId: string, sessionTenantId?: string): Promise<ChatMessage[]> {
  const queryKey = chatQueryKeys.messages(threadId)
  const pageKey = chatQueryKeys.messagePage(threadId)
  const startedWithPending = (queryClient.getQueryData<ChatMessage[]>(queryKey) ?? []).some(
    (row) => row.id.startsWith('pending-')
  )
  const tenantId = sessionTenantId || await getCachedCurrentTenantId(queryClient)
  const messagesUrl = `/api/chat/threads/${encodeURIComponent(threadId)}/messages?tenant_id=${encodeURIComponent(tenantId)}`
  const { rows: serverRows, headers, actorId } = await readChatMessagesPage(
    `${messagesUrl}&limit=${CHAT_HISTORY_PAGE_SIZE}`
  )
  // The server sends the newest page. Older pages the reader already loaded stay in place when this
  // page still reaches them; otherwise they would leave a gap, so the reader starts again from the page.
  const cachedRows = queryClient.getQueryData<ChatMessage[]>(queryKey) ?? []
  const previousPage = queryClient.getQueryData<ChatMessagePage | null>(pageKey) ?? null
  const firstIndex = serverRows[0] ? cachedRows.findIndex((row) => row.id === serverRows[0]!.id) : -1
  const cachedOlderRows = firstIndex > 0 && previousPage
    ? cachedRows.slice(0, firstIndex).filter((row) => !row.id.startsWith('pending-'))
    : []
  const olderRows = cachedOlderRows.some(row => row.owner_feedback_actor_id && row.owner_feedback_actor_id !== actorId)
    ? [] : cachedOlderRows
  // A later tool call can withdraw a proposal anywhere in the retained history.
  const firstOpen = olderRows.findIndex(row => row.chat_user_approvals?.some(approval =>
    approval !== null && typeof approval === 'object' && 'state' in approval && approval.state === 'pending'))
  let keptOlder = olderRows
  if (firstOpen >= 0 && serverRows[0]) {
    const approvals = new Map<string, ChatMessage['chat_user_approvals']>()
    const oldestOpenId = olderRows[firstOpen]!.id
    let before = serverRows[0].id
    let remaining = olderRows.length - firstOpen
    while (remaining > 0) {
      const limit = Math.min(remaining, CHAT_MESSAGE_PAGE_MAX_LIMIT)
      const { rows } = await readChatMessagesPage(
        `${messagesUrl}&before=${encodeURIComponent(before)}&limit=${limit}`
      )
      for (const saved of rows) {
        if (saved.thread_id === threadId && saved.role === 'assistant') {
          approvals.set(saved.id, saved.chat_user_approvals)
        }
      }
      if (approvals.has(oldestOpenId) || rows.length < limit) break
      before = rows[0]!.id
      remaining -= rows.length
    }
    keptOlder = olderRows.map(row => approvals.has(row.id)
      ? { ...row, chat_user_approvals: approvals.get(row.id) }
      : row)
  }
  const serverPage = readChatMessagePage(headers)
  if ((!serverPage && serverRows.length >= CHAT_HISTORY_PAGE_SIZE) ||
      (serverPage?.hasOlder && !serverPage.olderCursor)) {
    throw new Error('Chat history response lost its older-page cursor')
  }
  queryClient.setQueryData<ChatMessagePage | null>(
    pageKey,
    serverPage && keptOlder.length > 0 && previousPage
      ? { ...serverPage, olderCount: previousPage.olderCount, hasOlder: previousPage.hasOlder, olderCursor: previousPage.olderCursor }
      : serverPage
  )
  const keptOlderIds = new Set(keptOlder.map((row) => row.id))
  const pendingIds = new Set(
    cachedRows
      .filter((row) => row.id.startsWith('pending-'))
      .map((row) => row.id)
  )
  const racedPending = startedWithPending || pendingIds.size > 0
  if (!racedPending) return [...keptOlder, ...serverRows]
  // A GET may see the saved UUID before its POST response provides the exact local mapping.
  // Join only that send's persistence phase, including its existing retry/failed-row cleanup.
  const persistencePhases = queryClient.getMutationCache().getAll().flatMap((mutation) => {
    const variables = mutation.state.variables as CreateMessageMutationVariables | undefined
    return variables?.threadId === threadId &&
      variables.optimisticMessageId &&
      pendingIds.has(variables.optimisticMessageId) &&
      variables.persistencePhase
      ? [variables.persistencePhase]
      : []
  })
  await Promise.all(persistencePhases)
  const currentRows = queryClient.getQueryData<ChatMessage[]>(queryKey) ?? []
  // Keep every server row and the reconciled cache for this racing read only; ordinary
  // later reads stay authoritative. Correlation uses IDs, never content or timing guesses.
  const serverIds = new Set(serverRows.map((row) => row.id))
  return [...keptOlder, ...serverRows, ...currentRows.filter((row) => !serverIds.has(row.id) && !keptOlderIds.has(row.id))]
}

/**
 * Older messages of a thread. The list shows the newest page; this reports how many are not loaded
 * and loads the next older page on request, so nothing is hidden without being counted.
 */
export function useChatOlderMessages(threadId: string) {
  const queryClient = useQueryClient()
  const pageKey = useMemo(() => chatQueryKeys.messagePage(threadId), [threadId])
  const scope = useMemo(() => ({ threadId, queryClient }), [threadId, queryClient])
  const activeRequest = useRef<typeof scope | null>(null)
  const pageQuery = useQuery({
    queryKey: pageKey,
    // Written by the message read and by loadOlder; this observer only subscribes to it.
    queryFn: () => queryClient.getQueryData<ChatMessagePage | null>(pageKey) ?? null,
    enabled: false,
  })
  const [request, setRequest] = useState<{ scope: typeof scope; loading: boolean; failed: boolean }>()
  useLayoutEffect(() => () => {
    if (activeRequest.current === scope) activeRequest.current = null
  }, [scope])
  const loadOlder = useCallback(async ({
    beforePrepend,
    forMessageLink = false,
  }: { beforePrepend?: () => void; forMessageLink?: boolean } = {}) => {
    const page = queryClient.getQueryData<ChatMessagePage | null>(pageKey)
    if (!page?.hasOlder || !page.olderCursor || activeRequest.current === scope) return
    activeRequest.current = scope
    setRequest({ scope, loading: true, failed: false })
    const messagesKey = chatQueryKeys.messages(threadId)
    try {
      const tenantId = await getCachedCurrentTenantId(queryClient)
      // Link resolution can cross many pages in one action. Keep its existing server page size.
      const limit = forMessageLink ? '' : `&limit=${CHAT_HISTORY_PAGE_SIZE}`
      const { rows: older, headers } = await readChatMessagesPage(
        `/api/chat/threads/${encodeURIComponent(threadId)}/messages?tenant_id=${encodeURIComponent(tenantId)}` +
          `&before=${encodeURIComponent(page.olderCursor)}${limit}`
      )
      const olderPage = readChatMessagePage(headers)
      if (!olderPage || (olderPage.hasOlder &&
          (!olderPage.olderCursor || olderPage.olderCursor === page.olderCursor))) {
        throw new Error('Chat history response did not advance its older-page cursor')
      }

      // Let an active latest-page reconciliation finish before publishing the older rows.
      const currentRead = queryClient.getQueryCache().find({ queryKey: messagesKey, exact: true })
      if (currentRead?.state.fetchStatus === 'fetching') await currentRead.promise
      if (activeRequest.current !== scope) return
      const currentPage = queryClient.getQueryData<ChatMessagePage | null>(pageKey)
      if (currentPage?.olderCursor !== page.olderCursor) {
        setRequest({ scope, loading: false, failed: false })
        return
      }
      beforePrepend?.()
      queryClient.setQueryData<ChatMessage[]>(messagesKey, (current = []) => {
        const have = new Set(current.map((row) => row.id))
        return [...older.filter((row) => !have.has(row.id)), ...current]
      })
      queryClient.setQueryData<ChatMessagePage>(pageKey, olderPage)
      setRequest({ scope, loading: false, failed: false })
    } catch {
      if (activeRequest.current === scope) setRequest({ scope, loading: false, failed: true })
    } finally {
      if (activeRequest.current === scope) activeRequest.current = null
    }
  }, [queryClient, pageKey, scope, threadId])
  return {
    page: pageQuery.data ?? null,
    isLoading: request?.scope === scope && request.loading,
    hasFailed: request?.scope === scope && request.failed,
    loadOlder,
  }
}

/**
 * List messages for a thread
 */
export function useChatMessages(threadId: string, options: { snapshotEnabled?: boolean; inFlight?: boolean } = {}) {
  const queryClient = useQueryClient()
  const tenantQuery = useCurrentChatTenantId()
  const threadQuery = useChatThread(threadId)
  const snapshotScope = useChatSnapshotScope(threadId)
  const { user } = useAuth()
  const snapshotEnabled = options.snapshotEnabled !== false
  const snapshot = useMemo(() => snapshotEnabled && snapshotScope ? loadChatSnapshot(snapshotScope) : null,
    [snapshotScope, snapshotEnabled])
  const generation = useMemo(() => getChatSnapshotGeneration(), [snapshotScope])
  const reconciledSnapshot = useRef<string | null>(null)
  const streamingThread = useRef<string | null>(null)
  const streamOpen = useSyncExternalStore(
    subscribeChatStreamOpen,
    () => isChatStreamOpen(threadId),
    () => false
  )

  useEffect(() => {
    const finished = threadId && streamingThread.current === threadId && !options.inFlight
    streamingThread.current = options.inFlight && threadId ? threadId : null
    if (finished) {
      // The persisted stream reply does not carry the message-page approval projection.
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.messages(threadId), exact: true })
    }
  }, [options.inFlight, queryClient, threadId])

  /* Back on the page or on the network, the stored state is asked for at once: a phone freezes the page
     and its sockets without a word. A read that is still out may hang on such a socket, so it is replaced. */
  const turnRuns = Boolean(threadId) && (streamOpen || isThreadWorking(threadQuery.data))
  useEffect(() => {
    if (!turnRuns) return
    let askedAt = 0
    const ask = () => {
      // One return raises several of these events.
      if (document.visibilityState !== 'visible' || Date.now() - askedAt < 1_000) return
      askedAt = Date.now()
      void queryClient.refetchQueries(
        { queryKey: [...chatQueryKeys.thread(threadId), 'detail'], type: 'active' }, { cancelRefetch: true })
    }
    document.addEventListener('visibilitychange', ask)
    for (const event of ['pageshow', 'online', 'focus']) window.addEventListener(event, ask)
    return () => {
      document.removeEventListener('visibilitychange', ask)
      for (const event of ['pageshow', 'online', 'focus']) window.removeEventListener(event, ask)
    }
  }, [queryClient, threadId, turnRuns])

  useEffect(() => {
    const thread = threadQuery.data
    if (
      !threadId ||
      !tenantQuery.isSuccess ||
      !threadQuery.isSuccess ||
      thread?.id !== threadId ||
      thread.tenant_id !== tenantQuery.data
    )
      return

    // The open stream writes its own rows and drives the live phases. When it closes, the
    // post-stream re-read above and the next lifecycle read reconcile durable rows.
    if (streamOpen) return

    const snapshot = `${user?.id ?? ''}:${tenantQuery.data}:${threadId}:${threadQuery.dataUpdatedAt}`
    if (reconciledSnapshot.current === snapshot) return
    reconciledSnapshot.current = snapshot
    // Each successful lifecycle read refreshes durable rows, including the first
    // terminal snapshot if messages were read just before completion committed.
    const queryKey = chatQueryKeys.messages(threadId)
    const messagesState = queryClient.getQueryState(queryKey)
    const joinedInitialRead =
      thread.agent_status !== 'processing' &&
      thread.agent_status !== 'yielding' &&
      messagesState?.fetchStatus === 'fetching' &&
      messagesState.data === undefined
    let ownsSnapshot = true
    void queryClient.invalidateQueries({ queryKey, exact: true }).then(() => {
      // TanStack joins a first read with no cached data instead of cancelling it.
      // If it preceded finalization, fetch once more after its stale response.
      if (
        ownsSnapshot &&
        joinedInitialRead &&
        queryClient.getQueryState(queryKey)?.status === 'success'
      ) {
        return queryClient.invalidateQueries({ queryKey, exact: true })
      }
    })
    return () => {
      ownsSnapshot = false
      if (reconciledSnapshot.current === snapshot) reconciledSnapshot.current = null
    }
  }, [
    queryClient,
    threadId,
    tenantQuery.data,
    tenantQuery.isSuccess,
    threadQuery.data,
    threadQuery.dataUpdatedAt,
    threadQuery.isSuccess,
    user?.id,
    streamOpen,
  ])

  const query = useQuery({
    queryKey: chatQueryKeys.messages(threadId),
    queryFn: () => fetchChatMessageRows(queryClient, threadId),
    enabled: !!threadId,
    initialData: snapshot?.messages.slice(-CHAT_HISTORY_PAGE_SIZE),
    // A persisted browser snapshot never delays the authoritative server read.
    initialDataUpdatedAt: snapshot ? 1 : undefined,
    staleTime: 1000 * 60,
  })
  useEffect(() => {
    if (!snapshotEnabled || !snapshotScope) return
    const thread = threadQuery.data
    if (threadQuery.isSuccess && !thread) { clearChatSnapshot(); return }
    if (!thread || thread.id !== threadId || thread.tenant_id !== snapshotScope.tenantId ||
      !tenantQuery.isSuccess || tenantQuery.data !== snapshotScope.tenantId ||
      threadQuery.isFetching || query.isFetching || !query.isSuccess || !query.data ||
      query.dataUpdatedAt <= 1) return
    saveChatSnapshot(snapshotScope, {
      updatedAt: thread.updated_at, messages: query.data, generation,
      // Null is the canonical legacy settled state (the long owner fixture predates chat_turn).
      isComplete: thread.agent_status !== 'processing' && thread.agent_status !== 'yielding' && !options.inFlight,
    })
  }, [snapshotEnabled, snapshotScope, threadId, threadQuery.data, threadQuery.isSuccess,
    threadQuery.isFetching, tenantQuery.data, tenantQuery.isSuccess, query.data,
    query.dataUpdatedAt, query.isFetching, query.isSuccess, generation, options.inFlight])
  return query
}

/**
 * Create a new message
 */
export function useCreateMessage(managedDelivery = false) {
  const queryClient = useQueryClient()

  return useMutation({
    ...(managedDelivery ? { networkMode: 'always' as const, retry: false } : {}),
    mutationFn: async (variables: CreateMessageMutationVariables) => {
      const { threadId, data, sendScope } = variables
      const tenantId = sendScope?.tenantId ?? await getCachedCurrentTenantId(queryClient)
      const idempotencyKey = ensureMessageIdempotencyKey(variables)
      return authFetch<ChatMessage>(
        `/api/chat/threads/${threadId}/messages?tenant_id=${tenantId}`,
        {
          method: 'POST',
          signal: sendScope?.signal,
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify(data),
        },
        variables.sessionGetter,
        sendScope?.onPosted
      )
    },
    onSuccess: (savedMessage, variables) => {
      if (variables.sendScope?.signal.aborted) return
      // Update the cache directly with the saved message instead of invalidating
      // This prevents refetching which would overwrite local state during streaming
      queryClient.setQueryData(
        chatQueryKeys.messages(variables.threadId),
        (oldMessages: ChatMessage[] = []) => {
          // Replace only this request's optimistic row, atomically with publishing its saved ID.
          const alreadySaved = oldMessages.some((row) => row.id === savedMessage.id)
          let replaced = false
          const reconciled = oldMessages.flatMap((row) => {
            if (row.id === savedMessage.id) {
              if (replaced) return []
              replaced = true
              return [savedMessage]
            }
            if (row.id === variables.optimisticMessageId) {
              if (alreadySaved || replaced) return []
              replaced = true
              return [savedMessage]
            }
            return [row]
          })
          return replaced ? reconciled : [...reconciled, savedMessage]
        }
      )

      // Still invalidate threads to update last_message and message_count in sidebar
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(variables.threadId) })
    },
  })
}

/** Commit one delayed click to Core and reconcile the rated row, including on an older page. */
export async function rateChatMessage(
  queryClient: QueryClient,
  scope: { actorId: string; threadId: string; messageId: string; isCurrent: () => boolean },
  request: ChatOwnerFeedbackRequest,
) {
  const session = await getAuthenticatedSession()
  if (session?.user.id !== scope.actorId || !scope.isCurrent()) return null

  const messagesKey = chatQueryKeys.messages(scope.threadId)
  try {
    const answer = await authFetch<unknown>(
      `/api/chat/messages/${encodeURIComponent(scope.messageId)}/feedback`,
      { method: 'PUT', body: JSON.stringify(request) },
      async () => session,
    )
    const { ChatOwnerFeedbackResponseSchema } = await import('./chat-answer-schemas')
    const response = ChatOwnerFeedbackResponseSchema.parse(answer)
    if (response.thread_id !== scope.threadId || !scope.isCurrent()) return null
    await queryClient.cancelQueries({ queryKey: messagesKey, exact: true })
    if (!scope.isCurrent()) return null
    queryClient.setQueryData<ChatMessage[]>(messagesKey, rows => rows?.map(row =>
      row.id === scope.messageId && row.thread_id === scope.threadId && row.role === 'assistant'
        ? { ...row, owner_feedback: response.owner_feedback, owner_feedback_actor_id: scope.actorId }
        : row,
    ))
    return response
  } finally {
    if (scope.isCurrent()) {
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(scope.threadId) })
      void queryClient.invalidateQueries({ queryKey: messagesKey, exact: true })
    }
  }
}

/**
 * Toggle whether a message participates in future AI context.
 */
export function useToggleMessageContext() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      messageId,
      threadId: _threadId,
      aiContextEnabled,
    }: {
      messageId: string
      threadId: string
      aiContextEnabled: boolean
    }) => {
      const tenantId = await getCachedCurrentTenantId(queryClient)
      return authFetch<ChatMessage>(
        `/api/chat/messages/${messageId}/context?tenant_id=${tenantId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ ai_context_enabled: aiContextEnabled }),
        }
      )
    },
    onMutate: async (variables) => {
      const queryKey = chatQueryKeys.messages(variables.threadId)
      await queryClient.cancelQueries({ queryKey })

      const previousMessages = queryClient.getQueryData<ChatMessage[]>(queryKey)
      queryClient.setQueryData(queryKey, (oldMessages: ChatMessage[] | undefined) =>
        oldMessages?.map((message) =>
          message.id === variables.messageId
            ? {
                ...message,
                ai_context_enabled: variables.aiContextEnabled,
                ai_context_toggled_at: new Date().toISOString(),
              }
            : message
        )
      )

      return { previousMessages }
    },
    onError: (_error, variables, context) => {
      if (context?.previousMessages) {
        queryClient.setQueryData(
          chatQueryKeys.messages(variables.threadId),
          context.previousMessages
        )
      }
    },
    onSuccess: (updatedMessage, variables) => {
      queryClient.setQueryData(
        chatQueryKeys.messages(variables.threadId),
        (oldMessages: ChatMessage[] | undefined) => {
          if (!oldMessages || updatedMessage.thread_id !== variables.threadId) return oldMessages
          // A committed SSE answer can be actionable before the message query catches up.
          // Keep the existing transcript and admit the authoritative PATCH row exactly once.
          return oldMessages.some((message) => message.id === updatedMessage.id)
            ? oldMessages.map((message) => message.id === updatedMessage.id ? updatedMessage : message)
            : [...oldMessages, updatedMessage]
        }
      )
    },
    onSettled: (_updatedMessage, _error, variables, context) => {
      if (!context?.previousMessages) {
        // An unknown transcript cannot be reconstructed from a single PATCH response.
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.messages(variables.threadId), exact: true })
      }
    },
  })
}

/**
 * Delete a message
 */
export function useDeleteMessage() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      messageId,
      threadId: _threadId,
    }: {
      messageId: string
      threadId: string
    }) => {
      const tenantId = await getCachedCurrentTenantId(queryClient)
      await authFetch<void>(`/api/chat/messages/${messageId}?tenant_id=${tenantId}`, {
        method: 'DELETE',
      })
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.messages(variables.threadId) })
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
    },
  })
}

/**
 * List available AI employees for chat routing/persona selection
 */
export function useChatEmployees() {
  const queryClient = useQueryClient()

  return useQuery({
    queryKey: ['chat', 'employees'],
    queryFn: async () => {
      const tenantId = await getCachedCurrentTenantId(queryClient)
      return authFetch<ChatEmployee[]>(`/api/employees?tenant_id=${tenantId}`)
    },
    staleTime: 1000 * 60 * 2,
  })
}

// ============================================================================
// Streaming Chat
// ============================================================================

export interface ChatStreamFailureContext {
  source: 'transport' | 'http' | 'backend'
  code?: string
  httpStatus?: number
  retryable?: boolean
}

export interface StreamChatOptions {
  threadId: string
  message_id?: string
  /** Existing submit Idempotency-Key; bind the exact persisted turn while POST is in flight. */
  message_request_key?: string
  messages: Array<{ role: MessageRole; content: string }>
  context_type?: ContextType | null
  context_id?: string | null
  context_data?: Record<string, any> | null
  selected_tool_hints?: ChatToolHint[]
  mode?: AIMode
  model?: string
  // Request-scoped chat engine preset (Settings > AI Runtime > Chat engine
  // presets). Changes which model/effort answers THIS request only -- never
  // persisted, never affects the workspace default or other users.
  engine_preset?: 'auto' | 'fast' | 'deep'
  /**
   * Re-attach to the turn already running instead of opening a new one.
   *
   * Sets `X-Chat-Stream-Resume: 1` on the *first* attempt, which the transport otherwise sets only
   * on its own internal retries. The server reads that header in one place only: when the thread
   * has no live canonical runtime left to rejoin, it answers `CHAT_RESUME_NOT_AVAILABLE` instead of
   * dispatching a second run for the same user message. A caller that means "give me the reply to
   * the turn already in flight" — the background-handoff re-attach and the manual resume — must set
   * it, or a request that arrives after the run has gone starts a duplicate turn.
   */
  resume_active_run?: boolean
  client_route?: string
  ui_intent?: string
  selected_entity?: Record<string, unknown>
  last_system_action_type?: string
  /** Reuse a session obtained earlier in the same send instead of fetching a fresh one. See `authFetch`. */
  sessionGetter?: AuthSessionGetter
  abortSignal?: AbortSignal
  onContent: (content: string) => void
  onReplyDelta?: (event: ChatReplyDeltaEvent) => boolean | void
  onReasoning?: (event: ChatReplyDeltaEvent) => boolean | void
  onRejectedDelta?: (channel: 'reply_delta' | 'reasoning_delta') => void
  onSearching?: (query: string) => void
  onSearchResults?: (results: Array<{ title: string; url: string; snippet: string }>) => void
  onSystemActions?: (
    actions: Array<{
      action: string
      entity_type: string
      entity_id: string
      label: string
      href?: string
    }>
  ) => void
  onDecision?: (decision: SidecarDecisionEvent) => void
  onSidecarStatus?: (status: SidecarStatusEvent) => void
  onSidecarEvidence?: (evidence: SidecarEvidenceEvent) => void
  onArtifactPreviewReady?: (event: ArtifactPreviewReadyEvent) => void
  onWorkingState?: (event: ChatWorkingStateEvent) => void
  onCapabilityHandoff?: (event: CapabilityHandoffEvent) => void
  onCapabilityExecution?: (event: CapabilityExecutionEvent) => void
  onEvidenceResearchStarted?: (event: EvidenceResearchStartedEvent) => void
  onTurnAccepted?: (event: ChatTurnAcceptedEvent) => boolean | void
  onPersistedMessage?: (message: ChatMessage, event?: ChatPersistedMessageEvent) => void
  /** The connection broke and is opened again, once per try. */
  onReconnect?: () => void
  /** The stream stands. */
  onConnected?: () => void
  onError?: (error: string, context?: ChatStreamFailureContext) => void
  onDone?: (outcome?: 'no_reply' | 'cancelled') => void
}

/** Public answer text only, attributed to the exact accepted turn and producer stream. */
export interface ChatReplyDeltaEvent {
  tenant_id: string
  thread_id: string
  user_message_id: string
  chat_turn_id: string
  session_id: string
  run_id: string
  stream_id: string
  /** Zero-based Unicode code-point offset. */
  offset: number
  content: string
}

export interface ChatTurnAcceptedEvent {
  chat_settings?: ChatSettingsSnapshot
  tenant_id: string
  thread_id: string
  chat_turn_id: string
  user_message_id: string
  message_request_key: string
}

export interface ChatPersistedMessageEvent {
  message_request_key?: string
  tenant_id: string
  thread_id: string
  chat_turn_id: string
  user_message_id: string
  terminal: boolean
}

export interface EvidenceResearchStartedEvent {
  run_id: string
  status: EvidenceResearchRunStatus
  mode: EvidenceResearchRunMode
  question: string
  progress_label?: string | null
}

export type EvidenceResearchRunMode = 'quick' | 'standard' | 'deep' | 'exhaustive'
export type EvidenceResearchRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_for_user'
  | 'completed'
  | 'completed_with_warnings'
  | 'failed'
  | 'cancelled'

export interface EvidenceResearchInputRequest {
  request_id: string
  question: string
  node_id: string
  lease_generation: number
  scope_revision: number
}

export interface EvidenceResearchEvent {
  id: string
  run_id: string
  event_type: string
  progress_key: string | null
  label: string
  label_key?: string | null
  label_params?: Record<string, unknown> | null
  status: string
  detail: string | null
  payload: Record<string, unknown>
  created_at: string
}

export type EvidenceResearchCoverageGoal = 'targeted' | 'sufficient' | 'exhaustive'
export type EvidenceResearchCoverageStatus =
  | 'not_started'
  | 'in_progress'
  | 'sufficient'
  | 'complete'
  | 'partial'
  | 'blocked'

export interface EvidenceResearchCoverageBucket {
  count?: number | null
  scopes?: string[]
}

export interface EvidenceResearchCoverage {
  completed?: EvidenceResearchCoverageBucket
  pending?: EvidenceResearchCoverageBucket
  blocked?: EvidenceResearchCoverageBucket
  uncovered?: EvidenceResearchCoverageBucket
  // Compatibility with transitional projections. New responses use the buckets above.
  completed_count?: number | null
  completed_scopes?: string[]
  pending_count?: number | null
  pending_scopes?: string[]
  blocked_count?: number | null
  blocked_scopes?: string[]
  uncovered_count?: number | null
  uncovered_scopes?: string[]
}

export interface EvidenceResearchInterimFinding {
  title?: string | null
  summary?: string | null
  claim?: string | null
  text?: string | null
}

export interface EvidenceResearchInterimResult {
  /** Reviewed producer snapshot, published through this same authorized run read. */
  chat_report?: EvidenceResearchChatReport | null
  summary?: string | null
  preview?: string | null
  headline?: string | null
  finding_count?: number | null
  findings_count?: number | null
  source_count?: number | null
  findings?: Array<string | EvidenceResearchInterimFinding>
  limitations?: string[]
  [key: string]: unknown
}

export interface EvidenceResearchChatReport {
  schema: 'sara.evidence-research.final-pack.v2'
  research_run_ref: string
  report_kind: 'interim' | 'closing' | 'addendum'
  report_revision: number
  report_at: string
  answer: string
  evidence_refs: string[]
  limitations: string[]
  coverage: EvidenceResearchCoverage & {
    source_review: NonNullable<EvidenceResearchRunDetail['source_review']>
  }
}

export interface EvidenceResearchRunDetail {
  content_restricted?: boolean
  source_count?: number
  /** The existing GET's persisted Research row; planner projection remains separate. */
  persisted_state?: {
    status: EvidenceResearchRunStatus
    progress_label: string | null
    updated_at: string
  } | null
  /** Canonical readable-status counters; null means unknown, never zero. */
  source_review?: {
    threads: EvidenceResearchSourceReviewBucket
    mails: EvidenceResearchSourceReviewBucket
    attachments: EvidenceResearchSourceReviewBucket
    total_scope_known: boolean | null
  } | null
  source_review_summary?: string
  /** Human-readable source coverage from 4.15; absent on legacy run responses. */
  searched_sources?: string[]
  skipped_sources?: Array<{ source: string; reason: string }>
  next_step?: string
  source_coverage_complete?: boolean
  id: string
  tenant_id: string
  /** Persisted optimistic-concurrency version exposed by the run-control GET projection. */
  control_version?: number | null
  /** Persisted applied run-control receipt when available; successful POST responses include it too. */
  control_receipt?: EvidenceResearchControlReceipt | null
  /** The exact current human-input request, or null when no input is currently requested. */
  input_request?: EvidenceResearchInputRequest | null
  user_id: string | null
  thread_id: string | null
  source_message_id: string | null
  handoff_message_id: string | null
  final_message_id: string | null
  mode: EvidenceResearchRunMode
  question: string
  status: EvidenceResearchRunStatus
  status_message: string | null
  progress_key: string | null
  progress_label: string | null
  progress_label_key?: string | null
  progress_label_params?: Record<string, unknown> | null
  sources: MessageSourceLike[]
  caps: Record<string, unknown> | null
  search_diagnostics: Record<string, unknown> | null
  report_available: boolean
  report_note_id: string | null
  report_pdf_asset_id: string | null
  workplanner_run_id?: string | null
  execution_strategy?: string | null
  coverage_goal?: EvidenceResearchCoverageGoal | null
  coverage_status?: EvidenceResearchCoverageStatus | null
  coverage?: EvidenceResearchCoverage | null
  interim_result?: EvidenceResearchInterimResult | null
  next_cursor?: Record<string, unknown> | null
  can_change_coverage_goal?: boolean
  started_at: string | null
  completed_at: string | null
  cancelled_at: string | null
  created_at: string
  updated_at: string
  events: EvidenceResearchEvent[]
}

export interface EvidenceResearchSourceReviewBucket {
  discovered: number | null
  reviewed: number | null
  pending: number | null
  unavailable: number | null
}

interface MessageSourceLike {
  title: string
  url?: string
  purpose?: 'source' | 'result'
  description?: string
  /**
   * Evidence Research resolves its cited references into identifiable sources,
   * so a dossier's citations can be checked rather than merely counted. Optional
   * because other producers of this shape supply only a title.
   */
  ref?: string
  source_kind?: 'email_message' | 'email_attachment' | 'asset_version' | 'unknown'
  occurred_at?: string | null
  sender?: string | null
  recipients?: string[]
  /** The message an attachment or document was reached through. */
  parent_ref?: string | null
}

export interface EvidenceResearchExportResult {
  report: {
    title: string
    note_id: string
    note_url: string
    pdf_asset_id: string | null
    pdf_url: string | null
    formats: Array<'markdown' | 'pdf'>
    note_reused: boolean
    pdf_reused: boolean
  }
  artifacts: Array<{
    type: 'note' | 'pdf'
    title: string
    url: string
    created: boolean
    reused: boolean
  }>
  sources: MessageSourceLike[]
}

/**
 * Stream chat completion from AI
 *
 * IMPORTANT: Implements delta-only streaming contract:
 * - `content` events = incremental deltas (appended to buffer)
 * - `done` event = terminal signal only (does NOT contain content)
 * - onDone fires exactly once per request
 */
class DeclaredChatStreamError extends Error {
  constructor(message: string, public readonly context: ChatStreamFailureContext) {
    super(message)
    this.name = 'DeclaredChatStreamError'
  }
}

class RecoverableChatStreamEndError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RecoverableChatStreamEndError'
  }
}

/** Browser fetch/stream failures are TypeError by contract. Message text is never classified. */
export function isRecoverableBrowserTransportError(error: unknown): error is TypeError {
  return error instanceof TypeError
}

/** These gateway responses can mean a chat POST committed without an acknowledgement. */
export function isChatGatewayUnavailable(status: number): boolean {
  return status === 502 || status === 503 || status === 504
}

const CHAT_STREAM_RECONNECT_ATTEMPTS = 8
const CHAT_STREAM_RECONNECT_DELAY_MS = 1500
const CHAT_STREAM_RECONNECT_MAX_DELAY_MS = 10_000
const CHAT_STREAM_IDLE_TIMEOUT_MS = 30_000

const waitForChatStreamRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = window.setTimeout(
      finish,
      Math.min(CHAT_STREAM_RECONNECT_DELAY_MS * Math.max(1, attempt), CHAT_STREAM_RECONNECT_MAX_DELAY_MS)
    )
    signal.addEventListener('abort', finish, { once: true })
  })

const readChatStreamChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  let timeoutId: number | null = null

  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(() => {
          reject(new RecoverableChatStreamEndError('Chat stream idle timeout'))
        }, CHAT_STREAM_IDLE_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timeoutId) {
      window.clearTimeout(timeoutId)
    }
  }
}

export async function streamChatCompletion({
  threadId,
  message_id,
  message_request_key,
  messages,
  context_type,
  context_id,
  context_data,
  selected_tool_hints,
  mode,
  model,
  engine_preset,
  resume_active_run,
  client_route,
  ui_intent,
  selected_entity,
  last_system_action_type,
  sessionGetter,
  abortSignal,
  onContent,
  onReplyDelta,
  onReasoning,
  onRejectedDelta,
  onSearching,
  onSearchResults,
  onSystemActions,
  onDecision,
  onSidecarStatus,
  onSidecarEvidence,
  onWorkingState,
  onArtifactPreviewReady,
  onCapabilityHandoff,
  onCapabilityExecution,
  onEvidenceResearchStarted,
  onTurnAccepted,
  onPersistedMessage,
  onReconnect,
  onConnected,
  onError,
  onDone,
}: StreamChatOptions): Promise<() => void> {
  const headers = (await getAuthHeaders({ session: sessionGetter })) as Record<string, string>
  if (client_route) {
    headers['X-Client-Route'] = client_route
  }
  if (ui_intent) {
    headers['X-Ui-Intent'] = ui_intent
  }
  if (selected_entity) {
    headers['X-Selected-Entity'] = JSON.stringify(selected_entity)
  }
  if (last_system_action_type) {
    headers['X-Last-System-Action-Type'] = last_system_action_type
  }

  const controller = new AbortController()
  const abortFromExternal = () => controller.abort()
  if (abortSignal) {
    if (abortSignal.aborted) {
      controller.abort()
    } else {
      abortSignal.addEventListener('abort', abortFromExternal, { once: true })
    }
  }

  let doneCalled = false
  let receivedDoneEvent = false
  let receivedPersistedMessage = false
  let receivedServerError = false
  let lastWorkingState: ChatWorkingStateEvent | null = null

  const callDoneOnce = (outcome?: 'no_reply' | 'cancelled') => {
    if (doneCalled) {
      chatDebug('[Stream] onDone already called, skipping duplicate call')
      return
    }
    doneCalled = true
    chatDebug('[Stream] Calling onDone (first and only time)')
    onDone?.(outcome)
  }

  // Build request body once. Retries use the same saved user message id and thread id.
  const requestBody: Record<string, any> = {
    thread_id: threadId,
    persisted_messages: 'all-v1',
    messages,
    context_type: context_type || null,
    context_id: context_id || null,
  }

  if (message_id && typeof message_id === 'string') {
    requestBody.message_id = message_id
  }

  if (message_request_key) requestBody.message_request_key = message_request_key

  // Only include context_data if it's a non-null object.
  // Fastify schema doesn't allow null for object types.
  if (context_data && typeof context_data === 'object') {
    requestBody.context_data = context_data
  }

  if (Array.isArray(selected_tool_hints) && selected_tool_hints.length > 0) {
    requestBody.selected_tool_hints = selected_tool_hints
  }

  // Always include mode - default to 'standard' if not provided.
  requestBody.mode = mode && typeof mode === 'string' ? mode : 'standard'

  // Include model only when explicitly selected.
  if (model && typeof model === 'string' && model.trim().length > 0) {
    requestBody.model = model.trim()
  }

  if (engine_preset) {
    requestBody.engine_preset = engine_preset
  }

  const canRecoverInterruptedStream = () =>
    Boolean(message_id || message_request_key || lastWorkingState?.session_id || lastWorkingState?.run_id)

  const readStreamOnce = async (attempt: number) => {
    controller.signal.throwIfAborted()
    // Debug: log model being sent to API
    chatDebug('[Stream] Model parameter:', model)
    chatDebug('[Stream] Model in requestBody:', requestBody.model)
    chatDebug('[Stream] Starting request to:', `${getApiBaseUrl()}/api/chat/stream`)
    chatDebug('[Stream] Attempt:', attempt + 1)

    const attemptHeaders =
      attempt > 0 || resume_active_run
        ? {
            ...headers,
            'X-Chat-Stream-Resume': '1',
          }
        : headers

    // Core answers at once and then streams. A request on a dead socket never answers, and the idle limit
    // below begins only with the answer, so the request has the same limit.
    const attemptAbort = new AbortController()
    controller.signal.addEventListener('abort', () => attemptAbort.abort(), { once: true })
    let unanswered = false
    const unansweredTimer = window.setTimeout(() => {
      unanswered = true
      attemptAbort.abort()
    }, CHAT_STREAM_IDLE_TIMEOUT_MS)
    const response = await fetch(`${getApiBaseUrl()}/api/chat/stream`, {
      method: 'POST',
      headers: attemptHeaders,
      body: JSON.stringify(requestBody),
      signal: attemptAbort.signal,
    }).catch((error: unknown) => {
      throw unanswered ? new RecoverableChatStreamEndError('Chat stream did not answer') : error
    }).finally(() => window.clearTimeout(unansweredTimer))

    chatDebug('[Stream] Response status:', response.status)

    if (!response.ok) {
      const error = await response.json().catch(() => null)
      const normalized = normalizeApiError(error, response.status)
      throw new DeclaredChatStreamError(
        extractApiErrorMessage(error, response.statusText || `Request failed with status ${response.status}.`),
        { source: 'http', httpStatus: response.status,
          code: normalized.code === UNKNOWN_ERROR_CODE ? `HTTP_${response.status}` : normalized.code,
          retryable: normalized.retryable }
      )
    }

    if (!response.body) {
      throw new Error('Response body is null')
    }

    onConnected?.()

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let chunkCount = 0
    let currentEventType = ''

    chatDebug('[Stream] Reader created, starting to read...')

    // Use a label so we can break out of the outer while loop from inside the for loop
    streamLoop: while (true) {
      let readResult: ReadableStreamReadResult<Uint8Array>
      try {
        readResult = await readChatStreamChunk(reader)
      } catch (error) {
        if (
          !controller.signal.aborted &&
          (error instanceof RecoverableChatStreamEndError || isRecoverableBrowserTransportError(error))
        ) {
          notifyApiTransportFailure()
        }
        try {
          await reader.cancel()
        } catch {
          // Ignore cancel errors; the reconnect/error path below is authoritative.
        }
        throw error
      }

      const { done, value } = readResult

      if (done) {
        chatDebug('[Stream] Reading completed, chunks received:', chunkCount)
        if (receivedDoneEvent || receivedPersistedMessage) {
          callDoneOnce()
          break
        }
        if (receivedServerError) {
          break
        }
        if (!controller.signal.aborted) notifyApiTransportFailure()
        if (canRecoverInterruptedStream()) {
          throw new RecoverableChatStreamEndError('Chat stream ended before completion')
        }
        throw new Error('Chat stream ended before completion')
      }

      chunkCount++
      const decoded = decoder.decode(value, { stream: true })
      chatDebug('[Stream] Chunk', chunkCount, 'length:', value.length)

      buffer += decoded

      // Process SSE events
      const lines = buffer.split('\n')
      buffer = lines.pop() || '' // Keep incomplete line in buffer

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim()

        if (!line) continue

        if (line.startsWith('event:')) {
          currentEventType = line.slice(6).trim()
          chatDebug('[Stream] Event type:', currentEventType)
          continue
        }

        if (line.startsWith('data:')) {
          const data = line.slice(5).trim()

          try {
            const parsed = JSON.parse(data)
            // Legacy content is only for consumers without a scoped reply handler.
            if (currentEventType === 'content' && !onReplyDelta && typeof parsed.content === 'string') {
              onContent(parsed.content)
            }

            if (currentEventType === 'reply_delta' || currentEventType === 'reasoning_delta') {
              if (parsed?.thread_id !== threadId || !requestBody.message_id ||
                  parsed.user_message_id !== requestBody.message_id || typeof parsed.content !== 'string' ||
                  !Number.isSafeInteger(parsed.offset) || parsed.offset < 0 ||
                  ![parsed.tenant_id, parsed.chat_turn_id, parsed.session_id, parsed.run_id, parsed.stream_id]
                    .every(value => typeof value === 'string' && value.length > 0)) {
                onRejectedDelta?.(currentEventType)
              } else {
                const { tenant_id, thread_id, user_message_id, chat_turn_id, session_id, run_id,
                  stream_id, offset, content } = parsed
                const handler = currentEventType === 'reply_delta' ? onReplyDelta : onReasoning
                handler?.({ tenant_id, thread_id, user_message_id, chat_turn_id, session_id, run_id,
                  stream_id, offset, content })
              }
            }

            // Handle search events
            if (currentEventType === 'searching' && onSearching) {
              chatDebug('[Stream] Searching event')
              onSearching(parsed.query)
            }

            if (currentEventType === 'search_results' && onSearchResults) {
              chatDebug('[Stream] Search results received:', parsed.results?.length)
              onSearchResults(parsed.results || [])
            }

            if (currentEventType === 'system_actions' && onSystemActions) {
              onSystemActions(parsed.actions || [])
            }

            if (currentEventType === 'decision' && onDecision) {
              onDecision(parsed as SidecarDecisionEvent)
            }

            if (currentEventType === 'sidecar_status' && onSidecarStatus) {
              onSidecarStatus(parsed as SidecarStatusEvent)
            }

            if (currentEventType === 'sidecar_evidence' && onSidecarEvidence) {
              onSidecarEvidence(parsed as SidecarEvidenceEvent)
            }

            if (currentEventType === 'turn_accepted' && message_request_key && parsed.thread_id === threadId &&
                parsed.message_request_key === message_request_key &&
                typeof parsed.user_message_id === 'string') {
              // Reconnects attach to the same durable turn, even if the POST response is delayed.
              if (onTurnAccepted?.(parsed as ChatTurnAcceptedEvent) !== false) {
                requestBody.message_id = parsed.user_message_id
                delete requestBody.message_request_key
              }
            }

            if (currentEventType === 'working_state' && onArtifactPreviewReady) {
              const preview = parseArtifactPreviewReady(parsed, threadId)
              if (preview) onArtifactPreviewReady(preview)
            }

            if (currentEventType === 'working_state' && onWorkingState) {
              const workingState = parsed as ChatWorkingStateEvent
              lastWorkingState = workingState
              onWorkingState(workingState)
            }

            if (currentEventType === 'capability_handoff' && onCapabilityHandoff) {
              onCapabilityHandoff(parsed as CapabilityHandoffEvent)
            }

            if (currentEventType === 'capability_execution' && onCapabilityExecution) {
              onCapabilityExecution(parsed as CapabilityExecutionEvent)
            }

            if (currentEventType === 'evidence_research_started' && onEvidenceResearchStarted) {
              onEvidenceResearchStarted(parsed as EvidenceResearchStartedEvent)
            }

            if (currentEventType === 'persisted_message' && onPersistedMessage && parsed.message) {
              // Older Core sends only final replies without a terminal flag.
              const terminal = parsed.terminal !== false
              if (terminal) receivedPersistedMessage = true
              onPersistedMessage(parsed.message as ChatMessage, { ...parsed, terminal })
            }

            if (currentEventType === 'error' && parsed.error) {
              chatDebug('[Stream] Error received')
              receivedServerError = true
              const normalized = normalizeApiError({ ...parsed, code: parsed.code ?? parsed.error_code })
              onError?.(extractApiErrorMessage(parsed, 'Chat stream error'), {
                source: 'backend', code: normalized.code === UNKNOWN_ERROR_CODE ? 'CHAT_INTERNAL_ERROR' : normalized.code,
                retryable: normalized.retryable,
              })
            }

            // done event is a terminal signal - finalize and stop reading
            if (currentEventType === 'done') {
              chatDebug('[Stream] Done event received, finalizing stream')
              receivedDoneEvent = true
              callDoneOnce(parsed?.outcome === 'no_reply' || parsed?.outcome === 'cancelled' ? parsed.outcome : undefined)
              // Cancel the reader to stop processing immediately
              try {
                await reader.cancel()
              } catch {
                // Ignore cancel errors
              }
              // Break out of the while loop using the label
              break streamLoop
            }
          } catch {
            console.error('[Stream] Failed to parse SSE data')
          }
        }
      }
    }
  }

  try {
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt > 0 && !controller.signal.aborted) onReconnect?.()
        await readStreamOnce(attempt)
        break
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          chatDebug('[Stream] Request was aborted')
          break
        }

        if (receivedPersistedMessage) {
          callDoneOnce()
          break
        }
        if (receivedDoneEvent || receivedServerError) {
          break
        }

        const gatewayInterruptedAcceptedTurn =
          error instanceof DeclaredChatStreamError &&
          isChatGatewayUnavailable(error.context.httpStatus ?? 0) &&
          Boolean(requestBody.message_id)
        if (
          (error instanceof RecoverableChatStreamEndError || gatewayInterruptedAcceptedTurn ||
            (isRecoverableBrowserTransportError(error) && canRecoverInterruptedStream())) &&
          attempt < CHAT_STREAM_RECONNECT_ATTEMPTS &&
          !controller.signal.aborted
        ) {
          console.warn('[Stream] Interrupted before completion, reconnecting to active run')
          await waitForChatStreamRetry(attempt + 1, controller.signal)
          continue
        }

        throw error
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      // Request was cancelled, this is expected
      chatDebug('[Stream] Request was aborted')
    } else {
      console.error('[Stream] Error name:', error instanceof Error ? error.name : 'unknown')
      chatDebug('[Stream] API base:', getApiBaseUrl())
      onError?.(error instanceof Error ? error.message : 'Unknown error',
        error instanceof DeclaredChatStreamError ? error.context : { source: 'transport' })
    }
  }

  abortSignal?.removeEventListener('abort', abortFromExternal)

  // Return cleanup function
  return () => {
    controller.abort()
  }
}

/**
 * Test AI connection
 */
export async function testAIConnection(): Promise<{
  status: string
  model?: string
  error?: string
}> {
  try {
    const headers = await getAuthHeaders()
    const response = await fetch(`${getApiBaseUrl()}/api/chat/ai/test`, {
      headers,
    })

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`)
    }

    return await response.json()
  } catch (error) {
    console.error('AI connection test failed:', error)
    return {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unknown error',
    }
  }
}
