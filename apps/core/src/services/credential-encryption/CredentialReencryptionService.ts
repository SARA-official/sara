import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { credentialStore, type CredentialEncryptionDomain } from './storeInventory'
import { CredentialStoreSchemaCensus } from './CredentialStoreSchemaCensus'

export type ReencryptionOutcome =
  | 'migrated'
  | 'migrated_inactive'
  | 'newly_written'
  | 'inactive_skipped'

export interface CredentialRecordReference {
  id: string
  tenantId: string | null
  sourceVersion: string | null
}

export interface CredentialReencryptionPage {
  records: CredentialRecordReference[]
  nextCursor: Record<string, unknown> | null
}

export interface CredentialReencryptionAdapter {
  domain: CredentialEncryptionDomain
  storeKey: string
  sourceKeyVersion: string
  targetKeyVersion: string
  discoverPage(input: {
    tenantId: string | null
    cursor: Record<string, unknown>
    limit: number
  }): Promise<CredentialReencryptionPage>
  reencrypt(record: CredentialRecordReference): Promise<ReencryptionOutcome>
}

export interface ReencryptionBatchResult {
  runId: string
  status: 'running' | 'succeeded'
  discovered: number
  migrated: number
  newlyWritten: number
  inactiveSkipped: number
  quarantined: number
  failed: number
  hasMore: boolean
  /** This batch only (not persisted); both are already included in the cumulative `migrated`. */
  batchMigrated: number
  batchMigratedInactive: number
}

export interface ReencryptionCounts {
  discovered: number
  migrated: number
  newlyWritten: number
  inactiveSkipped: number
  quarantined: number
  failed: number
}

export function assertReencryptionCountsReconcile(counts: ReencryptionCounts): void {
  const classified =
    counts.migrated +
    counts.newlyWritten +
    counts.inactiveSkipped +
    counts.quarantined +
    counts.failed
  if (classified !== counts.discovered) {
    throw new Error('credential re-encryption counts did not reconcile')
  }
}

function stableRecordMetadata(record: CredentialRecordReference): string {
  return JSON.stringify([record.tenantId, record.id, record.sourceVersion])
}

export function nextInventoryChecksum(
  previousChecksum: string | null,
  records: CredentialRecordReference[]
): string {
  const hash = createHash('sha256')
  hash.update(previousChecksum ?? '')
  for (const record of records) hash.update(stableRecordMetadata(record))
  return hash.digest('hex')
}

export class CredentialReencryptionService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly schemaCensus: Pick<
      CredentialStoreSchemaCensus,
      'requireReady'
    > = new CredentialStoreSchemaCensus(db)
  ) {}

  async createRun(input: {
    domain: CredentialEncryptionDomain
    storeKey: string
    tenantId?: string | null
    sourceKeyVersion: string
    targetKeyVersion: string
    changeRef: string
    actorId?: string | null
  }): Promise<string> {
    const store = credentialStore(input.storeKey)
    if (store.domain !== input.domain) {
      throw new Error('credential re-encryption domain does not match the registered store')
    }
    if (store.disposition !== 'reencrypt') {
      throw new Error('credential store requires provenance reconciliation instead of decryption')
    }
    await this.schemaCensus.requireReady(store)
    const id = randomUUID()
    await this.db
      .insertInto('credential_reencryption_run')
      .values({
        id,
        domain: input.domain,
        store_key: input.storeKey,
        tenant_id: input.tenantId ?? null,
        source_key_version: input.sourceKeyVersion,
        target_key_version: input.targetKeyVersion,
        change_ref: input.changeRef,
        status: 'planned',
        cursor_json: {},
        discovered_count: 0,
        migrated_count: 0,
        newly_written_count: 0,
        inactive_skipped_count: 0,
        quarantined_count: 0,
        failed_count: 0,
        inventory_checksum: null,
        last_error_code: null,
        lease_token: null,
        lease_expires_at: null,
        started_at: null,
        completed_at: null,
        created_by: input.actorId ?? null,
        updated_at: new Date(),
      })
      .executeTakeFirstOrThrow()
    return id
  }

  async runBatch(input: {
    runId: string
    adapter: CredentialReencryptionAdapter
    limit?: number
  }): Promise<ReencryptionBatchResult> {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
    const run = await this.db
      .selectFrom('credential_reencryption_run')
      .selectAll()
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!run) throw new Error('credential re-encryption run was not found')
    if (!['planned', 'running', 'paused'].includes(run.status)) {
      throw new Error('credential re-encryption run is not resumable')
    }
    if (run.domain !== input.adapter.domain || run.store_key !== input.adapter.storeKey) {
      throw new Error('credential re-encryption adapter does not match the run')
    }
    if (
      run.source_key_version !== input.adapter.sourceKeyVersion ||
      run.target_key_version !== input.adapter.targetKeyVersion
    ) {
      throw new Error('credential re-encryption adapter key versions do not match the run')
    }
    const store = credentialStore(input.adapter.storeKey)
    if (store.disposition !== 'reencrypt') {
      throw new Error('credential store requires provenance reconciliation instead of decryption')
    }
    await this.schemaCensus.requireReady(store)

    const startedAt = run.started_at ?? new Date()
    const leaseToken = randomUUID()
    const leaseExpiresAt = new Date(Date.now() + 15 * 60 * 1000)
    const claimed = await this.db
      .updateTable('credential_reencryption_run')
      .set({
        status: 'running',
        started_at: startedAt,
        lease_token: leaseToken,
        lease_expires_at: leaseExpiresAt,
        updated_at: new Date(),
      })
      .where('id', '=', run.id)
      .where('status', 'in', ['planned', 'running', 'paused'])
      .where(sql<boolean>`(lease_token IS NULL OR lease_expires_at <= now())`)
      .returning('id')
      .executeTakeFirst()
    if (!claimed) throw new Error('credential re-encryption run is leased by another worker')

    const page = await input.adapter.discoverPage({
      tenantId: run.tenant_id,
      cursor: run.cursor_json,
      limit,
    })
    if (page.records.length > limit) {
      throw new Error('credential re-encryption adapter exceeded its bounded page size')
    }

    let migrated = 0
    let migratedInactive = 0
    let newlyWritten = 0
    let inactiveSkipped = 0
    let quarantined = 0
    for (const record of page.records) {
      if (run.tenant_id && record.tenantId !== run.tenant_id) {
        await this.quarantine(run.id, record, 'TENANT_SCOPE_MISMATCH')
        quarantined += 1
        continue
      }
      try {
        const outcome = await input.adapter.reencrypt(record)
        if (outcome === 'migrated') migrated += 1
        else if (outcome === 'migrated_inactive') {
          migrated += 1
          migratedInactive += 1
        } else if (outcome === 'newly_written') newlyWritten += 1
        else inactiveSkipped += 1
      } catch {
        await this.quarantine(run.id, record, 'REENCRYPTION_RECORD_FAILED')
        quarantined += 1
      }
    }

    const discoveredCount = Number(run.discovered_count) + page.records.length
    const migratedCount = Number(run.migrated_count) + migrated
    const newlyWrittenCount = Number(run.newly_written_count) + newlyWritten
    const inactiveSkippedCount = Number(run.inactive_skipped_count) + inactiveSkipped
    const quarantinedCount = Number(run.quarantined_count) + quarantined
    const failedCount = Number(run.failed_count)
    assertReencryptionCountsReconcile({
      discovered: discoveredCount,
      migrated: migratedCount,
      newlyWritten: newlyWrittenCount,
      inactiveSkipped: inactiveSkippedCount,
      quarantined: quarantinedCount,
      failed: failedCount,
    })

    const status = page.nextCursor ? 'running' : 'succeeded'
    const now = new Date()
    await this.db
      .updateTable('credential_reencryption_run')
      .set({
        status,
        cursor_json: page.nextCursor ?? run.cursor_json,
        discovered_count: discoveredCount,
        migrated_count: migratedCount,
        newly_written_count: newlyWrittenCount,
        inactive_skipped_count: inactiveSkippedCount,
        quarantined_count: quarantinedCount,
        failed_count: failedCount,
        inventory_checksum: nextInventoryChecksum(run.inventory_checksum, page.records),
        last_error_code: null,
        lease_token: null,
        lease_expires_at: null,
        completed_at: status === 'succeeded' ? now : null,
        updated_at: now,
      })
      .where('id', '=', run.id)
      .where('status', '=', 'running')
      .where('lease_token', '=', leaseToken)
      .returning('id')
      .executeTakeFirstOrThrow()

    return {
      runId: run.id,
      status,
      discovered: discoveredCount,
      migrated: migratedCount,
      newlyWritten: newlyWrittenCount,
      inactiveSkipped: inactiveSkippedCount,
      quarantined: quarantinedCount,
      failed: failedCount,
      hasMore: Boolean(page.nextCursor),
      batchMigrated: migrated,
      batchMigratedInactive: migratedInactive,
    }
  }

  private async quarantine(
    runId: string,
    record: CredentialRecordReference,
    errorCode: string
  ): Promise<void> {
    const now = new Date()
    await this.db
      .insertInto('credential_reencryption_quarantine')
      .values({
        id: randomUUID(),
        run_id: runId,
        tenant_id: record.tenantId,
        record_id: record.id,
        error_code: errorCode,
        attempt_count: 1,
        first_seen_at: now,
        last_seen_at: now,
        resolved_at: null,
      })
      .onConflict((conflict) =>
        conflict.columns(['run_id', 'record_id']).doUpdateSet({
          error_code: errorCode,
          attempt_count: sql`credential_reencryption_quarantine.attempt_count + 1`,
          last_seen_at: now,
        })
      )
      .executeTakeFirstOrThrow()
  }
}
