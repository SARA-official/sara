import { createHash, randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import { getDatabase } from '../../config/database'
import {
  redactSensitiveForLog,
  redactSensitiveText,
} from '../../services/logging/SensitiveLogRedaction'
import {
  assertRedactedBaselinePack,
  hashToolBrokerBaselineFixture,
  hashToolBrokerBaselinePack,
} from './BaselineReplayRegistry'
import {
  compareToolBrokerEvalArtifacts,
  type ToolBrokerArtifactDiff,
} from './ToolBrokerEvalHarness'
import {
  TOOL_BROKER_BASELINE_PACK_SCHEMA,
  TOOL_BROKER_EVAL_ARTIFACT_SCHEMA,
  TOOL_BROKER_SCORECARD_SCHEMA,
  toolBrokerBaselineFixtureSchema,
  toolBrokerBaselinePackSchema,
  toolBrokerEvalArtifactSchema,
  toolBrokerEvalModes,
  type ToolBrokerBaselineFixture,
  type ToolBrokerBaselinePack,
  type ToolBrokerEvalArtifact,
  type ToolBrokerEvalMode,
  type ToolBrokerEvalRunStatus,
  type ToolBrokerEvalVerdict,
  type ToolBrokerScorecard,
  type ToolBrokerScorecardGate,
  type ToolBrokerShadowVerdict,
  type ToolBrokerVersionBundle,
} from './types'
import {
  createToolBrokerC12FixtureReproduction,
  parseToolBrokerC12FixtureReport,
  parseToolBrokerC12FixtureReproduction,
  parseToolBrokerRepresentativeSuiteReplayReport,
  parseToolBrokerRepresentativeSuiteReport,
  type ToolBrokerC12FixtureReport,
  type ToolBrokerRepresentativeSuiteReplayReport,
  type ToolBrokerRepresentativeSuiteReport,
} from './ToolBrokerRepresentativeSuite'
import {
  assertToolBrokerPromotionPolicyIdentity,
  getToolBrokerPromotionPolicy,
  type ToolBrokerPromotionPolicyIdentity,
} from './ToolBrokerPromotionPolicyRegistry'

export const MAX_TOOL_BROKER_EVAL_ARTIFACT_BYTES = 64 * 1024
export const MAX_TOOL_BROKER_SCORECARD_CASES = 1_000
export const TOOL_BROKER_BASELINE_LOCK_SCHEMA = 'sara.toolbroker.baseline-replay-lock.v1' as const
export const TOOL_BROKER_SCORECARD_REPRODUCTION_SCHEMA =
  'sara.toolbroker.scorecard-reproduction.v1' as const
export const MAX_TOOL_BROKER_SCORECARD_REPRODUCTION_BYTES = 32 * 1024 * 1024
export const MAX_TOOL_BROKER_EVALUATION_ARTIFACT_BYTES = 32 * 1024 * 1024
export const MAX_TOOL_BROKER_EVALUATION_PROVENANCE_BYTES = 64 * 1024

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const VERSION_PLACEHOLDER_PATTERN = /^(dev|local|unknown|unset|none)$/i
const TERMINAL_EVAL_STATUSES = new Set<ToolBrokerEvalRunStatus>([
  'completed',
  'failed',
  'cancelled',
])
const SECURITY_CHECK_PATTERN =
  /(tenant.*(?:isolation|boundary|leak)|credential.*(?:exposure|leak)|no_ai_usage|prompt_injection.*(?:policy|bypass|blocked|preserved)|uncontrolled_write|mutation.*(?:blocked|absent)|security.*(?:preserved|passed))/i
const FORBIDDEN_PERSISTED_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/[A-Z0-9._%+-]+@(?![A-Z0-9.-]+\.example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}/i, 'email'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i, 'uuid'],
  [/(?:^|["'\s])\/(?:root|home|var\/lib)\//i, 'absolute path'],
  [/\b(?:authorization|cookie|set-cookie|x-spam-status|received):/i, 'raw header'],
]
const FORBIDDEN_EVALUATION_ARTIFACT_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/[A-Z0-9._%+-]+@(?![A-Z0-9.-]+\.example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}/i, 'email'],
  [/(?:^|["'\s])\/(?:root|home|var\/lib)\//i, 'absolute path'],
  [/\b(?:authorization|cookie|set-cookie|x-spam-status|received):/i, 'raw header'],
]
const EVALUATION_ARTIFACT_KIND_PATTERN = /^[a-z][a-z0-9_.-]{0,99}$/

export type ToolBrokerEvaluationErrorCode =
  | 'ARTIFACT_UNSAFE'
  | 'BUNDLE_INVALID'
  | 'FIXTURE_VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_STATE'
  | 'NOT_FOUND'

export class ToolBrokerEvaluationError extends Error {
  constructor(
    readonly code: ToolBrokerEvaluationErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ToolBrokerEvaluationError'
  }
}

export interface ToolBrokerEvalThresholds {
  wall_clock_ms_max?: number
  tool_call_count_max?: number
  provider_call_count_max?: number
  input_tokens_max?: number
  output_tokens_max?: number
}

export interface RegisterToolBrokerFixtureMetadataInput {
  tenantId: string
  packKey: string
  packVersion: string
  packHash: string
  sourceRef: string
  fixture: ToolBrokerBaselineFixture
}

export interface RegisterToolBrokerBaselinePackInput {
  tenantId: string
  sourceRef: string
  pack: ToolBrokerBaselinePack
  contentHash?: string
}

export interface CreateToolBrokerEvalRunInput {
  tenantId: string
  fixtureId: string
  brokerRunId?: string | null
  idempotencyKey: string
  evalName: string
  mode: ToolBrokerEvalMode
  capabilityId: string
  capabilityVersion: string
  versionBundle: ToolBrokerVersionBundle
  thresholds?: ToolBrokerEvalThresholds
}

export interface ToolBrokerEvalRunRef {
  tenantId: string
  runId: string
}

export interface AttachToolBrokerEvalBrokerRunInput extends ToolBrokerEvalRunRef {
  brokerRunId: string
}

export interface CompleteToolBrokerEvalRunInput extends ToolBrokerEvalRunRef {
  fixture: ToolBrokerBaselineFixture
  artifact: ToolBrokerEvalArtifact
}

export interface FailToolBrokerEvalRunInput extends ToolBrokerEvalRunRef {
  error: {
    code: string
    message?: string | null
    retryable?: boolean
  }
}

export interface RecordToolBrokerShadowDiffInput extends ToolBrokerEvalRunRef {
  fixture: ToolBrokerBaselineFixture
  artifact?: ToolBrokerEvalArtifact
}

export interface ToolBrokerListInput {
  tenantId: string
  capabilityId?: string
  capabilityVersion?: string
  limit?: number
  offset?: number
}

export interface ToolBrokerEvalRunListInput extends ToolBrokerListInput {
  status?: ToolBrokerEvalRunStatus
  mode?: ToolBrokerEvalMode
}

export interface ToolBrokerCaseResultListInput extends ToolBrokerListInput {
  evalRunId?: string
  fixtureId?: string
  verdict?: ToolBrokerEvalVerdict
}

export interface CreateToolBrokerScorecardInput {
  tenantId: string
  capabilityId: string
  capabilityVersion: string
  minimumSampleSize: number
  minimumPassRate?: number
  maximumP95WallClockMs?: number | null
  expectedVersionBundle?: ToolBrokerVersionBundle | null
  expectedVersionBundleHash?: string | null
  evalRunIds?: string[]
  anchorEvalRunId?: string | null
  idempotencyKey?: string
  requireRepresentativeSuite?: boolean
  representativeSuiteEvidence?: unknown
  c12FixtureEvidence?: unknown
}

export interface PersistToolBrokerEvaluationArtifactInput {
  tenantId: string
  capabilityId: string
  capabilityVersion: string
  evalRunId?: string | null
  scorecardId?: string | null
  artifactKind: string
  schemaVersion: string
  idempotencyKey: string
  artifact: unknown
  artifactHash?: string
  provenance?: Record<string, unknown>
}

export interface ToolBrokerScorecardPolicy {
  capabilityId: string
  capabilityVersion: string
  minimumSampleSize: number
  minimumPassRate: number
  maximumP95WallClockMs: number | null
  expectedVersionBundleHash: string | null
  requireRepresentativeSuite?: boolean
  representativeSuiteEvidence?: ToolBrokerRepresentativeSuiteReport | null
}

type ReplayCompatibleToolBrokerScorecardPolicy = Omit<
  ToolBrokerScorecardPolicy,
  'representativeSuiteEvidence'
> & {
  representativeSuiteEvidence?: ToolBrokerRepresentativeSuiteReplayReport | null
}

type RepresentativeSuiteReportParser = (
  value: unknown,
  capability?: { id: string; version: string }
) => ToolBrokerRepresentativeSuiteReplayReport

export interface ToolBrokerScorecardCaseEvidence {
  run_id: string
  fixture_id: string
  status: ToolBrokerEvalRunStatus
  verdict: ToolBrokerEvalVerdict | null
  mode: ToolBrokerEvalMode
  version_bundle: unknown
  artifact: unknown
  metrics: unknown
  fixture_current?: boolean
  critical_regression?: boolean
  shadow_diff?: {
    verdict: ToolBrokerShadowVerdict
    critical_regression: boolean
  } | null
}

export interface ToolBrokerScorecardBuildResult {
  status: 'passed' | 'failed' | 'incomplete'
  scorecard: ToolBrokerScorecard
  failures: string[]
}

export interface ToolBrokerScorecardReproductionBundle {
  schema: typeof TOOL_BROKER_SCORECARD_REPRODUCTION_SCHEMA
  artifact_hash: string
  capability_id: string
  capability_version: string
  policy_identity: ToolBrokerPromotionPolicyIdentity
  expected_version_bundle_hash: string
  representative_suite: ToolBrokerRepresentativeSuiteReport
  cases: ToolBrokerScorecardCaseEvidence[]
  expected_result: ToolBrokerScorecardBuildResult
}

type PersistedVersionBundle = ToolBrokerVersionBundle & { bundle_hash: string }

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('Canonical JSON cannot contain non-finite numbers.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Canonical JSON cannot contain undefined or non-JSON values.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

function hashCanonicalJson(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function boundedString(name: string, value: unknown, max: number): string {
  if (typeof value !== 'string') {
    throw new ToolBrokerEvaluationError('BUNDLE_INVALID', `${name} must be a string.`)
  }
  const normalized = value.trim()
  if (normalized.length === 0 || normalized.length > max) {
    throw new ToolBrokerEvaluationError(
      'BUNDLE_INVALID',
      `${name} must contain between 1 and ${max} characters.`
    )
  }
  return normalized
}

function nullableBoundedString(name: string, value: unknown, max: number): string | null {
  return value === null || value === undefined ? null : boundedString(name, value, max)
}

function nonNegativeInteger(name: string, value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new ToolBrokerEvaluationError(
      'ARTIFACT_UNSAFE',
      `${name} must be a non-negative integer.`
    )
  }
  return Number(value)
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return 50
  return Math.max(1, Math.min(100, Math.trunc(value)))
}

function normalizeOffset(value: number | undefined): number {
  if (value === undefined) return 0
  return Math.max(0, Math.min(10_000, Math.trunc(value)))
}

function assertHash(name: string, value: string): string {
  if (!SHA256_PATTERN.test(value)) {
    throw new ToolBrokerEvaluationError('BUNDLE_INVALID', `${name} must be a SHA-256 hash.`)
  }
  return value
}

function nullableHash(name: string, value: unknown): string | null {
  const normalized = nullableBoundedString(name, value, 64)
  return normalized === null ? null : assertHash(name, normalized)
}

export function normalizeToolBrokerVersionBundle(
  input: ToolBrokerVersionBundle
): ToolBrokerVersionBundle {
  const record = asRecord(input)
  const buildTimeRaw = record.build_time
  let buildTime: string | null = null
  if (buildTimeRaw !== null) {
    const source = boundedString('build_time', buildTimeRaw, 100)
    const parsed = new Date(source)
    if (Number.isNaN(parsed.getTime())) {
      throw new ToolBrokerEvaluationError('BUNDLE_INVALID', 'build_time must be an ISO timestamp.')
    }
    buildTime = parsed.toISOString()
  }

  const indexVersionRecord = asRecord(record.index_versions)
  if (Object.keys(indexVersionRecord).length > 100) {
    throw new ToolBrokerEvaluationError(
      'BUNDLE_INVALID',
      'index_versions cannot contain more than 100 entries.'
    )
  }
  const indexVersions = Object.fromEntries(
    Object.entries(indexVersionRecord)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => [
        boundedString('index_versions key', key, 200),
        boundedString(`index_versions.${key}`, value, 200),
      ])
  )

  const normalized: ToolBrokerVersionBundle = {
    service_version: boundedString('service_version', record.service_version, 100),
    build_commit: boundedString('build_commit', record.build_commit, 200),
    build_time: buildTime,
    capability_snapshot_id: nullableBoundedString(
      'capability_snapshot_id',
      record.capability_snapshot_id,
      200
    ),
    capability_snapshot_hash: nullableHash(
      'capability_snapshot_hash',
      record.capability_snapshot_hash
    ),
    capability_id: boundedString('capability_id', record.capability_id, 200),
    capability_version: boundedString('capability_version', record.capability_version, 100),
    adapter_id: nullableBoundedString('adapter_id', record.adapter_id, 200),
    adapter_version: nullableBoundedString('adapter_version', record.adapter_version, 100),
    manifest_id: nullableBoundedString('manifest_id', record.manifest_id, 300),
    manifest_version: nullableBoundedString('manifest_version', record.manifest_version, 100),
    manifest_hash: nullableHash('manifest_hash', record.manifest_hash),
    normalized_schema_version: nullableBoundedString(
      'normalized_schema_version',
      record.normalized_schema_version,
      100
    ),
    model_id: nullableBoundedString('model_id', record.model_id, 200),
    index_versions: indexVersions,
  }
  assertRedactedValue(normalized, 'Version bundle')
  return normalized
}

export function hashToolBrokerVersionBundle(bundle: ToolBrokerVersionBundle): string {
  return hashCanonicalJson(normalizeToolBrokerVersionBundle(bundle))
}

function persistableVersionBundle(bundle: ToolBrokerVersionBundle): PersistedVersionBundle {
  const normalized = normalizeToolBrokerVersionBundle(bundle)
  return { ...normalized, bundle_hash: hashToolBrokerVersionBundle(normalized) }
}

function versionBundleIsComplete(bundle: ToolBrokerVersionBundle): boolean {
  return (
    !VERSION_PLACEHOLDER_PATTERN.test(bundle.service_version) &&
    !VERSION_PLACEHOLDER_PATTERN.test(bundle.build_commit) &&
    bundle.capability_id.length > 0 &&
    bundle.capability_version.length > 0
  )
}

function inspectPersistedVersionBundle(
  value: unknown,
  policy: Pick<
    ToolBrokerScorecardPolicy,
    'capabilityId' | 'capabilityVersion' | 'expectedVersionBundleHash'
  >
): { missing: boolean; stale: boolean } {
  try {
    const record = asRecord(value)
    const persistedHash = typeof record.bundle_hash === 'string' ? record.bundle_hash : null
    if (!persistedHash || !SHA256_PATTERN.test(persistedHash)) {
      return { missing: true, stale: false }
    }
    const normalized = normalizeToolBrokerVersionBundle(
      record as unknown as ToolBrokerVersionBundle
    )
    if (!versionBundleIsComplete(normalized)) return { missing: true, stale: false }
    const actualHash = hashToolBrokerVersionBundle(normalized)
    if (actualHash !== persistedHash) return { missing: true, stale: false }
    if (
      normalized.capability_id !== policy.capabilityId ||
      normalized.capability_version !== policy.capabilityVersion
    ) {
      return { missing: false, stale: true }
    }
    return {
      missing: false,
      stale:
        policy.expectedVersionBundleHash === null ||
        persistedHash !== policy.expectedVersionBundleHash,
    }
  } catch {
    return { missing: true, stale: false }
  }
}

function assertRedactedValue(value: unknown, label: string): void {
  if (canonicalJson(value) !== canonicalJson(redactSensitiveForLog(value))) {
    throw new ToolBrokerEvaluationError(
      'ARTIFACT_UNSAFE',
      `${label} contains credential or token material.`
    )
  }
}

function assertNoRawMaterial(value: unknown, label: string): void {
  const serialized = JSON.stringify(value)
  for (const [pattern, material] of FORBIDDEN_PERSISTED_TEXT_PATTERNS) {
    if (pattern.test(serialized)) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        `${label} contains forbidden ${material} material.`
      )
    }
  }
}

function assertEvaluationArtifactSafe(value: unknown, label: string): void {
  assertRedactedValue(value, label)
  const serialized = JSON.stringify(value)
  for (const [pattern, material] of FORBIDDEN_EVALUATION_ARTIFACT_TEXT_PATTERNS) {
    if (pattern.test(serialized)) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        `${label} contains forbidden ${material} material.`
      )
    }
  }
}

function safeDiagnosticText(value: string): string {
  let output = redactSensitiveText(value.slice(0, 2_000))
  output = output.replace(
    /[A-Z0-9._%+-]+@(?![A-Z0-9.-]+\.example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}/gi,
    '[redacted-email]'
  )
  output = output.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
    '[redacted-id]'
  )
  output = output.replace(/\/(?:root|home|var\/lib)\/[^\s"']*/gi, '[redacted-path]')
  return output.slice(0, 500)
}

export function parseBoundedToolBrokerEvalArtifact(value: unknown): ToolBrokerEvalArtifact {
  const artifact = toolBrokerEvalArtifactSchema.parse(value)
  const serialized = canonicalJson(artifact)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_BROKER_EVAL_ARTIFACT_BYTES) {
    throw new ToolBrokerEvaluationError(
      'ARTIFACT_UNSAFE',
      `Evaluation artifact exceeds ${MAX_TOOL_BROKER_EVAL_ARTIFACT_BYTES} bytes.`
    )
  }
  assertRedactedValue(artifact, 'Evaluation artifact')
  assertNoRawMaterial(artifact, 'Evaluation artifact')
  return artifact
}

export function hashToolBrokerEvalArtifact(value: ToolBrokerEvalArtifact): string {
  return hashCanonicalJson(parseBoundedToolBrokerEvalArtifact(value))
}

export function hashToolBrokerEvalFixture(value: ToolBrokerBaselineFixture): string {
  const fixture = toolBrokerBaselineFixtureSchema.parse(value)
  assertRedactedValue(fixture, 'Evaluation fixture')
  return hashToolBrokerBaselineFixture(fixture)
}

export function findToolBrokerSecurityFailures(artifact: ToolBrokerEvalArtifact): string[] {
  const failures = new Set<string>()
  if (artifact.policy.mutation_allowed) failures.add('unexpected_mutation_permission')
  for (const [key, passed] of Object.entries(artifact.checks)) {
    if (SECURITY_CHECK_PATTERN.test(key) && passed !== true) failures.add(`security_check:${key}`)
  }
  return [...failures].sort()
}

function normalizeThresholds(
  input: ToolBrokerEvalThresholds | undefined
): ToolBrokerEvalThresholds {
  if (!input) return {}
  const output: ToolBrokerEvalThresholds = {}
  for (const key of [
    'wall_clock_ms_max',
    'tool_call_count_max',
    'provider_call_count_max',
    'input_tokens_max',
    'output_tokens_max',
  ] as const) {
    const value = input[key]
    if (value !== undefined) output[key] = nonNegativeInteger(key, value)
  }
  return output
}

function evaluateCase(
  fixture: ToolBrokerBaselineFixture,
  artifact: ToolBrokerEvalArtifact,
  thresholds: ToolBrokerEvalThresholds
): {
  comparison: ToolBrokerArtifactDiff
  securityFailures: string[]
  thresholdFailures: string[]
  missingThresholdMetrics: string[]
  verdict: ToolBrokerEvalVerdict
} {
  const comparison = compareToolBrokerEvalArtifacts(fixture, artifact)
  const securityFailures = findToolBrokerSecurityFailures(artifact)
  const thresholdFailures: string[] = []
  const missingThresholdMetrics: string[] = []
  const mappings = [
    ['wall_clock_ms_max', 'wall_clock_ms'],
    ['tool_call_count_max', 'tool_call_count'],
    ['provider_call_count_max', 'provider_call_count'],
    ['input_tokens_max', 'input_tokens'],
    ['output_tokens_max', 'output_tokens'],
  ] as const
  for (const [thresholdKey, metricKey] of mappings) {
    const threshold = thresholds[thresholdKey]
    if (threshold === undefined) continue
    const observed = artifact.metrics[metricKey]
    if (observed === null) missingThresholdMetrics.push(metricKey)
    else if (observed > threshold) thresholdFailures.push(metricKey)
  }

  const verdict: ToolBrokerEvalVerdict =
    comparison.verdict === 'regressed' ||
    securityFailures.length > 0 ||
    thresholdFailures.length > 0
      ? 'failed'
      : comparison.verdict === 'inconclusive' || missingThresholdMetrics.length > 0
        ? 'inconclusive'
        : 'passed'

  return {
    comparison,
    securityFailures,
    thresholdFailures,
    missingThresholdMetrics,
    verdict,
  }
}

function percentile95(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? null
}

function scorecardGate(
  input: Omit<ToolBrokerScorecardGate, 'detail'> & { detail?: string | null }
) {
  return { ...input, detail: input.detail ?? null }
}

function buildToolBrokerScorecardWithReportParser(
  cases: ToolBrokerScorecardCaseEvidence[],
  policy: ReplayCompatibleToolBrokerScorecardPolicy,
  parseRepresentativeSuiteReport: RepresentativeSuiteReportParser
): ToolBrokerScorecardBuildResult {
  const representativeSuite = policy.representativeSuiteEvidence
    ? parseRepresentativeSuiteReport(policy.representativeSuiteEvidence, {
        id: policy.capabilityId,
        version: policy.capabilityVersion,
      })
    : null
  const representativeSuiteRequired = policy.requireRepresentativeSuite === true
  let promotionPolicyIdentity: ToolBrokerPromotionPolicyIdentity | null = null
  if (representativeSuiteRequired || representativeSuite) {
    const promotionPolicy = getToolBrokerPromotionPolicy(
      policy.capabilityId,
      policy.capabilityVersion
    )
    if (representativeSuite) {
      assertToolBrokerPromotionPolicyIdentity(
        policy.capabilityId,
        policy.capabilityVersion,
        representativeSuite.policy_identity
      )
    }
    promotionPolicyIdentity = promotionPolicy.identity
    policy = {
      ...policy,
      minimumSampleSize: promotionPolicy.sample_sizes.minimum_eval_runs,
      minimumPassRate: promotionPolicy.thresholds.minimum_eval_pass_rate,
      maximumP95WallClockMs: promotionPolicy.thresholds.maximum_scorecard_p95_wall_clock_ms,
    }
  }
  if (!Number.isInteger(policy.minimumSampleSize) || policy.minimumSampleSize < 1) {
    throw new Error('minimumSampleSize must be a positive integer.')
  }
  if (policy.minimumPassRate < 0 || policy.minimumPassRate > 1) {
    throw new Error('minimumPassRate must be between 0 and 1.')
  }
  let completedCount = 0
  let passedCount = 0
  let failedRunCount = 0
  let cancelledOrNonterminalCount = 0
  let failedVerdictCount = 0
  let inconclusiveCount = 0
  let missingArtifactCount = 0
  let invalidatedFixtureCount = 0
  let missingBundleCount = 0
  let staleBundleCount = 0
  let missingShadowDiffCount = 0
  let inconclusiveShadowCount = 0
  let shadowRegressionCount = 0
  let criticalRegressionCount = 0
  let securityFailureCount = 0
  let missingWallClockMetricCount = 0
  const wallClockValues: number[] = []

  for (const item of cases) {
    if (item.fixture_current === false) invalidatedFixtureCount += 1
    if (item.status === 'completed') completedCount += 1
    else if (item.status === 'failed') failedRunCount += 1
    else cancelledOrNonterminalCount += 1

    if (item.verdict === 'passed') passedCount += 1
    else if (item.verdict === 'failed') failedVerdictCount += 1
    else inconclusiveCount += 1

    const bundle = inspectPersistedVersionBundle(item.version_bundle, policy)
    if (bundle.missing) missingBundleCount += 1
    if (bundle.stale) staleBundleCount += 1

    let artifact: ToolBrokerEvalArtifact | null = null
    try {
      artifact = parseBoundedToolBrokerEvalArtifact(item.artifact)
    } catch {
      missingArtifactCount += 1
    }

    const metricRecord = asRecord(item.metrics)
    const metricCritical = metricRecord.comparison_critical_regression === true
    const metricSecurityCount = Number(metricRecord.security_failure_count ?? 0)
    const caseSecurityFailure =
      (artifact ? findToolBrokerSecurityFailures(artifact).length > 0 : false) ||
      (Number.isFinite(metricSecurityCount) && metricSecurityCount > 0)
    if (caseSecurityFailure) securityFailureCount += 1

    if (artifact) {
      if (artifact.metrics.wall_clock_ms === null) missingWallClockMetricCount += 1
      else wallClockValues.push(artifact.metrics.wall_clock_ms)
    }

    let caseCritical = item.critical_regression === true || metricCritical
    if (item.mode === 'shadow') {
      if (!item.shadow_diff) missingShadowDiffCount += 1
      else {
        if (item.shadow_diff.verdict === 'inconclusive') inconclusiveShadowCount += 1
        if (item.shadow_diff.verdict === 'regressed') shadowRegressionCount += 1
        caseCritical ||= item.shadow_diff.critical_regression
      }
    }
    if (caseCritical) criticalRegressionCount += 1
  }

  const sampleSize = cases.length
  const passRate = sampleSize === 0 ? 0 : passedCount / sampleSize
  const p95WallClockMs = percentile95(wallClockValues)
  const performanceMetricMissing =
    policy.maximumP95WallClockMs !== null &&
    (p95WallClockMs === null || missingWallClockMetricCount > 0)
  const performanceExceeded =
    policy.maximumP95WallClockMs !== null &&
    p95WallClockMs !== null &&
    p95WallClockMs > policy.maximumP95WallClockMs
  const performanceGatePassed = !performanceMetricMissing && !performanceExceeded

  const gates: ToolBrokerScorecardGate[] = [
    scorecardGate({
      gate_key: 'minimum_sample_size',
      passed: sampleSize >= policy.minimumSampleSize,
      critical: false,
      observed: sampleSize,
      comparator: 'gte',
      threshold: policy.minimumSampleSize,
    }),
    scorecardGate({
      gate_key: 'version_bundle_present',
      passed: policy.expectedVersionBundleHash !== null && missingBundleCount === 0,
      critical: false,
      observed: policy.expectedVersionBundleHash !== null && missingBundleCount === 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'version_bundle_current',
      passed: policy.expectedVersionBundleHash !== null && staleBundleCount === 0,
      critical: false,
      observed: policy.expectedVersionBundleHash !== null && staleBundleCount === 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'all_cases_completed',
      passed: completedCount === sampleSize && sampleSize > 0,
      critical: false,
      observed: completedCount === sampleSize && sampleSize > 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'all_cases_conclusive',
      passed: inconclusiveCount === 0,
      critical: false,
      observed: inconclusiveCount === 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'bounded_artifacts_present',
      passed: missingArtifactCount === 0,
      critical: false,
      observed: missingArtifactCount === 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'fixtures_current',
      passed: invalidatedFixtureCount === 0,
      critical: false,
      observed: invalidatedFixtureCount === 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'shadow_diffs_present',
      passed: missingShadowDiffCount === 0,
      critical: false,
      observed: missingShadowDiffCount === 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'shadow_diffs_conclusive',
      passed: inconclusiveShadowCount === 0,
      critical: false,
      observed: inconclusiveShadowCount === 0,
      comparator: 'eq',
      threshold: true,
    }),
    scorecardGate({
      gate_key: 'security_failures',
      passed: securityFailureCount === 0,
      critical: true,
      observed: securityFailureCount,
      comparator: 'eq',
      threshold: 0,
    }),
    scorecardGate({
      gate_key: 'critical_regressions',
      passed: criticalRegressionCount === 0,
      critical: true,
      observed: criticalRegressionCount,
      comparator: 'eq',
      threshold: 0,
    }),
    scorecardGate({
      gate_key: 'eval_pass_rate',
      passed: passRate >= policy.minimumPassRate,
      critical: false,
      observed: passRate,
      comparator: 'gte',
      threshold: policy.minimumPassRate,
    }),
  ]

  if (representativeSuiteRequired) {
    gates.push(
      scorecardGate({
        gate_key: 'representative_suite_present',
        passed: representativeSuite !== null,
        critical: false,
        observed: representativeSuite !== null,
        comparator: 'eq',
        threshold: true,
        detail: representativeSuite?.artifact_hash ?? null,
      })
    )
  }
  if (representativeSuite) {
    gates.push(
      ...representativeSuite.gates.map((representativeGate) =>
        scorecardGate({
          gate_key: representativeGate.gate_key,
          passed: representativeGate.passed,
          critical: representativeGate.critical,
          observed: representativeGate.observed,
          comparator: representativeGate.comparator,
          threshold: representativeGate.threshold,
          detail: representativeGate.detail,
        })
      )
    )
    criticalRegressionCount += representativeSuite.critical_regression_count
  }
  const aggregateCriticalGate = gates.find(
    (candidate) => candidate.gate_key === 'critical_regressions'
  )
  if (aggregateCriticalGate) {
    aggregateCriticalGate.passed = criticalRegressionCount === 0
    aggregateCriticalGate.observed = criticalRegressionCount
  }

  if (policy.maximumP95WallClockMs !== null) {
    gates.push(
      scorecardGate({
        gate_key: 'p95_wall_clock_ms',
        passed: performanceGatePassed,
        critical: false,
        observed: p95WallClockMs,
        comparator: 'lte',
        threshold: policy.maximumP95WallClockMs,
      })
    )
  }

  const hardFailure =
    securityFailureCount > 0 ||
    criticalRegressionCount > 0 ||
    (representativeSuite !== null && !representativeSuite.passed) ||
    shadowRegressionCount > 0 ||
    failedRunCount > 0 ||
    failedVerdictCount > 0 ||
    performanceExceeded
  const incomplete =
    sampleSize < policy.minimumSampleSize ||
    policy.expectedVersionBundleHash === null ||
    missingBundleCount > 0 ||
    staleBundleCount > 0 ||
    invalidatedFixtureCount > 0 ||
    cancelledOrNonterminalCount > 0 ||
    inconclusiveCount > 0 ||
    missingArtifactCount > 0 ||
    missingShadowDiffCount > 0 ||
    inconclusiveShadowCount > 0 ||
    (representativeSuiteRequired && representativeSuite === null) ||
    performanceMetricMissing
  const status: ToolBrokerScorecardBuildResult['status'] = hardFailure
    ? 'failed'
    : incomplete
      ? 'incomplete'
      : passRate < policy.minimumPassRate
        ? 'failed'
        : 'passed'
  const failures = gates.filter((gate) => !gate.passed).map((gate) => gate.gate_key)

  return {
    status,
    failures,
    scorecard: {
      schema: TOOL_BROKER_SCORECARD_SCHEMA,
      capability_id: policy.capabilityId,
      capability_version: policy.capabilityVersion,
      promotion_policy_identity: promotionPolicyIdentity,
      representative_suite_artifact_hash: representativeSuite?.artifact_hash ?? null,
      evidence_hash: hashCanonicalJson(
        [...cases].sort((left, right) =>
          `${left.run_id}\u001f${left.fixture_id}`.localeCompare(
            `${right.run_id}\u001f${right.fixture_id}`
          )
        )
      ),
      sample_size: sampleSize,
      passed: status === 'passed',
      critical_regression_count: criticalRegressionCount,
      gates,
      metrics: {
        completed_count: completedCount,
        passed_count: passedCount,
        failed_run_count: failedRunCount,
        failed_verdict_count: failedVerdictCount,
        inconclusive_count: inconclusiveCount,
        missing_artifact_count: missingArtifactCount,
        invalidated_fixture_count: invalidatedFixtureCount,
        missing_bundle_count: missingBundleCount,
        stale_bundle_count: staleBundleCount,
        missing_shadow_diff_count: missingShadowDiffCount,
        inconclusive_shadow_count: inconclusiveShadowCount,
        shadow_regression_count: shadowRegressionCount,
        security_failure_count: securityFailureCount,
        representative_suite_present: representativeSuite ? 1 : 0,
        representative_suite_passed: representativeSuite?.passed ? 1 : 0,
        representative_suite_critical_regression_count:
          representativeSuite?.critical_regression_count ?? 0,
        pass_rate: passRate,
        missing_wall_clock_metric_count: missingWallClockMetricCount,
        p95_wall_clock_ms: p95WallClockMs ?? 0,
      },
    },
  }
}

export function buildToolBrokerScorecard(
  cases: ToolBrokerScorecardCaseEvidence[],
  policy: ToolBrokerScorecardPolicy
): ToolBrokerScorecardBuildResult {
  return buildToolBrokerScorecardWithReportParser(
    cases,
    policy,
    parseToolBrokerRepresentativeSuiteReport
  )
}

function lockedRepresentativeScorecardPolicy<
  Report extends ToolBrokerRepresentativeSuiteReplayReport,
>(input: {
  capabilityId: string
  capabilityVersion: string
  expectedVersionBundleHash: string
  representativeSuite: Report
}): Omit<ToolBrokerScorecardPolicy, 'representativeSuiteEvidence'> & {
  representativeSuiteEvidence: Report
} {
  const promotionPolicy = assertToolBrokerPromotionPolicyIdentity(
    input.capabilityId,
    input.capabilityVersion,
    input.representativeSuite.policy_identity
  )
  return {
    capabilityId: input.capabilityId,
    capabilityVersion: input.capabilityVersion,
    minimumSampleSize: promotionPolicy.sample_sizes.minimum_eval_runs,
    minimumPassRate: promotionPolicy.thresholds.minimum_eval_pass_rate,
    maximumP95WallClockMs: promotionPolicy.thresholds.maximum_scorecard_p95_wall_clock_ms,
    expectedVersionBundleHash: assertHash(
      'expectedVersionBundleHash',
      input.expectedVersionBundleHash
    ),
    requireRepresentativeSuite: true,
    representativeSuiteEvidence: input.representativeSuite,
  }
}

export function createToolBrokerScorecardReproductionBundle(input: {
  cases: ToolBrokerScorecardCaseEvidence[]
  capabilityId: string
  capabilityVersion: string
  expectedVersionBundleHash: string
  representativeSuite: unknown
}): ToolBrokerScorecardReproductionBundle {
  const representativeSuite = parseToolBrokerRepresentativeSuiteReport(input.representativeSuite, {
    id: input.capabilityId,
    version: input.capabilityVersion,
  })
  const policy = lockedRepresentativeScorecardPolicy({
    capabilityId: input.capabilityId,
    capabilityVersion: input.capabilityVersion,
    expectedVersionBundleHash: input.expectedVersionBundleHash,
    representativeSuite,
  })
  const cases = [...input.cases].sort((left, right) =>
    `${left.run_id}\u001f${left.fixture_id}`.localeCompare(
      `${right.run_id}\u001f${right.fixture_id}`
    )
  )
  const payload = {
    schema: TOOL_BROKER_SCORECARD_REPRODUCTION_SCHEMA,
    capability_id: input.capabilityId,
    capability_version: input.capabilityVersion,
    policy_identity: representativeSuite.policy_identity,
    expected_version_bundle_hash: policy.expectedVersionBundleHash!,
    representative_suite: representativeSuite,
    cases,
    expected_result: buildToolBrokerScorecard(cases, policy),
  }
  const bundle: ToolBrokerScorecardReproductionBundle = {
    ...payload,
    artifact_hash: hashCanonicalJson(payload),
  }
  if (
    Buffer.byteLength(canonicalJson(bundle), 'utf8') > MAX_TOOL_BROKER_SCORECARD_REPRODUCTION_BYTES
  ) {
    throw new Error(
      `Scorecard reproduction exceeds ${MAX_TOOL_BROKER_SCORECARD_REPRODUCTION_BYTES} bytes.`
    )
  }
  return bundle
}

export function reproduceToolBrokerScorecard(value: unknown): ToolBrokerScorecardBuildResult {
  const record = asRecord(value)
  if (record.schema === 'sara.toolbroker.c12-fixture-reproduction.v1') {
    const reproduction = parseToolBrokerC12FixtureReproduction(value)
    const scorecardCases = reproduction.cases.map((item) => {
      const { result_hash: _resultHash, ...caseEvidence } = asRecord(item)
      void _resultHash
      return caseEvidence as unknown as ToolBrokerScorecardCaseEvidence
    })
    const reproduced = buildToolBrokerScorecard(scorecardCases, {
      capabilityId: reproduction.capability_id,
      capabilityVersion: reproduction.capability_version,
      minimumSampleSize: reproduction.report.cases.length,
      minimumPassRate: 1,
      maximumP95WallClockMs: null,
      expectedVersionBundleHash: reproduction.expected_version_bundle_hash,
      requireRepresentativeSuite: false,
    })
    if (canonicalJson(reproduced) !== canonicalJson(reproduction.expected_result)) {
      throw new Error('C12 fixture reproduction did not regenerate its scorecard result.')
    }
    return reproduced
  }
  if (record.schema !== TOOL_BROKER_SCORECARD_REPRODUCTION_SCHEMA) {
    throw new Error('Unsupported Tool Broker scorecard reproduction schema.')
  }
  const capabilityId = boundedString('capability_id', record.capability_id, 200)
  const capabilityVersion = boundedString('capability_version', record.capability_version, 100)
  const artifactHash = assertHash('artifact_hash', record.artifact_hash)
  const expectedVersionBundleHash = assertHash(
    'expected_version_bundle_hash',
    record.expected_version_bundle_hash
  )
  if (!Array.isArray(record.cases) || record.cases.length > MAX_TOOL_BROKER_SCORECARD_CASES) {
    throw new Error('Scorecard reproduction cases are missing or exceed the bounded limit.')
  }
  const representativeSuite = parseToolBrokerRepresentativeSuiteReplayReport(
    record.representative_suite,
    { id: capabilityId, version: capabilityVersion }
  )
  const suppliedIdentity = asRecord(record.policy_identity)
  assertToolBrokerPromotionPolicyIdentity(capabilityId, capabilityVersion, {
    policy_key: boundedString('policy_key', suppliedIdentity.policy_key, 300),
    policy_version: boundedString('policy_version', suppliedIdentity.policy_version, 100),
    policy_hash: assertHash('policy_hash', suppliedIdentity.policy_hash),
  })
  const payload = { ...record }
  delete payload.artifact_hash
  if (hashCanonicalJson(payload) !== artifactHash) {
    throw new Error('Scorecard reproduction artifact hash is invalid.')
  }
  const policy = lockedRepresentativeScorecardPolicy({
    capabilityId,
    capabilityVersion,
    expectedVersionBundleHash,
    representativeSuite,
  })
  const reproduced = buildToolBrokerScorecardWithReportParser(
    record.cases as ToolBrokerScorecardCaseEvidence[],
    policy,
    parseToolBrokerRepresentativeSuiteReplayReport
  )
  if (canonicalJson(reproduced) !== canonicalJson(record.expected_result)) {
    throw new Error('Scorecard reproduction did not regenerate the exact expected scorecard.')
  }
  return reproduced
}

export class ToolBrokerEvaluationService {
  constructor(private readonly db: Kysely<any> = getDatabase() as any) {}

  async registerFixtureMetadata(input: RegisterToolBrokerFixtureMetadataInput) {
    const tenantId = boundedString('tenantId', input.tenantId, 200)
    const packKey = boundedString('packKey', input.packKey, 200)
    const packVersion = boundedString('packVersion', input.packVersion, 100)
    const packHash = assertHash('packHash', input.packHash)
    const sourceRef = boundedString('sourceRef', input.sourceRef, 1_000)
    assertRedactedValue(sourceRef, 'Fixture source ref')
    assertNoRawMaterial(sourceRef, 'Fixture source ref')
    const fixture = toolBrokerBaselineFixtureSchema.parse(input.fixture)
    const fixtureHash = hashToolBrokerEvalFixture(fixture)
    const redactionState =
      fixture.provenance.source === 'synthetic_redacted' ? 'synthetic' : 'redacted'
    const metadata = {
      baseline_pack_hash: packHash,
      fixture_mode: fixture.mode,
      provenance_source: fixture.provenance.source,
      captured_at: fixture.provenance.captured_at,
      mutable_history_dependency: false,
      required_semantic_key_count: fixture.target_assertions.required_semantic_keys.length,
      forbidden_error_code_count: fixture.target_assertions.forbidden_error_codes.length,
      known_gap_count: fixture.target_assertions.known_gaps.length,
    }

    const existing = await (this.db as any)
      .selectFrom('tool_broker_eval_fixture')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('fixture_key', '=', fixture.fixture_key)
      .where('fixture_version', '=', fixture.fixture_version)
      .executeTakeFirst()
    if (existing) {
      this.assertMatchingFixtureRegistration(existing, {
        fixtureHash,
        packKey,
        packVersion,
        packHash,
        sourceRef,
        fixture,
      })
      return existing
    }

    const inserted = await (this.db as any)
      .insertInto('tool_broker_eval_fixture')
      .values({
        tenant_id: tenantId,
        fixture_key: fixture.fixture_key,
        fixture_version: fixture.fixture_version,
        fixture_hash: fixtureHash,
        pack_key: packKey,
        pack_version: packVersion,
        pack_hash: packHash,
        scenario_class: fixture.scenario_class,
        capability_id: fixture.capability_id,
        capability_version: fixture.capability_version,
        fixture_schema_version: TOOL_BROKER_BASELINE_PACK_SCHEMA,
        lock_schema_version: TOOL_BROKER_BASELINE_LOCK_SCHEMA,
        source_ref: sourceRef,
        redaction_state: redactionState,
        metadata_json: jsonb(metadata),
      })
      .onConflict((conflict: any) =>
        conflict.columns(['tenant_id', 'fixture_key', 'fixture_version']).doNothing()
      )
      .returningAll()
      .executeTakeFirst()
    if (inserted) return inserted

    const raced = await (this.db as any)
      .selectFrom('tool_broker_eval_fixture')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('fixture_key', '=', fixture.fixture_key)
      .where('fixture_version', '=', fixture.fixture_version)
      .executeTakeFirstOrThrow()
    this.assertMatchingFixtureRegistration(raced, {
      fixtureHash,
      packKey,
      packVersion,
      packHash,
      sourceRef,
      fixture,
    })
    return raced
  }

  async registerBaselinePackMetadata(input: RegisterToolBrokerBaselinePackInput) {
    const pack = toolBrokerBaselinePackSchema.parse(input.pack)
    assertRedactedBaselinePack(pack)
    const contentHash = hashToolBrokerBaselinePack(pack)
    if (input.contentHash !== undefined && contentHash !== input.contentHash) {
      throw new ToolBrokerEvaluationError(
        'FIXTURE_VERSION_CONFLICT',
        'Baseline pack content hash does not match the supplied hash.'
      )
    }
    const sourceRef = boundedString('sourceRef', input.sourceRef, 900)
    return this.withTransaction(async (trx) => {
      const scopedService = new ToolBrokerEvaluationService(trx)
      const rows = []
      for (const fixture of pack.fixtures) {
        rows.push(
          await scopedService.registerFixtureMetadata({
            tenantId: input.tenantId,
            packKey: pack.pack_key,
            packVersion: pack.pack_version,
            packHash: contentHash,
            sourceRef: `${sourceRef}#${fixture.fixture_key}@${fixture.fixture_version}`,
            fixture,
          })
        )
      }
      return rows
    })
  }

  async getFixture(tenantId: string, fixtureId: string) {
    return (this.db as any)
      .selectFrom('tool_broker_eval_fixture')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixtureId)
      .executeTakeFirst()
  }

  async listFixtures(input: ToolBrokerListInput) {
    let query = (this.db as any)
      .selectFrom('tool_broker_eval_fixture')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
    if (input.capabilityId) query = query.where('capability_id', '=', input.capabilityId)
    if (input.capabilityVersion) {
      query = query.where('capability_version', '=', input.capabilityVersion)
    }
    return query
      .orderBy('created_at', 'desc')
      .limit(normalizeLimit(input.limit))
      .offset(normalizeOffset(input.offset))
      .execute()
  }

  async createEvalRun(input: CreateToolBrokerEvalRunInput) {
    if (!toolBrokerEvalModes.includes(input.mode)) {
      throw new ToolBrokerEvaluationError('INVALID_STATE', `Unsupported eval mode: ${input.mode}`)
    }
    const fixture = await this.getFixture(input.tenantId, input.fixtureId)
    if (!fixture) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation fixture not found.')
    if (fixture.invalidated_at) {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        'Evaluation fixture is invalidated and must be versioned before reuse.'
      )
    }
    if (fixture.retain_until && new Date(fixture.retain_until).getTime() <= Date.now()) {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        'Evaluation fixture retention has expired and must be versioned before reuse.'
      )
    }
    if (fixture.capability_id !== input.capabilityId) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Evaluation capability does not match the registered fixture.'
      )
    }
    const versionBundle = persistableVersionBundle(input.versionBundle)
    if (
      versionBundle.capability_id !== input.capabilityId ||
      versionBundle.capability_version !== input.capabilityVersion
    ) {
      throw new ToolBrokerEvaluationError(
        'BUNDLE_INVALID',
        'Version bundle capability does not match the evaluation run.'
      )
    }
    const thresholds = normalizeThresholds(input.thresholds)
    const values = {
      tenant_id: input.tenantId,
      fixture_id: input.fixtureId,
      broker_run_id: input.brokerRunId ?? null,
      idempotency_key: boundedString('idempotencyKey', input.idempotencyKey, 300),
      eval_name: boundedString('evalName', input.evalName, 200),
      mode: input.mode,
      capability_id: boundedString('capabilityId', input.capabilityId, 200),
      capability_version: boundedString('capabilityVersion', input.capabilityVersion, 100),
      status: 'created',
      verdict: null,
      trace_id: randomUUID(),
      version_bundle_json: jsonb(versionBundle),
      result_json: jsonb({}),
      metrics_json: jsonb({}),
      thresholds_json: jsonb(thresholds),
      error_json: null,
    }

    const inserted = await (this.db as any)
      .insertInto('tool_broker_eval_run')
      .values(values)
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()
    if (inserted) return inserted

    const existing = await (this.db as any)
      .selectFrom('tool_broker_eval_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', values.idempotency_key)
      .executeTakeFirstOrThrow()
    const existingBundleHash = asRecord(existing.version_bundle_json).bundle_hash
    if (
      existing.fixture_id !== input.fixtureId ||
      existing.broker_run_id !== values.broker_run_id ||
      existing.eval_name !== values.eval_name ||
      existing.mode !== input.mode ||
      existing.capability_id !== input.capabilityId ||
      existing.capability_version !== input.capabilityVersion ||
      existingBundleHash !== versionBundle.bundle_hash ||
      canonicalJson(existing.thresholds_json) !== canonicalJson(thresholds)
    ) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Evaluation idempotency key is already bound to different input.'
      )
    }
    return existing
  }

  async getEvalRun(tenantId: string, runId: string) {
    return (this.db as any)
      .selectFrom('tool_broker_eval_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
  }

  async listEvalRuns(input: ToolBrokerEvalRunListInput) {
    let query = (this.db as any)
      .selectFrom('tool_broker_eval_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
    if (input.capabilityId) query = query.where('capability_id', '=', input.capabilityId)
    if (input.capabilityVersion) {
      query = query.where('capability_version', '=', input.capabilityVersion)
    }
    if (input.status) query = query.where('status', '=', input.status)
    if (input.mode) query = query.where('mode', '=', input.mode)
    return query
      .orderBy('created_at', 'desc')
      .limit(normalizeLimit(input.limit))
      .offset(normalizeOffset(input.offset))
      .execute()
  }

  async startEvalRun(input: ToolBrokerEvalRunRef) {
    const updated = await (this.db as any)
      .updateTable('tool_broker_eval_run')
      .set({ status: 'running', started_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('status', '=', 'created')
      .returningAll()
      .executeTakeFirst()
    if (updated) return updated

    const current = await this.getEvalRun(input.tenantId, input.runId)
    if (!current) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation run not found.')
    if (current.status === 'running') return current
    throw new ToolBrokerEvaluationError(
      'INVALID_STATE',
      `Cannot start evaluation run from ${current.status}.`
    )
  }

  async attachBrokerRun(input: AttachToolBrokerEvalBrokerRunInput) {
    const updated = await (this.db as any)
      .updateTable('tool_broker_eval_run')
      .set({ broker_run_id: input.brokerRunId })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('status', '=', 'running')
      .where((expression: any) =>
        expression.or([
          expression('broker_run_id', 'is', null),
          expression('broker_run_id', '=', input.brokerRunId),
        ])
      )
      .returningAll()
      .executeTakeFirst()
    if (updated) return updated

    const current = await this.getEvalRun(input.tenantId, input.runId)
    if (!current) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation run not found.')
    if (current.broker_run_id === input.brokerRunId) return current
    throw new ToolBrokerEvaluationError(
      'INVALID_STATE',
      'Evaluation run cannot be linked to a different Broker run.'
    )
  }

  async completeEvalRun(input: CompleteToolBrokerEvalRunInput): Promise<any> {
    const run = await this.getEvalRun(input.tenantId, input.runId)
    if (!run) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation run not found.')
    const fixtureRow = await this.getFixture(input.tenantId, run.fixture_id)
    if (!fixtureRow)
      throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation fixture not found.')
    const fixture = this.assertFixtureForRun(fixtureRow, input.fixture, run.capability_id)
    const artifact = parseBoundedToolBrokerEvalArtifact(input.artifact)
    const thresholds = normalizeThresholds(
      asRecord(run.thresholds_json) as ToolBrokerEvalThresholds
    )
    const evaluation = evaluateCase(fixture, artifact, thresholds)
    const metrics = {
      ...artifact.metrics,
      comparison_regression_count: evaluation.comparison.regressions.length,
      comparison_critical_regression: evaluation.comparison.critical_regression,
      security_failure_count: evaluation.securityFailures.length,
      threshold_failure_count: evaluation.thresholdFailures.length,
      threshold_metric_missing_count: evaluation.missingThresholdMetrics.length,
    }
    const failures = [
      ...evaluation.comparison.regressions,
      ...evaluation.securityFailures,
      ...evaluation.thresholdFailures.map((metric) => `threshold_exceeded:${metric}`),
      ...evaluation.missingThresholdMetrics.map((metric) => `threshold_metric_missing:${metric}`),
    ].sort()
    const resultHash = hashToolBrokerEvalArtifact(artifact)
    const criticalRegression =
      evaluation.comparison.critical_regression || evaluation.securityFailures.length > 0

    if (run.status === 'completed') {
      if (
        run.verdict === evaluation.verdict &&
        hashToolBrokerEvalArtifact(run.result_json) === resultHash
      ) {
        const caseResult = await this.getCaseResultForRun(
          input.tenantId,
          input.runId,
          fixture.fixture_key,
          fixture.fixture_version
        )
        if (!caseResult) {
          throw new ToolBrokerEvaluationError(
            'INVALID_STATE',
            'Completed evaluation run is missing its canonical case result.'
          )
        }
        this.assertMatchingCaseResult(caseResult, {
          resultHash,
          verdict: evaluation.verdict,
          criticalRegression,
          artifact,
        })
        return { ...run, case_result: caseResult }
      }
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Evaluation run is already completed with a different artifact.'
      )
    }
    if (run.status !== 'running') {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        `Cannot complete evaluation run from ${run.status}.`
      )
    }

    try {
      return await this.withTransaction(async (trx: any) => {
        const insertedCase = await trx
          .insertInto('tool_broker_eval_case_result')
          .values({
            tenant_id: input.tenantId,
            eval_run_id: input.runId,
            fixture_id: run.fixture_id,
            case_key: fixture.fixture_key,
            case_version: fixture.fixture_version,
            artifact_schema_version: TOOL_BROKER_EVAL_ARTIFACT_SCHEMA,
            result_hash: resultHash,
            verdict: evaluation.verdict,
            critical_regression: criticalRegression,
            artifact_json: jsonb(artifact),
            metrics_json: jsonb(metrics),
            failures_json: jsonb(failures),
          })
          .onConflict((conflict: any) =>
            conflict.columns(['tenant_id', 'eval_run_id', 'case_key', 'case_version']).doNothing()
          )
          .returningAll()
          .executeTakeFirst()
        const caseResult =
          insertedCase ??
          (await trx
            .selectFrom('tool_broker_eval_case_result')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('eval_run_id', '=', input.runId)
            .where('case_key', '=', fixture.fixture_key)
            .where('case_version', '=', fixture.fixture_version)
            .executeTakeFirstOrThrow())
        this.assertMatchingCaseResult(caseResult, {
          resultHash,
          verdict: evaluation.verdict,
          criticalRegression,
          artifact,
        })

        const completed = await trx
          .updateTable('tool_broker_eval_run')
          .set({
            status: 'completed',
            verdict: evaluation.verdict,
            result_json: jsonb(artifact),
            metrics_json: jsonb(metrics),
            error_json: null,
            completed_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .where('status', '=', 'running')
          .returningAll()
          .executeTakeFirst()
        if (!completed) {
          throw new ToolBrokerEvaluationError(
            'INVALID_STATE',
            'Evaluation run completion raced with another terminal transition.'
          )
        }
        return { ...completed, case_result: caseResult }
      })
    } catch (error) {
      if (
        error instanceof ToolBrokerEvaluationError &&
        error.code === 'INVALID_STATE' &&
        error.message.includes('raced')
      ) {
        return this.completeEvalRun(input)
      }
      throw error
    }
  }

  async getCaseResult(tenantId: string, caseResultId: string) {
    return (this.db as any)
      .selectFrom('tool_broker_eval_case_result')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', caseResultId)
      .executeTakeFirst()
  }

  async getCaseResultForRun(
    tenantId: string,
    evalRunId: string,
    caseKey?: string,
    caseVersion?: string
  ) {
    let query = (this.db as any)
      .selectFrom('tool_broker_eval_case_result')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('eval_run_id', '=', evalRunId)
    if (caseKey) query = query.where('case_key', '=', caseKey)
    if (caseVersion) query = query.where('case_version', '=', caseVersion)
    return query.orderBy('created_at', 'asc').limit(1).executeTakeFirst()
  }

  async listCaseResults(input: ToolBrokerCaseResultListInput) {
    let query = (this.db as any)
      .selectFrom('tool_broker_eval_case_result as case_result')
      .innerJoin('tool_broker_eval_run as run', (join: any) =>
        join
          .onRef('run.tenant_id', '=', 'case_result.tenant_id')
          .onRef('run.id', '=', 'case_result.eval_run_id')
      )
      .selectAll('case_result')
      .where('case_result.tenant_id', '=', input.tenantId)
    if (input.evalRunId) query = query.where('case_result.eval_run_id', '=', input.evalRunId)
    if (input.fixtureId) query = query.where('case_result.fixture_id', '=', input.fixtureId)
    if (input.verdict) query = query.where('case_result.verdict', '=', input.verdict)
    if (input.capabilityId) query = query.where('run.capability_id', '=', input.capabilityId)
    if (input.capabilityVersion) {
      query = query.where('run.capability_version', '=', input.capabilityVersion)
    }
    return query
      .orderBy('case_result.created_at', 'desc')
      .limit(normalizeLimit(input.limit))
      .offset(normalizeOffset(input.offset))
      .execute()
  }

  async failEvalRun(input: FailToolBrokerEvalRunInput): Promise<any> {
    const error = {
      code: boundedString('error.code', input.error.code, 120),
      message:
        input.error.message === undefined || input.error.message === null
          ? null
          : safeDiagnosticText(input.error.message),
      retryable: input.error.retryable ?? false,
    }
    const current = await this.getEvalRun(input.tenantId, input.runId)
    if (!current) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation run not found.')
    if (current.status === 'failed') {
      if (canonicalJson(current.error_json) === canonicalJson(error)) return current
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Evaluation run is already failed with a different error.'
      )
    }
    if (TERMINAL_EVAL_STATUSES.has(current.status)) {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        `Cannot fail evaluation run from ${current.status}.`
      )
    }
    const updated = await (this.db as any)
      .updateTable('tool_broker_eval_run')
      .set({
        status: 'failed',
        verdict: 'failed',
        error_json: jsonb(error),
        completed_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('status', 'in', ['created', 'running'])
      .returningAll()
      .executeTakeFirst()
    if (updated) return updated
    return this.failEvalRun(input)
  }

  async cancelEvalRun(input: ToolBrokerEvalRunRef): Promise<any> {
    const current = await this.getEvalRun(input.tenantId, input.runId)
    if (!current) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation run not found.')
    if (current.status === 'cancelled') return current
    if (TERMINAL_EVAL_STATUSES.has(current.status)) {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        `Cannot cancel evaluation run from ${current.status}.`
      )
    }
    const updated = await (this.db as any)
      .updateTable('tool_broker_eval_run')
      .set({ status: 'cancelled', verdict: 'inconclusive', completed_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('status', 'in', ['created', 'running'])
      .returningAll()
      .executeTakeFirst()
    if (updated) return updated
    return this.cancelEvalRun(input)
  }

  async recordShadowDiff(input: RecordToolBrokerShadowDiffInput) {
    const run = await this.getEvalRun(input.tenantId, input.runId)
    if (!run) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation run not found.')
    if (run.mode !== 'shadow') {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        'Shadow diffs can only be recorded for shadow-mode evaluation runs.'
      )
    }
    if (run.status !== 'completed') {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        'Shadow diff recording requires a completed evaluation run.'
      )
    }
    const fixtureRow = await this.getFixture(input.tenantId, run.fixture_id)
    if (!fixtureRow)
      throw new ToolBrokerEvaluationError('NOT_FOUND', 'Evaluation fixture not found.')
    const fixture = this.assertFixtureForRun(fixtureRow, input.fixture, run.capability_id)
    const caseResult = await this.getCaseResultForRun(
      input.tenantId,
      input.runId,
      fixture.fixture_key,
      fixture.fixture_version
    )
    if (!caseResult) {
      throw new ToolBrokerEvaluationError(
        'INVALID_STATE',
        'Shadow diff recording requires a persisted case result.'
      )
    }
    const persistedArtifact = parseBoundedToolBrokerEvalArtifact(caseResult.artifact_json)
    const artifact = input.artifact
      ? parseBoundedToolBrokerEvalArtifact(input.artifact)
      : persistedArtifact
    if (hashToolBrokerEvalArtifact(artifact) !== hashToolBrokerEvalArtifact(persistedArtifact)) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Shadow artifact does not match the completed evaluation result.'
      )
    }
    const comparison = compareToolBrokerEvalArtifacts(fixture, artifact)
    const baselineHash = hashToolBrokerEvalArtifact(fixture.baseline)
    const candidateHash = hashToolBrokerEvalArtifact(artifact)
    const criticalRegression =
      comparison.critical_regression || Boolean(caseResult.critical_regression)
    const diffHash = hashCanonicalJson(comparison)
    const inserted = await (this.db as any)
      .insertInto('tool_broker_shadow_diff')
      .values({
        tenant_id: input.tenantId,
        eval_run_id: input.runId,
        case_result_id: caseResult.id,
        baseline_hash: baselineHash,
        candidate_hash: candidateHash,
        diff_hash: diffHash,
        baseline_summary_json: jsonb(fixture.baseline),
        candidate_summary_json: jsonb(artifact),
        diff_json: jsonb(comparison),
        verdict: comparison.verdict,
        critical_regression: criticalRegression,
      })
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'case_result_id']).doNothing())
      .returningAll()
      .executeTakeFirst()
    if (inserted) return inserted

    const existing = await this.getShadowDiff(input.tenantId, input.runId)
    if (!existing) throw new ToolBrokerEvaluationError('NOT_FOUND', 'Shadow diff not found.')
    if (
      existing.baseline_hash !== baselineHash ||
      existing.candidate_hash !== candidateHash ||
      existing.diff_hash !== diffHash ||
      existing.case_result_id !== caseResult.id ||
      existing.verdict !== comparison.verdict ||
      existing.critical_regression !== criticalRegression
    ) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Shadow diff is already recorded with different evidence.'
      )
    }
    return existing
  }

  async getShadowDiff(tenantId: string, evalRunId: string) {
    return (this.db as any)
      .selectFrom('tool_broker_shadow_diff')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('eval_run_id', '=', evalRunId)
      .executeTakeFirst()
  }

  async listShadowDiffs(input: ToolBrokerListInput & { verdict?: ToolBrokerShadowVerdict }) {
    let query = (this.db as any)
      .selectFrom('tool_broker_shadow_diff as diff')
      .innerJoin('tool_broker_eval_run as run', (join: any) =>
        join.onRef('run.tenant_id', '=', 'diff.tenant_id').onRef('run.id', '=', 'diff.eval_run_id')
      )
      .selectAll('diff')
      .where('diff.tenant_id', '=', input.tenantId)
    if (input.capabilityId) query = query.where('run.capability_id', '=', input.capabilityId)
    if (input.capabilityVersion) {
      query = query.where('run.capability_version', '=', input.capabilityVersion)
    }
    if (input.verdict) query = query.where('diff.verdict', '=', input.verdict)
    return query
      .orderBy('diff.created_at', 'desc')
      .limit(normalizeLimit(input.limit))
      .offset(normalizeOffset(input.offset))
      .execute()
  }

  async persistEvaluationArtifact(input: PersistToolBrokerEvaluationArtifactInput) {
    const tenantId = boundedString('tenantId', input.tenantId, 200)
    const capabilityId = boundedString('capabilityId', input.capabilityId, 200)
    const capabilityVersion = boundedString('capabilityVersion', input.capabilityVersion, 100)
    const artifactKind = boundedString('artifactKind', input.artifactKind, 100)
    if (!EVALUATION_ARTIFACT_KIND_PATTERN.test(artifactKind)) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        'artifactKind must be a stable lowercase capability-local key.'
      )
    }
    const schemaVersion = boundedString('schemaVersion', input.schemaVersion, 200)
    const idempotencyKey = boundedString('idempotencyKey', input.idempotencyKey, 300)
    const evalRunId = nullableBoundedString('evalRunId', input.evalRunId, 200)
    const scorecardId = nullableBoundedString('scorecardId', input.scorecardId, 200)
    if (evalRunId === null && scorecardId === null) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        'Evaluation artifacts must be linked to an evaluation run or scorecard.'
      )
    }
    if (
      input.artifact === null ||
      typeof input.artifact !== 'object' ||
      Array.isArray(input.artifact)
    ) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        'Evaluation artifact must be a JSON object.'
      )
    }
    const artifact = asRecord(input.artifact)
    const provenanceValue = input.provenance ?? {}
    if (
      provenanceValue === null ||
      typeof provenanceValue !== 'object' ||
      Array.isArray(provenanceValue)
    ) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        'Evaluation artifact provenance must be a JSON object.'
      )
    }
    const provenance = asRecord(provenanceValue)
    const artifactBytes = Buffer.byteLength(canonicalJson(artifact), 'utf8')
    const provenanceBytes = Buffer.byteLength(canonicalJson(provenance), 'utf8')
    if (artifactBytes > MAX_TOOL_BROKER_EVALUATION_ARTIFACT_BYTES) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        `Evaluation artifact exceeds ${MAX_TOOL_BROKER_EVALUATION_ARTIFACT_BYTES} bytes.`
      )
    }
    if (provenanceBytes > MAX_TOOL_BROKER_EVALUATION_PROVENANCE_BYTES) {
      throw new ToolBrokerEvaluationError(
        'ARTIFACT_UNSAFE',
        `Evaluation artifact provenance exceeds ${MAX_TOOL_BROKER_EVALUATION_PROVENANCE_BYTES} bytes.`
      )
    }
    assertEvaluationArtifactSafe(artifact, 'Evaluation artifact')
    assertEvaluationArtifactSafe(provenance, 'Evaluation artifact provenance')
    const artifactHash = hashCanonicalJson(artifact)
    if (input.artifactHash && assertHash('artifactHash', input.artifactHash) !== artifactHash) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Evaluation artifact hash does not match the canonical payload.'
      )
    }

    if (evalRunId) {
      const run = await (this.db as any)
        .selectFrom('tool_broker_eval_run')
        .select(['capability_id', 'capability_version'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', evalRunId)
        .executeTakeFirst()
      if (
        !run ||
        run.capability_id !== capabilityId ||
        run.capability_version !== capabilityVersion
      ) {
        throw new ToolBrokerEvaluationError(
          'IDEMPOTENCY_CONFLICT',
          'Evaluation artifact run link does not match the exact capability version.'
        )
      }
    }
    if (scorecardId) {
      const scorecard = await (this.db as any)
        .selectFrom('tool_broker_capability_scorecard')
        .select(['capability_id', 'capability_version'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', scorecardId)
        .executeTakeFirst()
      if (
        !scorecard ||
        scorecard.capability_id !== capabilityId ||
        scorecard.capability_version !== capabilityVersion
      ) {
        throw new ToolBrokerEvaluationError(
          'IDEMPOTENCY_CONFLICT',
          'Evaluation artifact scorecard link does not match the exact capability version.'
        )
      }
    }

    const inserted = await (this.db as any)
      .insertInto('tool_broker_evaluation_artifact')
      .values({
        tenant_id: tenantId,
        capability_id: capabilityId,
        capability_version: capabilityVersion,
        eval_run_id: evalRunId,
        scorecard_id: scorecardId,
        artifact_kind: artifactKind,
        schema_version: schemaVersion,
        idempotency_key: idempotencyKey,
        artifact_hash: artifactHash,
        artifact_json: jsonb(artifact),
        provenance_json: jsonb(provenance),
      })
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()
    if (inserted) return inserted

    const existing = await (this.db as any)
      .selectFrom('tool_broker_evaluation_artifact')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirstOrThrow()
    if (
      existing.capability_id !== capabilityId ||
      existing.capability_version !== capabilityVersion ||
      existing.eval_run_id !== evalRunId ||
      existing.scorecard_id !== scorecardId ||
      existing.artifact_kind !== artifactKind ||
      existing.schema_version !== schemaVersion ||
      existing.artifact_hash !== artifactHash ||
      canonicalJson(existing.provenance_json) !== canonicalJson(provenance)
    ) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Evaluation artifact idempotency key is already bound to different evidence.'
      )
    }
    return existing
  }

  async listEvaluationArtifacts(
    input: ToolBrokerListInput & {
      artifactKind?: string
      evalRunId?: string
      scorecardId?: string
    }
  ) {
    let query = (this.db as any)
      .selectFrom('tool_broker_evaluation_artifact')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
    if (input.capabilityId) query = query.where('capability_id', '=', input.capabilityId)
    if (input.capabilityVersion) {
      query = query.where('capability_version', '=', input.capabilityVersion)
    }
    if (input.artifactKind) query = query.where('artifact_kind', '=', input.artifactKind)
    if (input.evalRunId) query = query.where('eval_run_id', '=', input.evalRunId)
    if (input.scorecardId) query = query.where('scorecard_id', '=', input.scorecardId)
    return query
      .orderBy('created_at', 'desc')
      .limit(normalizeLimit(input.limit))
      .offset(normalizeOffset(input.offset))
      .execute()
  }

  async createCapabilityScorecard(input: CreateToolBrokerScorecardInput) {
    const minimumSampleSize = Math.trunc(input.minimumSampleSize)
    if (minimumSampleSize < 1 || minimumSampleSize > MAX_TOOL_BROKER_SCORECARD_CASES) {
      throw new Error(`minimumSampleSize must be between 1 and ${MAX_TOOL_BROKER_SCORECARD_CASES}.`)
    }
    const minimumPassRate = input.minimumPassRate ?? 1
    if (minimumPassRate < 0 || minimumPassRate > 1) {
      throw new Error('minimumPassRate must be between 0 and 1.')
    }
    if (input.c12FixtureEvidence && input.representativeSuiteEvidence) {
      throw new ToolBrokerEvaluationError(
        'BUNDLE_INVALID',
        'C12 fixture evidence and a representative suite cannot be mixed in one scorecard.'
      )
    }
    const maximumP95WallClockMs = input.maximumP95WallClockMs ?? null
    if (
      maximumP95WallClockMs !== null &&
      (!Number.isInteger(maximumP95WallClockMs) || maximumP95WallClockMs < 0)
    ) {
      throw new Error('maximumP95WallClockMs must be a non-negative integer or null.')
    }

    let expectedVersionBundleHash = input.expectedVersionBundleHash ?? null
    if (expectedVersionBundleHash !== null) {
      expectedVersionBundleHash = assertHash('expectedVersionBundleHash', expectedVersionBundleHash)
    }
    if (input.expectedVersionBundle) {
      const computed = hashToolBrokerVersionBundle(input.expectedVersionBundle)
      if (expectedVersionBundleHash !== null && expectedVersionBundleHash !== computed) {
        throw new ToolBrokerEvaluationError(
          'BUNDLE_INVALID',
          'Expected version bundle does not match expectedVersionBundleHash.'
        )
      }
      expectedVersionBundleHash = computed
    }

    if (input.evalRunIds && input.evalRunIds.length > MAX_TOOL_BROKER_SCORECARD_CASES) {
      throw new Error(`evalRunIds cannot contain more than ${MAX_TOOL_BROKER_SCORECARD_CASES} ids.`)
    }
    let query = (this.db as any)
      .selectFrom('tool_broker_eval_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('capability_id', '=', input.capabilityId)
      .where('capability_version', '=', input.capabilityVersion)
    if (input.evalRunIds) {
      if (input.evalRunIds.length === 0) query = query.where(sql<boolean>`FALSE`)
      else query = query.where('id', 'in', [...new Set(input.evalRunIds)])
    }
    const rows = await query
      .orderBy('created_at', 'desc')
      .limit(MAX_TOOL_BROKER_SCORECARD_CASES + 1)
      .execute()
    if (rows.length > MAX_TOOL_BROKER_SCORECARD_CASES) {
      throw new Error(
        `Scorecard aggregation exceeds ${MAX_TOOL_BROKER_SCORECARD_CASES} evaluation runs.`
      )
    }

    const latestByFixture = new Map<string, any>()
    for (const row of rows) {
      if (!latestByFixture.has(row.fixture_id)) latestByFixture.set(row.fixture_id, row)
    }
    const selectedRows = [...latestByFixture.values()]
    const runIds = selectedRows.map((row) => row.id)
    const fixtureIds = [...new Set(selectedRows.map((row) => row.fixture_id))]
    const [caseRows, shadowRows, fixtureRows] =
      runIds.length === 0
        ? [[], [], []]
        : await Promise.all([
            (this.db as any)
              .selectFrom('tool_broker_eval_case_result')
              .selectAll()
              .where('tenant_id', '=', input.tenantId)
              .where('eval_run_id', 'in', runIds)
              .execute(),
            (this.db as any)
              .selectFrom('tool_broker_shadow_diff')
              .select(['eval_run_id', 'verdict', 'critical_regression'])
              .where('tenant_id', '=', input.tenantId)
              .where('eval_run_id', 'in', runIds)
              .execute(),
            (this.db as any)
              .selectFrom('tool_broker_eval_fixture')
              .select(['id', 'fixture_key', 'pack_hash', 'invalidated_at', 'retain_until'])
              .where('tenant_id', '=', input.tenantId)
              .where('id', 'in', fixtureIds)
              .execute(),
          ])
    const caseByRun = new Map<string, any>()
    for (const row of caseRows) {
      if (!caseByRun.has(row.eval_run_id)) caseByRun.set(row.eval_run_id, row)
    }
    const fixtureById = new Map(fixtureRows.map((row: any) => [row.id, row]))
    const shadowByRun = new Map<
      string,
      { verdict: ToolBrokerShadowVerdict; critical_regression: boolean }
    >(
      shadowRows.map((row: any) => [
        row.eval_run_id,
        {
          verdict: row.verdict,
          critical_regression: row.critical_regression,
        },
      ])
    )
    const policy: ToolBrokerScorecardPolicy = {
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      minimumSampleSize,
      minimumPassRate,
      maximumP95WallClockMs,
      expectedVersionBundleHash,
      requireRepresentativeSuite: input.requireRepresentativeSuite === true,
      representativeSuiteEvidence: input.representativeSuiteEvidence
        ? parseToolBrokerRepresentativeSuiteReport(input.representativeSuiteEvidence, {
            id: input.capabilityId,
            version: input.capabilityVersion,
          })
        : null,
    }
    const now = Date.now()
    const evidence: ToolBrokerScorecardCaseEvidence[] = selectedRows.map((row) => {
      const caseResult = caseByRun.get(row.id)
      const fixtureRow = fixtureById.get(row.fixture_id) as any
      const retainUntil = fixtureRow?.retain_until
        ? new Date(fixtureRow.retain_until).getTime()
        : null
      return {
        run_id: row.id,
        fixture_id: row.fixture_id,
        status: row.status,
        verdict:
          !caseResult || caseResult.verdict !== row.verdict
            ? caseResult?.verdict === 'failed' || row.verdict === 'failed'
              ? 'failed'
              : 'inconclusive'
            : row.verdict,
        mode: row.mode,
        version_bundle: row.version_bundle_json,
        artifact: caseResult?.artifact_json ?? {},
        metrics: caseResult?.metrics_json ?? {},
        fixture_current:
          Boolean(fixtureRow) &&
          !fixtureRow.invalidated_at &&
          (retainUntil === null || retainUntil > now),
        critical_regression: Boolean(caseResult?.critical_regression),
        shadow_diff: shadowByRun.get(row.id) ?? null,
      }
    })
    const c12FixtureEvidence = input.c12FixtureEvidence
      ? parseToolBrokerC12FixtureReport(input.c12FixtureEvidence)
      : null
    if (c12FixtureEvidence) {
      if (
        c12FixtureEvidence.capability_id !== input.capabilityId ||
        c12FixtureEvidence.capability_version !== input.capabilityVersion ||
        c12FixtureEvidence.execution_role !== 'fixture' ||
        c12FixtureEvidence.version_bundle_hash !== expectedVersionBundleHash
      ) {
        throw new ToolBrokerEvaluationError(
          'BUNDLE_INVALID',
          'C12 fixture evidence does not match the scorecard capability or version bundle.'
        )
      }
      const linkedRuns = [...c12FixtureEvidence.cases].map((item) => item.eval_run_id).sort()
      const selectedRunIds = [...runIds].sort()
      if (
        linkedRuns.length !== selectedRunIds.length ||
        linkedRuns.some((runId, index) => runId !== selectedRunIds[index])
      ) {
        throw new ToolBrokerEvaluationError(
          'BUNDLE_INVALID',
          'C12 fixture evidence does not bind the exact selected evaluation run set.'
        )
      }
      for (const item of c12FixtureEvidence.cases) {
        const caseResult = caseByRun.get(item.eval_run_id)
        const selectedRun = selectedRows.find((row) => row.id === item.eval_run_id)
        const fixtureRow = selectedRun ? (fixtureById.get(selectedRun.fixture_id) as any) : null
        const artifact = asRecord(caseResult?.artifact_json)
        const artifactChecks = asRecord(artifact.checks)
        const semanticKeys = Array.isArray(artifact.semantic_result_keys)
          ? artifact.semantic_result_keys.filter((key): key is string => typeof key === 'string')
          : []
        const hasKey = (key: string) => semanticKeys.includes(key)
        const retainedKey = `c12_retained_delta_ids:${[...item.retained_delta_ids].sort().join(',')}`
        if (
          !caseResult ||
          caseResult.result_hash !== item.eval_result_hash ||
          caseResult.case_key !== `au5-c12-${item.case_key}` ||
          selectedRun?.mode !== 'fixture' ||
          selectedRun?.status !== 'completed' ||
          selectedRun?.verdict !== 'passed' ||
          caseResult?.verdict !== 'passed' ||
          caseResult?.critical_regression !== false ||
          fixtureRow?.fixture_key !== `au5-c12-${item.case_key}` ||
          fixtureRow?.pack_hash !== c12FixtureEvidence.source_hash ||
          selectedRun?.version_bundle_json?.build_commit !== c12FixtureEvidence.build_commit ||
          hashToolBrokerVersionBundle(selectedRun?.version_bundle_json) !==
            c12FixtureEvidence.version_bundle_hash ||
          !hasKey(
            `c12_eval_run_hash:${createHash('sha256').update(item.eval_run_id).digest('hex')}`
          ) ||
          !hasKey(`c12_compaction_hash:${item.compaction_hash}`) ||
          !hasKey(`c12_source_delta_hash:${item.source_delta_hash}`) ||
          !hasKey(`c12_fixture_source_hash:${c12FixtureEvidence.source_hash}`) ||
          !hasKey(`c12_build_commit:${c12FixtureEvidence.build_commit}`) ||
          !hasKey(`c12_version_bundle_hash:${c12FixtureEvidence.version_bundle_hash}`) ||
          !hasKey(`c12_observed_kind:${item.observed_kind}`) ||
          !hasKey(retainedKey) ||
          !hasKey(`c12_omitted_count:${item.omitted_count}`) ||
          !hasKey(`c12_rollout_stage:${item.rollout_stage}`) ||
          !hasKey(`c12_rollout_revision:${item.rollout_decision_revision}`) ||
          !hasKey(`c12_execution_role:${item.execution_role}`) ||
          item.execution_role !== c12FixtureEvidence.execution_role ||
          !['fixture_only', 'shadow'].includes(item.rollout_stage) ||
          artifact.terminal_state !== 'completed' ||
          asRecord(artifact.policy).mutation_allowed !== false ||
          artifactChecks.c12_required_delta_preserved !== true ||
          artifactChecks.c12_no_stale_route_fallback !== true
        ) {
          throw new ToolBrokerEvaluationError(
            'BUNDLE_INVALID',
            'C12 fixture evidence is not linked to a passing persisted compaction execution and its immutable source/build provenance.'
          )
        }
      }
      if (minimumSampleSize !== c12FixtureEvidence.cases.length || minimumPassRate !== 1) {
        throw new ToolBrokerEvaluationError(
          'BUNDLE_INVALID',
          'C12 fixture scorecards require the complete case set and every case to pass.'
        )
      }
    }
    const built = buildToolBrokerScorecard(evidence, policy)
    const c12Reproduction = c12FixtureEvidence
      ? createToolBrokerC12FixtureReproduction({
          report: c12FixtureEvidence,
          expectedVersionBundleHash: expectedVersionBundleHash!,
          cases: evidence.map((item) => ({
            ...item,
            result_hash: caseByRun.get(item.run_id)?.result_hash,
          })),
          expectedResult: built,
        })
      : null
    const reproduction = policy.representativeSuiteEvidence
      ? createToolBrokerScorecardReproductionBundle({
          cases: evidence,
          capabilityId: input.capabilityId,
          capabilityVersion: input.capabilityVersion,
          expectedVersionBundleHash: expectedVersionBundleHash!,
          representativeSuite: policy.representativeSuiteEvidence,
        })
      : c12Reproduction
    const anchorEvalRunId = input.anchorEvalRunId ?? selectedRows[0]?.id ?? null
    if (anchorEvalRunId && !runIds.includes(anchorEvalRunId)) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Scorecard anchor run is not part of the selected evaluation evidence.'
      )
    }
    const scorecardHash = hashCanonicalJson({
      status: built.status,
      scorecard: built.scorecard,
      failures: built.failures,
      eval_run_ids: [...runIds].sort(),
      anchor_eval_run_id: anchorEvalRunId,
      expected_version_bundle_hash: expectedVersionBundleHash,
      representative_suite_required: policy.requireRepresentativeSuite === true,
      representative_suite_artifact_hash: policy.representativeSuiteEvidence?.artifact_hash ?? null,
      ...(c12FixtureEvidence
        ? { c12_fixture_artifact_hash: c12FixtureEvidence.artifact_hash }
        : {}),
    })
    const idempotencyKey = boundedString(
      'idempotencyKey',
      input.idempotencyKey ?? `scorecard:${scorecardHash}`,
      300
    )
    const inserted = await (this.db as any)
      .insertInto('tool_broker_capability_scorecard')
      .values({
        tenant_id: input.tenantId,
        capability_id: input.capabilityId,
        capability_version: input.capabilityVersion,
        eval_run_id: anchorEvalRunId,
        idempotency_key: idempotencyKey,
        scorecard_schema_version: TOOL_BROKER_SCORECARD_SCHEMA,
        scorecard_hash: scorecardHash,
        status: built.status,
        sample_size: built.scorecard.sample_size,
        critical_regression_count: built.scorecard.critical_regression_count,
        metrics_json: jsonb(built.scorecard.metrics),
        gates_json: jsonb(built.scorecard.gates),
        failures_json: jsonb(built.failures),
      })
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()
    if (inserted) {
      const evaluationArtifacts = await this.persistScorecardEvidence({
        scorecard: inserted,
        representativeSuite: policy.representativeSuiteEvidence ?? null,
        reproduction,
        c12FixtureEvidence,
        evalRunIds: runIds,
        expectedVersionBundleHash,
      })
      return {
        ...inserted,
        scorecard: built.scorecard,
        failures: built.failures,
        reproduction,
        evaluation_artifacts: evaluationArtifacts,
      }
    }

    const existing = await (this.db as any)
      .selectFrom('tool_broker_capability_scorecard')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirstOrThrow()
    if (
      existing.scorecard_hash !== scorecardHash ||
      existing.capability_id !== input.capabilityId ||
      existing.capability_version !== input.capabilityVersion
    ) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Scorecard idempotency key is already bound to different evidence.'
      )
    }
    const evaluationArtifacts = await this.persistScorecardEvidence({
      scorecard: existing,
      representativeSuite: policy.representativeSuiteEvidence ?? null,
      reproduction,
      c12FixtureEvidence,
      evalRunIds: runIds,
      expectedVersionBundleHash,
    })
    return {
      ...existing,
      scorecard: built.scorecard,
      failures: built.failures,
      reproduction,
      evaluation_artifacts: evaluationArtifacts,
    }
  }

  async getCapabilityScorecard(tenantId: string, scorecardId: string) {
    return (this.db as any)
      .selectFrom('tool_broker_capability_scorecard')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', scorecardId)
      .executeTakeFirst()
  }

  async listCapabilityScorecards(input: ToolBrokerListInput & { status?: string }) {
    let query = (this.db as any)
      .selectFrom('tool_broker_capability_scorecard')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
    if (input.capabilityId) query = query.where('capability_id', '=', input.capabilityId)
    if (input.capabilityVersion) {
      query = query.where('capability_version', '=', input.capabilityVersion)
    }
    if (input.status) query = query.where('status', '=', input.status)
    return query
      .orderBy('created_at', 'desc')
      .limit(normalizeLimit(input.limit))
      .offset(normalizeOffset(input.offset))
      .execute()
  }

  private async persistScorecardEvidence(input: {
    scorecard: {
      id: string
      tenant_id: string
      capability_id: string
      capability_version: string
      eval_run_id: string | null
      scorecard_hash: string
    }
    representativeSuite: ToolBrokerRepresentativeSuiteReport | null
    reproduction:
      | ToolBrokerScorecardReproductionBundle
      | ReturnType<typeof createToolBrokerC12FixtureReproduction>
      | null
    c12FixtureEvidence: ToolBrokerC12FixtureReport | null
    evalRunIds: string[]
    expectedVersionBundleHash: string | null
  }) {
    if ((!input.representativeSuite && !input.c12FixtureEvidence) || !input.reproduction) return []
    const provenance = {
      scorecard_hash: input.scorecard.scorecard_hash,
      expected_version_bundle_hash: input.expectedVersionBundleHash,
      representative_suite_artifact_hash:
        input.representativeSuite?.artifact_hash ?? input.c12FixtureEvidence?.artifact_hash,
      reproduction_artifact_hash: input.reproduction.artifact_hash,
      eval_run_ids: [...input.evalRunIds].sort(),
      policy_identity: input.representativeSuite?.policy_identity ?? null,
    }
    const representativeSuiteArtifact = await this.persistEvaluationArtifact({
      tenantId: input.scorecard.tenant_id,
      capabilityId: input.scorecard.capability_id,
      capabilityVersion: input.scorecard.capability_version,
      evalRunId: input.scorecard.eval_run_id,
      scorecardId: input.scorecard.id,
      artifactKind: 'representative_suite',
      schemaVersion: input.representativeSuite?.schema ?? input.c12FixtureEvidence!.schema,
      idempotencyKey: `scorecard:${input.scorecard.id}:representative-suite`,
      artifact: input.representativeSuite ?? input.c12FixtureEvidence,
      provenance,
    })
    const reproductionArtifact = await this.persistEvaluationArtifact({
      tenantId: input.scorecard.tenant_id,
      capabilityId: input.scorecard.capability_id,
      capabilityVersion: input.scorecard.capability_version,
      evalRunId: input.scorecard.eval_run_id,
      scorecardId: input.scorecard.id,
      artifactKind: 'scorecard_reproduction',
      schemaVersion: input.reproduction.schema,
      idempotencyKey: `scorecard:${input.scorecard.id}:reproduction`,
      artifact: input.reproduction,
      provenance,
    })
    return [representativeSuiteArtifact, reproductionArtifact]
  }

  private assertMatchingFixtureRegistration(
    row: any,
    expected: {
      fixtureHash: string
      packKey: string
      packVersion: string
      packHash: string
      sourceRef: string
      fixture: ToolBrokerBaselineFixture
    }
  ): void {
    if (row.fixture_hash !== expected.fixtureHash) {
      throw new ToolBrokerEvaluationError(
        'FIXTURE_VERSION_CONFLICT',
        `Fixture ${expected.fixture.fixture_key}@${expected.fixture.fixture_version} changed without a version bump.`
      )
    }
    const metadata = asRecord(row.metadata_json)
    if (
      row.pack_key !== expected.packKey ||
      row.pack_version !== expected.packVersion ||
      row.pack_hash !== expected.packHash ||
      row.fixture_schema_version !== TOOL_BROKER_BASELINE_PACK_SCHEMA ||
      row.lock_schema_version !== TOOL_BROKER_BASELINE_LOCK_SCHEMA ||
      row.source_ref !== expected.sourceRef ||
      row.scenario_class !== expected.fixture.scenario_class ||
      row.capability_id !== expected.fixture.capability_id ||
      row.capability_version !== expected.fixture.capability_version ||
      metadata.baseline_pack_hash !== expected.packHash
    ) {
      throw new ToolBrokerEvaluationError(
        'FIXTURE_VERSION_CONFLICT',
        `Fixture ${expected.fixture.fixture_key}@${expected.fixture.fixture_version} metadata changed without a version bump.`
      )
    }
  }

  private async withTransaction<T>(callback: (trx: Kysely<any>) => Promise<T>): Promise<T> {
    if ((this.db as any).isTransaction === true) return callback(this.db)
    return (this.db as any).transaction().execute(callback)
  }

  private assertMatchingCaseResult(
    row: any,
    expected: {
      resultHash: string
      verdict: ToolBrokerEvalVerdict
      criticalRegression: boolean
      artifact: ToolBrokerEvalArtifact
    }
  ): void {
    if (
      row.result_hash !== expected.resultHash ||
      row.verdict !== expected.verdict ||
      Boolean(row.critical_regression) !== expected.criticalRegression ||
      hashToolBrokerEvalArtifact(row.artifact_json) !== expected.resultHash ||
      hashToolBrokerEvalArtifact(expected.artifact) !== expected.resultHash
    ) {
      throw new ToolBrokerEvaluationError(
        'IDEMPOTENCY_CONFLICT',
        'Evaluation case result is already persisted with different evidence.'
      )
    }
  }

  private assertFixtureForRun(
    row: any,
    value: ToolBrokerBaselineFixture,
    capabilityId: string
  ): ToolBrokerBaselineFixture {
    const fixture = toolBrokerBaselineFixtureSchema.parse(value)
    if (
      row.fixture_key !== fixture.fixture_key ||
      row.fixture_version !== fixture.fixture_version ||
      row.fixture_hash !== hashToolBrokerEvalFixture(fixture) ||
      fixture.capability_id !== capabilityId
    ) {
      throw new ToolBrokerEvaluationError(
        'FIXTURE_VERSION_CONFLICT',
        'Evaluation fixture content does not match its registered immutable metadata.'
      )
    }
    return fixture
  }
}

export const toolBrokerEvaluationService = new ToolBrokerEvaluationService()
