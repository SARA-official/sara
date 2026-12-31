import { describe, expect, it, vi } from 'vitest'

import {
  InMemoryAtomicUnitReviewActionTokenStore,
  RedisAtomicUnitReviewActionTokenStore,
  type AtomicUnitReviewRedisClient,
} from './AtomicUnitReviewActionTokenStore'

describe('AtomicUnitReviewActionTokenStore', () => {
  it('expires in-memory action payloads without exposing their contents in the token', async () => {
    let now = new Date('2026-07-15T12:00:00.000Z')
    const store = new InMemoryAtomicUnitReviewActionTokenStore(() => now)
    const token = await store.issue('{"target":"private-id"}', 30)

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(token).not.toContain('private-id')
    expect(await store.read(token)).toBe('{"target":"private-id"}')
    now = new Date('2026-07-15T12:00:31.000Z')
    expect(await store.read(token)).toBeNull()
  })

  it('uses a hashed Redis key, NX allocation and server-side expiry', async () => {
    const set = vi.fn<
      Parameters<AtomicUnitReviewRedisClient['set']>,
      ReturnType<AtomicUnitReviewRedisClient['set']>
    >(async () => 'OK')
    const redis = {
      set,
      get: vi.fn(async () => '{"payload":true}'),
      del: vi.fn(async () => 1),
    }
    const store = new RedisAtomicUnitReviewActionTokenStore(redis)
    const token = await store.issue('{"payload":true}', 60)

    expect(redis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^sara:review-center:atomic-unit-action:v1:[a-f0-9]{64}$/),
      '{"payload":true}',
      'EX',
      60,
      'NX'
    )
    expect(set.mock.calls[0]?.[0]).not.toContain(token)
    expect(await store.read(token)).toBe('{"payload":true}')
  })
})
