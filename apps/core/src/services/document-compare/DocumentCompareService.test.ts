import { describe, expect, it } from 'vitest'
import { DocumentCompareService, type DocumentTextReader } from './DocumentCompareService'
import type { DocumentVersionPin } from './textComparison'

const pins = [1, 2, 3, 4].map(n => ({ asset_id: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  asset_version_id: `20000000-0000-4000-8000-${String(n).padStart(12, '0')}` }))
const input = { tenantId: 'tenant', userId: 'actor', left: pins.slice(0, 2), right: pins.slice(2),
  signal: new AbortController().signal }

function fixture(texts: string[]) {
  const denied = new Set<string>(), hashes = texts.map((_, i) => `hash-${i}`), reads: string[] = []
  const read: DocumentTextReader = async pin => {
    reads.push(pin.asset_version_id)
    if (denied.has(pin.asset_version_id)) throw new Error('DENIED')
    const index = pins.findIndex(p => p.asset_version_id === pin.asset_version_id), text = texts[index]
    return { text, content_hash: hashes[index], extraction_version: 'fixture', coverage_status: 'complete',
      full_text_char_count: Array.from(text).length, range_start: 0, range_end: Array.from(text).length,
      has_more: false, next_cursor: null, page_ranges: [{ page_number: 1, char_start: 0, char_end: Array.from(text).length }],
      total_pages: 1, covered_pages: [1] }
  }
  return { read, denied, hashes, reads }
}

describe('DocumentCompareService ordered version parts', () => {
  it('compares complete versions once, retaining global and original page/asset provenance', async () => {
    const texts = ['§ 1 Frist\nDie Frist beträgt 30 Tage.\n§ 2 Haftung\nDie Haftung ist begrenzt.',
      '§ 4 Lieferung\nDie Lieferung erfolgt, am Montag.\n§ 9 Gerichtsstand\nGerichtsstand ist Wien.',
      '§ 1 Frist\nDie Frist beträgt 90 Tage.\n§ 3 Gerichtsstand\nGerichtsstand ist Wien.',
      '§ 4 Lieferung\nDie Lieferung erfolgt am Montag.']
    const f = fixture(texts), result = await new DocumentCompareService(f.read).compare(input)
    expect(result.complete_for_request).toBe(true)
    expect(result.pages_read).toEqual({ left: [1, 2], right: [1, 2] })
    expect(result.sources.right.asset_id).toBeUndefined()
    expect(result.sources.right.asset_pins).toEqual(pins.slice(2))
    expect(result.records.filter(pair => pair.type === 'removed').map(pair => pair.left!.label)).toEqual(['§ 2'])
    expect(result.records.find(pair => pair.left?.label === '§ 9')).toMatchObject({ type: 'moved', right: { label: '§ 3' } })
    const delivery = result.records.find(pair => pair.left?.label === '§ 4')!
    expect(delivery).toMatchObject({ editorial: true, right: { ...pins[3] }, pages: { left: [2], right: [2] } })
    for (const pair of result.records) for (const quote of [pair.left, pair.right]) {
      if (!quote) continue
      for (const location of quote.locations.filter(location => location.quote.trim())) {
        const index = pins.findIndex(pin => pin.asset_version_id === location.asset_version_id)
        expect(location.source_page_number).toBe(1)
        expect(Array.from(texts[index]).slice(location.source_char_start, location.source_char_end).join('')).toBe(location.quote)
      }
    }
    expect(f.reads).toEqual(pins.map(pin => pin.asset_version_id))
  })

  it('re-authorizes every part and binds continuation to actor, complete order and later-part content', async () => {
    const f = fixture(pins.map((_, index) => (index % 2 === 0 ? '§ 1 Text\n' : 'Fortsetzung\n') + 'Überprüfung 😀 '.repeat(70)))
    const service = new DocumentCompareService(f.read), first = await service.compare({ ...input, maxChars: 500 })
    expect(first.has_more).toBe(true)
    const resume = { ...input, maxChars: 500, cursor: first.continuation.token! }
    await expect(service.compare({ ...resume, userId: 'other' })).rejects.toThrow()
    await expect(service.compare({ ...resume, right: [...input.right].reverse() })).rejects.toThrow()
    f.hashes[3] = 'changed-later-part'
    await expect(service.compare(resume)).rejects.toThrow()
    f.hashes[3] = 'hash-3'; f.denied.add(pins[3].asset_version_id)
    await expect(service.compare(resume)).rejects.toThrow('DENIED')
    f.denied.clear()
    let result = first, complete = '', requests = 0
    do {
      for (const pair of result.records) if ('fragment' in pair) complete += (pair.fragment as { text: string }).text
      if (!result.has_more) break
      result = await service.compare({ ...resume, cursor: result.continuation.token! })
      expect(++requests).toBeLessThan(100)
    } while (true)
    // Both groups are one clause spanning two assets; every fragment retains the ordered pins.
    expect(JSON.parse(complete).right.asset_pins).toEqual(pins.slice(2))
  })

  it('preserves local source identity without inventing later global pages after an unknown page count', async () => {
    const f = fixture(['§ 1 A\nAlpha.', '§ 2 B\nBravo.', '§ 1 A\nAlpha.', '§ 2 B\nBravo.'])
    const read: DocumentTextReader = async (...args) => {
      const page = await f.read(...args)
      return args[0].asset_version_id === pins[2].asset_version_id ? { ...page, total_pages: null } : page
    }
    const result = await new DocumentCompareService(read).compare(input)
    expect(result.sources.right.total_pages).toBeNull()
    expect(result.comparison_pages_complete).toBe(false)
    expect(result.complete_for_request).toBe(false)
    expect(result.records.find(pair => pair.right?.label === '§ 2')?.right?.locations[0])
      .toMatchObject({ ...pins[3], page_number: null, source_page_number: 1 })
    expect(result.sources.right.parts![1].page_offset).toBeNull()
  })

  it('keeps legacy single-pin calls readable', async () => {
    const f = fixture(pins.map(() => '§ 1 Text\nUnverändert.'))
    const result = await new DocumentCompareService(f.read).compare({ ...input, left: pins[0], right: pins[2] })
    expect(result.complete_for_request).toBe(true)
    expect(result.sources.right.asset_version_id).toBe(pins[2].asset_version_id)
  })
})

describe('DocumentCompareService numeric delta data', () => {
  it.each([
    ['30 Tage', '90 Tage', [{ left_value: '30', right_value: '90', delta: '+60', unit: 'Tage' }]],
    ['90 Tage', '30 Tage', [{ left_value: '90', right_value: '30', delta: '-60', unit: 'Tage' }]],
    ['0.1 kg', '0.3 kg', [{ left_value: '0.1', right_value: '0.3', delta: '+0.2', unit: 'kg' }]],
    ['−5 Tage', '+2 Tage', [{ left_value: '−5', right_value: '+2', delta: '+7', unit: 'Tage' }]],
    ['30 Tage', '90 Monate', []],
    ['30 m', '90 M', []],
    ['5.000 Euro', '6.000 Euro', []],
    ['30 Tage und 60 Tage', '90 Tage und 120 Tage', []],
    ['Code T30 Tage', 'Code T90 Tage', []],
  ])('computes only unambiguous same-unit differences: %s → %s', async (before, after, expected) => {
    const f = fixture([`§ 9 Wert\nDer vereinbarte Wert beträgt ${before}.`, '',
      `§ 3 Wert\nDer vereinbarte Wert beträgt ${after}.`, ''])
    const result = await new DocumentCompareService(f.read).compare({ ...input, left: pins[0], right: pins[2] })
    expect(result.records.flatMap(record => (record.numeric_deltas ?? []) as unknown[])).toEqual(expected)
  })

  it('retains numeric data through exact pair-fragment continuation', async () => {
    const f = fixture(['§ 1 Frist\nDie Frist beträgt 30 Tage.\n' + 'Zusatztext '.repeat(80), '',
      '§ 1 Frist\nDie Frist beträgt 90 Tage.\n' + 'Zusatztext '.repeat(80), ''])
    const service = new DocumentCompareService(f.read)
    const request = { ...input, left: pins[0], right: pins[2], maxChars: 500 }
    let result = await service.compare(request), serialized = '', reads = 0
    do {
      for (const record of result.records) serialized += (record.fragment as { text: string }).text
      if (!result.has_more) break
      result = await service.compare({ ...request, cursor: result.continuation.token! })
      expect(++reads).toBeLessThan(100)
    } while (true)
    expect(JSON.parse(serialized).numeric_deltas).toEqual([{ left_value: '30', right_value: '90', delta: '+60', unit: 'Tage' }])
  })
})


describe('DocumentCompareService complete source coverage', () => {
  it('keeps complete text complete when DOCX page provenance is unknown', async () => {
    const texts = ['§ 1  Text\nVollständig 😀.', '', '§ 1 Text\nVollständig.', '']
    const f = fixture(texts)
    const read: DocumentTextReader = async (...args) => {
      const page = await f.read(...args)
      return args[0].asset_version_id === pins[0].asset_version_id
        ? { ...page, total_pages: null, covered_pages: null,
            page_ranges: page.page_ranges.map(range => ({ ...range, page_number: null })) }
        : page
    }
    const result = await new DocumentCompareService(read).readCompleteSources({
      ...input, left: pins[0], right: pins[2],
    })
    expect(result).toMatchObject({ status: 'complete', complete_for_request: true,
      source_coverage_complete: true, comparison_pages_complete: false, has_more: false })
    expect(result.records.map(row => row.text_exact)).toEqual([texts[0], texts[2]])
    expect(result.records[0].page_ranges[0].page_number).toBeNull()
    expect(result.limitations).toContain('Some exact text ranges have no stored page provenance; their page_number is null, never inferred.')
  })

  it('retains partial coverage when extraction omitted a declared page', async () => {
    const f = fixture(['§ 1 Text\nVorhanden.', '', '§ 1 Text\nVorhanden.', ''])
    const read: DocumentTextReader = async (...args) => {
      const page = await f.read(...args)
      return args[0].asset_version_id === pins[0].asset_version_id
        ? { ...page, coverage_status: 'partial', total_pages: 2 } : page
    }
    const result = await new DocumentCompareService(read).readCompleteSources({
      ...input, left: pins[0], right: pins[2],
    })
    expect(result).toMatchObject({ status: 'partial', complete_for_request: false,
      source_coverage_complete: false, sources: { left: { missing_pages: [2] } } })
    expect(result.limitations.some(value => value.includes('missing_pages=[2]'))).toBe(true)
  })
})
