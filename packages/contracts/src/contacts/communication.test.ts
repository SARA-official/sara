import { describe, expect, it } from 'vitest'
import {
  ContactsV2CommunicationItemSchema,
  ContactsV2CommunicationMetricsQuerySchema,
  ContactsV2CommunicationMetricsSchema,
  ContactsV2ReplyLatencySchema,
} from './communication'

const id = '00000000-0000-4000-8000-000000000001'

describe('communication reply context and drilldown', () => {
  const item = {
    id,
    kind: 'threads',
    occurred_at: '2030-01-01T00:00:00.000Z',
    subject: 'Offer',
    direction: 'unknown',
    message_count_in_scope: 2,
    message_count_total: 4,
    metric_scope: 'filtered',
    evidence_href: `/emails?message=${id}`,
  }

  it("stays valid without the additive fields and accepts a reply with Core's reason", () => {
    expect(ContactsV2CommunicationItemSchema.safeParse(item).success).toBe(true)
    const reply = {
      message_id: id,
      thread_id: null,
      subject: null,
      to: ['anna@example.test'],
      account_id: id,
      available: false,
      reason_code: 'no_thread',
    }
    expect(
      ContactsV2CommunicationItemSchema.safeParse({
        ...item,
        evidence_kind: 'latest_message',
        reply,
      }).success
    ).toBe(true)
    expect(
      ContactsV2CommunicationItemSchema.safeParse({
        ...item,
        reply: { ...reply, reason_code: 'because' },
      }).success
    ).toBe(false)
  })
})

describe('communication metrics', () => {
  it('claims a median only when measured and reads the same filters as the lists', () => {
    expect(
      ContactsV2ReplyLatencySchema.safeParse({
        state: 'insufficient_sample',
        median_seconds: 60,
        sample_size: 1,
        reason_code: null,
      }).success
    ).toBe(false)
    expect(
      ContactsV2ReplyLatencySchema.safeParse({
        state: 'unknown',
        median_seconds: null,
        sample_size: null,
        reason_code: 'source_unknown',
      }).success
    ).toBe(true)
    expect(ContactsV2CommunicationMetricsQuerySchema.parse({})).toEqual({
      perspective: 'personal',
    })
    expect(
      ContactsV2CommunicationMetricsQuerySchema.safeParse({ section: 'messages' }).success
    ).toBe(false)
    const latency = {
      state: 'insufficient_sample',
      median_seconds: null,
      sample_size: 0,
      reason_code: null,
    }
    expect(
      ContactsV2CommunicationMetricsSchema.safeParse({
        contact_id: id,
        exchange: {
          state: 'no_exchange',
          inbound: { value: 0, relation: 'exact' },
          outbound: { value: 0, relation: 'exact' },
          ratio_bps: null,
        },
        reply_latency: {
          definition: 'header_reply_pairs_v1',
          unit: 'seconds',
          min_sample: 3,
          yours: latency,
          theirs: latency,
        },
      }).success
    ).toBe(true)
  })
})
