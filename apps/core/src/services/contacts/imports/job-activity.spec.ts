import { describe, expect, it, vi } from 'vitest'

const notify = vi.hoisted(() => ({ record: vi.fn() }))
vi.mock('../../NotificationService', () => ({
  notificationService: { recordContactsJobActivity: notify.record },
}))

import { importActivityEntry, recordImportActivity } from './job-activity'

describe('C078 file import in the shell activity registry', () => {
  it('says a named file is running, and links to its own result', () => {
    expect(
      importActivityEntry({
        jobId: 'job-1',
        filename: 'people.csv',
        total: 120,
        phase: 'running',
      })
    ).toEqual({
      title: 'Importing contacts',
      body: 'people.csv: 120 rows',
      severity: 'info',
      href: '/contacts/review?tab=import&job=job-1',
    })
  })

  it('reports the counted outcome, and warns only when rows were not imported', () => {
    const counts = { succeeded: 10, skipped: 2, failed: 0, companies_created: 3 }
    expect(
      importActivityEntry({
        jobId: 'j',
        filename: 'people.csv',
        total: 12,
        phase: 'finished',
        counts,
      })
    ).toMatchObject({
      title: 'Contact import finished',
      body: 'people.csv: 10 created, 2 skipped, 0 not imported, 3 new companies',
      severity: 'success',
    })
    expect(
      importActivityEntry({
        jobId: 'j',
        filename: 'people.csv',
        total: 12,
        phase: 'finished',
        counts: { ...counts, failed: 1, companies_created: 0 },
      })
    ).toMatchObject({
      title: 'Contact import finished with problems',
      body: 'people.csv: 10 created, 2 skipped, 1 not imported',
      severity: 'warning',
    })
  })

  it('writes into the existing notification registry, and never fails the import', async () => {
    notify.record.mockResolvedValueOnce(undefined)
    await recordImportActivity({
      tenantId: 'tenant',
      userId: 'user',
      jobId: 'job-1',
      filename: 'people.csv',
      total: 5,
      phase: 'running',
    })
    expect(notify.record).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'import', jobId: 'job-1', phase: 'running' })
    )
    notify.record.mockRejectedValueOnce(new Error('registry down'))
    await expect(
      recordImportActivity({
        tenantId: 'tenant',
        userId: 'user',
        jobId: 'job-1',
        filename: 'people.csv',
        total: 5,
        phase: 'finished',
        counts: { succeeded: 5, skipped: 0, failed: 0, companies_created: 0 },
      })
    ).resolves.toBeUndefined()
  })
})
