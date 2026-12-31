import { createHash } from 'node:crypto'

import type { MailboxOwnerScope } from '../services/MailIdentityService'
import { EVIDENCE_RESEARCH_RUN_LIMIT_MS } from '../services/evidence-research/RecallGovernor'
import type { EvidenceResearchChildBinding } from '../ai-employees/canonical/subprocess/contracts'
import {
  WORKPLANNER_PLAN_VERSION_V2,
  type WorkPlannerBudgetProfile,
  type WorkPlannerPlanV2,
} from './types'

export const EVIDENCE_RESEARCH_CAPABILITY_ID = 'workspace.evidence-research'
export const EVIDENCE_RESEARCH_CAPABILITY_VERSION = '2.0.0'
export const EVIDENCE_RESEARCH_PLAN_SCHEMA = 'sara.evidence-research.plan.v2'
export const EVIDENCE_RESEARCH_PLAN_VERSION = 'evidence-research-plan.v2'

export type EvidenceResearchCoverageGoal = 'targeted' | 'sufficient' | 'exhaustive'
export type EvidenceResearchCompatibilityMode = 'quick' | 'standard' | 'deep' | 'exhaustive'

export interface EvidenceResearchNormalizedRequest {
  question: string
  user_language?: string
  report_format?: 'chronological_activity'
  intent?:
    | 'evidence_dossier'
    | 'timeline'
    | 'first_contact'
    | 'relationship_history'
    | 'document_contract'
  order_by?: 'relevance' | 'newest_first' | 'oldest_first'
  entities?: Array<{
    kind: 'person' | 'company' | 'email' | 'account_email' | 'document' | 'order' | 'project'
    value: string
    role?: 'sender' | 'recipient' | 'participant' | 'document_subject' | 'unknown'
  }>
  source_account_ids?: string[]
  account_emails?: string[]
  must_all_terms?: string[]
  should_any_terms?: string[]
  exclude_terms?: string[]
  selected_candidate_refs?: string[]
  selected_message_ids?: string[]
  date_range?: { from?: string; to?: string }
  direction?: 'inbound' | 'outbound' | 'all'
  include_web?: boolean
  include_document_text?: boolean
  queue_extraction_if_missing?: boolean
}

/** A date filter must be resolved before fan-out; never pass Invalid Date to a reader. */
export class EvidenceResearchDateRangeError extends Error {
  readonly code = 'EVIDENCE_RESEARCH_DATE_RANGE_INVALID'

  constructor(readonly question?: string) {
    super('Evidence Research requires a valid, absolute date range or a date clarification.')
    this.name = 'EvidenceResearchDateRangeError'
  }
}

export function assertEvidenceResearchDateRange(
  range: unknown
): asserts range is EvidenceResearchNormalizedRequest['date_range'] {
  if (range === undefined) return
  if (!range || typeof range !== 'object' || Array.isArray(range) ||
      Object.keys(range).some(key => key !== 'from' && key !== 'to')) {
    throw new EvidenceResearchDateRangeError()
  }
  const bounds = range as Record<string, unknown>
  const instant = (value: unknown): number | undefined => {
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new EvidenceResearchDateRangeError()
    const parts = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/u.exec(value)
    if (!parts || Number(parts[1]) < 1) throw new EvidenceResearchDateRangeError()
    const day = `${parts[1]}-${parts[2]}-${parts[3]}`
    const calendar = new Date(`${day}T00:00:00Z`)
    const parsed = new Date(value)
    const timestamp = parsed.getTime()
    if (!Number.isFinite(timestamp) || !Number.isFinite(calendar.getTime()) ||
        parsed.getUTCFullYear() < 1 || parsed.getUTCFullYear() > 9999 ||
        calendar.toISOString().slice(0, 10) !== day ||
        (parts[4] !== undefined && (Number(parts[4]) > 23 || Number(parts[5]) > 59 || Number(parts[6]) > 59))) {
      throw new EvidenceResearchDateRangeError()
    }
    return timestamp
  }
  const from = instant(bounds.from)
  const to = instant(bounds.to)
  if (from !== undefined && to !== undefined && from > to) throw new EvidenceResearchDateRangeError()
}

export interface EvidenceResearchPlanInput {
  research_run_id: string
  request: EvidenceResearchNormalizedRequest
  coverage_goal: EvidenceResearchCoverageGoal
  mode?: EvidenceResearchCompatibilityMode
  operation_deadline_at?: string | null
  child_binding?: EvidenceResearchChildBinding
  now?: Date
}

function normalizedStrings(values: readonly string[] | undefined): string[] {
  return [
    ...new Set(
      (values ?? [])
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter(Boolean)
    ),
  ]
}

function cleanRetrievalTerm(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’()[\]{}.,:;!?]+|[\s"'“”‘’()[\]{}.,:;!?]+$/gu, '')
    .trim()
    .slice(0, 512)
}

export function evidenceResearchStrictTermAlternatives(term: string): string[] {
  const cleaned = cleanRetrievalTerm(term)
  if (!cleaned) return []
  return normalizedStrings([cleaned]).filter(
    (candidate) => candidate.replace(/[^\p{L}\p{N}]/gu, '').length >= 3
  )
}

/**
 * Returns only the semantic clues supplied by the LLM planning stage. This
 * function normalizes/deduplicates the contract; it never derives vocabulary
 * from the user's prose.
 */
export function evidenceResearchSearchTerms(
  request: Pick<
    EvidenceResearchNormalizedRequest,
    'question' | 'must_all_terms' | 'should_any_terms' | 'entities'
  >
): string[] {
  return normalizedStrings([
    ...(request.must_all_terms ?? []),
    ...(request.should_any_terms ?? []),
    ...(request.entities ?? []).map((entity) => entity.value),
  ])
    .map(cleanRetrievalTerm)
    .filter(Boolean)
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map(canonicalValue)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalValue(child)])
    )
  }
  return value
}

export function evidenceResearchRequestFingerprint(input: {
  request: EvidenceResearchNormalizedRequest
  mode: EvidenceResearchCompatibilityMode
  coverageGoal: EvidenceResearchCoverageGoal
  planVersion?: string
}): string {
  const normalized = normalizeEvidenceResearchPlanRequest(input.request)
  const canonical = canonicalValue({
    // Preserve existing non-web request identities across the additive source field.
    request: normalized.include_web ? normalized : Object.fromEntries(
      Object.entries(normalized).filter(([key]) => key !== 'include_web')),
    mode: input.mode,
    coverage_goal: input.coverageGoal,
    plan_version: input.planVersion ?? EVIDENCE_RESEARCH_PLAN_VERSION,
  })
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function evidenceResearchFallbackSearchTerms(question: string): string[] {
  void question
  return []
}

export function normalizeEvidenceResearchPlanRequest(
  request: EvidenceResearchNormalizedRequest
): EvidenceResearchNormalizedRequest {
  const question = request.question.replace(/\s+/g, ' ').trim().slice(0, 1_200)
  if (!question) throw new Error('Evidence Research requires a question.')
  const selectedMessageIds = normalizedStrings([
    ...(request.selected_message_ids ?? []),
    ...(request.selected_candidate_refs ?? []).flatMap((ref) =>
      ref.startsWith('email_message:') ? [ref.slice('email_message:'.length)] : []
    ),
  ])
  return {
    question,
    ...(request.report_format === 'chronological_activity'
      ? { report_format: request.report_format }
      : {}),
    ...(request.user_language ? { user_language: request.user_language.trim().slice(0, 64) } : {}),
    ...(request.intent ? { intent: request.intent } : {}),
    ...(request.order_by ? { order_by: request.order_by } : {}),
    entities: (request.entities ?? []).map((entity) => ({
      kind: entity.kind,
      value: entity.value.trim().slice(0, 512),
      role: entity.role ?? 'unknown',
    })),
    source_account_ids: normalizedStrings(request.source_account_ids),
    account_emails: normalizedStrings(request.account_emails).map((value) => value.toLowerCase()),
    must_all_terms: normalizedStrings(request.must_all_terms),
    should_any_terms: normalizedStrings(request.should_any_terms),
    exclude_terms: normalizedStrings(request.exclude_terms),
    selected_candidate_refs: selectedMessageIds.map((id) => `email_message:${id}`),
    selected_message_ids: selectedMessageIds,
    ...(request.date_range ? { date_range: request.date_range } : {}),
    direction: request.direction ?? 'all',
    include_web: request.include_web === true,
    include_document_text: request.include_document_text !== false,
    queue_extraction_if_missing: request.queue_extraction_if_missing !== false,
  }
}

export function resolveEvidenceResearchCoverageGoal(input: {
  requested?: EvidenceResearchCoverageGoal | null
  mode?: EvidenceResearchCompatibilityMode | null
  selectedCandidateRefs?: readonly string[]
  selectedMessageIds?: readonly string[]
}): EvidenceResearchCoverageGoal {
  if (input.requested) return input.requested
  if (
    (input.selectedCandidateRefs?.length ?? 0) > 0 ||
    (input.selectedMessageIds?.length ?? 0) > 0
  ) {
    return 'targeted'
  }
  // Only explicit exhaustive intent widens the durable research coverage.
  return input.mode === 'exhaustive' ? 'exhaustive' : 'sufficient'
}

function budgetProfile(goal: EvidenceResearchCoverageGoal): WorkPlannerBudgetProfile {
  if (goal === 'exhaustive') return 'background_exhaustive'
  if (goal === 'sufficient') return 'balanced'
  return 'deep'
}

function operationDeadline(input: EvidenceResearchPlanInput): string | null {
  // Evidence completeness is not a wall-clock property. Database/model calls,
  // leases, and dispatch batches remain bounded execution slices, while the
  // durable operation stays resumable until its coverage goal, cancellation,
  // or an explicitly supplied administrative deadline.
  if (input.child_binding) {
    const dispatchDeadline = Date.parse(input.child_binding.deadline_at)
    const requestedDeadline = input.operation_deadline_at
      ? Date.parse(input.operation_deadline_at)
      : Number.POSITIVE_INFINITY
    if (
      !Number.isFinite(dispatchDeadline) ||
      (!Number.isFinite(requestedDeadline) && requestedDeadline !== Number.POSITIVE_INFINITY)
    ) {
      throw new Error('EVIDENCE_RESEARCH_CHILD_DEADLINE_INVALID')
    }
  }
  // The immutable child deadline records admission expiry, not an operation wall.
  return input.operation_deadline_at ?? null
}

export function buildEvidenceResearchChatDeliveryFence(
  researchRunId: string,
  childBinding?: EvidenceResearchChildBinding
) {
  return {
    status: 'completed' as const,
    output: {
      schema: 'sara.evidence-research.chat-delivery-fence.v1',
      status: 'ready',
      research_run_ref: `evidence_research_run:${researchRunId}`,
      delivery_owner: childBinding ? 'subprocess_result_owner_inbox' : 'workplanner_chat_handoff',
      final_message_fence: childBinding ? 'subprocess_result' : 'chat_turn',
    },
    safe_detail: {
      delivery_owner: childBinding ? 'subprocess_result_owner_inbox' : 'workplanner_chat_handoff',
      direct_legacy_message_inserted: false,
    },
  }
}

/**
 * The partition step of a run whose requesting user has no readable mailbox: none active, or none
 * of the requested ones is theirs. Nothing is expanded and no mail is read, and the run says so,
 * so its answer can never read as "no such mail exists".
 */
export function buildEvidenceResearchMailboxInsufficientPartition(
  coverageGoal: EvidenceResearchCoverageGoal,
  scoped: { mailboxScope: MailboxOwnerScope; limitation: string }
) {
  const { mailboxScope, limitation } = scoped
  return {
    status: 'completed' as const,
    output: {
      schema: 'sara.evidence-research.partitions.v2',
      partition_count: 0,
      partition_refs: [],
      stop_reason: 'mailbox_scope_insufficient',
      mailbox_scope: {
        kind: 'owner',
        outcome: mailboxScope.outcome,
        active_mailbox_count: mailboxScope.ownedSourceAccountIds.length,
        effective_source_account_count: 0,
        dropped_source_account_ids: mailboxScope.droppedSourceAccountIds,
      },
    },
    coverage: {
      requested_goal: coverageGoal,
      partitions_total: 0,
      status: 'insufficient',
      insufficient_reason: mailboxScope.outcome,
      limitation,
    },
    safe_detail: { partition_count: 0, mailbox_scope_outcome: mailboxScope.outcome },
  }
}

export function buildEvidenceResearchPlan(input: EvidenceResearchPlanInput): WorkPlannerPlanV2 {
  const request = normalizeEvidenceResearchPlanRequest(input.request)
  const shared = {
    schema: EVIDENCE_RESEARCH_PLAN_SCHEMA,
    research_run_id: input.research_run_id,
    coverage_goal: input.coverage_goal,
    request,
    ...(input.child_binding ? { child_binding: input.child_binding } : {}),
  }
  return {
    version: WORKPLANNER_PLAN_VERSION_V2,
    capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID,
    capability_version: EVIDENCE_RESEARCH_CAPABILITY_VERSION,
    budget_profile: budgetProfile(input.coverage_goal),
    operation_deadline_at: operationDeadline(input),
    nodes: [
      {
        node_key: 'request_normalization',
        node_type: 'request_normalization',
        execution_pool: 'model',
        input: { ...shared, operation: 'evidence_research.request_normalization' },
        required: true,
        priority: 1_000,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: false,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 1,
      },
      {
        node_key: 'source_partition',
        node_type: 'source_partition',
        execution_pool: 'coordinator',
        depends_on: ['request_normalization'],
        input: { ...shared, operation: 'evidence_research.source_partition' },
        required: true,
        priority: 900,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: false,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 3,
      },
      {
        node_key: 'dossier_reduction',
        node_type: 'dossier_reduction',
        execution_pool: 'coordinator',
        depends_on: ['source_partition'],
        input: { ...shared, operation: 'evidence_research.dossier_reduction' },
        required: true,
        priority: 300,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: false,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 3,
      },
      {
        node_key: 'answer_synthesis',
        node_type: 'answer_synthesis',
        execution_pool: 'model',
        depends_on: ['dossier_reduction'],
        input: { ...shared, operation: 'evidence_research.answer_synthesis' },
        required: true,
        priority: 200,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: false,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 1,
      },
      {
        node_key: 'final_pack',
        node_type: 'final_pack',
        execution_pool: 'coordinator',
        depends_on: ['answer_synthesis'],
        input: { ...shared, operation: 'evidence_research.final_pack' },
        required: true,
        priority: 100,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: false,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 2,
      },
      {
        node_key: 'chat_delivery',
        node_type: 'chat_delivery',
        execution_pool: 'coordinator',
        depends_on: ['final_pack'],
        input: { ...shared, operation: 'evidence_research.chat_delivery_fence' },
        required: true,
        priority: 50,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: false,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 2,
      },
    ],
    metadata: {
      evidence_research_plan_schema: EVIDENCE_RESEARCH_PLAN_SCHEMA,
      research_run_id: input.research_run_id,
      coverage_goal: input.coverage_goal,
      candidate_first: true,
      dynamic_partition_expansion: true,
      dynamic_dependency_barrier_node_key: 'dossier_reduction',
      workplanner_is_sole_scheduler: true,
      raw_bodies_included: false,
      file_bytes_accessed: false,
      semantic_completeness_not_limited_by_projection: true,
    },
  }
}
