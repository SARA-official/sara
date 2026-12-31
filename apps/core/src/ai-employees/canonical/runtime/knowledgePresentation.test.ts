import { expect, it, vi } from 'vitest'
import { buildReadAdapterResult, publishReadAdapterPartial } from '../../../services/read-adapters/ReadAdapter'
import { readFilledPage } from '../../../services/read-adapters/knowledgeFirstPage'
import { createCitationChoices } from '../session/knowledgeCitations'
import { knowledgeMarkdown, knowledgeView, originWords, searchNotes } from './knowledgePresentation'
import { programEvidence } from './programEvidence'

// The sentences of a real search on 25.12.2026.
const notes = ['Newest search material: 2026-12-25 09:01:08 Vienna. No newer stored entry is waiting. Returned originals were checked at read time.',
  'Some candidates could not be verified against current sources.', 'Some entries have no prepared search questions.', 'Some original passages have no semantic match data.',
  'Ranked candidates left for source verification: 0. This selection does not cover the whole collection.', 'Partial evidence. The total number of supported statements is unknown.']
const page = (records: object[], limitations = notes) => ({ status: 'partial', records, limitations, provenance: { source_refs: ['atomic_unit:1'] },
  read_adapter_meta: { knowledge_view: { area: 'knowledge', view: 'current', coverage: 'partial' }, coverage: { has_more: false }, limitations } })
const row = { ref: 'atomic_unit:1', title: 'Knowledge entry · 2026-12-24 22:20:59 Vienna', value: 'Acht Termine', observed_at: '2026-12-24T21:20:59Z', recorded_at: '2026-12-24T21:20:59Z' }

it('states the limits of a search once and in two lines', () => {
  const text = knowledgeMarkdown(page([row]))!
  expect(text.split('\n\n').slice(1, 3)).toEqual(['1 shown. Partial coverage. Absence is unverified.',
    'The best matches, not the whole collection, total unknown. Searchable are entries stored up to 2026-12-25 09:01:08 Vienna. ' +
    'Limits: candidates whose sources could not be verified are left out, some entries are only partly indexed and can be missing.'])
  expect(text.split('\n\n')[3]).toMatch(/^### /)
})

it('loses no limit: waiting entries, entries that follow, a failed matching and a sentence it does not know', () => {
  const [line, ...rest] = searchNotes(['Newest search material: 2026-12-23 15:33:44 Vienna. Newer stored entries not searchable yet: 3. Read them with read_mode changes from that time. Returned originals were checked at read time.',
    'Semantic matching was unavailable.', 'Ranked candidates left for source verification: 16. This selection does not cover the whole collection.', 'Relevance was unavailable. Entries follow the retrieval order.'])
  for (const part of ['16 more ranked entries follow.', 'Newer stored entries not searchable yet: 3. Read them with read_mode changes', 'meaning was not matched']) expect(line).toContain(part)
  expect(rest).toEqual(['Relevance was unavailable. Entries follow the retrieval order.'])
  // The notes of any other page stay as they are.
  expect(searchNotes(['An issue report is not proof of an open defect.', notes[5]!])).toEqual(['An issue report is not proof of an open defect.', notes[5]])
})

it('reports cumulative verified ranked positions and the actual remaining positions', () => {
  const [line] = searchNotes(['Ranked candidates left for source verification: 0. This selection does not cover the whole collection.',
    'Ranked candidates confirmed: 144 examined; 87 of 88; 0 positions remain.'])
  expect(line).toContain('144 candidates examined; 87 of 88 ranked candidates verified; 0 positions remain.')
  const [withdrawn] = searchNotes(['Ranked candidates left for source verification: 0. This selection does not cover the whole collection.',
    'Ranked candidates confirmed: 144 examined; 11 of 12; 0 positions remain.'])
  expect(withdrawn).toContain('144 candidates examined; 11 of 12 ranked candidates verified; 0 positions remain.')
  expect(line).not.toContain('136 more ranked entries follow.')
  const view = knowledgeView({ ...page([row], ['Ranked candidates left for source verification: 0.']),
    read_adapter_meta: { ...page([row]).read_adapter_meta, query_shape: 'knowledge.atomic_search',
      coverage: { examined_count: 144, returned_count: 8, has_more: false } } })!
  expect(view.source.limitations.join(' ')).not.toContain('136 not shown on this page')
})

it('writes a further match as one line with its own number, date and mark', () => {
  const further = { ...row, ref: 'atomic_unit:2', title: 'Knowledge entry · 2026-12-01 10:00:00 Vienna', value: 'Zweiter Eintrag …', line: 'beginning', origin_note: originWords({ test: true }) }
  const source = (ref: string, title: string) => ({ tool: 'workspace_read', purpose: 'result', title, entity_type: 'atomic_unit', entity_id: ref, evidence_ids: [ref] })
  const choices = createCitationChoices(), cite = choices.headings([source(row.ref, row.title), source(further.ref, further.title)] as never)
  const envelope = { ...page([row, further]), provenance: { source_refs: [row.ref, further.ref] } }
  const text = knowledgeMarkdown(envelope, cite)!
  expect(text).toContain('### [1] ' + row.title)
  expect(text).toContain('### Further matches, one line each\n')
  expect(text).toContain('\n- [2] 2026-12-01 10:00:00 Vienna · TEST MATERIAL, not the user’s: `Zweiter Eintrag …`')
  expect(choices.resolve({ domain: 'knowledge', read_mode: 'detail', record_ref: '[2]' })).toMatchObject({ record_ref: 'atomic_unit:2' })
  expect(programEvidence({ ...knowledgeView(envelope)!, total: null, nextCursor: null })).toContain('Only the beginning. Open the entry with')
})

it('marks an earlier SARA answer and test material in a search hit, directly and in a program', () => {
  const marked = { ...row, origin_note: originWords({ saraNote: true, test: true }) }
  const words = 'earlier SARA answer, not evidence · TEST MATERIAL, not the user’s'
  expect(knowledgeMarkdown(page([marked]))).toContain(row.title + '\n' + words + '\n> Acht Termine')
  const view = knowledgeView(page([marked]))!
  expect(programEvidence({ ...view, total: null, nextCursor: null })).toContain(words)
  expect(knowledgeMarkdown(page([row]))).not.toContain('TEST MATERIAL')
  expect(originWords({ guest: 'Eva' })).toBe('said by the guest Eva, not by the user')
})

it.each([false, true])('separates page duration from a search deadline (deadline %s)', async deadline => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  try {
    const records = Array.from({ length: 40 }, (_, i) => ({ ...row, ref: 'atomic_unit:' + i }))
    const result = buildReadAdapterResult({
      records, sourceRefs: records.map(item => item.ref), examinedCount: 144,
      hasMore: false, predicateExhausted: false, negativeClaimsAllowed: false, limitations: notes,
      authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit', tenant_scoped: true, read_path: 'canonical_domain_service' },
      queryShape: 'knowledge.atomic_search', answerContract: 'research',
    })
    const pending = readFilledPage({
      timeoutMs: 15_000, emptyResult: { ...result, records: [] }, readAt: async () => result,
      read: async signal => {
        await new Promise(resolve => setTimeout(resolve, 15_200))
        if (!deadline) return result
        publishReadAdapterPartial(signal, result)
        return new Promise(() => {})
      },
    })
    await vi.advanceTimersByTimeAsync(30_000)
    const { records: delivered, meta } = await pending
    const text = knowledgeMarkdown({ records: delivered, limitations: meta.limitations,
      read_adapter_meta: { ...meta, knowledge_view: { area: 'knowledge', coverage: 'partial' } } })!
    expect(text).toContain('40 shown. Partial coverage. Absence is unverified.')
    expect(text).toContain('candidates whose sources could not be verified are left out')
    expect(meta.coverage.examined_count).toBe(144)
    if (deadline) {
      expect(text).not.toContain('No next page.')
      expect(meta.read_outcome?.status).toBe('deadline')
      expect(text).toContain('Search stopped after 30 s (deadline).')
      expect(text).toContain('At least 144 records examined')
      expect(text).not.toContain('No timeout reported.')
    } else {
      expect(meta.read_outcome).toBeUndefined()
      expect(text).not.toContain('104 not shown on this page')
      expect(text.split('\n\n')[1]).toContain('Page returned in 15 s. No timeout reported.')
      expect(text.match(/15 s\./g)).toHaveLength(1)
      expect(text).not.toContain('Search stopped')
    }
  } finally { vi.useRealTimers() }
})
