/** Consumer contract retained while all SQL lives in the canonical DB repository. */
import { AtomicUnitReviewDataRepository, ATOMIC_REVIEW_TRANSITIONS_PER_TARGET,
  type AtomicUnitReviewRepository, type AtomicUnitReviewTransitionRecord } from '../../../db/repositories/atomicUnitReview'
export type { AtomicUnitReviewRepository, AtomicUnitReviewObjectRecord, AtomicUnitReviewTransitionRecord,
  AtomicUnitReviewRelationCandidateRecord, AtomicUnitReviewActionSnapshot,
  AtomicUnitReviewActionSnapshotResult } from '../../../db/repositories/atomicUnitReview'

export class KyselyAtomicUnitReviewRepository extends AtomicUnitReviewDataRepository implements AtomicUnitReviewRepository {
  async searchObjects(input: Parameters<AtomicUnitReviewRepository['searchObjects']>[0]) {
    const page = await this.searchObjectsPage(input)
    return { items: page.rows, hasMore: page.next !== null }
  }

  async listRelationCandidates(input: Parameters<AtomicUnitReviewRepository['listRelationCandidates']>[0]) {
    const page = await this.listRelationCandidatesPage(input)
    return { items: page.rows, omittedCount: page.next === null ? 0 : 1 }
  }

  async listUnitTransitions(input: Parameters<AtomicUnitReviewRepository['listUnitTransitions']>[0]) {
    const ids = [...new Set(input.unitIds.filter(Boolean))].slice(0, 100)
    const grouped = new Map<string, AtomicUnitReviewTransitionRecord[]>()
    if (!ids.length) return grouped
    const maximum = ids.length * (ATOMIC_REVIEW_TRANSITIONS_PER_TARGET + 1)
    let after: string | null = null
    let scanned = 0
    do {
      const page = await this.listUnitTransitionsPage({ ...input, unitIds: ids, after,
        size: Math.min(500, maximum - scanned) })
      scanned += page.rows.length
      for (const row of page.rows) {
        const records = grouped.get(row.unit_id) ?? []
        if (records.length >= ATOMIC_REVIEW_TRANSITIONS_PER_TARGET) continue
        records.push({ id: row.id, targetId: row.unit_id, sequence: Number(row.unit_sequence),
          transitionType: row.transition_type, previousState: row.previous_state,
          nextState: row.next_state, reason: row.reason_code, actorType: row.actor_type,
          operationId: row.transition_operation_id, effectiveAt: row.effective_at })
        grouped.set(row.unit_id, records)
      }
      after = page.next
    } while (after && scanned < maximum)
    return grouped
  }
}
