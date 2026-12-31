import { describe, expect, it, vi } from 'vitest'
import {
  ExpectedOutcomeError,
  SERIALIZATION_CONFLICT_JITTER_MS,
  SERIALIZATION_CONFLICT_MAX_RETRIES,
  SerializationConflictExhaustedError,
  classifyExpectedOutcome,
  expectedOutcomeCounterKey,
  incrementOutcomeCounter,
  readOutcomeCounters,
  runWithExpectedOutcomes,
  serializationJitterMs,
} from './expectedOutcomes'

class NoResultError extends Error {
  constructor() {
    super('no result')
    this.name = 'NoResultError'
  }
}
const pgError = (code: string, message = 'boom') => Object.assign(new Error(message), { code })

describe('classifyExpectedOutcome', () => {
  it('recognises the three expected classes and nothing else', () => {
    expect(classifyExpectedOutcome(new NoResultError())).toBe('no_match')
    expect(classifyExpectedOutcome(new Error('no result'))).toBe('no_match')
    expect(classifyExpectedOutcome(new ExpectedOutcomeError('tenant_locked', 'x'))).toBe(
      'tenant_locked'
    )
    expect(classifyExpectedOutcome(Object.assign(new Error('x'), { code: 'TENANT_LOCKED' }))).toBe(
      'tenant_locked'
    )
    expect(classifyExpectedOutcome(new Error('The tenant is locked for processing'))).toBe(
      'tenant_locked'
    )
    expect(classifyExpectedOutcome(pgError('40001'))).toBe('serialization_conflict')
    expect(
      classifyExpectedOutcome(
        new Error('could not serialize access due to read/write dependencies among transactions')
      )
    ).toBe('serialization_conflict')
    expect(
      classifyExpectedOutcome(new Error('Retryable PostgreSQL concurrency conflict (40001).'))
    ).toBe('serialization_conflict')
    expect(classifyExpectedOutcome(pgError('23505', 'duplicate key'))).toBeNull()
    expect(classifyExpectedOutcome(pgError('40P01', 'deadlock detected'))).toBeNull()
    expect(classifyExpectedOutcome(new Error('Asset extraction failed'))).toBeNull()
  })

  it('looks through the cause chain, and never re-classifies an exhausted conflict', () => {
    expect(classifyExpectedOutcome(new Error('wrapper', { cause: pgError('40001') }))).toBe(
      'serialization_conflict'
    )
    expect(
      classifyExpectedOutcome(new SerializationConflictExhaustedError(3, pgError('40001')))
    ).toBeNull()
  })
})

describe('runWithExpectedOutcomes', () => {
  const noSleep = () => Promise.resolve()

  it('returns the value of a successful run untouched', async () => {
    const record = vi.fn()
    await expect(runWithExpectedOutcomes(async () => 7, { queueName: 'q', record })).resolves.toBe(
      7
    )
    expect(record).not.toHaveBeenCalled()
  })

  it('completes the job for no match and tenant locked, and counts them', async () => {
    const record = vi.fn()
    const noMatch = await runWithExpectedOutcomes(
      async () => {
        throw new NoResultError()
      },
      { queueName: 'queue.demo.heartbeat.prepared', record }
    )
    expect(noMatch).toEqual({ expected_outcome: 'no_match', message: 'no result' })
    const locked = await runWithExpectedOutcomes(
      async () => {
        throw new ExpectedOutcomeError('tenant_locked', 'tenant locked')
      },
      { queueName: 'q', record }
    )
    expect(locked).toMatchObject({ expected_outcome: 'tenant_locked' })
    expect(record).toHaveBeenNthCalledWith(1, 'queue.demo.heartbeat.prepared', 'no_match')
    expect(record).toHaveBeenNthCalledWith(2, 'q', 'tenant_locked')
  })

  it('retries a 40001 at most 3 times with jitter, then fails with reason and counter', async () => {
    let calls = 0
    const sleeps: number[] = []
    const record = vi.fn()
    const failure = await runWithExpectedOutcomes(
      async () => {
        calls += 1
        throw pgError('40001', 'could not serialize access')
      },
      { queueName: 'q', record, sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 }
    ).catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(SerializationConflictExhaustedError)
    expect(calls).toBe(1 + SERIALIZATION_CONFLICT_MAX_RETRIES)
    expect(sleeps).toHaveLength(SERIALIZATION_CONFLICT_MAX_RETRIES)
    for (const ms of sleeps) {
      expect(ms).toBeGreaterThanOrEqual(SERIALIZATION_CONFLICT_JITTER_MS.min)
      expect(ms).toBeLessThanOrEqual(SERIALIZATION_CONFLICT_JITTER_MS.max)
    }
    expect((failure as Error).message).toMatch(
      /SERIALIZATION_CONFLICT_EXHAUSTED.*40001.*after 3 in-process retries \(limit 3\)/u
    )
    expect(record.mock.calls.map((c) => c[1])).toEqual([
      'serialization_conflict_retried',
      'serialization_conflict_retried',
      'serialization_conflict_retried',
      'serialization_conflict_exhausted',
    ])
  })

  it('heals a conflict that goes away inside the limit', async () => {
    let calls = 0
    const result = await runWithExpectedOutcomes(
      async () => {
        calls += 1
        if (calls < 3) throw pgError('40001')
        return 'ok'
      },
      { queueName: 'q', sleep: noSleep }
    )
    expect(result).toBe('ok')
    expect(calls).toBe(3)
  })

  it('rethrows unclassified errors unchanged so real failures stay in the failed store', async () => {
    const real = new Error('Asset extraction failed')
    await expect(
      runWithExpectedOutcomes(
        async () => {
          throw real
        },
        { queueName: 'q', sleep: noSleep }
      )
    ).rejects.toBe(real)
  })

  it('never lets a broken counter fail the job', async () => {
    const result = await runWithExpectedOutcomes(
      async () => {
        throw new NoResultError()
      },
      {
        queueName: 'q',
        record: async () => {
          throw new Error('redis down')
        },
      }
    )
    expect(result).toMatchObject({ expected_outcome: 'no_match' })
  })
})

describe('jitter and counters', () => {
  it('stays inside the visible limits for every attempt', () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      for (const r of [0, 0.5, 0.999]) {
        const ms = serializationJitterMs(attempt, () => r)
        expect(ms).toBeGreaterThanOrEqual(SERIALIZATION_CONFLICT_JITTER_MS.min)
        expect(ms).toBeLessThanOrEqual(SERIALIZATION_CONFLICT_JITTER_MS.max)
      }
    }
  })

  it('round-trips the per-queue counter hash', async () => {
    const hash: Record<string, string> = {}
    const connection = {
      hincrby: async (key: string, field: string, n: number) => {
        expect(key).toBe(expectedOutcomeCounterKey('q'))
        hash[field] = String(Number(hash[field] ?? 0) + n)
      },
      hgetall: async () => hash,
    }
    await incrementOutcomeCounter(connection, 'q', 'no_match')
    await incrementOutcomeCounter(connection, 'q', 'no_match')
    await incrementOutcomeCounter(connection, 'q', 'serialization_conflict_exhausted')
    await expect(readOutcomeCounters(connection, 'q')).resolves.toEqual({
      no_match: 2,
      serialization_conflict_exhausted: 1,
    })
  })
})
