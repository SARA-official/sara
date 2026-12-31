import { describe, expect, it, vi } from 'vitest'
import { RuntimeConfigurationEpochCache, type RuntimeEpochSnapshot } from './RuntimeConfigurationEpochCache'

const input = { database: {}, tenantId: 'tenant-a', actorKey: 'actor-a', scope: 'model' as const }
const snapshot = (epoch = '1', validUntil: number | null = null): RuntimeEpochSnapshot =>
  ({ revision: epoch, epochs: [epoch], validUntil })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('authoritative runtime epochs with commit invalidation', () => {
  it('reuses an actor snapshot across requests with zero warm SQL and separates scopes', async () => {
    const read = vi.fn(async () => snapshot())
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const first = await cache.get(input)
    expect(await cache.get({ ...input })).toBe(first)
    expect(read).toHaveBeenCalledTimes(1)
    await cache.get({ ...input, actorKey: 'actor-b' })
    await cache.get({ ...input, tenantId: 'tenant-b' })
    await cache.get({ ...input, database: {} })
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('treats hints only as invalidation and reads actual counters after a scoped change', async () => {
    let value = snapshot()
    const read = vi.fn(async () => value)
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const first = await cache.get(input)
    cache.invalidate('other-tenant', 'config')
    expect(await cache.get(input)).toBe(first)
    value = snapshot('2')
    cache.invalidate(input.tenantId, 'config')
    expect(await cache.get(input)).not.toBe(first)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not invalidate configuration for unrelated private DATA changes', async () => {
    let value = snapshot()
    const read = vi.fn(async () => value)
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const model = await cache.get(input)
    const data = { ...input, scope: 'chat_user_context' as const }
    const before = await cache.get(data)
    value = snapshot('2')
    cache.invalidate(input.tenantId, 'user')
    expect(await cache.get(input)).toBe(model)
    expect(await cache.get(data)).not.toBe(before)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('reads the database while disconnected and does not reuse a pre-reconnect snapshot', async () => {
    let value = snapshot()
    const read = vi.fn(async () => value)
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const first = await cache.get(input)
    cache.transportChanged(false)
    value = snapshot('2') // A change was missed while disconnected.
    expect(await cache.get(input)).not.toBe(first)
    await cache.get(input)
    expect(read).toHaveBeenCalledTimes(3)
    cache.transportReady()
    await cache.get(input)
    await cache.get(input)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('does not install an in-flight snapshot invalidated by a commit', async () => {
    const pending = deferred<RuntimeEpochSnapshot>()
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(snapshot('2'))
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const first = cache.get(input)
    cache.invalidate(input.tenantId, 'config')
    pending.resolve(snapshot())
    await first
    await cache.get(input)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('forces an authoritative post-loader read even before its notification is delivered', async () => {
    let value = snapshot()
    const read = vi.fn(async () => value)
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const before = await cache.get(input)
    value = snapshot('2') // Seeding committed; LISTEN delivery is still pending.
    expect(await cache.get(input, true)).not.toBe(before)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('invalidates at the next pricing or unit validity boundary without polling', async () => {
    let now = 100
    const read = vi.fn().mockResolvedValueOnce(snapshot('1', 200)).mockResolvedValue(snapshot('1', 300))
    const cache = new RuntimeConfigurationEpochCache(read, () => now)
    cache.transportReady()
    await cache.get(input)
    now = 199; await cache.get(input)
    expect(read).toHaveBeenCalledTimes(1)
    now = 200; await cache.get(input)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('never serves an old pointer after an authoritative read fails', async () => {
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockRejectedValueOnce(new Error('DB_UNAVAILABLE'))
      .mockResolvedValue(snapshot('2'))
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const before = await cache.get(input)
    await expect(cache.get(input, true)).rejects.toThrow('DB_UNAVAILABLE')
    expect(await cache.get(input)).not.toBe(before)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('keeps persisted revisions identical across process-local listener histories', async () => {
    const read = vi.fn(async () => snapshot('7'))
    const first = new RuntimeConfigurationEpochCache(read)
    const second = new RuntimeConfigurationEpochCache(read)
    first.transportReady(); second.transportChanged(false); second.transportReady()
    second.invalidate(input.tenantId, 'config')
    expect(await first.get(input)).toBe(await second.get(input))
  })

  it('does not overwrite a newer counter with an earlier concurrent SQL snapshot', async () => {
    const early = deferred<RuntimeEpochSnapshot>()
    const read = vi.fn().mockReturnValueOnce(early.promise).mockResolvedValue(snapshot('2'))
    const cache = new RuntimeConfigurationEpochCache(read)
    cache.transportReady()
    const first = cache.get(input)
    const newer = await cache.get(input, true)
    early.resolve(snapshot())
    await first
    expect(await cache.get(input)).toBe(newer)
    expect(read).toHaveBeenCalledTimes(2)
  })
})
