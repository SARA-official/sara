import { describe, expect, it } from 'vitest'

import {
  ATOMIC_DIRECT_RETRIEVAL_HIT_SCHEMA,
  ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
  atomicDirectRetrievalHitSchema,
  atomicRetrievalRepresentationBindingSchema,
  atomicRetrievalRepresentationOwnerSchema,
} from './AtomicUnitRetrievalRepresentationTypes'

const storedOwner = {
  schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
  kind: 'stored_unit' as const,
  tenant_id: 'tenant-1',
  workspace_key: 'workspace-1',
  atomic_unit_id: 'unit-1',
  semantic_fingerprint: 'semantic-fingerprint-aaaaaaaa',
  canonical_meaning_hash: 'canonical-meaning-aaaaaaaa',
  head_key: 'head-1',
  head_version: 1,
}

const representationRevision = {
  owner_generation: 'owner-generation-aaaaaaaa',
  representation_contract: 'canonical-v1',
  renderer: 'atomic-renderer-v1',
}

const embeddingRevision = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  runtime: 'embedding-runtime-v1',
  dimensions: 1536,
  index_contract: 'pgvector-cosine-v1',
}

describe('Atomic Unit retrieval representation contracts', () => {
  it('requires exactly one tagged owner shape', () => {
    expect(atomicRetrievalRepresentationOwnerSchema.parse(storedOwner)).toEqual(storedOwner)
    expect(() =>
      atomicRetrievalRepresentationOwnerSchema.parse({
        ...storedOwner,
        virtual_provider_id: 'provider-1',
      })
    ).toThrow()
    expect(() =>
      atomicRetrievalRepresentationOwnerSchema.parse({
        schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
        kind: 'stored_unit',
        tenant_id: 'tenant-1',
        workspace_key: 'workspace-1',
        semantic_fingerprint: 'semantic-fingerprint-aaaaaaaa',
        canonical_meaning_hash: 'canonical-meaning-aaaaaaaa',
      })
    ).toThrow()
  })

  it('requires an active binding to have exact artifact and embedding revisions', () => {
    expect(() =>
      atomicRetrievalRepresentationBindingSchema.parse({
        owner: storedOwner,
        representation_kind: 'canonical',
        language: 'und',
        artifact_ref: null,
        exposure_state: 'active',
        binding_version: 1,
        owner_generation_hash: 'owner-generation-aaaaaaaa',
        representation_revision: representationRevision,
        embedding_revision: null,
        winning_operation_id: null,
        updated_at: '2026-07-24T08:00:00.000Z',
      })
    ).toThrow(/requires an artifact, embedding revision, and winning operation/)
  })

  it('keeps direct hits ranking-only and non-instructional', () => {
    const hit = {
      schema: ATOMIC_DIRECT_RETRIEVAL_HIT_SCHEMA,
      owner: storedOwner,
      artifact_ref: 'artifact-1',
      representation_revision: representationRevision,
      embedding_revision: embeddingRevision,
      label: { key: 'chat.confirmed_decision', schema_version: 1 },
      source_lineage_refs: ['source-ref-1'],
      evidence_lineage_refs: ['evidence-ref-1'],
      selection_origin: 'vector',
      ranking_score: { kind: 'ranking_only', value: 12.5 },
      instruction_authority: false,
    }

    expect(atomicDirectRetrievalHitSchema.parse(hit)).toEqual(hit)
    expect(() =>
      atomicDirectRetrievalHitSchema.parse({ ...hit, instruction_authority: true })
    ).toThrow()
  })
})
