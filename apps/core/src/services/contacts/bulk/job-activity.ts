import { notificationService } from '../../NotificationService'
import type { BulkOperationKind, BulkOutcomeKind } from './service'

/**
 * What the bell says about a bulk change. The job is driven batch by batch from the browser, so
 * the reader who started it is the one told how it ended — with Core's recorded outcome counts,
 * never a guess.
 */
const OPERATION_LABELS: Record<BulkOperationKind, string> = {
  label_add: 'Add label',
  label_remove: 'Remove label',
  favourite_set: 'Favourite',
  trash: 'Move to trash',
  restore: 'Restore',
}

export interface BulkActivityEntry {
  title: string
  body: string
  severity: 'info' | 'success' | 'warning'
  href: string
}

export function bulkActivityEntry(input: {
  operation: BulkOperationKind
  phase: 'running' | 'finished'
  targetCount: number
  counts?: Record<BulkOutcomeKind, number>
}): BulkActivityEntry {
  const label = OPERATION_LABELS[input.operation] ?? input.operation
  const href = input.operation === 'trash' ? '/contacts?view=trash' : '/contacts'
  if (input.phase === 'running' || !input.counts) {
    return {
      title: 'Bulk change running',
      body: `${label}: ${input.targetCount} contacts`,
      severity: 'info',
      href,
    }
  }
  const counts = input.counts
  const problems = counts.forbidden + counts.missing + counts.failed
  const parts = [`${counts.applied} changed`]
  if (counts.unchanged) parts.push(`${counts.unchanged} already that way`)
  if (counts.forbidden) parts.push(`${counts.forbidden} not allowed`)
  if (counts.missing) parts.push(`${counts.missing} no longer there`)
  if (counts.failed) parts.push(`${counts.failed} failed`)
  return {
    title: problems > 0 ? 'Bulk change finished with problems' : 'Bulk change finished',
    body: `${label}: ${parts.join(', ')}`,
    severity: problems > 0 ? 'warning' : 'success',
    href,
  }
}

/** Never fails the bulk job: a registry that cannot be written is logged, not raised. */
export async function recordBulkActivity(input: {
  tenantId: string
  userId: string
  jobId: string
  operation: BulkOperationKind
  phase: 'running' | 'finished'
  targetCount: number
  counts?: Record<BulkOutcomeKind, number>
}): Promise<void> {
  try {
    const entry = bulkActivityEntry(input)
    await notificationService.recordContactsJobActivity({
      tenantId: input.tenantId,
      userId: input.userId,
      job: 'bulk',
      jobId: input.jobId,
      phase: input.phase,
      severity: entry.severity,
      title: entry.title,
      body: entry.body,
      href: entry.href,
      metadata: {
        operation: input.operation,
        target_count: input.targetCount,
        ...(input.counts ?? {}),
      },
    })
  } catch (error) {
    console.error('[ContactBulk] Failed to record bulk activity', error)
  }
}
