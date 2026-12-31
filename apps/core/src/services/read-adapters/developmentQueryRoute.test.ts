import { describe, expect, it } from 'vitest'
import { classifyDevelopmentQuestion, namesDevelopmentScope } from './developmentQueryRoute'

describe('classifyDevelopmentQuestion', () => {
  it.each([
    ['21.39 S15 owner pass', 'identifier', 'ID'],
    ['warum ist die suche so langsam?', 'sentence', 'NL'],
    ['ORIGIN_FENCE_STALE', 'identifier', 'ID'],
    ['Spam Filter Regel', 'identifier', 'KW'],
    ['why does the knowledge search take so long', 'sentence', 'NL'],
    ['Was macht die bekannte Datei (src/Überblick.ts)?', 'identifier', 'NL'],
    ['Wie wurde das bekannte Problem #123 gelöst?', 'identifier', 'NL'],
  ])('classifies %s as %s, style %s', (question, route, style) => {
    expect(classifyDevelopmentQuestion(question)).toMatchObject({ route, style })
  })

  it('allows independent topic terms without expanding IDs or opening unrelated chat questions', () => {
    expect(classifyDevelopmentQuestion('Harness Wissen Performance Lesbarkeit').openTopic).toBe(true)
    for (const id of ['1.114', 'S8', 'lane:kern-o', 'src/file.ts', 'evt_0123456789abcdef0123456789abcdef']) {
      expect(classifyDevelopmentQuestion(id + ' Harness Wissen Performance').openTopic).toBe(false)
    }
    expect(namesDevelopmentScope('What changed in your development?')).toBe(true)
    expect(namesDevelopmentScope('What changed in pricing?')).toBe(false)
  })

  it('retains identifiers and free words while trimming surrounding punctuation', () => {
    expect(classifyDevelopmentQuestion('„F3: (src/Überblick.ts), #123; owner-pass.“').tokens)
      .toEqual(['F3', 'src/Überblick.ts', '#123', 'owner-pass'])
  })
})
