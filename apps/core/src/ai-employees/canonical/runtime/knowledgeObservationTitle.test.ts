import { expect, it } from 'vitest'
import { bindKnowledgeCitations } from '../session/knowledgeCitations'
import { knowledgeMarkdown, knowledgeView, titleFor } from './knowledgePresentation'

it('keeps observations recorded in a single second distinguishable across different pages', () => {
  const values = ['2026-12-23 21:58:21.385+00', '2026-12-23 21:58:21.47+00', '2026-12-23 21:58:21.298+00']
  const rows = values.map((date, index) => {
    const title = titleFor('development', 'observation', date)
    expect(title).toBe(titleFor('development', 'observation', new Date(date).toISOString()))
    const single = { read_adapter_meta: { knowledge_view: { area: 'development' } },
      records: [{ title, value: 'Observation', observed_at: date, recorded_at: date }] }
    expect(knowledgeMarkdown(single)).toContain('### ' + title)
    expect(knowledgeView(single)?.source.titles).toEqual([title])
    const ref = 'atomic_unit:' + index
    return { title, tool: 'workspace_read', purpose: 'result', kind: 'atomic_unit', entity_type: 'atomic_unit',
      entity_id: ref, evidence_ids: [ref] } as const
  })
  const sources = rows.map(row => ({ ...row, evidence_ids: [...row.evidence_ids] }))
  expect(new Set(rows.map(row => row.title)).size).toBe(3)
  expect(bindKnowledgeCitations(rows.map(row => row.title), sources)).toEqual(rows.map(row => ({ ref: row.entity_id })))
  const ambiguous = sources.map(row => ({ ...row, title: 'Same' }))
  expect(bindKnowledgeCitations(['Same'], ambiguous)).toEqual([{ ref: 'Same' }])
})
