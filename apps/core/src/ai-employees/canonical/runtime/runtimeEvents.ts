/**
 * Runtime event envelope — closed type union and payload contracts (P08, spec C4).
 *
 * This module is the single definition of what the canonical runtime may say about itself. The
 * union is **closed**: a new event type exists only once it is added here, so the set of things a
 * frontend must be able to render is reviewable as one diff rather than discovered from production
 * traffic.
 *
 * ## Why the payload types are this strict
 *
 * The design session froze six guarantees that the frontend depends on. They are encoded in the
 * types below so that violating one is a compile error rather than a convention someone remembers:
 *
 * 1. Every failure-shaped event (`*.failed`, plus `wait.expired`) carries {@link FailureFacts} —
 *    a backend-owned `retryable` flag and a canonical `error_code`. The client never guesses
 *    retryability, and renders the code through `errors.<code>`.
 * 2. Anything a badge or status chip renders carries {@link StatusFacts.status_key} drawn from the
 *    frozen `StatusKey` vocabulary in `@sara/contracts`. A freeform `state` string may ride along,
 *    but only as data — see {@link StatusFacts.state}.
 * 3. Human-readable text is never inline prose. It is a {@link MessageDescriptor} (`message_key` +
 *    `params`) or a {@link ContentRef} pointing at a stored row. Verbatim user/model content is
 *    admitted only through the explicitly named {@link VerbatimContent}, so "is this a translatable
 *    key or is this content?" is answerable from the type alone.
 * 4. `tool.*` payloads carry a stable machine `tool_key`, and their display name travels as a
 *    {@link DisplayDescriptorLike} (key + params). There is no English label field to leak.
 * 5. Progress is raw numbers plus a label key ({@link ProgressFacts}) — never a preformatted
 *    string like `"3 of 7 done"`, which cannot be translated or re-rendered.
 * 6. Delivery is at-least-once. `event_id` is the dedup key and `sequence` is strictly monotonic
 *    per session and never reused, so a reconnecting client can resume from a watermark. See
 *    `emitRuntimeEvent.ts` for how the sequence is allocated.
 *
 * ## What payloads may never contain
 *
 * Payloads carry **refs and ids only**. Never prompts, never secrets or tokens, never a full tool
 * result. Large or sensitive material stays in its own table and travels as a {@link ContentRef}.
 * The `payload hygiene` suite in `runtimeEvents.test.ts` enforces this against the source text of
 * this file, so a field named `prompt`, `secret`, `token` or `full_result` fails it. (This used to
 * cite a `runtimeEvents.payload-hygiene.test.ts`, which does not exist.)
 */

import type { ApiErrorParam, ErrorCode, StatusKey } from '@sara/contracts'

/* -------------------------------------------------------------------------------------------- */
/* The closed union                                                                               */
/* -------------------------------------------------------------------------------------------- */

/**
 * Every runtime event type, including the reserved ones.
 *
 * Extending this list is deliberately a code change in this module: the union is closed, and a PR
 * touching this array is the review point for "the runtime can now say something new".
 */
export const RUNTIME_EVENT_TYPES = [
  'session.started',
  'session.waiting',
  'session.resumed',
  'session.completed',

  'run.started',
  'run.completed',
  'run.yielded',
  'run.cancelled',
  'run.failed',

  'step.started',
  'step.completed',
  'step.failed',

  'tool.requested',
  'tool.progress',
  'tool.completed',
  'tool.failed',

  'wait.opened',
  'wait.resolved',
  'wait.expired',

  'command.received',
  'command.applied',

  // Reserved/packet-owned vocabulary. P11 activates only the terminal-result availability and
  // delivery-blocked producers; P10 still owns `started`, and P12 still owns `cancelled`.
  'subprocess.started',
  'subprocess.completed',
  'subprocess.failed',
  'subprocess.cancelled',
  'subprocess.delivery_blocked',

  'team.message.sent',
  'team.message.delivered',
  'team.message.delivery_blocked',
  'team.message.replied',
  'team.message.closed',
  'team.work.delegated',
  'team.work.started',
  'team.work.completed',
  'team.work.failed',
  'team.work.released',
  'team.work.available',
  'team.work.claimed',
  'team.work.claim_failed',
  // Work Gates activates Task completion and these typed Review action wake contracts.
  'team.review.requested',
  'team.review.accepted',
  'team.review.rejected',
  'team.review.revision_requested',
  'team.completion.blocked',
  'team.idle.blocked',
  'compaction.started',
  'compaction.completed',
  'harness.intervention',
] as const

export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number]

/**
 * Types that are part of the frozen vocabulary but have no emitter yet.
 *
 * P10 `subprocess.started` and P12 `subprocess.cancelled` remain reserved. P11 has activated only
 * the verified terminal-result availability/failure/blocking producers. `team.*` belongs to WS6,
 * and `compaction.*` to the context-budget work. Reserved is not the same as emittable:
 * {@link isEmittableRuntimeEventType} is false for these, and the emitter refuses them at runtime
 * with a typed error. WorkGate completion and Review action wake contracts are active; the other
 * `team.*` contracts remain reserved until their own producers are integrated.
 */
export const RESERVED_EVENT_TYPES: ReadonlySet<RuntimeEventType> = new Set<RuntimeEventType>([
  'subprocess.started',
  'subprocess.cancelled',
  'team.message.sent',
  'team.message.delivered',
  'team.message.delivery_blocked',
  'team.message.replied',
  'team.message.closed',
  'team.work.delegated',
  'team.work.started',
  'team.work.failed',
  'team.work.released',
  'team.work.available',
  'team.work.claimed',
  'team.work.claim_failed',
  'team.completion.blocked',
  'team.idle.blocked',
  'compaction.started',
  'compaction.completed',
])

export type ReservedRuntimeEventType =
  | 'subprocess.started'
  | 'subprocess.cancelled'
  | 'team.message.sent'
  | 'team.message.delivered'
  | 'team.message.delivery_blocked'
  | 'team.message.replied'
  | 'team.message.closed'
  | 'team.work.delegated'
  | 'team.work.started'
  | 'team.work.failed'
  | 'team.work.released'
  | 'team.work.available'
  | 'team.work.claimed'
  | 'team.work.claim_failed'
  | 'team.completion.blocked'
  | 'team.idle.blocked'
  | 'compaction.started'
  | 'compaction.completed'

/** The types an emitter is allowed to produce today. Reserved types are excluded at the type level. */
export type EmittableRuntimeEventType = Exclude<RuntimeEventType, ReservedRuntimeEventType>

export function isRuntimeEventType(value: unknown): value is RuntimeEventType {
  return typeof value === 'string' && (RUNTIME_EVENT_TYPES as readonly string[]).includes(value)
}

export function isReservedRuntimeEventType(value: unknown): value is ReservedRuntimeEventType {
  return isRuntimeEventType(value) && RESERVED_EVENT_TYPES.has(value)
}

export function isEmittableRuntimeEventType(value: unknown): value is EmittableRuntimeEventType {
  return isRuntimeEventType(value) && !RESERVED_EVENT_TYPES.has(value)
}

/* -------------------------------------------------------------------------------------------- */
/* Shared payload building blocks — the six guarantees, as reusable shapes                        */
/* -------------------------------------------------------------------------------------------- */

/** Parameter values that survive JSON and translation interpolation unchanged. */
export type RuntimeEventParams = Record<string, ApiErrorParam>

/**
 * Guarantee 3 — translatable text.
 *
 * The backend names a catalogue entry and supplies its parameters; the client owns the wording. No
 * event payload may carry an assembled sentence instead of this.
 */
export interface MessageDescriptor {
  message_key: string
  params: RuntimeEventParams
}

/** What a {@link ContentRef} may point at. Ids only — the row stays where it lives. */
export type ContentRefKind =
  | 'chat_message'
  | 'chat_thread'
  | 'task'
  | 'chore'
  | 'subtask'
  | 'comment'
  | 'asset'
  | 'document'
  | 'artifact'
  | 'session_ask'
  | 'session_wait'
  | 'subprocess'
  | 'subprocess_result'
  | 'coordination_message'
  | 'work_delegation'
  | 'task_result'
  | 'team_review'

/**
 * Guarantee 3 — a pointer to stored content, in place of the content itself.
 *
 * This is how an event says "the run produced this" without copying the body into the event log.
 */
export interface ContentRef {
  ref_kind: ContentRefKind
  ref_id: string
}

/**
 * Guarantee 3 — the *only* sanctioned way to put a literal string a human wrote or a model wrote
 * into a payload.
 *
 * The name is deliberately unmistakable: seeing `VerbatimContent` in a payload type is the signal
 * that this string is content and must never be treated as a translation key, and that whoever put
 * it here accepted the size and privacy cost. Prefer a {@link ContentRef} wherever the content is
 * already persisted.
 */
export interface VerbatimContent {
  content_kind: 'user_text' | 'model_text' | 'label'
  content_value: string
}

/**
 * Guarantee 1 — failure facts.
 *
 * `retryable` is backend-owned; the client never infers it. `error_code` is a canonical
 * `DOMAIN_REASON` code translated via `errors.<code>` (see `errorMessageKey` in `@sara/contracts`),
 * so no English failure text is needed or permitted here.
 */
export interface FailureFacts {
  retryable: boolean
  error_code: ErrorCode
  /** Interpolation values for `errors.<error_code>`. */
  error_params?: RuntimeEventParams
}

/**
 * Guarantee 2 — badge/status facts.
 *
 * `status_key` is the closed vocabulary the design system already renders (tone and translation key
 * are derived from it via `STATUS_TONE` / `STATUS_TRANSLATION_KEY`).
 */
export interface StatusFacts {
  status_key: StatusKey
  /**
   * Free-form engine state, e.g. `awaiting_tool_result`.
   *
   * Data only: diagnostics, filtering and analytics may read it. It must never reach a badge, a
   * chip, or any rendered string — `status_key` is what the UI renders.
   */
  state?: string
}

/**
 * Guarantee 4 — display naming without English.
 *
 * A key plus its parameters. Tool display keys follow the `tools.<tool_key>.label` convention; the
 * key space is open (tools are registered dynamically) but the *pattern* is fixed, so there is
 * never a label field carrying an English word.
 */
export interface DisplayDescriptorLike {
  display_key: string
  display_params: RuntimeEventParams
}

/**
 * Guarantee 5 — progress as numbers.
 *
 * `completed` and `total` are raw counts; `percent` is optional and derived. `label_key` names what
 * is being counted. A preformatted progress string is never acceptable — it cannot be translated,
 * re-rounded, or rendered as a bar.
 */
export interface ProgressFacts {
  completed: number
  total: number
  percent?: number
  label_key: string
}

/* -------------------------------------------------------------------------------------------- */
/* Per-type payloads                                                                              */
/* -------------------------------------------------------------------------------------------- */

export interface SessionStartedPayload extends StatusFacts {
  session_type: string
  agent_id: string
  /** The entity this session works on, as a ref. */
  source: ContentRef
}

export interface SessionWaitingPayload extends StatusFacts {
  /** Why the session is parked, as a catalogue key rather than a sentence. */
  reason: MessageDescriptor
  /** The open ask this session is waiting on, when there is one. */
  wait_ref?: ContentRef
}

export interface SessionResumedPayload extends StatusFacts {
  /** What unblocked the session. */
  trigger: MessageDescriptor
}

export interface SessionCompletedPayload extends StatusFacts {
  /** Everything the session produced, as ids. */
  produced: ContentRef[]
}

export interface RunStartedPayload extends StatusFacts {
  run_index: number
  model_id?: string
}

export interface RunCompletedPayload extends StatusFacts {
  /**
   * Artifacts and messages this run produced — **ids only** (design session, accepted addition).
   * The client fetches bodies through the normal read paths.
   */
  produced: ContentRef[]
  summary?: MessageDescriptor
}

/**
 * A run that handed its turn to the background and stopped — it did **not** finish the work.
 *
 * This is a separate top-level type rather than a `run.completed` carrying a nested marker, and
 * that is the entire point of it. Both outcomes used to arrive as `run.completed`, distinguished
 * only by `payload_json.state`, so every query that grouped by event type — and every reader who
 * did not know to open the payload — counted a background handoff as a finished answer. Several
 * wrong diagnoses came from exactly that. `state` is still `'yielded'` for continuity with the
 * historical rows, but nothing needs to read it any more to get the outcome right.
 *
 * Terminal for *this run* only: the background work continues and reports through its own events.
 * A client tracking run lifecycle must treat this as run-terminal alongside `run.completed`,
 * `run.failed` and `run.cancelled`.
 */
export interface RunYieldedPayload extends StatusFacts {
  /** Ids produced before the turn was handed over. Same shape as {@link RunCompletedPayload}. */
  produced: ContentRef[]
  summary?: MessageDescriptor
}

export interface RunCancelledPayload extends StatusFacts {
  /** Who or what cancelled the run. */
  cancelled_by: 'user' | 'system' | 'policy'
  reason: MessageDescriptor
}

export interface RunFailedPayload extends StatusFacts, FailureFacts {
  /** Steps that had already completed when the run failed, as ids. */
  produced?: ContentRef[]
}

export interface StepStartedPayload extends StatusFacts {
  step_index: number
  /** What this step is doing, as a display key. */
  display: DisplayDescriptorLike
}

export interface StepCompletedPayload extends StatusFacts {
  step_index: number
  produced?: ContentRef[]
}

export interface StepFailedPayload extends StatusFacts, FailureFacts {
  step_index: number
}

export interface ToolRequestedPayload extends StatusFacts {
  /** Stable machine identifier for the tool. Guarantee 4. */
  tool_key: string
  tool_call_id: string
  display: DisplayDescriptorLike
  /**
   * Argument *names* only, for transparency about what the tool was given access to. Never the
   * argument values — those can contain anything the model wrote.
   */
  argument_keys?: string[]
}

export interface ToolProgressPayload extends StatusFacts {
  tool_key: string
  tool_call_id: string
  progress: ProgressFacts
}

export interface ToolCompletedPayload extends StatusFacts {
  tool_key: string
  tool_call_id: string
  duration_ms?: number
  /** Where the result was stored. The result body never travels in the event. */
  produced?: ContentRef[]
}

export interface ToolFailedPayload extends StatusFacts, FailureFacts {
  tool_key: string
  tool_call_id: string
}

export interface WaitOpenedPayload extends StatusFacts {
  wait_kind: 'human_input' | 'approval' | 'external_event' | 'schedule'
  /** The persisted ask/wait row. */
  wait_ref: ContentRef
  question: MessageDescriptor
  /** ISO 8601. When the wait will expire, if it can. */
  expires_at?: string
}

export interface WaitResolvedPayload extends StatusFacts {
  wait_ref: ContentRef
  resolved_by: 'user' | 'system' | 'external'
  /** The answer, as a ref to where it was stored. */
  answer_ref?: ContentRef
}

/** `wait.expired` is failure-shaped: guarantee 1 applies to it as well as to `*.failed`. */
export interface WaitExpiredPayload extends StatusFacts, FailureFacts {
  wait_ref: ContentRef
  /** ISO 8601. */
  expired_at: string
}

export interface CommandReceivedPayload extends StatusFacts {
  command_key: string
  display: DisplayDescriptorLike
  /** Who issued it. */
  issued_by: 'user' | 'system'
}

export interface CommandAppliedPayload extends StatusFacts {
  command_key: string
  /** What the command changed, as ids. */
  produced?: ContentRef[]
}

/* Coordination payloads. Packet-owned producers activate only their verified subset. */

export interface ReservedCoordinationPayload extends StatusFacts {
  subject_ref: ContentRef
}

export interface ReservedCoordinationCompletedPayload extends ReservedCoordinationPayload {
  produced?: ContentRef[]
}

export interface ReservedCoordinationFailedPayload
  extends ReservedCoordinationPayload, FailureFacts {}

export type TeamReviewRecipientRole = 'reviewer' | 'responsible' | 'response_owner'

export interface TeamReviewResultContentHash {
  result_ref: ContentRef & { ref_kind: 'task_result' }
  content_hash: string
}

interface TeamReviewActionPayloadBase extends StatusFacts {
  schema: 'sara.team-review-action.v1'
  action_log_id: string
  request_action_log_id: string
  work_ref: ContentRef & { ref_kind: 'task' }
  review_ref: ContentRef & { ref_kind: 'team_review' }
  review_version: number
  review_snapshot_hash: string
  result_content_hashes: readonly TeamReviewResultContentHash[]
  recipient_roles: readonly TeamReviewRecipientRole[]
}

export interface TeamReviewRequestedPayload extends TeamReviewActionPayloadBase {
  status_key: 'review'
  review_state: 'requested'
  recipient_roles: readonly ['reviewer']
}

export interface TeamReviewAcceptedPayload extends TeamReviewActionPayloadBase {
  status_key: 'review'
  review_state: 'accepted'
  recipient_roles: readonly ('responsible' | 'response_owner')[]
}

export interface TeamReviewRejectedPayload extends TeamReviewActionPayloadBase {
  status_key: 'in_progress'
  review_state: 'rejected'
  recipient_roles: readonly ['responsible']
}

export interface TeamReviewRevisionRequestedPayload extends TeamReviewActionPayloadBase {
  status_key: 'in_progress'
  review_state: 'revision_requested'
  recipient_roles: readonly ['responsible']
}

export interface TeamWorkCompletedReviewBinding {
  review_ref: ContentRef & { ref_kind: 'team_review' }
  review_version: number
  review_state: 'accepted'
  review_snapshot_hash: string
}

/**
 * A WorkGate completion wake to the persisted delegation response owner. This does not replace
 * the separate `employee_delegation.task_result_available` result-delivery cause.
 */
export interface TeamWorkCompletedPayload extends StatusFacts {
  schema: 'sara.team-work-completed.v1'
  status_key: 'done'
  action_log_id: string
  recipient_role: 'response_owner'
  delegation_ref: ContentRef & { ref_kind: 'work_delegation' }
  work_ref: ContentRef & { ref_kind: 'task' }
  parent_work_ref: ContentRef & { ref_kind: 'task' }
  result_ref: ContentRef & { ref_kind: 'task_result' }
  result_content_hash: string
  review_binding: TeamWorkCompletedReviewBinding | null
}

/**
 * P11 terminal result availability. `subprocess.completed` means the child execution is terminal
 * and its durable result is available to the owning employee. A `needs_input` status key is not
 * successful work completion and must never satisfy the P18 completion gate by itself.
 */
export interface SubprocessResultAvailablePayload extends ReservedCoordinationPayload {
  result_ref: ContentRef
}

export interface SubprocessResultFailedPayload
  extends SubprocessResultAvailablePayload, FailureFacts {}

export interface SubprocessDeliveryBlockedPayload
  extends SubprocessResultAvailablePayload, FailureFacts {}

export interface CompactionStartedPayload extends StatusFacts {
  generation: number
}

export interface CompactionCompletedPayload extends StatusFacts {
  generation: number
  /** Raw numbers, not a rendered "saved 40%" string. */
  tokens_before: number
  tokens_after: number
}

/** Metadata only: source contents and free-form failure messages never enter this log. */
export type HarnessInterventionPayload = {
  kind: 'compaction'
  reason: 'transcript_budget' | 'provider_context_capacity' | 'read_notes_projection' | 'read_reference_projection'
  thread_id: string | null
  turn_id: string | null
  checkpoint_id: string
  size_before: number
  size_after: number
  size_unit: 'estimated_tokens'
} | {
  kind: 'working_state_identity_conflict'
  reason: 'working_bookkeeping_identity_conflict'
  thread_id: string | null
  turn_id: string | null
  existing_event_id: string
  incoming_event_id: string
  key_fingerprint: string
} | {
  kind: 'envelope_neutralized'
  reason: 'reserved_server_envelope'
  thread_id: string | null
  turn_id: string | null
  source_fingerprint: string
  provenance: import('../sources/chat/compaction').ChatCompactionMessageProvenance | 'unknown'
  ordinal: number
  prefix: 'server_turn_context' | 'server_current_turn_context' | 'agent_message'
  count: 1
} | {
  kind: 'format_restriction'
  reason: 'knowledge_continuation_private_decision'
  thread_id: string | null
  turn_id: string | null
  occurrence_id: string
} | {
  kind: 'refusal'
  reason: 'duplicate_visible_reply' | 'source_claim_policy' | 'harness_hook' | 'invalid_provider_arguments' | 'read_continuation_advisory'
  thread_id: string | null
  turn_id: string | null
  occurrence_id: string
} | {
  kind: 'truncation'
  reason: 'tool_result_budget'
  thread_id: string | null
  turn_id: string | null
  occurrence_id: string
  size_before: number
  size_after: number
  size_unit: 'bytes'
} | {
  kind: 'memory_pass_skipped'
  reason: 'thread_not_owned'
  thread_id: string
  turn_id: string
  prepared_job_id: string
  occurrence_id: string
} | {
  kind: 'memory_pass_failed'
  reason: 'execution_failed'
  cause_code?: string | null
  thread_id: string
  turn_id: string
  prepared_job_id: string
  occurrence_id: string
}

/**
 * The type-to-payload map. Adding a member to {@link RUNTIME_EVENT_TYPES} without adding its
 * payload here is a compile error, which is what keeps the union and the payload contracts in step.
 */
export interface RuntimeEventPayloadMap {
  'session.started': SessionStartedPayload
  'session.waiting': SessionWaitingPayload
  'session.resumed': SessionResumedPayload
  'session.completed': SessionCompletedPayload

  'run.started': RunStartedPayload
  'run.completed': RunCompletedPayload
  'run.yielded': RunYieldedPayload
  'run.cancelled': RunCancelledPayload
  'run.failed': RunFailedPayload

  'step.started': StepStartedPayload
  'step.completed': StepCompletedPayload
  'step.failed': StepFailedPayload

  'tool.requested': ToolRequestedPayload
  'tool.progress': ToolProgressPayload
  'tool.completed': ToolCompletedPayload
  'tool.failed': ToolFailedPayload

  'wait.opened': WaitOpenedPayload
  'wait.resolved': WaitResolvedPayload
  'wait.expired': WaitExpiredPayload

  'command.received': CommandReceivedPayload
  'command.applied': CommandAppliedPayload

  'subprocess.started': ReservedCoordinationPayload
  'subprocess.completed': SubprocessResultAvailablePayload
  'subprocess.failed': SubprocessResultFailedPayload
  'subprocess.cancelled': ReservedCoordinationPayload
  'subprocess.delivery_blocked': SubprocessDeliveryBlockedPayload

  'team.message.sent': ReservedCoordinationPayload
  'team.message.delivered': ReservedCoordinationPayload
  'team.message.delivery_blocked': ReservedCoordinationFailedPayload
  'team.message.replied': ReservedCoordinationPayload
  'team.message.closed': ReservedCoordinationPayload
  'team.work.delegated': ReservedCoordinationPayload
  'team.work.started': ReservedCoordinationPayload
  'team.work.completed': TeamWorkCompletedPayload
  'team.work.failed': ReservedCoordinationFailedPayload
  'team.work.released': ReservedCoordinationPayload
  'team.work.available': ReservedCoordinationPayload
  'team.work.claimed': ReservedCoordinationPayload
  'team.work.claim_failed': ReservedCoordinationFailedPayload
  'team.review.requested': TeamReviewRequestedPayload
  'team.review.accepted': TeamReviewAcceptedPayload
  'team.review.rejected': TeamReviewRejectedPayload
  'team.review.revision_requested': TeamReviewRevisionRequestedPayload
  'team.completion.blocked': ReservedCoordinationFailedPayload
  'team.idle.blocked': ReservedCoordinationFailedPayload
  'compaction.started': CompactionStartedPayload
  'compaction.completed': CompactionCompletedPayload
  'harness.intervention': HarnessInterventionPayload
}

/**
 * Compile-time proof that the payload map covers exactly the union — no missing member, no extra.
 * If these lines stop compiling, the union and the map have drifted.
 */
type PayloadMapCoversUnion = Exclude<RuntimeEventType, keyof RuntimeEventPayloadMap>
type UnionCoversPayloadMap = Exclude<keyof RuntimeEventPayloadMap, RuntimeEventType>
const _payloadMapIsExhaustive: PayloadMapCoversUnion[] = []
const _unionIsExhaustive: UnionCoversPayloadMap[] = []
void _payloadMapIsExhaustive
void _unionIsExhaustive

/* -------------------------------------------------------------------------------------------- */
/* The envelope                                                                                   */
/* -------------------------------------------------------------------------------------------- */

/**
 * One runtime event, as persisted and as replayed.
 *
 * @typeParam T narrows `payload_json` to the payload for that specific type.
 */
export interface RuntimeEventEnvelope<T extends RuntimeEventType = RuntimeEventType> {
  /** Dedup key for at-least-once delivery (guarantee 6). Stable across redelivery. */
  event_id: string
  tenant_id: string
  session_id: string
  run_id?: string | null
  step_id?: string | null
  /**
   * Strictly monotonic per session, never reused. Assigned by the emitter, not the caller.
   *
   * A canonical decimal string ({@link RUNTIME_EVENT_SEQUENCE_PATTERN}), never a JS `number`. The
   * column is Postgres `bigint`, and a `number` silently rounds every value above 2^53 — two
   * distinct ordinals would compare equal and a resume watermark would skip or repeat events.
   * Compare through {@link parseRuntimeEventSequence}, which yields a `bigint`.
   *
   * `null` means no ordinal was allocated: the emitter's legacy branch, taken while the envelope
   * columns are unapplied or activation is off, writes none rather than fabricate one a consumer
   * could mistake for a real position in the stream.
   */
  sequence: string | null
  /**
   * Core-owned liveness hint. `null` means Core has no scheduled wake or progress heartbeat for
   * this session; clients must not invent one. Callers cannot supply this field: the emitter
   * derives it from the locked session row, open waits, and Core's heartbeat configuration.
   */
  expected_next_within_ms: number | null
  type: T
  /** ISO 8601. */
  occurred_at: string
  payload_json: RuntimeEventPayloadMap[T]
}

/**
 * The only accepted spelling of a sequence: a non-negative decimal integer without sign, exponent
 * or leading zeros. One spelling per value is what makes string equality mean ordinal equality,
 * and it keeps `"1e3"`, `" 7"` or `"007"` — all of which `Number(...)` accepts — from ever
 * becoming a watermark.
 */
export const RUNTIME_EVENT_SEQUENCE_PATTERN = /^(0|[1-9][0-9]*)$/

/** Largest value `agent_session_event.sequence` (Postgres `bigint`) can hold. */
export const RUNTIME_EVENT_SEQUENCE_MAX = 9_223_372_036_854_775_807n

/**
 * Parses a sequence losslessly. Returns `null` for anything that is not a canonical decimal in
 * `[0, 2^63 - 1]`, so the caller decides explicitly what a malformed value means instead of
 * receiving `NaN` or a rounded neighbour.
 */
export function parseRuntimeEventSequence(value: unknown): bigint | null {
  if (typeof value !== 'string' || !RUNTIME_EVENT_SEQUENCE_PATTERN.test(value)) return null
  const parsed = BigInt(value)
  return parsed <= RUNTIME_EVENT_SEQUENCE_MAX ? parsed : null
}

/**
 * A sequence read from Postgres, as its canonical decimal string.
 *
 * node-pg has no `int8` parser registered in this process, so the value arrives as a string. It is
 * validated rather than trusted: a value that does not denote an exact ordinal throws, because a
 * sequence that cannot be read exactly must never reach a client as a watermark.
 */
export function canonicalRuntimeEventSequence(value: string): string {
  const parsed = parseRuntimeEventSequence(value)
  if (parsed === null) {
    throw new Error(`Runtime event sequence ${JSON.stringify(value)} is not an exact ordinal.`)
  }
  return parsed.toString()
}

/**
 * The discriminated union over all event types. Switching on `type` narrows `payload_json`, so a
 * consumer that handles every case needs no casts and gets exhaustiveness checking for free.
 */
export type AnyRuntimeEvent = {
  [T in RuntimeEventType]: RuntimeEventEnvelope<T>
}[RuntimeEventType]

/**
 * What a caller hands to the emitter.
 *
 * `sequence` is absent by construction: it is allocated inside the emitter's transaction, and a
 * caller-supplied value could not be made monotonic. `event_id` and `occurred_at` are optional —
 * the emitter fills them in — but may be supplied so a retry re-uses the same dedup key.
 */
export type RuntimeEventDraft<T extends EmittableRuntimeEventType = EmittableRuntimeEventType> =
  Omit<
    RuntimeEventEnvelope<T>,
    'sequence' | 'event_id' | 'occurred_at' | 'expected_next_within_ms'
  > & {
    event_id?: string
    occurred_at?: string
  }

/**
 * The discriminated union of drafts. Reserved types are not members, so
 * `emitRuntimeEvent({ type: 'subprocess.started', ... })` fails to compile — the runtime refusal in
 * the emitter is the second line of defence, for callers that reach it through `any`.
 */
export type AnyRuntimeEventDraft = {
  [T in EmittableRuntimeEventType]: RuntimeEventDraft<T>
}[EmittableRuntimeEventType]

/* -------------------------------------------------------------------------------------------- */
/* Typed refusals                                                                                 */
/* -------------------------------------------------------------------------------------------- */

export const RUNTIME_EVENT_TYPE_RESERVED = 'RUNTIME_EVENT_TYPE_RESERVED' satisfies ErrorCode
export const RUNTIME_EVENT_TYPE_UNKNOWN = 'RUNTIME_EVENT_TYPE_UNKNOWN' satisfies ErrorCode

/**
 * Thrown when something asks the emitter for a type that is declared but has no emitter yet.
 *
 * Reserved is not emittable. This is a programming error, so it is not retryable.
 */
export class ReservedRuntimeEventTypeError extends Error {
  readonly code: ErrorCode = RUNTIME_EVENT_TYPE_RESERVED
  readonly retryable = false

  constructor(readonly eventType: string) {
    super(
      `Runtime event type "${eventType}" is reserved and has no emitter yet. ` +
        `Reserved types are declared in RESERVED_EVENT_TYPES for vocabulary stability only.`
    )
    this.name = 'ReservedRuntimeEventTypeError'
  }
}

/** Thrown when a type is not in the closed union at all. */
export class UnknownRuntimeEventTypeError extends Error {
  readonly code: ErrorCode = RUNTIME_EVENT_TYPE_UNKNOWN
  readonly retryable = false

  constructor(readonly eventType: string) {
    super(
      `Runtime event type "${eventType}" is not in the closed union. ` +
        `Add it to RUNTIME_EVENT_TYPES and RuntimeEventPayloadMap in runtimeEvents.ts first.`
    )
    this.name = 'UnknownRuntimeEventTypeError'
  }
}

/**
 * Gate every emit path goes through. Throws {@link UnknownRuntimeEventTypeError} for types outside
 * the union and {@link ReservedRuntimeEventTypeError} for declared-but-not-emittable types.
 */
export function assertEmittableRuntimeEventType(
  value: unknown
): asserts value is EmittableRuntimeEventType {
  if (!isRuntimeEventType(value)) {
    throw new UnknownRuntimeEventTypeError(String(value))
  }
  if (RESERVED_EVENT_TYPES.has(value)) {
    throw new ReservedRuntimeEventTypeError(value)
  }
}
