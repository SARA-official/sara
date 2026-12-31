import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database, AIUsageReconciliationState } from '../../../config/database'
import { runAbortableRead } from '../../../config/database-abortable-read'
import { AIUsageRows, type AIUsagePart } from './AIUsageRows'
import type { AIUsageAccountingQuery } from './contracts'

export interface UsageAggregateRow {
  bucketStart: Date
  tenantId: string
  provider: string
  model: string
  workload: string
  attemptCount: number
  succeededCount: number
  failedCount: number
  timedOutCount: number
  cancelledCount: number
  terminalUnknownCount: number
  terminalKnownCount: number
  usageKnownCount: number
  costKnownCount: number
  reconciliationKnownCount: number
  earliestReconciliationUnknownAt: Date | null
  inputTokens: bigint
  cachedInputTokens: bigint
  cacheWriteInputTokens: bigint
  outputTokens: bigint
  reasoningTokens: bigint
  totalTokens: bigint
  audioInputTokens: bigint
  audioOutputTokens: bigint
  otherUnitItemCount: bigint | null
}

export interface CostAggregateRow {
  bucketStart: Date
  tenantId: string
  provider: string
  model: string
  workload: string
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

export interface ReconciliationAggregateRow {
  bucketStart: Date
  tenantId: string
  provider: string
  model: string
  workload: string
  state: AIUsageReconciliationState
  itemCount: number
  lastEvidenceAt: Date
  reconciledThrough: Date | null
  unresolvedSince: Date | null
}

export interface UnmatchedProjectionRow {
  itemId: string
  tenantId: string | null
  provider: string
  credentialAlias: string | null
  providerRecordId: string
  providerRequestId: string | null
  reportedModel: string | null
  sku: string
  unit: string
  quantity: bigint | null
  amountMicros: bigint | null
  currency: string | null
  occurredAt: Date
  evidenceAvailableAt: Date
  state: 'unmatched' | 'disputed' | 'delayed'
  reasonCode: string
  observedAt: Date
}

export interface UnmatchedSummaryRow {
  state: 'unmatched' | 'disputed' | 'delayed'
  itemCount: number
  lastEvidenceAt: Date
  earliestOccurredAt: Date
}

export interface BudgetPolicyRow {
  id: string
  scope: 'platform' | 'tenant'
  tenantId: string | null
  budgetKey: string
  currency: string
  limitMicros: bigint
  warningThresholdBps: number
  mode: 'observe' | 'warn' | 'enforce'
  periodKind: 'day' | 'month'
  periodTimezone: 'UTC'
  effectiveFrom: Date
  effectiveUntil: Date
}

export interface BudgetLiabilityRow {
  tenantId: string
  budgetKey: string
  currency: string
  periodKind: 'day' | 'month'
  periodTimezone: 'UTC'
  periodStart: Date
  periodEnd: Date
  contributingPolicyVersionIds: string[]
  knownLiabilityMicros: bigint
  nonKnownLiabilityCount: number
}

export interface BudgetSpendDailyRow {
  budgetKey?: string
  tenantId: string
  day: Date
  currency: string | null
  knownAmountMicros: bigint
  unknownAttemptCount: number
}

export interface ReservationAggregateRow {
  tenantId: string
  currency: string
  lifecycleState: 'reserve' | 'settle' | 'release' | 'expire' | 'unknown-liability'
  liabilityQuality: 'known' | 'partial' | 'unknown'
  itemCount: number
  liabilityAmountMicros: bigint | null
}

export interface EffectivePriceVersionRow {
  id: string
  scope: 'platform' | 'tenant'
  tenantId: string | null
  provider: string
  credentialAlias: string | null
  model: string
  protocol: string
  sku: string
  unit: string
  currency: string
  rateMicros: bigint
  unitQuantity: bigint
  effectiveFrom: Date
  effectiveUntil: Date
  sourceKind: 'provider_public' | 'provider_reported' | 'contract' | 'manual' | 'migration'
  sourceRevision: string
}

export interface AIUsageAccountingRepository {
  /** Runs one report on its own transaction, which ends in the database when `signal` aborts. */
  forReport?<T>(signal: AbortSignal, work: (repository: AIUsageAccountingRepository) => Promise<T>): Promise<T>
  queryUsage(input: AIUsageAccountingQuery): Promise<UsageAggregateRow[]>
  queryCosts(input: AIUsageAccountingQuery): Promise<CostAggregateRow[]>
  queryReconciliation(input: AIUsageAccountingQuery): Promise<ReconciliationAggregateRow[]>
  queryUnmatchedSummary(input: AIUsageAccountingQuery): Promise<UnmatchedSummaryRow[]>
  queryUnmatched(input: AIUsageAccountingQuery): Promise<UnmatchedProjectionRow[]>
  queryBudgetPolicies(input: {
    tenantIds: string[]
    at: Date
    currency: string | null
  }): Promise<BudgetPolicyRow[]>
  queryBudgetSpend(input: {
    tenantIds: string[]
    from: Date
    to: Date
    currency: string | null
  }): Promise<BudgetSpendDailyRow[]>
  queryBudgetLiabilities(input: { tenantIds: string[]; at: Date }): Promise<BudgetLiabilityRow[]>
  queryReservations(input: AIUsageAccountingQuery): Promise<ReservationAggregateRow[]>
  queryEffectivePrices(input: AIUsageAccountingQuery): Promise<EffectivePriceVersionRow[]>
}

function exactFilters(
  input: AIUsageAccountingQuery,
  alias: 'attempt' | 'item'
): RawBuilder<boolean>[] {
  const column = (name: string) => sql.ref(`${alias}.${name}`)
  const filters: RawBuilder<boolean>[] = []
  if (input.tenantId) filters.push(sql`${column('tenant_id')} = ${input.tenantId}::UUID`)
  if (input.provider) filters.push(sql`${column('resolved_provider')} = ${input.provider}`)
  if (input.model) {
    filters.push(
      alias === 'attempt'
        ? sql`${column('resolved_model')} = ${input.model}`
        : sql`${column('reported_model')} = ${input.model}`
    )
  }
  if (input.workload && alias === 'attempt') {
    filters.push(sql`${column('workload')} = ${input.workload}`)
  }
  return filters
}

function where(filters: RawBuilder<boolean>[]): RawBuilder<unknown> {
  return sql.join(filters, sql` AND `)
}

function timeBucketLiteral(bucket: AIUsageAccountingQuery['bucket']): RawBuilder<unknown> {
  if (bucket === 'hour') return sql.raw("'hour'")
  if (bucket === 'day') return sql.raw("'day'")
  return sql.raw("'month'")
}

function utcBucket(bucket: AIUsageAccountingQuery['bucket'], column: string): RawBuilder<Date> {
  return sql<Date>`(
    date_trunc(${timeBucketLiteral(bucket)}, ${sql.ref(column)} AT TIME ZONE 'UTC')
    AT TIME ZONE 'UTC'
  )`
}

function reconciliationCurrencyMatch(currency: string | null): RawBuilder<boolean> {
  return currency
    ? sql<boolean>`(reconciliation.currency = ${currency} OR reconciliation.currency IS NULL)`
    : sql<boolean>`TRUE`
}

function reconciliationReportCurrencyMatch(currency: string | null): RawBuilder<boolean> {
  return currency
    ? sql<boolean>`(
        reconciliation.currency = ${currency}
        OR (
          reconciliation.currency IS NULL
          AND reconciliation.reconciliation_state IN ('unmatched', 'disputed', 'delayed')
        )
      )`
    : sql<boolean>`TRUE`
}

function asBigInt(value: string | number | bigint | null, fallback = 0n): bigint {
  return value === null ? fallback : BigInt(value)
}

function asCount(value: string | number | bigint): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('Accounting projection count exceeded the safe integer range')
  }
  return parsed
}

interface RawReconciliationRow {
  bucket_start: Date
  tenant_id: string
  resolved_provider: string
  resolved_model: string
  workload: string
  reconciliation_state: AIUsageReconciliationState
  item_count: string
  last_evidence_at: Date
  reconciled_through: Date | null
  unresolved_since: Date | null
}

/** The rows of one key, made on first sight. */
function entry<T>(rows: Map<string, T>, key: string, create: () => T): T {
  let row = rows.get(key)
  if (!row) rows.set(key, (row = create()))
  return row
}

function keyOf(...parts: string[]): string {
  return JSON.stringify(parts)
}

/** In the order of the keys, part by part. */
function ordered<T>(rows: Map<string, T>): T[] {
  return [...rows.entries()]
    .map(([key, row]) => ({ key: JSON.parse(key) as string[], row }))
    .sort((left, right) => {
      const part = left.key.findIndex((value, index) => value !== right.key[index])
      return part < 0 ? 0 : left.key[part]!.localeCompare(right.key[part]!)
    })
    .map(({ row }) => row)
}

function groupKey(bucketStart: Date, tenantId: string, group: { provider: string; model: string; workload: string }): string {
  return keyOf(bucketStart.toISOString(), tenantId, group.provider, group.model, group.workload)
}

function chosen(input: AIUsageAccountingQuery) {
  return (line: { provider: string; model: string; workload: string }) =>
    (!input.provider || line.provider === input.provider) &&
    (!input.model || line.model === input.model) &&
    (!input.workload || line.workload === input.workload)
}

function bucketOf(bucket: AIUsageAccountingQuery['bucket'], start: string): Date {
  const at = new Date(start)
  if (bucket !== 'hour') at.setUTCHours(0)
  if (bucket === 'month') at.setUTCDate(1)
  return at
}

/** The liabilities of the periods around `at`, read from the reservations themselves. */
export async function queryCurrentBudgetLiabilities(db: Kysely<Database>, input: {
  tenantIds: string[]
  at: Date
}): Promise<BudgetLiabilityRow[]> {
  if (input.tenantIds.length === 0) return []
  const tenantIds = sql.join(input.tenantIds.map((tenantId) => sql`${tenantId}::UUID`))
  const result = await sql<{
    tenant_id: string
    budget_key: string
    currency: string
    period_kind: 'day' | 'month'
    period_timezone: 'UTC'
    period_start: Date
    period_end: Date
    contributing_policy_version_ids: string[]
    known_liability_micros: string
    non_known_liability_count: string
  }>`
    SELECT
      tenant_id,
      budget_key,
      currency,
      period_kind,
      period_timezone,
      period_start,
      period_end,
      array_agg(
        DISTINCT policy_version_id::TEXT ORDER BY policy_version_id::TEXT
      ) AS contributing_policy_version_ids,
      COALESCE(sum(COALESCE(liability_amount_micros, 0)::NUMERIC), 0)::NUMERIC
        AS known_liability_micros,
      count(*) FILTER (WHERE liability_quality <> 'known')::BIGINT
        AS non_known_liability_count
    FROM public.ai_budget_reservation_current_v1
    WHERE tenant_id IN (${tenantIds})
      AND period_start <= ${input.at}
      AND ${input.at} < period_end
    GROUP BY tenant_id, budget_key, currency, period_kind, period_timezone,
      period_start, period_end
    ORDER BY tenant_id, budget_key, currency, period_kind, period_timezone,
      period_start, period_end
  `.execute(db)

  return result.rows.map((row) => ({
    tenantId: row.tenant_id,
    budgetKey: row.budget_key,
    currency: row.currency,
    periodKind: row.period_kind,
    periodTimezone: row.period_timezone,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    contributingPolicyVersionIds: row.contributing_policy_version_ids,
    knownLiabilityMicros: asBigInt(row.known_liability_micros),
    nonKnownLiabilityCount: asCount(row.non_known_liability_count),
  }))
}

export class KyselyAIUsageAccountingRepository implements AIUsageAccountingRepository {
  private readonly rows: AIUsageRows

  /** Reads each part of the time range once, so an instance is made for one report and not kept. */
  constructor(private readonly db: Kysely<Database>) {
    this.rows = new AIUsageRows(db)
  }

  forReport<T>(signal: AbortSignal, work: (repository: AIUsageAccountingRepository) => Promise<T>): Promise<T> {
    return runAbortableRead(this.db, signal, transaction => work(new KyselyAIUsageAccountingRepository(transaction)))
  }

  private reported(input: AIUsageAccountingQuery): Promise<AIUsagePart[]> {
    return this.rows.read(input.tenantId, input.from, input.to, input.bucket === 'hour' ? 'hour' : 'day')
  }

  private async partsOf(tenantIds: string[], from: Date, to: Date): Promise<AIUsagePart[]> {
    return (await Promise.all(tenantIds.map(tenantId => this.rows.read(tenantId, from, to)))).flat()
  }

  async queryUsage(input: AIUsageAccountingQuery): Promise<UsageAggregateRow[]> {
    const rows = new Map<string, UsageAggregateRow>()
    for (const part of await this.reported(input)) {
      for (const line of part.attempts.filter(chosen(input))) {
        const bucketStart = bucketOf(input.bucket, line.at)
        const row = entry(rows, groupKey(bucketStart, part.tenantId, line), () => ({
          bucketStart,
          tenantId: part.tenantId,
          provider: line.provider,
          model: line.model,
          workload: line.workload,
          attemptCount: 0,
          succeededCount: 0,
          failedCount: 0,
          timedOutCount: 0,
          cancelledCount: 0,
          terminalUnknownCount: 0,
          terminalKnownCount: 0,
          usageKnownCount: 0,
          costKnownCount: 0,
          reconciliationKnownCount: 0,
          earliestReconciliationUnknownAt: null,
          inputTokens: 0n,
          cachedInputTokens: 0n,
          cacheWriteInputTokens: 0n,
          outputTokens: 0n,
          reasoningTokens: 0n,
          totalTokens: 0n,
          audioInputTokens: 0n,
          audioOutputTokens: 0n,
          otherUnitItemCount: null,
        }))
        row.attemptCount += line.attempts
        row.succeededCount += line.succeeded
        row.failedCount += line.failed
        row.timedOutCount += line.timed_out
        row.cancelledCount += line.cancelled
        row.terminalUnknownCount += line.terminal_unknown
        row.terminalKnownCount += line.terminal_known
        row.usageKnownCount += line.usage_known
        if (!input.currency) row.costKnownCount += line.cost_known
        const startedAt = new Date(line.first_started_at)
        if (!row.earliestReconciliationUnknownAt || startedAt < row.earliestReconciliationUnknownAt) {
          row.earliestReconciliationUnknownAt = startedAt
        }
        row.inputTokens += asBigInt(line.input)
        row.cachedInputTokens += asBigInt(line.cached_input)
        row.cacheWriteInputTokens += asBigInt(line.cache_write_input)
        row.outputTokens += asBigInt(line.output)
        row.reasoningTokens += asBigInt(line.reasoning)
        row.totalTokens += asBigInt(line.total)
        row.audioInputTokens += asBigInt(line.audio_input)
        row.audioOutputTokens += asBigInt(line.audio_output)
        if (line.item_count !== null) row.otherUnitItemCount = (row.otherUnitItemCount ?? 0n) + BigInt(line.item_count)
      }
      if (!input.currency) continue
      for (const line of part.costs.filter(chosen(input))) {
        if (line.currency !== input.currency) continue
        rows.get(groupKey(bucketOf(input.bucket, line.at), part.tenantId, line))!.costKnownCount += line.cost_known
      }
    }
    // Reconciliation evidence arrives per provider statement and is not part of the totals.
    for (const known of await this.queryReconciledGroups(input)) {
      const row = rows.get(groupKey(known.bucket_start, known.tenant_id, {
        provider: known.resolved_provider, model: known.resolved_model, workload: known.workload,
      }))
      if (!row) continue
      row.reconciliationKnownCount = asCount(known.known_count)
      row.earliestReconciliationUnknownAt = known.earliest_unknown_at
    }
    return ordered(rows)
  }

  /** Only groups with a reconciled attempt; in every other group no attempt is reconciled. */
  private async queryReconciledGroups(input: AIUsageAccountingQuery) {
    const bucket = utcBucket(input.bucket, 'attempt.started_at')
    const filters = where([
      sql<boolean>`attempt.started_at >= ${input.from}`,
      sql<boolean>`attempt.started_at < ${input.to}`,
      ...exactFilters(input, 'attempt'),
    ])
    const tenant = input.tenantId ? sql`AND reconciliation.tenant_id = ${input.tenantId}::UUID` : sql``
    const resolvedCurrency = input.currency ? sql`reconciliation.currency = ${input.currency}` : sql`TRUE`
    const result = await sql<{
      bucket_start: Date
      tenant_id: string
      resolved_provider: string
      resolved_model: string
      workload: string
      known_count: string
      earliest_unknown_at: Date | null
    }>`
      WITH known AS MATERIALIZED (
        SELECT reconciliation.tenant_id, reconciliation.attempt_id
        FROM public.ai_usage_reconciliation_current_v1 AS reconciliation
        WHERE reconciliation.attempt_id IS NOT NULL ${tenant}
        GROUP BY reconciliation.tenant_id, reconciliation.attempt_id
        HAVING bool_or(COALESCE(${resolvedCurrency}, FALSE)
            AND reconciliation.reconciliation_state IN ('exact', 'probable', 'adjusted'))
          AND NOT bool_or(${reconciliationCurrencyMatch(input.currency)}
            AND reconciliation.reconciliation_state IN ('unmatched', 'disputed', 'delayed'))
      ), known_group AS (
        SELECT ${bucket} AS bucket_start, attempt.tenant_id, attempt.resolved_provider,
          attempt.resolved_model, attempt.workload, count(*)::BIGINT AS known_count
        FROM known JOIN public.ai_provider_attempt AS attempt
          ON attempt.tenant_id = known.tenant_id AND attempt.id = known.attempt_id
        WHERE ${filters}
        GROUP BY 1, 2, 3, 4, 5
      )
      SELECT known_group.*, (
        SELECT min(attempt.started_at) FROM public.ai_provider_attempt AS attempt
        WHERE ${filters}
          AND attempt.tenant_id = known_group.tenant_id
          AND attempt.resolved_provider = known_group.resolved_provider
          AND attempt.resolved_model = known_group.resolved_model
          AND attempt.workload = known_group.workload
          AND ${bucket} = known_group.bucket_start
          AND NOT EXISTS (SELECT 1 FROM known WHERE known.attempt_id = attempt.id)
      ) AS earliest_unknown_at
      FROM known_group
    `.execute(this.db)
    return result.rows
  }

  async queryCosts(input: AIUsageAccountingQuery): Promise<CostAggregateRow[]> {
    const rows = new Map<string, CostAggregateRow>()
    for (const part of await this.reported(input)) {
      for (const line of part.costs.filter(chosen(input))) {
        if (input.currency && line.currency !== null && line.currency !== input.currency) continue
        const bucketStart = bucketOf(input.bucket, line.at)
        const row = entry(rows, keyOf(bucketStart.toISOString(), part.tenantId, line.provider, line.model, line.workload,
          line.currency ?? '\uffff'), () => ({
          bucketStart,
          tenantId: part.tenantId,
          provider: line.provider,
          model: line.model,
          workload: line.workload,
          currency: line.currency,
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
        }))
        row.estimatedAmountMicros += BigInt(line.estimated)
        row.providerReportedAmountMicros += BigInt(line.reported)
        row.reconciledAmountMicros += BigInt(line.reconciled)
        row.adjustmentAmountMicros += BigInt(line.adjustment)
        if (line.effective !== null) row.effectiveAmountMicros = (row.effectiveAmountMicros ?? 0n) + BigInt(line.effective)
        row.estimatedEventCount += asCount(line.estimated_count)
        row.providerReportedEventCount += asCount(line.reported_count)
        row.reconciledEventCount += asCount(line.reconciled_count)
        row.adjustmentEventCount += asCount(line.adjustment_count)
        row.unknownEventCount += asCount(line.unknown_count)
      }
    }
    return ordered(rows)
  }

  async queryReconciliation(input: AIUsageAccountingQuery): Promise<ReconciliationAggregateRow[]> {
    const bucket = utcBucket(input.bucket, 'attempt.started_at')
    const filters = [
      sql<boolean>`reconciliation.item_occurred_at >= ${input.from}`,
      sql<boolean>`reconciliation.item_occurred_at < ${input.to}`,
      ...exactFilters(input, 'attempt'),
    ]
    if (input.currency) filters.push(reconciliationReportCurrencyMatch(input.currency))
    const result = await sql<RawReconciliationRow>`
      SELECT
        ${bucket} AS bucket_start,
        attempt.tenant_id,
        attempt.resolved_provider,
        attempt.resolved_model,
        attempt.workload,
        reconciliation.reconciliation_state,
        count(*)::BIGINT AS item_count,
        max(reconciliation.evidence_available_at) AS last_evidence_at,
        max(reconciliation.item_occurred_at) FILTER (
          WHERE reconciliation.reconciliation_state IN ('exact', 'probable', 'adjusted')
        ) AS reconciled_through,
        min(reconciliation.item_occurred_at) FILTER (
          WHERE reconciliation.reconciliation_state IN ('unmatched', 'disputed', 'delayed')
        ) AS unresolved_since
      FROM public.ai_usage_reconciliation_current_v1 AS reconciliation
      JOIN public.ai_usage_attempt_projection_v1 AS attempt
        ON attempt.tenant_id = reconciliation.tenant_id
        AND attempt.attempt_id = reconciliation.attempt_id
      WHERE ${where(filters)}
      GROUP BY
        ${bucket},
        attempt.tenant_id,
        attempt.resolved_provider,
        attempt.resolved_model,
        attempt.workload,
        reconciliation.reconciliation_state
      ORDER BY bucket_start, attempt.tenant_id, attempt.resolved_provider,
        attempt.resolved_model, attempt.workload, reconciliation.reconciliation_state
    `.execute(this.db)

    return result.rows.map((row) => ({
      bucketStart: row.bucket_start,
      tenantId: row.tenant_id,
      provider: row.resolved_provider,
      model: row.resolved_model,
      workload: row.workload,
      state: row.reconciliation_state,
      itemCount: asCount(row.item_count),
      lastEvidenceAt: row.last_evidence_at,
      reconciledThrough: row.reconciled_through,
      unresolvedSince: row.unresolved_since,
    }))
  }

  async queryUnmatched(input: AIUsageAccountingQuery): Promise<UnmatchedProjectionRow[]> {
    if (input.scope !== 'platform' || input.workload) return []
    const filters = [
      sql<boolean>`item.item_occurred_at >= ${input.from}`,
      sql<boolean>`item.item_occurred_at < ${input.to}`,
      sql<boolean>`item.reconciliation_state IN ('unmatched', 'disputed', 'delayed')`,
      sql<boolean>`item.attempt_id IS NULL`,
      ...exactFilters(input, 'item'),
    ]
    if (input.currency) {
      filters.push(sql<boolean>`(item.currency = ${input.currency} OR item.currency IS NULL)`)
    }
    const result = await sql<{
      item_id: string
      tenant_id: string | null
      resolved_provider: string
      credential_alias: string | null
      provider_record_id: string
      provider_request_id: string | null
      reported_model: string | null
      sku: string
      unit: string
      quantity: string | null
      amount_micros: string | null
      currency: string | null
      item_occurred_at: Date
      evidence_available_at: Date
      reconciliation_state: 'unmatched' | 'disputed' | 'delayed'
      reason_code: string
      observed_at: Date
    }>`
      SELECT
        item.item_id,
        item.tenant_id,
        item.resolved_provider,
        item.credential_alias,
        item.provider_record_id,
        item.provider_request_id,
        item.reported_model,
        item.sku,
        item.unit,
        item.quantity,
        item.amount_micros,
        item.currency,
        item.item_occurred_at,
        item.evidence_available_at,
        item.reconciliation_state,
        item.reason_code,
        item.observed_at
      FROM public.ai_usage_reconciliation_current_v1 AS item
      WHERE ${where(filters)}
      ORDER BY item.item_occurred_at DESC, item.item_id
      LIMIT ${input.unmatchedLimit}
    `.execute(this.db)

    return result.rows.map((row) => ({
      itemId: row.item_id,
      tenantId: row.tenant_id,
      provider: row.resolved_provider,
      credentialAlias: row.credential_alias,
      providerRecordId: row.provider_record_id,
      providerRequestId: row.provider_request_id,
      reportedModel: row.reported_model,
      sku: row.sku,
      unit: row.unit,
      quantity: row.quantity === null ? null : asBigInt(row.quantity),
      amountMicros: row.amount_micros === null ? null : asBigInt(row.amount_micros),
      currency: row.currency,
      occurredAt: row.item_occurred_at,
      evidenceAvailableAt: row.evidence_available_at,
      state: row.reconciliation_state,
      reasonCode: row.reason_code,
      observedAt: row.observed_at,
    }))
  }

  async queryUnmatchedSummary(input: AIUsageAccountingQuery): Promise<UnmatchedSummaryRow[]> {
    const filters = [
      sql<boolean>`item.item_occurred_at >= ${input.from}`,
      sql<boolean>`item.item_occurred_at < ${input.to}`,
      sql<boolean>`item.reconciliation_state IN ('unmatched', 'disputed', 'delayed')`,
      sql<boolean>`item.attempt_id IS NULL`,
      ...exactFilters(input, 'item'),
    ]
    if (input.currency) {
      filters.push(sql<boolean>`(item.currency = ${input.currency} OR item.currency IS NULL)`)
    }
    const result = await sql<{
      reconciliation_state: 'unmatched' | 'disputed' | 'delayed'
      item_count: string
      last_evidence_at: Date
      earliest_occurred_at: Date
    }>`
      SELECT item.reconciliation_state, count(*)::BIGINT AS item_count,
        max(item.evidence_available_at) AS last_evidence_at,
        min(item.item_occurred_at) AS earliest_occurred_at
      FROM public.ai_usage_reconciliation_current_v1 AS item
      WHERE ${where(filters)}
      GROUP BY item.reconciliation_state
      ORDER BY item.reconciliation_state
    `.execute(this.db)

    return result.rows.map((row) => ({
      state: row.reconciliation_state,
      itemCount: asCount(row.item_count),
      lastEvidenceAt: row.last_evidence_at,
      earliestOccurredAt: row.earliest_occurred_at,
    }))
  }

  async queryBudgetPolicies(input: {
    tenantIds: string[]
    at: Date
    currency: string | null
  }): Promise<BudgetPolicyRow[]> {
    if (input.tenantIds.length === 0) return []
    const tenantIds = sql.join(input.tenantIds.map((tenantId) => sql`${tenantId}::UUID`))
    const currencyFilter = input.currency
      ? sql<boolean>`AND currency = ${input.currency}`
      : sql<boolean>``
    const result = await sql<{
      id: string
      scope: 'platform' | 'tenant'
      tenant_id: string | null
      budget_key: string
      currency: string
      limit_micros: string
      warning_threshold_bps: number
      mode: 'observe' | 'warn' | 'enforce'
      period_kind: 'day' | 'month'
      period_timezone: 'UTC'
      effective_from: Date
      effective_until: Date
    }>`
      SELECT id, scope, tenant_id, budget_key, currency, limit_micros,
        warning_threshold_bps, mode, period_kind, period_timezone, effective_from, effective_until
      FROM public.ai_budget_policy_version
      WHERE effective_from <= ${input.at} AND effective_until > ${input.at}
        AND (scope = 'platform' OR tenant_id IN (${tenantIds}))
        ${currencyFilter}
      ORDER BY budget_key, currency, period_kind, period_timezone, scope, tenant_id
    `.execute(this.db)

    return result.rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      tenantId: row.tenant_id,
      budgetKey: row.budget_key,
      currency: row.currency,
      limitMicros: asBigInt(row.limit_micros),
      warningThresholdBps: row.warning_threshold_bps,
      mode: row.mode,
      periodKind: row.period_kind,
      periodTimezone: row.period_timezone,
      effectiveFrom: row.effective_from,
      effectiveUntil: row.effective_until,
    }))
  }

  async queryBudgetSpend(input: {
    tenantIds: string[]
    from: Date
    to: Date
    currency: string | null
  }): Promise<BudgetSpendDailyRow[]> {
    const rows = new Map<string, BudgetSpendDailyRow>()
    const row = (tenantId: string, line: { at: string; test_pot: boolean }, currency: string | null) => {
      const day = bucketOf('day', line.at)
      const budgetKey = line.test_pot ? 'ai-cost-test' : 'ai-cost-total'
      return entry(rows, keyOf(tenantId, budgetKey, day.toISOString(), currency ?? '\uffff'), () => ({
        tenantId, budgetKey, day, currency, knownAmountMicros: 0n, unknownAttemptCount: 0,
      }))
    }
    for (const part of await this.partsOf(input.tenantIds, input.from, input.to)) {
      for (const line of part.attempts) {
        row(part.tenantId, line, null).unknownAttemptCount += line.attempts - (input.currency ? 0 : line.cost_known)
      }
      for (const line of part.costs) {
        if (line.currency === null || (input.currency && line.currency !== input.currency)) continue
        if (line.effective !== null) row(part.tenantId, line, line.currency).knownAmountMicros += BigInt(line.effective)
        if (input.currency) row(part.tenantId, line, null).unknownAttemptCount -= line.cost_known
      }
    }
    return ordered(rows).filter(spend => spend.currency !== null || spend.unknownAttemptCount > 0)
  }

  async queryBudgetLiabilities(input: {
    tenantIds: string[]
    at: Date
  }): Promise<BudgetLiabilityRow[]> {
    // No period is longer than a month, and reservations after `at` belong to its period too.
    const from = new Date(Date.UTC(input.at.getUTCFullYear(), input.at.getUTCMonth(), 1))
    const until = new Date(Date.UTC(input.at.getUTCFullYear(), input.at.getUTCMonth() + 1, 1))
    const at = input.at.getTime()
    const rows = new Map<string, BudgetLiabilityRow>()
    for (const part of await this.partsOf(input.tenantIds, from, until)) {
      for (const line of part.reservations) {
        if (Date.parse(line.period_start) > at || at >= Date.parse(line.period_end)) continue
        const row = entry(rows, keyOf(part.tenantId, line.budget_key, line.currency, line.period_kind,
          line.period_timezone, line.period_start), () => ({
          tenantId: part.tenantId,
          budgetKey: line.budget_key,
          currency: line.currency,
          periodKind: line.period_kind,
          periodTimezone: line.period_timezone,
          periodStart: new Date(line.period_start),
          periodEnd: new Date(line.period_end),
          contributingPolicyVersionIds: [],
          knownLiabilityMicros: 0n,
          nonKnownLiabilityCount: 0,
        }))
        if (!row.contributingPolicyVersionIds.includes(line.policy_version_id)) {
          row.contributingPolicyVersionIds.push(line.policy_version_id)
        }
        row.knownLiabilityMicros += asBigInt(line.liability)
        if (line.liability_quality !== 'known') row.nonKnownLiabilityCount += line.items
      }
    }
    for (const row of rows.values()) row.contributingPolicyVersionIds.sort()
    return ordered(rows)
  }

  async queryReservations(input: AIUsageAccountingQuery): Promise<ReservationAggregateRow[]> {
    const rows = new Map<string, ReservationAggregateRow>()
    for (const part of await this.reported(input)) {
      for (const line of part.reservations.filter(chosen(input))) {
        if (input.currency && line.currency !== input.currency) continue
        const row = entry(rows, keyOf(part.tenantId, line.currency, line.lifecycle_state, line.liability_quality), () => ({
          tenantId: part.tenantId,
          currency: line.currency,
          lifecycleState: line.lifecycle_state,
          liabilityQuality: line.liability_quality,
          itemCount: 0,
          liabilityAmountMicros: null,
        }))
        row.itemCount += line.items
        if (line.liability !== null) row.liabilityAmountMicros = (row.liabilityAmountMicros ?? 0n) + BigInt(line.liability)
      }
    }
    return ordered(rows)
  }

  async queryEffectivePrices(input: AIUsageAccountingQuery): Promise<EffectivePriceVersionRow[]> {
    if (input.scope !== 'platform') return []
    const at = new Date(input.to.getTime() - 1)
    let query = this.db
      .selectFrom('ai_pricing_version')
      .select([
        'id',
        'scope',
        'tenant_id',
        'resolved_provider',
        'credential_alias',
        'exact_model',
        'protocol',
        'sku',
        'unit',
        'currency',
        'rate_micros',
        'unit_quantity',
        'effective_from',
        'effective_until',
        'source_kind',
        'source_revision',
      ])
      .where('effective_from', '<=', at)
      .where('effective_until', '>', at)

    query = input.tenantId
      ? query.where((expression) =>
          expression.or([
            expression('scope', '=', 'platform'),
            expression.and([
              expression('scope', '=', 'tenant'),
              expression('tenant_id', '=', input.tenantId),
            ]),
          ])
        )
      : query.where('scope', '=', 'platform')
    if (input.provider) query = query.where('resolved_provider', '=', input.provider)
    if (input.model) query = query.where('exact_model', '=', input.model)
    if (input.currency) query = query.where('currency', '=', input.currency)

    const rows = await query
      .orderBy('resolved_provider')
      .orderBy('exact_model')
      .orderBy('protocol')
      .orderBy('sku')
      .orderBy('unit')
      .orderBy('currency')
      .orderBy('scope', 'desc')
      .orderBy('credential_alias')
      .execute()

    return rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      tenantId: row.tenant_id,
      provider: row.resolved_provider,
      credentialAlias: row.credential_alias,
      model: row.exact_model,
      protocol: row.protocol,
      sku: row.sku,
      unit: row.unit,
      currency: row.currency,
      rateMicros: asBigInt(row.rate_micros),
      unitQuantity: asBigInt(row.unit_quantity),
      effectiveFrom: row.effective_from,
      effectiveUntil: row.effective_until,
      sourceKind: row.source_kind,
      sourceRevision: row.source_revision,
    }))
  }
}
