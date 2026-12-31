import { describe, expect, it } from 'vitest'

import { RunLeaseLostError, RunLeaseService } from './RunLeaseService'

/**
 * The durable lease statements are fenced behind the agent-runtime durability check, because
 * `lease_owner` / `lease_generation` / `lease_expires_at` are not applied columns. These pins are
 * about the SQL shape those statements will have when the P06 schema does land, so they inject a
 * ready readiness rather than deleting the fence. `durabilityGateRescope.test.ts` covers the other
 * direction: that the fence really refuses when readiness is unavailable.
 */
const READY: ConstructorParameters<typeof RunLeaseService>[2] = {
  envSource: { AGENT_RUNTIME_DURABILITY_ENABLED: '1' },
  inspect: async () => ({ schemaReady: true, missingRequirements: [] }),
}

function fakeDb(result: unknown, completedReply?: unknown) {
  const clauses: Array<[string, unknown]> = []
  const chain = new Proxy(
    {},
    {
      get(_target, property: string) {
        if (property === 'where') {
          return (column: unknown, _op: unknown, value: unknown) => {
            if (typeof column === 'string') clauses.push([column, value])
            return chain
          }
        }
        if (property === '$if') {
          return (condition: boolean, callback: (query: unknown) => unknown) =>
            condition ? callback(chain) : chain
        }
        if (property === 'executeTakeFirst') return async () => result
        if (property === 'selectFrom') return () => fakeDb(completedReply).db
        if (property === 'then') return undefined
        return () => chain
      },
    }
  )
  return { db: chain as never, clauses }
}

describe('run lease generation fence', () => {
  it('claims an expired run only inside the requested tenant', async () => {
    const { db, clauses } = fakeDb({ id: 'run-1', lease_generation: 2 })
    const service = new RunLeaseService(db, 1_000, READY)
    await service.claimExpired('run-1', new Date('2026-08-14T12:00:00Z'), 'tenant-1')
    expect(clauses).toEqual(
      expect.arrayContaining([
        ['id', 'run-1'],
        ['tenant_id', 'tenant-1'],
        ['finished_at', null],
      ])
    )
  })

  it('renews only the same owner and generation', async () => {
    const { db, clauses } = fakeDb({ id: 'run-1' })
    const service = new RunLeaseService(db, 1_000, READY)
    await service.renew(
      {
        runId: 'run-1',
        owner: 'worker-1',
        generation: 7,
        expiresAt: new Date('2026-08-14T12:01:00Z'),
      },
      new Date('2026-08-14T12:00:00Z'),
      'tenant-1'
    )
    expect(clauses).toEqual(
      expect.arrayContaining([
        ['lease_owner', 'worker-1'],
        ['lease_generation', 7],
      ])
    )
  })

  it('fails closed when a stale generation renews nothing', async () => {
    const { db } = fakeDb(undefined)
    const service = new RunLeaseService(db, undefined, READY)
    await expect(
      service.renew({
        runId: 'run-1',
        owner: 'stale-worker',
        generation: 2,
        expiresAt: new Date('2026-08-14T12:01:00Z'),
      }, undefined, 'tenant-1')
    ).rejects.toBeInstanceOf(RunLeaseLostError)
  })

  it('recognizes the timer race only for an exact persisted reply without extending its lease', async () => {
    const originalExpiry = new Date('2026-10-12T18:33:06Z')
    const { db } = fakeDb(undefined, { lease_expires_at: originalExpiry })
    const service = new RunLeaseService(db, undefined, READY)
    const lease = { runId: 'run-1', owner: 'worker-1', generation: 1, expiresAt: originalExpiry }
    await expect(service.renew(lease, new Date('2026-10-12T18:32:26Z'), 'tenant-1')).resolves.toEqual(lease)
  })

  it('releases only an unfinished lease with the exact owner and generation', async () => {
    const { db, clauses } = fakeDb({ id: 'run-1' })
    const service = new RunLeaseService(db, undefined, READY)
    await service.release(
      { runId: 'run-1', owner: 'recovery-worker', generation: 9 },
      new Date('2026-08-14T12:00:00Z'),
      'tenant-1'
    )
    expect(clauses).toEqual(
      expect.arrayContaining([
        ['finished_at', null],
        ['lease_owner', 'recovery-worker'],
        ['lease_generation', 9],
      ])
    )
  })

  it('releases an expired lease that has not been reclaimed by another generation', async () => {
    const { db, clauses } = fakeDb({ id: 'run-1' })
    const service = new RunLeaseService(db, undefined, READY)
    await expect(
      service.release(
        { runId: 'run-1', owner: 'recovery-worker', generation: 9 },
        new Date('2026-08-14T12:02:00Z'),
        'tenant-1'
      )
    ).resolves.toBeUndefined()
    expect(clauses.map(([column]) => column)).not.toContain('lease_expires_at')
  })

  it('fails closed when release affects no exact lease row', async () => {
    const { db } = fakeDb(undefined)
    const service = new RunLeaseService(db, undefined, READY)
    await expect(
      service.release({ runId: 'run-1', owner: 'stale-recovery', generation: 4 }, undefined, 'tenant-1')
    ).rejects.toBeInstanceOf(RunLeaseLostError)
  })
})
