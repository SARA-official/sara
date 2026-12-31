import { describe, expect, it } from 'vitest'
import { linkMailCopies, sameMessageLine, type MailCopyRow } from './evidenceMailCopies'

const row = (own: string, other: string, extra: Partial<MailCopyRow> = {}): MailCopyRow => ({ own_id: own, own_account: 'one@example.invalid', own_direction: 'inbound', own_has_attachments: false,
  id: other, account: 'two@example.invalid', direction: 'outbound', has_attachments: false, thread_id: null, source_account_id: 'account-2', subject: null, from_email_norm: null, from_name: null,
  to_addrs: null, cc_addrs: null, sent_at: null, received_at: null, ingested_at: new Date(0), ...extra })
const found = (id: string) => ({ id: `candidate-${id}`, candidate_key: `email:${id}`, source_kind: 'email_message' as const, source_ref: `email_message:${id}`, partition_key: 'mailbox:1',
  ordinal: 0, metadata: { message_id: id, subject: 'Offer' } })
const candidateOf = ({ id }: MailCopyRow, partition_key: string | null) => ({ candidate_key: `email:${id}`, source_kind: 'email_message' as const, source_ref: `email_message:${id}`, partition_key, metadata: { message_id: id } })

describe('copies of a mail in another mailbox', () => {
  it('names the copy on the found mail and keeps what was known, without reading the same text twice', () => {
    const { linked, added } = linkMailCopies([found('a'), found('b')], [row('a', 'x')], candidateOf)
    expect(added).toEqual([])
    expect(linked).toMatchObject([{ candidate_key: 'email:a', partition_key: 'mailbox:1', metadata: { message_id: 'a', subject: 'Offer' } }])
    expect(sameMessageLine(linked[0]!.metadata!)).toBe('One message, also stored in another mailbox as email_message:x (two@example.invalid, sent, without attachments). Count it once.')
    expect(sameMessageLine(found('b').metadata)).toBeNull()
  })

  it('reads a copy too when it holds files that the found mail lacks', () => {
    const { linked, added } = linkMailCopies([found('a')], [row('a', 'x', { has_attachments: true })], candidateOf)
    expect(added).toMatchObject([{ source_ref: 'email_message:x', partition_key: 'mailbox:1' }])
    expect(sameMessageLine(added[0]!.metadata!)).toContain('email_message:a (one@example.invalid, received, without attachments)')
    expect(sameMessageLine(linked[0]!.metadata!)).toContain('with attachments')
  })

  it('adds no copy that was found itself', () => {
    const { linked, added } = linkMailCopies([found('a'), found('x')], [row('a', 'x', { has_attachments: true }), row('x', 'a', { own_has_attachments: true })], candidateOf)
    expect(added).toEqual([])
    expect(linked.map(candidate => candidate.source_ref)).toEqual(['email_message:a', 'email_message:x'])
  })
})
