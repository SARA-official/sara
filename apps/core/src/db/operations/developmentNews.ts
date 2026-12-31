import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { readKnowledge, restoreVisibility, setPageVisibility } from '../repositories/knowledgeRead'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

/** Entries that only log work. An overview counts them per day, the complete change list shows them. */
export const WORK_LOG_KINDS = ['attempt', 'regression', 'stoerung', 'ledger']

export type NewsPosition = { at: string; id: string }
export type NewsKey = { id: string; at: string; day: string }
export type NewsCount = { day: string; kind: string; state: 'valid' | 'replaced' | 'withdrawn'; count: number; revision?: string }
export type DevelopmentNews = {
  /** Transaction start is a conservative boundary for its repeatable-read snapshot. */
  cut: string | null
  keys: NewsKey[]
  counts: NewsCount[]
  /** Stored replacements only: which entry a listed key replaced, directly or through another one. */
  replaced: { id: string; by: string }[]
  /** Stored or corrected inside the window, about an event before it. */
  earlier: { count: number; from: string; to: string } | null
  release: string | null
}

/**
 * One set read of a window, ordered by when something happened, not by when it was stored.
 * It names entries and counts them. It releases no text: the caller passes the ids through the
 * evidence gate. The number of statements does not depend on the number of entries.
 */
export async function readDevelopmentNews(tx: Transaction<Database>, input: {
  tenantId: string; from: string; to: string; after?: NewsPosition; size: number; workLog: boolean; cut?: string | null
}): Promise<DevelopmentNews> {
  const { tenantId, from, to, after, size, workLog } = input
  // Never borrow a later page's clock. Stored event times alone cannot exclude a late commit.
  const cut = input.cut ? sql`${input.cut}::timestamptz` : sql`transaction_timestamp()`
  const end = sql`least(${to}::timestamptz, ${cut})`
  // The blocked entries are one set for the whole statement instead of one lookup per row.
  const previous = await setPageVisibility(tx, 'bulk')
  try {
    const scope = (alias: 'u' | 't') => sql`${sql.ref(alias + '.tenant_id')}=${tenantId}::uuid
      AND ${sql.ref(alias + '.workspace_key')}=${TENANT_WORKSPACE_KEY}::uuid`
    const { rows } = await sql<{ news: DevelopmentNews }>`
      WITH stored AS MATERIALIZED (
        SELECT u.id, u.observed_at, u.created_at,
          (u.observed_at AT TIME ZONE 'Europe/Vienna')::date AS day,
          CASE WHEN u.label_key ~* 'ledger' THEN 'ledger'
            ELSE coalesce(u.qualifiers_json#>>'{fields,kind}', substr(u.label_key, 5)) END AS kind,
          coalesce(u.qualifiers_json#>>'{fields,is_test}', 'false') = 'true' AS test
        ${readKnowledge('unit').from} u
        WHERE ${scope('u')} AND u.label_key LIKE 'dev.%'
          AND (u.observed_at >= ${from}::timestamptz AND u.observed_at < ${end}
            OR u.observed_at < ${from}::timestamptz AND u.created_at >= ${from}::timestamptz AND u.created_at < ${end})
          AND NOT EXISTS (SELECT 1 FROM public.atomic_unit_sara_hidden_v1 h WHERE h.tenant_id=u.tenant_id
            AND h.workspace_key=u.workspace_key AND h.unit_id=u.id)
          AND NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} tr WHERE tr.tenant_id=u.tenant_id
            AND tr.workspace_key=u.workspace_key AND tr.unit_id=u.id AND tr.deleted_at IS NOT NULL)
      ), closed AS MATERIALIZED (
        SELECT t.unit_id, (array_agg(t.next_state ORDER BY t.unit_sequence DESC))[1] AS state,
          (array_agg(t.superseding_unit_id ORDER BY t.unit_sequence DESC))[1] AS successor
        ${readKnowledge('transition').from} t
        WHERE ${scope('t')} AND (t.next_state = ANY('{superseded,invalidated,expired,archived}'::text[])
          OR t.transition_type = ANY('{user_retract,user_forget,retracted,user_reinstate}'::text[]))
        GROUP BY t.unit_id
      ), entries AS MATERIALIZED (
        SELECT s.id, s.observed_at, s.day, s.kind, CASE WHEN c.state IS NULL OR c.state='active' THEN 'valid'
          WHEN c.state='superseded' THEN 'replaced' ELSE 'withdrawn' END AS state
        FROM stored s LEFT JOIN closed c ON c.unit_id=s.id
        WHERE NOT s.test AND s.observed_at >= ${from}::timestamptz
      ), page AS MATERIALIZED (
        SELECT id, observed_at, day FROM entries
        WHERE state='valid' ${workLog ? sql`` : sql`AND NOT kind = ANY(${WORK_LOG_KINDS}::text[])`}
          ${after ? sql`AND (observed_at, id) < (${after.at}::timestamptz, ${after.id}::uuid)` : sql``}
        ORDER BY observed_at DESC, id DESC LIMIT ${size + 1}
      ), release AS (
        -- The running entry of the publish tool (SARA-239): the only note it writes, and every one replaces the one
        -- before through a stored link. Its wording is free and does not decide anything here.
        SELECT u.id FROM public.object_ref topic
        ${readKnowledge('unit').join} u ON u.tenant_id=topic.tenant_id AND u.subject_object_ref_id=topic.id
        WHERE topic.tenant_id=${tenantId}::uuid AND topic.object_type='dev_topic' AND topic.source_external_id='Allgemein'
          AND ${scope('u')} AND u.label_key='dev.finding' AND u.observed_at < ${end}
          AND u.qualifiers_json#>>'{fields,kind}'='note' AND u.qualifiers_json#>>'{fields,author}'='regression-net'
          AND EXISTS (SELECT 1 FROM closed before WHERE before.successor=u.id AND before.state='superseded')
          AND NOT EXISTS (SELECT 1 FROM closed c WHERE c.unit_id=u.id AND c.state<>'active')
        ORDER BY u.observed_at DESC, u.id DESC LIMIT 1
      ), chain AS (
        WITH RECURSIVE link(id, by) AS (
          SELECT c.unit_id, c.successor FROM closed c
          WHERE c.state='superseded' AND c.successor IN (SELECT id FROM page UNION SELECT id FROM release)
          UNION
          SELECT c.unit_id, link.by FROM closed c JOIN link ON c.successor=link.id WHERE c.state='superseded'
        ) SELECT * FROM link
      )
      SELECT jsonb_build_object(
        'cut', to_char(${cut} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'keys', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'day', day,
          'at', to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
          ORDER BY observed_at DESC, id DESC), '[]') FROM page),
        'counts', (SELECT coalesce(jsonb_agg(jsonb_build_object('day', day, 'kind', kind, 'state', state, 'count', n, 'revision', revision)
          ORDER BY day DESC, n DESC, kind, state), '[]') FROM (
            -- Detect a change even if the same number of entries now occupies this bucket.
            -- Fold the keyset in the existing count, without loading every id into a cursor.
            SELECT day, kind, state, count(*) AS n, bit_xor(hash_record_extended(ROW(id, observed_at), 0))::text AS revision
            FROM entries GROUP BY 1, 2, 3) c),
        'replaced', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'by', by)), '[]') FROM chain),
        'earlier', (SELECT CASE WHEN count(*) > 0 THEN jsonb_build_object('count', count(*), 'from', min(day), 'to', max(day)) END
          FROM stored WHERE NOT test AND observed_at < ${from}::timestamptz),
        'release', (SELECT id FROM release)) AS news
    `.execute(tx)
    await restoreVisibility(tx, previous)
    return rows[0]!.news
  } catch (error) {
    // An aborted transaction rejects SET too. Preserve the original database error.
    await restoreVisibility(tx, previous).catch(() => undefined)
    throw error
  }
}
