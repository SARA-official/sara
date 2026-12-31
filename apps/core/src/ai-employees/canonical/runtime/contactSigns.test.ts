// What SARA reads about a contact after a write and a lookup: the stored values, old and new, under one sign.
import { expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { createCitationChoices } from '../session/knowledgeCitations'
import type { CanonicalAgentWorkspaceSourceReference } from '../tools/executor/references'
import { chatRecordsMarkdown } from '../start/chatRecords'
import { chatToolModelView } from './chatToolModelView'

const id = '11111111-1111-4111-8111-111111111111', company = '22222222-2222-4222-8222-222222222222', link = '33333333-3333-4333-8333-333333333333'
const person = { title: 'Ada Probe', kind: 'person', entity_type: 'person', entity_id: 'person:' + id, evidence_ids: ['person:' + id], tool: 'workspace_read', purpose: 'result' } as CanonicalAgentWorkspaceSourceReference
/** `read`: the contact has been read in this turn and carries the number [1]. */
function view(operation: string, result: object, read = false) {
  const cite = createCitationChoices().headings([person])
  if (read) cite(person.title, 'person:' + id)
  return chatToolModelView('execute', { operation, arguments: { contact_id: id } }, JSON.stringify(result), true, undefined, cite)
}
const added = { status: 'updated', contact_id: id, record_ref: 'contact:' + id, channel_result: { contact_id: id, id: link, state: 'added', record_version: 2 }, state_after: { record_version: 2, channel_id: link },
  changed_fields: [{ record: 'Ada Probe', field: 'phones', from: null, to: '+43 1 0000000' }] }
const found = { id, record_version: 2, first_name: 'Ada', last_name: 'Probe', nickname: null, emails: ['ada@example.com'], phone: null, phones: ['+43 1 0000000 (Büro)'], websites: [], postal_addresses: ['Ring 1, 1010 Wien'],
  company_id: company, company_name: 'Probe GmbH', primary_company: null, companies: [{ id: company, company_link_id: link, name: 'Probe GmbH', role: 'Leitung', department: null, is_primary: true }] }

it('names the stored value of an added channel, not only that something was added', () => {
  const text = view('crm_contact_update', added)
  expect(text).toContain('## `crm_contact_update` done · Contact 1 `Ada Probe`\nChanged\n- phones: empty → +43 1 0000000\nEverything else on the contact is as before.')
  expect(text).not.toContain('channel result')
  expect(view('crm_contact_update', { ...added, changed_fields: [] })).toContain('No stored value of the contact has changed.')
})

it('shows a looked up contact with every channel, under the sign of its read', () => {
  const text = view('crm_contact_lookup_one', found, true)
  expect(text).toContain('### [1] `Ada Probe`')
  for (const part of ['emails ada@example.com', 'phones +43 1 0000000 (Büro)', 'postal addresses Ring 1, 1010 Wien', '- Company 1 · `Probe GmbH` · role `Leitung` · primary · company_link_id Contact company 1']) expect(text).toContain(part)
  expect(text).not.toMatch(/record_contact|11111111|22222222|33333333|\{"/)
  // The receipt says [1], too.
  expect(view('crm_contact_update', added, true)).toContain('done · [1] `Ada Probe`')
  expect(view('crm_contact_lookup_one', found)).toContain('### Contact 1 `Ada Probe`')
})

it('gives a contact one sign, whether a read or a write names it', () => {
  const { headings } = createCitationChoices(undefined, ['contact:' + id]), cite = headings([])
  expect([cite.handle!('contact:' + id), cite.handle!('person:' + id)]).toEqual(['Contact 1', 'Contact 1'])
  const at = new Date('2026-12-29T01:00:00Z'), receipt = { operation: 'crm_contact_update', receipt: JSON.stringify(added), input: {}, at }
  const { refs, markdown } = chatRecordsMarkdown([receipt], [{ ref: 'person:' + id, title: 'Ada Probe', at: new Date(at.getTime() + 1000) }], new Map([['contact:' + id, undefined]]))
  expect(refs).toEqual(['contact:' + id])
  expect(markdown.match(/^- /gm)).toHaveLength(1)
})
