import { describe, expect, it, vi } from 'vitest'
import { DurableActivityQueue } from './queue'
import type { ActivityEventStore, StoredActivityEvent } from './storage'

class MemoryStore implements ActivityEventStore {
  events = new Map<string, StoredActivityEvent>()
  quarantined: Array<{ event: StoredActivityEvent; reason: string }> = []
  async list() {
    return [...this.events.values()]
  }
  async put(event: StoredActivityEvent) {
    this.events.set(event.client_event_id, { ...event })
  }
  async remove(ids: string[]) {
    for (const id of ids) this.events.delete(id)
  }
  async clear() {
    this.events.clear()
    this.quarantined = []
  }
  async quarantine(event: StoredActivityEvent, reason: string) {
    this.events.delete(event.client_event_id)
    this.quarantined.push({ event, reason })
  }
}

function event(id: string): StoredActivityEvent {
  return { client_event_id: id, occurred_at: '2026-09-16T10:00:00.000Z' }
}

const token = (sub: string) => `Bearer head.${btoa(JSON.stringify({ sub }))}.sign`

function queue(store: MemoryStore, send: typeof fetch, person = 'mara') {
  return new DurableActivityQueue({
    store,
    getAuthHeaders: vi.fn().mockResolvedValue({
      'Content-Type': 'application/json',
      Authorization: token(person),
    }),
    send,
    apiBaseUrl: () => 'https://example.test',
    online: () => true,
    warn: vi.fn(),
  })
}

describe('DurableActivityQueue', () => {
  it('restores persisted IDs and sends them unchanged', async () => {
    const store = new MemoryStore()
    store.events.set('stable-id', { ...event('stable-id'), __person: 'mara' })
    const send = vi
      .fn<[RequestInfo | URL, RequestInit?], Promise<Response>>()
      .mockResolvedValue(new Response(null, { status: 201 }))

    await queue(store, send).flush()

    const body = JSON.parse(String(send.mock.calls[0][1]?.body))
    expect(body.events[0]).toEqual(event('stable-id'))
    expect(store.events.size).toBe(0)
  })

  it('quarantines one invalid event and retries its valid neighbor', async () => {
    const store = new MemoryStore()
    const send = vi
      .fn<[RequestInfo | URL, RequestInit?], Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error_code: 'INVALID_BATCH_EVENT', invalid_index: 0 }), {
          status: 400,
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    const activityQueue = queue(store, send)
    activityQueue.enqueue(event('poison'))
    activityQueue.enqueue(event('valid'))

    await activityQueue.flush()

    expect(send).toHaveBeenCalledTimes(2)
    expect(store.quarantined[0]).toMatchObject({ reason: 'invalid_batch_event' })
    const retryBody = JSON.parse(String(send.mock.calls[1][1]?.body))
    expect(retryBody.events.map((item: StoredActivityEvent) => item.client_event_id)).toEqual([
      'valid',
    ])
  })

  it('never sends what another person did, nor what nobody can be named for', async () => {
    const store = new MemoryStore()
    store.events.set('hers', { ...event('hers'), __person: 'mara' })
    store.events.set('nameless', event('nameless'))
    const send = vi.fn<[RequestInfo | URL, RequestInit?], Promise<Response>>().mockResolvedValue(new Response(null, { status: 201 }))
    const activityQueue = queue(store, send, 'ben')
    activityQueue.setPerson('ben')
    activityQueue.enqueue(event('his'))

    await activityQueue.flush()

    expect(send).toHaveBeenCalledOnce()
    const { events } = JSON.parse(String(send.mock.calls[0][1]?.body))
    expect(events).toEqual([event('his')])
    expect(store.events.size).toBe(0)
  })

  it('empties both stores when the session ends, also while a batch is on its way', async () => {
    const store = new MemoryStore()
    await store.quarantine({ ...event('broken'), __person: 'mara' }, 'invalid_batch_event')
    let answer!: (response: Response) => void
    const send = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve }))
    const activityQueue = queue(store, send)
    activityQueue.setPerson('mara')
    activityQueue.enqueue(event('open'))
    const flushed = activityQueue.flush()
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())

    await activityQueue.discard()
    activityQueue.enqueue(event('closing view'))
    answer(new Response(null, { status: 500 }))
    await flushed

    expect([store.events.size, store.quarantined.length]).toEqual([0, 0])
  })
})
