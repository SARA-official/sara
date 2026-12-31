import { describe, expect, it } from 'vitest'
import { purgeDecision } from './contactRetentionExecutor'

const deadline = new Date('2026-10-01T00:00:00.000Z')
const contact = {
  id: 'contact',
  tenant_id: 'tenant',
  deleted_at: new Date('2026-09-01T00:00:00.000Z'),
  purge_at: deadline,
  purge_claim_owner: 'worker-a',
  purge_claim_until: new Date(deadline.getTime() + 600_000),
}

describe('retention recheck after the row lock', () => {
  it('purges at the exact deadline, never before it', () => {
    expect(purgeDecision(contact, 'worker-a', new Date(deadline.getTime() - 1))).toBe('release')
    expect(purgeDecision(contact, 'worker-a', deadline)).toBe('purge')
  })

  it('loses to a completed restore or a reclaimed lease', () => {
    expect(
      purgeDecision({ ...contact, deleted_at: null, purge_at: null }, 'worker-a', deadline)
    ).toBe('release')
    expect(purgeDecision(contact, 'worker-b', deadline)).toBe('skip')
    expect(purgeDecision({ ...contact, purge_claim_until: deadline }, 'worker-a', deadline)).toBe(
      'skip'
    )
  })
})
