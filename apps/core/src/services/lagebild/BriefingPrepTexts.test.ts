import { describe, expect, it } from 'vitest'
import { briefingPrepText } from './BriefingPrepTexts'

describe('calendar preparation display text', () => {
  it('uses the English default for an unsupported display locale', () => {
    expect(briefingPrepText('title', 'nl-NL', {minutes:15, title:'Planning'}))
      .toBe('In 15 min.: Planning')
  })

  it('keeps source content literal even when it contains template-looking text', () => {
    const subject = 'Invoice {minutes}: original source content'
    for (const locale of ['en', 'de-AT']) {
      expect(briefingPrepText('latestMail', locale, {subject, date:'31.10.', sender:'Example Person'}))
        .toContain(subject)
    }
  })

  it('rejects a missing display parameter instead of silently dropping it', () => {
    expect(() => briefingPrepText('title', 'en', {minutes:15})).toThrow('Missing calendar preparation text parameter: title')
  })
})
