/**
 * Route-local presentation logic for the sync-health strip on `/emails`.
 *
 * (residual): `sync_run.status` and `sync_run.error` have been honest since #133 but
 * no surface reads them. This module turns the health payload into flat, sorted display rows and
 * one headline sentence, so the page component stays a renderer and the rules that decide what
 * counts as "unhealthy" are unit-testable.
 *
 * Ordering is the product decision here: failures first, then in-flight runs, then never-run
 * accounts, then healthy ones. A block that buries a failing mailbox under six green rows is the
 * blackbox this is meant to remove.
 */
import type {
  SyncHealthAccount,
  SyncHealthProduct,
  SyncHealthResponse,
  SyncRunState,
} from '@/lib/api/sync-health'
import { resolveSyncRunProgress, type SyncRunProgress } from '@/lib/sync-run-progress'

export type SyncHealthTone = 'critical' | 'warning' | 'info' | 'neutral' | 'healthy'

export interface SyncHealthDisplayRow {
  key: string
  accountId: string
  provider: string
  providerLabel: string
  accountName: string
  product: string
  state: SyncRunState
  stateLabel: string
  tone: SyncHealthTone
  startedAt: string | null
  finishedAt: string | null
  progress: SyncRunProgress
  /** Non-null whenever the run recorded anything the operator should read. */
  errorMessage: string | null
  errorSamples: string[]
  errorCount: number | null
  stoppedByOperator: boolean
  /** True when this row is the reason the strip is not green. */
  needsAttention: boolean
}

const STATE_ORDER: Record<SyncRunState, number> = {
  error: 0,
  partial: 1,
  never_run: 2,
  running: 3,
  success: 4,
}

const STATE_LABELS: Record<SyncRunState, string> = {
  error: 'Failed',
  partial: 'Partial',
  never_run: 'Never run',
  running: 'Running',
  success: 'OK',
}

const PROVIDER_LABELS: Record<string, string> = {
  google: 'Google',
  microsoft: 'Microsoft 365',
  imap: 'IMAP',
  telegram: 'Telegram',
  sara: 'SARA',
}

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider
}

/**
 * A `partial` run is only a warning when it actually recorded a failure. #133 also uses `partial`
 * for a run that was budget-capped mid-import, which is normal and must not read as broken.
 */
export function resolveTone(product: SyncHealthProduct): SyncHealthTone {
  if (product.state === 'error') return 'critical'
  if (product.state === 'partial') {
    if (product.error?.stopped_by_operator) return 'neutral'
    return product.error || (product.counters.errors ?? 0) > 0 ? 'warning' : 'info'
  }
  if (product.state === 'never_run') return 'neutral'
  if (product.state === 'running') return 'info'
  return 'healthy'
}

function accountName(account: SyncHealthAccount): string {
  return account.account_email || account.account_label || account.integration_account_id
}

export function toDisplayRows(
  payload: SyncHealthResponse | null | undefined
): SyncHealthDisplayRow[] {
  if (!payload?.accounts?.length) return []

  const rows: SyncHealthDisplayRow[] = []
  for (const account of payload.accounts) {
    for (const product of account.products ?? []) {
      const tone = resolveTone(product)
      rows.push({
        key: `${account.integration_account_id}:${product.product}`,
        accountId: account.integration_account_id,
        provider: account.provider,
        providerLabel: providerLabel(account.provider),
        accountName: accountName(account),
        product: product.product,
        state: product.state,
        stateLabel: STATE_LABELS[product.state] ?? product.state,
        tone,
        startedAt: product.started_at,
        finishedAt: product.finished_at,
        progress: resolveSyncRunProgress(product.counters),
        errorMessage: product.error?.message ?? null,
        errorSamples: product.error?.samples ?? [],
        errorCount: product.counters.errors,
        stoppedByOperator: product.error?.stopped_by_operator === true,
        needsAttention: tone === 'critical' || tone === 'warning',
      })
    }
  }

  return rows.sort((left, right) => {
    const byState = STATE_ORDER[left.state] - STATE_ORDER[right.state]
    if (byState !== 0) return byState
    const byProvider = left.providerLabel.localeCompare(right.providerLabel)
    if (byProvider !== 0) return byProvider
    const byAccount = left.accountName.localeCompare(right.accountName)
    if (byAccount !== 0) return byAccount
    return left.product.localeCompare(right.product)
  })
}

export interface SyncHealthSummary {
  tone: SyncHealthTone
  /** One sentence for the collapsed strip. */
  headline: string
  attentionCount: number
  total: number
  hasData: boolean
}

export function summarizeSyncHealth(rows: readonly SyncHealthDisplayRow[]): SyncHealthSummary {
  if (rows.length === 0) {
    return {
      tone: 'neutral',
      headline: 'No sync runs recorded',
      attentionCount: 0,
      total: 0,
      hasData: false,
    }
  }

  const failed = rows.filter((row) => row.tone === 'critical')
  const warned = rows.filter((row) => row.tone === 'warning')
  const running = rows.filter((row) => row.state === 'running')
  const attention = failed.length + warned.length

  if (attention > 0) {
    const worst = failed[0] ?? warned[0]
    const detail = worst.errorMessage ? ` — ${worst.errorMessage}` : ''
    return {
      tone: failed.length > 0 ? 'critical' : 'warning',
      headline: `${attention} of ${rows.length} syncs need attention${detail}`,
      attentionCount: attention,
      total: rows.length,
      hasData: true,
    }
  }

  if (running.length > 0) {
    return {
      tone: 'info',
      headline: `${running.length} sync${running.length === 1 ? '' : 's'} running · ${rows.length} tracked`,
      attentionCount: 0,
      total: rows.length,
      hasData: true,
    }
  }

  return {
    tone: 'healthy',
    headline: `All ${rows.length} tracked syncs are healthy`,
    attentionCount: 0,
    total: rows.length,
    hasData: true,
  }
}
