import { describe, expect, it } from 'vitest'
import { originalQuote } from './OriginalQuote'

describe('the source text behind a copied quote', () => {
  it.each([
    ['Er kommt um **10:30** Uhr.', 'er kommt um**10:30** Uhr', 'Er kommt um **10:30** Uhr'],
    ['Der Plan (Teil A),\n\nheute  neu.', 'Plan(Teil A) , heute neu.', 'Plan (Teil A),\n\nheute  neu.'],
    ['Nr. 5 (alt)', 'nr.5 (ALT)', 'Nr. 5 (alt)'],
    ['A B. A B.', 'A B.', 'A B.'],
  ])('returns the spelling of %j for %j', (content, quote, original) => {
    expect(originalQuote(content, quote)).toBe(original)
    expect(content).toContain(original)
  })

  it.each([
    ['Es sind 1000 Stück.', '1 000 Stück'], ['Es sind 1 000 Stück.', '1000 Stück'],
    ['Werte 10 20.', '1020'], ['Wert 1020.', '10 20'], ['Es kostet 10,20 Euro.', '10, 20 Euro'], ['Es waren 10, 20 Euro.', '10,20 Euro'],
    ['Werte **10** 20.', '**10**20'], ['Saldo -5 Euro.', 'saldo - 5 Euro'], ['Siehe Nr. 52.', 'nr.5'], ['Siehe Nr. 5,3.', 'nr.5'],
    ['Er kommt nicht mehr.', 'Er kommt nichtmehr.'], ['Er kommt nichtmehr.', 'Er kommt nicht mehr.'], ['Das ist ungewollt.', 'Das ist un gewollt.'],
    ['Er kommt nicht.', 'Er kommt.'], ['Ja, gern.', 'Ja gern.'], ['Ja gern.', 'Nein gern.'],
  ])('never takes %j as evidence for %j', (content, quote) => expect(originalQuote(content, quote)).toBeUndefined())

  it('has no limit on the length of a quote', () => {
    const content = `Vorab. ${'Der Preis beträgt 10,20 Euro (netto), nicht 12 Euro.\n\n'.repeat(480)}Ende.`
    const quote = content.slice(0, 12_000), respaced = content.replaceAll('\n\n', ' ').replaceAll('(netto)', '( netto )')
    expect(respaced.length).toBeGreaterThan(24_000)
    expect(originalQuote(content, quote)).toBe(quote)
    expect(originalQuote(content, respaced)).toBe(content)
    expect(originalQuote(content, content.replaceAll('10,20', '10, 20'))).toBeUndefined()
    expect(originalQuote(content, `${respaced} Schluss`)).toBeUndefined()
  })

  it('refuses a quote that fits more than one place', () => {
    expect(originalQuote('Review pending. REVIEW  pending.', 'review pending.')).toBeUndefined()
    expect(originalQuote('Text', '  ')).toBeUndefined()
  })
})
