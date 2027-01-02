import { sql, type Kysely } from 'kysely'
import { isEmbeddingRuntimeMissing, modelRuntimeAccessor } from '../../ai-runtime/ModelRuntimeAccessor'
import type { Database } from '../../config/database'
import { readMemoryNeighborSourcesPage } from '../../db/repositories/atomicUnitMemoryReceipts'
import {
  readSourcesWithoutVector, readUnitsWithoutVector, rememberVectorsRequested, type SearchMember,
} from '../../db/operations/knowledgeSearchPreparation'
import { availableEmbeddingSources } from './PreparedSourceVisibility'
import { EMBEDDING_JOB_VERSION, PreparedRetrievalPipelineService } from './PreparedRetrievalPipelineService'

/** Never the text of an error: it can name an entry. */
export function maintenanceErrorCode(error: unknown): string {
  const value = error as { code?: unknown; message?: unknown } | null
  return typeof value?.code === 'string' ? value.code
    : typeof value?.message === 'string' ? value.message.match(/^[A-Z][A-Z0-9_]+(?![a-z])/)?.[0] ?? 'UNKNOWN' : 'UNKNOWN'
}

export type CatchUpProgress = { runtime: string; step: 'entries' | 'sources'; after: string | null; queued: number }

/** The model that makes vectors for this member now, or null while there is no key. */
async function currentRuntime(db: Kysely<Database>, member: SearchMember): Promise<{ provider: string; model: string } | null> {
  try {
    const { provider, model } = await modelRuntimeAccessor.resolveEmbedding({ db, tenantId: member.tenantId, userId: member.userId,
      runtimeKey: 'prepared.embedding.chunk', sourceType: 'prepared-retrieval', endpointPath: '/embeddings' })
    return { provider, model }
  } catch (error) {
    if (isEmbeddingRuntimeMissing(error)) return null
    throw error
  }
}

/**
 * Queues the embedding step for what was stored while there was no key, once per model, and again after each
 * complete pass of the search. Queues only: the prepared.embedding lane keeps its own checks, budget and retries,
 * and a source that has its job or its vectors already gets no second one.
 *
 * Runs in the member's own context until `proceed` ends it. Returns where to go on, or null when done.
 */
export async function catchUpEmbeddings(
  db: Kysely<Database>, member: SearchMember, before: CatchUpProgress | undefined, proceed: () => boolean
): Promise<CatchUpProgress | null> {
  const current = await currentRuntime(db, member)
  const runtime = current && `${current.provider}:${current.model}`
  if (runtime === member.embeddingRuntime) return null
  if (!current || !runtime) {
    await rememberVectorsRequested(db, null)
    return null
  }
  const pipeline = new PreparedRetrievalPipelineService(db)
  const at = before?.runtime === runtime ? { ...before } : { runtime, step: 'entries' as CatchUpProgress['step'], after: null as string | null, queued: 0 }
  const { tenantId } = member
  const attempt = async (work: () => Promise<unknown>) => {
    // One source that is gone or changing does not hold back the others. The next complete pass looks again.
    try { if (await work()) at.queued++ } catch (error) {
      if (isEmbeddingRuntimeMissing(error)) throw error
      console.warn('Embedding catch-up skipped a source', { tenant_id: tenantId, code: maintenanceErrorCode(error) })
    }
  }
  while (at.step === 'entries') {
    if (!proceed()) return at
    const units = await readUnitsWithoutVector(db, at.after, 50)
    if (!units.length) { at.step = 'sources'; at.after = null; break }
    const sources = new Set<string>()
    for (let after: string | null | undefined; after !== null;) {
      const page = await readMemoryNeighborSourcesPage(db, tenantId, units, after)
      for (const row of page.rows) sources.add(row.source_object_ref_id)
      after = page.next
    }
    for (const objectRefId of await availableEmbeddingSources(db, member, [...sources])) await attempt(() => pipeline.ensureRepresentations({ tenantId, objectRefId }))
    at.after = units.at(-1)!
  }
  for (;;) {
    if (!proceed()) return at
    const { ids, next } = await readSourcesWithoutVector(db, member, { jobVersion: EMBEDDING_JOB_VERSION, ...current }, at.after, 200)
    if (!next) break
    for (const objectRefId of await availableEmbeddingSources(db, member, ids)) await attempt(() => pipeline.ensureNext({ tenantId, objectRefId }))
    at.after = next
  }
  // Only resume receipts waiting for this member's key. The pass rechecks the source and
  // binds the current representation jobs without replaying the model or the writer.
  await db.updateTable('prepared_job')
    .set({ status: 'pending', run_after: new Date(), attempt: sql`greatest(attempt - 1, 0)` })
    .where('tenant_id', '=', tenantId).where('lane', '=', 'prepared.atomic_unit')
    .where('job_version', '=', 'chat_memory_pass').where('status', '=', 'completed')
    .where(sql<boolean>`metrics_json #>> '{memory_pass,requested_by_user_id}' = ${member.userId}
      AND metrics_json #> '{neighbor_wait,missingEmbeddingKey}' = 'true'::jsonb`).execute()
  await rememberVectorsRequested(db, runtime)
  if (at.queued) console.info('Embedding catch-up queued', { tenant_id: tenantId, user_id: member.userId, sources: at.queued })
  return null
}
