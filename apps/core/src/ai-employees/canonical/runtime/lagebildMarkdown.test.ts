import { expect, it } from 'vitest'
import { createCitationChoices } from '../session/knowledgeCitations'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { chatToolModelView } from './chatToolModelView'

const id = (n: number) => '70000000-0000-4000-8000-' + String(n).padStart(12, '0')
const event = 'calendar_event:' + id(1), next = 'calendar_event:' + id(2), task = 'task:' + id(3), mail = 'email_message:' + id(4)
const table = (columns: string[], ...rows: unknown[][]) => ({ items: { columns, rows }, collapsed_test_count: 0, limitations: ['Shared limit.'] })
const snapshot = {
  format: 'sara.lagebild.model-view.v1', local_time_zone: 'Europe/Vienna', from_day: '2026-12-25', through_day: '2027-01-01', limitations: [],
  source_ref_index: [event, next, task, mail, 'lagebild_hint:x'],
  today: { day: '2026-12-25', omitted_events: 0, events: [{ title: 'Weekly', time_line: '2026-12-25 11:00–12:30 (in 9 Std. 48 Min.)', participants: ['Ada'],
    mail: { subject: 'Agenda', sender_name: 'Ada', received_at_local: '2026-12-24 12:59', reply_state: 'open', source_refs: [3] },
    open_points: ['Budget'], open_points_more: 1, source_refs: [0] }] },
  counts: { calendar: { visible_entries: 2 }, tasks: { visible_entries: 1 }, background: { visible_entries: 2 } }, configuration: { disabled_sections: ['completed'], sources: {} },
  calendar_counts_by_day: [{ day: '2026-12-25', listed_entries: 1, by_meaning: { appointment: 1 } }],
  hints: { ...table(['type', 'text', 'source_refs'], ['overlap', 'Two at once.', [4]], ['overlap', 'Two at once.', [4]]), as_of: '01:07', state: 'ready' },
  sections: [
    { section: 'calendar', enabled: true, as_of: '01:04', state: 'ready', data: table(['title', 'days', 'time_range_local', 'hint_meaning', 'calendar_names', 'source_refs'],
      ['Review', ['2026-12-28'], '2026-12-28 09:15–10:00', 'appointment', ['Work'], [1]]) },
    { section: 'tasks', enabled: true, as_of: '01:04', state: 'ready', data: { ...table(['title', 'due_date_local', 'status', 'priority', 'new_field', 'source_refs'],
      ['Send the invoice', '2026-12-31 00:00', 'offen', 'hoch', 'kept', [2]]), collapsed_test_count: 3 } },
    { section: 'background', enabled: true, as_of: '01:05', state: 'ready', data: table(['title', 'status', 'source_refs'], ['Done', 'unbekannt', [4]], ['Done', 'unbekannt', [4]]) },
    { section: 'weekly_priorities', enabled: true, as_of: '01:04', state: 'missing', data: null },
  ],
}
const refs = Array.from({ length: 2000 }, (_, n) => 'chat_message:' + id(n + 10))
const page = (extra = {}) => ({ broker_run_id: id(9), result: { records: [snapshot], coverage: { status: 'complete' },
  read_adapter_meta: { query_shape: 'lagebild.overview', limitations: [], source_refs: refs },
  provenance: { source_refs: [event, next, task, mail, ...refs] }, warnings: [], ...extra },
  record_change_references: { schema: 'sara.record-change-references.v1', bindings: [{ tenantId: id(5), id: mail }] } })
const show = (value: unknown, choices = createCitationChoices()) => chatToolModelView('workspace_read', { domain: 'lagebild', read_mode: 'overview' },
  JSON.stringify(value), true, undefined, choices.headings(workspaceReadRecordSources(value, 'Europe/Vienna')))

it('tells the overview as text with today first, every field, counts and no reference lists', () => {
  const choices = createCitationChoices()
  const text = show(page(), choices)
  expect(text).toContain('### Today · 2026-12-25\n\n- [1] `Weekly` · 2026-12-25 11:00–12:30 (in 9 Std. 48 Min.) · with Ada · mail [2] `Agenda` from Ada')
  expect(text).toContain('open points: Budget and 1 more')
  expect(text).toContain('- `Two at once.` · overlap · 2 identical entries')
  expect(text).toContain('### Next days · 2 entries including today · stored 01:04\n\n- [3] `Review` · 2026-12-28 09:15–10:00 · calendar Work')
  expect(text).toContain('### Tasks · 1 entries · stored 01:04 · 3 test entries not listed, open /briefing for them')
  expect(text).toContain('- [4] `Send the invoice` · due 2026-12-31 · status offen · priority hoch · new field kept')
  expect(text).toContain('- `Done` · status unbekannt · 2 identical entries')
  expect(text).toContain('### Weekly priorities · not available, state missing')
  expect(text).toContain('Switched off by the user: completed.')
  expect(text.match(/Shared limit\./g)).toHaveLength(1)
  expect(text.indexOf('### Today')).toBeLessThan(text.indexOf('### Next days'))
  // Two thousand proof references and the write bindings stay with the server.
  expect(text).not.toMatch(/[0-9a-f]{8}-|source_ref|bindings|tenantId/)
  expect(text.length).toBeLessThan(2500)
  expect(choices.resolve({ record_ref: '[4]' })).toEqual({ record_ref: task })
})

it('numbers only entries this read proves and keeps an unknown shape in its full form', () => {
  const unproven = show(page({ provenance: { source_refs: [event] } }))
  expect(unproven).toContain('- [1] `Weekly`')
  expect(unproven).not.toMatch(/\[2\]/)
  // An unknown shape is no JSON for the reader, but every section and field of it is still there.
  const unknown = show(page({ records: [{ ...snapshot, format: 'other' }] }))
  for (const part of ['format other', 'Two at once.', 'Review', 'status, priority, new field', 'Send the invoice,2026-12-31 00:00,offen,hoch,kept', 'Shared limit.']) expect(unknown).toContain(part)
})

it('names four entries of one title at one time as four, not as six pairs of two', () => {
  const four = [21, 22, 23, 24].map(n => 'calendar_event:' + id(n)), index = [...snapshot.source_ref_index, ...four]
  const text = 'Mi 30.12.: Jour Fixe und Jour Fixe: zwei Termine gleichzeitig.', at = snapshot.source_ref_index.length
  const pairs = four.flatMap((_, a) => four.slice(a + 1).map((_, b) => ['overlap', text, [at + a, at + a + 1 + b]]))
  const hints = (rows: unknown[][]) => show(page({ records: [{ ...snapshot, source_ref_index: index, hints: { ...table(['type', 'text', 'source_refs'], ...rows), as_of: '01:07', state: 'ready' } }] }))
  expect(pairs).toHaveLength(6)
  expect(hints(pairs)).toContain('- `Mi 30.12.: Jour Fixe: 4 Einträge mit diesem Titel zur selben Zeit.` · overlap')
  expect(hints(pairs)).not.toContain('zwei Termine gleichzeitig')
  expect(hints(pairs.slice(0, 1))).toContain('- `Mi 30.12.: Jour Fixe: 2 Einträge mit diesem Titel zur selben Zeit.` · overlap')
  // Pairs that are not all there say nothing about a number.
  expect(hints(pairs.slice(0, 4))).toContain('- `' + text + '` · overlap · 4 identical entries')
})
