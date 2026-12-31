import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import type {
  AtomicUnitRepresentationPersistence,
  AtomicUnitRepresentationBindingRow,
  AtomicUnitRepresentationNewBinding,
  AtomicUnitRepresentationBindingLookup,
  AtomicUnitRepresentationChunkRow,
  AtomicUnitRepresentationBindingPatch,
  AtomicUnitRepresentationArtifactPreview,
} from '../../services/atomic-units/AtomicUnitRepresentationStore'
import { resolveTenantConnection } from '../connection'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { keysetPage } from '../paging'

const BINDING_COLUMNS = [
  'id',
  'tenant_id',
  'workspace_key',
  'owner_key',
  'owner_kind',
  'owner_atomic_unit_id',
  'owner_head_key',
  'owner_head_version',
  'owner_virtual_provider_id',
  'owner_virtual_provider_version',
  'owner_subject_object_ref_id',
  'owner_primary_scope_object_ref_id',
  'owner_source_object_ref_id',
  'owner_source_version',
  'owner_source_hash',
  'semantic_fingerprint',
  'canonical_meaning_hash',
  'lineage_object_ref_id',
  'representation_kind',
  'language',
  'artifact_rag_chunk_id',
  'exposure_state',
  'binding_version',
  'owner_generation_hash',
  'representation_contract',
  'renderer',
  'embedding_provider',
  'embedding_model',
  'embedding_runtime',
  'embedding_dimensions',
  'embedding_index_contract',
  'winning_operation_id',
  'created_at',
  'updated_at',
] as const

/**
 * Kysely persistence over `atomic_unit_representation_binding` and the owner-tagged `rag_chunk`
 * columns. It never touches `atomic_unit`: virtual owners exist only as bindings and chunks.
 */
export class AtomicUnitRepresentationRepository implements Omit<
  AtomicUnitRepresentationPersistence,
  'listBindingsForStoredUnit'
> {
  constructor(private readonly suppliedDb: Kysely<Database> | Transaction<Database>) {}

  private connection(tenantId: string) {
    const currentTenant = getDatabaseTenantContext()?.tenantId
    if (
      !tenantId ||
      tenantId !== tenantId.trim() ||
      (currentTenant && currentTenant !== tenantId)
    ) {
      throw new Error('Atomic Unit representation requires its verified tenant scope.')
    }
    return this.suppliedDb.isTransaction ? this.suppliedDb : resolveTenantConnection(tenantId)
  }

  async findBinding(lookup: AtomicUnitRepresentationBindingLookup) {
    const row = await this.connection(lookup.tenant_id)
      .selectFrom('atomic_unit_representation_binding')
      .select(BINDING_COLUMNS)
      .where('tenant_id', '=', lookup.tenant_id)
      .where('workspace_key', '=', lookup.workspace_key)
      .where('owner_key', '=', lookup.owner_key)
      .where('representation_kind', '=', lookup.representation_kind)
      .where('language', '=', lookup.language)
      .executeTakeFirst()
    return row ? normalizeBindingRow(row) : null
  }

  async upsertPendingBinding(row: AtomicUnitRepresentationNewBinding) {
    const now = new Date()
    const persisted = await this.connection(row.tenant_id)
      .insertInto('atomic_unit_representation_binding')
      .values({
        id: randomUUID(),
        ...row,
        binding_version: 1,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict
          .columns(['tenant_id', 'workspace_key', 'owner_key', 'representation_kind', 'language'])
          .doUpdateSet({
            owner_head_key: row.owner_head_key,
            owner_head_version: row.owner_head_version,
            owner_virtual_provider_version: row.owner_virtual_provider_version,
            owner_primary_scope_object_ref_id: row.owner_primary_scope_object_ref_id,
            owner_source_object_ref_id: row.owner_source_object_ref_id,
            owner_source_version: row.owner_source_version,
            owner_source_hash: row.owner_source_hash,
            canonical_meaning_hash: row.canonical_meaning_hash,
            lineage_object_ref_id: row.lineage_object_ref_id,
            exposure_state: row.exposure_state,
            binding_version: sql`public.atomic_unit_representation_binding.binding_version + 1`,
            owner_generation_hash: row.owner_generation_hash,
            representation_contract: row.representation_contract,
            renderer: row.renderer,
            embedding_provider: null,
            embedding_model: null,
            embedding_runtime: null,
            embedding_dimensions: null,
            embedding_index_contract: null,
            winning_operation_id: null,
            updated_at: now,
          })
      )
      .returning(BINDING_COLUMNS)
      .executeTakeFirstOrThrow()
    return normalizeBindingRow(persisted)
  }

  async writeArtifactChunk(input: {
    binding: AtomicUnitRepresentationBindingRow
    chunk: AtomicUnitRepresentationChunkRow
  }) {
    const now = new Date()
    const db = this.connection(input.binding.tenant_id)
    const write = async (trx: Kysely<Database> | Transaction<Database>) => {
      if (input.binding.artifact_rag_chunk_id) {
        await trx
          .updateTable('rag_chunk')
          .set({ is_current: false, invalidated_at: now, updated_at: now })
          .where('tenant_id', '=', input.binding.tenant_id)
          .where('id', '=', input.binding.artifact_rag_chunk_id)
          .where('owner_kind', '!=', 'source')
          .execute()
      }
      const { id, chunk_text, ...rest } = input.chunk
      const metadataJson = sql`${JSON.stringify({
        representation: {
          kind: 'canonical',
          owner_kind: input.chunk.owner_kind,
          binding_id: input.binding.id,
          binding_version: input.binding.binding_version,
        },
      })}::jsonb`
      // `rag_chunk_source_unique (tenant_id, object_ref_id, source_hash, chunk_index, chunk_hash)`
      // is a plain unique constraint that does not include `is_current`, so re-materializing an
      // unchanged owner generation — the recovery path after a failed embedding — collides with
      // the artifact it just retired. The identity tuple is the artifact's identity, so the
      // colliding row IS this artifact: revive it instead of inserting a duplicate. A source
      // chunk can never collide, because it carries the object's own source_hash while a
      // representation chunk carries the owner generation hash.
      const artifact = await trx
        .insertInto('rag_chunk')
        .values({
          id,
          ...rest,
          chunk_text,
          source_text_segment_id: null,
          // `sparse_doc` is `GENERATED ALWAYS AS (to_tsvector('simple', COALESCE(chunk_text,'')))
          // STORED` on the real schema, so it must not be written: Postgres rejects the insert
          // with 428C9 "cannot insert a non-DEFAULT value into column". Measured against the
          // `pnpm test-db` container by AtomicUnitRepresentationStore.integration.test.ts.
          metadata_json: metadataJson,
          trust_tier: 'derived',
          invalidated_at: null,
          created_at: now,
          updated_at: now,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['tenant_id', 'object_ref_id', 'source_hash', 'chunk_index', 'chunk_hash'])
            .doUpdateSet({
              chunk_text,
              language: rest.language,
              token_count: rest.token_count,
              metadata_json: metadataJson,
              is_current: true,
              invalidated_at: null,
              updated_at: now,
            })
        )
        .returning('id')
        .executeTakeFirstOrThrow()
      const updated = await trx
        .updateTable('atomic_unit_representation_binding')
        .set({ artifact_rag_chunk_id: artifact.id, updated_at: now })
        .where('tenant_id', '=', input.binding.tenant_id)
        .where('id', '=', input.binding.id)
        .where('binding_version', '=', input.binding.binding_version)
        .where('owner_generation_hash', '=', input.binding.owner_generation_hash)
        .returning(BINDING_COLUMNS)
        .executeTakeFirstOrThrow()
      return normalizeBindingRow(updated)
    }
    return db.isTransaction ? write(db) : db.transaction().execute(write)
  }

  async updateBinding(
    binding: Pick<AtomicUnitRepresentationBindingRow, 'id' | 'tenant_id'> &
      Partial<
        Pick<AtomicUnitRepresentationBindingRow, 'binding_version' | 'owner_generation_hash'>
      >,
    patch: AtomicUnitRepresentationBindingPatch
  ) {
    let query = this.connection(binding.tenant_id)
      .updateTable('atomic_unit_representation_binding')
      .set({ ...patch, updated_at: new Date() })
      .where('tenant_id', '=', binding.tenant_id)
      .where('id', '=', binding.id)
    // Materialization passes its actual generation/version. An older asynchronous embedding
    // must never activate over a newer pending owner generation or a concurrent replacement.
    if (binding.binding_version !== undefined)
      query = query.where('binding_version', '=', binding.binding_version)
    if (binding.owner_generation_hash !== undefined)
      query = query.where('owner_generation_hash', '=', binding.owner_generation_hash)
    const updated = await query.returning(BINDING_COLUMNS).executeTakeFirstOrThrow()
    return normalizeBindingRow(updated)
  }

  async readArtifact(input: { tenant_id: string; rag_chunk_id: string }) {
    const chunk = await this.connection(input.tenant_id)
      .selectFrom('rag_chunk')
      .select(['id', 'chunk_hash', 'is_current'])
      .where('tenant_id', '=', input.tenant_id)
      .where('id', '=', input.rag_chunk_id)
      .where('owner_kind', '!=', 'source')
      .executeTakeFirst()
    return chunk
      ? { rag_chunk_id: chunk.id, chunk_hash: chunk.chunk_hash, is_current: chunk.is_current }
      : null
  }

  async listBindingsForStoredUnitPage(input: {
    tenant_id: string
    atomic_unit_id: string
    after?: string | null
  }) {
    const query = this.connection(input.tenant_id)
      .selectFrom('atomic_unit_representation_binding')
      .where('tenant_id', '=', input.tenant_id)
      .where('owner_kind', '=', 'stored_unit')
      .where('owner_atomic_unit_id', '=', input.atomic_unit_id)
      .select(BINDING_COLUMNS)
    const page = await keysetPage({ query, key: ['language', 'id'], after: input.after })
    return { rows: page.rows.map(normalizeBindingRow), next: page.next }
  }

  async readArtifactPreviews(input: {
    tenant_id: string
    rag_chunk_ids: readonly string[]
    max_chars: number
  }): Promise<AtomicUnitRepresentationArtifactPreview[]> {
    const ids = [...new Set(input.rag_chunk_ids)]
    // No artifact to read is not a reason to talk to the database.
    if (ids.length === 0) return []
    const maxChars = Math.max(0, Math.floor(input.max_chars))
    // The cut happens in SQL: the process only ever receives the prefix and the full length. One
    // statement covers every chunk the inspection needs -- see `readArtifactPreviews` on the
    // interface for why this is a batch (issue 0904).
    const chunks = await this.connection(input.tenant_id)
      .selectFrom('rag_chunk')
      .select([
        'id',
        'chunk_hash',
        'is_current',
        'language',
        'token_count',
        sql<string>`left(chunk_text, ${maxChars})`.as('text_prefix'),
        sql<number>`length(chunk_text)`.as('text_length'),
      ])
      .where('tenant_id', '=', input.tenant_id)
      .where('id', 'in', ids)
      .where('owner_kind', '!=', 'source')
      .execute()
    return chunks.map((chunk) => ({
      rag_chunk_id: chunk.id,
      chunk_hash: chunk.chunk_hash,
      is_current: chunk.is_current,
      language: chunk.language ?? '',
      token_count: Number(chunk.token_count),
      text_prefix: chunk.text_prefix ?? '',
      text_truncated: Number(chunk.text_length) > maxChars,
    }))
  }
}

function normalizeBindingRow(row: {
  [K in (typeof BINDING_COLUMNS)[number]]: AtomicUnitRepresentationBindingRow[K]
}): AtomicUnitRepresentationBindingRow {
  return {
    ...row,
    binding_version: Number(row.binding_version),
    owner_head_version: row.owner_head_version === null ? null : Number(row.owner_head_version),
    owner_source_version:
      row.owner_source_version === null ? null : Number(row.owner_source_version),
    embedding_dimensions:
      row.embedding_dimensions === null ? null : Number(row.embedding_dimensions),
    created_at: new Date(row.created_at),
    updated_at: new Date(row.updated_at),
  }
}
