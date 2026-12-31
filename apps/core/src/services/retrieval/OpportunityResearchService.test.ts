import { describe, expect, it, vi } from 'vitest'
import {
  OpportunityResearchService,
  OPPORTUNITY_RESEARCH_VERSION,
} from './OpportunityResearchService'

function candidate(id: string, overrides: Record<string, unknown> = {}) {
  return {
    ref: `email_message:${id}`,
    message_id: id,
    object_ref: `object_ref:${id}`,
    thread_ref: `email_thread:${id}`,
    title: 'A project discussion',
    direction: 'inbound',
    timestamp: '2026-07-09T10:00:00.000Z',
    sender: { email: 'person@example.test', name: 'Person Example' },
    source: { provider: 'imap', account_email: 'business@example.test' },
    has_attachments: false,
    mailbox: { role: 'business', role_known: true, owned_reply_identity: true },
    signals: {
      noise: {
        level: 'low',
        classification: 'low_noise',
        source: 'prepared_signal',
        materialized_current: true,
        reasons: [],
      },
      reply_state: {
        state: 'no_reply_detected_high_coverage',
        source: 'prepared_signal',
        negative_claim_allowed: true,
        caveats: [],
      },
      semantic_hint: {
        available: true,
        source: 'prepared_signal',
        semantic_status: 'complete',
        relevance_score: 0.8,
        feature_keys: ['request_like'],
        interpretation_boundary: 'Hints only.',
      },
    },
    score: {
      score_kind: 'ranking_score_uncalibrated',
      sparse_score: 0.8,
      dense_score: null,
      graph_score: 0,
      trust_score: 1,
      freshness_score: 0.8,
      mailbox_relevance_score: 1,
      noise_penalty: 0,
      reply_state_score: 0.9,
      rerank_score: 0.85,
    },
    evidence_pack: {
      source_refs: [`email_message:${id}`],
      signal_refs: ['prepared_object_signal:noise'],
      limitations: [],
    },
    ...overrides,
  }
}

function result(candidates: Record<string, unknown>[], input: any, hasMore = false) {
  const nextOffset = hasMore ? Number(input.candidateOffset ?? 0) + candidates.length : null
  return {
    schema: 'sara.retrieval-gateway.email.v1',
    status: hasMore ? 'partial' : 'success',
    source_policy: {
      raw_source_inspected: false,
      raw_bodies_included: false,
      raw_headers_included: false,
      file_bytes_accessed: false,
      prepared_signals_preferred: true,
      ranking_scores_are_calibrated_confidence: false,
    },
    retrieval: {
      strategy: 'paged_indexed_sparse_candidate_narrowing',
      query_terms: ['Example'],
      order_by: 'relevance',
      noise_policy: 'opportunity_research',
      candidate_offset: input.candidateOffset ?? 0,
      next_candidate_offset: nextOffset,
    },
    candidates,
    coverage: {
      candidate_pool_examined: candidates.length,
      candidate_offset: input.candidateOffset ?? 0,
      candidate_pool_limit: input.candidateLimit,
      candidate_pool_has_more: hasMore,
      next_candidate_offset: nextOffset,
      returned_count: candidates.length,
      excluded_no_ai_usage_count: 0,
      reply_state_filter_excluded_count: 0,
      materialized_noise_signal_count: candidates.length,
      materialized_reply_signal_count: candidates.length,
      materialized_semantic_signal_count: candidates.length,
      configured_mailbox_count: 1,
      mailbox_role_coverage_complete: true,
      negative_claims_allowed: false,
      prepared_email_intelligence: {
        schema: 'sara.prepared-email-intelligence.coverage.v1',
        available: true,
        message_count: candidates.length,
        rspamd_scanned_count: candidates.length,
        gate_completed_count: candidates.length,
        semantic_completed_count: candidates.length,
        prepared_signal_count: candidates.length * 3,
        configured_mailbox_count: 1,
        active_owned_reply_identity_count: 1,
        unavailable_reason: null,
      },
    },
    limitations: [],
    recommended_next_actions: [],
  }
}

function semanticReviewer(classifications: Record<string, string>) {
  return {
    review: vi.fn(async ({ candidates }: any) => ({
      reviews: new Map(
        candidates.map((item: any) => [
          item.ref,
          {
            ref: item.ref,
            classification: classifications[item.ref] ?? 'uncertain',
            response_expected: true,
            commercial_value: 'commercial',
            confidence_kind: 'model_score_uncalibrated',
            confidence: 0.84,
            reason: 'The exact source asks the recipient to deliver project work.',
            source_excerpt: 'Please help us with this project.',
          },
        ])
      ),
      coverage: {
        requested_count: candidates.length,
        source_found_count: candidates.length,
        reviewed_count: candidates.length,
        failed_batch_count: 0,
        failure_codes: [],
        missing_source_count: 0,
        complete: true,
      },
      limitations: ['Model scores are uncalibrated.'],
    })),
  }
}

const noAdditionalIntelligence = { lookupMessage: vi.fn(async () => null) }
const OWNER = '55555555-5555-4555-8555-555555555555'
const SOURCE_ACCOUNT = '66666666-6666-4666-8666-666666666666'

function sourceAuthorization(owner = OWNER) {
  return {
    owner_user_id: owner,
    source_account_ids: [SOURCE_ACCOUNT],
    scope_digest: '0'.repeat(64),
  }
}

function scopedGateway(search: (input: any) => Promise<any>, authorize = true) {
  return {
    search: vi.fn(search),
    captureMailboxSourceAuthorization: vi.fn(async ({ mailboxOwnerUserId }: any) =>
      sourceAuthorization(mailboxOwnerUserId)
    ),
    authorizeMailboxSourceAuthorization: vi.fn(async () => authorize),
  }
}

describe('OpportunityResearchService', () => {
  it('qualifies an exact semantically reviewed buyer request only with high reply coverage', async () => {
    const item = candidate('11111111-1111-4111-8111-111111111111')
    const gateway = scopedGateway(async (input) => result([item], input))
    const service = new OpportunityResearchService(
      gateway as any,
      semanticReviewer({ [item.ref]: 'paid_project_request' }) as any,
      noAdditionalIntelligence as any
    )

    const output = await service.research({
      tenantId: 'tenant',
      requestedBy: OWNER,
      queryTerms: ['Example'],
      researchGoal: 'Find unanswered paid project requests.',
    })

    expect(output.schema).toBe(OPPORTUNITY_RESEARCH_VERSION)
    expect(output.status).toBe('success')
    expect(gateway.captureMailboxSourceAuthorization).toHaveBeenCalledTimes(1)
    expect(gateway.search).toHaveBeenCalledWith(
      expect.objectContaining({ sourceAuthorization: sourceAuthorization() })
    )
    expect(output.counts.qualified_candidates).toBe(1)
    expect(output.decision_boundary).toEqual({
      candidate_set_only: false,
      exact_source_semantic_review_completed: true,
      missed_opportunity_claim_allowed: false,
      no_reply_claim_requires_high_coverage: true,
    })
    expect(output.source_policy).toMatchObject({
      raw_source_inspected: true,
      raw_bodies_included: false,
      semantic_business_verdict_produced: true,
    })
    expect(output.candidate_groups.qualified_candidates[0]?.semantic_review).toMatchObject({
      status: 'complete',
      classification: 'paid_project_request',
    })
  })

  it('semantically excludes seller outreach and demotes automated mail', async () => {
    const seller = candidate('22222222-2222-4222-8222-222222222222')
    const bulk = candidate('33333333-3333-4333-8333-333333333333')
    const gateway = scopedGateway(async (input) => result([seller, bulk], input))
    const service = new OpportunityResearchService(
      gateway as any,
      semanticReviewer({
        [seller.ref]: 'seller_outreach',
        [bulk.ref]: 'automated_or_bulk',
      }) as any,
      noAdditionalIntelligence as any
    )

    const output = await service.research({
      tenantId: 'tenant',
      requestedBy: OWNER,
      queryTerms: ['Example'],
    })

    expect(output.counts.excluded).toBe(1)
    expect(output.counts.demoted).toBe(1)
    expect(output.counts.qualified_candidates).toBe(0)
  })

  it('keeps semantically promising mail unknown when reply coverage is incomplete', async () => {
    const item = candidate('44444444-4444-4444-8444-444444444444', {
      signals: {
        ...candidate('base').signals,
        reply_state: {
          state: 'partial_cross_account_coverage',
          source: 'prepared_signal',
          negative_claim_allowed: false,
          caveats: ['Another owned identity is not covered.'],
        },
      },
    })
    const gateway = scopedGateway(async (input) => result([item], input))
    const service = new OpportunityResearchService(
      gateway as any,
      semanticReviewer({ [item.ref]: 'potential_project_request' }) as any,
      noAdditionalIntelligence as any
    )

    const output = await service.research({
      tenantId: 'tenant',
      requestedBy: OWNER,
      queryTerms: ['Example'],
    })

    expect(output.status).toBe('partial')
    expect(output.counts.unknown).toBe(1)
    expect(output.candidate_groups.unknown[0]?.reasons).toContain(
      'reply_coverage_is_not_sufficient_for_a_missed_opportunity_conclusion'
    )
  })

  it('continues through representative indexed pages until 130-candidate coverage is complete', async () => {
    const candidates = Array.from({ length: 130 }, (_, index) =>
      candidate(`00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
    )
    const classifications = Object.fromEntries(
      candidates.map((item) => [item.ref, 'seller_outreach'])
    )
    const progress = vi.fn()
    const gateway = scopedGateway(async (input: any) =>
      input.candidateOffset === 0
        ? result(candidates.slice(0, 125), input, true)
        : result(candidates.slice(125), input, false)
    )
    const service = new OpportunityResearchService(
      gateway as any,
      semanticReviewer(classifications) as any,
      noAdditionalIntelligence as any
    )

    const output = await service.research({
      tenantId: 'tenant',
      requestedBy: OWNER,
      queryTerms: ['Example'],
      budgetProfile: 'balanced',
      candidateLimit: 130,
      onProgress: progress,
    })

    expect(gateway.search).toHaveBeenCalledTimes(2)
    expect(output.retrieval).toMatchObject({
      pages_screened: 2,
      candidates_screened: 130,
      next_candidate_offset: null,
      budget_exhausted: false,
    })
    expect(output.counts.excluded).toBe(130)
    expect(output.candidate_groups.excluded).toHaveLength(50)
    expect(output.coverage.corpus_candidate_coverage_complete).toBe(true)
    expect(progress).toHaveBeenCalledWith({
      progressKey: 'opportunity.retrieval.page:2',
      label: 'Screened 130 indexed inbound candidate(s).',
    })
  })

  it('returns and consumes an explicit continuation offset after a page budget', async () => {
    const firstPage = Array.from({ length: 125 }, (_, index) =>
      candidate(`10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
    )
    const remainder = Array.from({ length: 5 }, (_, index) =>
      candidate(`20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
    )
    const gateway = scopedGateway(async (input: any) =>
      input.candidateOffset === 125
        ? result(remainder, input, false)
        : result(firstPage, input, true)
    )
    const classifications = Object.fromEntries(
      [...firstPage, ...remainder].map((item) => [item.ref, 'seller_outreach'])
    )
    const service = new OpportunityResearchService(
      gateway as any,
      semanticReviewer(classifications) as any,
      noAdditionalIntelligence as any
    )

    const partial = await service.research({
      tenantId: 'tenant',
      requestedBy: OWNER,
      queryTerms: ['Example'],
      budgetProfile: 'balanced',
      candidateLimit: 125,
    })
    expect(partial.retrieval).toMatchObject({
      pages_screened: 1,
      candidates_screened: 125,
      next_candidate_offset: 125,
      budget_exhausted: true,
    })
    expect(partial.coverage.corpus_candidate_coverage_complete).toBe(false)

    const resumed = await service.research({
      tenantId: 'tenant',
      requestedBy: OWNER,
      queryTerms: ['Example'],
      budgetProfile: 'balanced',
      startOffset: partial.retrieval.next_candidate_offset ?? undefined,
      candidateLimit: 125,
    })
    expect(gateway.search).toHaveBeenLastCalledWith(
      expect.objectContaining({ candidateOffset: 125 })
    )
    expect(resumed.retrieval).toMatchObject({
      pages_screened: 1,
      candidates_screened: 5,
      next_candidate_offset: null,
      budget_exhausted: false,
    })
    expect(resumed.coverage.corpus_candidate_coverage_complete).toBe(true)
  })
})

/*
 * Review of #1292: opportunity research was reachable from chat, task and chore, and read every
 * mailbox in the tenant -- senders, account addresses and body excerpts of colleagues' mail. It now
 * runs every leg under the requester, and without one it does not run.
 */
describe('OpportunityResearchService mailbox scope', () => {
  it('runs the search, the semantic review and the enrichment under the requester', async () => {
    const item = candidate('11111111-1111-4111-8111-111111111111')
    const gateway = scopedGateway(async (input) => result([item], input))
    const reviewer = semanticReviewer({ [item.ref]: 'paid_project_request' })
    const intelligence = { lookupMessage: vi.fn(async () => null) }
    const service = new OpportunityResearchService(
      gateway as any,
      reviewer as any,
      intelligence as any
    )

    await service.research({ tenantId: 'tenant', requestedBy: OWNER, queryTerms: ['Example'] })

    for (const call of gateway.search.mock.calls) {
      expect((call as any[])[0].mailboxScope).toEqual({ kind: 'owner', userId: OWNER })
      expect((call as any[])[0].sourceAuthorization).toEqual(sourceAuthorization())
    }
    expect((reviewer.review.mock.calls[0] as any[])[0].mailboxOwnerUserId).toBe(OWNER)
    expect(intelligence.lookupMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mailboxOwnerUserId: OWNER })
    )
  })

  it('revalidates a supplied persisted scope before planning or reading', async () => {
    const gateway = scopedGateway(async () => result([], {}), false)
    const reviewer = { review: vi.fn() }
    const planner = { plan: vi.fn(async () => ['Example']) }
    const service = new OpportunityResearchService(
      gateway as any,
      reviewer as any,
      noAdditionalIntelligence as any,
      planner as any
    )

    await expect(
      service.research({
        tenantId: 'tenant',
        requestedBy: OWNER,
        sourceAuthorization: sourceAuthorization(),
        researchGoal: 'Find missed requests',
      })
    ).rejects.toMatchObject({ name: 'EmailMailboxScopeError' })
    expect(gateway.authorizeMailboxSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant',
      sourceAuthorization: sourceAuthorization(),
    })
    expect(gateway.captureMailboxSourceAuthorization).not.toHaveBeenCalled()
    expect(gateway.search).not.toHaveBeenCalled()
    expect(reviewer.review).not.toHaveBeenCalled()
    expect(planner.plan).not.toHaveBeenCalled()
  })

  it.each([undefined, null, '', 'not-a-user'])(
    'refuses, typed and before any read, for requestedBy=%s',
    async (requestedBy) => {
      const gateway = { search: vi.fn() }
      const reviewer = { review: vi.fn() }
      const planner = { plan: vi.fn(async () => ['Example']) }
      const service = new OpportunityResearchService(
        gateway as any,
        reviewer as any,
        noAdditionalIntelligence as any,
        planner as any
      )
      await expect(
        service.research({
          tenantId: 'tenant',
          requestedBy: requestedBy as any,
          researchGoal: 'Find missed requests',
        })
      ).rejects.toMatchObject({ name: 'EmailMailboxScopeError' })
      expect(gateway.search).not.toHaveBeenCalled()
      expect(reviewer.review).not.toHaveBeenCalled()
      expect(planner.plan).not.toHaveBeenCalled()
    }
  )
})
