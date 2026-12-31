import type {
  ProcessOverviewItem,
  ProcessOverviewWarning,
  ProcessSourceFreshness,
} from '../processes/processTypes'

export type ProcessReconciliationFindingCode =
  | 'worker_missing'
  | 'worker_stale'
  | 'heartbeat_stale'
  | 'bullmq_active_without_live_worker'
  | 'db_running_with_expired_lease'
  | 'db_running_without_recent_activity'
  | 'domain_config_blocked'
  | 'downstream_backlog'

export type ProcessReconciliationFinding = ProcessOverviewWarning & {
  code: ProcessReconciliationFindingCode
}

function hasQueueBacklog(item: ProcessOverviewItem): boolean {
  return Boolean(
    (item.counts.active ?? 0) > 0 ||
    (item.counts.waiting ?? 0) > 0 ||
    (item.counts.delayed ?? 0) > 0
  )
}

function isWorkerRuntimeConfirmed(worker: ProcessOverviewItem | undefined): boolean {
  return Boolean(worker?.source_statuses.runtime === 'running' || worker?.status === 'running')
}

export class ProcessReconciliationService {
  buildFindings(
    items: ProcessOverviewItem[],
    sourceFreshness: ProcessSourceFreshness
  ): ProcessReconciliationFinding[] {
    const findings: ProcessReconciliationFinding[] = []
    const worker = items.find((item) => item.family === 'runtime.worker')
    const heartbeat = items.find((item) => item.family === 'heartbeat.tick')

    const workerRuntimeConfirmed = isWorkerRuntimeConfirmed(worker)

    if (!sourceFreshness.db.latest_worker_seen_at) {
      findings.push({
        source: 'reconciliation:runtime.worker',
        code: 'worker_missing',
        message: 'No app-owned worker runtime heartbeat has been recorded yet.',
      })
    } else if (worker?.source_statuses.runtime === 'stale' || worker?.status === 'stale') {
      findings.push({
        source: 'reconciliation:runtime.worker',
        code: 'worker_stale',
        message: 'Worker runtime heartbeat is stale; background queues may not advance.',
      })
    }

    if (heartbeat?.status === 'stale') {
      findings.push({
        source: 'reconciliation:heartbeat.tick',
        code: 'heartbeat_stale',
        message: 'Latest Heartbeat tick is stale; scheduled background dispatch is not fresh.',
      })
    }

    for (const item of items) {
      if (!workerRuntimeConfirmed && hasQueueBacklog(item)) {
        findings.push({
          source: `reconciliation:${item.family}`,
          code: 'bullmq_active_without_live_worker',
          message: `${item.label} has queued or active work while the worker is not confirmed running.`,
        })
      }

      if (item.stale_reason?.toLowerCase().includes('lease')) {
        findings.push({
          source: `reconciliation:${item.family}`,
          code: 'db_running_with_expired_lease',
          message: `${item.label}: ${item.stale_reason}`,
        })
      } else if (item.status === 'stale' && item.stale_reason?.toLowerCase().includes('activity')) {
        findings.push({
          source: `reconciliation:${item.family}`,
          code: 'db_running_without_recent_activity',
          message: `${item.label}: ${item.stale_reason}`,
        })
      }

      if (item.status === 'blocked') {
        findings.push({
          source: `reconciliation:${item.family}`,
          code: 'domain_config_blocked',
          message: `${item.label} is blocked by domain configuration or missing prerequisites.`,
        })
      }

      if (
        item.owner.layer !== 'runtime' &&
        item.family !== 'heartbeat.tick' &&
        (item.counts.pending ?? 0) + (item.counts.waiting ?? 0) + (item.counts.delayed ?? 0) > 0
      ) {
        findings.push({
          source: `reconciliation:${item.family}`,
          code: 'downstream_backlog',
          message: `${item.label} has pending downstream work.`,
        })
      }
    }

    return findings
  }
}

export const processReconciliationService = new ProcessReconciliationService()
