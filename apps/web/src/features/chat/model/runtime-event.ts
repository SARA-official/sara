/**
 * Structured runtime events (6C.2).
 *
 * Progress, liveness and retryability are read from `status_key`, `phase` and `state`. The UI never
 * guesses whether a run is alive by inspecting text, and never decides retryability itself: the
 * backend's `retryable` flag is the only source.
 *
 * The derivation below mirrors `buildChatRuntimeEvent` in
 * `apps/core/src/routes/chat/threadSchemas.ts`, whose executable specification is
 * `apps/core/src/routes/chat/threads.test.ts`. Every SSE payload already carries these fields
 * (`writeChatSseEvent` merges them in); the derivation exists so a payload from an older server, or
 * a payload that lost a field, still produces a complete machine state instead of a blank one.
 */

import {
  errorMessageKey,
  isStatusKey,
  RUNTIME_EVENT_PHASES,
  STATUS_TONE,
  STATUS_TRANSLATION_KEY,
  type ApiErrorParam,
  type ChatRuntimeLiveness,
  type ErrorCode,
  type RuntimeEventPhase,
  type StatusTone,
} from '@sara/contracts'

import { sanitizeRuntimeText } from './runtime-text'

const RUNTIME_LIVENESS_VALUES: readonly ChatRuntimeLiveness[] = [
  'healthy',
  'quiet',
  'stale',
  'terminal',
]

/** The code applied when a stream ends without a terminal event and the server named no code. */
export const CHAT_STREAM_INTERRUPTED_CODE: ErrorCode = 'CHAT_STREAM_INTERRUPTED'

/**
 * How long the frontend waits after the newest event before it calls a run stalled.
 *
 * The frontend owns only this timer; the backend decides whether polling is recommended (§17.4).
 * The value sits above the transport's own 30s idle timeout so the transport's header-based
 * reconnect gets its chance before the surface reports a stall.
 */
export const RUNTIME_STALLED_AFTER_MS = 45_000

export interface ChatRuntimeEventView {
  /** Ordering key. Taken from the event's own sequence, never from arrival time. */
  sequence: number
  statusKey: string
  /** Catalogue key for the status word, when the status is in the frozen vocabulary. */
  statusTranslationKey: string | null
  statusTone: StatusTone | null
  phase: RuntimeEventPhase
  state: string
  liveness: ChatRuntimeLiveness
  /**
   * Backend-owned presentation boundary. Missing and unknown values fail closed to `debug`.
   * Display text, identifiers, locale and labels never influence this value.
   */
  presentationScope: 'primary' | 'debug'
  /** Backend-owned. The client never sets or infers this. */
  retryable: boolean
  errorCode: ErrorCode | null
  /** Catalogue key for the error, `errors.<code>`. Null unless the phase is errored. */
  errorMessageKey: string | null
  params: Record<string, ApiErrorParam>
  /** ISO 8601. Format only through `@/i18n/formats`. */
  occurredAt: string
  /**
   * What the runtime said about *this* occurrence, in its own words — `detail` on the wire.
   *
   * It is backend English, never translated, and never enters the primary colleague timeline. The
   * temporary collapsed debug disclosure may render it with `lang="en"` after
   * `sanitizeRuntimeText` removes credentials, stack frames and SQL. Presentation remains governed
   * exclusively by `presentationScope`; neither the text nor its redaction decides where it belongs.
   *
   * Never a state signal. Liveness, phase and retryability are read from contract fields only.
   */
  detail: string | null

  /* ---- What the step *is*, as opposed to how it is going. ------------------------------------ */

  /**
   * The runtime's own name for the step — `tool_name` on the wire.
   *
   * It is an identifier, not prose: `search_emails`, `workplanner_runtime`, `chat_message_create`.
   * The frozen chat event union carries no translated display key for a step (measured against
   * `buildChatRuntimeEvent` and every `sendSSEEvent(reply, 'working_state', …)` call site), so this
   * identifier is the only thing that says *what* is running. It is kept rather than dropped
   * because a timeline row that says only "Läuft" tells a reader nothing at all, and an untranslated
   * identifier is strictly more information than none.
   *
   * The payload also carries a `label`, and it is deliberately **not** kept. Measured on
   * 2026-08-20: for all 40 tools that have both, `describeChatToolActivity`'s label is
   * character-for-character the English catalogue string this key already resolves to, so keeping
   * it would print the same sentence twice; for the 18 tools that have a display key but no case in
   * `genericLabel`, it degrades to `Executing <tool_name>`, which is strictly less than the
   * translated name. What it adds for a connector read is the resource it read, and that is already
   * in `detail`.
   */
  toolName: string | null
  /** Optional model-authored read activity, never a diagnostic or a tool identity. */
  statusMessage?: string | null
  /** Server-bound connector source; never inferred from labels or model-authored prose. */
  source?: ChatToolSourceProvenance | null
  /**
   * The runtime's progress identifier — `progress_key` on the wire.
   *
   * When it names a key in the frozen `DISPLAY_KEYS` catalogue it is translated; otherwise it is a
   * raw identifier like `canonical:running` and is treated the same way `toolName` is.
   */
  progressKey: string | null
  /**
   * False only when the payload carried **no runtime state whatsoever** — no tool, no progress key,
   * no phase, no status and no step index.
   *
   * Optional, and absent means "yes, this is a step", so a hand-built view model is a step by
   * default and only the derivation can mark one as bookkeeping.
   */
  namesStep?: boolean
}

export interface ChatToolSourceProvenance {
  provider: string
  capabilityId: string | null
  capabilityVersion: string | null
  connectionId: string | null
  phase: 'requested' | 'confirmed'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTrimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function readParams(value: unknown): Record<string, ApiErrorParam> {
  if (!isRecord(value)) return {}

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, ApiErrorParam] =>
        entry[1] === null ||
        typeof entry[1] === 'string' ||
        typeof entry[1] === 'number' ||
        typeof entry[1] === 'boolean'
    )
  )
}

function readSource(params: Record<string, ApiErrorParam>): ChatToolSourceProvenance | null {
  const provider = readTrimmedString(params.source_provider)
  const phase = params.source_phase
  if (!provider || (phase !== 'requested' && phase !== 'confirmed')) return null
  return {
    provider,
    capabilityId: readTrimmedString(params.source_capability_id),
    capabilityVersion: readTrimmedString(params.source_capability_version),
    connectionId: readTrimmedString(params.source_connection_id),
    phase,
  }
}

/**
 * Derives the phase. `eventName` is an SSE channel name from the transport's own vocabulary, not
 * message content, so matching on it carries none of the text-coupling this milestone removes.
 */
export function derivePhase(eventName: string, data: Record<string, unknown>): RuntimeEventPhase {
  const declared = data.phase
  if (RUNTIME_EVENT_PHASES.includes(declared as RuntimeEventPhase)) {
    return declared as RuntimeEventPhase
  }
  if (eventName === 'error') return 'errored'
  if (
    eventName === 'done' ||
    eventName === 'persisted_message' ||
    eventName.endsWith('_completed')
  ) {
    return 'completed'
  }
  return eventName === 'connected' || eventName.endsWith('_started') ? 'started' : 'running'
}

export function deriveLiveness(
  phase: RuntimeEventPhase,
  data: Record<string, unknown>
): ChatRuntimeLiveness {
  const declared = data.liveness
  if (RUNTIME_LIVENESS_VALUES.includes(declared as ChatRuntimeLiveness)) {
    return declared as ChatRuntimeLiveness
  }
  return phase === 'completed' || phase === 'errored' ? 'terminal' : 'healthy'
}

function deriveStatusKey(phase: RuntimeEventPhase, data: Record<string, unknown>): string {
  const declared = readTrimmedString(data.status_key)
  if (declared) return declared
  if (phase === 'errored') return 'failed'
  return phase === 'completed' ? 'completed' : 'running'
}

function deriveState(eventName: string, data: Record<string, unknown>): string {
  return readTrimmedString(data.state) ?? readTrimmedString(data.status) ?? eventName
}

function deriveErrorCode(
  phase: RuntimeEventPhase,
  data: Record<string, unknown>
): ErrorCode | null {
  if (phase !== 'errored') return null
  const declared = readTrimmedString(data.error_code) ?? readTrimmedString(data.code)
  return declared ? declared.toUpperCase() : CHAT_STREAM_INTERRUPTED_CODE
}

function deriveSequence(data: Record<string, unknown>, fallbackSequence: number): number {
  const stepIndex = data.step_index
  if (typeof stepIndex === 'number' && Number.isFinite(stepIndex)) return stepIndex
  const sequence = data.sequence
  if (typeof sequence === 'number' && Number.isFinite(sequence)) return sequence
  return fallbackSequence
}

/** The only wire value allowed onto the main timeline. Everything else is operational detail. */
function derivePresentationScope(data: Record<string, unknown>): 'primary' | 'debug' {
  return data.presentation_scope === 'primary' ? 'primary' : 'debug'
}

/**
 * Maps one runtime payload onto its view model.
 *
 * @param eventName transport channel name, e.g. `working_state`, `error`, `done`
 * @param payload the parsed SSE payload, or a persisted runtime event row
 * @param fallbackSequence arrival ordinal, used only when the payload carries no sequence of its own
 * @param fallbackOccurredAt ISO timestamp used only when the payload carries none
 */
export function toRuntimeEventView(
  eventName: string,
  payload: unknown,
  fallbackSequence: number,
  fallbackOccurredAt: string
): ChatRuntimeEventView {
  const data = isRecord(payload) ? payload : {}
  const phase = derivePhase(eventName, data)
  const statusKey = deriveStatusKey(phase, data)
  const errorCode = deriveErrorCode(phase, data)
  const params = readParams(data.params)

  return {
    sequence: deriveSequence(data, fallbackSequence),
    statusKey,
    statusTranslationKey: isStatusKey(statusKey) ? STATUS_TRANSLATION_KEY[statusKey] : null,
    statusTone: isStatusKey(statusKey) ? STATUS_TONE[statusKey] : null,
    phase,
    state: deriveState(eventName, data),
    liveness: deriveLiveness(phase, data),
    presentationScope: derivePresentationScope(data),
    retryable: typeof data.retryable === 'boolean' ? data.retryable : false,
    errorCode,
    errorMessageKey: errorCode ? errorMessageKey(errorCode) : null,
    params,
    occurredAt:
      readTrimmedString(data.occurred_at) ??
      readTrimmedString(data.created_at) ??
      fallbackOccurredAt,
    detail: sanitizeRuntimeText(
      readTrimmedString(data.detail) ?? readTrimmedString(data.error) ?? null
    ),
    toolName: readTrimmedString(data.tool_name),
    statusMessage: sanitizeRuntimeText(readTrimmedString(params.status_message)),
    source: readSource(params),
    progressKey: readTrimmedString(data.progress_key),
    /*
     * Turn bookkeeping, measured on a real turn: a payload holding only `thread_id`,
     * `message_id`, `chat_turn_id` and `requested_by_user_id`. It reports no state of any kind, so
     * it is not a step. Anything that reports even a phase is.
     */
    namesStep:
      data.tool_name !== undefined ||
      data.progress_key !== undefined ||
      data.step_index !== undefined ||
      data.phase !== undefined ||
      data.status_key !== undefined,
  }
}

/**
 * Orders events by their own sequence, then by `occurred_at`, so an event that arrives late still
 * renders in the position the run gave it. The sort is stable, so equal keys keep arrival order.
 */
export function orderRuntimeEvents(
  events: readonly ChatRuntimeEventView[]
): ChatRuntimeEventView[] {
  // Reattached streams may redeliver the same durable row. Only that server-issued identity
  // deduplicates an occurrence; distinct or legacy events remain fully reachable.
  const unique: ChatRuntimeEventView[] = []
  const positions = new Map<string, number>()
  for (const event of events) {
    const id = event.params.runtime_event_id
    const position = typeof id === 'string' ? positions.get(id) : undefined
    if (position !== undefined) unique[position] = event
    else {
      if (typeof id === 'string') positions.set(id, unique.length)
      unique.push(event)
    }
  }
  return unique.sort((left, right) => {
    if (left.sequence !== right.sequence) return left.sequence - right.sequence
    if (left.occurredAt === right.occurredAt) return 0
    return left.occurredAt < right.occurredAt ? -1 : 1
  })
}

/** Typed outcome phases. Used only to prevent a later non-terminal event from regressing them. */
export const TERMINAL_RUNTIME_PHASES: ReadonlySet<string> = new Set(['completed', 'errored'])

/**
 * Whether an event describes a *step* at all.
 *
 * The pending-event stream also carries turn bookkeeping — a row holding `thread_id`,
 * `message_id`, `chat_turn_id` and `requested_by_user_id` and nothing else. Measured on a real
 * turn: it names no tool, no progress key, no phase, no status and no step index, so it says
 * nothing about the work. Rendered as a step it became a row reading "Step 6", a bare ordinal that
 * told a reader less than no row at all.
 *
 * This is deliberately narrower than "has no name". A step that named nothing but did report a
 * phase is still a step and still renders under its ordinal — dropping those too would silently
 * lose real work, which is a worse failure than an ugly label.
 */
export function describesRuntimeStep(event: ChatRuntimeEventView): boolean {
  if (event.toolName !== null || event.progressKey !== null) return true
  // A step that named nothing but did report state is still a step, and still renders under its
  // ordinal. Only a payload carrying no runtime state at all is dropped.
  return event.namesStep !== false
}

/**
 * One row per step, carrying that step's latest state.
 *
 * `orderRuntimeEvents` only sorts, so every event became its own row: a step that reported
 * `started` and later `completed` printed twice, and a session that re-attached after a background
 * handoff printed its admission a second time. Both are the same defect — the timeline never
 * collapsed anything.
 */

/**
 * The chat turn's own lifecycle steps, as opposed to work the model elected to do.
 *
 * These are collapsed by **name alone**, because the two emitters disagree about their index: the
 * canonical loop numbers the reply step `1` while the `working_state` senders in
 * `routes/chat/stream.ts` hard-code `step_index: 0` for the same step. Keyed by name-plus-index the
 * reply therefore split into separate started and completed rows. The primary surface now trusts
 * typed terminal phases and never fabricates a completion status for an unfinished event.
 *
 * Deliberately an explicit list and not a `chat_` prefix rule. Collapsing by name alone is only
 * safe for steps that occur at most once per turn; a future `chat_`-prefixed *work* tool would be
 * captured silently by a prefix and merged with itself. Everything not named here — `web_search`
 * and every model-elected tool — keeps name-plus-index, so a tool genuinely invoked twice stays two
 * rows.
 */
const CHAT_LIFECYCLE_TOOLS: ReadonlySet<string> = new Set([
  'chat_turn_admission',
  'chat_session_review',
  'chat_session_recovery',
  'chat_message_create',
  'chat_background_handoff',
  'chat_runtime_heartbeat',
  'chat_runtime_worker',
  'chat_upload_preparation',
  'chat_user_cancelled',
])

/** The identity two events must share to be the same step. */
export function runtimeStepIdentity(event: ChatRuntimeEventView): string {
  if (event.params.read_number) return `read#${event.params.read_number}`
  if (event.toolName !== null && CHAT_LIFECYCLE_TOOLS.has(event.toolName)) return event.toolName
  return `${event.toolName ?? event.progressKey}#${event.sequence}`
}

/**
 * Identity is **tool name plus sequence** for work steps, and both halves are load-bearing.
 * Sequence alone is not an identity: the `working_state` senders hard-code `step_index: 0`, so
 * admission, session review and the background handoff all arrive as 0 and collapsing on it would
 * merge three unrelated steps into one. Tool name alone is not an identity either: a tool invoked
 * twice in one turn is two steps, and they are told apart by their index — `chat_message_create`
 * reports `started` and `completed` both under index 1, which is exactly the pair that should merge.
 */
export function collapseRuntimeEvents(
  events: readonly ChatRuntimeEventView[]
): ChatRuntimeEventView[] {
  const latestByStep = new Map<string, ChatRuntimeEventView>()
  /*
   * The sequence a step is first seen at, kept apart from the state it currently holds.
   *
   * Measured on dev.hosted-sara.example 2026-08-19: a lifecycle step collapsed by name alone (§ above) can
   * legitimately report more than once — `chat_background_handoff` sends a fresh update as the run
   * continues. Sorting the collapsed row by the sequence of its *latest* event moved that row from
   * first to fourth between two renders of the very same turn, because its latest-known sequence
   * kept climbing while its neighbours' did not. A reader watched a step change position while they
   * were reading it, which is worse than an out-of-order row: it reads as the trace lying. Position
   * is anchored to the first sequence a step's identity was ever reported at; only its rendered
   * state — phase, status, detail — is allowed to update in place.
   */
  const firstSequenceByStep = new Map<string, number>()
  for (const event of orderRuntimeEvents(events)) {
    if (!describesRuntimeStep(event)) continue
    const identity = runtimeStepIdentity(event)
    if (!firstSequenceByStep.has(identity)) firstSequenceByStep.set(identity, event.sequence)
    const held = latestByStep.get(identity)
    /*
     * A terminal state is never overwritten by a non-terminal one.
     *
     * This began as a repair. The two emitters disagreed about the reply step's index — the loop
     * numbered it 1, the route hard-coded 0 on its synthetic `completed` — so ordering by index put
     * the completed event FIRST and the unfinished one LAST, and last-wins regressed a typed
     * terminal outcome to a non-terminal phase.
     *
     * **That cause is fixed** (#493: the route now carries the index the loop reported). So this is
     * no longer a repair, it is a second line of defence against a future emitter inventing its own
     * numbering. Keep it for that reason, not because it is currently load-bearing.
     *
     * Measured 2026-08-18 on release d2699c745, so the next cleanup does not have to re-derive it:
     *   - against a REAL recorded stream (`started@2`, `completed@2`), with and without this guard,
     *     the rendered phase is identical — on today's data it discriminates NOTHING;
     *   - its unit test still discriminates: delete this condition and
     *     "keeps a step completed once it has completed" fails with
     *     `expected 'started' to be 'completed'`.
     *
     * Both halves matter. Without the first, someone deletes a guard that looks load-bearing;
     * without the second, someone keeps a test that no longer checks anything.
     */
    if (
      held &&
      TERMINAL_RUNTIME_PHASES.has(held.phase) &&
      !TERMINAL_RUNTIME_PHASES.has(event.phase)
    )
      continue
    latestByStep.set(identity, event)
  }
  const anchored = [...latestByStep.entries()].map(([identity, event]) => {
    const anchorSequence = firstSequenceByStep.get(identity) ?? event.sequence
    return anchorSequence === event.sequence ? event : { ...event, sequence: anchorSequence }
  })
  return orderRuntimeEvents(anchored)
}

/** The newest event by ordering, not by arrival. */
export function latestRuntimeEvent(
  events: readonly ChatRuntimeEventView[]
): ChatRuntimeEventView | null {
  const ordered = orderRuntimeEvents(events)
  return ordered.length ? ordered[ordered.length - 1] : null
}

/**
 * What the surface shows about the run as a whole.
 *
 * `idle` no run observed · `live` progressing · `stalled` no event for the defined interval, or the
 * backend reported stale liveness · `terminal` the run ended.
 */
export type ChatRuntimeActivity = 'idle' | 'live' | 'stalled' | 'terminal'

export interface RuntimeActivityInput {
  events: readonly ChatRuntimeEventView[]
  /** Milliseconds since the epoch. Injected so the timer is testable. */
  nowMs: number
  stalledAfterMs?: number
}

/**
 * Derives run activity. There is no eternal spinner: once the newest event is older than the
 * stall interval the surface says so. Backend liveness wins over the timer when it is stale.
 */
export function runtimeActivity({
  events,
  nowMs,
  stalledAfterMs = RUNTIME_STALLED_AFTER_MS,
}: RuntimeActivityInput): ChatRuntimeActivity {
  const latest = latestRuntimeEvent(events)
  if (!latest) return 'idle'
  // A read ends independently of the turn and of its neighbours.
  if (!latest.params.read_number && (latest.liveness === 'terminal' || TERMINAL_RUNTIME_PHASES.has(latest.phase))) return 'terminal'
  if (latest.liveness === 'stale') return 'stalled'

  const occurredAtMs = Date.parse(latest.occurredAt)
  if (!Number.isFinite(occurredAtMs)) return 'live'
  return nowMs - occurredAtMs >= stalledAfterMs ? 'stalled' : 'live'
}

/**
 * Whether a retry action may be offered. True only when the backend marked the failed event
 * retryable. Client-side retryability guessing is forbidden (§4.4).
 */
export function runtimeRetryAvailable(event: ChatRuntimeEventView | null): boolean {
  return Boolean(event && event.phase === 'errored' && event.retryable)
}
