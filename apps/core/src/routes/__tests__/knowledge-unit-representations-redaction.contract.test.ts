/**
 * The representation-inspection redaction contract (`AU5 C13-b2`).
 *
 * Same discipline as the trace contract: the projector is a whitelist over what the store persists,
 * never a scrubber. It is fed a representation the real store materialized -- binding row, owner
 * tags, embedding revision, artifact chunk with its rendered text -- and the shipped object must
 * carry the owner identity, the lineage, the operation id and the full text of none of it. The one
 * reader-dependent field, the bounded text prefix, is decided by a declared contract value.
 */
import { describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
  type AtomicRetrievalRepresentationOwner,
} from '../../services/atomic-units/AtomicUnitRetrievalRepresentationTypes'
import {
  ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
  AtomicUnitRepresentationStore,
  InMemoryAtomicUnitRepresentationPersistence,
  inspectStoredUnitRepresentations,
  type AtomicUnitRepresentationInspection,
} from '../../services/atomic-units/AtomicUnitRepresentationStore'
import {
  KNOWLEDGE_UNIT_REPRESENTATION_INSPECTION_SCHEMA,
  KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT,
  presentAtomicUnitRepresentation,
  presentAtomicUnitRepresentationInspection,
  type KnowledgeUnitRepresentationCapabilityProjection,
} from '../../services/KnowledgeRetrievalTracePresentationService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
const UNIT_ID = '33333333-3333-4333-8333-333333333331'
const SOURCE_OBJECT_REF_ID = '22222222-2222-4222-8222-222222222222'
const SOURCE_HASH = 'c'.repeat(64)
const OPERATION_ID = 'op-representations-redaction-1'
const FINGERPRINT = 'f1'.repeat(32)
const MEANING_HASH = 'a7'.repeat(32)
const HEAD_KEY = 'head-key-secret-77'
/** Long enough to be cut: the projector must never ship more than `artifact_preview_max_chars`. */
const LONG_VALUE =
  `Nora Sonntag lands in Vienna at 16:00 on 2026-07-29; ${'confidential detail '.repeat(20)}`.trim()

const FORBIDDEN_KEYS = [
  'id',
  'tenant_id',
  'workspace_key',
  'owner_key',
  'owner',
  'semantic_fingerprint',
  'canonical_meaning_hash',
  'head_key',
  'owner_head_key',
  'lineage',
  'lineage_object_ref_id',
  'object_ref_id',
  'source_hash',
  'winning_operation_id',
  'operation_id',
  'chunk_text',
  'owner_generation_hash',
  'owner_generation',
  'vector_hash',
]

const SECRET_MARKERS = [
  TENANT_ID,
  WORKSPACE_KEY,
  SOURCE_OBJECT_REF_ID,
  SOURCE_HASH,
  OPERATION_ID,
  FINGERPRINT,
  MEANING_HASH,
  HEAD_KEY,
  'confidential detail confidential detail confidential detail confidential detail confidential detail confidential detail',
]

function storedOwner(): AtomicRetrievalRepresentationOwner {
  return {
    schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
    tenant_id: TENANT_ID,
    workspace_key: WORKSPACE_KEY,
    semantic_fingerprint: FINGERPRINT,
    canonical_meaning_hash: MEANING_HASH,
    kind: 'stored_unit',
    atomic_unit_id: UNIT_ID,
    head_key: HEAD_KEY,
    head_version: 3,
  }
}

async function materializedInspection(): Promise<{
  inspection: AtomicUnitRepresentationInspection
  persistence: InMemoryAtomicUnitRepresentationPersistence
}> {
  const persistence = new InMemoryAtomicUnitRepresentationPersistence()
  const store = new AtomicUnitRepresentationStore({
    persistence,
    embedder: {
      embed: vi.fn(async (input: { rag_chunk_id: string }) => ({
        rag_chunk_id: input.rag_chunk_id,
        vector_hash: 'v'.repeat(64),
        provider: 'jina',
        model: 'jina-embeddings-v3',
        runtime: 'local.embedding.chunk',
        dimensions: 1024,
        index_contract: ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
      })),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })
  const result = await store.materialize({
    owner: storedOwner(),
    language: 'en',
    lineage: { object_ref_id: SOURCE_OBJECT_REF_ID, source_version: 1, source_hash: SOURCE_HASH },
    unit: {
      label_key: 'travel.arrival',
      unit_type: 'fact',
      sensitivity: 'internal',
      value_json: { type: 'string', value: LONG_VALUE },
    },
    operation_id: OPERATION_ID,
  })
  expect(result.binding.exposure_state).toBe('active')
  const inspection = await inspectStoredUnitRepresentations(persistence, {
    tenant_id: TENANT_ID,
    atomic_unit_id: UNIT_ID,
    preview_max_chars:
      KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_max_chars,
  })
  expect(inspection.representations).toHaveLength(1)
  return { inspection, persistence }
}

function capability(enabled: boolean): KnowledgeUnitRepresentationCapabilityProjection {
  return {
    id: 'atomic-units.representations',
    version: '1.0.0',
    cell_id: 'au5.representations.v1',
    state: enabled ? 'decision_applied' : 'decision_missing',
    stage: enabled ? 'canary_read' : 'disabled',
    enabled,
    materialization_enabled: enabled,
    reason: enabled ? 'applied' : 'no decision',
  }
}

describe('AU5 C13-b2 representation inspection projection', () => {
  it('emits the whitelist and none of the owner, lineage, operation or text columns', async () => {
    const { inspection } = await materializedInspection()
    const projection = presentAtomicUnitRepresentation(inspection.representations[0]!, {
      authority: 'workspace_manager',
    })
    const serialized = JSON.stringify(projection)

    expect(Object.keys(projection).sort()).toEqual(
      [
        'representation_kind',
        'language',
        'owner_kind',
        'owner_head_version',
        'exposure_state',
        'binding_version',
        'representation_revision',
        'embedding_revision',
        'staleness',
        'artifact',
        'updated_at',
      ].sort()
    )
    expect(Object.keys(projection.representation_revision).sort()).toEqual(
      ['contract', 'renderer', 'owner_generation_ref'].sort()
    )
    expect(Object.keys(projection.artifact).sort()).toEqual(
      [
        'status',
        'artifact_ref',
        'rendered_text_hash',
        'token_count',
        'preview',
        'error_code',
      ].sort()
    )
    for (const key of FORBIDDEN_KEYS) {
      expect(serialized).not.toContain(`"${key}":`)
    }
  })

  it('never carries the tenant, workspace, fingerprint, meaning hash, head key, lineage, operation id or the full text', async () => {
    const { inspection } = await materializedInspection()
    const serialized = JSON.stringify(
      presentAtomicUnitRepresentationInspection({
        unit_id: UNIT_ID,
        unit_status: 'found',
        reader: { authority: 'workspace_manager' },
        capability: capability(true),
        inspection,
        store_failure: null,
      })
    ).toLowerCase()

    for (const marker of SECRET_MARKERS) {
      expect(serialized).not.toContain(marker.toLowerCase())
    }
  })

  it('bounds the text prefix at the contract value and says it was cut', async () => {
    const { inspection, persistence } = await materializedInspection()
    const fullText = persistence.chunks[0]!.chunk_text
    expect(fullText.length).toBeGreaterThan(
      KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_max_chars
    )

    const projection = presentAtomicUnitRepresentation(inspection.representations[0]!, {
      authority: 'workspace_manager',
    })
    expect(projection.artifact.status).toBe('available')
    expect(projection.artifact.preview).toEqual({
      status: 'available',
      text: fullText.slice(
        0,
        KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_max_chars
      ),
      truncated: true,
      max_chars: KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_max_chars,
    })
    expect(projection.artifact.artifact_ref).toBe(`rag_chunk:${persistence.chunks[0]!.id}`)
    expect(projection.artifact.rendered_text_hash).toBe(persistence.chunks[0]!.chunk_hash)
    expect(projection.artifact.token_count).toBe(persistence.chunks[0]!.token_count)
  })

  it('withholds the text prefix below the declared preview authority and names the withholding', async () => {
    const { inspection } = await materializedInspection()
    const projection = presentAtomicUnitRepresentation(inspection.representations[0]!, {
      authority: 'ordinary_member',
    })
    expect(projection.artifact.status).toBe('available')
    expect(projection.artifact.preview.status).toBe('redacted_for_role')
    expect(projection.artifact.preview.text).toBeNull()
    // The rest of the row stays: the role decides the text, not the existence of the artifact.
    expect(projection.artifact.artifact_ref).toMatch(/^rag_chunk:/)
    expect(projection.artifact.rendered_text_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(projection).toLowerCase()).not.toContain('nora sonntag')
  })

  it('carries the revisions, the owner tag and the generation handle without the generation itself', async () => {
    const { inspection } = await materializedInspection()
    const entry = inspection.representations[0]!
    const projection = presentAtomicUnitRepresentation(entry, { authority: 'workspace_manager' })

    expect(projection.owner_kind).toBe('stored_unit')
    expect(projection.owner_head_version).toBe(3)
    expect(projection.binding_version).toBe(1)
    expect(projection.representation_revision.contract).toBe(
      entry.binding.representation_revision.representation_contract
    )
    expect(projection.representation_revision.renderer).toBe(
      entry.binding.representation_revision.renderer
    )
    expect(projection.representation_revision.owner_generation_ref).toBe(
      `owner_generation:${entry.binding.owner_generation_hash.slice(0, 12)}`
    )
    expect(JSON.stringify(projection)).not.toContain(entry.binding.owner_generation_hash)
    expect(projection.embedding_revision).toEqual({
      provider: 'jina',
      model: 'jina-embeddings-v3',
      runtime: 'local.embedding.chunk',
      dimensions: 1024,
      index_contract: ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
    })
    expect(projection.staleness).toEqual({
      stale: false,
      since_binding_version: null,
      since: null,
      reason: null,
    })
  })

  it('derives staleness from the persisted state and from a superseded artifact, with the revision it dates from', async () => {
    const { inspection } = await materializedInspection()
    const entry = inspection.representations[0]!

    const stale = presentAtomicUnitRepresentation(
      { ...entry, binding: { ...entry.binding, exposure_state: 'stale', binding_version: 4 } },
      { authority: 'workspace_manager' }
    )
    expect(stale.staleness).toEqual({
      stale: true,
      since_binding_version: 4,
      since: entry.binding.updated_at,
      reason: 'exposure_state_stale',
    })

    expect(entry.artifact.status).toBe('available')
    if (entry.artifact.status !== 'available') throw new Error('unreachable')
    const superseded = presentAtomicUnitRepresentation(
      { ...entry, artifact: { status: 'superseded', preview: entry.artifact.preview } },
      { authority: 'workspace_manager' }
    )
    expect(superseded.staleness.stale).toBe(true)
    expect(superseded.staleness.reason).toBe('artifact_superseded')
    expect(superseded.artifact.status).toBe('superseded')
  })

  it('serves the envelope under its own schema id with the declared reader authority', async () => {
    const { inspection } = await materializedInspection()
    const envelope = presentAtomicUnitRepresentationInspection({
      unit_id: UNIT_ID,
      unit_status: 'found',
      reader: { authority: 'workspace_manager' },
      capability: capability(true),
      inspection,
      store_failure: null,
    })
    expect(envelope.schema).toBe(KNOWLEDGE_UNIT_REPRESENTATION_INSPECTION_SCHEMA)
    expect(envelope.reader_authority).toBe('workspace_manager')
    expect(envelope.returned_count).toBe(1)
    expect(envelope.empty_reason).toBeNull()
    expect(envelope.omissions).toEqual([])
  })

  it('keeps the declared access contract at workspace-manager, deny-for-member, preview at manager', () => {
    expect(KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT).toEqual({
      minimum_authority: 'workspace_manager',
      ordinary_member_access: 'deny',
      artifact_preview_authority: 'workspace_manager',
      artifact_preview_max_chars: 160,
    })
  })
})
