import { describe, expect, it, vi } from 'vitest'
import { memoryDatabase as memory } from './__tests__/helpers/memory-database'

vi.mock('../config/database', () => ({ getDatabase: () => memory.db }))

import {
  requireReviewedCandidateMerge,
  SentContactIntelligenceService,
} from './SentContactIntelligenceService'

describe('sent-contact candidate merge review guard', () => {
  it('rejects a different suggested contact before any merge mutation', () => {
    expect(() => requireReviewedCandidateMerge('source', 'target')).toThrowError(
      expect.objectContaining({ code: 'MERGE_REVIEW_REQUIRED', statusCode: 409 })
    )
  })

  it('permits attaching to the suggested contact or an unmatched target', () => {
    expect(() => requireReviewedCandidateMerge('target', 'target')).not.toThrow()
    expect(() => requireReviewedCandidateMerge(null, 'target')).not.toThrow()
  })

  it('rejects a cross-contact candidate without changing either contact or the candidate', async () => {
    const tenantId = '00000000-0000-0000-0000-0000000000aa'
    const hatId = '00000000-0000-0000-0000-0000000000bb'
    const candidateId = '00000000-0000-0000-0000-0000000000cc'
    const sourceId = '11111111-1111-4111-8111-111111111111'
    const targetId = '22222222-2222-4222-8222-222222222222'
    memory.reset()
    memory.seed('contact_candidate', [
      {
        id: candidateId,
        tenant_id: tenantId,
        user_id: '33333333-3333-4333-8333-333333333333',
        hat_id: hatId,
        suggested_contact_id: sourceId,
        email_norm: 'candidate@example.com',
        status: 'pending',
      },
    ])
    memory.seed('contact', [
      { id: sourceId, tenant_id: tenantId, contacts: { email: 'source@example.com' } },
      { id: targetId, tenant_id: tenantId, contacts: { email: 'target@example.com' } },
    ])
    const beforeCandidates = memory.rows('contact_candidate')
    const beforeContacts = memory.rows('contact')

    await expect(
      new SentContactIntelligenceService().mergeCandidateIntoContact({
        tenantId,
        hatId,
        candidateId,
        targetContactId: targetId,
        userId: '33333333-3333-4333-8333-333333333333',
        actorUserId: '33333333-3333-4333-8333-333333333333',
      })
    ).rejects.toMatchObject({ code: 'MERGE_REVIEW_REQUIRED', statusCode: 409 })
    expect(memory.rows('contact_candidate')).toEqual(beforeCandidates)
    expect(memory.rows('contact')).toEqual(beforeContacts)
  })
})
