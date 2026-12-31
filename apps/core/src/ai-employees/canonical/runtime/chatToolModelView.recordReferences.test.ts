import { describe, expect, it } from 'vitest'
import { chatReadResultHandle, chatToolModelView } from './chatToolModelView'

const contactId = '00000000-0000-4000-8000-000000000012'
const stepId = '00000000-0000-4000-8000-000000000013'
const marker = (paths: string[]) => ({ schema: 'sara.record-change-references.v1', bindings: [
  { id: contactId, canonical_ref: `contact:${contactId}`, kind: 'contact', handle: 'record_contact_1', paths },
  { id: stepId, canonical_ref: `chat_read_result_step:${stepId}`, kind: 'read_result', handle: 'record_read_result_2', paths: [''] },
], omitted: 0 })

describe('broker-held record references in the Chat model view', () => {
  it('projects a native write receipt without rewriting literal notes or the durable bytes', () => {
    const notes = `A literal source identifier ${contactId} is part of this quote.`
    const body = { status: 'success', id: contactId, first_name: 'TEST', record_version: 4, notes,
      record_change_references: marker(['/id']) }
    const raw = JSON.stringify(body)
    const actual = JSON.parse(chatToolModelView('crm_contact_update', {}, raw))
    expect(actual.id).toBe('record_contact_1')
    expect(actual.notes).toBe(notes)
    expect(actual).not.toHaveProperty('record_version')
    expect(actual).not.toHaveProperty('record_change_references')
    expect(raw).toBe(JSON.stringify(body))
  })

  it('keeps the issued read projection working when its host bindings accompany the wrapper', () => {
    const record = { id: contactId, first_name: 'TEST', record_version: 7,
      description: `Source says contact:${contactId}; leave this literal.` }
    const body = { status: 'success', records: [record], read_adapter_meta: {
      coverage: { complete_for_request: true, has_more: false, negative_claims_allowed: false },
    } }
    const raw = JSON.stringify({ status: 'success', broker_run_id: 'read-receipt', result: JSON.stringify(body),
      record_change_references: marker(['/result/@json/records/0/id']) })
    const handle = chatReadResultHandle(stepId, raw)
    const actual = JSON.parse(chatToolModelView('workspace_read', { domain: 'contact', read_mode: 'object' }, raw, true, { readHandle: handle }))
    expect(actual.projection.shortened).toBe(true)
    expect(actual.projection.full_content_available).toBe(true)
    expect(actual.projection.reopen.arguments.record_ref).toBe('record_read_result_2')
    expect(actual.records[0].id).toBe('record_contact_1')
    expect(actual.records[0].description).toBe(record.description)
    expect(actual.records[0]).not.toHaveProperty('record_version')
    expect(JSON.parse(raw).result).toBe(JSON.stringify(body))
    expect(chatReadResultHandle(stepId, raw)).toBe(handle)
  })

  it('does not project arbitrary identifiers without a host marker', () => {
    const raw = JSON.stringify({ status: 'success', id: contactId, record_version: 3, name: 'TEST' })
    expect(chatToolModelView('crm_contact_update', {}, raw)).toBe(raw)
  })
})
