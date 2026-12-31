import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import {
  addBackfillCounts,
  backfillLegacyChannelBatch,
  emptyBackfillCounts,
  emptyCanonicalState,
  LEGACY_SOURCE_REF,
  LEGACY_SOURCE_VERSION,
  MAX_BACKFILL_BATCH,
  planLegacyChannelBatch,
  readLegacyChannelCheckpoint,
  restartLegacyChannelBackfill,
  type BackfillCheckpoint,
  type BackfillCounts,
} from './backfill'

export interface ChannelBackfillOptions {
  /** `dry_run` plans in read-only transactions and writes nothing. */
  mode: 'dry_run' | 'apply'
  tenantIds: readonly string[] | 'all'
  batchSize: number
  /** Stop after this many batches per tenant; the checkpoint lets the next run continue. */
  maxBatches: number | null
  /** Start the pass over from the first person (idempotent; see `restartLegacyChannelBackfill`). */
  rescan: boolean
}

export interface TenantBackfillReport {
  tenant_id: string
  mode: 'dry_run' | 'apply'
  source: { ref: string; version: string }
  persons_total: number
  checkpoint_before: CheckpointReport | null
  checkpoint_after: CheckpointReport | null
  started_from: 'start' | 'checkpoint'
  batches: number
  scanned: number
  /** True when the pass reached the last person; false when `maxBatches` stopped it. */
  complete: boolean
  counts: BackfillCounts
  /** Dry run only: Postgres confirmed the planning transaction was read-only. */
  read_only_verified?: boolean
  error?: string
}

interface CheckpointReport {
  cursor_person_id: string | null
  completed_at: string | null
  scanned_count: number
  review_count: number
}

export interface ChannelBackfillDependencies {
  db: Kysely<Database>
  log?: (line: Record<string, unknown>) => void
  batch?: typeof backfillLegacyChannelBatch
  restart?: typeof restartLegacyChannelBackfill
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function checkpointReport(checkpoint: BackfillCheckpoint | null): CheckpointReport | null {
  return checkpoint
    ? {
        cursor_person_id: checkpoint.cursor_person_id,
        completed_at: checkpoint.completed_at?.toISOString() ?? null,
        scanned_count: checkpoint.scanned_count,
        review_count: checkpoint.review_count,
      }
    : null
}

export function validateBackfillOptions(options: ChannelBackfillOptions): void {
  if (
    !Number.isInteger(options.batchSize) ||
    options.batchSize < 1 ||
    options.batchSize > MAX_BACKFILL_BATCH
  )
    throw new Error(`--batch-size must be an integer between 1 and ${MAX_BACKFILL_BATCH}`)
  if (
    options.maxBatches !== null &&
    (!Number.isInteger(options.maxBatches) || options.maxBatches < 1)
  )
    throw new Error('--max-batches must be a positive integer')
  if (options.tenantIds !== 'all') {
    if (!options.tenantIds.length) throw new Error('Name at least one --tenant or --all-tenants')
    for (const id of options.tenantIds)
      if (!UUID.test(id)) throw new Error(`Not a tenant UUID: ${id}`)
  }
}

/** Tenant IDs to process: the named ones, or every tenant (read under platform context). */
async function resolveTenants(
  db: Kysely<Database>,
  tenantIds: ChannelBackfillOptions['tenantIds']
): Promise<string[]> {
  if (tenantIds !== 'all') return [...new Set(tenantIds.map((id) => id.toLowerCase()))]
  return runWithDatabaseTenantContext({ isPlatformAdmin: true, tenantRole: 'admin' }, () =>
    db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) =>
        (await sql<{ id: string }>`SELECT id FROM public.tenant ORDER BY id`.execute(trx)).rows.map(
          (row) => row.id
        )
      )
  )
}

async function contactCount(executor: Kysely<Database>, tenantId: string): Promise<number> {
  return Number(
    (
      await sql<{ count: string }>`
        SELECT count(*)::text AS count FROM public.contact WHERE tenant_id = ${tenantId}::uuid
      `.execute(executor)
    ).rows[0]?.count ?? 0
  )
}

/** Plans the pass exactly as `apply` would run it next, inside one read-only transaction. */
async function dryRunTenant(
  db: Kysely<Database>,
  tenantId: string,
  options: ChannelBackfillOptions,
  log: (line: Record<string, unknown>) => void
): Promise<TenantBackfillReport> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      const readOnly = await sql<{ read_only: string }>`
        SELECT current_setting('transaction_read_only') AS read_only
      `.execute(trx)
      const checkpoint = await readLegacyChannelCheckpoint(trx, tenantId)
      const personsTotal = await contactCount(trx, tenantId)
      const fromStart = options.rescan || !checkpoint
      let cursor = fromStart ? null : (checkpoint?.cursor_person_id ?? null)
      const state = emptyCanonicalState()
      const counts = emptyBackfillCounts()
      let batches = 0
      let scanned = 0
      let complete = false
      while (options.maxBatches === null || batches < options.maxBatches) {
        const batch = await planLegacyChannelBatch(trx, tenantId, cursor, options.batchSize, state)
        batches += 1
        scanned += batch.scanned
        cursor = batch.cursor
        addBackfillCounts(counts, batch.counts)
        log({ tenant_id: tenantId, mode: 'dry_run', batch: batches, scanned: batch.scanned })
        if (batch.complete) {
          complete = true
          break
        }
      }
      return {
        tenant_id: tenantId,
        mode: 'dry_run' as const,
        source: { ref: LEGACY_SOURCE_REF, version: LEGACY_SOURCE_VERSION },
        persons_total: personsTotal,
        checkpoint_before: checkpointReport(checkpoint),
        checkpoint_after: checkpointReport(checkpoint),
        started_from: fromStart ? ('start' as const) : ('checkpoint' as const),
        batches,
        scanned,
        complete,
        counts,
        read_only_verified: readOnly.rows[0]?.read_only === 'on',
      }
    })
}

/** Runs batches until the pass completes or `maxBatches` is reached; each batch commits alone. */
async function applyTenant(
  deps: Required<Pick<ChannelBackfillDependencies, 'db' | 'batch' | 'restart'>>,
  tenantId: string,
  options: ChannelBackfillOptions,
  log: (line: Record<string, unknown>) => void
): Promise<TenantBackfillReport> {
  const { db } = deps
  const before = await readLegacyChannelCheckpoint(db, tenantId)
  const personsTotal = await contactCount(db, tenantId)
  const fromStart = options.rescan || !before
  if (options.rescan) await deps.restart(tenantId, db)
  const counts = emptyBackfillCounts()
  let batches = 0
  let scanned = 0
  let complete = false
  let error: string | undefined
  try {
    while (options.maxBatches === null || batches < options.maxBatches) {
      const batch = await deps.batch(tenantId, options.batchSize, db)
      batches += 1
      scanned += batch.scanned
      addBackfillCounts(counts, batch.counts)
      log({
        tenant_id: tenantId,
        mode: 'apply',
        batch: batches,
        scanned: batch.scanned,
        cursor: batch.cursor,
        links_new: batch.counts.links_new,
        observations_new: batch.counts.observations_new,
      })
      if (batch.complete) {
        complete = true
        break
      }
    }
  } catch (caught) {
    // The failed batch rolled back as a whole; the checkpoint still names the last committed one.
    error = caught instanceof Error ? caught.message : String(caught)
  }
  const after = await readLegacyChannelCheckpoint(db, tenantId)
  return {
    tenant_id: tenantId,
    mode: 'apply',
    source: { ref: LEGACY_SOURCE_REF, version: LEGACY_SOURCE_VERSION },
    persons_total: personsTotal,
    checkpoint_before: checkpointReport(before),
    checkpoint_after: checkpointReport(after),
    started_from: fromStart ? 'start' : 'checkpoint',
    batches,
    scanned,
    complete,
    counts,
    ...(error ? { error } : {}),
  }
}

/**
 * The legacy channel backfill for one or more tenants. Every tenant runs in its own tenant
 * database context, so row-level security confines each pass to that tenant's rows.
 */
export async function runChannelBackfill(
  options: ChannelBackfillOptions,
  deps: ChannelBackfillDependencies
): Promise<{ tenants: TenantBackfillReport[]; totals: BackfillCounts; failed: string[] }> {
  validateBackfillOptions(options)
  const log = deps.log ?? (() => undefined)
  const tenants = await resolveTenants(deps.db, options.tenantIds)
  const reports: TenantBackfillReport[] = []
  for (const tenantId of tenants) {
    const report = await runWithDatabaseTenantContext(
      { tenantId, tenantRole: 'admin', isPlatformAdmin: false },
      () =>
        options.mode === 'dry_run'
          ? dryRunTenant(deps.db, tenantId, options, log)
          : applyTenant(
              {
                db: deps.db,
                batch: deps.batch ?? backfillLegacyChannelBatch,
                restart: deps.restart ?? restartLegacyChannelBackfill,
              },
              tenantId,
              options,
              log
            )
    )
    reports.push(report)
    // Persons are tenant-scoped; one tenant's failure must not hide the others' results.
    if (report.error) log({ tenant_id: tenantId, level: 'error', error: report.error })
  }
  const totals = emptyBackfillCounts()
  for (const report of reports) addBackfillCounts(totals, report.counts)
  return {
    tenants: reports,
    totals,
    failed: reports.filter((report) => report.error).map((report) => report.tenant_id),
  }
}
