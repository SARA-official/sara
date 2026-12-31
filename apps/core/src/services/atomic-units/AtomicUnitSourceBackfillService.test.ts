import type { Kysely } from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { createRecordingKysely } from '../../tests/recording-kysely'
import {
  CHAT_SOURCE_HISTORY_BOUNDARY,
  ChatAtomicUnitSourceDiscoveryAdapter,
} from './ChatAtomicUnitSourceDiscoveryAdapter'
import { AtomicUnitSourceBackfillService } from './AtomicUnitSourceBackfillService'
import type { AtomicUnitSourceDiscoveryAdapter } from './AtomicUnitSourceDiscoveryAdapter'
import { createDefaultAtomicUnitSourceDiscoveryAdapters } from './AtomicUnitSourceDiscoveryService'

// Proves the claim path never reaches the database when it has nothing to claim: any property
// access throws, so an early return is the only way these assertions can pass.
const unusableDb = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(`Backfill must not touch the database (read ${String(property)})`)
    },
  }
) as Kysely<Database>

function adapter(
  overrides: Partial<AtomicUnitSourceDiscoveryAdapter>
): AtomicUnitSourceDiscoveryAdapter {
  return {
    sourceFamily: 'chat',
    admissionPolicyRevision: 'test.v1',
    admissionPolicyHash: 'a'.repeat(64),
    lookbackMs: 1_000,
    listTenantIds: async () => [],
    readCandidates: async () => [],
    dispatch: async () => ({ status: 'skipped', idempotent: false }),
    ...overrides,
  }
}

describe('Atomic Unit source backfill', () => {
  it('uses durable processing state for Chat without a rolling window or age horizon', () => {
    const [chat] = createDefaultAtomicUnitSourceDiscoveryAdapters(unusableDb)
    expect(chat).toBeInstanceOf(ChatAtomicUnitSourceDiscoveryAdapter)
    expect(chat!.historyBoundary).toEqual(CHAT_SOURCE_HISTORY_BOUNDARY)
    expect(chat!.historyBoundary?.kind).toBe('processing_state')
    expect(chat!.lookbackMs).toBeUndefined()
    expect(chat!.backfillHorizonMs).toBeUndefined()
  })

  it('clamps both the scan and history floors to Demo cutoff', async () => {
    const pending = {
      id: '33333333-3333-4333-8333-333333333333',
      tenant_id: '11111111-1111-4111-8111-111111111111',
      source_family: 'chat',
    }
    const { db, queries } = createRecordingKysely(() => [pending])
    const cutoff = new Date('2026-09-08T20:00:00Z')
    const now = new Date('2026-09-09T12:00:00Z')
    const service = new AtomicUnitSourceBackfillService(db, {
      adapters: [adapter({ backfillHorizonMs: 2 * 86_400_000 })],
    })

    const claims = await service.claimPending({
      tenantIds: [pending.tenant_id],
      limit: 5,
      now,
      sourceCutoffAt: cutoff,
    })

    expect(claims[0]?.scanFloorAt).toEqual(cutoff)
    const update = queries.at(-1)!
    expect(update.sql).toContain('GREATEST')
    expect(update.parameters).toContain(cutoff)
    expect(update.sql).toContain('history_start_at')
  })

  it('claims nothing when no adapter declares a backfill horizon', async () => {
    const service = new AtomicUnitSourceBackfillService(unusableDb, {
      adapters: [adapter({ backfillHorizonMs: undefined })],
    })

    // An adapter that has not opted in must leave the pending gap code visible rather than have a
    // backfill clear a gap it never closed.
    await expect(service.claimPending({ tenantIds: null, limit: 10 })).resolves.toEqual([])
  })

  it('treats a zero horizon as no coverage rather than an instant window', async () => {
    const service = new AtomicUnitSourceBackfillService(unusableDb, {
      adapters: [adapter({ backfillHorizonMs: 0 })],
    })

    await expect(service.claimPending({ tenantIds: null, limit: 10 })).resolves.toEqual([])
  })

  it('claims nothing for an empty tenant scope', async () => {
    const service = new AtomicUnitSourceBackfillService(unusableDb, {
      adapters: [adapter({ backfillHorizonMs: 60_000 })],
    })

    await expect(service.claimPending({ tenantIds: [], limit: 10 })).resolves.toEqual([])
  })

  describe('the shape it does not claim', () => {
    const failedCheckpoint = {
      id: '33333333-3333-4333-8333-333333333333',
      tenant_id: '11111111-1111-4111-8111-111111111111',
      source_family: 'chat',
    }

    it('leaves a failed checkpoint to the recovery claim', async () => {
      const { db, queries } = createRecordingKysely(() => [failedCheckpoint])
      const service = new AtomicUnitSourceBackfillService(db, {
        adapters: [adapter({ backfillHorizonMs: 60_000 })],
      })

      await service.claimPending({ tenantIds: null, limit: 5 })

      const read = queries[0]!
      // Unsticking a cursor and sweeping history are two questions. Answering both here made the
      // exit from a poisoned cursor inherit this service's two gates — an adapter-declared horizon
      // and a default-denied rollout — and that is exactly how the email families ended up with no
      // exit at all. `AtomicUnitSourceDiscoveryRecoveryService` owns the failed shape.
      expect(read.sql).not.toContain("coverage_state = 'failed'")
      expect(read.parameters).not.toContain('source_discovery_failed')
      expect(read.sql).toContain("coverage_state = 'partial'")
      expect(read.parameters).toContain('source_discovery_pending')
    })

    it('never widens a floor for a failure, only for a policy handoff', async () => {
      const { db, queries } = createRecordingKysely(() => [failedCheckpoint])
      const service = new AtomicUnitSourceBackfillService(db, {
        adapters: [adapter({ backfillHorizonMs: 60_000 })],
      })

      await service.claimPending({ tenantIds: null, limit: 5 })

      const update = queries.at(-1)!
      // The fence is the read, so a failed checkpoint that slipped past the read still cannot be
      // widened here.
      expect(update.sql).not.toContain("coverage_state = 'failed'")
      expect(update.sql).toContain("coverage_state = 'partial'")
    })
  })
})
