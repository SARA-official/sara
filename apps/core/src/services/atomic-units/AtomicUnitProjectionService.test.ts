import { describe, expect, it } from 'vitest'

import { AtomicUnitProjectionRenderer } from './AtomicUnitProjectionRenderer'
import {
  AtomicUnitProjectionService,
  type AtomicUnitProjectionHead,
  type AtomicUnitProjectionPersistInput,
  type AtomicUnitProjectionPersistence,
  type AtomicUnitProjectionRequest,
  type AtomicUnitProjectionTransaction,
  type AtomicUnitProjectionTransitionInput,
  type AtomicUnitProjectionWriterControl,
} from './AtomicUnitProjectionService'

const HASH_KEY = '0123456789abcdef0123456789abcdef'

const request: AtomicUnitProjectionRequest = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  workspaceKey: '00000000-0000-0000-0000-000000000000',
  objectRefId: '22222222-2222-4222-8222-222222222222',
  objectFamily: 'initiative',
  recordType: 'initiative_context',
  primaryEntityIdHash: '21'.repeat(32),
  tenantScopeHash: '22'.repeat(32),
  projectionType: 'knowledge_compatibility',
  projectionContractVersion: '1.0.0',
  language: 'en',
  labelRegistryVersion: '1.0.0',
  rendererVersion: '1.0.0',
  model: null,
  promptVersion: null,
  title: 'Initiative context',
  coverage: { status: 'complete', limitations: [] },
  omissions: { count: 0, reasons: [], continuationRef: null },
  legacyFallbackRecordId: null,
  capabilityId: 'atomic-units.compatibility.initiative',
  capabilityVersion: '1.0.0',
  expectedDecisionId: '33333333-3333-4333-8333-333333333333',
  expectedDecisionRevision: '7',
  expectedSelectionRevision: null,
  mode: 'shadow',
  operationId: '44444444-4444-4444-8444-444444444444',
}

const control: AtomicUnitProjectionWriterControl = {
  objectFamily: request.objectFamily,
  capabilityId: request.capabilityId,
  capabilityVersion: request.capabilityVersion,
  stage: 'shadow',
  decisionId: request.expectedDecisionId,
  decisionRevision: request.expectedDecisionRevision,
  controlVersion: 2,
}

const selection = {
  heads: [{ headKeyHash: '31'.repeat(32), headVersion: 4 }],
  units: [
    {
      unit_id: '55555555-5555-4555-8555-555555555555',
      semantic_fingerprint: '32'.repeat(32),
      source_set_hash: '33'.repeat(32),
      evidence_set_hash: '34'.repeat(32),
      source_origin: 'current_typed_evidence',
      label_key: 'initiative.decision',
      label_schema_version: '1',
      unit_type: 'decision',
      lifecycle_state: 'active',
      contradiction_group_id: null,
      value_json: { type: 'string', value: 'Use the current selected unit.' },
      sensitivity: 'internal',
      stale_after: null,
    },
  ],
}

class InMemoryProjectionPersistence implements AtomicUnitProjectionPersistence {
  readonly projections = new Map<string, AtomicUnitProjectionPersistInput>()
  readonly heads = new Map<string, AtomicUnitProjectionHead>()
  readonly transitions: AtomicUnitProjectionTransitionInput[] = []
  lineageInsertCount = 0
  failLineageInsert = false
  writerControl: AtomicUnitProjectionWriterControl | null = control
  currentSelection = selection
  private queue = Promise.resolve()

  async transaction<T>(
    work: (transaction: AtomicUnitProjectionTransaction) => Promise<T>
  ): Promise<T> {
    let release: () => void = () => undefined
    const previous = this.queue
    this.queue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    const snapshot = {
      projections: new Map(this.projections),
      heads: new Map(this.heads),
      transitions: [...this.transitions],
      lineageInsertCount: this.lineageInsertCount,
    }
    try {
      return await work(this.createTransaction())
    } catch (error) {
      this.projections.clear()
      snapshot.projections.forEach((value, key) => this.projections.set(key, value))
      this.heads.clear()
      snapshot.heads.forEach((value, key) => this.heads.set(key, value))
      this.transitions.splice(0, this.transitions.length, ...snapshot.transitions)
      this.lineageInsertCount = snapshot.lineageInsertCount
      throw error
    } finally {
      release()
    }
  }

  private createTransaction(): AtomicUnitProjectionTransaction {
    return {
      lockProjection: async () => undefined,
      lockWriterControl: async () => this.writerControl,
      lockCurrentSelection: async () => this.currentSelection,
      findProjection: async (_request, identity) => this.projections.get(identity) ?? null,
      insertProjection: async (input) => {
        this.projections.set(input.persistenceIdentityHash, input)
      },
      insertProjectionUnits: async () => {
        if (this.failLineageInsert) throw new Error('Injected lineage failure.')
        this.lineageInsertCount += 1
      },
      lockProjectionHead: async (headKey) => this.heads.get(headKey) ?? null,
      commitProjectionHead: async (input) => {
        const current = this.heads.get(input.headKeyHash)
        if ((current?.headVersion ?? 0) !== (input.prior?.headVersion ?? 0)) {
          return { status: 'head_conflict' as const, headVersion: current?.headVersion ?? 0 }
        }
        this.transitions.push(input)
        const headVersion = (input.prior?.headVersion ?? 0) + 1
        this.heads.set(input.headKeyHash, {
          projectionId: input.projectionId,
          exposureState: 'current',
          headVersion,
          selectionRevision: input.selectionRevision,
        })
        return { status: 'committed' as const, headVersion }
      },
    }
  }
}

function service(persistence: InMemoryProjectionPersistence): AtomicUnitProjectionService {
  return new AtomicUnitProjectionService(persistence, new AtomicUnitProjectionRenderer(), HASH_KEY)
}

describe('AtomicUnitProjectionService', () => {
  it('commits projection, lineage, transition, and head from one locked selection', async () => {
    const persistence = new InMemoryProjectionPersistence()
    const result = await service(persistence).materialize(request)

    expect(result.exactRetry).toBe(false)
    expect(result.headVersion).toBe(1)
    expect(persistence.projections).toHaveLength(1)
    expect(persistence.lineageInsertCount).toBe(1)
    expect(persistence.transitions).toHaveLength(1)
    expect([...persistence.heads.values()][0]).toMatchObject({
      projectionId: result.projectionId,
      exposureState: 'current',
    })
  })

  it('rejects stale decision and current-selection revisions without writes', async () => {
    const persistence = new InMemoryProjectionPersistence()
    const runtime = service(persistence)

    await expect(
      runtime.materialize({ ...request, expectedDecisionRevision: '6' })
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_PROJECTION_STALE_DECISION' })
    await expect(
      runtime.materialize({ ...request, expectedSelectionRevision: 'ff'.repeat(32) })
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_PROJECTION_STALE_SELECTION' })
    expect(persistence.projections).toHaveLength(0)
    expect(persistence.transitions).toHaveLength(0)
  })

  it('deduplicates exact retries and concurrent writers', async () => {
    const persistence = new InMemoryProjectionPersistence()
    const runtime = service(persistence)
    const [first, second] = await Promise.all([
      runtime.materialize(request),
      runtime.materialize({
        ...request,
        operationId: '66666666-6666-4666-8666-666666666666',
      }),
    ])

    expect(first.projectionId).toBe(second.projectionId)
    expect([first.exactRetry, second.exactRetry].sort()).toEqual([false, true])
    expect(persistence.projections).toHaveLength(1)
    expect(persistence.transitions).toHaveLength(1)
  })

  it('fails closed when an existing projection identity has unequal immutable content', async () => {
    const persistence = new InMemoryProjectionPersistence()
    const runtime = service(persistence)
    await runtime.materialize(request)
    const [identity, existing] = [...persistence.projections.entries()][0] ?? []
    if (!identity || !existing) throw new Error('Expected the first projection to persist.')
    persistence.projections.set(identity, {
      ...existing,
      projection: { ...existing.projection, title: 'Conflicting persisted title' },
    })

    await expect(
      runtime.materialize({
        ...request,
        operationId: '99999999-9999-4999-8999-999999999999',
      })
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_PROJECTION_IDEMPOTENCY_CONFLICT' })
    expect(persistence.transitions).toHaveLength(1)
  })

  it('creates a new immutable row when the family writer decision advances', async () => {
    const persistence = new InMemoryProjectionPersistence()
    const runtime = service(persistence)
    const first = await runtime.materialize(request)
    const nextDecisionId = '77777777-7777-4777-8777-777777777777'
    persistence.writerControl = {
      ...control,
      decisionId: nextDecisionId,
      decisionRevision: '8',
      controlVersion: 3,
    }

    const second = await runtime.materialize({
      ...request,
      expectedDecisionId: nextDecisionId,
      expectedDecisionRevision: '8',
      operationId: '88888888-8888-4888-8888-888888888888',
    })

    expect(second.projectionId).not.toBe(first.projectionId)
    expect(persistence.projections).toHaveLength(2)
    expect(persistence.transitions).toHaveLength(2)
  })

  it('rolls back every write when lineage persistence fails', async () => {
    const persistence = new InMemoryProjectionPersistence()
    persistence.failLineageInsert = true

    await expect(service(persistence).materialize(request)).rejects.toThrow(
      'Injected lineage failure.'
    )
    expect(persistence.projections).toHaveLength(0)
    expect(persistence.transitions).toHaveLength(0)
    expect(persistence.heads).toHaveLength(0)
  })
})
