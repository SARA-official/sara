import { describe, expect, it } from 'vitest'
import {
  OutboundAttemptContractSchema,
  OutboundDeliveryStateSchema,
  OutboundRetryPolicyProposal,
} from './drafts'

describe('outbound delivery contract', () => {
  it('holds ambiguous delivery for human reconciliation', () => {
    expect(OutboundDeliveryStateSchema.parse('delivery_unknown')).toBe('delivery_unknown')
    expect(
      OutboundAttemptContractSchema.safeParse({
        attempt_id: 'a'.repeat(64),
        lease_until: '2026-09-18T03:00:00.000Z',
        state: 'sending',
      }).success
    ).toBe(true)
    expect(
      OutboundAttemptContractSchema.safeParse({
        attempt_id: 'a'.repeat(64),
        lease_until: '120 seconds',
        state: 'sending',
      }).success
    ).toBe(false)
  })

  it('records the decided retry policy (D6): 5/15/45 minutes, 3 automatic, 10 in total', () => {
    expect(OutboundRetryPolicyProposal).toMatchObject({
      max_attempts: 3,
      delays_seconds: [300, 900, 2700],
      max_total_attempts: 10,
      owner_status: 'decided',
    })
  })
})
