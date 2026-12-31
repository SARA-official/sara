import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChatQuestionContextPackage } from './ChatQuestionContextPackage'

const fixture = JSON.parse(readFileSync(join(__dirname, '__fixtures__/dev-block-20261219.json'), 'utf8')) as {
  target_cards: string[]
  dev_units: Array<Record<string, any>>
  chat_units: Array<Record<string, any>>
}
const activeDev = fixture.dev_units.filter(unit => !unit.historical)
const targetUnits = activeDev.filter(unit => unit.cards.some((card: string) => fixture.target_cards.includes(card)))
const chatIds = new Set(fixture.chat_units.map(unit => unit.id))

function pageUnits(): Array<Record<string, any>> {
  const chosen = new Map<string, Record<string, any>>()
  for (const unit of targetUnits) chosen.set(unit.id, unit)
  for (const label of ['dev.card_state', 'dev.decision', 'dev.rule', 'dev.finding']) {
    const first = activeDev.find(unit => unit.label_key === label)
    if (first) chosen.set(first.id, first)
  }
  for (const unit of [...activeDev].sort((a, b) => b.observed_at.localeCompare(a.observed_at))) {
    if (chosen.size >= 30) break
    chosen.set(unit.id, unit)
  }
  return [...chosen.values()].slice(0, 30)
}

function record(unit: Record<string, any>, index: number, wording = `Development fixture entry ${index} for ${unit.id}`) {
  return {
    ref: 'atomic_unit:' + unit.id,
    label: unit.label_key,
    kind: unit.kind ?? unit.label_key,
    stage: unit.label_key === 'dev.decision' ? 'binding' : unit.label_key === 'dev.rule' ? 'structure' : 'text',
    observed_at: unit.observed_at,
    handle: unit.cards[0] ? `Karte ${unit.cards[0]}` : unit.topics[0] ? `Thema ${unit.topics[0]}` : 'Entwicklung',
    reason: 'Matched words',
    scope: unit.cards[0] ? `card: ${unit.cards[0]}` : 'development',
    subject: { type: unit.subject_type, key: unit.subject_key },
    wording,
    version: unit.observed_at,
    author: 'fixture',
    author_kind: 'agent',
    role_note: unit.label_key === 'dev.rule',
    source_state: 'active',
    status: 'active',
    lifecycle_state: 'active',
    sources: [],
  }
}

const records = pageUnits().map((unit, index) => record(unit, index))
const developmentRead = (overrides: Record<string, unknown> = {}) => ({
  records,
  revision: 'dev-revision-1',
  source_state: 'active',
  complete: false,
  continuation: {
    resolved: { count: 1, path: '/internal/knowledge/v1/search', request: {} },
    page: { count: 18, path: '/internal/knowledge/v1/search', request: { after_ref: 'atomic_unit:x' } },
  },
  omitted_count: 19,
  resolved_count: 1,
  resolved_shown: 0,
  coverage: { scope: 'admitted', admission_exclusions: 0 },
  embedding_coverage: { status: 'unknown', eligible: null, indexed: null, missing: null, reason: 'ADMITTED_POPULATION_UNAVAILABLE' },
  ...overrides,
})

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

const request = (question: string, turnId: string, extra: Record<string, unknown> = {}) => ({
  tenantId: 'tenant', userId: 'owner-user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
  turnId, receiver: 'owner' as const, question, ...extra,
})

const answers = (state: { entries: Record<string, string> }) => Object.fromEntries(Object.entries(state.entries).map(([key], index) => [
  key, { type: 'choice', probabilities: index % 3 === 0
    ? { needed: 0.8, helpful: 0.1, unrelated: 0.1 } : { needed: 0.2, helpful: 0.7, unrelated: 0.1 } },
]))

beforeEach(() => {
  readQuestionPage.mockReset()
  readUnitVersions.mockReset()
  readDevelopment.mockReset()
  evaluateNativeIntent.mockReset()
  readDevelopment.mockResolvedValue(developmentRead())
  evaluateNativeIntent.mockImplementation(async ({ state }: any) => ({ status: 'completed', answers: answers(state) }))
  readQuestionPage.mockResolvedValue({ records: [], omittedCount: 0, vectorRanks: new Map() })
})

describe('automatic development block in the first question package', () => {
  it('loads only development entries, shows 30 of 49, keeps chat confirmations out and names the read path', async () => {
    const result = await buildChatQuestionContextPackage({} as never, request(
      'Was läuft jetzt in deinem Harness und mit deinem Wissen?', 'dev-sync-1'))
    expect(readDevelopment).toHaveBeenCalledTimes(1)
    expect(readQuestionPage).not.toHaveBeenCalled()
    expect(evaluateNativeIntent).toHaveBeenCalledTimes(1)
    expect(Object.keys(evaluateNativeIntent.mock.calls[0]![0].state.entries)).toHaveLength(30)
    expect(result.candidates).toBe(49)
    expect(result.judged).toBe(30)
    expect(result.dynamic.shown).toHaveLength(30)
    expect(new Set(result.dynamic.shown).size).toBe(30)
    for (const id of result.dynamic.shown) expect(chatIds.has(id)).toBe(false)
    for (const id of result.dynamic.shown) expect(fixture.dev_units.some(unit => unit.id === id)).toBe(true)
    for (const card of fixture.target_cards) expect(result.dynamic.markdown).toContain(card)
    const markdown = result.dynamic.markdown
    expect(markdown).toContain('30 shown of 49 development candidates')
    expect(markdown).toContain('19 omitted')
    expect(markdown).toContain('1 inactive/history')
    // The 18 come from the door's read-page continuation, not from the 30-entry display limit.
    expect(markdown).toContain('18 further development entries')
    expect(markdown).not.toContain('18 above the display limit')
    expect(markdown).toContain('Further development entries: 18')
    expect(markdown).toContain('Jev scored 30, highest relevance')
    expect(markdown).toMatch(/Jev relevance: needed \d\.\d{3}, helpful \d\.\d{3}, unrelated \d\.\d{3}/u)
    expect(markdown).toContain('workspace_read(domain=knowledge, category=dev')
    expect(markdown).toContain('page=next')
    expect(markdown).toContain('### Kartenstand')
    expect(markdown).toContain('### Entscheid')
    expect(markdown).toContain('### Regel')
    expect(markdown).toContain('### Befund')
    expect(markdown).not.toContain('27.252')
    expect(markdown).not.toContain('chat.confirmed_decision')
    expect(markdown).not.toContain('chat.source_fact')
    expect(result.dynamic.markdown).not.toContain('Dev knowledge 0 of 0')
  })

  it('states honestly that Jev has not scored the first prompt yet instead of printing scored 0', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    evaluateNativeIntent.mockImplementationOnce(async ({ state }: any) => {
      await gate
      return { status: 'completed', answers: answers(state) }
    })
    const result = await buildChatQuestionContextPackage({} as never, request(
      'Wie kommen wir mit Wissen und Harness voran?', 'dev-deferred-1'), { deferRelevance: true })
    expect(result.dynamic.markdown).toContain('Jev has not judged any candidate yet (unjudged); no relevance score exists yet.')
    expect(result.dynamic.markdown).toContain('the relevance pass continues in parallel')
    expect(result.dynamic.markdown).not.toContain('Jev scored 0')
    expect(result.dynamic.markdown).not.toContain('highest relevance n/a')
    expect(result.dynamic.markdown).toContain('30 shown of 49 development candidates')
    release()
    await result.deferred?.done
    const card = await result.deferred?.card()
    expect(card?.card.status).toBe('completed')
  })

  it('uses named cards as objects first and still searches the development scope', async () => {
    await buildChatQuestionContextPackage({} as never, request(
      'Was ist der Stand von Karte 21.42?', 'dev-object-1'))
    expect(readDevelopment).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      question: 'Was ist der Stand von Karte 21.42?',
      role: 'sara',
      objects: expect.arrayContaining([{ type: 'card', key: '21.42' }]),
    }))
  })

  it('leaves a normal question on the existing package path', async () => {
    const result = await buildChatQuestionContextPackage({} as never, request(
      'Wie wird das Wetter morgen?', 'normal-1'))
    expect(readDevelopment).not.toHaveBeenCalled()
    expect(readQuestionPage).toHaveBeenCalledTimes(1)
    expect(result.dynamic.markdown).not.toContain('development candidates')
  })

  it('falls back to the normal package when the development door denies access', async () => {
    const mod = await import('../read-adapters/DevelopmentKnowledgeBeforeAction')
    readDevelopment.mockRejectedValueOnce(new mod.DevelopmentKnowledgeAccessDeniedError('not owner'))
    const result = await buildChatQuestionContextPackage({} as never, request(
      'Was läuft jetzt in deinem Harness und mit deinem Wissen?', 'dev-denied-1'))
    expect(readQuestionPage).toHaveBeenCalledTimes(1)
    expect(result.dynamic.markdown).not.toContain('development candidates')
  })

  it('dedupes identical development text and accounts for it as omitted', async () => {
    const duplicate = { ...records[0]!, ref: 'atomic_unit:00000000-0000-4000-8000-000000000301' }
    readDevelopment.mockResolvedValueOnce(developmentRead({ records: [...records, duplicate] }))
    const result = await buildChatQuestionContextPackage({} as never, request(
      'Was läuft jetzt in deinem Harness und mit deinem Wissen?', 'dev-dedupe-1'))
    expect(result.dynamic.shown).toHaveLength(30)
    expect(result.dynamic.shown).not.toContain('00000000-0000-4000-8000-000000000301')
    expect(result.candidates).toBe(50)
    expect(result.judged).toBe(30)
    expect(result.dynamic.markdown).toContain('30 shown of 50 development candidates')
    expect(result.dynamic.markdown).toContain('20 omitted')
  })

  it('keeps history out of the standard block even if a reader returns it', async () => {
    const superseded = fixture.dev_units.find(unit => unit.historical)!
    const historyRecord = record(superseded, 99)
    historyRecord.lifecycle_state = 'superseded'
    historyRecord.source_state = 'inactive'
    readDevelopment.mockResolvedValueOnce(developmentRead({ records: [...records, historyRecord] }))
    const result = await buildChatQuestionContextPackage({} as never, request(
      'Was läuft jetzt in deinem Harness und mit deinem Wissen?', 'dev-history-1'))
    expect(result.dynamic.shown).not.toContain(superseded.id)
    expect(result.dynamic.markdown).not.toContain(superseded.id)
    expect(result.candidates).toBe(50)
    expect(result.dynamic.markdown).toContain('20 omitted')
  })
  it('selects the 30-entry block from the full 49-unit dev fixture and keeps all target cards', async () => {
    const all = fixture.dev_units.map((unit, index) => {
      const item = record(unit, index)
      if (unit.historical) { item.lifecycle_state = 'superseded'; item.source_state = 'inactive' }
      return item
    })
    readDevelopment.mockResolvedValueOnce(developmentRead({
      records: all, omitted_count: 0, resolved_count: 0, continuation: undefined,
    }))
    const result = await buildChatQuestionContextPackage({} as never, request(
      'Was läuft jetzt in deinem Harness und mit deinem Wissen?', 'dev-full-1'))
    expect(result.candidates).toBe(49)
    expect(result.judged).toBe(30)
    expect(result.dynamic.shown).toHaveLength(30)
    expect(new Set(result.dynamic.shown).size).toBe(30)
    for (const id of result.dynamic.shown) expect(chatIds.has(id)).toBe(false)
    for (const card of fixture.target_cards) expect(result.dynamic.markdown).toContain(card)
    expect(result.dynamic.markdown).toContain('30 shown of 49 development candidates')
    expect(result.dynamic.markdown).toContain('19 omitted (1 inactive/history, 18 above the display limit')
    expect(result.dynamic.markdown).not.toContain(fixture.dev_units.find(unit => unit.historical)!.id)
  })

})
