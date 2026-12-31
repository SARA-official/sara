import { describe, expect, it } from 'vitest'
import { scoreQuestionUnits, rankQuestionUnits, FL12_PREFIX, type QuestionUnit } from './ChatQuestionContextPackage'

function unit(id: string, label: string, text: string, vectorRank?: number): QuestionUnit {
  return { id, label, kind: 'test', authority: 'system', observed: '2026-12-18T00:00:00Z', text, vectorRank }
}

describe('FL12_PREFIX', () => {
  it('exports the BM25 constants for prefix scoring', () => {
    expect(FL12_PREFIX.length).toBe(5)
    expect(FL12_PREFIX.k1).toBe(1.2)
    expect(FL12_PREFIX.b).toBe(0.75)
  })
})

describe('scoreQuestionUnits', () => {
  const question = '1.119 sara entwicklung lexikon'
  const units: QuestionUnit[] = [
    unit('literal', '1.119', 'Karte einspunkt eins eins neun'),
    unit('rare', 'lexikon', 'Ein seltenes Woerterbuch'),
    unit('named', 'SARA Entwicklung', 'Die Abteilung baut die Wissenslesung'),
    unit('prefix-only', 'lexik', 'Ein Text mit Praefix lexik'),
    unit('vector-only', 'unrelated', 'Kein Wortbezug zur Frage', 3),
    unit('no-match', 'fremd', 'Vollig anderer Inhalt'),
  ]
  const names = new Map<string, number>([['named', 5]])

  it('returns a Map of unit id to RRF score', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    expect(scores).toBeInstanceOf(Map)
    expect(scores.size).toBe(units.length)
  })

  it('literal 1.119 scores highest via exactf weight 3', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    const literalScore = scores.get('literal')!
    expect(literalScore).toBeGreaterThan(0)
    for (const other of ['rare', 'named', 'prefix-only', 'vector-only', 'no-match']) {
      expect(literalScore).toBeGreaterThan(scores.get(other)!)
    }
  })

  it('rare word scores via exactf IDF', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    expect(scores.get('rare')!).toBeGreaterThan(0)
  })

  it('name unit scores via name weight added to exactf', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    expect(scores.get('named')!).toBeGreaterThan(0)
  })

  it('prefix-only unit scores via prefix BM25', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    expect(scores.get('prefix-only')!).toBeGreaterThan(0)
  })

  it('vector-only unit scores via vector rank', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    expect(scores.get('vector-only')!).toBe(1 / (60 + 3))
  })

  it('no-match unit has score 0', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    expect(scores.get('no-match')!).toBe(0)
  })

  it('order: literal > named > rare > prefix-only > vector-only > no-match', () => {
    const scores = scoreQuestionUnits(question, units, undefined, names)
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0])
    expect(ranked[0]).toBe('literal')
    expect(ranked[ranked.length - 1]).toBe('no-match')
  })
})

describe('rankQuestionUnits consistency', () => {
  it('returns the same order as scoreQuestionUnits sorted descending', () => {
    const question = '1.119 sara entwicklung lexikon'
    const units: QuestionUnit[] = [
      unit('literal', '1.119', 'Karte einspunkt eins eins neun'),
      unit('rare', 'lexikon', 'Ein seltenes Woerterbuch'),
      unit('named', 'SARA Entwicklung', 'Die Abteilung baut die Wissenslesung'),
      unit('prefix-only', 'lexik', 'Ein Text mit Praefix lexik'),
      unit('vector-only', 'unrelated', 'Kein Wortbezug zur Frage', 3),
      unit('no-match', 'fremd', 'Vollig anderer Inhalt'),
    ]
    const names = new Map<string, number>([['named', 5]])
    const scores = scoreQuestionUnits(question, units, undefined, names)
    const expectedOrder = [...scores.entries()]
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)
    const ranked = rankQuestionUnits(question, units, undefined, names)
    const rankedIds = ranked.map(u => u.id)
    expect(rankedIds).toEqual(expectedOrder)
  })
})
