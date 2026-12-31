import { describe, expect, it } from 'vitest'
import { readMailComposeCardReceipt } from './cardReceipt'
const id = '11111111-1111-4111-8111-111111111111'
const card = { schema: 'sara.mail-compose-preview.v1', request_id: id, draft_id: id, draft_version: 3,
  subject: 'TEST 8.39 saved card', body_text: 'Full signed text.\n\nTEST signature',
  to_addrs: [{ email: 'owner+test839@example.test' }], cc_addrs: [], reply_message_id: null,
  thread_id: null, source_account_id: id, composition: { workload: 'mail.compose', model: 'fixture',
    provider: 'fixture', prompt_id: 'fixture', trace_id: id, formality_source: 'proposal' } }
describe('durable mail card receipt', () => {
  it.each(['created', 'replayed', 'updated'])('attaches exact saved %s draft/version/body', state => {
    expect(readMailComposeCardReceipt({ state, saved: true, sent: false, draft_id: id, mail_compose: card })).toEqual(card)
  })
  it('retains Task preview cards without inventing a saved draft', () => {
    const { draft_id, draft_version, ...preview } = card
    expect(readMailComposeCardReceipt({ state: 'preview', saved: false, sent: false, mail_compose: preview })).toEqual(preview)
  })
  it('rejects a card bound to a different saved object', () => {
    expect(() => readMailComposeCardReceipt({ state: 'created', saved: true, sent: false,
      draft_id: '22222222-2222-4222-8222-222222222222', mail_compose: card })).toThrow('MAIL_COMPOSE_PREVIEW_RECEIPT_INVALID')
  })
  it('does not attach refusals, free prose, or an absent legacy card', () => {
    expect(readMailComposeCardReceipt({ state: 'refused', mail_compose: card })).toBeNull()
    expect(readMailComposeCardReceipt('saved a draft')).toBeNull()
    expect(readMailComposeCardReceipt({ state: 'created', saved: true, sent: false, draft_id: id })).toBeNull()
  })
})
