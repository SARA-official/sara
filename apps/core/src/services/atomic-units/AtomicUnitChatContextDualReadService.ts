import { createHash } from 'node:crypto'

import type { ContextClaim, ContextType } from '../chat/types'
import type { AtomicUnitConsumerCohort } from './AtomicUnitConsumerRoutingService'
import type { AtomicUnitConsumerRouteDecision } from './AtomicUnitConsumerRoutingService'
import { atomicUnitConsumerRouteFenceMatches } from './AtomicUnitConsumerRoutingService'
import { resolveAtomicUnitAu5Route, type AtomicUnitAu5RouteResolver } from './AtomicUnitAu5Routing'

export const ATOMIC_UNIT_CHAT_CONTEXT_SHADOW_METRIC_SCHEMA =
  'sara.atomic-unit-chat-context-shadow-metric.v1' as const

const MAX_STRUCTURAL_DIFFS = 32
const MAX_METRIC_STRING = 200

export interface AtomicUnitChatContextRequest {
  request_id: string
  tenant_id: string
  user_id: string | null
  context_type: ContextType
  context_id: string
  query: string
  as_of: string
  visibility_scope_hash: string
  max_items: number
  max_tokens: number
}

export interface AtomicUnitChatContextReader {
  read(
    input: Readonly<AtomicUnitChatContextRequest>
  ): Promise<readonly ContextClaim[] | AtomicUnitChatContextReadResult>
}

export interface AtomicUnitChatContextSnapshot {
  unit_set_hash: string
  prepared_generation_ref: string
  visibility_policy_hash: string
}

export interface AtomicUnitChatContextReadResult {
  claims: readonly ContextClaim[]
  snapshot: AtomicUnitChatContextSnapshot | null
}

export type AtomicUnitChatContextDiffClass =
  | 'match'
  | 'legacy_supported_only'
  | 'au_supported_improvement'
  | 'value_conflict'
  | 'coverage_mismatch'
  | 'contradiction_lost'
  | 'policy_visibility_mismatch'

export interface AtomicUnitChatContextStructuralDiff {
  diff_class: AtomicUnitChatContextDiffClass
  legacy_ref_hash: string | null
  atomic_ref_hash: string | null
  label_key_hash: string | null
}

export interface AtomicUnitChatContextShadowMetric {
  schema: typeof ATOMIC_UNIT_CHAT_CONTEXT_SHADOW_METRIC_SCHEMA
  request_id_hash: string
  request_profile_hash: string
  as_of: string
  visibility_scope_hash: string
  max_items: number
  max_tokens: number
  legacy_count: number
  atomic_count: number
  matched_count: number
  legacy_only_count: number
  atomic_only_count: number
  atomic_status: 'success' | 'failed'
  atomic_error_code: string | null
  diffs: readonly AtomicUnitChatContextStructuralDiff[]
  omitted_diff_count: number
  omitted_count: number
  fallback_reason: string | null
  rollout_cell: Readonly<{
    cell_id: string
    consumer_key: string
    object_family: string
    profile_key: string
    label_key: string
    source_class: string
    capability_id: string
    capability_version: string
  }>
  rollout_stage: string
  rollout_decision_revision: string | null
}

export interface AtomicUnitChatContextShadowMetricStore {
  persist(metric: Readonly<AtomicUnitChatContextShadowMetric>): Promise<void>
}

export interface AtomicUnitChatContextDualReadResult {
  primary: 'legacy' | 'atomic'
  claims: readonly ContextClaim[]
  shadow_executed: boolean
  atomic_error: string | null
  metric_error: string | null
  fallback_reason: string | null
  rollout_cell_id: string
  rollout_stage: string
  rollout_decision_revision: string | null
  route: Readonly<AtomicUnitConsumerRouteDecision> | null
  atomic_snapshot: Readonly<AtomicUnitChatContextSnapshot> | null
}

export class AtomicUnitChatContextPolicyDeniedError extends Error {
  readonly code = 'ATOMIC_CONTEXT_POLICY_DENIED'
}

function hash(domain: string, value: unknown): string {
  return createHash('sha256')
    .update(domain)
    .update('\0')
    .update(JSON.stringify(value))
    .digest('hex')
}

function bounded(value: string): string {
  return value.trim().slice(0, MAX_METRIC_STRING)
}

function normalizedAtomicRead(
  value: readonly ContextClaim[] | AtomicUnitChatContextReadResult
): AtomicUnitChatContextReadResult {
  if (Array.isArray(value)) {
    return { claims: value, snapshot: null }
  }
  return value as AtomicUnitChatContextReadResult
}

function structuralClaim(claim: ContextClaim) {
  const metadata = claim.metadata ?? {}
  const labelKey = typeof metadata.label_key === 'string' ? metadata.label_key : null
  const semanticFingerprint =
    typeof metadata.semantic_fingerprint === 'string'
      ? metadata.semantic_fingerprint
      : hash('chat-context-claim-text', claim.text)
  const lineage = Array.isArray(metadata.source_lineage_hashes)
    ? metadata.source_lineage_hashes
        .filter((value): value is string => typeof value === 'string')
        .sort()
        .slice(0, 100)
    : []
  return {
    refHash: hash('chat-context-claim-ref', claim.id),
    slot: hash('chat-context-slot', [claim.entity_ref.type, claim.entity_ref.id, labelKey]),
    fingerprint: semanticFingerprint,
    lineageHash: hash('chat-context-lineage', lineage),
    labelHash: labelKey ? hash('chat-context-label', labelKey) : null,
    coverageHash:
      typeof metadata.coverage_hash === 'string' ? metadata.coverage_hash : 'coverage:unknown',
    contradiction: metadata.contradiction === true,
    visible: metadata.policy_visible !== false,
  }
}

export function compareAtomicUnitChatContext(
  input: Readonly<{
    request: AtomicUnitChatContextRequest
    legacy: readonly ContextClaim[]
    atomic: readonly ContextClaim[]
    atomic_error?: string | null
    route?: Readonly<AtomicUnitConsumerRouteDecision>
  }>
): AtomicUnitChatContextShadowMetric {
  const legacy = input.legacy.map(structuralClaim)
  const atomic = input.atomic.map(structuralClaim)
  const atomicBySlot = new Map(atomic.map((claim) => [claim.slot, claim]))
  const matchedAtomic = new Set<string>()
  const diffs: AtomicUnitChatContextStructuralDiff[] = []
  let matchedCount = 0
  let legacyOnlyCount = 0

  for (const legacyClaim of legacy) {
    const atomicClaim = atomicBySlot.get(legacyClaim.slot)
    if (!atomicClaim) {
      legacyOnlyCount += 1
      diffs.push({
        diff_class: 'legacy_supported_only',
        legacy_ref_hash: legacyClaim.refHash,
        atomic_ref_hash: null,
        label_key_hash: legacyClaim.labelHash,
      })
      continue
    }
    matchedAtomic.add(atomicClaim.refHash)
    let diffClass: AtomicUnitChatContextDiffClass = 'match'
    if (!atomicClaim.visible) diffClass = 'policy_visibility_mismatch'
    else if (legacyClaim.contradiction && !atomicClaim.contradiction)
      diffClass = 'contradiction_lost'
    else if (legacyClaim.coverageHash !== atomicClaim.coverageHash) diffClass = 'coverage_mismatch'
    else if (
      legacyClaim.fingerprint !== atomicClaim.fingerprint ||
      legacyClaim.lineageHash !== atomicClaim.lineageHash
    ) {
      diffClass = 'value_conflict'
    } else {
      matchedCount += 1
    }
    diffs.push({
      diff_class: diffClass,
      legacy_ref_hash: legacyClaim.refHash,
      atomic_ref_hash: atomicClaim.refHash,
      label_key_hash: legacyClaim.labelHash ?? atomicClaim.labelHash,
    })
  }

  const atomicOnly = atomic.filter((claim) => !matchedAtomic.has(claim.refHash))
  for (const atomicClaim of atomicOnly) {
    diffs.push({
      diff_class: 'au_supported_improvement',
      legacy_ref_hash: null,
      atomic_ref_hash: atomicClaim.refHash,
      label_key_hash: atomicClaim.labelHash,
    })
  }

  const boundedDiffs = diffs.slice(0, MAX_STRUCTURAL_DIFFS)
  const omittedByAtomic = input.atomic.reduce((highest, claim) => {
    const value = claim.metadata?.omitted_count
    return typeof value === 'number' && Number.isSafeInteger(value)
      ? Math.max(highest, value)
      : highest
  }, 0)
  return Object.freeze({
    schema: ATOMIC_UNIT_CHAT_CONTEXT_SHADOW_METRIC_SCHEMA,
    request_id_hash: hash('chat-context-request-id', input.request.request_id),
    request_profile_hash: hash('chat-context-request-profile', {
      context_type: input.request.context_type,
      context_id_hash: hash('chat-context-id', input.request.context_id),
      query_hash: hash('chat-context-query', input.request.query),
      as_of: input.request.as_of,
      visibility_scope_hash: input.request.visibility_scope_hash,
      max_items: input.request.max_items,
      max_tokens: input.request.max_tokens,
    }),
    as_of: input.request.as_of,
    visibility_scope_hash: bounded(input.request.visibility_scope_hash),
    max_items: input.request.max_items,
    max_tokens: input.request.max_tokens,
    legacy_count: legacy.length,
    atomic_count: atomic.length,
    matched_count: matchedCount,
    legacy_only_count: legacyOnlyCount,
    atomic_only_count: atomicOnly.length,
    atomic_status: input.atomic_error ? 'failed' : 'success',
    atomic_error_code: input.atomic_error ? bounded(input.atomic_error) : null,
    diffs: Object.freeze(boundedDiffs),
    omitted_diff_count: Math.max(0, diffs.length - boundedDiffs.length),
    omitted_count: omittedByAtomic + Math.max(0, diffs.length - boundedDiffs.length),
    fallback_reason: null,
    rollout_cell: Object.freeze(
      input.route?.cell ?? {
        cell_id: 'au5.c10.chat-context-tier3.v1',
        consumer_key: 'chat-context-resolver.tier-3',
        object_family: 'chat-context-subject',
        profile_key: 'chat-context.tier-3.v1',
        label_key: 'atomic-unit.chat-context',
        source_class: 'current-policy-visible-lineage',
        capability_id: 'atomic-units.chat-context-tier3',
        capability_version: '1.0.0',
      }
    ),
    rollout_stage: input.route?.rollout.stage ?? 'unavailable',
    rollout_decision_revision: input.route?.rollout.decision_revision ?? null,
  })
}

export class AtomicUnitChatContextDualReadService {
  constructor(
    private readonly atomic: AtomicUnitChatContextReader,
    private readonly metrics: AtomicUnitChatContextShadowMetricStore,
    private readonly routing: AtomicUnitAu5RouteResolver
  ) {}

  async resolveRoute(
    tenantId: string,
    cohort: AtomicUnitConsumerCohort
  ): Promise<Readonly<AtomicUnitConsumerRouteDecision> | null> {
    return resolveAtomicUnitAu5Route(this.routing, 'chatContext', {
      tenantId,
      cohort,
    }).catch(() => null)
  }

  async resolve(
    input: Readonly<{
      request: AtomicUnitChatContextRequest
      cohort: AtomicUnitConsumerCohort
      legacy_read: (request: Readonly<AtomicUnitChatContextRequest>) => Promise<ContextClaim[]>
      route?: Readonly<AtomicUnitConsumerRouteDecision> | null
    }>
  ): Promise<AtomicUnitChatContextDualReadResult> {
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
        rollout_cell_id: 'au5.c10.chat-context-tier3.v1',
        rollout_stage: 'unavailable',
        rollout_decision_revision: null,
        route: null,
        atomic_snapshot: null,
      }
    }
    const routeTelemetry = {
      rollout_cell_id: route.cell.cell_id,
      rollout_stage: route.rollout.stage,
      rollout_decision_revision: route.rollout.decision_revision,
    }
    if (route.primary_read === 'atomic') {
      try {
        const atomicRead = normalizedAtomicRead(await this.atomic.read(request))
        const currentRoute = await this.resolveRoute(request.tenant_id, input.cohort)
        if (!currentRoute || !atomicUnitConsumerRouteFenceMatches(route, currentRoute)) {
          return {
            primary: 'legacy',
            claims: await input.legacy_read(request),
            shadow_executed: false,
            atomic_error: 'ATOMIC_ROLLOUT_STALE',
            metric_error: null,
            fallback_reason: 'ATOMIC_ROLLOUT_STALE',
            rollout_cell_id: currentRoute?.cell.cell_id ?? route.cell.cell_id,
            rollout_stage: currentRoute?.rollout.stage ?? 'unavailable',
            rollout_decision_revision: currentRoute?.rollout.decision_revision ?? null,
            route: currentRoute,
            atomic_snapshot: null,
          }
        }
        return {
          primary: 'atomic',
          claims: atomicRead.claims,
          shadow_executed: false,
          atomic_error: null,
          metric_error: null,
          fallback_reason: null,
          route,
          atomic_snapshot: atomicRead.snapshot ?? null,
          ...routeTelemetry,
        }
      } catch (error) {
        if (error instanceof AtomicUnitChatContextPolicyDeniedError || !route.fallback_allowed) {
          throw error
        }
        return {
          primary: 'legacy',
          claims: await input.legacy_read(request),
          shadow_executed: false,
          atomic_error: error instanceof Error ? error.message : 'ATOMIC_CONTEXT_READ_FAILED',
          metric_error: null,
          fallback_reason: 'ATOMIC_CONTEXT_READ_FAILED',
          route,
          atomic_snapshot: null,
          ...routeTelemetry,
        }
      }
    }
    if (!route.shadow_read_enabled) {
      return {
        primary: 'legacy',
        claims: await input.legacy_read(request),
        shadow_executed: false,
        atomic_error: null,
        metric_error: null,
        fallback_reason: null,
        route,
        atomic_snapshot: null,
        ...routeTelemetry,
      }
    }

    const legacyPromise = input.legacy_read(request)
    const atomicPromise = this.atomic.read(request).then(normalizedAtomicRead)
    const [legacy, atomicOutcome] = await Promise.all([
      legacyPromise,
      atomicPromise.then(
        (result) => ({ ...result, error: null }),
        (error) => ({
          claims: [] as readonly ContextClaim[],
          snapshot: null,
          error: error instanceof Error ? error.message : 'ATOMIC_CONTEXT_READ_FAILED',
        })
      ),
    ])
    const currentRoute = await this.resolveRoute(request.tenant_id, input.cohort)
    if (!currentRoute || !atomicUnitConsumerRouteFenceMatches(route, currentRoute)) {
      return {
        primary: 'legacy',
        claims: legacy,
        shadow_executed: false,
        atomic_error: 'ATOMIC_ROLLOUT_STALE',
        metric_error: null,
        fallback_reason: null,
        rollout_cell_id: currentRoute?.cell.cell_id ?? route.cell.cell_id,
        rollout_stage: currentRoute?.rollout.stage ?? 'unavailable',
        rollout_decision_revision: currentRoute?.rollout.decision_revision ?? null,
        route: currentRoute,
        atomic_snapshot: null,
      }
    }
    let metricError: string | null = null
    try {
      await this.metrics.persist(
        compareAtomicUnitChatContext({
          request,
          legacy,
          atomic: atomicOutcome.claims,
          atomic_error: atomicOutcome.error,
          route,
        })
      )
    } catch (error) {
      metricError = error instanceof Error ? error.message : 'ATOMIC_SHADOW_METRIC_PERSIST_FAILED'
    }
    return {
      primary: 'legacy',
      claims: legacy,
      shadow_executed: true,
      atomic_error: atomicOutcome.error,
      metric_error: metricError,
      fallback_reason: null,
      route,
      atomic_snapshot: atomicOutcome.snapshot,
      ...routeTelemetry,
    }
  }
}

export function atomicUnitChatVisibilityScopeHash(input: {
  tenantId: string
  userId: string | null
  contextType: ContextType
  contextId: string
}): string {
  return hash('chat-context-visibility-scope', input)
}
