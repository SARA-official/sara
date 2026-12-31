// Which stored entries say a name: the whole name, word after word, by the word index of the entries. Every name has a
// page of its own, the newest first, so that a person with many entries takes nothing away from another one.
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { readKnowledge, withPointVisibility } from '../repositories/knowledgeRead'
import { matchesSearchActor, type SearchActor } from './knowledgeOriginals'

/** Kinds that were noted as something still to come. */
const openKinds = ['open_question', 'next_action', 'commitment']
const page = { newest: 25, open: 10 }

export type NamePage = {
  name: string
  /** Entries that hold and say the name, before their sources are checked. */
  total: number
  /** The newest ones and the newest open points, newest first. */
  ids: string[]
  open: string[]
  /** All entries down to this time are on the page. Null: all there are. */
  reaches: string | null
}

/** Finds candidates only. What the reader may see is decided by the check of the originals. Null: not this reader. */
export async function readNamePages(tx: Transaction<Database>, actor: SearchActor, names: readonly string[]): Promise<NamePage[] | null> {
  // The query of each name stands before the entries are looked at. Built beside them, it kept the index from being used.
  const { rows } = await withPointVisibility(tx, () => sql<{ allowed: boolean; pages: NamePage[] }>`
    WITH named AS MATERIALIZED (
      SELECT name, phraseto_tsquery('simple', name) AS query FROM unnest(${[...new Set(names)]}::text[]) name
    ), hits AS (
      SELECT named.name, u.id, u.observed_at, u.unit_type = ANY(${openKinds}::text[]) AS open,
        row_number() OVER (PARTITION BY named.name ORDER BY u.observed_at DESC, u.id) AS place
      FROM named ${readKnowledge('unit').join} u ON u.tenant_id = ${actor.tenantId}::uuid AND u.workspace_key = ${actor.workspace}::uuid AND u.search_tsv @@ named.query
      -- The index also knows the qualifiers of an entry. The name has to stand in what it says.
      WHERE to_tsvector('simple', u.value_json::text) @@ named.query AND u.label_key NOT LIKE 'dev.%' AND (u.valid_from IS NULL OR u.valid_from <= now()) AND (u.valid_until IS NULL OR u.valid_until > now())
        AND EXISTS (SELECT 1 ${readKnowledge('head').from} h WHERE h.tenant_id = u.tenant_id AND h.workspace_key = u.workspace_key
          AND h.current_unit_id = u.id AND h.exposure_state = 'active')
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY name, open ORDER BY place) AS open_place FROM hits
    ), pages AS (
      SELECT name, count(*)::int AS total,
        array_agg(id ORDER BY place) FILTER (WHERE place <= ${page.newest} OR open AND open_place <= ${page.open}) AS ids,
        coalesce(array_agg(id ORDER BY place) FILTER (WHERE open AND (place <= ${page.newest} OR open_place <= ${page.open})), '{}') AS open,
        CASE WHEN count(*) > ${page.newest} THEN max(observed_at) FILTER (WHERE place = ${page.newest}) END AS reaches
      FROM ranked GROUP BY name
    )
    SELECT ${matchesSearchActor(actor)} AS allowed, coalesce((SELECT jsonb_agg(to_jsonb(pages)) FROM pages), '[]'::jsonb) AS pages
  `.execute(tx))
  return rows[0]?.allowed ? rows[0].pages : null
}
