import { notificationService, type NotificationOrigin } from '../../NotificationService'

/**
 * What the bell says about a merge. A merge runs inside one request and can hold up to 50 groups,
 * each of which may fail on its own; the end entry states how many were applied and how many were
 * not, from the operation's own receipt.
 */
export interface MergeActivityEntry {
  title: string
  body: string
  severity: 'info' | 'success' | 'warning'
  href: string
}

export function mergeActivityEntry(input: {
  phase: 'running' | 'finished'
  groups: number
  applied?: number
  failed?: number
  /** The surviving contact, when exactly one group was merged. */
  targetContactId?: string | null
}): MergeActivityEntry {
  const href =
    input.phase === 'finished' && input.applied === 1 && input.targetContactId
      ? `/contacts/${encodeURIComponent(input.targetContactId)}`
      : '/contacts/review?tab=merge'
  if (input.phase === 'running' || input.applied === undefined) {
    return {
      title: 'Merging contacts',
      body: `${input.groups} ${input.groups === 1 ? 'group' : 'groups'}`,
      severity: 'info',
      href,
    }
  }
  const failed = input.failed ?? 0
  const parts = [`${input.applied} merged`]
  if (failed > 0) parts.push(`${failed} not merged`)
  return {
    title: failed > 0 ? 'Merge finished with problems' : 'Merge finished',
    body: parts.join(', '),
    severity: failed > 0 ? 'warning' : 'success',
    href,
  }
}

/** Never fails the merge: a registry that cannot be written is logged, not raised. */
export async function recordMergeActivity(input: {
  origin?: NotificationOrigin
  tenantId: string
  userId: string
  operationId: string
  phase: 'running' | 'finished'
  groups: number
  applied?: number
  failed?: number
  targetContactId?: string | null
}): Promise<void> {
  try {
    const entry = mergeActivityEntry(input)
    await notificationService.recordContactsJobActivity({
      tenantId: input.tenantId,
      origin: input.origin,
      userId: input.userId,
      job: 'merge',
      jobId: input.operationId,
      phase: input.phase,
      severity: entry.severity,
      title: entry.title,
      body: entry.body,
      href: entry.href,
      metadata: {
        groups: input.groups,
        ...(input.applied === undefined ? {} : { applied: input.applied, failed: input.failed ?? 0 }),
      },
    })
  } catch (error) {
    console.error('[ContactMerge] Failed to record merge activity', error)
  }
}
