// The page adds up: every row of the table is what it lists plus what it only counts, and the latter names its read.
import { expect, it } from 'vitest'
import type { WorkspaceNews } from '../../../services/read-adapters/WorkspaceNews'
import { readsOtherDomains } from '../../../services/read-adapters/workspaceReadRequest'
import { createCitationChoices } from '../session/knowledgeCitations'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { generalMarkdown } from './readPageMarkdown'
import { workspaceNewsMarkdown } from './workspaceNewsMarkdown'

const ref = (kind: string, n: number) => kind + ':00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const base: WorkspaceNews = {
  window: { from: '2026-12-24T17:00:00Z', to: '2026-12-25T08:00:00Z' }, as_of: '2026-12-25T08:00:10Z', failed: [], closed: {},
  mail: { received: 6, sent: 1, mailboxes: 2,
    own: { total: 2, items: [{ ref: ref('email_message', 1), subject: 'Rechnung', from_name: 'Amt', received_at: '2026-12-24T18:00:00Z', receipt: 'invoice', pdf: true }] },
    bulk: { total: 1, mails: 4, items: [{ ref: ref('email_message', 2), subject: 'Neues', from_name: 'Rundbrief', mails: 4 }] },
    gaps: [...[1, 2].map(() => ({ name: 'alt@example.com', provider: 'imap' as const, state: 'no_sync' as const, last_success_vienna: null })), { name: 'aus@example.com', provider: 'google', state: 'error', last_success_vienna: null }] },
  appointments: { total: 1, fresh: 1, items: [{ ref: ref('calendar_event', 1), is_private: true, starts_at: '2026-12-28T12:00:00Z', fresh: true, changed_at: '2026-12-24T20:00:00Z', dates: 1, status: 'confirmed' }] },
  tasks: { total: 12, development: 1, test: 2, closed_to_ai: 0, boards: [{ name: 'Werkstatt', total: 6, fresh: 1, changed: 3, closed: { accepted: 2 }, open_more: { high: 2 }, proposals: 3, fresh_proposals: 1,
    items: [{ ref: ref('task', 1), title: 'Freigeben', number: 'SARA-7', state: 'accepted', priority: 'low', waits: 'release' }, { ref: ref('task', 2), title: 'Bauen', number: null, state: 'new', priority: 'high' }] }] },
  knowledge: { total: 9, test: 4, withdrawn: 1, unchecked: 2, items: [{ ref: ref('atomic_unit', 1), observed_at: '2026-12-20T10:00:00Z', stored_at: '2026-12-24T18:00:00Z', value: 'Ein Satz.', from: ['mail'] }] },
  chats: { total: 1, test: 3, items: [{ ref: ref('chat_thread', 1), title: 'Planung', fresh: true, created_at: '2026-12-24T18:00:00Z' }] },
  files: { total: 3, unready: 2, items: [{ ref: ref('asset', 1), title: 'Rechnung.pdf', created_at: '2026-12-24T18:00:00Z', from_mail: true }] }, notes: { total: 0, items: [] }, thoughts: { total: 1, items: [{ ref: 'T5', title: 'Idee', changed_at: '2026-12-24T18:00:00Z' }] }, background_texts: 2, people: { total: 0, items: [] },
}
const page = (news: Partial<WorkspaceNews> = {}) => workspaceNewsMarkdown({ records: [{ news: { ...base, ...news } }], read_adapter_meta: { query_shape: 'current_state.news' } })!
const rows = (text: string) => text.split('\n').filter(line => /^\| (?!area)/.test(line)).map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))

it('accounts for every entry, with the read that shows what is only counted', () => {
  for (const [area, all, listed, counted] of rows(page())) {
    // The numbers of a cell, without those inside the name of a read.
    const rest = counted!.split(';').map(part => /^\s*(\d+)/.exec(part)?.[1]).reduce((sum, count) => sum + Number(count ?? 0), 0)
    expect([area, Number(listed) + rest]).toEqual([area, Number(all)])
    if (rest) expect(counted).toMatch(/: (?:email list|current_state changes|task recent_activity|chat thread_recency|my_background_work|document enumeration)/)
  }
})

it('says what an entry is and why it stands there', () => {
  const text = page()
  expect(text).toContain('· an invoice · with a PDF')
  expect(text).toContain('Rundbrief (4 mails) `Neues`')
  expect(text).toContain('no working sync for `alt@example.com` (never synced), 2 times; not connected, newer mail is missing: `aus@example.com`. The application shows such gaps under the answer.')
  expect(text).toContain('SARA-7 `Freigeben` · accepted, waits for his release · accepted · priority low')
  expect(text).toContain('Not listed: 2 open (2 high), 2 closed.')
  expect(text).toContain('Private event · Monday 2026-12-28 13:00 Vienna · new')
  expect(text).toContain('from a mail · stored Thursday 2026-12-24 19:00 Vienna')
  expect(text).not.toContain('after the end of this period')
  expect(page({ as_of: '2026-12-26T08:00:00Z' })).toContain('What changed again after the end of this period is not in these numbers.')
})

it('keeps a sync gap visible even when the calendar copy has no matches', () => {
  const gap = 'Calendar gap: calendar has not been synced completely.'
  const output = page({ appointments: { total: 0, fresh: 0, items: [], gaps: [gap] } })
  expect(output.split(gap)).toHaveLength(2)
  expect(output).not.toContain('counts everything')
})

it('names what was not read, and never as nothing new', () => {
  const text = page({ mail: undefined, chats: undefined, closed: { mail: 'others can read this chat.' }, failed: ['chats'] })
  expect(text).toContain('Not read here: mail. Reason: others can read this chat.\nNot finished: chats. What is new there is unknown.')
  expect(rows(text).map(([area]) => area)).not.toEqual(expect.arrayContaining(['mail received']))
  expect(text).not.toMatch(/^### (?:Mail|Chats)/m)
})

it('leaves every other page to its own view', () => {
  expect(workspaceNewsMarkdown({ records: [{ news: base }], read_adapter_meta: { query_shape: 'current_state.changes_digest' } })).toBeUndefined()
})

it('gives every listed entry a number that opens it', () => {
  const found: string[] = []
  JSON.stringify(base, (key, value) => { if (key === 'ref' && !/^T\d/.test(value)) found.push(value); return value })
  const result = { records: [{ news: base }], provenance: { source_refs: found }, read_adapter_meta: { query_shape: 'current_state.news', limitations: [], source_refs: found } }
  const choices = createCitationChoices(), text = generalMarkdown(result, result, {}, choices.headings(workspaceReadRecordSources({ result }, 'Europe/Vienna')))!
  expect(choices.selections.flatMap(row => row?.entity_id ?? []).sort()).toEqual([...found].sort())
  expect(text).toMatch(/- \[\d+\] SARA-7 `Freigeben`/)
  expect(text).not.toMatch(/email_message:|atomic_unit:|calendar_event:|chat_thread:|task:0|[{]"ref/)
})

it('is cleared for other domains only as the page about everything', () => {
  const read = { domain: 'current_state', read_mode: 'changes_digest' }
  expect(readsOtherDomains(read)).toBe(true)
  expect([{ ...read, stores: ['development'] }, { ...read, continuation_token: 'x' }, { ...read, read_mode: 'changes' }].map(readsOtherDomains)).toEqual([false, false, false])
})

it('keeps task exclusions and the risk assessment of the displayed bulk mail', () => {
  const subject = 'Long subject '.repeat(9) + 'last word'
  const output = page({
    tasks: { total: 0, closed_to_ai: 3, development: 0, test: 0, boards: [] },
    mail: { ...base.mail!, bulk: { total: 1, mails: 1, items: [{ subject, fraud: true }] } },
  })
  expect(output).toContain('3 tasks of this workspace, open or done, are closed to AI')
  expect(output).toContain('last word` judged as fraud or phishing')
})
