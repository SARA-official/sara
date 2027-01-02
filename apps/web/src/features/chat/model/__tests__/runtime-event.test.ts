/**
 * Mirrors the executable specification in `apps/core/src/routes/chat/threads.test.ts`, so the view
 * model and the backend derivation cannot drift apart silently.
 */

import { describe, expect, it } from 'vitest'

import {
  CHAT_STREAM_INTERRUPTED_CODE,
  RUNTIME_STALLED_AFTER_MS,
  collapseRuntimeEvents,
  describesRuntimeStep,
  latestRuntimeEvent,
  orderRuntimeEvents,
  runtimeActivity,
  runtimeRetryAvailable,
  toRuntimeEventView,
} from '../runtime-event'

const OCCURRED_AT = '2026-08-12T12:00:00.000Z'
const FALLBACK_AT = '2026-08-12T12:00:30.000Z'

const TRANSPORT_EVENT_NAMES = [
  'connected',
  'evidence_research_started',
  'capability_execution',
  'working_state',
  'ping',
  'sidecar_status',
  'sidecar_evidence',
  'searching',
  'search_results',
  'content',
  'reasoning',
  'persisted_message',
  'done',
  'error',
] as const

describe('runtime event derivation', () => {
  it.each(TRANSPORT_EVENT_NAMES)('produces a complete machine state for %s', (eventName) => {
    const view = toRuntimeEventView(
      eventName,
      eventName === 'error' ? { error: 'diagnostic only' } : {},
      1,
      OCCURRED_AT
    )

    expect(view.statusKey).toEqual(expect.any(String))
    expect(['started', 'running', 'completed', 'errored']).toContain(view.phase)
    expect(view.state).toEqual(expect.any(String))
    expect(['healthy', 'quiet', 'stale', 'terminal']).toContain(view.liveness)
    expect(view.retryable).toEqual(expect.any(Boolean))
    expect(view.presentationScope).toBe('debug')
    expect(view.params).toEqual(expect.any(Object))
    expect(view.occurredAt).toBe(OCCURRED_AT)
    // Expressed as a pattern: no string-prefix comparison may appear inside features/chat.
    expect(view.errorCode === null || /^CHAT_/u.test(view.errorCode)).toBe(true)
  })

  it.each([
    ['connected', 'started'],
    ['evidence_research_started', 'started'],
    ['working_state', 'running'],
    ['searching', 'running'],
    ['done', 'completed'],
    ['persisted_message', 'completed'],
    ['capability_execution_completed', 'completed'],
    ['error', 'errored'],
  ] as const)('derives phase %s → %s from the event name alone', (eventName, phase) => {
    expect(toRuntimeEventView(eventName, {}, 1, OCCURRED_AT).phase).toBe(phase)
  })

  it('lets an explicit phase override the event name', () => {
    expect(toRuntimeEventView('done', { phase: 'errored' }, 1, OCCURRED_AT).phase).toBe('errored')
    expect(toRuntimeEventView('error', { phase: 'running' }, 1, OCCURRED_AT).phase).toBe('running')
  })

  it('allows only an explicit primary presentation scope onto the main timeline', () => {
    expect(
      toRuntimeEventView('working_state', { presentation_scope: 'primary' }, 1, OCCURRED_AT)
        .presentationScope
    ).toBe('primary')
    expect(
      toRuntimeEventView('working_state', { presentation_scope: 'debug' }, 1, OCCURRED_AT)
        .presentationScope
    ).toBe('debug')
    expect(toRuntimeEventView('working_state', {}, 1, OCCURRED_AT).presentationScope).toBe('debug')
    expect(
      toRuntimeEventView('working_state', { presentation_scope: 'main' }, 1, OCCURRED_AT)
        .presentationScope
    ).toBe('debug')
  })

  it('keeps explicit runtime machine values verbatim', () => {
    const view = toRuntimeEventView(
      'working_state',
      {
        status_key: 'blocked',
        phase: 'errored',
        state: 'worker_unavailable',
        liveness: 'stale',
        retryable: false,
        error_code: 'CHAT_WORKER_UNAVAILABLE',
        params: { queue: 'ai_employee' },
        occurred_at: OCCURRED_AT,
        step_index: 4,
      },
      99,
      FALLBACK_AT
    )

    expect(view).toMatchObject({
      sequence: 4,
      statusKey: 'blocked',
      statusTranslationKey: 'status.blocked',
      statusTone: 'attention',
      phase: 'errored',
      state: 'worker_unavailable',
      liveness: 'stale',
      retryable: false,
      errorCode: 'CHAT_WORKER_UNAVAILABLE',
      errorMessageKey: 'errors.CHAT_WORKER_UNAVAILABLE',
      params: { queue: 'ai_employee' },
      occurredAt: OCCURRED_AT,
    })
  })

  it('defaults status key and liveness from the phase', () => {
    expect(toRuntimeEventView('done', {}, 1, OCCURRED_AT)).toMatchObject({
      statusKey: 'completed',
      liveness: 'terminal',
    })
    expect(toRuntimeEventView('error', {}, 1, OCCURRED_AT)).toMatchObject({
      statusKey: 'failed',
      liveness: 'terminal',
      errorCode: CHAT_STREAM_INTERRUPTED_CODE,
    })
    expect(toRuntimeEventView('working_state', {}, 1, OCCURRED_AT)).toMatchObject({
      statusKey: 'running',
      liveness: 'healthy',
    })
  })

  it('falls back to the event name for state, and to status when present', () => {
    expect(toRuntimeEventView('searching', {}, 1, OCCURRED_AT).state).toBe('searching')
    expect(toRuntimeEventView('working_state', { status: 'running' }, 1, OCCURRED_AT).state).toBe(
      'running'
    )
  })

  it('never treats an unmarked failure as retryable', () => {
    const view = toRuntimeEventView(
      'error',
      { error_code: 'CHAT_RUNTIME_TERMINATED' },
      1,
      OCCURRED_AT
    )

    expect(view.retryable).toBe(false)
    expect(runtimeRetryAvailable(view)).toBe(false)
  })

  it('offers retry only when the backend marked the failed event retryable', () => {
    const retryable = toRuntimeEventView(
      'error',
      { error_code: 'CHAT_WORKER_UNAVAILABLE', retryable: true },
      1,
      OCCURRED_AT
    )
    const running = toRuntimeEventView('working_state', { retryable: true }, 1, OCCURRED_AT)

    expect(runtimeRetryAvailable(retryable)).toBe(true)
    expect(runtimeRetryAvailable(running)).toBe(false)
    expect(runtimeRetryAvailable(null)).toBe(false)
  })

  it('redacts diagnostic detail without letting it become a state signal', () => {
    const view = toRuntimeEventView(
      'working_state',
      { detail: 'Provider replied with Bearer abc.def-ghi' },
      1,
      OCCURRED_AT
    )

    expect(view.detail).toBe('Provider replied with Bearer [redacted]')
  })

  it('drops params that are not contract scalars', () => {
    const view = toRuntimeEventView(
      'working_state',
      { params: { ok: 1, also: 'yes', nested: { no: true } } },
      1,
      OCCURRED_AT
    )

    expect(view.params).toEqual({ ok: 1, also: 'yes' })
  })

  it('keeps server-bound source identity separate from free status text', () => {
    const view = toRuntimeEventView('working_state', {
      params: {
        status_message: 'Ich suche in sevDesk',
        source_provider: 'dolibarr',
        source_capability_id: 'dolibarr.invoice.semantic',
        source_capability_version: '1.0.0',
        source_connection_id: 'dolibarr-1',
        source_phase: 'requested',
      },
    }, 1, OCCURRED_AT)
    expect(view.statusMessage).toBe('Ich suche in sevDesk')
    expect(view.source).toEqual({
      provider: 'dolibarr', capabilityId: 'dolibarr.invoice.semantic',
      capabilityVersion: '1.0.0', connectionId: 'dolibarr-1', phase: 'requested',
    })
  })

  it('does not invent source identity from unsupported phase or prose', () => {
    expect(toRuntimeEventView('working_state', {
      params: { status_message: 'sevDesk succeeded', source_provider: 'sevdesk', source_phase: 'done' },
    }, 1, OCCURRED_AT).source).toBeNull()
  })
})

describe('runtime event ordering', () => {
  const at = (seconds: number) => `2026-08-12T12:00:${String(seconds).padStart(2, '0')}.000Z`

  it('orders by the event sequence, not by arrival', () => {
    const arrivedSecond = toRuntimeEventView('working_state', { step_index: 1 }, 1, at(5))
    const arrivedFirst = toRuntimeEventView('working_state', { step_index: 3 }, 2, at(1))
    const arrivedThird = toRuntimeEventView('working_state', { step_index: 2 }, 3, at(9))

    expect(
      orderRuntimeEvents([arrivedFirst, arrivedSecond, arrivedThird]).map((view) => view.sequence)
    ).toEqual([1, 2, 3])
  })

  it('falls back to the arrival ordinal when the payload carries no sequence', () => {
    const first = toRuntimeEventView('working_state', {}, 1, at(1))
    const second = toRuntimeEventView('working_state', {}, 2, at(2))

    expect(orderRuntimeEvents([second, first]).map((view) => view.sequence)).toEqual([1, 2])
  })

  it('breaks equal sequences by occurrence time', () => {
    const later = toRuntimeEventView(
      'working_state',
      { step_index: 1, occurred_at: at(9) },
      1,
      at(9)
    )
    const earlier = toRuntimeEventView(
      'working_state',
      { step_index: 1, occurred_at: at(2) },
      2,
      at(2)
    )

    expect(orderRuntimeEvents([later, earlier]).map((view) => view.occurredAt)).toEqual([
      at(2),
      at(9),
    ])
  })

  it('reports the newest event by ordering', () => {
    const events = [
      toRuntimeEventView('working_state', { step_index: 2 }, 1, at(1)),
      toRuntimeEventView('working_state', { step_index: 0 }, 2, at(2)),
    ]

    expect(latestRuntimeEvent(events)?.sequence).toBe(2)
    expect(latestRuntimeEvent([])).toBeNull()
  })
})

describe('runtime activity and the stall timer', () => {
  const startedAtMs = Date.parse(OCCURRED_AT)
  const running = toRuntimeEventView(
    'working_state',
    { occurred_at: OCCURRED_AT, step_index: 1 },
    1,
    OCCURRED_AT
  )

  it('reports idle without events', () => {
    expect(runtimeActivity({ events: [], nowMs: startedAtMs })).toBe('idle')
  })

  it('reports live inside the stall interval', () => {
    expect(
      runtimeActivity({ events: [running], nowMs: startedAtMs + RUNTIME_STALLED_AFTER_MS - 1 })
    ).toBe('live')
  })

  it('reports stalled once the interval elapses, so no spinner runs forever', () => {
    expect(
      runtimeActivity({ events: [running], nowMs: startedAtMs + RUNTIME_STALLED_AFTER_MS })
    ).toBe('stalled')
  })

  it('lets backend liveness declare a stall before the timer does', () => {
    const stale = toRuntimeEventView(
      'working_state',
      { occurred_at: OCCURRED_AT, liveness: 'stale' },
      1,
      OCCURRED_AT
    )

    expect(runtimeActivity({ events: [stale], nowMs: startedAtMs })).toBe('stalled')
  })

  it('reports terminal for a completed or errored run regardless of the timer', () => {
    const completed = toRuntimeEventView('done', { occurred_at: OCCURRED_AT }, 2, OCCURRED_AT)
    const errored = toRuntimeEventView('error', { occurred_at: OCCURRED_AT }, 2, OCCURRED_AT)

    expect(
      runtimeActivity({
        events: [running, completed],
        nowMs: startedAtMs + RUNTIME_STALLED_AFTER_MS * 10,
      })
    ).toBe('terminal')
    expect(runtimeActivity({ events: [running, errored], nowMs: startedAtMs })).toBe('terminal')
  })

  it('honours an overridden stall interval', () => {
    expect(runtimeActivity({ events: [running], nowMs: startedAtMs + 10, stalledAfterMs: 5 })).toBe(
      'stalled'
    )
  })
})

/**
 * Every payload below is the shape measured on dev-preview for one real chat turn
 * (`agent_session_pending_event` and the `working_state` senders in `routes/chat/stream.ts`),
 * not an invented one. The indices in particular are measured: the senders hard-code
 * `step_index: 0`, and the canonical loop numbers its own steps from 0.
 */
describe('work timeline rows', () => {
  const event = (payload: Record<string, unknown>, arrival: number, at = OCCURRED_AT) =>
    toRuntimeEventView('working_state', payload, arrival, at)

  it('collapses a step that reported started and then completed into its latest state', () => {
    const rows = collapseRuntimeEvents([
      event(
        {
          tool_name: 'chat_message_create',
          progress_key: 'chat.tools.chatMessageCreate',
          phase: 'started',
          step_index: 1,
        },
        0,
        '2026-08-18T09:05:08.553Z'
      ),
      event(
        {
          tool_name: 'chat_message_create',
          progress_key: 'chat.tools.chatMessageCreate',
          phase: 'completed',
          step_index: 1,
        },
        1,
        '2026-08-18T09:05:13.819Z'
      ),
    ])

    expect(rows).toHaveLength(1)
    expect(rows[0]?.phase).toBe('completed')
  })

  it('keeps different tools apart even though every sender hard-codes step_index 0', () => {
    const rows = collapseRuntimeEvents([
      event({ tool_name: 'chat_turn_admission', phase: 'started', step_index: 0 }, 0),
      event({ tool_name: 'chat_session_review', phase: 'started', step_index: 0 }, 1),
      event({ tool_name: 'chat_background_handoff', phase: 'started', step_index: 0 }, 2),
    ])

    // Collapsing on the index alone would merge three unrelated steps into one row.
    expect(rows.map((row) => row.toolName)).toEqual([
      'chat_turn_admission',
      'chat_session_review',
      'chat_background_handoff',
    ])
  })

  it('collapses the admission a re-attached session sends a second time', () => {
    const rows = collapseRuntimeEvents([
      event({ tool_name: 'chat_turn_admission', phase: 'started', status_key: 'queued', presentation_scope: 'primary', step_index: 0 }, 0),
      event({ tool_name: 'chat_background_handoff', phase: 'started', step_index: 0 }, 1),
      event({ tool_name: 'chat_turn_admission', phase: 'started', run_id: 'run-now-known', presentation_scope: 'primary', step_index: 0 }, 2),
    ])

    expect(rows.filter((row) => row.toolName === 'chat_turn_admission')).toHaveLength(1)
    expect(rows.find(row => row.toolName === 'chat_turn_admission')?.presentationScope).toBe('primary')
  })

  it('collapses a chat lifecycle step whose two emitters disagree about its index', () => {
    // Measured on 2026-08-18: the canonical loop numbers the reply step 1, while the
    // `working_state` sender hard-codes 0. Keyed by name-plus-index it rendered twice — once
    // "Completed", once "No completion reported".
    const rows = collapseRuntimeEvents([
      event({ tool_name: 'chat_message_create', phase: 'completed', step_index: 1 }, 0),
      event({ tool_name: 'chat_message_create', phase: 'started', step_index: 0 }, 1),
    ])

    expect(rows).toHaveLength(1)
  })

  it('keeps a step completed once it has completed, whichever emitter speaks last', () => {
    /*
     * Measured on dev-preview 2026-08-18 at 16:12, release 39305d756: the reply row read
     * "No completion reported" although `chat_message_create` had reported `started` and then
     * `completed` in the pending stream. Collapsing kept the *latest* event rather than the
     * *conclusive* one, and the emitter that speaks last never reports an outcome.
     *
     * The indices are the measured ones and they are the whole point: the loop's `started` carries
     * index 1 while the reply sender hard-codes index 0 on the `completed`. Ordering is by index, so
     * the completed event sorts FIRST and the unfinished one LAST — and "the latest event wins"
     * then picks the unfinished one. A step that completed has completed.
     */
    const rows = collapseRuntimeEvents([
      event({ tool_name: 'chat_message_create', phase: 'started', step_index: 1 }, 0),
      event({ tool_name: 'chat_message_create', phase: 'completed', step_index: 0 }, 1),
    ])

    expect(rows).toHaveLength(1)
    expect(rows[0]?.phase).toBe('completed')
  })

  it('keeps a work tool invoked twice as two steps', () => {
    // The scope limit. Collapsing by name alone is only safe for once-per-turn lifecycle steps;
    // a searching tool that genuinely ran twice must stay two rows.
    const rows = collapseRuntimeEvents([
      event({ tool_name: 'web_search', phase: 'completed', step_index: 0 }, 0),
      event({ tool_name: 'web_search', phase: 'completed', step_index: 1 }, 1),
    ])

    expect(rows).toHaveLength(2)
  })

  it('keeps a lifecycle step at its first-reported position, even after a later update raises its sequence', () => {
    /*
     * Measured on dev.hosted-sara.example 2026-08-19: `chat_background_handoff` reported first (sequence
     * 2), then re-reported later in the same run at sequence 8 while the run "continued in the
     * background". Sorting the collapsed row by its *latest* sequence moved it from first to
     * fourth between two renders of the same turn — the reader watched the row jump while reading
     * it. A step's position is a first-seen fact; only its state is allowed to update in place.
     */
    const rows = collapseRuntimeEvents([
      event({ tool_name: 'chat_background_handoff', phase: 'started', step_index: 2 }, 0),
      event({ tool_name: 'chat_turn_admission', phase: 'started', step_index: 3 }, 1),
      event({ tool_name: 'chat_session_review', phase: 'started', step_index: 4 }, 2),
      event({ tool_name: 'chat_background_handoff', phase: 'started', step_index: 8 }, 3),
    ])

    expect(rows.map((row) => row.toolName)).toEqual([
      'chat_background_handoff',
      'chat_turn_admission',
      'chat_session_review',
    ])
  })

  it('drops turn bookkeeping, which names no step', () => {
    const bookkeeping = event(
      {
        thread_id: 'ef918c05-2aaa-4b87-bf3d-7f8c51ab8648',
        message_id: 'd03c6e2c-4ddd-4540-8ee0-978e53d4623b',
        chat_turn_id: '4745bf95-941b-46d2-8286-476dcc66581d',
        requested_by_user_id: '18dc33a9-818a-44db-ad9f-5734de4dc306',
      },
      0
    )

    expect(describesRuntimeStep(bookkeeping)).toBe(false)
    expect(collapseRuntimeEvents([bookkeeping])).toEqual([])
  })
})

/**
 * The escalated 17:53 turn, replayed frame by frame.
 *
 * fable-agent's diagnosis reached PLAUSIBLE and could go no further read-only: SSE frames are not
 * persisted, so which ones the owner's browser actually received cannot be measured after the
 * fact. This settles it from the other end - the client is deterministic, so feeding it the
 * measured server-side sequence shows exactly what it would have rendered.
 *
 * Server-side working-state log of that run, measured:
 *
 *   17:53:30-37  workspace_read          started    primary   step 1
 *   17:53:39     workspace_read          completed  primary   step 1
 *   17:53:41     chat_runtime_heartbeat  started    debug     step 2
 *   17:53:44     chat_message_create     started    debug     step 2
 *   17:53:50     chat_message_create     completed  debug     step 2
 *
 * Two facts about the client decide the outcome, and they pull apart:
 *
 *   - `runtimeActivity` reads ALL events (ChatScreen passes the unfiltered set), so the spinner
 *     depends on debug frames too.
 *   - the WorkTimeline renders only `presentationScope === 'primary'`, so the visible trace does
 *     not.
 *
 * That split is why one turn produced both symptoms at once: a timeline frozen at the last read
 * tool AND a spinner that never stopped.
 */
describe('the stuck spinner of the rescued reply turn', () => {
  const at = (seconds: number) => `2026-08-27T17:53:${String(seconds).padStart(2, '0')}.000Z`
  const nowMs = Date.parse(at(55))

  const frame = (
    seconds: number,
    data: Record<string, unknown>,
    arrival: number
  ): ReturnType<typeof toRuntimeEventView> =>
    toRuntimeEventView('working_state', { occurred_at: at(seconds), ...data }, arrival, at(seconds))

  const readStarted = frame(
    30,
    { tool_name: 'workspace_read', phase: 'started', step_index: 1, presentation_scope: 'primary' },
    1
  )
  const readCompleted = frame(
    39,
    {
      tool_name: 'workspace_read',
      phase: 'completed',
      status: 'complete',
      step_index: 1,
      presentation_scope: 'primary',
    },
    2
  )
  const heartbeat = frame(
    41,
    {
      tool_name: 'chat_runtime_heartbeat',
      phase: 'started',
      step_index: 2,
      presentation_scope: 'debug',
    },
    3
  )
  const replyStarted = frame(
    44,
    {
      tool_name: 'chat_message_create',
      phase: 'started',
      step_index: 2,
      presentation_scope: 'debug',
    },
    4
  )
  const replyCompleted = frame(
    50,
    {
      tool_name: 'chat_message_create',
      phase: 'completed',
      status: 'complete',
      step_index: 2,
      presentation_scope: 'debug',
    },
    5
  )
  /** The live path's synthetic closer, with the `step_index` fallback that applies off the loop. */
  const syntheticReplyReady = frame(
    52,
    {
      tool_name: 'chat_message_create',
      label: 'Reply ready',
      phase: 'completed',
      status: 'complete',
      step_index: 0,
      presentation_scope: 'primary',
    },
    6
  )
  /** The fix: a durable, primary closure carrying the reply's own step index. */
  const replyDelivered = frame(
    50,
    {
      tool_name: 'chat_reply_delivered',
      phase: 'completed',
      status: 'complete',
      step_index: 2,
      presentation_scope: 'primary',
    },
    7
  )

  const primaryOnly = (events: ReturnType<typeof toRuntimeEventView>[]) =>
    events.filter((event) => event.presentationScope === 'primary')

  it('leaves the spinner live when the reply frames stop arriving mid-step', () => {
    // The stream detached between 17:53:44 and 17:53:50. The newest event BY SEQUENCE is then a
    // debug `started` at step 2, which outranks the finished read at step 1 - so the run reads as
    // still working, forever, while the answer is already on screen via refetch.
    const received = [readStarted, readCompleted, heartbeat, replyStarted]

    expect(latestRuntimeEvent(received)?.phase).toBe('started')
    expect(runtimeActivity({ events: received, nowMs })).toBe('live')
  })

  it('does not let the synthetic closer rescue it, because sequence 0 loses', () => {
    // This is the frame that was supposed to end the turn. It is primary and terminal, and it
    // still loses: `deriveSequence` takes `step_index` first, and a 0 sorts below the step-2
    // events. Arrival order is not consulted.
    const received = [readStarted, readCompleted, heartbeat, replyStarted, syntheticReplyReady]

    expect(latestRuntimeEvent(received)?.sequence).toBe(2)
    expect(latestRuntimeEvent(received)?.phase).toBe('started')
    expect(runtimeActivity({ events: received, nowMs })).toBe('live')
  })

  it('closes the spinner once the loop emits its own primary closure at the reply step', () => {
    const received = [readStarted, readCompleted, heartbeat, replyStarted, replyDelivered]

    expect(latestRuntimeEvent(received)?.toolName).toBe('chat_reply_delivered')
    expect(runtimeActivity({ events: received, nowMs })).toBe('terminal')
  })

  it('closes it even when every debug frame is lost, which the durable event survives', () => {
    // The worst case for the old design and the point of moving closure off the live stream: a
    // reader that reconnects and refetches sees the persisted primary events only.
    const received = [readStarted, readCompleted, replyDelivered]

    expect(runtimeActivity({ events: received, nowMs })).toBe('terminal')
  })

  it('ends the visible timeline at the reply instead of at the last read tool', () => {
    // The owner's screenshot: the primary trace stopped at "Kalender und E-Mails werden gelesen ·
    // Abgeschlossen". Every reply frame was debug, so the timeline had nothing else to show -
    // and that is true of a model-called reply too, since chat_message_create is classified debug
    // by design. The closure event is what the timeline was missing, on BOTH paths.
    const before = primaryOnly([
      readStarted,
      readCompleted,
      heartbeat,
      replyStarted,
      replyCompleted,
    ])
    expect(latestRuntimeEvent(before)?.toolName).toBe('workspace_read')

    const after = primaryOnly([
      readStarted,
      readCompleted,
      heartbeat,
      replyStarted,
      replyCompleted,
      replyDelivered,
    ])
    expect(latestRuntimeEvent(after)?.toolName).toBe('chat_reply_delivered')
    expect(latestRuntimeEvent(after)?.phase).toBe('completed')
  })
})
