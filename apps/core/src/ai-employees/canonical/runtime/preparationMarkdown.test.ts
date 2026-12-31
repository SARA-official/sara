import { expect, it } from 'vitest'
import { assign, leanEvent, passage, type EventPreparation, type PagePreparation } from '../../../services/read-adapters/CalendarPreparation'
import { omittedPagingSelectors } from '../../../toolbroker/ToolBrokerPaging'
import { createCitationChoices } from '../session/knowledgeCitations'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { agendaMarkdown } from './agendaMarkdown'

const id = (n: number) => '70000000-0000-4000-8000-' + String(n).padStart(12, '0')
const mail = (n: number, subject: string, from_name: string) => ({ ref: 'email_message:' + id(n), subject, from_name, from_email_norm: 'ada@example.com',
  received_at: '2026-12-22T09:14:00.000Z', preview: 'Bitte die Zahlen bis Montag.', preview_cut: false })
const event = (n: number, title: string, preparation?: EventPreparation, extra = {}) => ({ ref: 'calendar_event:' + id(n), title,
  starts_at: '2026-12-28T08:15:00.000Z', ends_at: '2026-12-28T09:00:00.000Z', start_weekday: 'Montag',
  starts_at_local: '2026-12-28 09:15 (Europe/Vienna)', ends_at_local: '2026-12-28 10:00 (Europe/Vienna)', is_all_day: false,
  calendar_label: 'Work', same_event_group: 'calendar_event:' + id(n), status: 'confirmed', ...extra, ...(preparation ? { preparation } : {}) })
const since = { since: '2026-12-21T09:00:00.000Z', after: 'last' } as const
const found: EventPreparation = { status: 'searched', ...since, more: { mail: 4, note: 1 }, older: { mail: 304, notice: 1 }, notices: { count: 3, newest: mail(23, 'Accepted: Jour Fix', 'Bert') },
  items: [{ kind: 'mail', record: mail(20, 'Zahlen für Montag', 'Ada') },
    { kind: 'note', record: { ref: 'note:' + id(21), title: 'Offene Punkte', updated_at: '2026-12-20T10:00:00.000Z', source_excerpt: 'Angebot fehlt noch', source_excerpt_is_full_body: true } },
    { kind: 'knowledge', record: { ref: 'atomic_unit:' + id(22), title: 'Preis zugesagt', observed_at: '2026-12-01T10:00:00.000Z', value: 'Ada hat den Preis zugesagt.', value_cut: false } }] }
const none: EventPreparation = { status: 'searched', since: '2026-12-01T09:00:00.000Z', after: 'invitation', items: [], more: {} }
const closed: EventPreparation = { status: 'not_searched', reason: 'private', items: [], more: {} }
const task = { ref: 'task:' + id(30), title: 'Unterlagen drucken', due_date: '2026-12-27T23:00:00.000Z', status: 'open', priority: 'high',
  display_labels: { de: { status: 'Offen', priority: 'Hoch' } } }
function show(records: Record<string, unknown>[], preparation?: Partial<PagePreparation>, page_metadata?: unknown[]) {
  const nested = records.flatMap(row => { const context = row.preparation as EventPreparation | undefined
    return context ? [...context.items.map(item => item.record), ...(context.notices ? [context.notices.newest] : []), ...context.earlier_mails ?? [], ...context.open_tasks?.items ?? []] : [] })
  const shared = preparation && { failed: [], partial: [], due_tasks: [], due_tasks_more: false, test_tasks: 0, ...preparation }
  const refs = [...records, ...nested, ...(shared?.due_tasks ?? [])].map(row => row.ref)
  const coverage = { returned_count: records.length, examined_count: records.length, has_more: false, negative_claims_allowed: true }
  const result = { records, coverage, provenance: { source_refs: refs }, ...(page_metadata ? { page_metadata } : {}),
    read_adapter_meta: { query_shape: 'calendar.range_search', coverage: {}, limitations: [], source_refs: refs, ...(shared ? { preparation: shared } : {}) } }
  const choices = createCitationChoices()
  return { text: agendaMarkdown(result, choices.headings(workspaceReadRecordSources({ result }, 'Europe/Vienna')))!, choices }
}

it('puts one numbered line per entry under its event and says once how the entries were found', () => {
  const { text, choices } = show([event(1, 'Jour Fix', found), event(2, 'Solvik', none), event(3, 'Arzt', closed)], { due_tasks: [task] })
  const first = text.slice(text.indexOf('`Jour Fix`'), text.indexOf('`Solvik`'))
  expect(first).toMatch(/- Mail \[\d+\] `Zahlen für Montag` · from .*Ada.* · received Tuesday 2026-12-22 10:14 Vienna · text .*Bitte die Zahlen bis Montag\./)
  expect(first).toMatch(/- Note \[\d+\] `Offene Punkte` · changed Sunday 2026-12-20 11:00 Vienna · text .*Angebot fehlt noch/)
  expect(first).toMatch(/- Knowledge \[\d+\] `Preis zugesagt` · as of Tuesday 2026-12-01 11:00 Vienna · text .*Ada hat den Preis zugesagt\./)
  expect(first).toContain('Since the last one on Monday 2026-12-21:\n- Mail ')
  expect(first).toMatch(/Calendar mail about it since Monday 2026-12-21, the newest of 3: \[\d+\] `Accepted: Jour Fix`/)
  expect(first).toContain('- Not listed: 4 mails, 1 note.')
  expect(first).toContain('Older, not listed: 304 mails, 1 calendar mail. If the user wants the history, a search for the title or a person finds them.')
  expect(text).toContain('Since the invitation on Tuesday 2026-12-01 nothing from or with the people or about the topic in mail, notes, tasks, the shared knowledge search.')
  expect(text).toContain('The knowledge search has already run for all these events together, so do not search for their titles, people or topics again. It shows the newest matches. The only exceptions: entries that an event above counts as not checked, and one definite fact that the answer needs and that is missing here.')
  expect(text.slice(text.indexOf('`Arzt`'))).toContain('Context: not searched, because the event or a copy of it is private.')
  expect(text).toMatch(/### Tasks due in this time\n- \[\d+\] `Unterlagen drucken` · due Monday 2026-12-28 · priority Hoch · status Offen/)
  expect(text.match(/yours to judge/g)).toHaveLength(1)
  // Every shown entry opens by its number, and nothing is printed as raw fields.
  expect(choices.selections.map(row => row?.entity_id)).toEqual(expect.arrayContaining([20, 21, 22, 23, 30].map((n, index) =>
    ['email_message:', 'note:', 'atomic_unit:', 'email_message:', 'task:'][index] + id(n))))
  expect(text).not.toMatch(/email_message:|atomic_unit:|preview|source_excerpt|[{}]/)
})

it('says what was not finished or not counted to the end, also from an earlier page of the window', () => {
  const { text } = show([event(1, 'Jour Fix', found), event(2, 'Solvik', none)], { partial: ['note'], due_tasks_more: true },
    [{ read_adapter_meta: { preparation: { failed: ['knowledge'], partial: [] } } }])
  expect(text).toContain('at least 1 note')
  expect(text).toContain('in mail, notes, tasks.')
  expect(text).toContain('Not finished: the shared knowledge search. What is missing there is unknown.')
  expect(text).toContain('More tasks are due in this time.')
  expect(show([event(2, 'Solvik', none)], { test_tasks: 1 }).text).toContain('1 due test task is not listed.')
  const failed = show([event(2, 'Solvik', none)], { failed: ['mail', 'note', 'knowledge', 'task'] }).text
  expect(failed).not.toContain('nothing from')
  expect(failed).not.toContain('Tasks due in this time: none')
})

it('says what was not searched and why, and never that there was none', () => {
  const { text } = show([event(2, 'Solvik', none)], { closed: { mail: 'mail access is disabled in shared threads; use a private thread' } })
  expect(text).toContain('about the topic in notes, tasks, the shared knowledge search.')
  expect(text).toContain('Not searched here: mail. Reason: mail access is disabled in shared threads; use a private thread.')
  const shut = show([event(2, 'Solvik', none)], { closed: { mail: 'a.', note: 'b', knowledge: 'c', task: 'd' } }).text
  expect(shut).not.toMatch(/nothing from|Tasks due/)
  expect(shut.match(/Not searched here/g)).toHaveLength(4)
})

it('points to the event that carries the context of the same title, and stays silent without the intent', () => {
  const { text } = show([event(1, 'Jour Fix', found), event(2, 'Jour Fix', { status: 'same_title', same_as: 'calendar_event:' + id(1), items: [], more: {} },
    { same_event_group: 'calendar_event:' + id(2), starts_at: '2026-12-30T08:15:00.000Z', ends_at: '2026-12-30T09:00:00.000Z' })], {})
  expect(text).toMatch(/Context: listed at \[\d+\], which has the same title\./)
  expect(show([event(1, 'Jour Fix')]).text).not.toMatch(/Context|Tasks due/)
})

it('drops only fields no view prints', () => {
  const full = event(1, 'Jour Fix', undefined, { time_label: '09:15', detail_reason: 'x', semantic_source: 'derived', display_policy: 'full', location: 'Room 4',
    organizer: null, meeting_url: null, calendar_ref: 'calendar:a', self_response_status: null, inferred_topics: [], new_field: 'kept',
    attendees: [{ name: null, email: 'ada@example.com', response_status: 'accepted', is_self: false, is_organizer: false }], attendee_count: 1 })
  expect(JSON.stringify(leanEvent(full)).length).toBeLessThan(JSON.stringify(full).length)
  expect(show([leanEvent(full)]).text).toBe(show([full]).text)
  expect(show([leanEvent(full)]).text).toContain('new field kept')
})

it('cuts at sentences or words and keeps the match', () => {
  const body = 'Erster Satz steht hier. Offen ist der Preis für Solvik. ' + 'Danach folgt sehr viel anderer Text ohne Bezug. '.repeat(20)
  const part = passage(body, body.indexOf('Solvik'), 120)
  expect(part.cut).toBe(true)
  expect(part.text).toContain('Offen ist der Preis für Solvik.')
  expect(part.text).toMatch(/(\.|\p{L}) …$/u)
  const words = 'wort '.repeat(100) + 'Treffer ' + 'wort '.repeat(100)
  expect(passage(words, words.indexOf('Treffer'), 80).text).toMatch(/^… (wort )+Treffer( wort)+ …$/)
  expect(passage('kurz', 0, 80)).toEqual({ text: 'kurz', cut: false })
})

it('binds an entry to an event by the whole title, a company or a full name, never by a part of a word', () => {
  const event = { id: '1', title: 'Jour Fix', names: ['Solvik'], people: [{ name: 'Ada Muster | Firma', address: 'ada@example.com' }], since: '', after: 'last' as const }
  const entries = ['9-Linden Jour Fixe', 'Jour Fix am Montag', 'Angebot SOLVIK', 'Ada Muster fragt', 'Ada fragt', 'Solviks Lager']
  expect(assign([event], entries, entry => entry).get('1')!.map(item => item.entry)).toEqual(['Jour Fix am Montag', 'Angebot SOLVIK', 'Ada Muster fragt'])
})

it('never continues a page with mail once the chat may not see any', () => {
  const read = { operation: 'read', entity: 'workspace', mode: 'read', result_level: 'preview',
    workspace: { domain: 'calendar', read_mode: 'range', filters: { intent: 'preparation' } } } as never as Parameters<typeof omittedPagingSelectors>[0]
  const cleared = { mail: true, note: true, knowledge: true, task: true } as const
  const before = { ...read, calendar_context_access: cleared }, now = { ...read, calendar_context_access: { ...cleared, mail: 'shared chat' } }
  expect(omittedPagingSelectors(now, before)).toBeNull()
  expect(omittedPagingSelectors(before, now)).toBeNull()
  expect(omittedPagingSelectors(now, now)).toEqual({})
})

it('calls an earlier SARA answer what it is', () => {
  const record = { ref: 'atomic_unit:' + id(40), title: 'Knowledge entry · x', observed_at: '2026-12-24T20:50:00.000Z', value: 'No agenda yet.', value_cut: false }
  const line = (extra = {}) => show([event(1, 'Jour Fix', { ...found, items: [{ kind: 'knowledge', record: { ...record, ...extra } }] })]).text
  expect(line({ kind: 'chat_note' })).toMatch(/- Knowledge \[\d+\] · earlier SARA answer, not evidence · as of Thursday 2026-12-24 21:50 Vienna · text/)
  expect(line()).not.toContain('earlier SARA answer')
})

it('lists the last mails before that time and the open tasks, so that no search is needed for them', () => {
  const earlier_mails = [{ ...mail(50, 'Letzte Frage', 'Ada'), preview: null }]
  const line = (context: Partial<EventPreparation>, shared: Partial<PagePreparation> = {}) => show([event(1, 'Jour Fix', { ...none, ...context })], shared).text
  const full = line({ earlier_mails, open_tasks: { items: [task], more: 7 } })
  expect(full).toMatch(/The last mails before that:\n- \[\d+\] `Letzte Frage` · from .*Ada.* · received Tuesday 2026-12-22 10:14 Vienna\nOpen tasks that name it, its people or their company:\n- \[\d+\] `Unterlagen drucken` · due/)
  expect(full).toContain('- 7 more. Read them with domain=task, read_mode=open_enumeration and the name in task_filters.query.')
  expect(line({ open_tasks: { items: [task], more: 7 } }, { partial: ['task'] })).toContain('- at least 7 more.')
  expect(line({ items: [{ kind: 'task', record: { ...task, ref: 'task:' + id(51) } }], open_tasks: { items: [task], more: 0 } })).toContain('Other open tasks that name it')
  const empty = { items: [], more: 0 }
  expect(line({ open_tasks: empty })).toContain('No open task names it, its people or their company.')
  expect(line({ open_tasks: empty }, { partial: ['task'] })).not.toContain('No open task')
  // A task that was closed since then is news, but it does not answer whether one is open.
  const done = { ...task, ref: 'task:' + id(52), status: 'done', display_labels: { de: { status: 'Erledigt', priority: 'Hoch' } } }
  expect(line({ items: [{ kind: 'task', record: done }], open_tasks: empty })).toMatch(/- Task \[\d+\] `Unterlagen drucken` · .*status Erledigt\nNo other open task names it/)
  expect(line({ more: { test_knowledge: 2 } })).toContain('- Not listed: 2 knowledge entries from test chats.')
  // Not read is not the same as none.
  expect(line({}, { failed: ['task'] })).not.toMatch(/No open task|pen tasks that/)
})
