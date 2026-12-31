import { AI_USAGE_ACCOUNTING_EXPORT_SCHEMA, type AIUsageAccountingReport } from './contracts'

export const AI_USAGE_EXPORT_COLUMNS = [
  'export_schema',
  'report_scope',
  'record_type',
  'bucket_start',
  'bucket_end',
  'tenant_id',
  'provider',
  'model',
  'workload',
  'protocol',
  'sku',
  'unit',
  'currency',
  'attempt_count',
  'succeeded_count',
  'failed_count',
  'timed_out_count',
  'cancelled_count',
  'terminal_unknown_count',
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'total_tokens',
  'other_unit_item_count',
  'usage_known_count',
  'usage_unknown_count',
  'cost_known_count',
  'cost_unknown_count',
  'reconciliation_known_count',
  'reconciliation_unknown_count',
  'estimated_amount_micros',
  'provider_reported_amount_micros',
  'reconciled_amount_micros',
  'adjustment_amount_micros',
  'effective_amount_micros',
  'unknown_cost_event_count',
  'reconciliation_state',
  'reconciliation_item_count',
  'reconciliation_last_evidence_at',
  'reconciliation_through',
  'reconciliation_unresolved_since',
  'reconciliation_lag_seconds',
  'reconciliation_lag_as_of',
  'reconciliation_lag_basis',
  'reconciliation_quality',
  'budget_key',
  'budget_status',
  'budget_current_policy_version_id',
  'budget_contributing_policy_version_ids',
  'budget_policy_mode',
  'budget_enforcement_active',
  'budget_would_block',
  'budget_limit_micros',
  'budget_known_amount_micros',
  'budget_unknown_attempt_count',
  'budget_known_liability_micros',
  'budget_unknown_liability_count',
  'budget_liability_quality',
  'reservation_lifecycle_state',
  'reservation_item_count',
  'liability_known_count',
  'liability_partial_count',
  'liability_unknown_count',
  'known_liability_amount_micros',
  'price_version_id',
  'price_scope',
  'price_precedence',
  'credential_scope',
  'rate_micros',
  'unit_quantity',
  'price_source_kind',
  'price_source_revision',
  'effective_from',
  'effective_until',
  'provider_record_id',
  'reason_code',
] as const

export type AIUsageExportColumn = (typeof AI_USAGE_EXPORT_COLUMNS)[number]
export type AIUsageExportRow = Record<AIUsageExportColumn, string>

function row(
  report: AIUsageAccountingReport,
  recordType: string,
  values: Partial<AIUsageExportRow>
): AIUsageExportRow {
  const result = Object.fromEntries(
    AI_USAGE_EXPORT_COLUMNS.map((column) => [column, ''])
  ) as AIUsageExportRow
  result.export_schema = AI_USAGE_ACCOUNTING_EXPORT_SCHEMA
  result.report_scope = report.scope
  result.record_type = recordType
  return Object.assign(result, values)
}

/** Dashboard and export share this exact report projection; no second accounting query exists. */
export function buildAIUsageAccountingExportRows(
  report: AIUsageAccountingReport
): AIUsageExportRow[] {
  const rows: AIUsageExportRow[] = [
    row(report, 'reconciliation_summary', {
      reconciliation_last_evidence_at: report.reconciliation.last_evidence_at ?? '',
      reconciliation_through: report.reconciliation.reconciled_through ?? '',
      reconciliation_unresolved_since: report.reconciliation.unresolved_since ?? '',
      reconciliation_lag_seconds:
        report.reconciliation.lag_seconds === null
          ? ''
          : String(report.reconciliation.lag_seconds),
      reconciliation_lag_as_of: report.reconciliation.lag_as_of,
      reconciliation_lag_basis: report.reconciliation.lag_basis,
      reconciliation_quality: report.reconciliation.quality,
    }),
  ]
  for (const [state, count] of Object.entries(report.reconciliation.counts).sort(([left], [right]) =>
    left.localeCompare(right)
  )) {
    if (count === 0) continue
    rows.push(
      row(report, 'reconciliation_total_count', {
        reconciliation_state: state,
        reconciliation_item_count: String(count),
      })
    )
  }
  for (const group of report.groups) {
    const identity = {
      bucket_start: group.bucket_start,
      bucket_end: group.bucket_end,
      tenant_id: group.tenant_id ?? '',
      provider: group.provider,
      model: group.model,
      workload: group.workload,
    }
    rows.push(
      row(report, 'usage', {
        ...identity,
        attempt_count: String(group.attempts.total),
        succeeded_count: String(group.attempts.succeeded),
        failed_count: String(group.attempts.failed),
        timed_out_count: String(group.attempts.timed_out),
        cancelled_count: String(group.attempts.cancelled),
        terminal_unknown_count: String(group.attempts.terminal_unknown),
        input_tokens: group.tokens.input,
        cached_input_tokens: group.tokens.cached_input,
        cache_write_input_tokens: group.tokens.cache_write_input,
        output_tokens: group.tokens.output,
        reasoning_tokens: group.tokens.reasoning,
        total_tokens: group.tokens.total,
        other_unit_item_count: group.other_units.item_count ?? '',
        usage_known_count: String(group.coverage.usage_known_count),
        usage_unknown_count: String(group.coverage.usage_unknown_count),
        cost_known_count: String(group.coverage.cost_known_count),
        cost_unknown_count: String(group.coverage.cost_unknown_count),
        reconciliation_known_count: String(group.coverage.reconciliation_known_count),
        reconciliation_unknown_count: String(group.coverage.reconciliation_unknown_count),
      })
    )
    for (const cost of group.costs) {
      rows.push(
        row(report, 'cost', {
          ...identity,
          currency: cost.currency ?? '',
          estimated_amount_micros: cost.estimated_amount_micros,
          provider_reported_amount_micros: cost.provider_reported_amount_micros,
          reconciled_amount_micros: cost.reconciled_amount_micros,
          adjustment_amount_micros: cost.adjustment_amount_micros,
          effective_amount_micros: cost.effective_amount_micros ?? '',
          unknown_cost_event_count: String(cost.unknown_event_count),
        })
      )
    }
    for (const [state, count] of Object.entries(group.reconciliation).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      if (count === 0) continue
      rows.push(
        row(report, 'reconciliation', {
          ...identity,
          reconciliation_state: state,
          reconciliation_item_count: String(count),
        })
      )
    }
  }

  for (const budget of report.budget_observation.statuses) {
    rows.push(
      row(report, 'budget_observation', {
        bucket_start: budget.period_from,
        bucket_end: budget.period_until,
        tenant_id: budget.tenant_id,
        currency: budget.currency,
        budget_key: budget.budget_key,
        budget_status: budget.status,
        budget_current_policy_version_id: budget.current_policy_version_id,
        budget_contributing_policy_version_ids: budget.contributing_policy_version_ids.join(';'),
        budget_policy_mode: budget.mode,
        budget_enforcement_active: String(budget.enforcement_active),
        budget_would_block: String(budget.would_block),
        budget_limit_micros: budget.limit_micros,
        budget_known_amount_micros: budget.known_amount_micros,
        budget_unknown_attempt_count: String(budget.unknown_attempt_count),
        budget_known_liability_micros: budget.known_liability_amount_micros,
        budget_unknown_liability_count: String(budget.unknown_liability_count),
        budget_liability_quality: budget.liability_quality,
      })
    )
  }

  for (const reservation of report.reservation_observation.statuses) {
    rows.push(
      row(report, 'reservation_summary', {
        bucket_start: report.query.from,
        bucket_end: report.query.to,
        tenant_id: reservation.tenant_id ?? '',
        currency: reservation.currency,
        liability_known_count: String(reservation.liability_quality_counts.known),
        liability_partial_count: String(reservation.liability_quality_counts.partial),
        liability_unknown_count: String(reservation.liability_quality_counts.unknown),
        known_liability_amount_micros: reservation.known_liability_amount_micros ?? '',
      })
    )
    for (const [state, count] of Object.entries(reservation.lifecycle_counts).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      if (count === 0) continue
      rows.push(
        row(report, 'reservation_lifecycle_count', {
          bucket_start: report.query.from,
          bucket_end: report.query.to,
          tenant_id: reservation.tenant_id ?? '',
          currency: reservation.currency,
          reservation_lifecycle_state: state,
          reservation_item_count: String(count),
        })
      )
    }
  }

  for (const price of report.platform_policy.pricing_versions) {
    rows.push(
      row(report, 'effective_price_version', {
        tenant_id: price.tenant_id ?? '',
        provider: price.provider,
        model: price.model,
        protocol: price.protocol,
        sku: price.sku,
        unit: price.unit,
        currency: price.currency,
        price_version_id: price.price_version_id,
        price_scope: price.scope,
        price_precedence: price.precedence,
        credential_scope: price.credential_scope,
        rate_micros: price.rate_micros,
        unit_quantity: price.unit_quantity,
        price_source_kind: price.source_kind,
        price_source_revision: price.source_revision,
        effective_from: price.effective_from,
        effective_until: price.effective_until,
      })
    )
  }

  for (const unmatched of report.unmatched_records) {
    rows.push(
      row(report, 'unmatched', {
        bucket_start: unmatched.occurred_at,
        tenant_id: unmatched.tenant_id ?? '',
        provider: unmatched.provider,
        model: unmatched.reported_model ?? '',
        sku: unmatched.sku,
        unit: unmatched.unit,
        currency: unmatched.currency ?? '',
        effective_amount_micros: unmatched.amount_micros ?? '',
        reconciliation_state: unmatched.reconciliation_state,
        reconciliation_item_count: '1',
        provider_record_id: unmatched.provider_record_id,
        reason_code: unmatched.reason_code,
      })
    )
  }

  return rows
}

function startsWithSpreadsheetFormula(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (/\s/u.test(character) || codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      continue
    }
    return '=+-@'.includes(character)
  }
  return false
}

export function csvCell(value: string): string {
  const formulaSafe = startsWithSpreadsheetFormula(value) ? `'${value}` : value
  return /[",\r\n]/.test(formulaSafe) ? `"${formulaSafe.replaceAll('"', '""')}"` : formulaSafe
}

export function renderAIUsageAccountingCsv(report: AIUsageAccountingReport): string {
  const rows = buildAIUsageAccountingExportRows(report)
  return [
    AI_USAGE_EXPORT_COLUMNS.join(','),
    ...rows.map((entry) =>
      AI_USAGE_EXPORT_COLUMNS.map((column) => csvCell(entry[column])).join(',')
    ),
  ].join('\r\n')
}

export function aiUsageAccountingExportFilename(report: AIUsageAccountingReport): string {
  const from = report.query.from.slice(0, 10)
  const to = report.query.to.slice(0, 10)
  return `sara-ai-usage-${report.scope}-${from}-${to}.csv`
}
