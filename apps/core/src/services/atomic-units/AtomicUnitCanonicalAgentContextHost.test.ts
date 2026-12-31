import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'
const threadAccess = vi.hoisted(() => ({ member: true, readable: true }))
const knowledgeLifecycle = vi.hoisted(() => ({
  beginKnowledgeSupplement: vi.fn(),
  readKnowledgeSupplementContext: vi.fn(),
  retainKnowledgeContinuation: vi.fn(),
}))
vi.mock('../chat/ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class {
  beginKnowledgeSupplement = knowledgeLifecycle.beginKnowledgeSupplement
  readKnowledgeSupplementContext = knowledgeLifecycle.readKnowledgeSupplementContext
  retainKnowledgeContinuation = knowledgeLifecycle.retainKnowledgeContinuation
} }))
vi.mock('../TenantAccessService', async importOriginal => ({
  ...await importOriginal<typeof import('../TenantAccessService')>(),
  TenantAccessService: class {
    async resolveTenantContextForRead(input: { requestedTenantId: string }) {
      if (!threadAccess.member) throw new Error('membership denied')
      return { tenantId: input.requestedTenantId }
    }
  },
}))
vi.mock('../ChatService', () => ({ ChatService: class { async getThreadById() { return threadAccess.readable ? { is_archived: false } : null } } }))
vi.mock('../CalDavClient', () => ({
  CalDavClient: class { constructor() { throw new Error('Calendar transport is outside this knowledge test') } },
  CalDavError: class extends Error {},
}))
vi.mock('../CalDavCalendarSync', () => ({
  CalDavCalendarSync: class { constructor() { throw new Error('Calendar sync is outside this knowledge test') } },
}))
beforeEach(() => { threadAccess.member = true; threadAccess.readable = true })
import * as contextModule from './AtomicContextService'
vi.mock('../../config/env', async () => ({
  ...await import('../../config/env-loader'),
  env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }),
}))
import { getCanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import { enforceRegisteredCanonicalAgentToolResultBudget } from '../../ai-employees/canonical/runtime/toolResultBudget'
import { createChatKnowledgeSupplement } from '../chat/ChatKnowledgeSupplement'
import {
  buildInternalReadResult,
  SaraAtomicContextReadInternalExecutor,
  SARA_ATOMIC_CONTEXT_RESOURCE,
} from '../../toolbroker/internal/InternalCapabilityExecutors'
import type { ToolBrokerIntent } from '../../toolbroker/types'

import {
  AtomicUnitCanonicalAgentContextHost,
  containsChatKnowledgeDisclosure,
  readChatKnowledgeDisclosure,
  semanticResultToCanonicalAgentContext,
  toCanonicalAgentAtomicContext,
} from './AtomicUnitCanonicalAgentContextHost'
import { canonicalAgentInjectionCoverage } from './AtomicUnitCanonicalAgentInjectionDisclosure'
import { AtomicUnitChatContextSemanticSource } from './AtomicUnitChatContextSemanticSource'
import type {
  AtomicSemanticClaim,
  AtomicSemanticResolutionRequest,
} from './AtomicUnitSemanticResolutionContracts'
import { AtomicSemanticContinuationMismatchError } from './AtomicUnitSemanticResolutionContracts'
import type {
  AtomicSemanticResolutionResult,
  AtomicUnitSemanticResolutionOutcome,
} from './AtomicUnitSemanticResolutionFacade'
import { AtomicUnitSemanticResolutionContractError } from './AtomicUnitSemanticResolutionFacade'
import { AtomicUnitCanonicalAgentContextInjectionService } from './AtomicUnitCanonicalAgentContextInjectionService'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from './AtomicUnitRolloutService'
import type { AtomicContextResponseV2 } from './AtomicContextService'

const subjectId = '10000000-0000-4000-8000-000000000003'

function route() {
  return {
    schema: 'sara.atomic-unit-consumer-route.v1' as const,
    tenant_id: 'tenant-1',
    cell: {
      cell_id: 'au5.c11.canonical-agent-context.v1',
      consumer_key: 'canonical-agent.context-builder',
      object_family: 'chat-context-subject',
      profile_key: 'canonical-agent.atomic-context.v1',
      label_key: 'atomic-unit.canonical-agent-context',
      source_class: 'current-policy-visible-lineage',
      capability_id: 'atomic-units.canonical-agent-context',
      capability_version: '1.0.0',
    },
    cohort: 'canary' as const,
    primary_read: 'atomic' as const,
    shadow_read_enabled: false,
    fallback_allowed: true,
    rollout: {
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      tenant_id: 'tenant-1',
      capability_id: 'atomic-units.canonical-agent-context',
      capability_version: '1.0.0',
      stage: 'canary_read' as const,
      enabled: true,
      shadow_evaluation_enabled: false,
      fixture_evaluation_enabled: false,
      consumer_read_enabled: true,
      fallback_allowed: true,
      emergency_disabled: false,
      decision_id: 'decision-1',
      decision_revision: '1',
      scorecard_id: 'scorecard-1',
      scorecard_input_hash: 'hash-1',
      state: 'decision_applied' as const,
      reason: 'test route',
    },
  }
}

function contextResponse(): AtomicContextResponseV2 {
  return {
    schema: 'sara.atomic-context-result.v2',
    status: 'success',
    subject_refs: [{ object_ref_id: subjectId, object_type: 'chat_thread', object_id: 'thread-1' }],
    current: { units: [], contradictions: [] },
    events: [],
    coverage: {
      status: 'complete',
      scanned_head_count: 0,
      returned_head_count: 0,
      current_unit_count: 0,
      contradiction_count: 0,
      evidence_ref_count: 0,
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
      latest_head_updated_at: null,
      oldest_source_observed_at: null,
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
    unit_set_hash: 'a'.repeat(64),
    prepared_generation: {
      state: 'current',
      generation_ref: 'b'.repeat(64),
      latest_generation_number: 1,
      requirements: [],
      omitted_count: 0,
    },
    limitations: [],
  }
}

function fakeDb(
  threadRef: () => { id: string; deleted_at?: Date | null; no_ai_usage?: boolean } | null =
    () => ({ id: subjectId, deleted_at: null, no_ai_usage: false }),
  unitHead: () => { id: string } | null = () => ({ id: subjectId })
) {
  interface QueryStub {
    selectFrom(...args: unknown[]): QueryStub
    select(...args: unknown[]): QueryStub
    where(...args: unknown[]): QueryStub
    executeTakeFirst(): Promise<{ id: string } | null>
  }

  let table = 'object_ref'
  const query: QueryStub = {
    selectFrom: vi.fn((name: string) => { table = name; return query }),
    select: vi.fn(() => query),
    where: vi.fn(() => query),
    executeTakeFirst: vi.fn(async () => table === 'object_ref' ? threadRef() : unitHead()),
  }
  return { ...query, isTransaction: true } as never
}

function semanticClaim(
  claimId: string,
  currentState: AtomicSemanticClaim['current_state'],
  text: string
): AtomicSemanticClaim {
  return {
    claim_id: claimId,
    rendered_content: text,
    unit_ref: claimId,
    subject_ref: subjectId,
    label: { key: 'chat.user_correction', schema_version: 1 },
    semantic_identity: {
      semantic_fingerprint: 'c'.repeat(64),
      canonical_meaning_hash: 'd'.repeat(64),
      cardinality_key: null,
    },
    source_refs: [
      {
        ref: '2'.repeat(64),
        kind: 'source',
        object_ref: subjectId,
        source_hash: '1'.repeat(64),
        version: '1',
      },
    ],
    evidence_refs: [
      {
        ref: '4'.repeat(64),
        kind: 'evidence',
        object_ref: subjectId,
        source_hash: '3'.repeat(64),
        version: '1',
      },
    ],
    source_set_hash: 'e'.repeat(64),
    evidence_set_hash: 'f'.repeat(64),
    authority_class: 'user_explicit',
    derivation_type: 'stored_assertion',
    observer_ref: null,
    current_state: currentState,
    selection_origins: ['exact'],
    ranking_score: null,
    limitations: [],
    instruction_authority: false,
  }
}

function semanticResult(
  claims: AtomicSemanticClaim[],
  overrides: Partial<AtomicSemanticResolutionResult> = {}
): AtomicSemanticResolutionResult {
  const disabled = {
    status: 'disabled' as const,
    examined_count: 0,
    eligible_count: 0,
    returned_count: 0,
    limitations: [],
  }
  const currentCount = claims.filter((claim) => claim.current_state === 'current').length
  const historicalCount = claims.filter((claim) => claim.current_state === 'historical').length
  return {
    schema: 'sara.atomic-semantic-resolution-result.v1',
    status: 'complete',
    coverage: {
      current: {
        status: 'complete',
        examined_count: currentCount,
        eligible_count: currentCount,
        returned_count: currentCount,
        limitations: [],
      },
      historical: {
        status: 'complete',
        examined_count: historicalCount,
        eligible_count: historicalCount,
        returned_count: historicalCount,
        limitations: [],
      },
      relationships: disabled,
      vector: disabled,
      evidence: disabled,
    },
    omissions: [],
    continuations: {},
    fences: {
      route_revision: 'route-1',
      visibility_policy_revision: 'visibility-1',
      unit_set_hash: 'a'.repeat(64),
      prepared_generation_ref: 'b'.repeat(64),
      representation_revision: null,
    },
    trace_ref: 'trace-1',
    working_context: {
      schema: 'sara.working-context.v1',
      items: [],
      omissions: { total_count: 0, reason_codes: [] },
    },
    semantic_claims: claims,
    contradictions: [],
    ...overrides,
  }
}

describe('AtomicUnitCanonicalAgentContextHost', () => {
  it('the registered chat read recovers every UTF-8 fragment of an oversized omitted statement', async () => {
    const statement = `original-start ${'Ä🙂'.repeat(24_000)} original-whole-tail`
    expect(Buffer.byteLength(statement, 'utf8')).toBeGreaterThan(65_536)
    const claim = semanticClaim('opaque-claim-not-a-uuid', 'current', statement)
    const outcome: AtomicUnitSemanticResolutionOutcome = {
      working_context: {
        schema: 'sara.working-context.v1',
        items: [],
        omissions: { total_count: 0, reason_codes: [] },
      },
      result: semanticResult([claim]),
    }
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const semantic = new AtomicUnitChatContextSemanticSource({
      routing,
      facade: { resolve: vi.fn(async () => outcome) },
    })
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb(),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService(routing)
    )
    const injection = await host.load({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      prompt_budget_chars: 100_000,
    })
    const receipt = injection.items.find((item) => item.kind === 'coverage')
    expect(receipt).toBeDefined()
    expect(JSON.stringify(injection.items).length).toBeLessThanOrEqual(
      injection.prompt_budget_cap_chars
    )
    const recoveryRef = JSON.parse(receipt!.content).prompt_budget_omissions
      .claim_recovery_ref as string
    const schema = getCanonicalAgentToolRegistryEntry('connected_system_read').schema
    const executor = new SaraAtomicContextReadInternalExecutor(async () => ({
      execute: vi.fn(),
      recoverClaimCollection: async (input) => {
        if (input.agent_session_run_id !== 'current-run') return null
        const recovered = await host.recoverClaimCollection({
          tenant_id: input.tenant_id,
          user_id: input.user_id,
          chat_thread_id: 'thread-1',
          cohort: 'canary',
          recovery_ref: input.recovery_ref,
        })
        return recovered ? { subject_ref: subjectId, ...recovered } : null
      },
    }))
    let pageRef: string | null = recoveryRef
    let reconstructed = ''
    let pages = 0
    do {
      const parsed = schema.parse({
        operation: 'read',
        capability_id: 'atomic-context.read',
        entity: 'object',
        mode: 'read',
        result_level: 'preview',
        record_ref: pageRef,
        coverage_goal: 'bounded',
      })
      const intent = executor.validateIntent(parsed as ToolBrokerIntent)
      const execution = await executor.execute({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        agentSessionRunId: 'current-run',
        intent,
        traceId: `recovery-${pages}`,
        signal: new AbortController().signal,
      })
      const normalized = buildInternalReadResult({
        intent,
        execution,
        traceId: `recovery-${pages}`,
        adapter: { id: 'sara.atomic-context', version: '1.0.0' },
        resource: SARA_ATOMIC_CONTEXT_RESOURCE,
      })
      const modelResult = enforceRegisteredCanonicalAgentToolResultBudget(
        'connected_system_read',
        JSON.stringify({
          broker_run_id: `broker-${pages}`,
          trace_id: `recovery-${pages}`,
          capability: {
            id: 'atomic-context.read',
            version: '1.0.0',
            adapter_id: 'sara.atomic-context',
            adapter_version: '1.0.0',
          },
          result: normalized,
          suggested_sources: [],
          tool_broker_session_id: 'session-1',
        })
      )
      expect(JSON.parse(modelResult)).not.toHaveProperty(
        'schema',
        'canonical_agent_tool_result_partial.v1'
      )
      const delivered = JSON.parse(modelResult).result as typeof normalized
      const record = delivered.records[0] as {
        content_fragment: string
        fragment_start: number
        fragment_end: number
        next_record_ref: string | null
      }
      expect(record.fragment_start).toBe(Array.from(reconstructed).length)
      reconstructed += record.content_fragment
      pageRef = record.next_record_ref
      expect(delivered).not.toHaveProperty('continuation.token')
      pages += 1
      expect(pages).toBeLessThan(100)
    } while (pageRef)
    expect(pages).toBeGreaterThan(1)
    expect(reconstructed).toBe(statement)
    expect(reconstructed.endsWith('original-whole-tail')).toBe(true)
    const wrongCursor = `${recoveryRef.slice(0, -64)}${'f'.repeat(64)}.arc1.0.1`
    const wrongIntent = executor.validateIntent(
      schema.parse({
        operation: 'read',
        capability_id: 'atomic-context.read',
        entity: 'object',
        mode: 'read',
        result_level: 'preview',
        record_ref: wrongCursor,
        coverage_goal: 'bounded',
      }) as ToolBrokerIntent
    )
    await expect(
      executor.execute({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        agentSessionRunId: 'current-run',
        intent: wrongIntent,
        traceId: 'wrong-cursor',
        signal: new AbortController().signal,
      })
    ).rejects.toThrow('stale or unauthorized')
  })

  it('recovers fresh claims under the original actor, exact scope and route while legacy receipts stay snapshot-bound', async () => {
    const statement = `opening ${'x'.repeat(13_000)} complete-original-tail`
    const claim = semanticClaim('whole-claim-ref', 'current', statement)
    let currentResult = semanticResult([claim])
    const outcome: AtomicUnitSemanticResolutionOutcome = {
      working_context: {
        schema: 'sara.working-context.v1',
        items: [],
        omissions: { total_count: 0, reason_codes: [] },
      },
      result: currentResult,
    }
    const facadeResolve = vi.fn(async (_request: AtomicSemanticResolutionRequest) => ({
      ...outcome,
      result: currentResult,
    }))
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const semantic = new AtomicUnitChatContextSemanticSource({
      routing,
      facade: { resolve: facadeResolve },
    })
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb(),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService(routing)
    )
    const injection = await host.load({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      prompt_budget_chars: 16_000,
    })
    const receipt = injection.items.find((item) => item.kind === 'coverage')
    const recoveryRef = JSON.parse(receipt!.content).prompt_budget_omissions
      .claim_recovery_ref as string
    expect(recoveryRef).toMatch(/^atomic_claims:k:16000:[a-f0-9]{64}\.sr1\.[A-Za-z0-9_-]+$/)
    expect(JSON.stringify(injection.items).length).toBeLessThanOrEqual(4_000)
    expect(injection.items.some((item) => item.content.includes('complete-original-tail'))).toBe(
      false
    )

    const recovered = await host.recoverClaimCollection({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      recovery_ref: recoveryRef!,
    })
    // Frozen v1 wire contract: old pending receipts still require their exact snapshot.
    const legacyRef = 'atomic_claims:k:16000:' + createHash('sha256').update(JSON.stringify({
      tenant_id: 'tenant-1', chat_thread_id: 'thread-1', subject_ref: subjectId,
      cell_id: route().cell.cell_id, cohort: 'canary', read_max_chars: 16000,
      rollout_decision_revision: route().rollout.decision_revision, fences: currentResult.fences,
      claims: currentResult.semantic_claims.map(claim => ({
        claim_id: claim.claim_id, unit_ref: claim.unit_ref, subject_ref: claim.subject_ref,
        current_state: claim.current_state, rendered_content: claim.rendered_content,
        label: claim.label, semantic_identity: claim.semantic_identity,
        source_refs: claim.source_refs, evidence_refs: claim.evidence_refs,
        source_set_hash: claim.source_set_hash, evidence_set_hash: claim.evidence_set_hash,
      })),
    })).digest('hex')
    expect(recovered?.claims[0]?.rendered_content).toBe(statement)
    expect(recovered?.claims[0]?.rendered_content.endsWith('complete-original-tail')).toBe(true)
    expect(facadeResolve).toHaveBeenCalledTimes(2)
    expect(facadeResolve.mock.calls[1]?.[0]).toMatchObject({
      route: { consumer_key: 'canonical-agent-context', cohort: 'canary' },
      current_refs: [{ object_ref_id: subjectId, selection_reason: 'active_thread' }],
    })
    expect((await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1',
      chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: legacyRef }))?.claims).toEqual([claim])
    const readsBeforeDeniedScope = facadeResolve.mock.calls.length
    expect(await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'other-user',
      chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: recoveryRef })).toBeNull()
    const alteredScope = recoveryRef.replace(/\.sr1\.[A-Za-z0-9_-]+$/, '.sr1.' + Buffer.from(JSON.stringify({
      v: 2, refs: [['10000000-0000-4000-8000-000000000004', 's']],
    })).toString('base64url'))
    expect(await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1',
      chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: alteredScope })).toBeNull()
    routing.resolve.mockResolvedValueOnce({ ...route(), cell: { ...route().cell, capability_version: '2.0.0' } })
    expect(await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1',
      chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: recoveryRef })).toBeNull()
    expect(facadeResolve).toHaveBeenCalledTimes(readsBeforeDeniedScope)
    expect(
      await host.recoverClaimCollection({
        tenant_id: 'tenant-2',
        user_id: 'user-1',
        chat_thread_id: 'thread-1',
        cohort: 'canary',
        recovery_ref: recoveryRef!,
      })
    ).toBeNull()
    expect(
      await host.recoverClaimCollection({
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        chat_thread_id: 'other-thread',
        cohort: 'canary',
        recovery_ref: recoveryRef!,
      })
    ).toBeNull()
    expect(
      await host.recoverClaimCollection({
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        chat_thread_id: 'thread-1',
        cohort: 'control',
        recovery_ref: recoveryRef!,
      })
    ).toBeNull()
    routing.resolve.mockResolvedValueOnce(route()).mockResolvedValueOnce({
      ...route(),
      rollout: { ...route().rollout, decision_revision: '2' },
    })
    expect(
      await host.recoverClaimCollection({
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        chat_thread_id: 'thread-1',
        cohort: 'canary',
        recovery_ref: recoveryRef!,
      })
    ).toBeNull()
    const freshClaim = semanticClaim('newly-ready-claim', 'current', 'newly ready fact')
    currentResult = semanticResult([{ ...claim, rendered_content: `${statement} changed` }, freshClaim], {
      fences: { ...currentResult.fences, unit_set_hash: '9'.repeat(64), prepared_generation_ref: '8'.repeat(64) },
    })
    const fresh = await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1',
      chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: recoveryRef })
    expect(fresh?.claims.map(claim => claim.claim_id)).toEqual([claim.claim_id, freshClaim.claim_id])
    expect(fresh?.claims[0].rendered_content).toBe(`${statement} changed`)
    expect(fresh?.injection.recovery_ref).toBe(recoveryRef)
    expect(fresh?.injection.revalidateDisclosure).toEqual(expect.any(Function))
    expect(fresh?.injection.recordDelivery).toEqual(expect.any(Function))
    expect(await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1',
      chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: legacyRef })).toBeNull()
  })

  it('C2: loads through exactly one facade resolve on the canonical-agent route and never reads the context reader itself', async () => {
    const reader = { read: vi.fn(), readV2: vi.fn() }
    const outcome: AtomicUnitSemanticResolutionOutcome = {
      working_context: {
        schema: 'sara.working-context.v1',
        items: [],
        omissions: { total_count: 0, reason_codes: [] },
      },
      result: semanticResult([
        semanticClaim('30000000-0000-4000-8000-000000000009', 'current', 'Current value.'),
        semanticClaim(
          '30000000-0000-4000-8000-000000000001',
          'historical',
          'Use the corrected value.'
        ),
        semanticClaim(
          '30000000-0000-4000-8000-000000000002',
          'historical',
          'Use the corrected value.'
        ),
      ]),
    }
    const facadeResolve = vi.fn(
      async (
        _request: AtomicSemanticResolutionRequest
      ): Promise<AtomicUnitSemanticResolutionOutcome> => outcome
    )
    const brokerRuns = {
      record: vi.fn(async () => 'broker-run-7'),
      attachAgentSessionRun: vi.fn(async () => undefined),
    }
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const semantic = new AtomicUnitChatContextSemanticSource({
      routing,
      facade: { resolve: facadeResolve },
      brokerRuns,
    })
    const injection = new AtomicUnitCanonicalAgentContextInjectionService(routing)
    const host = new AtomicUnitCanonicalAgentContextHost(fakeDb(), semantic, injection)

    const result = await host.load({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
    })

    expect(reader.readV2).not.toHaveBeenCalled()
    expect(reader.read).not.toHaveBeenCalled()
    expect(facadeResolve).toHaveBeenCalledTimes(1)
    expect(facadeResolve.mock.calls[0]?.[0]).toMatchObject({
      route: {
        consumer_key: 'canonical-agent-context',
        capability_id: 'atomic-units.canonical-agent-context',
        capability_version: '1.0.0',
        profile_key: 'canonical-agent.atomic-context.v1',
        cohort: 'canary',
      },
      current_refs: [{ object_ref_id: subjectId, selection_reason: 'active_thread' }],
    })
    expect(result.enabled).toBe(true)
    expect(result.broker_run_id).toBe('broker-run-7')
    expect(brokerRuns.record).toHaveBeenCalledTimes(1)
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content: expect.stringContaining('historical_event'),
          refs: expect.arrayContaining([
            'atomic_event:30000000-0000-4000-8000-000000000001',
            `evidence:${subjectId}@1#${'4'.repeat(64)}`,
          ]),
        }),
        expect.objectContaining({
          content: expect.stringContaining('Current value.'),
          refs: expect.arrayContaining(['atomic_unit:30000000-0000-4000-8000-000000000009']),
        }),
      ])
    )
    expect(result.items.filter((item) => item.content.includes('historical_event'))).toHaveLength(2)
  })

  it('C2: the host source never calls readV2 or read on a context reader', () => {
    const source = readFileSync(join(__dirname, 'AtomicUnitCanonicalAgentContextHost.ts'), 'utf8')
    expect(source).not.toMatch(/\breadV2\(/)
    expect(source).not.toMatch(/\.read\(/)
    expect(source).toContain('resolveSemantic(')
  })

  it('attaches the Broker run to the agent run once the run row exists', async () => {
    const brokerRuns = {
      record: vi.fn(async () => 'broker-run-7'),
      attachAgentSessionRun: vi.fn(async () => undefined),
    }
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const semantic = new AtomicUnitChatContextSemanticSource({
      routing,
      facade: { resolve: vi.fn() },
      brokerRuns,
    })
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb(),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService(routing)
    )

    await host.attachAgentSessionRun({
      tenant_id: 'tenant-1',
      broker_run_id: 'broker-run-7',
      agent_session_id: 'session-1',
      agent_session_run_id: 'run-1',
    })

    expect(brokerRuns.attachAgentSessionRun).toHaveBeenCalledWith({
      tenant_id: 'tenant-1',
      broker_run_id: 'broker-run-7',
      agent_session_id: 'session-1',
      agent_session_run_id: 'run-1',
    })
  })

  it('reports bounded facade failure codes without exposing private exception details', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const comparison = {
      current_pages_equal: false, timeline_pages_equal: true,
      current_failures_equal: true, timeline_failures_equal: true,
      first_current_page_count: 1, confirmed_current_page_count: 2,
      first_timeline_page_count: 1, confirmed_timeline_page_count: 1,
    }
    const cases = [
      {
        error: new AtomicSemanticContinuationMismatchError('private detail',
          {...comparison, private_body: 'private detail', token: 'private token'} as typeof comparison),
        error_code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH',
        snapshot_comparison: comparison,
      },
      {
        error: new AtomicSemanticContinuationMismatchError('private detail',
          {...comparison, current_pages_equal: {body: 'private detail'}} as unknown as typeof comparison),
        error_code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH',
      },
      {
        error: new AtomicSemanticContinuationMismatchError('private detail',
          {...comparison, first_current_page_count: -1}),
        error_code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH',
      },
      {
        error: new AtomicSemanticContinuationMismatchError('private detail'),
        error_code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH',
      },
      {
        error: new AtomicUnitSemanticResolutionContractError('private detail'),
        error_code: 'ATOMIC_SEMANTIC_RESOLUTION_CONTRACT_FAILED',
      },
      {
        error: new Error('reader exploded with private detail'),
        error_code: 'ATOMIC_SEMANTIC_RESOLUTION_UNCLASSIFIED',
      },
    ] as const

    try {
      for (const [index, testCase] of cases.entries()) {
        const { error, error_code } = testCase
        const routing = { resolve: vi.fn().mockResolvedValue(route()) }
        const semantic = new AtomicUnitChatContextSemanticSource({
          routing,
          facade: { resolve: vi.fn(async () => { throw error }) },
        })
        const host = new AtomicUnitCanonicalAgentContextHost(
          fakeDb(),
          semantic,
          new AtomicUnitCanonicalAgentContextInjectionService(routing)
        )

        const result = await host.load({
          tenant_id: 'tenant-1',
          user_id: 'user-1',
          chat_thread_id: 'thread-1',
          cohort: 'canary',
          prompt_budget_chars: 48_000,
        })

        expect(result.enabled).toBe(true)
        expect(result.items.map((item) => item.kind)).toEqual(['coverage'])
        expect(result.items[0]?.content).toContain('ATOMIC_CONTEXT_FACADE_ERROR')
        expect(result.included_unit_count).toBe(0)
        expect(result.broker_run_id).toBeNull()
        expect(JSON.stringify(result)).not.toContain('private detail')
        expect(warning).toHaveBeenNthCalledWith(index + 1, '[Chat knowledge]', {
          event: 'failure',
          phase: 'semantic_resolution',
          reason: 'facade_resolve_failed',
          consumer_key: expect.any(String),
          run_id: null,
          error_code,
          ...('snapshot_comparison' in testCase ? { snapshot_comparison: testCase.snapshot_comparison } : {}),
        })
      }

      expect(JSON.stringify(warning.mock.calls)).not.toContain('private detail')
      expect(JSON.stringify(warning.mock.calls)).not.toContain('reader exploded')
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private_body')
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private token')
    } finally {
      warning.mockRestore()
    }
  })

  it.each([
    ['user_explicit', 'stated by owner'],
    ['user_confirmed', 'stated by owner'],
    ['source_explicit', 'derived by SARA'],
    ['model_inferred', 'derived by SARA'],
    ['corroborated_observation', 'derived by SARA'],
  ])('renders the recorded %s provenance in current, historical and contested memory', (authority, wording) => {
    const claims = ['current', 'historical', 'contested'].map((state, index) => ({
      ...semanticClaim(`claim-${index}`, state as AtomicSemanticClaim['current_state'], 'The complete claim.'),
      authority_class: authority,
    }))
    const mapped = semanticResultToCanonicalAgentContext(semanticResult(claims))
    expect(mapped.units[0]?.rendered_value).toBe(`[${wording}] The complete claim.`)
    expect(mapped.events?.[0]?.rendered_value).toBe(`[${wording}] The complete claim.`)
    expect(mapped.contradictions[0]?.rendered_values).toEqual([`[${wording}] The complete claim.`])
  })

  it('maps the frozen result exactly: statuses, omission counts and continuation', () => {
    const mapped = semanticResultToCanonicalAgentContext(
      semanticResult(
        [semanticClaim('30000000-0000-4000-8000-000000000009', 'current', 'Current value.')],
        {
          status: 'partial',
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
        }
      )
    )
    expect(mapped.coverage).toEqual({
      status: 'partial',
      limitations: ['HISTORICAL_EVENTS_OMITTED'],
    })
    expect(mapped.omissions.total_count).toBe(3)
    expect(mapped.continuation_ref).toBe('e'.repeat(64))
    expect(mapped.units).toHaveLength(1)
    expect(mapped.events).toEqual([])
  })

  it('does not fabricate a head while converting historical events', () => {
    const response = contextResponse()
    const result = toCanonicalAgentAtomicContext(response)
    expect(result.events).toEqual([])
    expect(result.units).toEqual([])
  })
})

describe('item1.4 exact selected subject scope and original lineage', () => {
  it('preserves per-ref provenance, canonical multi-subject recovery and deferred actual-use receipt', async () => {
    const selected = '10000000-0000-4000-8000-000000000004'
    const first = semanticClaim('thread-claim', 'current', 'thread fact')
    const second = { ...semanticClaim('selected-claim', 'current', 'selected ' + 'x'.repeat(13000) + ' original-tail'), subject_ref: selected }
    const result = semanticResult([first, second])
    const chatOrigin = { claim_id: first.claim_id, unit_ref: first.unit_ref,
      source_object_ref_id: subjectId, chat_thread_id: '10000000-0000-4000-8000-000000000008',
      chat_message_id: '10000000-0000-4000-8000-000000000009', chat_title: 'Exact source',
      origin_at: '2026-10-20T06:00:00.000Z' }
    const resolve = vi.fn(async (_request: AtomicSemanticResolutionRequest) => ({ result, working_context: { schema: 'sara.working-context.v1' as const, items: [], omissions: { total_count: 0, reason_codes: [] } } }))
    const recorder = vi.fn().mockResolvedValue('receipt')
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const source = new AtomicUnitChatContextSemanticSource({ routing, facade: { resolve },
      chatOrigins: { resolve: async () => [chatOrigin] } })
    const host = new AtomicUnitCanonicalAgentContextHost(fakeDb(), { resolveSemantic: source.resolveSemantic.bind(source),
      attachAgentSessionRun: source.attachAgentSessionRun.bind(source),
      revalidateChatOrigins: source.revalidateChatOrigins.bind(source),
      recordCanonicalAgentInjection: recorder }, new AtomicUnitCanonicalAgentContextInjectionService(routing))
    const injection = await host.load({ tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary',
      prompt_budget_chars: 16000, query: 'exact current request', defer_injection_receipt: true,
      subject_refs: [{ object_ref_id: selected, selection_reason: 'selected_object' }, { object_ref_id: selected, selection_reason: 'selected_object' }] })
    expect(resolve.mock.calls[0][0]).toMatchObject({ query: { text: 'exact current request' }, current_refs: [
      { object_ref_id: subjectId, selection_reason: 'active_thread' }, { object_ref_id: selected, selection_reason: 'selected_object' }] })
    expect(recorder).not.toHaveBeenCalled()
    const coverage = injection.items.find(item => item.kind === 'coverage')!
    const ref = JSON.parse(coverage.content).prompt_budget_omissions.claim_recovery_ref as string
    expect(ref).toMatch(/^atomic_claims:k:16000:[a-f0-9]{64}\.sr1\.[A-Za-z0-9_-]+$/)
    expect(injection.recovery_ref).toBe(ref)
    const recovered = await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: ref })
    expect(recovered?.claims.map(claim => claim.subject_ref)).toEqual([subjectId, selected])
    expect(recovered?.claims[1].rendered_content.endsWith('original-tail')).toBe(true)
    expect(recovered?.injection.items).toEqual(injection.items)
    expect(recovered?.injection.recovery_ref).toBe(ref)
    expect(recovered?.injection.chat_origins).toEqual([chatOrigin])
    expect(resolve).toHaveBeenCalledTimes(2)
    await recovered?.injection.recordDelivery?.([])
    expect(recorder).not.toHaveBeenCalled()
    await recovered?.injection.recordDelivery?.(recovered.injection.items)
    await recovered?.injection.recordDelivery?.(recovered.injection.items)
    expect(recorder).toHaveBeenCalledTimes(1)
    expect(recorder.mock.calls[0][0].injection.items).toEqual(recovered?.injection.items)
    const changed = ref.slice(0, -1) + (ref.endsWith('A') ? 'B' : 'A')
    expect(await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: changed })).toBeNull()
    await injection.recordDelivery!([]); await injection.recordDelivery!(injection.items)
    expect(recorder).toHaveBeenCalledTimes(2)
    expect(recorder.mock.calls[1][0].injection).toMatchObject({ items: [], included_unit_count: 0 })
  })
  it('recovers the complete legal 50-subject scope through the registered schema and both executor reference consumers', async () => {
    const selected = Array.from({ length: 49 }, (_, index) => `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
    const statement = 'selected ' + 'é'.repeat(18000) + ' original-whole-tail'
    const claim = { ...semanticClaim('selected-large', 'current', statement), subject_ref: selected[48] }
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const source = new AtomicUnitChatContextSemanticSource({ routing, facade: { resolve: async () => ({
      result: semanticResult([claim]), working_context: { schema: 'sara.working-context.v1' as const, items: [], omissions: { total_count: 0, reason_codes: [] } },
    }) } })
    const host = new AtomicUnitCanonicalAgentContextHost(fakeDb(), source, new AtomicUnitCanonicalAgentContextInjectionService(routing))
    const injection = await host.load({ tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary',
      prompt_budget_chars: 100000, subject_refs: selected.map(object_ref_id => ({ object_ref_id, selection_reason: 'selected_object' as const })) })
    const coverage = injection.items.find(item => item.kind === 'coverage')!
    const ref = JSON.parse(coverage.content).prompt_budget_omissions.claim_recovery_ref as string
    expect(ref.length).toBeGreaterThan(300); expect(ref.length).toBeLessThanOrEqual(4096)
    const schema = getCanonicalAgentToolRegistryEntry('connected_system_read').schema
    const executor = new SaraAtomicContextReadInternalExecutor(async () => ({ execute: vi.fn(), recoverClaimCollection: async input => {
      const recovered = await host.recoverClaimCollection({ tenant_id: input.tenant_id, user_id: input.user_id,
        chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: input.recovery_ref })
      return recovered ? { subject_ref: subjectId, ...recovered } : null
    } }))
    let cursor: string | null = ref
    let reconstructed = ''
    do {
      const intent = executor.validateIntent(schema.parse({ operation: 'read', capability_id: 'atomic-context.read',
        entity: 'object', mode: 'read', result_level: 'preview', record_ref: cursor, coverage_goal: 'bounded' }) as ToolBrokerIntent)
      const execution = await executor.execute({ tenantId: 'tenant-1', requestedBy: 'user-1', agentSessionRunId: 'run-1',
        intent, traceId: 'scope-recovery', signal: new AbortController().signal })
      const result = buildInternalReadResult({ intent, execution, traceId: 'scope-recovery',
        adapter: { id: 'sara.atomic-context', version: '1.0.0' }, resource: SARA_ATOMIC_CONTEXT_RESOURCE })
      const record = result.records[0] as { content_fragment: string; next_record_ref: string | null }
      reconstructed += record.content_fragment
      cursor = record.next_record_ref
      if (cursor) expect(cursor).toContain('.sr1.')
      expect(Array.from(reconstructed).length).toBeLessThanOrEqual(Array.from(statement).length)
    } while (cursor)
    expect(reconstructed).toBe(statement)
  })
  it('reads the existing selected person before a fresh thread ref exists and recovers the same scope after registration', async () => {
    const selected = '10000000-0000-4000-8000-000000000004'
    let threadRef: { id: string; no_ai_usage?: boolean; deleted_at?: Date | null } | null = null
    const claim = { ...semanticClaim('selected-large', 'current', 'selected ' + 'x'.repeat(18000) + ' original-tail'), subject_ref: selected }
    claim.evidence_refs = []
    const resolve = vi.fn(async (_request: AtomicSemanticResolutionRequest) => ({ result: semanticResult([claim]),
      working_context: { schema: 'sara.working-context.v1' as const, items: [], omissions: { total_count: 0, reason_codes: [] } } }))
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const source = new AtomicUnitChatContextSemanticSource({ routing, facade: { resolve } })
    const snapshot = vi.fn().mockResolvedValue({ object_ref_id: subjectId, source_version: '1', source_hash: '1'.repeat(64), policy_revision: 'p1', policy_hash: 'h1' })
    const factory = vi.spyOn(contextModule, 'createAtomicContextSourceDisclosureSnapshotReader').mockReturnValue(snapshot)
    try {
      const host = new AtomicUnitCanonicalAgentContextHost(fakeDb(() => threadRef), source, new AtomicUnitCanonicalAgentContextInjectionService(routing))
      const request = { tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary' as const,
        prompt_budget_chars: 16000, query: 'exact request', subject_refs: [{ object_ref_id: selected, selection_reason: 'selected_object' as const }] }
      const injection = await host.load(request)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(resolve.mock.calls[0][0].current_refs).toEqual(request.subject_refs)
      const coverage = JSON.parse(injection.items.find(item => item.kind === 'coverage')!.content)
      expect(coverage).toMatchObject({ status: 'partial', limitations: expect.arrayContaining([expect.stringContaining('no registered object reference')]) })
      const ref = coverage.prompt_budget_omissions.claim_recovery_ref as string
      expect(JSON.parse(Buffer.from(ref.split('.sr1.')[1], 'base64url').toString())).toEqual({ v: 2, refs: [[selected, 's']] })
      // Exact observed ordering: selected person exists first; active-thread ref is created only after main final.
      threadRef = { id: subjectId, no_ai_usage: false, deleted_at: null }
      const recovered = await host.recoverClaimCollection({ ...request, recovery_ref: ref })
      expect(recovered?.subject_ref).toBe(selected)
      expect(recovered?.claims[0].rendered_content.endsWith('original-tail')).toBe(true)
      expect(recovered?.injection.items).toEqual(injection.items)
      expect(resolve.mock.calls[1][0].current_refs).toEqual(request.subject_refs)
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: true, reason: null })
      threadAccess.member = false
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'thread_scope' })
      threadAccess.member = true
      threadRef.no_ai_usage = true
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'thread_scope' })
      expect(await host.recoverClaimCollection({ ...request, recovery_ref: ref })).toBeNull()
      expect(resolve).toHaveBeenCalledTimes(2)
      // New thread-only receipts also carry explicit, actor-bound v2 scope.
      threadRef.no_ai_usage = false; claim.subject_ref = subjectId
      const threadOnly = await host.load({ ...request, subject_refs: [] })
      const threadRefToken = JSON.parse(threadOnly.items.find(item => item.kind === 'coverage')!.content).prompt_budget_omissions.claim_recovery_ref
      expect(threadRefToken).toContain('.sr1.')
      const threadRecovered = await host.recoverClaimCollection({ ...request, recovery_ref: threadRefToken })
      expect(threadRecovered?.subject_ref).toBe(subjectId)
      expect(threadRecovered?.claims[0].rendered_content.endsWith('original-tail')).toBe(true)
    } finally { factory.mockRestore() }
  })
  it('does not treat an existing denied thread ref or unreadable actor/thread as fresh absence', async () => {
    let threadRef: { id: string; no_ai_usage?: boolean; deleted_at?: Date | null } | null = { id: subjectId, no_ai_usage: true }
    const resolve = vi.fn()
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const source = new AtomicUnitChatContextSemanticSource({ routing, facade: { resolve } })
    const host = new AtomicUnitCanonicalAgentContextHost(fakeDb(() => threadRef), source, new AtomicUnitCanonicalAgentContextInjectionService(routing))
    const request = { tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary' as const,
      prompt_budget_chars: 16000, subject_refs: [{ object_ref_id: '10000000-0000-4000-8000-000000000004', selection_reason: 'selected_object' as const }] }
    await host.load(request)
    threadRef = { id: subjectId, deleted_at: new Date() }; await host.load(request)
    threadRef = { id: subjectId, deleted_at: null }; await host.load(request)
    threadRef = null; threadAccess.member = false; await host.load(request)
    threadAccess.member = true; threadAccess.readable = false; await host.load(request)
    threadAccess.readable = true; await host.load({ ...request, subject_refs: [] })
    expect(resolve).not.toHaveBeenCalled()
  })
  it('compares original source versions/hashes, fresh policy and current route before late disclosure', async () => {
    const claim = semanticClaim('unit-1', 'current', 'authorized fact'); claim.evidence_refs = []
    const snapshot = vi.fn().mockResolvedValue({ object_ref_id: subjectId, source_version: '1', source_hash: '1'.repeat(64), policy_revision: 'p1', policy_hash: 'h1' })
    const factory = vi.spyOn(contextModule, 'createAtomicContextSourceDisclosureSnapshotReader').mockReturnValue(snapshot)
    let currentHead: { id: string } | null = { id: claim.unit_ref! }
    try {
      const routing = { resolve: vi.fn().mockResolvedValue(route()) }
      const source = new AtomicUnitChatContextSemanticSource({ routing, facade: { resolve: async () => ({ result: semanticResult([claim]), working_context: { schema: 'sara.working-context.v1', items: [], omissions: { total_count: 0, reason_codes: [] } } }) } })
      const host = new AtomicUnitCanonicalAgentContextHost(fakeDb(undefined, () => currentHead), source, new AtomicUnitCanonicalAgentContextInjectionService(routing))
      const injection = await host.load({ tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary', prompt_budget_chars: 16000 })
      expect(injection.omitted_item_count).toBe(0)
      expect(injection.recovery_ref).toMatch(/^atomic_claims:k:16000:[a-f0-9]{64}\.sr1\.[A-Za-z0-9_-]+$/)
      const recovered = await host.recoverClaimCollection({ tenant_id: 'tenant-1', user_id: 'user-1',
        chat_thread_id: 'thread-1', cohort: 'canary', recovery_ref: injection.recovery_ref! })
      expect(recovered?.injection.items).toEqual(injection.items)
      expect(await recovered?.injection.revalidateDisclosure?.()).toBe(true)
      currentHead = null
      expect(await recovered?.injection.revalidateDisclosure?.()).toBe(false)
      currentHead = { id: claim.unit_ref! }
      expect(await injection.revalidateDisclosure!()).toEqual({ allowed: true, reason: null, deniedUnitRefs: [] })
      snapshot.mockResolvedValueOnce(null)
      expect(await injection.revalidateDisclosure!()).toEqual({ allowed: true, reason: 'claim_disclosure_changed', deniedUnitRefs: ['unit-1'] })
      snapshot.mockResolvedValueOnce({ object_ref_id: subjectId, source_version: '2', source_hash: '1'.repeat(64), policy_revision: 'p1', policy_hash: 'h1' })
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: true, deniedUnitRefs: ['unit-1'] })
      snapshot.mockResolvedValueOnce({ object_ref_id: subjectId, source_version: '1', source_hash: '1'.repeat(64), policy_revision: 'p2', policy_hash: 'h2' })
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'policy_snapshot' })
      routing.resolve.mockResolvedValueOnce({ ...route(), primary_read: 'legacy' } as never)
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'route_fence' })
      claim.source_refs[0].version = null
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: true, deniedUnitRefs: ['unit-1'] })
      claim.unit_ref = null
      expect(await injection.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'claim_disclosure_changed' })
    } finally { factory.mockRestore() }
  })
})

import * as exactMailModule from './ExactMailContextSource'
describe('Knowledge disclosure', () => {
  const request = { tenant_id: 'tenant-1', user_id: 'user-1', chat_thread_id: 'thread-1', cohort: 'canary' as const,
    defer_injection_receipt: true, prompt_budget_chars: 16000 }
  const savedSnapshot = { object_ref_id: subjectId, source_version: '1', source_hash: '1'.repeat(64),
    policy_revision: 'p1', policy_hash: 'h1' }

  function fixture(claims: AtomicSemanticClaim[]) {
    const origins = claims.map(claim => ({ claim_id: claim.claim_id, unit_ref: claim.unit_ref, source_object_ref_id: subjectId,
      chat_thread_id: request.chat_thread_id, chat_message_id: null, chat_title: claim.rendered_content, origin_at: null }))
    const routing = { resolve: vi.fn().mockResolvedValue(route()) }
    const source = new AtomicUnitChatContextSemanticSource({ routing, facade: { resolve: async () => ({
      result: semanticResult(claims),
      working_context: { schema: 'sara.working-context.v1', items: [], omissions: { total_count: 0, reason_codes: [] } },
    }) }, chatOrigins: { resolve: async () => origins } })
    const recorder = vi.spyOn(source, 'recordCanonicalAgentInjection').mockResolvedValue('receipt')
    const db = fakeDb()
    const host = new AtomicUnitCanonicalAgentContextHost(db, source, new AtomicUnitCanonicalAgentContextInjectionService(routing))
    knowledgeLifecycle.beginKnowledgeSupplement.mockReset().mockResolvedValue('pending')
    knowledgeLifecycle.readKnowledgeSupplementContext.mockReset().mockResolvedValue({ request: 'question' })
    const retain = knowledgeLifecycle.retainKnowledgeContinuation.mockReset().mockResolvedValue(undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const flow = createChatKnowledgeSupplement({ db, host, tenantId: request.tenant_id, userId: request.user_id,
      agentId: 'agent', threadId: request.chat_thread_id, turnId: 'turn', sessionId: 'session', runId: 'run',
      promptBudgetChars: request.prompt_budget_chars, deadlineAt: null })
    return { host, flow, recorder, retain, routing }
  }

  it('delivers the remaining claims and counts a changed source hash as a disclosure omission', async () => {
    const editedSource = '10000000-0000-4000-8000-000000000004'
    const stale = semanticClaim('old-event', 'historical', 'stale fact')
    const good = semanticClaim('good-unit', 'current', 'authorized fact')
    stale.source_refs[0].object_ref = editedSource
    stale.evidence_refs = good.evidence_refs = []
    let edited = false
    const snapshot = vi.fn(async ({ objectRefId }: { objectRefId: string }) => ({
      ...savedSnapshot, object_ref_id: objectRefId,
      source_hash: edited && objectRefId === editedSource ? '2'.repeat(64) : savedSnapshot.source_hash,
    }))
    vi.spyOn(contextModule, 'createAtomicContextSourceDisclosureSnapshotReader').mockReturnValue(snapshot)
    const { host, flow, recorder, retain } = fixture([stale, good])
    try {
      const loaded = await host.load(request)
      expect(await loaded.revalidateDisclosure!()).toMatchObject({ allowed: true, reason: null })
      const originalDisclosure = await readChatKnowledgeDisclosure(loaded)
      expect(originalDisclosure.allowed).toBe(true)
      edited = true
      const lateDisclosure = await readChatKnowledgeDisclosure(loaded)
      expect(lateDisclosure).toMatchObject({ allowed: true, coverage: { included_unit_count: 1, omitted_unit_count: 1 } })
      if (!originalDisclosure.allowed || !lateDisclosure.allowed) throw new Error('Expected authorized claims')
      expect(containsChatKnowledgeDisclosure(lateDisclosure.proof, originalDisclosure.proof)).toBe(false)
      expect(containsChatKnowledgeDisclosure(originalDisclosure.proof, lateDisclosure.proof)).toBe(true)
      vi.spyOn(host, 'load').mockResolvedValue(loaded)
      await flow.ensureForFinal()
      const items = await flow.readyItems()
      expect(items?.filter(item => item.kind === 'verified_fact').map(item => item.refs?.[0])).toEqual(['atomic_unit:good-unit'])
      expect(JSON.stringify(items)).not.toContain('stale fact')
      expect(items?.some(item => item.kind === 'coverage' && item.content.includes('claim_disclosure_changed'))).toBe(true)
      flow.notePromptItems(items!)
      await flow.finish('completed')
      await vi.waitFor(() => expect(retain).toHaveBeenCalledWith(expect.objectContaining({
        recoveryRefs: [], blockedReason: 'source_disclosure_unavailable:claim_disclosure_changed',
      })))
      expect(canonicalAgentInjectionCoverage(recorder.mock.calls[0][0].injection)).toMatchObject({
        included_unit_count: 1, omitted_item_count: 1, omitted_unit_count: 1, omission_reason: 'claim_disclosure_changed',
      })
    } finally { vi.restoreAllMocks() }
  })

  it('withholds the whole block for a changed mail proof, missing thread access or changed route', async () => {
    const good = semanticClaim('good-unit', 'current', 'authorized fact')
    good.evidence_refs = []
    vi.spyOn(contextModule, 'createAtomicContextSourceDisclosureSnapshotReader')
      .mockReturnValue(vi.fn().mockResolvedValue(savedSnapshot))
    const scope = { sources: [], subject_ids: [], normal_subject_ids: [], proof: 'original mail proof' }
    const readMail = vi.spyOn(exactMailModule, 'readExactMailContextScope').mockResolvedValue(scope)
    const { host, flow, retain, routing } = fixture([good])
    try {
      const loaded = await host.load({ ...request, exact_mail_run_id: 'run' })
      vi.spyOn(host, 'load').mockResolvedValue(loaded)
      await flow.ensureForFinal()
      expect(await flow.readyItems()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'verified_fact' })]))
      readMail.mockResolvedValueOnce({ ...scope, proof: 'changed mail proof' })
      expect(await loaded.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'exact_mail_proof' })
      readMail.mockResolvedValueOnce(null)
      expect(await flow.readyItems()).toEqual([])
      threadAccess.readable = false
      expect(await loaded.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'thread_scope' })
      expect(await flow.readyItems()).toEqual([])
      threadAccess.readable = true
      routing.resolve.mockResolvedValue({ ...route(), primary_read: 'legacy' })
      expect(await loaded.revalidateDisclosure!()).toMatchObject({ allowed: false, reason: 'route_fence' })
      expect(await flow.readyItems()).toEqual([])
      await flow.finish('completed')
      await vi.waitFor(() => expect(retain).toHaveBeenCalledWith(expect.objectContaining({
        recoveryRefs: [], blockedReason: 'source_disclosure_unavailable:route_fence',
      })))
      expect(console.info).toHaveBeenCalledWith('[Chat knowledge]', expect.objectContaining({
        reason: 'source_disclosure_unavailable:route_fence',
      }))
    } finally { vi.restoreAllMocks() }
  })
})

describe('executed exact-mail context recovery', () => {
  it('keeps normal selected scope, binds source filter to derived subjects, and passes mr1 through the registered recovery executor', async () => {
    const selected = '10000000-0000-4000-8000-000000000004'
    const mailSubject = '10000000-0000-4000-8000-000000000005'
    const run = '10000000-0000-4000-8000-000000000006'
    const sources = [{object_ref_id:'10000000-0000-4000-8000-000000000007',source_version:'3',source_hash:'a'.repeat(64)}]
    const scope = {sources,subject_ids:[selected,mailSubject],normal_subject_ids:[selected],proof:'current detail proof'}
    const read = vi.spyOn(exactMailModule,'readExactMailContextScope').mockResolvedValue(scope)
    const claims = [{...semanticClaim('normal','current','normal '+'x'.repeat(14000)),subject_ref:selected},
      {...semanticClaim('exact','current','exact '+'y'.repeat(14000)),subject_ref:mailSubject}]
    const resolve = vi.fn(async () => ({result:semanticResult(claims),working_context:{schema:'sara.working-context.v1' as const,items:[],omissions:{total_count:0,reason_codes:[]}}}))
    const routing = {resolve:vi.fn().mockResolvedValue(route())}
    const source = new AtomicUnitChatContextSemanticSource({routing,facade:{resolve}})
    const host = new AtomicUnitCanonicalAgentContextHost(fakeDb(),source,new AtomicUnitCanonicalAgentContextInjectionService(routing))
    try {
      const loaded = await host.load({tenant_id:'tenant-1',user_id:'user-1',chat_thread_id:'thread-1',cohort:'canary',
        prompt_budget_chars:16000,exact_mail_run_id:run,subject_refs:[{object_ref_id:selected,selection_reason:'selected_object'}]})
      expect(resolve.mock.calls[0][1]).toEqual({exact_mail_scope:{sources,subject_ids:[mailSubject]}})
      const coverage = loaded.items.find(item=>item.kind==='coverage')!
      const ref = JSON.parse(coverage.content).prompt_budget_omissions.claim_recovery_ref as string
      expect(ref).toContain('.mr1.'+run)
      const executor = new SaraAtomicContextReadInternalExecutor(async()=>({execute:vi.fn(),recoverClaimCollection:async input=>
        host.recoverClaimCollection({tenant_id:input.tenant_id,user_id:input.user_id,chat_thread_id:'thread-1',cohort:'canary',recovery_ref:input.recovery_ref})}))
      const schema=getCanonicalAgentToolRegistryEntry('connected_system_read').schema
      const intent=executor.validateIntent(schema.parse({operation:'read',capability_id:'atomic-context.read',entity:'object',mode:'read',
        result_level:'preview',record_ref:ref,coverage_goal:'bounded'}) as ToolBrokerIntent)
      const execution=await executor.execute({tenantId:'tenant-1',requestedBy:'user-1',agentSessionRunId:run,intent,traceId:'exact-recovery',signal:new AbortController().signal})
      expect(execution.status).not.toBe('invalid')
      expect(resolve).toHaveBeenCalledTimes(2)
      expect(resolve.mock.calls[1][1]).toEqual({exact_mail_scope:{sources,subject_ids:[mailSubject]}})
      read.mockResolvedValueOnce(null)
      expect(await host.recoverClaimCollection({tenant_id:'tenant-1',user_id:'user-1',chat_thread_id:'thread-1',cohort:'canary',recovery_ref:ref})).toBeNull()
    } finally {read.mockRestore()}
  })
})
