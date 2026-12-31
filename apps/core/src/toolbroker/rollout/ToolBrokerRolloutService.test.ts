import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

vi.mock('./ToolBrokerEvaluationService', () => ({
  TOOL_BROKER_SCORECARD_REPRODUCTION_SCHEMA: 'sara.toolbroker.scorecard-reproduction.v1',
  reproduceToolBrokerScorecard: (value: unknown) => {
    const reproduction = value as Record<string, any>
    if (reproduction.policy_state !== 'current') {
      throw new Error('Scorecard reproduction uses a stale promotion policy.')
    }
    return reproduction.reproduced_result
  },
}))

vi.mock('./ToolBrokerRepresentativeSuite', () => ({
  TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA: 'sara.toolbroker.representative-suite-report.v3',
  assertPassingToolBrokerRepresentativeSuiteReport: (
    value: unknown,
    capability?: { id: string; version: string }
  ) => {
    const report = value as Record<string, any>
    if (
      report.policy_state !== 'current' ||
      report.status !== 'passed' ||
      report.passed !== true ||
      report.critical_regression_count !== 0
    ) {
      throw new Error('Representative suite is not current and passing.')
    }
    if (
      capability &&
      (report.capability_id !== capability.id || report.capability_version !== capability.version)
    ) {
      throw new Error('Representative suite is for a different capability version.')
    }
    return report
  },
}))

import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA,
  atomicUnitEmailExtractionQualificationArtifactSchema,
  createAtomicUnitEmailExtractionQualificationReproduction,
  hashAtomicUnitEmailExtractionQualificationArtifact,
  hashAtomicUnitEmailExtractionQualificationPolicyCellCase,
  type AtomicUnitEmailExtractionQualificationArtifact,
  type AtomicUnitEmailExtractionQualificationArtifactWithoutHash,
} from '../../services/atomic-units/promotion/AtomicUnitEmailExtractionQualificationContracts'
import {
  atomicUnitEmailExtractionCellIdentity,
  atomicUnitEmailExtractionLabels,
  atomicUnitEmailExtractionRequiredPolicies,
  type AtomicUnitEmailExtractionSourceFamily,
} from '../../services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'
import { canonicalAtomicUnitEmailExtractionJson } from '../../services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureRegistry'
import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
} from '../../services/semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import {
  TOOL_BROKER_ROLLOUT_POLICY_EVIDENCE_SCHEMA,
  KyselyToolBrokerRolloutStore,
  ToolBrokerRolloutService,
  hashToolBrokerRolloutDecision,
  toolBrokerRolloutLockKey,
  toToolBrokerRolloutPolicyEvidence,
  type ToolBrokerRolloutStore,
} from './ToolBrokerRolloutService'

function productionTypescriptFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name)
    if (statSync(path).isDirectory()) return productionTypescriptFiles(path)
    if (!path.endsWith('.ts') || path.endsWith('.test.ts') || path.endsWith('.spec.ts')) return []
    return [path]
  })
}

function rolloutStore(
  scorecards: Array<{
    id: string
    capability_id: string
    capability_version: string
    scorecard_hash?: string
    status?: 'passed' | 'failed' | 'incomplete'
    sample_size?: number
    critical_regression_count?: number
    gates_json?: unknown
    artifact_kinds?: string[]
    artifact_rows?: Array<{
      artifact_kind: string
      artifact_hash: string
      schema_version: string
      artifact_json: unknown
    }>
  }> = []
) {
  const decisions: any[] = []
  let capabilityLock = Promise.resolve()
  const scorecardArtifacts = new Map(
    scorecards.map((scorecard) => [
      scorecard.id,
      scorecard.artifact_rows ??
        (scorecard.artifact_kinds ?? ['representative_suite', 'scorecard_reproduction']).map(
          (artifactKind, index) => ({
            artifact_kind: artifactKind,
            artifact_hash: String(index + 1).repeat(64),
            schema_version: 'test-only-artifact',
            artifact_json: {},
          })
        ),
    ])
  )
  const normalizedScorecards = scorecards.map(
    ({ artifact_kinds: _artifactKinds, artifact_rows: _artifactRows, ...scorecard }) => ({
      tenant_id: 'tenant-1',
      scorecard_hash: 'e'.repeat(64),
      status: 'passed',
      sample_size: 10,
      critical_regression_count: 0,
      gates_json: [
        {
          gate_key: 'security',
          passed: true,
          critical: true,
          observed: true,
          comparator: 'eq',
          threshold: true,
          detail: null,
        },
      ],
      ...scorecard,
    })
  )
  const store = {
    decisions,
    withCapabilityLock: async (
      _tenantId: string,
      _capabilityId: string,
      _version: string,
      operation: any
    ) => {
      const previous = capabilityLock
      let release: () => void = () => undefined
      capabilityLock = new Promise<void>((resolve) => {
        release = () => resolve()
      })
      await previous
      try {
        return await operation(store)
      } finally {
        release()
      }
    },
    findDecisionByIdempotencyKey: async (tenantId: string, idempotencyKey: string) =>
      decisions.find(
        (decision) => decision.tenant_id === tenantId && decision.idempotency_key === idempotencyKey
      ) ?? null,
    findLatestApplied: async (tenantId: string, capabilityId: string, capabilityVersion: string) =>
      [...decisions]
        .reverse()
        .find(
          (decision) =>
            decision.tenant_id === tenantId &&
            decision.capability_id === capabilityId &&
            decision.capability_version === capabilityVersion &&
            decision.decision === 'applied'
        ) ?? null,
    findLatestAppliedMany: async (tenantId: string, capabilities: any[]) =>
      capabilities
        .map((capability) =>
          [...decisions]
            .reverse()
            .find(
              (decision) =>
                decision.tenant_id === tenantId &&
                decision.capability_id === capability.capabilityId &&
                decision.capability_version === capability.capabilityVersion &&
                decision.decision === 'applied'
            )
        )
        .filter(Boolean),
    findScorecard: async (tenantId: string, scorecardId: string) =>
      normalizedScorecards.find(
        (scorecard) => scorecard.tenant_id === tenantId && scorecard.id === scorecardId
      ) ?? null,
    findScorecardArtifacts: async (_tenantId: string, scorecardId: string) =>
      scorecardArtifacts.get(scorecardId) ?? [],
    insertDecision: async (input: any) => {
      const existing = decisions.find(
        (decision) =>
          decision.tenant_id === input.tenantId && decision.idempotency_key === input.idempotencyKey
      )
      if (existing) return existing
      const row = {
        id: `decision-${decisions.length + 1}`,
        decision_sequence: decisions.length + 1,
        tenant_id: input.tenantId,
        capability_id: input.capabilityId,
        capability_version: input.capabilityVersion,
        idempotency_key: input.idempotencyKey,
        from_stage: input.fromStage,
        to_stage: input.toStage,
        decision: input.decision,
        emergency_disabled: input.emergencyDisabled,
        scorecard_id: input.scorecardId,
        reason: input.reason,
        evidence_json: input.evidence,
        decision_hash: input.decisionHash,
        created_at: new Date(Date.UTC(2026, 6, 10, 10, decisions.length)),
      }
      decisions.push(row)
      return row
    },
  }
  return store as typeof store & ToolBrokerRolloutStore
}

function service(store = rolloutStore()) {
  return new ToolBrokerRolloutService({} as any, store)
}

const capability = {
  tenantId: 'tenant-1',
  capabilityId: 'opportunity.research',
  capabilityVersion: '1.0.0',
}

const passingGate = {
  gate_key: 'security',
  passed: true,
  critical: true,
  observed: true,
  comparator: 'eq' as const,
  threshold: true,
  detail: null,
}

function qualificationArtifacts(input?: {
  policyState?: 'current' | 'stale'
  capabilityId?: string
  capabilityVersion?: string
}) {
  const policyState = input?.policyState ?? 'current'
  const artifactCapabilityId = input?.capabilityId ?? capability.capabilityId
  const artifactCapabilityVersion = input?.capabilityVersion ?? capability.capabilityVersion
  const representativeHash = 'a'.repeat(64)
  const reproductionHash = 'b'.repeat(64)
  const representativeSuite = {
    schema: 'sara.toolbroker.representative-suite-report.v3',
    artifact_hash: representativeHash,
    capability_id: artifactCapabilityId,
    capability_version: artifactCapabilityVersion,
    policy_state: policyState,
    status: 'passed',
    passed: true,
    critical_regression_count: 0,
  }
  const reproducedScorecard = {
    capability_id: artifactCapabilityId,
    capability_version: artifactCapabilityVersion,
    representative_suite_artifact_hash: representativeHash,
    sample_size: 10,
    passed: true,
    critical_regression_count: 0,
    gates: [passingGate],
  }
  return [
    {
      artifact_kind: 'representative_suite',
      artifact_hash: representativeHash,
      schema_version: 'sara.toolbroker.representative-suite-report.v3',
      artifact_json: representativeSuite,
    },
    {
      artifact_kind: 'scorecard_reproduction',
      artifact_hash: reproductionHash,
      schema_version: 'sara.toolbroker.scorecard-reproduction.v1',
      artifact_json: {
        schema: 'sara.toolbroker.scorecard-reproduction.v1',
        artifact_hash: reproductionHash,
        capability_id: artifactCapabilityId,
        capability_version: artifactCapabilityVersion,
        policy_state: policyState,
        representative_suite: representativeSuite,
        reproduced_result: {
          status: 'passed',
          failures: [],
          scorecard: reproducedScorecard,
        },
      },
    },
  ]
}

type TestEmailExtractionSourceFamily = Extract<
  AtomicUnitEmailExtractionSourceFamily,
  'email_message' | 'email_thread'
>

function emailQualificationHash(index: number): string {
  return '0123456789abcdef'[index % 16]!.repeat(64)
}

function hashEmailQualificationValue(value: unknown): string {
  return createHash('sha256').update(canonicalAtomicUnitEmailExtractionJson(value)).digest('hex')
}

function emailQualification(
  sourceFamily: TestEmailExtractionSourceFamily,
  canonicalScorecard: { id: string; hash: string },
  identityVariant = 0
): AtomicUnitEmailExtractionQualificationArtifact {
  const versionBundle = {
    build_identity_hash: emailQualificationHash(1 + identityVariant),
    processing_revision: emailQualificationHash(2),
    prompt_version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[sourceFamily],
    provider_model_identity_hash: emailQualificationHash(3),
    source_snapshot_hash: emailQualificationHash(4),
    request_profile_hash: emailQualificationHash(5),
    manifest_hash: emailQualificationHash(6),
  }
  // The observation floor is registry arithmetic, never a literal: the person.* email cells
  // (quality wave 2, ledger 0814) grew the exact cell set, and a fixture that encodes the old
  // count re-creates the 0805 class of gap. Mirrors the contract's own derivation.
  const minimumRepresentativeObservations = atomicUnitEmailExtractionRequiredPolicies
    .filter((policy) => policy.source_family === sourceFamily)
    .reduce((total, policy) => total + policy.minimum_observations, 0)
  const policyCellCases = atomicUnitEmailExtractionLabels.map((labelKey) => {
    const withoutHash = {
      source_family: sourceFamily,
      label_key: labelKey,
      label_schema_version: '1.0.0' as const,
      source_class: 'model_inferred' as const,
      policy_identity: atomicUnitEmailExtractionCellIdentity({
        label_key: labelKey,
        source_class: 'model_inferred',
        source_family: sourceFamily,
      }),
      cell_key: [labelKey, '1.0.0', 'model_inferred'].join('\u001f'),
      status: 'passed' as const,
    }
    return {
      ...withoutHash,
      case_hash: hashAtomicUnitEmailExtractionQualificationPolicyCellCase(withoutHash),
    }
  })
  const withoutHash = {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
    artifact_kind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
    qualification_id: `email-qualification-${sourceFamily}-v1`,
    source_family: sourceFamily,
    status: 'passed' as const,
    authority: {
      corpus_stage: 'representative' as const,
      representative_evidence: true as const,
      pilot_evidence: false as const,
      formal_threshold_credit: true as const,
      promotion_allowed: true as const,
      rollout_mutation_allowed: false as const,
    },
    binding: {
      tenant_scope_hash: emailQualificationHash(7),
      capability_id: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
      capability_version: '1.0.0',
      pack_key: 'email-extraction-representative-v1',
      pack_version: '1.0.0',
      pack_hash: emailQualificationHash(8),
      corpus_id: 'email-extraction-corpus-v1',
      corpus_hash: emailQualificationHash(9),
      corpus_observation_count: minimumRepresentativeObservations,
      collection_run_id: 'email-extraction-collection-v1',
      trusted_reviewer_registry_hash: emailQualificationHash(10),
      adjudication_method: 'blind_human' as const,
      critical_diffs_reviewed: true as const,
      version_bundle: versionBundle,
      version_bundle_hash: hashEmailQualificationValue(versionBundle),
    },
    scorecard: {
      report_id: 'email-extraction-scorecard-v1',
      report_hash: emailQualificationHash(11 + identityVariant),
      report_status: 'passed' as const,
      report_promotion_eligible: true,
      family_scorecard_id: `email-extraction-scorecard-v1:${sourceFamily}`,
      family_scorecard_hash: emailQualificationHash(12),
      family_scorecard_input_hash: emailQualificationHash(13 + identityVariant),
      canonical_tool_broker_scorecard_id: canonicalScorecard.id,
      canonical_tool_broker_scorecard_hash: canonicalScorecard.hash,
      family_status: 'passed' as const,
      family_promotion_eligible: true,
      representative_observations: minimumRepresentativeObservations,
      synthetic_replay_observations: 4,
    },
    policy_cell_cases: policyCellCases,
  } satisfies AtomicUnitEmailExtractionQualificationArtifactWithoutHash
  return atomicUnitEmailExtractionQualificationArtifactSchema.parse({
    ...withoutHash,
    artifact_hash: hashAtomicUnitEmailExtractionQualificationArtifact(withoutHash),
  })
}

function emailQualificationArtifacts(
  sourceFamily: TestEmailExtractionSourceFamily,
  canonicalScorecard: { id: string; hash: string },
  identityVariant = 0
) {
  const qualification = emailQualification(sourceFamily, canonicalScorecard, identityVariant)
  const reproduction = createAtomicUnitEmailExtractionQualificationReproduction({
    qualification_id: qualification.qualification_id,
    source_family: qualification.source_family,
    binding: qualification.binding,
    scorecard: qualification.scorecard,
    policy_cell_cases: qualification.policy_cell_cases,
  })
  return [
    {
      artifact_kind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
      artifact_hash: hashEmailQualificationValue(qualification),
      schema_version: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
      artifact_json: qualification,
    },
    {
      artifact_kind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND,
      artifact_hash: hashEmailQualificationValue(reproduction),
      schema_version: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA,
      artifact_json: reproduction,
    },
  ]
}

function seedAppliedStage(
  store: ReturnType<typeof rolloutStore>,
  stage: 'canary' | 'preferred',
  scorecardId: string,
  seededCapability = capability
) {
  store.decisions.push({
    id: `decision-seed-${stage}`,
    decision_sequence: 1,
    tenant_id: seededCapability.tenantId,
    capability_id: seededCapability.capabilityId,
    capability_version: seededCapability.capabilityVersion,
    idempotency_key: `seed-${stage}`,
    from_stage: stage === 'preferred' ? 'canary' : 'shadow',
    to_stage: stage,
    decision: 'applied',
    emergency_disabled: false,
    scorecard_id: scorecardId,
    reason: 'Existing exact-version rollout state.',
    evidence_json: {},
    decision_hash: 'c'.repeat(64),
    created_at: new Date('2026-07-15T08:00:00.000Z'),
  })
}

describe('ToolBrokerRolloutService', () => {
  it('builds a stable PostgreSQL-safe capability lock key without NUL bytes', () => {
    const key = toolBrokerRolloutLockKey('tenant-1', 'opportunity.research', '1.0.0')

    expect(key).toBe('tenant-1\u001fopportunity.research\u001f1.0.0')
    expect(key).not.toContain('\u0000')
  })

  it('allows existing behavior when no applied rollout decision exists', async () => {
    const effective = await service().getEffectiveRollout(
      capability.tenantId,
      capability.capabilityId,
      capability.capabilityVersion
    )

    expect(effective).toEqual({
      capability_id: 'opportunity.research',
      capability_version: '1.0.0',
      managed: false,
      stage: null,
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: null,
      reason: null,
    })
    expect(toToolBrokerRolloutPolicyEvidence(effective)).toMatchObject({
      schema: TOOL_BROKER_ROLLOUT_POLICY_EVIDENCE_SCHEMA,
      managed: false,
      execution_allowed: true,
    })
  })

  it('default-denies an unregistered capability or version before it can be exposed', async () => {
    const rollout = service()
    const effective = await rollout.getEffectiveRollout('tenant-1', 'new.capability', '1.0.0')

    expect(effective).toMatchObject({
      managed: false,
      stage: null,
      execution_allowed: false,
      reason: expect.stringContaining('not registered'),
    })
    await expect(
      rollout.assertExecutionAllowed('tenant-1', 'new.capability', '1.0.0')
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    await expect(
      rollout.requestDecision({
        tenantId: 'tenant-1',
        capabilityId: 'new.capability',
        capabilityVersion: '1.0.0',
        idempotencyKey: 'unregistered-capability',
        toStage: 'shadow',
        reason: 'Attempt to expose an unregistered capability.',
      })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
  })

  it('default-denies a registered rollout-gated fixture capability until a passing decision exists', async () => {
    const effective = await service().getEffectiveRollout(
      'tenant-1',
      'fixture.wave0.canary',
      '1.0.0',
      { executionRole: 'fixture' }
    )

    expect(effective).toMatchObject({
      managed: true,
      stage: null,
      execution_allowed: false,
      reason: expect.stringContaining('default-denied'),
    })
  })

  it('isolates workspace.read@2.0.0 rollout decisions by exact tenant and version', async () => {
    const rollout = service()
    const ownerTenantId = 'tenant-workspace-read-owner'
    const otherTenantId = 'tenant-workspace-read-other'
    const capabilityId = 'workspace.read'
    const capabilityVersion = '2.0.0'

    const activation = await rollout.requestDecision({
      tenantId: ownerTenantId,
      capabilityId,
      capabilityVersion,
      idempotencyKey: 'workspace-read-owner-default',
      toStage: 'default',
      operatorActivationOptIn: true,
      reason: 'Enable the exact workspace.read version for its owner tenant.',
    })

    expect(activation.decision).toMatchObject({
      decision: 'applied',
      to_stage: 'default',
    })
    expect(activation.effective).toMatchObject({
      stage: 'default',
      execution_allowed: true,
    })

    await expect(
      rollout.getEffectiveRollout(ownerTenantId, capabilityId, capabilityVersion)
    ).resolves.toMatchObject({
      managed: true,
      stage: 'default',
      execution_allowed: true,
      decision_id: activation.decision.id,
    })
    await expect(
      rollout.getEffectiveRollout(otherTenantId, capabilityId, capabilityVersion)
    ).resolves.toMatchObject({
      managed: true,
      stage: null,
      execution_allowed: false,
      reason: expect.stringContaining('default-denied'),
    })
    await expect(
      rollout.getEffectiveRollout(ownerTenantId, capabilityId, '2.0.1')
    ).resolves.toMatchObject({
      managed: false,
      stage: null,
      execution_allowed: false,
      reason: expect.stringContaining('not registered'),
    })
  })

  it('shows a freshly applied decision on the very next read, not after the cache window', async () => {
    // Applied-decision rows are cached to kill three identical SELECTs per read. That cache is
    // worthless if an operator's change is invisible until it expires, so requestDecision drops
    // the entry on its way out. This reads BEFORE the decision so there is a cached row to beat.
    const rollout = service()
    const before = await rollout.getEffectiveRollout(
      capability.tenantId,
      capability.capabilityId,
      capability.capabilityVersion
    )
    expect(before.stage).not.toBe('shadow')

    await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'cache-invalidation-1',
      toStage: 'shadow',
      reason: 'Evaluate without user-visible routing.',
    })

    const after = await rollout.getEffectiveRollout(
      capability.tenantId,
      capability.capabilityId,
      capability.capabilityVersion
    )
    expect(after).toMatchObject({ managed: true, stage: 'shadow' })
  })

  it('applies shadow for evaluation state but blocks user-visible execution', async () => {
    const rollout = service()
    const result = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'shadow-1',
      toStage: 'shadow',
      reason: 'Evaluate without user-visible routing.',
    })

    expect(result.decision.decision).toBe('applied')
    expect(result.effective).toMatchObject({
      managed: true,
      stage: 'shadow',
      execution_allowed: false,
    })
    await expect(
      rollout.assertExecutionAllowed(
        capability.tenantId,
        capability.capabilityId,
        capability.capabilityVersion
      )
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })

    await expect(
      rollout.assertExecutionAllowed(
        capability.tenantId,
        capability.capabilityId,
        capability.capabilityVersion,
        { executionRole: 'shadow' }
      )
    ).resolves.toMatchObject({ stage: 'shadow', execution_allowed: true })

    await expect(
      rollout.assertExecutionAllowed(
        capability.tenantId,
        capability.capabilityId,
        capability.capabilityVersion,
        { executionRole: 'live_smoke' }
      )
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
  })

  it('automatically authorizes a verified-connection read capability without a rollout decision', async () => {
    const effective = await service().getEffectiveRollout(
      'tenant-1',
      'moco.invoice.latest_n',
      '1.0.0'
    )

    expect(effective).toMatchObject({
      managed: true,
      stage: null,
      execution_allowed: true,
      decision_id: null,
      reason: expect.stringContaining('verified provider access'),
    })
  })

  it('keeps verified-connection reads authorized through shadow and exact emergency restore', async () => {
    const rollout = service()
    const readCapability = {
      tenantId: 'tenant-1',
      capabilityId: 'moco.invoice.latest_n',
      capabilityVersion: '1.0.0',
    }
    const shadow = await rollout.requestDecision({
      ...readCapability,
      idempotencyKey: 'verified-read-shadow',
      toStage: 'shadow',
      reason: 'Collect engineering shadow evidence without changing tenant read authorization.',
    })

    expect(shadow.effective).toMatchObject({
      stage: 'shadow',
      execution_allowed: true,
      emergency_disabled: false,
    })
    await expect(
      rollout.assertExecutionAllowed(
        readCapability.tenantId,
        readCapability.capabilityId,
        readCapability.capabilityVersion
      )
    ).resolves.toMatchObject({ stage: 'shadow', execution_allowed: true })

    const disabled = await rollout.requestDecision({
      ...readCapability,
      idempotencyKey: 'verified-read-emergency-disable',
      expectedDecisionId: shadow.decision.id,
      toStage: 'disabled',
      emergencyDisabled: true,
      reason: 'Stop this exact capability version during an incident.',
    })
    expect(disabled.effective).toMatchObject({
      stage: 'disabled',
      execution_allowed: false,
      emergency_disabled: true,
    })

    const restored = await rollout.requestDecision({
      ...readCapability,
      idempotencyKey: 'verified-read-emergency-restore',
      expectedDecisionId: disabled.decision.id,
      toStage: 'shadow',
      reason: 'Restore the exact engineering stage displaced by emergency disable.',
    })
    expect(restored.decision.decision).toBe('applied')
    expect(restored.effective).toMatchObject({
      stage: 'shadow',
      execution_allowed: true,
      emergency_disabled: false,
    })
  })

  it('stores a rejected promotion when the scorecard is missing and leaves shadow effective', async () => {
    const store = rolloutStore()
    const rollout = service(store)
    await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'shadow-1',
      toStage: 'shadow',
      reason: 'Start shadow evaluation.',
    })

    const result = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'canary-rejected-1',
      toStage: 'canary',
      reason: 'Start canary.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      from_stage: 'shadow',
      to_stage: 'canary',
      reason: 'Promotion requires an exact-version passing scorecard.',
    })
    expect(result.effective).toMatchObject({ stage: 'shadow', execution_allowed: false })
    expect(store.decisions).toHaveLength(2)
  })

  it('rejects a passing scorecard for a different capability version', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-wrong-version',
        capability_id: capability.capabilityId,
        capability_version: '2.0.0',
      },
    ])
    const rollout = service(store)
    await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'wrong-version-shadow',
      toStage: 'shadow',
      reason: 'Establish shadow before requesting canary.',
    })

    const result = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'canary-wrong-version',
      toStage: 'canary',
      scorecardId: 'scorecard-wrong-version',
      reason: 'Start canary.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      reason: 'The requested promotion scorecard does not match the capability version.',
    })
    expect(result.effective).toMatchObject({ stage: 'shadow', managed: true })
  })

  it('applies canary only with a passing exact-version scorecard and no critical regression', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-exact',
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
      },
    ])
    const rollout = service(store)
    await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'canary-shadow',
      toStage: 'shadow',
      reason: 'Complete shadow before requesting canary.',
    })

    const result = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'canary-applied',
      toStage: 'canary',
      scorecardId: 'scorecard-exact',
      reason: 'Exact-version gates passed.',
    })

    expect(result.decision).toMatchObject({
      decision: 'applied',
      to_stage: 'canary',
      scorecard_id: 'scorecard-exact',
    })
    expect(result.effective).toMatchObject({ stage: 'canary', execution_allowed: true })
  })

  it('allows the owner-approved materializer to start directly at real canary', async () => {
    const materializer = {
      tenantId: 'tenant-1',
      capabilityId: 'atomic-units.chat-explicit-materialization',
      capabilityVersion: '1.0.0',
    }
    const store = rolloutStore([
      {
        id: 'materializer-scorecard',
        capability_id: materializer.capabilityId,
        capability_version: materializer.capabilityVersion,
      },
    ])
    const rollout = service(store)

    const result = await rollout.requestDecision({
      ...materializer,
      idempotencyKey: 'materializer-direct-canary',
      toStage: 'canary',
      scorecardId: 'materializer-scorecard',
      directCanaryOptIn: true,
      reason: 'Coordinator owner opt-in after the exact materializer scorecard passed.',
    })

    expect(result.decision).toMatchObject({
      decision: 'applied',
      from_stage: null,
      to_stage: 'canary',
      scorecard_id: 'materializer-scorecard',
    })
    expect(result.effective).toMatchObject({
      stage: 'canary',
      execution_allowed: true,
    })
    expect(result.decision.evidence).toMatchObject({
      transition: {
        direct_canary_opt_in: true,
        direct_canary_allowed: true,
        legal_transition: true,
      },
    })
  })

  it('applies explicit operator activation for the live materializer without a scorecard', async () => {
    const materializer = {
      tenantId: 'tenant-1',
      capabilityId: 'atomic-units.chat-explicit-materialization',
      capabilityVersion: '1.0.0',
    }

    const result = await service(rolloutStore()).requestDecision({
      ...materializer,
      idempotencyKey: 'materializer-operator-live',
      toStage: 'default',
      operatorActivationOptIn: true,
      reason: 'The platform operator explicitly enabled live Atomic Unit materialization.',
    })

    expect(result.decision).toMatchObject({
      decision: 'applied',
      from_stage: null,
      to_stage: 'default',
      scorecard_id: null,
    })
    expect(result.effective).toMatchObject({ stage: 'default', execution_allowed: true })
    expect(result.decision.evidence).toMatchObject({
      transition: {
        operator_activation_opt_in: true,
        operator_activation_allowed: true,
        operator_activation_target_stage: 'default',
        operator_activation_scorecard_required: false,
        target_scorecard_required: false,
        legal_transition: true,
      },
    })
  })

  it('rejects operator activation for a capability without an owner-approved live path', async () => {
    const result = await service(rolloutStore()).requestDecision({
      ...capability,
      idempotencyKey: 'generic-operator-live',
      toStage: 'default',
      operatorActivationOptIn: true,
      reason: 'Attempt an undeclared operator activation.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      reason: expect.stringContaining('Operator activation is not allowed'),
    })
  })

  it('does not allow direct canary without coordinator opt-in', async () => {
    const materializer = {
      tenantId: 'tenant-1',
      capabilityId: 'atomic-units.chat-explicit-materialization',
      capabilityVersion: '1.0.0',
    }
    const store = rolloutStore([
      {
        id: 'materializer-scorecard-no-opt-in',
        capability_id: materializer.capabilityId,
        capability_version: materializer.capabilityVersion,
      },
    ])
    const result = await service(store).requestDecision({
      ...materializer,
      idempotencyKey: 'materializer-direct-canary-without-opt-in',
      toStage: 'canary',
      scorecardId: 'materializer-scorecard-no-opt-in',
      reason: 'Attempt direct materializer canary without coordinator opt-in.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      from_stage: null,
      to_stage: 'canary',
      reason: expect.stringContaining('forward rollout must advance through shadow'),
    })
    expect(result.effective).toMatchObject({ stage: null, execution_allowed: false })
  })

  it.each([
    { fromStage: null, toStage: 'canary' },
    { fromStage: null, toStage: 'preferred' },
    { fromStage: null, toStage: 'default' },
    { fromStage: 'shadow', toStage: 'preferred' },
    { fromStage: 'shadow', toStage: 'default' },
    { fromStage: 'canary', toStage: 'default' },
  ] as const)(
    'rejects a skipped forward transition from $fromStage to $toStage',
    async ({ fromStage, toStage }) => {
      const store = rolloutStore([
        {
          id: 'scorecard-skipped-stage',
          capability_id: capability.capabilityId,
          capability_version: capability.capabilityVersion,
        },
      ])
      const rollout = service(store)
      if (fromStage === 'shadow' || fromStage === 'canary') {
        await rollout.requestDecision({
          ...capability,
          idempotencyKey: `skipped-setup-shadow-${toStage}`,
          toStage: 'shadow',
          reason: 'Establish shadow for skipped-stage validation.',
        })
      }
      if (fromStage === 'canary') {
        await rollout.requestDecision({
          ...capability,
          idempotencyKey: `skipped-setup-canary-${toStage}`,
          toStage: 'canary',
          scorecardId: 'scorecard-skipped-stage',
          reason: 'Establish canary for skipped-stage validation.',
        })
      }

      const result = await rollout.requestDecision({
        ...capability,
        idempotencyKey: `skipped-${fromStage ?? 'unmanaged'}-${toStage}`,
        toStage,
        scorecardId: 'scorecard-skipped-stage',
        reason: 'Attempt to skip a required forward rollout stage.',
      })

      expect(result.decision).toMatchObject({
        decision: 'rejected',
        from_stage: fromStage,
        to_stage: toStage,
        reason: expect.stringContaining('forward rollout must advance through shadow'),
      })
      expect(result.effective.stage).toBe(fromStage)
    }
  )

  it('rejects executable promotion without representative suite and reproduction artifacts', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-unqualified',
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        artifact_kinds: [],
      },
    ])

    const rollout = service(store)
    await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'unqualified-shadow',
      toStage: 'shadow',
      reason: 'Establish shadow before requesting canary.',
    })

    const result = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'canary-unqualified',
      toStage: 'canary',
      scorecardId: 'scorecard-unqualified',
      reason: 'Attempt canary without representative artifacts.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      reason: 'The requested promotion scorecard lacks representative qualification evidence.',
    })
    expect(result.effective).toMatchObject({ stage: 'shadow', managed: true })
  })

  it.each(['email_message', 'email_thread'] as const)(
    'applies %s canary only after reproducing its strict family qualification pair',
    async (sourceFamily) => {
      const emailCapability = {
        tenantId: 'tenant-1',
        capabilityId: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
        capabilityVersion: '1.0.0',
      }
      const scorecardId = `email-scorecard-${sourceFamily}`
      const scorecardHash = emailQualificationHash(14)
      const artifactRows = emailQualificationArtifacts(sourceFamily, {
        id: scorecardId,
        hash: scorecardHash,
      })
      const store = rolloutStore([
        {
          id: scorecardId,
          capability_id: emailCapability.capabilityId,
          capability_version: emailCapability.capabilityVersion,
          scorecard_hash: scorecardHash,
          artifact_rows: artifactRows,
        },
      ])
      const rollout = service(store)
      await rollout.requestDecision({
        ...emailCapability,
        idempotencyKey: `${sourceFamily}-shadow`,
        toStage: 'shadow',
        reason: 'Establish bounded Email extraction shadow.',
      })

      const result = await rollout.requestDecision({
        ...emailCapability,
        idempotencyKey: `${sourceFamily}-canary`,
        toStage: 'canary',
        scorecardId,
        reason: 'Start one-family Email extraction canary.',
      })

      expect(artifactRows[0]!.artifact_hash).not.toBe(
        (artifactRows[0]!.artifact_json as AtomicUnitEmailExtractionQualificationArtifact)
          .artifact_hash
      )
      expect(result.decision).toMatchObject({
        decision: 'applied',
        to_stage: 'canary',
        evidence: {
          scorecard: {
            representative_qualification_present: true,
            email_extraction_canary_qualification_required: true,
            email_extraction_canary_qualification_passed: true,
            email_extraction_qualification_artifact_hash: artifactRows[0]!.artifact_hash,
            email_extraction_qualification_reproduction_artifact_hash:
              artifactRows[1]!.artifact_hash,
          },
        },
      })
      expect(result.effective).toMatchObject({ stage: 'canary', execution_allowed: true })
    }
  )

  it.each(['missing', 'duplicate'] as const)(
    'rejects an Email canary with a %s qualification pair',
    async (failure) => {
      const sourceFamily = 'email_message'
      const emailCapability = {
        tenantId: 'tenant-1',
        capabilityId: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
        capabilityVersion: '1.0.0',
      }
      const scorecardId = `email-scorecard-${failure}`
      const scorecardHash = emailQualificationHash(14)
      const pair = emailQualificationArtifacts(sourceFamily, {
        id: scorecardId,
        hash: scorecardHash,
      })
      const artifactRows = failure === 'missing' ? pair.slice(0, 1) : [pair[0]!, pair[0]!, pair[1]!]
      const store = rolloutStore([
        {
          id: scorecardId,
          capability_id: emailCapability.capabilityId,
          capability_version: emailCapability.capabilityVersion,
          scorecard_hash: scorecardHash,
          artifact_rows: artifactRows,
        },
      ])
      const rollout = service(store)
      await rollout.requestDecision({
        ...emailCapability,
        idempotencyKey: `email-${failure}-shadow`,
        toStage: 'shadow',
        reason: 'Establish Email extraction shadow.',
      })

      const result = await rollout.requestDecision({
        ...emailCapability,
        idempotencyKey: `email-${failure}-canary`,
        toStage: 'canary',
        scorecardId,
        reason: 'Attempt Email canary with a non-unique qualification pair.',
      })

      expect(result.decision).toMatchObject({
        decision: 'rejected',
        reason: expect.stringContaining('no unique durable Email extraction qualification'),
      })
      expect(result.effective.stage).toBe('shadow')
    }
  )

  it('rejects tampered, cross-family, cross-version, and cross-binding Email qualification pairs', async () => {
    const sourceFamily = 'email_message'
    const emailCapability = {
      tenantId: 'tenant-1',
      capabilityId: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
      capabilityVersion: '1.0.0',
    }
    const scorecardHash = emailQualificationHash(14)
    const scenarios = [
      {
        name: 'tampered-input',
        rows: (scorecardId: string) => {
          const rows = emailQualificationArtifacts(sourceFamily, {
            id: scorecardId,
            hash: scorecardHash,
          })
          const tampered = JSON.parse(JSON.stringify(rows))
          tampered[1].artifact_json.expected_qualification_input_hash = emailQualificationHash(15)
          return tampered
        },
      },
      {
        name: 'cross-family',
        rows: (scorecardId: string) =>
          emailQualificationArtifacts('email_thread', {
            id: scorecardId,
            hash: scorecardHash,
          }),
      },
      {
        name: 'cross-version',
        rows: (scorecardId: string) => {
          const rows = emailQualificationArtifacts(sourceFamily, {
            id: scorecardId,
            hash: scorecardHash,
          })
          const tampered = JSON.parse(JSON.stringify(rows))
          tampered[0].artifact_json.binding.capability_version = '2.0.0'
          return tampered
        },
      },
      {
        name: 'cross-build-report-input',
        rows: (scorecardId: string) => {
          const expected = emailQualificationArtifacts(sourceFamily, {
            id: scorecardId,
            hash: scorecardHash,
          })
          const other = emailQualificationArtifacts(
            sourceFamily,
            { id: scorecardId, hash: scorecardHash },
            1
          )
          return [expected[0]!, other[1]!]
        },
      },
      {
        name: 'cross-scorecard',
        rows: () =>
          emailQualificationArtifacts(sourceFamily, {
            id: 'different-tool-broker-scorecard',
            hash: emailQualificationHash(15),
          }),
      },
    ]

    for (const scenario of scenarios) {
      const scorecardId = `email-scorecard-${scenario.name}`
      const store = rolloutStore([
        {
          id: scorecardId,
          capability_id: emailCapability.capabilityId,
          capability_version: emailCapability.capabilityVersion,
          scorecard_hash: scorecardHash,
          artifact_rows: scenario.rows(scorecardId),
        },
      ])
      const rollout = service(store)
      await rollout.requestDecision({
        ...emailCapability,
        idempotencyKey: `email-${scenario.name}-shadow`,
        toStage: 'shadow',
        reason: 'Establish Email extraction shadow.',
      })
      const result = await rollout.requestDecision({
        ...emailCapability,
        idempotencyKey: `email-${scenario.name}-canary`,
        toStage: 'canary',
        scorecardId,
        reason: `Attempt Email canary with ${scenario.name} evidence.`,
      })

      expect(result.decision, scenario.name).toMatchObject({
        decision: 'rejected',
        reason: expect.stringContaining('does not cryptographically reproduce'),
      })
      expect(result.effective.stage, scenario.name).toBe('shadow')
    }
  })

  it('keeps Email preferred promotion on the current generic V3 broader-suite path', async () => {
    const sourceFamily = 'email_message'
    const emailCapability = {
      tenantId: 'tenant-1',
      capabilityId: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
      capabilityVersion: '1.0.0',
    }
    const scorecardId = 'email-scorecard-preferred'
    const scorecardHash = emailQualificationHash(14)
    const emailOnlyStore = rolloutStore([
      {
        id: scorecardId,
        capability_id: emailCapability.capabilityId,
        capability_version: emailCapability.capabilityVersion,
        scorecard_hash: scorecardHash,
        artifact_rows: emailQualificationArtifacts(sourceFamily, {
          id: scorecardId,
          hash: scorecardHash,
        }),
      },
    ])
    seedAppliedStage(emailOnlyStore, 'canary', scorecardId, emailCapability)
    const emailOnlyResult = await service(emailOnlyStore).requestDecision({
      ...emailCapability,
      idempotencyKey: 'email-preferred-email-only',
      toStage: 'preferred',
      scorecardId,
      reason: 'Attempt preferred without generic V3 broader-suite evidence.',
    })
    expect(emailOnlyResult.decision).toMatchObject({
      decision: 'rejected',
      reason: expect.stringContaining('broader-suite/Wave-2 qualification pair'),
    })

    const genericStore = rolloutStore([
      {
        id: scorecardId,
        capability_id: emailCapability.capabilityId,
        capability_version: emailCapability.capabilityVersion,
        scorecard_hash: scorecardHash,
        artifact_rows: qualificationArtifacts({
          capabilityId: emailCapability.capabilityId,
          capabilityVersion: emailCapability.capabilityVersion,
        }),
      },
    ])
    seedAppliedStage(genericStore, 'canary', scorecardId, emailCapability)
    const genericResult = await service(genericStore).requestDecision({
      ...emailCapability,
      idempotencyKey: 'email-preferred-generic-v3',
      toStage: 'preferred',
      scorecardId,
      reason: 'Promote with the current generic V3 broader-suite evidence.',
    })
    expect(genericResult.decision.decision).toBe('applied')
    expect(genericResult.effective.stage).toBe('preferred')
  })

  it('blocks preferred promotion when no durable broader-suite qualification pair exists', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-missing-qualification',
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        artifact_rows: [],
      },
    ])
    seedAppliedStage(store, 'canary', 'scorecard-missing-qualification')

    const result = await service(store).requestDecision({
      ...capability,
      idempotencyKey: 'preferred-missing-qualification',
      toStage: 'preferred',
      scorecardId: 'scorecard-missing-qualification',
      reason: 'Attempt preferred promotion without durable qualification.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      reason: expect.stringContaining('no unique durable broader-suite/Wave-2 qualification pair'),
      evidence: {
        scorecard: {
          current_broader_suite_required: true,
          current_broader_suite_passed: false,
        },
      },
    })
    expect(result.effective.stage).toBe('canary')
  })

  it('blocks preferred promotion when qualification uses a stale canonical policy identity', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-stale-qualification',
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        artifact_rows: qualificationArtifacts({ policyState: 'stale' }),
      },
    ])
    seedAppliedStage(store, 'canary', 'scorecard-stale-qualification')

    const result = await service(store).requestDecision({
      ...capability,
      idempotencyKey: 'preferred-stale-qualification',
      toStage: 'preferred',
      scorecardId: 'scorecard-stale-qualification',
      reason: 'Attempt preferred promotion with stale policy evidence.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      reason: expect.stringContaining('does not prove passing current-policy'),
    })
    expect(result.effective.stage).toBe('canary')
  })

  it('blocks preferred promotion when qualification is for another capability version', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-wrong-qualification-version',
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        artifact_rows: qualificationArtifacts({ capabilityVersion: '2.0.0' }),
      },
    ])
    seedAppliedStage(store, 'canary', 'scorecard-wrong-qualification-version')

    const result = await service(store).requestDecision({
      ...capability,
      idempotencyKey: 'preferred-wrong-qualification-version',
      toStage: 'preferred',
      scorecardId: 'scorecard-wrong-qualification-version',
      reason: 'Attempt preferred promotion with wrong-canonical runtimevidence.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      reason: expect.stringContaining('this exact capability version'),
    })
    expect(result.effective.stage).toBe('canary')
  })

  it.each([
    { fromStage: 'canary', toStage: 'preferred' },
    { fromStage: 'preferred', toStage: 'default' },
  ] as const)(
    'applies $toStage only with current exact-version broader-suite qualification',
    async ({ fromStage, toStage }) => {
      const store = rolloutStore([
        {
          id: `scorecard-valid-${toStage}`,
          capability_id: capability.capabilityId,
          capability_version: capability.capabilityVersion,
          artifact_rows: qualificationArtifacts(),
        },
      ])
      seedAppliedStage(store, fromStage, `scorecard-valid-${toStage}`)

      const result = await service(store).requestDecision({
        ...capability,
        idempotencyKey: `qualified-${toStage}`,
        toStage,
        scorecardId: `scorecard-valid-${toStage}`,
        reason: 'Promote with exact current-policy broader-suite qualification.',
      })

      expect(result.decision).toMatchObject({
        decision: 'applied',
        to_stage: toStage,
        evidence: {
          scorecard: {
            current_broader_suite_required: true,
            current_broader_suite_passed: true,
            representative_suite_artifact_hash: 'a'.repeat(64),
            scorecard_reproduction_artifact_hash: 'b'.repeat(64),
          },
        },
      })
      expect(result.effective.stage).toBe(toStage)
    }
  )

  it('rejects promotion when a passing-labeled scorecard contains a critical regression', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-critical',
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        critical_regression_count: 1,
      },
    ])
    const rollout = service(store)
    await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'critical-shadow',
      toStage: 'shadow',
      reason: 'Establish shadow before requesting canary.',
    })
    const result = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'canary-critical',
      toStage: 'canary',
      scorecardId: 'scorecard-critical',
      reason: 'Attempt canary.',
    })

    expect(result.decision).toMatchObject({
      decision: 'rejected',
      reason: 'The requested promotion scorecard contains a critical regression.',
    })
    expect(result.effective).toMatchObject({ stage: 'shadow', execution_allowed: false })
  })

  it('preserves rollback and permits only exact emergency restore', async () => {
    const store = rolloutStore([
      {
        id: 'scorecard-exact',
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
      },
    ])
    const rollout = service(store)
    await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'rollback-setup-shadow',
      toStage: 'shadow',
      reason: 'Start ordered rollout.',
    })
    const canary = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'rollback-canary-applied',
      toStage: 'canary',
      scorecardId: 'scorecard-exact',
      reason: 'Promote after exact-version gates.',
    })
    const rollback = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'rollback-shadow',
      toStage: 'shadow',
      reason: 'Rollback production exposure.',
    })
    const disabled = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'emergency-disable',
      toStage: 'disabled',
      emergencyDisabled: true,
      reason: 'Incident response.',
    })
    const invalidRestore = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'emergency-restore-skipped-default',
      expectedDecisionId: disabled.decision.id,
      toStage: 'default',
      scorecardId: 'scorecard-exact',
      reason: 'Attempt to restore to a stage other than the displaced stage.',
    })
    const restored = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'emergency-restore-shadow',
      expectedDecisionId: disabled.decision.id,
      toStage: 'shadow',
      reason: 'Restore the exact stage displaced by emergency disable.',
    })

    expect(canary.decision.decision).toBe('applied')
    expect(rollback.decision.decision).toBe('applied')
    expect(rollback.effective.stage).toBe('shadow')
    expect(disabled.effective).toMatchObject({
      stage: 'disabled',
      execution_allowed: false,
      emergency_disabled: true,
    })
    expect(invalidRestore.decision).toMatchObject({
      decision: 'rejected',
      from_stage: 'disabled',
      to_stage: 'default',
      reason: expect.stringContaining('forward rollout must advance through shadow'),
    })
    expect(restored.decision.decision).toBe('applied')
    expect(restored.effective).toMatchObject({
      stage: 'shadow',
      execution_allowed: false,
      emergency_disabled: false,
    })
  })

  it('serializes competing capability decisions and rejects the stale expected state', async () => {
    const store = rolloutStore()
    const rollout = service(store)
    const initial = await rollout.requestDecision({
      ...capability,
      idempotencyKey: 'cas-shadow',
      toStage: 'shadow',
      reason: 'Establish the state captured by both operators.',
    })

    const outcomes = await Promise.allSettled([
      rollout.requestDecision({
        ...capability,
        idempotencyKey: 'cas-disable-a',
        toStage: 'disabled',
        emergencyDisabled: true,
        expectedDecisionId: initial.decision.id,
        reason: 'First concurrent incident decision.',
      }),
      rollout.requestDecision({
        ...capability,
        idempotencyKey: 'cas-disable-b',
        toStage: 'disabled',
        emergencyDisabled: true,
        expectedDecisionId: initial.decision.id,
        reason: 'Second concurrent incident decision.',
      }),
    ])

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected')
    expect(rejected).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'ROLLOUT_STATE_CONFLICT', retryable: true }),
    })
    expect(store.decisions.filter((decision) => decision.decision === 'applied')).toHaveLength(2)
    await expect(
      rollout.getCurrentAppliedDecision(
        capability.tenantId,
        capability.capabilityId,
        capability.capabilityVersion
      )
    ).resolves.toMatchObject({ to_stage: 'disabled', emergency_disabled: true })
  })

  it('returns the immutable prior decision for an idempotent retry', async () => {
    const store = rolloutStore()
    const rollout = service(store)
    const input = {
      ...capability,
      idempotencyKey: 'disable-once',
      toStage: 'disabled' as const,
      reason: 'Disable once.',
    }

    const first = await rollout.requestDecision(input)
    const second = await rollout.requestDecision(input)

    expect(second.decision).toEqual(first.decision)
    expect(store.decisions).toHaveLength(1)
  })

  it('includes the migration-required canonical decision hash in the insert shape', async () => {
    let insertedValues: Record<string, unknown> | null = null
    const query: any = {
      insertInto: vi.fn(() => query),
      values: vi.fn((values: Record<string, unknown>) => {
        insertedValues = values
        return query
      }),
      onConflict: vi.fn((callback: (builder: any) => unknown) => {
        callback({ columns: () => ({ doNothing: () => query }) })
        return query
      }),
      returningAll: vi.fn(() => query),
      executeTakeFirst: vi.fn(async () => ({ id: 'decision-db-shape' })),
    }
    const store = new KyselyToolBrokerRolloutStore(query)
    const decision = {
      tenantId: 'tenant-1',
      capabilityId: 'opportunity.research',
      capabilityVersion: '1.0.0',
      idempotencyKey: 'decision-shape-1',
      fromStage: 'shadow' as const,
      toStage: 'canary' as const,
      decision: 'applied' as const,
      emergencyDisabled: false,
      scorecardId: '11111111-1111-4111-8111-111111111111',
      reason: 'Exact-version scorecard passed.',
      decidedBy: '22222222-2222-4222-8222-222222222222',
      evidence: { schema: 'sara.toolbroker.rollout-decision-evidence.v1' },
    }
    const decisionHash = hashToolBrokerRolloutDecision(decision)

    await store.insertDecision({ ...decision, decisionHash })

    expect(query.insertInto).toHaveBeenCalledWith('tool_broker_capability_rollout_decision')
    expect(decisionHash).toMatch(/^[a-f0-9]{64}$/)
    expect(insertedValues).toMatchObject({
      capability_id: 'opportunity.research',
      capability_version: '1.0.0',
      to_stage: 'canary',
      scorecard_id: '11111111-1111-4111-8111-111111111111',
      decision_hash: decisionHash,
    })
  })
})

describe('Tool Broker model rollout boundary', () => {
  it('keeps rollout-decision writes outside model-invokable production code', () => {
    const sourceRoot = join(__dirname, '../../index')
    const modelInvokableRoots = [
      join(sourceRoot, 'ai-employees'),
      join(sourceRoot, 'toolbroker/internal'),
    ]
    const forbiddenSymbols =
      /\b(?:AtomicUnitRolloutDecisionStore|tool_broker_capability_rollout_decision|requestDecision)\b/
    const violations = modelInvokableRoots.flatMap((root) =>
      productionTypescriptFiles(root).flatMap((path) => {
        const source = readFileSync(path, 'utf8')
        const symbols = [...source.matchAll(new RegExp(forbiddenSymbols.source, 'g'))].map(
          ([symbol]) => symbol
        )
        return symbols.map((symbol) => `${relative(sourceRoot, path)}: ${symbol}`)
      })
    )

    expect(violations).toEqual([])
  })
})
