import {
  WIKI_OMISSION_REASONS,
  WIKI_PAGE_LIMITATION_CODES,
  WIKI_PAGE_LIMITATION_DETAILS,
  WIKI_VIRTUAL_ABSENCE_REASONS,
} from '@sara/contracts'
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import deKnowledge from '../../../../messages/de/knowledge.json'
import enKnowledge from '../../../../messages/en/knowledge.json'
import {
  wikiLimitationLabel,
  wikiGenerationReasonLabel,
  wikiOmissionReasonLabel,
  wikiVirtualSourceLabel,
  type WikiCodeTranslator,
} from '../wiki-code-labels'

const LOCALES = ['en', 'de'] as const

/** The real next-intl translator over the real catalogue: a hand-written stub proves nothing. */
function translator(locale: (typeof LOCALES)[number]): WikiCodeTranslator {
  return createTranslator({
    locale,
    namespace: 'knowledge',
    messages: { knowledge: locale === 'de' ? deKnowledge : enKnowledge },
  }) as unknown as WikiCodeTranslator
}

/**
 * The guard that makes "add a code in core" and "give it a label" one change.
 *
 * The arrays are the contract the producers are typed against (`wikiOmission` takes
 * `WikiOmissionReason`), so a reason added to `ObjectWikiInputAssembler` has to land in
 * `WIKI_OMISSION_REASONS` — and then this fails until both catalogues carry a label for it. That
 * loop is the fix; a label map without it drifts back to raw tokens one
 * feature at a time.
 */
describe('wiki code labels: every enumerated code is human in both languages', () => {
  it.each(LOCALES)('labels every omission reason in %s', (locale) => {
    const t = translator(locale)
    for (const reason of WIKI_OMISSION_REASONS) {
      const label = wikiOmissionReasonLabel(t, reason)
      expect(label, `wiki.reason.${reason} missing in ${locale}`).not.toContain(reason)
      expect(label.length).toBeGreaterThan(0)
    }
    expect(WIKI_OMISSION_REASONS).toHaveLength(18)
  })

  it.each(LOCALES)('labels every page limitation code in %s', (locale) => {
    const t = translator(locale)
    for (const code of WIKI_PAGE_LIMITATION_CODES) {
      const label = wikiLimitationLabel(t, code)
      expect(label, `wiki.limitation.${code} missing in ${locale}`).not.toContain(code)
      expect(label.length).toBeGreaterThan(0)
    }
    expect(WIKI_PAGE_LIMITATION_CODES).toHaveLength(57)
  })

  it.each(LOCALES)('labels every virtual-absence reason in %s', (locale) => {
    const t = translator(locale)
    for (const reason of WIKI_VIRTUAL_ABSENCE_REASONS) {
      const label = wikiVirtualSourceLabel(t, {
        provider_key: 'virtual_unit.initiative.v1',
        object_type: 'initiative',
        status: 'read',
        unit_count: 1,
        absent: [{ field: 'code', reason }],
      })
      expect(label, `wiki.virtualSource.absent.${reason} missing in ${locale}`).not.toContain(
        reason
      )
      expect(label).not.toContain('virtual_unit')
    }
    expect(WIKI_VIRTUAL_ABSENCE_REASONS).toHaveLength(3)
  })

  it.each(LOCALES)('labels every compound detail in %s', (locale) => {
    const t = translator(locale)
    for (const detail of WIKI_PAGE_LIMITATION_DETAILS) {
      const label = wikiLimitationLabel(t, `HISTORICAL_READ_DISABLED:${detail}`)
      expect(label, `wiki.limitationDetail.${detail} missing in ${locale}`).not.toContain(detail)
      expect(label).toContain(locale === 'de' ? 'Historie' : 'history')
    }
    expect(WIKI_PAGE_LIMITATION_DETAILS).toHaveLength(5)
  })
})

describe('wiki code labels: the dark paths, where rule #1 actually bites', () => {
  it('names an unknown reason instead of swallowing it', () => {
    const label = wikiOmissionReasonLabel(translator('en'), 'quantum_budget_exceeded')
    expect(label).toContain('quantum_budget_exceeded')
    expect(label).toContain('no label for this code yet')
  })

  it('names an unknown limitation code, and an unknown compound whole', () => {
    const t = translator('de')
    expect(wikiLimitationLabel(t, 'SOMETHING_NEW')).toContain('SOMETHING_NEW')
    // The whole token, not the labelled half of it: half a code is not a reason.
    expect(wikiLimitationLabel(t, 'SOMETHING_NEW:decision_missing')).toContain(
      'SOMETHING_NEW:decision_missing'
    )
    expect(wikiLimitationLabel(t, 'SOMETHING_NEW')).toContain(
      'für diesen Code gibt es noch keine Beschriftung'
    )
  })

  it('keeps a known head readable when its detail is unknown', () => {
    const label = wikiLimitationLabel(translator('en'), 'HISTORICAL_READ_DISABLED:decision_frozen')
    expect(label).toContain('reading the history is switched off')
    expect(label).toContain('decision_frozen')
  })

  /**
   * `GENERATION_REJECTED` carries the validator's own text after the colon — the first schema
   * issues, colons and all. Splitting on the LAST colon, or labelling the tail, would either lose
   * the diagnosis or print "no label for this code yet" over a perfectly readable one.
   */
  it('keeps the free-text tail of a rejected generation verbatim', () => {
    const label = wikiLimitationLabel(
      translator('en'),
      'GENERATION_REJECTED:$.summary: Required, items.0.statement: Too long'
    )
    expect(label).toContain("the assistant's write-up was malformed")
    expect(label).toContain('$.summary: Required, items.0.statement: Too long')
  })

  it('leaves a finished sentence alone rather than wrapping it in a code label', () => {
    const sentence = 'Atomic Units are disabled because the governed decision store is unavailable.'
    expect(wikiLimitationLabel(translator('en'), sentence)).toBe(sentence)
  })
})

it.each(LOCALES)('labels every current generation reason in %s', (locale) => {
  const t = translator(locale)
  for (const code of Object.keys(enKnowledge.wiki.generationReason)) {
    expect(wikiGenerationReasonLabel(t, code)).not.toContain(code)
  }
  expect(wikiGenerationReasonLabel(t, 'ROLLOUT_DENIED:decision_missing')).not.toContain(
    'ROLLOUT_DENIED'
  )
})
