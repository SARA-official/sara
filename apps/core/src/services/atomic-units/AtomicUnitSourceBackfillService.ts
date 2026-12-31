import { sql, type Kysely, type RawBuilder } from 'kysely'

import type { Database } from '../../config/database'
import { SOURCE_DISCOVERY_PENDING_GAP_CODE } from './AtomicUnitSourceAdmissionCheckpointContract'
import type {
  AtomicUnitSourceDiscoveryAdapter,
  AtomicUnitSourceHistoryBoundary,
} from './AtomicUnitSourceDiscoveryAdapter'
import { ChatAtomicUnitSourceDiscoveryAdapter } from './ChatAtomicUnitSourceDiscoveryAdapter'
import { createDefaultAtomicUnitSourceDiscoveryAdapters } from './AtomicUnitSourceDiscoveryService'

const MAX_BACKFILL_CLAIMS = 25

export interface AtomicUnitSourceBackfillClaim {
  readonly tenantId: string
  readonly sourceFamily: string
  readonly checkpointId: string
  /** Widened floor the claim installed, so the caller can report the window it opened. */
  readonly scanFloorAt: Date
  /** Provenance only; consumers must not mistake a retained horizon for complete history. */
  readonly historyBoundary?: AtomicUnitSourceHistoryBoundary
}

interface PendingCheckpointRow {
  id: string
  tenant_id: string
  source_family: string
  admission_policy_revision: string
  admission_policy_hash: string
}

/**
 * Claims policy-driven discovery. Chat marks the affected turns, mail reopens its configured window.
 *
 * Backfill is not a second executor. `AtomicUnitSourceDiscoveryService` already owns the bounded
 * scan loop, the cursor and the capacity budget. This service claims a checkpoint that the
 * policy pipeline has parked on `source_discovery_pending` and hands the
 * tenant back to the existing loop. Prepared Work remains the single execution and retry authority.
 *
 * It claims one shape: `coverage_state = 'partial'` carrying `source_discovery_pending`, where the
 * policy pipeline parked the checkpoint and historical discovery is what it is waiting for. It
 * never claims `coverage_expanding` or `stale_reprocess_required` directly, because those two
 * states are live while the policy job is still invalidating prepared generations; claiming there
 * would race the invalidation and re-admit sources against a generation that is about to be
 * discarded.
 *
 * It also does not claim a failed checkpoint. Unsticking a cursor that a page keeps raising from
 * is a different question with a different answer: it needs no horizon, moves no floor, and must
 * not be gated on either the adapter opting into a historical sweep or the default-denied sweep
 * rollout gate — gating a failed `email_message` checkpoint on those is precisely how it became
 * unreachable. `AtomicUnitSourceDiscoveryRecoveryService` owns that claim.
 *
 * Resetting the cursor is safe because every adapter's candidate query excludes work that already
 * has a prepared job at the current profile and revision, so a re-walked window re-admits only what
 * is genuinely missing (KNO-002: preparation is not repeated unnecessarily).
 */
export class AtomicUnitSourceBackfillService {
  private readonly adapters: readonly AtomicUnitSourceDiscoveryAdapter[]

  constructor(
    private readonly db: Kysely<Database>,
    dependencies: { adapters?: readonly AtomicUnitSourceDiscoveryAdapter[] } = {}
  ) {
    this.adapters = dependencies.adapters ?? createDefaultAtomicUnitSourceDiscoveryAdapters(db)
  }

  /**
   * Claim up to `limit` checkpoints awaiting historical discovery and widen their scan window.
   *
   * Mail uses its configured start date. Chat uses processing state. Other families must still
   * declare a bounded horizon; an undeclared sweep never clears their pending gap.
   */
  async claimPending(input: {
    tenantIds: string[] | null
    limit: number
    now?: Date
    sourceCutoffAt?: Date
    sourceFamilies?: readonly string[]
  }): Promise<readonly AtomicUnitSourceBackfillClaim[]> {
    const horizons = new Map(
      this.adapters
        .filter((adapter) => (adapter.backfillHorizonMs ?? 0) > 0)
        .map((adapter) => [adapter.sourceFamily, adapter.backfillHorizonMs as number])
    )
    const mailFamilies = this.adapters.filter(adapter =>
      (adapter.sourceFamily === 'email_message' || adapter.sourceFamily === 'email_attachment') &&
      adapter.readAdmissionPolicy !== undefined).map(adapter => adapter.sourceFamily)
    const statefulFamilies = this.adapters.filter(adapter => adapter instanceof ChatAtomicUnitSourceDiscoveryAdapter)
      .map(adapter => adapter.sourceFamily)
    const sourceFamilies = [...new Set([...horizons.keys(), ...mailFamilies, ...statefulFamilies])]
      .filter(family => input.sourceFamilies === undefined || input.sourceFamilies.includes(family))
    if (sourceFamilies.length === 0 || input.tenantIds?.length === 0) return []

    const now = input.now ?? new Date()
    const limit = Math.max(1, Math.min(input.limit, MAX_BACKFILL_CLAIMS))
    const pending = await this.readPending({
      sourceFamilies,
      tenantIds: input.tenantIds,
      limit,
    })

    const claims: AtomicUnitSourceBackfillClaim[] = []
    for (const checkpoint of pending) {
      const adapter = this.adapters.find(entry => entry.sourceFamily === checkpoint.source_family)
      if (!adapter) continue
      if (adapter instanceof ChatAtomicUnitSourceDiscoveryAdapter) {
        const revision = await adapter.discoveryRevision(checkpoint.tenant_id, input.sourceCutoffAt)
        if (revision.startsWith('disabled:')) continue
        const floor = await adapter.claimHistory(checkpoint.tenant_id, checkpoint.id, revision, input.sourceCutoffAt, now)
        if (floor) claims.push({ tenantId: checkpoint.tenant_id, sourceFamily: checkpoint.source_family,
          checkpointId: checkpoint.id, scanFloorAt: floor, historyBoundary: adapter.historyBoundary })
        continue
      }
      const isMail = mailFamilies.includes(checkpoint.source_family)
      let scanFloorAt: Date
      if (isMail) {
        const policy = await adapter.readAdmissionPolicy!({ tenantId: checkpoint.tenant_id })
        // A changed policy or disabled setting cannot borrow a pending checkpoint's fence.
        if (!policy || policy.revision !== checkpoint.admission_policy_revision ||
            policy.hash !== checkpoint.admission_policy_hash) continue
        const floor = policy.historyStartAt ?? await this.earliestMailArrival(checkpoint.tenant_id)
        if (!floor) continue
        scanFloorAt = floor
      } else {
        const horizonMs = horizons.get(checkpoint.source_family)
        if (horizonMs === undefined) continue
        const horizonFloorAt = new Date(now.getTime() - horizonMs)
        scanFloorAt = input.sourceCutoffAt && input.sourceCutoffAt > horizonFloorAt
          ? input.sourceCutoffAt : horizonFloorAt
      }
      const claimed = await this.widenScanWindow(checkpoint, scanFloorAt,
        isMail ? undefined : input.sourceCutoffAt, isMail)
      // A lost race is normal, not an error: another worker claimed the same checkpoint, or the
      // tenant paused it between the read and the update. The next tick re-reads whatever remains.
      if (!claimed) continue
      const historyBoundary = this.adapters.find(
        (adapter) => adapter.sourceFamily === checkpoint.source_family
      )?.historyBoundary
      claims.push({
        tenantId: checkpoint.tenant_id,
        sourceFamily: checkpoint.source_family,
        checkpointId: checkpoint.id,
        scanFloorAt,
        ...(historyBoundary ? { historyBoundary } : {}),
      })
    }
    return claims
  }

  private async earliestMailArrival(tenantId: string): Promise<Date | null> {
    const { findEarliestEmailIngestion } = await import('../../db/repositories/emailMessage')
    const row = await findEarliestEmailIngestion({ tenantId, trx: this.db }, { excludeDeleted: true })
    return row?.at ?? null
  }

  private async readPending(input: {
    sourceFamilies: readonly string[]
    tenantIds: string[] | null
    limit: number
  }): Promise<readonly PendingCheckpointRow[]> {
    let query = this.db
      .selectFrom('semantic_source_admission_checkpoint')
      .select(['id', 'tenant_id', 'source_family', 'admission_policy_revision', 'admission_policy_hash'])
      .where('scope_kind', '=', 'tenant')
      .where('owner_user_id', 'is', null)
      .where('control_state', '=', 'active')
      .where('source_family', 'in', [...input.sourceFamilies])
      .where(claimableCheckpointPredicate())
      .orderBy('updated_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
    if (input.tenantIds !== null) {
      query = query.where('tenant_id', 'in', [...new Set(input.tenantIds)])
    }
    return query.execute()
  }

  /**
   * Lower the floor and drop the pending gap code under a fence.
   *
   * The fence re-asserts every condition the read relied on, so a checkpoint that was paused,
   * cancelled, or already claimed since the read is left untouched. The handoff gap code is
   * dropped because the claim reopens the window it describes; leaving it behind would keep the
   * checkpoint claimable while the widened scan is running.
   */
  private async widenScanWindow(
    checkpoint: PendingCheckpointRow,
    scanFloorAt: Date,
    sourceCutoffAt?: Date,
    exactConfiguredFloor = false
  ): Promise<boolean> {
    const remainingGapCodes = sql<string[]>`ARRAY(
      SELECT code
      FROM unnest(gap_codes) AS gap(code)
      WHERE code <> ${SOURCE_DISCOVERY_PENDING_GAP_CODE}
      ORDER BY code
    )`
    const result = await this.db
      .updateTable('semantic_source_admission_checkpoint')
      .set({
        scan_floor_at: exactConfiguredFloor ? scanFloorAt : sourceCutoffAt
          ? sql<Date>`GREATEST(${sourceCutoffAt}, LEAST(scan_floor_at, ${scanFloorAt}))`
          : sql<Date>`LEAST(scan_floor_at, ${scanFloorAt})`,
        history_start_at: exactConfiguredFloor ? scanFloorAt : sourceCutoffAt
          ? sql<Date>`GREATEST(
              ${sourceCutoffAt},
              LEAST(COALESCE(history_start_at, ${scanFloorAt}), ${scanFloorAt})
            )`
          : sql<Date>`LEAST(COALESCE(history_start_at, ${scanFloorAt}), ${scanFloorAt})`,
        cursor_completed_at: null,
        cursor_source_id: null,
        coverage_state: 'scanning',
        gap_codes: remainingGapCodes,
        // The table requires gap_count and gap_codes to be zero or non-zero together. Clearing the
        // last code therefore has to clear the count; any other remaining code keeps it truthful.
        gap_count: sql<string>`CASE WHEN cardinality(${remainingGapCodes}) = 0 THEN 0 ELSE gap_count END`,
      })
      .where('id', '=', checkpoint.id)
      .where('tenant_id', '=', checkpoint.tenant_id)
      .where('control_state', '=', 'active')
      .$if(exactConfiguredFloor, query => query
        .where('admission_policy_revision', '=', checkpoint.admission_policy_revision)
        .where('admission_policy_hash', '=', checkpoint.admission_policy_hash))
      .where(claimableCheckpointPredicate())
      .executeTakeFirst()
    return (result.numUpdatedRows ?? 0n) === 1n
  }
}

/**
 * The one checkpoint shape historical backfill may claim.
 *
 * Written once and used by both the read and the update fence, so the claim cannot select a row
 * the fence would refuse — or, worse, widen one the read never qualified.
 */
function claimableCheckpointPredicate(): RawBuilder<boolean> {
  return sql<boolean>`(
    coverage_state = 'partial'
    AND ${SOURCE_DISCOVERY_PENDING_GAP_CODE} = ANY(gap_codes)
  )`
}
