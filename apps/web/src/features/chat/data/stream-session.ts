/**
 * Chat stream session (6C.3).
 *
 * The transport owns the socket. It sets `X-Chat-Stream-Resume: 1` on retries and
 * whenever the session asks to resume a turn by its accepted user message ID.
 *
 * A persisted assistant message replaces any earlier draft. An explicit no-reply
 * outcome or cancellation can also close the turn. Otherwise a foreground window
 * can end before the worker commits, even when no handoff notice could be saved.
 * Reattach to the same turn after the previous request has settled. On exhaustion
 * mark the reply interrupted so it can be resumed manually. A completed session
 * refuses further attaches and ignores late deltas.
 *
 * A cold open can observe the actor's admitted turn. It uses the same session and
 * the resume header, with no second message POST. The backend owns the run.
 */

import type { ErrorCode } from '@sara/contracts'

import {
  isChatGatewayUnavailable, postChatTurnClientTiming, streamChatCompletion, type StreamChatOptions,
  type ChatPersistedMessageEvent, type ChatReplyDeltaEvent,
} from '@/lib/chat-queries'
import type { ChatTurnState } from '@/lib/chat-queries'
import type { ChatTransportMessageRow } from '@/lib/api/chat-read-model'

import {
  CHAT_STREAM_INTERRUPTED_CODE,
  orderRuntimeEvents,
  toRuntimeEventView,
  type ChatRuntimeEventView,
} from '../model/runtime-event'
import { sanitizeRuntimeText } from '../model/runtime-text'

/**
 * The transport port. Only this function is substituted in tests.
 *
 * The contract the session relies on: the promise settles when the *request* is over — after the
 * transport has delivered `done`, exhausted its own reconnects, or been aborted — not when the
 * socket opens.
 */
export type ChatStreamTransport = (options: StreamChatOptions) => Promise<() => void>

/**
 * The runtime's own name for the step that says the turn moved to the background.
 *
 * Matched as an identifier, never as prose: the server sends English `label` and `detail` beside it
 * and neither is a state signal. Emitted by `apps/core/src/routes/chat/stream.ts`, catalogued in
 * `CHAT_TOOL_DISPLAY_KEY_BY_NAME`.
 */
const BACKGROUND_HANDOFF_TOOL = 'chat_background_handoff'

/**
 * How many times a turn may be re-attached after a background handoff.
 *
 * Each attach is one 180-second server window, so this is roughly an hour of waiting before the
 * turn is declared interrupted. It exists so a run that never terminates cannot hold a tab in an
 * endless request loop — not as a judgement about how long an answer may take. (This limit itself
 * is unchanged from before the server window was restored from 25s to 180s in 2026-08 — the count
 * of reattach cycles is a separate, still-owner-owned decision from the per-request budget it
 * multiplies against.)
 */
const BACKGROUND_REATTACH_LIMIT = 20

/** Breathing room between attaches, so a server that hands off instantly cannot spin. */
const BACKGROUND_REATTACH_DELAY_MS = 1_000

/** Everything the caller supplies for a turn: the transport request without its callbacks. */
export type ChatStreamRequest = Omit<
  StreamChatOptions,
  | 'abortSignal'
  | 'onContent'
  | 'onReplyDelta'
  | 'onReasoning'
  | 'onRejectedDelta'
  | 'onSearching'
  | 'onSearchResults'
  | 'onSystemActions'
  | 'onDecision'
  | 'onSidecarStatus'
  | 'onSidecarEvidence'
  | 'onWorkingState'
  | 'onCapabilityHandoff'
  | 'onCapabilityExecution'
  | 'onEvidenceResearchStarted'
  | 'onTurnAccepted'
  | 'onPersistedMessage'
  | 'onReconnect'
  | 'onConnected'
  | 'onError'
  | 'onDone'
> & {
  /** Captured owner may reject an acceptance after tenant/navigation ownership changes. */
  onTurnAccepted?: (event: import('@/lib/chat-queries').ChatTurnAcceptedEvent) => boolean | void
  /** Captured send owner writes canonical rows into its existing query cache. */
  onPersistedRow?: (message: ChatTransportMessageRow, event: ChatPersistedMessageEvent) => boolean | void
}

export type ChatStreamPhase =
  | 'idle'
  | 'starting'
  | 'streaming'
  | 'resuming'
  | 'completed'
  | 'interrupted'
  | 'cancelled'

export interface ChatStreamError {
  /** Presentation only: an unconfirmed connection status is not an assistant outcome. */
  kind?: 'transport'
  code: ErrorCode
  /** Catalogue key, `errors.<code>`. The surface renders this, never the diagnostic. */
  messageKey: string
  /** Backend-owned. A retry action is offered only when this is true. */
  retryable: boolean
  /** Redacted provider detail. Support surfaces only. */
  diagnostic: string | null
}

export interface ChatStreamSessionState {
  phase: ChatStreamPhase
  threadId: string | null
  /** The user message this turn answers, and the key the server resumes against. */
  turnMessageId: string | null
  /** True when this session is responsible for a local send or its admitted turn on reopen. */
  ownsTurn: boolean
  /** A cold attachment can yield to a real send. Transport retries of a send still own it. */
  observing: boolean
  /** Public text already shown while observing, until the transcript supplies its final row. */
  previousDraft?: { question: string; text: string }
  /** In-flight assistant text. Cleared the moment the persisted message arrives. */
  draft: string
  /** Retained visible text is incomplete, never an authoritative completed reply. */
  partialDraft: boolean
  /** In-flight reasoning text, held under the same rules as `draft`. */
  reasoningDraft: string
  /** The authoritative final reply. Replaces the draft; never appended to it. */
  persistedMessage: ChatTransportMessageRow | null
  /** Ordered by each event's own sequence, not by arrival. */
  runtimeEvents: ChatRuntimeEventView[]
  error: ChatStreamError | null
  /**
   * The connection to the running answer is gone and a try to open it again has failed as well: the app
   * goes on trying. The first try stays unsaid, it is what every return to the app on a phone begins with.
   */
  reconnecting: boolean
  /** The stored state says the turn is over and its answer is being read: SARA no longer works on it. */
  answerStored: boolean
  /** How many times `resume()` re-issued the request for this turn. */
  resumeCount: number
  /**
   * How many times the turn was re-attached after the server handed it to the background.
   *
   * Reported rather than hidden: a turn that took four attaches to answer is a slow run, and a
   * surface that wants to say so has the number without inspecting any text.
   */
  backgroundReattachCount: number
}

export type ChatStreamResumeOutcome =
  | 'resumed'
  | 'refused_completed'
  | 'refused_not_interrupted'
  | 'refused_no_request'
  | 'refused_terminal_failure'

export interface ChatStreamSession {
  getState(): ChatStreamSessionState
  subscribe(listener: (state: ChatStreamSessionState) => void): () => void
  /** A new send takes over an observation. An in-flight send cannot be replaced. */
  start(request: ChatStreamRequest): Promise<boolean>
  /** Re-attaches to a run that was interrupted before it finished. */
  resume(acceptedMessageId?: string): Promise<ChatStreamResumeOutcome>
  /**
   * Bind the accepted user message id from the send's persisted POST result.
   *
   * The early stream normally learns it from `turn_accepted`; that debug event can be lost while
   * the request is interrupted or a tab is hidden. Without this binding every later scoped delta
   * and persisted row is rejected by the exact-turn check and the reply only appears after a
   * separate read. The caller must pass the id Core confirmed for this owned submit.
   */
  bindAcceptedMessageId(messageId: string): boolean
  /**
   * The stored state of the turn, read beside the stream. A turn that is over ends the wait here and closes
   * the stream, whatever the stream still says. Answers the final message to read, or null.
   */
  settleStoredTurn(turn: ChatTurnState): string | null
  /** The stored messages are read and none of them is this turn's answer: the wait for it ends as well. */
  endStoredTurn(finalMessageId: string): void
  /** Reconcile the exact owned turn when its final answer arrives through the read model. */
  reconcilePersistedReply(message: ChatTransportMessageRow, tenantId: string): boolean
  /** Mark the first visible reply after the chat screen has had a chance to paint it. */
  markFirstTextRendered(): void
  /** Release a read-only attachment on navigation. A local send retains its own lifetime. */
  leaveObservation(): void
  /** Aborts the transport and marks the session cancelled. */
  cancel(): void
}

export interface ChatStreamSessionOptions {
  /** Substituted in tests. Defaults to the unmodified transport. */
  transport?: ChatStreamTransport
  /** Injected so timestamps are deterministic in tests. */
  now?: () => Date
  /** Injected so the re-attach backoff is deterministic in tests. */
  delay?: (ms: number) => Promise<void>
  getTimingOwner?: () => { actorId: string; tenantId: string } | null
}

const TERMINAL_PHASES: readonly ChatStreamPhase[] = ['completed', 'cancelled']
const IN_FLIGHT_PHASES: readonly ChatStreamPhase[] = ['starting', 'streaming', 'resuming']

type Channel = 'reply_delta' | 'reasoning_delta'

type ClientTiming = {
  firstAcceptedChannel: Channel | null
  firstTextSource: 'reply_delta' | 'persisted_message' | 'content' | null
  rejected: Record<Channel, number>
  submittedAt: number
  owner: { actorId: string; tenantId: string } | null
  turnId?: string
  messageRequestKey?: string
  firstTextReceivedMs: number | null
  firstTextRenderedMs: number | null
  reconnects: number
  reported: boolean
  /** Removes a visibility wait left by finishClientTiming (hidden tab at completion). */
  visibilityCleanup?: () => void
}

function initialState(): ChatStreamSessionState {
  return {
    phase: 'idle',
    threadId: null,
    turnMessageId: null,
    ownsTurn: false,
    observing: false,
    draft: '',
    partialDraft: false,
    reasoningDraft: '',
    persistedMessage: null,
    runtimeEvents: [],
    error: null,
    reconnecting: false,
    answerStored: false,
    resumeCount: 0,
    backgroundReattachCount: 0,
  }
}

/** The newest backend-declared failure among the recorded events, if any. */
function lastBackendFailure(events: readonly ChatRuntimeEventView[]): ChatRuntimeEventView | null {
  const ordered = orderRuntimeEvents(events)
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    if (ordered[index].phase === 'errored' && !ordered[index].params.read_number) return ordered[index]
  }
  return null
}

export function createChatStreamSession(options: ChatStreamSessionOptions = {}): ChatStreamSession {
  const transport = options.transport ?? streamChatCompletion
  const now = options.now ?? (() => new Date())
  const delay =
    options.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  let state = initialState()
  let request: ChatStreamRequest | null = null
  let cleanup: (() => void) | null = null
  let transportAbort: AbortController | null = null
  let transportGeneration = 0
  let arrivalOrdinal = 0
  /** Set by the handoff step, cleared before every attach, so it always describes the last one. */
  let handedOffToBackground = false
  let runScope: Pick<ChatReplyDeltaEvent, 'session_id' | 'run_id'> | null = null
  let streams: Partial<Record<Channel, string>> = {}
  let replyTenantId: string | null = null
  let replyActorId: string | null = null
  let replyTurnId: string | null = null
  let replyStopped = false
  let terminalStreamFailure = false
  /** Named by the stored state, so that also a stored failure notice counts as the end of this turn. */
  let storedFinalId: string | null = null
  let clientTiming: ClientTiming | null = null
  const listeners = new Set<(next: ChatStreamSessionState) => void>()

  const reportClientTiming = (timing: ClientTiming) => {
    if (timing.reported || !timing.turnId || !timing.owner) return
    timing.reported = true
    timing.visibilityCleanup?.()
    timing.visibilityCleanup = undefined
    void postChatTurnClientTiming(timing.turnId, {
      message_request_key: timing.messageRequestKey,
      first_accepted_channel: timing.firstAcceptedChannel,
      first_text_source: timing.firstTextSource,
      rejected_reply_deltas: timing.rejected.reply_delta,
      rejected_reasoning_deltas: timing.rejected.reasoning_delta,
      first_text_received_ms: timing.firstTextReceivedMs,
      first_text_rendered_ms: timing.firstTextRenderedMs,
      first_text_rendered_at_ms: timing.firstTextRenderedMs === null ? null
        : performance.timeOrigin + timing.submittedAt + timing.firstTextRenderedMs,
      reconnects: timing.reconnects,
    }, timing.owner)
  }

  const finishClientTiming = (timing: ClientTiming) => {
    if (timing.reported || !timing.turnId) return
    const persistedAnswer = state.persistedMessage?.semantic_type !== 'error_notice' &&
      state.persistedMessage?.semantic_type !== 'runtime_status' && state.persistedMessage?.content
    if (timing.firstTextRenderedMs !== null || !(state.draft || persistedAnswer) ||
        typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      reportClientTiming(timing)
      return
    }

    // Completion can arrive in the same SSE chunk as the first text. Let the screen
    // report its paint first, including when the completed message replaces the draft.
    const finish = () => {
      timing.visibilityCleanup?.()
      timing.visibilityCleanup = undefined
      reportClientTiming(timing)
    }
    const schedulePaint = () => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => setTimeout(finish, 0)))
    }
    if (document.hidden) {
      // A hidden tab cannot paint. Report only once the reader can actually see the reply, so
      // first_text_rendered_ms is measured instead of being reported as null (2026-12-19 chat).
      const onVisible = () => {
        if (document.hidden) return
        timing.visibilityCleanup?.()
        timing.visibilityCleanup = undefined
        schedulePaint()
      }
      timing.visibilityCleanup?.()
      timing.visibilityCleanup = () => document.removeEventListener('visibilitychange', onVisible)
      document.addEventListener('visibilitychange', onVisible)
      return
    }
    schedulePaint()
  }

  const recordFirstText = (source: ClientTiming['firstTextSource'], content?: string | null) => {
    if (content && clientTiming && clientTiming.firstTextReceivedMs === null) {
      clientTiming.firstTextSource = source
      clientTiming.firstTextReceivedMs = performance.now() - clientTiming.submittedAt
    }
  }

  const bindTurn = (turnId?: string | null, tenantId?: string | null) => {
    replyTurnId ??= turnId ?? null
    replyTenantId ??= tenantId ?? null
    if (!clientTiming) return
    clientTiming.turnId = replyTurnId ?? undefined
    if (tenantId && clientTiming.owner?.tenantId !== tenantId) clientTiming.owner = null
  }

  const publish = (patch: Partial<ChatStreamSessionState>) => {
    const enteredTerminal = patch.phase && TERMINAL_PHASES.includes(patch.phase) &&
      !TERMINAL_PHASES.includes(state.phase)
    const timing = clientTiming
    state = { ...state, ...patch }
    if (patch.phase && !IN_FLIGHT_PHASES.includes(patch.phase)) state = { ...state, reconnecting: false, answerStored: false }
    for (const listener of listeners) listener(state)
    if (enteredTerminal && timing) finishClientTiming(timing)
  }

  const recordEvent = (eventName: string, payload: unknown) => {
    arrivalOrdinal += 1
    const view = toRuntimeEventView(eventName, payload, arrivalOrdinal, now().toISOString())
    publish({ runtimeEvents: orderRuntimeEvents([...state.runtimeEvents, view]) })
    return view
  }

  const closeTransport = () => {
    transportGeneration += 1
    transportAbort?.abort()
    cleanup?.()
    cleanup = null
    handedOffToBackground = false
  }

  const acceptsContent = () => !TERMINAL_PHASES.includes(state.phase)

  const buildError = (diagnostic: string | null): ChatStreamError => {
    const failure = lastBackendFailure(state.runtimeEvents)
    const code = failure?.errorCode ?? CHAT_STREAM_INTERRUPTED_CODE

    return {
      code,
      messageKey: `errors.${code}`,
      // Retryability is backend-owned. Absent a backend flag the answer is no.
      retryable: failure?.retryable ?? false,
      diagnostic: sanitizeRuntimeText(diagnostic),
    }
  }

  // The accepted turn and run are shared. Each channel replays against its own draft.
  const matchesScope = (event: Partial<ChatReplyDeltaEvent>, channel: Channel): boolean =>
    acceptsContent() && !!state.turnMessageId && event.thread_id === state.threadId && event.user_message_id === state.turnMessageId &&
    [event.tenant_id, event.chat_turn_id, event.session_id, event.run_id, event.stream_id]
      .every(value => typeof value === 'string' && value.length > 0) &&
    (!replyTenantId || event.tenant_id === replyTenantId) &&
    (!replyTurnId || event.chat_turn_id === replyTurnId) &&
    (!runScope || (event.session_id === runScope.session_id && event.run_id === runScope.run_id)) &&
    (!streams[channel] || streams[channel] === event.stream_id) &&
    event.stream_id !== streams[channel === 'reply_delta' ? 'reasoning_delta' : 'reply_delta']

  const rejectDelta = (channel: Channel) => {
    if (clientTiming) clientTiming.rejected[channel] += 1
    return false
  }

  const interruptReply = () => {
    replyStopped = true
    publish({ phase: 'interrupted', partialDraft: Boolean(state.draft), error: buildError(null) })
  }

  const acceptDelta = (channel: Channel, event: ChatReplyDeltaEvent) => {
    if (replyStopped || !matchesScope(event, channel) || typeof event.content !== 'string' ||
        !Number.isSafeInteger(event.offset) || event.offset < 0) return rejectDelta(channel)
    const answer = channel === 'reply_delta'
    const prior = Array.from(answer ? state.draft : state.reasoningDraft)
    const incoming = Array.from(event.content)
    const overlap = Math.min(incoming.length, prior.length - event.offset)
    if (overlap < 0 || incoming.slice(0, overlap).join('') !== prior.slice(event.offset, event.offset + overlap).join('')) {
      // A broken reasoning sequence must not interrupt the public answer.
      if (answer) interruptReply()
      return rejectDelta(channel)
    }
    const suffix = incoming.slice(overlap).join('')
    if (!suffix) return true
    runScope ??= { session_id: event.session_id, run_id: event.run_id }
    streams[channel] = event.stream_id
    bindTurn(event.chat_turn_id, event.tenant_id)
    if (clientTiming) clientTiming.firstAcceptedChannel ??= channel
    if (answer) {
      recordFirstText('reply_delta', suffix)
      publish({ phase: 'streaming', draft: state.draft + suffix, partialDraft: false })
    } else {
      publish({ reasoningDraft: state.reasoningDraft + suffix })
    }
    return true
  }

  const callbacks = (isCurrent: () => boolean): Pick<
    StreamChatOptions,
    'onContent' | 'onReplyDelta' | 'onReasoning' | 'onRejectedDelta' | 'onWorkingState' | 'onTurnAccepted' | 'onPersistedMessage' | 'onError' | 'onDone'
  > => ({
    onContent: (content: string) => {
      // A delta that arrives after the turn finished belongs to a run this session already closed.
      if (!isCurrent() || !acceptsContent() || replyStopped || runScope || !content) return
      recordFirstText('content', content)
      publish({ phase: 'streaming', draft: state.draft + content })
    },
    onReplyDelta: event => isCurrent() && acceptDelta('reply_delta', event),
    onReasoning: event => isCurrent() && acceptDelta('reasoning_delta', event),
    onRejectedDelta: channel => { if (isCurrent()) rejectDelta(channel) },
    onWorkingState: (event) => {
      if (!isCurrent()) return
      const view = recordEvent('working_state', event)
      if (event.progress_key === 'chat.reply.replacement' && matchesScope(event, 'reply_delta')) {
        replyStopped = true
        publish({ phase: 'streaming', draft: '', partialDraft: false, error: null })
      }
      if (event.phase === 'errored' && event.stream_id && matchesScope(event, 'reply_delta')) interruptReply()
      if (view.toolName === BACKGROUND_HANDOFF_TOOL) handedOffToBackground = true
    },
    onTurnAccepted: (event) => {
      if (!isCurrent() || !acceptsContent() || !request?.message_request_key ||
          event.message_request_key !== request.message_request_key || event.thread_id !== state.threadId ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(event.user_message_id) ||
          !event.chat_turn_id || !event.tenant_id || (replyTenantId && event.tenant_id !== replyTenantId) ||
          (replyTurnId && replyTurnId !== event.chat_turn_id) ||
          (state.turnMessageId && state.turnMessageId !== event.user_message_id) ||
          request.onTurnAccepted?.(event) === false) return false
      bindTurn(event.chat_turn_id, event.tenant_id)
      const { message_request_key: _pendingKey, ...boundRequest } = request
      request = { ...boundRequest, message_id: event.user_message_id }
      publish({ turnMessageId: event.user_message_id })
      return true
    },
    onPersistedMessage: (message, event) => {
      if (!isCurrent() || !acceptsContent() || message.role !== 'assistant' || message.thread_id !== state.threadId) return
      const terminal = event?.terminal !== false
      if ((!terminal || event?.chat_turn_id !== undefined) && (
        event?.thread_id !== state.threadId || event.user_message_id !== state.turnMessageId ||
        (replyTenantId && event.tenant_id !== replyTenantId) ||
        (replyTurnId && replyTurnId !== event.chat_turn_id) ||
        !event.chat_turn_id || message.chat_turn_id !== event.chat_turn_id ||
        message.chat_turn_user_message_id !== state.turnMessageId ||
        (terminal ? message.semantic_type === 'understanding' : message.semantic_type !== 'understanding')
      )) return
      if (event?.chat_turn_id &&
          request?.onPersistedRow?.(message as unknown as ChatTransportMessageRow, event) === false) return
      bindTurn(event?.chat_turn_id ?? message.chat_turn_id, event?.tenant_id)
      if (!terminal) return
      if (message.semantic_type !== 'error_notice' && message.semantic_type !== 'runtime_status') {
        recordFirstText('persisted_message', message.content)
      }
      // Recovery persists a typed failure notice, not the public answer that was streaming.
      // Keep the visible prefix and its interruption marker; the canonical notice already reached
      // the query cache above. A later valid plain final still replaces the draft normally.
      if (message.semantic_type === 'error_notice' && state.draft && (state.partialDraft || streams.reply_delta)) {
        interruptReply()
        return
      }
      recordEvent('persisted_message', message)
      // Authoritative: the final reply replaces the draft rather than extending it, which is what
      // makes a mid-message reconnect incapable of duplicating text or dropping the tail.
      publish({
        phase: 'completed',
        persistedMessage: message as unknown as ChatTransportMessageRow,
        draft: '',
        partialDraft: false,
        error: null,
      })
    },
    onError: (message, context) => {
      // A late error must not un-finish a turn whose reply is already persisted.
      if (!isCurrent() || state.phase === 'completed' || state.phase === 'cancelled') return
      terminalStreamFailure = Boolean(
        (context?.source === 'http' && (context.httpStatus ?? 0) >= 400 && (context.httpStatus ?? 0) < 500) ||
        (context?.source === 'backend' && !context.retryable)
      )
      // A connection loss before MAIN text is a status. Leave runtime events for Core outcomes.
      const backendFailure = lastBackendFailure(state.runtimeEvents)
      let failure = buildError(message)
      if (!backendFailure && context && context.source !== 'transport') {
        const code = context.code ?? (context.httpStatus ? `HTTP_${context.httpStatus}` : 'CHAT_INTERNAL_ERROR')
        failure = { ...failure, code, messageKey: `errors.${code}`, retryable: context.retryable ?? false }
      }
      const connectionFailure = !context || context.source === 'transport' ||
        (context.source === 'http' && isChatGatewayUnavailable(context.httpStatus ?? 0))
      if (connectionFailure && !state.draft && !streams.reply_delta && !backendFailure) {
        failure = { ...failure, kind: 'transport', code: 'CHAT_CONNECTION_INTERRUPTED',
          messageKey: 'errors.CHAT_CONNECTION_INTERRUPTED' }
      } else if (!connectionFailure) {
        recordEvent('error', {
          error: message,
          error_code: failure.code,
          retryable: failure.retryable,
        })
      }
      replyStopped = true
      publish({ phase: 'interrupted', error: failure, partialDraft: Boolean(state.draft) })
      if (terminalStreamFailure && clientTiming) finishClientTiming(clientTiming)
    },
    onDone: outcome => {
      if (!isCurrent()) return
      if (state.phase === 'interrupted' || state.phase === 'cancelled') return
      if (state.phase === 'completed') return
      if (outcome === 'cancelled') {
        replyStopped = true
        publish({ phase: 'cancelled', partialDraft: Boolean(state.draft) })
        return
      }
      // A request can end while the worker is still running, even if persisting
      // the handoff notice failed. Rejoin only the bound turn. The server marks
      // intentional no-reply completions explicitly. Legacy content may stand alone.
      if (outcome !== 'no_reply' && !state.persistedMessage &&
          (handedOffToBackground || streams.reply_delta || (state.turnMessageId && !state.draft))) {
        // A late close after the transport has returned has no attach loop left
        // to resume it. Keep an uncommitted prefix visibly interrupted.
        if (!transportAbort && streams.reply_delta && state.draft) return interruptReply()
        handedOffToBackground = true
        publish({ phase: 'resuming', error: null })
        return
      }
      publish({ phase: 'completed' })
    },
  })

  const invoke = async (resumeActiveRun = false) => {
    if (!request) return
    handedOffToBackground = false
    const activeAbort = new AbortController()
    transportAbort = activeAbort
    const generation = ++transportGeneration
    const isCurrent = () => generation === transportGeneration && !activeAbort.signal.aborted
    const handlers = callbacks(isCurrent)
    const timing = clientTiming
    let triesToReconnect = 0
    if (resumeActiveRun && timing) timing.reconnects += 1
    try {
      const release = await transport({
        ...request,
        /* The request's own `sessionGetter` (see `send-request.ts`) is only valid for this *first*
           attempt -- it was memoized a moment earlier as part of the same send. A reattach can follow
           a background handoff up to `BACKGROUND_REATTACH_LIMIT` times, roughly an hour apart, and a
           manual `resume()` can happen even later; reusing that same memoized session there would
           skip the near-expiry refresh check `getAuthenticatedSession` normally does and could replay
           an access token that has since expired. Every reattach therefore fetches its own, current
           session instead of trusting the one the original send memoized. */
        ...(resumeActiveRun ? { resume_active_run: true, sessionGetter: undefined } : {}),
        ...handlers,
        onReconnect: () => {
          if (!isCurrent()) return
          if (timing) timing.reconnects += 1
          triesToReconnect += 1
          if (triesToReconnect > 1 && !state.reconnecting) publish({ reconnecting: true })
        },
        onConnected: () => {
          triesToReconnect = 0
          if (!isCurrent()) return
          // Every socket replays active reads, even for background turns without a preflight.
          const history = state.runtimeEvents.filter(event => !event.params.read_number || event.phase !== 'started')
          if (state.reconnecting || history.length !== state.runtimeEvents.length) {
            publish({ reconnecting: false, runtimeEvents: history })
          }
        },
        abortSignal: activeAbort.signal,
      })
      if (isCurrent()) cleanup = release
      else release()
    } catch (error) {
      // Authentication or transport setup can reject before the SSE callbacks are installed.
      if (isCurrent()) {
        handlers.onError?.(error instanceof Error ? error.message : 'Chat stream interrupted',
          { source: 'transport' })
      }
    } finally {
      if (transportAbort === activeAbort) transportAbort = null
    }
  }

  /** True while the turn is waiting on a worker that outlived the request that started it. */
  const awaitsBackgroundReply = () =>
    state.phase === 'resuming' && handedOffToBackground && !state.persistedMessage

  /**
   * Drives one attach, then keeps re-attaching for as long as the turn is still in the background.
   *
   * The loop lives here rather than in `onDone` because `onDone` fires *inside* the transport call:
   * re-entering from there would open a second request before the first had returned its cleanup.
   * Awaiting the transport is what guarantees one request at a time.
   */
  const attachUntilSettled = async (resumeActiveRun = false) => {
    // Observations have no timing sample. Their request remains stable across reattachments.
    const identity = clientTiming ?? request
    const sameTurn = () => (clientTiming ?? request) === identity
    await invoke(resumeActiveRun)

    while (sameTurn() && awaitsBackgroundReply() &&
        state.backgroundReattachCount < BACKGROUND_REATTACH_LIMIT) {
      publish({ backgroundReattachCount: state.backgroundReattachCount + 1 })
      await delay(BACKGROUND_REATTACH_DELAY_MS)
      // A cancel, an error or a reply that landed during the wait ends the turn its own way.
      if (!sameTurn() || state.phase !== 'resuming' || state.answerStored) return
      await invoke(true)
    }

    /* Out of attaches with the run still going. Interrupted, not completed: the reader is told the
       answer did not arrive, and `resume()` — which only acts on an interrupted turn — can ask
       again. Claiming completion here would repeat the defect this loop exists to fix. */
    if (sameTurn() && awaitsBackgroundReply()) {
      publish({ phase: 'interrupted', error: buildError(null) })
    }
  }

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async start(nextRequest) {
      const observing = nextRequest.resume_active_run === true
      if (IN_FLIGHT_PHASES.includes(state.phase) && (!state.observing || observing)) return false
      const owner = options.getTimingOwner?.() ?? null
      const previousDraft = state.observing && !observing && state.threadId === nextRequest.threadId &&
        state.turnMessageId && state.draft && owner && replyTenantId === owner.tenantId && replyActorId === owner.actorId
        ? { question: state.turnMessageId, text: state.draft } : undefined
      if (state.observing) closeTransport()

      if (clientTiming) reportClientTiming(clientTiming)
      transportGeneration += 1
      request = nextRequest
      clientTiming = observing ? null : {
        submittedAt: performance.now(),
        owner,
        messageRequestKey: nextRequest.message_request_key,
        firstAcceptedChannel: null,
        firstTextSource: null,
        rejected: { reply_delta: 0, reasoning_delta: 0 },
        firstTextReceivedMs: null,
        firstTextRenderedMs: null,
        reconnects: 0,
        reported: false,
      }
      arrivalOrdinal = 0
      handedOffToBackground = false
      terminalStreamFailure = false
      storedFinalId = null
      runScope = null
      streams = {}
      replyTenantId = owner?.tenantId ?? null
      replyActorId = owner?.actorId ?? null
      replyTurnId = null
      replyStopped = false
      state = {
        ...initialState(),
        phase: 'starting',
        threadId: nextRequest.threadId,
        turnMessageId: nextRequest.message_id ?? null,
        ownsTurn: true,
        observing,
        previousDraft,
      }
      for (const listener of listeners) listener(state)

      /* Resolves when the *turn* is settled, not when the first request ends: a turn that moves to
         the background is still this send's turn, and the caller's queue must not release the next
         draft into a line that is still busy. */
      await attachUntilSettled()
      return true
    },

    async resume(acceptedMessageId) {
      if (!request) return 'refused_no_request'
      // A finished turn is never re-requested: a fresh request without the transport's resume
      // header would start a second run for the same turn.
      if (state.phase === 'completed' || state.persistedMessage) return 'refused_completed'
      if (state.phase !== 'interrupted') return 'refused_not_interrupted'
      if (acceptedMessageId && terminalStreamFailure) return 'refused_terminal_failure'

      replyStopped = false
      // POST may confirm acceptance after the early observer disconnected. The resume carries the
      // saved message ID and retains its submit key until Core confirms that both identify one turn.
      if (acceptedMessageId) request = { ...request, message_id: acceptedMessageId }
      publish({
        phase: 'resuming',
        error: null,
        // By itself after a lost connection: that is said until the stream stands again.
        reconnecting: Boolean(acceptedMessageId) && state.error?.kind === 'transport',
        turnMessageId: acceptedMessageId ?? state.turnMessageId,
        resumeCount: state.resumeCount + 1,
      })
      /* Under the resume header, as this path always claimed to be: the server rejoins the run in
         progress, and refuses outright if there is none left — so a retry can never become a second
         run for the same user message. */
      await attachUntilSettled(true)
      return 'resumed'
    },

    bindAcceptedMessageId(messageId) {
      if (!state.ownsTurn || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId)) return false
      if (state.turnMessageId && state.turnMessageId !== messageId) return false
      if (request) request = { ...request, message_id: messageId }
      if (state.turnMessageId !== messageId) publish({ turnMessageId: messageId })
      return true
    },

    settleStoredTurn(turn) {
      if (!state.ownsTurn || turn.user_message_id !== state.turnMessageId ||
          TERMINAL_PHASES.includes(state.phase)) return null
      if (turn.status !== 'completed' && turn.status !== 'failed' && turn.status !== 'cancelled') return null
      closeTransport()
      replyStopped = true
      // A stopped turn is over at once; its final row may be only the notice of the stop.
      if (turn.final_message_id && turn.status !== 'cancelled') {
        storedFinalId = turn.final_message_id
        publish({ phase: 'resuming', answerStored: true, reconnecting: false, error: null })
        return turn.final_message_id
      }
      // Nothing was stored to read. A send that still waits for its stream must not join this turn again.
      terminalStreamFailure = true
      if (turn.status === 'failed') interruptReply()
      else publish({ phase: turn.status, partialDraft: Boolean(state.draft) })
      return null
    },

    endStoredTurn(finalMessageId) {
      if (state.answerStored && storedFinalId === finalMessageId) publish({ phase: 'completed' })
    },

    reconcilePersistedReply(message, tenantId) {
      // Once the saved row replaces the previous prefix, a later removal must never revive it.
      if (state.previousDraft && tenantId === replyTenantId && message.thread_id === state.threadId &&
          message.chat_turn_user_message_id === state.previousDraft.question &&
          message.role === 'assistant' && message.semantic_type !== 'understanding') {
        publish({ previousDraft: undefined })
      }
      if (!state.ownsTurn || !state.turnMessageId || message.thread_id !== state.threadId ||
          // A run that ended without words of the model ends in a line of the system.
          (message.role !== 'assistant' && !(message.role === 'system' && message.semantic_type === 'error_notice' &&
            message.id === storedFinalId)) ||
          (message.semantic_type !== 'plain' && message.id !== storedFinalId) ||
          message.chat_turn_user_message_id !== state.turnMessageId ||
          typeof message.chat_turn_id !== 'string' || !message.chat_turn_id.trim() ||
          typeof message.id !== 'string' || !message.id.trim() || message.id.startsWith('pending-') ||
          message.superseded_by_message_id ||
          (replyTurnId && message.chat_turn_id !== replyTurnId) ||
          !tenantId || (replyTenantId && tenantId !== replyTenantId)) return false
      if (state.persistedMessage?.id === message.id && state.phase === 'completed' && !state.error) return true
      closeTransport()
      replyStopped = true
      bindTurn(message.chat_turn_id, tenantId)
      // As on the stream: what had arrived stays, with its notice under it.
      if (message.semantic_type === 'error_notice' && state.draft) {
        terminalStreamFailure = true
        interruptReply()
        return true
      }
      recordFirstText('persisted_message', typeof message.content === 'string' ? message.content : null)
      publish({ phase: 'completed', persistedMessage: message, draft: '', partialDraft: false,
        reasoningDraft: '', error: null })
      return true
    },

    markFirstTextRendered() {
      if (!clientTiming || clientTiming.reported || clientTiming.firstTextReceivedMs === null ||
          clientTiming.firstTextRenderedMs !== null) return
      clientTiming.firstTextRenderedMs = performance.now() - clientTiming.submittedAt
      // Reconnects after the first paint still belong to this turn's one report.
      if (TERMINAL_PHASES.includes(state.phase)) reportClientTiming(clientTiming)
    },

    leaveObservation() {
      if (state.previousDraft) publish({ previousDraft: undefined })
      if (!request?.resume_active_run) return
      closeTransport()
      request = null
      clientTiming?.visibilityCleanup?.()
      clientTiming = null
      publish(initialState())
    },

    cancel() {
      closeTransport()
      if (state.phase === 'completed') return
      replyStopped = true
      publish({ phase: 'cancelled', partialDraft: Boolean(state.draft),
        ...(state.draft ? { error: buildError(null) } : {}) })
    },
  }
}
