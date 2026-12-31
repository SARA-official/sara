import { notificationService } from '../../NotificationService'

/**
 * What the bell says about a file import. The import runs inside one request, so a reader who
 * leaves the page would otherwise never learn how it ended: the running entry says it started,
 * and the entry for its end carries Core's counted outcome, never an estimate.
 */
export interface ImportActivityCounts {
  succeeded: number
  skipped: number
  failed: number
  companies_created: number
}

export interface ImportActivityEntry {
  title: string
  body: string
  severity: 'info' | 'success' | 'warning'
  href: string
}

export function importActivityEntry(input: {
  jobId: string
  filename: string
  total: number
  phase: 'running' | 'finished'
  counts?: ImportActivityCounts
}): ImportActivityEntry {
  const href = `/contacts/review?tab=import&job=${encodeURIComponent(input.jobId)}`
  if (input.phase === 'running' || !input.counts) {
    return {
      title: 'Importing contacts',
      body: `${input.filename}: ${input.total} rows`,
      severity: 'info',
      href,
    }
  }
  const { succeeded, skipped, failed, companies_created: companies } = input.counts
  const parts = [`${succeeded} created`, `${skipped} skipped`, `${failed} not imported`]
  if (companies > 0) parts.push(`${companies} new companies`)
  return {
    title: failed > 0 ? 'Contact import finished with problems' : 'Contact import finished',
    body: `${input.filename}: ${parts.join(', ')}`,
    severity: failed > 0 ? 'warning' : 'success',
    href,
  }
}

/** Never fails the import: a registry that cannot be written is logged, not raised. */
export async function recordImportActivity(input: {
  tenantId: string
  userId: string
  jobId: string
  filename: string
  total: number
  phase: 'running' | 'finished'
  counts?: ImportActivityCounts
}): Promise<void> {
  try {
    const entry = importActivityEntry(input)
    await notificationService.recordContactsJobActivity({
      tenantId: input.tenantId,
      userId: input.userId,
      job: 'import',
      jobId: input.jobId,
      phase: input.phase,
      severity: entry.severity,
      title: entry.title,
      body: entry.body,
      href: entry.href,
      metadata: {
        filename: input.filename,
        total: input.total,
        ...(input.counts ?? {}),
      },
    })
  } catch (error) {
    console.error('[ContactFileImport] Failed to record import activity', error)
  }
}
