import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { KnowledgeReadAdapter, type KnowledgeWorkspaceReadInput } from './KnowledgeReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'
const originalJwt = process.env.JWT_SECRET
beforeAll(() => { process.env.JWT_SECRET = 'synthetic-development-semantic-fallback-test-32' })
afterAll(() => { if (originalJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = originalJwt })

const zeroBasis = {
  orderedRefs: [], total: 0, examined: 29403, omitted: 28684,
  textFilter: {
    text: 'Harness', directMatchCount: 0, linkedEvidenceCount: 0, contestedContextCount: 0,
    excludedCount: 28684, unassessedCount: 0,
    preTextAdmissionFailuresByReason: {
      incomplete_assertion: 0, unavailable_required_reference: 0, source_policy_or_lineage: 0, incomplete_conflict: 0,
    },
    reason: 'NO_ADMITTED_TEXT_MATCH' as const,
  },
  query: 'Harness', sourceState: { served: 'active' as const, inactive_matching: 0, inactive_total: 0 },
  heads: [], admissionFailures: { incomplete_assertion: 0, unavailable_required_reference: 0,
    source_policy_or_lineage: 0, incomplete_conflict: 0 },
  rejectedRefs: [],
}

const semanticRefs = Array.from({ length: 3 }, (_, index) => `atomic_unit:71000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
const semanticRecords = semanticRefs.map(ref => ({
  ref, section: 'environment', unit_type: 'fact', label_key: 'dev.finding',
  subject_ref: 'dev_topic:Harness', value: { type: 'string', value: 'semantic ' + 'x'.repeat(40000) },
  qualifiers: { fields: { kind: 'finding' } }, sources: [], observed_at: '2026-01-01T00:00:00.000Z',
  status: 'active', lifecycle_state: 'active', source_state: 'active', semantic_match: 'similar',
}))

const request: KnowledgeWorkspaceReadInput = { domain: 'knowledge', tenantId: TENANT, userId: USER,
  answerContract: 'fact', readMode: 'search', category: 'dev', question: 'Harness' }

function adapter() {
  const literalCalls: Array<{ offset: number; size: number }> = []
  const semanticCalls: Array<Record<string, unknown>> = []
  const atomic = {
    readDevelopmentLiteralPage: async (_input: unknown, offset: number, size: number) => {
      literalCalls.push({ offset, size })
      return {
        basis: zeroBasis, revision: 'atomic-development-literal-page-v1:zero', offset, size,
        records: [], total: 0, nextOffset: null, remaining: 0, rejected: [],
      }
    },
    read: async (input: Record<string, unknown>) => {
      semanticCalls.push(input)
      return {
        records: semanticRecords, revision: 'atomic-development-similar-v1', examinedCount: 1,
        omittedCount: 0, sourceState: zeroBasis.sourceState, developmentSimilarCount: semanticRecords.length,
        participation: { considered: 0, without_units: 0, unresolved: 0 },
        ranking: { semanticAvailable: true, indexedCount: 3, eligibleCount: 4,
          limitations: ['Development sentence search ranks matching words and all admitted indexed units using RRF k=60.'] },
      }
    },
  }
  return { adapter: new KnowledgeReadAdapter({} as never, {} as never, { atomic: atomic as never }),
    literalCalls, semanticCalls }
}

describe('KnowledgeReadAdapter Development semantic fallback on a literal miss', () => {
  it('uses the existing prepared retrieval route and exposes complete cursor/count/refs', async () => {
    const { adapter: subject, literalCalls, semanticCalls } = adapter()
    const first = await subject.read(request)
    expect(literalCalls).toEqual([{ offset: 0, size: 100 }])
    expect(semanticCalls).toHaveLength(1)
    expect(semanticCalls[0]).toMatchObject({ category: 'dev', question: 'Harness', developmentSimilar: true })
    expect(first.records.length).toBeGreaterThan(0)
    expect(first.meta.limitations.join(' ')).toContain('Literal token search for "Harness" admitted 0 direct matches')
    expect(first.meta.limitations.join(' ')).toContain('Semantic fallback')
    const fallback = (first.meta as unknown as { semantic_fallback?: Record<string, unknown> }).semantic_fallback
    expect(fallback).toMatchObject({
      reason: 'NO_ADMITTED_LITERAL_MATCH',
      query: 'Harness',
      literal: { direct_match_count: 0, examined_count: 29403, omitted_count: 28684 },
      semantic: { route: 'development_similar', semantic_available: true, returned_count: 3 },
    })
    expect(first.meta.coverage.has_more).toBe(true)
    expect(first.meta.continuation.token).toBeTruthy()

    const seen = new Set(first.records.map(record => String(record.ref)))
    let cursor = first.meta.continuation.token!
    let pages = 1
    while (cursor) {
      const next = await subject.read({ ...request, cursor })
      pages++
      for (const record of next.records) seen.add(String(record.ref))
      expect(next.meta.limitations.join(' ')).toContain('Semantic fallback')
      cursor = next.meta.continuation.token ?? ''
    }
    expect(pages).toBeGreaterThan(1)
    expect([...seen].sort()).toEqual([...semanticRefs].sort())
    expect(semanticCalls).toHaveLength(pages)
    expect(semanticCalls.every(call => call.developmentSimilar === true)).toBe(true)
  })

  it('does not silently drop the literal zero result when semantic retrieval is unavailable', async () => {
    const atomic = {
      readDevelopmentLiteralPage: async (_input: unknown, offset: number, size: number) => ({
        basis: zeroBasis, revision: 'atomic-development-literal-page-v1:zero', offset, size,
        records: [], total: 0, nextOffset: null, remaining: 0, rejected: [],
      }),
      read: async () => null,
    }
    const subject = new KnowledgeReadAdapter({} as never, {} as never, { atomic: atomic as never })
    const result = await subject.read(request)
    expect(result.records).toEqual([])
    expect(result.meta.text_filter).toMatchObject({ direct_match_count: 0, reason: 'NO_ADMITTED_TEXT_MATCH' })
    expect(result.meta.limitations.join(' ')).not.toContain('Semantic fallback')
  })
})
