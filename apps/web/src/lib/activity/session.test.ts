import { describe, expect, it } from 'vitest'
import { ActivitySessionManager, SESSION_INACTIVE_GAP_MS } from './session'

class MemoryStorage {
  readonly values = new Map<string, string>()
  getItem(key: string) {
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.values.set(key, value)
  }
}

describe('ActivitySessionManager', () => {
  it('keeps a session below the inactivity boundary and rolls it at the boundary', () => {
    const storage = new MemoryStorage()
    let nextId = 0
    const manager = new ActivitySessionManager(storage, () => `session-${++nextId}`)

    const first = manager.ensure(1_000)
    expect(manager.markActivity(1_000 + SESSION_INACTIVE_GAP_MS - 1)).toBeNull()
    const rollover = manager.markActivity(1_000 + SESSION_INACTIVE_GAP_MS * 2)

    expect(rollover?.previous.id).toBe(first.id)
    expect(rollover?.next.id).toBe('session-2')
  })

  it('persists whether a session start has already been announced', () => {
    const storage = new MemoryStorage()
    const manager = new ActivitySessionManager(storage, () => 'session-1')
    manager.markAnnounced('session-1')
    expect(manager.isAnnounced('session-1')).toBe(true)
  })
})
