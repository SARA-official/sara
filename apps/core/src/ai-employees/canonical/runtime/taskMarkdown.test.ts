import { expect, it } from 'vitest'
import { TaskReadAdapter } from '../../../services/read-adapters/TaskReadAdapter'
import { createCitationChoices } from '../session/knowledgeCitations'
import { generalMarkdown, shapedMarkdown } from './readPageMarkdown'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const task = (n: number, title: string, extra = {}) => ({ ref: 'task:' + id(n), title, status: 'todo', priority: 'urgent', board_ref: null, ...extra })
// The sentences of the real gateway. The adapter adds its own.
const gateway = ['This read covered tasks in status todo, in_progress; a task in any other status is outside it and its absence here says nothing about it.',
  'Ordered by urgency (urgent, high, medium, low), then by due date.', 'Task records are returned at preview level: the title is cut to 160 characters, next_action to 200 and blocked_reason to 120, and the description and definition_of_done text was not returned at all. read_mode=detail on a record_ref returns the first 400 characters of both.',
  'Association ref/name pairs are explicit: a null ref means no assignment.', 'Soft-deleted tasks are outside every task read, and this read discloses nothing about them.']
async function read(records: Record<string, unknown>[], input = {}, more: string[] = [], extra = {}) {
  const page = async () => ({ records, source_refs: records.map(row => String(row.ref)), examined_count: records.length, returned_count: records.length, has_more: false,
    predicate_exhausted: true, negative_claims_allowed: true, urgent_count: records.length, high_count: 0, total_count: records.length, resolution: null,
    limitations: [...gateway, ...more], continuation: { supported: true, token: null }, ...extra })
  const result = await new TaskReadAdapter({ openEnumeration: page, dueScan: page, recentActivity: page, directLookup: page } as never)
    .read({ domain: 'task', readMode: 'open_enumeration', answerContract: 'list', tenantId: id(90), userId: id(91), ...input } as never)
  return { records: result.records, coverage: result.meta.coverage, read_adapter_meta: result.meta } as Record<string, unknown>
}

it('says what a list of tasks covers in its first line and repeats no rule of the tool', async () => {
  const text = shapedMarkdown(await read([task(1, 'Pay the invoice')]))!
  expect(text).toContain('1 of 1 matching entries on this page · urgent 1 · high 0 · total 1 · states read: offen, in Arbeit · no further page')
  expect(text).toContain('Development commitments are not among them.')
  // Without this sentence a task looks as if it had no description.
  expect(text).toContain('Descriptions are not shown here. To read one, open its task with read_mode detail.')
  expect(text).not.toMatch(/CALENDAR|Answer now|zeig alle|TASK|State all three|preview level|coverage\.|Soft-deleted/)
  expect(text.length).toBeLessThan(600)
})

it('keeps every limit that changes what the list means', async () => {
  const text = shapedMarkdown(await read([task(1, 'Pay')], { assignee: { me: true }, filters: { priority: ['urgent'] } },
    ['Tasks without a due date are outside this scan by definition: 4 task(s) in status todo matching the same filters.', '3 proposal(s) waiting in the inbox (Eingang) of a project are not open work.',
      'The named person did not resolve to exactly one identity, so no task set was read.', 'A sentence nobody has worded yet.'], { collapsed_test_count: 2 }))!
  for (const part of ['Only tasks assigned to this person.', 'Only tasks of the requested priorities.', '4 tasks without a due date also match', '3 proposals in project inboxes are not counted',
    'did not resolve to exactly one identity', 'A sentence nobody has worded yet.', '2 test tasks are left out.']) expect(text).toContain(part)
  const empty = await read([], { filters: { query: 'Solvik' } })
  const none = shapedMarkdown(empty) ?? generalMarkdown(empty, empty, { domain: 'task', read_mode: 'open_enumeration' })!
  expect(none).toContain('Tasks, states read: offen, in Arbeit. Any other state is outside this read.')
  expect(none).not.toMatch(/CALENDAR|zeig alle|State all three/)
})

it('says why a search returned a task, and says the same notes once in a turn', async () => {
  const cite = createCitationChoices().headings([[1, 'Kontakte'], [2, 'Solvik anrufen'], [3, 'Angebot']].map(([n, title]) => ({ tool: 'workspace_read', purpose: 'result',
    title, entity_type: 'task', entity_id: 'task:' + id(n as number), evidence_ids: ['task:' + id(n as number)] })) as never)
  const page = await read([task(1, 'Kontakte', { match: { in: 'description', passage: '… Termin mit Solvik am Montag …' } }),
    task(2, 'Solvik anrufen', { match: { in: 'title' } }), task(3, 'Angebot', { match: { in: 'board' } })], { filters: { query: 'Solvik' } })
  const text = shapedMarkdown(page, cite)!
  expect(text).toContain('### [1] `Kontakte`\n')
  expect(text).toContain('Found in the description: `… Termin mit Solvik am Montag …`')
  expect(text).toContain('Found in the board name')
  expect(text.match(/Found in/g)).toHaveLength(2)
  const inside = shapedMarkdown(await read([task(1, 'Business Angebot', { match: { in: 'title', inside_word: true } }),
    task(2, 'Offen', { match: { in: 'description', passage: '… wegen eines Fehlers …', inside_word: true } })], { filters: { query: 'Nora' } }))!
  expect(inside).toContain('Found in the title, only inside a longer word')
  expect(inside).toContain('Found in the description, only inside a longer word: `… wegen eines Fehlers …`')
  expect(shapedMarkdown(page, cite)).toContain('The notes stated once above apply to this read as well.')
})
