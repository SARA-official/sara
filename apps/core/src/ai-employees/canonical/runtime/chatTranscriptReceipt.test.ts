import { describe, expect, it } from 'vitest'
import { isLegacyDeliveredChatMarker, projectDeliveredChatCallPayload } from './chatTranscriptReceipt'

describe('duplicate delivered Chat call in rebuilt history', () => {
  const sources = [{ title: 'Mail', entity_id: 'mail-1' }, { title: 'Document', entity_id: 'doc-2' }]
  const saved = { id: 'message-1', content: 'Full answer\nwith exact bytes.', sources,
    message_params: { details: 'Read mail and document.', other: 'unchanged' } }

  it('replaces only proven duplicate fields with explicit per-message delivery receipts', () => {
    const payload = { content: saved.content, sources: structuredClone(sources), details: saved.message_params.details,
      response_choices: [{ value: 'yes', label: 'Yes' }], status_message: 'Completed', extra: { nested: 'keep' } }
    const before = JSON.stringify({ payload, saved })
    const result = projectDeliveredChatCallPayload(payload, saved)
    expect(result).not.toHaveProperty('content')
    expect(result).not.toHaveProperty('details')
    expect(result.content_delivery).toEqual({ message_id: saved.id, state: 'stored_with_visible_message' })
    expect(result.details_delivery).toEqual({ message_id: saved.id, state: 'stored_with_visible_message' })
    expect(result.sources).toEqual({ source_count: 2, delivered_message_id: 'message-1',
      delivery: 'stored_with_message; complete sources remain available on that message' })
    expect(result.response_choices).toBe(payload.response_choices)
    expect(result.status_message).toBe(payload.status_message)
    expect(result.extra).toBe(payload.extra)
    expect(JSON.stringify({ payload, saved })).toBe(before)
  })
  it('keeps unknown messages and nonmatching payloads verbatim, including object identity', () => {
    const payload = { content: 'Different answer', sources: [{ title: 'Another source' }], details: 'Other details' }
    expect(projectDeliveredChatCallPayload(payload, null)).toBe(payload)
    expect(projectDeliveredChatCallPayload(payload, saved)).toBe(payload)
    expect(projectDeliveredChatCallPayload(payload, { ...saved, id: '' })).toBe(payload)
  })
  it.each(['Full answer\r\nwith exact bytes.', 'Full answer\nwith exact bytes. ', 'Saved server rescue differs.'])(
    'retains changed or rescued answer bytes: %s', content => {
      const payload = { content, details: 'not the stored details' }
      expect(projectDeliveredChatCallPayload(payload, saved)).toBe(payload)
    })
  it('projects matching fields independently without hiding an altered original answer', () => {
    const result = projectDeliveredChatCallPayload({ content: 'Original before server rescue', sources,
      details: 'A different original detail.' }, saved)
    expect(result.content).toBe('Original before server rescue')
    expect(result.details).toBe('A different original detail.')
    expect(result.sources).toMatchObject({ source_count: 2, delivered_message_id: saved.id })
  })
  it('requires deep equality for all source values and preserves array order', () => {
    const reversed = { sources: [...sources].reverse() }
    expect(projectDeliveredChatCallPayload(reversed, saved)).toBe(reversed)
    const changed = { sources: [{ ...sources[0], title: 'Changed' }, sources[1]] }
    expect(projectDeliveredChatCallPayload(changed, saved)).toBe(changed)
    const keyOrderOnly = { sources: [{ entity_id: 'mail-1', title: 'Mail' }, sources[1]] }
    expect(projectDeliveredChatCallPayload(keyOrderOnly, saved).sources).toMatchObject({ source_count: 2 })
  })
  it('does not invent a receipt for missing, malformed, or differently typed fields', () => {
    for (const payload of [{}, { content: 42 }, { sources: '[]' }, { details: null }]) {
      expect(projectDeliveredChatCallPayload(payload, saved)).toBe(payload)
    }
    const payload = { details: 'Read mail and document.' }
    for (const message_params of [undefined, null, [], { details: 42 }]) {
      expect(projectDeliveredChatCallPayload(payload, { ...saved, message_params })).toBe(payload)
    }
  })
  it('counts every saved source, including zero, without an arbitrary source limit', () => {
    for (const count of [0, 1001]) {
      const all = Array.from({ length: count }, (_, index) => ({ title: `Source ${index}` }))
      expect(projectDeliveredChatCallPayload({ sources: structuredClone(all) }, { ...saved, sources: all }).sources)
        .toMatchObject({ source_count: count, delivered_message_id: saved.id })
    }
  })
})

describe('legacy internal delivery marker admission', () => {
  const marker = '[Already delivered in message 3d85216a-7773-4c00-a7f8-6600c11089d9; the full answer appears separately in this conversation.]'
  it('recognizes only a complete legacy marker, never ordinary prose quoting it', () => {
    expect(isLegacyDeliveredChatMarker(marker)).toBe(true)
    expect(isLegacyDeliveredChatMarker(`  ${marker}\n`)).toBe(true)
    expect(isLegacyDeliveredChatMarker(marker.replace('answer appears', 'Details appear'))).toBe(true)
    for (const content of ['Ordinary answer.', `The history contains ${marker}`, `${marker}\nHere is the actual answer.`,
      marker.replace('3d85216a-7773-4c00-a7f8-6600c11089d9', 'unknown'), marker.replace('answer appears', 'answer appear')])
      expect(isLegacyDeliveredChatMarker(content)).toBe(false)
  })
})
