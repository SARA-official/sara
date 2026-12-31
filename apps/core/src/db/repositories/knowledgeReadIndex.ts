import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { developmentKnowledgeSearchDocument, knowledgeDecryptedSearchVectors, type DecryptedKnowledgeSearchRow } from './atomicUnitKnowledge'
import { readKnowledge } from './knowledgeRead'

type Trx = Transaction<Database>
export type KnowledgeRevision = {
  source_revision: string
  policy_revision: string
  format_version: number
  next_boundary: string | null
  tenant_role: string
}
export type IndexActor = { tenantId: string; userId: string }

export async function refreshKnowledgeBoundary(trx: Trx, actor: IndexActor) {
  await sql`SELECT public.refresh_knowledge_read_boundary()
    FROM public.knowledge_delivery_revision
    WHERE tenant_id=${actor.tenantId}::uuid AND public.app_current_user_id()=${actor.userId}::uuid
      AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND next_validity_change_at<=statement_timestamp()
  `.execute(trx)
}

export async function readKnowledgeRevision(trx: Trx, actor: IndexActor) {
  // Retain microseconds for the CAS. A JavaScript Date would round this value.
  const result = await sql<KnowledgeRevision>`
    SELECT source_revision,policy_revision,format_version,next_validity_change_at::text AS next_boundary,
           public.app_current_tenant_role() AS tenant_role
    FROM public.knowledge_delivery_revision
    WHERE tenant_id=${actor.tenantId}::uuid AND tenant_id=public.app_current_tenant_id()
      AND public.app_current_user_id()=${actor.userId}::uuid AND NOT public.app_is_platform_admin()
      AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND source_revision=index_revision AND format_version=1
      AND (next_validity_change_at IS NULL OR next_validity_change_at>statement_timestamp())
  `.execute(trx)
  return result.rows[0]
}

export async function bindKnowledgeScope(trx: Trx, digest: string) {
  await sql`SELECT set_config('app.knowledge_scope_hash',${digest},true)`.execute(trx)
}

export type ReadyKnowledgeEpoch = KnowledgeRevision & {
  epoch: string
  /** Newest source revision this epoch tracked in place (S27/S28), null before the first catch-up. */
  tracked_revision: string | null
  /** Units changed after the build cut, read live by the fresh overlay (S25). */
  changed_ids: string[]
  built_at: string
  /** Increases on every in-place delta publish; invalidates derived order caches. */
  content_revision: string
}

// An epoch is useful only on this same actor-bound transaction. S2 RLS checks
// membership, policy, source, index, validity and the view HMAC on every read.
// S25: the policy accepts the tracked chain, so during a handover several rows
// of one view can pass. Read the newest chain, never an older cut.
export async function readReadyKnowledgeEpoch(trx: Trx, digest: string) {
  await bindKnowledgeScope(trx, digest)
  return (await sql<ReadyKnowledgeEpoch>`
    SELECT epoch,source_revision,policy_revision,format_version,next_boundary::text,tenant_role,
      tracked_revision::text AS tracked_revision,changed_ids::text[] AS changed_ids,built_at::text AS built_at,
      content_revision::text AS content_revision
    FROM public.knowledge_read_epoch_v1
    WHERE scope_digest=decode(${digest},'hex') AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid
      AND ready AND format_version=1
    ORDER BY tracked_revision DESC NULLS LAST,built_at DESC
    LIMIT 1
  `.execute(trx)).rows[0]
}

export async function writeKnowledgeBlock(trx: Trx, epoch: string, revision: KnowledgeRevision,
  operation: 'start' | 'append' | 'finish', batch: unknown) {
  const { rows } = await sql<{ result: string | null }>`
    SELECT public.publish_knowledge_read_epoch(${epoch}::uuid,${revision.source_revision}::bigint,
      ${revision.policy_revision}::bigint,${revision.format_version}::integer,${revision.next_boundary}::timestamptz,
      ${operation},${JSON.stringify(batch)}::jsonb)::text AS result
  `.execute(trx)
  return rows[0]!.result
}

export async function writeKnowledgeDelta(trx: Trx, epoch: string, revision: KnowledgeRevision,
  operation: 'start' | 'append' | 'finish', batch: unknown) {
  const { rows } = await sql<{ result: string | null }>`
    SELECT public.publish_knowledge_read_delta(${epoch}::uuid,${revision.source_revision}::bigint,
      ${revision.policy_revision}::bigint,${revision.format_version}::integer,${revision.next_boundary}::timestamptz,
      ${operation},${JSON.stringify(batch)}::jsonb)::text AS result`.execute(trx)
  return rows[0]!.result
}

/** Stable d anchor and the old shards of the keys a delta will rewrite. */
export async function readKnowledgeDeltaBase(trx: Trx, epoch: string, keys: readonly string[]) {
  const result = await sql<{ base_d: string; shards: string[] }>`
    SELECT coalesce((max(d)/512+1)*512,0)::text AS base_d,
      coalesce(array_agg(DISTINCT (d/512)::text) FILTER (WHERE unit_id=ANY(${[...keys]}::uuid[])),'{}') AS shards
    FROM public.knowledge_read_member_v1 WHERE epoch=${epoch}::uuid`.execute(trx)
  return { base_d: Number(result.rows[0]!.base_d), shards: (result.rows[0]!.shards ?? []).map(Number) }
}

// Follow both ends of a correction, a change of head and a conflict group.
// UNION terminates cycles without restricting the number of hops.
export async function knowledgeRefreshClosure(trx: Trx, tenantId: string, ids: readonly string[], includeTies = false) {
  const result = await sql<{ id: string }>`
    WITH RECURSIVE affected(id) AS (
      SELECT unnest(${ids}::uuid[])
      UNION
      SELECT adjacent.id FROM affected a CROSS JOIN LATERAL (
        SELECT unnest(ARRAY[t.unit_id,t.superseding_unit_id,t.prior_head_unit_id,t.new_head_unit_id]) id
        ${readKnowledge('transition').from} t
        WHERE t.tenant_id=${tenantId}::uuid AND t.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
          AND a.id IN (t.unit_id,t.superseding_unit_id,t.prior_head_unit_id,t.new_head_unit_id)
        UNION ALL
        SELECT other.current_unit_id ${readKnowledge('head').from} h
        ${readKnowledge('head').join} other ON other.tenant_id=h.tenant_id AND other.workspace_key=h.workspace_key
          AND other.contradiction_group_id=h.contradiction_group_id
        WHERE h.tenant_id=${tenantId}::uuid AND h.current_unit_id=a.id
        UNION ALL
        SELECT peer.unit_id ${readKnowledge('transition').from} t
        ${readKnowledge('transition').join} peer ON peer.tenant_id=t.tenant_id AND peer.workspace_key=t.workspace_key
          AND peer.contradiction_group_id=t.contradiction_group_id
        WHERE t.tenant_id=${tenantId}::uuid AND t.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
          AND t.unit_id=a.id AND t.contradiction_group_id IS NOT NULL
        ${includeTies ? sql`UNION ALL
          SELECT peer.id ${readKnowledge('unit').from} u
          ${readKnowledge('unit').join} peer ON peer.tenant_id=u.tenant_id AND peer.workspace_key=u.workspace_key
          WHERE u.tenant_id=${tenantId}::uuid AND u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND u.id=a.id
            AND peer.label_key LIKE 'dev.%' AND (
              date_trunc('milliseconds',peer.observed_at)=date_trunc('milliseconds',u.observed_at)
              OR (u.label_key IN ('dev.issue','dev.finding') AND peer.label_key IN ('dev.issue','dev.finding')
                AND (u.qualifiers_ciphertext IS NOT NULL OR peer.qualifiers_ciphertext IS NOT NULL
                  OR peer.qualifiers_json #>> '{fields,issue_id}' = u.qualifiers_json #>> '{fields,issue_id}')))` : sql``}
      ) adjacent WHERE adjacent.id IS NOT NULL
    ) SELECT id FROM affected
  `.execute(trx)
  return result.rows.map(row => row.id)
}

// Use PostgreSQL's native lexemes and saturated positions. Only already
// admitted encrypted payloads are reconstructed, never a retirement notice.
export async function readIndexLexemes(trx: Trx, actor: IndexActor, ids: string[],
  decrypted: DecryptedKnowledgeSearchRow[], development: boolean) {
  const plain = development ? sql`
    SELECT payload.id,to_tsvector('simple',
      ${developmentKnowledgeSearchDocument(sql`payload.value_json`,sql`payload.qualifiers_json`)}) AS vector
    FROM jsonb_to_recordset(${JSON.stringify(decrypted)}::jsonb) payload(id text,value_json jsonb,qualifiers_json jsonb)
  ` : knowledgeDecryptedSearchVectors(decrypted)
  return (await sql<{ id: string; lexeme: string; frequency: number; positions: number[]; tags: string[] }>`
    WITH decoded AS (${plain})
    SELECT u.id,word.lexeme,cardinality(word.positions) AS frequency,word.positions,
      ARRAY(SELECT 'tri:'||x FROM unnest(public.show_trgm(word.lexeme)) x
        UNION SELECT 'de:'||x FROM unnest(ts_lexize('pg_catalog.german_stem',word.lexeme)) x
        UNION SELECT 'en:'||x FROM unnest(ts_lexize('pg_catalog.english_stem',word.lexeme)) x
        UNION SELECT 'start:'||left(word.lexeme,n) FROM generate_series(1,3) n) AS tags
    ${readKnowledge('unit').from} u LEFT JOIN decoded ON decoded.id::uuid=u.id
    CROSS JOIN LATERAL unnest(coalesce(decoded.vector,u.search_tsv)) word
    WHERE u.tenant_id=${actor.tenantId}::uuid AND u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
      AND u.id=ANY(${ids}::uuid[])
  `.execute(trx)).rows
}
