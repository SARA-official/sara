import type { MailboxIdentityRole } from '../../config/database'
import { EmailRetrievalGatewayService, EmailMailboxScopeError, requireEmailMailboxOwner, type EmailRetrievalCandidate, type EmailRetrievalGatewayResult, type EmailMailboxSourceAuthorization, ProcessingEmailRetrievalGatewayService } from './EmailRetrievalGatewayService'
import {
  OpportunitySemanticReviewService,
  OpportunityQueryPlanningService,
  type OpportunitySemanticClassification,
  type OpportunityQueryPlanner,
  type OpportunitySemanticReviewer,
} from './OpportunitySemanticReviewService'
import { PreparedEmailIntelligenceService } from '../prepared-metadata/PreparedEmailIntelligenceService'

export const OPPORTUNITY_RESEARCH_VERSION = 'sara.opportunity-research.v2'
export const MISSED_UNANSWERED_INBOUND_REQUESTS_PROFILE =
  'missed_unanswered_inbound_requests' as const

export type OpportunityResearchProfile = typeof MISSED_UNANSWERED_INBOUND_REQUESTS_PROFILE
export type OpportunityResearchBudgetProfile = 'fast' | 'balanced' | 'deep'

export type OpportunityCandidateGroup = 'qualified_candidates' | 'demoted' | 'excluded' | 'unknown'

export interface OpportunityResearchInput {
  tenantId: string
  queryTerms?: string[]
  profile?: OpportunityResearchProfile
  dateRange?: { from?: string; to?: string }
  mailboxRoles?: MailboxIdentityRole[]
  researchGoal?: string
  requestedBy?: string | null
  /** Exact mailbox set captured in the enclosing Broker run before provider work begins. */
  sourceAuthorization?: EmailMailboxSourceAuthorization
  /**
   * The broker research run this work belongs to. Passed to the model-backed stages so their
   * provider attempts carry it as `job_id` and a produced answer can be joined back to the model
   * that produced it. Omitted by direct callers and eval harnesses, which have no run.
   */
  researchRunId?: string | null
  budgetProfile?: OpportunityResearchBudgetProfile
  startOffset?: number
  candidateLimit?: number
  resultLimit?: number
  shouldCancel?: () => Promise<boolean>
  onProgress?: (event: { progressKey: string; label: string }) => Promise<void> | void
}

export interface OpportunityResearchCandidate {
  ref: string
  message_id: string
  object_ref: string | null
  thread_ref: string | null
  title: string
  timestamp: string | null
  sender: {
    email: string | null
    name: string | null
  }
  source: {
    provider: string
    account_email: string | null
  }
  mailbox: {
    role: MailboxIdentityRole
    role_known: boolean
    owned_reply_identity: boolean | null
  }
  ranking: {
    kind: 'ranking_score_uncalibrated'
    value: number
  }
  prepared_signals: {
    noise: {
      level: 'low' | 'medium' | 'high' | 'unknown'
      classification: string
      materialized_current: boolean
    }
    reply_state: {
      state: string
      negative_claim_allowed: boolean
      caveats: string[]
    }
    semantic_hint: {
      available: boolean
      semantic_status: string
      relevance_score: number | null
      feature_keys: string[]
      interpretation_boundary: string
    }
  }
  semantic_review: {
    status: 'complete' | 'unavailable'
    classification: OpportunitySemanticClassification | null
    response_expected: boolean | null
    commercial_value: 'potentially_large' | 'commercial' | 'unclear' | 'none' | null
    confidence_kind: 'model_score_uncalibrated' | null
    confidence: number | null
    reason: string | null
    source_excerpt: string | null
  }
  reasons: string[]
  evidence_refs: string[]
  limitations: string[]
}

export interface OpportunityResearchResult {
  schema: typeof OPPORTUNITY_RESEARCH_VERSION
  status: 'success' | 'partial'
  capability: {
    id: 'opportunity.research'
    version: '1.0.0'
    profile: OpportunityResearchProfile
  }
  source_policy: {
    raw_source_inspected: true
    raw_bodies_included: false
    raw_headers_included: false
    file_bytes_accessed: false
    prepared_signals_preferred: true
    semantic_business_verdict_produced: true
  }
  decision_boundary: {
    candidate_set_only: false
    exact_source_semantic_review_completed: boolean
    missed_opportunity_claim_allowed: false
    no_reply_claim_requires_high_coverage: true
  }
  retrieval: {
    query_terms: string[]
    preferred_mailbox_roles: MailboxIdentityRole[]
    result_status: EmailRetrievalGatewayResult['status']
    candidate_pool_has_more: boolean
    pages_screened: number
    candidates_screened: number
    next_candidate_offset: number | null
    budget_profile: OpportunityResearchBudgetProfile
    budget_exhausted: boolean
  }
  candidate_groups: Record<OpportunityCandidateGroup, OpportunityResearchCandidate[]>
  counts: Record<OpportunityCandidateGroup, number>
  coverage: EmailRetrievalGatewayResult['coverage'] & {
    corpus_candidate_coverage_complete: boolean
    semantic_review_requested_count: number
    semantic_review_completed_count: number
    semantic_review_failed_batch_count: number
    semantic_review_missing_source_count: number
    selected_candidate_semantic_review_required: boolean
    unknown_candidate_count: number
  }
  limitations: string[]
  recommended_next_actions: Array<{
    tool: 'email_message_lookup_one' | 'email_classification_read' | 'evidence_research_start'
    when: string
  }>
}

export type OpportunityResearchGateway = Pick<
  EmailRetrievalGatewayService,
  'search' | 'captureMailboxSourceAuthorization' | 'authorizeMailboxSourceAuthorization'
>

type OpportunityEmailIntelligence = Pick<PreparedEmailIntelligenceService, 'lookupMessage'>

const BUDGETS: Record<
  OpportunityResearchBudgetProfile,
  { maxCandidates: number; pageSize: number; wallClockMs: number }
> = {
  fast: { maxCandidates: 75, pageSize: 75, wallClockMs: 45_000 },
  balanced: { maxCandidates: 250, pageSize: 125, wallClockMs: 120_000 },
  deep: { maxCandidates: 1_000, pageSize: 250, wallClockMs: 300_000 },
}

function cancellationError(): Error {
  const error = new Error('Opportunity research was cancelled.')
  error.name = 'AbortError'
  return error
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))]
}

function candidateFrom(
  candidate: EmailRetrievalCandidate,
  reasons: string[],
  semanticReview?: {
    classification: OpportunitySemanticClassification
    response_expected: boolean | null
    commercial_value: 'potentially_large' | 'commercial' | 'unclear' | 'none'
    confidence_kind: 'model_score_uncalibrated'
    confidence: number
    reason: string
    source_excerpt: string | null
  } | null
): OpportunityResearchCandidate {
  return {
    ref: candidate.ref,
    message_id: candidate.message_id,
    object_ref: candidate.object_ref,
    thread_ref: candidate.thread_ref,
    title: candidate.title,
    timestamp: candidate.timestamp,
    sender: candidate.sender,
    source: {
      provider: String(candidate.source.provider),
      account_email: candidate.source.account_email,
    },
    mailbox: candidate.mailbox,
    ranking: {
      kind: 'ranking_score_uncalibrated',
      value: candidate.score.rerank_score,
    },
    prepared_signals: {
      noise: {
        level: candidate.signals.noise.level,
        classification: candidate.signals.noise.classification,
        materialized_current: candidate.signals.noise.materialized_current,
      },
      reply_state: candidate.signals.reply_state,
      semantic_hint: candidate.signals.semantic_hint,
    },
    semantic_review: semanticReview
      ? { status: 'complete', ...semanticReview }
      : {
          status: 'unavailable',
          classification: null,
          response_expected: null,
          commercial_value: null,
          confidence_kind: null,
          confidence: null,
          reason: null,
          source_excerpt: null,
        },
    reasons,
    evidence_refs: unique([
      ...candidate.evidence_pack.source_refs,
      ...candidate.evidence_pack.signal_refs,
    ]),
    limitations: candidate.evidence_pack.limitations,
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function mergeOnDemandSignals(
  candidate: EmailRetrievalCandidate,
  intelligence: Awaited<ReturnType<OpportunityEmailIntelligence['lookupMessage']>>
): EmailRetrievalCandidate {
  if (!intelligence) return candidate
  const signals = new Map(intelligence.signals.map((signal) => [signal.signal_key, signal]))
  const noise = signals.get('email.noise_profile')
  const reply = signals.get('email.reply_state')
  const mailbox = signals.get('email.mailbox_identity')
  const semantic = signals.get('email.semantic_intent')
  const noiseValue = record(noise?.value)
  const replyValue = record(reply?.value)
  const mailboxValue = record(mailbox?.value)
  const semanticValue = record(semantic?.value)
  const semanticFeatures = Array.isArray(semanticValue.semantic_features)
    ? semanticValue.semantic_features
        .map((feature) => record(feature).key)
        .filter((key): key is string => typeof key === 'string')
        .slice(0, 24)
    : candidate.signals.semantic_hint.feature_keys

  return {
    ...candidate,
    mailbox: {
      role:
        typeof mailboxValue.identity_role === 'string'
          ? (mailboxValue.identity_role as MailboxIdentityRole)
          : candidate.mailbox.role,
      role_known: mailbox?.status === 'active' || candidate.mailbox.role_known,
      owned_reply_identity:
        typeof mailboxValue.is_owned_reply_identity === 'boolean'
          ? mailboxValue.is_owned_reply_identity
          : candidate.mailbox.owned_reply_identity,
    },
    signals: {
      noise: noise
        ? {
            level:
              noiseValue.noise_level === 'low' ||
              noiseValue.noise_level === 'medium' ||
              noiseValue.noise_level === 'high' ||
              noiseValue.noise_level === 'unknown'
                ? noiseValue.noise_level
                : candidate.signals.noise.level,
            classification:
              typeof noiseValue.classification === 'string'
                ? noiseValue.classification
                : candidate.signals.noise.classification,
            source: 'prepared_signal',
            materialized_current: noise.materialized,
            reasons: stringList(noiseValue.reasons),
          }
        : candidate.signals.noise,
      reply_state: reply
        ? {
            state:
              typeof replyValue.state === 'string'
                ? (replyValue.state as EmailRetrievalCandidate['signals']['reply_state']['state'])
                : candidate.signals.reply_state.state,
            source: 'prepared_signal',
            negative_claim_allowed: replyValue.negative_claim_allowed === true,
            caveats: stringList(replyValue.caveats),
          }
        : candidate.signals.reply_state,
      semantic_hint: semantic
        ? {
            available: true,
            source: 'prepared_signal',
            semantic_status:
              typeof semanticValue.semantic_status === 'string'
                ? semanticValue.semantic_status
                : 'unavailable',
            relevance_score:
              typeof semanticValue.semantic_relevance_score === 'number'
                ? semanticValue.semantic_relevance_score
                : null,
            feature_keys: semanticFeatures,
            interpretation_boundary:
              typeof semanticValue.interpretation_boundary === 'string'
                ? semanticValue.interpretation_boundary
                : candidate.signals.semantic_hint.interpretation_boundary,
          }
        : candidate.signals.semantic_hint,
    },
  }
}

/**
 * Runs adaptive metadata retrieval and exact semantic review as one Broker
 * workflow. Hard provider mechanics stay outside the model; semantic business
 * meaning stays model-led and every incomplete branch is represented in
 * coverage instead of becoming a negative conclusion.
 */
export class OpportunityResearchService {
  constructor(
    private readonly gateway: OpportunityResearchGateway = new ProcessingEmailRetrievalGatewayService(),
    private readonly semanticReviewer: OpportunitySemanticReviewer = new OpportunitySemanticReviewService(),
    private readonly emailIntelligence: OpportunityEmailIntelligence = new PreparedEmailIntelligenceService(),
    private readonly queryPlanner: OpportunityQueryPlanner = new OpportunityQueryPlanningService()
  ) {}

  /** Capture before the Broker's first provider-backed execution step and persist on the run. */
  async captureSourceAuthorization(input: {
    tenantId: string
    requestedBy?: string | null
  }): Promise<EmailMailboxSourceAuthorization> {
    return this.gateway.captureMailboxSourceAuthorization({
      tenantId: input.tenantId,
      mailboxOwnerUserId: requireEmailMailboxOwner(input.requestedBy),
    })
  }

  /** Canonical replay gate used before persisted result backing is read. */
  async authorizeSourceAuthorization(input: {
    tenantId: string
    sourceAuthorization: EmailMailboxSourceAuthorization
  }): Promise<boolean> {
    return this.gateway.authorizeMailboxSourceAuthorization(input)
  }

  async research(input: OpportunityResearchInput): Promise<OpportunityResearchResult> {
    /*
     * The research reads the requester's own mailboxes and nobody else's: the candidate search,
     * the semantic review that reads body excerpts, and the prepared-intelligence enrichment all
     * run under this one owner. Without a requester there is no mailbox to read, and the run is
     * refused, typed, before any query -- never widened to the tenant.
     */
    const mailboxOwner = requireEmailMailboxOwner(input.requestedBy)
    const mailboxScope = { kind: 'owner', userId: mailboxOwner } as const
    const sourceAuthorization =
      input.sourceAuthorization ??
      (await this.captureSourceAuthorization({
        tenantId: input.tenantId,
        requestedBy: mailboxOwner,
      }))
    if (
      sourceAuthorization.owner_user_id !== mailboxOwner ||
      (input.sourceAuthorization &&
        !(await this.authorizeSourceAuthorization({
          tenantId: input.tenantId,
          sourceAuthorization,
        })))
    ) {
      throw new EmailMailboxScopeError(
        'The opportunity-research mailbox source authorization is no longer valid; no email was read.'
      )
    }
    const profile = input.profile ?? MISSED_UNANSWERED_INBOUND_REQUESTS_PROFILE
    const preferredMailboxRoles = input.mailboxRoles?.length ? input.mailboxRoles : ['business']
    const researchGoal = input.researchGoal?.trim() || ''
    let queryTerms = unique(input.queryTerms ?? [])
    if (queryTerms.length === 0 && researchGoal) {
      try {
        queryTerms = await this.queryPlanner.plan({
          tenantId: input.tenantId,
          requestedBy: input.requestedBy ?? null,
          researchGoal,
          researchRunId: input.researchRunId ?? null,
        })
      } catch {
        queryTerms = [researchGoal.slice(0, 240)]
      }
    }
    if (queryTerms.length === 0) {
      throw new Error('Opportunity research requires a natural-language goal or query anchors.')
    }
    const budgetProfile = input.budgetProfile ?? 'balanced'
    const budget = BUDGETS[budgetProfile]
    const maximumCandidates = Math.min(
      Math.max(input.candidateLimit ?? budget.maxCandidates, 1),
      budget.maxCandidates
    )
    const resultLimit = Math.min(Math.max(input.resultLimit ?? 50, 1), 100)
    const startedAt = Date.now()
    const candidatesByMessageId = new Map<string, EmailRetrievalCandidate>()
    const startOffset = Math.min(Math.max(input.startOffset ?? 0, 0), 1_000_000)
    let candidateOffset = startOffset
    let nextCandidateOffset: number | null = startOffset
    let lastRetrieval: EmailRetrievalGatewayResult | null = null
    let pagesScreened = 0
    let budgetExhausted = false

    while (nextCandidateOffset != null && candidatesByMessageId.size < maximumCandidates) {
      if (await input.shouldCancel?.()) throw cancellationError()
      if (Date.now() - startedAt >= budget.wallClockMs) {
        budgetExhausted = true
        break
      }
      const pageSize = Math.min(budget.pageSize, maximumCandidates - candidatesByMessageId.size)
      const retrieval = await this.gateway.search({
        tenantId: input.tenantId,
        mailboxScope,
        sourceAuthorization,
        queryTerms,
        direction: 'inbound',
        dateRange: input.dateRange,
        mailboxRoles: preferredMailboxRoles,
        noisePolicy: 'opportunity_research',
        excludeAutoGenerated: false,
        orderBy: 'relevance',
        candidateOffset,
        candidateLimit: pageSize,
        resultLimit: pageSize,
      })
      lastRetrieval = retrieval
      pagesScreened += 1
      for (const candidate of retrieval.candidates) {
        candidatesByMessageId.set(candidate.message_id, candidate)
      }
      nextCandidateOffset = retrieval.coverage.next_candidate_offset
      candidateOffset = nextCandidateOffset ?? candidateOffset
      try {
        await input.onProgress?.({
          progressKey: `opportunity.retrieval.page:${pagesScreened}`,
          label: `Screened ${candidatesByMessageId.size} indexed inbound candidate(s).`,
        })
      } catch {
        // Progress delivery cannot invalidate retrieval.
      }
      if (retrieval.candidates.length === 0) break
    }

    if (!lastRetrieval) {
      lastRetrieval = await this.gateway.search({
        tenantId: input.tenantId,
        mailboxScope,
        sourceAuthorization,
        queryTerms,
        direction: 'inbound',
        dateRange: input.dateRange,
        mailboxRoles: preferredMailboxRoles,
        noisePolicy: 'opportunity_research',
        orderBy: 'relevance',
        candidateOffset: startOffset,
        candidateLimit: 1,
        resultLimit: 1,
      })
    }

    if (nextCandidateOffset != null && candidatesByMessageId.size >= maximumCandidates) {
      budgetExhausted = true
    }

    const candidateList = [...candidatesByMessageId.values()]
    const semanticReview = await this.semanticReviewer.review({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      mailboxOwnerUserId: mailboxOwner,
      researchRunId: input.researchRunId ?? null,
      researchGoal:
        researchGoal ||
        `Find missed unanswered inbound business opportunities related to: ${queryTerms.join(', ')}`,
      candidates: candidateList.map((candidate) => ({
        ref: candidate.ref,
        message_id: candidate.message_id,
      })),
      deadlineAt: startedAt + budget.wallClockMs,
      shouldCancel: input.shouldCancel,
      onProgress: async ({ reviewed, total }) => {
        await input.onProgress?.({
          progressKey: 'opportunity.semantic_review',
          label: `Semantically reviewed ${reviewed} of ${total} exact email source(s).`,
        })
      },
    })
    if (!semanticReview.coverage.complete && Date.now() >= startedAt + budget.wallClockMs) {
      budgetExhausted = true
    }

    const semanticallyPromising = candidateList.filter((candidate) => {
      const classification = semanticReview.reviews.get(candidate.ref)?.classification
      return (
        classification === 'paid_project_request' || classification === 'potential_project_request'
      )
    })
    const enrichedByMessageId = new Map<string, EmailRetrievalCandidate>()
    for (let index = 0; index < semanticallyPromising.length; index += 10) {
      if (await input.shouldCancel?.()) throw cancellationError()
      const group = semanticallyPromising.slice(index, index + 10)
      const outcomes = await Promise.allSettled(
        group.map((candidate) =>
          this.emailIntelligence.lookupMessage({
            tenantId: input.tenantId,
            messageId: candidate.message_id,
            mailboxOwnerUserId: mailboxOwner,
          })
        )
      )
      outcomes.forEach((outcome, outcomeIndex) => {
        const candidate = group[outcomeIndex]
        enrichedByMessageId.set(
          candidate.message_id,
          outcome.status === 'fulfilled'
            ? mergeOnDemandSignals(candidate, outcome.value)
            : candidate
        )
      })
    }

    const candidateGroups: Record<OpportunityCandidateGroup, OpportunityResearchCandidate[]> = {
      qualified_candidates: [],
      demoted: [],
      excluded: [],
      unknown: [],
    }

    for (const sourceCandidate of candidateList) {
      const candidate = enrichedByMessageId.get(sourceCandidate.message_id) ?? sourceCandidate
      const review = semanticReview.reviews.get(candidate.ref)
      if (!review) {
        candidateGroups.unknown.push(
          candidateFrom(candidate, ['exact_semantic_review_unavailable'], null)
        )
        continue
      }
      if (review.classification === 'automated_or_bulk') {
        candidateGroups.demoted.push(
          candidateFrom(candidate, ['semantic_review_classified_automated_or_bulk'], review)
        )
        continue
      }
      if (
        review.classification === 'seller_outreach' ||
        review.classification === 'non_project_message'
      ) {
        candidateGroups.excluded.push(
          candidateFrom(candidate, [`semantic_review_classified_${review.classification}`], review)
        )
        continue
      }
      if (review.classification === 'uncertain') {
        candidateGroups.unknown.push(
          candidateFrom(candidate, ['semantic_review_was_uncertain'], review)
        )
        continue
      }
      if (candidate.signals.reply_state.state === 'replied_after_confirmed') {
        candidateGroups.excluded.push(
          candidateFrom(candidate, ['confirmed_later_reply_detected'], review)
        )
        continue
      }
      if (
        candidate.signals.reply_state.state !== 'no_reply_detected_high_coverage' ||
        !candidate.signals.reply_state.negative_claim_allowed
      ) {
        candidateGroups.unknown.push(
          candidateFrom(
            candidate,
            [
              'semantic_review_found_a_possible_buyer_request',
              'reply_coverage_is_not_sufficient_for_a_missed_opportunity_conclusion',
            ],
            review
          )
        )
        continue
      }
      candidateGroups.qualified_candidates.push(
        candidateFrom(
          candidate,
          [
            'exact_semantic_review_found_a_possible_buyer_request',
            'no_later_reply_detected_with_high_owned_identity_coverage',
          ],
          review
        )
      )
    }

    const counts = {
      qualified_candidates: candidateGroups.qualified_candidates.length,
      demoted: candidateGroups.demoted.length,
      excluded: candidateGroups.excluded.length,
      unknown: candidateGroups.unknown.length,
    }
    for (const group of Object.keys(candidateGroups) as OpportunityCandidateGroup[]) {
      candidateGroups[group] = candidateGroups[group].slice(0, resultLimit)
    }
    const corpusCandidateCoverageComplete = nextCandidateOffset == null && !budgetExhausted
    const limitations = unique([
      ...lastRetrieval.limitations,
      ...semanticReview.limitations,
      ...(counts.qualified_candidates > 0
        ? [
            'Qualified results are model-assisted candidates with high reply coverage, not guaranteed commercial outcomes.',
          ]
        : []),
      ...(counts.unknown > 0
        ? [
            'One or more candidates lack exact semantic or reply coverage and remain unknown rather than being treated as missed opportunities.',
          ]
        : []),
      ...(!corpusCandidateCoverageComplete
        ? [
            'The indexed candidate corpus exceeded this run budget. Continue from the reported offset or use the deep/background budget before making a complete negative claim.',
          ]
        : []),
    ])

    const status =
      lastRetrieval.status === 'success' &&
      counts.unknown === 0 &&
      corpusCandidateCoverageComplete &&
      semanticReview.coverage.complete
        ? 'success'
        : 'partial'

    return {
      schema: OPPORTUNITY_RESEARCH_VERSION,
      status,
      capability: {
        id: 'opportunity.research',
        version: '1.0.0',
        profile,
      },
      source_policy: {
        raw_source_inspected: true,
        raw_bodies_included: false,
        raw_headers_included: false,
        file_bytes_accessed: false,
        prepared_signals_preferred: true,
        semantic_business_verdict_produced: true,
      },
      decision_boundary: {
        candidate_set_only: false,
        exact_source_semantic_review_completed: semanticReview.coverage.complete,
        missed_opportunity_claim_allowed: false,
        no_reply_claim_requires_high_coverage: true,
      },
      retrieval: {
        query_terms: lastRetrieval.retrieval.query_terms,
        preferred_mailbox_roles: preferredMailboxRoles,
        result_status: lastRetrieval.status,
        candidate_pool_has_more: !corpusCandidateCoverageComplete,
        pages_screened: pagesScreened,
        candidates_screened: candidateList.length,
        next_candidate_offset: nextCandidateOffset,
        budget_profile: budgetProfile,
        budget_exhausted: budgetExhausted,
      },
      candidate_groups: candidateGroups,
      counts,
      coverage: {
        ...lastRetrieval.coverage,
        candidate_pool_examined: candidateList.length,
        candidate_offset: startOffset,
        candidate_pool_limit: maximumCandidates,
        candidate_pool_has_more: !corpusCandidateCoverageComplete,
        next_candidate_offset: nextCandidateOffset,
        corpus_candidate_coverage_complete: corpusCandidateCoverageComplete,
        semantic_review_requested_count: semanticReview.coverage.requested_count,
        semantic_review_completed_count: semanticReview.coverage.reviewed_count,
        semantic_review_failed_batch_count: semanticReview.coverage.failed_batch_count,
        semantic_review_missing_source_count: semanticReview.coverage.missing_source_count,
        selected_candidate_semantic_review_required: false,
        unknown_candidate_count: counts.unknown,
      },
      limitations,
      recommended_next_actions: [
        {
          tool: 'email_message_lookup_one',
          when: 'Expand a qualified candidate when the user needs the complete original message or a reply draft.',
        },
        {
          tool: 'email_classification_read',
          when: 'Inspect a candidate when its reply, mailbox, or noise coverage needs explanation.',
        },
        {
          tool: 'evidence_research_start',
          when: 'Escalate qualified candidates into attachment or document proof only after the opportunity screen identifies a real investigation need.',
        },
      ],
    }
  }
}
