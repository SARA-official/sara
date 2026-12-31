import { describe, expect, it, vi } from 'vitest'
import {
  isAIBudgetEnforcementDenied,
  isKnownZeroCostReservation,
  type AIBudgetReservationBoundary,
  type AIBudgetReservationDecision,
} from './budget'
import type { ProviderAttemptLedger } from './providerAttempt'
import {
  AccountedProviderCallError,
  type AccountedProviderExecutionLifecycle,
  hasExceededEnforcedDailyProviderBudgetByKnownSpend,
  issueUnknownCoverageEgressAdmission,
  issueProviderBudgetEgressAdmission,
  ProviderAttemptAccounting,
  ProviderRequestNotSentError,
} from './ProviderAttemptAccounting'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ATTEMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
// These tests inject ledger and budget doubles, so no database method is accessed.
const TEST_DB = {} as unknown as ConstructorParameters<typeof ProviderAttemptAccounting>[0]

function fakeLedger(duplicate = false): ProviderAttemptLedger {
  return {
    start: vi.fn(async () => ({ attemptId: ATTEMPT, duplicate })),
    finish: vi.fn(async () => ({ duplicate: false })),
  }
}

function fakeBudget(): AIBudgetReservationBoundary {
  return {
    reserve: vi.fn(
      async (): Promise<AIBudgetReservationDecision> => ({
        configured: false,
        mode: 'observe/warn',
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured',
        reservations: [],
      })
    ),
    settleActual: vi.fn(async () => []),
    retainUnknownLiability: vi.fn(async () => []),
    releaseNotDelivered: vi.fn(async () => []),
    expireStale: vi.fn(async () => 0),
  }
}

function execution(execute: (lifecycle: AccountedProviderExecutionLifecycle) => Promise<any>) {
  return {
    tenantId: TENANT,
    servicePrincipal: 'knowledge-embedding',
    workload: 'knowledge.embedding',
    runtimeKey: 'knowledge.embedding.primary',
    lane: 'embedding',
    provider: 'openai',
    model: 'text-embedding-3-small',
    protocol: 'openai_embeddings',
    endpoint: 'https://api.openai.com/v1/embeddings',
    timeoutMs: 10_000,
    itemCount: 2,
    execute,
  }
}

function deferredAttempt() {
  return {
    attemptId: ATTEMPT,
    startedAt: new Date('2026-07-22T10:00:00.000Z'),
    tenantId: TENANT,
    servicePrincipal: 'knowledge-embedding-batch',
    logicalRequestId: 'embedding-batch:segment-a',
    idempotencyKey: `provider-batch-item:${ATTEMPT}`,
    batchItemId: ATTEMPT,
    workload: 'knowledge.embedding.batch',
    runtimeKey: 'knowledge.embedding.batch',
    lane: 'embedding-batch-item',
    provider: 'openai',
    model: 'text-embedding-3-small',
    protocol: 'openai_embeddings_batch_item',
    endpoint: 'https://api.openai.com/v1/embeddings',
    timeoutMs: 24 * 60 * 60 * 1000,
    itemCount: 1,
    reservationEstimate: {
      sku: 'input_tokens',
      unit: 'token',
      quantity: 40n,
      complete: true,
    },
  }
}

function fullyPricedDailyBudgetDecision(): AIBudgetReservationDecision {
  return {
    configured: true,
    mode: 'enforce',
    enforcementActive: true,
    wouldBlock: false,
    quality: 'complete',
    reservations: [
      {
        reservationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        policyVersionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        budgetKey: 'ai-cost-total',
        currency: 'USD',
        policyMode: 'enforce',
        periodStart: new Date('2026-09-28T00:00:00.000Z'),
        periodEnd: new Date('2026-09-29T00:00:00.000Z'),
        estimateAmountMicros: 100n,
        estimateQuality: 'known',
        limitMicros: 5_000_000n,
        currentKnownLiabilityMicros: 100n,
        currentUnknownLiabilityCount: 0,
        utilizationBps: 1n,
        warning: false,
        wouldBlock: false,
        decisionQuality: 'complete',
        duplicate: false,
      },
    ],
  }
}

function unknownDailyBudgetDecision(
  currentKnownLiabilityMicros: bigint = 100n
): AIBudgetReservationDecision {
  const decision = fullyPricedDailyBudgetDecision()
  const unknown = {
    ...decision.reservations[0],
    currentKnownLiabilityMicros,
    estimateAmountMicros: null,
    estimateQuality: 'unknown' as const,
    estimateQualityReason: 'missing-estimate-quantity',
    decisionQuality: 'unknown' as const,
  }
  return { ...decision, quality: 'unknown', reservations: [unknown] }
}

describe('ProviderAttemptAccounting', () => {
  it('binds budget admission to one tenant attempt and captured runtime identity', () => {
    const runtimeIdentity = {
      runtimeEnvironment: 'demo',
      processName: 'sara-core-worker-demo',
    }
    const admission = issueProviderBudgetEgressAdmission({
      decision: fullyPricedDailyBudgetDecision(),
      tenantId: TENANT,
      attemptId: ATTEMPT,
      runtimeIdentity,
    })

    expect(admission).toBeDefined()
    expect(
      admission?.consume('22222222-2222-4222-8222-222222222222', ATTEMPT, runtimeIdentity)
    ).toBe(false)
    expect(
      admission?.consume(TENANT, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', runtimeIdentity)
    ).toBe(false)
    expect(
      admission?.consume(TENANT, ATTEMPT, {
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo-shadow',
      })
    ).toBe(false)
    expect(admission?.consume(TENANT, ATTEMPT, runtimeIdentity)).toBe(true)
    expect(admission?.consume(TENANT, ATTEMPT, runtimeIdentity)).toBe(false)

    expect(
      issueProviderBudgetEgressAdmission({
        decision: { ...fullyPricedDailyBudgetDecision(), mode: 'observe/warn' },
        tenantId: TENANT,
        attemptId: ATTEMPT,
        runtimeIdentity,
      })
    ).toBeUndefined()
  })

  it('issues a one-use admission for unknown interactive-chat coverage below the known-spend cap', () => {
    const decision = fullyPricedDailyBudgetDecision()
    const unknown = {
      ...decision.reservations[0],
      estimateAmountMicros: null,
      estimateQuality: 'unknown' as const,
      estimateQualityReason: 'missing-estimate-quantity',
      decisionQuality: 'unknown' as const,
    }
    const admission = issueUnknownCoverageEgressAdmission({
      decision: { ...decision, quality: 'unknown', reservations: [unknown] },
      tenantId: TENANT,
      attemptId: ATTEMPT,
      runtimeIdentity: {
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo',
      },
    })

    expect(
      admission?.consume(TENANT, ATTEMPT, {
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo',
      })
    ).toBe(true)
    expect(
      admission?.consume(TENANT, ATTEMPT, {
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo',
      })
    ).toBe(false)
  })

  it('denies unknown-coverage admission when known daily liability has reached the cap', () => {
    const decision = fullyPricedDailyBudgetDecision()
    const atCap = {
      ...decision.reservations[0],
      currentKnownLiabilityMicros: decision.reservations[0].limitMicros,
      estimateAmountMicros: null,
      estimateQuality: 'unknown' as const,
      estimateQualityReason: 'missing-estimate-quantity',
      decisionQuality: 'unknown' as const,
    }
    const unknownDecision = { ...decision, quality: 'unknown' as const, reservations: [atCap] }

    expect(hasExceededEnforcedDailyProviderBudgetByKnownSpend(unknownDecision)).toBe(true)
    expect(
      issueUnknownCoverageEgressAdmission({
        decision: unknownDecision,
        tenantId: TENANT,
        attemptId: ATTEMPT,
        runtimeIdentity: {
          runtimeEnvironment: 'demo',
          processName: 'sara-core-worker-demo',
        },
      })
    ).toBeUndefined()
  })

  it('admits only the human chat.title accounting path for unknown price coverage', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ledger = fakeLedger()
      const budget = fakeBudget()
      vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
      const runtimeIdentity = {
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo',
      }
      const accounting = new ProviderAttemptAccounting(TEST_DB, {
        ledger,
        budget,
        newAttemptId: () => ATTEMPT,
        budgetRequired: () => true,
        runtimeIdentity: () => runtimeIdentity,
      })
      let admission: AccountedProviderExecutionLifecycle['providerBudgetAdmission']
      const providerRequest = vi.fn(async (lifecycle: AccountedProviderExecutionLifecycle) => {
        admission = lifecycle.providerBudgetAdmission
        return { value: 'Title' }
      })

      await expect(
        accounting.execute({
          ...execution(providerRequest),
          actorUserId: '22222222-2222-4222-8222-222222222222',
          workload: 'chat.title',
          runtimeKey: 'chat.title',
          lane: 'chat',
          reservationEstimate: {
            sku: 'usage_total',
            unit: 'token',
            quantity: null,
            complete: false,
          },
        })
      ).resolves.toBe('Title')

      expect(ledger.start).toHaveBeenCalledWith(
        expect.objectContaining({
          actorKind: 'user',
          workload: 'chat.title',
          runtimeKey: 'chat.title',
          lane: 'chat',
          jobId: null,
          batchItemId: null,
        })
      )
      expect(budget.reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          estimate: {
            sku: 'usage_total',
            unit: 'token',
            quantity: null,
            complete: false,
          },
        })
      )
      expect(admission?.consume(TENANT, ATTEMPT, runtimeIdentity)).toBe(true)
      expect(admission?.consume(TENANT, ATTEMPT, runtimeIdentity)).toBe(false)
      expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
      expect(budget.settleActual).toHaveBeenCalledWith(
        expect.objectContaining({ usageQuality: 'unknown' })
      )
      expect(warn).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledWith(
        '[ai-budget] provider egress has incomplete price coverage',
        expect.objectContaining({
          event: 'provider_budget_coverage_warning',
          decision: 'interactive_chat_allowed_unknown_liability',
          budget_quality: 'unknown',
        })
      )
    } finally {
      warn.mockRestore()
    }
  })

  it.each([
    {
      name: 'title work with a job id',
      workload: 'chat.title',
      runtimeKey: 'chat.title',
      jobId: 'job_1',
    },
    {
      name: 'agent execution',
      workload: 'agent.execution',
      runtimeKey: 'agent.execution',
      jobId: undefined,
    },
  ])(
    'admits $name with unknown price coverage while retaining the unknown liability',
    async ({ workload, runtimeKey, jobId }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const ledger = fakeLedger()
        const budget = fakeBudget()
        vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
        const runtimeIdentity = {
          runtimeEnvironment: 'demo',
          processName: 'sara-core-worker-demo',
        }
        let admission: AccountedProviderExecutionLifecycle['providerBudgetAdmission']
        const providerRequest = vi.fn(async (lifecycle: AccountedProviderExecutionLifecycle) => {
          admission = lifecycle.providerBudgetAdmission
          return { value: 'sent' }
        })
        const accounting = new ProviderAttemptAccounting(TEST_DB, {
          ledger,
          budget,
          newAttemptId: () => ATTEMPT,
          budgetRequired: () => true,
          runtimeIdentity: () => runtimeIdentity,
        })
        const attempt = accounting.execute({
          ...execution(providerRequest),
          actorUserId: '22222222-2222-4222-8222-222222222222',
          workload,
          runtimeKey,
          lane: 'chat',
          jobId,
          reservationEstimate: {
            sku: 'usage_total',
            unit: 'token',
            quantity: null,
            complete: false,
          },
        })

        await expect(attempt).resolves.toBe('sent')

        expect(providerRequest).toHaveBeenCalledOnce()
        expect(admission?.consume(TENANT, ATTEMPT, runtimeIdentity)).toBe(true)
        expect(admission?.consume(TENANT, ATTEMPT, runtimeIdentity)).toBe(false)
        expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
        expect(budget.settleActual).toHaveBeenCalledWith(
          expect.objectContaining({ usageQuality: 'unknown' })
        )
        expect(warn).toHaveBeenCalledOnce()
        expect(warn).toHaveBeenCalledWith(
          '[ai-budget] provider egress has incomplete price coverage',
          expect.objectContaining({
            event: 'provider_budget_coverage_warning',
            decision: 'background_allowed_unknown_liability',
            budget_quality: 'unknown',
          })
        )
      } finally {
        warn.mockRestore()
      }
    }
  )

  it.each([
    {
      name: 'title work with a job id',
      workload: 'chat.title',
      runtimeKey: 'chat.title',
      jobId: 'job_1',
    },
    {
      name: 'agent execution',
      workload: 'agent.execution',
      runtimeKey: 'agent.execution',
      jobId: undefined,
    },
  ])(
    'denies unknown-cost $name when known daily spend has reached the cap',
    async ({ workload, runtimeKey, jobId }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const ledger = fakeLedger()
        const budget = fakeBudget()
        vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision(5_000_000n))
        const runtimeIdentity = {
          runtimeEnvironment: 'demo',
          processName: 'sara-core-worker-demo',
        }
        let admission: AccountedProviderExecutionLifecycle['providerBudgetAdmission']
        const providerRequest = vi.fn(async (lifecycle: AccountedProviderExecutionLifecycle) => {
          admission = lifecycle.providerBudgetAdmission
          return { value: 'sent' }
        })
        const accounting = new ProviderAttemptAccounting(TEST_DB, {
          ledger,
          budget,
          newAttemptId: () => ATTEMPT,
          budgetRequired: () => true,
          runtimeIdentity: () => runtimeIdentity,
        })
        const attempt = accounting.execute({
          ...execution(providerRequest),
          actorUserId: '22222222-2222-4222-8222-222222222222',
          workload,
          runtimeKey,
          lane: 'chat',
          jobId,
          reservationEstimate: {
            sku: 'usage_total',
            unit: 'token',
            quantity: null,
            complete: false,
          },
        })

        await expect(attempt).rejects.toMatchObject({ code: 'AI_BUDGET_EXCEEDED', statusCode: 429 })

        expect(providerRequest).not.toHaveBeenCalled()
        expect(admission).toBeUndefined()
        expect(budget.settleActual).not.toHaveBeenCalled()
        expect(budget.releaseNotDelivered).toHaveBeenCalledOnce()
        expect(warn).toHaveBeenCalledWith(
          '[ai-budget] provider egress has incomplete price coverage',
          expect.objectContaining({
            event: 'provider_budget_coverage_denied',
            decision: 'known_spend_over_cap',
          })
        )
      } finally {
        warn.mockRestore()
      }
    }
  )

  it('denies unknown-cost chat.title when known daily spend has reached the cap', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision(5_000_000n))
    const providerRequest = vi.fn(async () => ({ value: 'must not send' }))
    const accounting = new ProviderAttemptAccounting(TEST_DB, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
      budgetRequired: () => true,
      runtimeIdentity: () => ({
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo',
      }),
    })

    await expect(
      accounting.execute({
        ...execution(providerRequest),
        actorUserId: '22222222-2222-4222-8222-222222222222',
        workload: 'chat.title',
        runtimeKey: 'chat.title',
        lane: 'chat',
        reservationEstimate: {
          sku: 'usage_total',
          unit: 'token',
          quantity: null,
          complete: false,
        },
      })
    ).rejects.toMatchObject({ code: 'AI_BUDGET_EXCEEDED', statusCode: 429 })

    expect(providerRequest).not.toHaveBeenCalled()
    expect(budget.releaseNotDelivered).toHaveBeenCalledOnce()
  })

  it('admits a partial daily decision when retained worst-case liability leaves headroom', () => {
    const decision = fullyPricedDailyBudgetDecision()
    const row = {
      ...decision.reservations[0],
      currentKnownLiabilityMicros: 4_999_000n,
      currentUnknownLiabilityCount: 1,
      utilizationBps: 9_998n,
      decisionQuality: 'partial' as const,
    }
    const admission = issueProviderBudgetEgressAdmission({
      decision: { ...decision, quality: 'partial', reservations: [row] },
      tenantId: TENANT,
      attemptId: ATTEMPT,
      runtimeIdentity: {
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo',
      },
    })

    expect(admission).toBeDefined()
  })

  it('denies admission when the retained worst-case liability exceeds the daily cap', () => {
    const decision = fullyPricedDailyBudgetDecision()
    const row = {
      ...decision.reservations[0],
      currentKnownLiabilityMicros: 5_000_001n,
      currentUnknownLiabilityCount: 1,
      utilizationBps: 10_002n,
      wouldBlock: true,
      decisionQuality: 'partial' as const,
    }

    expect(
      issueProviderBudgetEgressAdmission({
        decision: {
          ...decision,
          wouldBlock: true,
          quality: 'partial',
          reservations: [row],
        },
        tenantId: TENANT,
        attemptId: ATTEMPT,
        runtimeIdentity: {
          runtimeEnvironment: 'demo',
          processName: 'sara-core-worker-demo',
        },
      })
    ).toBeUndefined()
  })

  it('fails closed when an unknown liability has no retained reservation maximum', () => {
    const decision = fullyPricedDailyBudgetDecision()
    const row = {
      ...decision.reservations[0],
      currentKnownLiabilityMicros: 0n,
      currentUnknownLiabilityCount: 1,
      utilizationBps: 0n,
      decisionQuality: 'unknown' as const,
    }

    expect(
      issueProviderBudgetEgressAdmission({
        decision: { ...decision, quality: 'unknown', reservations: [row] },
        tenantId: TENANT,
        attemptId: ATTEMPT,
        runtimeIdentity: {
          runtimeEnvironment: 'demo',
          processName: 'sara-core-worker-demo',
        },
      })
    ).toBeUndefined()
  })

  it('fails closed before direct provider execution without a complete enforced daily USD reservation', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const execute = vi.fn(async () => ({ value: 'must-not-send' }))
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      budgetRequired: () => true,
      runtimeIdentity: () => ({
        runtimeEnvironment: 'demo',
        processName: 'sara-core-worker-demo',
      }),
    })

    await expect(accounting.execute(execution(execute))).rejects.toMatchObject({
      code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
    })

    expect(execute).not.toHaveBeenCalled()
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'failed',
        errorClass: 'ProviderBudgetCoverageError',
        errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
      })
    )
    expect(budget.releaseNotDelivered).toHaveBeenCalledWith(
      expect.objectContaining({
        proof: expect.objectContaining({ code: 'transport_not_started' }),
      })
    )
  })

  it('preserves full safe logical request keys while rejecting invalid or secret values', async () => {
    const ledger = fakeLedger()
    const accounting = new ProviderAttemptAccounting(TEST_DB, {
      ledger,
      budget: fakeBudget(),
      newAttemptId: () => ATTEMPT,
    })
    const prefix = `review-request:${'a'.repeat(202 - 'review-request:'.length - 1)}`
    const requestKeys = [`${prefix}a`, `${prefix}b`]

    expect(requestKeys.map((key) => key.length)).toEqual([202, 202])
    expect(requestKeys[0]?.slice(0, -1)).toBe(requestKeys[1]?.slice(0, -1))

    for (const logicalRequestId of requestKeys) {
      await expect(
        accounting.execute({
          ...execution(async () => ({ value: 'ok' })),
          logicalRequestId,
        })
      ).resolves.toBe('ok')
    }

    expect(ledger.start).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ logicalRequestId: requestKeys[0] })
    )
    expect(ledger.start).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ logicalRequestId: requestKeys[1] })
    )

    const rejectedValues = ['not a safe identifier', 'dummy-secret-token-value']
    for (const logicalRequestId of rejectedValues) {
      await expect(
        accounting.execute({
          ...execution(async () => ({ value: 'ok' })),
          logicalRequestId,
        })
      ).resolves.toBe('ok')
    }

    expect(ledger.start).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ logicalRequestId: ATTEMPT })
    )
    expect(ledger.start).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({ logicalRequestId: ATTEMPT })
    )
  })

  it('persists the start before physical egress and records bounded usage', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const order: string[] = []
    vi.mocked(ledger.start).mockImplementation(async () => {
      order.push('start')
      return { attemptId: ATTEMPT, duplicate: false }
    })
    vi.mocked(budget.reserve).mockImplementation(async () => {
      order.push('reserve')
      return {
        configured: false,
        mode: 'observe/warn',
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured',
        reservations: [],
      }
    })
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(
      accounting.execute(
        execution(async () => {
          order.push('egress')
          return {
            value: 'ok',
            response: new Response(null, { status: 200 }),
            usagePayload: { usage: { prompt_tokens: 4, total_tokens: 4 } },
          }
        })
      )
    ).resolves.toBe('ok')
    expect(order).toEqual(['start', 'reserve', 'egress'])
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'succeeded',
        usage: expect.objectContaining({ inputTokens: 4, otherUnits: { item_count: 2 } }),
      })
    )
    expect(budget.settleActual).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        attemptId: ATTEMPT,
        usageQuality: 'provider_reported',
      })
    )
  })

  it('uses an explicit transport estimate and marks header-only streaming evidence incomplete', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await accounting.execute({
      ...execution(async () => ({ value: 'stream-response' })),
      reservationEstimate: {
        sku: 'usage_total',
        unit: 'token',
        quantity: 900n,
        complete: true,
      },
      streamRequested: true,
    })

    expect(ledger.start).toHaveBeenCalledWith(expect.objectContaining({ streamRequested: true }))
    expect(budget.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        estimate: {
          sku: 'usage_total',
          unit: 'token',
          quantity: 900n,
          complete: true,
        },
      })
    )
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({ streamCompleted: false, usageQuality: 'unknown' })
    )
  })

  it('keeps a deferred streaming attempt open until consumption completes', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })
    let lifecycle: AccountedProviderExecutionLifecycle | null = null

    await expect(
      accounting.execute({
        ...execution(async (streamLifecycle) => {
          lifecycle = streamLifecycle
          return { value: 'stream-response', deferredTerminal: true }
        }),
        streamRequested: true,
      })
    ).resolves.toBe('stream-response')

    expect(ledger.finish).not.toHaveBeenCalled()
    await lifecycle!.completeStream({
      response: new Response(null, { status: 200 }),
      usagePayload: { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
      reportedModel: 'gpt-stream',
    })

    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'succeeded',
        streamCompleted: true,
        usageQuality: 'provider_reported',
        usage: expect.objectContaining({ inputTokens: 5, outputTokens: 3, totalTokens: 8 }),
        reportedModel: 'gpt-stream',
      })
    )
    expect(budget.settleActual).toHaveBeenCalledTimes(1)
  })

  it('records a deferred consumer cancellation once and retains unknown liability', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })
    let lifecycle: AccountedProviderExecutionLifecycle | null = null

    await accounting.execute({
      ...execution(async (streamLifecycle) => {
        lifecycle = streamLifecycle
        return { value: 'stream-response', deferredTerminal: true }
      }),
      streamRequested: true,
    })
    await lifecycle!.cancelStream('caller stopped reading')
    await lifecycle!.cancelStream('duplicate cancellation')

    expect(ledger.finish).toHaveBeenCalledTimes(1)
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'cancelled',
        streamCompleted: false,
        errorCode: 'PROVIDER_CANCELLED',
      })
    )
    expect(budget.retainUnknownLiability).toHaveBeenCalledTimes(1)
    expect(budget.settleActual).not.toHaveBeenCalled()
  })

  it('opens and completes a durable provider-managed batch item across worker turns', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, { ledger, budget })

    const handle = await accounting.openDeferred(deferredAttempt())
    await accounting.completeDeferred(handle, {
      providerRequestId: 'req_batch_item_1',
      reportedModel: 'text-embedding-3-small-2026-01-01',
      usagePayload: { usage: { prompt_tokens: 37, total_tokens: 37 } },
    })

    expect(ledger.start).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: ATTEMPT,
        idempotencyKey: `provider-batch-item:${ATTEMPT}`,
        batchItemId: ATTEMPT,
        protocol: 'openai_embeddings_batch_item',
      })
    )
    expect(budget.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: ATTEMPT,
        estimate: { sku: 'input_tokens', unit: 'token', quantity: 40n, complete: true },
      })
    )
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: ATTEMPT,
        terminalStatus: 'succeeded',
        providerRequestId: 'req_batch_item_1',
        usage: expect.objectContaining({ inputTokens: 37, otherUnits: { item_count: 1 } }),
      })
    )
    expect(budget.settleActual).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: ATTEMPT, usageQuality: 'provider_reported' })
    )
  })

  it('reopens a durable batch reservation idempotently without allowing duplicate egress calls', async () => {
    const ledger = fakeLedger(true)
    const budget = fakeBudget()
    const originalStartedAt = new Date('2026-07-22T09:00:00.000Z')
    vi.mocked(ledger.start).mockResolvedValue({
      attemptId: ATTEMPT,
      duplicate: true,
      startedAt: originalStartedAt,
    })
    const accounting = new ProviderAttemptAccounting({} as any, { ledger, budget })

    await expect(accounting.openDeferred(deferredAttempt())).resolves.toMatchObject({
      attemptId: ATTEMPT,
      tenantId: TENANT,
      startedAt: originalStartedAt,
    })
    expect(budget.reserve).toHaveBeenCalledTimes(1)
    expect(budget.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ reservedAt: originalStartedAt })
    )
    expect(ledger.finish).not.toHaveBeenCalled()
  })

  it('blocks a complete enforce decision before the provider execution', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue({
      configured: true,
      mode: 'enforce',
      enforcementActive: true,
      wouldBlock: true,
      quality: 'complete',
      reservations: [
        {
          reservationId: crypto.randomUUID(),
          policyVersionId: crypto.randomUUID(),
          budgetKey: 'ai-cost-daily',
          currency: 'USD',
          policyMode: 'enforce',
          periodStart: new Date('2026-07-17T00:00:00.000Z'),
          periodEnd: new Date('2026-07-18T00:00:00.000Z'),
          estimateAmountMicros: 10n,
          estimateQuality: 'known',
          limitMicros: 100n,
          currentKnownLiabilityMicros: 110n,
          currentUnknownLiabilityCount: 0,
          utilizationBps: 11_000n,
          warning: true,
          wouldBlock: true,
          decisionQuality: 'complete',
          duplicate: false,
        },
      ],
    })
    const providerExecution = vi.fn(async () => ({ value: 'should-not-run' }))
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(accounting.execute(execution(providerExecution))).rejects.toMatchObject({
      code: 'AI_BUDGET_EXCEEDED',
      statusCode: 429,
    })
    expect(providerExecution).not.toHaveBeenCalled()
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED' })
    )
    expect(budget.releaseNotDelivered).toHaveBeenCalledTimes(1)
  })

  it('suppresses duplicate egress', async () => {
    const ledger = fakeLedger(true)
    const budget = fakeBudget()
    const physicalCall = vi.fn()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(accounting.execute(execution(physicalCall))).rejects.toBeInstanceOf(
      AccountedProviderCallError
    )
    expect(physicalCall).not.toHaveBeenCalled()
    expect(budget.reserve).not.toHaveBeenCalled()
  })

  it.each([400, 401, 403, 408, 422, 429])('accounts for pre-generation HTTP %s rejection', async status => {
    const ledger = fakeLedger(), budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting(TEST_DB, { ledger, budget, newAttemptId: () => ATTEMPT })
    await expect(accounting.execute(execution(async () => {
      throw new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'TEST 4.17 S3 rejected', status)
    }))).rejects.toMatchObject({ httpStatus: status })
    expect(ledger.finish).toHaveBeenCalledWith(expect.objectContaining({
      terminalStatus: 'failed', httpStatus: status, usageQuality: 'unknown',
    }))
    if (status === 408) {
      expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
      expect(budget.retainUnknownLiability).toHaveBeenCalledOnce()
    } else {
      expect(budget.releaseNotDelivered).toHaveBeenCalledWith(expect.objectContaining({
        proof: expect.objectContaining({ code: 'provider_error_no_usage' }),
      }))
      expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
      expect(budget.settleActual).not.toHaveBeenCalled()
    }
  })

  it('records observable HTTP failures without provider response content', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(
      accounting.execute(
        execution(async () => {
          throw new AccountedProviderCallError(
            'PROVIDER_HTTP_ERROR',
            'Embedding provider rejected the request.',
            429
          )
        })
      )
    ).rejects.toThrow('Embedding provider rejected')
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'failed',
        httpStatus: 429,
        errorCode: 'PROVIDER_HTTP_ERROR',
      })
    )
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'provider_delivery_unknown' })
    )
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('settles a request-observed provider-control call after provider rejection', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(
      accounting.execute({
        ...execution(async () => {
          throw new AccountedProviderCallError(
            'PROVIDER_HTTP_ERROR',
            'Provider rejected the credential.',
            401
          )
        }),
        itemCount: undefined,
        requestCount: 1,
        model: 'provider-control-plane',
        protocol: 'provider_control_plane',
        reservationEstimate: {
          sku: 'request_count',
          unit: 'request',
          quantity: 1n,
          complete: true,
        },
      })
    ).rejects.toThrow('Provider rejected the credential')

    expect(budget.settleActual).toHaveBeenCalledWith({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      usage: { otherUnits: { request_count: 1 } },
      usageQuality: 'unknown',
      observedAt: expect.any(Date),
    })
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('fails closed before physical egress when reservation persistence fails', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    vi.mocked(budget.reserve).mockRejectedValue(new Error('budget database unavailable'))
    const physicalCall = vi.fn()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(accounting.execute(execution(physicalCall))).rejects.toThrow(
      'budget database unavailable'
    )
    expect(ledger.start).toHaveBeenCalledTimes(1)
    expect(physicalCall).not.toHaveBeenCalled()
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'failed',
        streamCompleted: null,
        usageQuality: 'unknown',
        errorClass: 'BudgetReservationError',
        errorCode: 'AI_BUDGET_RESERVATION_FAILED',
      })
    )
    expect(budget.settleActual).not.toHaveBeenCalled()
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('preserves reservation and terminal-write failures without inventing a lifecycle event', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const reservationError = new Error('budget database unavailable')
    const ledgerError = new Error('terminal ledger unavailable')
    vi.mocked(budget.reserve).mockRejectedValue(reservationError)
    vi.mocked(ledger.finish).mockRejectedValue(ledgerError)
    const physicalCall = vi.fn()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    let thrown: unknown
    try {
      await accounting.execute(execution(physicalCall))
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).errors).toEqual([reservationError, ledgerError])
    expect((thrown as Error).message).toBe(
      'Budget reservation and terminal ledger persistence failed'
    )
    expect(physicalCall).not.toHaveBeenCalled()
    expect(budget.settleActual).not.toHaveBeenCalled()
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('keeps token coverage unknown while preserving a request-observed item count', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await accounting.execute(
      execution(async () => ({
        value: 'ok',
        response: new Response('{}', { status: 200 }),
      }))
    )

    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        usageQuality: 'unknown',
        usage: { otherUnits: { item_count: 2 } },
      })
    )
    expect(budget.settleActual).toHaveBeenCalledWith(
      expect.objectContaining({
        usageQuality: 'unknown',
        usage: { otherUnits: { item_count: 2 } },
      })
    )
  })

  it('releases only an explicitly proven no-delivery failure', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(
      accounting.execute(
        execution(async () => {
          throw ProviderRequestNotSentError.cancelledBeforeTransport(
            'Cancelled before provider transport.'
          )
        })
      )
    ).rejects.toThrow('Cancelled before provider transport')
    expect(budget.releaseNotDelivered).toHaveBeenCalledWith(
      expect.objectContaining({
        proof: expect.objectContaining({ code: 'cancelled_before_transport' }),
      })
    )
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
  })

  it('retains unknown liability when durable no-delivery proof is rejected', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const releaseError = new Error('durable proof mismatch')
    vi.mocked(budget.releaseNotDelivered).mockRejectedValue(releaseError)
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    let thrown: unknown
    try {
      await accounting.execute(
        execution(async () => {
          throw ProviderRequestNotSentError.transportNotStarted('Provider transport did not start.')
        })
      )
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).errors[1]).toBe(releaseError)
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'provider_no_delivery_proof_rejected' })
    )
  })

  it('retains unknown liability when the terminal ledger write fails', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    vi.mocked(ledger.finish).mockRejectedValue(new Error('terminal ledger unavailable'))
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(
      accounting.execute(
        execution(async () => ({
          value: 'delivered',
          response: new Response('{}', { status: 200 }),
          usagePayload: { usage: { input_tokens: 1 } },
        }))
      )
    ).rejects.toThrow('terminal ledger unavailable')
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'terminal_ledger_persistence_failed' })
    )
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
    expect(budget.settleActual).not.toHaveBeenCalled()
  })

  it('retains explicit unknown liability when settlement persistence fails', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const settlementError = new Error('settlement unavailable')
    vi.mocked(budget.settleActual).mockRejectedValue(settlementError)
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    await expect(
      accounting.execute(
        execution(async () => ({
          value: 'delivered',
          response: new Response('{}', { status: 200 }),
          usagePayload: { usage: { input_tokens: 1 } },
        }))
      )
    ).rejects.toBe(settlementError)
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith({
      tenantId: TENANT,
      attemptId: ATTEMPT,
      reasonCode: 'budget_settlement_failed',
      observedAt: expect.any(Date),
    })
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('aggregates settlement and unknown-liability persistence failures', async () => {
    const ledger = fakeLedger()
    const budget = fakeBudget()
    const settlementError = new Error('settlement unavailable')
    const liabilityError = new Error('unknown liability unavailable')
    vi.mocked(budget.settleActual).mockRejectedValue(settlementError)
    vi.mocked(budget.retainUnknownLiability).mockRejectedValue(liabilityError)
    const accounting = new ProviderAttemptAccounting({} as any, {
      ledger,
      budget,
      newAttemptId: () => ATTEMPT,
    })

    let thrown: unknown
    try {
      await accounting.execute(
        execution(async () => ({
          value: 'delivered',
          response: new Response('{}', { status: 200 }),
          usagePayload: { usage: { input_tokens: 1 } },
        }))
      )
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).errors).toEqual([settlementError, liabilityError])
    expect((thrown as Error).message).toBe(
      'Budget settlement and unknown-liability persistence failed'
    )
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })
})

describe('a known 0 USD call is never refused by the USD budget', () => {
  // The day is over its 5 USD limit because of other providers' spend.
  function overLimitDecision(
    own: Pick<
      AIBudgetReservationDecision['reservations'][number],
      'estimateAmountMicros' | 'estimateQuality' | 'decisionQuality'
    >,
    quality: AIBudgetReservationDecision['quality']
  ): AIBudgetReservationDecision {
    const decision = fullyPricedDailyBudgetDecision()
    return {
      ...decision,
      wouldBlock: true,
      quality,
      reservations: [
        {
          ...decision.reservations[0],
          ...own,
          currentKnownLiabilityMicros: 8_271_273n,
          wouldBlock: true,
        },
      ],
    }
  }

  it('admits a known zero-cost reservation on both refusal paths', () => {
    const complete = overLimitDecision(
      { estimateAmountMicros: 0n, estimateQuality: 'known', decisionQuality: 'complete' },
      'complete'
    )
    const withUnknownLiabilities = overLimitDecision(
      { estimateAmountMicros: 0n, estimateQuality: 'known', decisionQuality: 'partial' },
      'partial'
    )

    expect(isKnownZeroCostReservation(complete.reservations[0])).toBe(true)
    expect(isAIBudgetEnforcementDenied(complete)).toBe(false)
    expect(hasExceededEnforcedDailyProviderBudgetByKnownSpend(withUnknownLiabilities)).toBe(false)
  })

  it('still refuses the smallest non-zero amount', () => {
    const complete = overLimitDecision(
      { estimateAmountMicros: 1n, estimateQuality: 'known', decisionQuality: 'complete' },
      'complete'
    )
    const withUnknownLiabilities = overLimitDecision(
      { estimateAmountMicros: 1n, estimateQuality: 'known', decisionQuality: 'partial' },
      'partial'
    )

    expect(isKnownZeroCostReservation(complete.reservations[0])).toBe(false)
    expect(isAIBudgetEnforcementDenied(complete)).toBe(true)
    expect(hasExceededEnforcedDailyProviderBudgetByKnownSpend(withUnknownLiabilities)).toBe(true)
  })

  it('does not treat an unknown or incomplete estimate as zero', () => {
    const unknown = overLimitDecision(
      { estimateAmountMicros: null, estimateQuality: 'unknown', decisionQuality: 'unknown' },
      'unknown'
    )
    const partialZero = overLimitDecision(
      { estimateAmountMicros: 0n, estimateQuality: 'partial', decisionQuality: 'partial' },
      'partial'
    )

    expect(isKnownZeroCostReservation(unknown.reservations[0])).toBe(false)
    expect(isKnownZeroCostReservation(partialZero.reservations[0])).toBe(false)
    expect(hasExceededEnforcedDailyProviderBudgetByKnownSpend(unknown)).toBe(true)
    expect(hasExceededEnforcedDailyProviderBudgetByKnownSpend(partialZero)).toBe(true)
  })
})


it('persists the redacted 402 provider explanation in the durable failed outcome', async () => {
  const ledger = fakeLedger()
  const accounting = new ProviderAttemptAccounting(TEST_DB, { ledger, budget: fakeBudget() })
  const message = 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects; api_key=synthetic-secret'
  await expect(accounting.execute(execution(async () => {
    throw new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'HTTP 402', 402,
      { message, errorStatus: 'RESOURCE_EXHAUSTED' })
  }))).rejects.toMatchObject({ httpStatus: 402 })
  expect(ledger.finish).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 402,
    providerErrorCode: 'PROVIDER_BILLING_REQUIRED',
    providerErrorMessage: expect.stringContaining('Your prepayment credits are depleted.') }))
  expect(JSON.stringify(vi.mocked(ledger.finish).mock.calls)).not.toContain('synthetic-secret')
})
