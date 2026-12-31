import { describe, expect, it, vi } from 'vitest'
const resolve = vi.hoisted(() => vi.fn())
vi.mock('./recordChangeReferences', () => ({ resolveRecordChangeReference: resolve }))
import { normalizeMailDraftReplyReference } from './mailDraftReplyReference'
import type { CanonicalAgentExecutorInput } from './shared'
const id = '11111111-1111-4111-8111-111111111111'
const input = (reply_message_id: string) => ({ toolName: 'email_draft_create', payload: { reply_message_id, body_text: 'TEST reply intent' } }) as CanonicalAgentExecutorInput

describe('observed reply source normalization before native UUID schema', () => {
  it('restores a typed email reference without changing the model parameter form', () => {
    expect(normalizeMailDraftReplyReference(input(`email_message:${id}`))).toMatchObject({ reply_message_id: id })
  })
  it('restores only the existing scoped, read-attested record binding', () => {
    resolve.mockReturnValueOnce({ id, kind: 'email_message', read: true })
    expect(normalizeMailDraftReplyReference(input('record_email_message_1'))).toMatchObject({ reply_message_id: id })
    expect(resolve).toHaveBeenLastCalledWith(expect.anything(), 'record_email_message_1', 'email_message')
  })
  it.each([null, { id, read: false }])('refuses missing/foreign/stale or unobserved aliases before a writer call', binding => {
    resolve.mockReturnValueOnce(binding)
    expect(() => normalizeMailDraftReplyReference(input('record_email_message_1'))).toThrow('unavailable')
  })
  it('keeps UUIDs and malformed/unissued values for native validation, never guesses names', () => {
    for (const value of [id, 'Fabian', 'email_message:invalid', 'broker_email_message_1']) {
      const request = input(value)
      expect(normalizeMailDraftReplyReference(request)).toBe(request.payload)
    }
  })
})
