import type { ReviewSnapshot, WorkGateRef } from './contracts'

/** Adapter over the existing canonical review source; this foundation creates no review table. */
export interface ExistingReviewSourcePort {
  loadReview(input: { tenantId: string; reviewRef: WorkGateRef }): Promise<ReviewSnapshot | null>
}

/** Adapter over canonical child/result/evidence owners used by completion and idle evaluation. */
export interface RequiredAndIncorporatedSourcePort {
  loadRequiredChildRefs(input: {
    tenantId: string
    workRef: WorkGateRef
  }): Promise<readonly WorkGateRef[]>
  loadPersistedIncorporationEvidence(input: {
    tenantId: string
    workRef: WorkGateRef
    resultRef: WorkGateRef
  }): Promise<readonly WorkGateRef[]>
}
