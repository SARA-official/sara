import { describe, expect, it } from 'vitest'
import { priorTranscript } from './previousTranscript'

const thread = 'chat_thread:11111111-2222-4333-8444-555555555555'
const id = '11111111-2222-4333-8444-555555555556'
const message = { id, thread_id: thread.slice(12), role: 'assistant', content: 'One 🌍. Two. Three.' }
type Fragment = Omit<Parameters<typeof priorTranscript>[1][number], 'ref' | 'role'> & { role?: string }
const view = (parts: Fragment[], rows = [message]) => priorTranscript(thread,
  parts.map(part => ({ ref: 'chat_message:' + id, role: 'assistant', speaker: 'sara', ...part })), new Map(rows.map(row => [row.id, row])))
const first = { content: 'One 🌍.', chunk_start: 0, chunk_end: 7 }
const last = { content: ' Three.', chunk_start: 12, chunk_end: 19 }

describe('revalidate prior transcript fragments', () => {
  it('unifies the excerpt with overlapping verified chunks in receipt order independent of arrival', () => {
    const result = view([last, { content: 'One […]', truncated: true }, first,
      { content: ' Two.', chunk_start: 7, chunk_end: 12 }, first])
    expect(result?.value).toContain(message.content)
    expect(result?.value.split('🌍')).toHaveLength(2)
    expect(result?.value).not.toContain(id)
    expect(result?.partial).toBe(false)
  })
  it('retains a real gap and never silently adds the rest of the original', () => {
    const result = view([first, last])
    expect(result?.value).not.toContain('Two.')
    expect(result?.value).toContain('5 characters not read')
    expect(result?.partial).toBe(true)
  })
  it('withholds a revoked, changed or misbound quotation', () => {
    expect(view([first], [])).toBeUndefined()
    expect(view([first], [{ ...message, thread_id: id }])).toBeUndefined()
    expect(view([first], [{ ...message, content: 'This is different.' }])).toBeUndefined()
    expect(view([{ ...first, role: 'user' }])).toBeUndefined()
  })
})

it('checks chunk offsets without tags and marks only the cited message when it is quoted (X21)', () => {
  const other = id.slice(0, -1) + '7'
  const result = priorTranscript(thread, [
    { ...first, content: '<source_deleted>\nOne 🌍.\n</source_deleted>', source_deleted: true, role: 'assistant', ref: 'chat_message:' + id },
    { content: 'Living', role: 'assistant', ref: 'chat_message:' + other },
  ], new Map([[id, message], [other, { ...message, id: other, content: 'Living' }]]), new Set([id]))
  expect(result?.markdown).toMatch(/^<source_deleted>\n.*One 🌍.*\n<\/source_deleted>\n.*Living/u)
})
