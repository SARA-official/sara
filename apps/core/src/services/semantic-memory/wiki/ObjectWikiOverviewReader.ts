import { sql, type Kysely } from 'kysely'
import type { ObjectWikiOverviewPage, ObjectWikiOverviewResponse, WikiLanguage } from '@sara/contracts'
import type { Database } from '../../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import { lookupDisplayNames } from '../../atomic-units/AtomicUnitMemoryInspectionService'
import { OBJECT_WIKI_WORKSPACE_KEY } from './ObjectWikiProjectionContracts'

type Kind = ObjectWikiOverviewPage['object_type']
type Head = {
  object_type: Kind
  object_id: string
  exposure_state: string
  unit_count: number | null
  contested_count: number | null
  rewriting: boolean
}

/** Reads metadata only: this path must never read or regenerate a wiki page. */
export class ObjectWikiOverviewReader {
  constructor(private readonly db: Kysely<Database>) {}

  async read(input: { tenantId: string; language: WikiLanguage; limit: number; offset: number; q?: string }): Promise<ObjectWikiOverviewResponse> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
      await sql`SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)`.execute(trx)
      const result = await sql<Head>`
        WITH selected AS (
          SELECT DISTINCT ON (o.object_type, o.object_id)
            o.object_type, o.object_id, o.id AS object_ref_id, h.exposure_state,
            h.current_projection_id, h.workspace_key
          FROM public.object_projection_head h
          JOIN public.object_ref o ON o.tenant_id = h.tenant_id AND o.id = h.object_ref_id
          WHERE h.tenant_id = ${input.tenantId}::uuid
            AND h.workspace_key = ${OBJECT_WIKI_WORKSPACE_KEY}::uuid
            AND h.projection_type = 'object_wiki' AND h.exposure_state IN ('current', 'stale')
            AND o.object_type IN ('contact', 'company', 'initiative')
            AND o.deleted_at IS NULL AND NOT o.no_ai_usage AND o.visibility_scope IN ('tenant', 'scope')
            AND (o.object_type <> 'contact' OR EXISTS (
              SELECT 1 FROM public.contact c WHERE c.tenant_id = o.tenant_id AND c.id = o.object_id
                AND c.deleted_at IS NULL AND ${connectorContactAiVisibilityPredicate({tenantIdColumn:'c.tenant_id',contactIdColumn:'c.id'})}
            ))
          ORDER BY o.object_type, o.object_id, (h.language = ${input.language}) DESC, h.updated_at DESC, h.id DESC
        )
        SELECT s.object_type, s.object_id::text, s.exposure_state,
          (p.coverage_json->>'unit_count')::integer AS unit_count,
          (p.coverage_json->>'contested_count')::integer AS contested_count,
          EXISTS (SELECT 1 FROM public.prepared_job j
            WHERE j.tenant_id = ${input.tenantId}::uuid AND j.object_ref_id = s.object_ref_id
              AND j.lane = 'prepared.object_wiki' AND j.status IN ('pending', 'retry_scheduled', 'running')) AS rewriting
        FROM selected s
        LEFT JOIN public.object_projection p ON p.tenant_id = ${input.tenantId}::uuid
          AND p.workspace_key = s.workspace_key AND p.id = s.current_projection_id
      `.execute(trx)
      const names = new Map<Kind, ReadonlyMap<string, string>>()
      for (const kind of ['contact', 'company', 'initiative'] as const) {
        names.set(kind, await lookupDisplayNames(trx, input.tenantId, kind,
          result.rows.filter(row => row.object_type === kind).map(row => row.object_id), true))
      }
      const pages: ObjectWikiOverviewPage[] = result.rows.map(row => {
        const needs = row.contested_count ?? 0
        const state = row.rewriting ? 'rewriting' : row.exposure_state === 'stale' ? 'outdated'
          : needs > 0 ? 'needs_you' : row.unit_count !== null && row.unit_count < 3 ? 'thin' : 'current'
        return { object_type: row.object_type, object_id: row.object_id,
          name: names.get(row.object_type)?.get(row.object_id) ?? row.object_id,
          state, needs_you_count: needs, unit_count: row.unit_count }
      })
      pages.sort ( (a, b) => a.name.localeCompare(b.name) || a.object_type.localeCompare(b.object_type) || a.object_id.localeCompare(b.object_id))
      const summary: ObjectWikiOverviewResponse['summary'] = { total: pages.length, rewriting: 0, outdated: 0, needs_you: 0, thin: 0, current: 0 }
      for (const page of pages) summary[page.state]++
      const q = input.q?.trim().toLocaleLowerCase()
      const filtered = q ? pages.filter(page => page.name.toLocaleLowerCase().includes(q)) : pages
      const has_more = input.offset + input.limit < filtered.length
      return { pages: filtered.slice(input.offset, input.offset + input.limit), summary,
        total: filtered.length, has_more, truncated: has_more }
    })
  }
}
