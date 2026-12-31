import { describe, expect, it } from 'vitest'
import type { AIUsageAccountingRepository } from './AIUsageAccountingRepository'
import { AIUsageAccountingService } from './AIUsageAccountingService'
import type { AIUsageAccountingQuery } from './contracts'
import { buildAIUsageAccountingExportRows, csvCell, renderAIUsageAccountingCsv } from './export'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const BUCKET = new Date('2026-07-19T00:00:00.000Z')
const FROM = new Date('2026-07-01T00:00:00.000Z')
const TO = new Date('2026-08-01T00:00:00.000Z')
const GENERATED_AT = new Date('2026-08-01T00:00:01.000Z')

function query(scope: 'tenant' | 'platform' = 'platform'): AIUsageAccountingQuery {
  return {
    scope,
    tenantId: scope === 'tenant' ? TENANT : null,
    from: FROM,
    to: TO,
    bucket: 'day',
    provider: null,
    model: null,
    workload: null,
    currency: null,
    unmatchedLimit: 100,
  }
}

function repository(): AIUsageAccountingRepository {
  return {
    queryUsage: async () => [
      {
        bucketStart: BUCKET,
        tenantId: TENANT,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        workload: 'chat.core',
        attemptCount: 2,
        succeededCount: 1,
        failedCount: 0,
        timedOutCount: 0,
        cancelledCount: 0,
        terminalUnknownCount: 1,
        terminalKnownCount: 1,
        usageKnownCount: 1,
        costKnownCount: 1,
        reconciliationKnownCount: 1,
        earliestReconciliationUnknownAt: null,
        inputTokens: 750n,
        cachedInputTokens: 100n,
        cacheWriteInputTokens: 0n,
        outputTokens: 250n,
        reasoningTokens: 50n,
        totalTokens: 1_000n,
        audioInputTokens: 0n,
        audioOutputTokens: 0n,
        otherUnitItemCount: null,
      },
    ],
    queryCosts: async () => [
      {
        bucketStart: BUCKET,
        tenantId: TENANT,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        workload: 'chat.core',
        currency: 'USD',
        estimatedAmountMicros: 1_500n,
        providerReportedAmountMicros: 0n,
        reconciledAmountMicros: 0n,
        adjustmentAmountMicros: 0n,
        effectiveAmountMicros: 1_500n,
        estimatedEventCount: 1,
        providerReportedEventCount: 0,
        reconciledEventCount: 0,
        adjustmentEventCount: 0,
        unknownEventCount: 1,
      },
    ],
    queryReconciliation: async () => [
      {
        bucketStart: BUCKET,
        tenantId: TENANT,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        workload: 'chat.core',
        state: 'exact',
        itemCount: 1,
        lastEvidenceAt: new Date('2026-07-20T00:00:00.000Z'),
        reconciledThrough: new Date('2026-07-19T12:00:00.000Z'),
        unresolvedSince: null,
      },
    ],
    queryUnmatchedSummary: async () => [
      {
        state: 'unmatched',
        itemCount: 2,
        lastEvidenceAt: new Date('2026-07-25T00:00:00.000Z'),
        earliestOccurredAt: new Date('2026-07-10T00:00:00.000Z'),
      },
    ],
    queryUnmatched: async () => [
      {
        itemId: '22222222-2222-4222-8222-222222222222',
        tenantId: TENANT,
        provider: 'openai',
        credentialAlias: null,
        providerRecordId: 'invoice-line-22',
        providerRequestId: null,
        reportedModel: 'gpt-5.4-mini',
        sku: 'input',
        unit: 'token',
        quantity: 20n,
        amountMicros: 40n,
        currency: 'USD',
        occurredAt: new Date('2026-07-24T00:00:00.000Z'),
        evidenceAvailableAt: new Date('2026-07-25T00:00:00.000Z'),
        state: 'unmatched',
        reasonCode: 'provider_request_missing',
        observedAt: new Date('2026-07-25T00:00:01.000Z'),
      },
    ],
    queryBudgetPolicies: async () => [
      {
        id: '33333333-3333-4333-8333-333333333333',
        scope: 'platform',
        tenantId: null,
        budgetKey: 'ai_cost',
        currency: 'USD',
        limitMicros: 20_000n,
        warningThresholdBps: 8_000,
        mode: 'observe',
        periodKind: 'month',
        periodTimezone: 'UTC',
        effectiveFrom: FROM,
        effectiveUntil: new Date('2027-01-01T00:00:00.000Z'),
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        scope: 'tenant',
        tenantId: TENANT,
        budgetKey: 'ai_cost',
        currency: 'USD',
        limitMicros: 10_000n,
        warningThresholdBps: 8_000,
        mode: 'warn',
        periodKind: 'month',
        periodTimezone: 'UTC',
        effectiveFrom: FROM,
        effectiveUntil: new Date('2027-01-01T00:00:00.000Z'),
      },
    ],
    queryBudgetSpend: async () => [
      {
        tenantId: TENANT,
        day: BUCKET,
        currency: 'USD',
        knownAmountMicros: 1_500n,
        unknownAttemptCount: 0,
      },
      {
        tenantId: TENANT,
        day: BUCKET,
        currency: null,
        knownAmountMicros: 0n,
        unknownAttemptCount: 1,
      },
    ],
    queryBudgetLiabilities: async () => [
      {
        tenantId: TENANT,
        budgetKey: 'ai_cost',
        currency: 'USD',
        periodKind: 'month',
        periodTimezone: 'UTC',
        periodStart: FROM,
        periodEnd: TO,
        contributingPolicyVersionIds: [
          '11111111-1111-4111-8111-111111111111',
          '44444444-4444-4444-8444-444444444444',
        ],
        knownLiabilityMicros: 11_000n,
        nonKnownLiabilityCount: 1,
      },
    ],
    queryReservations: async () => [
      {
        tenantId: TENANT,
        currency: 'USD',
        lifecycleState: 'reserve',
        liabilityQuality: 'known',
        itemCount: 1,
        liabilityAmountMicros: 4_000n,
      },
      {
        tenantId: TENANT,
        currency: 'USD',
        lifecycleState: 'expire',
        liabilityQuality: 'partial',
        itemCount: 1,
        liabilityAmountMicros: 1_000n,
      },
      {
        tenantId: TENANT,
        currency: 'USD',
        lifecycleState: 'unknown-liability',
        liabilityQuality: 'unknown',
        itemCount: 1,
        liabilityAmountMicros: null,
      },
    ],
    queryEffectivePrices: async () => [
      {
        id: '55555555-5555-4555-8555-555555555555',
        scope: 'platform',
        tenantId: null,
        provider: 'openai',
        credentialAlias: null,
        model: 'gpt-5.4-mini',
        protocol: 'responses',
        sku: 'input',
        unit: 'token',
        currency: 'USD',
        rateMicros: 15n,
        unitQuantity: 1_000_000n,
        effectiveFrom: FROM,
        effectiveUntil: new Date('2027-01-01T00:00:00.000Z'),
        sourceKind: 'provider_public',
        sourceRevision: 'openai-2026-07',
      },
    ],
  }
}

describe('AIUsageAccountingService', () => {
  it('reports separate quality, lag, and truthful observe/warn budget diagnostics', async () => {
    const service = new AIUsageAccountingService(repository(), () => GENERATED_AT)
    const report = await service.getReport({ ...query(), tenantId: TENANT })

    expect(report.coverage).toMatchObject({
      attempt_count: 2,
      usage_known_count: 1,
      usage_unknown_count: 1,
      cost_known_count: 1,
      cost_unknown_count: 1,
      reconciliation_known_count: 1,
      usage_quality: 'partial',
      cost_quality: 'partial',
      reconciliation_quality: 'partial',
    })
    expect(report.groups[0].costs[0]).toMatchObject({
      estimated_amount_micros: '1500',
      effective_amount_micros: '1500',
      unknown_event_count: 1,
    })
    expect(report.reconciliation).toMatchObject({
      counts: { exact: 1, unmatched: 2 },
      last_evidence_at: '2026-07-25T00:00:00.000Z',
      reconciled_through: '2026-07-09T23:59:59.999Z',
      unresolved_since: '2026-07-10T00:00:00.000Z',
      lag_basis: 'earliest_unresolved',
      lag_as_of: GENERATED_AT.toISOString(),
      quality: 'partial',
    })
    expect(report.reconciliation.lag_seconds).toBeGreaterThan(21 * 24 * 60 * 60)
    expect(report.budget_observation).toMatchObject({
      mode: 'observe/warn',
      enforcement_active: false,
    })
    expect(report.budget_observation.statuses).toEqual([
      expect.objectContaining({
        policy_version_id: '44444444-4444-4444-8444-444444444444',
        current_policy_version_id: '44444444-4444-4444-8444-444444444444',
        contributing_policy_version_ids: [
          '11111111-1111-4111-8111-111111111111',
          '44444444-4444-4444-8444-444444444444',
        ],
        policy_scope: 'tenant',
        mode: 'warn',
        known_amount_micros: '1500',
        known_liability_amount_micros: '11000',
        unknown_liability_count: 1,
        liability_quality: 'partial',
        unknown_attempt_count: 1,
        status: 'unknown',
        enforcement_active: false,
        would_block: true,
      }),
    ])
    expect(report.reservation_observation.statuses).toEqual([
      expect.objectContaining({
        tenant_id: TENANT,
        currency: 'USD',
        lifecycle_counts: expect.objectContaining({
          reserve: 1,
          expire: 1,
          'unknown-liability': 1,
        }),
        liability_quality_counts: { known: 1, partial: 1, unknown: 1 },
        known_liability_amount_micros: '5000',
        quality: 'partial',
      }),
    ])
    expect(report.platform_policy).toMatchObject({
      available: true,
      pricing_versions: [
        expect.objectContaining({
          price_version_id: '55555555-5555-4555-8555-555555555555',
          precedence: 'platform_default',
          rate_micros: '15',
        }),
      ],
    })
    expect(report.unmatched_records[0]).toMatchObject({
      provider_record_id: 'invoice-line-22',
      reconciliation_state: 'unmatched',
    })
  })

  it('reports effective enforce policies as active in JSON and export projections', async () => {
    const enforcedRepository = repository()
    enforcedRepository.queryBudgetPolicies = async () => [
      {
        id: '66666666-6666-4666-8666-666666666666',
        scope: 'tenant',
        tenantId: TENANT,
        budgetKey: 'ai_cost',
        currency: 'USD',
        limitMicros: 10_000n,
        warningThresholdBps: 8_000,
        mode: 'enforce',
        periodKind: 'month',
        periodTimezone: 'UTC',
        effectiveFrom: FROM,
        effectiveUntil: new Date('2027-01-01T00:00:00.000Z'),
      },
    ]
    const service = new AIUsageAccountingService(enforcedRepository, () => GENERATED_AT)
    const report = await service.getReport({ ...query(), tenantId: TENANT })

    expect(report.budget_observation).toMatchObject({
      mode: 'enforce',
      enforcement_active: true,
      statuses: [
        expect.objectContaining({
          mode: 'enforce',
          enforcement_active: true,
          policy_version_id: '66666666-6666-4666-8666-666666666666',
        }),
      ],
    })
    expect(report.reservation_observation).toMatchObject({
      mode: 'enforce',
      enforcement_active: true,
    })
    expect(
      buildAIUsageAccountingExportRows(report).find(
        (entry) => entry.record_type === 'budget_observation'
      )
    ).toMatchObject({
      budget_policy_mode: 'enforce',
      budget_enforcement_active: 'true',
    })
  })

  it('labels a mixed enforce and diagnostic policy set without hiding active enforcement', async () => {
    const mixedRepository = repository()
    const basePolicies = await mixedRepository.queryBudgetPolicies({
      tenantIds: [TENANT],
      at: GENERATED_AT,
      currency: null,
    })
    const tenantPolicy = basePolicies.find((policy) => policy.scope === 'tenant')!
    mixedRepository.queryBudgetPolicies = async () => [
      { ...tenantPolicy, id: '77777777-7777-4777-8777-777777777777', mode: 'enforce' },
      {
        ...tenantPolicy,
        id: '88888888-8888-4888-8888-888888888888',
        mode: 'warn',
        periodKind: 'day',
      },
    ]

    const report = await new AIUsageAccountingService(
      mixedRepository,
      () => GENERATED_AT
    ).getReport({ ...query(), tenantId: TENANT })

    expect(report.budget_observation).toMatchObject({
      mode: 'mixed',
      enforcement_active: true,
    })
    expect(report.budget_observation.statuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mode: 'enforce', enforcement_active: true }),
        expect.objectContaining({ mode: 'warn', enforcement_active: false }),
      ])
    )
    expect(report.reservation_observation).toMatchObject({
      mode: 'mixed',
      enforcement_active: true,
    })
  })

  it('folds platform-wide output before JSON or CSV can expose tenant-separated rows', async () => {
    const aggregateRepository = repository()
    const usage = await aggregateRepository.queryUsage(query())
    aggregateRepository.queryUsage = async () => [usage[0], { ...usage[0], tenantId: OTHER_TENANT }]
    const costs = await aggregateRepository.queryCosts(query())
    aggregateRepository.queryCosts = async () => [costs[0], { ...costs[0], tenantId: OTHER_TENANT }]
    const reconciliation = await aggregateRepository.queryReconciliation(query())
    aggregateRepository.queryReconciliation = async () => [
      reconciliation[0],
      { ...reconciliation[0], tenantId: OTHER_TENANT },
    ]

    const service = new AIUsageAccountingService(aggregateRepository, () => GENERATED_AT)
    const report = await service.getReport(query())
    const rows = buildAIUsageAccountingExportRows(report)

    expect(report.groups).toHaveLength(1)
    expect(report.groups[0]).toMatchObject({ tenant_id: null, attempts: { total: 4 } })
    expect(report.groups[0].costs[0].effective_amount_micros).toBe('3000')
    expect(report.budget_observation.statuses).toEqual([])
    expect(report.reservation_observation.statuses).toEqual([
      expect.objectContaining({ tenant_id: null, currency: 'USD' }),
    ])
    expect(report.unmatched_records).toEqual([])
    expect(
      rows
        .filter((row) =>
          ['usage', 'cost', 'budget_observation', 'reservation_summary', 'unmatched'].includes(
            row.record_type
          )
        )
        .every((row) => row.tenant_id === '')
    ).toBe(true)
  })

  it('does not advance a watermark past an earlier attempt with no reconciliation evidence', async () => {
    const gapRepository = repository()
    const usage = await gapRepository.queryUsage(query())
    gapRepository.queryUsage = async () => [
      {
        ...usage[0],
        reconciliationKnownCount: 0,
        earliestReconciliationUnknownAt: FROM,
      },
    ]
    gapRepository.queryUnmatchedSummary = async () => []
    const service = new AIUsageAccountingService(gapRepository, () => GENERATED_AT)
    const report = await service.getReport({ ...query(), tenantId: TENANT })

    expect(report.reconciliation).toMatchObject({
      reconciled_through: null,
      unresolved_since: FROM.toISOString(),
      lag_as_of: GENERATED_AT.toISOString(),
      lag_basis: 'earliest_unresolved',
    })
  })

  it('downgrades a known subtotal with an unknown cost event instead of reporting Complete', async () => {
    const mixedRepository = repository()
    const usage = await mixedRepository.queryUsage(query())
    mixedRepository.queryUsage = async () => [
      {
        ...usage[0],
        attemptCount: 1,
        terminalKnownCount: 1,
        usageKnownCount: 1,
        costKnownCount: 1,
        reconciliationKnownCount: 1,
      },
    ]
    const service = new AIUsageAccountingService(mixedRepository, () => GENERATED_AT)
    const report = await service.getReport(query())

    expect(report.groups[0].costs[0]).toMatchObject({
      effective_amount_micros: '1500',
      unknown_event_count: 1,
    })
    expect(report.groups[0].coverage.cost_quality).toBe('partial')
    expect(report.coverage.cost_quality).toBe('partial')
  })

  it('keeps token coverage Unknown while exposing durable non-token item units separately', async () => {
    const embeddingRepository = repository()
    const usage = await embeddingRepository.queryUsage(query())
    embeddingRepository.queryUsage = async () => [
      {
        ...usage[0],
        attemptCount: 1,
        terminalKnownCount: 1,
        usageKnownCount: 0,
        inputTokens: 0n,
        outputTokens: 0n,
        totalTokens: 0n,
        otherUnitItemCount: 25n,
      },
    ]
    const service = new AIUsageAccountingService(embeddingRepository, () => GENERATED_AT)
    const report = await service.getReport(query())

    expect(report.groups[0].tokens.total).toBe('0')
    expect(report.groups[0].coverage.usage_quality).toBe('unknown')
    expect(report.groups[0].other_units).toEqual({ item_count: '25' })
  })

  it('never exposes platform unmatched records in a tenant report', async () => {
    const service = new AIUsageAccountingService(repository(), () => GENERATED_AT)
    const report = await service.getReport(query('tenant'))
    expect(report.scope).toBe('tenant')
    expect(report.unmatched_records).toEqual([])
    expect(report.platform_policy).toEqual({
      available: false,
      pricing_as_of: null,
      pricing_versions: [],
    })
  })

  it('labels selected-tenant pricing precedence without exposing it to tenant reports', async () => {
    const selectedRepository = repository()
    selectedRepository.queryEffectivePrices = async () => [
      {
        id: '66666666-6666-4666-8666-666666666666',
        scope: 'tenant',
        tenantId: TENANT,
        provider: 'openai',
        credentialAlias: '77777777-7777-4777-8777-777777777777',
        model: 'gpt-5.4-mini',
        protocol: 'responses',
        sku: 'input',
        unit: 'token',
        currency: 'USD',
        rateMicros: 12n,
        unitQuantity: 1_000_000n,
        effectiveFrom: FROM,
        effectiveUntil: new Date('2027-01-01T00:00:00.000Z'),
        sourceKind: 'contract',
        sourceRevision: 'tenant-contract-v1',
      },
    ]
    const service = new AIUsageAccountingService(selectedRepository, () => GENERATED_AT)
    const targeted = { ...query(), tenantId: TENANT }

    const platformReport = await service.getReport(targeted)
    expect(platformReport.platform_policy.pricing_versions[0]).toMatchObject({
      tenant_id: TENANT,
      credential_scope: 'specific_credential',
      precedence: 'tenant_credential_override',
    })

    const tenantReport = await service.getReport(query('tenant'))
    expect(tenantReport.platform_policy.pricing_versions).toEqual([])
  })

  it('keeps ordinary usage reports content-free', async () => {
    const service = new AIUsageAccountingService(repository(), () => GENERATED_AT)
    const accountingReport = await service.getReport(query())
    const keys = new Set<string>()
    const visit = (value: unknown) => {
      if (Array.isArray(value)) return value.forEach(visit)
      if (!value || typeof value !== 'object') return
      for (const [key, nested] of Object.entries(value)) {
        keys.add(key)
        visit(nested)
      }
    }
    visit(accountingReport)

    expect([...keys]).not.toEqual(
      expect.arrayContaining([
        'prompt',
        'prompt_text',
        'message',
        'message_content',
        'tool_arguments',
        'response_body',
        'raw_provider_usage',
      ])
    )
  })

  it('derives deterministic export rows from the same report without a second projection', async () => {
    const service = new AIUsageAccountingService(repository(), () => GENERATED_AT)
    const report = await service.getReport({ ...query(), tenantId: TENANT })
    const rows = buildAIUsageAccountingExportRows(report)

    expect(rows.find((entry) => entry.record_type === 'usage')).toMatchObject({
      tenant_id: TENANT,
      attempt_count: String(report.groups[0].attempts.total),
      input_tokens: report.groups[0].tokens.input,
      cost_unknown_count: String(report.groups[0].coverage.cost_unknown_count),
      other_unit_item_count: report.groups[0].other_units.item_count ?? '',
    })
    expect(rows.find((entry) => entry.record_type === 'cost')).toMatchObject({
      estimated_amount_micros: report.groups[0].costs[0].estimated_amount_micros,
      unknown_cost_event_count: String(report.groups[0].costs[0].unknown_event_count),
    })
    expect(rows.find((entry) => entry.record_type === 'budget_observation')).toMatchObject({
      budget_policy_mode: 'warn',
      budget_enforcement_active: 'false',
      budget_would_block: 'true',
      budget_current_policy_version_id: '44444444-4444-4444-8444-444444444444',
      budget_contributing_policy_version_ids:
        '11111111-1111-4111-8111-111111111111;44444444-4444-4444-8444-444444444444',
      budget_known_liability_micros: '11000',
      budget_unknown_liability_count: '1',
      budget_liability_quality: 'partial',
    })
    const reservationSummaries = rows.filter((entry) => entry.record_type === 'reservation_summary')
    expect(reservationSummaries).toHaveLength(1)
    expect(reservationSummaries[0].known_liability_amount_micros).toBe('5000')
    const lifecycleRows = rows.filter(
      (entry) => entry.record_type === 'reservation_lifecycle_count'
    )
    expect(lifecycleRows.length).toBeGreaterThan(0)
    expect(lifecycleRows.every((entry) => entry.known_liability_amount_micros === '')).toBe(true)
    expect(rows.some((entry) => entry.record_type === 'effective_price_version')).toBe(true)
    expect(rows.some((entry) => entry.record_type === 'unmatched')).toBe(true)
    expect(rows.find((entry) => entry.record_type === 'reconciliation_summary')).toMatchObject({
      reconciliation_unresolved_since: '2026-07-10T00:00:00.000Z',
      reconciliation_lag_basis: 'earliest_unresolved',
      reconciliation_quality: 'partial',
    })
    expect(renderAIUsageAccountingCsv(report)).toBe(renderAIUsageAccountingCsv(report))
  })
})

describe('AI usage accounting CSV safety', () => {
  it.each([
    ['=1+1', "'=1+1"],
    [' +1', "' +1"],
    ['\t-1', "'\t-1"],
    ['\r@SUM(A1)', '"\'\r@SUM(A1)"'],
  ])('neutralizes a formula sigil after leading whitespace/control in %j', (value, expected) => {
    expect(csvCell(value)).toBe(expected)
  })

  it('retains ordinary text and RFC4180 quote escaping', () => {
    expect(csvCell('record = safe')).toBe('record = safe')
    expect(csvCell('plain,"value"')).toBe('"plain,""value"""')
  })
})
