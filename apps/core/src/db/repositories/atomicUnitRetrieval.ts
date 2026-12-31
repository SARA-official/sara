import { atomicUnitRepresentationOwnerGenerationHash, ATOMIC_UNIT_REPRESENTATION_CONTRACT, ATOMIC_UNIT_REPRESENTATION_RENDERER } from '../../services/atomic-units/AtomicUnitRepresentationRenderer'
import { readKnowledge, withKnowledgeReadMode } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import type { RawBuilder } from 'kysely'
import type {
  AtomicRepresentationRow,
  AtomicDerivationRow,
} from '../../services/retrieval/RetrievalGatewayService'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'

export function readAtomicRepresentationsPage(
  db: Kysely<Database>,
  tenantId: string,
  admittedUnits: boolean,
  vector: RawBuilder<unknown>,
  queryEmbedding: { provider: string; model: string; dimensions: number },
  objectTypeClause: RawBuilder<unknown>,
  completeUnitIds: string[] | undefined,
  overfetch: number,
  lineageVisibility: RawBuilder<boolean>,
  after?: string | null
) {
  const rows = sql<AtomicRepresentationRow & { sort_head_id: string }>`(
          SELECT
            binding.id::text AS binding_id, ${admittedUnits ? sql`binding.id::text` : sql`head.id::text`} AS sort_head_id,
            binding.owner_kind,
            binding.owner_key,
            binding.owner_atomic_unit_id::text AS owner_atomic_unit_id,
            binding.owner_head_key,
            binding.owner_head_version,
            binding.owner_source_version,
            binding.owner_source_hash,
            binding.semantic_fingerprint,
            binding.lineage_object_ref_id::text AS lineage_object_ref_id,
            binding.language,
            binding.binding_version,
            binding.owner_generation_hash,
            binding.representation_contract,
            binding.renderer,
            binding.embedding_provider,
            binding.embedding_model,
            binding.embedding_runtime,
            binding.embedding_dimensions,
            binding.embedding_index_contract,
            chunk.id::text AS chunk_id,
            chunk.chunk_hash,
            lineage.object_type AS lineage_object_type,
            lineage.source_hash AS lineage_source_hash,
            lineage.source_version AS lineage_source_version,
            lineage.source_provider AS lineage_source_provider,
            ${lineageVisibility} AS lineage_source_visible,
            ${connectorContactAiVisibilityPredicate({
              tenantIdColumn: 'lineage.tenant_id',
              contactIdColumn: 'lineage.object_id',
            })} AS lineage_contact_ai_visible,
            lineage.visibility_scope AS lineage_visibility_scope,
            (lineage.deleted_at IS NOT NULL) AS lineage_deleted,
            lineage.no_ai_usage AS lineage_no_ai_usage,
            ${
              admittedUnits
                ? sql``
                : sql`head.exposure_state AS head_exposure_state,
            head.head_version AS head_version_current,
            head.current_unit_id::text AS head_current_unit_id,
            unit.label_key AS unit_label_key,
            unit.label_schema_version AS unit_label_schema_version,
            unit.valid_from AS unit_valid_from,
            unit.valid_until AS unit_valid_until,
            unit.sensitivity AS unit_sensitivity,`
            }
            (embedding.vector_data <=> ${vector})::float8 AS distance
          FROM public.prepared_chunk_embedding AS embedding
          JOIN public.rag_chunk AS chunk
            ON chunk.tenant_id = embedding.tenant_id
           AND chunk.id = embedding.rag_chunk_id
           AND chunk.source_hash = embedding.source_hash
           AND chunk.is_current = TRUE
           AND chunk.owner_kind <> 'source'
          JOIN public.atomic_unit_representation_binding AS binding
            ON binding.tenant_id = chunk.tenant_id
           AND binding.artifact_rag_chunk_id = chunk.id
           AND binding.exposure_state = 'active'
           AND binding.owner_generation_hash = chunk.source_hash
          JOIN public.object_ref AS lineage
            ON lineage.tenant_id = binding.tenant_id
           AND lineage.id = binding.lineage_object_ref_id
          ${
            admittedUnits
              ? sql``
              : sql`LEFT ${readKnowledge('unit').join} AS unit
            ON unit.tenant_id = binding.tenant_id
           AND unit.id = binding.owner_atomic_unit_id
          LEFT ${readKnowledge('head').join} AS head
            ON head.tenant_id = binding.tenant_id
           AND head.current_unit_id = binding.owner_atomic_unit_id`
          }
          WHERE embedding.tenant_id = ${tenantId}::uuid
            AND embedding.status = 'ready'
            AND embedding.is_current = TRUE
            AND embedding.invalidated_at IS NULL
            AND embedding.embedding_provider = ${queryEmbedding.provider}
            AND embedding.embedding_model = ${queryEmbedding.model}
            AND embedding.embedding_dim = ${queryEmbedding.dimensions}
            ${objectTypeClause}
            ${completeUnitIds
              ? sql`AND binding.owner_atomic_unit_id = ANY(${completeUnitIds}::uuid[])`
              : sql`AND lineage.object_type <> 'dev_ledger_event'`}
          ORDER BY distance ASC, binding.owner_key ASC, chunk.id ASC
          ${completeUnitIds ? sql`` : sql`LIMIT ${overfetch}`}
        )`
  let query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'binding_id',
      'owner_kind',
      'owner_key',
      'owner_atomic_unit_id',
      'owner_head_key',
      'owner_head_version',
      'owner_source_version',
      'owner_source_hash',
      'semantic_fingerprint',
      'lineage_object_ref_id',
      'language',
      'binding_version',
      'owner_generation_hash',
      'representation_contract',
      'renderer',
      'embedding_provider',
      'embedding_model',
      'embedding_runtime',
      'embedding_dimensions',
      'embedding_index_contract',
      'chunk_id',
      'chunk_hash',
      'lineage_object_type',
      'lineage_source_hash',
      'lineage_source_version',
      'lineage_source_provider',
      'lineage_source_visible',
      'lineage_contact_ai_visible',
      'lineage_visibility_scope',
      'lineage_deleted',
      'lineage_no_ai_usage',
      'distance',
      'sort_head_id',
    ])
  if (!admittedUnits)
    query = query.select([
      'head_exposure_state',
      'head_version_current',
      'head_current_unit_id',
      'unit_label_key',
      'unit_label_schema_version',
      'unit_valid_from',
      'unit_valid_until',
      'unit_sensitivity',
    ])
  return keysetPage({
    query,
    key: ['distance', 'owner_key', 'chunk_id', 'sort_head_id', 'binding_id'],
    after,
  }).then((page) => ({
    rows: page.rows.map(({ sort_head_id: _id, ...row }) => row) as AtomicRepresentationRow[],
    next: page.next,
  }))
}

/** The representation distance set of the admitted Units, without a per-row projection.
 * Rank-only callers read the ordering and the cosine, so no binding, head, label or
 * lineage column travels with it and the set is aggregated once per Unit. */
function atomicUnitRankSource(
  tenantId: string,
  vector: RawBuilder<unknown>,
  queryEmbedding: { provider: string; model: string; dimensions: number },
  objectTypes: readonly string[],
  admittedUnitIds: string[] | RawBuilder<unknown>
) {
  const objectTypeClause = objectTypes.length
    ? sql`AND lineage.object_type IN (${sql.join(objectTypes.map((value) => sql`${value}`))})`
    : sql``
  return sql`
          FROM public.prepared_chunk_embedding AS embedding
          JOIN public.rag_chunk AS chunk
            ON chunk.tenant_id = embedding.tenant_id
           AND chunk.id = embedding.rag_chunk_id
           -- The UUID joins identify the rows. Treat the correlated hashes as
           -- fail-closed version checks, not independent join selectivities.
           AND COALESCE(chunk.source_hash = embedding.source_hash, FALSE)
           AND chunk.is_current = TRUE
           AND chunk.owner_kind <> 'source'
          JOIN public.atomic_unit_representation_binding AS binding
            ON binding.tenant_id = chunk.tenant_id
           AND binding.artifact_rag_chunk_id = chunk.id
           AND binding.exposure_state = 'active'
           AND COALESCE(binding.owner_generation_hash = chunk.source_hash, FALSE)
          ${objectTypes.length
            ? sql`JOIN public.object_ref AS lineage
            ON lineage.tenant_id = binding.tenant_id
           AND lineage.id = binding.lineage_object_ref_id`
            : sql``}
          WHERE embedding.tenant_id = ${tenantId}::uuid
            AND embedding.status = 'ready'
            AND embedding.is_current = TRUE
            AND embedding.invalidated_at IS NULL
            AND embedding.embedding_provider = ${queryEmbedding.provider}
            AND embedding.embedding_model = ${queryEmbedding.model}
            AND embedding.embedding_dim = ${queryEmbedding.dimensions}
            ${objectTypeClause}
            ${Array.isArray(admittedUnitIds)
              ? sql`AND binding.owner_atomic_unit_id = ANY(${admittedUnitIds}::uuid[])`
              : sql`AND binding.owner_atomic_unit_id IN (${admittedUnitIds})
                AND binding.owner_kind='stored_unit' AND chunk.owner_kind=binding.owner_kind
                AND chunk.owner_atomic_unit_id=binding.owner_atomic_unit_id
                AND chunk.object_ref_id=binding.lineage_object_ref_id
                AND chunk.owner_head_key IS NOT DISTINCT FROM binding.owner_head_key
                AND chunk.owner_head_version IS NOT DISTINCT FROM binding.owner_head_version
                AND binding.embedding_provider=embedding.embedding_provider
                AND binding.embedding_model=embedding.embedding_model
                AND binding.embedding_dimensions=embedding.embedding_dim AND embedding.vector_data IS NOT NULL
                AND binding.representation_kind='canonical' AND embedding.embedding_version=1
                AND binding.representation_contract=${ATOMIC_UNIT_REPRESENTATION_CONTRACT}
                AND binding.renderer=${ATOMIC_UNIT_REPRESENTATION_RENDERER}
                AND binding.embedding_index_contract='prepared_chunk_embedding.v1'`}`
}

/** One row per admitted Unit with its nearest representation distance, in one query.
 * Without `limit` the list stays complete; a caller that fuses only the nearest ranks
 * passes its existing cut instead of paging the complete set. */
export function atomicRankRelation(
  tenantId: string,
  admittedUnitIds: string[] | RawBuilder<unknown>,
  vector: RawBuilder<unknown>,
  queryEmbedding: { provider: string; model: string; dimensions: number },
  objectTypes: readonly string[],
  limit?: number
) {
  return sql<{ owner_atomic_unit_id: string; distance: number }>`(
          SELECT scored.owner_atomic_unit_id::text AS owner_atomic_unit_id, min(scored.distance) AS distance
          FROM (
            SELECT binding.owner_atomic_unit_id,
              (embedding.vector_data <=> ${vector})::float8 AS distance
            ${atomicUnitRankSource(tenantId, vector, queryEmbedding, objectTypes, admittedUnitIds)}
            -- Keep distance evaluation below the group sort. PostgreSQL otherwise sorts
            -- vector references by unit and fetches their TOAST pages in UUID order.
            OFFSET 0
          ) AS scored
          GROUP BY scored.owner_atomic_unit_id
          ORDER BY distance ASC, owner_atomic_unit_id ASC
          ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
        )`
}

export function readAtomicUnitRankOnly(
  db: Kysely<Database>, ...args: Parameters<typeof atomicRankRelation>
) {
  const rows = atomicRankRelation(...args)
  return connection(db, args[0])
    .selectFrom(rows.as('ranked_atomic_units'))
    .select(['owner_atomic_unit_id', 'distance'])
    .execute()
}

export type AtomicRepresentationVectorRow = {
  unit_id: string; embedding_id: string; object_type: string; embedding: string
}

/** Dense vector copy of the admitted Units for the epoch builder. Same FROM/WHERE as
 * `atomicUnitRankSource` with the lineage join and an empty objectTypes list; the epoch
 * stores one row per vector so the door reader no longer joins the live embedding chain. */
export async function readAtomicRepresentationVectors(
  db: Kysely<Database>, tenantId: string, unitIds: string[],
  runtime: { provider: string; model: string; dimensions: number }
): Promise<AtomicRepresentationVectorRow[]> {
  if (!unitIds.length) return []
  const rows = await connection(db, tenantId)
    .selectFrom(sql<{ unit_id: string; embedding_id: string; object_type: string; embedding: string }>`(
      SELECT binding.owner_atomic_unit_id::text AS unit_id,
        embedding.id::text AS embedding_id,
        lineage.object_type,
        embedding.vector_data::text AS embedding
      FROM public.prepared_chunk_embedding AS embedding
      JOIN public.rag_chunk AS chunk
        ON chunk.tenant_id = embedding.tenant_id
       AND chunk.id = embedding.rag_chunk_id
       AND COALESCE(chunk.source_hash = embedding.source_hash, FALSE)
       AND chunk.is_current = TRUE
       AND chunk.owner_kind <> 'source'
      JOIN public.atomic_unit_representation_binding AS binding
        ON binding.tenant_id = chunk.tenant_id
       AND binding.artifact_rag_chunk_id = chunk.id
       AND binding.exposure_state = 'active'
       AND COALESCE(binding.owner_generation_hash = chunk.source_hash, FALSE)
      JOIN public.object_ref AS lineage
        ON lineage.tenant_id = binding.tenant_id
       AND lineage.id = binding.lineage_object_ref_id
      WHERE embedding.tenant_id = ${tenantId}::uuid
        AND embedding.status = 'ready'
        AND embedding.is_current = TRUE
        AND embedding.invalidated_at IS NULL
        AND embedding.embedding_provider = ${runtime.provider}
        AND embedding.embedding_model = ${runtime.model}
        AND embedding.embedding_dim = ${runtime.dimensions}
        AND binding.owner_atomic_unit_id = ANY(${unitIds}::uuid[])
    )`.as('vectors'))
    .select(['unit_id', 'embedding_id', 'object_type', 'embedding'])
    .execute()
  return rows
}

/** Metadata coverage for already source-authorized owners. No model call is needed. */
export async function readAtomicRepresentationCoverage(
  db: Kysely<Database>, tenantId: string, admittedUnitIds: string[],
  runtime: { provider: string; model: string },
  population = false,
): Promise<Set<string>> {
  if (!admittedUnitIds.length) return new Set()
  const ids = [...new Set(admittedUnitIds)]
  // A sentence search already holds the full admitted population in one bulk
  // snapshot. Resolve each active head once, with the point read's same tie-break.
  const read = (reader: Kysely<Database>) =>
    sql<{ unit_id: string; workspace_key: string; head_key: string | null;
      head_version: string | null; semantic_fingerprint: string; canonical_meaning_hash: string;
      owner_generation_hash: string }>`
      /* shape:atomic_representation_coverage_v2 */
      ${population ? sql`WITH requested AS MATERIALIZED (SELECT unnest(${ids}::uuid[]) AS id),
        active_heads AS MATERIALIZED (
          SELECT DISTINCT ON (h.workspace_key, h.current_unit_id)
            h.workspace_key, h.current_unit_id, h.head_key_hash, h.head_version
          ${readKnowledge('head').from} h
          WHERE h.tenant_id = ${tenantId}::uuid AND h.exposure_state = 'active'
            AND h.current_unit_id IN (SELECT id FROM requested)
          ORDER BY h.workspace_key, h.current_unit_id, h.id
        )` : sql`SELECT c.*
      FROM unnest(${ids}::uuid[]) AS ids(id)
      CROSS JOIN LATERAL (`}
        SELECT DISTINCT unit.id::text AS unit_id, unit.workspace_key::text,
          encode(head.head_key_hash, 'hex') AS head_key, head.head_version::text,
          encode(unit.semantic_fingerprint, 'hex') AS semantic_fingerprint,
          encode(unit.canonical_meaning_hash, 'hex') AS canonical_meaning_hash,
          binding.owner_generation_hash
        ${readKnowledge('unit').from} AS unit
        ${population ? sql`JOIN requested ids ON unit.id=ids.id
        LEFT JOIN active_heads head ON head.workspace_key=unit.workspace_key AND head.current_unit_id=unit.id`
        : sql`LEFT JOIN LATERAL (
          SELECT h.head_key_hash, h.head_version ${readKnowledge('head').from} AS h
          WHERE h.tenant_id=unit.tenant_id AND h.workspace_key=unit.workspace_key
            AND h.current_unit_id=unit.id AND h.exposure_state='active'
          ORDER BY h.id LIMIT 1
        ) AS head ON TRUE`}
        JOIN public.atomic_unit_representation_binding AS binding
          ON binding.tenant_id=unit.tenant_id AND binding.workspace_key=unit.workspace_key
          AND binding.owner_atomic_unit_id=unit.id AND binding.owner_kind='stored_unit'
          AND binding.exposure_state='active' AND binding.representation_kind='canonical'
          AND binding.owner_head_key IS NOT DISTINCT FROM encode(head.head_key_hash, 'hex')
          AND binding.owner_head_version IS NOT DISTINCT FROM head.head_version
          AND binding.semantic_fingerprint=encode(unit.semantic_fingerprint, 'hex')
          AND binding.canonical_meaning_hash=encode(unit.canonical_meaning_hash, 'hex')
          AND binding.representation_contract=${ATOMIC_UNIT_REPRESENTATION_CONTRACT}
          AND binding.renderer=${ATOMIC_UNIT_REPRESENTATION_RENDERER}
          AND binding.embedding_index_contract='prepared_chunk_embedding.v1'
          AND binding.embedding_provider=${runtime.provider} AND binding.embedding_model=${runtime.model}
        ${readKnowledge('source').join} AS derivation
          ON derivation.tenant_id=unit.tenant_id AND derivation.workspace_key=unit.workspace_key
          AND derivation.unit_id=unit.id AND derivation.source_object_ref_id=binding.lineage_object_ref_id
        JOIN public.object_ref AS source
          ON source.tenant_id=derivation.tenant_id AND source.id=derivation.source_object_ref_id
          AND source.source_hash=encode(derivation.source_hash, 'hex')
          AND source.source_version::text=derivation.source_version
          AND source.deleted_at IS NULL AND NOT source.no_ai_usage
        JOIN public.rag_chunk AS chunk
          ON chunk.tenant_id=binding.tenant_id AND chunk.id=binding.artifact_rag_chunk_id
          AND chunk.is_current AND chunk.source_hash=binding.owner_generation_hash
          AND chunk.owner_atomic_unit_id=unit.id AND chunk.owner_kind='stored_unit'
          AND chunk.owner_head_key IS NOT DISTINCT FROM binding.owner_head_key
          AND chunk.owner_head_version IS NOT DISTINCT FROM binding.owner_head_version
          AND chunk.object_ref_id=binding.lineage_object_ref_id
        JOIN public.prepared_chunk_embedding AS embedding
          ON embedding.tenant_id=chunk.tenant_id AND embedding.rag_chunk_id=chunk.id
          AND embedding.source_hash=chunk.source_hash AND embedding.status='ready'
          AND embedding.is_current AND embedding.invalidated_at IS NULL
          AND embedding.embedding_provider=${runtime.provider} AND embedding.embedding_model=${runtime.model}
          AND embedding.embedding_version=1 AND embedding.embedding_dim=binding.embedding_dimensions
          AND embedding.embedding_dim>0 AND embedding.vector_data IS NOT NULL
        WHERE unit.tenant_id=${tenantId}::uuid
        ${population ? sql`` : sql`AND unit.id=ids.id OFFSET 0) AS c`}
    `.execute(reader)
  const rows = population ? await read(connection(db, tenantId))
    : await withKnowledgeReadMode(connection(db, tenantId), 'point', read)
  return new Set(rows.rows.filter(row => row.owner_generation_hash === atomicUnitRepresentationOwnerGenerationHash({
    schema: 'sara.atomic-retrieval-representation-owner.v1', kind: 'stored_unit',
    tenant_id: tenantId, workspace_key: row.workspace_key, atomic_unit_id: row.unit_id,
    head_key: row.head_key, head_version: row.head_version === null ? null : Number(row.head_version),
    semantic_fingerprint: row.semantic_fingerprint, canonical_meaning_hash: row.canonical_meaning_hash,
  })).map(row => row.unit_id))
}

/** Counted in one query over the ranking distance set: how many admitted Units carry a
 * representation at all, and how many of them reach the similarity floor. The number is
 * exact, so a caller no longer needs a second full read for it. */
export function countAtomicUnitsWithSimilarity(
  db: Kysely<Database>,
  tenantId: string,
  admittedUnitIds: string[],
  vector: RawBuilder<unknown>,
  queryEmbedding: { provider: string; model: string; dimensions: number },
  objectTypes: readonly string[],
  minimumSimilarity: number
) {
  const rows = sql<{ indexed_count: number | string; similar_count: number | string }>`(
          SELECT count(*)::int AS indexed_count,
            count(*) FILTER (WHERE LEAST(1, GREATEST(-1, 1 - distance)) >= ${minimumSimilarity})::int AS similar_count
          FROM (
            SELECT min(embedding.vector_data <=> ${vector})::float8 AS distance
            ${atomicUnitRankSource(tenantId, vector, queryEmbedding, objectTypes, admittedUnitIds)}
            GROUP BY binding.owner_atomic_unit_id
          ) AS similar_units
        )`
  return connection(db, tenantId)
    .selectFrom(rows.as('similar_unit_count'))
    .select(['indexed_count', 'similar_count'])
    .executeTakeFirstOrThrow()
    .then((row) => ({ indexed: Number(row.indexed_count), similar: Number(row.similar_count) }))
}

export function readAtomicDerivationLineagePage(
  db: Kysely<Database>,
  tenantId: string,
  unitIds: string[],
  sourceVisibility: RawBuilder<boolean>,
  after?: string | null
) {
  const rows = sql<AtomicDerivationRow & { derivation_id: string }>`(
        SELECT
          derivation.id::text AS derivation_id, derivation.unit_id::text AS unit_id,
          derivation.source_object_ref_id::text AS source_object_ref_id,
          source.object_type,
          derivation.source_version::text AS source_version,
          encode(derivation.source_hash, 'hex') AS source_hash,
          source.source_version AS current_version,
          source.source_hash AS current_hash,
          source.source_provider,
          ${connectorContactAiVisibilityPredicate({
            tenantIdColumn: 'source.tenant_id',
            contactIdColumn: 'source.object_id',
          })} AS contact_ai_visible,
          source.visibility_scope,
          (source.deleted_at IS NOT NULL) AS deleted,
          source.no_ai_usage,
          ${sourceVisibility} AS source_visible
        ${readKnowledge('source').from} AS derivation
        JOIN public.object_ref AS source
          ON source.tenant_id = derivation.tenant_id
         AND source.id = derivation.source_object_ref_id
        WHERE derivation.tenant_id = ${tenantId}::uuid
          AND derivation.unit_id IN (${sql.join(unitIds.map((value) => sql`${value}::uuid`))})
      )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'unit_id',
      'source_object_ref_id',
      'object_type',
      'source_version',
      'source_hash',
      'current_version',
      'current_hash',
      'source_provider',
      'contact_ai_visible',
      'visibility_scope',
      'deleted',
      'no_ai_usage',
      'source_visible',
      'derivation_id',
    ])
  return keysetPage({ query, key: 'derivation_id', after })
}
