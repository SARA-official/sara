import { describe, expect, it, vi } from 'vitest'

import {
  ChatPhaseRealtimeHub,
  isChatPhaseRealtimeEvent,
  type ChatPhaseRealtimeEvent,
} from './ChatPhaseRealtimeService'

const scope = {
  tenantId: 'tenant-1',
  threadId: 'thread-1',
  sessionId: 'session-1',
  chatTurnId: 'turn-1',
  sourceMessageId: 'message-1',
}

function event(overrides: Partial<ChatPhaseRealtimeEvent> = {}): ChatPhaseRealtimeEvent {
  return {
    tenantId: 'tenant-1',
    threadId: 'thread-1',
    sessionId: 'session-1',
    chatTurnId: 'turn-1',
    sourceMessageId: 'message-1',
    eventId: 'event-1',
    toolName: 'chat_context_sources',
    progressKey: 'chat_context_sources',
    label: null,
    detail: null,
    statusMessage: null,
    preflight: false,
    phase: 'started',
    status: 'running',
    createdAt: '2026-12-19T22:00:00.000Z',
    ...overrides,
  }
}

describe('chat phase realtime hub', () => {
  it('validates hints and rejects malformed events without emitting', () => {
    expect(isChatPhaseRealtimeEvent(event())).toBe(true)
    const hub = new ChatPhaseRealtimeHub()
    const listener = vi.fn()
    hub.subscribe(scope, listener)
    expect(hub.publish(event({ eventId: '' }))).toBe(false)
    expect(hub.publish(event({ createdAt: 'not-a-date' }))).toBe(false)
    expect(hub.publish(event({ phase: 'bogus' as never }))).toBe(false)
    expect(listener).not.toHaveBeenCalled()
  })

  it('delivers an event only to the exact tenant, turn, thread and session', () => {
    const hub = new ChatPhaseRealtimeHub()
    const exact = vi.fn()
    const otherTenant = vi.fn()
    const otherTurn = vi.fn()
    const otherThread = vi.fn()
    const otherSession = vi.fn()
    hub.subscribe(scope, exact)
    hub.subscribe({ ...scope, tenantId: 'tenant-2' }, otherTenant)
    hub.subscribe({ ...scope, chatTurnId: 'turn-2' }, otherTurn)
    hub.subscribe({ ...scope, threadId: 'thread-2' }, otherThread)
    hub.subscribe({ ...scope, sessionId: 'session-2' }, otherSession)
    expect(hub.publish(event())).toBe(true)
    expect(exact).toHaveBeenCalledOnce()
    expect(otherTenant).not.toHaveBeenCalled()
    expect(otherTurn).not.toHaveBeenCalled()
    expect(otherThread).not.toHaveBeenCalled()
    expect(otherSession).not.toHaveBeenCalled()
  })

  it('replays the latest live phase to a reconnect and ignores an older replay', () => {
    const now = Date.now()
    const hub = new ChatPhaseRealtimeHub()
    hub.publish(event({ eventId: 'e1', toolName: 'chat_context_sources',
      createdAt: new Date(now).toISOString() }))
    hub.publish(event({ eventId: 'e2', toolName: 'chat_context_memory',
      createdAt: new Date(now + 1000).toISOString() }))
    // A delayed notification from the older phase must not roll the cached phase back.
    hub.publish(event({ eventId: 'e1-old', toolName: 'chat_context_sources',
      createdAt: new Date(now - 1000).toISOString() }))
    const reconnect = vi.fn()
    hub.subscribe(scope, reconnect)
    expect(reconnect).toHaveBeenCalledOnce()
    expect(reconnect.mock.calls[0]![0]).toMatchObject({
      eventId: 'e2', toolName: 'chat_context_memory',
    })
  })

  it('does not replay a phase of a different source message', () => {
    const hub = new ChatPhaseRealtimeHub()
    hub.publish(event({ sourceMessageId: 'other-message' }))
    const listener = vi.fn()
    hub.subscribe(scope, listener)
    expect(listener).not.toHaveBeenCalled()
  })
})

it('replays only for the actor even without a source ID and expires orphaned reads', () => {
  vi.useFakeTimers()
  try {
    const hub = new ChatPhaseRealtimeHub(100)
    const read = event({ read: { userId: 'actor', runId: 'run', number: 1 }, createdAt: new Date().toISOString() })
    const actor = { ...scope, userId: 'actor', sourceMessageId: null }
    const replay = (target = actor) => {
      const events: ChatPhaseRealtimeEvent[] = []
      hub.subscribe(target, e => events.push(e))()
      return events.filter(e => e.read)
    }
    hub.publish(read)
    expect(replay()).toEqual([read])
    expect(replay({ ...actor, userId: 'other' })).toEqual([])
    vi.advanceTimersByTime(101)
    expect(replay()).toEqual([])
    hub.publish({ ...read, createdAt: new Date().toISOString() })
    expect(replay()).toHaveLength(1)
    hub.publish(event({ toolName: 'chat_message_create', createdAt: new Date().toISOString() }))
    expect(replay()).toEqual([])
  } finally { vi.useRealTimers() }
})
