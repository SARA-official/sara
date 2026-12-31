import { describe, expect, it } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'
import { AtomicUnitSourceDiscoveryRecoveryService } from './AtomicUnitSourceDiscoveryRecoveryService'
import type { AtomicUnitSourceDiscoveryAdapter } from './AtomicUnitSourceDiscoveryAdapter'

/**
 * An adapter shaped like the three email ones: it scans, and it declines a historical horizon.
 * That is the combination no claim path could reach before this service existed.
 */
function adapterWithoutHorizon(sourceFamily: string): AtomicUnitSourceDiscoveryAdapter {
  return {
    sourceFamily,
    admissionPolicyRevision: 'test.v1',
    admissionPolicyHash: 'a'.repeat(64),
    lookbackMs: 30 * 60 * 1_000,
    listTenantIds: async () => [],
    readCandidates: async () => [],
    dispatch: async () => ({ status: 'skipped', idempotent: false }),
  }
}

const stuckCheckpoint = {
  id: '33333333-3333-4333-8333-333333333333',
  tenant_id: '11111111-1111-4111-8111-111111111111',
  source_family: 'email_message',
  cursor_completed_at: new Date('2026-09-05T02:21:20.465Z'),
  last_error_code: 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID',
}

describe('Atomic Unit source discovery recovery', () => {
  it('claims a family that declares no backfill horizon', async () => {
    const { db } = createRecordingKysely(() => [stuckCheckpoint])
    const service = new AtomicUnitSourceDiscoveryRecoveryService(db, {
      adapters: [adapterWithoutHorizon('email_message')],
    })

    const claims = await service.claimStuck({ tenantIds: null, limit: 5 })

    // The whole point. Historical backfill selects on `backfillHorizonMs`, which every email
    // adapter declines on purpose, so an email family that reached `failed` had no automatic exit
    // at all. Recovery is not a sweep and must not inherit the sweep's opt-in.
    expect(claims).toHaveLength(1)
    expect(claims[0]).toMatchObject({
      sourceFamily: 'email_message',
      checkpointId: stuckCheckpoint.id,
      discardedCursorAt: stuckCheckpoint.cursor_completed_at,
      lastErrorCode: 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID',
    })
  })

  it('reads and fences on the same stuck shape', async () => {
    const { db, queries } = createRecordingKysely(() => [stuckCheckpoint])
    const service = new AtomicUnitSourceDiscoveryRecoveryService(db, {
      adapters: [adapterWithoutHorizon('email_message')],
    })

    const now = new Date('2026-09-05T02:25:00.000Z')
    await service.claimStuck({ tenantIds: null, limit: 5, now })

    // A fence narrower than the read would reset a checkpoint the read never qualified; a fence
    // wider than the read would claim one it never selected.
    for (const query of [queries[0]!, queries.at(-1)!]) {
      expect(query.sql).toContain("coverage_state = 'failed'")
      expect(query.parameters).toContain('source_discovery_failed')
      expect(query.sql).toContain('cursor_completed_at IS NOT NULL')
      expect(query.sql).toContain('retry_count >=')
      expect(query.parameters).toContain(3)
      expect(query.sql).toContain('next_retry_at IS NULL OR next_retry_at <=')
      expect(query.parameters).toContain(now)
      expect(query.sql).toContain('last_error_retryable IS NOT TRUE')
      expect(query.sql).toContain('last_error_code IS DISTINCT FROM')
      expect(query.parameters).toContain('SOURCE_REQUIREMENT_OBSOLETE')
      expect(query.sql).toContain('"control_state" = ')
    }
  })

  it('discards the cursor and the error, and leaves the scan floor where it is', async () => {
    const { db, queries } = createRecordingKysely(() => [stuckCheckpoint])
    const service = new AtomicUnitSourceDiscoveryRecoveryService(db, {
      adapters: [adapterWithoutHorizon('email_message')],
    })

    await service.claimStuck({ tenantIds: null, limit: 5 })

    const update = queries.at(-1)!
    // Clearing the cursor is the whole remedy: the page that raised is read from that cursor on
    // every tick, so a claim that leaves it installed reopens the window onto the same failure.
    expect(update.sql).toContain('"cursor_completed_at" = ')
    expect(update.sql).toContain('"cursor_source_id" = ')
    // The error columns describe a window that no longer exists, and the table requires the three
    // of them to be set or clear together.
    expect(update.sql).toContain('"last_error_code" = ')
    expect(update.sql).toContain('"last_error_retryable" = ')
    expect(update.sql).toContain('"next_retry_at" = ')
    expect(update.sql).toContain('"retry_count" = ')
    // `scan_floor_at` advances only when a window drains, so a failing checkpoint still carries
    // the floor of its last success and the backlog is already inside it. Moving it here would
    // turn every failure into a historical sweep nobody asked for.
    expect(update.sql).not.toContain('"scan_floor_at"')
    expect(update.sql).not.toContain('"history_start_at"')
  })

  it('reopens a Demo stuck cursor at the source cutoff before rediscovery', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db, queries } = createRecordingKysely(() => [stuckCheckpoint])
    const service = new AtomicUnitSourceDiscoveryRecoveryService(db, {
      adapters: [adapterWithoutHorizon('email_message')],
    })

    await service.claimStuck({
      tenantIds: [stuckCheckpoint.tenant_id],
      limit: 5,
      sourceCutoffAt: cutoff,
    })

    const update = queries.at(-1)!
    expect(update.sql).toContain('GREATEST(scan_floor_at, $')
    expect(update.parameters).toContain(cutoff)
    // Recovery remains available for a checkpoint whose prior floor predates the cutoff; it
    // restarts from the cutoff instead of dropping the stuck family or replaying old sources.
    expect(queries[0]!.sql).toContain('coverage_state')
    expect(update.sql).toContain('"cursor_completed_at" = ')
  })

  it('records the reset in the checkpoint row, not only in a log line', async () => {
    const { db, queries } = createRecordingKysely(() => [stuckCheckpoint])
    const service = new AtomicUnitSourceDiscoveryRecoveryService(db, {
      adapters: [adapterWithoutHorizon('email_message')],
    })

    await service.claimStuck({ tenantIds: null, limit: 5 })

    const update = queries.at(-1)!
    // A recovered checkpoint goes back to `scanning`, which is what an untouched healthy one also
    // reads as. Without a code on the row, a reopened window and an ordinary scan are the same
    // sight from outside — the condition that let a dead family look alive for four days.
    expect(update.parameters).toContain('source_discovery_cursor_reset')
    expect(update.sql).toContain('"gap_codes" = ')
    expect(update.sql).toContain('"gap_count" = ')
  })

  it('claims nothing for a family it runs no adapter for', async () => {
    const { db, queries } = createRecordingKysely(() => [stuckCheckpoint])
    const service = new AtomicUnitSourceDiscoveryRecoveryService(db, { adapters: [] })

    await expect(service.claimStuck({ tenantIds: null, limit: 5 })).resolves.toEqual([])
    // Putting a family back into `scanning` when nothing will scan it swaps a visible failure for
    // an invisible stall, so the claim never leaves the database.
    expect(queries).toHaveLength(0)
  })
})
