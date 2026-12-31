import { describe, expect, it } from 'vitest'

import {
  ProviderAttemptChainRollupService,
  providerAttemptCausalSelectors,
  type AgentRunCounterRow,
  type EvidenceResearchUsageChain,
  type ProviderAttemptChainRollupRepository,
  type ProviderAttemptCostRow,
  type ProviderAttemptRollupRow,
} from './ProviderAttemptChainRollup'

const chain: EvidenceResearchUsageChain = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  evidenceResearchRunId: '22222222-2222-4222-8222-222222222222',
  threadId: '33333333-3333-4333-8333-333333333333',
  messageId: '44444444-4444-4444-8444-444444444444',
  chatTurnId: '55555555-5555-4555-8555-555555555555',
  toolBrokerRunId: '66666666-6666-4666-8666-666666666666',
  workPlannerRunId: '77777777-7777-4777-8777-777777777777',
  workPlannerNodeIds: ['99999999-9999-4999-8999-999999999999'],
  agentSessionRunIds: ['88888888-8888-4888-8888-888888888888'],
  traceIds: ['trace-1'],
  provenance: [
    {
      source: 'chat_turn',
      ingress_environment: 'production',
      ingress_release_sha: 'a'.repeat(40),
      worker_environment: 'production',
      worker_release_sha: 'b'.repeat(40),
    },
  ],
}

describe('provider attempt chain rollup', () => {
  it('reconstructs two failed attempts and detects undercounted agent counters', async () => {
    const attempts = [
      attempt({
        attemptId: 'attempt-1',
        resolvedModel: 'model-effective',
        reportedModel: 'model-provider',
        terminalStatus: 'failed',
        inputTokens: 7_000,
        outputTokens: 300,
        totalTokens: 7_300,
      }),
      attempt({
        attemptId: 'attempt-2',
        terminalStatus: 'failed',
        inputTokens: 9_000,
        outputTokens: 500,
        totalTokens: 9_500,
      }),
    ]
    const service = new ProviderAttemptChainRollupService(
      repository({
        attempts,
        costs: [
          {
            attemptId: 'attempt-1',
            currency: 'USD',
            amountMicros: '12000',
            quality: 'estimated',
            unknownEventCount: 0,
          },
          {
            attemptId: 'attempt-2',
            currency: 'USD',
            amountMicros: '18000',
            quality: 'provider_reported',
            unknownEventCount: 0,
          },
        ],
        counters: [
          {
            runId: chain.agentSessionRunIds[0]!,
            promptTokens: 0,
            completionTokens: 0,
          },
        ],
      })
    )

    const result = await service.read({
      tenantId: chain.tenantId,
      evidenceResearchRunId: chain.evidenceResearchRunId,
    })

    expect(result.totals).toMatchObject({
      attempt_count: 2,
      terminal_known_count: 2,
      usage_known_count: 2,
      tokens: {
        input_tokens: {
          known_value: 16_000,
          complete_value: 16_000,
          known_attempt_count: 2,
          unknown_attempt_count: 0,
        },
        output_tokens: {
          known_value: 800,
          complete_value: 800,
          known_attempt_count: 2,
          unknown_attempt_count: 0,
        },
      },
      costs: [
        {
          currency: 'USD',
          known_amount_micros: '30000',
          known_attempt_count: 2,
          unknown_attempt_count: 0,
        },
      ],
    })
    expect(result.attempts[0]).toMatchObject({
      terminal_status: 'failed',
      models: {
        requested: 'model-requested',
        resolved: 'model-effective',
        reported: 'model-provider',
        diverged: true,
      },
    })
    expect(result.counter_comparison).toEqual({
      status: 'mismatch',
      provider_input_tokens_known: 16_000,
      provider_output_tokens_known: 800,
      provider_counter_coverage_complete: true,
      agent_prompt_tokens: 0,
      agent_completion_tokens: 0,
      diagnostic_code: 'PROVIDER_USAGE_AGENT_COUNTER_MISMATCH',
    })
  })

  it('preserves partial usage and explicitly marks unknown cost coverage', async () => {
    const service = new ProviderAttemptChainRollupService(
      repository({
        attempts: [
          attempt({
            attemptId: 'attempt-unknown',
            terminalStatus: null,
            usageQuality: 'unknown',
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
          }),
        ],
        costs: [],
        counters: [
          {
            runId: chain.agentSessionRunIds[0]!,
            promptTokens: 0,
            completionTokens: 0,
          },
        ],
      })
    )

    const result = await service.read({
      tenantId: chain.tenantId,
      evidenceResearchRunId: chain.evidenceResearchRunId,
    })

    expect(result.attempts[0]).toMatchObject({
      terminal_status: 'unknown',
      usage: { known: false, quality: 'unknown', input_tokens: null },
      cost: { known: false, rows: [] },
    })
    expect(result.totals.tokens).toMatchObject({
      input_tokens: {
        known_value: 0,
        complete_value: null,
        known_attempt_count: 0,
        unknown_attempt_count: 1,
      },
    })
    expect(result.totals.costs).toEqual([
      {
        currency: null,
        known_amount_micros: '0',
        known_attempt_count: 0,
        unknown_attempt_count: 1,
      },
    ])
    expect(result.counter_comparison.status).toBe('unknown')
    expect(result.counter_comparison.provider_counter_coverage_complete).toBe(false)
  })

  it('distinguishes literal provider-reported zero from absent provider work', async () => {
    const withZero = new ProviderAttemptChainRollupService(
      repository({
        attempts: [
          attempt({
            attemptId: 'attempt-zero',
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
          }),
        ],
      })
    )
    const withoutAttempts = new ProviderAttemptChainRollupService(repository({ attempts: [] }))

    const zeroResult = await withZero.read({
      tenantId: chain.tenantId,
      evidenceResearchRunId: chain.evidenceResearchRunId,
    })
    const emptyResult = await withoutAttempts.read({
      tenantId: chain.tenantId,
      evidenceResearchRunId: chain.evidenceResearchRunId,
    })

    expect(zeroResult.totals).toMatchObject({
      usage_state: 'known',
      tokens: {
        total_tokens: {
          known_value: 0,
          complete_value: 0,
          known_attempt_count: 1,
          unknown_attempt_count: 0,
        },
      },
    })
    expect(emptyResult.totals).toMatchObject({
      usage_state: 'no_provider_work',
      tokens: {
        total_tokens: {
          known_value: 0,
          complete_value: 0,
          known_attempt_count: 0,
          unknown_attempt_count: 0,
        },
      },
    })
  })

  it('builds only explicit causal selectors and never uses a whole thread as usage scope', () => {
    expect(providerAttemptCausalSelectors(chain)).toEqual({
      runIds: [
        chain.evidenceResearchRunId,
        chain.toolBrokerRunId,
        chain.workPlannerRunId,
        ...chain.agentSessionRunIds,
      ],
      messageIds: [chain.messageId],
      jobIds: chain.workPlannerNodeIds,
      traceIds: chain.traceIds,
    })
    expect(providerAttemptCausalSelectors(chain)).not.toHaveProperty('threadId')
  })

  it('retains a known cost subtotal while disclosing missing attempt cost coverage', async () => {
    const service = new ProviderAttemptChainRollupService(
      repository({
        attempts: [attempt({ attemptId: 'known-cost' }), attempt({ attemptId: 'missing-cost' })],
        costs: [
          {
            attemptId: 'known-cost',
            currency: 'USD',
            amountMicros: '12000',
            quality: 'estimated',
            unknownEventCount: 0,
          },
        ],
      })
    )

    const result = await service.read({
      tenantId: chain.tenantId,
      evidenceResearchRunId: chain.evidenceResearchRunId,
    })

    expect(result.totals.costs).toEqual([
      {
        currency: null,
        known_amount_micros: '0',
        known_attempt_count: 0,
        unknown_attempt_count: 1,
      },
      {
        currency: 'USD',
        known_amount_micros: '12000',
        known_attempt_count: 1,
        unknown_attempt_count: 0,
      },
    ])
  })
})

function repository(input: {
  attempts: ProviderAttemptRollupRow[]
  costs?: ProviderAttemptCostRow[]
  counters?: AgentRunCounterRow[]
}): ProviderAttemptChainRollupRepository {
  return {
    loadChain: async () => chain,
    listAttempts: async () => input.attempts,
    listCosts: async () => input.costs ?? [],
    listAgentRunCounters: async () => input.counters ?? [],
  }
}

function attempt(
  overrides: Partial<ProviderAttemptRollupRow> & { attemptId: string }
): ProviderAttemptRollupRow {
  const { attemptId, ...rest } = overrides
  return {
    attemptId,
    logicalRequestId: 'logical-request-1',
    runId: chain.evidenceResearchRunId,
    threadId: chain.threadId,
    messageId: chain.messageId,
    traceId: chain.traceIds[0]!,
    workload: 'evidence_research',
    lane: 'primary',
    bindingId: null,
    requestedProvider: 'provider-requested',
    resolvedProvider: 'provider-effective',
    requestedModel: 'model-requested',
    resolvedModel: 'model-requested',
    terminalStatus: 'succeeded',
    reportedModel: 'model-requested',
    usageQuality: 'provider_reported',
    inputTokens: 1_000,
    cachedInputTokens: 100,
    cacheWriteInputTokens: null,
    outputTokens: 100,
    reasoningTokens: null,
    totalTokens: 1_100,
    startedAt: new Date('2026-07-24T12:00:00.000Z'),
    endedAt: new Date('2026-07-24T12:00:01.000Z'),
    ...rest,
  }
}
