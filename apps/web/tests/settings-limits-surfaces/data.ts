import type { EffectiveChatUploadLimits } from '../../src/components/settings/upload-limits/api'
import type {
  AIUsageAccountingFilters,
  AIUsageAccountingReport,
  AIUsageAccountingScope,
} from '../../src/lib/api/ai-usage-accounting'

export const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const MiB = 1024 * 1024
const GiB = 1024 * 1024 * 1024

export const FILTERS: AIUsageAccountingFilters = {
  from: '2026-07-01T00:00:00.000Z',
  to: '2026-08-01T00:00:00.000Z',
  bucket: 'day',
  unmatchedLimit: 100,
}

export const UPLOAD_POLICY: EffectiveChatUploadLimits = {
  schemaVersion: 1,
  effective: {
    maxFilesPerMessage: 12,
    maxAggregateBytes: 200 * MiB,
    maxFileBytes: 10 * MiB,
  },
  fields: {
    maxFilesPerMessage: {
      value: 12,
      source: 'tenant_override',
      tenantOverride: 12,
      platformDefault: 40,
      platformMaximum: 50,
      hardCeiling: 50,
    },
    maxAggregateBytes: {
      value: 200 * MiB,
      source: 'platform_default',
      tenantOverride: null,
      platformDefault: 200 * MiB,
      platformMaximum: 250 * MiB,
      hardCeiling: 250 * MiB,
    },
    maxFileBytes: {
      value: 10 * MiB,
      source: 'tenant_override',
      tenantOverride: 10 * MiB,
      platformDefault: 20 * MiB,
      platformMaximum: 30 * MiB,
      hardCeiling: 30 * MiB,
    },
  },
  tenantOverrides: {
    maxFilesPerMessage: 12,
    maxAggregateBytes: null,
    maxFileBytes: 10 * MiB,
  },
  tenantRevision: 4,
  platformDefaults: {
    maxFilesPerMessage: 40,
    maxAggregateBytes: 200 * MiB,
    maxFileBytes: 20 * MiB,
  },
  platformMaximums: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  platformRevision: 2,
  hardCeilings: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  editable: false,
}

export const UPLOAD_USAGE = {
  schemaVersion: 1 as const,
  measuredAt: '2026-07-19T00:00:00.000Z',
  usage: {
    storageLogicalBytes: GiB,
    storageObjectCount: 20,
    activeDraftBytes: 10 * MiB,
    activeDraftCount: 2,
    reservedBytes: 5 * MiB,
    concurrentRequests: 1,
    ingressBytes24h: 2 * GiB,
    reclaimPending: 3,
    reclaimFailed: 0,
  },
  quotas: {
    storageLogicalBytes: 100 * GiB,
    storageObjectCount: 250_000,
    activeDraftBytes: GiB,
    activeDraftCount: 200,
    dailyIngressBytes: 25 * GiB,
    concurrentRequests: 4,
  },
}

export function usageReport(
  scope: AIUsageAccountingScope,
  tenantId: string = TENANT_ID
): AIUsageAccountingReport {
  const target = scope === 'tenant' ? TENANT_ID : tenantId
  return {
    schema: 'sara.ai-usage-accounting.v1',
    scope,
    generated_at: '2026-08-01T00:00:01.000Z',
    query: {
      tenant_id: target,
      from: FILTERS.from,
      to: FILTERS.to,
      bucket: 'day',
      provider: null,
      model: null,
      workload: null,
      currency: null,
      timezone: 'UTC',
    },
    coverage: {
      attempt_count: 2,
      terminal_known_count: 2,
      usage_known_count: 2,
      usage_unknown_count: 0,
      cost_known_count: 1,
      cost_unknown_count: 1,
      reconciliation_known_count: 0,
      reconciliation_unknown_count: 2,
      usage_coverage_bps: 10_000,
      cost_coverage_bps: 5_000,
      reconciliation_coverage_bps: 0,
      usage_quality: 'complete',
      cost_quality: 'partial',
      reconciliation_quality: 'unknown',
    },
    reconciliation: {
      counts: { exact: 0, probable: 0, unmatched: 1, disputed: 0, delayed: 0, adjusted: 0 },
      last_evidence_at: '2026-07-31T12:00:00.000Z',
      reconciled_through: null,
      unresolved_since: '2026-07-15T00:00:00.000Z',
      lag_seconds: 1_468_800,
      lag_as_of: '2026-08-01T00:00:00.000Z',
      lag_basis: 'earliest_unresolved',
      quality: 'unknown',
    },
    budget_observation: {
      mode: 'observe/warn',
      enforcement_active: false,
      statuses: [
        {
          tenant_id: target,
          budget_key: 'ai_cost',
          currency: 'USD',
          policy_version_id: '22222222-2222-4222-8222-222222222222',
          current_policy_version_id: '22222222-2222-4222-8222-222222222222',
          contributing_policy_version_ids: [
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
          ],
          policy_scope: 'platform',
          mode: 'warn',
          enforcement_active: false,
          would_block: true,
          period_kind: 'month',
          period_timezone: 'UTC',
          period_from: FILTERS.from,
          period_until: FILTERS.to,
          limit_micros: '10000000',
          warning_threshold_bps: 8_000,
          known_amount_micros: '1250',
          remaining_known_micros: '9998750',
          known_liability_amount_micros: '10000001',
          unknown_liability_count: 1,
          liability_quality: 'partial',
          utilization_bps: 12,
          unknown_attempt_count: 1,
          status: 'unknown',
        },
      ],
    },
    reservation_observation: {
      mode: 'observe/warn',
      enforcement_active: false,
      statuses: [
        {
          tenant_id: target,
          currency: 'USD',
          lifecycle_counts: {
            reserve: 1,
            settle: 0,
            release: 0,
            expire: 1,
            'unknown-liability': 1,
          },
          liability_quality_counts: { known: 1, partial: 1, unknown: 1 },
          known_liability_amount_micros: '5000',
          quality: 'partial',
        },
      ],
    },
    platform_policy: {
      available: scope === 'platform',
      pricing_as_of: scope === 'platform' ? '2026-07-31T23:59:59.999Z' : null,
      pricing_versions:
        scope === 'platform'
          ? [
              {
                price_version_id: '33333333-3333-4333-8333-333333333333',
                scope: 'platform',
                tenant_id: null,
                provider: 'openai',
                model: 'gpt-5.4-mini-with-a-long-exact-provider-identifier',
                protocol: 'responses',
                sku: 'input',
                unit: 'token',
                currency: 'USD',
                rate_micros: '15',
                unit_quantity: '1000000',
                credential_alias: '88888888-8888-4888-8888-888888888888',
                credential_scope: 'specific_credential',
                precedence: 'platform_credential_default',
                source_kind: 'provider_public',
                source_revision: 'openai-2026-07-long-revision',
                effective_from: FILTERS.from,
                effective_until: '2027-01-01T00:00:00.000Z',
              },
            ]
          : [],
    },
    groups: [
      {
        bucket_start: '2026-07-19T00:00:00.000Z',
        bucket_end: '2026-07-20T00:00:00.000Z',
        tenant_id: target,
        provider: 'openai',
        model: 'gpt-5.4-mini-with-a-long-exact-provider-identifier',
        workload: 'chat.core.long-exact-workload-identifier',
        attempts: {
          total: 2,
          succeeded: 2,
          failed: 0,
          timed_out: 0,
          cancelled: 0,
          terminal_unknown: 0,
        },
        tokens: {
          input: '750',
          cached_input: '100',
          cache_write_input: '0',
          output: '250',
          reasoning: '50',
          total: '1000',
          audio_input: '0',
          audio_output: '0',
        },
        other_units: { item_count: '25' },
        coverage: {
          attempt_count: 2,
          terminal_known_count: 2,
          usage_known_count: 2,
          usage_unknown_count: 0,
          cost_known_count: 1,
          cost_unknown_count: 1,
          reconciliation_known_count: 0,
          reconciliation_unknown_count: 2,
          usage_coverage_bps: 10_000,
          cost_coverage_bps: 5_000,
          reconciliation_coverage_bps: 0,
          usage_quality: 'complete',
          cost_quality: 'partial',
          reconciliation_quality: 'unknown',
        },
        costs: [
          {
            currency: 'USD',
            estimated_amount_micros: '1250',
            provider_reported_amount_micros: '1400',
            reconciled_amount_micros: '1300',
            adjustment_amount_micros: '-50',
            effective_amount_micros: '1250',
            estimated_event_count: 1,
            provider_reported_event_count: 1,
            reconciled_event_count: 1,
            adjustment_event_count: 1,
            unknown_event_count: 1,
          },
        ],
        reconciliation: {
          exact: 0,
          probable: 0,
          unmatched: 1,
          disputed: 0,
          delayed: 0,
          adjusted: 0,
        },
      },
    ],
    unmatched_records: [
      {
        item_id: '44444444-4444-4444-8444-444444444444',
        tenant_id: target,
        provider: 'openai',
        credential_alias: null,
        provider_record_id: 'provider-row-with-a-long-content-free-identifier-44',
        provider_request_id: null,
        reported_model: 'gpt-5.4-mini-with-a-long-exact-provider-identifier',
        sku: 'input',
        unit: 'token',
        quantity: null,
        amount_micros: null,
        currency: null,
        occurred_at: '2026-07-30T00:00:00.000Z',
        evidence_available_at: '2026-07-31T00:00:00.000Z',
        reconciliation_state: 'unmatched',
        reason_code: 'provider_request_missing',
        observed_at: '2026-07-31T00:00:01.000Z',
        lag_seconds: 86_400,
      },
    ],
  }
}

export function unknownUsageReport(): AIUsageAccountingReport {
  const report = usageReport('tenant')
  report.coverage = {
    attempt_count: 0,
    terminal_known_count: 0,
    usage_known_count: 0,
    usage_unknown_count: 0,
    cost_known_count: 0,
    cost_unknown_count: 0,
    reconciliation_known_count: 0,
    reconciliation_unknown_count: 0,
    usage_coverage_bps: 0,
    cost_coverage_bps: 0,
    reconciliation_coverage_bps: 0,
    usage_quality: 'unknown',
    cost_quality: 'unknown',
    reconciliation_quality: 'unknown',
  }
  report.groups = []
  report.budget_observation.statuses = []
  report.reservation_observation.statuses = []
  report.reconciliation = {
    counts: { exact: 0, probable: 0, unmatched: 0, disputed: 0, delayed: 0, adjusted: 0 },
    last_evidence_at: null,
    reconciled_through: null,
    unresolved_since: null,
    lag_seconds: null,
    lag_as_of: report.generated_at,
    lag_basis: 'unknown',
    quality: 'unknown',
  }
  return report
}
