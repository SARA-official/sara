import { expect, it } from 'vitest'
import { createCitationChoices } from '../session/knowledgeCitations'
import { chatRecordsMarkdown, FIND_AGAIN } from '../start/chatRecords'
import { presentDocumentReadLinks } from '../tools/executor/references'
import { workspaceReadBatchSchema } from '../tools/schemas'
import { chatToolModelView } from './chatToolModelView'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const binding = (n: number, kind: string, path: string) => ({ tenantId: id(90), actorId: id(80), runId: id(91), turnId: id(92), id: id(n), kind, canonical_ref: kind + ':' + id(n), handle: 'record_' + kind + '_' + n, read: false, source_tool: 'x', paths: [path] })
const references = (...bindings: object[]) => ({ schema: 'sara.record-change-references.v1', bindings, omitted: 0, recovery: 'Read again.' })
const created = { action_log_id: id(20), status: 'success', execution: { status: 'executed', mutation_count: 1 }, task_create_postconditions: { created: true, assignment_persisted: true }, task_destination: { label: 'Nicht zugewiesen', url: '/tasks?board=none' },
  task: { id: id(1), assignee_user_profile_id: id(80), assigned_agent_id: null, board_id: null, hat_id: id(30), tenant_id: id(90), opened_by_label: 'Ada', title: '[TEST] Probe', status: 'todo', status_group: 'todo', status_label: 'To do', control_state: 'active', priority: 'medium', subtask_total: 0, due_date: null, created_at: '2026-12-25T09:47:29.098Z' },
  what: null, record_change_references: references(binding(1, 'task', '/task/id'), binding(80, 'user_profile', '/task/assignee_user_profile_id')) }
const show = (operation: string, receipt: object, input: object, cite = createCitationChoices().headings([])) => chatToolModelView('execute', { operation, arguments: input }, JSON.stringify(receipt), true, undefined, cite)

it('answers with the sign of the record, what was stored and how to link it, never with a stand-in', () => {
  const choices = createCitationChoices(), text = show('task_create', created, { title: '[TEST] Probe' }, choices.headings([]))
  expect(text).toBe('## `task_create` done · Task 1 `[TEST] Probe`\nassigned to the user · on no board · status todo · priority medium · created at Friday 2026-12-25 10:47 Vienna\n' +
    'To open or change it use "Task 1" where its reference or ID is asked for. In the answer link it as [its title](Task_1). The sign itself tells the user nothing.')
  expect(choices.resolve({ task_id: 'Task 1', task_ids: ['Task 1'], record_ref: 'Task 1' })).toEqual({ task_id: id(1), task_ids: [id(1)], record_ref: 'task:' + id(1) })
  // The link leads to the record, and a sign that names nothing leaves only its words.
  const input = { tenantId: id(90), userId: id(80), toolName: 'chat_message_create', payload: {}, referenceStore: { recordHref: choices.href } } as never
  expect(presentDocumentReadLinks(input, 'Done: [Probe](Task_1), [other](Task_9), [web](https://example.com/Task_1).').text).toBe('Done: [Probe](/tasks?task=' + id(1) + '), other, [web](https://example.com/Task_1).')
})

it('says of every kind of change what the user can use, and nothing of the server', () => {
  const draft = show('email_draft_create', { state: 'created', saved: true, sent: false, action_log_id: id(20), draft_id: id(2), draft_version: 1, draft_ref: 'outbound_draft:' + id(2), subject: 'Offer', send_requires_owner_click: true,
    composition: { prompt_id: 'p:sha256:' + 'a'.repeat(64) }, mail_compose: { draft_id: id(2), subject: 'Offer', body_text: 'Dear Ada,\nhere it is.', to_addrs: [{ email: 'ada@example.com' }], cc_addrs: [] }, provider_draft: { id: 'AAMk', account_email: 'me@example.com' } }, {})
  for (const part of ['done · Outbound draft 1 `Offer`', 'sent no', 'send requires owner click yes', 'me@example.com', 'ada@example.com', '> Dear Ada,\n> here it is.', 'name the title']) expect(draft).toContain(part)
  expect(show('email_draft_create', { state: 'updated', message: 'Updated existing draft ' + id(2) + ' to version 3.', draft_ref: 'outbound_draft:' + id(2), mail_compose: { subject: 'AW: Offer', body_text: 'Hello' } }, {}))
    .toMatch(/^## `email_draft_create` done · Outbound draft 1 `AW: Offer`\n[^]*Updated existing draft to version 3\./)
  const contact = show('crm_contact_update', { status: 'updated', contact_id: id(3), record_ref: 'contact:' + id(3), state_after: { contact: { id: id(3), record_version: 2, first_name: 'Ada', last_name: 'Lovelace', channels: [{ id: id(40), type: 'email', value: 'ada@example.com', normalized_value: 'ada@example.com', primary: true }] } },
    outcome: 'executed', display_labels: { en: { operation: 'Contact' } }, record_change_references: references(binding(3, 'contact', '/contact_id')) }, {})
  for (const part of ['done · Contact 1 `Ada Lovelace`', 'ada@example.com', '(Contact_1)']) expect(contact).toContain(part)
  const event = show('calendar_event_create', { status: 'success', provider_write_succeeded: true, projection_sync: { success: false, synced_count: 1, errors: ['The projection could not be confirmed.'] }, event: { provider: 'microsoft', provider_event_id: 'AAMk', status: 'confirmed' } }, { title: 'Dinner' })
  expect(event).toContain('The projection could not be confirmed.')
  expect(show('task_status_move', { status: 'success', task: { id: id(1), title: 'A', status: 'done' }, changed_fields: [{ field: 'status', from: 'in_progress', to: 'done' }, { field: 'due_date', from: null, to: '2026-12-30' }] }, {}))
    .toContain('\nChanged\n- status: in progress → done\n- due date: empty → ')
  expect(show('task_status_move', { status: 'success', tasks: [{ id: id(1), title: 'A' }, { id: id(2), title: 'B' }], changed_fields: [{ record: 'A', field: 'status', from: 'todo', to: 'done' }, { record: 'B', field: 'status', from: 'in_progress', to: 'done' }] }, {}))
    .toContain('- `A` status: todo → done\n- `B` status: in progress → done')
  expect(show('task_delete', { status: 'deleted', task_id: id(1), record_ref: 'task:' + id(1) }, {})).toBe('## `task_delete` done')
  expect(show('task_status_move', { status: 'success', tasks: [{ id: id(1), title: 'A', status: 'done' }, { id: id(2), title: 'B', status: 'done' }] }, {})).toMatch(/Task 1[^]*Task 2/)
  expect(show('artifact_create', { schema: 'sara.artifact-receipt.v1', receipt: { artifact_ref: 'art_6savnvf7k5dmjggfa844er', revision_ref: id(5), state: 'rendering', outputs: [{ format: 'docx', state: 'rendering', output_ref: id(6) }] } }, { title: 'Report' })).toMatch(/Artifact 1 `Report`[^]*use "Artifact 1" where its reference or ID is asked for, and "Revision 1" as revision_ref\./)
  for (const text of [draft, contact, event]) expect(text).not.toMatch(/00000000-|record_[a-z]+_\d|broker_|sha256|AAMk|\{"/)
})

it('keeps the records of earlier turns within reach under their own signs', () => {
  const at = new Date('2026-12-25T09:47:29Z'), receipt = (operation: string, value: object, input = {}) => ({ operation, receipt: JSON.stringify(value), input, at })
  const earlier = [receipt('task_create', created), receipt('note_create', { status: 'success', note: { id: id(4), title: 'Plan' } }), receipt('task_create', { task: { id: id(5), title: 'Second' } }), receipt('task_status_move', { status: 'success', task: { id: id(5), title: 'Second' } })]
  // All of these may be named, except the ones given.
  const but = (...closed: string[]) => new Map<string, string | undefined>([['task', 1], ['task', 5], ['note', 4], ['company', 6], ['email_message', 7], ...Array.from({ length: 40 }, (_, n) => ['company', 100 + n] as const)]
    .map(([kind, n]) => kind + ':' + id(n as number)).filter(ref => !closed.includes(ref)).map(ref => [ref, undefined] as const))
  const { refs, markdown } = chatRecordsMarkdown(earlier, [], but())
  expect(markdown).toContain('- Task 1 `[TEST] Probe` · `task_create Friday 2026-12-25 10:47 Vienna`\n- Note 1 `Plan`')
  expect(markdown).toMatch(/- Task 2 `Second` · `task_create [^`]+`, `task_status_move [^`]+`$/)
  expect(markdown).not.toMatch(/00000000-/)
  expect(createCitationChoices(null, refs).resolve({ task_id: 'Task 2', note_id: 'Note 1' })).toEqual({ task_id: id(5), note_id: id(4) })
  // A record that was removed or closed to AI is not listed, and no other sign moves.
  const later = chatRecordsMarkdown([...earlier, receipt('task_delete', { status: 'deleted', record_ref: 'task:' + id(1) })], [], but('note:' + id(4)))
  expect(later.refs).toEqual(refs)
  expect(later.markdown).toContain('- Task 2 `Second`'); expect(later.markdown).not.toMatch(/Task 1|Note 1/)
  // What an earlier answer named is there, too. What this start lists under a number stands only there.
  const named = [{ ref: 'company:' + id(6), title: 'Acme', at: new Date('2026-12-25T09:00:00Z') }, { ref: 'email_message:' + id(7), title: 'Offer', at }, { ref: 'note:' + id(4), title: 'Old title', at }]
  const all = chatRecordsMarkdown(earlier, named, but(), new Set(['email_message:' + id(7)]))
  expect(all.refs[0]).toBe('company:' + id(6)); expect(all.refs).toHaveLength(5)
  expect(all.markdown).toContain('- Company 1 `Acme` · named in the answer of Friday 2026-12-25 10:00 Vienna')
  expect(all.markdown).toContain('- Note 1 `Plan` · `note_create'); expect(all.markdown).not.toContain('Offer')
  // A long chat lists what it changed and the newest named ones. The rest stands as a number with a way.
  const long = chatRecordsMarkdown(earlier, Array.from({ length: 40 }, (_, n) => ({ ref: 'company:' + id(100 + n), title: 'Company ' + n, at: new Date(Date.UTC(2026, 11, 20, 0, n)) })), but())
  expect(long.markdown).toContain('- Task 1 `[TEST] Probe`'); expect(long.markdown).toContain('- Company 40 `Company 39`'); expect(long.markdown).not.toContain('`Company 9`')
  expect(long.markdown).toContain('\n10 more records that older answers named are not listed: 10 companies.\nIf the user means one of them, one workspace_read finds it')
  expect(long.markdown).toContain('  - companies: domain=company, read_mode=list, answer_contract=list, query="<word>"')
  // Every way it names is a request the reader takes, all kinds in one call.
  const reads = JSON.parse(JSON.stringify(Object.values(FIND_AGAIN).map(({ read }) => read)).replaceAll('<word>', 'Offer').replaceAll('<from>', '2026-12-01T00:00:00+01:00').replaceAll('<to>', '2026-12-31T00:00:00+01:00')) as object[]
  for (const read of reads) expect(workspaceReadBatchSchema.safeParse({ reads: [read] }).error?.issues ?? [], JSON.stringify(read)).toEqual([])
  expect(workspaceReadBatchSchema.safeParse({ reads: reads.slice(0, 5) }).success).toBe(true)
  // What the check did not confirm is not named, whatever kind it is. A private event keeps its sign, not its title.
  const event = 'calendar_event:' + id(9), draft = 'outbound_draft:' + id(8)
  const secret = chatRecordsMarkdown([receipt('email_draft_create', { draft_ref: draft, subject: 'Notice' })], [{ ref: event, title: 'Doctor', at }], new Map([[event, 'Private event']]))
  expect(secret.markdown).toContain('- Calendar event 1 `Private event` · named'); expect(secret.markdown).not.toMatch(/Doctor|Notice|Outbound/)
  expect(chatRecordsMarkdown(earlier, named, new Map()).markdown).toBe('')
  expect(chatRecordsMarkdown([receipt('task_create', { status: 'success' })], [], but())).toEqual({ refs: [], markdown: '' })
})

it('names the stored values of a new company and project, and the note that was created with the company', () => {
  const company = show('company_create', { status: 'created', company_id: id(6), record_ref: 'company:' + id(6), also_created: 'the empty note "Probewerk — Master plan"',
    state_after: { company: { name: 'Probewerk', website: 'https://probewerk.example', industry: 'Holzbau', size: null } } }, {})
  for (const part of ['Company 1 `Probewerk`', 'website', 'probewerk.example', 'industry Holzbau', 'the empty note "Probewerk — Master plan"']) expect(company).toContain(part)
  const project = show('initiative_create', { status: 'created', initiative_id: id(7), record_ref: 'initiative:' + id(7), state_after: { name: 'Hafen', definition: 'Neuer Steg', status: 'active' } }, {})
  for (const part of ['`Hafen`', 'Neuer Steg', 'status active']) expect(project).toContain(part)
})
