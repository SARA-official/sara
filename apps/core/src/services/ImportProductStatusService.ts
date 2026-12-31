export type ImportProductStatus =
  | 'importing'
  | 'import_complete_processing_pending'
  | 'processing'
  | 'delayed'
  | 'stuck'
  | 'partial_needs_continuation'
  | 'complete'
  | 'support_required'

export type ImportProductStatusSummary = {
  product_status: ImportProductStatus
  product_status_label: string
  product_status_key: string
  product_status_params: Record<string, never>
  product_status_detail: string
  next_action: string | null
  downstream_pending: number
  downstream_running: number
  downstream_failed: number
  downstream_stale: number
  phase_summaries: ImportReadinessPhaseSummary[]
}

export type ImportReadinessPhaseKey =
  | 'mail_fetch'
  | 'spam_scan'
  | 'gate'
  | 'enrich'
  | 'feed'
  | 'attachments'
  | 'asset_extract'
  | 'intelligence'

export type ImportReadinessPhaseStatus =
  | 'complete'
  | 'processing'
  | 'waiting'
  | 'stuck'
  | 'support_required'
  | 'not_applicable'

export type ImportReadinessPhaseSummary = {
  key: ImportReadinessPhaseKey
  label: string
  status: ImportReadinessPhaseStatus
  total: number
  completed: number
  pending: number
  running: number
  failed: number
  stale: number
}

export type ImportRunLifecycleStatus = 'running' | 'success' | 'partial' | 'failed'

export type ImportProductStatusInput = {
  status: ImportRunLifecycleStatus
  canContinue?: boolean
  product?: string
  accountName: string
  downstreamPending?: number
  downstreamRunning?: number
  downstreamFailed?: number
  downstreamStale?: number
  phaseSummaries?: ImportReadinessPhaseSummary[]
  workerFresh?: boolean
}

export type RuntimeWorkerFreshInput = {
  status: string | null
  last_seen_at: Date | string | null
}

const IMPORT_PRODUCT_STATUS_DISPLAY: Record<
  ImportProductStatus,
  { label: string; key: string; params: Record<string, never> }
> = {
  importing: {
    label: 'Importing',
    key: 'operations.import.status.importing',
    params: {},
  },
  import_complete_processing_pending: {
    label: 'Processing',
    key: 'operations.import.status.processing',
    params: {},
  },
  processing: {
    label: 'Processing',
    key: 'operations.import.status.processing',
    params: {},
  },
  delayed: { label: 'Delayed', key: 'operations.import.status.delayed', params: {} },
  stuck: { label: 'Stuck', key: 'operations.import.status.stuck', params: {} },
  partial_needs_continuation: {
    label: 'Needs continuation',
    key: 'operations.import.status.needsContinuation',
    params: {},
  },
  complete: { label: 'Complete', key: 'operations.import.status.complete', params: {} },
  support_required: {
    label: 'Needs support',
    key: 'operations.import.status.needsSupport',
    params: {},
  },
}

export function importProductStatusDisplay(status: ImportProductStatus) {
  return IMPORT_PRODUCT_STATUS_DISPLAY[status]
}

export function normalizeImportRunLifecycleStatus(
  status: string | null,
  finishedAt?: Date | string | null
): ImportRunLifecycleStatus {
  if (!finishedAt && !status) return 'running'
  if (status === 'running') return 'running'
  if (status === 'success') return 'success'
  if (status === 'partial') return 'partial'
  return 'failed'
}

export function isRuntimeWorkerFresh(
  worker: RuntimeWorkerFreshInput | null,
  nowMs = Date.now()
): boolean {
  if (!worker || worker.status !== 'running' || !worker.last_seen_at) return false
  const lastSeen = new Date(worker.last_seen_at)
  if (Number.isNaN(lastSeen.getTime())) return false
  return nowMs - lastSeen.getTime() <= 90_000
}

export function buildImportProductStatus(
  input: ImportProductStatusInput
): ImportProductStatusSummary {
  const phaseSummaries = input.phaseSummaries ?? []
  const downstreamPending =
    input.downstreamPending ?? phaseSummaries.reduce((sum, phase) => sum + phase.pending, 0)
  const downstreamRunning =
    input.downstreamRunning ?? phaseSummaries.reduce((sum, phase) => sum + phase.running, 0)
  const downstreamFailed =
    input.downstreamFailed ?? phaseSummaries.reduce((sum, phase) => sum + phase.failed, 0)
  const downstreamStale =
    input.downstreamStale ?? phaseSummaries.reduce((sum, phase) => sum + phase.stale, 0)
  const downstreamTotal = downstreamPending + downstreamRunning + downstreamFailed
  const productName = input.product === 'mail' ? 'mail' : input.product || 'data'
  const base = {
    downstream_pending: downstreamPending,
    downstream_running: downstreamRunning,
    downstream_failed: downstreamFailed,
    downstream_stale: downstreamStale,
    phase_summaries: phaseSummaries,
  }

  if (input.status === 'running') {
    const display = importProductStatusDisplay('importing')
    return {
      product_status: 'importing',
      product_status_label: 'Importing',
      product_status_key: display.key,
      product_status_params: display.params,
      product_status_detail: `SARA is importing ${productName} for ${input.accountName}.`,
      next_action: null,
      ...base,
    }
  }

  if (input.status === 'partial') {
    const display = importProductStatusDisplay('partial_needs_continuation')
    return {
      product_status: 'partial_needs_continuation',
      product_status_label: 'Needs continuation',
      product_status_key: display.key,
      product_status_params: display.params,
      product_status_detail: `The latest ${productName} import stopped before the selected data was fully imported.`,
      next_action: input.canContinue ? 'continue_import' : 'review_diagnostics',
      ...base,
    }
  }

  if (input.status === 'failed') {
    const productStatus = input.canContinue ? 'partial_needs_continuation' : 'support_required'
    const display = importProductStatusDisplay(productStatus)
    return {
      product_status: productStatus,
      product_status_label: input.canContinue ? 'Needs continuation' : 'Needs support',
      product_status_key: display.key,
      product_status_params: display.params,
      product_status_detail: input.canContinue
        ? `The latest ${productName} import failed, but SARA can continue from already imported data.`
        : `The latest ${productName} import failed and needs review before it can be trusted.`,
      next_action: input.canContinue ? 'continue_import' : 'review_diagnostics',
      ...base,
    }
  }

  if (downstreamStale > 0) {
    const display = importProductStatusDisplay('stuck')
    return {
      product_status: 'stuck',
      product_status_label: 'Stuck',
      product_status_key: display.key,
      product_status_params: display.params,
      product_status_detail: `${downstreamStale} downstream item${
        downstreamStale === 1 ? '' : 's'
      } appear stuck after import.`,
      next_action: 'review_diagnostics',
      ...base,
    }
  }

  if (downstreamFailed > 0) {
    const display = importProductStatusDisplay('support_required')
    return {
      product_status: 'support_required',
      product_status_label: 'Needs support',
      product_status_key: display.key,
      product_status_params: display.params,
      product_status_detail: `${downstreamFailed} downstream item${
        downstreamFailed === 1 ? '' : 's'
      } need attention after import.`,
      next_action: 'review_diagnostics',
      ...base,
    }
  }

  if (downstreamTotal > 0) {
    const workerFresh = input.workerFresh === true
    const productStatus = workerFresh ? 'processing' : 'delayed'
    const display = importProductStatusDisplay(productStatus)
    return {
      product_status: productStatus,
      product_status_label: workerFresh ? 'Processing' : 'Delayed',
      product_status_key: display.key,
      product_status_params: display.params,
      product_status_detail: workerFresh
        ? `${downstreamTotal} downstream item${
            downstreamTotal === 1 ? '' : 's'
          } are still being processed after import.`
        : `${downstreamTotal} downstream item${
            downstreamTotal === 1 ? '' : 's'
          } are waiting, but the worker is not confirmed running.`,
      next_action: workerFresh ? null : 'wait_or_contact_support',
      ...base,
    }
  }

  const display = importProductStatusDisplay('complete')
  return {
    product_status: 'complete',
    product_status_label: 'Complete',
    product_status_key: display.key,
    product_status_params: display.params,
    product_status_detail: `The latest ${productName} import for ${input.accountName} is complete.`,
    next_action: null,
    downstream_pending: 0,
    downstream_running: 0,
    downstream_failed: 0,
    downstream_stale: 0,
    phase_summaries: phaseSummaries,
  }
}
