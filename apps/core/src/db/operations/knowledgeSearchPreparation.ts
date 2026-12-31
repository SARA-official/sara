import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'

/**
 * The prepared search material of each member (V20261230160003). What belongs into it is decided there, once.
 * These calls only say when. The first two need the platform login, all others work for the member of the context.
 */
export type SearchMember = { tenantId: string; userId: string; role: string; embeddingRuntime: string | null }

/** Every active member, those with something to look at first. A new or changed member needs a complete pass. */
export async function listSearchMembers(db: Kysely<Database>): Promise<(SearchMember & { due: boolean })[]> {
  const { rows } = await sql<SearchMember & { due: boolean }>`
    SELECT r.tenant_id AS "tenantId", r.user_id AS "userId", r.role::text AS role, m.embedding_runtime AS "embeddingRuntime",
      (m.seen IS NULL OR m.role <> r.role::text OR m.complete_on <> (now() AT TIME ZONE 'UTC')::date
        OR (m.next_boundary IS NOT NULL AND m.next_boundary <= now()) OR pg_snapshot_xmax(m.seen) > pg_snapshot_xmax(pg_current_snapshot())
        OR EXISTS (SELECT FROM public.knowledge_search_change c WHERE c.tenant_id = r.tenant_id
          AND c.xid >= pg_snapshot_xmin(m.seen) AND NOT pg_visible_in_snapshot(c.xid, m.seen))) AS due
    FROM public.user_roles r JOIN public.user_profiles p USING (tenant_id, user_id)
    LEFT JOIN public.knowledge_search_member m ON m.tenant_id = r.tenant_id AND m.actor_id = r.user_id
    WHERE p.is_active AND r.role::text IN ('admin', 'user')
    ORDER BY due DESC, (m.seen IS NULL), m.checked_at, r.tenant_id, r.user_id
  `.execute(db)
  return rows
}

/** Forgets members who left, and changes that every member has seen. */
export async function dropSeenChanges(db: Kysely<Database>): Promise<void> {
  await sql`DELETE FROM public.knowledge_search_member m WHERE NOT EXISTS (
    SELECT FROM public.user_roles r JOIN public.user_profiles p USING (tenant_id, user_id)
    WHERE r.tenant_id = m.tenant_id AND r.user_id = m.actor_id AND r.role::text IN ('admin', 'user') AND p.is_active)`.execute(db)
  // A member without a row starts with a complete pass and needs no list.
  await sql`DELETE FROM public.knowledge_search_change c
    USING (SELECT t.tenant_id, min(pg_snapshot_xmin(coalesce(m.seen, m.pass_seen))) AS seen
      FROM (SELECT DISTINCT tenant_id FROM public.knowledge_search_change) t
      LEFT JOIN public.knowledge_search_member m USING (tenant_id) GROUP BY t.tenant_id) everybody
    WHERE c.tenant_id = everybody.tenant_id AND (everybody.seen IS NULL OR c.xid < everybody.seen
      -- Numbered by the database this one was restored from.
      OR c.xid > pg_snapshot_xmax(pg_current_snapshot()))`.execute(db)
}

/** The entries of a run stay in the database, because some of them may be hidden from this member. Core gets numbers. */
export async function startSearchPass(db: Kysely<Database>, development: boolean) {
  const { rows } = await sql<{ id: string; waiting: number | null }>`
    SELECT pass_id AS id, waiting FROM public.knowledge_search_pending(${development})`.execute(db)
  return { id: rows[0]!.id, complete: rows[0]!.waiting === null }
}

/** Looks at the next entries of the run. 0 when it is through. */
export async function refreshSearchPage(db: Kysely<Database>, pass: string, size: number): Promise<number> {
  const { rows } = await sql<{ looked: number }>`
    SELECT public.knowledge_search_refresh(${pass}::uuid, ${size}::integer) AS looked`.execute(db)
  return rows[0]!.looked
}

export async function finishSearchPass(db: Kysely<Database>, id: string): Promise<boolean> {
  const { rows } = await sql<{ finished: boolean }>`SELECT public.knowledge_search_finish(${id}::uuid) AS finished`.execute(db)
  return rows[0]!.finished
}

/**
 * How far the material of this member is. `complete`: everything stored before `since` is in it. Otherwise the first
 * pass has not ended: what lies behind `after` is still missing, and perhaps what was stored since the pass began.
 */
export type SearchProgress = { complete: boolean; since: string | null; after: string | null }
export async function readSearchProgress(db: Kysely<Database>, member: { tenantId: string; userId: string }): Promise<SearchProgress> {
  const { rows } = await sql<SearchProgress>`
    SELECT complete_on IS NOT NULL AS complete, (CASE WHEN complete_on IS NULL THEN pass_started_at ELSE checked_at END)::text AS since,
      CASE WHEN complete_on IS NULL THEN pass_after END AS after
    FROM public.knowledge_search_member
    WHERE tenant_id = ${member.tenantId}::uuid AND actor_id = ${member.userId}::uuid`.execute(db)
  return rows[0] ?? { complete: false, since: null, after: null }
}

export async function readUnitsWithoutVector(db: Kysely<Database>, after: string | null, size: number) {
  const { rows } = await sql<{ units: string[] }>`
    SELECT public.knowledge_search_without_vector(${after}::uuid, ${size}::integer) AS units`.execute(db)
  return rows[0]!.units
}

/**
 * The next `size` of the member's own sources, in the order of idx_object_ref_member_sources, and which of them have a
 * passage without a current vector of this model and never got the step that makes one. `next` is null after the last.
 */
export async function readSourcesWithoutVector(
  db: Kysely<Database>, member: { tenantId: string; userId: string }, wanted: { jobVersion: string; provider: string; model: string }, after: string | null, size: number
): Promise<{ ids: string[]; next: string | null }> {
  const { rows } = await sql<{ ids: string[]; next: string | null }>`
    WITH page AS MATERIALIZED (
      SELECT r.tenant_id, r.id, r.source_hash FROM public.object_ref r
      WHERE r.tenant_id = ${member.tenantId}::uuid AND coalesce(r.owner_user_id, r.creator_user_id) = ${member.userId}::uuid
        AND NOT r.no_ai_usage AND r.deleted_at IS NULL AND r.id > ${after ?? '00000000-0000-0000-0000-000000000000'}::uuid
      ORDER BY r.id LIMIT ${size}
    )
    SELECT (SELECT id FROM page ORDER BY id DESC LIMIT 1) AS next, coalesce(array_agg(r.id ORDER BY r.id), '{}') AS ids
    FROM page r
    WHERE EXISTS (SELECT FROM public.rag_chunk c WHERE c.tenant_id = r.tenant_id AND c.object_ref_id = r.id
        AND c.is_current AND c.owner_kind = 'source' AND c.invalidated_at IS NULL AND c.source_hash = r.source_hash
        AND NOT EXISTS (SELECT FROM public.prepared_chunk_embedding e WHERE e.tenant_id = c.tenant_id AND e.rag_chunk_id = c.id
          AND e.embedding_provider = ${wanted.provider} AND e.embedding_model = ${wanted.model}
          AND e.is_current AND e.status = 'ready' AND e.invalidated_at IS NULL))
      AND NOT EXISTS (SELECT FROM public.prepared_job j WHERE j.tenant_id = r.tenant_id AND j.object_ref_id = r.id
        AND j.lane = 'prepared.embedding' AND j.source_hash = r.source_hash AND j.job_version = ${wanted.jobVersion})`.execute(db)
  return rows[0]!
}

export async function rememberVectorsRequested(db: Kysely<Database>, runtime: string | null): Promise<void> {
  await sql`SELECT public.knowledge_search_vectors_requested(${runtime})`.execute(db)
}
