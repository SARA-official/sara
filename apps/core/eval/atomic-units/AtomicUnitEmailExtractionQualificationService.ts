import { createHash } from 'node:crypto'

import {
  ToolBrokerEvaluationService,
  hashToolBrokerVersionBundle,
  normalizeToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import {
  assertImmutablePromotionBuildMetadata,
  type ToolBrokerRuntimeBuildMetadata,
} from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import {
  TOOL_BROKER_EVAL_ARTIFACT_SCHEMA,
  type ToolBrokerBaselineFixture,
  type ToolBrokerEvalArtifact,
  type ToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/types'
import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../src/services/atomic-units/EmailAtomicUnitMaterializationContract'
import type { AtomicUnitEvaluationCellScore } from '../../src/services/atomic-units/AtomicUnitShadowEvaluationService'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA,
  buildAtomicUnitEmailExtractionQualification,
  createAtomicUnitEmailExtractionQualificationReproduction,
  hashAtomicUnitEmailExtractionQualificationPolicyCellCase,
  reproduceAtomicUnitEmailExtractionQualification,
  type AtomicUnitEmailExtractionExpectedQualificationIdentity,
  type AtomicUnitEmailExtractionQualificationReplayInput,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionQualificationContracts'
import { canonicalAtomicUnitEmailExtractionJson } from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureRegistry'
import {
  atomicUnitEmailExtractionCellIdentity,
  atomicUnitEmailExtractionLabels,
  atomicUnitEmailExtractionRequiredPolicies,
  type AtomicUnitEmailExtractionSourceFamily,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA,
  type AtomicUnitEmailExtractionFamilyScorecard,
  type AtomicUnitEmailExtractionScorecardReport,
} from './AtomicUnitEmailExtractionScorecardService'

const CURRENT_PILOT_PACK_KEY = 'atomic-unit-email-extraction-pilot'
const QUALIFICATION_ADAPTER_ID = 'atomic-unit-email-extraction-qualification'
const QUALIFICATION_ADAPTER_VERSION = '1.0.0'
const TOOL_BROKER_CELL_COUNT = atomicUnitEmailExtractionLabels.length
const REPRESENTATIVE_OBSERVATIONS_PER_FAMILY = atomicUnitEmailExtractionRequiredPolicies
  .filter((policy) => policy.source_family === 'email_message')
  .reduce((sum, policy) => sum + policy.minimum_observations, 0)
const REPRESENTATIVE_OBSERVATIONS_TOTAL = REPRESENTATIVE_OBSERVATIONS_PER_FAMILY * 2
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const MAX_QUALIFICATION_ARTIFACT_BYTES = 32 * 1024 * 1024

type CanonicalEvaluationStore = Pick<
  ToolBrokerEvaluationService,
  | 'registerFixtureMetadata'
  | 'createEvalRun'
  | 'startEvalRun'
  | 'completeEvalRun'
  | 'recordShadowDiff'
  | 'createCapabilityScorecard'
  | 'persistEvaluationArtifact'
>

export interface AtomicUnitEmailExtractionQualificationProvenance {
  readonly processingRevision: string
  readonly providerModelIdentityHash: string
}

export interface AtomicUnitEmailExtractionQualificationInput {
  readonly tenantId: string
  readonly idempotencyKey: string
  readonly sourceFamily: AtomicUnitEmailExtractionSourceFamily
  readonly report: AtomicUnitEmailExtractionScorecardReport
  readonly provenance: AtomicUnitEmailExtractionQualificationProvenance
}

export interface AtomicUnitEmailExtractionQualificationOutput {
  readonly qualification_id: string
  readonly source_family: AtomicUnitEmailExtractionSourceFamily
  readonly capability_id: string
  readonly capability_version: string
  readonly report_hash: string
  readonly family_scorecard_input_hash: string
  readonly canonical_scorecard_id: string
  readonly canonical_scorecard_hash: string
  readonly qualification_artifact_id: string
  readonly qualification_artifact_hash: string
  readonly reproduction_artifact_id: string
  readonly reproduction_artifact_hash: string
  readonly eval_run_ids: readonly string[]
  readonly rollout_mutated: false
}

export interface AtomicUnitEmailExtractionQualificationBuildBoundary {
  load(): ToolBrokerRuntimeBuildMetadata
}

const runtimeBuildBoundary: AtomicUnitEmailExtractionQualificationBuildBoundary = {
  load: () => assertImmutablePromotionBuildMetadata(),
}

export class AtomicUnitEmailExtractionQualificationService {
  constructor(
    private readonly evaluations: CanonicalEvaluationStore,
    private readonly buildBoundary: AtomicUnitEmailExtractionQualificationBuildBoundary = runtimeBuildBoundary
  ) {}

  async qualify(
    input: AtomicUnitEmailExtractionQualificationInput
  ): Promise<AtomicUnitEmailExtractionQualificationOutput> {
    const normalized = normalizeInput(input)
    const buildBefore = assertImmutablePromotionBuildMetadata(this.buildBoundary.load())
    const buildIdentityHash = hashBuildIdentity(buildBefore)
    const validated = validateReportBeforePersistence(normalized, buildIdentityHash)
    const versionBundle = createToolBrokerVersionBundle({
      report: normalized.report,
      family: normalized.sourceFamily,
      provenance: normalized.provenance,
      build: buildBefore,
    })
    const qualificationId = qualificationIdentity(normalized, versionBundle)
    const evalRunIds: string[] = []
    for (const cell of validated.cells) {
      const fixture = aggregateCellFixture({
        family: normalized.sourceFamily,
        capabilityId: validated.family.capability_id,
        capabilityVersion: validated.family.capability_version,
        report: normalized.report,
        cell,
        buildTime: buildBefore.build_time!,
      })
      const artifact = fixture.baseline
      const fixtureRow = await this.evaluations.registerFixtureMetadata({
        tenantId: normalized.tenantId,
        packKey: normalized.report.pack_key,
        packVersion: normalized.report.pack_version,
        packHash: normalized.report.pack_hash,
        sourceRef: `email-extraction-scorecard:${normalized.report.report_hash}#${sha256(cell.cell_key)}`,
        fixture,
      })
      const evalRun = await this.evaluations.createEvalRun({
        tenantId: normalized.tenantId,
        fixtureId: fixtureRow.id,
        idempotencyKey: `email-extraction-cell:${sha256({
          qualification_id: qualificationId,
          cell_key: cell.cell_key,
        })}`,
        evalName: `Email extraction ${normalized.sourceFamily} ${cell.cell_key}`.slice(0, 200),
        mode: 'shadow',
        capabilityId: validated.family.capability_id,
        capabilityVersion: validated.family.capability_version,
        versionBundle,
      })
      if (evalRun.status === 'created' || evalRun.status === 'running') {
        await this.evaluations.startEvalRun({ tenantId: normalized.tenantId, runId: evalRun.id })
      } else if (evalRun.status !== 'completed') {
        throw new Error(
          `EMAIL_EXTRACTION_QUALIFICATION_EVAL_RUN_${String(evalRun.status).toUpperCase()}`
        )
      }
      const completed = await this.evaluations.completeEvalRun({
        tenantId: normalized.tenantId,
        runId: evalRun.id,
        fixture,
        artifact,
      })
      const shadow = await this.evaluations.recordShadowDiff({
        tenantId: normalized.tenantId,
        runId: evalRun.id,
        fixture,
        artifact,
      })
      if (
        completed.verdict !== 'passed' ||
        completed.case_result?.critical_regression ||
        shadow?.verdict === 'regressed' ||
        shadow?.critical_regression
      ) {
        throw new Error('EMAIL_EXTRACTION_QUALIFICATION_CELL_PERSISTENCE_FAILED')
      }
      evalRunIds.push(evalRun.id)
    }

    if (evalRunIds.length !== TOOL_BROKER_CELL_COUNT) {
      throw new Error('EMAIL_EXTRACTION_QUALIFICATION_CASE_COUNT_MISMATCH')
    }
    const scorecard = await this.evaluations.createCapabilityScorecard({
      tenantId: normalized.tenantId,
      capabilityId: validated.family.capability_id,
      capabilityVersion: validated.family.capability_version,
      minimumSampleSize: TOOL_BROKER_CELL_COUNT,
      minimumPassRate: 1,
      maximumP95WallClockMs: null,
      expectedVersionBundle: versionBundle,
      expectedVersionBundleHash: hashToolBrokerVersionBundle(versionBundle),
      evalRunIds,
      anchorEvalRunId: evalRunIds[0]!,
      idempotencyKey: `email-extraction-scorecard:${sha256(qualificationId)}`,
    })
    if (
      scorecard.status !== 'passed' ||
      Number(scorecard.sample_size) !== TOOL_BROKER_CELL_COUNT ||
      Number(scorecard.critical_regression_count) !== 0 ||
      !Array.isArray(scorecard.scorecard?.gates) ||
      scorecard.scorecard.gates.some((gate: { passed?: boolean }) => gate.passed !== true)
    ) {
      throw new Error('EMAIL_EXTRACTION_QUALIFICATION_TOOL_BROKER_SCORECARD_NOT_PASSING')
    }

    assertSameBuild(buildBefore, this.buildBoundary.load())
    const expectedIdentity = qualificationExpectedIdentity({
      qualificationId,
      report: normalized.report,
      family: validated.family,
      sourceFamily: normalized.sourceFamily,
      provenance: normalized.provenance,
      buildIdentityHash,
      canonicalScorecardId: scorecard.id,
      canonicalScorecardHash: scorecard.scorecard_hash,
    })
    const replayInput = createQualificationReplayInput({
      expectedIdentity,
      family: validated.family,
      sourceFamily: normalized.sourceFamily,
    })
    const qualification = buildAtomicUnitEmailExtractionQualification(replayInput)
    const reproduction = createAtomicUnitEmailExtractionQualificationReproduction(replayInput)
    reproduceAtomicUnitEmailExtractionQualification(reproduction, expectedIdentity)
    assertBoundedArtifact(qualification, 'qualification')
    assertBoundedArtifact(reproduction, 'reproduction')
    const artifactProvenance = {
      qualification_id: qualificationId,
      report_hash: normalized.report.report_hash,
      family_scorecard_input_hash: validated.family.scorecard.input_hash,
      tool_broker_scorecard_hash: scorecard.scorecard_hash,
      exact_eval_run_ids: [...evalRunIds].sort(),
      rollout_mutated: false,
    }
    const qualificationRow = await this.evaluations.persistEvaluationArtifact({
      tenantId: normalized.tenantId,
      capabilityId: validated.family.capability_id,
      capabilityVersion: validated.family.capability_version,
      evalRunId: evalRunIds[0],
      scorecardId: scorecard.id,
      artifactKind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
      schemaVersion: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
      idempotencyKey: `email-extraction-qualification:${sha256(qualificationId)}`,
      artifact: qualification,
      provenance: artifactProvenance,
    })
    const reproductionRow = await this.evaluations.persistEvaluationArtifact({
      tenantId: normalized.tenantId,
      capabilityId: validated.family.capability_id,
      capabilityVersion: validated.family.capability_version,
      evalRunId: evalRunIds[0],
      scorecardId: scorecard.id,
      artifactKind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND,
      schemaVersion: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA,
      idempotencyKey: `email-extraction-qualification-reproduction:${sha256(qualificationId)}`,
      artifact: reproduction,
      provenance: artifactProvenance,
    })
    assertSameBuild(buildBefore, this.buildBoundary.load())

    return Object.freeze({
      qualification_id: qualificationId,
      source_family: normalized.sourceFamily,
      capability_id: validated.family.capability_id,
      capability_version: validated.family.capability_version,
      report_hash: normalized.report.report_hash,
      family_scorecard_input_hash: validated.family.scorecard.input_hash,
      canonical_scorecard_id: scorecard.id,
      canonical_scorecard_hash: scorecard.scorecard_hash,
      qualification_artifact_id: qualificationRow.id,
      qualification_artifact_hash: qualificationRow.artifact_hash,
      reproduction_artifact_id: reproductionRow.id,
      reproduction_artifact_hash: reproductionRow.artifact_hash,
      eval_run_ids: Object.freeze([...evalRunIds]),
      rollout_mutated: false as const,
    })
  }
}

function normalizeInput(input: AtomicUnitEmailExtractionQualificationInput) {
  const tenantId = input.tenantId.trim()
  const idempotencyKey = input.idempotencyKey.trim()
  if (!tenantId || !idempotencyKey) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_IDENTITY_REQUIRED')
  }
  if (!SHA256_PATTERN.test(input.provenance.processingRevision)) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_PROCESSING_REVISION_INVALID')
  }
  if (!SHA256_PATTERN.test(input.provenance.providerModelIdentityHash)) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_MODEL_IDENTITY_INVALID')
  }
  return { ...input, tenantId, idempotencyKey }
}

function validateReportBeforePersistence(
  input: ReturnType<typeof normalizeInput>,
  buildIdentityHash: string
): { family: AtomicUnitEmailExtractionFamilyScorecard; cells: AtomicUnitEvaluationCellScore[] } {
  const report = input.report
  if (report.schema !== ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REPORT_SCHEMA_INVALID')
  }
  const { report_hash: reportHash, ...withoutHash } = report
  if (sha256(withoutHash) !== reportHash) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REPORT_HASH_MISMATCH')
  }
  if (
    report.pack_key === CURRENT_PILOT_PACK_KEY ||
    /(?:^|[._-])pilot(?:[._-]|$)/i.test(report.pack_key) ||
    /(?:^|[._-])pilot(?:[._-]|$)/i.test(report.pack_version)
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_PILOT_FORBIDDEN')
  }
  if (report.tenant_scope_hash !== sha256(`tenant:${input.tenantId}`)) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_TENANT_SCOPE_MISMATCH')
  }
  if (report.status !== 'passed' || report.promotion_eligible !== true) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REPORT_NOT_PASSING')
  }
  if (
    !report.representative_proof ||
    report.representative_proof.observation_count < REPRESENTATIVE_OBSERVATIONS_TOTAL ||
    report.representative_proof.build_identity_hash !== buildIdentityHash ||
    report.representative_proof.critical_diffs_reviewed !== true
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REPRESENTATIVE_PROOF_INVALID')
  }
  if (
    report.family_scorecards.length !== 2 ||
    report.representative_proof.observation_count !==
      report.family_scorecards.reduce((sum, family) => sum + family.representative_observations, 0)
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REPRESENTATIVE_COUNT_MISMATCH')
  }
  const familyBySource = new Map(
    report.family_scorecards.map((candidate) => [candidate.source_family, candidate])
  )
  if (
    familyBySource.size !== 2 ||
    report.family_scorecards.some((candidate) => candidate.status !== 'passed')
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_FAMILY_NOT_PASSING')
  }
  const validated = new Map<
    AtomicUnitEmailExtractionSourceFamily,
    { family: AtomicUnitEmailExtractionFamilyScorecard; cells: AtomicUnitEvaluationCellScore[] }
  >()
  for (const sourceFamily of ['email_message', 'email_thread'] as const) {
    const candidate = familyBySource.get(sourceFamily)
    if (!candidate) throw new Error('EMAIL_EXTRACTION_QUALIFICATION_FAMILY_NOT_PASSING')
    validated.set(sourceFamily, validateFamilyBeforePersistence(candidate, sourceFamily, report))
  }
  return validated.get(input.sourceFamily)!
}

function validateFamilyBeforePersistence(
  family: AtomicUnitEmailExtractionFamilyScorecard,
  sourceFamily: AtomicUnitEmailExtractionSourceFamily,
  report: AtomicUnitEmailExtractionScorecardReport
): { family: AtomicUnitEmailExtractionFamilyScorecard; cells: AtomicUnitEvaluationCellScore[] } {
  const expectedCapabilityId =
    EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily]
  if (
    family.source_family !== sourceFamily ||
    family.capability_id !== expectedCapabilityId ||
    family.capability_version !== EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION ||
    family.status !== 'passed' ||
    family.promotion_eligible !== true ||
    family.representative_observations < REPRESENTATIVE_OBSERVATIONS_PER_FAMILY ||
    family.scorecard.status !== 'passed' ||
    family.scorecard.capability_id !== expectedCapabilityId ||
    family.scorecard.capability_version !== EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION ||
    family.scorecard.tenant_scope_hash !== report.tenant_scope_hash ||
    family.scorecard.immutable_manifest_hash !== report.pack_hash ||
    family.scorecard.input_hash !== sha256(family.scorecard.input_snapshot) ||
    family.scorecard.input_snapshot.policies.length !== TOOL_BROKER_CELL_COUNT ||
    family.scorecard.input_snapshot.observations.length !== family.representative_observations
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_FAMILY_BINDING_MISMATCH')
  }
  const richCells = new Map(family.policy_cells.map((cell) => [cell.cell_key, cell]))
  const cells = [...family.scorecard.cells].sort((left, right) =>
    left.cell_key.localeCompare(right.cell_key)
  )
  if (
    cells.length !== TOOL_BROKER_CELL_COUNT ||
    richCells.size !== TOOL_BROKER_CELL_COUNT ||
    family.policy_cells.length !== TOOL_BROKER_CELL_COUNT
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_CELL_COUNT_MISMATCH')
  }
  const requiredPolicies = new Map(
    atomicUnitEmailExtractionRequiredPolicies
      .filter((policy) => policy.source_family === sourceFamily)
      .map((policy) => [
        [policy.label_key, policy.label_schema_version, policy.source_class].join('\u001f'),
        policy,
      ])
  )
  if (
    requiredPolicies.size !== TOOL_BROKER_CELL_COUNT ||
    canonicalAtomicUnitEmailExtractionJson(family.scorecard.input_snapshot.policies) !==
      canonicalAtomicUnitEmailExtractionJson(
        atomicUnitEmailExtractionRequiredPolicies.filter(
          (policy) => policy.source_family === sourceFamily
        )
      )
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_POLICY_BINDING_MISMATCH')
  }
  let representativeObservations = 0
  for (const cell of cells) {
    const rich = richCells.get(cell.cell_key)
    const policy = requiredPolicies.get(cell.cell_key)
    if (
      cell.status !== 'passed' ||
      cell.failures.length > 0 ||
      !policy ||
      cell.metrics.observations < policy.minimum_observations ||
      !rich ||
      rich.status !== 'passed' ||
      rich.failures.length > 0 ||
      cell.metrics.critical_zero_observations !== 0 ||
      Object.values(cell.metrics.critical_zero_counts).some((count) => Number(count) !== 0)
    ) {
      throw new Error('EMAIL_EXTRACTION_QUALIFICATION_CELL_NOT_PASSING')
    }
    representativeObservations += cell.metrics.observations
  }
  if (representativeObservations !== family.representative_observations) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REPRESENTATIVE_COUNT_MISMATCH')
  }
  return { family, cells }
}

function qualificationExpectedIdentity(input: {
  qualificationId: string
  report: AtomicUnitEmailExtractionScorecardReport
  family: AtomicUnitEmailExtractionFamilyScorecard
  sourceFamily: AtomicUnitEmailExtractionSourceFamily
  provenance: AtomicUnitEmailExtractionQualificationProvenance
  buildIdentityHash: string
  canonicalScorecardId: string
  canonicalScorecardHash: string
}): AtomicUnitEmailExtractionExpectedQualificationIdentity {
  const proof = input.report.representative_proof!
  const versionBundle = {
    build_identity_hash: input.buildIdentityHash,
    processing_revision: input.provenance.processingRevision,
    prompt_version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[input.sourceFamily],
    provider_model_identity_hash: input.provenance.providerModelIdentityHash,
    source_snapshot_hash: proof.source_snapshot_hash,
    request_profile_hash: proof.request_profile_hash,
    manifest_hash: proof.manifest_hash,
  }
  return {
    qualification_id: input.qualificationId,
    source_family: input.sourceFamily,
    binding: {
      tenant_scope_hash: input.report.tenant_scope_hash,
      capability_id: input.family.capability_id,
      capability_version: input.family.capability_version,
      pack_key: input.report.pack_key,
      pack_version: input.report.pack_version,
      pack_hash: input.report.pack_hash,
      corpus_id: proof.corpus_id,
      corpus_hash: proof.corpus_hash,
      corpus_observation_count: proof.observation_count,
      collection_run_id: proof.collection_run_id,
      trusted_reviewer_registry_hash: proof.trusted_reviewer_registry_hash,
      adjudication_method: proof.adjudication_method,
      critical_diffs_reviewed: true,
      version_bundle: versionBundle,
      version_bundle_hash: sha256(versionBundle),
    },
    scorecard: {
      report_id: input.report.report_id,
      report_hash: input.report.report_hash,
      report_status: input.report.status,
      report_promotion_eligible: input.report.promotion_eligible,
      family_scorecard_id: input.family.scorecard.scorecard_id,
      family_scorecard_hash: sha256(input.family.scorecard),
      family_scorecard_input_hash: input.family.scorecard.input_hash,
      canonical_tool_broker_scorecard_id: input.canonicalScorecardId,
      canonical_tool_broker_scorecard_hash: input.canonicalScorecardHash,
      family_status: input.family.status,
      family_promotion_eligible: input.family.promotion_eligible,
      representative_observations: input.family.representative_observations,
      synthetic_replay_observations: input.family.synthetic_replay_observations,
    },
  }
}

function createQualificationReplayInput(input: {
  expectedIdentity: AtomicUnitEmailExtractionExpectedQualificationIdentity
  family: AtomicUnitEmailExtractionFamilyScorecard
  sourceFamily: AtomicUnitEmailExtractionSourceFamily
}): AtomicUnitEmailExtractionQualificationReplayInput {
  const coreByKey = new Map(input.family.scorecard.cells.map((cell) => [cell.cell_key, cell]))
  const policyCellCases = atomicUnitEmailExtractionLabels.map((labelKey) => {
    const cellKey = [labelKey, '1.0.0', 'model_inferred'].join('\u001f')
    const core = coreByKey.get(cellKey)
    const rich = input.family.policy_cells.find((cell) => cell.cell_key === cellKey)
    if (!core || !rich || core.status !== 'passed' || rich.status !== 'passed') {
      throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REQUIRED_CELL_MISSING')
    }
    const withoutHash = {
      source_family: input.sourceFamily,
      label_key: labelKey,
      label_schema_version: '1.0.0' as const,
      source_class: 'model_inferred' as const,
      policy_identity: atomicUnitEmailExtractionCellIdentity({
        label_key: labelKey,
        source_class: 'model_inferred',
        source_family: input.sourceFamily,
      }),
      cell_key: cellKey,
      status: 'passed' as const,
    }
    return {
      ...withoutHash,
      case_hash: hashAtomicUnitEmailExtractionQualificationPolicyCellCase(withoutHash),
    }
  })
  return {
    qualification_id: input.expectedIdentity.qualification_id,
    source_family: input.sourceFamily,
    binding: input.expectedIdentity.binding,
    scorecard: input.expectedIdentity.scorecard,
    policy_cell_cases: policyCellCases,
  }
}

function createToolBrokerVersionBundle(input: {
  report: AtomicUnitEmailExtractionScorecardReport
  family: AtomicUnitEmailExtractionSourceFamily
  provenance: AtomicUnitEmailExtractionQualificationProvenance
  build: ToolBrokerRuntimeBuildMetadata
}): ToolBrokerVersionBundle {
  const proof = input.report.representative_proof!
  return normalizeToolBrokerVersionBundle({
    service_version: input.build.service_version,
    build_commit: input.build.build_commit,
    build_time: input.build.build_time,
    capability_snapshot_id: null,
    capability_snapshot_hash: null,
    capability_id: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[input.family],
    capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
    adapter_id: QUALIFICATION_ADAPTER_ID,
    adapter_version: QUALIFICATION_ADAPTER_VERSION,
    manifest_id: input.report.pack_key,
    manifest_version: input.report.pack_version,
    manifest_hash: proof.manifest_hash,
    normalized_schema_version: input.report.schema,
    model_id: input.provenance.providerModelIdentityHash,
    index_versions: {
      email_extraction_fixture_pack: input.report.pack_hash,
      representative_corpus: proof.corpus_hash,
      processing_revision: input.provenance.processingRevision,
    },
  })
}

function aggregateCellFixture(input: {
  family: AtomicUnitEmailExtractionSourceFamily
  capabilityId: string
  capabilityVersion: string
  report: AtomicUnitEmailExtractionScorecardReport
  cell: AtomicUnitEvaluationCellScore
  buildTime: string
}): ToolBrokerBaselineFixture {
  const semanticKey = `email-cell:${input.cell.cell_key.split('\u001f')[0]}`
  const checks = {
    cell_status_passed: true,
    rich_policy_passed: true,
    critical_zero_preserved: true,
    representative_evidence_bound: true,
    rollout_mutation_absent: true,
  }
  const artifact: ToolBrokerEvalArtifact = {
    schema: TOOL_BROKER_EVAL_ARTIFACT_SCHEMA,
    terminal_state: 'completed',
    selected: {
      capability_id: input.capabilityId,
      capability_version: input.capabilityVersion,
      provider: null,
      adapter_id: QUALIFICATION_ADAPTER_ID,
      adapter_version: QUALIFICATION_ADAPTER_VERSION,
    },
    semantic_result_keys: [semanticKey],
    coverage: { status: 'complete_for_request', limitations: [] },
    policy: { decision: 'representative_cell_qualified', mutation_allowed: false },
    error: null,
    checks,
    metrics: {
      wall_clock_ms: 0,
      tool_call_count: 0,
      provider_call_count: 0,
      input_tokens: 0,
      output_tokens: 0,
    },
  }
  const fixtureContentHash = sha256({
    source_family: input.family,
    cell_key: input.cell.cell_key,
    report_hash: input.report.report_hash,
    build_time: input.buildTime,
    baseline: artifact,
  })
  const fixtureKey = `email-qualification-${input.family}-${fixtureContentHash.slice(0, 24)}`
  return {
    fixture_key: fixtureKey,
    fixture_version: `1.0.0+${fixtureContentHash.slice(24, 36)}`,
    scenario_class: `Email extraction ${input.family} representative policy cell`,
    capability_id: input.capabilityId,
    capability_version: input.capabilityVersion,
    mode: 'fixture',
    request_summary: `Qualify locked aggregate policy cell ${sha256(input.cell.cell_key)}.`,
    replay_snapshot: {
      snapshot_schema: 'sara.toolbroker.agent-replay-snapshot.v1',
      surface: 'worker',
      transcript: [{ role: 'user', content: `Evaluate aggregate cell ${semanticKey}.` }],
      tool_scope: [input.capabilityId],
      runtime_context: {
        locale: 'en',
        timezone: 'UTC',
        tenant_ref: 'fixture:tenant',
        user_ref: 'fixture:user',
      },
      model: {
        provider: 'fixture',
        model_id: 'deterministic-evaluation',
        profile_version: QUALIFICATION_ADAPTER_VERSION,
        protocol_version: '1.0.0',
      },
      deterministic_inputs: [
        {
          input_ref: `email-cell:${sha256(input.cell.cell_key).slice(0, 32)}`,
          input_hash: input.report.report_hash,
          result_artifact_ref: 'fixture:baseline',
        },
      ],
    },
    baseline: artifact,
    target_assertions: {
      required_semantic_keys: [semanticKey],
      forbidden_error_codes: ['PERMISSION_DENIED', 'POLICY_DENIED'],
      known_gaps: [],
    },
    provenance: {
      source: 'redacted_live_snapshot',
      captured_at: input.buildTime,
      mutable_history_dependency: false,
    },
  }
}

function qualificationIdentity(
  input: ReturnType<typeof normalizeInput>,
  versionBundle: ToolBrokerVersionBundle
): string {
  return `email-extraction-qualification:${sha256({
    idempotency_key: input.idempotencyKey,
    tenant_scope_hash: input.report.tenant_scope_hash,
    source_family: input.sourceFamily,
    report_hash: input.report.report_hash,
    version_bundle_hash: hashToolBrokerVersionBundle(versionBundle),
  })}`
}

function hashBuildIdentity(build: ToolBrokerRuntimeBuildMetadata): string {
  return sha256({
    service_version: build.service_version,
    build_commit: build.build_commit,
    build_time: build.build_time,
    build_dirty: build.build_dirty,
    capability_registry_digest: build.capability_registry_digest,
    metadata_source: build.metadata_source,
  })
}

function assertSameBuild(
  expected: ToolBrokerRuntimeBuildMetadata,
  observedValue: ToolBrokerRuntimeBuildMetadata
): void {
  const observed = assertImmutablePromotionBuildMetadata(observedValue)
  if (hashBuildIdentity(expected) !== hashBuildIdentity(observed)) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_BUILD_CHANGED')
  }
}

function assertBoundedArtifact(value: unknown, label: string): void {
  const bytes = Buffer.byteLength(canonicalAtomicUnitEmailExtractionJson(value), 'utf8')
  if (bytes > MAX_QUALIFICATION_ARTIFACT_BYTES) {
    throw new Error(`EMAIL_EXTRACTION_QUALIFICATION_${label.toUpperCase()}_TOO_LARGE`)
  }
}

function sha256(value: unknown): string {
  const serialized =
    typeof value === 'string' ? value : canonicalAtomicUnitEmailExtractionJson(value)
  return createHash('sha256').update(serialized).digest('hex')
}
