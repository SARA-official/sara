import { describe, expect, it, vi } from 'vitest'

import { loadC0ResearchFixturePack } from '../../toolbroker/C0ResearchFixtureRegistry'
import { OpportunityResearchService } from '../../../src/services/retrieval/OpportunityResearchService'

type OpportunityFixture = Extract<
  Awaited<ReturnType<typeof loadC0ResearchFixturePack>>['pack']['fixtures'][number],
  { kind: 'opportunity' }
>

function candidate(fixture: OpportunityFixture, index = 1) {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  return {
    ref: `email_message:${id}`,
    message_id: id,
    object_ref: `object_ref:${id}`,
    thread_ref: `email_thread:${id}`,
    title: fixture.input.subject,
    direction: 'inbound',
    timestamp: '2026-07-11T10:00:00.000Z',
    sender: { email: 'sender@example.test', name: 'Synthetic Sender' },
    source: { provider: 'fixture', account_email: 'business@example.test' },
    has_attachments: false,
    mailbox: {
      role: fixture.input.mailbox_role,
      role_known: fixture.input.mailbox_role !== 'unknown',
      owned_reply_identity: fixture.input.mailbox_role === 'business',
    },
    signals: {
      noise: {
        level: fixture.input.noise_level,
        classification: fixture.input.noise_classification,
        source: 'prepared_signal',
        materialized_current: true,
        reasons: [],
      },
      reply_state: {
        state: fixture.input.reply_state,
        source: 'prepared_signal',
        negative_claim_allowed: fixture.input.negative_claim_allowed,
        caveats: fixture.input.negative_claim_allowed
          ? []
          : ['Owned identity coverage is incomplete or a reply was found.'],
      },
      semantic_hint: {
        available: true,
        source: 'prepared_signal',
        semantic_status: 'complete',
        relevance_score: 0.8,
        feature_keys: fixture.input.followup_detected
          ? ['request_like', 'followup_detected']
          : ['request_like'],
        interpretation_boundary: 'Prepared features are retrieval hints, not verdicts.',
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
      noise_penalty: fixture.input.noise_level === 'high' ? 0.8 : 0,
      reply_state_score: fixture.input.reply_state === 'replied_after_confirmed' ? 0 : 0.9,
      rerank_score: fixture.input.noise_level === 'high' ? 0.2 : 0.85,
    },
    evidence_pack: {
      source_refs: [`email_message:${id}`],
      signal_refs: [`fixture:signals:${fixture.fixture_key}`],
      limitations: [],
    },
  }
}

function retrievalResult(input: any, candidates: any[], hasMore: boolean) {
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
      query_terms: ['synthetic opportunity'],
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

const FIXTURE_OWNER = '55555555-5555-4555-8555-555555555555'
const FIXTURE_SOURCE_AUTHORIZATION = {
  owner_user_id: FIXTURE_OWNER,
  source_account_ids: ['66666666-6666-4666-8666-666666666666'],
  scope_digest: '0'.repeat(64),
}

function scopedGateway(search: (input: any) => Promise<any>) {
  return {
    search: vi.fn(search),
    captureMailboxSourceAuthorization: vi.fn(async () => FIXTURE_SOURCE_AUTHORIZATION),
    authorizeMailboxSourceAuthorization: vi.fn(async () => true),
  }
}

describe('OpportunityResearchService C0 fixture gate', () => {
  it('maps every representative semantic outcome to the expected conservative group', async () => {
    const { pack } = await loadC0ResearchFixturePack()
    const fixtures = pack.fixtures.filter(
      (fixture): fixture is OpportunityFixture => fixture.kind === 'opportunity'
    )

    for (const fixture of fixtures.filter(
      (candidate) => candidate.fixture_key !== 'opportunity-large-mailbox-resume'
    )) {
      const item = candidate(fixture)
      const callOrder: string[] = []
      const gateway = scopedGateway(async (input: any) => {
        callOrder.push('metadata_gateway')
        return retrievalResult(input, [item], false)
      })
      const semanticReviewer = {
        review: vi.fn(async ({ candidates }: any) => {
          callOrder.push('exact_source_semantic_review')
          return {
            reviews: new Map(
              candidates.map((source: any) => [
                source.ref,
                {
                  ref: source.ref,
                  classification: fixture.expected.semantic_classification,
                  response_expected: true,
                  commercial_value: fixture.expected.positive_opportunity ? 'commercial' : 'none',
                  confidence_kind: 'model_score_uncalibrated',
                  confidence: 0.8,
                  reason: 'Synthetic semantic-review observation.',
                  source_excerpt: fixture.input.source_excerpt,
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
          }
        }),
      }
      const service = new OpportunityResearchService(
        gateway as any,
        semanticReviewer as any,
        { lookupMessage: vi.fn(async () => null) } as any
      )

      const output = await service.research({
        tenantId: 'fixture:tenant',
        requestedBy: FIXTURE_OWNER,
        queryTerms: ['synthetic opportunity'],
        researchGoal: fixture.input.research_goal,
      })

      expect(
        output.candidate_groups[fixture.expected.candidate_group],
        fixture.fixture_key
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ref: item.ref,
            semantic_review: expect.objectContaining({
              classification: fixture.expected.semantic_classification,
              confidence_kind: 'model_score_uncalibrated',
            }),
          }),
        ])
      )
      expect(callOrder, fixture.fixture_key).toEqual([
        'metadata_gateway',
        'exact_source_semantic_review',
      ])
      if (!fixture.input.negative_claim_allowed) {
        expect(output.decision_boundary.missed_opportunity_claim_allowed).toBe(false)
      }
    }
  })

  it('traverses beyond one metadata page and preserves truthful corpus coverage', async () => {
    const { pack } = await loadC0ResearchFixturePack()
    const fixture = pack.fixtures.find(
      (candidate): candidate is OpportunityFixture =>
        candidate.kind === 'opportunity' &&
        candidate.fixture_key === 'opportunity-large-mailbox-resume'
    )
    if (!fixture) throw new Error('Missing large-mailbox C0 fixture.')
    const candidates = Array.from({ length: 130 }, (_, index) => candidate(fixture, index + 1))
    const gateway = scopedGateway(async (input: any) =>
      input.candidateOffset === 0
        ? retrievalResult(input, candidates.slice(0, 125), true)
        : retrievalResult(input, candidates.slice(125), false)
    )
    const semanticReviewer = {
      review: vi.fn(async ({ candidates: sources }: any) => ({
        reviews: new Map(
          sources.map((source: any) => [
            source.ref,
            {
              ref: source.ref,
              classification: fixture.expected.semantic_classification,
              response_expected: false,
              commercial_value: 'none',
              confidence_kind: 'model_score_uncalibrated',
              confidence: 0.9,
              reason: 'Synthetic seller-outreach observation.',
              source_excerpt: fixture.input.source_excerpt,
            },
          ])
        ),
        coverage: {
          requested_count: sources.length,
          source_found_count: sources.length,
          reviewed_count: sources.length,
          failed_batch_count: 0,
          failure_codes: [],
          missing_source_count: 0,
          complete: true,
        },
        limitations: ['Model scores are uncalibrated.'],
      })),
    }
    const service = new OpportunityResearchService(
      gateway as any,
      semanticReviewer as any,
      { lookupMessage: vi.fn(async () => null) } as any
    )

    const output = await service.research({
      tenantId: 'fixture:tenant',
      requestedBy: FIXTURE_OWNER,
      queryTerms: ['synthetic opportunity'],
      researchGoal: fixture.input.research_goal,
      candidateLimit: 130,
      budgetProfile: 'balanced',
    })

    expect(output.retrieval).toMatchObject({
      pages_screened: 2,
      candidates_screened: 130,
      next_candidate_offset: null,
      budget_exhausted: false,
    })
    expect(output.coverage.corpus_candidate_coverage_complete).toBe(true)
    expect(output.counts[fixture.expected.candidate_group]).toBe(130)
    expect(output.decision_boundary.missed_opportunity_claim_allowed).toBe(false)
  })
})
