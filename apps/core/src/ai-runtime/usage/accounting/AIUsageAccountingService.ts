import { getDatabase } from '../../../config/database'
import {
  KyselyAIUsageAccountingRepository,
  type AIUsageAccountingRepository,
  type BudgetLiabilityRow,
  type BudgetPolicyRow,
  type BudgetSpendDailyRow,
  type CostAggregateRow,
  type EffectivePriceVersionRow,
  type ReconciliationAggregateRow,
  type ReservationAggregateRow,
  type UsageAggregateRow,
} from './AIUsageAccountingRepository'
import {
  AI_USAGE_ACCOUNTING_SCHEMA,
  type AIBudgetObservationStatus,
  type AIUsageAccountingGroup,
  type AIUsageAccountingQuery,
  type AIUsageAccountingReport,
  type AIUsageCostBreakdown,
  type AIUsageCoverage,
  type AIUsageEffectivePriceVersion,
  type AIUsageLiabilityQuality,
  type AIUsagePricePrecedence,
  type AIUsageQualityLabel,
  type AIUsageReconciliationCounts,
  type AIUsageReservationLifecycleState,
  type AIUsageReservationStatus,
} from './contracts'

function emptyReconciliationCounts(): AIUsageReconciliationCounts {
  return { exact: 0, probable: 0, unmatched: 0, disputed: 0, delayed: 0, adjusted: 0 }
}

function quality(known: number, total: number): AIUsageQualityLabel {
  if (total === 0 || known === 0) return 'unknown'
  return known === total ? 'complete' : 'partial'
}

function coverageBps(known: number, total: number): number {
  if (total === 0) return 0
  return Math.floor((known * 10_000) / total)
}

function buildCoverage(input: {
  attemptCount: number
  terminalKnownCount: number
  usageKnownCount: number
  costKnownCount: number
  reconciliationKnownCount: number
}): AIUsageCoverage {
  const usageUnknown = input.attemptCount - input.usageKnownCount
  const costUnknown = input.attemptCount - input.costKnownCount
  const reconciliationUnknown = input.attemptCount - input.reconciliationKnownCount
  return {
    attempt_count: input.attemptCount,
    terminal_known_count: input.terminalKnownCount,
    usage_known_count: input.usageKnownCount,
    usage_unknown_count: usageUnknown,
    cost_known_count: input.costKnownCount,
    cost_unknown_count: costUnknown,
    reconciliation_known_count: input.reconciliationKnownCount,
    reconciliation_unknown_count: reconciliationUnknown,
    usage_coverage_bps: coverageBps(input.usageKnownCount, input.attemptCount),
    cost_coverage_bps: coverageBps(input.costKnownCount, input.attemptCount),
    reconciliation_coverage_bps: coverageBps(input.reconciliationKnownCount, input.attemptCount),
    usage_quality: quality(input.usageKnownCount, input.attemptCount),
    cost_quality: quality(input.costKnownCount, input.attemptCount),
    reconciliation_quality: quality(input.reconciliationKnownCount, input.attemptCount),
  }
}

function bucketEnd(start: Date, bucket: AIUsageAccountingQuery['bucket']): Date {
  const end = new Date(start)
  if (bucket === 'hour') end.setUTCHours(end.getUTCHours() + 1)
  else if (bucket === 'day') end.setUTCDate(end.getUTCDate() + 1)
  else end.setUTCMonth(end.getUTCMonth() + 1)
  return end
}

function groupKey(row: {
  bucketStart: Date
  tenantId: string
  provider: string
  model: string
  workload: string
}): string {
  return JSON.stringify([
    row.bucketStart.toISOString(),
    row.tenantId,
    row.provider,
    row.model,
    row.workload,
  ])
}

function costBreakdown(row: CostAggregateRow): AIUsageCostBreakdown {
  return {
    currency: row.currency,
    estimated_amount_micros: row.estimatedAmountMicros.toString(),
    provider_reported_amount_micros: row.providerReportedAmountMicros.toString(),
    reconciled_amount_micros: row.reconciledAmountMicros.toString(),
    adjustment_amount_micros: row.adjustmentAmountMicros.toString(),
    effective_amount_micros: row.effectiveAmountMicros?.toString() ?? null,
    estimated_event_count: row.estimatedEventCount,
    provider_reported_event_count: row.providerReportedEventCount,
    reconciled_event_count: row.reconciledEventCount,
    adjustment_event_count: row.adjustmentEventCount,
    unknown_event_count: row.unknownEventCount,
  }
}

function mergeGroups(input: {
  query: AIUsageAccountingQuery
  usage: UsageAggregateRow[]
  costs: CostAggregateRow[]
  reconciliation: ReconciliationAggregateRow[]
}): AIUsageAccountingGroup[] {
  const costsByGroup = new Map<string, AIUsageCostBreakdown[]>()
  for (const row of input.costs) {
    const key = groupKey(row)
    const values = costsByGroup.get(key) ?? []
    values.push(costBreakdown(row))
    costsByGroup.set(key, values)
  }

  const reconciliationByGroup = new Map<string, AIUsageReconciliationCounts>()
  for (const row of input.reconciliation) {
    const key = groupKey(row)
    const counts = reconciliationByGroup.get(key) ?? emptyReconciliationCounts()
    counts[row.state] += row.itemCount
    reconciliationByGroup.set(key, counts)
  }

  return input.usage.map((row) => {
    const key = groupKey(row)
    const costs = costsByGroup.get(key) ?? []
    costs.sort((left, right) =>
      (left.currency ?? '\uffff').localeCompare(right.currency ?? '\uffff')
    )
    const groupCoverage = buildCoverage(row)
    const unknownCostEvents = costs.reduce((sum, cost) => sum + cost.unknown_event_count, 0)
    if (unknownCostEvents > 0) {
      groupCoverage.cost_quality = costs.some((cost) => cost.effective_amount_micros !== null)
        ? 'partial'
        : 'unknown'
    }
    const groupReconciliation = reconciliationByGroup.get(key) ?? emptyReconciliationCounts()
    const unresolvedCount =
      groupReconciliation.unmatched + groupReconciliation.disputed + groupReconciliation.delayed
    if (unresolvedCount > 0) {
      const resolvedCount =
        groupReconciliation.exact + groupReconciliation.probable + groupReconciliation.adjusted
      groupCoverage.reconciliation_quality = resolvedCount > 0 ? 'partial' : 'unknown'
    }
    return {
      bucket_start: row.bucketStart.toISOString(),
      bucket_end: bucketEnd(row.bucketStart, input.query.bucket).toISOString(),
      tenant_id: row.tenantId,
      provider: row.provider,
      model: row.model,
      workload: row.workload,
      attempts: {
        total: row.attemptCount,
        succeeded: row.succeededCount,
        failed: row.failedCount,
        timed_out: row.timedOutCount,
        cancelled: row.cancelledCount,
        terminal_unknown: row.terminalUnknownCount,
      },
      tokens: {
        input: row.inputTokens.toString(),
        cached_input: row.cachedInputTokens.toString(),
        cache_write_input: row.cacheWriteInputTokens.toString(),
        output: row.outputTokens.toString(),
        reasoning: row.reasoningTokens.toString(),
        total: row.totalTokens.toString(),
        audio_input: row.audioInputTokens.toString(),
        audio_output: row.audioOutputTokens.toString(),
      },
      other_units: {
        item_count: row.otherUnitItemCount?.toString() ?? null,
      },
      coverage: groupCoverage,
      costs,
      reconciliation: groupReconciliation,
    }
  })
}

interface MutablePlatformCost {
  currency: string | null
  estimatedAmountMicros: bigint
  providerReportedAmountMicros: bigint
  reconciledAmountMicros: bigint
  adjustmentAmountMicros: bigint
  effectiveAmountMicros: bigint | null
  estimatedEventCount: number
  providerReportedEventCount: number
  reconciledEventCount: number
  adjustmentEventCount: number
  unknownEventCount: number
}

interface MutablePlatformGroup {
  bucketStart: string
  bucketEnd: string
  provider: string
  model: string
  workload: string
  attempts: AIUsageAccountingGroup['attempts']
  tokens: Record<keyof AIUsageAccountingGroup['tokens'], bigint>
  otherUnitItemCount: bigint | null
  terminalKnownCount: number
  usageKnownCount: number
  costKnownCount: number
  reconciliationKnownCount: number
  costs: Map<string, MutablePlatformCost>
  reconciliation: AIUsageReconciliationCounts
}

function foldPlatformGroups(groups: AIUsageAccountingGroup[]): AIUsageAccountingGroup[] {
  const folded = new Map<string, MutablePlatformGroup>()
  for (const group of groups) {
    const key = JSON.stringify([
      group.bucket_start,
      group.bucket_end,
      group.provider,
      group.model,
      group.workload,
    ])
    const current = folded.get(key) ?? {
      bucketStart: group.bucket_start,
      bucketEnd: group.bucket_end,
      provider: group.provider,
      model: group.model,
      workload: group.workload,
      attempts: {
        total: 0,
        succeeded: 0,
        failed: 0,
        timed_out: 0,
        cancelled: 0,
        terminal_unknown: 0,
      },
      tokens: {
        input: 0n,
        cached_input: 0n,
        cache_write_input: 0n,
        output: 0n,
        reasoning: 0n,
        total: 0n,
        audio_input: 0n,
        audio_output: 0n,
      },
      otherUnitItemCount: null,
      terminalKnownCount: 0,
      usageKnownCount: 0,
      costKnownCount: 0,
      reconciliationKnownCount: 0,
      costs: new Map<string, MutablePlatformCost>(),
      reconciliation: emptyReconciliationCounts(),
    }
    current.attempts.total += group.attempts.total
    current.attempts.succeeded += group.attempts.succeeded
    current.attempts.failed += group.attempts.failed
    current.attempts.timed_out += group.attempts.timed_out
    current.attempts.cancelled += group.attempts.cancelled
    current.attempts.terminal_unknown += group.attempts.terminal_unknown
    for (const token of Object.keys(current.tokens) as Array<keyof typeof current.tokens>) {
      current.tokens[token] += BigInt(group.tokens[token])
    }
    if (group.other_units.item_count !== null) {
      current.otherUnitItemCount =
        (current.otherUnitItemCount ?? 0n) + BigInt(group.other_units.item_count)
    }
    current.terminalKnownCount += group.coverage.terminal_known_count
    current.usageKnownCount += group.coverage.usage_known_count
    current.costKnownCount += group.coverage.cost_known_count
    current.reconciliationKnownCount += group.coverage.reconciliation_known_count
    for (const cost of group.costs) {
      const costKey = cost.currency ?? '\u0000'
      const aggregate = current.costs.get(costKey) ?? {
        currency: cost.currency,
        estimatedAmountMicros: 0n,
        providerReportedAmountMicros: 0n,
        reconciledAmountMicros: 0n,
        adjustmentAmountMicros: 0n,
        effectiveAmountMicros: null,
        estimatedEventCount: 0,
        providerReportedEventCount: 0,
        reconciledEventCount: 0,
        adjustmentEventCount: 0,
        unknownEventCount: 0,
      }
      aggregate.estimatedAmountMicros += BigInt(cost.estimated_amount_micros)
      aggregate.providerReportedAmountMicros += BigInt(cost.provider_reported_amount_micros)
      aggregate.reconciledAmountMicros += BigInt(cost.reconciled_amount_micros)
      aggregate.adjustmentAmountMicros += BigInt(cost.adjustment_amount_micros)
      if (cost.effective_amount_micros !== null) {
        aggregate.effectiveAmountMicros =
          (aggregate.effectiveAmountMicros ?? 0n) + BigInt(cost.effective_amount_micros)
      }
      aggregate.estimatedEventCount += cost.estimated_event_count
      aggregate.providerReportedEventCount += cost.provider_reported_event_count
      aggregate.reconciledEventCount += cost.reconciled_event_count
      aggregate.adjustmentEventCount += cost.adjustment_event_count
      aggregate.unknownEventCount += cost.unknown_event_count
      current.costs.set(costKey, aggregate)
    }
    for (const state of Object.keys(current.reconciliation) as Array<
      keyof AIUsageReconciliationCounts
    >) {
      current.reconciliation[state] += group.reconciliation[state]
    }
    folded.set(key, current)
  }

  return [...folded.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, row]) => {
      const coverage = buildCoverage({
        attemptCount: row.attempts.total,
        terminalKnownCount: row.terminalKnownCount,
        usageKnownCount: row.usageKnownCount,
        costKnownCount: row.costKnownCount,
        reconciliationKnownCount: row.reconciliationKnownCount,
      })
      const costs = [...row.costs.values()]
        .sort((left, right) =>
          (left.currency ?? '\uffff').localeCompare(right.currency ?? '\uffff')
        )
        .map((cost) => ({
          currency: cost.currency,
          estimated_amount_micros: cost.estimatedAmountMicros.toString(),
          provider_reported_amount_micros: cost.providerReportedAmountMicros.toString(),
          reconciled_amount_micros: cost.reconciledAmountMicros.toString(),
          adjustment_amount_micros: cost.adjustmentAmountMicros.toString(),
          effective_amount_micros: cost.effectiveAmountMicros?.toString() ?? null,
          estimated_event_count: cost.estimatedEventCount,
          provider_reported_event_count: cost.providerReportedEventCount,
          reconciled_event_count: cost.reconciledEventCount,
          adjustment_event_count: cost.adjustmentEventCount,
          unknown_event_count: cost.unknownEventCount,
        }))
      if (costs.some((cost) => cost.unknown_event_count > 0)) {
        coverage.cost_quality = costs.some((cost) => cost.effective_amount_micros !== null)
          ? 'partial'
          : 'unknown'
      }
      const unresolved =
        row.reconciliation.unmatched + row.reconciliation.disputed + row.reconciliation.delayed
      if (unresolved > 0) {
        const resolved =
          row.reconciliation.exact + row.reconciliation.probable + row.reconciliation.adjusted
        coverage.reconciliation_quality = resolved > 0 ? 'partial' : 'unknown'
      }
      return {
        bucket_start: row.bucketStart,
        bucket_end: row.bucketEnd,
        tenant_id: null,
        provider: row.provider,
        model: row.model,
        workload: row.workload,
        attempts: row.attempts,
        tokens: {
          input: row.tokens.input.toString(),
          cached_input: row.tokens.cached_input.toString(),
          cache_write_input: row.tokens.cache_write_input.toString(),
          output: row.tokens.output.toString(),
          reasoning: row.tokens.reasoning.toString(),
          total: row.tokens.total.toString(),
          audio_input: row.tokens.audio_input.toString(),
          audio_output: row.tokens.audio_output.toString(),
        },
        other_units: { item_count: row.otherUnitItemCount?.toString() ?? null },
        coverage,
        costs,
        reconciliation: row.reconciliation,
      }
    })
}

function aggregateCoverage(rows: UsageAggregateRow[]): AIUsageCoverage {
  return buildCoverage(
    rows.reduce(
      (total, row) => ({
        attemptCount: total.attemptCount + row.attemptCount,
        terminalKnownCount: total.terminalKnownCount + row.terminalKnownCount,
        usageKnownCount: total.usageKnownCount + row.usageKnownCount,
        costKnownCount: total.costKnownCount + row.costKnownCount,
        reconciliationKnownCount: total.reconciliationKnownCount + row.reconciliationKnownCount,
      }),
      {
        attemptCount: 0,
        terminalKnownCount: 0,
        usageKnownCount: 0,
        costKnownCount: 0,
        reconciliationKnownCount: 0,
      }
    )
  )
}

function policyIdentity(policy: BudgetPolicyRow): string {
  return [policy.budgetKey, policy.currency, policy.periodKind, policy.periodTimezone].join('|')
}

export function resolveBudgetPolicies(
  tenantIds: string[],
  policies: BudgetPolicyRow[]
): Array<{ tenantId: string; policy: BudgetPolicyRow }> {
  const resolved: Array<{ tenantId: string; policy: BudgetPolicyRow }> = []
  for (const tenantId of tenantIds) {
    const byIdentity = new Map<string, BudgetPolicyRow[]>()
    for (const policy of policies) {
      if (policy.scope === 'tenant' && policy.tenantId !== tenantId) continue
      const identity = policyIdentity(policy)
      const candidates = byIdentity.get(identity) ?? []
      candidates.push(policy)
      byIdentity.set(identity, candidates)
    }
    for (const candidates of byIdentity.values()) {
      const tenant = candidates.filter((candidate) => candidate.scope === 'tenant')
      const winners =
        tenant.length > 0
          ? tenant
          : candidates.filter((candidate) => candidate.scope === 'platform')
      if (winners.length !== 1) {
        throw new Error('Ambiguous active AI budget policy versions')
      }
      resolved.push({ tenantId, policy: winners[0] })
    }
  }
  return resolved.sort((left, right) =>
    [left.tenantId, policyIdentity(left.policy)]
      .join('|')
      .localeCompare([right.tenantId, policyIdentity(right.policy)].join('|'))
  )
}

function periodBounds(
  at: Date,
  periodKind: BudgetPolicyRow['periodKind']
): { from: Date; until: Date } {
  if (periodKind === 'day') {
    const from = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
    const until = new Date(from)
    until.setUTCDate(until.getUTCDate() + 1)
    return { from, until }
  }
  const from = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1))
  const until = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
  return { from, until }
}

function safeRatioBps(amount: bigint, limit: bigint): number {
  const ratio = (amount * 10_000n) / limit
  return ratio > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ratio)
}

function budgetLiabilityIdentity(input: {
  tenantId: string
  budgetKey: string
  currency: string
  periodKind: 'day' | 'month'
  periodTimezone: 'UTC'
  periodStart: Date
  periodEnd: Date
}): string {
  return [
    input.tenantId,
    input.budgetKey,
    input.currency,
    input.periodKind,
    input.periodTimezone,
    input.periodStart.toISOString(),
    input.periodEnd.toISOString(),
  ].join('|')
}

function buildBudgetStatuses(input: {
  resolved: Array<{ tenantId: string; policy: BudgetPolicyRow }>
  spend: BudgetSpendDailyRow[]
  liabilities: BudgetLiabilityRow[]
  asOf: Date
}): AIBudgetObservationStatus[] {
  const liabilityByPolicy = new Map(
    input.liabilities.map((row) => [budgetLiabilityIdentity(row), row])
  )
  return input.resolved.map(({ tenantId, policy }) => {
    const period = periodBounds(input.asOf, policy.periodKind)
    let known = 0n
    let unknownAttempts = 0
    for (const row of input.spend) {
      if (row.tenantId !== tenantId || (row.budgetKey ?? 'ai-cost-total') !== policy.budgetKey ||
          row.day < period.from || row.day >= period.until) continue
      if (row.currency === policy.currency) known += row.knownAmountMicros
      if (row.currency === null) unknownAttempts += row.unknownAttemptCount
    }
    const liability = liabilityByPolicy.get(
      budgetLiabilityIdentity({
        tenantId,
        budgetKey: policy.budgetKey,
        currency: policy.currency,
        periodKind: policy.periodKind,
        periodTimezone: policy.periodTimezone,
        periodStart: period.from,
        periodEnd: period.until,
      })
    )
    const knownLiability = liability?.knownLiabilityMicros ?? 0n
    const unknownLiabilities = liability?.nonKnownLiabilityCount ?? 0
    const liabilityQuality: AIUsageQualityLabel =
      unknownLiabilities === 0 ? 'complete' : knownLiability > 0n ? 'partial' : 'unknown'
    const utilization = safeRatioBps(known, policy.limitMicros)
    const status =
      known >= policy.limitMicros
        ? 'exceeded'
        : unknownAttempts > 0
          ? 'unknown'
          : utilization >= policy.warningThresholdBps
            ? 'warning'
            : 'within'
    return {
      tenant_id: tenantId,
      budget_key: policy.budgetKey,
      currency: policy.currency,
      policy_version_id: policy.id,
      current_policy_version_id: policy.id,
      contributing_policy_version_ids: liability?.contributingPolicyVersionIds ?? [],
      policy_scope: policy.scope,
      mode: policy.mode,
      enforcement_active: policy.mode === 'enforce',
      would_block: knownLiability > policy.limitMicros,
      period_kind: policy.periodKind,
      period_timezone: 'UTC',
      period_from: period.from.toISOString(),
      period_until: period.until.toISOString(),
      limit_micros: policy.limitMicros.toString(),
      warning_threshold_bps: policy.warningThresholdBps,
      known_amount_micros: known.toString(),
      remaining_known_micros: (policy.limitMicros - known).toString(),
      known_liability_amount_micros: knownLiability.toString(),
      unknown_liability_count: unknownLiabilities,
      liability_quality: liabilityQuality,
      utilization_bps: utilization,
      unknown_attempt_count: unknownAttempts,
      status,
    }
  })
}

function budgetEnforcementSummary(
  statuses: AIBudgetObservationStatus[]
): Pick<AIUsageAccountingReport['budget_observation'], 'mode' | 'enforcement_active'> {
  const enforced = statuses.filter((status) => status.enforcement_active).length
  if (enforced === 0) return { mode: 'observe/warn', enforcement_active: false }
  if (enforced === statuses.length) return { mode: 'enforce', enforcement_active: true }
  return { mode: 'mixed', enforcement_active: true }
}

function emptyReservationLifecycleCounts(): Record<AIUsageReservationLifecycleState, number> {
  return { reserve: 0, settle: 0, release: 0, expire: 0, 'unknown-liability': 0 }
}

function emptyLiabilityQualityCounts(): Record<AIUsageLiabilityQuality, number> {
  return { known: 0, partial: 0, unknown: 0 }
}

function buildReservationStatuses(
  rows: ReservationAggregateRow[],
  aggregateTenants: boolean
): AIUsageReservationStatus[] {
  const grouped = new Map<
    string,
    {
      tenantId: string | null
      currency: string
      lifecycleCounts: Record<AIUsageReservationLifecycleState, number>
      qualityCounts: Record<AIUsageLiabilityQuality, number>
      knownAmount: bigint | null
    }
  >()
  for (const row of rows) {
    const key = aggregateTenants ? row.currency : `${row.tenantId}|${row.currency}`
    const current = grouped.get(key) ?? {
      tenantId: aggregateTenants ? null : row.tenantId,
      currency: row.currency,
      lifecycleCounts: emptyReservationLifecycleCounts(),
      qualityCounts: emptyLiabilityQualityCounts(),
      knownAmount: null,
    }
    current.lifecycleCounts[row.lifecycleState] += row.itemCount
    current.qualityCounts[row.liabilityQuality] += row.itemCount
    if (row.liabilityAmountMicros !== null) {
      current.knownAmount = (current.knownAmount ?? 0n) + row.liabilityAmountMicros
    }
    grouped.set(key, current)
  }

  return [...grouped.values()]
    .sort((left, right) =>
      `${left.tenantId}|${left.currency}`.localeCompare(`${right.tenantId}|${right.currency}`)
    )
    .map((entry) => {
      const total = Object.values(entry.qualityCounts).reduce((sum, count) => sum + count, 0)
      const known = entry.qualityCounts.known
      return {
        tenant_id: entry.tenantId,
        currency: entry.currency,
        lifecycle_counts: entry.lifecycleCounts,
        liability_quality_counts: entry.qualityCounts,
        known_liability_amount_micros: entry.knownAmount?.toString() ?? null,
        quality:
          total === 0 || (known === 0 && entry.qualityCounts.partial === 0)
            ? 'unknown'
            : known === total
              ? 'complete'
              : 'partial',
      }
    })
}

function pricePrecedence(row: EffectivePriceVersionRow): AIUsagePricePrecedence {
  if (row.scope === 'tenant') {
    return row.credentialAlias ? 'tenant_credential_override' : 'tenant_default_override'
  }
  return row.credentialAlias ? 'platform_credential_default' : 'platform_default'
}

function mapEffectivePrices(rows: EffectivePriceVersionRow[]): AIUsageEffectivePriceVersion[] {
  return rows.map((row) => ({
    price_version_id: row.id,
    scope: row.scope,
    tenant_id: row.tenantId,
    provider: row.provider,
    model: row.model,
    protocol: row.protocol,
    sku: row.sku,
    unit: row.unit,
    currency: row.currency,
    rate_micros: row.rateMicros.toString(),
    unit_quantity: row.unitQuantity.toString(),
    credential_alias: row.credentialAlias,
    credential_scope: row.credentialAlias ? 'specific_credential' : 'all_credentials',
    precedence: pricePrecedence(row),
    source_kind: row.sourceKind,
    source_revision: row.sourceRevision,
    effective_from: row.effectiveFrom.toISOString(),
    effective_until: row.effectiveUntil.toISOString(),
  }))
}

export class AIUsageAccountingService {
  constructor(
    private readonly repository: AIUsageAccountingRepository,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** `signal` is the reader's: when it aborts, the report's statement ends in the database too. */
  async getReport(
    query: AIUsageAccountingQuery,
    signal: AbortSignal = new AbortController().signal
  ): Promise<AIUsageAccountingReport> {
    return this.repository.forReport
      ? this.repository.forReport(signal, repository => this.buildReport(repository, query))
      : this.buildReport(this.repository, query)
  }

  private async buildReport(
    repository: AIUsageAccountingRepository,
    query: AIUsageAccountingQuery
  ): Promise<AIUsageAccountingReport> {
    const [usage, costs, reconciliation, unmatchedSummary, unmatched, reservations, prices] =
      await Promise.all([
        repository.queryUsage(query),
        repository.queryCosts(query),
        repository.queryReconciliation(query),
        repository.queryUnmatchedSummary(query),
        repository.queryUnmatched(query),
        repository.queryReservations(query),
        repository.queryEffectivePrices(query),
      ])
    const platformAggregate = query.scope === 'platform' && query.tenantId === null
    const generatedAt = this.now()
    const coverage = aggregateCoverage(usage)
    const tenantIds = [...new Set(usage.map((row) => row.tenantId))]
    if (query.tenantId && !tenantIds.includes(query.tenantId)) tenantIds.push(query.tenantId)
    tenantIds.sort()

    const policyAt = new Date(query.to.getTime() - 1)
    const policies = platformAggregate
      ? []
      : await repository.queryBudgetPolicies({
          tenantIds,
          at: policyAt,
          currency: query.currency,
        })
    const resolvedPolicies = resolveBudgetPolicies(tenantIds, policies)
    let budgetSpend: BudgetSpendDailyRow[] = []
    let budgetLiabilities: BudgetLiabilityRow[] = []
    if (resolvedPolicies.length > 0) {
      const earliest = resolvedPolicies.reduce((current, entry) => {
        const candidate = periodBounds(policyAt, entry.policy.periodKind).from
        return candidate < current ? candidate : current
      }, query.to)
      const observations = await Promise.all([
        repository.queryBudgetSpend({
          tenantIds,
          from: earliest,
          to: query.to,
          currency: query.currency,
        }),
        repository.queryBudgetLiabilities({ tenantIds, at: policyAt }),
      ])
      budgetSpend = observations[0]
      budgetLiabilities = observations[1]
    }

    const reconciliationCounts = emptyReconciliationCounts()
    let lastEvidenceAt: Date | null = null
    let latestResolvedAt: Date | null = null
    let earliestUnresolvedAt: Date | null = null
    for (const row of usage) {
      if (
        row.earliestReconciliationUnknownAt &&
        (!earliestUnresolvedAt || row.earliestReconciliationUnknownAt < earliestUnresolvedAt)
      ) {
        earliestUnresolvedAt = row.earliestReconciliationUnknownAt
      }
    }
    for (const row of reconciliation) {
      reconciliationCounts[row.state] += row.itemCount
      if (!lastEvidenceAt || row.lastEvidenceAt > lastEvidenceAt)
        lastEvidenceAt = row.lastEvidenceAt
      if (
        row.reconciledThrough &&
        (!latestResolvedAt || row.reconciledThrough > latestResolvedAt)
      ) {
        latestResolvedAt = row.reconciledThrough
      }
      if (
        row.unresolvedSince &&
        (!earliestUnresolvedAt || row.unresolvedSince < earliestUnresolvedAt)
      ) {
        earliestUnresolvedAt = row.unresolvedSince
      }
    }
    for (const row of unmatchedSummary) {
      reconciliationCounts[row.state] += row.itemCount
      if (!lastEvidenceAt || row.lastEvidenceAt > lastEvidenceAt)
        lastEvidenceAt = row.lastEvidenceAt
      if (!earliestUnresolvedAt || row.earliestOccurredAt < earliestUnresolvedAt) {
        earliestUnresolvedAt = row.earliestOccurredAt
      }
    }

    const unresolvedCount =
      reconciliationCounts.unmatched + reconciliationCounts.disputed + reconciliationCounts.delayed
    const resolvedCount =
      reconciliationCounts.exact + reconciliationCounts.probable + reconciliationCounts.adjusted
    if (costs.some((row) => row.unknownEventCount > 0)) {
      coverage.cost_quality = costs.some((row) => row.effectiveAmountMicros !== null)
        ? 'partial'
        : 'unknown'
    }
    if (unresolvedCount > 0) {
      coverage.reconciliation_quality = resolvedCount > 0 ? 'partial' : 'unknown'
    }
    const reconciledThrough = (() => {
      if (!latestResolvedAt) return null
      if (!earliestUnresolvedAt || earliestUnresolvedAt > latestResolvedAt) return latestResolvedAt
      if (earliestUnresolvedAt <= query.from) return null
      return new Date(earliestUnresolvedAt.getTime() - 1)
    })()
    const lagReference = earliestUnresolvedAt ?? reconciledThrough
    const groups = mergeGroups({ query, usage, costs, reconciliation })
    const visibleGroups = platformAggregate ? foldPlatformGroups(groups) : groups
    const visibleUnmatched =
      query.scope !== 'platform'
        ? []
        : unmatched.filter((row) =>
            platformAggregate ? row.tenantId === null : row.tenantId === query.tenantId
          )

    const budgetStatuses = buildBudgetStatuses({
      resolved: resolvedPolicies,
      spend: budgetSpend,
      liabilities: budgetLiabilities,
      asOf: policyAt,
    })
    const budgetEnforcement = budgetEnforcementSummary(budgetStatuses)

    return {
      schema: AI_USAGE_ACCOUNTING_SCHEMA,
      scope: query.scope,
      generated_at: generatedAt.toISOString(),
      query: {
        tenant_id: query.tenantId,
        from: query.from.toISOString(),
        to: query.to.toISOString(),
        bucket: query.bucket,
        provider: query.provider,
        model: query.model,
        workload: query.workload,
        currency: query.currency,
        timezone: 'UTC',
      },
      coverage,
      reconciliation: {
        counts: reconciliationCounts,
        last_evidence_at: lastEvidenceAt?.toISOString() ?? null,
        reconciled_through: reconciledThrough?.toISOString() ?? null,
        unresolved_since: earliestUnresolvedAt?.toISOString() ?? null,
        lag_seconds: lagReference
          ? Math.max(0, Math.floor((generatedAt.getTime() - lagReference.getTime()) / 1000))
          : null,
        lag_as_of: generatedAt.toISOString(),
        lag_basis: earliestUnresolvedAt
          ? 'earliest_unresolved'
          : reconciledThrough
            ? 'latest_resolved'
            : 'unknown',
        quality: coverage.reconciliation_quality,
      },
      budget_observation: {
        ...budgetEnforcement,
        statuses: budgetStatuses,
      },
      reservation_observation: {
        ...budgetEnforcement,
        statuses: buildReservationStatuses(reservations, platformAggregate),
      },
      platform_policy: {
        available: query.scope === 'platform',
        pricing_as_of: query.scope === 'platform' ? policyAt.toISOString() : null,
        pricing_versions: query.scope === 'platform' ? mapEffectivePrices(prices) : [],
      },
      groups: visibleGroups,
      unmatched_records: visibleUnmatched.map((row) => ({
        item_id: row.itemId,
        tenant_id: row.tenantId,
        provider: row.provider,
        credential_alias: row.credentialAlias,
        provider_record_id: row.providerRecordId,
        provider_request_id: row.providerRequestId,
        reported_model: row.reportedModel,
        sku: row.sku,
        unit: row.unit,
        quantity: row.quantity?.toString() ?? null,
        amount_micros: row.amountMicros?.toString() ?? null,
        currency: row.currency,
        occurred_at: row.occurredAt.toISOString(),
        evidence_available_at: row.evidenceAvailableAt.toISOString(),
        reconciliation_state: row.state,
        reason_code: row.reasonCode,
        observed_at: row.observedAt.toISOString(),
        lag_seconds: Math.max(
          0,
          Math.floor((generatedAt.getTime() - row.occurredAt.getTime()) / 1000)
        ),
      })),
    }
  }
}

export const aiUsageAccountingService = new AIUsageAccountingService(
  new KyselyAIUsageAccountingRepository(getDatabase())
)
