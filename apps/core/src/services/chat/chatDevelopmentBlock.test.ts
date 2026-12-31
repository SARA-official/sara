import { describe, expect, it } from 'vitest'
import { compactChatMemory } from '../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext'
import { developmentManifestCoverage, developmentQuestionNeedsDoor, namesDevelopmentQuestion } from './chatDevelopmentBlock'

describe('automatic development question gate', () => {
  it('opens for a development question without a named object and stays closed for a normal one', () => {
    expect(namesDevelopmentQuestion('Was läuft jetzt in deinem Harness und mit deinem Wissen?')).toBe(true)
    expect(namesDevelopmentQuestion('Wie kommen wir mit Wissen und Harness voran?')).toBe(true)
    expect(namesDevelopmentQuestion('Wie wird das Wetter morgen?')).toBe(false)
    expect(developmentQuestionNeedsDoor({ question: 'Was läuft jetzt in deinem Harness und mit deinem Wissen?',
      doorObjects: [], developmentReceiver: false })).toBe(true)
    expect(developmentQuestionNeedsDoor({ question: 'Wie wird das Wetter morgen?',
      doorObjects: [], developmentReceiver: false })).toBe(false)
    expect(developmentQuestionNeedsDoor({ question: 'Wie wird das Wetter morgen?',
      doorObjects: [{ type: 'card', key: '21.42' }], developmentReceiver: false })).toBe(true)
    expect(developmentQuestionNeedsDoor({ question: 'Wie wird das Wetter morgen?',
      doorObjects: [], developmentReceiver: true })).toBe(true)
  })
})

describe('development manifest counts owned by the question package', () => {
  it('derives shown/examined with inactive history separately and no 0 of 0 fallback', () => {
    expect(developmentManifestCoverage({ shown: 30, omitted: 19, examined: 49 }, 1))
      .toEqual({ shown: 30, of: 48, inactive_matching: 1 })
    expect(developmentManifestCoverage({ shown: 30, omitted: 19, examined: 49 }, 0))
      .toEqual({ shown: 30, of: 49 })
    expect(developmentManifestCoverage(undefined, 1)).toBeUndefined()
  })

  it('keeps the manifest counts while the question package carries the entries', () => {
    const source = { tenant_id: 'tenant', actor_user_id: 'owner', thread_id: 'thread',
      turn_id: 'turn', source_message_id: 'message' }
    const block = compactChatMemory({
      source,
      rule_representations: {
        status: 'available', rules: [], facts: [], facts_complete: true,
        terminology_complete: true, terminology_omitted_count: 0,
        dev_knowledge: [{ label: 'dev.finding', subject_type: 'dev_card', subject_key: '21.83', heads: 30 }],
        dev_knowledge_units: [],
        dev_knowledge_delivery: { shown: 30, omitted: 19, examined: 49 },
        dev_knowledge_inactive: 1,
        dev_knowledge_question_package: true,
        dev_knowledge_before_action: { role: 'sara', objects: [], inactiveRead: false, fullTextRefs: [],
          actionRemainder: { count: 18, afterRef: 'atomic_unit:last' } },
      },
    })
    expect(block.coverage.dev_knowledge).toEqual({ shown: 30, of: 48, inactive_matching: 1 })
    expect(block.items.filter((item: any) => item.part === 'dev_knowledge')).toEqual([])
    expect(block.remaining).not.toEqual(expect.arrayContaining([expect.stringContaining('matching development entries')]))
  })
})
