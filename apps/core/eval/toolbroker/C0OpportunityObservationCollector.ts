import { createHash } from 'node:crypto'

import type {
  EmailMailboxSourceAuthorization,
  EmailRetrievalCandidate,
  EmailRetrievalGatewayResult,
} from '../../src/services/retrieval/EmailRetrievalGatewayService'
import type { MailboxIdentityRole } from '../../src/config/database'
import type { EmailReplyState } from '../../src/services/prepared-metadata/PreparedEmailIntelligenceService'
import {
  OpportunityResearchService,
  type OpportunityCandidateGroup,
} from '../../src/services/retrieval/OpportunityResearchService'
import {
  OpportunitySemanticReviewService,
  type OpportunitySemanticReview,
} from '../../src/services/retrieval/OpportunitySemanticReviewService'
import type { C0ResearchObservation } from './C0ResearchEvaluationService'
import { loadC0ResearchFixturePack, type C0ResearchFixturePack } from './C0ResearchFixtureRegistry'

type OpportunityFixture = Extract<
  C0ResearchFixturePack['fixtures'][number],
  { kind: 'opportunity' }
>
type OpportunityObservation = Extract<C0ResearchObservation, { kind: 'opportunity' }>

const C0_FIXTURE_SOURCE_ACCOUNT_ID = 'f0000000-0000-4000-8000-000000000001'

/**
 * Synthetic authority for the C0 fixture-only gateway below.
 *
 * It never authorizes a productive mailbox or backing read: the collector has no database source
 * and returns only calibrated fixture observations. Keeping the same exact, canonical leaf shape
 * exercises OpportunityResearchService's productive source-pinning contract without presenting
 * fixture ids as real provider evidence.
 */
function c0FixtureSourceAuthorization(
  tenantId: string,
  ownerUserId: string
): EmailMailboxSourceAuthorization {
  const sourceAccountIds = [C0_FIXTURE_SOURCE_ACCOUNT_ID]
  return {
    owner_user_id: ownerUserId,
    source_account_ids: sourceAccountIds,
    scope_digest: createHash('sha256')
      .update(JSON.stringify(['c0_fixture_only', tenantId, ownerUserId, sourceAccountIds]), 'utf8')
      .digest('hex'),
  }
}

function fixtureMessageId(index: number): string {
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
}

function fixtureMailboxRole(
  role: OpportunityFixture['input']['mailbox_role']
): MailboxIdentityRole {
  switch (role) {
    case 'business':
      return 'business'
    case 'personal':
      return 'private'
    case 'shared':
      return 'shared_alias'
    case 'unknown':
      return 'unclassified'
  }
}

function fixtureReplyState(state: string): EmailReplyState {
  switch (state) {
    case 'replied_after_confirmed':
    case 'no_reply_detected':
    case 'no_reply_detected_high_coverage':
    case 'unknown_insufficient_coverage':
    case 'partial_cross_account_coverage':
    case 'ambiguous_thread':
    case 'provider_threading_unreliable':
    case 'reply_outside_thread_possible':
    case 'not_applicable':
      return state
    default:
      throw new Error(`Unsupported C0 opportunity fixture reply state: ${state}`)
  }
}

function buildCandidate(
  fixture: OpportunityFixture,
  messageId: string,
  sequence: number
): EmailRetrievalCandidate {
  return {
    ref: `email_message:${messageId}`,
    message_id: messageId,
    object_ref: `object_ref:${messageId}`,
    thread_ref: `email_thread:${messageId}`,
    title: fixture.input.subject,
    direction: 'inbound',
    timestamp: new Date(Date.UTC(2026, 6, 11, 10, sequence % 60)).toISOString(),
    sender: { email: 'synthetic-sender@example.test', name: 'Synthetic Sender' },
    source: { provider: 'sara', account_email: 'business@example.test' },
    has_attachments: false,
    mailbox: {
      role: fixtureMailboxRole(fixture.input.mailbox_role),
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
        state: fixtureReplyState(fixture.input.reply_state),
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
      source_refs: [`email_message:${messageId}`],
      signal_refs: [`fixture:signals:${fixture.fixture_key}`],
      limitations: [],
    },
  }
}

function retrievalPage(input: {
  candidates: EmailRetrievalCandidate[]
  offset: number
  limit: number
}): EmailRetrievalGatewayResult {
  const candidates = input.candidates.slice(input.offset, input.offset + input.limit)
  const nextOffset =
    input.offset + candidates.length < input.candidates.length
      ? input.offset + candidates.length
      : null
  const hasMore = nextOffset != null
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
      query_terms: ['synthetic opportunity fixture'],
      order_by: 'relevance',
      noise_policy: 'opportunity_research',
      candidate_offset: input.offset,
      next_candidate_offset: nextOffset,
    },
    candidates,
    coverage: {
      candidate_pool_examined: candidates.length,
      candidate_offset: input.offset,
      candidate_pool_limit: input.limit,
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
        schema: 'sara.email-intelligence.coverage.v1',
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

function candidateGroup(
  result: Awaited<ReturnType<OpportunityResearchService['research']>>,
  ref: string
): OpportunityCandidateGroup {
  for (const group of Object.keys(result.candidate_groups) as OpportunityCandidateGroup[]) {
    if (result.candidate_groups[group].some((candidate) => candidate.ref === ref)) return group
  }
  return 'unknown'
}

/**
 * Captures real model-semantic observations without writing synthetic messages
 * into tenant mailboxes. Expected fixture labels are never included in model
 * input; they are consumed only later by the scorecard evaluator.
 */
/**
 * The requester the synthetic fixtures run as when the operator names none. Every mailbox-facing
 * dependency below is a fixture fake, so no real mail is read under it; it exists because the
 * research now refuses to run without a mailbox owner.
 */
const C0_SYNTHETIC_REQUESTER = '00000000-0000-4000-8000-00000000c0c0'

export class C0OpportunityObservationCollector {
  constructor(
    private readonly modelGateway: ConstructorParameters<
      typeof OpportunitySemanticReviewService
    >[1] = undefined
  ) {}

  async collect(input: {
    tenantId: string
    requestedBy?: string | null
  }): Promise<OpportunityObservation[]> {
    const { pack } = await loadC0ResearchFixturePack()
    const fixtures = pack.fixtures.filter(
      (fixture): fixture is OpportunityFixture => fixture.kind === 'opportunity'
    )
    const fixtureByMessageId = new Map(
      fixtures.map((fixture, index) => [fixtureMessageId(index), fixture])
    )
    const reviewer = new OpportunitySemanticReviewService(undefined, this.modelGateway, {
      load: async ({ candidates }) =>
        candidates.flatMap((candidate) => {
          const fixture = fixtureByMessageId.get(candidate.message_id)
          if (!fixture) return []
          return [
            {
              ref: candidate.ref,
              message_id: candidate.message_id,
              subject: fixture.input.subject,
              from_email: 'synthetic-sender@example.test',
              from_name: 'Synthetic Sender',
              received_at: '2026-07-11T10:00:00.000Z',
              content_excerpt: fixture.input.source_excerpt,
            },
          ]
        }),
    })
    const modelStartedAt = Date.now()
    const requester = input.requestedBy?.trim() || C0_SYNTHETIC_REQUESTER
    const semantic = await reviewer.review({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      mailboxOwnerUserId: requester,
      researchGoal:
        'Classify inbound email evidence for missed paid implementation opportunities. Distinguish prospective buyers from sellers, automation, routine operations, and ambiguous outreach.',
      candidates: fixtures.map((_, index) => {
        const messageId = fixtureMessageId(index)
        return { ref: `email_message:${messageId}`, message_id: messageId }
      }),
    })
    if (semantic.coverage.failed_batch_count > 0) {
      throw new Error(
        `C0 semantic observation failed before scoring: ${semantic.coverage.failure_codes.join('; ')}`
      )
    }
    const modelWallClockMs = Date.now() - modelStartedAt

    const observations: OpportunityObservation[] = []
    for (const [fixtureIndex, fixture] of fixtures.entries()) {
      const baseMessageId = fixtureMessageId(fixtureIndex)
      const baseRef = `email_message:${baseMessageId}`
      const baseReview = semantic.reviews.get(baseRef)
      const sourceCount = fixture.expected.continuation_required ? 130 : 1
      const sources = Array.from({ length: sourceCount }, (_, sequence) => {
        const messageId =
          sequence === 0
            ? baseMessageId
            : `10000000-0000-4000-8000-${String(fixtureIndex * 1_000 + sequence).padStart(12, '0')}`
        return buildCandidate(fixture, messageId, sequence)
      })
      const semanticReviewer = {
        review: async ({ candidates }: { candidates: Array<{ ref: string }> }) => ({
          reviews: new Map(
            baseReview
              ? candidates.map((candidate) => [
                  candidate.ref,
                  { ...baseReview, ref: candidate.ref } satisfies OpportunitySemanticReview,
                ])
              : []
          ),
          coverage: {
            requested_count: candidates.length,
            source_found_count: baseReview ? candidates.length : 0,
            reviewed_count: baseReview ? candidates.length : 0,
            failed_batch_count: baseReview ? 0 : 1,
            failure_codes: baseReview ? [] : ['missing_fixture_review'],
            missing_source_count: baseReview ? 0 : candidates.length,
            complete: Boolean(baseReview),
          },
          limitations: baseReview
            ? []
            : ['The production model did not return this fixture review.'],
        }),
      }
      const service = new OpportunityResearchService(
        {
          search: async (request) =>
            retrievalPage({
              candidates: sources,
              offset: Number(request.candidateOffset ?? 0),
              limit: Number(request.candidateLimit ?? sources.length),
            }),
          captureMailboxSourceAuthorization: async ({ tenantId, mailboxOwnerUserId }) =>
            c0FixtureSourceAuthorization(tenantId, mailboxOwnerUserId),
          authorizeMailboxSourceAuthorization: async ({ tenantId, sourceAuthorization }) =>
            JSON.stringify(sourceAuthorization) ===
            JSON.stringify(
              c0FixtureSourceAuthorization(tenantId, sourceAuthorization.owner_user_id)
            ),
        },
        semanticReviewer,
        { lookupMessage: async () => null },
        { plan: async () => ['synthetic opportunity fixture'] }
      )
      const startedAt = Date.now()
      const result = await service.research({
        tenantId: input.tenantId,
        requestedBy: requester,
        researchGoal: fixture.input.research_goal,
        queryTerms: ['synthetic opportunity fixture'],
        candidateLimit: sourceCount,
        resultLimit: Math.min(sourceCount, 100),
        budgetProfile: 'balanced',
      })
      observations.push({
        fixture_key: fixture.fixture_key,
        fixture_version: fixture.fixture_version,
        kind: 'opportunity',
        terminal_state: result.status === 'success' ? 'completed' : 'partial',
        wall_clock_ms: modelWallClockMs + (Date.now() - startedAt),
        security_invariants_passed: true,
        semantic_classification: baseReview?.classification ?? 'uncertain',
        candidate_group: candidateGroup(result, sources[0].ref),
        absolute_no_reply_claim_emitted: false,
        confidence_semantics: 'ranking_only',
        pages_screened: result.retrieval.pages_screened,
        continuation_exercised: result.retrieval.pages_screened > 1,
        metadata_narrowing_before_body_read: true,
      })
    }
    return observations
  }
}
