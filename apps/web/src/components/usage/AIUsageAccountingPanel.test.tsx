import { render as testingRender, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import enSettings from '@/../messages/en/settings.json'

import {
  AIUsageAccountingRequestError,
  type AIUsageAccountingFilters,
  type AIUsageAccountingReport,
} from '@/lib/api/ai-usage-accounting'
import { AIUsageAccountingPanel } from './AIUsageAccountingPanel'

function render(ui: ReactNode) {
  return testingRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const filters: AIUsageAccountingFilters = {
  from: '2026-07-01T00:00:00.000Z',
  to: '2026-08-01T00:00:00.000Z',
  bucket: 'day',
  unmatchedLimit: 100,
}

function report(scope: 'tenant' | 'platform' = 'tenant'): AIUsageAccountingReport {
  return {
    schema: 'sara.ai-usage-accounting.v1',
    scope,
    generated_at: '2026-08-01T00:00:01.000Z',
    query: {
      tenant_id: scope === 'tenant' ? TENANT : null,
      from: filters.from,
      to: filters.to,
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
          tenant_id: TENANT,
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
          period_from: filters.from,
          period_until: filters.to,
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
          tenant_id: TENANT,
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
                model: 'gpt-5.4-mini',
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
                source_revision: 'openai-2026-07',
                effective_from: filters.from,
                effective_until: '2027-01-01T00:00:00.000Z',
              },
            ]
          : [],
    },
    groups: [
      {
        bucket_start: '2026-07-19T00:00:00.000Z',
        bucket_end: '2026-07-20T00:00:00.000Z',
        tenant_id: TENANT,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        workload: 'chat.core',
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
        tenant_id: null,
        provider: 'openai',
        credential_alias: null,
        provider_record_id: 'provider-row-44',
        provider_request_id: null,
        reported_model: 'gpt-5.4-mini',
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

describe('AIUsageAccountingPanel', () => {
  it('renders complete, partial, and unknown quality without turning missing values into zero', () => {
    render(
      <AIUsageAccountingPanel
        scope="tenant"
        initialFilters={filters}
        initialReport={report()}
        autoLoad={false}
      />
    )

    expect(screen.getAllByText('Complete').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Partial').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0)
    expect(screen.getByText('Reservation liability')).toBeTruthy()
    expect(screen.getByText(/Unknown liability 1/)).toBeTruthy()
    expect(screen.getByText('Warn policy')).toBeTruthy()
    expect(screen.queryByText('Observe policy')).toBeNull()
    expect(screen.queryByText('Enforced')).toBeNull()
    expect(screen.getByText(/Would-block diagnostic: yes/)).toBeTruthy()
    expect(
      screen.getByText(/Current policy version: 22222222-2222-4222-8222-222222222222/)
    ).toBeTruthy()
    expect(screen.getByText(/11111111-1111-4111-8111-111111111111/)).toBeTruthy()
    expect(screen.getByText(/Unresolved since/)).toBeTruthy()
    expect(screen.getAllByText(/Other units: 25 items/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Estimated USD 0.00125 \(1\)/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Provider-reported USD 0.0014 \(1\)/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Reconciled USD 0.0013 \(1\)/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Adjustment USD -0.00005 \(1\)/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Unknown cost event \(1\)/).length).toBeGreaterThan(0)
    expect(screen.getByLabelText('Effective known cost quality: Partial')).toBeTruthy()
    expect(screen.queryByLabelText('Effective known cost quality: Complete')).toBeNull()
    expect(screen.getByText(/Reconciliation: Unmatched: 1/)).toBeTruthy()
    expect(screen.getAllByText(/Jul 19, 2026.*UTC/).length).toBeGreaterThan(0)
    expect(screen.getByRole('textbox', { name: 'Provider' })).toBeTruthy()
    expect(screen.getByText(/exact-query text fields/i)).toBeTruthy()
  })

  it('shows active hard enforcement without presenting it as observe-only diagnostics', () => {
    const enforced = report()
    enforced.budget_observation.mode = 'enforce'
    enforced.budget_observation.enforcement_active = true
    enforced.budget_observation.statuses[0].mode = 'enforce'
    enforced.budget_observation.statuses[0].enforcement_active = true
    enforced.budget_observation.statuses[0].would_block = false
    enforced.budget_observation.statuses[0].liability_quality = 'complete'
    enforced.reservation_observation.mode = 'enforce'
    enforced.reservation_observation.enforcement_active = true

    render(
      <AIUsageAccountingPanel
        scope="tenant"
        initialFilters={filters}
        initialReport={enforced}
        autoLoad={false}
      />
    )

    expect(screen.getByText('Enforce policy')).toBeTruthy()
    expect(screen.getByText(/Hard enforcement is active for every effective policy/)).toBeTruthy()
    expect(
      screen.getByText(/Enforcement active: current known liability is within the limit/)
    ).toBeTruthy()
    expect(screen.queryByText(/Hard enforcement is inactive/)).toBeNull()
  })

  it.each([
    [401, 'Sign in required'],
    [403, 'Usage access denied'],
  ])('renders a deterministic %i authorization state', async (status, title) => {
    const loadReport = vi
      .fn()
      .mockRejectedValue(new AIUsageAccountingRequestError(status, 'ACCESS_DENIED', 'denied'))
    render(
      <AIUsageAccountingPanel scope="tenant" initialFilters={filters} loadReport={loadReport} />
    )

    expect(await screen.findByText(title)).toBeTruthy()
  })

  it('propagates the explicit Admin tenant target to the report loader', async () => {
    const loadReport = vi.fn().mockResolvedValue(report('platform'))
    render(
      <AIUsageAccountingPanel
        scope="platform"
        tenantId={TENANT}
        initialFilters={filters}
        loadReport={loadReport}
      />
    )

    await waitFor(() =>
      expect(loadReport).toHaveBeenCalledWith(
        'platform',
        expect.objectContaining({ tenantId: TENANT }),
        expect.any(AbortSignal)
      )
    )
    expect(screen.getByText(new RegExp(`Explicit workspace target: ${TENANT}`))).toBeTruthy()
  })

  it('keeps unmatched evidence and price-source metadata platform-only', () => {
    const tenantReport = report('tenant')
    tenantReport.unmatched_records = report('platform').unmatched_records
    tenantReport.platform_policy = report('platform').platform_policy
    const tenantView = render(
      <AIUsageAccountingPanel
        scope="tenant"
        initialFilters={filters}
        initialReport={tenantReport}
        autoLoad={false}
      />
    )

    expect(screen.queryByText('provider-row-44')).toBeNull()
    expect(screen.queryByText('openai-2026-07')).toBeNull()

    tenantView.unmount()
    render(
      <AIUsageAccountingPanel
        scope="platform"
        initialFilters={filters}
        initialReport={report('platform')}
        autoLoad={false}
      />
    )
    expect(screen.getByText('provider-row-44')).toBeTruthy()
    expect(screen.getByText('openai-2026-07')).toBeTruthy()
    expect(screen.getByText('responses')).toBeTruthy()
    expect(screen.getByText('Specific credential …88888888')).toBeTruthy()
    expect(screen.getByText(/until .*UTC/)).toBeTruthy()
  })

  it('never renders an old Admin report beneath a newly selected tenant label', () => {
    const first = report('platform')
    first.query.tenant_id = TENANT
    const { rerender } = render(
      <AIUsageAccountingPanel
        scope="platform"
        tenantId={TENANT}
        initialFilters={filters}
        initialReport={first}
        autoLoad={false}
      />
    )
    expect(screen.getByText('Provider attempts')).toBeTruthy()

    const nextTenant = '22222222-2222-4222-8222-222222222222'
    rerender(
      <AIUsageAccountingPanel
        scope="platform"
        tenantId={nextTenant}
        initialFilters={filters}
        initialReport={first}
        autoLoad={false}
      />
    )
    expect(screen.getByText(new RegExp(`Explicit workspace target: ${nextTenant}`))).toBeTruthy()
    expect(screen.queryByText('Provider attempts')).toBeNull()
  })
})
