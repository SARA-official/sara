import { beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => void>(), query: vi.fn(), end: vi.fn().mockResolvedValue(undefined) }))
vi.mock('pg', () => ({ Client: class {
  on(event: string, handler: (...args: any[]) => void) { fake.handlers.set(event, handler) }
  connect = vi.fn().mockResolvedValue(undefined)
  query = fake.query
  end = fake.end
} }))
vi.mock('../../config/env-loader', () => ({ loadEnv: () => ({ DATABASE_URL: 'postgres://unit:unit@127.0.0.1:1/unit' }) }))

import { CHAT_MESSAGE_WAKE_CHANNEL, listenForChatMessageWake } from './ChatMessageWakeListener'

describe('ChatMessageWakeListener exact receipt wake', () => {
  beforeEach(() => { fake.handlers.clear(); fake.query.mockReset(); fake.end.mockClear() })
  it('ignores other message and tenant hints for a one-shot receipt while ordinary streams retain broad hints', async () => {
    const scope = { tenant_id: 'tenant', thread_id: 'thread', chat_turn_id: 'turn' }
    const receipt = await listenForChatMessageWake({ ...scope, message_id: 'source-user-message' })
    const stream = await listenForChatMessageWake(scope)
    expect(receipt.ready).toBe(true)
    const notify = (payload: object) => fake.handlers.get('notification')!({ channel: CHAT_MESSAGE_WAKE_CHANNEL, payload: JSON.stringify(payload) })
    try {
      const waiting = receipt.wait(receipt.version, 1000)
      notify({ ...scope, message_id: 'progress-message' })
      notify({ ...scope, tenant_id: 'other-tenant', message_id: 'source-user-message' })
      expect(receipt.version).toBe(0)
      expect(stream.version).toBe(1)
      notify({ ...scope, message_id: 'source-user-message' })
      await waiting
      expect(receipt.version).toBe(1)
      expect(stream.version).toBe(2)
      expect(fake.query).toHaveBeenCalledOnce()
      expect(fake.query).toHaveBeenCalledWith(`LISTEN ${CHAT_MESSAGE_WAKE_CHANNEL}`)
    } finally { receipt.close(); stream.close() }
    expect(fake.end).toHaveBeenCalledOnce()
  })
  it('wakes matching stream progress immediately while excluding receipts and other scopes', async () => {
    const scope = { tenant_id: 'tenant', thread_id: 'thread', chat_turn_id: 'turn' }
    const receipt = await listenForChatMessageWake({ ...scope, message_id: 'source-user-message' })
    const stream = await listenForChatMessageWake({ ...scope, session_id: 'session', run_id: 'run' })
    const notify = (patch: Record<string, unknown> = {}) => fake.handlers.get('notification')!({
      channel: CHAT_MESSAGE_WAKE_CHANNEL,
      payload: JSON.stringify({ event_type: 'chat.progress', tenant_id: 'tenant', thread_id: 'thread',
        session_id: 'session', run_id: 'run', ...patch }),
    })
    try {
      for (const patch of [{ tenant_id: 'other' }, { thread_id: 'other' },
        { session_id: 'other' }, { run_id: 'other' }]) notify(patch)
      expect(stream.version).toBe(0)
      const waiting = stream.wait(stream.version, 45_000)
      notify()
      await waiting
      expect(stream.version).toBe(1)
      expect(receipt.version).toBe(0)
    } finally { receipt.close(); stream.close() }
    expect(fake.end).toHaveBeenCalledOnce()
  })

  it('exposes failed LISTEN setup so a receipt consumer cannot blindly wait', async () => {
    fake.query.mockRejectedValueOnce(new Error('LISTEN unavailable'))
    const receipt = await listenForChatMessageWake({ tenant_id: 'tenant', thread_id: 'thread', chat_turn_id: 'turn', message_id: 'source' })
    expect(receipt.ready).toBe(false)
    receipt.close()
    expect(fake.end).toHaveBeenCalledOnce()
  })

  it('releases an existing one-shot wait immediately when the listener disconnects', async () => {
    const receipt = await listenForChatMessageWake({ tenant_id: 'tenant', thread_id: 'thread', chat_turn_id: 'turn', message_id: 'source' })
    const waiting = receipt.wait(receipt.version, 45000)
    fake.handlers.get('error')!(new Error('connection lost'))
    await waiting
    expect(receipt.ready).toBe(false)
    receipt.close()
  })

})
