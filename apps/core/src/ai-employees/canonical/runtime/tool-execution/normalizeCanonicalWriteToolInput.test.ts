import { describe, expect, it } from 'vitest'
import { normalizeCanonicalWriteToolInput } from './normalizeCanonicalWriteToolInput'

type NormalizationCase = {
  toolName: string
  payload: Record<string, unknown>
  expected: Record<string, unknown>
}

const writeToolCases: NormalizationCase[] = [
  {
    toolName: 'task_create',
    payload: { title: 'R&D &amp; Finance', description: 'A &amp; B' },
    expected: { title: 'R&D & Finance', description: 'A & B' },
  },
  {
    toolName: 'task_subtask_create',
    payload: { title: 'A &amp; B' },
    expected: { title: 'A & B' },
  },
  {
    toolName: 'task_subtask_update',
    payload: { title: 'A &amp; B' },
    expected: { title: 'A & B' },
  },
  {
    toolName: 'task_result_create',
    payload: { title: 'A &amp; B', content: 'Body &amp; text' },
    expected: { title: 'A & B', content: 'Body &amp; text' },
  },
  {
    toolName: 'task_result_update',
    payload: { title: 'A &amp; B', content: 'Body &amp; text' },
    expected: { title: 'A & B', content: 'Body &amp; text' },
  },
  {
    toolName: 'artifact_create',
    payload: { title: 'A &amp; B', source: { title: 'Nested &amp; text' } },
    expected: { title: 'A & B', source: { title: 'Nested &amp; text' } },
  },
  {
    toolName: 'initiative_create',
    payload: { name: 'A &amp; B', definition: 'Definition &amp; text' },
    expected: { name: 'A & B', definition: 'Definition &amp; text' },
  },
  {
    toolName: 'board_create',
    payload: { name: 'A &amp; B', description: 'A &amp; B' },
    expected: { name: 'A & B', description: 'A & B' },
  },
  {
    toolName: 'board_field_create',
    payload: { name: 'A &amp; B', description: 'A &amp; B', config_json: { name: 'Nested &amp;' } },
    expected: { name: 'A & B', description: 'A & B', config_json: { name: 'Nested &amp;' } },
  },
  {
    toolName: 'board_field_update',
    payload: { name: 'A &amp; B', description: 'A &amp; B' },
    expected: { name: 'A & B', description: 'A & B' },
  },
  {
    toolName: 'note_create',
    payload: { title: 'A &amp; B', initial_markdown: 'Body &amp; text' },
    expected: { title: 'A & B', initial_markdown: 'Body &amp; text' },
  },
  {
    toolName: 'employee_hidden_work_create',
    payload: { title: 'A &amp; B', description: 'A &amp; B' },
    expected: { title: 'A & B', description: 'A & B' },
  },
  {
    toolName: 'calendar_event_create',
    payload: {
      title: 'A &amp; B',
      description: 'A &amp; B',
      attendees: [{ name: 'A &amp; B', email: 'a&amp;b@example.test' }],
    },
    expected: {
      title: 'A & B',
      description: 'A & B',
      attendees: [{ name: 'A & B', email: 'a&amp;b@example.test' }],
    },
  },
  {
    toolName: 'calendar_event_update',
    payload: {
      title: 'A &amp; B',
      description: 'A &amp; B',
      attendees: [{ name: 'A &amp; B' }],
    },
    expected: {
      title: 'A & B',
      description: 'A & B',
      attendees: [{ name: 'A & B' }],
    },
  },
  {
    toolName: 'evidence_report_create',
    payload: { title: 'A &amp; B', markdown: 'Report body &amp; text' },
    expected: { title: 'A & B', markdown: 'Report body &amp; text' },
  },
  {
    toolName: 'crm_contact_create',
    payload: { first_name: 'A &amp; B', last_name: 'C &amp; D', email: 'a&amp;b@example.test' },
    expected: { first_name: 'A & B', last_name: 'C & D', email: 'a&amp;b@example.test' },
  },
  {
    toolName: 'crm_contact_update',
    payload: { first_name: 'A &amp; B', last_name: 'C &amp; D', notes: 'Body &amp; text' },
    expected: { first_name: 'A & B', last_name: 'C & D', notes: 'Body &amp; text' },
  },
  {
    toolName: 'company_create',
    payload: { name: 'A &amp; B', website: 'https://example.test/?a=&amp;b' },
    expected: { name: 'A & B', website: 'https://example.test/?a=&amp;b' },
  },
  {
    toolName: 'company_update',
    payload: { name: 'A &amp; B', company_id: 'id&amp;123' },
    expected: { name: 'A & B', company_id: 'id&amp;123' },
  },
]

describe('normalizeCanonicalWriteToolInput', () => {
  it.each(writeToolCases)(
    'decodes only allowlisted fields for $toolName',
    ({ toolName, payload, expected }) => {
      expect(normalizeCanonicalWriteToolInput(toolName, payload)).toEqual(expected)
    }
  )

  it('decodes once, including encoded angle brackets, without recursively decoding', () => {
    expect(normalizeCanonicalWriteToolInput('task_create', { title: '&amp;amp;' }).title).toBe(
      '&amp;'
    )

    const encodedText = 'R&amp;D &lt;US&gt;'
    expect(
      normalizeCanonicalWriteToolInput('board_create', {
        name: 'R&amp;D',
        description: encodedText,
      })
    ).toEqual({ name: 'R&D', description: 'R&D <US>' })
  })

  it('leaves identifiers, addresses, URLs, bodies, and arbitrary nested JSON untouched', () => {
    const arbitraryJson = { title: 'Nested &amp; title', body: 'Nested &amp; body' }
    const payload = {
      first_name: 'R&amp;D',
      last_name: 'A&amp;B',
      contact_id: 'contact&amp;123',
      email: 'a&amp;b@example.test',
      notes: 'Notes &amp; body',
      website: 'https://example.test/?q=a&amp;b',
      content_json: arbitraryJson,
    }

    const result = normalizeCanonicalWriteToolInput('crm_contact_update', payload)

    expect(result).toEqual({
      ...payload,
      first_name: 'R&D',
      last_name: 'A&B',
    })
    expect(result.content_json).toBe(arbitraryJson)
  })

  it('does not decode similarly named fields on read or unknown tools', () => {
    const payload = { title: 'R&amp;D', name: 'A&amp;B' }
    expect(normalizeCanonicalWriteToolInput('calendar_event_lookup_many', payload)).toBe(payload)
    expect(normalizeCanonicalWriteToolInput('unregistered_write', payload)).toBe(payload)
  })

  it('does not mutate the input object or nested values', () => {
    const nested = { title: 'Nested &amp; text' }
    const payload = { title: 'R&amp;D', metadata_json: nested }

    const result = normalizeCanonicalWriteToolInput('task_create', payload)

    expect(result).not.toBe(payload)
    expect(result.title).toBe('R&D')
    expect(payload.title).toBe('R&amp;D')
    expect(result.metadata_json).toBe(nested)
  })
})
