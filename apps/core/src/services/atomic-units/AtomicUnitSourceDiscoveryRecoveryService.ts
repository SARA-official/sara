import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { STRANDED_MAIL_OUTCOME_REASON } from '../semantic-memory/admission/SemanticSourceOutcomeStore'
import {
  SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE,
  SOURCE_DISCOVERY_FAILED_GAP_CODE,
} from './AtomicUnitSourceAdmissionCheckpointContract'
import type { AtomicUnitSourceDiscoveryAdapter } from './AtomicUnitSourceDiscoveryAdapter'

const MAX_RECOVERY_CLAIMS = 25

/**
 * How many failures at one cursor position make a cursor stuck rather than unlucky.
 *
 * `retry_count` counts failures since the last candidate was dispatched: discovery resets it on
 * every advance and on every drained window, so reaching this threshold means the same page raised
 * three times in a row without a single candidate getting through. A paced mail retry can also
 * reach this threshold and must keep its cursor until its page succeeds.
 */
const STUCK_CURSOR_FAILURE_THRESHOLD = 3

export interface AtomicUnitSourceDiscoveryRecoveryClaim {
  readonly tenantId: string
  readonly sourceFamily: string
  readonly checkpointId: string
  /** The cursor position the claim discarded, so the caller can report what was reopened. */
  readonly discardedCursorAt: Date
  /** The error the stuck window closed on, for the same reason. */
  readonly lastErrorCode: string | null
}

interface StuckCheckpointRow {
  id: string
  tenant_id: string
  source_family: string
  cursor_completed_at: Date
  last_error_code: string | null
}

/**
 * Frees a discovery checkpoint whose cursor cannot be got past.
 *
 * `AtomicUnitSourceDiscoveryService` advances a cursor and clears it on a drained window, and
 * never clears it on failure — correctly, because at the moment it raises it cannot tell a page
 * that will never succeed from a database that is briefly unavailable. So a page that fails
 * deterministically is read again from the same cursor on every tick, for as long as the process
 * runs. Nothing else in the system moves that cursor.
 *
 * This is that exit, and it is deliberately not part of `AtomicUnitSourceBackfillService`.
 * Backfill answers a policy question — how much history may this family sweep — and is gated,
 * per family, on an adapter declaring `backfillHorizonMs`, and per tenant on a default-denied
 * historical-sweep rollout gate. Both gates are right for a historical sweep and wrong for an
 * unstick: the three email adapters decline a horizon on purpose, which is exactly how the
 * `email_message` family reached a state no automatic path could leave. Unsticking a cursor is
 * not a sweep. It claims any family the caller runs an adapter for and needs no adapter horizon.
 * App/Dev keep the prior scan floor; Demo raises it to the root-managed cutoff before rediscovery
 * so an old cursor cannot reopen history.
 *
 * Discarding the cursor is safe because every adapter's candidate query excludes work that already
 * has a prepared job at the current profile and revision, so the re-walked window re-admits only
 * what is genuinely missing (KNO-002). It costs a bounded re-walk of the current window, which is
 * why the threshold above exists: progress resets the count, so a scan that is moving is never
 * rewound.
 */
export class AtomicUnitSourceDiscoveryRecoveryService {
  private readonly sourceFamilies: readonly string[]

  constructor(
    private readonly db: Kysely<Database>,
    dependencies: { adapters: readonly AtomicUnitSourceDiscoveryAdapter[] }
  ) {
    this.sourceFamilies = [
      ...new Set(dependencies.adapters.map((adapter) => adapter.sourceFamily)),
    ].sort()
  }

  /**
   * Claim up to `limit` stuck checkpoints, discard their cursors, and hand them back to discovery
   * in `scanning` carrying the recovery gap code.
   *
   * A family with no adapter in this set is never claimed: putting it back in `scanning` would
   * leave it there, because nothing would run the scan that clears the state.
   */
  async claimStuck(input: {
    tenantIds: string[] | null
    limit: number
    now?: Date
    sourceCutoffAt?: Date
  }): Promise<readonly AtomicUnitSourceDiscoveryRecoveryClaim[]> {
    if (this.sourceFamilies.length === 0) return []
    if (input.tenantIds?.length === 0) return []

    const now = input.now ?? new Date()
    const limit = Math.max(1, Math.min(input.limit, MAX_RECOVERY_CLAIMS))
    const stuck = await this.readStuck({
      tenantIds: input.tenantIds,
      limit,
      now,
    })

    const claims: AtomicUnitSourceDiscoveryRecoveryClaim[] = []
    for (const checkpoint of stuck) {
      const claimed = await this.discardCursor(checkpoint, now, input.sourceCutoffAt)
      // A lost race is normal, not an error: another worker claimed the same checkpoint, or the
      // tenant paused it between the read and the update. The next tick re-reads what remains.
      if (!claimed) continue
      claims.push({
        tenantId: checkpoint.tenant_id,
        sourceFamily: checkpoint.source_family,
        checkpointId: checkpoint.id,
        discardedCursorAt: checkpoint.cursor_completed_at,
        lastErrorCode: checkpoint.last_error_code,
      })
    }
    return claims
  }

  private async readStuck(input: {
    tenantIds: string[] | null
    limit: number
    now: Date
  }): Promise<readonly StuckCheckpointRow[]> {
    let query = this.db
      .selectFrom('semantic_source_admission_checkpoint')
      .select(['id', 'tenant_id', 'source_family', 'cursor_completed_at', 'last_error_code'])
      .where('scope_kind', '=', 'tenant')
      .where('owner_user_id', 'is', null)
      .where('control_state', '=', 'active')
      .where('source_family', 'in', [...this.sourceFamilies])
      .where(stuckCursorPredicate(input.now))
      .orderBy('updated_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
    if (input.tenantIds !== null) {
      query = query.where('tenant_id', 'in', [...new Set(input.tenantIds)])
    }
    return query.execute() as Promise<readonly StuckCheckpointRow[]>
  }

  /**
   * Discard the cursor under a fence that re-asserts every condition the read relied on, so a
   * checkpoint that was paused, recovered, or advanced since the read is left exactly as it is.
   */
  private async discardCursor(
    checkpoint: StuckCheckpointRow,
    now: Date,
    sourceCutoffAt?: Date
  ): Promise<boolean> {
    const recoveredGapCodes = sql<string[]>`ARRAY(
      SELECT DISTINCT code
      FROM unnest(
        array_remove(gap_codes, ${SOURCE_DISCOVERY_FAILED_GAP_CODE})
        || ARRAY[${SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE}]::text[]
      ) AS gap(code)
      ORDER BY code
    )`
    const result = await this.db
      .updateTable('semantic_source_admission_checkpoint')
      .set({
        // The whole remedy. Everything else on this update is bookkeeping that keeps the row
        // truthful about what the discarded cursor means.
        cursor_completed_at: null,
        cursor_source_id: null,
        // Keep the prior floor in App/Dev. In Demo, the recovery restarts at the cutoff so a
        // poisoned historical cursor cannot reopen pre-cutoff source rows.
        ...(sourceCutoffAt
          ? { scan_floor_at: sql<Date>`GREATEST(scan_floor_at, ${sourceCutoffAt})` }
          : {}),
        coverage_state: 'scanning',
        // The window this error described is gone. `failed_count` keeps the durable history.
        last_error_code: null,
        last_error_retryable: null,
        next_retry_at: null,
        retry_count: 0,
        gap_codes: recoveredGapCodes,
        // Always at least the recovery code, so the table's rule that gap_count and gap_codes are
        // zero or non-zero together holds without a case analysis.
        gap_count: sql<string>`cardinality(${recoveredGapCodes})`,
        updated_at: now,
      })
      .where('id', '=', checkpoint.id)
      .where('tenant_id', '=', checkpoint.tenant_id)
      .where('control_state', '=', 'active')
      .where('cursor_completed_at', '=', checkpoint.cursor_completed_at)
      .where(sql<boolean>`last_error_code IS NOT DISTINCT FROM ${checkpoint.last_error_code}`)
      .where(stuckCursorPredicate(now))
      .executeTakeFirst()
    return (result.numUpdatedRows ?? 0n) === 1n
  }
}

/**
 * The one shape recovery may claim.
 *
 * Written once and used by both the read and the update fence, so the claim cannot select a row
 * the fence would refuse — or, worse, reset one the read never qualified.
 *
 * Every conjunct is load-bearing against the pole that matters more: a healthy checkpoint must
 * come out of this untouched. `coverage_state = 'failed'` with the failure gap code excludes every
 * checkpoint that is scanning, current, idle or parked on a policy handoff; `cursor_completed_at
 * IS NOT NULL` excludes a failure that has no cursor to discard, where a reset would be a no-op
 * dressed up as maintenance; and the retry threshold excludes a scan that is still making
 * progress, whose cursor is the record of that progress.
 */
function stuckCursorPredicate(now: Date) {
  return sql<boolean>`(
    coverage_state = 'failed'
    AND ${SOURCE_DISCOVERY_FAILED_GAP_CODE} = ANY(gap_codes)
    AND cursor_completed_at IS NOT NULL
    AND retry_count >= ${STUCK_CURSOR_FAILURE_THRESHOLD}
    AND (next_retry_at IS NULL OR next_retry_at <= ${now}::timestamptz)
    AND (source_family <> 'email_message' OR (
      last_error_code IS DISTINCT FROM ${STRANDED_MAIL_OUTCOME_REASON}
      AND (next_retry_at IS NULL OR last_error_retryable IS NOT TRUE)
    ))
  )`
}
