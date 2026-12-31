import { describe, expect, it } from 'vitest'
import { presentHistory } from './ContactHistoryReadService'

const contactId = '00000000-0000-4000-8000-000000000001'
const id = '00000000-0000-4000-8000-000000000002'

function row(overrides: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'field_observation',
    occurred_at: new Date('2026-09-18T00:00:00Z'),
    field_path: 'contacts.email',
    source_type: 'provider',
    source_ref: 'source:123',
    source_version: 'v3',
    presence: 'value',
    value_raw: 'ada@example.test',
    authority: 'imported',
    confirmation: 'unknown',
    extraction_locator: 'field:email',
    valid_at: null,
    summary: null,
    next_action: null,
    related_contact_id: null,
    ...overrides,
  } as Parameters<typeof presentHistory>[0]
}

describe('contact history presentation', () => {
  it('retains real field provenance and value presence', () => {
    expect(presentHistory(row(), contactId)).toMatchObject({
      kind: 'field_observation',
      field_path: 'contacts.email',
      source: { type: 'provider', ref: 'source:123', version: 'v3' },
      value_raw: 'ada@example.test',
      presence: 'value',
      authority: 'imported',
      extraction_locator: 'field:email',
    })
  })

  it('marks missing original snapshot provenance as unknown', () => {
    expect(
      presentHistory(
        row({
          kind: 'snapshot',
          field_path: null,
          source_type: null,
          source_ref: null,
          source_version: null,
          presence: null,
          value_raw: null,
          authority: null,
          summary: 'Historical summary',
          next_action: 'Call back',
        }),
        contactId
      )
    ).toMatchObject({
      kind: 'snapshot',
      source: null,
      authority: 'unknown_provenance',
      summary: 'Historical summary',
      next_action: 'Call back',
    })
  })

  it('links a merge to the canonical contact while preserving the source ID', () => {
    const item = presentHistory(row({ kind: 'merge', related_contact_id: id }), contactId)
    expect(item.href).toContain(`/contacts/${contactId}/history`)
    expect(item.related_contact_id).toBe(id)
  })
})
