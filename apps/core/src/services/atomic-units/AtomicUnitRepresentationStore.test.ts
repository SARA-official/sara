import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

import { repositoryPath } from '../../tests/repositoryPath'
import {
  ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
  atomicRetrievalRepresentationBindingSchema,
  type AtomicRetrievalRepresentationOwner,
} from './AtomicUnitRetrievalRepresentationTypes'
import { AtomicUnitRepresentationRenderer } from './AtomicUnitRepresentationRenderer'
import {
  ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
  AtomicUnitRepresentationStore,
  InMemoryAtomicUnitRepresentationPersistence,
  ownerFromBindingRow,
  type AtomicUnitRepresentationEmbedder,
  type AtomicUnitRepresentationMaterializeInput,
} from './AtomicUnitRepresentationStore'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
const CHAT_SOURCE_OBJECT_REF_ID = '22222222-2222-4222-8222-222222222222'
const CHAT_SOURCE_HASH = 'c'.repeat(64)
const OPERATION_ID = 'op-representations-1'

function hash(seed: string): string {
  return seed.padEnd(64, '0').slice(0, 64)
}

type StoredOwner = Extract<AtomicRetrievalRepresentationOwner, { kind: 'stored_unit' }>
type VirtualOwner = Extract<AtomicRetrievalRepresentationOwner, { kind: 'virtual_unit' }>

function storedOwner(index: number): StoredOwner {
  return {
    schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
    tenant_id: TENANT_ID,
    workspace_key: WORKSPACE_KEY,
    semantic_fingerprint: hash(`fingerprint-${index}`),
    canonical_meaning_hash: hash(`meaning-${index}`),
    kind: 'stored_unit',
    atomic_unit_id: `33333333-3333-4333-8333-33333333333${index}`,
    head_key: `head-${index}`,
    head_version: 1,
  }
}

function virtualOwner(index: number): VirtualOwner {
  return {
    schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
    tenant_id: TENANT_ID,
    workspace_key: WORKSPACE_KEY,
    semantic_fingerprint: hash(`virtual-fingerprint-${index}`),
    canonical_meaning_hash: hash(`virtual-meaning-${index}`),
    kind: 'virtual_unit',
    virtual_provider_id: 'chat-thread-facts',
    virtual_provider_version: '1.0.0',
    subject_object_ref_id: CHAT_SOURCE_OBJECT_REF_ID,
    primary_scope_object_ref_id: CHAT_SOURCE_OBJECT_REF_ID,
    source_generation: {
      object_ref_id: CHAT_SOURCE_OBJECT_REF_ID,
      source_version: 1,
      source_hash: CHAT_SOURCE_HASH,
    },
  }
}

function materializeInput(
  owner: AtomicRetrievalRepresentationOwner,
  index: number,
  overrides: Partial<AtomicUnitRepresentationMaterializeInput> = {}
): AtomicUnitRepresentationMaterializeInput {
  return {
    owner,
    language: 'en',
    lineage: {
      object_ref_id: CHAT_SOURCE_OBJECT_REF_ID,
      source_version: 1,
      source_hash: CHAT_SOURCE_HASH,
    },
    unit: {
      label_key: `meeting.meaning.${index}`,
      unit_type: 'fact',
      sensitivity: 'internal',
      value_json: { type: 'string', value: `Meaning number ${index} from the same chat turn` },
    },
    operation_id: OPERATION_ID,
    ...overrides,
  }
}

type EmbeddingRow = { rag_chunk_id: string; object_ref_id: string; source_hash: string; vector_hash: string }

function createEmbedder() {
  const rows: EmbeddingRow[] = []
  const embed = vi.fn(
    async (input: { rag_chunk_id: string; object_ref_id: string; source_hash: string; chunk_text: string }) => {
      const result = {
        rag_chunk_id: input.rag_chunk_id,
        vector_hash: hash(`vector-${input.chunk_text.length}`),
        provider: 'jina',
        model: 'jina-embeddings-v3',
        runtime: 'local.embedding.chunk',
        dimensions: 1024,
        index_contract: ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
      }
      rows.push({
        rag_chunk_id: input.rag_chunk_id,
        object_ref_id: input.object_ref_id,
        source_hash: input.source_hash,
        vector_hash: result.vector_hash,
      })
      return result
    }
  )
  const embedder: AtomicUnitRepresentationEmbedder & { embed: typeof embed; rows: EmbeddingRow[] } = {
    embed,
    rows,
  }
  return embedder
}

function createStore() {
  const persistence = new InMemoryAtomicUnitRepresentationPersistence()
  const embedder = createEmbedder()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const store = new AtomicUnitRepresentationStore({ persistence, embedder, logger })
  return { persistence, embedder, logger, store }
}

describe('AtomicUnitRepresentationStore', () => {
  it('A1: one chat source with three meanings yields three representations, three embeddings, one shared lineage', async () => {
    const { persistence, embedder, store } = createStore()
    const owners = [storedOwner(1), storedOwner(2), virtualOwner(3)]

    const results = []
    for (const [index, owner] of owners.entries()) {
      results.push(await store.materialize(materializeInput(owner, index + 1)))
    }

    expect(results.map((result) => result.binding.exposure_state)).toEqual([
      'active',
      'active',
      'active',
    ])
    for (const result of results) {
      expect(() => atomicRetrievalRepresentationBindingSchema.parse(result.binding)).not.toThrow()
      expect(result.binding.representation_kind).toBe('canonical')
      expect(result.artifact?.rendered_text_hash).toMatch(/^[a-f0-9]{64}$/)
    }

    const chunks = persistence.chunks.filter((chunk) => chunk.is_current)
    expect(chunks).toHaveLength(3)
    expect(new Set(chunks.map((chunk) => chunk.object_ref_id))).toEqual(
      new Set([CHAT_SOURCE_OBJECT_REF_ID])
    )
    expect(new Set(chunks.map((chunk) => chunk.chunk_hash)).size).toBe(3)
    expect(chunks.map((chunk) => chunk.owner_kind).sort()).toEqual([
      'stored_unit',
      'stored_unit',
      'virtual_unit',
    ])
    // Representation chunks never share the source object's own source_hash, so the
    // legacy source-object joins (retrieval branches, prepare(), index state) cannot see them.
    expect(chunks.every((chunk) => chunk.source_hash !== CHAT_SOURCE_HASH)).toBe(true)

    expect(embedder.embed).toHaveBeenCalledTimes(3)
    expect(embedder.rows).toHaveLength(3)
    expect(new Set(embedder.rows.map((row) => row.rag_chunk_id)).size).toBe(3)
    expect(embedder.rows.every((row) => row.object_ref_id === CHAT_SOURCE_OBJECT_REF_ID)).toBe(true)
  })

  it('renders canonical text deterministically and reuses an unchanged representation', async () => {
    const renderer = new AtomicUnitRepresentationRenderer()
    const first = renderer.render({ owner: storedOwner(1), language: 'en', unit: materializeInput(storedOwner(1), 1).unit })
    const second = renderer.render({ owner: storedOwner(1), language: 'en', unit: materializeInput(storedOwner(1), 1).unit })
    expect(first).toEqual(second)
    expect(first.representation_kind).toBe('canonical')
    expect(first.rendered_text).toBe('meeting.meaning.1 (fact): Meaning number 1 from the same chat turn')

    const { embedder, store } = createStore()
    const initial = await store.materialize(materializeInput(storedOwner(1), 1))
    const repeat = await store.materialize(materializeInput(storedOwner(1), 1))
    expect(initial.outcome).toBe('active')
    expect(repeat.outcome).toBe('unchanged')
    expect(repeat.binding.binding_version).toBe(1)
    expect(embedder.embed).toHaveBeenCalledTimes(1)
  })

  it('A2: every persisted binding and chunk carries exactly one owner shape', async () => {
    const { persistence, store } = createStore()
    await store.materialize(materializeInput(storedOwner(1), 1))
    await store.materialize(materializeInput(virtualOwner(2), 2))

    for (const row of [...persistence.bindings, ...persistence.chunks]) {
      const storedShape = row.owner_atomic_unit_id !== null && row.owner_head_key !== null && row.owner_head_version !== null
      const virtualShape =
        row.owner_virtual_provider_id !== null &&
        row.owner_virtual_provider_version !== null &&
        row.owner_subject_object_ref_id !== null &&
        row.owner_primary_scope_object_ref_id !== null &&
        row.owner_source_object_ref_id !== null &&
        row.owner_source_version !== null &&
        row.owner_source_hash !== null
      expect(storedShape !== virtualShape).toBe(true)
      expect(row.owner_kind === 'stored_unit' ? storedShape : virtualShape).toBe(true)
    }
    for (const row of persistence.bindings) {
      expect(() => atomicRetrievalRepresentationBindingSchema.parse({ ...ownerFromBindingRow(row) })).toThrow()
      expect(ownerFromBindingRow(row).kind).toBe(row.owner_kind)
    }
  })

  it('A3: virtual owners are represented without any atomic_unit write path', async () => {
    const { persistence, store } = createStore()
    const result = await store.materialize(materializeInput(virtualOwner(1), 1))
    expect(result.binding.owner.kind).toBe('virtual_unit')
    expect(persistence.chunks).toHaveLength(1)

    const storeSource = readFileSync(
      repositoryPath('apps/core/src/services/atomic-units', 'AtomicUnitRepresentationStore.ts'),
      'utf8'
    )
    expect(storeSource).not.toMatch(/(insertInto|updateTable|deleteFrom)\(\s*'atomic_unit'\s*\)/)
    expect(storeSource).not.toMatch(/INSERT\s+INTO\s+(public\.)?atomic_unit\b/i)
  })

  it('A4: active is impossible without artifact, embedding revision, and winning operation', async () => {
    const { persistence, store } = createStore()
    const failing = createEmbedder()
    failing.embed.mockRejectedValueOnce(new Error('PROVIDER_HTTP_ERROR: embedding unavailable'))
    const failingStore = new AtomicUnitRepresentationStore({ persistence, embedder: failing })

    const result = await failingStore.materialize(materializeInput(storedOwner(1), 1))
    expect(result.outcome).toBe('embedding_failed')
    expect(result.binding.exposure_state).toBe('pending')
    expect(result.binding.embedding_revision).toBeNull()
    expect(result.binding.winning_operation_id).toBeNull()

    const pending = persistence.bindings[0]
    await expect(
      persistence.updateBinding(pending, { exposure_state: 'active' })
    ).rejects.toThrow('active_requires_artifact_embedding_operation')
    expect(() =>
      atomicRetrievalRepresentationBindingSchema.parse({ ...result.binding, exposure_state: 'active' })
    ).toThrow()

    const recovered = await store.materialize(materializeInput(storedOwner(1), 1))
    expect(recovered.outcome).toBe('active')
    expect(recovered.binding.binding_version).toBe(2)
    expect(recovered.binding.winning_operation_id).toBe(OPERATION_ID)
  })

  it('A5: an owner generation mismatch demotes the binding to stale, never silently active', async () => {
    const { persistence, store } = createStore()
    const first = await store.materialize(materializeInput(storedOwner(1), 1))
    const nextGeneration = { ...storedOwner(1), head_version: 2 }

    const read = await store.read({ owner: nextGeneration, language: 'en' })
    expect(read?.binding.exposure_state).toBe('stale')
    expect(persistence.bindings[0]?.exposure_state).toBe('stale')

    const sameGeneration = await store.read({ owner: storedOwner(1), language: 'en' })
    expect(sameGeneration?.binding.exposure_state).toBe('stale')

    const regenerated = await store.materialize(materializeInput(nextGeneration, 1))
    expect(regenerated.outcome).toBe('active')
    expect(regenerated.binding.binding_version).toBe(2)
    expect(regenerated.binding.owner_generation_hash).not.toBe(first.binding.owner_generation_hash)
    expect(persistence.chunks.filter((chunk) => chunk.is_current)).toHaveLength(1)
  })

  it('A5: a superseded artifact chunk (source lifecycle) also reads as stale', async () => {
    const { persistence, store } = createStore()
    await store.materialize(materializeInput(storedOwner(1), 1))
    for (const chunk of persistence.chunks) chunk.is_current = false

    const read = await store.read({ owner: storedOwner(1), language: 'en' })
    expect(read?.binding.exposure_state).toBe('stale')
  })

  it('blocks sensitive units instead of rendering them', async () => {
    const { persistence, embedder, store } = createStore()
    const result = await store.materialize(
      materializeInput(storedOwner(1), 1, {
        unit: { ...materializeInput(storedOwner(1), 1).unit, sensitivity: 'restricted' },
      })
    )
    expect(result.outcome).toBe('blocked')
    expect(result.binding.exposure_state).toBe('blocked')
    expect(persistence.chunks).toHaveLength(0)
    expect(embedder.embed).not.toHaveBeenCalled()
  })

  it('A7: telemetry never carries rendered or claim text', async () => {
    const { logger, store, embedder } = createStore()
    const input = materializeInput(storedOwner(1), 1)
    await store.materialize(input)
    embedder.embed.mockRejectedValueOnce(new Error('PROVIDER_HTTP_ERROR'))
    await store.materialize(materializeInput(storedOwner(2), 2))
    await store.read({ owner: { ...storedOwner(1), head_version: 3 }, language: 'en' })

    const calls = [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
    expect(calls.length).toBeGreaterThanOrEqual(3)
    const serialized = JSON.stringify(calls)
    expect(serialized).not.toContain('Meaning number')
    expect(serialized).not.toContain('meeting.meaning')
    expect(serialized).not.toContain('from the same chat turn')
  })
})
