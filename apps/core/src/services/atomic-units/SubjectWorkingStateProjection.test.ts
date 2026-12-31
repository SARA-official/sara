import { expect, it, vi } from 'vitest'
import { exposedToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import { questionPackageDeliveries } from '../chat/ChatQuestionContextPackage'
import { projectWorkingState, workingStateForRecipient } from './SubjectWorkingStateProjection'

vi.mock('../../config/env', () => ({ env: {} }))

const subject = {
  object_type: 'company' as const, object_id: '40000000-0000-4000-8000-000000000001',
  object_ref_id: '40000000-0000-4000-8000-000000000002', display_name: 'Example',
}
const instant = '2026-12-15T03:00:00.000Z'
const heads = Array.from({ length: 10 }, (_, i) => ({
  ref: 'atomic_unit:' + i, version: String(i + 1), created_at: instant,
}))
const records = heads.map(({ ref }, i) => ({
  ref, current: { ref }, status: 'active', source_state: 'active', observed_at: instant,
  value: { type: 'string', value: 'Statement ' + i }, label_key: 'fact', authority_class: 'user_explicit',
  sources: [{ source_ref: 'chat_message:' + i }, { source_ref: 'email_message:' + i }],
}))

function expectReadPath(markdown: string, type: string, count: number) {
  const command = markdown.match(/^(.+) statements, (.+) shown, read more with workspace_read\((.+)\)$/m)
  expect(command?.slice(1, 3)).toEqual([String(count), String(count)])
  expect(exposedToolSchemas.workspace_read.parse(JSON.parse(command![3]!))).toEqual({
    domain: 'knowledge', read_mode: 'object', answer_contract: 'list',
    subject: { type, id: subject.object_id },
  })
  expect(markdown).toContain('Absence from this view does not establish nonexistence.')
}

it('rebuilds every current statement with its date, source and version, excluding obsolete and unavailable values', () => {
  const input = [
    ...records.slice(0, 6),
    { ...records[6], current: { ref: heads[0]!.ref } },
    { ...records[7], lifecycle_notice: true },
    { ...records[8], source_state: 'inactive' },
    { ...records[9], status: 'expired' },
  ]
  const builtAt = '2026-12-15T04:30:00.000Z'
  const state = projectWorkingState(subject, builtAt, heads, input)
  expect(state.rows).toEqual(heads.slice(0, 6).map((head, i) => ({
    ...head, observedAt: instant, label: 'fact', authority: 'user_explicit', text: 'Statement ' + i,
    sources: ['chat_message:' + i, 'email_message:' + i],
  })))
  expectReadPath(state.markdown, 'company', 6)
  expect(state.markdown).toContain('Built 2026-12-15 05:30:00 Vienna')
  expect(state.markdown).toContain('- 2026-12-15 04:00:00 Vienna · fact')
  expect(state.markdown).toContain('version 6 (atomic_unit:5) · sources: chat_message:5, email_message:5')
  expect(projectWorkingState(subject, builtAt, heads, input.reverse())).toEqual(state)
})

it.each(['contact', 'company', 'initiative'] as const)('keeps the %s read path after correction and withdrawal', type => {
  const target = { ...subject, object_type: type }
  const corrected = [
    { ...records[0], current: { ref: heads[3]!.ref } },
    ...records.slice(1, 4),
  ]
  const state = projectWorkingState(target, instant, heads, corrected)
  expectReadPath(state.markdown, type, 3)
  expect(state.markdown).not.toContain('Statement 0')
  expect(state.markdown).toContain('Statement 3')

  const withdrawn = corrected.map(record => ({ ...record, source_state: 'inactive' }))
  const empty = projectWorkingState(target, instant, heads, withdrawn)
  expectReadPath(empty.markdown, type, 0)
  expect(empty.rows).toEqual([])
  expect(empty.markdown).not.toContain('Statement ')
})

const recipient = {
  tenantId: 'tenant', userId: 'first', memoryThreadId: 'thread', memoryReceiver: 'owner' as const,
  objectType: subject.object_type, objectId: subject.object_id,
}

it('compares only rendered versions and keeps changes arriving during the answer new for each recipient', () => {
  const initial = projectWorkingState(subject, instant, heads, records.slice(0, 1))
  const first = workingStateForRecipient(initial, recipient)
  expect(first.markdown).toContain('No previous delivered state')
  const later = projectWorkingState(subject, '2026-12-15T03:01:00Z', heads, records.slice(0, 2))
  const contact = { delivered_state: { ...first.delivery.state, delivered_at: '2026-12-15T03:02:00Z' },
    last_contact_at: new Date('2026-12-15T04:00:00Z') }
  const next = workingStateForRecipient(later, recipient, contact)
  expect(next.markdown).toContain('New since your last visit (state delivered 2026-12-15 04:02:00 Vienna)')
  expect(next.markdown).toContain('1 of 2 current readable statements are new or changed: atomic_unit:1.')
  expect(workingStateForRecipient(later, recipient, {
    ...contact, delivered_state: next.delivery.state,
  }).markdown).toContain('0 of 2')
  const second = workingStateForRecipient(later, { ...recipient, userId: 'second' }, contact)
  expect(second.markdown).toContain('1 of 2')
  expect(second.delivery.userId).toBe('second')
  expect(contact.delivered_state.versions).toEqual({ 'atomic_unit:0': '1' })
})

it('only acknowledges the visible package of the same turn and recipient', () => {
  const { delivery } = workingStateForRecipient(projectWorkingState(subject, instant, heads, records), recipient)
  const turn = { tenant_id: 'tenant', requested_by_user_id: 'first', thread_id: 'thread', id: 'turn' }
  const scope = {
    tenantId: 'tenant', threadId: 'thread', turnId: 'turn', sessionId: 'session',
    knowledge: { params: { context_mode: 'package_dynamic', context_package_version: 'version',
      knowledge_context_tokens: 100, knowledge_context_tokens_method: 'chars_div3' as const } },
    subjectDeliveries: [delivery, { ...delivery, userId: 'second' }, { ...delivery, tenantId: 'other' },
      { ...delivery, threadId: 'other' }],
  }
  expect(questionPackageDeliveries(scope, turn)).toEqual([delivery])
  expect(questionPackageDeliveries(scope, { ...turn, id: 'later' })).toEqual([])
  scope.knowledge.params.context_mode = 'legacy'
  expect(questionPackageDeliveries(scope, turn)).toEqual([])
})
