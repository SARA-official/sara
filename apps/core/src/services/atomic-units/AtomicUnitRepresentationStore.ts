import { AtomicUnitRepresentationRepository } from '../../db/repositories/atomicUnitRepresentation'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

import type { PreparedEmbeddingService } from '../prepared-work/PreparedEmbeddingService'
import {
  AtomicUnitRepresentationRenderError,
  AtomicUnitRepresentationRenderer,
  atomicUnitRepresentationOwnerGenerationHash,
  atomicUnitRepresentationOwnerKey,
  atomicUnitRepresentationUnitContentSchema,
  type AtomicUnitRepresentationRendering,
} from './AtomicUnitRepresentationRenderer'
import {
  atomicRetrievalRepresentationArtifactSchema,
  atomicRetrievalRepresentationBindingSchema,
  atomicRetrievalRepresentationOwnerSchema,
  type AtomicRetrievalRepresentationOwner,
} from './AtomicUnitRetrievalRepresentationTypes'
import { semanticSourceGenerationSchema } from './AtomicUnitSemanticSourceContracts'

/**
 * Stored + virtual Atomic Unit retrieval representations (AU-M05 / C9).
 *
 * A representation is a `rag_chunk` row tagged with its owner (`owner_kind` stored_unit or
 * virtual_unit) plus one fenced binding row in `atomic_unit_representation_binding`. The chunk
 * keeps the lineage source object as `object_ref_id` and carries the owner generation hash as its
 * `source_hash`, so every legacy source-object join (retrieval branches, `prepare()`, index state)
 * stays blind to representation rows and source-object readiness semantics are unchanged.
 *
 * Exposure states follow the frozen contract: pending -> active, or stale / blocked / hidden.
 * `active` is only ever written together with an artifact, an embedding revision, and a winning
 * operation; the database enforces the same invariant.
 */
export const ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT = 'prepared_chunk_embedding.v1'
export const ATOMIC_UNIT_REPRESENTATION_CHUNK_KIND = 'prepared' as const

export type AtomicUnitRepresentationExposureState =
  | 'pending'
  | 'active'
  | 'stale'
  | 'blocked'
  | 'hidden'
export type AtomicUnitRepresentationOwnerKind = 'stored_unit' | 'virtual_unit'

export interface AtomicUnitRepresentationBindingRow {
  id: string
  tenant_id: string
  workspace_key: string
  owner_key: string
  owner_kind: AtomicUnitRepresentationOwnerKind
  owner_atomic_unit_id: string | null
  owner_head_key: string | null
  owner_head_version: number | null
  owner_virtual_provider_id: string | null
  owner_virtual_provider_version: string | null
  owner_subject_object_ref_id: string | null
  owner_primary_scope_object_ref_id: string | null
  owner_source_object_ref_id: string | null
  owner_source_version: number | null
  owner_source_hash: string | null
  semantic_fingerprint: string
  canonical_meaning_hash: string
  lineage_object_ref_id: string
  representation_kind: 'canonical'
  language: string
  artifact_rag_chunk_id: string | null
  exposure_state: AtomicUnitRepresentationExposureState
  binding_version: number
  owner_generation_hash: string
  representation_contract: string
  renderer: string
  embedding_provider: string | null
  embedding_model: string | null
  embedding_runtime: string | null
  embedding_dimensions: number | null
  embedding_index_contract: string | null
  winning_operation_id: string | null
  created_at: Date
  updated_at: Date
}

export interface AtomicUnitRepresentationChunkRow {
  id: string
  tenant_id: string
  object_ref_id: string
  source_hash: string
  chunk_kind: typeof ATOMIC_UNIT_REPRESENTATION_CHUNK_KIND
  chunk_index: number
  chunk_text: string
  chunk_hash: string
  language: string
  token_count: number
  owner_kind: AtomicUnitRepresentationOwnerKind
  owner_atomic_unit_id: string | null
  owner_head_key: string | null
  owner_head_version: number | null
  owner_virtual_provider_id: string | null
  owner_virtual_provider_version: string | null
  owner_subject_object_ref_id: string | null
  owner_primary_scope_object_ref_id: string | null
  owner_source_object_ref_id: string | null
  owner_source_version: number | null
  owner_source_hash: string | null
  is_current: boolean
}

export interface AtomicUnitRepresentationArtifactState {
  rag_chunk_id: string
  chunk_hash: string
  is_current: boolean
}

/**
 * The inspection view of one artifact chunk (AU5 C13-b2). `text_prefix` is cut at the database,
 * so the whole rendered text never crosses into the process; `text_truncated` says whether it was.
 */
export interface AtomicUnitRepresentationArtifactPreview extends AtomicUnitRepresentationArtifactState {
  language: string
  token_count: number
  text_prefix: string
  text_truncated: boolean
}

export type AtomicUnitRepresentationBindingPatch = Partial<
  Pick<
    AtomicUnitRepresentationBindingRow,
    | 'artifact_rag_chunk_id'
    | 'exposure_state'
    | 'embedding_provider'
    | 'embedding_model'
    | 'embedding_runtime'
    | 'embedding_dimensions'
    | 'embedding_index_contract'
    | 'winning_operation_id'
  >
>

export interface AtomicUnitRepresentationBindingLookup {
  tenant_id: string
  workspace_key: string
  owner_key: string
  representation_kind: 'canonical'
  language: string
}

export type AtomicUnitRepresentationNewBinding = Omit<
  AtomicUnitRepresentationBindingRow,
  'id' | 'binding_version' | 'created_at' | 'updated_at'
>

export interface AtomicUnitRepresentationPersistence {
  findBinding(
    lookup: AtomicUnitRepresentationBindingLookup
  ): Promise<AtomicUnitRepresentationBindingRow | null>
  /** Inserts a pending binding, or moves an existing binding to a new pending generation. */
  upsertPendingBinding(
    row: AtomicUnitRepresentationNewBinding
  ): Promise<AtomicUnitRepresentationBindingRow>
  /** Supersedes the previous artifact chunk of the binding and writes the new one. */
  writeArtifactChunk(input: {
    binding: AtomicUnitRepresentationBindingRow
    chunk: AtomicUnitRepresentationChunkRow
  }): Promise<AtomicUnitRepresentationBindingRow>
  updateBinding(
    binding: Pick<AtomicUnitRepresentationBindingRow, 'id' | 'tenant_id'> &
      Partial<
        Pick<AtomicUnitRepresentationBindingRow, 'binding_version' | 'owner_generation_hash'>
      >,
    patch: AtomicUnitRepresentationBindingPatch
  ): Promise<AtomicUnitRepresentationBindingRow>
  readArtifact(input: {
    tenant_id: string
    rag_chunk_id: string
  }): Promise<AtomicUnitRepresentationArtifactState | null>
  /**
   * Inspection (AU5 C13-b2): every binding whose owner is the stored unit, in every language.
   * Read-only -- unlike `read()` it never demotes a binding, because an inspection must report
   * what is persisted, not change it on the way out.
   */
  listBindingsForStoredUnit(input: {
    tenant_id: string
    atomic_unit_id: string
  }): Promise<AtomicUnitRepresentationBindingRow[]>
  /**
   * Inspection (AU5 C13-b2): bounded prefixes of the artifact text, cut at the database, for every
   * chunk an inspection needs -- in **one** statement.
   *
   * Deliberately a batch and not a per-chunk read: an inspection reads one artifact per binding,
   * and a unit carries one binding per language, so a per-chunk read makes the inspection cost
   * `1 + bindings` round trips instead of a constant (issue 0904). A chunk id that has no readable
   * row is simply absent from the result; the caller names it `missing`, which is what a `null`
   * from a single read used to mean.
   */
  readArtifactPreviews(input: {
    tenant_id: string
    rag_chunk_ids: readonly string[]
    max_chars: number
  }): Promise<AtomicUnitRepresentationArtifactPreview[]>
}

export interface AtomicUnitRepresentationEmbeddingInput {
  tenant_id: string
  object_ref_id: string
  rag_chunk_id: string
  source_hash: string
  chunk_text: string
  token_count: number
  logical_request_id: string
}

export interface AtomicUnitRepresentationEmbeddingResult {
  rag_chunk_id: string
  vector_hash: string
  provider: string
  model: string
  runtime: string
  dimensions: number
  index_contract: string
}

export interface AtomicUnitRepresentationEmbedder {
  embed(
    input: AtomicUnitRepresentationEmbeddingInput
  ): Promise<AtomicUnitRepresentationEmbeddingResult>
}

/**
 * Production embedder: the existing prepared-embedding runtime (provider accounting,
 * `prepared_chunk_embedding`, pgvector). No second embedding client or store exists.
 */
export function createPreparedEmbeddingRepresentationEmbedder(
  service: Pick<PreparedEmbeddingService, 'embedRepresentationChunk'>
): AtomicUnitRepresentationEmbedder {
  return {
    async embed(input) {
      const result = await service.embedRepresentationChunk({
        tenantId: input.tenant_id,
        objectRefId: input.object_ref_id,
        ragChunkId: input.rag_chunk_id,
        sourceHash: input.source_hash,
        chunkText: input.chunk_text,
        tokenCount: input.token_count,
        logicalRequestId: input.logical_request_id,
      })
      return {
        rag_chunk_id: result.ragChunkId,
        vector_hash: result.vectorHash,
        provider: result.provider,
        model: result.model,
        runtime: result.runtime,
        dimensions: result.dimensions,
        index_contract: ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
      }
    },
  }
}

export interface AtomicUnitRepresentationLogger {
  info(payload: Record<string, unknown>, message: string): void
  warn(payload: Record<string, unknown>, message: string): void
  error(payload: Record<string, unknown>, message: string): void
}

export const atomicUnitRepresentationMaterializeInputSchema = z
  .object({
    owner: atomicRetrievalRepresentationOwnerSchema,
    language: z.string().trim().min(1).max(32),
    /** Shared evidence lineage: the source object the representation is derived from. */
    lineage: semanticSourceGenerationSchema,
    unit: atomicUnitRepresentationUnitContentSchema,
    operation_id: z.string().trim().min(1).max(300),
  })
  .strict()
export type AtomicUnitRepresentationMaterializeInput = z.infer<
  typeof atomicUnitRepresentationMaterializeInputSchema
>

export type AtomicUnitRepresentationBinding = z.infer<
  typeof atomicRetrievalRepresentationBindingSchema
>
export type AtomicUnitRepresentationArtifact = z.infer<
  typeof atomicRetrievalRepresentationArtifactSchema
>

export interface AtomicUnitRepresentationMaterializeResult {
  outcome: 'active' | 'unchanged' | 'blocked' | 'embedding_failed'
  binding: AtomicUnitRepresentationBinding
  artifact: AtomicUnitRepresentationArtifact | null
}

export interface AtomicUnitRepresentationReadResult {
  binding: AtomicUnitRepresentationBinding
  artifact: AtomicUnitRepresentationArtifact | null
}

export class AtomicUnitRepresentationStoreError extends Error {
  constructor(
    readonly code: 'INVALID_INPUT' | 'LINEAGE_MISMATCH' | 'REPRESENTATION_ARTIFACT_MISSING',
    message: string
  ) {
    super(message)
    this.name = 'AtomicUnitRepresentationStoreError'
  }
}

const ARTIFACT_REF_PREFIX = 'rag_chunk:'

function artifactRef(ragChunkId: string): string {
  return `${ARTIFACT_REF_PREFIX}${ragChunkId}`
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

function ownerColumns(owner: AtomicRetrievalRepresentationOwner) {
  if (owner.kind === 'stored_unit') {
    return {
      owner_kind: 'stored_unit' as const,
      owner_atomic_unit_id: owner.atomic_unit_id,
      owner_head_key: owner.head_key,
      owner_head_version: owner.head_version,
      owner_virtual_provider_id: null,
      owner_virtual_provider_version: null,
      owner_subject_object_ref_id: null,
      owner_primary_scope_object_ref_id: null,
      owner_source_object_ref_id: null,
      owner_source_version: null,
      owner_source_hash: null,
    }
  }
  return {
    owner_kind: 'virtual_unit' as const,
    owner_atomic_unit_id: null,
    owner_head_key: null,
    owner_head_version: null,
    owner_virtual_provider_id: owner.virtual_provider_id,
    owner_virtual_provider_version: owner.virtual_provider_version,
    owner_subject_object_ref_id: owner.subject_object_ref_id,
    owner_primary_scope_object_ref_id: owner.primary_scope_object_ref_id,
    owner_source_object_ref_id: owner.source_generation.object_ref_id,
    owner_source_version: owner.source_generation.source_version,
    owner_source_hash: owner.source_generation.source_hash,
  }
}

/** Rebuilds the frozen owner contract from discriminated columns. Exactly one shape is present. */
export function ownerFromBindingRow(
  row: AtomicUnitRepresentationBindingRow
): AtomicRetrievalRepresentationOwner {
  const shared = {
    schema: 'sara.atomic-retrieval-representation-owner.v1' as const,
    tenant_id: row.tenant_id,
    workspace_key: row.workspace_key,
    semantic_fingerprint: row.semantic_fingerprint,
    canonical_meaning_hash: row.canonical_meaning_hash,
  }
  if (row.owner_kind === 'stored_unit') {
    return atomicRetrievalRepresentationOwnerSchema.parse({
      ...shared,
      kind: 'stored_unit',
      atomic_unit_id: row.owner_atomic_unit_id,
      head_key: row.owner_head_key,
      head_version: row.owner_head_version,
    })
  }
  return atomicRetrievalRepresentationOwnerSchema.parse({
    ...shared,
    kind: 'virtual_unit',
    virtual_provider_id: row.owner_virtual_provider_id,
    virtual_provider_version: row.owner_virtual_provider_version,
    subject_object_ref_id: row.owner_subject_object_ref_id,
    primary_scope_object_ref_id: row.owner_primary_scope_object_ref_id,
    source_generation: {
      object_ref_id: row.owner_source_object_ref_id,
      source_version: row.owner_source_version,
      source_hash: row.owner_source_hash,
    },
  })
}

export function bindingFromRow(
  row: AtomicUnitRepresentationBindingRow
): AtomicUnitRepresentationBinding {
  const embedding =
    row.embedding_provider &&
    row.embedding_model &&
    row.embedding_runtime &&
    row.embedding_dimensions &&
    row.embedding_index_contract
      ? {
          provider: row.embedding_provider,
          model: row.embedding_model,
          runtime: row.embedding_runtime,
          dimensions: row.embedding_dimensions,
          index_contract: row.embedding_index_contract,
        }
      : null
  return atomicRetrievalRepresentationBindingSchema.parse({
    owner: ownerFromBindingRow(row),
    representation_kind: row.representation_kind,
    language: row.language,
    artifact_ref: row.artifact_rag_chunk_id ? artifactRef(row.artifact_rag_chunk_id) : null,
    exposure_state: row.exposure_state,
    binding_version: row.binding_version,
    owner_generation_hash: row.owner_generation_hash,
    representation_revision: {
      owner_generation: row.owner_generation_hash,
      representation_contract: row.representation_contract,
      renderer: row.renderer,
    },
    embedding_revision: embedding,
    winning_operation_id: row.winning_operation_id,
    updated_at: row.updated_at.toISOString(),
  })
}

function artifactFromRow(
  row: AtomicUnitRepresentationBindingRow,
  renderedTextHash: string
): AtomicUnitRepresentationArtifact | null {
  if (!row.artifact_rag_chunk_id) return null
  return atomicRetrievalRepresentationArtifactSchema.parse({
    artifact_ref: artifactRef(row.artifact_rag_chunk_id),
    owner: ownerFromBindingRow(row),
    representation_kind: row.representation_kind,
    language: row.language,
    revision: {
      owner_generation: row.owner_generation_hash,
      representation_contract: row.representation_contract,
      renderer: row.renderer,
    },
    rendered_text_hash: renderedTextHash,
  })
}

export class AtomicUnitRepresentationStore {
  private readonly persistence: AtomicUnitRepresentationPersistence
  private readonly embedder: AtomicUnitRepresentationEmbedder
  private readonly renderer: AtomicUnitRepresentationRenderer
  private readonly logger: AtomicUnitRepresentationLogger | null

  constructor(deps: {
    persistence: AtomicUnitRepresentationPersistence
    embedder: AtomicUnitRepresentationEmbedder
    renderer?: AtomicUnitRepresentationRenderer
    logger?: AtomicUnitRepresentationLogger | null
  }) {
    this.persistence = deps.persistence
    this.embedder = deps.embedder
    this.renderer = deps.renderer ?? new AtomicUnitRepresentationRenderer()
    this.logger = deps.logger ?? null
  }

  /**
   * Renders, stores, and embeds the canonical representation of one owner. Idempotent for an
   * unchanged owner generation and unchanged rendered text. Telemetry carries identifiers and
   * hashes only, never rendered text.
   */
  async materialize(rawInput: unknown): Promise<AtomicUnitRepresentationMaterializeResult> {
    const input = atomicUnitRepresentationMaterializeInputSchema.parse(rawInput)
    const owner = input.owner
    if (
      owner.kind === 'virtual_unit' &&
      (owner.source_generation.object_ref_id !== input.lineage.object_ref_id ||
        owner.source_generation.source_hash !== input.lineage.source_hash ||
        owner.source_generation.source_version !== input.lineage.source_version)
    ) {
      throw new AtomicUnitRepresentationStoreError(
        'LINEAGE_MISMATCH',
        'A virtual unit representation must carry the source generation of its owner as lineage.'
      )
    }

    const ownerKey = atomicUnitRepresentationOwnerKey(owner)
    const generationHash = atomicUnitRepresentationOwnerGenerationHash(owner)
    const lookup: AtomicUnitRepresentationBindingLookup = {
      tenant_id: owner.tenant_id,
      workspace_key: owner.workspace_key,
      owner_key: ownerKey,
      representation_kind: 'canonical',
      language: input.language,
    }
    const telemetry = {
      tenant_id: owner.tenant_id,
      owner_kind: owner.kind,
      owner_key: ownerKey,
      owner_generation_hash: generationHash,
      lineage_object_ref_id: input.lineage.object_ref_id,
      operation_id: input.operation_id,
    }

    let rendering: AtomicUnitRepresentationRendering
    try {
      rendering = this.renderer.render({
        owner,
        language: input.language,
        unit: input.unit,
      })
    } catch (error) {
      if (!(error instanceof AtomicUnitRepresentationRenderError)) throw error
      const blocked = await this.persistence.upsertPendingBinding({
        ...this.newBindingBase(owner, ownerKey, input.lineage.object_ref_id, input.language),
        exposure_state: 'blocked',
        owner_generation_hash: generationHash,
        representation_contract: 'sara.atomic-unit-representation.canonical.v1',
        renderer: 'atomic-unit-representation-renderer.v1',
      })
      const row = await this.persistence.updateBinding(blocked, { exposure_state: 'blocked' })
      this.logger?.warn({ ...telemetry, code: error.code }, 'atomic unit representation blocked')
      return { outcome: 'blocked', binding: bindingFromRow(row), artifact: null }
    }

    const existing = await this.persistence.findBinding(lookup)
    if (
      existing &&
      existing.exposure_state === 'active' &&
      existing.owner_generation_hash === generationHash &&
      existing.artifact_rag_chunk_id
    ) {
      const artifact = await this.persistence.readArtifact({
        tenant_id: existing.tenant_id,
        rag_chunk_id: existing.artifact_rag_chunk_id,
      })
      if (artifact?.is_current && artifact.chunk_hash === rendering.rendered_text_hash) {
        return {
          outcome: 'unchanged',
          binding: bindingFromRow(existing),
          artifact: artifactFromRow(existing, artifact.chunk_hash),
        }
      }
    }

    const pending = await this.persistence.upsertPendingBinding({
      ...this.newBindingBase(owner, ownerKey, input.lineage.object_ref_id, input.language),
      exposure_state: 'pending',
      owner_generation_hash: generationHash,
      representation_contract: rendering.representation_contract,
      renderer: rendering.renderer,
    })

    const chunk: AtomicUnitRepresentationChunkRow = {
      id: randomUUID(),
      tenant_id: owner.tenant_id,
      object_ref_id: input.lineage.object_ref_id,
      // The owner generation hash, never the source object's own source_hash: legacy
      // source-object joins must stay blind to representation rows.
      source_hash: generationHash,
      chunk_kind: ATOMIC_UNIT_REPRESENTATION_CHUNK_KIND,
      chunk_index: 0,
      chunk_text: rendering.rendered_text,
      chunk_hash: rendering.rendered_text_hash,
      language: rendering.language,
      token_count: estimateTokens(rendering.rendered_text),
      ...ownerColumns(owner),
      is_current: true,
    }
    const withArtifact = await this.persistence.writeArtifactChunk({ binding: pending, chunk })
    // The persisted artifact id, never the freshly generated one: `rag_chunk_source_unique`
    // makes an unchanged re-materialization revive the existing chunk, and embedding the id we
    // proposed instead of the one that exists violates `prepared_chunk_embedding_chunk_fkey`.
    const artifactChunkId = withArtifact.artifact_rag_chunk_id ?? chunk.id

    let embedding: AtomicUnitRepresentationEmbeddingResult
    try {
      embedding = await this.embedder.embed({
        tenant_id: owner.tenant_id,
        object_ref_id: input.lineage.object_ref_id,
        rag_chunk_id: artifactChunkId,
        source_hash: generationHash,
        chunk_text: rendering.rendered_text,
        token_count: chunk.token_count,
        logical_request_id: `${ownerKey}:${pending.binding_version}`,
      })
    } catch (error) {
      this.logger?.warn(
        {
          ...telemetry,
          binding_version: pending.binding_version,
          rag_chunk_id: artifactChunkId,
          error_code: error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN',
        },
        'atomic unit representation embedding failed; binding stays pending'
      )
      return {
        outcome: 'embedding_failed',
        binding: bindingFromRow(withArtifact),
        artifact: artifactFromRow(withArtifact, rendering.rendered_text_hash),
      }
    }

    const active = await this.persistence.updateBinding(withArtifact, {
      exposure_state: 'active',
      embedding_provider: embedding.provider,
      embedding_model: embedding.model,
      embedding_runtime: embedding.runtime,
      embedding_dimensions: embedding.dimensions,
      embedding_index_contract: embedding.index_contract,
      winning_operation_id: input.operation_id,
    })
    this.logger?.info(
      {
        ...telemetry,
        binding_version: active.binding_version,
        rag_chunk_id: artifactChunkId,
        rendered_text_hash: rendering.rendered_text_hash,
        vector_hash: embedding.vector_hash,
        exposure_state: active.exposure_state,
      },
      'atomic unit representation active'
    )
    return {
      outcome: 'active',
      binding: bindingFromRow(active),
      artifact: artifactFromRow(active, rendering.rendered_text_hash),
    }
  }

  /**
   * Reads the binding of an owner. The passed owner is the current generation: a persisted
   * binding whose fence no longer matches, or whose artifact chunk was superseded by the source
   * lifecycle, is demoted to `stale` before it is returned. It never reports `active` silently.
   */
  async read(input: {
    owner: AtomicRetrievalRepresentationOwner
    language: string
  }): Promise<AtomicUnitRepresentationReadResult | null> {
    const owner = atomicRetrievalRepresentationOwnerSchema.parse(input.owner)
    const ownerKey = atomicUnitRepresentationOwnerKey(owner)
    const row = await this.persistence.findBinding({
      tenant_id: owner.tenant_id,
      workspace_key: owner.workspace_key,
      owner_key: ownerKey,
      representation_kind: 'canonical',
      language: input.language,
    })
    if (!row) return null

    const generationHash = atomicUnitRepresentationOwnerGenerationHash(owner)
    const artifact = row.artifact_rag_chunk_id
      ? await this.persistence.readArtifact({
          tenant_id: row.tenant_id,
          rag_chunk_id: row.artifact_rag_chunk_id,
        })
      : null
    const fenceBroken = row.owner_generation_hash !== generationHash
    const artifactGone = Boolean(row.artifact_rag_chunk_id) && !artifact?.is_current
    let current = row
    if ((fenceBroken || artifactGone) && ['pending', 'active'].includes(row.exposure_state)) {
      current = await this.persistence.updateBinding(row, { exposure_state: 'stale' })
      this.logger?.info(
        {
          tenant_id: row.tenant_id,
          owner_kind: row.owner_kind,
          owner_key: ownerKey,
          persisted_generation_hash: row.owner_generation_hash,
          current_generation_hash: generationHash,
          reason: fenceBroken ? 'owner_generation_changed' : 'artifact_superseded',
        },
        'atomic unit representation demoted to stale'
      )
    }
    return {
      binding: bindingFromRow(current),
      artifact: artifact ? artifactFromRow(current, artifact.chunk_hash) : null,
    }
  }

  private newBindingBase(
    owner: AtomicRetrievalRepresentationOwner,
    ownerKey: string,
    lineageObjectRefId: string,
    language: string
  ) {
    return {
      tenant_id: owner.tenant_id,
      workspace_key: owner.workspace_key,
      owner_key: ownerKey,
      ...ownerColumns(owner),
      semantic_fingerprint: owner.semantic_fingerprint,
      canonical_meaning_hash: owner.canonical_meaning_hash,
      lineage_object_ref_id: lineageObjectRefId,
      representation_kind: 'canonical' as const,
      language,
      artifact_rag_chunk_id: null,
      embedding_provider: null,
      embedding_model: null,
      embedding_runtime: null,
      embedding_dimensions: null,
      embedding_index_contract: null,
      winning_operation_id: null,
    }
  }
}

export type AtomicUnitRepresentationInspectionArtifact =
  /** The binding carries no artifact (pending, blocked, or hidden before a render). */
  | { status: 'none' }
  /** The binding names a chunk the store no longer has. */
  | { status: 'missing'; rag_chunk_id: string }
  /** The chunk exists; `superseded` means it is no longer `is_current` (a read would demote). */
  | { status: 'available' | 'superseded'; preview: AtomicUnitRepresentationArtifactPreview }
  /** The chunk read itself failed; the code is the driver's, never the text. */
  | { status: 'unreadable'; rag_chunk_id: string; error_code: string }

export interface AtomicUnitRepresentationInspectionEntry {
  binding: AtomicUnitRepresentationBinding
  owner_kind: AtomicUnitRepresentationOwnerKind
  artifact: AtomicUnitRepresentationInspectionArtifact
}

export interface AtomicUnitRepresentationInspection {
  representations: AtomicUnitRepresentationInspectionEntry[]
  /** A persisted row that no longer satisfies the frozen binding contract is named, not dropped. */
  omissions: Array<{ code: 'binding_invalid'; reason: string }>
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 40)
  }
  return 'unknown'
}

/**
 * Read-only inspection of every representation a stored unit owns (AU5 C13-b2).
 *
 * Deliberately not `AtomicUnitRepresentationStore.read()`: that read needs the owner's current
 * generation and demotes a broken fence to `stale` as it goes. Inspection has neither the owner
 * generation nor the mandate to write, so it reports the persisted state verbatim and lets the
 * caller say "a read would demote this" when the artifact is superseded. A failing binding list
 * propagates to the caller, which names the failure on its payload; a failing artifact read is
 * named per entry so one bad chunk never hides the others.
 *
 * Cost (issue 0904): two statements, whatever the unit holds -- the binding list, then one batched
 * preview read for every artifact those bindings point at. It used to be `1 + bindings`, which is
 * a per-language N+1 that nobody pays today only because the cell is off everywhere.
 */
export async function inspectStoredUnitRepresentations(
  persistence: Pick<
    AtomicUnitRepresentationPersistence,
    'listBindingsForStoredUnit' | 'readArtifactPreviews'
  >,
  input: { tenant_id: string; atomic_unit_id: string; preview_max_chars: number }
): Promise<AtomicUnitRepresentationInspection> {
  const rows = await persistence.listBindingsForStoredUnit({
    tenant_id: input.tenant_id,
    atomic_unit_id: input.atomic_unit_id,
  })
  const omissions: AtomicUnitRepresentationInspection['omissions'] = []
  // A row that does not satisfy the frozen contract is named and dropped *before* its chunk id is
  // collected, exactly as when the read was inline: an invalid binding never costs an artifact read.
  const admitted: Array<{
    row: AtomicUnitRepresentationBindingRow
    binding: AtomicUnitRepresentationBinding
  }> = []
  for (const row of rows) {
    try {
      admitted.push({ row, binding: bindingFromRow(row) })
    } catch (error) {
      omissions.push({
        code: 'binding_invalid',
        reason: `binding ${row.language}/v${row.binding_version} does not satisfy the frozen contract (${errorCodeOf(error)})`,
      })
    }
  }

  const chunkIds = [
    ...new Set(
      admitted
        .map((entry) => entry.row.artifact_rag_chunk_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ]
  // `listBindingsForStoredUnit` is tenant-bound, so every admitted row belongs to `input.tenant_id`
  // and one statement covers them all. A row that somehow carried another tenant would read as
  // `missing` here rather than disclose that tenant's text -- the safe direction to fail in.
  const previews = new Map<string, AtomicUnitRepresentationArtifactPreview>()
  let previewErrorCode: string | null = null
  if (chunkIds.length > 0) {
    try {
      const read = await persistence.readArtifactPreviews({
        tenant_id: input.tenant_id,
        rag_chunk_ids: chunkIds,
        max_chars: input.preview_max_chars,
      })
      for (const preview of read) previews.set(preview.rag_chunk_id, preview)
    } catch (error) {
      // One statement covers every artifact, so its failure covers every artifact: each entry is
      // still named `unreadable` with the driver's code, never dropped and never a thrown 500.
      previewErrorCode = errorCodeOf(error)
    }
  }

  const representations: AtomicUnitRepresentationInspectionEntry[] = []
  for (const { row, binding } of admitted) {
    let artifact: AtomicUnitRepresentationInspectionArtifact = { status: 'none' }
    if (row.artifact_rag_chunk_id) {
      if (previewErrorCode !== null) {
        artifact = {
          status: 'unreadable',
          rag_chunk_id: row.artifact_rag_chunk_id,
          error_code: previewErrorCode,
        }
      } else {
        const preview = previews.get(row.artifact_rag_chunk_id)
        artifact = preview
          ? { status: preview.is_current ? 'available' : 'superseded', preview }
          : { status: 'missing', rag_chunk_id: row.artifact_rag_chunk_id }
      }
    }
    representations.push({ binding, owner_kind: row.owner_kind, artifact })
  }
  return { representations, omissions }
}

/** Database-free persistence for unit tests and contract checks. */
export class InMemoryAtomicUnitRepresentationPersistence implements AtomicUnitRepresentationPersistence {
  readonly bindings: AtomicUnitRepresentationBindingRow[] = []
  readonly chunks: AtomicUnitRepresentationChunkRow[] = []

  async findBinding(lookup: AtomicUnitRepresentationBindingLookup) {
    return (
      this.bindings.find(
        (row) =>
          row.tenant_id === lookup.tenant_id &&
          row.workspace_key === lookup.workspace_key &&
          row.owner_key === lookup.owner_key &&
          row.representation_kind === lookup.representation_kind &&
          row.language === lookup.language
      ) ?? null
    )
  }

  async upsertPendingBinding(row: AtomicUnitRepresentationNewBinding) {
    const existing = await this.findBinding(row)
    const now = new Date()
    if (existing) {
      if (existing.owner_kind !== row.owner_kind) {
        throw new Error('atomic_unit_representation_binding_owner_shape_immutable')
      }
      Object.assign(existing, row, {
        binding_version: existing.binding_version + 1,
        artifact_rag_chunk_id: existing.artifact_rag_chunk_id,
        updated_at: now,
      })
      return existing
    }
    const created: AtomicUnitRepresentationBindingRow = {
      ...row,
      id: randomUUID(),
      binding_version: 1,
      created_at: now,
      updated_at: now,
    }
    this.bindings.push(created)
    return created
  }

  async writeArtifactChunk(input: {
    binding: AtomicUnitRepresentationBindingRow
    chunk: AtomicUnitRepresentationChunkRow
  }) {
    for (const chunk of this.chunks) {
      if (
        chunk.tenant_id === input.binding.tenant_id &&
        chunk.id === input.binding.artifact_rag_chunk_id
      ) {
        chunk.is_current = false
      }
    }
    // Mirrors `rag_chunk_source_unique (tenant_id, object_ref_id, source_hash, chunk_index,
    // chunk_hash)`: an identical artifact is revived, never duplicated. Without this the double
    // would accept writes the real schema rejects.
    const existing = this.chunks.find(
      (chunk) =>
        chunk.tenant_id === input.chunk.tenant_id &&
        chunk.object_ref_id === input.chunk.object_ref_id &&
        chunk.source_hash === input.chunk.source_hash &&
        chunk.chunk_index === input.chunk.chunk_index &&
        chunk.chunk_hash === input.chunk.chunk_hash
    )
    if (existing) {
      existing.is_current = true
      existing.chunk_text = input.chunk.chunk_text
      existing.token_count = input.chunk.token_count
      return this.updateBinding(input.binding, { artifact_rag_chunk_id: existing.id })
    }
    this.chunks.push({ ...input.chunk })
    return this.updateBinding(input.binding, { artifact_rag_chunk_id: input.chunk.id })
  }

  async updateBinding(
    binding: Pick<AtomicUnitRepresentationBindingRow, 'id' | 'tenant_id'> &
      Partial<
        Pick<AtomicUnitRepresentationBindingRow, 'binding_version' | 'owner_generation_hash'>
      >,
    patch: AtomicUnitRepresentationBindingPatch
  ) {
    const row = this.bindings.find(
      (candidate) =>
        candidate.id === binding.id &&
        candidate.tenant_id === binding.tenant_id &&
        (binding.binding_version === undefined ||
          candidate.binding_version === binding.binding_version) &&
        (binding.owner_generation_hash === undefined ||
          candidate.owner_generation_hash === binding.owner_generation_hash)
    )
    if (!row) throw new Error('atomic_unit_representation_binding_missing')
    const next = { ...row, ...patch }
    if (
      next.exposure_state === 'active' &&
      (!next.artifact_rag_chunk_id || !next.embedding_provider || !next.winning_operation_id)
    ) {
      throw new Error(
        'atomic_unit_representation_binding_active_requires_artifact_embedding_operation'
      )
    }
    Object.assign(row, patch, { updated_at: new Date() })
    return row
  }

  async readArtifact(input: { tenant_id: string; rag_chunk_id: string }) {
    const chunk = this.chunks.find(
      (candidate) => candidate.tenant_id === input.tenant_id && candidate.id === input.rag_chunk_id
    )
    return chunk
      ? { rag_chunk_id: chunk.id, chunk_hash: chunk.chunk_hash, is_current: chunk.is_current }
      : null
  }

  async listBindingsForStoredUnit(input: { tenant_id: string; atomic_unit_id: string }) {
    return this.bindings
      .filter(
        (row) =>
          row.tenant_id === input.tenant_id &&
          row.owner_kind === 'stored_unit' &&
          row.owner_atomic_unit_id === input.atomic_unit_id
      )
      .sort((left, right) => left.language.localeCompare(right.language))
  }

  async readArtifactPreviews(input: {
    tenant_id: string
    rag_chunk_ids: readonly string[]
    max_chars: number
  }) {
    const wanted = new Set(input.rag_chunk_ids)
    return this.chunks
      .filter((chunk) => chunk.tenant_id === input.tenant_id && wanted.has(chunk.id))
      .map((chunk) => ({
        rag_chunk_id: chunk.id,
        chunk_hash: chunk.chunk_hash,
        is_current: chunk.is_current,
        language: chunk.language,
        token_count: chunk.token_count,
        text_prefix: chunk.chunk_text.slice(0, input.max_chars),
        text_truncated: chunk.chunk_text.length > input.max_chars,
      }))
  }
}

/** Legacy feature port drains the canonical repository's continuation. */
export class KyselyAtomicUnitRepresentationPersistence
  extends AtomicUnitRepresentationRepository
  implements AtomicUnitRepresentationPersistence
{
  async listBindingsForStoredUnit(input: { tenant_id: string; atomic_unit_id: string }) {
    const rows: AtomicUnitRepresentationBindingRow[] = []
    let after: string | null = null
    do {
      const page = await this.listBindingsForStoredUnitPage({ ...input, after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  }
}
