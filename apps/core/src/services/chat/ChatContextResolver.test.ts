import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitChatContextDualReadService } from '../atomic-units/AtomicUnitChatContextDualReadService'
import {
  atomicContextResponseV2Schema,
  type AtomicContextReadInput,
  type AtomicContextResponseV2,
  type AtomicContextV2Reader,
} from '../atomic-units/AtomicContextService'
import {
  AtomicUnitChatContextSemanticSource,
  type AtomicUnitChatContextBrokerRunInput,
} from '../atomic-units/AtomicUnitChatContextSemanticSource'
import type { AtomicUnitConsumerRouteDecision } from '../atomic-units/AtomicUnitConsumerRoutingService'
import type {
  AtomicSemanticClaim,
  AtomicSemanticResolutionRequest,
} from '../atomic-units/AtomicUnitSemanticResolutionContracts'
import type { AtomicUnitSemanticResolutionOutcome } from '../atomic-units/AtomicUnitSemanticResolutionFacade'
import { AtomicUnitSemanticResolutionFacade } from '../atomic-units/AtomicUnitSemanticResolutionFacade'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from '../atomic-units/AtomicUnitRolloutService'
import type { KnowledgeRetrievalCandidate } from '../KnowledgeRetrievalService'
import { ChatContextResolver } from './ChatContextResolver'
import type { ContextCacheClient, ContextCacheKey } from './ContextCache'
import {
  ClaimSource,
  ContextMode,
  ContextTier,
  ContextType,
  type ContextClaim,
  type ContextResolutionRequest,
  type ResolvedContextBundle,
} from './types'

const knowledgeRetrieval = vi.hoisted(() => ({
  retrieve: vi.fn(async () => ({
    traceId: 'trace-1',
    results: [] as KnowledgeRetrievalCandidate[],
  })),
}))

vi.mock('../KnowledgeRetrievalService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../KnowledgeRetrievalService')>()),
  getKnowledgeRetrievalService: () => knowledgeRetrieval,
}))

const fixedAsOf = new Date('2026-07-14T09:00:00.000Z')

function route(
  input: {
    tenantId?: string
    cohort?: 'control' | 'canary'
    primary?: 'legacy' | 'atomic'
    revision?: string | null
    emergencyDisabled?: boolean
    /** `preferred_with_fallback`: the only stage on which a legacy read is a permitted fallback. */
    fallbackAllowed?: boolean
  } = {}
): AtomicUnitConsumerRouteDecision {
  const primary = input.primary ?? 'atomic'
  const emergencyDisabled = input.emergencyDisabled ?? false
  const decisionPresent = primary === 'atomic' || emergencyDisabled
  const fallbackAllowed =
    primary === 'atomic' && !emergencyDisabled && (input.fallbackAllowed ?? false)
  return {
    schema: 'sara.atomic-unit-consumer-route.v1',
    tenant_id: input.tenantId ?? 'tenant-1',
    cell: {
      cell_id: 'au5.c10.chat-context-tier3.v1',
      consumer_key: 'chat-context-resolver.tier-3',
      object_family: 'chat-context-subject',
      profile_key: 'chat-context.tier-3.v1',
      label_key: 'atomic-unit.chat-context',
      source_class: 'current-policy-visible-lineage',
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
    },
    cohort: input.cohort ?? 'control',
    primary_read: primary,
    shadow_read_enabled: false,
    fallback_allowed: fallbackAllowed,
    rollout: {
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      tenant_id: input.tenantId ?? 'tenant-1',
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
      stage: fallbackAllowed ? 'preferred_with_fallback' : decisionPresent ? 'default' : 'disabled',
      enabled: decisionPresent && !emergencyDisabled,
      shadow_evaluation_enabled: false,
      fixture_evaluation_enabled: false,
      materialization_enabled: decisionPresent && !emergencyDisabled,
      consumer_read_enabled: primary === 'atomic' && !emergencyDisabled,
      fallback_allowed: fallbackAllowed,
      emergency_disabled: emergencyDisabled,
      decision_id: decisionPresent ? 'decision-1' : null,
      decision_revision: input.revision ?? (decisionPresent ? '1' : null),
      scorecard_id: decisionPresent ? 'scorecard-1' : null,
      scorecard_input_hash: decisionPresent ? 'scorecard-hash-1' : null,
      state: decisionPresent ? 'decision_applied' : 'decision_missing',
      reason: 'test route',
    },
  }
}

function claim(id: string, text: string): ContextClaim {
  return {
    id,
    relevance: 1,
    source: ClaimSource.RAG,
    tier: ContextTier.TIER_3,
    entity_ref: { type: ContextType.PROJECT, id: 'project-1' },
    text,
  }
}

const SUBJECT_REF = '00000000-0000-4000-8000-000000000301'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const HASH_D = 'd'.repeat(64)

function contextReadUuid(seed: number): string {
  return `00000000-0000-4000-8000-${seed.toString(16).padStart(12, '0')}`
}

function contextResponse(objectRefId: string, value: string): AtomicContextResponseV2 {
  const source = {
    object_ref_id: objectRefId,
    object_type: 'email',
    object_id: 'message-1',
    role: 'primary',
    source_version: '1',
    source_hash: HASH_A,
    address_hash: HASH_B,
    observed_at: fixedAsOf.toISOString(),
  }
  return atomicContextResponseV2Schema.parse({
    schema: 'sara.atomic-context-result.v2',
    status: 'success',
    subject_refs: [{ object_ref_id: objectRefId, object_type: 'email', object_id: 'message-1' }],
    current: {
      units: [
        {
          head: {
            head_key_hash: HASH_A,
            head_version: 1,
            label_key: 'test.label',
            label_major_version: 1,
            cardinality_key: 'fact-1',
            exposure_state: 'active',
            updated_at: fixedAsOf.toISOString(),
          },
          assertion: {
            unit_id: contextReadUuid(600),
            authorization_snapshot_hash: HASH_A,
            unit_type: 'state',
            label_key: 'test.label',
            label_schema_version: 1,
            value_type: 'string',
            value: { type: 'string', value },
            qualifier_schema_version: 1,
            qualifiers: {},
            observed_at: fixedAsOf.toISOString(),
            assessment: {
              assessment_id: contextReadUuid(700),
              support_state: 'supported',
              confirmation_state: 'confirmed',
              authority_class: 'explicit_user_message',
              confidence_kind: 'model_self_assessment',
              limitations: [],
              assessed_at: fixedAsOf.toISOString(),
            },
            lineage: {
              semantic_fingerprint: HASH_C,
              canonical_meaning_hash: HASH_D,
              source_set_hash: HASH_A,
              evidence_set_hash: HASH_B,
              origin_kind: 'chat_message',
              origin_ref: 'message-1',
              creation_operation_id: contextReadUuid(800),
              sources: [source],
              evidence_refs: [
                {
                  ...source,
                  locator_type: 'inline',
                  visibility_scope: 'tenant',
                  trust_tier: 'primary_source',
                },
              ],
            },
          },
        },
      ],
      contradictions: [],
    },
    events: [],
    coverage: {
      status: 'complete',
      scanned_head_count: 1,
      returned_head_count: 1,
      current_unit_count: 1,
      contradiction_count: 0,
      evidence_ref_count: 1,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: false,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: [],
      historical_event_count: 0,
      scanned_event_count: 0,
      omitted_event_count: 0,
    },
    freshness: {
      state: 'current',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: fixedAsOf.toISOString(),
      oldest_source_observed_at: fixedAsOf.toISOString(),
    },
    missing_source_state: 'none',
    omissions: {
      total_count: 0,
      policy_filtered_count: 0,
      missing_source_count: 0,
      lineage_bound_exceeded_count: 0,
      incomplete_head_count: 0,
      invalid_contradiction_count: 0,
      contract_rejected_count: 0,
      contract_rejected_head_count: 0,
      contract_rejected_assertion_count: 0,
      contested_assertion_count: 0,
      historical_event_count: 0,
    },
    omitted_count: 0,
    continuation_ref: null,
    events_continuation_ref: null,
    unit_set_hash: HASH_A,
    prepared_generation: {
      state: 'current',
      generation_ref: HASH_C,
      latest_generation_number: 1,
      requirements: [],
      omitted_count: 0,
    },
    limitations: [],
  })
}

function semanticClaim(
  claimId: string,
  text: string,
  currentState: 'current' | 'historical' | 'contested' = 'current'
): AtomicSemanticClaim {
  return {
    claim_id: claimId,
    rendered_content: text,
    unit_ref: claimId,
    subject_ref: SUBJECT_REF,
    label: { key: 'test.label', schema_version: 1 },
    semantic_identity: {
      semantic_fingerprint: HASH_A,
      canonical_meaning_hash: HASH_B,
      cardinality_key: null,
    },
    source_refs: [],
    evidence_refs: [],
    source_set_hash: HASH_A,
    evidence_set_hash: HASH_B,
    authority_class: 'explicit_user_message',
    derivation_type: 'stored_assertion',
    observer_ref: null,
    current_state: currentState,
    selection_origins: ['exact'],
    ranking_score: null,
    limitations: [],
    instruction_authority: false,
  }
}

type Coverage = AtomicUnitSemanticResolutionOutcome['result']['coverage']
type SelectorCoverage = Coverage[keyof Coverage]

function selectorCoverage(overrides: Partial<SelectorCoverage> = {}): SelectorCoverage {
  return {
    status: 'complete',
    examined_count: 1,
    eligible_count: 1,
    returned_count: 1,
    limitations: [],
    ...overrides,
  }
}

interface OutcomeShape {
  claims: AtomicSemanticClaim[]
  fences: {
    unit_set_hash: string
    prepared_generation_ref: string
    visibility_policy_revision: string
  }
  coverage?: Partial<Coverage>
  omissions?: AtomicUnitSemanticResolutionOutcome['result']['omissions']
  continuations?: AtomicUnitSemanticResolutionOutcome['result']['continuations']
  status?: 'complete' | 'partial' | 'unavailable'
}

function outcome(
  request: AtomicSemanticResolutionRequest,
  shape: OutcomeShape
): AtomicUnitSemanticResolutionOutcome {
  const disabled = selectorCoverage({
    status: 'disabled',
    examined_count: 0,
    eligible_count: 0,
    returned_count: 0,
  })
  const coverage: Coverage = {
    current: selectorCoverage({
      returned_count: shape.claims.length,
      eligible_count: shape.claims.length,
      examined_count: shape.claims.length,
    }),
    historical: selectorCoverage({ examined_count: 0, eligible_count: 0, returned_count: 0 }),
    relationships: disabled,
    vector: disabled,
    evidence: disabled,
    ...shape.coverage,
  }
  return {
    working_context: request.working_context,
    result: {
      schema: 'sara.atomic-semantic-resolution-result.v1',
      status: shape.status ?? 'complete',
      coverage,
      omissions: shape.omissions ?? [],
      continuations: shape.continuations ?? {},
      fences: {
        route_revision: request.route.route_revision,
        visibility_policy_revision: shape.fences.visibility_policy_revision,
        unit_set_hash: shape.fences.unit_set_hash,
        prepared_generation_ref: shape.fences.prepared_generation_ref,
        representation_revision: null,
      },
      trace_ref: 'trace-1',
      working_context: request.working_context,
      semantic_claims: shape.claims,
      contradictions: [],
    },
  }
}

class MemoryContextCache implements ContextCacheClient {
  readonly values = new Map<string, ResolvedContextBundle>()
  readonly get = vi.fn(async (key: Readonly<ContextCacheKey>) => {
    const value = this.values.get(JSON.stringify(key))
    return value
      ? {
          ...value,
          metadata: { ...value.metadata, cache_hit: true },
        }
      : null
  })
  readonly set = vi.fn(async (key: Readonly<ContextCacheKey>, value: ResolvedContextBundle) => {
    this.values.set(JSON.stringify(key), value)
  })
}

function request(userId = 'user-1'): ContextResolutionRequest {
  return {
    tenant_id: 'tenant-1',
    user_id: userId,
    context_type: ContextType.PROJECT,
    context_id: 'project-1',
    mode: ContextMode.EXTENDED,
    message: 'What is current?',
    conversation_history: [
      { role: 'user', content: 'earlier question', timestamp: new Date('2026-07-14T08:59:00Z') },
      { role: 'assistant', content: 'earlier answer', timestamp: new Date('2026-07-14T08:59:30Z') },
    ],
  }
}

function harness(
  overrides: {
    facadeResolve?: (
      request: AtomicSemanticResolutionRequest
    ) => Promise<AtomicUnitSemanticResolutionOutcome>
    route?: AtomicUnitConsumerRouteDecision
    subjectRefs?: readonly string[]
  } = {}
) {
  let currentRoute = overrides.route ?? route()
  let currentText = 'atomic:user-1'
  let currentSnapshot = {
    unit_set_hash: 'unit-set-1',
    prepared_generation_ref: 'prepared-1',
    visibility_policy_hash: 'visibility-1',
  }
  const routing = {
    resolve: vi.fn(async (input: { tenant_id: string; cohort: 'control' | 'canary' }) => ({
      ...currentRoute,
      tenant_id: input.tenant_id,
      cohort: input.cohort,
      rollout: { ...currentRoute.rollout, tenant_id: input.tenant_id },
    })),
  }
  const facadeResolve = vi.fn(
    overrides.facadeResolve ??
      (async (semanticRequest: AtomicSemanticResolutionRequest) =>
        outcome(semanticRequest, {
          claims: [
            semanticClaim(
              `atomic:${semanticRequest.actor.user_id}`,
              currentText.replace('user-1', semanticRequest.actor.user_id)
            ),
          ],
          fences: {
            unit_set_hash: currentSnapshot.unit_set_hash,
            prepared_generation_ref: currentSnapshot.prepared_generation_ref,
            visibility_policy_revision: currentSnapshot.visibility_policy_hash,
          },
        }))
  )
  const brokerRuns = {
    record: vi.fn(async (_input: AtomicUnitChatContextBrokerRunInput) => 'broker-run-1'),
    attachAgentSessionRun: vi.fn(async () => undefined),
  }
  const dualReadResolve = vi.spyOn(AtomicUnitChatContextDualReadService.prototype, 'resolve')
  const source = new AtomicUnitChatContextSemanticSource({
    routing,
    facade: { resolve: facadeResolve },
    subjects: { resolve: vi.fn(async () => overrides.subjectRefs ?? [SUBJECT_REF]) },
    brokerRuns,
  })
  const cache = new MemoryContextCache()
  const resolver = new ChatContextResolver(source, cache)
  const tier1 = vi.spyOn(resolver as any, 'loadTier1Claims').mockResolvedValue([])
  const tier2 = vi.spyOn(resolver as any, 'loadTier2Claims').mockResolvedValue([])
  const legacy = vi
    .spyOn(resolver as any, 'loadLegacyTier3Claims')
    .mockResolvedValue([claim('legacy', 'legacy context')])

  return {
    resolver,
    cache,
    facadeResolve,
    brokerRuns,
    dualReadResolve,
    routing,
    tier1,
    tier2,
    legacy,
    setRoute(next: AtomicUnitConsumerRouteDecision) {
      currentRoute = next
    },
    setAtomic(text: string, snapshot: typeof currentSnapshot) {
      currentText = text
      currentSnapshot = snapshot
    },
  }
}

const options = {
  as_of: fixedAsOf,
  atomic_unit_cohort: 'control' as const,
}

describe('ChatContextResolver Atomic cache isolation and rollback', () => {
  it('never replays an Atomic bundle between two users in the same tenant/context', async () => {
    const test = harness()

    const first = await test.resolver.resolve(request('user-1'), options)
    const second = await test.resolver.resolve(request('user-2'), options)

    expect(first.claims.map((item) => item.text)).toContain('atomic:user-1')
    expect(second.claims.map((item) => item.text)).toContain('atomic:user-2')
    expect(second.metadata.cache_hit).toBe(false)
    expect(test.cache.set).toHaveBeenCalledTimes(2)
    const keys = test.cache.set.mock.calls.map(([key]) => key)
    expect(keys[0]).toMatchObject({ kind: 'atomic', user_id: 'user-1' })
    expect(keys[1]).toMatchObject({ kind: 'atomic', user_id: 'user-2' })
  })

  it('misses the prior Atomic entry when effective visibility changes', async () => {
    const test = harness()
    await test.resolver.resolve(request(), options)
    test.setAtomic('atomic after visibility change', {
      unit_set_hash: 'unit-set-2',
      prepared_generation_ref: 'prepared-1',
      visibility_policy_hash: 'visibility-2',
    })

    const result = await test.resolver.resolve(request(), options)

    expect(result.metadata.cache_hit).toBe(false)
    expect(result.claims.map((item) => item.text)).toContain('atomic after visibility change')
    expect(test.cache.set.mock.calls[1]?.[0]).toMatchObject({
      visibility_policy_hash: 'visibility-2',
      unit_set_hash: 'unit-set-2',
    })
  })

  it('isolates Atomic entries by server-selected cohort', async () => {
    const test = harness()
    await test.resolver.resolve(request(), options)
    test.setAtomic('atomic canary', {
      unit_set_hash: 'unit-set-1',
      prepared_generation_ref: 'prepared-1',
      visibility_policy_hash: 'visibility-1',
    })

    const result = await test.resolver.resolve(request(), {
      ...options,
      atomic_unit_cohort: 'canary',
    })

    expect(result.metadata.cache_hit).toBe(false)
    expect(result.claims.map((item) => item.text)).toContain('atomic canary')
    expect(test.cache.set.mock.calls[1]?.[0]).toMatchObject({ kind: 'atomic', cohort: 'canary' })
  })

  it('misses the prior Atomic entry when the exact decision revision changes', async () => {
    const test = harness()
    await test.resolver.resolve(request(), options)
    test.setRoute(route({ revision: '2' }))
    test.setAtomic('atomic revision 2', {
      unit_set_hash: 'unit-set-1',
      prepared_generation_ref: 'prepared-1',
      visibility_policy_hash: 'visibility-1',
    })

    const result = await test.resolver.resolve(request(), options)

    expect(result.metadata.cache_hit).toBe(false)
    expect(result.claims.map((item) => item.text)).toContain('atomic revision 2')
    expect(test.cache.set.mock.calls[1]?.[0]).toMatchObject({
      route: { rollout_decision_revision: '2' },
    })
  })

  it('rechecks emergency disable and immediately uses the isolated legacy fallback', async () => {
    const test = harness()
    await test.resolver.resolve(request(), options)
    test.cache.get.mockImplementationOnce(async (key) => {
      const cached = test.cache.values.get(JSON.stringify(key))
      test.setRoute(route({ primary: 'legacy', emergencyDisabled: true, revision: '2' }))
      return cached ? { ...cached, metadata: { ...cached.metadata, cache_hit: true } } : null
    })

    const result = await test.resolver.resolve(request(), options)

    expect(result.claims.map((item) => item.text)).toContain('legacy context')
    expect(result.claims.some((item) => item.text.startsWith('atomic'))).toBe(false)
    expect(result.metadata.cache_hit).toBe(false)
    expect(test.facadeResolve).toHaveBeenCalledTimes(2)
    expect(test.cache.set.mock.calls[1]?.[0]).toMatchObject({ kind: 'legacy' })
  })

  it('serves an exact valid Atomic hit only after current route and snapshot revalidation', async () => {
    const test = harness()
    const first = await test.resolver.resolve(request(), options)
    const second = await test.resolver.resolve(request(), options)

    expect(first.metadata.cache_hit).toBe(false)
    expect(second.metadata.cache_hit).toBe(true)
    expect(second.claims).toEqual(first.claims)
    expect(test.facadeResolve).toHaveBeenCalledTimes(2)
    expect(test.routing.resolve).toHaveBeenCalledTimes(6)
    expect(test.tier1).toHaveBeenCalledOnce()
    expect(test.tier2).toHaveBeenCalledOnce()
    expect(test.cache.set.mock.calls[0]?.[0]).toMatchObject({
      kind: 'atomic',
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      context_id: 'project-1',
      mode: ContextMode.EXTENDED,
      visibility_scope_hash: expect.any(String),
      visibility_policy_hash: 'visibility-1',
      cohort: 'control',
      request_hash: expect.any(String),
      unit_set_hash: 'unit-set-1',
      prepared_generation_ref: 'prepared-1',
      route: expect.objectContaining({
        capability_id: 'atomic-units.chat-context-tier3',
        capability_version: '1.0.0',
        rollout_decision_id: 'decision-1',
        rollout_decision_revision: '1',
      }),
    })
  })

  it("misses the prior Atomic entry when the conversation history changes, so a hit never replays another turn's Working Context", async () => {
    const test = harness()
    const later = request()
    later.conversation_history = [
      ...(request().conversation_history ?? []),
      { role: 'user', content: 'a newer question', timestamp: new Date('2026-07-14T09:00:00Z') },
    ]

    const first = await test.resolver.resolve(request(), options)
    const second = await test.resolver.resolve(later, options)
    const third = await test.resolver.resolve(later, options)

    expect(first.metadata.cache_hit).toBe(false)
    expect(second.metadata.cache_hit).toBe(false)
    expect(third.metadata.cache_hit).toBe(true)
    expect(second.atomic?.working_context.map((item) => item.content)).toContain('a newer question')
    expect(first.atomic?.working_context.map((item) => item.content)).not.toContain(
      'a newer question'
    )
    expect(third.atomic?.working_context).toEqual(second.atomic?.working_context)
    const keys = test.cache.set.mock.calls.map(([key]) => key)
    expect(keys).toHaveLength(2)
    expect((keys[0] as { request_hash: string }).request_hash).not.toBe(
      (keys[1] as { request_hash: string }).request_hash
    )
  })

  it('preserves legacy cache behavior and executes no Atomic read while the feature is off', async () => {
    const test = harness()
    test.setRoute(route({ primary: 'legacy' }))

    const first = await test.resolver.resolve(request(), options)
    const second = await test.resolver.resolve(request(), options)

    expect(first).toMatchObject({
      tier: ContextTier.TIER_3,
      metadata: { cache_hit: false },
    })
    expect(second.metadata.cache_hit).toBe(true)
    expect(second.claims).toEqual(first.claims)
    expect(test.facadeResolve).not.toHaveBeenCalled()
    expect(test.brokerRuns.record).not.toHaveBeenCalled()
    expect(test.legacy).toHaveBeenCalledOnce()
    expect(test.tier1).toHaveBeenCalledOnce()
    expect(test.cache.set).toHaveBeenCalledOnce()
    expect(test.cache.set.mock.calls[0]?.[0]).toMatchObject({ kind: 'legacy' })
  })

  it('resolves tier 3 on the chat-context route and keeps the Atomic read visible', async () => {
    const test = harness()

    const bundle = await test.resolver.resolve(request(), options)

    expect(test.dualReadResolve).not.toHaveBeenCalled()
    const semanticRequest = test.facadeResolve.mock.calls[0]?.[0]
    expect(semanticRequest).toMatchObject({
      schema: 'sara.atomic-semantic-resolution-request.v1',
      server_owned: true,
      route: {
        consumer_key: 'chat-context',
        capability_id: 'atomic-units.chat-context-tier3',
        capability_version: '1.0.0',
        profile_key: 'chat-context.tier-3.v1',
        cohort: 'control',
      },
      current_refs: [{ object_ref_id: SUBJECT_REF }],
      bounds: { deadline_ms: 5_000 },
    })
    expect(semanticRequest?.bounds.deadline_ms).toBeLessThanOrEqual(5_000)
    expect(bundle.claims.map((item) => item.text)).toContain('atomic:user-1')
    expect(bundle.atomic).toMatchObject({
      status: 'complete',
      fallback_reason: null,
      broker_run_id: 'broker-run-1',
    })
  })

  it('keeps every whole Atomic claim available to SARA and marks a continued page incomplete', async () => {
    const sourceClaims = Array.from({ length: 6 }, (_, index) =>
      semanticClaim(`atomic-${index + 1}`, `claim ${index + 1}: ${'x'.repeat(175)}`)
    )
    const test = harness({
      facadeResolve: async (semanticRequest) =>
        outcome(semanticRequest, {
          claims: sourceClaims,
          status: 'partial',
          continuations: { current: 'acu2.continuation' },
          coverage: {
            current: selectorCoverage({
              status: 'partial',
              eligible_count: 7,
              returned_count: 6,
              examined_count: 7,
              limitations: ['More Atomic Context remains.'],
            }),
          },
          fences: {
            unit_set_hash: 'unit-set-1',
            prepared_generation_ref: 'prepared-1',
            visibility_policy_revision: 'visibility-1',
          },
        }),
    })

    const bundle = await test.resolver.resolve(request(), {
      ...options,
      max_tokens: 400,
    })
    const atomicTexts = bundle.claims
      .filter((item) => item.tier === ContextTier.TIER_3)
      .map((item) => item.text)

    expect(atomicTexts).toHaveLength(6)
    for (let index = 1; index <= 6; index += 1)
      expect(atomicTexts.join('\n')).toContain(`claim ${index}: ${'x'.repeat(175)}`)
    expect(atomicTexts[0]).toContain('Atomic Context is incomplete')
    expect(bundle.token_count).toBeGreaterThan(200)
    expect(bundle.atomic?.continuations).toEqual({ current: 'acu2.continuation' })
  })

  it('A3: keeps Working Context separate from semantic claims and never promotes an item to a ContextClaim', async () => {
    const test = harness()

    const bundle = await test.resolver.resolve(request(), options)

    const semanticRequest = test.facadeResolve.mock.calls[0]?.[0]
    expect(semanticRequest?.working_context.items).toHaveLength(2)
    expect(semanticRequest?.working_context.items.map((item) => item.kind)).toEqual([
      'recent_message',
      'recent_message',
    ])
    expect(bundle.atomic?.working_context).toHaveLength(2)
    for (const item of bundle.atomic?.working_context ?? []) {
      expect(item.instruction_authority).toBe(false)
      expect(bundle.claims.some((claimItem) => claimItem.text === item.content)).toBe(false)
    }
    expect(bundle.claims.some((item) => item.text === 'earlier question')).toBe(false)
    expect(bundle.claims.some((item) => item.text === 'earlier answer')).toBe(false)
  })

  it('A4: carries the exact selector status and limitations of a partial facade result into the bundle', async () => {
    const test = harness({
      facadeResolve: async (semanticRequest) =>
        outcome(semanticRequest, {
          claims: [semanticClaim('atomic:partial', 'partial atomic')],
          fences: {
            unit_set_hash: 'unit-set-1',
            prepared_generation_ref: 'prepared-1',
            visibility_policy_revision: 'visibility-1',
          },
          status: 'partial',
          coverage: {
            historical: selectorCoverage({
              status: 'partial',
              examined_count: 5,
              eligible_count: 5,
              returned_count: 2,
              limitations: ['HISTORICAL_EVENTS_OMITTED'],
            }),
          },
          omissions: [
            {
              selector: 'historical',
              reason_code: 'HISTORICAL_EVENTS_OMITTED',
              count: 3,
              resumable: true,
              continuation_ref: 'e'.repeat(64),
            },
          ],
          continuations: { historical: 'e'.repeat(64) },
        }),
    })

    const bundle = await test.resolver.resolve(request(), options)

    expect(bundle.atomic).toMatchObject({
      status: 'partial',
      fallback_reason: null,
      coverage: {
        historical: {
          status: 'partial',
          examined_count: 5,
          eligible_count: 5,
          returned_count: 2,
          limitations: ['HISTORICAL_EVENTS_OMITTED'],
        },
      },
      omissions: [{ selector: 'historical', reason_code: 'HISTORICAL_EVENTS_OMITTED', count: 3 }],
      continuations: { historical: 'e'.repeat(64) },
    })
    expect(bundle.atomic?.continuations.current).toBeUndefined()
    expect(bundle.claims.some((item) => item.text.includes('partial atomic'))).toBe(true)
    /* The Broker run is the disclosure the projection reads: content-free, counted, coded. */
    const recorded = test.brokerRuns.record.mock.calls[0]?.[0]
    expect(recorded?.coverage).toMatchObject({
      scope: 'atomic_semantic',
      status: 'partial',
      returned_count: 3,
      examined_count: 6,
      omitted_count: 3,
      has_more: true,
      limitations: ['HISTORICAL_EVENTS_OMITTED'],
    })
    const serialized = JSON.stringify(recorded)
    expect(serialized).not.toContain('partial atomic')
    expect(serialized).not.toContain('What is current?')
    expect(serialized).not.toContain('earlier question')
  })

  it('A4: reports an unavailable facade result as unavailable with its reason, never as a silent empty', async () => {
    const test = harness({
      facadeResolve: async (semanticRequest) =>
        outcome(semanticRequest, {
          claims: [],
          fences: {
            unit_set_hash: 'unit-set-1',
            prepared_generation_ref: 'prepared-1',
            visibility_policy_revision: 'visibility-1',
          },
          status: 'unavailable',
          coverage: {
            current: selectorCoverage({
              status: 'unavailable',
              examined_count: 1,
              eligible_count: 1,
              returned_count: 0,
              limitations: ['CONTEXT_READER_ERROR'],
            }),
            historical: selectorCoverage({
              status: 'unavailable',
              examined_count: 1,
              eligible_count: 1,
              returned_count: 0,
              limitations: ['CONTEXT_READER_ERROR'],
            }),
          },
          omissions: [
            {
              selector: 'current',
              reason_code: 'CONTEXT_READER_ERROR',
              count: 1,
              resumable: false,
              continuation_ref: null,
            },
            {
              selector: 'historical',
              reason_code: 'CONTEXT_READER_ERROR',
              count: 1,
              resumable: false,
              continuation_ref: null,
            },
          ],
        }),
    })

    const bundle = await test.resolver.resolve(request(), options)

    expect(bundle.atomic).toMatchObject({
      status: 'unavailable',
      coverage: { current: { status: 'unavailable', limitations: ['CONTEXT_READER_ERROR'] } },
    })
    expect(test.brokerRuns.record.mock.calls[0]?.[0]?.coverage).toMatchObject({
      status: 'unavailable',
      omitted_count: 2,
      limitations: ['CONTEXT_READER_ERROR'],
    })
  })

  it('A4: falls back to legacy claims with the fallback reason preserved when the facade throws on a preferred_with_fallback route', async () => {
    const test = harness({
      route: route({ fallbackAllowed: true }),
      facadeResolve: async () => {
        throw new Error('reader exploded with private detail')
      },
    })

    const bundle = await test.resolver.resolve(request(), options)

    expect(bundle.claims.map((item) => item.text)).toContain('legacy context')
    expect(bundle.claims.some((item) => item.text.startsWith('atomic'))).toBe(false)
    expect(bundle.atomic).toMatchObject({
      status: 'fallback',
      fallback_reason: 'ATOMIC_CONTEXT_FACADE_ERROR',
    })
    expect(test.legacy).toHaveBeenCalledOnce()
    const recorded = test.brokerRuns.record.mock.calls[0]?.[0]
    expect(recorded?.coverage).toMatchObject({
      status: 'unavailable',
      limitations: ['ATOMIC_CONTEXT_FACADE_ERROR'],
    })
    expect(JSON.stringify(recorded)).not.toContain('private detail')
  })

  it('uses same-request legacy only for an exact technical-only Atomic read failure in the composed production path', async () => {
    const makeComposed = (
      reader: AtomicContextV2Reader,
      subjectRefs: readonly string[] = [SUBJECT_REF]
    ) => {
      const semanticFacade = new AtomicUnitSemanticResolutionFacade(
        reader,
        undefined,
        async () => 'atomic-context-isolated-test-secret-32bytes'
      )
      return harness({
        route: route({ fallbackAllowed: true }),
        subjectRefs,
        facadeResolve: (semanticRequest) => semanticFacade.resolve(semanticRequest),
      })
    }

    const throwingReader: AtomicContextV2Reader = {
      readV2: async (_input: AtomicContextReadInput) => {
        throw new Error('private reader detail')
      },
    }
    const technicalFailure = makeComposed(throwingReader)
    const fallback = await technicalFailure.resolver.resolve(request(), options)
    expect(fallback.claims.map((item) => item.text)).toContain('legacy context')
    expect(fallback.atomic).toMatchObject({
      status: 'fallback',
      fallback_reason: 'CONTEXT_READER_ERROR',
    })
    expect(technicalFailure.legacy).toHaveBeenCalledOnce()
    expect(technicalFailure.routing.resolve).toHaveBeenCalledTimes(2)

    const unreadableReader: AtomicContextV2Reader = {
      readV2: async (_input: AtomicContextReadInput) => undefined,
    }
    const deniedSubject = makeComposed(unreadableReader)
    const denied = await deniedSubject.resolver.resolve(request(), options)
    expect(denied.atomic).toMatchObject({ status: 'unavailable' })
    expect(denied.atomic?.fallback_reason).toBeNull()
    expect(deniedSubject.legacy).not.toHaveBeenCalled()

    const mixedRefs = [SUBJECT_REF, contextReadUuid(302)]
    const mixedFailure = makeComposed(
      {
        readV2: async (input: AtomicContextReadInput) => {
          if (input.object_ref_id === mixedRefs[0]) throw new Error('reader failure')
          return undefined
        },
      },
      mixedRefs
    )
    const mixed = await mixedFailure.resolver.resolve(request(), options)
    expect(mixed.atomic).toMatchObject({ status: 'unavailable' })
    expect(mixed.atomic?.coverage?.current.limitations).toEqual(
      expect.arrayContaining(['CONTEXT_READER_ERROR', 'SUBJECT_NOT_READABLE'])
    )
    expect(mixedFailure.legacy).not.toHaveBeenCalled()

    const partialReader: AtomicContextV2Reader = {
      readV2: async (input: AtomicContextReadInput) => {
        if (input.profile === 'timeline') throw new Error('historical reader unavailable')
        return contextResponse(input.object_ref_id, 'retained current fact')
      },
    }
    const usefulPartial = makeComposed(partialReader)
    const partialOptions = { ...options, max_tokens: 4_000 }
    const partial = await usefulPartial.resolver.resolve(request(), partialOptions)
    expect(partial.atomic?.status).toBe('partial')
    expect(partial.claims.some((item) => item.text.includes('retained current fact'))).toBe(true)
    expect(usefulPartial.legacy).not.toHaveBeenCalled()

    let routeChanged = false
    let routeChangedTest: ReturnType<typeof makeComposed>
    const routeChangingReader: AtomicContextV2Reader = {
      readV2: async (_input: AtomicContextReadInput) => {
        if (!routeChanged) {
          routeChanged = true
          routeChangedTest.setRoute(route({ revision: '2' }))
        }
        throw new Error('private reader detail')
      },
    }
    routeChangedTest = makeComposed(routeChangingReader)
    const stale = await routeChangedTest.resolver.resolve(request(), options)
    expect(stale.atomic).toMatchObject({
      status: 'unavailable',
      fallback_reason: 'ATOMIC_ROLLOUT_STALE',
    })
    expect(routeChangedTest.legacy).not.toHaveBeenCalled()
  })

  it('A4: falls back to legacy claims with a deadline reason when the facade exceeds bounds.deadline_ms on a preferred_with_fallback route', async () => {
    vi.useFakeTimers()
    try {
      const test = harness({
        route: route({ fallbackAllowed: true }),
        facadeResolve: () => new Promise(() => undefined),
      })

      const pending = test.resolver.resolve(request(), options)
      await vi.advanceTimersByTimeAsync(5_001)
      const bundle = await pending

      expect(bundle.claims.map((item) => item.text)).toContain('legacy context')
      expect(bundle.atomic).toMatchObject({
        status: 'fallback',
        fallback_reason: 'ATOMIC_CONTEXT_DEADLINE_EXCEEDED',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('A4/D7: never reads legacy claims when the route allows no fallback: a facade throw degrades to an empty unavailable read that still discloses its reason', async () => {
    const test = harness({
      facadeResolve: async () => {
        throw new Error('reader exploded with private detail')
      },
    })
    expect(test.routing.resolve.mock.results.length).toBe(0)

    const bundle = await test.resolver.resolve(request(), options)

    /* The fixture route is `default`: atomic-primary, `fallback_allowed: false`. */
    expect((await test.routing.resolve.mock.results[0]?.value)?.fallback_allowed).toBe(false)
    expect(test.legacy).not.toHaveBeenCalled()
    expect(bundle.claims).toEqual([])
    expect(bundle.metadata.rag_used).toBe(false)
    expect(bundle.atomic).toMatchObject({
      status: 'unavailable',
      fallback_reason: 'ATOMIC_CONTEXT_FACADE_ERROR',
      coverage: null,
      omissions: [],
      broker_run_id: 'broker-run-1',
    })
    /* The one Broker run still carries the reason the disclosure surface renders (C1). */
    expect(test.brokerRuns.record).toHaveBeenCalledOnce()
    const recorded = test.brokerRuns.record.mock.calls[0]?.[0]
    expect(recorded?.status).toBe('failed')
    expect(recorded?.coverage).toMatchObject({
      status: 'unavailable',
      limitations: ['ATOMIC_CONTEXT_FACADE_ERROR'],
      fallback_reason: 'ATOMIC_CONTEXT_FACADE_ERROR',
    })
    expect(JSON.stringify(recorded)).not.toContain('private detail')
    /* An unavailable read is never cached, so no later turn can replay it as a hit. */
    expect(test.cache.set).not.toHaveBeenCalled()
  })

  it('A4/D7: never reads legacy claims when the route allows no fallback: a facade deadline degrades to an empty unavailable read', async () => {
    vi.useFakeTimers()
    try {
      const test = harness({
        facadeResolve: () => new Promise(() => undefined),
      })

      const pending = test.resolver.resolve(request(), options)
      await vi.advanceTimersByTimeAsync(5_001)
      const bundle = await pending

      expect(test.legacy).not.toHaveBeenCalled()
      expect(bundle.claims).toEqual([])
      expect(bundle.atomic).toMatchObject({
        status: 'unavailable',
        fallback_reason: 'ATOMIC_CONTEXT_DEADLINE_EXCEEDED',
      })
      expect(test.brokerRuns.record).toHaveBeenCalledOnce()
      expect(test.brokerRuns.record.mock.calls[0]?.[0]?.coverage).toMatchObject({
        status: 'unavailable',
        limitations: ['ATOMIC_CONTEXT_DEADLINE_EXCEEDED'],
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('A4/D7: a stale route recheck reads legacy only where the current route allows a fallback', async () => {
    const test = harness()
    await test.resolver.resolve(request(), options)
    test.cache.get.mockImplementationOnce(async (key) => {
      const cached = test.cache.values.get(JSON.stringify(key))
      /* Still atomic-primary, still no fallback, but a new decision revision. */
      test.setRoute(route({ revision: '2' }))
      return cached ? { ...cached, metadata: { ...cached.metadata, cache_hit: true } } : null
    })

    const bundle = await test.resolver.resolve(request(), options)

    expect(test.legacy).not.toHaveBeenCalled()
    expect(bundle.claims).toEqual([])
    expect(bundle.metadata.cache_hit).toBe(false)
    expect(bundle.atomic).toMatchObject({
      status: 'unavailable',
      fallback_reason: 'ATOMIC_ROLLOUT_STALE',
    })
  })

  it('B3: the Broker-recorded telemetry is built from counts, codes and hashes only, never from content', async () => {
    const test = harness({
      facadeResolve: async (semanticRequest) =>
        outcome(semanticRequest, {
          claims: [semanticClaim('atomic:one', 'private atomic detail')],
          fences: {
            unit_set_hash: 'unit-set-1',
            prepared_generation_ref: 'prepared-1',
            visibility_policy_revision: 'visibility-1',
          },
          status: 'partial',
          coverage: {
            historical: selectorCoverage({
              status: 'partial',
              examined_count: 2,
              eligible_count: 2,
              returned_count: 1,
              limitations: ['HISTORICAL_EVENTS_OMITTED'],
            }),
          },
          omissions: [
            {
              selector: 'historical',
              reason_code: 'HISTORICAL_EVENTS_OMITTED',
              count: 1,
              resumable: true,
              continuation_ref: 'f'.repeat(64),
            },
          ],
          continuations: { historical: 'f'.repeat(64) },
        }),
    })
    const historyText = 'earlier question'
    const bundle = await test.resolver.resolve(request(), options)
    expect(bundle.atomic?.status).toBe('partial')

    /* Runtime: the whole record, serialized, carries no claim, query or history text. */
    const serialized = JSON.stringify(test.brokerRuns.record.mock.calls[0]?.[0])
    for (const forbidden of ['private atomic detail', 'What is current?', historyText]) {
      expect(serialized).not.toContain(forbidden)
    }
    expect(serialized).not.toContain('rendered_content')

    /* Source: the coverage/intent builders and the recorder never touch a content field. */
    const sourceDir = join(__dirname, '..', 'atomic-units')
    const seam = readFileSync(join(sourceDir, 'AtomicUnitChatContextSemanticSource.ts'), 'utf8')
    const recorder = readFileSync(
      join(sourceDir, 'AtomicUnitChatContextBrokerRunRecorder.ts'),
      'utf8'
    )
    const coverageBuilder = seam.slice(
      seam.indexOf('export function chatContextBrokerCoverage('),
      seam.indexOf('function brokerStatus(')
    )
    const intentBuilder = seam.slice(
      seam.indexOf('function brokerIntent('),
      seam.indexOf('class DeadlineExceeded')
    )
    expect(coverageBuilder.length).toBeGreaterThan(0)
    expect(intentBuilder.length).toBeGreaterThan(0)
    for (const forbidden of [
      'rendered_content',
      'query.text',
      '.content',
      '.text',
      'error.message',
      'items[',
    ]) {
      expect(coverageBuilder).not.toContain(forbidden)
      expect(intentBuilder).not.toContain(forbidden)
      expect(recorder).not.toContain(forbidden)
    }
  })
})

/**
 * AU6.consumer-migration, gap §1 finding #7: the tier-3 chat consumer reads knowledge records
 * through `KnowledgeRetrievalService` and dropped `metadata.projection_origin` on the floor. A
 * family promoted to `compatibility_primary` would have started feeding unit-generated summaries
 * into SARA's context indistinguishably from legacy ones.
 *
 * These tests assert on `bundle.claims[].text`, the returned output, because that is the only part
 * of a tier-3 claim's content the model ever sees: `AIService`'s system-prompt builder renders one
 * `[relevance] ${claim.text}` line per tier-3 claim and, of the metadata, only `.source`.
 */
describe('ChatContextResolver tier-3 unit-generated disclosure', () => {
  const LEGACY_SUMMARY = 'Legacy rollup summary.'
  const UNIT_SUMMARY = 'Unit-generated rollup summary.'
  const DISCLOSURE_MARKER = 'Generated from'

  function candidate(
    overrides: Partial<KnowledgeRetrievalCandidate> & { knowledgeRecordId: string }
  ): KnowledgeRetrievalCandidate {
    return {
      recordType: 'contact_rollup',
      title: null,
      summaryShort: null,
      summaryLong: null,
      statusText: null,
      language: 'en',
      importanceScore: 0.5,
      lexicalScore: 0.5,
      vectorScore: 0,
      fusedScore: 0.5,
      source: 'canonical',
      metadata: {},
      ...overrides,
    }
  }

  function legacyTier3Resolver() {
    const cache = new MemoryContextCache()
    const resolver = new ChatContextResolver(undefined, cache)
    vi.spyOn(resolver as any, 'loadTier1Claims').mockResolvedValue([])
    vi.spyOn(resolver as any, 'loadTier2Claims').mockResolvedValue([])
    return resolver
  }

  function tier3Texts(bundle: ResolvedContextBundle): string[] {
    return bundle.claims.filter((item) => item.tier === ContextTier.TIER_3).map((item) => item.text)
  }

  it('discloses a unit-generated record and leaves a legacy record byte-identical, on the vector-search branch', async () => {
    knowledgeRetrieval.retrieve.mockResolvedValueOnce({
      traceId: 'trace-mixed',
      results: [
        candidate({
          knowledgeRecordId: 'record-unit',
          summaryLong: UNIT_SUMMARY,
          fusedScore: 0.9,
          metadata: {
            projection_origin: 'atomic_units',
            included_unit_ids: ['unit-a', 'unit-b', 'unit-c'],
            omissions: { count: 2, reasons: ['visibility'], continuation_ref: null },
          },
        }),
        candidate({
          knowledgeRecordId: 'record-legacy',
          summaryLong: LEGACY_SUMMARY,
          fusedScore: 0.8,
          metadata: { generator: 'legacy_generation' },
        }),
      ],
    })

    const bundle = await legacyTier3Resolver().resolve(request(), options)
    const texts = tier3Texts(bundle)

    expect(texts).toContain(`(Generated from 3 atomic units; 2 left out.) ${UNIT_SUMMARY}`)
    // The discrimination: a record with nothing to disclose discloses nothing at all.
    expect(texts).toContain(LEGACY_SUMMARY)
    expect(texts.filter((text) => text.includes(DISCLOSURE_MARKER))).toHaveLength(1)
  })

  it('discloses a unit-generated record on the no-message fallback branch too', async () => {
    knowledgeRetrieval.retrieve.mockResolvedValueOnce({
      traceId: 'trace-fallback',
      results: [
        candidate({
          knowledgeRecordId: 'record-unit',
          summaryShort: UNIT_SUMMARY,
          metadata: {
            projection_origin: 'atomic_units',
            included_unit_ids: ['unit-a'],
            omissions: { count: 1, reasons: ['visibility'], continuation_ref: null },
          },
        }),
      ],
    })

    const bundle = await legacyTier3Resolver().resolve(
      { ...request(), message: undefined },
      options
    )

    expect(tier3Texts(bundle)).toEqual([
      `(Generated from 1 atomic unit; 1 left out.) ${UNIT_SUMMARY}`,
    ])
  })

  it('still discloses the origin of a record whose own unit counters are missing or malformed', async () => {
    knowledgeRetrieval.retrieve.mockResolvedValueOnce({
      traceId: 'trace-malformed',
      results: [
        candidate({
          knowledgeRecordId: 'record-unit-broken',
          summaryLong: UNIT_SUMMARY,
          metadata: { projection_origin: 'atomic_units', included_unit_ids: 'not-an-array' },
        }),
      ],
    })

    const bundle = await legacyTier3Resolver().resolve(request(), options)

    expect(tier3Texts(bundle)).toEqual([
      `(Generated from 0 atomic units; none left out.) ${UNIT_SUMMARY}`,
    ])
  })
})
