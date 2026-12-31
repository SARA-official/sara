import { describe, expect, it } from 'vitest'
import { chatReadScopeFromJudgment, chatReadScopeQuestions } from './ChatReadBundle'
import { foregroundContactTitles } from '../services/contacts/auto-create/ForegroundContactSource'
const choice = (choice: string, confidence = 0.99) => ({ type: 'choice' as const, choice, confidence })
function roles(question: string, values: Record<string, string>) {
  return Object.fromEntries(Object.entries(values).map(([word, role]) => [`read_target_${question.indexOf(word)}`, choice(role)]))
}

describe('explicit foreground contact intent from the existing Jev call', () => {
  it('keeps the requested contact and literal titles separate from research routing', () => {
    const text = 'Recherchiere DI Dr. Ludolf Schallmoser, MBA und lege ihn hier als Kontakt an.'
    const scope = chatReadScopeFromJudgment(text, roles(text, { DI: 'honorific_prefix', Dr: 'honorific_prefix',
      Ludolf: 'person_create', Schallmoser: 'person_create', MBA: 'post_nominal' }))!
    expect(scope.explicit_contact_create).toBe(true)
    expect(scope.contact_create_targets).toHaveLength(1)
    expect(scope.contact_create_targets![0]!.name).toBe('Ludolf Schallmoser')
    expect(foregroundContactTitles(scope.contact_create_targets![0]!)).toEqual({ titleBefore: 'DI Dr.', titleAfter: 'MBA' })
    expect((chatReadScopeQuestions(text).read_target_19 as any)?.type).not.toBe('free_text')
  })
  it('does not turn another researched person into a creation target in a compound request', () => {
    const text = 'Lege Ludolf Schallmoser als Kontakt an und recherchiere Fabian Tester.'
    const scope = chatReadScopeFromJudgment(text, roles(text, { Ludolf: 'person_create', Schallmoser: 'person_create',
      Fabian: 'person', Tester: 'person' }))!
    expect(scope.targets).toHaveLength(2)
    expect(scope.contact_create_targets?.map(target => target.name)).toEqual(['Ludolf Schallmoser'])
  })
  it('requires explicit high-confidence create intent, never a mere name or research request', () => {
    const text = 'Recherchiere Ludolf Schallmoser.'
    const read = chatReadScopeFromJudgment(text, roles(text, { Ludolf: 'person', Schallmoser: 'person' }))!
    expect(read.explicit_contact_create).toBeUndefined()
    const uncertain = chatReadScopeFromJudgment(text, { ...roles(text, { Ludolf: 'person', Schallmoser: 'person' }),
      [`read_target_${text.indexOf('Ludolf')}`]: choice('person_create', 0.6) })!
    expect(uncertain.explicit_contact_create).toBeUndefined()
  })
})
