import type {
  AIUsageAccountingGroup,
  AIUsageAccountingReport,
  AIUsageQualityLabel,
} from '@/lib/api/ai-usage-accounting'
import { formatDisplayStamp } from '@/i18n/formats'

export function qualityLabel(quality: AIUsageQualityLabel): string {
  if (quality === 'complete') return 'Complete'
  if (quality === 'partial') return 'Partial'
  return 'Unknown'
}

function integer(value: string): bigint | null {
  return /^-?(?:0|[1-9][0-9]*)$/u.test(value) ? BigInt(value) : null
}

export function formatInteger(
  value: string | bigint | number,
  locale = 'en-US',
  unknown = 'Unknown'
): string {
  const parsed = typeof value === 'bigint' ? value : integer(String(value))
  return parsed === null ? unknown : parsed.toLocaleString(locale)
}

export function formatTokens(
  value: string,
  quality: AIUsageQualityLabel,
  locale = 'en-US',
  unknown = 'Unknown'
): string {
  return quality === 'unknown' ? unknown : formatInteger(value, locale, unknown)
}

export function formatMicros(
  amount: string | null,
  currency: string | null,
  locale = 'en-US',
  unknown = 'Unknown'
): string {
  if (amount === null || currency === null) return unknown
  const parsed = integer(amount)
  if (parsed === null) return unknown
  const sign = parsed < 0n ? '-' : ''
  const absolute = parsed < 0n ? -parsed : parsed
  const whole = absolute / 1_000_000n
  const fraction = (absolute % 1_000_000n).toString().padStart(6, '0').replace(/0+$/u, '')
  const decimalSeparator =
    new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')
      ?.value ?? '.'
  return `${currency} ${sign}${whole.toLocaleString(locale)}${fraction ? `${decimalSeparator}${fraction}` : `${decimalSeparator}00`}`
}

export function formatCoverage(bps: number, locale = 'en-US'): string {
  return `${Number((bps / 100).toFixed(2)).toLocaleString(locale, { maximumFractionDigits: 2 })}%`
}

function formatLagNumber(value: number, locale?: string): string {
  const raw = String(value)
  if (!locale || !raw.includes('.')) return raw
  const decimalSeparator =
    new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')
      ?.value ?? '.'
  return raw.replace('.', decimalSeparator)
}

export function formatLag(seconds: number | null, unknown = 'Unknown', locale?: string): string {
  if (seconds === null) return unknown
  if (seconds < 60) return `${formatLagNumber(seconds, locale)}s`
  if (seconds < 3_600) return `${formatLagNumber(Math.floor(seconds / 60), locale)}m`
  if (seconds < 86_400) return `${formatLagNumber(Math.floor(seconds / 3_600), locale)}h`
  return `${formatLagNumber(Math.floor(seconds / 86_400), locale)}d`
}

export function formatUtcDateTime(value: string, locale = 'en-US'): string {
  return formatDisplayStamp(locale, value, undefined, { style: { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' }, plain: true })
}

export interface AIUsageDisplayCost {
  currency: string | null
  amountMicros: string | null
  estimatedAmountMicros: string
  providerReportedAmountMicros: string
  reconciledAmountMicros: string
  adjustmentAmountMicros: string
  estimatedEvents: number
  providerReportedEvents: number
  reconciledEvents: number
  adjustmentEvents: number
  unknownEvents: number
}

export interface AIUsageDisplayRow {
  key: string
  bucketStart: string
  bucketEnd: string
  provider: string
  model: string
  workload: string
  attempts: number
  succeeded: number
  failed: number
  timedOut: number
  totalTokens: string
  otherUnitItemCount: string | null
  usageQuality: AIUsageQualityLabel
  costQuality: AIUsageQualityLabel
  reconciliationQuality: AIUsageQualityLabel
  costs: AIUsageDisplayCost[]
  reconciliation: AIUsageAccountingGroup['reconciliation']
}

function quality(known: number, total: number): AIUsageQualityLabel {
  if (total === 0 || known === 0) return 'unknown'
  return known === total ? 'complete' : 'partial'
}

interface MutableDisplayRow {
  bucketStart: string
  bucketEnd: string
  provider: string
  model: string
  workload: string
  attempts: number
  succeeded: number
  failed: number
  timedOut: number
  totalTokens: bigint
  otherUnitItemCount: bigint | null
  usageKnown: number
  costKnown: number
  reconciliationKnown: number
  costs: Map<
    string,
    {
      currency: string | null
      amount: bigint | null
      estimated: bigint
      providerReported: bigint
      reconciled: bigint
      adjustment: bigint
      estimatedEvents: number
      providerReportedEvents: number
      reconciledEvents: number
      adjustmentEvents: number
      unknownEvents: number
    }
  >
  reconciliation: AIUsageAccountingGroup['reconciliation']
}

function emptyReconciliation(): AIUsageAccountingGroup['reconciliation'] {
  return { exact: 0, probable: 0, unmatched: 0, disputed: 0, delayed: 0, adjusted: 0 }
}

function displayKey(group: AIUsageAccountingGroup): string {
  return [group.bucket_start, group.bucket_end, group.provider, group.model, group.workload].join(
    '|'
  )
}

function displayCostQuality(row: MutableDisplayRow): AIUsageQualityLabel {
  const base = quality(row.costKnown, row.attempts)
  const costs = [...row.costs.values()]
  if (!costs.some((cost) => cost.unknownEvents > 0)) return base
  return costs.some((cost) => cost.amount !== null) ? 'partial' : 'unknown'
}

function displayReconciliationQuality(row: MutableDisplayRow): AIUsageQualityLabel {
  const unresolved =
    row.reconciliation.unmatched + row.reconciliation.disputed + row.reconciliation.delayed
  if (unresolved === 0) return quality(row.reconciliationKnown, row.attempts)
  const resolved =
    row.reconciliation.exact + row.reconciliation.probable + row.reconciliation.adjusted
  return resolved > 0 ? 'partial' : 'unknown'
}

/** Platform-wide reports are folded across tenant IDs before rendering. */
export function buildAIUsageDisplayRows(report: AIUsageAccountingReport): AIUsageDisplayRow[] {
  const rows = new Map<string, MutableDisplayRow>()
  for (const group of report.groups) {
    const key = displayKey(group)
    const current = rows.get(key) ?? {
      bucketStart: group.bucket_start,
      bucketEnd: group.bucket_end,
      provider: group.provider,
      model: group.model,
      workload: group.workload,
      attempts: 0,
      succeeded: 0,
      failed: 0,
      timedOut: 0,
      totalTokens: 0n,
      otherUnitItemCount: null,
      usageKnown: 0,
      costKnown: 0,
      reconciliationKnown: 0,
      costs: new Map(),
      reconciliation: emptyReconciliation(),
    }
    current.attempts += group.attempts.total
    current.succeeded += group.attempts.succeeded
    current.failed += group.attempts.failed
    current.timedOut += group.attempts.timed_out
    current.totalTokens += integer(group.tokens.total) ?? 0n
    const itemCount = group.other_units.item_count ? integer(group.other_units.item_count) : null
    if (itemCount !== null) {
      current.otherUnitItemCount = (current.otherUnitItemCount ?? 0n) + itemCount
    }
    current.usageKnown += group.coverage.usage_known_count
    current.costKnown += group.coverage.cost_known_count
    current.reconciliationKnown += group.coverage.reconciliation_known_count
    for (const cost of group.costs) {
      const costKey = cost.currency ?? 'unknown'
      const aggregate = current.costs.get(costKey) ?? {
        currency: cost.currency,
        amount: null,
        estimated: 0n,
        providerReported: 0n,
        reconciled: 0n,
        adjustment: 0n,
        estimatedEvents: 0,
        providerReportedEvents: 0,
        reconciledEvents: 0,
        adjustmentEvents: 0,
        unknownEvents: 0,
      }
      const amount = cost.effective_amount_micros ? integer(cost.effective_amount_micros) : null
      if (amount !== null) aggregate.amount = (aggregate.amount ?? 0n) + amount
      aggregate.estimated += integer(cost.estimated_amount_micros) ?? 0n
      aggregate.providerReported += integer(cost.provider_reported_amount_micros) ?? 0n
      aggregate.reconciled += integer(cost.reconciled_amount_micros) ?? 0n
      aggregate.adjustment += integer(cost.adjustment_amount_micros) ?? 0n
      aggregate.estimatedEvents += cost.estimated_event_count
      aggregate.providerReportedEvents += cost.provider_reported_event_count
      aggregate.reconciledEvents += cost.reconciled_event_count
      aggregate.adjustmentEvents += cost.adjustment_event_count
      aggregate.unknownEvents += cost.unknown_event_count
      current.costs.set(costKey, aggregate)
    }
    for (const state of Object.keys(current.reconciliation) as Array<
      keyof AIUsageAccountingGroup['reconciliation']
    >) {
      current.reconciliation[state] += group.reconciliation[state]
    }
    rows.set(key, current)
  }

  return [...rows.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, row]) => ({
      key,
      bucketStart: row.bucketStart,
      bucketEnd: row.bucketEnd,
      provider: row.provider,
      model: row.model,
      workload: row.workload,
      attempts: row.attempts,
      succeeded: row.succeeded,
      failed: row.failed,
      timedOut: row.timedOut,
      totalTokens: row.totalTokens.toString(),
      otherUnitItemCount: row.otherUnitItemCount?.toString() ?? null,
      usageQuality: quality(row.usageKnown, row.attempts),
      costQuality: displayCostQuality(row),
      reconciliationQuality: displayReconciliationQuality(row),
      costs: [...row.costs.values()]
        .sort((left, right) => (left.currency ?? '').localeCompare(right.currency ?? ''))
        .map((cost) => ({
          currency: cost.currency,
          amountMicros: cost.amount?.toString() ?? null,
          estimatedAmountMicros: cost.estimated.toString(),
          providerReportedAmountMicros: cost.providerReported.toString(),
          reconciledAmountMicros: cost.reconciled.toString(),
          adjustmentAmountMicros: cost.adjustment.toString(),
          estimatedEvents: cost.estimatedEvents,
          providerReportedEvents: cost.providerReportedEvents,
          reconciledEvents: cost.reconciledEvents,
          adjustmentEvents: cost.adjustmentEvents,
          unknownEvents: cost.unknownEvents,
        })),
      reconciliation: row.reconciliation,
    }))
}

export function aggregateEffectiveCosts(report: AIUsageAccountingReport): AIUsageDisplayCost[] {
  const costs = new Map<
    string,
    {
      currency: string | null
      amount: bigint | null
      estimated: bigint
      providerReported: bigint
      reconciled: bigint
      adjustment: bigint
      estimatedEvents: number
      providerReportedEvents: number
      reconciledEvents: number
      adjustmentEvents: number
      unknown: number
    }
  >()
  for (const group of report.groups) {
    for (const cost of group.costs) {
      const key = cost.currency ?? 'unknown'
      const current = costs.get(key) ?? {
        currency: cost.currency,
        amount: null,
        estimated: 0n,
        providerReported: 0n,
        reconciled: 0n,
        adjustment: 0n,
        estimatedEvents: 0,
        providerReportedEvents: 0,
        reconciledEvents: 0,
        adjustmentEvents: 0,
        unknown: 0,
      }
      const amount = cost.effective_amount_micros ? integer(cost.effective_amount_micros) : null
      if (amount !== null) current.amount = (current.amount ?? 0n) + amount
      current.estimated += integer(cost.estimated_amount_micros) ?? 0n
      current.providerReported += integer(cost.provider_reported_amount_micros) ?? 0n
      current.reconciled += integer(cost.reconciled_amount_micros) ?? 0n
      current.adjustment += integer(cost.adjustment_amount_micros) ?? 0n
      current.estimatedEvents += cost.estimated_event_count
      current.providerReportedEvents += cost.provider_reported_event_count
      current.reconciledEvents += cost.reconciled_event_count
      current.adjustmentEvents += cost.adjustment_event_count
      current.unknown += cost.unknown_event_count
      costs.set(key, current)
    }
  }
  return [...costs.values()].map((cost) => ({
    currency: cost.currency,
    amountMicros: cost.amount?.toString() ?? null,
    estimatedAmountMicros: cost.estimated.toString(),
    providerReportedAmountMicros: cost.providerReported.toString(),
    reconciledAmountMicros: cost.reconciled.toString(),
    adjustmentAmountMicros: cost.adjustment.toString(),
    estimatedEvents: cost.estimatedEvents,
    providerReportedEvents: cost.providerReportedEvents,
    reconciledEvents: cost.reconciledEvents,
    adjustmentEvents: cost.adjustmentEvents,
    unknownEvents: cost.unknown,
  }))
}

export interface CostSourceLabels {
  estimated: string
  providerReported: string
  reconciled: string
  adjustment: string
  unknownEvent: string
  locale?: string
  unknown?: string
}

const defaultCostSourceLabels: CostSourceLabels = {
  estimated: 'Estimated',
  providerReported: 'Provider-reported',
  reconciled: 'Reconciled',
  adjustment: 'Adjustment',
  unknownEvent: 'Unknown cost event',
}

export function costSourceDetails(
  cost: AIUsageDisplayCost,
  labels: CostSourceLabels = defaultCostSourceLabels
): string[] {
  const eventCount = (count: number) =>
    labels.locale === undefined
      ? String(count)
      : formatInteger(count, labels.locale, labels.unknown)
  const sources: string[] = []
  if (cost.estimatedEvents > 0) {
    sources.push(
      `${labels.estimated} ${formatMicros(cost.estimatedAmountMicros, cost.currency, labels.locale, labels.unknown)} (${eventCount(cost.estimatedEvents)})`
    )
  }
  if (cost.providerReportedEvents > 0) {
    sources.push(
      `${labels.providerReported} ${formatMicros(cost.providerReportedAmountMicros, cost.currency, labels.locale, labels.unknown)} (${eventCount(cost.providerReportedEvents)})`
    )
  }
  if (cost.reconciledEvents > 0) {
    sources.push(
      `${labels.reconciled} ${formatMicros(cost.reconciledAmountMicros, cost.currency, labels.locale, labels.unknown)} (${eventCount(cost.reconciledEvents)})`
    )
  }
  if (cost.adjustmentEvents > 0) {
    sources.push(
      `${labels.adjustment} ${formatMicros(cost.adjustmentAmountMicros, cost.currency, labels.locale, labels.unknown)} (${eventCount(cost.adjustmentEvents)})`
    )
  }
  if (cost.unknownEvents > 0) {
    sources.push(`${labels.unknownEvent} (${eventCount(cost.unknownEvents)})`)
  }
  return sources
}

export function reconciliationDetails(counts: AIUsageAccountingGroup['reconciliation']): string[] {
  return (Object.entries(counts) as Array<[keyof typeof counts, number]>)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${state} ${count}`)
}
