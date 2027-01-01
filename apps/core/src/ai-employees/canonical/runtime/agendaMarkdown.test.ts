import { expect, it, vi } from 'vitest'
import { createCitationChoices } from '../session/knowledgeCitations'
import { agendaMarkdown } from './agendaMarkdown'

const id = (n: number) => '70000000-0000-4000-8000-' + String(n).padStart(12, '0')
const source = (ref: string, title: string) => ({ tool: 'workspace_read', purpose: 'result', title,
  entity_type: ref.split(':')[0], entity_id: ref, evidence_ids: [ref] }) as never
const page = (query_shape: string, records: unknown[], extra = {}) => ({ records,
  coverage: { returned_count: records.length, examined_count: records.length, has_more: false, negative_claims_allowed: true, ...extra },
  read_adapter_meta: { query_shape, coverage: {}, limitations: ['Preview level.'] } })

const meeting = (n: number, calendar_label: string, attendees: unknown[], extra = {}) => ({
  ref: 'calendar_event:' + id(n), title: 'Weekly', starts_at: '2026-12-28T08:15:00.000Z', ends_at: '2026-12-28T09:00:00.000Z',
  start_weekday: 'Montag', starts_at_local: '2026-12-28 09:15 (Europe/Vienna)', ends_at_local: '2026-12-28 10:00 (Europe/Vienna)',
  is_all_day: false, calendar_label, attendees, attendee_count: attendees.length, same_event_group: 'calendar_event:' + id(1),
  status: 'confirmed', location: null, ...extra })

it('shows one event once with its numbers and the answer of each calendar account, and holidays in one line', () => {
  const own = (email: string, response_status: string) => ({ name: null, email, response_status, is_self: true, is_organizer: false })
  const records = [meeting(1, 'Private', [own('a@example.com', 'declined')]),
    meeting(2, 'Work', [own('b@example.com', 'accepted')], { location: 'Room 4', new_field: 'kept' }),
    { ref: 'calendar_event:' + id(3), title: 'New Year’s Eve', starts_at: '2026-12-31', ends_at: '2026-12-31', start_weekday: 'Donnerstag',
      is_all_day: true, calendar_label: 'Holidays', description_preview: 'Observance', calendar_intent_type: 'holiday_or_calendar_marker' }]
  const choices = createCitationChoices()
  const text = agendaMarkdown(page('calendar.range_search', records),
    choices.headings(records.map(row => source(row.ref, row.title))))!
  expect(text).toContain('### [1] `Weekly`\nMontag 2026-12-28 09:15 to 10:00 (Europe/Vienna)')
  expect(text.match(/### /g)).toHaveLength(2)
  expect(text).toContain('Calendar Private, Calendar Work\nThe same event, stored 2 times: [1], [2]')
  expect(text).toContain('The user’s own answers: a@example.com declined in [1] · b@example.com accepted in [2]. They differ, and no calendar says which one counts.')
  expect(text).toContain('In [2]: location Room 4 · new field kept')
  expect(text).toContain('- Donnerstag 2026-12-31 all day: [3] `New Year’s Eve` (Calendar Holidays · Observance)')
  expect(text).not.toContain('calendar_event:')
  expect(text).not.toMatch(/[{}]/)
  expect(choices.selections.map(row => row?.entity_id)).toEqual(records.map(row => row.ref))
})

it('keeps the whole join link in its field and in the description, the series, the kind and which of two calendars with one name an entry belongs to', () => {
  const link = 'https://teams.microsoft.com/meet/72f988bf-86f1-41af-91ab-2d7cd011db47'
  const text = agendaMarkdown(page('calendar.range_search', [
    meeting(1, 'Calendar', [], { calendar_ref: 'calendar:a', series_ref: 'calendar_series:1', meeting_url: link, description_preview: 'Join: ' + link + '\nchat_thread:' + id(9) }),
    meeting(2, 'Calendar', [], { calendar_ref: 'calendar:b', calendar_intent_type: 'focus_block', title: 'Focus', same_event_group: null })]))!
  expect(text).toContain('meeting url ' + link)
  expect(text).toContain('> Join: ' + link + '\n> [reference]')
  expect(text).toContain('Calendar Calendar (calendar:a) · One date of a recurring series')
  expect(text).toContain('Calendar Calendar (calendar:b) · Kind: focus block')
})

it('computes clashes, equal entries and free time, and never calls separate series one meeting', () => {
  const at = (n: number, title: string, from: string, to: string, extra = {}) => meeting(n, 'Work', [], { title,
    starts_at: '2026-12-28T' + from + ':00.000Z', ends_at: '2026-12-28T' + to + ':00.000Z', starts_at_local: '', ends_at_local: '',
    same_event_group: null, ...extra })
  const records = [at(1, 'Weekly', '08:00', '09:00', { series_ref: 'calendar_series:1' }), at(2, 'Weekly', '08:00', '09:00', { series_ref: 'calendar_series:2' }),
    at(3, 'Review', '08:30', '10:00'), at(4, 'Call', '11:00', '12:00'), at(5, 'Gone', '08:00', '12:00', { status: 'cancelled' })]
  const show = (more: boolean) => agendaMarkdown(page('calendar.range_search', records, { has_more: more }),
    createCitationChoices().headings(records.map(row => source(row.ref, row.title))))!
  const text = show(false)
  expect(text).toContain('2 entries with this title at this time: [1], [2]. They are stored as separate events, and no calendar says whether they are one meeting.')
  expect(text).not.toContain('### [2]')
  expect(text).toContain('- Overlap: [1] [2] and [3] · 2026-12-28 09:30 to 10:00')
  expect(text).toContain('- No entry between [3] and [4] · 2026-12-28 11:00 to 12:00')
  expect(text).not.toMatch(/(Overlap|No entry)[^\n]*\[5\]/)
  expect(text).toContain('Computed from the entries on this page only')
  expect(show(true)).toContain('More entries follow on the next page.')
})

// Copies of one event that the reader bound together. Whatever they disagree on has to stay readable.
const view = (records: Record<string, unknown>[], extra = {}) => agendaMarkdown(page('calendar.range_search', records, extra),
  createCitationChoices().headings(records.map(row => source(row.ref as string, row.title as string))))!
const hours = (from: string, to: string, day = '2026-12-28') => ({ starts_at: day + 'T' + from + ':00.000Z', ends_at: day + 'T' + to + ':00.000Z',
  starts_at_local: '', ends_at_local: '' })

it('1. shows a moved copy with its own time', () => {
  const text = view([meeting(1, 'Private', [], hours('09:00', '10:00')), meeting(2, 'Work', [], hours('09:00', '12:00'))])
  expect(text).toContain('2026-12-28 10:00:00 Vienna to 2026-12-28 11:00:00 Vienna')
  expect(text).toContain('2026-12-28 10:00:00 Vienna to 2026-12-28 13:00:00 Vienna\nCopy of [1] with another time. The calendars disagree.')
})
it('2. computes with every copy, also the longer one', () => {
  const text = view([meeting(1, 'Private', [], hours('09:00', '10:00')), meeting(2, 'Work', [], hours('09:00', '12:00')),
    meeting(3, 'Work', [], { ...hours('11:00', '11:30'), title: 'Call', same_event_group: null })])
  expect(text).toContain('Overlap: [1] and [2] · 2026-12-28 10:00 to 11:00. Two copies of one event that disagree.')
  expect(text).toContain('Overlap: [2] and [3] · 2026-12-28 12:00 to 12:30')
  expect(text).not.toMatch(/No entry between|No overlap|No other overlap/)
})
it('3. keeps another title and says which calendar cancelled', () => {
  const text = view([meeting(1, 'Private', []), meeting(2, 'Work', [], { title: 'Weekly, new room' }), meeting(3, 'Old', [], { status: 'cancelled' })])
  expect(text).toContain('### [2] `Weekly, new room`')
  expect(text).toContain('Copy of [1] with another title.')
  expect(text).toMatch(/### \[3\] `Weekly`\n[^#]*Copy of \[1\] with another status\.[^#]*Calendar Old\n[^#]*status cancelled/)
})
it('4. keeps the event in the plan when only its first copy was cancelled', () => {
  const text = view([meeting(1, 'Private', [], { ...hours('09:00', '10:00'), status: 'cancelled' }), meeting(2, 'Work', [], hours('09:00', '10:00')),
    meeting(3, 'Work', [], { ...hours('09:30', '10:30'), title: 'Call', same_event_group: null })])
  expect(text).toContain('Overlap: [2] and [3] · 2026-12-28 10:30 to 11:00')
})
it('5. shows both answers of a person who answered differently', () => {
  const ada = (response_status: string) => ({ name: 'Ada', email: 'ada@example.com', response_status, is_self: false })
  const text = view([meeting(1, 'Private', [ada('accepted')]), meeting(2, 'Work', [ada('declined')])])
  expect(text).toContain('Others: Ada ada@example.com accepted in [1] / Ada ada@example.com declined in [2]')
  expect(view([meeting(1, 'Private', [ada('')]), meeting(2, 'Work', [ada('accepted')])]))
    .toContain('Others: Ada ada@example.com accepted. Entries in which a person has no recorded answer are not named here.')
})
it('6. gives a marker with people, answers or notes its full block', () => {
  const marker = { is_all_day: true, calendar_intent_type: 'holiday_or_calendar_marker', same_event_group: null }
  const text = view([meeting(1, 'Team', [{ name: 'Ada', email: 'ada@example.com', response_status: 'accepted', is_organizer: true }], { ...marker, title: 'Offsite' }),
    meeting(2, 'Team', [], { ...marker, title: 'Closed', self_response_status: 'declined' }),
    meeting(3, 'Team', [], { ...marker, title: 'Fair', organizer: { name: 'Bob', email: 'bob@example.com' }, missing_data_flags: ['prepared_metadata_stale'] }),
    meeting(4, 'Holidays', [], { ...marker, title: 'Christmas' })])
  for (const part of ['### [1] `Offsite`', 'Ada ada@example.com accepted (organizer)', '### [2] `Closed`', 'The user’s own answer: Calendar Team declined',
    '### [3] `Fair`', 'Organizer Bob bob@example.com']) expect(text).toContain(part)
  // The server's own refresh state is no fact about the event and no note the user could update.
  expect(text).not.toMatch(/prepared/i)
  expect(text).toMatch(/- Montag 2026-12-28 all day: \[4\] `Christmas`/)
})
it('7. claims nothing beyond the page, also on the last of several pages', () => {
  const text = view([meeting(1, 'Work', [], { ...hours('09:00', '10:00'), same_event_group: null }),
    meeting(2, 'Work', [], { ...hours('11:00', '12:00'), title: 'Call', same_event_group: null })], { has_more: false })
  expect(text).toContain('### Computed from the entries on this page only\nEntries of other pages are not included.')
  expect(text).toContain('- No overlap among these entries.')
})
it('8. measures the doubled hour in October by instants and names both offsets', () => {
  const text = view([meeting(1, 'Work', [], { ...hours('00:00', '00:30', '2026-10-25'), same_event_group: null }),
    meeting(2, 'Work', [], { ...hours('01:15', '01:45', '2026-10-25'), title: 'Call', same_event_group: null })])
  expect(text).toContain('- No entry between [1] and [2] · 2026-10-25 02:30 GMT+2 to 02:15 GMT+1')
})

it('names a board once with a handle that opens it, and opens a task by its heading number', () => {
  const task = { ref: 'task:' + id(1), title: 'Send the invoice', status: 'todo', priority: 'high', due_date: null, assignee: null,
    board_ref: 'board:' + id(7), board_name: 'Sales' }
  const choices = createCitationChoices()
  const text = agendaMarkdown(page('task.detail', [task]), choices.headings([source(task.ref, task.title)]))!
  expect(text).toContain('board Sales (Board 1)')
  expect(text).not.toMatch(/[0-9a-f]{8}-/)
  expect(choices.resolve({ domain: 'task', record_ref: '[1]' })).toEqual({ domain: 'task', record_ref: task.ref })
  expect(choices.resolve({ operation: 'task_update', arguments: { task_id: '[1]', board_ref: 'Board 1', title: '[1]' } }))
    .toEqual({ operation: 'task_update', arguments: { task_id: id(1), board_ref: task.board_ref, title: '[1]' } })
  // A number or handle nobody issued reaches the validator as it was written.
  expect(choices.resolve({ record_ref: '[2]', board_ref: 'Board 9' })).toEqual({ record_ref: '[2]', board_ref: 'Board 9' })
  // Once the turn no longer holds the original, its number opens nothing.
  choices.headings([])
  expect(choices.resolve({ record_ref: '[1]' })).toEqual({ record_ref: '[1]' })
})

it('states a stored midnight as the due day in Vienna and keeps test tasks apart but readable', () => {
  const task = (n: number, title: string, extra = {}) => ({ ref: 'task:' + id(n), title, status: 'todo', priority: 'high',
    due_date: '2026-12-30T23:00:00.000Z', display_labels: { de: { status: 'offen', priority: 'hoch' } }, assignee: null, ...extra })
  const text = agendaMarkdown(page('task.due_scan', [task(1, 'Send the invoice'), task(2, 'Probe', { is_test: true })],
    { has_more: true, examined_count: 9, negative_claims_allowed: false }))!
  expect(text).toContain('2 of 9 matching entries on this page · more available, repeat the same read with page next · absence unverified')
  expect(text).toContain('Due 2026-12-31 · status offen · priority hoch · unassigned')
  expect(text).toContain('Test data, not the owner’s work: `Probe` task:' + id(2) + ' (Due 2026-12-31 · status offen')
  const named = agendaMarkdown(page('task.due_scan', [task(3, 'Call', { assignee: { ref: 'user_profile:7', display_name: null } })]))!
  expect(named).toContain('assigned to user_profile:7')
  expect(text).not.toContain('### `Probe`')
})

it('leaves empty pages, fragments and other readers to their own view', () => {
  expect(agendaMarkdown(page('calendar.deadline_unserved', []))).toBeUndefined()
  expect(agendaMarkdown(page('task.detail', [{ ref: 'task:' + id(1), title: 'Part', content_fragment: {} }]))).toBeUndefined()
  expect(agendaMarkdown(page('email.list', [{ ref: 'email_message:' + id(1), title: 'Mail' }]))).toBeUndefined()
})
it('says the reader’s notes in words, loaded before the module that shares its helpers', async () => {
  // agendaMarkdown and recordMarkdown use each other. Each has to work when it is the first one loaded.
  for (const first of ['./agendaMarkdown', './recordMarkdown']) {
    vi.resetModules()
    await (first === './agendaMarkdown' ? import('./agendaMarkdown') : import('./recordMarkdown'))
    const { agendaMarkdown: render } = await import('./agendaMarkdown')
    const { recordMarkdown } = await import('./recordMarkdown')
    const text = render({ records: [{ ref: 'task:1', title: 'Pay', status: 'todo', priority: 'high' }], coverage: { returned_count: 1, examined_count: 1 }, read_adapter_meta: { query_shape: 'task.due_scan', limitations: [
      'Search applied {"query":"Holzbaum","terms":["Holzbaum"]}. Zero matches describe only these terms.', 'Continue with task_cursor and unchanged read_mode ONLY on an explicit request.',
      'This page continues the earlier read with time_range start 2026-12-25T00:00:00+01:00, which this call had left out.'] } })
    for (const part of ['query Holzbaum', 'Repeat the same read with page next', '2026-12-25 00:00:00 Vienna, which this call had left out']) expect(text).toContain(part)
    expect(text).not.toMatch(/\{"|_cursor/)
    expect(recordMarkdown({ records: [{ ref: 'company:1', name: 'Acme' }], read_adapter_meta: {} }, { domain: 'company' })).toContain('`Acme`')
  }
})

it('says exactly what is missing, and nothing about a detail that would add nothing', () => {
  const show = (shape: string, extra = {}) => agendaMarkdown(page(shape, [meeting(1, 'Work', [], { detail_required: true, attendee_count: 0, ...extra })]))!
  for (const shape of ['calendar.range_search', 'calendar.event_detail']) expect(show(shape)).not.toMatch(/detail/i)
  expect(show('calendar.range_search', { description_preview: 'Agenda', description_truncated: true, attendee_count: 9 }))
    .toMatch(/0 of 9 attendees shown\. Detail has more\.[\s\S]*Description cut\. Detail has more\./)
  expect(show('calendar.event_detail', { description_preview: 'Agenda', description_truncated: true })).toContain('Description cut. The rest was not returned.')
})

it('shows every holiday once a day with all its calendars, also the copy in the user’s own calendar', () => {
  const day = (n: number, title: string, calendar_label: string, extra = {}) => ({ ref: 'calendar_event:' + id(n), title, starts_at: '2026-12-26', ends_at: '2026-12-26',
    start_weekday: 'Samstag', is_all_day: true, calendar_label, calendar_intent_type: 'holiday_or_calendar_marker', status: 'confirmed', ...extra })
  const records = [day(1, 'Stefanitag', 'Backup', { missing_data_flags: ['prepared_metadata_stale'], inferred_persons: ['Stefanitag'], inferred_companies: ['Fabian'], location: 'Austria' }),
    day(2, 'Stefanitag', 'Own', { calendar_intent_type: 'unknown', inferred_persons: ['Ada'], location: 'Austria' }),
    day(3, 'Stefanitag', 'Holidays', { description_preview: 'Public holiday', visibility: 'public' }),
    day(4, 'Boxing Day', 'Germany', { availability_semantics: 'free' }),
    day(5, 'Stefanitag', 'Own', { calendar_intent_type: 'unknown', attendees: [{ email: 'ada@example.com', response_status: 'accepted' }], attendee_count: 1 }),
    day(6, 'Birthday', 'Own', { calendar_intent_type: 'unknown' })]
  const text = agendaMarkdown(page('calendar.range_search', records), createCitationChoices().headings(records.map(row => source(row.ref, row.title))))!
  expect(text).toContain('- Samstag 2026-12-26 all day: [1] [2] [3] `Stefanitag` (Calendar Backup, Calendar Own, Calendar Holidays · location Austria · Public holiday), [4] `Boxing Day` (Calendar Germany)')
  // Somebody was invited to one of them, and a birthday is no holiday. Both keep their own entry.
  expect(text).toContain('### [5] `Stefanitag`')
  expect(text).toContain('### [6] `Birthday`')
  expect(text.match(/### \[/g)).toHaveLength(2)
})

it('counts a page as what it shows and what follows, and says what holds for all entries once a turn', () => {
  const notes = ['Calendar records are complete except for a long description.', 'Inferred persons, companies and topics are labels.', 'The calendar was synced an hour ago.']
  const read = (shape: string, coverage = {}) => { const value = page(shape, [meeting(1, 'Work', [])], coverage); value.read_adapter_meta.limitations = notes; return value }
  const cite = createCitationChoices().headings([source('calendar_event:' + id(1), 'Weekly')])
  const first = agendaMarkdown(read('calendar.range_search', { has_more: true, examined_count: 7 }), cite)!
  expect(first).toContain('1 entry on this page · 6 more follow, repeat the same read with page next')
  for (const note of notes) expect(first).toContain(note)
  const detail = agendaMarkdown(read('calendar.event_detail'), cite)!
  expect(detail).toContain('1 entry on this page · no further page')
  expect(detail).toContain(notes[2])
  expect(detail).not.toMatch(/complete except|Inferred persons|To open an entry/)
  expect(agendaMarkdown(read('calendar.range_search'), cite)).not.toContain('complete except')
})

it('counts all entries of one title at one time, names every own address once and keeps similar series apart', () => {
  const own = (email: string, response_status: string, flag = 'is_self', name: string | null = null) => ({ name, email, response_status, [flag]: true })
  const host = { name: 'Martin', email: 'martin@example.com', response_status: 'accepted', is_organizer: true }
  const wednesday = { ...hours('10:00', '11:30', '2026-12-30'), title: 'Treasures Jour Fixe', start_weekday: 'Mittwoch', series_ref: 'calendar_series:1' }
  const records = [
    ...['link one', 'link two', 'link one again'].map((description_preview, index) => meeting(index + 1, 'Private', [own('me@example.com', 'declined')],
      { ...wednesday, same_event_group: null, description_preview })),
    meeting(4, 'Backup', [own('x1@group.calendar.google.com', 'declined', 'is_self', 'backup/Kalender'), own('me@work.example', 'needsAction', 'is_own_address'), host], { ...wednesday, same_event_group: null }),
    meeting(5, 'Backup', [own('me@work.example', 'accepted', 'is_own_address'), host], { ...hours('10:00', '11:30', '2026-12-25'), title: 'Treasures Jour Fixe (Fr.)', start_weekday: 'Freitag', series_ref: 'calendar_series:2', same_event_group: null }),
    meeting(6, 'Work', [], { ...hours('08:00', '09:00', '2026-12-28'), title: 'Jour Fix', series_ref: 'calendar_series:3', same_event_group: null })]
  const text = view(records)
  expect(text).toContain('4 entries with this title at this time: [1], [2], [3], [4]. They are stored as separate events')
  expect(text).toContain('The user’s own answers: me@example.com declined in [1] [2] [3] · backup/Kalender declined in [4] · me@work.example not answered yet in [4]. They differ')
  expect(text).toContain('Others: Martin martin@example.com accepted (organizer)')
  expect(text).toContain('In [2]: description\n> link two')
  expect(text).toContain('The user’s own answer: me@work.example accepted\n')
  expect(text.match(/Two different series with similar titles/g)).toHaveLength(1)
  expect(text).toMatch(/similar titles: \[5\] `Treasures Jour Fixe \(Fr\.\)`, Freitag .* and \[1\] \[2\] \[3\] \[4\] `Treasures Jour Fixe`, Mittwoch /)
  expect(text).not.toContain('group.calendar.google.com')
})

it('sorts many people by what they answered and names the user among them only once', () => {
  const who = (name: string, response_status: string, extra = {}) => ({ name, email: name.toLowerCase() + '@example.com', response_status, ...extra })
  const text = view([meeting(1, 'Work', [who('Ada', 'needsAction'), who('Bob', 'accepted', { is_organizer: true }), who('Me', 'accepted', { is_self: true }), who('Cy', 'accepted'), who('Di', 'needsAction')])])
  expect(text).toContain('Others accepted: Bob bob@example.com (organizer), Cy cy@example.com · not answered yet: Ada ada@example.com, Di di@example.com')
})

it('shows the whole text of an opened task in its own lines, and in a list how much of it is missing', () => {
  const ref = 'task:70000000-0000-4000-8000-000000000001', description = 'Drei Punkte:\n\n1. Schrift größer.\n2. Direkter Link auf https://example.com/a?b=c\n' + 'Text '.repeat(300) + 'Ende.'
  const page = (record: object, shape: string) => agendaMarkdown({ records: [{ ref, title: 'Rückfragen', status: 'todo', priority: 'high', ...record }], coverage: { has_more: false },
    read_adapter_meta: { query_shape: shape, coverage: { has_more: false }, limitations: [] } })!
  const opened = page({ description }, 'task.direct_lookup')
  expect(opened).toContain('description\n> Drei Punkte:\n> \n> 1. Schrift größer.\n> 2. Direkter Link auf https://example.com/a?b=c\n> Text ')
  expect(opened).toMatch(/Ende\.$/m)
  const listed = page({ next_action: 'Zahlen holen...', truncated_fields: ['next_action (12 more characters)'] }, 'task.open_enumeration')
  expect(listed).toContain('next action Zahlen holen... · truncated fields next_action (12 more characters)')
})

it('names what only a change needs with the opened event, and in a list no more than a reminder still to come', () => {
  const decision = { provider: 'google', account: 'me@example.com', organizer: '2_gi3tmm@imip.me.com', own_response_status: 'declined', original_start: '2026-12-30T10:00:00.000Z',
    recurring: true, private_copy: true, pending_sara_reminders: 0, provider_popups: 2, proposal_candidates: ['calendar_hide', 'calendar_silence'] }
  const read = (shape: string, extra = {}) => agendaMarkdown(page(shape, [meeting(1, 'Work', [], { calendar_decision: { ...decision, ...extra } })]))!
  const listed = read('calendar.range_search')
  expect(listed).not.toMatch(/calendar decision|proposal candidates|imip\.me|private copy|Reminders by SARA/)
  expect(read('calendar.range_search', { pending_sara_reminders: 2 })).toContain('Reminders by SARA still to come: 2')
  expect(read('calendar.event_detail')).toContain('proposal candidates calendar_hide, calendar_silence')
})

it('names in the opening line the sign the first entry has, also when it has no heading number', () => {
  const read = () => page('calendar.range_search', [meeting(1, 'Work', [])])
  const unnumbered = agendaMarkdown(read(), createCitationChoices().headings([]))!
  expect(unnumbered).toContain('To open an entry, copy its sign into record_ref, for example "Calendar event 1".')
  const numbered = agendaMarkdown(read(), createCitationChoices().headings([source('calendar_event:' + id(1), 'Weekly')]))!
  expect(numbered).toContain('To open an entry, copy its sign into record_ref, for example "[1]".')
})
