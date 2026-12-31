import { describe, expect, it, vi } from 'vitest'

import { GovernancePreviewRegistry } from './GovernancePreviewRegistry'
import {
  HumanReviewGovernanceService,
  type HumanReviewGovernanceDependencies,
} from './HumanReviewGovernanceService'

const tenantId = 'tenant-1'
const actorUserId = 'platform-admin-1'
const capabilityId = 'pipedrive.interaction.semantic'
const capabilityVersion = '1.0.0'
const scorecardId = 'scorecard-1'

function snapshot() {
  return {
    reference: {
      id: 'graph-snapshot-1',
      graph_hash: 'graph-hash-1',
      generated_at: '2026-07-15T08:00:00.000Z',
    },
    snapshot: {
      capabilities: [
        {
          card: {
            id: capabilityId,
            version: capabilityVersion,
            name: 'Pipedrive interaction semantic read',
            provider: 'pipedrive',
            purpose: 'Read normalized Pipedrive interactions.',
          },
        },
      ],
    },
    manifest: {},
    input_versions: {
      capability_cards: [{ id: capabilityId, version: capabilityVersion }],
    },
  }
}

function scorecard() {
  return {
    id: scorecardId,
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    status: 'passed',
    sample_size: 40,
    critical_regression_count: 0,
    gates_json: [
      {
        gate_key: 'representative_suite_present',
        detail: 'Representative suite is present',
        passed: true,
        critical: true,
      },
    ],
    created_at: '2026-07-15T08:30:00.000Z',
  }
}

function artifact(kind: string, id = `artifact-${kind}`) {
  return {
    id,
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    scorecard_id: scorecardId,
    artifact_kind: kind,
    artifact_hash: kind.padEnd(64, 'a').slice(0, 64),
    created_at: '2026-07-15T08:31:00.000Z',
  }
}

function rolloutDecision(input: {
  id?: string
  fromStage?: 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default' | null
  toStage?: 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default'
  emergencyDisabled?: boolean
  decision?: 'applied' | 'rejected'
  reason?: string
  scorecard?: string | null
}) {
  return {
    id: input.id ?? 'rollout-shadow',
    decision_sequence: '1',
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    from_stage: input.fromStage ?? null,
    to_stage: input.toStage ?? 'shadow',
    decision: input.decision ?? 'applied',
    emergency_disabled: input.emergencyDisabled ?? false,
    scorecard_id: input.scorecard ?? scorecardId,
    reason: input.reason ?? 'Canonical decision',
    evidence:
      input.decision === 'rejected'
        ? { rejection_reason: input.reason ?? 'Canonical preview rejection.' }
        : {},
    decision_hash: 'd'.repeat(64),
    created_at: '2026-07-15T08:45:00.000Z',
  }
}

function rolloutResult(input: {
  toStage?: 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default'
  emergencyDisabled?: boolean
  decision?: 'applied' | 'rejected'
  reason?: string
  id?: string
}) {
  const decision = rolloutDecision({
    id: input.id ?? 'preview-decision',
    fromStage: 'shadow',
    toStage: input.toStage ?? 'canary',
    emergencyDisabled: input.emergencyDisabled,
    decision: input.decision,
    reason: input.reason,
  })
  return {
    decision,
    effective: {
      capability_id: capabilityId,
      capability_version: capabilityVersion,
      managed: true,
      stage: decision.to_stage,
      execution_allowed: decision.decision === 'applied' && !decision.emergency_disabled,
      emergency_disabled: decision.emergency_disabled,
      decision_id: decision.id,
      reason: decision.reason,
    },
  }
}

function retirementResult(action: 'retire' | 'restore') {
  const decisionId = action === 'retire' ? 'retirement-1' : 'restore-1'
  const state = {
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    fallback_capability_id: 'pipedrive.interaction.search',
    fallback_capability_version: 'legacy-baseline',
    decision_id: decisionId,
    action,
  }
  return {
    decision: {
      ...state,
      decision_sequence: '1',
      prior_decision_id: null,
      rollout_decision_id: action === 'retire' ? 'rollout-default' : null,
      scorecard_id: action === 'retire' ? scorecardId : null,
      evidence: {},
      reason: 'Canonical retirement decision',
      decided_by: actorUserId,
      decision_hash: 'f'.repeat(64),
      created_at: '2026-07-15T09:15:00.000Z',
    },
    effective: {
      ...state,
      lifecycle: action === 'retire' ? ('logically_retired' as const) : ('active' as const),
    },
  }
}

function dependencies(input?: {
  now?: () => Date
  artifacts?: Record<string, unknown>[]
  rolloutStage?: 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default'
  emergencyDisabled?: boolean
  currentRollout?: ReturnType<typeof rolloutDecision> | null
}): HumanReviewGovernanceDependencies {
  const now = input?.now ?? (() => new Date('2026-07-15T09:00:00.000Z'))
  const artifacts = input?.artifacts ?? [
    artifact('representative_suite'),
    artifact('scorecard_reproduction'),
  ]
  const stage = input?.rolloutStage ?? 'shadow'
  const emergencyDisabled = input?.emergencyDisabled ?? false
  const currentRollout =
    input && 'currentRollout' in input
      ? input.currentRollout
      : rolloutDecision({ toStage: stage, emergencyDisabled })
  return {
    capabilities: { getPersistedHeadSnapshot: vi.fn(async () => snapshot() as any) },
    evaluations: {
      listCapabilityScorecards: vi.fn(async () => [scorecard()] as any),
      listEvaluationArtifacts: vi.fn(
        async (query: any) =>
          (query.scorecardId
            ? artifacts.filter((entry) => entry.scorecard_id === query.scorecardId)
            : artifacts) as any
      ),
    },
    rollout: {
      getEffectiveRollouts: vi.fn(async () => [
        {
          capability_id: capabilityId,
          capability_version: capabilityVersion,
          managed: true,
          stage,
          execution_allowed: !emergencyDisabled && stage !== 'disabled' && stage !== 'shadow',
          emergency_disabled: emergencyDisabled,
          decision_id: currentRollout?.id ?? null,
          reason: currentRollout?.reason ?? null,
        },
      ]),
      getCurrentAppliedDecision: vi.fn(
        async (_tenantId: string, _capabilityId: string, _capabilityVersion: string) =>
          currentRollout ?? null
      ),
      previewDecision: vi.fn(
        async (request: any) =>
          rolloutResult({
            toStage: request.toStage,
            emergencyDisabled: request.emergencyDisabled,
          }) as any
      ),
      requestDecision: vi.fn(
        async (request: any) =>
          rolloutResult({
            id: 'rollout-confirmed',
            toStage: request.toStage,
            emergencyDisabled: request.emergencyDisabled,
          }) as any
      ),
    },
    retirement: {
      getEffectiveStates: vi.fn(async () => []),
      findLatestDecision: vi.fn(async () => null),
      findLatestAppliedRollout: vi.fn(async () => ({
        id: 'rollout-default',
        capability_id: capabilityId,
        capability_version: capabilityVersion,
        to_stage: 'default',
        decision: 'applied',
        emergency_disabled: false,
        scorecard_id: scorecardId,
        created_at: '2026-07-14T08:00:00.000Z',
      })),
      findScorecard: vi.fn(async () => scorecard()),
      findArtifactsByIds: vi.fn(async () => []),
      previewDecision: vi.fn(async (request: any) => retirementResult(request.action) as any),
      requestDecision: vi.fn(async (request: any) => retirementResult(request.action) as any),
    },
    previews: new GovernancePreviewRegistry(now, 5 * 60_000),
    now,
  }
}

function requestBase() {
  return { tenantId, actorUserId, capabilityId, capabilityVersion }
}

describe('HumanReviewGovernanceService', () => {
  it('lists and details exact graph-backed capability versions with human labels and separate consent', async () => {
    const service = new HumanReviewGovernanceService(dependencies())

    const catalog = await service.listCapabilities({ tenantId })
    const detail = await service.getCapability({ tenantId, capabilityId, capabilityVersion })

    expect(catalog).toMatchObject({
      capabilityGraph: { snapshotId: 'graph-snapshot-1', graphHash: 'graph-hash-1' },
      capabilities: [
        {
          provider: { id: 'pipedrive', label: 'Pipedrive' },
          capability: {
            id: capabilityId,
            label: 'Pipedrive interaction semantic read',
            version: capabilityVersion,
            exactVersionLabel: 'Pipedrive interaction semantic read, version 1.0.0',
          },
          fallback: {
            registered: true,
            capabilityVersion: 'legacy-baseline',
            lifecycle: 'active',
          },
          tenantConnectionConsent: { separateFromRollout: true },
        },
      ],
    })
    expect(detail.evidence).toMatchObject({
      scorecard: { id: scorecardId, status: 'passed', sampleSize: 40 },
      criticalFailures: [],
      missingEvidence: [],
    })
  })

  it('creates an immutable stage preview and confirms through the authoritative rollout owner with CAS', async () => {
    const deps = dependencies()
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewStageChange({ ...requestBase(), targetStage: 'canary' })

    expect(preview).toMatchObject({
      kind: 'stage_change',
      identity: { immutable: true },
      currentState: { rolloutStage: 'shadow' },
      targetState: { rolloutStage: 'canary' },
      affectedScope: {
        tenantId,
        tenantCount: 1,
        exactCapabilityVersionOnly: true,
        tenantConnectionConsentChanges: false,
      },
      revision: { casRequired: true, rolloutDecisionId: 'rollout-shadow' },
      reasonRequirement: { required: true, maximumLength: 2000 },
      confirmation: {
        available: true,
        authoritativeOwner: 'ToolBrokerRolloutService',
      },
    })
    expect(preview.identity.previewHash).toMatch(/^[a-f0-9]{64}$/)
    preview.confirmation.available = false

    const confirmed = await service.confirm({
      tenantId,
      actorUserId,
      previewId: preview.identity.previewId,
      previewHash: preview.identity.previewHash,
      reason: 'Move this exact version to the measured canary cohort.',
    })

    expect(confirmed).toMatchObject({
      kind: 'stage_change',
      applied: true,
      audit: { owner: 'ToolBrokerRolloutService', decisionId: 'rollout-confirmed' },
    })
    expect(deps.rollout.requestDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityId,
        capabilityVersion,
        toStage: 'canary',
        scorecardId,
        expectedDecisionId: 'rollout-shadow',
        decidedBy: actorUserId,
        reason: 'Move this exact version to the measured canary cohort.',
      })
    )
  })

  it('keeps missing representative evidence visibly blocked and never calls the real rollout mutation', async () => {
    const deps = dependencies({ artifacts: [artifact('scorecard_reproduction')] })
    vi.mocked(deps.rollout.previewDecision).mockResolvedValue(
      rolloutResult({
        decision: 'rejected',
        reason: 'The requested promotion scorecard lacks representative qualification evidence.',
      }) as any
    )
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewStageChange({ ...requestBase(), targetStage: 'canary' })

    expect(preview.evidence.missingEvidence).toContain('Representative suite evidence is missing.')
    expect(preview.confirmation).toMatchObject({
      available: false,
      blockers: ['The requested promotion scorecard lacks representative qualification evidence.'],
    })
    await expect(
      service.confirm({
        tenantId,
        actorUserId,
        previewId: preview.identity.previewId,
        previewHash: preview.identity.previewHash,
        reason: 'This must not run.',
      })
    ).rejects.toMatchObject({ code: 'GOVERNANCE_PREVIEW_BLOCKED' })
    expect(deps.rollout.requestDecision).not.toHaveBeenCalled()
  })

  it('rejects a tampered preview identity and an expired preview before mutation', async () => {
    let current = new Date('2026-07-15T09:00:00.000Z')
    const now = () => current
    const deps = dependencies({ now })
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewEmergencyDisable(requestBase())

    await expect(
      service.confirm({
        tenantId,
        actorUserId,
        previewId: preview.identity.previewId,
        previewHash: '0'.repeat(64),
        reason: 'Stop the exact capability version immediately.',
      })
    ).rejects.toMatchObject({ code: 'GOVERNANCE_PREVIEW_IDENTITY_MISMATCH' })

    current = new Date('2026-07-15T09:05:00.001Z')
    await expect(
      service.confirm({
        tenantId,
        actorUserId,
        previewId: preview.identity.previewId,
        previewHash: preview.identity.previewHash,
        reason: 'Stop the exact capability version immediately.',
      })
    ).rejects.toMatchObject({ code: 'GOVERNANCE_PREVIEW_EXPIRED' })
    expect(deps.rollout.requestDecision).not.toHaveBeenCalled()
  })

  it('derives emergency restore from the authoritative disabled decision and reuses exact scorecard evidence', async () => {
    const current = rolloutDecision({
      id: 'rollout-emergency',
      fromStage: 'preferred',
      toStage: 'disabled',
      emergencyDisabled: true,
      scorecard: null,
    })
    const deps = dependencies({
      rolloutStage: 'disabled',
      emergencyDisabled: true,
      currentRollout: current,
    })
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewEmergencyRestore(requestBase())

    expect(preview).toMatchObject({
      kind: 'emergency_restore',
      currentState: { rolloutStage: 'disabled', emergencyDisabled: true },
      targetState: { rolloutStage: 'preferred', emergencyDisabled: false },
      revision: { rolloutDecisionId: 'rollout-emergency' },
      confirmation: { available: true },
    })
    expect(deps.rollout.previewDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        toStage: 'preferred',
        scorecardId,
        expectedDecisionId: 'rollout-emergency',
      })
    )

    const confirmed = await service.confirm({
      tenantId,
      actorUserId,
      previewId: preview.identity.previewId,
      previewHash: preview.identity.previewHash,
      reason: 'Restore only the exact stage displaced by the emergency decision.',
    })

    expect(confirmed).toMatchObject({ kind: 'emergency_restore', applied: true })
    expect(deps.rollout.requestDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        toStage: 'preferred',
        emergencyDisabled: false,
        scorecardId,
        expectedDecisionId: 'rollout-emergency',
      })
    )
  })

  it('blocks ordinary stage changes while emergency-disabled and requires dedicated restore', async () => {
    const deps = dependencies({
      rolloutStage: 'disabled',
      emergencyDisabled: true,
      currentRollout: rolloutDecision({
        id: 'rollout-emergency',
        fromStage: 'preferred',
        toStage: 'disabled',
        emergencyDisabled: true,
        scorecard: null,
      }),
    })
    const service = new HumanReviewGovernanceService(deps)

    const preview = await service.previewStageChange({
      ...requestBase(),
      targetStage: 'preferred',
    })

    expect(preview.confirmation).toMatchObject({
      available: false,
      blockers: [expect.stringContaining('dedicated emergency restore flow')],
    })
    expect(deps.rollout.previewDecision).not.toHaveBeenCalled()
    await expect(
      service.confirm({
        tenantId,
        actorUserId,
        previewId: preview.identity.previewId,
        previewHash: preview.identity.previewHash,
        reason: 'An ordinary stage change must not clear emergency state.',
      })
    ).rejects.toMatchObject({ code: 'GOVERNANCE_PREVIEW_BLOCKED' })
    expect(deps.rollout.requestDecision).not.toHaveBeenCalled()
  })

  it('rechecks emergency state at confirmation after an ordinary stage preview', async () => {
    const deps = dependencies()
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewStageChange({ ...requestBase(), targetStage: 'canary' })
    vi.mocked(deps.rollout.getCurrentAppliedDecision).mockResolvedValue(
      rolloutDecision({
        id: 'rollout-emergency-after-preview',
        fromStage: 'shadow',
        toStage: 'disabled',
        emergencyDisabled: true,
        scorecard: null,
      }) as any
    )

    await expect(
      service.confirm({
        tenantId,
        actorUserId,
        previewId: preview.identity.previewId,
        previewHash: preview.identity.previewHash,
        reason: 'This preview is stale after emergency disablement.',
      })
    ).rejects.toMatchObject({
      code: 'GOVERNANCE_PREVIEW_BLOCKED',
      message: expect.stringContaining('cannot clear emergency disablement'),
    })
    expect(deps.rollout.requestDecision).not.toHaveBeenCalled()
  })

  it('keeps emergency disable available without representative qualification evidence', async () => {
    const deps = dependencies({ artifacts: [] })
    const service = new HumanReviewGovernanceService(deps)

    const preview = await service.previewEmergencyDisable(requestBase())

    expect(preview).toMatchObject({
      kind: 'emergency_disable',
      targetState: { rolloutStage: 'disabled', emergencyDisabled: true },
      confirmation: { available: true },
    })
    expect(deps.rollout.previewDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        toStage: 'disabled',
        emergencyDisabled: true,
        scorecardId: null,
      })
    )
  })

  it('blocks fallback retirement until every exact M15 artifact exists', async () => {
    const deps = dependencies({
      artifacts: [
        artifact('representative_suite'),
        artifact('scorecard_reproduction'),
        artifact('fallback_restore_rehearsal'),
      ],
    })
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewFallbackRetirement(requestBase())

    expect(preview.confirmation.available).toBe(false)
    expect(preview.evidence.missingEvidence).toContain(
      'Zero-reader observation evidence is missing.'
    )
    expect(preview.confirmation.blockers).toEqual(
      expect.arrayContaining([
        'Zero-reader observation evidence is missing.',
        'All four exact M15 retirement evidence artifacts are required.',
      ])
    )
    expect(deps.retirement.previewDecision).not.toHaveBeenCalled()
    expect(deps.retirement.requestDecision).not.toHaveBeenCalled()
  })

  it('confirms eligible retirement only through the authoritative append-only retirement owner', async () => {
    const retirementArtifacts = [
      artifact('representative_suite', 'artifact-representative'),
      artifact('scorecard_reproduction', 'artifact-reproduction'),
      artifact('fallback_zero_reader', 'artifact-zero-reader'),
      artifact('fallback_restore_rehearsal', 'artifact-restore'),
    ]
    const deps = dependencies({ artifacts: retirementArtifacts })
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewFallbackRetirement(requestBase())

    expect(preview).toMatchObject({
      kind: 'fallback_retirement',
      targetState: { fallbackLifecycle: 'logically_retired' },
      rollback: { available: true, label: 'Append an explicit fallback restore' },
      revision: { rolloutDecisionId: 'rollout-default', fallbackDecisionId: null },
      confirmation: {
        available: true,
        authoritativeOwner: 'ToolBrokerFallbackRetirementService',
      },
    })
    expect(preview.evidence.artifacts).toHaveLength(4)

    const confirmed = await service.confirm({
      tenantId,
      actorUserId,
      previewId: preview.identity.previewId,
      previewHash: preview.identity.previewHash,
      reason: 'Retire only after the exact zero-reader and restore evidence passed.',
    })

    expect(confirmed).toMatchObject({
      kind: 'fallback_retirement',
      applied: true,
      audit: {
        owner: 'ToolBrokerFallbackRetirementService',
        decisionId: 'retirement-1',
      },
    })
    expect(deps.retirement.requestDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityId,
        capabilityVersion,
        fallbackCapabilityId: 'pipedrive.interaction.search',
        fallbackCapabilityVersion: 'legacy-baseline',
        expectedDecisionId: null,
        rolloutDecisionId: 'rollout-default',
        scorecardId,
        evidenceArtifactIds: {
          representativeSuite: 'artifact-representative',
          scorecardReproduction: 'artifact-reproduction',
          zeroReader: 'artifact-zero-reader',
          restoreRehearsal: 'artifact-restore',
        },
        decidedBy: actorUserId,
      })
    )
  })

  it('previews fallback rollback as a separate append-only restore without retirement evidence reuse', async () => {
    const deps = dependencies()
    vi.mocked(deps.retirement.getEffectiveStates).mockResolvedValue([
      {
        capability_id: capabilityId,
        capability_version: capabilityVersion,
        fallback_capability_id: 'pipedrive.interaction.search',
        fallback_capability_version: 'legacy-baseline',
        decision_id: 'retirement-1',
        action: 'retire',
        lifecycle: 'logically_retired',
      },
    ])
    vi.mocked(deps.retirement.findLatestDecision).mockResolvedValue({
      id: 'retirement-1',
      action: 'retire',
    } as any)
    const service = new HumanReviewGovernanceService(deps)
    const preview = await service.previewFallbackRestore(requestBase())

    expect(preview).toMatchObject({
      kind: 'fallback_restore',
      currentState: { fallbackLifecycle: 'logically_retired' },
      targetState: { fallbackLifecycle: 'active' },
      revision: { fallbackDecisionId: 'retirement-1' },
      confirmation: { available: true },
    })
    await service.confirm({
      tenantId,
      actorUserId,
      previewId: preview.identity.previewId,
      previewHash: preview.identity.previewHash,
      reason: 'Restore the exact fallback while the incident is investigated.',
    })
    expect(deps.retirement.requestDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'restore',
        expectedDecisionId: 'retirement-1',
        rolloutDecisionId: null,
        scorecardId: null,
        evidenceArtifactIds: null,
      })
    )
  })
})
