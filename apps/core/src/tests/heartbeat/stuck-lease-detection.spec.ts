import { describe, it, expect, vi } from 'vitest'
import { HeartbeatHealthStore } from '../../heartbeat/healthStore'

interface QueryBuilderStub {
  select(...args: unknown[]): QueryBuilderStub
  where(...args: unknown[]): QueryBuilderStub
  executeTakeFirst(): Promise<{ count: number }>
}

describe('Heartbeat stuck lease detection', () => {
  it('returns per-lane stuck lease counts', async () => {
    const executeTakeFirst = vi
      .fn()
      .mockResolvedValueOnce({ count: 3 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 4 })
      .mockResolvedValueOnce({ count: 2 })

    const queryBuilder: QueryBuilderStub = {
      select: vi.fn(() => queryBuilder),
      where: vi.fn(() => queryBuilder),
      executeTakeFirst,
    }

    const db: any = {
      selectFrom: vi.fn(() => queryBuilder),
    }

    const store = new HeartbeatHealthStore(db)
    const counts = await store.getStuckLeaseCounts(60)

    expect(counts).toEqual({
      connector_fetch: 3,
      email_spam_scan: 1,
      email_gate: 4,
      email_enrich: 2,
      feed_materialize: 0,
      activity_aggregate: 0,
    })
    expect(db.selectFrom).toHaveBeenCalledTimes(6)
    expect(executeTakeFirst).toHaveBeenCalledTimes(6)
  })
})
