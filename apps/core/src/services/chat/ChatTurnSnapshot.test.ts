import { describe, expect, it, vi } from 'vitest'

import {
  chatRunTerminalStateKey,
  getChatTurnSnapshotScope,
  peekChatTurnSnapshot,
  readChatTurnSnapshot,
  readChatTurnStableSnapshot,
  refreshChatTurnSnapshot,
  runWithChatTurnSnapshot,
  writeChatTurnSnapshot,
} from './ChatTurnSnapshot'

const scope = { tenantId: 'tenant-1', threadId: 'thread-1', turnId: 'turn-1', sessionId: 'session-1' }

describe('ChatTurnSnapshot', () => {
  it('reads one value once per turn and shares it across callers', async () => {
    const fetch = vi.fn(async () => ({ id: 'session-1' }))
    const [first, second] = await runWithChatTurnSnapshot(scope, () => Promise.all([
      readChatTurnSnapshot('chat:session:tenant-1:session-1', fetch),
      readChatTurnSnapshot('chat:session:tenant-1:session-1', fetch),
    ]))
    expect(first).toEqual({ id: 'session-1' })
    expect(second).toBe(first)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('remembers nothing outside a turn', async () => {
    const fetch = vi.fn(async () => 'value')
    expect(getChatTurnSnapshotScope()).toBeNull()
    await readChatTurnSnapshot('any-key', fetch)
    await readChatTurnSnapshot('any-key', fetch)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('carries a value the turn changed and exposes it to later readers', async () => {
    await runWithChatTurnSnapshot(scope, async () => {
      const key = chatRunTerminalStateKey('tenant-1', 'run-1')
      writeChatTurnSnapshot(key, { decision_state_after: 'completed', stop_reason: null })
      expect(await peekChatTurnSnapshot(key)).toEqual({ decision_state_after: 'completed', stop_reason: null })
      const fetch = vi.fn(async () => 'should not run')
      expect(await readChatTurnSnapshot(key, fetch)).toEqual({ decision_state_after: 'completed', stop_reason: null })
      expect(fetch).not.toHaveBeenCalled()
    })
  })

  it('reads every value fresh again after a phase boundary', async () => {
    const fetch = vi.fn(async () => 'value')
    await runWithChatTurnSnapshot(scope, async () => {
      await readChatTurnSnapshot('key', fetch)
      refreshChatTurnSnapshot()
      await readChatTurnSnapshot('key', fetch)
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not let a failed read poison a later phase', async () => {
    const failing = vi.fn(async () => { throw new Error('boom') })
    const healthy = vi.fn(async () => 'ok')
    await runWithChatTurnSnapshot(scope, async () => {
      await expect(readChatTurnSnapshot('key', failing)).rejects.toThrow('boom')
      expect(await readChatTurnSnapshot('key', healthy)).toBe('ok')
    })
    expect(failing).toHaveBeenCalledTimes(1)
    expect(healthy).toHaveBeenCalledTimes(1)
  })

  it('keeps independent keys independent', async () => {
    const fetch = vi.fn(async (value: string) => value)
    await runWithChatTurnSnapshot(scope, async () => {
      expect(await readChatTurnSnapshot('a', () => fetch('a'))).toBe('a')
      expect(await readChatTurnSnapshot('b', () => fetch('b'))).toBe('b')
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps a turn identity across a phase boundary', async () => {
    const fetch = vi.fn(async () => ({ id: 'thread-1' }))
    await runWithChatTurnSnapshot(scope, async () => {
      expect(await readChatTurnStableSnapshot('chat:thread_row:t:t-1', fetch)).toEqual({ id: 'thread-1' })
      refreshChatTurnSnapshot()
      expect(await readChatTurnStableSnapshot('chat:thread_row:t:t-1', fetch)).toEqual({ id: 'thread-1' })
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('drops a failed turn identity instead of failing every later phase', async () => {
    const failing = vi.fn(async () => { throw new Error('boom') })
    const healthy = vi.fn(async () => 'ok')
    await runWithChatTurnSnapshot(scope, async () => {
      await expect(readChatTurnStableSnapshot('key', failing)).rejects.toThrow('boom')
      expect(await readChatTurnStableSnapshot('key', healthy)).toBe('ok')
    })
  })

  it('reports the scope of the running turn', async () => {
    expect(await runWithChatTurnSnapshot(scope, async () => getChatTurnSnapshotScope())).toEqual(scope)
  })
})