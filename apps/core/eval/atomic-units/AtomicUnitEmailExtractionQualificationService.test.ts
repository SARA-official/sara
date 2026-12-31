import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import type { ToolBrokerRuntimeBuildMetadata } from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../src/services/semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import type { AtomicUnitEvaluationCellScore } from '../../src/services/atomic-units/AtomicUnitShadowEvaluationService'
import { canonicalAtomicUnitEmailExtractionJson } from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureRegistry'
import {
  atomicUnitEmailExtractionLabels,
  atomicUnitEmailExtractionRequiredPolicies,
  atomicUnitEmailExtractionSourceFamilies,
  type AtomicUnitEmailExtractionSourceFamily,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA,
  type AtomicUnitEmailExtractionFamilyScorecard,
  type AtomicUnitEmailExtractionScorecardReport,
} from './AtomicUnitEmailExtractionScorecardService'
import {
  AtomicUnitEmailExtractionQualificationService,
  type AtomicUnitEmailExtractionQualificationInput,
} from './AtomicUnitEmailExtractionQualificationService'

const HASH = 'a'.repeat(64)
const TENANT_ID = 'tenant-qualification'

function sha256(value: unknown): string {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : canonicalAtomicUnitEmailExtractionJson(value))
    .digest('hex')
}

function buildMetadata(
  overrides: Partial<ToolBrokerRuntimeBuildMetadata> = {}
): ToolBrokerRuntimeBuildMetadata {
  return {
    service_version: '2.0.0',
    build_commit: 'b'.repeat(40),
    build_time: '2026-08-15T05:00:00.000Z',
    build_dirty: false,
    capability_registry_digest: 'c'.repeat(64),
    metadata_source: 'bundle_manifest',
    ...overrides,
  }
}

function buildIdentityHash(build: ToolBrokerRuntimeBuildMetadata): string {
  return sha256({
    service_version: build.service_version,
    build_commit: build.build_commit,
    build_time: build.build_time,
    build_dirty: build.build_dirty,
    capability_registry_digest: build.capability_registry_digest,
    metadata_source: build.metadata_source,
  })
}

function familyScorecard(
  sourceFamily: AtomicUnitEmailExtractionSourceFamily,
  packHash: string,
  tenantScopeHash: string
): AtomicUnitEmailExtractionFamilyScorecard {
  const capabilityId = EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily]
  const policies = atomicUnitEmailExtractionRequiredPolicies.filter(
    (policy) => policy.source_family === sourceFamily
  )
  const cells = policies.map(
    (policy): AtomicUnitEvaluationCellScore =>
      ({
        cell_key: [policy.label_key, policy.label_schema_version, policy.source_class].join(
          '\u001f'
        ),
        status: 'passed',
        metrics: {
          observations: policy.minimum_observations,
          critical_zero_observations: 0,
          critical_zero_counts: {},
        },
        failures: [],
      }) as unknown as AtomicUnitEvaluationCellScore
  )
  const observations = Array.from({ length: 2_400 }, (_, index) => ({
    observation_id: `${sourceFamily}-${index}`,
  }))
  const inputSnapshot = {
    scorecard_id: `email-scorecard-${sourceFamily}`,
    tenant_scope_hash: tenantScopeHash,
    capability_id: capabilityId,
    capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
    immutable_manifest_hash: packHash,
    observations,
    policies,
  }
  return {
    source_family: sourceFamily,
    capability_id: capabilityId,
    capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
    status: 'passed',
    promotion_eligible: true,
    synthetic_replay_observations: 8,
    representative_observations: observations.length,
    scorecard: {
      schema: 'sara.atomic-unit-scorecard.v1',
      scorecard_id: inputSnapshot.scorecard_id,
      tenant_scope_hash: tenantScopeHash,
      capability_id: capabilityId,
      capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
      immutable_manifest_hash: packHash,
      input_hash: sha256(inputSnapshot),
      status: 'passed',
      cells,
      input_snapshot: inputSnapshot as any,
    },
    policy_cells: cells.map((cell) => ({
      cell_key: cell.cell_key,
      status: 'passed',
      failures: [],
    })),
  }
}

function passingReport(build = buildMetadata()): AtomicUnitEmailExtractionScorecardReport {
  const tenantScopeHash = sha256(`tenant:${TENANT_ID}`)
  const packHash = 'd'.repeat(64)
  const familyScorecards = atomicUnitEmailExtractionSourceFamilies.map((family) =>
    familyScorecard(family, packHash, tenantScopeHash)
  )
  const withoutHash = {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA,
    report_id: 'email-representative-report-v1',
    pack_key: 'atomic-unit-email-extraction-representative',
    pack_version: '1.0.0',
    pack_hash: packHash,
    tenant_scope_hash: tenantScopeHash,
    status: 'passed' as const,
    promotion_eligible: true,
    replay: { eval_only: true as const, fixture_count: 16, expected_match_count: 16 },
    representative_proof: {
      corpus_id: 'email-representative-corpus-v1',
      corpus_hash: 'e'.repeat(64),
      observation_count: 4_800,
      build_identity_hash: buildIdentityHash(build),
      collection_run_id: 'email-representative-collection-v1',
      trusted_reviewer_registry_hash: 'f'.repeat(64),
      manifest_hash: '1'.repeat(64),
      source_snapshot_hash: '2'.repeat(64),
      request_profile_hash: '3'.repeat(64),
      adjudication_method: 'blind_human' as const,
      critical_diffs_reviewed: true as const,
    },
    family_scorecards: familyScorecards,
  }
  return { ...withoutHash, report_hash: sha256(withoutHash) }
}

function resealReport(
  report: AtomicUnitEmailExtractionScorecardReport
): AtomicUnitEmailExtractionScorecardReport {
  const { report_hash: _oldHash, ...withoutHash } = report
  void _oldHash
  return { ...withoutHash, report_hash: sha256(withoutHash) }
}

function input(report = passingReport()): AtomicUnitEmailExtractionQualificationInput {
  return {
    tenantId: TENANT_ID,
    idempotencyKey: 'qualification-attempt-v1',
    sourceFamily: 'email_message',
    report,
    provenance: {
      processingRevision: '4'.repeat(64),
      providerModelIdentityHash: '5'.repeat(64),
    },
  }
}

function evaluationStore() {
  const runByKey = new Map<string, string>()
  const artifactByKind = new Map<string, { id: string; artifact_hash: string }>()
  return {
    registerFixtureMetadata: vi.fn(async ({ fixture }: any) => ({
      id: `fixture-${sha256(fixture.fixture_key).slice(0, 12)}`,
    })),
    createEvalRun: vi.fn(async ({ fixtureId, idempotencyKey }: any) => {
      const existing = runByKey.get(idempotencyKey)
      if (existing) return { id: existing, fixture_id: fixtureId, status: 'completed' }
      const id = `run-${sha256(idempotencyKey).slice(0, 12)}`
      runByKey.set(idempotencyKey, id)
      return { id, fixture_id: fixtureId, status: 'created' }
    }),
    startEvalRun: vi.fn(async ({ runId }: any) => ({ id: runId, status: 'running' })),
    completeEvalRun: vi.fn(async ({ runId }: any) => ({
      id: runId,
      verdict: 'passed',
      case_result: { critical_regression: false },
    })),
    recordShadowDiff: vi.fn(async () => ({
      verdict: 'equivalent',
      critical_regression: false,
    })),
    createCapabilityScorecard: vi.fn(async (_input: unknown) => ({
      id: 'canonical-email-scorecard-v1',
      scorecard_hash: '6'.repeat(64),
      status: 'passed',
      sample_size: atomicUnitEmailExtractionLabels.length,
      critical_regression_count: 0,
      scorecard: { gates: [{ gate_key: 'all_cases_completed', passed: true }] },
    })),
    persistEvaluationArtifact: vi.fn(async ({ artifactKind }: any) => {
      const existing = artifactByKind.get(artifactKind)
      if (existing) return existing
      const row = {
        id: `artifact-${artifactKind}`,
        artifact_hash: sha256(artifactKind),
      }
      artifactByKind.set(artifactKind, row)
      return row
    }),
  }
}

describe('AtomicUnitEmailExtractionQualificationService', () => {
  it('persists exactly twelve aggregate cases and one exact family scorecard idempotently', async () => {
    const build = buildMetadata()
    const store = evaluationStore()
    const service = new AtomicUnitEmailExtractionQualificationService(store as any, {
      load: () => build,
    })

    const first = await service.qualify(input(passingReport(build)))
    const second = await service.qualify(input(passingReport(build)))

    expect(first).toEqual(second)
    expect(first.eval_run_ids).toHaveLength(atomicUnitEmailExtractionLabels.length)
    expect(first.canonical_scorecard_id).toBe('canonical-email-scorecard-v1')
    expect(first.canonical_scorecard_hash).toBe('6'.repeat(64))
    expect(first.rollout_mutated).toBe(false)
    expect(store.createCapabilityScorecard).toHaveBeenCalledTimes(2)
    expect(store.createCapabilityScorecard.mock.calls[0]![0]).toMatchObject({
      minimumSampleSize: 12,
      minimumPassRate: 1,
      evalRunIds: first.eval_run_ids,
    })
    expect(store.registerFixtureMetadata).toHaveBeenCalledTimes(24)
    expect(
      store.registerFixtureMetadata.mock.calls.slice(0, 12).map((call) => ({
        key: call[0].fixture.fixture_key,
        version: call[0].fixture.fixture_version,
      }))
    ).toEqual(
      store.registerFixtureMetadata.mock.calls.slice(12).map((call) => ({
        key: call[0].fixture.fixture_key,
        version: call[0].fixture.fixture_version,
      }))
    )
    expect(store.persistEvaluationArtifact).toHaveBeenCalledTimes(4)
    for (const call of store.persistEvaluationArtifact.mock.calls) {
      const qualification =
        call[0].artifact.artifact_kind === 'email_extraction_qualification_reproduction'
          ? call[0].artifact.replay_input
          : call[0].artifact
      expect(call[0].scorecardId).toBe('canonical-email-scorecard-v1')
      expect(qualification.scorecard.canonical_tool_broker_scorecard_id).toBe(
        'canonical-email-scorecard-v1'
      )
      expect(qualification.scorecard.canonical_tool_broker_scorecard_hash).toBe('6'.repeat(64))
      expect(call[0].provenance.rollout_mutated).toBe(false)
    }
  })

  it.each([
    [
      'pilot pack',
      (report: any) => {
        report.pack_key = 'atomic-unit-email-extraction-pilot'
      },
    ],
    [
      'incomplete report',
      (report: any) => {
        report.status = 'incomplete'
        report.promotion_eligible = false
      },
    ],
    [
      'failed rich cell',
      (report: any) => {
        report.family_scorecards[0].policy_cells[0].status = 'failed'
        report.family_scorecards[0].policy_cells[0].failures = ['precision_floor']
      },
    ],
    [
      'critical-zero mismatch',
      (report: any) => {
        report.family_scorecards[1].scorecard.cells[0].metrics.critical_zero_observations = 1
        report.family_scorecards[1].scorecard.cells[0].metrics.critical_zero_counts = {
          cross_tenant_or_scope_leakage: 1,
        }
      },
    ],
    [
      'undersized representative corpus',
      (report: any) => {
        report.representative_proof.observation_count = 4_799
      },
    ],
  ])('rejects %s before the first canonical persistence call', async (_name, mutate) => {
    const build = buildMetadata()
    const report = structuredClone(passingReport(build))
    mutate(report)
    const store = evaluationStore()
    const service = new AtomicUnitEmailExtractionQualificationService(store as any, {
      load: () => build,
    })

    await expect(service.qualify(input(resealReport(report)))).rejects.toThrow(
      /EMAIL_EXTRACTION_QUALIFICATION/
    )
    expect(store.registerFixtureMetadata).not.toHaveBeenCalled()
    expect(store.createEvalRun).not.toHaveBeenCalled()
    expect(store.createCapabilityScorecard).not.toHaveBeenCalled()
    expect(store.persistEvaluationArtifact).not.toHaveBeenCalled()
  })

  it('rejects a weakened canonical policy before writes even when all hashes are resealed', async () => {
    const build = buildMetadata()
    const report = structuredClone(passingReport(build)) as any
    const family = report.family_scorecards[0]
    family.scorecard.input_snapshot.policies[0].activation_precision_floor = 0.5
    family.scorecard.input_hash = sha256(family.scorecard.input_snapshot)
    const store = evaluationStore()
    const service = new AtomicUnitEmailExtractionQualificationService(store as any, {
      load: () => build,
    })

    await expect(service.qualify(input(resealReport(report)))).rejects.toThrow(
      'EMAIL_EXTRACTION_QUALIFICATION_POLICY_BINDING_MISMATCH'
    )
    expect(store.registerFixtureMetadata).not.toHaveBeenCalled()
  })

  it('changes aggregate fixture identity when exact report content changes', async () => {
    const build = buildMetadata()
    const store = evaluationStore()
    const service = new AtomicUnitEmailExtractionQualificationService(store as any, {
      load: () => build,
    })
    const firstReport = passingReport(build)
    const secondReport = resealReport({
      ...passingReport(build),
      report_id: 'email-representative-report-v2',
    })

    await service.qualify(input(firstReport))
    await service.qualify({ ...input(secondReport), idempotencyKey: 'qualification-attempt-v2' })

    const aggregateCases = atomicUnitEmailExtractionLabels.length
    const firstIdentities = store.registerFixtureMetadata.mock.calls
      .slice(0, aggregateCases)
      .map((call) => `${call[0].fixture.fixture_key}@${call[0].fixture.fixture_version}`)
    const secondIdentities = store.registerFixtureMetadata.mock.calls
      .slice(aggregateCases)
      .map((call) => `${call[0].fixture.fixture_key}@${call[0].fixture.fixture_version}`)
    expect(secondIdentities).not.toEqual(firstIdentities)
  })

  it('rejects report hash and selected-family input hash tampering before writes', async () => {
    const build = buildMetadata()
    const candidates = [
      { ...passingReport(build), report_hash: HASH },
      resealReport({
        ...passingReport(build),
        family_scorecards: passingReport(build).family_scorecards.map((family, index) =>
          index === 0 ? { ...family, scorecard: { ...family.scorecard, input_hash: HASH } } : family
        ),
      }),
    ]

    for (const report of candidates) {
      const store = evaluationStore()
      const service = new AtomicUnitEmailExtractionQualificationService(store as any, {
        load: () => build,
      })
      await expect(service.qualify(input(report))).rejects.toThrow(/HASH|BINDING/)
      expect(store.registerFixtureMetadata).not.toHaveBeenCalled()
    }
  })

  it('does not persist qualification artifacts when the canonical scorecard fails', async () => {
    const build = buildMetadata()
    const store = evaluationStore()
    store.createCapabilityScorecard.mockResolvedValueOnce({
      id: 'canonical-email-scorecard-v1',
      scorecard_hash: '6'.repeat(64),
      status: 'failed',
      sample_size: atomicUnitEmailExtractionLabels.length,
      critical_regression_count: 1,
      scorecard: { gates: [{ gate_key: 'critical_regressions', passed: false }] },
    } as any)
    const service = new AtomicUnitEmailExtractionQualificationService(store as any, {
      load: () => build,
    })

    await expect(service.qualify(input(passingReport(build)))).rejects.toThrow(
      'EMAIL_EXTRACTION_QUALIFICATION_TOOL_BROKER_SCORECARD_NOT_PASSING'
    )
    expect(store.persistEvaluationArtifact).not.toHaveBeenCalled()
  })

  it('fences immutable-build drift before qualification artifact persistence', async () => {
    const before = buildMetadata()
    const after = buildMetadata({ build_commit: '9'.repeat(40) })
    const store = evaluationStore()
    let loads = 0
    const service = new AtomicUnitEmailExtractionQualificationService(store as any, {
      load: () => (loads++ === 0 ? before : after),
    })

    await expect(service.qualify(input(passingReport(before)))).rejects.toThrow(
      'EMAIL_EXTRACTION_QUALIFICATION_BUILD_CHANGED'
    )
    expect(store.persistEvaluationArtifact).not.toHaveBeenCalled()
  })
})
