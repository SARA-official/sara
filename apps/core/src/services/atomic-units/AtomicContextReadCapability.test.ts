import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import {
  AtomicContextService,
  atomicContextResponseV2Schema,
  type AtomicContextRepository,
  type AtomicContextViewReader,
  type AtomicContextResponse,
  type AtomicContextResponseV2,
  type AtomicContextReadInput,
  type AtomicContextCoverageScope,
} from './AtomicContextService'
import { executeCanonicalAgentAtomicContextTool } from '../../ai-employees/canonical/tools/executor/atomicContextTools'
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'
import {
  exposedToolSchemas,
  canonicalAgentToolSchemas,
  toolBrokerReadInternalSchema,
} from '../../ai-employees/canonical/tools/schemas'
import {
  buildInternalReadResult,
  SaraAtomicContextReadInternalExecutor,
  SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
} from '../../toolbroker/internal/InternalCapabilityExecutors'
import {
  enforceToolBrokerPersistenceBudget,
  TOOL_BROKER_RUN_RESULT_MAX_BYTES,
} from '../../toolbroker/ToolBrokerPersistenceBudget'
import { enforceRegisteredCanonicalAgentToolResultBudget } from '../../ai-employees/canonical/runtime/toolResultBudget'
import { resultPayloadString } from '../../ai-employees/canonical/tools/executor/errors'
import type { ToolBrokerIntent } from '../../toolbroker/types'
import {
  executeInternalCapabilityRead,
  type InternalCapabilityReadDependencies,
} from '../../toolbroker/internal/InternalCapabilityRead'

const nativePorts = vi.hoisted(() => ({ execute: vi.fn(), assertExecutionAllowed: vi.fn() }))
vi.mock('./AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ contextRead: { execute: nativePorts.execute } }),
}))
vi.mock('../../toolbroker/rollout/ToolBrokerRolloutService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../toolbroker/rollout/ToolBrokerRolloutService')>()),
  ToolBrokerRolloutService: vi
    .fn()
    .mockImplementation(() => ({ assertExecutionAllowed: nativePorts.assertExecutionAllowed })),
}))
import {
  AtomicContextReadCapabilityHandler,
  AtomicContextReadDisabledError,
  createAtomicContextReadRoutingService,
} from './AtomicContextReadCapability'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from './AtomicUnitRolloutService'
import { getToolBrokerCapabilityOwner } from '../../toolbroker/governance/CapabilityOwnershipRegistry'

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000002'
const objectRefId = '10000000-0000-4000-8000-000000000003'

function rollout(enabled: boolean, capabilityId = 'atomic-context.read.profile.current') {
  return {
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    tenant_id: tenantId,
    capability_id: capabilityId,
    capability_version: '1.0.0',
    stage: enabled ? ('default' as const) : ('disabled' as const),
    enabled,
    shadow_evaluation_enabled: false,
    fixture_evaluation_enabled: false,
    materialization_enabled: enabled,
    consumer_read_enabled: enabled,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: enabled ? 'decision-1' : null,
    decision_revision: enabled ? '1' : null,
    scorecard_id: enabled ? 'scorecard-1' : null,
    scorecard_input_hash: enabled ? 'scorecard-hash-1' : null,
    state: enabled ? ('decision_applied' as const) : ('decision_missing' as const),
    reason: 'test',
  }
}

describe('AtomicContextReadCapabilityHandler', () => {
  it('does no context work while the exact profile cell is disabled', async () => {
    const read = vi.fn()
    const routing = createAtomicContextReadRoutingService({
      getEffectiveRollout: vi.fn(async (key) => rollout(false, key.capability_id)),
    })
    const handler = new AtomicContextReadCapabilityHandler({ read }, routing)

    await expect(
      handler.execute({
        tenant_id: tenantId,
        user_id: userId,
        object_ref_id: objectRefId,
        profile: 'current',
        limit: 10,
      })
    ).rejects.toBeInstanceOf(AtomicContextReadDisabledError)
    expect(read).not.toHaveBeenCalled()
  })

  it('rechecks the rollout for grouped exact reads and never reuses a withdrawn result', async () => {
    const readV2ExactSubjects = vi.fn(async () => new Map([[objectRefId, undefined]]))
    const getEffectiveRollout = vi.fn()
      .mockImplementationOnce(async key => rollout(true, key.capability_id))
      .mockImplementation(async key => rollout(false, key.capability_id))
    const handler = new AtomicContextReadCapabilityHandler(
      { read: vi.fn(), readV2ExactSubjects }, createAtomicContextReadRoutingService({ getEffectiveRollout }))
    const read = () => handler.executeExactSubjects({
      tenant_id: tenantId, user_id: userId, subjects: [{ object_ref_id: objectRefId }],
    }, { tenantId, userId }, new Map([[objectRefId, [objectRefId]]]))
    await expect(read()).rejects.toBeInstanceOf(AtomicContextReadDisabledError)
    await expect(read()).rejects.toBeInstanceOf(AtomicContextReadDisabledError)
    expect(readV2ExactSubjects).toHaveBeenCalledOnce()
  })

  it('executes the bounded reader only after the exact profile route is enabled', async () => {
    const context = { schema: 'sara.atomic-context-result.v1' } as AtomicContextResponse
    const read = vi.fn().mockResolvedValue(context)
    const routing = createAtomicContextReadRoutingService({
      getEffectiveRollout: vi.fn(async (key) => rollout(true, key.capability_id)),
    })
    const handler = new AtomicContextReadCapabilityHandler({ read }, routing)

    const result = await handler.execute({
      tenant_id: tenantId,
      user_id: userId,
      object_ref_id: objectRefId,
      profile: 'contradictions',
      limit: 10,
    })

    expect(result).toMatchObject({
      profile: 'contradictions',
      rollout_cell_id: 'au4.context-read.contradictions.v1',
      context,
    })
    expect(read).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ profile: 'contradictions' }), undefined)
  })

  it('does not expose context when the exact rollout fence changes during the read', async () => {
    const read = vi
      .fn()
      .mockResolvedValue({ schema: 'sara.atomic-context-result.v1' } as AtomicContextResponse)
    const getEffectiveRollout = vi
      .fn()
      .mockImplementationOnce(async (key) => rollout(true, key.capability_id))
      .mockImplementationOnce(async (key) => rollout(false, key.capability_id))
    const handler = new AtomicContextReadCapabilityHandler(
      { read },
      createAtomicContextReadRoutingService({ getEffectiveRollout })
    )

    await expect(
      handler.execute({
        tenant_id: tenantId,
        user_id: userId,
        object_ref_id: objectRefId,
        profile: 'current',
        limit: 10,
      })
    ).rejects.toMatchObject({
      code: 'ATOMIC_CONTEXT_DISABLED',
      stage: 'disabled',
    })
    expect(read).toHaveBeenCalledOnce()
    expect(getEffectiveRollout).toHaveBeenCalledTimes(2)
  })

  it('isolates every profile behind its exact rollout capability cell', async () => {
    const read = vi.fn().mockResolvedValue(undefined)
    const getEffectiveRollout = vi.fn(async (key: { capability_id: string }) =>
      rollout(key.capability_id === 'atomic-context.read.profile.current', key.capability_id)
    )
    const handler = new AtomicContextReadCapabilityHandler(
      { read },
      createAtomicContextReadRoutingService({ getEffectiveRollout })
    )

    await handler.execute({
      tenant_id: tenantId,
      user_id: userId,
      object_ref_id: objectRefId,
      profile: 'current',
      limit: 10,
    })
    await expect(
      handler.execute({
        tenant_id: tenantId,
        user_id: userId,
        object_ref_id: objectRefId,
        profile: 'decisions',
        limit: 10,
      })
    ).rejects.toBeInstanceOf(AtomicContextReadDisabledError)

    expect(read).toHaveBeenCalledOnce()
    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: tenantId,
      capability_id: 'atomic-context.read.profile.current',
      capability_version: '1.0.0',
    })
    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: tenantId,
      capability_id: 'atomic-context.read.profile.decisions',
      capability_version: '1.0.0',
    })
    expect(
      getToolBrokerCapabilityOwner('atomic-context.read.profile.current', '1.0.0')
    ).toMatchObject({
      governance: 'rollout_gated',
      execution_entrypoints: ['item_open_questions_read'],
    })
    expect(
      getToolBrokerCapabilityOwner('atomic-context.read.profile.decisions', '1.0.0')
    ).toMatchObject({ governance: 'rollout_gated' })
  })
})

function uuid(seed: number): string {
  return `00000000-0000-4000-8000-${seed.toString(16).padStart(12, '0')}`
}
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const HASH_D = 'd'.repeat(64)

function buildSourceRef(overrides: Record<string, unknown> = {}) {
  return {
    object_ref_id: uuid(500),
    object_type: 'email',
    object_id: 'msg-1',
    role: 'primary',
    source_version: '1',
    source_hash: HASH_A,
    address_hash: HASH_B,
    observed_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  }
}

function buildEvidenceRef(overrides: Record<string, unknown> = {}) {
  return {
    ...buildSourceRef(),
    locator_type: 'inline',
    visibility_scope: 'tenant',
    trust_tier: 'primary_source',
    ...overrides,
  }
}

function buildUnit(overrides: Record<string, unknown> = {}) {
  return {
    unit_id: uuid(600),
    authorization_snapshot_hash: HASH_A,
    unit_type: 'state',
    label_key: 'test.label',
    label_schema_version: 1,
    value_type: 'string',
    value: { type: 'string', value: 'hello' },
    qualifier_schema_version: 1,
    qualifiers: {},
    observed_at: '2026-08-01T00:00:00.000Z',
    assessment: {
      assessment_id: uuid(700),
      support_state: 'supported',
      confirmation_state: 'confirmed',
      authority_class: 'explicit_user_message',
      confidence_kind: 'model_self_assessment',
      limitations: [],
      assessed_at: '2026-08-01T00:00:00.000Z',
    },
    lineage: {
      semantic_fingerprint: HASH_C,
      canonical_meaning_hash: HASH_D,
      source_set_hash: HASH_A,
      evidence_set_hash: HASH_B,
      origin_kind: 'chat_message',
      origin_ref: 'msg-1',
      creation_operation_id: uuid(800),
      sources: [buildSourceRef()],
      evidence_refs: [buildEvidenceRef()],
    },
    ...overrides,
  }
}

function buildHead(overrides: Record<string, unknown> = {}) {
  return {
    head_key_hash: HASH_A,
    head_version: 1,
    label_key: 'test.label',
    label_major_version: 1,
    cardinality_key: 'cardinality-1',
    exposure_state: 'active',
    updated_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  }
}

function buildContextResponse(
  overrides: Partial<{
    objectRefId: string
    status: AtomicContextResponseV2['status']
    coverage: Partial<AtomicContextResponseV2['coverage']>
    continuationRef: string | null
    eventsContinuationRef: string | null
    relations: AtomicContextResponseV2['relations']
    limitations: string[]
    currentUnits: unknown[]
    contradictions: unknown[]
    events: unknown[]
  }> = {}
): AtomicContextResponseV2 {
  const objectRefId = overrides.objectRefId ?? '10000000-0000-4000-8000-000000000003'
  const raw = {
    schema: 'sara.atomic-context-result.v2',
    status: overrides.status ?? 'success',
    subject_refs: [{ object_ref_id: objectRefId, object_type: 'email', object_id: 'msg-1' }],
    current: {
      units: overrides.currentUnits ?? [],
      contradictions: overrides.contradictions ?? [],
    },
    events: overrides.events ?? [],
    coverage: {
      status: 'complete',
      scanned_head_count:
        (overrides.currentUnits?.length ?? 0) + (overrides.contradictions?.length ?? 0),
      returned_head_count:
        (overrides.currentUnits?.length ?? 0) + (overrides.contradictions?.length ?? 0),
      current_unit_count: overrides.currentUnits?.length ?? 0,
      contradiction_count: overrides.contradictions?.length ?? 0,
      evidence_ref_count: 0,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: false,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: [],
      historical_event_count: overrides.events?.length ?? 0,
      scanned_event_count: overrides.events?.length ?? 0,
      omitted_event_count: 0,
      ...overrides.coverage,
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
    continuation_ref: overrides.continuationRef ?? null,
    events_continuation_ref:
      overrides.eventsContinuationRef === undefined ? null : overrides.eventsContinuationRef,
    unit_set_hash: 'b'.repeat(64),
    prepared_generation: {
      state: 'current',
      generation_ref: 'c'.repeat(64),
      latest_generation_number: 1,
      requirements: [],
      omitted_count: 0,
    },
    limitations: overrides.limitations ?? [],
    ...(overrides.relations ? { relations: overrides.relations } : {}),
  }
  return atomicContextResponseV2Schema.parse(raw)
}

function consumerReader(currentCount: number, historicalCount = 0) {
  return vi.fn(async (input: AtomicContextReadInput, _scope?: AtomicContextCoverageScope) =>
    buildContextResponse({
      currentUnits: Array.from({ length: currentCount }, (_, index) => ({
        head: buildHead({ head_key_hash: (index + 1).toString(16).padStart(64, '0') }),
        assertion: buildUnit({
          unit_id: uuid(100 + index),
          value: { type: 'string', value: `decision ${index + 1}` },
        }),
      })),
      events:
        input.profile === 'timeline'
          ? Array.from({ length: historicalCount }, (_, index) => ({
              event_id: uuid(300 + index),
              event_type: 'historical_assertion',
              observed_at: '2026-07-01T00:00:00.000Z',
              assertion: buildUnit({ unit_id: uuid(200 + index) }),
            }))
          : [],
    })
  )
}

function governedHandler(readV2: ReturnType<typeof consumerReader>) {
  const getEffectiveRollout = vi.fn(async (key) => rollout(true, key.capability_id))
  const handler = new AtomicContextReadCapabilityHandler(
    { read: vi.fn(), readV2 },
    createAtomicContextReadRoutingService({ getEffectiveRollout }),
    async () => 'atomic-context-isolated-test-secret-32bytes'
  )
  return { handler, getEffectiveRollout }
}

function selectedIds(record: Record<string, any>) {
  const raw = record.atomic_context ?? record.context
  const semantic = record.semantic_resolution
  const rawIds = [
    ...raw.current.units.map((entry: any) => entry.assertion.unit_id),
    ...raw.events.map((entry: any) => entry.assertion.unit_id),
  ]
  expect(rawIds).toEqual(semantic.semantic_claims.map((claim: any) => claim.claim_id))
  expect(raw.unit_set_hash).toBe(semantic.fences.unit_set_hash)
  return rawIds
}

async function replayPersistedContextResult(
  persisted: unknown,
  intent: ToolBrokerIntent,
  executor: SaraAtomicContextReadInternalExecutor,
  status: 'completed' | 'partial'
) {
  // The database boundary supplies JSON, not the original in-memory output reference.
  const restored = JSON.parse(JSON.stringify(persisted))
  const freshRunId = uuid(953)
  const createOrReplay = vi
    .fn()
    .mockResolvedValueOnce({
      fresh: false,
      run: {
        id: restored.broker_run_id,
        status,
        result_json: restored,
        requested_by: userId,
      },
    })
    .mockResolvedValueOnce({
      fresh: true,
      run: {
        id: freshRunId,
        status: 'planning',
        trace_id: 'atomic-context-fresh-reread',
      },
    })
  const deps: InternalCapabilityReadDependencies = {
    rollout: {
      assertExecutionAllowed: vi.fn().mockResolvedValue({
        capability_id: executor.capability_id,
        capability_version: executor.capability_version,
        managed: false,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
        reason: null,
      }),
    },
    capabilityGraphs: {
      getCurrentSnapshot: vi.fn().mockResolvedValue({
        reference: {
          id: uuid(950),
          schema: 'sara.toolbroker.capability-graph.v1',
          graph_hash: HASH_A,
          manifest_hash: HASH_B,
          source_fingerprint: HASH_C,
          generated_at: '2026-09-10T10:00:00.000Z',
        },
        input_versions: {
          capability_cards: [
            {
              id: executor.capability_id,
              version: executor.capability_version,
              schema: 'sara.toolbroker.capability-card.v2',
              adapter: { id: 'sara.atomic-context', version: '1.0.0' },
            },
          ],
        },
        snapshot: { atomic_context_read: { available: true, unavailable_reason: null } },
      }),
    },
    runs: {
      createOrReplay,
      transition: vi.fn(),
    },
    sessions: { markBrokerRunActive: vi.fn() },
    aborts: { register: vi.fn(() => new AbortController().signal), release: vi.fn() },
    shouldCancel: vi.fn().mockResolvedValue(false),
    startDurableCancellationMonitor: vi.fn(() => vi.fn()),
    reportProgress: vi.fn(),
    appendEventBestEffort: vi.fn(),
    finalizeFailure: vi.fn(),
    releaseFailedSession: vi.fn(),
    attachSessionResult: vi.fn(),
    loadAgentSessionRunFacts: vi
      .fn()
      .mockResolvedValue({ agent_runtime: null, run_provenance: null }),
    errorPayload: vi.fn(),
  }
  const execute = vi.spyOn(executor, 'execute')
  try {
    const replayed = await executeInternalCapabilityRead(
      deps,
      { tenantId, requestedBy: userId, intent, idempotencyKey: 'atomic-context-persisted-replay' },
      executor
    )
    expect(replayed.broker_run_id).toBe(freshRunId)
    expect(replayed).not.toBe(restored)
    expect(replayed.fresh_reexecution).toEqual({
      re_read_at: replayed.result.freshness.fetched_at,
      stored_result_reused: false,
      message: `Re-read at ${replayed.result.freshness.fetched_at}, stored result not reused.`,
    })
    expect(createOrReplay).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(deps.runs.transition).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runId: freshRunId,
        result: expect.objectContaining({ fresh_reexecution: replayed.fresh_reexecution }),
      })
    )
    expect(deps.attachSessionResult).toHaveBeenCalledWith(
      expect.objectContaining({ output: replayed })
    )
    return replayed
  } finally {
    execute.mockRestore()
  }
}

describe('productive Atomic Context continuation consumers', () => {
  it.each([
    { failureCode: 'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT', phrase: 'could not be represented' },
    { failureCode: 'EMAIL_PREPARED_SOURCE_UNAVAILABLE', phrase: 'extraction was unavailable' },
    { failureCode: 'password=private-provider-error', phrase: 'PREPARED_GENERATION_NOT_CURRENT' },
    { failureCode: null, phrase: null },
  ])(
    'carries preparation cause $failureCode through the real service and both consumers',
    async ({ failureCode, phrase }) => {
      const view: AtomicContextViewReader = {
        currentContext: async () => ({
          schema: 'sara.atomic-unit-view-result.v1',
          units: [],
          omittedCount: 0,
          unitSetHash: HASH_A,
          coverage: {
            state: 'complete',
            scannedHeadCount: 0,
            returnedHeadCount: 0,
            omittedHeadCount: 0,
            contestedAssertionOmittedCount: 0,
            sourcePolicyFilteredCount: 0,
            missingSourceCount: 0,
            lineageBoundExceededCount: 0,
            incompleteHeadCount: 0,
            invalidContradictionCount: 0,
            scanBoundReached: false,
          },
          freshness: {
            state: 'current',
            basis: 'current_source_policy_and_version',
          },
          missingSourceState: 'none',
          limitations: [],
        }),
      }
      const repository: AtomicContextRepository = {
        resolveReadableSubject: async () => ({
          ref: { objectRefId, objectType: 'email_message', objectId: uuid(910) },
          sourceHash: HASH_A,
          sourceVersion: '1',
          updatedAt: new Date('2026-09-09T12:00:00Z'),
        }),
        // The acting user owns the subject message in one active mailbox.
        readActorEmailSourceAccess: async ({ refs }) => ({
          activeMailboxCount: 1,
          readable: new Set(refs.map((ref) => `${ref.objectType}:${ref.objectId.toLowerCase()}`)),
        }),
        readPreparedRequirements: async () => ({
          totalCount: 8,
          records: Array.from({ length: 8 }, (_, index) => ({
            profileKey: `email-message-fixture-${index}.v1`,
            laneId: 'prepared.atomic_unit',
            laneVariant: 'email-message-materialization.v1',
            laneVersion: 'v1',
            generationNumber: 1,
            state: failureCode ? 'permanent_error' : 'satisfied',
            readinessStatus: failureCode ? 'error' : 'ready',
            freshnessStatus: 'current',
            policyStatus: 'allowed',
            sourceHash: HASH_A,
            outputFingerprint: failureCode ? null : HASH_B,
            failureCode,
            evaluatedAt: new Date('2026-09-09T12:00:00Z'),
            satisfiedAt: null,
          })),
        }),
      }
      const service = new AtomicContextService(view, repository)
      const handler = new AtomicContextReadCapabilityHandler(
        service,
        createAtomicContextReadRoutingService({
          getEffectiveRollout: async (key) => rollout(true, key.capability_id),
        })
      )
      nativePorts.execute.mockImplementation(handler.execute.bind(handler))
      nativePorts.assertExecutionAllowed.mockResolvedValue({ execution_allowed: true })
      const payload = exposedToolSchemas.item_open_questions_read.parse({
        object_ref_id: objectRefId,
        profile: 'current',
        limit: 1,
      })
      const nativeWire = (await executeCanonicalAgentAtomicContextTool({
        input: { tenantId, userId, toolName: 'item_open_questions_read', payload },
        db: {},
        parsed: { data: payload },
      } as CanonicalAgentExecutorContext))!
      const native = JSON.parse(nativeWire)
      expect(native.atomic_context.status).toBe(failureCode ? 'partial' : 'success')
      expect(native.semantic_resolution.coverage.current.status).toBe(
        failureCode ? 'partial' : 'complete'
      )
      expect(native.atomic_context.prepared_generation.requirements).toHaveLength(8)
      if (failureCode?.startsWith('EMAIL_')) {
        expect(
          native.atomic_context.limitations.filter((value: string) =>
            value.includes('tell the user this limitation')
          )
        ).toHaveLength(1)
      }
      expect(enforceRegisteredCanonicalAgentToolResultBudget('item_open_questions_read', nativeWire)).toBe(
        nativeWire
      )
      const executor = new SaraAtomicContextReadInternalExecutor(async () => handler)
      const intent: ToolBrokerIntent = {
        operation: 'read',
        capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
        entity: 'object',
        mode: 'read',
        result_level: 'preview',
        object_ref_id: objectRefId,
        profile: 'current',
        count: 1,
      }
      const execution = await executor.execute({
        tenantId,
        requestedBy: userId,
        intent: executor.validateIntent(intent),
        traceId: 'safe-preparation-reason',
        signal: new AbortController().signal,
      })
      expect(execution.complete_for_request).toBe(!failureCode)
      const result = buildInternalReadResult({
        intent,
        execution,
        traceId: 'safe-preparation-reason',
        adapter: { id: 'sara.atomic-context', version: '1.0.0' },
        resource: executor.resource,
      })
      const genericWire = resultPayloadString({
        broker_run_id: uuid(901),
        tool_broker_session_id: uuid(902),
        trace_id: 'safe-preparation-reason',
        capability: {
          id: executor.capability_id,
          version: executor.capability_version,
          adapter_id: 'sara.atomic-context',
          adapter_version: '1.0.0',
        },
        result,
        suggested_sources: [],
      })
      expect(enforceRegisteredCanonicalAgentToolResultBudget('connected_system_read', genericWire)).toBe(
        genericWire
      )
      for (const wire of [nativeWire, genericWire]) {
        expect(wire).not.toContain('password=private-provider-error')
        if (phrase) expect(wire).toContain(phrase)
        if (failureCode?.startsWith('EMAIL_')) {
          expect(wire).toContain(failureCode)
          expect(wire).toContain('tell the user this limitation')
        }
      }
      if (failureCode === 'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT') {
        // The actual facade reads twice to fence one logical snapshot. A changed cause must
        // invalidate that read, rather than combine its first page with different disclosure.
        const readRequirements = repository.readPreparedRequirements
        let reads = 0
        repository.readPreparedRequirements = async (input) => {
          const page = await readRequirements(input)
          const reason = reads++ === 0 ? failureCode : 'EMAIL_PREPARED_SOURCE_UNAVAILABLE'
          return {
            ...page,
            records: page.records.map((record) => ({ ...record, failureCode: reason })),
          }
        }
        const changedWire = (await executeCanonicalAgentAtomicContextTool({
          input: { tenantId, userId, toolName: 'item_open_questions_read', payload },
          db: {},
          parsed: { data: payload },
        } as CanonicalAgentExecutorContext))!
        const changed = JSON.parse(changedWire)
        expect(changed).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
        expect(changed).not.toHaveProperty('atomic_context')
      }
    }
  )

  it('advances native raw and semantic decisions together on two calls while preserving profile and governance', async () => {
    const readV2 = consumerReader(2)
    const { handler, getEffectiveRollout } = governedHandler(readV2)
    nativePorts.execute.mockImplementation(handler.execute.bind(handler))
    nativePorts.assertExecutionAllowed.mockResolvedValue({ execution_allowed: true })
    const call = async (continuations?: Record<string, string>) => {
      const parsed = exposedToolSchemas.item_open_questions_read.parse({
        object_ref_id: objectRefId,
        profile: 'decisions',
        limit: 1,
        ...(continuations ? { continuations } : {}),
      })
      return JSON.parse(
        (await executeCanonicalAgentAtomicContextTool({
          input: { tenantId, userId, toolName: 'item_open_questions_read', payload: parsed },
          db: {},
          parsed: { data: parsed },
        } as CanonicalAgentExecutorContext))!
      )
    }
    const first = await call()
    const second = await call(first.semantic_resolution.continuations)
    expect(selectedIds(first)).toEqual([uuid(100)])
    expect(selectedIds(second)).toEqual([uuid(101)])
    expect(first.atomic_context.unit_set_hash).toBe(second.atomic_context.unit_set_hash)
    expect(first.atomic_context.limitations.join(' ')).toContain('tell the user')
    expect(second.atomic_context.continuation_ref).toBeNull()
    expect(readV2.mock.calls.every(([input]) => input.profile === 'decisions')).toBe(true)
    expect(readV2).toHaveBeenCalledTimes(4)
    expect(getEffectiveRollout).toHaveBeenCalledTimes(4)
    const mixed = await call({
      current: first.semantic_resolution.continuations.current,
      historical: first.semantic_resolution.continuations.current.replace(
        /\.[0-9]+\.[0-9]+\./,
        '.2.1.'
      ),
    })
    expect(mixed).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(mixed.message).toContain('restart')
    expect(mixed).not.toHaveProperty('atomic_context')
    const priorReader = readV2.getMockImplementation()!
    readV2.mockImplementation(async (input) => {
      const response = await priorReader(input)
      response.current.units[0]!.assertion.authorization_snapshot_hash = 'f'.repeat(64)
      return response
    })
    const changed = await call(first.semantic_resolution.continuations)
    expect(changed).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(changed).not.toHaveProperty('atomic_context')
    getEffectiveRollout.mockImplementation(async (key) => rollout(false, key.capability_id))
    const denied = await call(first.semantic_resolution.continuations)
    expect(denied).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(denied).not.toHaveProperty('atomic_context')
    expect(readV2).toHaveBeenCalledTimes(8)
  })

  it.each([
    { current: 2, limit: 1, expectedSecond: 101 },
    { current: 1, limit: 1, expectedSecond: 200 },
    { current: 1, limit: 2, expectedSecond: 201 },
    { current: 0, limit: 1, expectedSecond: 201 },
  ])(
    'round-trips the private promoted scalar behind page-next across current=$current and historical remainder',
    async ({ current, limit, expectedSecond }) => {
      const readV2 = consumerReader(current, 2)
      const { handler } = governedHandler(readV2)
      const executor = new SaraAtomicContextReadInternalExecutor(async () => handler)
      const base: ToolBrokerIntent = {
        operation: 'read',
        capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
        entity: 'object',
        mode: 'read',
        result_level: 'preview',
        object_ref_id: objectRefId,
        profile: 'timeline',
        count: limit,
      }
      const call = (after?: string) => {
        const modelRequest = {
          capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
          entity: 'object',
          mode: 'read',
          object_ref_id: objectRefId,
          profile: 'timeline',
          count: limit,
          coverage_goal: 'bounded',
          ...(after ? { page: 'next' as const } : {}),
        }
        const { page, ...modelRead } = canonicalAgentToolSchemas.connected_system_read.parse(modelRequest)
        expect(page).toBe(after ? 'next' : undefined)
        if (after) expect(canonicalAgentToolSchemas.connected_system_read.safeParse({ ...modelRequest, after }).success).toBe(false)
        // The Broker promotes its stored signed position before calling this private executor.
        // Model input stays page:next; the scalar here is copied from the actual first-page receipt.
        const parsed = toolBrokerReadInternalSchema.parse({ ...modelRead, ...(after ? { after } : {}) })
        if (parsed.operation !== 'read')
          throw new Error('The generic consumer must request a read.')
        if (parsed.coverage_goal !== 'bounded')
          throw new Error('The Atomic Context consumer must request bounded coverage.')
        return executor.execute({
          tenantId,
          requestedBy: userId,
          intent: executor.validateIntent({
            ...base,
            ...parsed,
            operation: parsed.operation,
            coverage_goal: parsed.coverage_goal,
          }),
          traceId: 'consumer-proof',
          signal: new AbortController().signal,
        })
      }
      const first = await call()
      const token = first.continuation?.token
      expect(token).toMatch(/^acu2\./)
      if (typeof token !== 'string')
        throw new Error('The first page must expose a usable continuation.')
      const second = await call(token)
      const firstRecord = first.records[0] as Record<string, any>
      const secondRecord = second.records[0] as Record<string, any>
      expect(selectedIds(firstRecord)).toEqual(
        limit === 2 ? [uuid(100), uuid(200)] : [uuid(current ? 100 : 200)]
      )
      expect(selectedIds(secondRecord)).toEqual([uuid(expectedSecond)])
      expect(firstRecord.context.unit_set_hash).toBe(secondRecord.context.unit_set_hash)
      if (current <= 1) expect(firstRecord.context.continuation_ref).toBeNull()
      expect(readV2.mock.calls.every(([input]) => input.profile === 'timeline')).toBe(true)
      expect(readV2).toHaveBeenCalledTimes(8)
      if (current === 0 || limit === 2) {
        expect(second.has_more).toBe(false)
        expect(second.complete_for_request).toBe(true)
      }
      expect(Buffer.byteLength(JSON.stringify(second), 'utf8')).toBeLessThan(65_536)
      // Exercise the scalar the productive generic caller actually returns, not only a decoder.
      const forged = token.split('.')
      forged[2] = String(current)
      forged[3] = '2'
      const publicPayload = forged.slice(0, 4).join('.')
      for (const invalid of [
        forged.join('.'),
        `${publicPayload}.${createHash('sha256').update(publicPayload).digest('hex')}`,
        token.split('.').slice(0, 4).join('.'),
      ]) {
        await expect(call(invalid)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      }
      const retry = await call(token)
      expect(selectedIds(retry.records[0] as Record<string, any>)).toEqual(
        selectedIds(secondRecord)
      )
    }
  )

  it('forwards snapshot candidate batches without replacing the caller coverage scope', async () => {
    const readV2 = consumerReader(2)
    const { handler } = governedHandler(readV2)
    const input = { tenant_id: tenantId, user_id: userId, object_ref_id: objectRefId, profile: 'decisions' as const, limit: 1 }
    await handler.execute(input, { includeSemanticResolution: true })
    const scopes = readV2.mock.calls.map((call) => call[1])
    expect(scopes.every((scope) => scope?.completenessBatch?.objectRefIds.includes(objectRefId))).toBe(true)
    expect(scopes[0]?.completenessBatch).not.toBe(scopes.at(-1)?.completenessBatch)
    readV2.mockClear()
    const completenessBatch = { tenantId, objectRefIds: [objectRefId] }
    const exactUnitIds = [uuid(100)]
    await handler.execute(input, { includeSemanticResolution: true, coverageScope: { tenantId, userId, completenessBatch, exactUnitIds } })
    for (const [, scope] of readV2.mock.calls) {
      expect(scope?.completenessBatch).toBe(completenessBatch)
      expect(scope?.exactUnitIds).toBe(exactUnitIds)
    }
  })

  it('does not return the unified outcome if the exact rollout fence changes after traversal', async () => {
    const readV2 = consumerReader(2)
    const { handler, getEffectiveRollout } = governedHandler(readV2)
    getEffectiveRollout
      .mockImplementationOnce(async (key) => rollout(true, key.capability_id))
      .mockImplementationOnce(async (key) => rollout(false, key.capability_id))
    await expect(
      handler.execute(
        {
          tenant_id: tenantId,
          user_id: userId,
          object_ref_id: objectRefId,
          profile: 'decisions',
          limit: 1,
        },
        { includeSemanticResolution: true }
      )
    ).rejects.toMatchObject({ code: 'ATOMIC_CONTEXT_DISABLED' })
    expect(readV2).toHaveBeenCalledTimes(2)
    expect(getEffectiveRollout).toHaveBeenCalledTimes(2)
  })

  it('paginates small assertions when duplicated raw and semantic content exceeds the combined budget', async () => {
    const readV2 = consumerReader(30)
    const { handler } = governedHandler(readV2)
    const executor = new SaraAtomicContextReadInternalExecutor(async () => handler)
    const base: ToolBrokerIntent = {
      operation: 'read',
      capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
      entity: 'object',
      mode: 'read',
      result_level: 'preview',
      object_ref_id: objectRefId,
      profile: 'decisions',
      count: 30,
    }
    const call = (after?: string) =>
      executor.execute({
        tenantId,
        requestedBy: userId,
        intent: executor.validateIntent({ ...base, ...(after ? { after } : {}) }),
        traceId: 'combined-budget',
        signal: new AbortController().signal,
      })
    const first = await call()
    const firstRecord = first.records[0] as Record<string, any>
    expect(selectedIds(firstRecord).length).toBeGreaterThan(0)
    expect(selectedIds(firstRecord).length).toBeLessThan(30)
    const token = first.continuation?.token
    expect(token).toMatch(/^acu2\./)
    if (typeof token !== 'string')
      throw new Error('The bounded first page must expose a usable continuation.')
    expect(firstRecord.semantic_resolution.omissions.every((entry: any) => entry.resumable)).toBe(
      true
    )
    const second = await call(token)
    const secondRecord = second.records[0] as Record<string, any>
    const firstIds = selectedIds(firstRecord)
    const secondIds = selectedIds(secondRecord)
    expect(secondIds.length).toBeGreaterThan(0)
    expect(secondIds.every((id: string) => !firstIds.includes(id))).toBe(true)
    expect([...firstIds, ...secondIds]).toEqual(
      Array.from({ length: firstIds.length + secondIds.length }, (_, index) => uuid(100 + index))
    )
    const persistedPages: unknown[] = []
    const expectedPages: unknown[] = []
    for (const [execution, replayIntent] of [
      [first, base],
      [second, { ...base, after: token }],
    ] as const) {
      const normalized = buildInternalReadResult({
        intent: base,
        execution,
        traceId: 'combined-budget',
        adapter: { id: 'sara.atomic-context', version: '1.0.0' },
        resource: executor.resource,
      })
      const output = {
        broker_run_id: uuid(901),
        trace_id: 'combined-budget',
        capability: {
          id: executor.capability_id,
          version: executor.capability_version,
          adapter_id: 'sara.atomic-context',
          adapter_version: '1.0.0',
        },
        result: normalized,
        suggested_sources: [],
      }
      const persisted = enforceToolBrokerPersistenceBudget({
        value: output,
        maxBytes: TOOL_BROKER_RUN_RESULT_MAX_BYTES,
        field: 'result_json',
      })
      persistedPages.push(persisted)
      expectedPages.push(output)
      const replayed = await replayPersistedContextResult(
        persisted,
        replayIntent,
        executor,
        'partial'
      )
      const wire = resultPayloadString({ ...replayed, tool_broker_session_id: uuid(902) })
      expect(enforceRegisteredCanonicalAgentToolResultBudget('connected_system_read', wire)).toBe(wire)
      const delivered = JSON.parse(wire)
      expect(selectedIds(delivered.result.records[0])).toEqual(
        selectedIds(execution.records[0] as Record<string, any>)
      )
      expect(delivered.result.continuation).toEqual(execution.continuation)
    }
    expect(persistedPages).toEqual(expectedPages)
    for (const record of [firstRecord, secondRecord]) {
      expect(
        JSON.stringify({
          working_context: record.semantic_resolution.working_context,
          result: record.semantic_resolution,
          atomic_context: record.context,
        }).length
      ).toBeLessThanOrEqual(20_000)
      expect(
        record.semantic_resolution.omissions.some(
          (entry: any) => entry.reason_code === 'ATOMIC_CONTEXT_ASSERTION_REQUIRES_FULL_CONTENT'
        )
      ).toBe(false)
    }
  })

  it('redacts deep credentials in the stored copy but re-reads current factual content', async () => {
    const fact = 'The shipment contains 37 blue housings. Größe 🧭𐐷'
    const refreshedFact = 'The fresh read contains 38 green housings. Größe 🧭𐐷'
    const secret = 'isolated-test-api-credential-1015'
    const textSecret = 'isolated-test-access-credential-1015'
    const wrap = (leaf: Record<string, unknown>) => {
      let value: Record<string, unknown> = leaf
      for (let depth = 0; depth < 8; depth += 1) value = { detail: value }
      return value
    }
    const value = wrap({ fact, api_key: secret, note: `access_token=${textSecret}` })
    let currentValue = value
    const readV2 = vi.fn(async (_input: AtomicContextReadInput) =>
      buildContextResponse({
        currentUnits: [
          {
            head: buildHead(),
            assertion: buildUnit({ value: { type: 'json', value: currentValue } }),
          },
        ],
      })
    )
    const { handler } = governedHandler(readV2)
    const executor = new SaraAtomicContextReadInternalExecutor(async () => handler)
    const intent = executor.validateIntent({
      operation: 'read',
      capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
      entity: 'object',
      mode: 'read',
      result_level: 'preview',
      object_ref_id: objectRefId,
      profile: 'decisions',
      count: 1,
    })
    const execution = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent,
      traceId: 'deep-persistence-consumer',
      signal: new AbortController().signal,
    })
    const output = {
      broker_run_id: uuid(951),
      trace_id: 'deep-persistence-consumer',
      capability: {
        id: executor.capability_id,
        version: executor.capability_version,
        adapter_id: 'sara.atomic-context',
        adapter_version: '1.0.0',
      },
      result: buildInternalReadResult({
        intent,
        execution,
        traceId: 'deep-persistence-consumer',
        adapter: { id: 'sara.atomic-context', version: '1.0.0' },
        resource: executor.resource,
      }),
      suggested_sources: [],
    }
    expect(JSON.stringify(output)).toContain(secret)
    expect(Buffer.byteLength(JSON.stringify(output), 'utf8')).toBeLessThan(
      TOOL_BROKER_RUN_RESULT_MAX_BYTES
    )
    const persisted = enforceToolBrokerPersistenceBudget({
      value: output,
      maxBytes: TOOL_BROKER_RUN_RESULT_MAX_BYTES,
      field: 'result_json',
    })
    expect(JSON.stringify(persisted)).not.toContain(secret)
    expect(JSON.stringify(persisted)).not.toContain(textSecret)
    expect(JSON.stringify(persisted)).toContain('[redacted]')
    currentValue = wrap({ fact: refreshedFact })
    const replayed = await replayPersistedContextResult(persisted, intent, executor, 'completed')
    const wire = resultPayloadString({ ...replayed, tool_broker_session_id: uuid(952) })
    expect(enforceRegisteredCanonicalAgentToolResultBudget('connected_system_read', wire)).toBe(wire)
    expect(wire).not.toContain(secret)
    expect(wire).not.toContain(textSecret)
    expect(wire).not.toContain('[max-depth]')
    const delivered = JSON.parse(wire)
    const record = delivered.result.records[0]
    expect(record.context.current.units[0].assertion.value).toEqual({
      type: 'json',
      value: currentValue,
    })
    expect(record.semantic_resolution.semantic_claims[0].rendered_content).toContain(refreshedFact)
    expect(selectedIds(record)).toEqual(selectedIds(execution.records[0] as Record<string, any>))
    expect(readV2).toHaveBeenCalledTimes(4)
  })

  it('refuses requested semantic mode when only a legacy raw reader is available', async () => {
    const read = vi
      .fn()
      .mockResolvedValue({ schema: 'sara.atomic-context-result.v1', status: 'success' })
    const handler = new AtomicContextReadCapabilityHandler(
      { read },
      createAtomicContextReadRoutingService({
        getEffectiveRollout: async (key) => rollout(true, key.capability_id),
      })
    )
    await expect(
      handler.execute(
        { tenant_id: tenantId, user_id: userId, object_ref_id: objectRefId },
        { includeSemanticResolution: true }
      )
    ).rejects.toThrow(/semantic.*unavailable/i)
    expect(read).not.toHaveBeenCalled()
    await expect(
      handler.execute({ tenant_id: tenantId, user_id: userId, object_ref_id: objectRefId })
    ).resolves.toMatchObject({ context: { schema: 'sara.atomic-context-result.v1' } })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('rejects mixed, forged, legacy, actor-changed and profile-changed tokens with explicit restart', async () => {
    const { handler } = governedHandler(consumerReader(2, 2))
    const input = {
      tenant_id: tenantId,
      user_id: userId,
      object_ref_id: objectRefId,
      profile: 'timeline' as const,
      limit: 1,
    }
    const first = await handler.execute(input, { includeSemanticResolution: true })
    const token = first.semantic_resolution!.continuations.current!
    const changedPosition = token.split('.')
    changedPosition[2] = '2'
    for (const extra of [
      { after: changedPosition.join('.') },
      {
        continuations: { current: token, historical: token.replace(/\.[0-9]+\.[0-9]+\./, '.2.1.') },
      },
      { after: token.replace(/(acu2\.[a-f0-9]+)\.[0-9]+\.[0-9]+/, '$1.999.999') },
      { after: 'a'.repeat(64) },
      { after: token, user_id: uuid(999) },
      { after: token, profile: 'decisions' as const },
    ])
      await expect(
        handler.execute({ ...input, ...extra }, { includeSemanticResolution: true })
      ).rejects.toThrow(/Restart|restart|fresh read/)
  })
})
