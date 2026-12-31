import { describe, expect, it } from 'vitest'
import { toChatMessageView } from '../chat-read-model'
const HISTORICAL_ROW = { id: 'message-1', thread_id: 'thread-1', role: 'assistant', content: 'Reading the supplier contract', created_at: '2026-08-12T09:00:00.000Z' }

describe('mail preview shown-draft binding', () => {
  const preview = {
    schema: 'sara.mail-compose-preview.v1', request_id: 'preview-a',
    subject: 'Betreff', body_text: 'Gezeigter Inhalt',
    to_addrs: [{ email: 'owner@example.test' }], cc_addrs: [],
    reply_message_id: null, thread_id: null, source_account_id: null,
    composition: { workload: 'mail.compose', model: 'writer', provider: 'provider', prompt_id: 'prompt', trace_id: 'trace', formality_source: 'contact' },
  }
  const row = (fields: Record<string, unknown>) => toChatMessageView({
    ...HISTORICAL_ROW, message_params: { mail_compose: JSON.stringify([{ ...preview, ...fields }]) },
  })

  it('preserves exactly the persisted draft ID/version with the shown content', () => {
    const view = row({ draft_id: 'draft-a', draft_version: 4 })
    expect(view.mailComposePreviews?.[0]).toMatchObject({ draft_id: 'draft-a', draft_version: 4, body_text: 'Gezeigter Inhalt' })
    expect(view.mailComposePreviewMalformed).toBeUndefined()
  })

  it('keeps the explicit outbound block and its German reason in the preview', () => {
    const fields = { send_available: false,
      send_unavailable_reason: 'Gesperrt: Empfänger test834-block@example.invalid ist keine deiner eigenen Adressen.' }
    expect(row(fields).mailComposePreviews?.[0]).toMatchObject(fields)
  })

  it('does not invent a binding for historical unbound previews', () => {
    const view = row({})
    expect(view.mailComposePreviews).toHaveLength(1)
    expect(view.mailComposePreviews?.[0].draft_id).toBeUndefined()
    expect(view.mailComposePreviews?.[0].draft_version).toBeUndefined()
  })

  it('preserves reference warnings and intent corrections from the composition projection', () => {
    const view = row({
      composition: {
        workload: 'mail.compose', model: 'writer', provider: 'provider', prompt_id: 'prompt', trace_id: 'trace', formality_source: 'contact',
        reference_warnings: ['link', 'attachment', 'rewrite_invalid_output'],
        intent_corrections: ['The request asks to arrange a return, not to confirm a booking.'],
      },
    })
    expect(view.mailComposePreviews?.[0].composition).toMatchObject({
      reference_warnings: ['link', 'attachment', 'rewrite_invalid_output'],
      intent_corrections: ['The request asks to arrange a return, not to confirm a booking.'],
    })
    expect(view.mailComposePreviewMalformed).toBeUndefined()
  })

  it('keeps historical composition projections valid when warning fields are absent', () => {
    expect(row({}).mailComposePreviews?.[0].composition).not.toHaveProperty('reference_warnings')
    expect(row({}).mailComposePreviews?.[0].composition).not.toHaveProperty('intent_corrections')
  })

  it('does not silently accept malformed warning metadata', () => {
    expect(row({ composition: { ...preview.composition, reference_warnings: ['unknown'] } }).mailComposePreviews).toBeUndefined()
    expect(row({ composition: { ...preview.composition, intent_corrections: [''] } }).mailComposePreviews).toBeUndefined()
  })

  it.each([
    { draft_id: 'draft-a' },
    { draft_version: 2 },
    { draft_id: '', draft_version: 2 },
    { draft_id: 'draft-a', draft_version: 0 },
    { draft_id: 'draft-a', draft_version: 1.5 },
    { draft_id: 'draft-a', draft_version: '2' },
  ])('does not turn a malformed binding into approval authority: %j', fields => {
    expect(row(fields).mailComposePreviews).toBeUndefined()
    expect(row(fields).mailComposePreviewMalformed).toBe(true)
  })
})
