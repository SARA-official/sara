import { expect, it } from 'vitest'
import type { PersonOverview } from '../../../services/read-adapters/PersonOverview'
import { readsOtherDomains } from '../../../services/read-adapters/workspaceReadRequest'
import { createCitationChoices } from '../session/knowledgeCitations'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { generalMarkdown } from './readPageMarkdown'
import { NEWER_SAME_NAME } from '../../../services/retrieval/sameNameSenders'

const id = (n: number) => '70000000-0000-4000-8000-' + String(n).padStart(12, '0')
const mail = (n: number, subject: string) => ({ ref: 'email_message:' + id(n), subject, from_name: 'Ada', from_email_norm: 'ada@example.com',
  received_at: '2026-12-22T09:14:00.000Z', preview: 'Bitte die Zahlen bis Montag.', preview_cut: false })
const task = { ref: 'task:' + id(30), title: 'Angebot schicken', due_date: '2026-12-27T23:00:00.000Z', status: 'open', priority: 'high' }
const full: PersonOverview = {
  as_of: '2026-12-25T06:00:00.000Z', addresses: ['ada@example.com'],
  last_contact: { at: '2026-12-21T11:30:00.000Z', by: 'mail', record: { ref: 'email_message:' + id(1), subject: 'Unser Stand', sent_at: '2026-12-21T11:30:00.000Z' } },
  open: { mails: { items: [{ ...mail(2, 'Welche Schrift?'), open_kind: 'question', urgent: true }], more: 4, unclear: 27, settled: 57 }, tasks: { items: [task], more: 0 },
    appointments: { items: [{ ref: 'calendar_event:' + id(3), title: 'Jour Fix', starts_at: '2027-01-12T09:00:00.000Z', status: 'confirmed' }], more: 2, at_least: true } },
  recent: { items: [{ kind: 'mail', record: mail(4, 'Neue Zahlen') }], more: { mail: 3, other_notice: 1 }, older: { mail: 301, note: 2 }, under_open: 1,
    earlier_mails: [mail(5, 'Alte Frage')], known: [{ kind: 'knowledge', record: { ref: 'atomic_unit:' + id(6), title: 'Preis zugesagt', observed_at: '2026-11-01T10:00:00.000Z', value: 'Ada hat den Preis zugesagt.' } }] },
  failed: [], partial: ['mail'], closed: {} }
const nothing: PersonOverview = { ...full, open: { mails: { items: [], more: 0, unclear: 0 }, tasks: { items: [], more: 0 }, appointments: { items: [], more: 0 } },
  recent: { items: [], more: {}, older: {}, under_open: 0, known: [] }, partial: [] }
function show(overview: PersonOverview, person: object = { ref: 'person:' + id(9), display_name: 'Ada Muster', primary_email: 'ada@example.com', emails: ['ada@example.com'], company: 'Musterwerk' }) {
  const found: string[] = []
  JSON.stringify([person, overview], (key, value) => { if (key === 'ref') found.push(value); return value })
  const result = { records: [{ ...person, overview }], provenance: { source_refs: found }, coverage: { has_more: false },
    read_adapter_meta: { query_shape: 'contact.open_and_new', limitations: [], source_refs: found } }
  const choices = createCitationChoices()
  return { text: generalMarkdown(result, result, {}, choices.headings(workspaceReadRecordSources({ result }, 'Europe/Vienna')))!, choices, found }
}

it('shows what is open first, then what is new since the last contact, and every entry opens by its number', () => {
  const { text, choices, found } = show({ ...full, mail_notes: ['Not included: 3 mails from "ada.privat@example.com".'] })
  expect(text).toContain('\n\nNot included: 3 mails from "ada.privat@example.com".\n\n### Open')
  expect(text).toMatch(/^## \[\d+\] `Ada Muster`\n\nada@example\.com · Musterwerk\n/)
  const newer = show({ ...full, mail_notes: ['Another note.', NEWER_SAME_NAME + 'Not included: 2 mails from "ada.privat@example.com", the newest of 2026-12-29T10:54:13.000Z.'] }).text
  expect(newer).toMatch(/Musterwerk\n\nA newer mail may be from this person too\. Not included: 2 mails from "ada\.privat@example\.com", the newest of 2026-12-29 11:54:13 Vienna\.\n\nAs of /)
  expect(newer).toContain('\n\nAnother note.\n\n### Open')
  expect(text).toMatch(/last in touch with them on Monday 2026-12-21 12:30 Vienna by a mail of his own: \[\d+\] `Unser Stand`\./)
  expect(text.indexOf('### Open')).toBeLessThan(text.indexOf('### New since Monday 2026-12-21 12:30 Vienna'))
  expect(text).toMatch(/- \[\d+\] `Welche Schrift\?` · from .*Ada.* · urgent, question\n- 4 more\./)
  expect(text).toContain('27 more without a reply, unclear whether one is expected. 57 others without a reply await none: information, answered another way or past. Read them with domain email, ')
  expect(text).toMatch(/- Task \[\d+\] `Angebot schicken` · due Monday 2026-12-28/)
  expect(text).toMatch(/- \[\d+\] `Jour Fix` · Tuesday 2027-01-12 10:00 Vienna\n- at least 2 more\./)
  expect(text).toMatch(/### New since .*\n\n- Mail \[\d+\] `Neue Zahlen`/)
  expect(text).toContain('1 new mail stands under Open.')
  expect(text).toContain('Also new, not listed: at least 3 mails, 1 calendar mail about other events.')
  expect(text).toMatch(/Their last mail before that: \[\d+\] `Alte Frage`/)
  expect(text).toMatch(/### Known from before: the newest, then what was noted as open\n- Knowledge \[\d+\] `Preis zugesagt`/)
  expect(text).toContain('Older, not listed: at least 301 mails, 2 notes.')
  expect(choices.selections.flatMap(row => row?.entity_id ?? []).sort()).toEqual([...found].sort())
  expect(text).not.toMatch(/email_message:|atomic_unit:|person:|preview|[{}]/)
})

it('never says that nothing is new while entries with the name were not checked', () => {
  const unread = (count: number, fresh: boolean) => show({ ...nothing, recent: { ...nothing.recent, unread_knowledge: { count, new: fresh } } }).text
  const all = /Nothing new from, with or about them in .*the shared knowledge search/
  expect(show(nothing).text).toMatch(all)
  expect(unread(22, true)).not.toMatch(all)
  expect(unread(22, true)).toContain('22 more knowledge entries say a name searched here and were not checked, new ones can be among them. Read them with domain=knowledge, read_mode=search')
  expect(unread(22, false)).toMatch(all)
  expect(unread(22, false)).toContain('were not checked, all of them older.')
})

it('marks a mail nobody judged yet and names mails that were not looked at', () => {
  const text = show({ ...nothing, open: { mails: { items: [{ ...mail(2, 'Seite geht nicht'), unclear: true }], more: 0, unclear: 0, settled: 0, at_least: true, unchecked: 900 } } }).text
  expect(text).toMatch(/- \[\d+\] `Seite geht nicht` .* · unclear whether a reply is expected\n/)
  expect(text).toContain('At least 900 older mails with them were not checked for a reply in the time of this read. Read them with domain email, ')
})

it('says plainly that nothing is open or new, but only for what was read', () => {
  const { text } = show(nothing)
  expect(text).toContain('No mail without a reply seems to await the user.\n\nNo open task is linked to them or names them.\n\nNo coming appointment with them.\n\nPrivate events are never found by people. The calendar shows their time.')
  expect(text).toContain('Nothing new from, with or about them in mail, notes, tasks, the shared knowledge search.')
  const { open: { tasks }, ...rest } = nothing
  const part = show({ ...rest, open: { tasks }, failed: ['open_mails', 'appointments', 'mail'], closed: { knowledge: 'not ready in this turn yet' } }).text
  expect(part).not.toMatch(/No mail without|No coming appointment/)
  expect(part).toContain('Nothing new from, with or about them in notes, tasks.')
  expect(part).toContain('Not searched here: the shared knowledge search. Reason: not ready in this turn yet.')
  expect(part).toContain('Not finished: the mails without a reply, the coming appointments, mail. What is missing there is unknown.')
})

it('names a person without a contact and one the user never was in touch with', () => {
  const { text } = show({ ...nothing, addresses: ['neu@example.com'], last_contact: null }, { display_name: 'neu@example.com', email: 'neu@example.com' })
  expect(text).toContain('known from mail only, no contact')
  expect(text).toContain('No mail of the user to them and no past appointment with them was found, so everything counts as new.')
  expect(text).toContain('### New\n')
  const unread = show({ ...nothing, last_contact: null, failed: ['last_contact'] }).text
  expect(unread).toContain('could not be read, so everything counts as new.')
  expect(unread).not.toContain('was found, so everything')
})

it('asks the barrier of every domain for the overview of a person, and for no plain contact read', () => {
  expect(readsOtherDomains({ domain: 'contact', read_mode: 'open_and_new', name: 'Ada' })).toBe(true)
  expect(readsOtherDomains({ domain: 'contact', read_mode: 'detail' })).toBe(false)
  expect(readsOtherDomains({ domain: 'calendar', filters: { intent: 'preparation' } })).toBe(true)
  expect(readsOtherDomains({ domain: 'current_state', read_mode: 'open_and_new' })).toBe(false)
})
