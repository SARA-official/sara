import { describe, expect, it } from 'vitest'

import { deriveThreadTitle, THREAD_TITLE_MAX_LENGTH } from '../thread-title'

describe('the name a conversation takes from its first message', () => {
  it('keeps a short draft exactly as it was typed', () => {
    expect(deriveThreadTitle('Welche Fristen nennt der Rahmenvertrag?')).toBe(
      'Welche Fristen nennt der Rahmenvertrag?'
    )
  })

  it('rewrites nothing — no stripped openers, no invented punctuation, no recapitalising', () => {
    /* The legacy derivation removed English filler and appended a question mark. Run over German
       that produces a sentence the reader never wrote. */
    expect(deriveThreadTitle('can you check the lease dates')).toBe('can you check the lease dates')
    expect(deriveThreadTitle('what moved the delivery window')).toBe(
      'what moved the delivery window'
    )
    expect(deriveThreadTitle('hi, summarise the Kranova thread')).toBe(
      'hi, summarise the Kranova thread'
    )
  })

  it('shortens a long draft on a word boundary and stays within the row', () => {
    const title = deriveThreadTitle(
      'Dokumentiere das Maschinengeschäft — sechs Jahre, zwei Leasinggeber, ein Betreiber.'
    )

    expect(title).toBe('Dokumentiere das Maschinengeschäft — sechs…')
    expect((title ?? '').length).toBeLessThanOrEqual(THREAD_TITLE_MAX_LENGTH)
  })

  it('cuts a single unbroken token where it runs out', () => {
    const title = deriveThreadTitle('A'.repeat(120))
    expect(title).toBe(`${'A'.repeat(47)}…`)
  })

  it('collapses the draft onto one line', () => {
    expect(deriveThreadTitle('Zwei\n\nZeilen   Abstand')).toBe('Zwei Zeilen Abstand')
  })

  it('names nothing rather than inventing an English placeholder', () => {
    expect(deriveThreadTitle('   ')).toBeNull()
    expect(deriveThreadTitle('')).toBeNull()
  })
})
