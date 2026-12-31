import { describe, expect, it } from 'vitest'
import { ContactsV2CoverageSchema, ContactsV2MailCoverageSchema } from './common'

const account = {
  account_id: '00000000-0000-4000-8000-00000000000a',
  provider: 'google',
  quality: 'complete_since' as const,
  since: '2024-04-21T07:45:14.000Z',
  last_sync_at: '2026-09-20T10:00:00.000Z',
}

describe('the mail window travels with every mail number (decision D2)', () => {
  it('accepts a complete window with its start and the mailboxes behind it', () => {
    const parsed = ContactsV2MailCoverageSchema.parse({
      quality: 'complete_since',
      since: '2024-06-07T00:00:00.000Z',
      reason_code: null,
      accounts: [account],
    })
    expect(parsed.since).toBe('2024-06-07T00:00:00.000Z')
  })

  it('refuses a completeness claim without the period it holds for', () => {
    expect(() =>
      ContactsV2MailCoverageSchema.parse({
        quality: 'complete_since',
        since: null,
        reason_code: null,
        accounts: [],
      })
    ).toThrow()
  })

  it('refuses a window on a partial or unknown source', () => {
    expect(() =>
      ContactsV2MailCoverageSchema.parse({
        quality: 'partial',
        since: '2024-06-07T00:00:00.000Z',
        reason_code: 'mail_sync_stale',
        accounts: [],
      })
    ).toThrow()
  })

  it('is optional on a read that holds no mail number, and older Core omits it', () => {
    const base = {
      quality: 'partial' as const,
      reason_codes: [],
      sources: [],
      from: null,
      to: null,
    }
    expect(ContactsV2CoverageSchema.parse(base).mail).toBeUndefined()
    expect(
      ContactsV2CoverageSchema.parse({
        ...base,
        mail: { quality: 'unknown', since: null, reason_code: 'no_mail_account', accounts: [] },
      }).mail?.reason_code
    ).toBe('no_mail_account')
  })
})
