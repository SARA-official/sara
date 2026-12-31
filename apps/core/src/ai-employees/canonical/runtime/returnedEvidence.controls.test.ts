import { describe, expect, it } from 'vitest'
import { workspaceRecordSourceTitle } from '@sara/contracts'
import { createCitationChoices, type CitationHeading } from '../session/knowledgeCitations'
import { chatToolModelView } from './chatToolModelView'
import { rememberChatPaths, resolveChatPath, threadPath } from '../tools/executor/chatPaths'
import type { CanonicalAgentToolReferenceStore } from '../tools/executor/references'

const id = '00000000-0000-4000-8000-000000000001'
const thread = { ref: 'chat_thread:' + id, title: 'Topic A', message_count: 7, created_at: '2026-03-01T11:00:00.001Z',
  updated_at: '2026-03-02T09:00:00.001Z', current_mode: 'standard', is_archived: false, test_material: true }
const contact = { ref: 'person:' + id, record_version: 11, display_name: 'Contact A',
  emails: ['a@example.invalid','b@example.invalid'], primary_email: 'b@example.invalid', company: 'Company' }
function page(item: typeof thread | typeof contact) {
  const sources = [item.ref]
  const chat = item === thread
  return { status: chat ? 'partial' : 'complete', items: [item],
    read_adapter_meta: { query_shape: chat ? 'chat.thread_recency' : 'contact.list', source_refs: sources,
      limitations: ['Recorded limit'] }, provenance: { source_refs: sources }, total: chat ? null : 1,
    coverage: { returned_count: 1, examined_count: 2, omitted_count: 1, absence_proven: false, has_more: chat },
    source: { refs: sources, limitations: ['Recorded limit'] }, limitations: ['Recorded limit'],
    freshness: { source_mode: 'live', status: 'fresh', fetched_at: '2026-03-04T20:01:00Z' },
    complete: !chat, nextCursor: chat ? 'private-position' : null }
}
function show(value: ReturnType<typeof page>, fromHost = true, cite?: CitationHeading) {
  const entity = value.read_adapter_meta.query_shape === 'contact.list' ? 'contact' : 'chat'
  const read = { call: 1, operation: 'workspace_read', rows: 1, complete: value.complete, nextCursor: value.nextCursor,
    workspaceScope: { entity, selectors: { domain: entity, read_mode: entity === 'contact' ? 'list' : 'thread_recency' } } }
  return chatToolModelView('code.run', {}, JSON.stringify({ operation: 'code.run',
    pageCalls: fromHost ? [{ label: null, call: 1 }] : null, reads: [read],
    delivery_coverage: { complete_for_request: value.complete }, result: { result: value } }), true, undefined, cite)
}
describe('bounded SDK results in program reports', () => {
  it('keeps the exact registered path, test status, time and size of recent threads', () => {
    const current = page(thread), label = threadPath(thread)!
    const store = {} as CanonicalAgentToolReferenceStore
    const principal = { tenantId: 't', userId: 'u', runtime: { runId: 'r' } }
    rememberChatPaths(store, principal, { ...current, records: current.items })
    const text = show(current)
    expect(resolveChatPath(store, principal, label)).toBe(thread.ref)
    for (const word of [thread.title, 'last changed 2026-03-02 10:00', label, ' · test', '7 messages', '1 conversations shown, 1 left',
      'nextCursor="previous"', 'Recorded limit']) expect(text).toContain(word)
    expect(text).not.toMatch(/broker_|chat_thread:|private-position|read_adapter_meta/)
  })
  it('delivers the authorized original and its notice through data.query, withholding any unbound list', () => {
    for (const item of [thread, contact]) {
      const original = page(item)
      const showQuery = (source_refs: string[]) => chatToolModelView('code.run', {}, JSON.stringify({
        operation: 'code.run', pageCalls: [{ label: null, call: 1 }],
        reads: [{ call: 1, operation: 'data.query', rows: 1, complete: original.complete, nextCursor: original.nextCursor }],
        delivery_coverage: { complete_for_request: original.complete }, result: { result: { ...original,
          provenance: { source_refs }, coverage: { returned: 1, examined: 2, omitted: 1 }, limitations: ['Returned the full authorized rows.'] } },
      }))
      const text = showQuery([item.ref])
      expect(text).toContain(item === thread ? thread.title : contact.display_name)
      expect(text).toContain('Returned the full authorized rows.')
      expect(showQuery([])).not.toMatch(/Topic A|Contact A|example.invalid/)
    }
  })
  it('shows all contact metadata with the original limitations, no invented object read or source address', () => {
    const text = show(page(contact))
    for (const word of [contact.display_name, ...contact.emails, contact.company, 'primary', 'Recorded limit', '2026-03-04T20:01:00Z']) expect(text).toContain(word)
    expect(text).not.toMatch(/broker_|person:|record_version|record_ref|nextCursor|read_adapter_meta/)
  })
  it('numbers a contact found by a program like in every other list, so that it can be opened', () => {
    const choices = createCitationChoices(), title = workspaceRecordSourceTitle(contact)
    const cite = choices.headings([{ tool: 'workspace_read', purpose: 'result', title, entity_type: 'person', entity_id: contact.ref, evidence_ids: [contact.ref] }] as never)
    expect(show(page(contact), true, cite)).toContain('### [1] `Contact A`')
    expect(choices.resolve({ domain: 'contact', record_ref: '[1]' })).toEqual({ domain: 'contact', record_ref: contact.ref })
  })
  it('does not disclose unsupported rows or offer a fabricated selector on missing host or provenance', () => {
    for (const item of [thread, contact]) {
      const bad = { ...page(item), provenance: { source_refs: [] } }
      for (const text of [show(bad), show(page(item), false)]) {
        expect(text).toMatch(/unavailable/i)
        expect(text).not.toMatch(/Topic A|Contact A|example.invalid|Chat 2026|broker_|person:|chat_thread:|private-position|read_adapter_meta/)
      }
    }
  })
  it('preserves program values separately from authorized read status on a rejected branch', () => {
    const mixed = { operation:'code.run', pageCalls:null, reads:[
      { call:1, operation:'workspace_read', complete:false, rows:1, nextCursor:'hidden',
        workspaceScope:{entity:'knowledge', selectors:{domain:'knowledge',read_mode:'search',question:'diagnostics'}} },
      { call:2, operation:'workspace_read', complete:false, rows:null, reason:'source_not_authorized',
        workspaceScope:{entity:'knowledge', selectors:{domain:'knowledge',read_mode:'object',record_ref:'hidden-object'}} },
    ], delivery_coverage:{complete_for_request:false}, result:{incomplete:true, reasons:['incomplete_read'], result:[
      {status:'fulfilled',value:{items:[{title:'Title',value:'Example text',observed_at:'then',recorded_at:'later'}],
        source:{titles:['Title'],limitations:['not exhaustive']},complete:false,total:null,
        coverage:{shown:1,has_more:true,absence_proven:false},nextCursor:'guest-position'}},
      {status:'rejected',reason:{code:'SDK_SOURCE_NOT_AUTHORIZED'}}]}}
    const text = chatToolModelView('code.run',{},JSON.stringify(mixed))
    for (const item of ['not source originals','Example text','not exhaustive','diagnostics','SDK_SOURCE_NOT_AUTHORIZED']) expect(text).toContain(item)
    expect(text).not.toMatch(/# Reads in this program|## Knowledge evidence|hidden-object|record_ref|guest-position|broker_/)
    const echoed = JSON.stringify(mixed)
      .replaceAll('"Title"', '"Title broker_reference_20 echoPosition"')
      .replace('"hidden"', '"echoPosition"')
      .replace('"Example text"', '"Example text", "qualification": "broker_chat_thread_42 guest-position"')
      .replace('"SDK_SOURCE_NOT_AUTHORIZED"', '"SDK_SOURCE_NOT_AUTHORIZED broker_reference_9 echoPosition"')
    const safe = chatToolModelView('code.run', {}, echoed)
    expect(safe).toContain('Example text')
    expect(safe).toContain('SDK_SOURCE_NOT_AUTHORIZED')
    expect(safe).not.toMatch(/broker_|echoPosition|guest-position/)
    const example = JSON.stringify(mixed).replace('"Example text"',
      JSON.stringify('An example: {"read_adapter_meta":{"query_shape":"contact.list"}}'))
    expect(chatToolModelView('code.run', {}, example)).toContain('An example')
  })
})
