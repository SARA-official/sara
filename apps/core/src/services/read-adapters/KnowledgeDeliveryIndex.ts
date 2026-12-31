import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { readKnowledgeCandidates } from '../../db/repositories/atomicUnitKnowledge'
import { TENANT_WORKSPACE_KEY } from '../atomic-units/AtomicUnitStoreDomain'

/**
 * The caller owns a repeatable-read snapshot. Never retain process-local IDs, words
 * or decisions between calls. The v4 row triggers maintain postings in the same
 * commit as the units. Only a complete generation may narrow the vocabulary.
 */
export async function readKnowledgeDeliveryIndex(
  trx: Transaction<Database>, context: Parameters<typeof readKnowledgeCandidates>[1],
) {
  const { rows } = await timeStepAwait('knowledge.atomic.binding_revision_ms', () =>
    sql<{ gap: string | null }>`
      SELECT CASE
        WHEN format_version <> 1 THEN 'unsupported format'
        WHEN source_revision <= 0 OR policy_revision <= 0 THEN 'invalid revision'
        WHEN index_revision <> source_revision THEN 'index revision mismatch'
        WHEN next_validity_change_at <= statement_timestamp() THEN 'validity boundary passed'
      END AS gap
      FROM public.knowledge_delivery_revision
      WHERE tenant_id = ${context.input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
    `.execute(trx))
  const gap = rows.length ? rows[0]!.gap : 'missing revision'
  if (gap) console.warn('knowledge_delivery_index_gap', { reason: gap, reader: 'canonical' })
  // Both paths start with the live head and source filters. The sentence
  // reader can use postings only for a complete generation in this snapshot.
  const candidates = await timeStepAwait('knowledge.atomic.heads_ms', () =>
    readKnowledgeCandidates(trx, { ...context, deliveryIndex: gap === null ? 'indexed' : 'canonical' }))
  return { candidates, gap }
}
