import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import type { AIUsageCostEvent } from '../pricing/types'
import { AIBudgetReservationService, aiBudgetRecoveryAttemptQuery } from './AIBudgetReservationService'
import { createAIBudgetProviderNotDeliveredProof } from './types'
import type {
  AIBudgetReservationAuthority,
  AIBudgetReservationDecisionRow,
  AIBudgetTransitionRow,
} from './types'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ATTEMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const POLICY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const STARTED = new Date('2026-07-31T23:59:59.900Z')
const ENDED = new Date('2026-08-01T00:00:00.100Z')

function decision(overrides: Partial<AIBudgetReservationDecisionRow> = {}) {
  return {
    reservationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    policyVersionId: POLICY,
    budgetKey: 'ai-cost',
    currency: 'USD',
    policyMode: 'warn' as const,
    periodStart: new Date('2026-07-01T00:00:00.000Z'),
    periodEnd: new Date('2026-08-01T00:00:00.000Z'),
    estimateAmountMicros: 500n,
    estimateQuality: 'partial' as const,
    limitMicros: 1_000n,
    currentKnownLiabilityMicros: 1_100n,
    currentUnknownLiabilityCount: 1,
    utilizationBps: 11_000n,
    warning: true,
    wouldBlock: true,
    decisionQuality: 'partial' as const,
    duplicate: false,
    ...overrides,
  }
}

function transition(
  lifecycleState: AIBudgetTransitionRow['lifecycleState']
): AIBudgetTransitionRow {
  return {
    reservationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    policyVersionId: POLICY,
    currency: 'USD',
    lifecycleState,
    liabilityAmountMicros: lifecycleState === 'settle' ? 30n : null,
    liabilityQuality: lifecycleState === 'settle' ? 'known' : 'unknown',
    duplicate: false,
  }
}

function authority(reservations = [decision()]): AIBudgetReservationAuthority {
  return {
    reserve: vi.fn(async () => reservations),
    transition: vi.fn(async (input) => [transition(input.lifecycleState)]),
    releaseNotDelivered: vi.fn(async () => [transition('release')]),
    expireStale: vi.fn(async () => 2),
    loadAttemptCostContext: vi.fn(async () => ({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      resolvedProvider: 'openai',
      credentialAlias: null,
      exactModel: 'gpt-4.1',
      protocol: 'openai_responses',
      lane: 'chat',
      startedAt: STARTED,
    })),
    listCostCurrencies: vi.fn(async () => ['USD']),
  }
}

// Exercise the real SQL compiler and outcome ledger without opening a database connection.
function recoveryDatabase(deadline: Date | null = ENDED) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('WITH selected_reservations')) return { rows: [{
        attempt_id: ATTEMPT, attempt_started_at: STARTED, attempt_deadline_at: deadline, outcome: null,
      }] }
      if (query.sql.startsWith('insert into "ai_provider_attempt_outcome"')) {
        return { rows: [{ attempt_id: ATTEMPT }] }
      }
      throw new Error('Unexpected recovery query')
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: value => new PostgresIntrospector(value),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries }
}

function insertedOutcome(query: CompiledQuery) {
  const columns = query.sql.match(/\(([^)]+)\) values/)![1].split(', ').map(value => value.replaceAll('"', ''))
  return Object.fromEntries(columns.map((column, index) => [column, query.parameters[index]]))
}

function costEvent(input: {
  idempotencyKey: string
  sku: string
  quantity: bigint | null
  amountMicros: bigint | null
}): AIUsageCostEvent {
  return {
    id: crypto.randomUUID(),
    tenantId: TENANT,
    attemptId: ATTEMPT,
    idempotencyKey: input.idempotencyKey,
    eventType: input.amountMicros === null ? 'unknown' : 'estimated',
    sku: input.sku,
    unit:
      input.sku === 'usage_total'
        ? 'unit'
        : input.sku === 'item_count'
          ? 'item'
          : input.sku === 'request_count'
            ? 'request'
            : 'token',
    quantity: input.quantity,
    amountMicros: input.amountMicros,
    currency: 'USD',
    priceVersionId: input.amountMicros === null ? null : 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    relatedCostEventId: null,
    reasonCode: input.amountMicros === null ? 'missing_price' : 'exact_price_applied',
    calculationVersion: 'ai-cost-micros-half-up-v1',
    sourceRef: ATTEMPT,
    occurredAt: STARTED,
    createdAt: ENDED,
  }
}

describe('AIBudgetReservationService', () => {
  it('closes a deadline-expired orphan before delegating its bound settlement to the canonical authority', async () => {
    const { db, queries } = recoveryDatabase()
    const repository = authority()
    const observedAt = new Date('2026-08-01T00:01:00Z')
    repository.settleRequestBound = vi.fn(async () => {
      expect(insertedOutcome(queries[1])).toMatchObject({
        tenant_id: TENANT, attempt_id: ATTEMPT, terminal_status: 'unknown',
        usage_quality: 'unknown', error_class: 'abandoned',
        error_code: 'PROVIDER_ATTEMPT_ABANDONED_NO_OUTCOME', ended_at: ENDED,
        latency_ms: 200, input_tokens: null, output_tokens: null,
      })
      return [{ ...transition('settle'), liabilityAmountMicros: 108718n, liabilityQuality: 'partial' as const }]
    })
    const service = new AIBudgetReservationService(db, { authority: repository })
    try {
      await expect(service.recoverTerminalReservations({
        tenantId: TENANT, attemptIds: [ATTEMPT], reservedBefore: STARTED, observedAt,
      })).resolves.toMatchObject({
        recoveredCount: 1, settledCount: 1, skippedCount: 0, orphanedCount: 0, failedCount: 0,
      })
      expect(repository.settleRequestBound).toHaveBeenCalledWith({
        tenantId: TENANT, attemptId: ATTEMPT, currency: null, observedAt,
      })
      expect(repository.transition).not.toHaveBeenCalled()
      // A real result arriving between selection and finish cannot be overwritten by recovery.
      expect(queries[1].sql).toContain('on conflict ("attempt_id") do nothing')
    } finally { await db.destroy() }
  })

  it.each([ENDED, null])('retains unknown liability without a price bound (deadline %s)', async deadline => {
    const { db, queries } = recoveryDatabase(deadline)
    const repository = authority()
    repository.settleRequestBound = vi.fn(async () => [])
    const observedAt = new Date('2026-08-01T01:00:00Z')
    const service = new AIBudgetReservationService(db, { authority: repository })
    try {
      await expect(service.recoverTerminalReservations({
        tenantId: TENANT, attemptIds: [ATTEMPT], reservedBefore: STARTED, observedAt,
      })).resolves.toMatchObject({
        recoveredCount: 1, settledCount: 0, skippedCount: 1, orphanedCount: 1, failedCount: 0,
      })
      const endedAt = deadline ?? observedAt
      expect(insertedOutcome(queries[1])).toMatchObject({
        terminal_status: 'unknown', usage_quality: 'unknown', ended_at: endedAt,
        latency_ms: endedAt.getTime() - STARTED.getTime(), input_tokens: null, output_tokens: null,
      })
      expect(repository.transition).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT, attemptId: ATTEMPT, lifecycleState: 'unknown-liability',
        actualAmountMicros: null, costEventCount: 0,
        reasonCode: deadline === null ? 'orphan_attempt_without_deadline_stale' : 'orphan_attempt_deadline_expired',
      }))
    } finally { await db.destroy() }
  })

  it('selects parked orphans with the same tenant, expiry and live-lease guards as reserved orphans', async () => {
    const { db } = recoveryDatabase()
    const observedAt = new Date('2026-08-01T01:00:00Z')
    try {
      const query = aiBudgetRecoveryAttemptQuery({
        tenantId: TENANT, attemptIds: [ATTEMPT], reservedBefore: STARTED, observedAt,
      }).compile(db)
      const orphanBranch = query.sql.slice(query.sql.indexOf('OR (o.attempt_id IS NULL'))
      expect(orphanBranch).toContain("b.lifecycle_state IN ('reserve', 'unknown-liability')")
      expect(orphanBranch).toMatch(/a\.deadline_at IS NOT NULL AND a\.deadline_at < \$\d+::timestamptz/)
      expect(orphanBranch).toMatch(/a\.deadline_at IS NULL AND b\.reserved_at < \$\d+::timestamptz/)
      expect(orphanBranch).toContain('AND NOT EXISTS (SELECT 1 FROM public.agent_session_run AS run')
      expect(orphanBranch).toContain('run.tenant_id=a.tenant_id AND run.id::text=a.run_id')
      expect(orphanBranch).toMatch(/run\.finished_at IS NULL AND run\.lease_expires_at > \$\d+::timestamptz/)
      expect(query.sql).toMatch(/r\.tenant_id=\$\d+::uuid AND r\.attempt_id=ANY\(\$\d+::uuid\[\]\)/)
      expect(query.sql).toContain('a.started_at AS attempt_started_at')
      expect(query.parameters).toEqual([TENANT, [ATTEMPT], observedAt, STARTED, observedAt])
    } finally { await db.destroy() }
  })

  it('returns observe/warn diagnostics without activating enforcement', async () => {
    const repository = authority()
    const decisionObserver = { observe: vi.fn() }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing: { recordEstimatedCost: vi.fn() },
      now: () => STARTED,
      decisionObserver,
    })

    const result = await service.reserve({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      idempotencyKey: `${ATTEMPT}.budget.reserve`,
      estimate: { sku: 'output_tokens', unit: 'token', quantity: 500n, complete: false },
    })

    expect(result).toMatchObject({
      configured: true,
      mode: 'observe/warn',
      enforcementActive: false,
      wouldBlock: true,
      quality: 'partial',
    })
    expect(repository.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ reservedAt: STARTED })
    )
    expect(decisionObserver.observe).toHaveBeenCalledWith({
      configured: true,
      policyCount: 1,
      warningCount: 1,
      wouldBlockCount: 1,
      quality: 'partial',
      duplicateCount: 0,
      enforcementActive: false,
      warningCode: 'AI_BUDGET_COST_UNKNOWN',
    })
  })

  it('activates enforcement only for an explicit enforce policy', async () => {
    const service = new AIBudgetReservationService({} as any, {
      authority: authority([
        decision({
          policyMode: 'enforce',
          estimateQuality: 'known',
          decisionQuality: 'complete',
          currentUnknownLiabilityCount: 0,
        }),
      ]),
      pricing: { recordEstimatedCost: vi.fn() },
    })

    await expect(
      service.reserve({
        tenantId: TENANT,
        attemptId: ATTEMPT,
        idempotencyKey: `${ATTEMPT}.budget.reserve`,
        estimate: { sku: 'usage_total', unit: 'token', quantity: 500n, complete: true },
      })
    ).resolves.toMatchObject({
      mode: 'enforce',
      enforcementActive: true,
      wouldBlock: true,
      quality: 'complete',
    })
  })

  it('reports an explicit unconfigured boundary instead of pretending zero usage', async () => {
    const service = new AIBudgetReservationService({} as any, {
      authority: authority([]),
      pricing: { recordEstimatedCost: vi.fn() },
    })

    await expect(
      service.reserve({
        tenantId: TENANT,
        attemptId: ATTEMPT,
        idempotencyKey: `${ATTEMPT}.budget.reserve`,
        estimate: { sku: 'usage_total', unit: 'unit', quantity: null, complete: false },
      })
    ).resolves.toMatchObject({ configured: false, quality: 'unconfigured' })
  })

  it('prices actual input/output usage and settles their deterministic sum', async () => {
    const repository = authority()
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: input.sku === 'input_tokens' ? 10n : 20n,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: { inputTokens: 100, outputTokens: 50 },
      usageQuality: 'provider_reported',
      observedAt: ENDED,
    })

    expect(pricing.recordEstimatedCost).toHaveBeenCalledTimes(2)
    expect(pricing.recordEstimatedCost).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        occurredAt: STARTED,
        sku: 'input_tokens',
        quantity: 100,
        promptTokens: { mode: 'actual', count: 100 },
      })
    )
    expect(repository.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleState: 'settle',
        actualAmountMicros: 30n,
        costEventCount: 2,
        observedAt: ENDED,
      })
    )
  })

  it('records missing price as unknown and retains liability', async () => {
    const repository = authority()
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: input.sku === 'input_tokens' ? 10n : null,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: { inputTokens: 100, outputTokens: 50 },
      usageQuality: 'provider_reported',
    })

    expect(repository.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleState: 'unknown-liability',
        actualAmountMicros: null,
        costEventCount: 0,
        reasonCode: 'actual_price_unknown',
      })
    )
  })

  it('requires exact cached-token pricing instead of silently charging the generic input rate', async () => {
    const repository = authority()
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: input.sku === 'cached_input_tokens' ? null : 10n,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10 },
      usageQuality: 'provider_reported',
    })

    expect(pricing.recordEstimatedCost.mock.calls.map(([input]) => input.sku)).toEqual([
      'input_tokens',
      'cached_input_tokens',
      'output_tokens',
    ])
    expect(pricing.recordEstimatedCost).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ quantity: 80 })
    )
    expect(repository.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleState: 'unknown-liability',
        reasonCode: 'actual_price_unknown',
      })
    )
  })

  it('uses the full Anthropic prompt count for every priced SKU', async () => {
    const repository = authority()
    vi.mocked(repository.loadAttemptCostContext).mockResolvedValue({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      resolvedProvider: 'anthropic',
      credentialAlias: null,
      exactModel: 'claude-haiku-5-5',
      protocol: 'anthropic_messages',
      lane: 'chat',
      startedAt: STARTED,
    })
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: 10n,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: {
        inputTokens: 90_000,
        cachedInputTokens: 8_000,
        cacheWriteInputTokens: 2_001,
        outputTokens: 10,
      },
      usageQuality: 'provider_reported',
    })

    expect(pricing.recordEstimatedCost).toHaveBeenCalledTimes(4)
    for (const [priced] of pricing.recordEstimatedCost.mock.calls) {
      expect(priced.promptTokens).toEqual({ mode: 'actual', count: 100_001 })
    }
  })

  it('preserves Anthropic components while leaving an incomplete prompt count unknown', async () => {
    const repository = authority()
    vi.mocked(repository.loadAttemptCostContext).mockResolvedValue({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      resolvedProvider: 'anthropic',
      credentialAlias: null,
      exactModel: 'claude-haiku-5-5',
      protocol: 'anthropic_messages',
      lane: 'chat',
      startedAt: STARTED,
    })
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: 10n,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: {
        inputTokens: 90_000,
        cachedInputTokens: 8_000,
        outputTokens: 10,
      },
      usageQuality: 'provider_reported',
    })

    expect(pricing.recordEstimatedCost).toHaveBeenCalledTimes(3)
    expect(pricing.recordEstimatedCost.mock.calls.map(([priced]) => priced.sku)).toEqual([
      'input_tokens',
      'cached_input_tokens',
      'output_tokens',
    ])
    for (const [priced] of pricing.recordEstimatedCost.mock.calls) {
      expect(priced.promptTokens).toEqual({ mode: 'actual', count: null })
    }
    expect(repository.transition).toHaveBeenCalledWith(
      expect.objectContaining({ lifecycleState: 'settle' })
    )
  })

  it('prices a durable embedding item count when provider token usage is unavailable', async () => {
    const repository = authority()
    vi.mocked(repository.loadAttemptCostContext).mockResolvedValue({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      resolvedProvider: 'openai',
      credentialAlias: null,
      exactModel: 'text-embedding-3-small',
      protocol: 'openai_embeddings',
      lane: 'embedding',
      startedAt: STARTED,
    })
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: 15n,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: { otherUnits: { item_count: 3 } },
      usageQuality: 'unknown',
    })

    expect(pricing.recordEstimatedCost).toHaveBeenCalledWith(
      expect.objectContaining({ sku: 'item_count', unit: 'item', quantity: 3 })
    )
    expect(repository.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleState: 'settle',
        actualAmountMicros: 15n,
        costEventCount: 1,
      })
    )
  })

  it('prices one observed provider control-plane request without inventing token usage', async () => {
    const repository = authority()
    vi.mocked(repository.loadAttemptCostContext).mockResolvedValue({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      resolvedProvider: 'openai',
      credentialAlias: null,
      exactModel: 'provider-control-plane',
      protocol: 'provider_control_plane',
      lane: 'control-plane',
      startedAt: STARTED,
    })
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: 0n,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: { otherUnits: { request_count: 1 } },
      usageQuality: 'unknown',
    })

    expect(pricing.recordEstimatedCost).toHaveBeenCalledWith(
      expect.objectContaining({ sku: 'request_count', unit: 'request', quantity: 1 })
    )
    expect(repository.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleState: 'settle',
        actualAmountMicros: 0n,
        costEventCount: 1,
      })
    )
  })

  it('records missing usage explicitly and never settles it as zero', async () => {
    const repository = authority()
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: null,
          amountMicros: null,
        }),
        duplicate: false,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })

    await service.settleActual({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: {},
      usageQuality: 'unknown',
    })

    expect(pricing.recordEstimatedCost).toHaveBeenCalledWith(
      expect.objectContaining({ sku: 'usage_total', quantity: null })
    )
    expect(repository.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleState: 'unknown-liability',
        reasonCode: 'actual_usage_unknown',
      })
    )
  })

  it('uses deterministic idempotency keys across terminal retries', async () => {
    const repository = authority()
    const pricing = {
      recordEstimatedCost: vi.fn(async (input: any) => ({
        event: costEvent({
          idempotencyKey: input.idempotencyKey,
          sku: input.sku,
          quantity: BigInt(input.quantity),
          amountMicros: 10n,
        }),
        duplicate: true,
      })),
    }
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing,
    })
    const terminal = {
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: { inputTokens: 1, outputTokens: 1 },
      usageQuality: 'provider_reported' as const,
      observedAt: ENDED,
    }

    await service.settleActual(terminal)
    await service.settleActual(terminal)

    const costKeys = pricing.recordEstimatedCost.mock.calls.map(([input]) => input.idempotencyKey)
    expect(costKeys.slice(0, 2)).toEqual(costKeys.slice(2, 4))
    const transitionKeys = vi
      .mocked(repository.transition)
      .mock.calls.map(([input]) => input.idempotencyKey)
    expect(transitionKeys).toEqual([`${ATTEMPT}.budget.settle.USD`, `${ATTEMPT}.budget.settle.USD`])
  })

  it('exposes release, unknown retention, and expiry as distinct operations', async () => {
    const repository = authority()
    const service = new AIBudgetReservationService({} as any, {
      authority: repository,
      pricing: { recordEstimatedCost: vi.fn() },
      now: () => ENDED,
    })

    await service.releaseNotDelivered({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      proof: createAIBudgetProviderNotDeliveredProof('transport_not_started'),
    })
    await service.retainUnknownLiability({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      reasonCode: 'provider_delivery_unknown',
    })
    await expect(
      service.expireStale({
        tenantId: TENANT,
        reservedBefore: STARTED,
        idempotencyKey: 'reaper.2026-08-01',
      })
    ).resolves.toBe(2)

    expect(repository.releaseNotDelivered).toHaveBeenCalledWith(
      expect.objectContaining({
        proofCode: 'transport_not_started',
        observedAt: ENDED,
      })
    )
    expect(repository.transition).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        lifecycleState: 'unknown-liability',
        observedAt: ENDED,
        idempotencyKey: `${ATTEMPT}.budget.unknown.provider_delivery_unknown`,
      })
    )
    expect(repository.expireStale).toHaveBeenCalledWith(
      expect.objectContaining({ observedAt: ENDED, limit: 100 })
    )
  })
})
