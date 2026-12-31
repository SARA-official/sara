import { describe, expect, it } from 'vitest'
import { assetTextPageFactIndex } from './assetTextSegments'

function segment(text: string, page: number | null, start = 0) {
  return { text_exact: text, page_number: page, char_start: start, char_end: start + text.length }
}
function index(text: string, segments = [segment(text, 1)]) {
  return assetTextPageFactIndex({ text, rangeStart: 0, rangeEnd: text.length, hasMore: false, segments })
}

describe('authoritative returned-range page fact index', () => {
  it('keeps literal money/date/position provenance and excludes quantities and page labels', () => {
    const first = 'Offer 29.08.2026.\n1. Work 4,00 Std at 120,00 EUR, total 480,00 EUR.\nPos. 17\n2999 Town\nPage 99 of 100\n'
    const second = '2. Work EUR 69.600.\nTotal 69.600 EUR.\nAdjustment -1.200,00 EUR\nDate 01/11/2026 and 2026-11-01.\n| Position | Description |\n| 18 | Work |\n5 %\n'
    const text = first + second
    const result = index(text, [segment(first, 1), segment(second, 2, first.length)])
    expect(result.pages).toEqual([
      { page_number: 1, amounts: ['120,00 EUR', '480,00 EUR'], dates: ['29.08.2026'], positions: ['1', '17'] },
      { page_number: 2, amounts: ['EUR 69.600', '69.600 EUR', '-1.200,00 EUR'], dates: ['01/11/2026', '2026-11-01'], positions: ['2', '18'] },
    ])
    expect(result.truncated).toBe(false)
    expect(result.shown).toBe(result.of)
  })

  it('reads written dates as dates and not as positions', () => {
    const { pages: [page] } = index('Termin\n18. April 2027\n3. Jan. 2027\nam 11. Juni 2027, spätestens 5. März\n4. Jan Müller\nSection 5 may apply\n2. Preis\n')
    expect(page).toMatchObject({ dates: ['18. April 2027', '3. Jan. 2027', '11. Juni 2027', '5. März'], positions: ['4', '2'] })
  })

  it('never manufactures a clipped amount or a page for an ambiguous/missing map', () => {
    const text = '69.600 EUR'
    const clipped = assetTextPageFactIndex({ text: text.slice(3), rangeStart: 3, rangeEnd: text.length,
      hasMore: false, segments: [segment(text, 9)] })
    expect(clipped.shown).toBe(0)
    for (const segments of [[], [segment(text, 1), segment(text, 2)],
      [segment(text.slice(0, 4), 1), segment(text.slice(4), 2, 4)]]) {
      expect(index(text, segments).pages).toEqual([
        { page_number: null, amounts: ['69.600 EUR'], dates: [], positions: [] },
      ])
    }
    const unaligned = '😀69.600 EUR'
    expect(assetTextPageFactIndex({ text: unaligned, rangeStart: 0, rangeEnd: Array.from(unaligned).length,
      hasMore: false, segments: [segment(unaligned, 1)] }).pages[0]?.page_number).toBeNull()
  })

  it('preserves page authority with PostgreSQL bigint string boundaries', () => {
    const first = 'Offer 29.08.2026.\n1. Work 120,00 EUR.\n'
    const second = '2. Total 69.600 EUR.\n'
    const text = first + second
    const numeric = [segment(first, 1), segment(second, 2, first.length)]
    const stored = numeric.map(s => ({ ...s, char_start: String(s.char_start), char_end: String(s.char_end) }))
    const before = JSON.stringify(stored)
    const result = assetTextPageFactIndex({ text, rangeStart: 0, rangeEnd: text.length, hasMore: false, segments: stored })
    expect(result).toEqual(index(text, numeric))
    expect(result.pages.map(page => page.page_number)).toEqual([1, 2])
    expect(JSON.stringify(stored)).toBe(before)
    const amount = '69.600 EUR'
    expect(assetTextPageFactIndex({ text: amount.slice(3), rangeStart: 3, rangeEnd: amount.length,
      hasMore: false, segments: [{ ...segment(amount, 9), char_start: '0', char_end: String(amount.length) }] }).shown).toBe(0)
  })

  it('discloses both fact-count and byte caps without mutating original text or segments', () => {
    const text = Array.from({ length: 110 }, (_, i) => `${i + 1},00 EUR`).join('\n')
    const segments = [segment(text, 1)], before = JSON.stringify(segments)
    const result = index(text, segments)
    expect(result.shown).toBe(96)
    expect(result.of).toBe(110)
    expect(result.notice).toContain('shown 96 of 110')
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(8192)
    expect(JSON.stringify(segments)).toBe(before)
    const oversized = index('9'.repeat(9000) + ' EUR')
    expect(oversized.shown).toBe(0)
    expect(oversized.of).toBe(1)
    expect(oversized.truncated).toBe(true)
    expect(oversized.notice).toContain('shown 0 of 1')
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeLessThanOrEqual(8192)
  })
})
