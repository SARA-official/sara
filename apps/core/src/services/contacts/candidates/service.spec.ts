import { describe, expect, it } from 'vitest'
import { candidateIntentHash } from './service'

describe('candidate decision receipt binding', () => {
  it('binds tenant, actor, request ID, and every caller decision field', () => {
    const intent = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      actorId: '00000000-0000-4000-8000-000000000011',
      requestId: 'click-1',
      addressRef: 'candidate:00000000-0000-4000-8000-000000000101',
      expectedVersion: 2,
      decision: 'create' as const,
      contactId: null,
      firstName: 'Ada',
      lastName: 'Lovelace',
    }
    const original = candidateIntentHash(intent)
    expect(candidateIntentHash(intent)).toBe(original)
    for (const changed of [
      { actorId: '00000000-0000-4000-8000-000000000012' },
      { tenantId: '00000000-0000-4000-8000-000000000002' },
      { requestId: 'click-2' },
      { firstName: 'Grace' },
      { expectedVersion: 3 },
    ])
      expect(candidateIntentHash({ ...intent, ...changed })).not.toBe(original)
  })
})
