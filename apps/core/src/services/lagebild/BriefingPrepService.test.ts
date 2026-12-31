import { describe, expect, it, vi } from 'vitest'
import { latestMailAcrossGroups } from './BriefingPrepService'
import type { EmailParticipantRecencyResult, EmailSenderRecencyInput } from '../retrieval/EmailRetrievalGatewayService'

describe('calendar preparation mail groups', () => {
  it('reads every group, selects the newest message and preserves incomplete coverage', async () => {
    const participants = Array.from({length: 14}, (_, i) => ({email: `person${i}@example.test`, role: 'any' as const}))
    const input: EmailSenderRecencyInput = {tenantId: 'tenant', userId: 'user', participants,
      dateRange: {from: '2026-10-01', to: '2026-11-01'}, sourceAccountIds: ['mailbox'],
      count: 1, direction: 'all', orderBy: 'newest_first'}
    const result = (date: string, complete: boolean) => ({
      messages: [{ref: date, effective_at: date}], coverage: {negative_claims_allowed: complete},
    }) as EmailParticipantRecencyResult
    const read = vi.fn().mockResolvedValueOnce(result('2026-10-01T00:00:00Z', true))
      .mockResolvedValueOnce(result('2026-10-03T00:00:00Z', false))
      .mockResolvedValueOnce(result('2026-10-02T00:00:00Z', true))
    const actual = await latestMailAcrossGroups(input, read)
    expect(read.mock.calls.map(([request]) => request.participants)).toEqual([
      participants.slice(0, 6), participants.slice(6, 12), participants.slice(12),
    ])
    for (const [request] of read.mock.calls) expect({...request, participants}).toEqual(input)
    expect(actual.messages[0].ref).toBe('2026-10-03T00:00:00Z')
    expect(actual.coverage.negative_claims_allowed).toBe(false)
  })
})
