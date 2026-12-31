import { describe, expect, it, vi } from 'vitest'

const notify = vi.hoisted(() => ({ record: vi.fn() }))
vi.mock('../../NotificationService', () => ({
  notificationService: { recordContactsJobActivity: notify.record },
}))

import { bulkActivityEntry, recordBulkActivity } from './job-activity'

const counts = { applied: 0, unchanged: 0, forbidden: 0, missing: 0, failed: 0 }

describe('C078 bulk changes in the shell activity registry', () => {
  it('names the operation and the number of contacts while it runs', () => {
    expect(bulkActivityEntry({ operation: 'trash', phase: 'running', targetCount: 42 })).toEqual({
      title: 'Bulk change running',
      body: 'Move to trash: 42 contacts',
      severity: 'info',
      href: '/contacts?view=trash',
    })
  })

  it('reports each recorded outcome kind, and warns when some contacts were not changed', () => {
    expect(
      bulkActivityEntry({
        operation: 'label_add',
        phase: 'finished',
        targetCount: 10,
        counts: { ...counts, applied: 8, unchanged: 2 },
      })
    ).toMatchObject({
      title: 'Bulk change finished',
      body: 'Add label: 8 changed, 2 already that way',
      severity: 'success',
    })
    expect(
      bulkActivityEntry({
        operation: 'restore',
        phase: 'finished',
        targetCount: 10,
        counts: { ...counts, applied: 7, forbidden: 1, missing: 1, failed: 1 },
      })
    ).toMatchObject({
      title: 'Bulk change finished with problems',
      body: 'Restore: 7 changed, 1 not allowed, 1 no longer there, 1 failed',
      severity: 'warning',
    })
  })

  it('never fails the job when the registry cannot be written', async () => {
    notify.record.mockRejectedValueOnce(new Error('registry down'))
    await expect(
      recordBulkActivity({
        tenantId: 'tenant',
        userId: 'user',
        jobId: 'job',
        operation: 'trash',
        phase: 'finished',
        targetCount: 1,
        counts: { ...counts, applied: 1 },
      })
    ).resolves.toBeUndefined()
  })
})
