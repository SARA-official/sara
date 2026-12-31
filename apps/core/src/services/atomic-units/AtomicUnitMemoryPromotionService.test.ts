import { describe, expect, it, vi } from 'vitest'

import {
  AtomicUnitMemoryPromotionService,
  selectAtomicUnitMemoryForConsumer,
  type AtomicUnitMemoryPromotionLink,
  type AtomicUnitMemoryPromotionLinkStore,
} from './AtomicUnitMemoryPromotionService'
import type {
  AtomicUnitMemoryFirewallPostPrimaryInput,
  AtomicUnitMemoryFirewallShadowResult,
} from './AtomicUnitMemoryFirewallPilotService'
import type { AtomicUnitEffectiveRollout } from './AtomicUnitRolloutService'
import {
  TENANT_WORKSPACE_KEY,
  type AtomicUnitCandidateRecord,
  type AtomicUnitMaterializationResult,
} from './AtomicUnitStore'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const MEMORY_CANDIDATE_ID = '33333333-3333-4333-8333-333333333333'
const LEGACY_ID = '44444444-4444-4444-8444-444444444444'
const ATOMIC_CANDIDATE_ID = '55555555-5555-4555-8555-555555555555'
const UNIT_ID = '66666666-6666-4666-8666-666666666666'
const OPERATION_ID = '77777777-7777-5777-a777-777777777777'
const DECISION_ID = '88888888-8888-4888-8888-888888888888'
const SOURCE_HASH = 'a'.repeat(64)
const DECISION_HASH = 'b'.repeat(64)
const CANDIDATE_CREATED_AT = new Date('2026-07-13T08:00:00.000Z')

function candidate(tenantId = TENANT_ID): AtomicUnitCandidateRecord {
  return {
    id: ATOMIC_CANDIDATE_ID,
    tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY,
    createdAt: CANDIDATE_CREATED_AT,
  } as AtomicUnitCandidateRecord
}

function rollout(
  stage: AtomicUnitEffectiveRollout['stage'] = 'shadow'
): AtomicUnitEffectiveRollout {
  const consumer = ['canary_read', 'preferred_with_fallback', 'default'].includes(stage)
  const enabled = !['disabled', 'retired'].includes(stage)
  return {
    schema: 'sara.atomic-unit-effective-rollout.v1',
    tenant_id: TENANT_ID,
    capability_id: 'atomic-units.memory-firewall-shadow',
    capability_version: '1.0.0',
    stage,
    enabled,
    shadow_evaluation_enabled: enabled && stage !== 'fixture_only',
    fixture_evaluation_enabled: stage === 'fixture_only',
    materialization_enabled: consumer,
    consumer_read_enabled: consumer,
    fallback_allowed: stage === 'preferred_with_fallback',
    emergency_disabled: false,
    decision_id: enabled ? DECISION_ID : null,
    decision_revision: enabled ? '12' : null,
    scorecard_id: consumer ? '99999999-9999-4999-8999-999999999999' : null,
    scorecard_input_hash: enabled ? DECISION_HASH : null,
    state: enabled ? 'decision_applied' : 'decision_missing',
    reason: enabled ? 'Test rollout.' : 'Disabled for test.',
  }
}

function materialization(
  override: Partial<AtomicUnitMaterializationResult> = {}
): AtomicUnitMaterializationResult {
  return {
    operationId: OPERATION_ID,
    tenantId: TENANT_ID,
    workspaceKey: TENANT_WORKSPACE_KEY,
    candidateId: ATOMIC_CANDIDATE_ID,
    candidateCreatedAt: CANDIDATE_CREATED_AT,
    reconciliationPolicyVersion: 'label-v1:authority-v1',
    targetHeadKeyHash: 'c'.repeat(64),
    outcome: 'historical_only',
    outcomeHash: 'd'.repeat(64),
    disposition: 'accepted',
    reasonCode: 'MEMORY_FIREWALL_REVIEW_CONFIRMED',
    unitId: UNIT_ID,
    assessmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    duplicateMerged: false,
    outbox: {
      eventType: 'candidate_decided',
      changedHeadKeyHashes: [],
      sourceObjectRefIds: [],
      projectionDependencyKeyHashes: [],
      eventHash: 'e'.repeat(64),
    },
    createdAt: new Date('2026-07-13T08:01:00.000Z'),
    ...override,
  }
}

function pilotInput(): AtomicUnitMemoryFirewallPostPrimaryInput {
  return {
    capability_id: 'atomic-units.memory-firewall-shadow',
    capability_version: '1.0.0',
    profile_id: 'reviewed-memory-v1',
    primary_idempotency_key: 'memory-promotion-key',
    reviewed_output: {
      tenant_id: TENANT_ID,
      lifecycle_state: 'accepted',
      reviewed_by: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      reviewed_at: new Date('2026-07-13T07:59:00.000Z'),
      semantic_proposal: {} as never,
      provenance: {
        candidate_id: MEMORY_CANDIDATE_ID,
        promotion_idempotency_key: 'memory-promotion-key',
        source_hash: SOURCE_HASH,
        source_refs: ['source'],
        evidence_refs: ['evidence'],
        policy_state: 'accepted',
        review_required: true,
      },
      validation_context: {},
    },
    candidate_record: {} as never,
  }
}

function initialLink(state: AtomicUnitMemoryPromotionLink['state'] = 'candidate_persisted') {
  return {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    tenantId: TENANT_ID,
    workspaceKey: TENANT_WORKSPACE_KEY,
    preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
    legacyKnowledgeRecordId: LEGACY_ID,
    capabilityId: 'atomic-units.memory-firewall-shadow',
    capabilityVersion: '1.0.0',
    materializationRolloutDecisionId: DECISION_ID,
    materializationRolloutDecisionRevision: '12',
    materializationRolloutEvidenceHash: DECISION_HASH,
    readRolloutDecisionId: null,
    readRolloutDecisionRevision: null,
    readRolloutEvidenceHash: null,
    sourceHash: SOURCE_HASH,
    atomicCandidateId: ATOMIC_CANDIDATE_ID,
    atomicCandidateCreatedAt: CANDIDATE_CREATED_AT,
    atomicMaterializationOperationId:
      state === 'candidate_persisted' || state === 'cancelled' || state === 'failed'
        ? null
        : OPERATION_ID,
    atomicUnitId:
      state === 'candidate_persisted' || state === 'cancelled' || state === 'failed'
        ? null
        : UNIT_ID,
    state,
    readPrimary: state === 'atomic_primary' ? ('atomic' as const) : ('legacy' as const),
    rollbackGeneration: state === 'rolled_back' ? '1' : '0',
    rollbackReason: state === 'rolled_back' ? 'test rollback' : null,
    rolledBackAt: state === 'rolled_back' ? new Date('2026-07-13T08:02:00.000Z') : null,
    lastErrorCode: null,
    createdAt: new Date('2026-07-13T08:00:30.000Z'),
    updatedAt: new Date('2026-07-13T08:00:30.000Z'),
  } satisfies AtomicUnitMemoryPromotionLink
}

function fixture(
  options: {
    pilotResult?: AtomicUnitMemoryFirewallShadowResult
    rollout?: AtomicUnitEffectiveRollout
    materialization?: AtomicUnitMaterializationResult
    lineageCurrent?: boolean
    linkageError?: unknown
  } = {}
) {
  let link: AtomicUnitMemoryPromotionLink | null = null
  const pilot = {
    afterPrimaryWrite: vi
      .fn()
      .mockResolvedValue(options.pilotResult ?? { status: 'persisted', candidate: candidate() }),
  }
  const rolloutService = {
    getEffectiveRollout: vi.fn().mockResolvedValue(options.rollout ?? rollout()),
  }
  const reconciler = {
    reconcile: vi.fn().mockResolvedValue(options.materialization ?? materialization()),
  }
  const links: AtomicUnitMemoryPromotionLinkStore & {
    findByLegacyKnowledgeRecord: ReturnType<typeof vi.fn>
  } = {
    createCandidateLink: vi.fn(async () => {
      if (options.linkageError) throw options.linkageError
      link ??= initialLink()
      return link
    }),
    completeMaterialization: vi.fn(async ({ readRollout }) => {
      link = {
        ...(link ?? initialLink()),
        atomicMaterializationOperationId: OPERATION_ID,
        atomicUnitId: UNIT_ID,
        state: readRollout ? 'atomic_primary' : 'atomic_shadow',
        readPrimary: readRollout ? 'atomic' : 'legacy',
      }
      return link
    }),
    markTerminal: vi.fn(async ({ state, errorCode, materializationOperationId }) => {
      link = {
        ...(link ?? initialLink()),
        state,
        readPrimary: 'legacy',
        lastErrorCode: errorCode,
        atomicMaterializationOperationId: materializationOperationId ?? null,
      }
      return link
    }),
    findByMemoryCandidate: vi.fn(async (tenantId) => (tenantId === TENANT_ID ? link : null)),
    findByLegacyKnowledgeRecord: vi.fn(async (tenantId, legacyId) =>
      tenantId === TENANT_ID && legacyId === LEGACY_ID ? link : null
    ),
    validateAtomicLineage: vi.fn().mockResolvedValue(options.lineageCurrent ?? true),
    activateAtomicPrimary: vi.fn(async (current, currentRollout) => {
      link = {
        ...current,
        state: 'atomic_primary',
        readPrimary: 'atomic',
        readRolloutDecisionId: currentRollout.decision_id,
      }
      return link
    }),
    rollbackToLegacy: vi.fn(async ({ link: current, reason }) => {
      link = {
        ...current,
        state: 'rolled_back',
        readPrimary: 'legacy',
        rollbackGeneration: String(Number(current.rollbackGeneration) + 1),
        rollbackReason: reason,
        rolledBackAt: new Date('2026-07-13T08:02:00.000Z'),
      }
      return link
    }),
  }
  const service = new AtomicUnitMemoryPromotionService({
    pilot,
    rollout: rolloutService as never,
    reconciler,
    links,
  })
  return {
    service,
    pilot,
    rollout: rolloutService,
    reconciler,
    links,
    setLink(next: AtomicUnitMemoryPromotionLink) {
      link = next
    },
    getLink() {
      return link
    },
  }
}

describe('AtomicUnitMemoryPromotionService', () => {
  it('keeps feature-off behavior identical and performs no AU4 durable work', async () => {
    const context = fixture({
      pilotResult: { status: 'skipped', reason: 'rollout_not_shadow' },
    })

    await expect(
      context.service.promote({
        pilotInput: pilotInput(),
        legacyKnowledgeRecordId: LEGACY_ID,
        sourceHash: SOURCE_HASH,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'rollout_not_shadow' })
    expect(context.rollout.getEffectiveRollout).not.toHaveBeenCalled()
    expect(context.links.createCandidateLink).not.toHaveBeenCalled()
    expect(context.reconciler.reconcile).not.toHaveBeenCalled()
  })

  it('preserves the pre-AU4 shadow result when the additive table is not installed', async () => {
    const context = fixture({ linkageError: { code: '42P01' } })
    await expect(
      context.service.promote({
        pilotInput: pilotInput(),
        legacyKnowledgeRecordId: LEGACY_ID,
        sourceHash: SOURCE_HASH,
      })
    ).resolves.toEqual({ status: 'persisted', candidate: candidate() })
    expect(context.reconciler.reconcile).not.toHaveBeenCalled()
  })

  it('reconciles accepted reviewed memory but keeps legacy read-primary in shadow', async () => {
    const context = fixture()
    await expect(
      context.service.promote({
        pilotInput: pilotInput(),
        legacyKnowledgeRecordId: LEGACY_ID,
        sourceHash: SOURCE_HASH,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        status: 'persisted',
        atomic_unit_id: UNIT_ID,
        materialization_operation_id: OPERATION_ID,
        read_primary: 'legacy',
      })
    )
    expect(context.getLink()).toEqual(expect.objectContaining({ state: 'atomic_shadow' }))
  })

  it('is idempotent across a retry of the same reviewed promotion', async () => {
    const context = fixture()
    const input = {
      pilotInput: pilotInput(),
      legacyKnowledgeRecordId: LEGACY_ID,
      sourceHash: SOURCE_HASH,
    }
    const first = await context.service.promote(input)
    const second = await context.service.promote(input)
    expect(second).toEqual(first)
    expect(context.getLink()).toEqual(
      expect.objectContaining({
        atomicUnitId: UNIT_ID,
        atomicMaterializationOperationId: OPERATION_ID,
      })
    )
    expect(context.reconciler.reconcile).toHaveBeenCalledTimes(1)
  })

  it('records cancellation after candidate persistence and does not reconcile', async () => {
    const controller = new AbortController()
    const context = fixture()
    context.pilot.afterPrimaryWrite.mockImplementationOnce(async () => {
      controller.abort()
      return { status: 'persisted', candidate: candidate() }
    })
    await expect(
      context.service.promote({
        pilotInput: pilotInput(),
        legacyKnowledgeRecordId: LEGACY_ID,
        sourceHash: SOURCE_HASH,
        signal: controller.signal,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'cancelled' })
    expect(context.links.markTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'cancelled', errorCode: 'PROMOTION_CANCELLED' })
    )
    expect(context.reconciler.reconcile).not.toHaveBeenCalled()
  })

  it('records exact materialization lineage but keeps legacy primary when cancellation wins the race', async () => {
    const controller = new AbortController()
    const context = fixture()
    context.reconciler.reconcile.mockImplementationOnce(async () => {
      controller.abort()
      return materialization()
    })

    await expect(
      context.service.promote({
        pilotInput: pilotInput(),
        legacyKnowledgeRecordId: LEGACY_ID,
        sourceHash: SOURCE_HASH,
        signal: controller.signal,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'cancelled' })
    expect(context.links.completeMaterialization).toHaveBeenCalledWith(
      expect.objectContaining({ readRollout: null })
    )
    expect(context.links.rollbackToLegacy).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'promotion_cancelled_after_materialization' })
    )
    expect(context.getLink()).toEqual(
      expect.objectContaining({
        state: 'rolled_back',
        readPrimary: 'legacy',
        atomicUnitId: UNIT_ID,
        atomicMaterializationOperationId: OPERATION_ID,
      })
    )
  })

  it('rejects stale or no-ai lineage reported by commit-time reconciliation', async () => {
    const context = fixture({
      materialization: materialization({
        disposition: 'abstained',
        outcome: 'abstained',
        reasonCode: 'SOURCE_POLICY_CHANGED',
        unitId: undefined,
        assessmentId: undefined,
      }),
    })
    await expect(
      context.service.promote({
        pilotInput: pilotInput(),
        legacyKnowledgeRecordId: LEGACY_ID,
        sourceHash: SOURCE_HASH,
      })
    ).resolves.toEqual({ status: 'blocked', reason: 'source_invalidated' })
    expect(context.links.markTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'source_invalidated', errorCode: 'SOURCE_POLICY_CHANGED' })
    )
  })

  it('uses the latest exact consumer decision after reconciliation, not a stale preflight decision', async () => {
    const context = fixture()
    context.rollout.getEffectiveRollout
      .mockResolvedValueOnce(rollout('shadow'))
      .mockResolvedValueOnce(rollout('canary_read'))

    await expect(
      context.service.promote({
        pilotInput: pilotInput(),
        legacyKnowledgeRecordId: LEGACY_ID,
        sourceHash: SOURCE_HASH,
      })
    ).resolves.toEqual(expect.objectContaining({ status: 'persisted', read_primary: 'atomic' }))
    expect(context.links.completeMaterialization).toHaveBeenCalledWith(
      expect.objectContaining({
        readRollout: expect.objectContaining({
          stage: 'canary_read',
          decision_id: DECISION_ID,
        }),
      })
    )
  })

  it('selects Atomic read-primary only under an exact consumer decision and current lineage', async () => {
    const context = fixture({ rollout: rollout('canary_read') })
    context.setLink(initialLink('atomic_shadow'))
    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual({
      primary: 'atomic',
      atomicUnitId: UNIT_ID,
      legacyKnowledgeRecordId: LEGACY_ID,
      rolloutDecisionId: DECISION_ID,
    })
    expect(context.links.validateAtomicLineage).toHaveBeenCalledTimes(1)
    expect(context.links.activateAtomicPrimary).toHaveBeenCalledTimes(1)
  })

  it('selects Start only under its exact tenant consumer cell without mutating the producer link', async () => {
    const context = fixture({
      rollout: { ...rollout('canary_read'), capability_id: 'start.recent_learnings' },
    })
    context.setLink(initialLink('atomic_shadow'))
    await expect(
      selectAtomicUnitMemoryForConsumer({
        tenantId: TENANT_ID,
        legacyKnowledgeRecordId: LEGACY_ID,
        capabilityId: 'start.recent_learnings',
        capabilityVersion: '1.0.0',
        links: context.links,
        rollout: context.rollout,
      })
    ).resolves.toEqual({
      primary: 'atomic',
      atomicUnitId: UNIT_ID,
      preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      legacyKnowledgeRecordId: LEGACY_ID,
      rolloutDecisionId: DECISION_ID,
    })
    expect(context.links.validateAtomicLineage).toHaveBeenCalledOnce()
    expect(context.links.rollbackToLegacy).not.toHaveBeenCalled()
    expect(context.links.activateAtomicPrimary).not.toHaveBeenCalled()
  })

  it('keeps Start on legacy for an absent or stale exact consumer rollout without touching the producer link', async () => {
    const context = fixture({
      rollout: { ...rollout('shadow'), capability_id: 'start.recent_learnings' },
    })
    context.setLink(initialLink('atomic_primary'))
    await expect(
      selectAtomicUnitMemoryForConsumer({
        tenantId: TENANT_ID,
        legacyKnowledgeRecordId: LEGACY_ID,
        capabilityId: 'start.recent_learnings',
        capabilityVersion: '1.0.0',
        links: context.links,
        rollout: context.rollout,
      })
    ).resolves.toEqual({ primary: 'legacy', reason: 'consumer_rollout_not_enabled' })
    expect(context.links.validateAtomicLineage).not.toHaveBeenCalled()
    expect(context.links.rollbackToLegacy).not.toHaveBeenCalled()
    expect(context.getLink()).toMatchObject({ state: 'atomic_primary', readPrimary: 'atomic' })
  })

  it('surfaces source authorization or lineage denial instead of falling back to legacy', async () => {
    const context = fixture({
      rollout: { ...rollout('canary_read'), capability_id: 'start.recent_learnings' },
      lineageCurrent: false,
    })
    context.setLink(initialLink('atomic_primary'))
    await expect(
      selectAtomicUnitMemoryForConsumer({
        tenantId: TENANT_ID,
        legacyKnowledgeRecordId: LEGACY_ID,
        capabilityId: 'start.recent_learnings',
        capabilityVersion: '1.0.0',
        links: context.links,
        rollout: context.rollout,
      })
    ).resolves.toEqual({
      primary: 'unavailable',
      legacyKnowledgeRecordId: LEGACY_ID,
      reason: 'source_authorization_or_lineage_unavailable',
    })
    expect(context.links.rollbackToLegacy).not.toHaveBeenCalled()
    expect(context.getLink()).toMatchObject({ state: 'atomic_primary', readPrimary: 'atomic' })
  })

  it('fails closed to legacy when lineage becomes invalid', async () => {
    const context = fixture({ rollout: rollout('canary_read'), lineageCurrent: false })
    context.setLink(initialLink('atomic_primary'))
    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual({
      primary: 'legacy',
      legacyKnowledgeRecordId: LEGACY_ID,
      reason: 'atomic_lineage_invalid',
    })
    expect(context.links.markTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'source_invalidated' })
    )
  })

  it('never reopens a source-invalidated or no-ai promotion on a later read', async () => {
    const context = fixture({ rollout: rollout('canary_read') })
    context.setLink(initialLink('source_invalidated'))

    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual({
      primary: 'legacy',
      legacyKnowledgeRecordId: LEGACY_ID,
      reason: 'atomic_lineage_invalid',
    })
    expect(context.rollout.getEffectiveRollout).not.toHaveBeenCalled()
    expect(context.links.activateAtomicPrimary).not.toHaveBeenCalled()
  })

  it('durably rolls Atomic primary back when the capability is no longer consumer-enabled', async () => {
    const context = fixture({ rollout: rollout('shadow') })
    context.setLink({
      ...initialLink('atomic_primary'),
      readRolloutDecisionId: DECISION_ID,
      readRolloutDecisionRevision: '12',
      readRolloutEvidenceHash: DECISION_HASH,
    })

    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual({
      primary: 'legacy',
      legacyKnowledgeRecordId: LEGACY_ID,
      reason: 'rollout_not_consumer',
    })
    expect(context.getLink()).toEqual(
      expect.objectContaining({ state: 'rolled_back', readPrimary: 'legacy' })
    )
  })

  it('durably rolls Atomic primary back when the governed decision is emergency-disabled', async () => {
    const context = fixture({
      rollout: {
        ...rollout('disabled'),
        state: 'emergency_disabled',
        emergency_disabled: true,
        decision_id: DECISION_ID,
        decision_revision: '13',
        scorecard_input_hash: DECISION_HASH,
      },
    })
    context.setLink(initialLink('atomic_primary'))

    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual({
      primary: 'legacy',
      legacyKnowledgeRecordId: LEGACY_ID,
      reason: 'rollout_invalid',
    })
    expect(context.links.rollbackToLegacy).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'governed_rollout:emergency_disabled' })
    )
  })

  it('falls back to legacy when capability-local rollout resolution is unavailable', async () => {
    const context = fixture()
    context.rollout.getEffectiveRollout
      .mockRejectedValueOnce(new Error('rollout unavailable'))
      .mockResolvedValueOnce(rollout('canary_read'))
    context.setLink(initialLink('atomic_primary'))

    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual({
      primary: 'legacy',
      legacyKnowledgeRecordId: LEGACY_ID,
      reason: 'rollout_invalid',
    })
    expect(context.links.rollbackToLegacy).not.toHaveBeenCalled()
    expect(context.getLink()).toEqual(
      expect.objectContaining({ state: 'atomic_primary', readPrimary: 'atomic' })
    )

    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        primary: 'atomic',
        atomicUnitId: UNIT_ID,
        rolloutDecisionId: DECISION_ID,
      })
    )
    expect(context.rollout.getEffectiveRollout).toHaveBeenCalledTimes(2)
  })

  it('refreshes the persisted read fence when a new consumer decision becomes current', async () => {
    const current = {
      ...rollout('canary_read'),
      decision_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      decision_revision: '14',
      scorecard_input_hash: 'e'.repeat(64),
    }
    const context = fixture({ rollout: current })
    context.setLink({
      ...initialLink('atomic_primary'),
      readRolloutDecisionId: DECISION_ID,
      readRolloutDecisionRevision: '12',
      readRolloutEvidenceHash: DECISION_HASH,
    })

    await expect(
      context.service.selectReadPrimary({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        primary: 'atomic',
        rolloutDecisionId: current.decision_id,
      })
    )
    expect(context.links.activateAtomicPrimary).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ decision_id: current.decision_id })
    )
  })

  it('supports a one-step persisted rollback and preserves tenant isolation', async () => {
    const context = fixture({ rollout: rollout('canary_read') })
    context.setLink(initialLink('atomic_primary'))
    await expect(
      context.service.rollbackToLegacy({
        tenantId: TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
        reason: 'operator rollback',
      })
    ).resolves.toEqual({
      primary: 'legacy',
      legacyKnowledgeRecordId: LEGACY_ID,
      reason: 'rolled_back',
    })
    expect(context.getLink()).toEqual(
      expect.objectContaining({
        state: 'rolled_back',
        readPrimary: 'legacy',
        rollbackGeneration: '1',
      })
    )
    await expect(
      context.service.selectReadPrimary({
        tenantId: OTHER_TENANT_ID,
        preparedMemoryCandidateId: MEMORY_CANDIDATE_ID,
      })
    ).resolves.toEqual({
      primary: 'legacy',
      legacyKnowledgeRecordId: null,
      reason: 'link_missing',
    })
  })
})
