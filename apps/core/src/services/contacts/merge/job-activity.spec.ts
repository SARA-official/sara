import { describe, expect, it, vi } from 'vitest'

const notify = vi.hoisted(() => ({ record: vi.fn() }))
vi.mock('../../NotificationService', () => ({
  notificationService: { recordContactsJobActivity: notify.record },
}))

import { mergeActivityEntry, recordMergeActivity } from './job-activity'

describe('C078 merges in the shell activity registry', () => {
  it('counts the groups while the merge runs', () => {
    expect(mergeActivityEntry({ phase: 'running', groups: 3 })).toEqual({
      title: 'Merging contacts',
      body: '3 groups',
      severity: 'info',
      href: '/contacts/review?tab=merge',
    })
  })

  it('opens the surviving contact when exactly one group was merged', () => {
    expect(
      mergeActivityEntry({
        phase: 'finished',
        groups: 1,
        applied: 1,
        failed: 0,
        targetContactId: 'contact-1',
      })
    ).toEqual({
      title: 'Merge finished',
      body: '1 merged',
      severity: 'success',
      href: '/contacts/contact-1',
    })
  })

  it('says how many groups were not merged, and stays on the review for a batch', () => {
    expect(mergeActivityEntry({ phase: 'finished', groups: 4, applied: 3, failed: 1 })).toEqual({
      title: 'Merge finished with problems',
      body: '3 merged, 1 not merged',
      severity: 'warning',
      href: '/contacts/review?tab=merge',
    })
  })

  it('never fails the merge when the registry cannot be written', async () => {
    notify.record.mockRejectedValueOnce(new Error('registry down'))
    await expect(
      recordMergeActivity({
        tenantId: 'tenant',
        userId: 'user',
        operationId: 'operation',
        phase: 'finished',
        groups: 1,
        applied: 1,
        failed: 0,
      })
    ).resolves.toBeUndefined()
  })
})


it('carries the producing-run origin into running and finished merge notifications', async () => {
  for (const phase of ['running', 'finished'] as const) {
    await recordMergeActivity({ tenantId: 'tenant', userId: 'user', operationId: 'merge',
      origin: 'acceptance', phase, groups: 1, applied: phase === 'finished' ? 1 : undefined })
    expect(notify.record).toHaveBeenLastCalledWith(expect.objectContaining({ origin: 'acceptance', phase }))
  }
})
