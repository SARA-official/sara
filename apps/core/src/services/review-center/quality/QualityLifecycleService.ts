import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

import { ToolBrokerEvaluationService } from '../../../toolbroker/rollout/ToolBrokerEvaluationService'
import { HumanReviewGovernanceService } from '../governance/HumanReviewGovernanceService'
import type { ReviewCenterGovernanceCapabilityDetail } from '../governance/types'

export const QUALITY_LIFECYCLE_SCHEMA = 'sara.review-center.quality-detail.v1' as const

const SOURCE_READ_LIMIT = 100
const REFERENCE_VERSION = 'q1'

export type QualityEvidenceState = 'pass' | 'fail' | 'partial' | 'blocked'

export interface QualityLifecycleHumanStatus {
  value: QualityEvidenceState
  label: string
}

export interface QualityLifecycleMetric {
  label: string
  value: string
}

export interface QualityLifecycleMissingEvidence {
  label: string
  impact: string
  nextAction: string
}

export interface QualityLifecycleDimension {
  label: string
  status: QualityLifecycleHumanStatus
  summary: string
  metrics: QualityLifecycleMetric[]
  missingEvidence: QualityLifecycleMissingEvidence[]
}

export interface QualityLifecycleDetail {
  schema: typeof QUALITY_LIFECYCLE_SCHEMA
  capability: {
    label: string
    sourceLabel: string
    assessedAt: string | null
  }
  status: QualityLifecycleHumanStatus
  summary: string
  coverage: {
    label: string
    reviewed: number
    expected: number | null
    abstained: number
  }
  dimensions: QualityLifecycleDimension[]
  missingEvidence: QualityLifecycleMissingEvidence[]
  nextAction: string | null
  artifactDownloadUrl: string | null
  technical: Array<{ label: string; value: string }>
}

export interface QualityLifecycleCapabilityRef {
  tenantId: string
  capabilityId: string
  capabilityVersion: string
}

export interface QualityLifecycleScorecard {
  id: string
  status: 'passed' | 'failed' | 'incomplete'
  sampleSize: number
  criticalRegressionCount: number
  createdAt: string | null
  gates: readonly QualityLifecycleGate[]
}

export interface QualityLifecycleGate {
  key: string
  label: string
  passed: boolean
  critical: boolean
  observed: number | boolean | null
  threshold: number | boolean | null
}

export interface QualityLifecycleArtifact {
  id: string
  kind: string
}

export interface QualityLifecycleSourceData {
  capability: ReviewCenterGovernanceCapabilityDetail['capability']
  providerLabel: string
  rollout: ReviewCenterGovernanceCapabilityDetail['rollout']
  scorecard: QualityLifecycleScorecard | null
  artifacts: readonly QualityLifecycleArtifact[]
  sourceLimited: boolean
  artifactDownloadUrl: string | null
}

export interface QualityLifecycleSource {
  load(input: {
    tenantId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<QualityLifecycleSourceData | null>
}

type GovernanceReader = Pick<HumanReviewGovernanceService, 'getCapability'>
type EvaluationReader = Pick<
  ToolBrokerEvaluationService,
  'listCapabilityScorecards' | 'listEvaluationArtifacts'
>

/**
 * This source reads the canonical evaluation, artifact, and rollout owners. It
 * intentionally maps only scorecard and artifact metadata into the facade.
 */
export class CanonicalQualityLifecycleSource implements QualityLifecycleSource {
  constructor(
    private readonly governance: GovernanceReader = new HumanReviewGovernanceService(),
    private readonly evaluations: EvaluationReader = new ToolBrokerEvaluationService()
  ) {}

  async load(input: {
    tenantId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<QualityLifecycleSourceData | null> {
    let capability: ReviewCenterGovernanceCapabilityDetail
    try {
      capability = await this.governance.getCapability(input)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }

    const scorecards = await this.evaluations.listCapabilityScorecards({
      tenantId: input.tenantId,
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      limit: SOURCE_READ_LIMIT,
    })
    const scorecard = scorecards.length > 0 ? toScorecard(scorecards[0]) : null
    const artifacts = scorecard
      ? await this.evaluations.listEvaluationArtifacts({
          tenantId: input.tenantId,
          capabilityId: input.capabilityId,
          capabilityVersion: input.capabilityVersion,
          scorecardId: scorecard.id,
          limit: SOURCE_READ_LIMIT,
        })
      : []

    return {
      capability: capability.capability,
      providerLabel: capability.provider.label,
      rollout: capability.rollout,
      scorecard,
      artifacts: artifacts.map(toArtifact).filter(isPresent),
      sourceLimited:
        scorecards.length === SOURCE_READ_LIMIT || artifacts.length === SOURCE_READ_LIMIT,
      // No canonical download endpoint exists yet; do not fabricate one from artifact IDs.
      artifactDownloadUrl: null,
    }
  }
}

export class QualityLifecycleError extends Error {
  constructor(
    readonly code: 'QUALITY_CAPABILITY_NOT_FOUND' | 'QUALITY_REFERENCE_INVALID',
    message: string,
    readonly statusCode: 400 | 404
  ) {
    super(message)
  }
}

export class QualityLifecycleReferenceCodec {
  private readonly key: Buffer

  constructor(secret: string) {
    if (!secret.trim()) throw new Error('A Quality Lifecycle reference secret is required.')
    this.key = createHash('sha256').update(secret).digest()
  }

  encode(reference: QualityLifecycleCapabilityRef): string {
    const payload = Buffer.from(JSON.stringify(normalizeReference(reference)), 'utf8')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()])
    return `${REFERENCE_VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')}`
  }

  decode(value: string): QualityLifecycleCapabilityRef | null {
    const [version, encoded, extra] = value.trim().split('.')
    if (version !== REFERENCE_VERSION || !encoded || extra) return null
    try {
      const packed = Buffer.from(encoded, 'base64url')
      if (packed.length <= 28) return null
      const decipher = createDecipheriv('aes-256-gcm', this.key, packed.subarray(0, 12))
      decipher.setAuthTag(packed.subarray(12, 28))
      const plaintext = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()])
      return parseReference(JSON.parse(plaintext.toString('utf8')))
    } catch {
      return null
    }
  }
}

export class QualityLifecycleService {
  constructor(
    private readonly source: QualityLifecycleSource,
    private readonly references: QualityLifecycleReferenceCodec | null = null
  ) {}

  issueCapabilityReference(input: QualityLifecycleCapabilityRef): string {
    if (!this.references) {
      throw new QualityLifecycleError(
        'QUALITY_REFERENCE_INVALID',
        'This service uses the canonical Review Center reference owner.',
        400
      )
    }
    return this.references.encode(input)
  }

  async getDetail(input: {
    tenantId: string
    capabilityReference: string
  }): Promise<QualityLifecycleDetail> {
    const tenantId = required(input.tenantId, 'tenantId')
    const reference = this.references?.decode(input.capabilityReference) ?? null
    if (!reference || reference.tenantId !== tenantId) throw capabilityNotFound()

    const data = await this.source.load(reference)
    if (!data) throw capabilityNotFound()
    return presentDetail(data)
  }

  /**
   * Integration entry point for the canonical Review Center reference codec.
   * Browser references are decoded and tenant-checked by the route before this
   * read-only facade receives the exact capability identity.
   */
  async getDetailByIdentity(input: QualityLifecycleCapabilityRef): Promise<QualityLifecycleDetail> {
    const reference = normalizeReference(input)
    const data = await this.source.load(reference)
    if (!data) throw capabilityNotFound()
    return presentDetail(data)
  }
}

export interface QualityLifecycleServiceFactoryInput {
  referenceSecret?: string
  source?: QualityLifecycleSource
}

export function createQualityLifecycleService(
  input: QualityLifecycleServiceFactoryInput
): QualityLifecycleService {
  return new QualityLifecycleService(
    input.source ?? new CanonicalQualityLifecycleSource(),
    input.referenceSecret ? new QualityLifecycleReferenceCodec(input.referenceSecret) : null
  )
}

function presentDetail(data: QualityLifecycleSourceData): QualityLifecycleDetail {
  const scorecard = data.scorecard
  const artifacts = new Set(data.artifacts.map((artifact) => artifact.kind))
  const representativePresent = artifacts.has('representative_suite')
  const reproductionPresent = artifacts.has('scorecard_reproduction')
  const criticalFailures = scorecard
    ? scorecard.gates.filter((gate) => gate.critical && !gate.passed)
    : []
  const lifecycleGates = gatesFor(scorecard, 'lifecycle')
  const performanceGates = gatesFor(scorecard, 'performance')
  const calibrationGates = gatesFor(scorecard, 'calibration')
  const coverageGates = gatesFor(scorecard, 'coverage')
  const missingEvidence = uniqueMissing([
    ...scorecardMissingEvidence(scorecard),
    ...artifactMissingEvidence(representativePresent, reproductionPresent),
    ...categoryMissingEvidence(lifecycleGates, 'lifecycle and cancellation'),
    ...categoryMissingEvidence(performanceGates, 'performance'),
    ...categoryMissingEvidence(calibrationGates, 'calibration and abstention'),
    ...categoryMissingEvidence(coverageGates, 'coverage'),
    ...(data.sourceLimited
      ? [
          missing(
            'Bounded source read',
            'This detail may not include older canonical evidence beyond the read limit.',
            'Inspect the canonical evaluation record for the exact scorecard before relying on a complete history.'
          ),
        ]
      : []),
    missing(
      'Abstention count',
      'The canonical scorecard does not publish an abstention count for this detail.',
      'Publish an exact abstention metric in the canonical evaluation scorecard before treating abstentions as measured.'
    ),
    ...(data.artifactDownloadUrl
      ? []
      : [
          missing(
            'Artifact download',
            'A canonical artifact download URL is not available from the current read owner.',
            'Expose a tenant-scoped canonical artifact download route before offering raw bundle downloads.'
          ),
        ]),
  ])
  const expected = numericThreshold(
    scorecard?.gates.find((gate) => gate.key === 'minimum_sample_size')
  )
  const representativeEvidence = evidenceDimension(
    scorecard,
    representativePresent,
    reproductionPresent
  )
  const qualityAndSafety = gatesDimension(scorecard, criticalFailures)
  const lifecycleAndPerformance = lifecyclePerformanceDimension(lifecycleGates, performanceGates)
  const calibrationAndCoverage = calibrationCoverageDimension(calibrationGates, coverageGates)
  const dimensions = [
    representativeEvidence,
    qualityAndSafety,
    lifecycleAndPerformance,
    calibrationAndCoverage,
    availabilityDimension(data.rollout),
  ]
  // The headline reuses the same canonical dimensions shown to reviewers. It
  // must never report passing while any required evidence dimension is absent.
  const status = overallStatus({
    scorecard,
    hasCriticalFailures: criticalFailures.length > 0,
    requiredDimensions: [representativeEvidence, lifecycleAndPerformance, calibrationAndCoverage],
  })

  return {
    schema: QUALITY_LIFECYCLE_SCHEMA,
    capability: {
      label: data.capability.exactVersionLabel,
      sourceLabel: `${data.providerLabel} / Tool Broker evaluation`,
      assessedAt: scorecard?.createdAt ?? null,
    },
    status: humanStatus(status),
    summary: summaryFor(status, data.rollout),
    coverage: {
      label: coverageLabel(scorecard, representativePresent, reproductionPresent),
      reviewed: scorecard?.sampleSize ?? 0,
      expected,
      // The current canonical scorecard has no abstention-count field. The accompanying
      // missing evidence makes this sentinel display value explicitly non-measured.
      abstained: 0,
    },
    dimensions,
    missingEvidence,
    nextAction: nextActionFor({ status, rollout: data.rollout, missingEvidence, criticalFailures }),
    artifactDownloadUrl: data.artifactDownloadUrl,
    technical: [
      { label: 'Provider', value: data.providerLabel },
      { label: 'Capability ID', value: data.capability.id },
      { label: 'Capability version', value: data.capability.version },
      ...(scorecard ? [{ label: 'Scorecard ID', value: scorecard.id }] : []),
      {
        label: 'Rollout availability',
        value: rolloutAvailabilityLabel(data.rollout),
      },
    ],
  }
}

function evidenceDimension(
  scorecard: QualityLifecycleScorecard | null,
  representativePresent: boolean,
  reproductionPresent: boolean
): QualityLifecycleDimension {
  const missingEvidence = [
    ...scorecardMissingEvidence(scorecard),
    ...artifactMissingEvidence(representativePresent, reproductionPresent),
  ]
  const status =
    missingEvidence.length > 0 ? 'blocked' : scorecard?.status === 'incomplete' ? 'partial' : 'pass'
  return {
    label: 'Representative evidence',
    status: humanStatus(status),
    summary:
      status === 'pass'
        ? 'The latest exact-version scorecard has representative and reproduction evidence.'
        : 'Required representative evaluation evidence is incomplete or unavailable.',
    metrics: [
      { label: 'Scorecard', value: scorecard ? scorecard.status : 'Not available' },
      { label: 'Reviewed examples', value: String(scorecard?.sampleSize ?? 0) },
      { label: 'Representative suite', value: representativePresent ? 'Present' : 'Missing' },
      { label: 'Scorecard reproduction', value: reproductionPresent ? 'Present' : 'Missing' },
    ],
    missingEvidence,
  }
}

function gatesDimension(
  scorecard: QualityLifecycleScorecard | null,
  criticalFailures: readonly QualityLifecycleGate[]
): QualityLifecycleDimension {
  const missingEvidence = scorecard ? [] : scorecardMissingEvidence(scorecard)
  const status: QualityEvidenceState = !scorecard
    ? 'blocked'
    : criticalFailures.length > 0 || scorecard.status === 'failed'
      ? 'fail'
      : 'pass'
  return {
    label: 'Quality and safety',
    status: humanStatus(status),
    summary:
      criticalFailures.length > 0
        ? 'Critical evaluation gates failed and cannot be offset by aggregate quality.'
        : scorecard?.status === 'failed'
          ? 'The canonical scorecard failed.'
          : scorecard
            ? 'No canonical critical gate failure is recorded on the latest scorecard.'
            : 'No canonical scorecard is available.',
    metrics: scorecard
      ? [
          { label: 'Critical regressions', value: String(scorecard.criticalRegressionCount) },
          ...gateMetrics(scorecard.gates.filter((gate) => gate.critical)),
        ]
      : [],
    missingEvidence,
  }
}

function lifecyclePerformanceDimension(
  lifecycleGates: readonly QualityLifecycleGate[],
  performanceGates: readonly QualityLifecycleGate[]
): QualityLifecycleDimension {
  const gates = [...lifecycleGates, ...performanceGates]
  const missingEvidence = [
    ...categoryMissingEvidence(lifecycleGates, 'lifecycle and cancellation'),
    ...categoryMissingEvidence(performanceGates, 'performance'),
  ]
  return {
    label: 'Lifecycle and performance',
    status: humanStatus(categoryStatus(gates, missingEvidence)),
    summary:
      gates.length === 0
        ? 'No canonical lifecycle or performance gates are available.'
        : 'Lifecycle and performance status is derived only from canonical scorecard gates.',
    metrics: gateMetrics(gates),
    missingEvidence,
  }
}

function calibrationCoverageDimension(
  calibrationGates: readonly QualityLifecycleGate[],
  coverageGates: readonly QualityLifecycleGate[]
): QualityLifecycleDimension {
  const gates = [...calibrationGates, ...coverageGates]
  const missingEvidence = [
    ...categoryMissingEvidence(calibrationGates, 'calibration and abstention'),
    ...categoryMissingEvidence(coverageGates, 'coverage'),
    missing(
      'Abstention count',
      'The canonical scorecard does not publish an abstention count for this detail.',
      'Publish an exact abstention metric in the canonical evaluation scorecard before treating abstentions as measured.'
    ),
  ]
  return {
    label: 'Calibration and coverage',
    status: humanStatus(categoryStatus(gates, missingEvidence)),
    summary:
      gates.length === 0
        ? 'No canonical calibration, abstention, or coverage gates are available.'
        : 'Calibration and coverage status is derived only from canonical scorecard gates.',
    metrics: gateMetrics(gates),
    missingEvidence,
  }
}

function availabilityDimension(
  rollout: ReviewCenterGovernanceCapabilityDetail['rollout']
): QualityLifecycleDimension {
  const unavailable = rollout.emergencyDisabled || !rollout.executionAllowed
  return {
    label: 'Rollout availability',
    status: humanStatus(unavailable ? 'blocked' : 'pass'),
    summary: rollout.emergencyDisabled
      ? 'This exact capability version is emergency-disabled and unavailable for execution.'
      : rollout.executionAllowed
        ? 'The canonical rollout permits execution at its current stage.'
        : 'The canonical rollout does not currently permit execution.',
    metrics: [
      { label: 'Current stage', value: rollout.stageLabel },
      {
        label: 'Execution availability',
        value: rollout.executionAllowed ? 'Available' : 'Unavailable',
      },
      { label: 'Emergency disabled', value: rollout.emergencyDisabled ? 'Yes' : 'No' },
    ],
    missingEvidence: [],
  }
}

function gatesFor(
  scorecard: QualityLifecycleScorecard | null,
  category: 'lifecycle' | 'performance' | 'calibration' | 'coverage'
): QualityLifecycleGate[] {
  if (!scorecard) return []
  const patterns: Record<typeof category, RegExp> = {
    lifecycle: /lifecycle|cancell|retry|timeout|restart|recovery/i,
    performance: /performance|p\d\d|latency|wall_clock|queue|storage|cost|budget/i,
    calibration: /calibration|abstention|confidence|ranking/i,
    coverage: /coverage|conclusive|all_cases/i,
  }
  return scorecard.gates.filter((gate) => patterns[category].test(gate.key))
}

function categoryStatus(
  gates: readonly QualityLifecycleGate[],
  missingEvidence: readonly QualityLifecycleMissingEvidence[]
): QualityEvidenceState {
  if (gates.some((gate) => gate.critical && !gate.passed)) return 'fail'
  if (gates.some((gate) => !gate.passed)) return 'partial'
  return missingEvidence.length > 0 ? 'blocked' : 'pass'
}

function overallStatus(input: {
  scorecard: QualityLifecycleScorecard | null
  hasCriticalFailures: boolean
  requiredDimensions: readonly QualityLifecycleDimension[]
}): QualityEvidenceState {
  if (!input.scorecard) return 'blocked'
  if (input.hasCriticalFailures || input.scorecard.status === 'failed') return 'fail'
  if (input.requiredDimensions.some((dimension) => dimension.status.value === 'fail')) return 'fail'
  if (input.requiredDimensions.some((dimension) => dimension.status.value === 'blocked'))
    return 'blocked'
  if (
    input.scorecard.status === 'incomplete' ||
    input.requiredDimensions.some((dimension) => dimension.status.value === 'partial')
  ) {
    return 'partial'
  }
  return 'pass'
}

function summaryFor(
  status: QualityEvidenceState,
  rollout: ReviewCenterGovernanceCapabilityDetail['rollout']
): string {
  const availability = rollout.emergencyDisabled
    ? ' Execution is emergency-disabled.'
    : rollout.executionAllowed
      ? ''
      : ' Execution is not currently available through rollout.'
  if (status === 'pass')
    return `The latest exact-version quality evidence is passing.${availability}`
  if (status === 'fail')
    return `The latest exact-version quality evidence contains a failing gate.${availability}`
  if (status === 'partial')
    return `The latest exact-version quality evidence is incomplete.${availability}`
  return `Quality cannot be assessed safely because required canonical evidence is missing.${availability}`
}

function coverageLabel(
  scorecard: QualityLifecycleScorecard | null,
  representativePresent: boolean,
  reproductionPresent: boolean
): string {
  if (!scorecard || !representativePresent || !reproductionPresent) return 'Evidence missing'
  if (scorecard.status === 'incomplete') return 'Partial evidence'
  return 'Canonical scorecard coverage'
}

function nextActionFor(input: {
  status: QualityEvidenceState
  rollout: ReviewCenterGovernanceCapabilityDetail['rollout']
  missingEvidence: readonly QualityLifecycleMissingEvidence[]
  criticalFailures: readonly QualityLifecycleGate[]
}): string | null {
  if (input.criticalFailures.length > 0) {
    return 'Resolve the listed critical failures through the canonical evaluation workflow before relying on this capability version.'
  }
  if (input.status === 'blocked' || input.status === 'partial')
    return input.missingEvidence[0]?.nextAction ?? null
  if (input.rollout.emergencyDisabled) {
    return 'Review the canonical emergency-disable decision before considering this capability version available.'
  }
  return null
}

function scorecardMissingEvidence(
  scorecard: QualityLifecycleScorecard | null
): QualityLifecycleMissingEvidence[] {
  return scorecard
    ? []
    : [
        missing(
          'Exact-version scorecard',
          'There is no canonical quality scorecard for this capability version.',
          'Run the canonical evaluation workflow and publish an exact-version scorecard.'
        ),
      ]
}

function artifactMissingEvidence(
  representativePresent: boolean,
  reproductionPresent: boolean
): QualityLifecycleMissingEvidence[] {
  const result: QualityLifecycleMissingEvidence[] = []
  if (!representativePresent) {
    result.push(
      missing(
        'Representative suite evidence',
        'Representative evidence is required before the quality state can pass.',
        'Collect and bind a canonical representative-suite artifact to the exact scorecard.'
      )
    )
  }
  if (!reproductionPresent) {
    result.push(
      missing(
        'Scorecard reproduction evidence',
        'The scorecard cannot be independently reproduced from the available artifact metadata.',
        'Publish the canonical scorecard-reproduction artifact for this exact scorecard.'
      )
    )
  }
  return result
}

function categoryMissingEvidence(
  gates: readonly QualityLifecycleGate[],
  category: string
): QualityLifecycleMissingEvidence[] {
  return gates.length > 0
    ? []
    : [
        missing(
          `${capitalize(category)} metric`,
          `The canonical scorecard does not expose a ${category} gate or metric.`,
          `Publish an exact ${category} result in the canonical scorecard; this facade will not infer one.`
        ),
      ]
}

function gateMetrics(gates: readonly QualityLifecycleGate[]): QualityLifecycleMetric[] {
  return gates.map((gate) => ({
    label: gate.label,
    value: gate.passed ? 'Passed' : 'Failed',
  }))
}

function humanStatus(value: QualityEvidenceState): QualityLifecycleHumanStatus {
  const labels: Record<QualityEvidenceState, string> = {
    pass: 'Passing',
    fail: 'Failing',
    partial: 'Partial evidence',
    blocked: 'Blocked',
  }
  return { value, label: labels[value] }
}

function rolloutAvailabilityLabel(
  rollout: ReviewCenterGovernanceCapabilityDetail['rollout']
): string {
  if (rollout.emergencyDisabled) return 'Emergency disabled'
  return rollout.executionAllowed
    ? `${rollout.stageLabel} (available)`
    : `${rollout.stageLabel} (unavailable)`
}

function toScorecard(value: unknown): QualityLifecycleScorecard | null {
  const record = asRecord(value)
  const id = stringOrNull(record.id)
  if (!id) return null
  const status =
    record.status === 'passed' || record.status === 'failed' ? record.status : 'incomplete'
  return {
    id,
    status,
    sampleSize: nonnegativeInteger(record.sample_size),
    criticalRegressionCount: nonnegativeInteger(record.critical_regression_count),
    createdAt: isoDate(record.created_at),
    gates: array(record.gates_json).map(toGate).filter(isPresent),
  }
}

function toGate(value: unknown): QualityLifecycleGate | null {
  const record = asRecord(value)
  const key = stringOrNull(record.gate_key)
  if (!key || typeof record.passed !== 'boolean') return null
  return {
    key,
    label: humanize(key),
    passed: record.passed,
    critical: record.critical === true,
    observed: metricValue(record.observed),
    threshold: metricValue(record.threshold),
  }
}

function toArtifact(value: unknown): QualityLifecycleArtifact | null {
  const record = asRecord(value)
  const id = stringOrNull(record.id)
  const kind = stringOrNull(record.artifact_kind)
  return id && kind ? { id, kind } : null
}

function normalizeReference(input: QualityLifecycleCapabilityRef): QualityLifecycleCapabilityRef {
  return {
    tenantId: required(input.tenantId, 'tenantId'),
    capabilityId: required(input.capabilityId, 'capabilityId'),
    capabilityVersion: required(input.capabilityVersion, 'capabilityVersion'),
  }
}

function parseReference(value: unknown): QualityLifecycleCapabilityRef | null {
  try {
    const record = asRecord(value)
    return normalizeReference({
      tenantId: required(record.tenantId, 'tenantId'),
      capabilityId: required(record.capabilityId, 'capabilityId'),
      capabilityVersion: required(record.capabilityVersion, 'capabilityVersion'),
    })
  } catch {
    return null
  }
}

function capabilityNotFound(): QualityLifecycleError {
  return new QualityLifecycleError(
    'QUALITY_CAPABILITY_NOT_FOUND',
    'The requested quality capability is not available for this tenant.',
    404
  )
}

function required(value: unknown, field: string): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) {
    throw new QualityLifecycleError('QUALITY_REFERENCE_INVALID', `${field} is required.`, 400)
  }
  return normalized
}

function missing(
  label: string,
  impact: string,
  nextAction: string
): QualityLifecycleMissingEvidence {
  return { label, impact, nextAction }
}

function uniqueMissing(
  values: readonly QualityLifecycleMissingEvidence[]
): QualityLifecycleMissingEvidence[] {
  const seen = new Set<string>()
  return values.filter((value) => {
    if (seen.has(value.label)) return false
    seen.add(value.label)
    return true
  })
}

function numericThreshold(gate: QualityLifecycleGate | undefined): number | null {
  return gate && typeof gate.threshold === 'number' ? gate.threshold : null
}

function metricValue(value: unknown): number | boolean | null {
  return typeof value === 'number' || typeof value === 'boolean' ? value : null
}

function nonnegativeInteger(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

function isoDate(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return null
  return new Date(value).toISOString()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function array(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function humanize(value: string): string {
  const words = value
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : 'Unnamed gate'
}

function capitalize(value: string): string {
  return value ? `${value[0]!.toUpperCase()}${value.slice(1)}` : value
}

function isNotFound(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'statusCode' in error &&
    (error as { statusCode?: unknown }).statusCode === 404
  )
}

function isPresent<T>(value: T | null): value is T {
  return value !== null
}
