import { expect, test } from '@playwright/test'
import { draftChanges, sendIntent } from '../../src/features/communication/compose/composer-state'

test('compose changes retain recipient groups, reply target and versioned attachments', () => {
  const changes = draftChanges(
    {
      source_account_id: 'sender-account',
      to: 'one@example.com, two@example.com',
      cc: 'copy@example.com',
      bcc: 'blind@example.com',
      subject: 'Hello',
      body: 'Message',
      reply_message_id: 'message-1',
      thread_id: 'thread-1',
      attachments: [{ asset_id: 'asset-1', version: 3, filename: 'brief.pdf' }],
    },
    'contact-1'
  )

  expect(changes).toMatchObject({
    source_account_id: 'sender-account',
    to_addrs: [{ email: 'one@example.com' }, { email: 'two@example.com' }],
    cc_addrs: [{ email: 'copy@example.com' }],
    bcc_addrs: [{ email: 'blind@example.com' }],
    reply_message_id: 'message-1',
    thread_id: 'thread-1',
    contact_id: 'contact-1',
    attachments: [{ asset_id: 'asset-1', version: 3, filename: 'brief.pdf' }],
  })
})

test('retry and double click retain the same send intent for the exact draft version', () => {
  let generated = 0
  const nextId = () => `request-${++generated}`
  const first = sendIntent(null, 'draft-1', 7, nextId)

  expect(sendIntent(first, 'draft-1', 7, nextId)).toBe(first)
  expect(generated).toBe(1)
  expect(sendIntent(first, 'draft-1', 8, nextId)).toEqual({
    draft_id: 'draft-1',
    draft_version: 8,
    request_id: 'request-2',
  })
})
