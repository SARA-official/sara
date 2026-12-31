import { readKnowledge } from './knowledgeRead'
import { CompiledQuery, QueryCreator, sql, type Kysely, type QueryExecutor } from 'kysely'
import type { Database } from '../../config/database'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { INITIATIVE_VIRTUAL_UNIT_PROVIDER_KEY } from '../../services/semantic-memory/registries/VirtualUnitProviderRegistry'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

// Both the certified cache and the source reader must account for the entire manifest.
// The outer SELECT binds p (projection and object type) and missing (unseen unit IDs).
const allMissingUnitsAreVirtual = sql`(
  NOT EXISTS (SELECT 1 FROM missing)
  OR (
    -- Virtual initiative units have no stored link. The provider count is
    -- pre-admission, so it alone cannot excuse a missing private unit.
    p.object_type = 'initiative'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(p.coverage_json->'virtual_sources') provider
      WHERE provider->>'provider_key' = ${INITIATIVE_VIRTUAL_UNIT_PROVIDER_KEY}
        AND provider->>'object_type' = p.object_type AND provider->>'status' = 'read'
        AND (provider->>'unit_count')::int >= (SELECT count(*) FROM missing)
    )
    AND NOT EXISTS (
      SELECT 1 FROM missing m
      WHERE m.unit_id IS NULL OR public.atomic_unit_visible_v1(p.tenant_id, p.workspace_key, m.unit_id)
    )
  )
)`

// Evaluate on the selected row, before decrypting it. Filtering the version query
// itself could silently promote an older version when the newest one is private.
export const wikiRecordVisibleToActor = sql<boolean>`(
  projection.projection_type <> 'object_wiki' OR EXISTS (
    WITH manifest AS MATERIALIZED (
      SELECT (entry->>'unit_id')::uuid AS unit_id
      FROM jsonb_array_elements(projection.source_lineage_json) entry
    ), missing AS MATERIALIZED (
      SELECT m.unit_id FROM manifest m
      WHERE NOT EXISTS (
        SELECT 1 ${readKnowledge('unit').from} AS u
        WHERE u.tenant_id = projection.tenant_id AND u.workspace_key = projection.workspace_key
          AND u.id = m.unit_id
      )
    )
    SELECT 1 FROM (
      SELECT projection.tenant_id, projection.workspace_key, projection.coverage_json, r.object_type
      FROM public.object_ref r
      WHERE r.tenant_id = projection.tenant_id AND r.id = projection.object_ref_id
        AND r.deleted_at IS NULL AND NOT r.no_ai_usage
    ) p
    WHERE coalesce((p.coverage_json->>'unit_count')::int, 0) <= (SELECT count(*) FROM manifest)
      AND ${allMissingUnitsAreVirtual}
  )
)`

const PROJECTION_GUCS = [
  ['app.knowledge_projection_id', 'id'],
  ['app.atomic_unit_visibility_mode', 'mode'],
  ['app.knowledge_candidate_ids', 'ids'],
  ['app.knowledge_edge_scope', 'edges'],
] as const

/** Run one projection-scoped reader on a pinned connection and restore its caller's GUCs. */
export function withKnowledgeProjectionHint<DB, Result>(
  db: Kysely<DB>, tenantId: string, projectionId: string,
  read: (executor: QueryExecutor) => Promise<Result>
): Promise<Result> {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return readInDatabaseTransaction(connection, async (trx, owned) => {
    const tx = trx.getExecutor()
    return tx.provideConnection(async client => {
      const executor = tx.withConnectionProvider({ provideConnection: use => use(client) })
      const session = { getExecutor: () => executor }
      const { rows: [prior] } = await sql<{
        id: string | null; mode: string | null; ids: string | null; edges: string | null
      }>`
        WITH prior AS MATERIALIZED (
          SELECT current_setting('app.knowledge_projection_id', true) AS id,
                 current_setting('app.atomic_unit_visibility_mode', true) AS mode,
                 current_setting('app.knowledge_candidate_ids', true) AS ids,
                 current_setting('app.knowledge_edge_scope', true) AS edges
        )
        SELECT prior.*, set_config('app.knowledge_projection_id', ${projectionId}::uuid::text, true),
               set_config('app.atomic_unit_visibility_mode', 'bulk', true),
               set_config('app.knowledge_candidate_ids', '', true),
               set_config('app.knowledge_edge_scope', '', true)
        FROM prior
      `.execute(session)

      let result: Result | undefined
      let readFailed = false
      let readError: unknown
      try { result = await read(executor) } catch (error) { readFailed = true; readError = error }
      if (!owned) {
        let restoreFailed = false
        let restoreError: unknown
        try {
          const statements = PROJECTION_GUCS.map(([setting, key]) => {
            const value = prior?.[key]
            if (value === null || value === undefined) return `RESET ${setting}`
            const hex = Buffer.from(value, 'utf8').toString('hex')
            return `SELECT set_config('${setting}', convert_from(decode('${hex}', 'hex'), 'UTF8'), true)`
          })
          await client.executeQuery(CompiledQuery.raw(statements.join('; ')))
        } catch (error) { restoreFailed = true; restoreError = error }
        if (restoreFailed) {
          if (readFailed) {
            throw new AggregateError([readError, restoreError], 'Projection read and GUC restoration both failed', { cause: readError })
          }
          throw new AggregateError([restoreError], 'Projection GUC restoration failed; result was withheld', { cause: restoreError })
        }
      }
      if (readFailed) throw readError
      return result as Result
    })
  }, 'read committed')
}

export function readProjectionLineagePage(
  db: Kysely<Database>,
  input: { tenantId: string; projectionId: string; objectRefId: string },
  after?: string | null
) {
  const rows = sql<{
    source_ref_id: string | null
    source_version: string | null
    source_hash: string | null
    admitted: boolean
    present: boolean | null
  }>`(
      WITH projected AS MATERIALIZED (
        SELECT tenant_id, workspace_key, unit_id
        ${readKnowledge('projection').from}
        WHERE tenant_id = ${input.tenantId}::uuid
          AND projection_id = ${input.projectionId}::uuid
      ), parent AS MATERIALIZED (
        SELECT p.tenant_id, p.workspace_key, p.source_lineage_json, p.coverage_json, r.object_type
        FROM public.object_projection p
        JOIN public.object_ref r ON r.tenant_id = p.tenant_id AND r.id = p.object_ref_id
        WHERE p.tenant_id = ${input.tenantId}::uuid
          AND p.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND p.id = ${input.projectionId}::uuid
          AND p.object_ref_id = ${input.objectRefId}::uuid
          AND r.deleted_at IS NULL AND NOT r.no_ai_usage
      ), scope AS MATERIALIZED (
        -- Complete the unrestricted projection scan before narrowing the edge
        -- policies. Include visible links outside the manifest in this snapshot.
        SELECT set_config('app.knowledge_candidate_ids', coalesce(array_agg(unit_id)::text, '{}'), true) AS ids
        FROM projected
      ), missing AS MATERIALIZED (
        -- The immutable manifest includes every unit, even if reader RLS hides its link.
        SELECT (entry->>'unit_id')::uuid AS unit_id
        FROM parent, jsonb_array_elements(parent.source_lineage_json) entry
        EXCEPT SELECT unit_id FROM projected
      ), admission AS MATERIALIZED (
        SELECT EXISTS (
          SELECT 1 FROM parent p
          WHERE coalesce((p.coverage_json->>'unit_count')::int, 0)
              <= (SELECT count(*) FROM projected) + (SELECT count(*) FROM missing)
            AND ${allMissingUnitsAreVirtual}
        ) AS admitted
      ), sources AS (
        SELECT source.source_object_ref_id::text AS source_ref_id,
               source.source_version::text, encode(source.source_hash, 'hex') AS source_hash
        FROM projected
        LEFT ${readKnowledge('source').join} AS source
          ON source.tenant_id = projected.tenant_id
         AND source.workspace_key = projected.workspace_key AND source.unit_id = projected.unit_id
        UNION
        SELECT evidence.evidence_object_ref_id::text AS source_ref_id,
               evidence.source_version::text, encode(evidence.source_hash, 'hex') AS source_hash
        FROM projected
        ${readKnowledge('evidence').join} AS evidence
          ON evidence.tenant_id = projected.tenant_id
         AND evidence.workspace_key = projected.workspace_key AND evidence.unit_id = projected.unit_id
      )
      SELECT admission.admitted, source_rows.*
      FROM admission CROSS JOIN scope
      LEFT JOIN LATERAL (
        SELECT true AS present, sources.* FROM sources WHERE scope.ids IS NOT NULL OFFSET 0
      ) source_rows ON admission.admitted
    )`
  return withKnowledgeProjectionHint(db, input.tenantId, input.projectionId, async executor => {
    const query = new QueryCreator<Database>({ executor })
      .selectFrom(rows.as('repository_rows'))
      .select(['source_ref_id', 'source_version', 'source_hash', 'admitted', 'present'])
    const page = await keysetPage({ query, key: ['source_ref_id', 'source_version', 'source_hash'], after })
    return {
      admitted: page.rows[0]?.admitted === true,
      rows: page.rows.flatMap(({ admitted, present, ...source }) => admitted && present ? [source] : []),
      next: page.next,
    }
  })
}
