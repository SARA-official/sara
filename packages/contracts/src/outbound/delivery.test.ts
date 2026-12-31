import { describe, expect, it } from 'vitest'
import { OutboundDeliveryStateSchema } from './drafts'
import {
  OUTBOUND_OPEN_SEND_STATES,
  OutboundAttachmentCandidatesQuerySchema,
  OutboundCapabilitiesQuerySchema,
  OutboundSendListQuerySchema,
  OutboundSendReconcileSchema,
  OutboundSendRetrySchema,
} from './delivery'

describe('outbound delivery commands contract', () => {
  it('knows the cancelled state that migration M2 stores', () => {
    expect(OutboundDeliveryStateSchema.parse('cancelled')).toBe('cancelled')
  })

  it('requires evidence with a reference, detail and observation time to reconcile', () => {
    const evidence = {
      source: 'provider_sent_item',
      reference: 'gmail-1',
      detail: 'Found in Sent',
      observed_at: '2026-09-19T10:00:00+02:00',
    }
    expect(OutboundSendReconcileSchema.safeParse({ resolution: 'sent', evidence }).success).toBe(
      true
    )
    expect(
      OutboundSendReconcileSchema.safeParse({
        resolution: 'sent',
        evidence: { ...evidence, reference: '  ' },
      }).success
    ).toBe(false)
    expect(
      OutboundSendReconcileSchema.safeParse({ resolution: 'sent', evidence, status: 'sent' })
        .success
    ).toBe(false)
  })

  it('accepts only the duplicate-risk flag on retry and no client authority on reads', () => {
    expect(OutboundSendRetrySchema.safeParse({ acknowledge_duplicate_risk: true }).success).toBe(
      true
    )
    expect(OutboundSendRetrySchema.safeParse({ user_id: 'x' }).success).toBe(false)
    expect(OutboundCapabilitiesQuerySchema.safeParse({ tenant_id: 'x' }).success).toBe(false)
    expect(OutboundAttachmentCandidatesQuerySchema.safeParse({ limit: '51' }).success).toBe(false)
  })

  it('accepts FilePicker filters and rejects conflicting search aliases or client authority', () => {
    expect(OutboundAttachmentCandidatesQuerySchema.parse({ q: ' TEST ', type: 'documents',
      scope: 'contact:00000000-0000-4000-8000-000000000001', limit: '20', cursor: '1000000' }))
      .toMatchObject({ q: 'TEST', type: 'documents', cursor: '1000000' })
    expect(OutboundAttachmentCandidatesQuerySchema.safeParse({ scope: 'recent' }).success).toBe(true)
    expect(OutboundAttachmentCandidatesQuerySchema.safeParse({ q: 'one', search: 'two' }).success).toBe(false)
    expect(OutboundAttachmentCandidatesQuerySchema.safeParse({ scope: 'contact:forged' }).success).toBe(false)
    expect(OutboundAttachmentCandidatesQuerySchema.safeParse({ user_id: 'forged' }).success).toBe(false)
    expect(OutboundAttachmentCandidatesQuerySchema.safeParse({ cursor: '9007199254740992' }).success).toBe(false)
  })

  it('lists the sends of one contact by state with an offset cursor, and nothing else', () => {
    expect(
      OutboundSendListQuerySchema.parse({
        contact_id: '00000000-0000-4000-8000-000000000001',
        states: OUTBOUND_OPEN_SEND_STATES.join(','),
        cursor: '20',
        limit: '10',
      })
    ).toEqual({
      contact_id: '00000000-0000-4000-8000-000000000001',
      states: ['queued', 'sending', 'failed', 'delivery_unknown', 'blocked'],
      cursor: '20',
      limit: 10,
    })
    expect(OutboundSendListQuerySchema.safeParse({ states: 'queued,bogus' }).success).toBe(false)
    expect(OutboundSendListQuerySchema.safeParse({ cursor: '-1' }).success).toBe(false)
    expect(OutboundSendListQuerySchema.safeParse({ user_id: 'x' }).success).toBe(false)
  })
})
