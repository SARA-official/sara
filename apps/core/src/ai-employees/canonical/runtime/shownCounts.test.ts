import { expect, it } from 'vitest'
import { generalMarkdown, shapedMarkdown } from './readPageMarkdown'
import { contactMarkdown } from './returnedRecords'
import { outOf } from './recordMarkdown'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
/** No line may say that more is shown than there is. */
function honest(text: string | undefined) {
  expect(text).toBeTruthy()
  for (const [line, shown, total] of text!.matchAll(/(\d+) of (?:at least )?(\d+)[^\n]*/g)) expect(Number(shown), line).toBeLessThanOrEqual(Number(total))
  for (const [line, shown, examined] of text!.matchAll(/(\d+) shown · (\d+) examined[^\n]*/g)) expect(Number(shown), line).toBeLessThanOrEqual(Number(examined))
  return text!
}
const show = (page: Record<string, unknown>, request = {}) => honest(shapedMarkdown(page) ?? generalMarkdown(page, page, request))
/** A page joined from several counts what the last one had left. That was "26 of 1" and "47 of 22" in the runs of 25 December. */
const joined = (query_shape: string, records: object[], examined: number, meta = {}) => ({ records,
  coverage: { returned_count: records.length, examined_count: examined, has_more: false, negative_claims_allowed: true },
  read_adapter_meta: { query_shape, limitations: [], coverage: { returned_count: records.length, examined_count: examined }, ...meta },
  page_metadata: [{ record_count: records.length - examined }, { record_count: examined }] })

it.each([[26, 1], [47, 22]])('never says that %i of %i entries are shown', (shown, examined) => {
  const rows = (kind: string, more: (n: number) => object) => Array.from({ length: shown }, (_, n) => ({ ref: kind + ':' + id(n), title: 'Entry ' + n, ...more(n) }))
  const events = rows('calendar_event', n => ({ starts_at: `2026-12-28T${String(n % 20).padStart(2, '0')}:00:00Z`, ends_at: `2026-12-28T${String(n % 20).padStart(2, '0')}:30:00Z` }))
  expect(show(joined('calendar.range_search', events, examined))).toContain(shown + ' entries on this page')
  const tasks = rows('task', () => ({ status: 'todo', priority: 'high' }))
  expect(show(joined('task.due_scan', tasks, examined))).toContain(shown + ' matching entries on this page')
  // An exact number of the whole list is a different number than what the last page had left.
  expect(show(joined('task.open_enumeration', tasks, examined, { coverage: { total_count: 57 } }))).toContain(shown + ' of 57 matching entries on this page')
  for (const [shape, kind] of [['note.recency', 'note'], ['company.list', 'company'], ['document.enumeration', 'asset'], ['email.sender_recency', 'email_message']] as const)
    show(joined(shape, rows(kind, () => ({ subject: 'x', name: 'y' })), examined), { domain: kind })
})

it('calls it left, not a total, when a list goes on from an earlier page', () => {
  const tasks = Array.from({ length: 10 }, (_, n) => ({ ref: 'task:' + id(n), title: 'Task ' + n, status: 'todo', priority: 'high' }))
  const page = (limitations: string[], more = true) => ({ records: tasks, coverage: { returned_count: 10, examined_count: 22, has_more: more, negative_claims_allowed: false },
    read_adapter_meta: { query_shape: 'task.due_scan', limitations, coverage: { examined_count: 22 } } })
  expect(show(page([]))).toContain('10 of 22 matching entries on this page · more available')
  const later = show(page(['This is a continued page: the reported match and omitted counts describe what remains beyond the presented cursor, not the whole scan.']))
  expect(later).toContain('10 matching entries on this page · 12 more left · more available')
  expect(later).not.toContain('of 22')
  const notes = Array.from({ length: 10 }, (_, n) => ({ ref: 'note:' + id(n), title: 'Note ' + n, updated_at: '2026-12-25T08:00:00Z' }))
  expect(show({ ...page([]), records: notes, read_adapter_meta: { query_shape: 'note.recency', limitations: [], coverage: { examined_count: 22 } } }, { domain: 'note', page: 'next' })).toContain('at least 12 more after them')
})

it('counts messages of one conversation, not conversations examined', () => {
  const messages = Array.from({ length: 19 }, (_, n) => ({ ref: 'chat_message:' + id(n), role: 'user', content: 'Text ' + n, created_at: '2026-12-25T08:00:00Z', truncated: false }))
  const ref = 'chat_thread:' + id(90)
  const page = { records: [{ ref, title: 'Topic', message_count: 7, created_at: '2026-12-25T07:00:00Z', updated_at: '2026-12-25T08:00:00Z', messages }],
    coverage: { returned_count: 19, examined_count: 1, omitted_count: 0, has_more: false }, provenance: { source_refs: [ref] },
    read_adapter_meta: { query_shape: 'chat.transcript', source_refs: [ref], limitations: [] } }
  const text = shapedMarkdown(page)
  if (text) honest(text)
})

it('says the total only when it counts the same', () => {
  expect([outOf(3, 9), outOf(9, 9), outOf(26, 1), outOf(3, undefined), outOf(3, 'x')]).toEqual(['3 of 9', '9 of 9', '26', '3', '3'])
  const ref = 'person:' + id(1), page = { items: [{ ref, display_name: 'Ada', emails: [], primary_email: null }, { ref, display_name: 'Ada', emails: [], primary_email: null }],
    read_adapter_meta: { query_shape: 'contact.list', source_refs: [ref] }, coverage: { returned_count: 2, examined_count: 1, omitted_count: 0 },
    provenance: { source_refs: [ref] }, source: { refs: [ref] }, freshness: { fetched_at: '2026-12-25T08:00:00Z' }, complete: true, total: null }
  expect(honest(contactMarkdown(page))).not.toContain('examined')
})
