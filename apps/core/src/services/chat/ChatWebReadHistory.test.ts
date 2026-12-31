import { describe, expect, it } from 'vitest'
import { chatWebReadHistory } from './ChatWebReadHistory'

const row = (overrides: Record<string, unknown> = {}) => ({ capability_id: 'sara.web.research',
  requested_by: 'owner', status: 'partial', result_json: { result: {
    intent: { mode: 'page_read', section: '15.5.5' }, coverage: { status: 'partial' },
    records: [{ title: 'RFC 9110', url: 'https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.5',
      text: 'TOC: 15.5.5. The requested heading is not proof of its body being read.',
      warnings: ['text_truncated', 'text_range:1-12000-of-447588'] }],
  } }, ...overrides })

describe('web read details from saved observations', () => {
  it('reports the actual prefix range and never promotes a requested section or TOC mention to a read', () => {
    const result = chatWebReadHistory([row()], 'owner')
    expect(result).toEqual({ reads: [{ history: 'recorded', mode: 'page_read', status: 'partial',
      title: 'RFC 9110', url: 'https://www.rfc-editor.org/rfc/rfc9110.html', returned_count: null,
      ranges: [{ start: 1, end: 12000, total: 447588 }] }] })
    expect(JSON.stringify(result)).not.toMatch(/15\.5|TOC|requested heading|text_truncated/)
  })
  it('does not add repeated prefix lengths or invent continuation progress', () => {
    expect(chatWebReadHistory([row(), row()], 'owner')?.reads.map(read => read.ranges))
      .toEqual([[{ start: 1, end: 12000, total: 447588 }], [{ start: 1, end: 12000, total: 447588 }]])
  })
  it('distinguishes search snippets from actual page reads', () => {
    const result = chatWebReadHistory([row({ result_json: { result: { intent: { mode: 'search' },
      coverage: { returned_count: 99 }, records: [{ url: 'https://example.org' }, {}] } } })], 'owner')
    expect(result?.reads).toEqual([{ history: 'recorded', mode: 'search', status: 'partial',
      url: null, title: null, returned_count: 2, ranges: [] }])
  })
  it('withholds another actor’s source metadata and treats missing/failed ranges as unknown', () => {
    expect(chatWebReadHistory([row()], 'other')?.reads).toEqual([{ history: 'access_withheld', mode: 'unknown',
      status: 'partial', url: null, title: null, returned_count: null, ranges: [] }])
    expect(chatWebReadHistory([row({ status: 'failed', result_json: null })], 'owner')?.reads[0])
      .toMatchObject({ mode: 'unknown', ranges: [], title: null, url: null })
    const noRange = row(); (noRange.result_json.result.records[0] as any).warnings = []
    expect(chatWebReadHistory([noRange], 'owner')?.reads[0].ranges).toEqual([])
  })
  it('does not fabricate a web receipt for non-web or legacy runs', () => {
    expect(chatWebReadHistory([], 'owner')).toBeUndefined()
    expect(chatWebReadHistory([row({ capability_id: 'workspace.read' })], 'owner')).toBeUndefined()
  })
})
