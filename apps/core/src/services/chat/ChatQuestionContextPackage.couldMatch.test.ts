import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChatQuestionContextPackage } from './ChatQuestionContextPackage'

const QUESTION = 'Was läuft jetzt in deinem Harness und mit deinem Wissen?'

function fixtureId(index: number) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function activeRecord(index: number, extra: Record<string, unknown> = {}) {
  return {
    ref: 'atomic_unit:' + fixtureId(index),
    label: 'dev.finding',
    kind: 'finding',
    stage: 'text',
    observed_at: `2026-12-${String(1 + (index % 19)).padStart(2, '0')}T10:00:00Z`,
    handle: `Karte ${index}`,
    reason: 'Matched words',
    scope: `card: 1.${index}`,
    subject: { type: 'dev_card', key: `1.${index}` },
    wording: `Fixture development entry ${index} unique ${fixtureId(index)}`,
    version: String(index + 1),
    author: 'fixture',
    author_kind: 'agent',
    source_state: 'active',
    status: 'active',
    lifecycle_state: 'active',
    sources: [],
    ...extra,
  }
}

const readQuestionPage = vi.fn()
const readUnitVersions = vi.fn()
const readDevelopment = vi.fn()
const evaluateNativeIntent = vi.fn()
vi.mock('../read-adapters/KnowledgeAtomicReadGateway', () => ({
  KnowledgeAtomicReadGateway: class { readQuestionPage = readQuestionPage; readUnitVersions = readUnitVersions },
}))
vi.mock('../../db/repositories/atomicUnitKnowledge', () => ({ knowledgeEntityNameUnits: vi.fn().mockResolvedValue([]) }))
vi.mock('../read-adapters/DevelopmentKnowledgeBeforeAction', () => ({
  DevelopmentKnowledgeAccessDeniedError: class DevelopmentKnowledgeAccessDeniedError extends Error {},
  readDevelopmentKnowledgeBeforeAction: readDevelopment,
}))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = evaluateNativeIntent } }))
vi.mock('../../ai-runtime/workloads', () => ({ getAIWorkloadDefinition: () => ({ runtime_key: 'test', key: 'test' }) }))
vi.mock('../../config/env', () => ({ env: { CHAT_CONTEXT_RELEVANCE_THRESHOLD: 0.3 } }))
vi.mock('../../ai-employees/canonical/runtime/serverEnvelopeNeutralization', () => ({
  neutralizeServerEnvelopes: (text: string) => ({ text }),
}))

const request = (question: string, turnId: string) => ({
  tenantId: 'tenant', userId: 'owner-user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
  turnId, receiver: 'owner' as const, question,
})

function developmentRead(overrides: Record<string, unknown> = {}) {
  return {
    records: [],
    revision: 'dev-revision-could-match',
    source_state: 'active',
    complete: false,
    continuation: null,
    omitted_count: 0,
    resolved_count: 0,
    resolved_shown: 0,
    coverage: { scope: 'admitted', admission_exclusions: 0 },
    embedding_coverage: { status: 'unknown', eligible: null, indexed: null, missing: null,
      reason: 'ADMITTED_POPULATION_UNAVAILABLE' },
    ...overrides,
  }
}

const relevantAnswers = (state: { entries: Record<string, unknown> }) =>
  Object.fromEntries(Object.keys(state.entries).map(key => [
    key, { type: 'choice', probabilities: { needed: 0.8, helpful: 0.1, unrelated: 0.1 } },
  ]))

beforeEach(() => {
  readQuestionPage.mockReset()
  readUnitVersions.mockReset()
  readDevelopment.mockReset()
  evaluateNativeIntent.mockReset()
  evaluateNativeIntent.mockImplementation(async ({ state }: any) => ({
    status: 'completed', answers: relevantAnswers(state),
  }))
  readQuestionPage.mockResolvedValue({ records: [], omittedCount: 0, vectorRanks: new Map() })
})

describe('Could match development populations and relevance accounting', () => {
  it('138 omitted = 14 inactive/history + 124 binding-unrelated; no display-limit attribution, no unjudged relevance claim', async () => {
    readDevelopment.mockResolvedValueOnce(developmentRead({
      omitted_count: 138,
      resolved_count: 14,
      continuation: {
        resolved: { count: 14, path: '/internal/knowledge/v1/search', request: {} },
        full_text_refs: [],
        binding_unrelated: {
          count: 124,
          path: '/internal/knowledge/v1/search',
          request: { schema: 'sara.knowledge-door.before-action.v1', category: 'dev', role: 'sara',
            question: QUESTION, objects: [], after_ref: 'development:binding-unrelated' },
        },
      },
    }))
    const result = await buildChatQuestionContextPackage({} as never, request(QUESTION, 'could-match-binding-only'))
    expect(readDevelopment).toHaveBeenCalledTimes(1)
    expect(evaluateNativeIntent).not.toHaveBeenCalled()
    expect(result.candidates).toBe(138)
    expect(result.judged).toBe(0)
    expect(result.dynamic.shown).toEqual([])
    expect(result.dynamic.unjudged).toBe(0)
    expect(result.comparison.details.development).toMatchObject({
      examined: 138, omitted: 138, inactive: 14, bindingUnrelated: 124,
      displayOmitted: 0, pageRemainder: 0, duplicateDropped: 0, fullTextOmitted: 0, otherOmitted: 0,
      relevanceOffered: 0,
    })
    const markdown = result.dynamic.markdown
    expect(markdown).toContain('0 shown of 138 development candidates')
    expect(markdown).toContain('14 inactive/history')
    expect(markdown).toContain('124 binding-unrelated')
    expect(markdown).not.toMatch(/124 above the display limit/u)
    expect(markdown).not.toContain('above the display limit')
    expect(markdown).toContain('Binding-unrelated development entries: 124')
    expect(markdown).toContain('after_ref="development:binding-unrelated"')
    expect(markdown).toContain('Relevance pass offered 0 of 138 development candidates')
    expect(markdown).toContain('0 judged, 0 not judged')
    expect(markdown).toContain('138 were not offered to the relevance pass')
    expect(markdown).toContain('No relevance judgement was made')
    expect(markdown).not.toContain('138 candidates not judged')
    expect(markdown).not.toContain('Jev scored 0')
    expect(markdown).not.toContain('0 relevant')
  })

  it('138 active candidates: 30 shown, 108 above the display limit, 30 judged and 108 not offered', async () => {
    const records = Array.from({ length: 138 }, (_, index) => activeRecord(index))
    readDevelopment.mockResolvedValueOnce(developmentRead({
      records, omitted_count: 0, resolved_count: 0, continuation: null, complete: true,
    }))
    const result = await buildChatQuestionContextPackage({} as never, request(QUESTION, 'could-match-active-138'))
    expect(readDevelopment).toHaveBeenCalledTimes(1)
    expect(evaluateNativeIntent).toHaveBeenCalledTimes(1)
    expect(Object.keys(evaluateNativeIntent.mock.calls[0]![0].state.entries)).toHaveLength(30)
    expect(result.candidates).toBe(138)
    expect(result.judged).toBe(30)
    expect(result.dynamic.shown).toHaveLength(30)
    expect(result.dynamic.unjudged).toBe(0)
    expect(result.comparison.details.development).toMatchObject({
      examined: 138, omitted: 108, inactive: 0, bindingUnrelated: 0,
      displayOmitted: 108, pageRemainder: 0, duplicateDropped: 0, fullTextOmitted: 0, otherOmitted: 0,
      relevanceOffered: 30,
    })
    const markdown = result.dynamic.markdown
    expect(markdown).toContain('30 shown of 138 development candidates')
    expect(markdown).toContain('108 omitted')
    expect(markdown).toContain('108 above the display limit of 30')
    expect(markdown).toContain('0 inactive/history')
    expect(markdown).toContain('0 binding-unrelated')
    expect(markdown).toContain('Jev scored 30')
    expect(markdown).toContain('Relevance pass offered 30 of 138 development candidates')
    expect(markdown).toContain('30 judged, 0 not judged')
    expect(markdown).toContain('108 were not offered to the relevance pass')
    expect(markdown).not.toContain('108 candidates not judged')
    expect(markdown).not.toContain('138 candidates not judged')
    expect(markdown).not.toContain('0 relevant')
  })

  it('separates the door page, binding-unrelated and full-record continuations and names their read paths', async () => {
    const oversizedId = fixtureId(900)
    const record = activeRecord(900, { wording: 'Fixture oversized entry', full_text_ref: 'ledger:evt_fixture_full' })
    readDevelopment.mockResolvedValueOnce(developmentRead({
      records: [record],
      omitted_count: 3,
      resolved_count: 0,
      complete: false,
      continuation: {
        full_text_refs: ['ledger:evt_fixture_full'],
        page: { count: 1, path: '/internal/knowledge/v1/search', request: { after_ref: 'atomic_unit:' + fixtureId(901) } },
        binding_unrelated: { count: 1, path: '/internal/knowledge/v1/search',
          request: { after_ref: 'development:binding-unrelated' } },
        full_record: { ref: 'atomic_unit:' + oversizedId, path: '/internal/knowledge/v1/search',
          request: { question: '', objects: [{ type: 'object', key: 'atomic_unit:' + oversizedId }] } },
      },
    }))
    const result = await buildChatQuestionContextPackage({} as never, request(QUESTION, 'could-match-paths'))
    expect(result.dynamic.shown).toEqual([oversizedId])
    expect(result.comparison.details.development).toMatchObject({
      examined: 4, omitted: 3, inactive: 0, bindingUnrelated: 1, displayOmitted: 0,
      pageRemainder: 1, duplicateDropped: 0, fullTextOmitted: 1, otherOmitted: 0, relevanceOffered: 1,
    })
    const markdown = result.dynamic.markdown
    expect(markdown).toContain('1 shown of 4 development candidates')
    expect(markdown).toContain('Binding-unrelated development entries: 1')
    expect(markdown).toContain('after_ref="development:binding-unrelated"')
    expect(markdown).toContain('Further development entries: 1')
    expect(markdown).toContain('after_ref="atomic_unit:' + fixtureId(901) + '"')
    expect(markdown).toContain('Full development record atomic_unit:' + oversizedId)
    expect(markdown).toContain('record_ref="atomic_unit:' + oversizedId + '"')
    expect(markdown).toContain('ledger:evt_fixture_full')
    expect(markdown).not.toContain('above the display limit')
  })
})
