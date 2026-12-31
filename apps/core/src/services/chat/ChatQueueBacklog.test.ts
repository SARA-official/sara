import { describe, expect, it, vi } from 'vitest'

import {
  CHAT_WORKER_SLOT_WAIT_MESSAGE_KEY,
  chatQueueWaitEventDraft,
  readChatQueueBacklog,
  turnsAheadOf,
  type ChatQueueBacklog,
} from './ChatQueueBacklog'

function queueReporting(counts: Record<string, number | string>) {
  return { getJobCounts: vi.fn(async () => counts) } as unknown as Parameters<
    typeof readChatQueueBacklog
  >[0]
}

describe('readChatQueueBacklog', () => {
  it('reports a turn as unblocked while a slot is still free', async () => {
    const backlog = await readChatQueueBacklog(queueReporting({ active: 1, waiting: 0 }), 2)

    expect(backlog).toEqual({
      activeRuns: 1,
      waitingTurns: 0,
      workerSlots: 2,
      blocked: false,
    })
  })

  it('reports a turn as blocked exactly when every slot is taken, not one turn later', async () => {
    // The boundary is the whole point. The measured cliff was at 2 active on a 2-slot worker: all
    // 14 jobs enqueued with 2 already running waited, and none of the 234 enqueued with 0 or 1 did.
    // A `>` here instead of `>=` would call the first genuinely blocked turn healthy and report the
    // wait only from the fourth turn on — which is the bug this whole change exists to remove.
    const atCapacity = await readChatQueueBacklog(queueReporting({ active: 2, waiting: 1 }), 2)
    const underCapacity = await readChatQueueBacklog(queueReporting({ active: 1, waiting: 0 }), 2)

    expect(atCapacity?.blocked).toBe(true)
    expect(underCapacity?.blocked).toBe(false)
  })

  it('scales the boundary with the slot count rather than hard-coding two', async () => {
    // If the limit is ever raised, "blocked" must follow it. A test that only ever exercised a
    // 2-slot worker would keep passing against an implementation with `2` baked in.
    const fourSlots = await readChatQueueBacklog(queueReporting({ active: 3, waiting: 0 }), 4)
    const oneSlot = await readChatQueueBacklog(queueReporting({ active: 1, waiting: 0 }), 1)

    expect(fourSlots?.blocked).toBe(false)
    expect(oneSlot?.blocked).toBe(true)
  })

  it('reads counts that arrive as strings, because BullMQ returns them that way', async () => {
    const backlog = await readChatQueueBacklog(queueReporting({ active: '2', waiting: '3' }), 2)

    expect(backlog).toMatchObject({ activeRuns: 2, waitingTurns: 3, blocked: true })
  })

  it('gives up rather than holding a chat stream open when the queue read hangs', async () => {
    // ioredis queues commands instead of failing them, so an unreachable Redis makes this pend
    // rather than reject. One caller is inside the SSE response: an unbounded read would hold a
    // stream open in order to describe a delay, which is the defect, caused by the instrument.
    const queue = {
      getJobCounts: vi.fn(() => new Promise(() => {})),
    } as unknown as Parameters<typeof readChatQueueBacklog>[0]

    const started = Date.now()
    await expect(readChatQueueBacklog(queue, 2, 25)).resolves.toBeNull()
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('returns null rather than throwing when the queue cannot be read', async () => {
    // The caller is on a dispatch path that has already succeeded. Failing a turn because we could
    // not describe it would be strictly worse than not describing it.
    const queue = {
      getJobCounts: vi.fn(async () => {
        throw new Error('redis unavailable')
      }),
    } as unknown as Parameters<typeof readChatQueueBacklog>[0]

    await expect(readChatQueueBacklog(queue, 2)).resolves.toBeNull()
  })
})

describe('turnsAheadOf', () => {
  it('is zero when nothing is in the way', () => {
    expect(turnsAheadOf({ activeRuns: 1, waitingTurns: 0, workerSlots: 2, blocked: false })).toBe(0)
  })

  it('counts at least one whole turn once the worker is full', () => {
    // The cost of being blocked is never a fraction of a turn: the slot frees only when a turn
    // finishes. Reporting 0 for a blocked turn would restate the defect.
    expect(turnsAheadOf({ activeRuns: 2, waitingTurns: 0, workerSlots: 2, blocked: true })).toBe(1)
    expect(turnsAheadOf({ activeRuns: 2, waitingTurns: 1, workerSlots: 2, blocked: true })).toBe(1)
  })

  it('grows a turn at a time as the backlog fills, matching the measured staircase', () => {
    // Controlled measurement, BullMQ 5.67.2, 2 slots, 3 s turns: waits were
    // [~0, ~0, 3020, 3020, 6038, 6038] — one further turn of waiting per full slot-group.
    expect(turnsAheadOf({ activeRuns: 2, waitingTurns: 3, workerSlots: 2, blocked: true })).toBe(2)
    expect(turnsAheadOf({ activeRuns: 2, waitingTurns: 5, workerSlots: 2, blocked: true })).toBe(3)
  })
})

describe('chatQueueWaitEventDraft', () => {
  const IDS = {
    tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    turnId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    eventId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  }

  function draftFor(backlog: ChatQueueBacklog | null) {
    return chatQueueWaitEventDraft({ ...IDS, backlog })
  }

  it('records nothing when the turn can start straight away', () => {
    // A durable row per turn on a healthy queue would be noise, and noise is what made the real
    // signal unfindable in the first place.
    expect(draftFor({ activeRuns: 1, waitingTurns: 0, workerSlots: 2, blocked: false })).toBeNull()
  })

  it('records nothing when the backlog could not be read', () => {
    // Best-effort: an unreadable queue must not be reported as a wait that did not happen.
    expect(draftFor(null)).toBeNull()
  })

  it('records a queued session.waiting event when every slot is taken', () => {
    const draft = draftFor({ activeRuns: 2, waitingTurns: 1, workerSlots: 2, blocked: true })

    expect(draft).toMatchObject({
      type: 'session.waiting',
      tenant_id: IDS.tenantId,
      session_id: IDS.sessionId,
      // There is no run yet — that is precisely the state being recorded.
      run_id: null,
      payload_json: {
        status_key: 'queued',
        state: 'queued_behind_active_runs',
      },
    })
  })

  it('names a catalogue key and never an assembled sentence', () => {
    // CHAT-011: deterministic infrastructure may enforce lifecycle constraints but must not write
    // assistant-facing prose. The runtime states the fact; the client owns the wording.
    const draft = draftFor({ activeRuns: 2, waitingTurns: 3, workerSlots: 2, blocked: true })
    const reason = draft?.payload_json.reason

    expect(reason?.message_key).toBe(CHAT_WORKER_SLOT_WAIT_MESSAGE_KEY)
    expect(reason?.params).toEqual({ active_runs: 2, worker_slots: 2, turns_ahead: 2 })
    // Every value is a number or an id, so nothing here can become a sentence.
    for (const value of Object.values(reason?.params ?? {})) {
      expect(typeof value).toBe('number')
    }
  })

  it('carries the counts that distinguish this wait from a slow model', () => {
    // The whole defect was that "queued" carried no magnitude. A draft without the counts would
    // reproduce it in a durable row.
    const draft = draftFor({ activeRuns: 2, waitingTurns: 5, workerSlots: 2, blocked: true })

    expect(draft?.payload_json.reason.params).toMatchObject({ turns_ahead: 3 })
  })
})
