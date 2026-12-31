/**
 * Contract for adapter-owned semantic source discovery.
 *
 * `AtomicUnitSourceDiscoveryService` owns the bounded scan loop, the checkpoint cursor, and the
 * per-tenant capacity budget. An adapter owns everything family-specific: which tenants have work,
 * how a candidate is read, and what dispatching one means. Splitting it this way keeps a single
 * discovery executor (KNO-005 leaves prepared retrieval with the Retrieval Gateway, and Prepared
 * Work stays the only execution and retry authority) while letting each registered source family
 * supply its own admission path.
 *
 * Adapters never write Atomic Units and never mutate canonical business data (KNO-006). They only
 * find work and hand it to the family's existing admission trigger.
 */

/** One discovered source record that has not yet been admitted. */
export interface AtomicUnitSourceDiscoveryCandidate {
  readonly tenantId: string
  readonly sourceHash?: string | null
  readonly sourceVersion?: string | null
  /**
   * Stable cursor identity, unique per tenant and family. Persisted to
   * `semantic_source_admission_checkpoint.cursor_source_id`, so it must be a UUID.
   */
  readonly sourceId: string
  /**
   * Ascending cursor ordering key, persisted to `cursor_completed_at`. Candidates MUST be returned
   * ordered by `(cursorAt, sourceId)` so an interrupted scan resumes without loss or repetition.
   */
  readonly cursorAt: Date
  /** Strict comparison from the source database before conversion to JS Date. */
  readonly afterCutoff?: boolean
}

/**
 * Normalized dispatch outcome. The adapter maps its family's own result vocabulary onto this, so
 * the executor never needs to know family-specific skip reasons.
 */
export type AtomicUnitSourceDiscoveryDispatch =
  | {
      readonly status: 'queued'
      /** True when the dispatch was a repeat of already-queued work rather than newly admitted work. */
      readonly idempotent: boolean
    }
  | {
      readonly status: 'skipped'
      readonly idempotent: boolean
      /** Content-safe diagnostic for an intentional skip. */
      readonly reason?: string
    }
  | {
      /**
       * `failed` stops the tenant scan and leaves the cursor unadvanced, so the same candidate is
       * retried on the next tick. Mail adapters report data-owner-proven source failures
       * as skipped with a fixed reason;
       * the executor persists that outcome before advancing. Only infrastructure/system
       * failures stop the mail page. Other adapter contracts remain unchanged.
       */
      readonly status: 'failed'
      readonly idempotent: false
      /** Required, content-safe diagnostic for the failed dispatch. This must be a code, never source content. */
      readonly reason: string
    }

export interface AtomicUnitSourceAdmissionPolicySnapshot {
  readonly revision: string
  readonly hash: string
  readonly historyStartAt: Date | null
  readonly historyEndAt: Date | null
  readonly unboundedHistory: boolean
}

/** A named implementation boundary; its provenance does not itself authorize a policy change. */
export interface AtomicUnitSourceHistoryBoundary {
  readonly kind: 'processing_state'
  readonly source: string
}

/**
 * Discovery behavior for one registered source family.
 *
 * `sourceFamily` MUST match a `source_family` in `SemanticSourceAdapterRegistry`. Only families
 * registered `existing_compatibility` or `registered` are scanned; `reserved_disabled` families
 * complete the bounded maintenance step without claiming discovery coverage.
 */
export interface AtomicUnitSourceDiscoveryAdapter<
  TCandidate extends AtomicUnitSourceDiscoveryCandidate = AtomicUnitSourceDiscoveryCandidate,
> {
  readonly sourceFamily: string
  /** Existing-job source resolution, charged against this same bounded discovery budget. */
  reconcileExistingJobs?(input: { tenantId: string; limit: number }): Promise<{examined:number;resolved:number}>
  /** Legacy/fallback identity used only when `readAdmissionPolicy` is not implemented. */
  readonly admissionPolicyRevision: string
  readonly admissionPolicyHash: string
  /** Only time-window adapters have a lookback. Chat consumes durable turn identities. */
  readonly lookbackMs?: number
  /**
   * Oldest history this adapter may admit when a policy change asks for backfill, measured back
   * from the claim instant.
   *
   * Omitting it claims no backfill coverage, which is deliberately the default: an adapter opts in
   * only once its candidate query is known to stay bounded and policy-correct over history, not
   * only over the recent `lookbackMs` window. `AtomicUnitSourceBackfillService` leaves a checkpoint
   * untouched when its adapter declares no horizon, so the pending gap code stays visible rather
   * than being silently cleared.
   */
  readonly backfillHorizonMs?: number
  /** Content-safe provenance for the retained horizon, when supplied by its canonical owner. */
  readonly historyBoundary?: AtomicUnitSourceHistoryBoundary

  /** Exact current tenant policy identity; omitted only by legacy compatibility adapters. */
  readAdmissionPolicy?(input: {
    tenantId: string
  }): Promise<AtomicUnitSourceAdmissionPolicySnapshot | null>

  /**
   * Tenants with eligible work inside the window, ascending and already bounded by `limit`.
   * `tenantIds` is normalized and enforced by every adapter before source or checkpoint work.
   */
  listTenantIds(input: {
    scanFloorAt: Date
    sourceCutoffAt?: Date
    chatBackfillTenantIds?: string[] | null
    limit: number
    tenantIds?: readonly string[] | null
  }): Promise<readonly string[]>

  /** Candidates after the cursor, ordered by `(cursorAt, sourceId)` ascending. */
  readCandidates(input: {
    tenantId: string
    pendingChat?: { includeHistory: boolean; sourceCutoffAt?: Date }
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
  }): Promise<readonly TCandidate[]>

  /**
   * Observation only: the source that has waited longest. A family that keeps its waiting sources in a list answers
   * from it. Any other family is asked for its next candidate.
   */
  readWaiting?(input: { tenantId: string; sourceCutoffAt?: Date }): Promise<{ sourceId: string } | null>

  /** Hand one candidate to the family's existing admission trigger. */
  dispatch(candidate: TCandidate): Promise<AtomicUnitSourceDiscoveryDispatch>
}
