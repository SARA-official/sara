import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database, AtomicUnitCandidateStatus } from '../../config/database'
import { resolveTenantConnection } from '../connection'

export function readCompletenessHeads(db: Kysely<Database>, tenantId: string, objectRefId: string) {
  return readKnowledge('head').select((db.isTransaction ? db : resolveTenantConnection(tenantId)))
    .where('tenant_id', '=', tenantId)
    .where('subject_object_ref_id', '=', objectRefId)
    // Contested heads also have a null current_unit_id by design. Only active heads
    // without a current unit count as incomplete publication.
    .where('exposure_state', '=', 'active')
    .where('current_unit_id', 'is', null)
    .select(({ fn }) => fn.countAll<string>().as('active_without_current_unit'))
    .executeTakeFirst()
}

import { keysetPage } from '../paging'

export const UNRECONCILED_CANDIDATE_STATUSES: readonly AtomicUnitCandidateStatus[] = [
  'pending',
  'needs_review',
]

export const MAX_COMPLETENESS_CANDIDATE_BATCH_SIZE = 500

/** The verdict only reads unreconciled statuses. Filter on the existing index before
 * row visibility work for terminal candidates, without narrowing the subject batch. */
export function atomicCandidateStatusCountsQuery(
  tenantId: string,
  objectRefIds: readonly string[]
) {
  if (objectRefIds.length > MAX_COMPLETENESS_CANDIDATE_BATCH_SIZE)
    throw new Error('Candidate count batch exceeds 500 subjects')
  return sql<{ subject_object_ref_id: string; status: AtomicUnitCandidateStatus; count: string }>`(
    SELECT subject_object_ref_id, status, count(*)::text AS count
    FROM public.atomic_unit_candidate
    WHERE tenant_id = ${tenantId}::uuid AND subject_object_ref_id = ANY(${[...objectRefIds]}::uuid[])
      AND status IN (${sql.join(UNRECONCILED_CANDIDATE_STATUSES)})
    GROUP BY subject_object_ref_id, status)`
}

export function readCandidateStatusCountsPage(
  db: Kysely<Database>,
  tenantId: string,
  objectRefIds: readonly string[],
  after?: string | null
) {
  const query = (db.isTransaction ? db : resolveTenantConnection(tenantId))
    .selectFrom(atomicCandidateStatusCountsQuery(tenantId, objectRefIds).as('counts'))
    .select(['subject_object_ref_id', 'status', 'count'])
  return keysetPage({ query, key: ['subject_object_ref_id', 'status'], after })
}
