import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { AtomicUnitSourceBackfillService } from './AtomicUnitSourceBackfillService'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from './AtomicUnitSourceAdmissionCheckpointContract'
import type { AtomicUnitSourceDiscoveryAdapter } from './AtomicUnitSourceDiscoveryAdapter'
import { AtomicUnitSourceDiscoveryService } from './AtomicUnitSourceDiscoveryService'

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error('Semantic source backfill rehearsal requires the managed isolated test database')
}

const tenantId = randomUUID()
const policyRevision = `rules.sha256:${'a'.repeat(64)}`
const policyHash = 'b'.repeat(64)
const BACKFILL_HORIZON_MS = 90 * 24 * 60 * 60 * 1_000
const SCAN_FLOOR_BEFORE = new Date('2026-08-01T00:00:00.000Z')

/** A checkpoint's fields as the claim and drain paths are expected to leave them. */
interface CheckpointState {
  coverage_state: string
  control_state: string
  gap_count: string
  gap_codes: string[]
  scan_floor_at: Date
  history_start_at: Date | null
  history_end_at: Date | null
  cursor_completed_at: Date | null
  cursor_source_id: string | null
}

/** Reports no candidates, so a drain reaches the end-of-scan path immediately. */
function drainedAdapter(sourceFamily: string): AtomicUnitSourceDiscoveryAdapter {
  return {
    sourceFamily,
    admissionPolicyRevision: policyRevision,
    admissionPolicyHash: policyHash,
    lookbackMs: 30 * 60 * 1_000,
    backfillHorizonMs: BACKFILL_HORIZON_MS,
    listTenantIds: async () => [tenantId],
    readCandidates: async () => [],
    dispatch: async () => ({ status: 'skipped', idempotent: false }),
  }
}

describe('Atomic Unit historical source backfill', () => {
  let pool: pg.Pool
  let db: Kysely<Database>

  async function insertCheckpoint(input: {
    sourceFamily?: string
    coverageState?: string
    controlState?: string
    gapCodes?: string[]
  }): Promise<string> {
    const gapCodes = input.gapCodes ?? ['source_discovery_pending']
    const result = await sql<{ id: string }>`
      INSERT INTO public.semantic_source_admission_checkpoint (
        tenant_id, workspace_key, scope_kind, owner_user_id, source_family,
        source_account_id, external_container_id,
        admission_policy_revision, admission_policy_hash,
        scan_floor_at, cursor_completed_at, cursor_source_id,
        coverage_state, policy_change_kind, control_state,
        gap_count, gap_codes
      ) VALUES (
        ${tenantId}::uuid, ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}::uuid, 'tenant', NULL,
        ${input.sourceFamily ?? 'chat'}, NULL, NULL,
        ${policyRevision}, ${policyHash},
        ${SCAN_FLOOR_BEFORE}::timestamptz, ${SCAN_FLOOR_BEFORE}::timestamptz, ${randomUUID()}::uuid,
        ${input.coverageState ?? 'partial'}, 'expansion', ${input.controlState ?? 'active'},
        ${gapCodes.length}, ${gapCodes}::text[]
      )
      RETURNING id::text
    `.execute(db)
    return result.rows[0]!.id
  }

  async function readCheckpoint(id: string): Promise<CheckpointState> {
    const result = await sql<CheckpointState>`
      SELECT coverage_state, control_state, gap_count::text, gap_codes,
             scan_floor_at, history_start_at, history_end_at,
             cursor_completed_at, cursor_source_id::text
      FROM public.semantic_source_admission_checkpoint
      WHERE id = ${id}::uuid
    `.execute(db)
    return result.rows[0]!
  }

  async function clearCheckpoints(): Promise<void> {
    await sql`
      DELETE FROM public.semantic_source_admission_checkpoint WHERE tenant_id = ${tenantId}::uuid
    `.execute(db)
  }

  /**
   * The F2 checkpoint extension is a Database-v0 chain segment, not an entry in
   * `database/forward/manifest.json`, so a `--mode baseline` database carries the pre-F2 table
   * shape. Apply the reviewed migration only when it is absent: the sibling migration rehearsal
   * applies the same file, and re-running its `ADD COLUMN`s would fail.
   */
  async function ensureCheckpointExtension(): Promise<void> {
    const present = await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'semantic_source_admission_checkpoint'
          AND column_name = 'workspace_key'
      ) AS present
    `.execute(db)
    if (present.rows[0]?.present) return

    const migrationSql = readFileSync(
      resolve(
        process.cwd(),
        '../..',
        'database/forward/migrations/20260802010000_semantic_source_admission_checkpoint_v1.sql'
      ),
      'utf8'
    )
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(migrationSql)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 })
    db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
    await ensureCheckpointExtension()
    await sql`
      INSERT INTO public.tenant (id, name, status, settings)
      VALUES (${tenantId}::uuid, 'Backfill Tenant', 'active', '{}'::jsonb)
    `.execute(db)
  })

  afterAll(async () => {
    if (db) await db.destroy()
  })

  it('widens the scan window for a checkpoint parked on pending source discovery', async () => {
    await clearCheckpoints()
    const id = await insertCheckpoint({})
    const now = new Date()
    const service = new AtomicUnitSourceBackfillService(db, {
      adapters: [drainedAdapter('chat')],
    })

    const claims = await service.claimPending({ tenantIds: [tenantId], limit: 10, now })

    expect(claims).toHaveLength(1)
    expect(claims[0]?.checkpointId).toBe(id)
    expect(claims[0]?.sourceFamily).toBe('chat')

    const state = await readCheckpoint(id)
    // The floor drops to the adapter horizon and the cursor resets, so the existing bounded loop
    // re-walks history rather than resuming after the last recent turn it happened to see.
    expect(state.scan_floor_at.getTime()).toBe(now.getTime() - BACKFILL_HORIZON_MS)
    expect(state.history_start_at?.getTime()).toBe(now.getTime() - BACKFILL_HORIZON_MS)
    expect(state.cursor_completed_at).toBeNull()
    expect(state.cursor_source_id).toBeNull()
    // Truthful while the sweep runs, and the gap it closes is gone.
    expect(state.coverage_state).toBe('scanning')
    expect(state.gap_codes).toEqual([])
    expect(state.gap_count).toBe('0')
  })

  it('claims each checkpoint once, so a repeated tick is a no-op', async () => {
    await clearCheckpoints()
    await insertCheckpoint({})
    const service = new AtomicUnitSourceBackfillService(db, {
      adapters: [drainedAdapter('chat')],
    })

    const first = await service.claimPending({ tenantIds: [tenantId], limit: 10 })
    const second = await service.claimPending({ tenantIds: [tenantId], limit: 10 })

    expect(first).toHaveLength(1)
    expect(second).toEqual([])
  })

  it('never claims a checkpoint the policy job has not handed off yet', async () => {
    const service = new AtomicUnitSourceBackfillService(db, {
      adapters: [drainedAdapter('chat')],
    })

    // Claiming in either state would race the invalidation the policy job is still performing.
    for (const coverageState of ['coverage_expanding', 'stale_reprocess_required']) {
      await clearCheckpoints()
      await insertCheckpoint({ coverageState, gapCodes: [] })

      await expect(service.claimPending({ tenantIds: [tenantId], limit: 10 })).resolves.toEqual([])
    }
  })

  it('leaves a contraction awaiting durable invalidation alone', async () => {
    await clearCheckpoints()
    // A contraction parks on a different gap code; it needs Atomic Unit invalidation, not discovery.
    const id = await insertCheckpoint({ gapCodes: ['durable_au_invalidation_pending'] })
    const service = new AtomicUnitSourceBackfillService(db, {
      adapters: [drainedAdapter('chat')],
    })

    await expect(service.claimPending({ tenantIds: [tenantId], limit: 10 })).resolves.toEqual([])
    const state = await readCheckpoint(id)
    expect(state.gap_codes).toEqual(['durable_au_invalidation_pending'])
    expect(state.scan_floor_at.getTime()).toBe(SCAN_FLOOR_BEFORE.getTime())
  })

  it('respects a paused or cancel-requested tenant', async () => {
    await clearCheckpoints()
    await insertCheckpoint({ controlState: 'paused' })
    const service = new AtomicUnitSourceBackfillService(db, {
      adapters: [drainedAdapter('chat')],
    })

    await expect(service.claimPending({ tenantIds: [tenantId], limit: 10 })).resolves.toEqual([])
  })

  it('claims nothing for a family whose adapter declares no horizon', async () => {
    await clearCheckpoints()
    await insertCheckpoint({})
    const service = new AtomicUnitSourceBackfillService(db, {
      adapters: [{ ...drainedAdapter('chat'), backfillHorizonMs: undefined }],
    })

    await expect(service.claimPending({ tenantIds: [tenantId], limit: 10 })).resolves.toEqual([])
  })

  it('closes the window and records the covered history once the sweep drains', async () => {
    await clearCheckpoints()
    const id = await insertCheckpoint({})
    const backfill = new AtomicUnitSourceBackfillService(db, {
      adapters: [drainedAdapter('chat')],
    })
    const discovery = new AtomicUnitSourceDiscoveryService(db, {
      adapters: [drainedAdapter('chat')],
    })

    await backfill.claimPending({ tenantIds: [tenantId], limit: 10 })
    const drainedAt = new Date()
    await discovery.recoverFamily('chat', { tenantIds: [tenantId], limit: 10, now: drainedAt })

    const state = await readCheckpoint(id)
    // A drained window is the moment coverage is truthful: the history end advances and the
    // checkpoint may finally claim to be current.
    expect(state.coverage_state).toBe('current')
    expect(state.history_end_at?.getTime()).toBe(drainedAt.getTime())
    expect(state.history_start_at).not.toBeNull()
    expect(state.scan_floor_at.getTime()).toBe(drainedAt.getTime())
  })

  it('refuses to claim completeness while an unrelated gap is still open', async () => {
    await clearCheckpoints()
    const id = await insertCheckpoint({ gapCodes: ['durable_au_invalidation_pending'] })
    const discovery = new AtomicUnitSourceDiscoveryService(db, {
      adapters: [drainedAdapter('chat')],
    })

    await discovery.recoverFamily('chat', { tenantIds: [tenantId], limit: 10 })

    const state = await readCheckpoint(id)
    // Discovery drained its own window, but the contraction gap is not its to close, so it must
    // not overwrite the state with a completeness claim it cannot make.
    expect(state.coverage_state).toBe('partial')
    expect(state.gap_codes).toEqual(['durable_au_invalidation_pending'])
  })
})
