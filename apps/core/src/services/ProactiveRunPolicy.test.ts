import { describe, expect, it, vi } from 'vitest'
import { proactiveChatPreparationDeadlineAt, proactiveFallbackDeadlineAt, proactiveProviderCallTimeoutMs, proactiveQueueWaitExempt } from './ProactiveRunPolicy'

describe('B duration policy; Chat retains its deadlines', () => {
  it('returns no B deadline even when a runtime deadline is supplied', () => {
    expect(proactiveChatPreparationDeadlineAt({}, 1000, 2000, 60_000)).toBeNull()
    expect(proactiveFallbackDeadlineAt({}, 1000, 300_000)).toBeNull()
    expect(proactiveProviderCallTimeoutMs()).toBe(600_000)
  })
  it('matches the previous Chat formula exactly', () => {
    for (const started of [0, 1730000000000]) for (const deadline of [null, started + 100, started + 900_000]) {
      expect(proactiveChatPreparationDeadlineAt(null, started, deadline, 60_000))
        .toBe(Math.min(started + 60_000, deadline ?? Infinity))
      expect(proactiveFallbackDeadlineAt(null, started, 300_000)).toBe(started + 300_000)
    }
  })
  it('uses one scoped settings SELECT and rejects absent or malformed settings', async () => {
    const db: any = { selectFrom: vi.fn(() => db), select: vi.fn(() => db), where: vi.fn(() => db), executeTakeFirst: vi.fn() }
    for (const value of [null, {}, { thread_id: 'thread' }, { schema: 'invalid', thread_id: 'thread', agent_id: 'agent', session_id: 'session' }]) {
      db.executeTakeFirst.mockResolvedValue(value ? { user_id: 'owner', value } : undefined)
      expect(await proactiveQueueWaitExempt(db, 'tenant', 'thread')).toBe(false)
    }
    db.executeTakeFirst.mockResolvedValue({ user_id: 'owner', value: { schema: 'sara.proactive.settings.v2', thread_id: 'thread', agent_id: 'agent', session_id: 'session' } })
    expect(await proactiveQueueWaitExempt(db, 'tenant', 'thread')).toBe(true)
    expect(db.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant')
    expect(db.where).toHaveBeenCalledWith('key', '=', 'sara.proactive')
    expect(db.executeTakeFirst).toHaveBeenCalledTimes(5)
    expect(db.selectFrom).toHaveBeenCalledTimes(5)
    const predicate = db.where.mock.calls.find((args: unknown[]) => args.length === 1)![0]
    expect(predicate.toOperationNode().parameters.map((node: any) => node.value)).toEqual(['thread'])
  })
})
