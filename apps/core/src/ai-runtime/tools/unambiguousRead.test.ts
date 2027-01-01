import { expect, it } from 'vitest'
import { workspaceReadSingleSchema } from '../../ai-employees/canonical/tools/schemas'
import { normalizeToolArguments } from './ToolCallNormalizer'
import { unambiguousRead } from './unambiguousRead'

const mail = { domain: 'email', answer_contract: 'research' }, person = [{ name: 'Nora', role: 'any' }]
const unit = '00000000-0000-4000-8000-000000000001'

// Each of these was sent by SARA and refused, with one round lost.
it.each([
  ['opened mails as a list', { domain: 'email', read_mode: 'detail', answer_contract: 'list', record_refs: ['email_message:' + unit] }, { answer_contract: 'fact' }],
  ['the contract as mode', { ...mail, read_mode: 'research', participants: person, question: 'Was ist offen?' }, { read_mode: 'list' }],
  ['all mails of a person', { ...mail, read_mode: 'list', participants: person }, { answer_contract: 'list' }],
  ['a list inside topic_terms', { ...mail, read_mode: 'list', topic_terms: [['issues', '222'], 'SARA-222'] }, { topic_terms: ['issues 222', 'SARA-222'] }],
  ['a chat search by words', { domain: 'chat', read_mode: 'topic_search', answer_contract: 'research', topic_terms: [['SARA-222']] }, { topic_terms: ['SARA-222'], question: 'SARA-222' }],
  ['a card with a type', { domain: 'knowledge', read_mode: 'object', answer_contract: 'fact', category: 'dev', object_type: 'initiative', record_ref: 'dev_card:1.110' }, { object_type: undefined }],
  ['a card as a detail', { domain: 'knowledge', read_mode: 'detail', answer_contract: 'fact', record_ref: 'dev_card:21.34' }, { read_mode: 'object', category: 'dev' }],
  ['a contact by name', { domain: 'contact', read_mode: 'detail', answer_contract: 'list', record_ref: 'Nora Sonntag' }, { read_mode: 'list', name: 'Nora Sonntag', record_ref: undefined }],
  ['a total of recorded use', { domain: 'activity', read_mode: 'daily_metrics', answer_contract: 'aggregate', date_range: { from: '2026-12-11T00:00:00+01:00', to: '2026-12-25T00:00:00+01:00' } }, { answer_contract: 'list' }],
  ['a file by its bare name', { domain: 'document', read_mode: 'enumeration', answer_contract: 'list', selectors: ['Angebot.pdf', { selector_type: 'text_contains', name: 'Angebot' }] },
    { selectors: [{ selector_type: 'filename_or_title', text: 'Angebot.pdf' }, { selector_type: 'text_contains', text: 'Angebot' }] }],
])('runs a clear read in another form and says so: %s', (_case, read, changed) => {
  const repairs: { kind: string; detail: string }[] = []
  const result = normalizeToolArguments('workspace_read', read, workspaceReadSingleSchema, repairs, [], { readOnly: true }) as Record<string, unknown>
  expect(result).toMatchObject(Object.fromEntries(Object.entries({ ...read, ...changed }).filter(([, value]) => value !== undefined)))
  for (const [key, value] of Object.entries(changed)) if (value === undefined) expect(result).not.toHaveProperty(key)
  expect(workspaceReadSingleSchema.safeParse(result).success).toBe(true)
  expect(repairs.length).toBeGreaterThan(0)
  expect(repairs.every(repair => /^angepasst: \S/.test(repair.detail))).toBe(true)
  // The next page of the read is recognised by the same corrected selectors.
  expect(unambiguousRead(result).repairs).toEqual([])
})

it.each([
  { domain: 'email', read_mode: 'detail', answer_contract: 'fact', record_ref: 'email_message:' + unit },
  { ...mail, read_mode: 'list', participants: person, question: 'Was ist offen?' }, { ...mail, read_mode: 'list' },
  { domain: 'email', read_mode: 'research', answer_contract: 'research', record_ref: 'email_message:' + unit },
  { domain: 'contact', read_mode: 'detail', answer_contract: 'fact', record_ref: 'person:' + unit }, { domain: 'contact', read_mode: 'detail', answer_contract: 'fact', record_ref: 'Person 1' },
  { domain: 'contact', read_mode: 'detail', answer_contract: 'relationship', record_ref: 'person:' + unit }, { domain: 'contact', read_mode: 'detail', answer_contract: 'fact', record_ref: '[8]' },
  { domain: 'knowledge', read_mode: 'object', answer_contract: 'fact', category: 'dev', record_ref: 'dev_card:1.110' },
  { domain: 'knowledge', read_mode: 'object', answer_contract: 'fact', object_type: 'contact', name: 'Nora' },
  { domain: 'chat', read_mode: 'topic_search', answer_contract: 'research' }, { domain: 'document', read_mode: 'enumeration', answer_contract: 'list', selectors: [{ selector_type: 'contact', name: 'Nora' }] },
])('leaves a valid read and an unclear one as they are: %j', read => {
  expect(unambiguousRead(read)).toEqual({ read, repairs: [] })
})

it.each([
  { domain: 'chat', answer_contract: 'fact', read_mode: 'transcript', record_ref: 'chat_read_result:before:part:9' },
  { domain: 'current_state', answer_contract: 'list', read_mode: 'changes', record_ref: 'chat_read_result:before:list', stores: ['knowledge'] },
  { domain: 'email', label: 'chat_read_result:before', question: 'what was opened?', read_mode: 'list', answer_contract: 'research' },
  { domain: 'knowledge', record_ref: 'chat_read_result:before', question: 'what was opened?', read_mode: 'search', answer_contract: 'fact' },
])('opens an address of the compacted chat whatever domain stands beside it: %o', read => {
  const result = normalizeToolArguments('workspace_read', read, workspaceReadSingleSchema, [], [], { readOnly: true }) as Record<string, unknown>
  expect(result.domain).toBe('knowledge')
  expect(result.record_ref).toMatch(/^chat_read_result:before:(part:9|list|search)$/)
  expect(workspaceReadSingleSchema.safeParse(result).success).toBe(true)
})

it('leaves a further page of a chat search without a question of its own, and the reader takes it', () => {
  const next = { domain: 'chat', read_mode: 'topic_search', answer_contract: 'list', topic_terms: ['Mara Lektorat'], page: 'next' }
  expect(unambiguousRead(next)).toEqual({ read: next, repairs: [] })
  const result = normalizeToolArguments('workspace_read', next, workspaceReadSingleSchema, [], [], { readOnly: true }) as Record<string, unknown>
  expect(result.question).toBeUndefined()
  expect(workspaceReadSingleSchema.safeParse(result).success).toBe(true)
})
