import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import {
  SemanticUnitRelationView,
  createSemanticUnitRelationView,
  type SemanticUnitRelationRepository,
} from './SemanticUnitRelationView'

const NOW = new Date('2026-08-14T00:00:00.000Z')

function repository(
  overrides: Partial<SemanticUnitRelationRepository> = {}
): SemanticUnitRelationRepository {
  return {
    readTransitions: async () => [],
    readDerivationSources: async () => [],
    readEvidence: async () => [],
    readInferredCandidates: async () => [],
    ...overrides,
  }
}

describe('SemanticUnitRelationView', () => {
  it('1.74 link exposes all object assignments of the admitted unit without duplicate unit rows', async () => {
    const view = new SemanticUnitRelationView(repository({ readObjectLinks: async input => {
      expect(input).toEqual({tenantId:'t',unitIds:['unit'],objectRefId:'contact-a'})
      return ['contact-a','user-a'].map(objectRefId => ({unitId:'unit',objectRefId,
        role:'about',origin:'relink',createdAt:NOW}))
    } }))
    const result = await view.relations({tenantId:'t',unitIds:['unit'],objectRefId:'contact-a'})
    expect(result.entries.map(entry => [entry.unitId,entry.relatedObjectRefId])).toEqual([
      ['unit','contact-a'],['unit','user-a'],
    ])
    expect(result.entries.every(entry => entry.relationClass==='object_link' && entry.reasonCode==='about:relink')).toBe(true)
    expect(result.coverage).toMatchObject({state:'complete',returnedCount:2})
  })
  it('partitions ordered unit rows, incoming edges and object candidates by exact subject page', async () => {
    const candidates = [['a', 'other'], ['b', 'a'], ['other', 'b']].map(([source, target]) => ({
      sourceObjectRefId: source!, targetObjectRefId: target!, relationType: 'works_with',
      candidateStatus: 'pending', policyState: 'review_required', updatedAt: NOW,
    }))
    let calls = 0
    const view = new SemanticUnitRelationView(repository({
      readInferredCandidates: async ({ objectRefId }) => {
        calls++
        const ids = new Set(typeof objectRefId === 'string' ? [objectRefId] : objectRefId)
        return candidates.filter(row => ids.has(row.sourceObjectRefId) || ids.has(row.targetObjectRefId))
      },
      readTransitions: async ({ unitIds }) => unitIds.includes('u1') ? [{
        unitId: 'old', supersedingUnitId: 'u1', nextState: 'superseded',
        transitionType: 'superseded', reasonCode: 'NEWER_ASSERTION', createdAt: NOW,
      }] : [],
      readDerivationSources: async ({ unitIds }) => unitIds.map(unitId => ({
        unitId, sourceObjectRefId: 'source', consumptionRole: 'origin', observedAt: NOW,
      })),
      readObjectLinks: async ({ unitIds }) => unitIds.map(unitId => ({
        unitId, objectRefId: 'link', role: 'about', origin: 'relink', createdAt: NOW,
      })),
    }))
    const pages = [['u1', 'shared'], ['shared', 'u2']]
    const together = await view.relationsByPage('tenant', ['a', 'b'], pages, false)
    expect(calls).toBe(1)
    expect(together).toEqual(await Promise.all(['a', 'b'].map((objectRefId, i) =>
      view.relations({ tenantId: 'tenant', objectRefId, unitIds: pages[i]! }))))
  })

  it('returns a complete empty result for no units and no object', async () => {
    const view = new SemanticUnitRelationView(repository())
    await expect(view.relations({ tenantId: 't', unitIds: [] })).resolves.toEqual({
      schema: 'sara.semantic-unit-relation-view-result.v1',
      entries: [],
      coverage: { state: 'complete', scannedCount: 0, returnedCount: 0, omittedCount: 0 },
      limitations: [],
    })
  })

  it('does not mislabel correction evidence pointers as supersession', async () => {
    const view = new SemanticUnitRelationView(repository({ readTransitions: async () => [{
      unitId: 'old-note', nextState: 'superseded', transitionType: 'evidence_changed',
      reasonCode: 'OWNER_CORRECTION_EVIDENCE', supersedingUnitId: 'owner-fact', createdAt: NOW,
    }] }))
    const result = await view.relations({ tenantId: 't', unitIds: ['old-note'] })
    expect(result.entries).toEqual([])
    expect(result.coverage).toMatchObject({ state: 'partial', omittedCount: 1 })
    expect(result.limitations).toContain('OWNER_CORRECTION_EVIDENCE_LINKS_ARE_PROVENANCE_NOT_SUPERSESSION')
  })

  it('derives supersession in both directions from one transition row', async () => {
    const oldUnit = randomUUID()
    const newUnit = randomUUID()
    const view = new SemanticUnitRelationView(
      repository({
        readTransitions: async () => [
          {
            unitId: oldUnit,
            nextState: 'superseded',
            transitionType: 'superseded',
            reasonCode: 'NEWER_ASSERTION',
            supersedingUnitId: newUnit,
            createdAt: NOW,
          },
        ],
      })
    )
    const result = await view.relations({ tenantId: 't', unitIds: [oldUnit] })
    expect(result.entries).toEqual([
      expect.objectContaining({
        relationClass: 'superseded_by',
        unitId: oldUnit,
        relatedUnitId: newUnit,
        reasonCode: 'NEWER_ASSERTION',
      }),
      expect.objectContaining({
        relationClass: 'supersedes',
        unitId: newUnit,
        relatedUnitId: oldUnit,
      }),
    ])
    expect(result.coverage.state).toBe('complete')
  })

  it('reads incoming supersession from an older unit outside the current page under the tenant predicate', async () => {
    const tenantId = randomUUID()
    const olderUnit = randomUUID()
    const currentUnit = randomUUID()
    const { db, queries } = createRecordingKysely((index) =>
      index === 0
        ? [
            {
              unit_id: olderUnit,
              next_state: 'superseded',
              transition_type: 'superseded',
              reason_code: 'NEWER_ASSERTION',
              superseding_unit_id: currentUnit,
              created_at: NOW,
            },
          ]
        : []
    )
    const result = await createSemanticUnitRelationView(db).relations({
      tenantId,
      unitIds: [currentUnit],
    })

    expect(queries[0].sql).toMatch(
      /where "tenant_id" = \$1 and \("unit_id" in \(\$2\) or "superseding_unit_id" in \(\$3\)\)/
    )
    expect(queries[0].parameters).toEqual([tenantId, currentUnit, currentUnit])
    expect(result.entries).toContainEqual(
      expect.objectContaining({
        relationClass: 'supersedes',
        unitId: currentUnit,
        relatedUnitId: olderUnit,
      })
    )
  })

  it('derives invalidation from a transition without a superseding unit', async () => {
    const unit = randomUUID()
    const view = new SemanticUnitRelationView(
      repository({
        readTransitions: async () => [
          {
            unitId: unit,
            nextState: 'invalidated',
            transitionType: 'head_invalidated',
            reasonCode: 'SOURCE_HASH_CHANGED',
            supersedingUnitId: null,
            createdAt: NOW,
          },
        ],
      })
    )
    const result = await view.relations({ tenantId: 't', unitIds: [unit] })
    expect(result.entries).toEqual([
      expect.objectContaining({
        relationClass: 'invalidated',
        unitId: unit,
        reasonCode: 'SOURCE_HASH_CHANGED',
      }),
    ])
  })

  it('maps derivation, evidence and inferred candidates to their classes', async () => {
    const unit = randomUUID()
    const source = randomUUID()
    const evidenceObject = randomUUID()
    const target = randomUUID()
    const view = new SemanticUnitRelationView(
      repository({
        readDerivationSources: async () => [
          { unitId: unit, sourceObjectRefId: source, consumptionRole: 'origin', observedAt: NOW },
        ],
        readEvidence: async () => [
          {
            unitId: unit,
            evidenceObjectRefId: evidenceObject,
            evidenceRole: 'supporting',
            observedAt: NOW,
          },
          {
            unitId: unit,
            evidenceObjectRefId: evidenceObject,
            evidenceRole: 'contradicting',
            observedAt: NOW,
          },
        ],
        readInferredCandidates: async () => [
          {
            sourceObjectRefId: source,
            targetObjectRefId: target,
            relationType: 'works_with',
            candidateStatus: 'pending',
            policyState: 'review_required',
            updatedAt: NOW,
          },
        ],
      })
    )
    const result = await view.relations({
      tenantId: 't',
      unitIds: [unit],
      objectRefId: source,
    })
    const classes = result.entries.map((entry) => entry.relationClass)
    expect(classes).toEqual([
      'derived_from',
      'supports',
      'contradicts',
      'inferred_business_relation',
    ])
    expect(result.entries[3]).toMatchObject({
      owner: 'relation_candidate',
      relatedObjectRefId: target,
      reasonCode: 'works_with:pending:review_required',
    })
  })

  it('returns all derived relations for more than fifty units and twenty transitions per unit', async () => {
    const unit = randomUUID()
    const unitIds = [unit, ...Array.from({ length: 50 }, () => randomUUID())]
    const transitions = Array.from({ length: 21 }, () => ({
      unitId: unit,
      nextState: 'invalidated',
      transitionType: 'head_invalidated',
      reasonCode: 'SOURCE_CHANGED',
      supersedingUnitId: null,
      createdAt: NOW,
    }))
    const rows = unitIds.map((unitId) => ({
      unitId,
      sourceObjectRefId: randomUUID(),
      consumptionRole: 'origin',
      observedAt: NOW,
    }))
    const view = new SemanticUnitRelationView(
      repository({
        readTransitions: async () => transitions,
        readDerivationSources: async () => rows,
      })
    )
    const result = await view.relations({ tenantId: 't', unitIds })
    expect(result.entries).toHaveLength(72)
    expect(result.coverage).toMatchObject({ state: 'complete', omittedCount: 0 })
  })

  it('fails closed to an unavailable result when a read throws', async () => {
    const view = new SemanticUnitRelationView(
      repository({
        readTransitions: async () => {
          throw new Error('connection lost')
        },
      })
    )
    const result = await view.relations({ tenantId: 't', unitIds: [randomUUID()] })
    expect(result.entries).toEqual([])
    expect(result.coverage.state).toBe('unknown')
    expect(result.limitations).toEqual(['RELATION_VIEW_UNAVAILABLE'])
  })

  it.each(['40001', '40P01', '25P02'])('preserves transaction abort %s for the caller rollback', async code => {
    const failure = Object.assign(new Error('private database detail'), { code })
    const view = new SemanticUnitRelationView(repository({
      readObjectLinks: async () => { throw failure },
    }))
    await expect(view.relations({ tenantId: 't', unitIds: [randomUUID()] })).rejects.toBe(failure)
  })

  it('never exposes a write surface', () => {
    const view = new SemanticUnitRelationView(repository())
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(view)).filter(
      (name) => name !== 'constructor'
    )
    expect(methods).toEqual(['relations'])
  })
})
