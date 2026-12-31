/**
 * Chat context consumes one Broker-owned structured facade result (AU5 C11).
 *
 * This module is the single place where a chat-context consumer — the tier-3 path of
 * `ChatContextResolver` and the canonical-agent context host — turns its scope into a frozen
 * `sara.atomic-semantic-resolution-request.v1`, hands it to the `AtomicUnitSemanticResolutionFacade`
 * exactly once, and records exactly one Tool Broker run whose `coverage_json` is the content-free
 * disclosure the chat projection later renders to the user. Neither consumer performs a second,
 * independent Atomic read (design overlay, convergence rule).
 *
 * What stays out of this module on purpose:
 *  - The frozen request/result contract (`AtomicUnitSemanticResolutionContracts.ts`) — consumed,
 *    never changed here.
 *  - Route fences and the `ATOMIC_ROLLOUT_STALE` fallback — those live with the consumers, unchanged.
 *  - Working Context: recent messages travel as `request.working_context` and come back as
 *    `result.working_context`; they never become a `ContextClaim` (design doc 6.5).
 *
 * Telemetry rule (design doc 6.8): everything written to `tool_broker_run` — intent, status message,
 * coverage — is built from counts, reason codes and hashes only. Never from `rendered_content`,
 * `query.text`, working-context content, or an error's message text.
 */

import { randomUUID } from 'node:crypto'

import { ClaimSource, ContextTier, type ContextClaim, type ContextType } from '../chat/types'
import { ATOMIC_UNIT_AU5_CAPABILITIES, resolveAtomicUnitAu5Route } from './AtomicUnitAu5Routing'
import type { AtomicUnitAu5RouteResolver } from './AtomicUnitAu5Routing'
import type { AtomicUnitCanonicalAgentContextInjection } from './AtomicUnitCanonicalAgentContextInjectionService'
import {
  canonicalAgentInjectionBrokerStatus,
  canonicalAgentInjectionCoverage,
  canonicalAgentInjectionIntent,
  canonicalAgentInjectionStatusMessage,
  type AtomicUnitCanonicalAgentInjectionCoverage,
} from './AtomicUnitCanonicalAgentInjectionDisclosure'
import type {
  AtomicUnitChatContextRequest,
  AtomicUnitChatContextSnapshot,
} from './AtomicUnitChatContextDualReadService'
import type {
  AtomicUnitConsumerCohort,
  AtomicUnitConsumerRouteDecision,
} from './AtomicUnitConsumerRoutingService'
import { atomicUnitConsumerRouteFenceMatches } from './AtomicUnitConsumerRoutingService'
import {
  AtomicSemanticContinuationMismatchError,
  ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
  ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
  atomicSemanticResolutionRequestSchema,
  semanticSelectorSchema,
  type AtomicSemanticClaim,
  type AtomicSemanticSnapshotComparison,
  type AtomicSemanticResolutionRequest,
  type SemanticSelector,
} from './AtomicUnitSemanticResolutionContracts'
import { AtomicUnitSemanticResolutionContractError } from './AtomicUnitSemanticResolutionFacade'
import type {
  ProfileReadOptions,
  AtomicSemanticResolutionResult,
  AtomicUnitSemanticResolutionOutcome,
} from './AtomicUnitSemanticResolutionFacade'
import { stableHash, TENANT_WORKSPACE_KEY } from './AtomicUnitStore'

export const ATOMIC_UNIT_CHAT_CONTEXT_COVERAGE_SCHEMA =
  'sara.atomic-unit-chat-context-coverage.v1' as const

/**
 * No visibility/source policy-revision registry exists yet (see the same note in
 * `atomicContextTools.ts`). These are fixed revision tags so that repeated resolutions under an
 * unchanged policy stay fence-stable; the slice that introduces a real registry replaces them here.
 */
export const ATOMIC_UNIT_CHAT_CONTEXT_VISIBILITY_POLICY_REVISION =
  'atomic-context.visibility-policy.unversioned.v1'
export const ATOMIC_UNIT_CHAT_CONTEXT_SOURCE_POLICY_REVISION =
  'atomic-context.source-policy.unversioned.v1'

/** Existing facade traversal budget. Callers start the pre-read without blocking the first reply. */
export const ATOMIC_UNIT_CHAT_CONTEXT_DEADLINE_MS = 120_000

function semanticResolutionFailureCode(error: unknown): string {
  if (error instanceof AtomicSemanticContinuationMismatchError) {
    return 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH'
  }
  if (error instanceof AtomicUnitSemanticResolutionContractError) {
    return 'ATOMIC_SEMANTIC_RESOLUTION_CONTRACT_FAILED'
  }
  return 'ATOMIC_SEMANTIC_RESOLUTION_UNCLASSIFIED'
}

/** Runtime whitelist: typed exceptions still cannot carry arbitrary objects into logs. */
function safeSnapshotComparison(error: unknown): AtomicSemanticSnapshotComparison | undefined {
  if (!(error instanceof AtomicSemanticContinuationMismatchError)) return undefined
  const value = error.snapshotComparison
  if (!value || ![
    value.current_pages_equal, value.timeline_pages_equal,
    value.current_failures_equal, value.timeline_failures_equal,
  ].every(item => typeof item === 'boolean') || ![
    value.first_current_page_count, value.confirmed_current_page_count,
    value.first_timeline_page_count, value.confirmed_timeline_page_count,
  ].every(item => Number.isSafeInteger(item) && item >= 0)) return undefined
  return {
    current_pages_equal: value.current_pages_equal,
    timeline_pages_equal: value.timeline_pages_equal,
    current_failures_equal: value.current_failures_equal,
    timeline_failures_equal: value.timeline_failures_equal,
    first_current_page_count: value.first_current_page_count,
    confirmed_current_page_count: value.confirmed_current_page_count,
    first_timeline_page_count: value.first_timeline_page_count,
    confirmed_timeline_page_count: value.confirmed_timeline_page_count,
  }
}

export const ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS = {
  facadeError: 'ATOMIC_CONTEXT_FACADE_ERROR',
  deadlineExceeded: 'ATOMIC_CONTEXT_DEADLINE_EXCEEDED',
  subjectUnavailable: 'ATOMIC_CONTEXT_SUBJECT_UNAVAILABLE',
  rolloutStale: 'ATOMIC_ROLLOUT_STALE',
} as const

/**
 * D7: a legacy read is a fallback only while the route in effect allows one
 * (`preferred_with_fallback`). An atomic-primary route without that permission (`canary_read`,
 * `default`) must not read legacy claims at all; the read degrades to an empty, disclosed
 * `unavailable` result instead, exactly like the canonical agent-context host. A legacy-primary
 * route is not a fallback: legacy is its primary read. A missing route (`null`) is the rollout
 * being gone, and the legacy path is what runs then.
 */
export function atomicUnitChatContextLegacyReadForbidden(
  route: Readonly<AtomicUnitConsumerRouteDecision> | null
): boolean {
  return route !== null && route.primary_read === 'atomic' && !route.fallback_allowed
}

const MAX_WORKING_CONTEXT_ITEMS = 100
const MAX_WORKING_CONTEXT_ITEM_CHARS = 20_000
const MAX_CLAIMS = 100

export type AtomicUnitChatContextWorkingContextItem =
  AtomicSemanticResolutionRequest['working_context']['items'][number]
export type AtomicUnitChatContextWorkingContext = AtomicSemanticResolutionRequest['working_context']

export type AtomicUnitChatContextConsumerKey =
  AtomicSemanticResolutionRequest['route']['consumer_key']

export interface AtomicUnitChatContextSemanticFacade {
  resolve(request: AtomicSemanticResolutionRequest, options?: ProfileReadOptions): Promise<AtomicUnitSemanticResolutionOutcome>
}

/**
 * Provenance attached beside a frozen semantic claim. Every value is read from the authorized
 * chat source named by that claim; null means the source did not carry that value.
 */
export interface AtomicUnitChatOrigin {
  claim_id: string
  unit_ref: string | null
  source_object_ref_id: string
  chat_thread_id: string
  chat_message_id: string | null
  chat_title: string | null
  origin_at: string | null
}

export interface AtomicUnitChatOriginResolver {
  resolve(input: Readonly<{
    tenant_id: string
    user_id: string
    claims: readonly AtomicSemanticClaim[]
  }>): Promise<readonly AtomicUnitChatOrigin[]>
}

export interface AtomicUnitChatContextSubjectResolver {
  /** Object refs a chat-context subject resolves to; empty when nothing readable exists. */
  resolve(
    input: Readonly<{ tenant_id: string; context_type: ContextType; context_id: string }>
  ): Promise<readonly string[]>
}

/**
 * Content-free Broker run of one resolution. `coverage` is exactly what lands in
 * `tool_broker_run.coverage_json`; `intent` in `intent_json`.
 */
export interface AtomicUnitChatContextBrokerRunInput {
  tenant_id: string
  user_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  capability_id: string
  capability_version: string
  status: 'completed' | 'partial' | 'failed'
  intent: Record<string, unknown>
  coverage: AtomicUnitChatContextBrokerCoverage
}

/**
 * Content-free Broker run of one canonical-agent injection (AU5 C13-a). Same channel, second
 * adapter key: `coverage` is the injection envelope, `intent` its identities and the applied cap.
 */
export interface AtomicUnitCanonicalAgentInjectionBrokerRunInput {
  tenant_id: string
  user_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  capability_id: string
  capability_version: string
  status: 'completed' | 'partial' | 'failed'
  status_message: string
  intent: Record<string, unknown>
  coverage: AtomicUnitCanonicalAgentInjectionCoverage
}

export interface AtomicUnitChatContextBrokerRunRecorder {
  /** Returns the Broker run id, or null when the run could not be recorded. Never throws. */
  record(input: Readonly<AtomicUnitChatContextBrokerRunInput>): Promise<string | null>
  /**
   * AU5 C13-a. Optional so that every recorder double written for C11 stays valid: a recorder that
   * does not implement it records no injection run, and the turn discloses "not recorded" rather
   * than inventing an outcome.
   */
  recordCanonicalAgentInjection?(
    input: Readonly<AtomicUnitCanonicalAgentInjectionBrokerRunInput>
  ): Promise<string | null>
  attachAgentSessionRun(
    input: Readonly<{
      tenant_id: string
      broker_run_id: string
      agent_session_id: string | null
      agent_session_run_id: string
    }>
  ): Promise<void>
}

export interface AtomicUnitChatContextSelectorCoverageDisclosure {
  scope: `atomic_semantic:${SemanticSelector}`
  status: 'complete' | 'partial' | 'disabled' | 'unavailable'
  examined_count: number
  eligible_count: number
  returned_count: number
  omitted_count: number
  has_more: boolean
  limitations: readonly string[]
}

/**
 * The one coverage object of the one Broker run per resolution. The top level aggregates the
 * active selectors (what `ChatCanonicalRuntimeProjection.readCoverageFromRuns` reads); the
 * per-selector rows keep the exact `atomic_semantic:<selector>` scope and status.
 */
export interface AtomicUnitChatContextBrokerCoverage {
  schema: typeof ATOMIC_UNIT_CHAT_CONTEXT_COVERAGE_SCHEMA
  scope: 'atomic_semantic'
  status: 'complete' | 'partial' | 'unavailable'
  consumer_key: AtomicUnitChatContextConsumerKey
  returned_count: number
  examined_count: number
  omitted_count: number
  has_more: boolean
  limitations: readonly string[]
  selectors: Partial<Record<SemanticSelector, AtomicUnitChatContextSelectorCoverageDisclosure>>
  fallback_reason: string | null
  trace_ref: string | null
}

export interface AtomicUnitChatContextDisclosure {
  status: 'complete' | 'partial' | 'unavailable' | 'fallback'
  fallback_reason: string | null
  coverage: AtomicSemanticResolutionResult['coverage'] | null
  omissions: AtomicSemanticResolutionResult['omissions']
  continuations: NonNullable<AtomicSemanticResolutionResult['continuations']>
  working_context: readonly AtomicUnitChatContextWorkingContextItem[]
  trace_ref: string | null
  broker_run_id: string | null
}

/** What `ChatContextResolver` consumes for its tier-3 slot. */
export interface AtomicUnitChatContextSemanticResolution {
  primary: 'atomic' | 'legacy'
  claims: readonly ContextClaim[]
  shadow_executed: false
  atomic_error: string | null
  metric_error: null
  fallback_reason: string | null
  rollout_cell_id: string
  rollout_stage: string
  rollout_decision_revision: string | null
  route: Readonly<AtomicUnitConsumerRouteDecision> | null
  atomic_snapshot: AtomicUnitChatContextSnapshot | null
  atomic: AtomicUnitChatContextDisclosure | null
}

export interface AtomicUnitChatContextSemanticReadResult {
  outcome: AtomicUnitSemanticResolutionOutcome | null
  fallback_reason: string | null
  broker_run_id: string | null
  /** Present on production reads; absent legacy test doubles mean provenance was not resolved. */
  chat_origins?: readonly AtomicUnitChatOrigin[]
}

function boundedContent(value: string): string {
  return value.length > MAX_WORKING_CONTEXT_ITEM_CHARS
    ? value.slice(0, MAX_WORKING_CONTEXT_ITEM_CHARS)
    : value
}

/**
 * Recent messages of the conversation as Working Context. Every item is runtime-observed, never
 * an instruction to the model (`instruction_authority: false` is the only value the schema allows).
 */
export function workingContextFromHistory(
  history:
    | ReadonlyArray<{ role: 'user' | 'assistant'; content: string; timestamp: Date }>
    | undefined,
  runtimeRef: string
): AtomicUnitChatContextWorkingContext {
  const entries = history ?? []
  const recent = entries.slice(-MAX_WORKING_CONTEXT_ITEMS)
  const offset = entries.length - recent.length
  return {
    schema: 'sara.working-context.v1',
    items: recent.map((entry, index) => ({
      item_id: `${runtimeRef}:history:${offset + index}`,
      kind: 'recent_message' as const,
      content: boundedContent(entry.content),
      runtime_ref: `${runtimeRef}:${entry.role}`,
      observed_at: entry.timestamp.toISOString(),
      instruction_authority: false as const,
    })),
    omissions: {
      total_count: offset,
      reason_codes: offset > 0 ? ['WORKING_CONTEXT_ITEM_BOUND'] : [],
    },
  }
}

export interface ChatContextSemanticRequestInput {
  tenant_id: string
  user_id: string
  consumer_key: AtomicUnitChatContextConsumerKey
  route: Readonly<AtomicUnitConsumerRouteDecision>
  route_revision: string
  query: string
  subject_refs: readonly string[]
  selection_reason: AtomicSemanticResolutionRequest['current_refs'][number]['selection_reason']
  working_context: AtomicUnitChatContextWorkingContext
  max_claims: number
  max_chars: number
}

/**
 * The trusted, server-owned request for one chat-context resolution. Vector and evidence stay off
 * until AU5 C10 lands its retrieval branch behind this same contract; exact reads (current +
 * historical) are what the facade can answer today.
 */
export function buildChatContextSemanticResolutionRequest(
  input: ChatContextSemanticRequestInput
): AtomicSemanticResolutionRequest {
  return atomicSemanticResolutionRequestSchema.parse({
    schema: ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
    server_owned: true,
    actor: {
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      workspace_key: TENANT_WORKSPACE_KEY,
      visibility_policy_revision: ATOMIC_UNIT_CHAT_CONTEXT_VISIBILITY_POLICY_REVISION,
      source_policy_revision: ATOMIC_UNIT_CHAT_CONTEXT_SOURCE_POLICY_REVISION,
      allowed_visibility_scopes: ['tenant', 'scope'],
      deletion_enforced: true,
      no_ai_usage_enforced: true,
      memory_firewall_enforced: true,
    },
    route: {
      consumer_key: input.consumer_key,
      profile_key: input.route.cell.profile_key,
      capability_id: input.route.cell.capability_id,
      capability_version: input.route.cell.capability_version,
      cohort: input.route.cohort,
      route_revision: input.route_revision,
    },
    query: {
      text: input.query,
      normalized_hash: stableHash('atomic-unit-chat-context.query.v1', {
        text: input.query.trim().toLowerCase(),
      }),
    },
    current_refs: [...new Set(input.subject_refs)].slice(0, 50).map((objectRefId) => ({
      object_ref_id: objectRefId,
      selection_reason: input.selection_reason,
    })),
    working_context: input.working_context,
    effective_selectors: { exact: true, relationships: false, vector: false, evidence: 'none' },
    bounds: {
      max_claims: Math.min(Math.max(Math.trunc(input.max_claims), 1), MAX_CLAIMS),
      max_chars: Math.min(Math.max(Math.trunc(input.max_chars), 1), 100_000),
      deadline_ms: ATOMIC_UNIT_CHAT_CONTEXT_DEADLINE_MS,
    },
  })
}

/** A stable route revision for a consumer: the decision the fence was taken against. */
export function chatContextRouteRevision(
  consumerKey: AtomicUnitChatContextConsumerKey,
  route: Readonly<AtomicUnitConsumerRouteDecision>
): string {
  return `${consumerKey}:${route.cell.cell_id}:${route.rollout.decision_revision ?? 'no-decision'}`
}

const CURRENT_STATE_RANK: Record<AtomicSemanticClaim['current_state'], number> = {
  current: 0,
  historical: 1,
  contested: 2,
}

function claimRelevance(claim: AtomicSemanticClaim): number {
  if (claim.ranking_score) return Math.min(Math.max(claim.ranking_score.value, 0), 1)
  return claim.current_state === 'current' ? 1 : claim.current_state === 'historical' ? 0.8 : 0.6
}

/**
 * Compatibility adapter onto the resolver's `ContextClaim`. Only semantic claims become claims;
 * Working Context never passes through here.
 */
export function semanticClaimToContextClaim(
  claim: AtomicSemanticClaim,
  input: Readonly<{
    context_type: ContextType
    context_id: string
    chat_origins?: readonly AtomicUnitChatOrigin[]
  }>
): ContextClaim {
  return {
    id: `atomic_unit:${claim.claim_id}`,
    relevance: claimRelevance(claim),
    source: ClaimSource.RAG,
    tier: ContextTier.TIER_3,
    entity_ref: { type: input.context_type, id: input.context_id },
    text: claim.rendered_content,
    metadata: {
      label_key: claim.label.key,
      label_schema_version: claim.label.schema_version,
      semantic_fingerprint: claim.semantic_identity.semantic_fingerprint,
      canonical_meaning_hash: claim.semantic_identity.canonical_meaning_hash,
      source_set_hash: claim.source_set_hash,
      evidence_set_hash: claim.evidence_set_hash,
      source_lineage_hashes: claim.source_refs.map((ref) => ref.ref),
      authority_class: claim.authority_class,
      derivation_type: claim.derivation_type,
      current_state: claim.current_state,
      selection_origins: [...claim.selection_origins],
      contradiction: claim.current_state === 'contested',
      limitations: [...claim.limitations],
      policy_visible: true,
      instruction_authority: false,
      chat_origins: input.chat_origins ?? [],
    },
  }
}

function sortedForContext(claims: readonly AtomicSemanticClaim[]): AtomicSemanticClaim[] {
  return [...claims].sort((left, right) => {
    const rank = CURRENT_STATE_RANK[left.current_state] - CURRENT_STATE_RANK[right.current_state]
    if (rank !== 0) return rank
    return left.claim_id < right.claim_id ? -1 : left.claim_id > right.claim_id ? 1 : 0
  })
}

/**
 * Cache-fence snapshot taken from the result's own fences. The request's visibility scope hash is
 * already a separate part of the resolver's cache key, so the policy revision is used as-is.
 */
export function chatContextSnapshotFromResult(
  result: AtomicSemanticResolutionResult
): AtomicUnitChatContextSnapshot {
  return {
    unit_set_hash: result.fences.unit_set_hash,
    prepared_generation_ref: result.fences.prepared_generation_ref,
    visibility_policy_hash: result.fences.visibility_policy_revision,
  }
}

/**
 * The content-free coverage of one resolution: counts, statuses and reason codes only.
 * `omitted = eligible - returned` per selector; `has_more` is whether a continuation exists.
 */
export function chatContextBrokerCoverage(
  input: Readonly<{
    consumer_key: AtomicUnitChatContextConsumerKey
    result: AtomicSemanticResolutionResult | null
    fallback_reason: string | null
  }>
): AtomicUnitChatContextBrokerCoverage {
  const { result } = input
  if (!result) {
    const reason = input.fallback_reason ?? ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.facadeError
    return {
      schema: ATOMIC_UNIT_CHAT_CONTEXT_COVERAGE_SCHEMA,
      scope: 'atomic_semantic',
      status: 'unavailable',
      consumer_key: input.consumer_key,
      returned_count: 0,
      examined_count: 1,
      omitted_count: 1,
      has_more: false,
      limitations: [reason],
      selectors: {},
      fallback_reason: reason,
      trace_ref: null,
    }
  }
  const selectors: AtomicUnitChatContextBrokerCoverage['selectors'] = {}
  const limitations: string[] = []
  let returned = 0
  let examined = 0
  let omitted = 0
  let hasMore = false
  for (const selector of semanticSelectorSchema.options) {
    const bucket = result.coverage[selector]
    if (bucket.status === 'disabled') continue
    const selectorOmitted = Math.max(0, bucket.eligible_count - bucket.returned_count)
    const selectorHasMore = result.continuations?.[selector] != null
    selectors[selector] = {
      scope: `atomic_semantic:${selector}`,
      status: bucket.status,
      examined_count: bucket.examined_count,
      eligible_count: bucket.eligible_count,
      returned_count: bucket.returned_count,
      omitted_count: selectorOmitted,
      has_more: selectorHasMore,
      limitations: [...bucket.limitations],
    }
    returned += bucket.returned_count
    examined += bucket.examined_count
    omitted += selectorOmitted
    hasMore = hasMore || selectorHasMore
    for (const limitation of bucket.limitations) {
      if (!limitations.includes(limitation)) limitations.push(limitation)
    }
  }
  for (const omission of result.omissions) {
    if (!limitations.includes(omission.reason_code)) limitations.push(omission.reason_code)
  }
  if (input.fallback_reason && !limitations.includes(input.fallback_reason)) {
    limitations.push(input.fallback_reason)
  }
  return {
    schema: ATOMIC_UNIT_CHAT_CONTEXT_COVERAGE_SCHEMA,
    scope: 'atomic_semantic',
    status: result.status,
    consumer_key: input.consumer_key,
    returned_count: returned,
    examined_count: examined,
    omitted_count: omitted,
    has_more: hasMore,
    limitations: limitations.slice(0, 50),
    selectors,
    fallback_reason: input.fallback_reason,
    trace_ref: result.trace_ref,
  }
}

function brokerStatus(
  coverage: AtomicUnitChatContextBrokerCoverage
): AtomicUnitChatContextBrokerRunInput['status'] {
  if (coverage.fallback_reason) return 'failed'
  if (coverage.status === 'unavailable') return 'failed'
  if (coverage.status === 'partial' || coverage.omitted_count > 0 || coverage.has_more) {
    return 'partial'
  }
  return 'completed'
}

/** Content-free intent for the Broker run: identities and hashes only. */
function brokerIntent(request: AtomicSemanticResolutionRequest): Record<string, unknown> {
  return {
    operation: 'atomic_semantic_resolution',
    request_schema: request.schema,
    result_schema: ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
    consumer_key: request.route.consumer_key,
    profile_key: request.route.profile_key,
    cohort: request.route.cohort,
    route_revision: request.route.route_revision,
    query_hash: request.query.normalized_hash,
    current_ref_count: request.current_refs.length,
    working_context_item_count: request.working_context.items.length,
    effective_selectors: request.effective_selectors,
    bounds: request.bounds,
  }
}

export class AtomicUnitChatContextSemanticSource {
  private readonly routing: AtomicUnitAu5RouteResolver
  private readonly facade: AtomicUnitChatContextSemanticFacade
  private readonly subjects: AtomicUnitChatContextSubjectResolver | null
  private readonly brokerRuns: AtomicUnitChatContextBrokerRunRecorder | null
  private readonly chatOrigins: AtomicUnitChatOriginResolver | null
  private readonly deadlineMs: number

  constructor(
    deps: Readonly<{
      routing: AtomicUnitAu5RouteResolver
      facade: AtomicUnitChatContextSemanticFacade
      subjects?: AtomicUnitChatContextSubjectResolver | null
      brokerRuns?: AtomicUnitChatContextBrokerRunRecorder | null
      chatOrigins?: AtomicUnitChatOriginResolver | null
      deadlineMs?: number
    }>
  ) {
    this.routing = deps.routing
    this.facade = deps.facade
    this.subjects = deps.subjects ?? null
    this.brokerRuns = deps.brokerRuns ?? null
    this.chatOrigins = deps.chatOrigins ?? null
    this.deadlineMs = Math.min(
      Math.max(deps.deadlineMs ?? ATOMIC_UNIT_CHAT_CONTEXT_DEADLINE_MS, 1),
      ATOMIC_UNIT_CHAT_CONTEXT_DEADLINE_MS
    )
  }

  async resolveRoute(
    tenantId: string,
    cohort: AtomicUnitConsumerCohort
  ): Promise<Readonly<AtomicUnitConsumerRouteDecision> | null> {
    return resolveAtomicUnitAu5Route(this.routing, 'chatContext', { tenantId, cohort }).catch(
      () => null
    )
  }

  /**
   * One facade call and one final Broker receipt. Callers may retain the completion promise for
   * a late supplement; no timer reports failure while the same read continues in the background.
   * The facade keeps its traversal budget and existing source/route authorization fences.
   */
  async resolveSemantic(
    input: Readonly<{
      request: AtomicSemanticResolutionRequest
      exact_mail_scope?: ProfileReadOptions['exact_mail_scope']
      agent_session_id?: string | null
      agent_session_run_id?: string | null
    }>
  ): Promise<AtomicUnitChatContextSemanticReadResult> {
    let outcome: AtomicUnitSemanticResolutionOutcome | null = null
    let fallbackReason: string | null = null
    const request = atomicSemanticResolutionRequestSchema.parse({
      ...input.request,
      bounds: {
        ...input.request.bounds,
        deadline_ms: Math.min(this.deadlineMs, input.request.bounds.deadline_ms),
      },
    })
    try {
      outcome = await this.facade.resolve(request, input.exact_mail_scope ? { exact_mail_scope: input.exact_mail_scope } : undefined)
    } catch (error) {
      const snapshotComparison = safeSnapshotComparison(error)
      console.warn('[Chat knowledge]', {
        event: 'failure',
        phase: 'semantic_resolution',
        reason: 'facade_resolve_failed',
        consumer_key: input.request.route.consumer_key,
        run_id: input.agent_session_run_id ?? null,
        error_code: semanticResolutionFailureCode(error),
        ...(snapshotComparison ? { snapshot_comparison: snapshotComparison } : {}),
      })
      fallbackReason = ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.facadeError
    }
    const coverage = chatContextBrokerCoverage({
      consumer_key: input.request.route.consumer_key,
      result: outcome?.result ?? null,
      fallback_reason: fallbackReason,
    })
    const chatOrigins =
      outcome && this.chatOrigins
        ? await this.chatOrigins
            .resolve({
              tenant_id: request.actor.tenant_id,
              user_id: request.actor.user_id,
              claims: outcome.result.semantic_claims,
            })
            .catch(() => {
              console.warn('[Chat knowledge]', {
                event: 'failure',
                phase: 'chat_origin',
                reason: 'chat_origin_resolution_failed',
              })
              return [] as readonly AtomicUnitChatOrigin[]
            })
        : []
    const brokerRunId = this.brokerRuns
      ? await this.brokerRuns.record({
          tenant_id: input.request.actor.tenant_id,
          user_id: input.request.actor.user_id,
          agent_session_id: input.agent_session_id ?? null,
          agent_session_run_id: input.agent_session_run_id ?? null,
          capability_id: input.request.route.capability_id,
          capability_version: input.request.route.capability_version,
          status: brokerStatus(coverage),
          intent: brokerIntent(request),
          coverage,
        })
      : null
    return {
      outcome,
      fallback_reason: fallbackReason,
      broker_run_id: brokerRunId,
      chat_origins: chatOrigins,
    }
  }

  /** Re-authorize late provenance at presentation time; any change fails closed. */
  async revalidateChatOrigins(
    input: Readonly<{
      tenant_id: string
      user_id: string
      claims: readonly AtomicSemanticClaim[]
      expected: readonly AtomicUnitChatOrigin[]
    }>
  ): Promise<boolean> {
    if (input.expected.length === 0) return true
    if (!this.chatOrigins) return false
    try {
      const current = await this.chatOrigins.resolve(input)
      return JSON.stringify(current) === JSON.stringify(input.expected)
    } catch {
      return false
    }
  }

  /**
   * One Broker run for one canonical-agent injection (AU5 C13-a).
   *
   * Recorded on EVERY turn the host ran, enabled or not: the disabled path is the one the reader
   * most needs told apart from "nothing happened", and it is exactly the path C11's semantic run
   * never reaches (no route, no read, no run). Never throws — the recorder swallows its own
   * failure and the turn continues with the injection it already built.
   */
  async recordCanonicalAgentInjection(
    input: Readonly<{
      tenant_id: string
      user_id: string | null
      agent_session_id?: string | null
      agent_session_run_id?: string | null
      capability_id: string
      capability_version: string
      cohort: AtomicUnitConsumerCohort
      prompt_budget_chars: number
      injection: Readonly<AtomicUnitCanonicalAgentContextInjection>
    }>
  ): Promise<string | null> {
    if (!this.brokerRuns?.recordCanonicalAgentInjection) return null
    const coverage = canonicalAgentInjectionCoverage(input.injection)
    return this.brokerRuns.recordCanonicalAgentInjection({
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      agent_session_id: input.agent_session_id ?? null,
      agent_session_run_id: input.agent_session_run_id ?? null,
      capability_id: input.capability_id,
      capability_version: input.capability_version,
      status: canonicalAgentInjectionBrokerStatus(coverage),
      status_message: canonicalAgentInjectionStatusMessage(coverage),
      intent: canonicalAgentInjectionIntent({
        cohort: input.cohort,
        prompt_budget_chars: input.prompt_budget_chars,
        coverage,
      }),
      coverage,
    })
  }

  async attachAgentSessionRun(
    input: Readonly<{
      tenant_id: string
      broker_run_id: string
      agent_session_id: string | null
      agent_session_run_id: string
    }>
  ): Promise<void> {
    if (!this.brokerRuns) return
    await this.brokerRuns.attachAgentSessionRun(input)
  }

  /**
   * The tier-3 slot of `ChatContextResolver`. Keeps the dual-read service's route semantics
   * (route fence recheck, `ATOMIC_ROLLOUT_STALE`) while the content comes from the facade only.
   */
  async resolve(
    input: Readonly<{
      request: AtomicUnitChatContextRequest
      cohort: AtomicUnitConsumerCohort
      working_context: AtomicUnitChatContextWorkingContext
      legacy_read: (request: Readonly<AtomicUnitChatContextRequest>) => Promise<ContextClaim[]>
      route?: Readonly<AtomicUnitConsumerRouteDecision> | null
      agent_session_id?: string | null
      agent_session_run_id?: string | null
    }>
  ): Promise<AtomicUnitChatContextSemanticResolution> {
    const request = Object.freeze({ ...input.request })
    const suppliedRoute = input.route
    const route =
      suppliedRoute?.tenant_id === request.tenant_id && suppliedRoute.cohort === input.cohort
        ? suppliedRoute
        : await this.resolveRoute(request.tenant_id, input.cohort)
    if (!route) {
      return {
        primary: 'legacy',
        claims: await input.legacy_read(request),
        shadow_executed: false,
        atomic_error: 'ATOMIC_ROUTE_UNAVAILABLE',
        metric_error: null,
        fallback_reason: null,
        rollout_cell_id: ATOMIC_UNIT_AU5_CAPABILITIES.chatContext.cellId,
        rollout_stage: 'unavailable',
        rollout_decision_revision: null,
        route: null,
        atomic_snapshot: null,
        atomic: null,
      }
    }
    const routeTelemetry = {
      rollout_cell_id: route.cell.cell_id,
      rollout_stage: route.rollout.stage,
      rollout_decision_revision: route.rollout.decision_revision,
    }
    if (route.primary_read !== 'atomic') {
      // Cell off (or legacy-primary): no facade call, no Broker run — byte-identical legacy path.
      return {
        primary: 'legacy',
        claims: await input.legacy_read(request),
        shadow_executed: false,
        atomic_error: null,
        metric_error: null,
        fallback_reason: null,
        route,
        atomic_snapshot: null,
        atomic: null,
        ...routeTelemetry,
      }
    }

    // Degraded read. Legacy claims are read only where the route in effect allows a fallback;
    // otherwise the turn continues with zero claims and an `unavailable` disclosure (D7).
    // Either way the turn never throws (A4).
    const legacyFallback = async (
      reason: string,
      currentRoute: Readonly<AtomicUnitConsumerRouteDecision> | null,
      brokerRunId: string | null
    ): Promise<AtomicUnitChatContextSemanticResolution> => {
      const legacyForbidden = atomicUnitChatContextLegacyReadForbidden(currentRoute)
      return {
        primary: legacyForbidden ? 'atomic' : 'legacy',
        claims: legacyForbidden ? [] : await input.legacy_read(request),
        shadow_executed: false,
        atomic_error: reason,
        metric_error: null,
        fallback_reason: reason,
        rollout_cell_id: currentRoute?.cell.cell_id ?? route.cell.cell_id,
        rollout_stage: currentRoute?.rollout.stage ?? route.rollout.stage,
        rollout_decision_revision:
          currentRoute?.rollout.decision_revision ?? route.rollout.decision_revision,
        route: currentRoute ?? route,
        atomic_snapshot: null,
        atomic: {
          status: legacyForbidden ? 'unavailable' : 'fallback',
          fallback_reason: reason,
          coverage: null,
          omissions: [],
          continuations: {},
          working_context: input.working_context.items,
          trace_ref: null,
          broker_run_id: brokerRunId,
        },
      }
    }

    if (!request.user_id) {
      return legacyFallback(
        ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.subjectUnavailable,
        route,
        null
      )
    }
    const subjectRefs = this.subjects
      ? await this.subjects
          .resolve({
            tenant_id: request.tenant_id,
            context_type: request.context_type,
            context_id: request.context_id,
          })
          .catch(() => [] as readonly string[])
      : []
    if (subjectRefs.length === 0) {
      return legacyFallback(
        ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.subjectUnavailable,
        route,
        null
      )
    }

    const semanticRequest = buildChatContextSemanticResolutionRequest({
      tenant_id: request.tenant_id,
      user_id: request.user_id,
      consumer_key: 'chat-context',
      route,
      route_revision: chatContextRouteRevision('chat-context', route),
      query: request.query,
      subject_refs: subjectRefs,
      selection_reason: 'selected_object',
      working_context: input.working_context,
      max_claims: request.max_items,
      max_chars: request.max_tokens * 4,
    })
    const read = await this.resolveSemantic({
      request: semanticRequest,
      agent_session_id: input.agent_session_id ?? null,
      agent_session_run_id: input.agent_session_run_id ?? null,
    })
    if (!read.outcome) {
      return legacyFallback(
        read.fallback_reason ?? ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.facadeError,
        route,
        read.broker_run_id
      )
    }

    // D6: the route is rechecked after the read exactly as the dual-read service did it.
    const currentRoute = await this.resolveRoute(request.tenant_id, input.cohort)
    if (!currentRoute || !atomicUnitConsumerRouteFenceMatches(route, currentRoute)) {
      return {
        ...(await legacyFallback(
          ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.rolloutStale,
          currentRoute,
          read.broker_run_id
        )),
        rollout_stage: currentRoute?.rollout.stage ?? 'unavailable',
        rollout_decision_revision: currentRoute?.rollout.decision_revision ?? null,
        route: currentRoute,
      }
    }

    const { result } = read.outcome
    const activeSelectors: SemanticSelector[] = [
      'current',
      'historical',
      ...(semanticRequest.effective_selectors.relationships ? ['relationships' as const] : []),
      ...(semanticRequest.effective_selectors.vector ? ['vector' as const] : []),
      ...(semanticRequest.effective_selectors.evidence !== 'none' ? ['evidence' as const] : []),
    ]
    const technicalReadFailureOnly =
      result.status === 'unavailable' &&
      result.semantic_claims.length === 0 &&
      result.contradictions.length === 0 &&
      activeSelectors.every((selector) => {
        const coverage = result.coverage[selector]
        return (
          coverage.status === 'unavailable' &&
          coverage.returned_count === 0 &&
          coverage.limitations.length === 1 &&
          coverage.limitations[0] === 'CONTEXT_READER_ERROR'
        )
      })
    if (technicalReadFailureOnly && currentRoute.fallback_allowed) {
      return legacyFallback('CONTEXT_READER_ERROR', currentRoute, read.broker_run_id)
    }

    const claims = sortedForContext(result.semantic_claims).map((claim) =>
      semanticClaimToContextClaim(claim, {
        context_type: request.context_type,
        context_id: request.context_id,
        chat_origins:
          read.chat_origins?.filter((origin) => origin.claim_id === claim.claim_id) ?? [],
      })
    )
    return {
      primary: 'atomic',
      claims,
      shadow_executed: false,
      atomic_error: null,
      metric_error: null,
      fallback_reason: null,
      route,
      atomic_snapshot: chatContextSnapshotFromResult(result),
      atomic: {
        status: result.status,
        fallback_reason: null,
        coverage: result.coverage,
        omissions: result.omissions,
        continuations: result.continuations ?? {},
        working_context: read.outcome.working_context.items,
        trace_ref: result.trace_ref,
        broker_run_id: read.broker_run_id,
      },
      ...routeTelemetry,
    }
  }
}

export function attachChatContextBrokerRunId(
  input: Readonly<{ broker_run_id: string | null }> | null
): string | null {
  return input?.broker_run_id ?? null
}

export { randomUUID as chatContextRequestId }
