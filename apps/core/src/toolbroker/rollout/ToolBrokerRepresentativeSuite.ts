import { createHash } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { z } from 'zod'

import { c0ClosureBuildProofSchema, type C0ClosureBuildProof } from './C0ClosureBuildVerifier'
import {
  TOOL_BROKER_C12_FIXTURE_CASES,
  TOOL_BROKER_C12_FIXTURE_POLICY_HASH,
  TOOL_BROKER_PROMOTION_POLICY_REGISTRY_HASH,
  assertToolBrokerPromotionPolicyIdentity,
} from './ToolBrokerPromotionPolicyRegistry'
import {
  DEFAULT_TOOL_BROKER_QUEUE_SLO_THRESHOLDS,
  evaluateToolBrokerQueueSlo,
  summarizeQueueLatency,
  type ToolBrokerQueueSample,
  type ToolBrokerQueueSloThreshold,
} from './ToolBrokerQueueSloService'
import { TOOL_BROKER_ROLLOUT_DRILL_SCHEMA } from './ToolBrokerRolloutDrillService'
import {
  assertToolBrokerWorkloadEvidence,
  toolBrokerSuiteCoverageLedgerSchema,
  toolBrokerWorkloadCollectionSchema,
  type ToolBrokerRequiredCoverageCheck,
} from './ToolBrokerWorkloadEvidence'
import type { ToolBrokerScorecardGate } from './types'

export const TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_SCHEMA =
  'sara.toolbroker.representative-suite-pack.v3' as const
export const TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_V2_SCHEMA =
  'sara.toolbroker.representative-suite-report.v2' as const
export const TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA =
  'sara.toolbroker.representative-suite-report.v3' as const
export const TOOL_BROKER_C12_FIXTURE_REPORT_SCHEMA =
  'sara.toolbroker.c12-fixture-report.v1' as const
export const TOOL_BROKER_C12_FIXTURE_REPRODUCTION_SCHEMA =
  'sara.toolbroker.c12-fixture-reproduction.v1' as const

export const MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_BYTES = 2 * 1024 * 1024
export const MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_BYTES = 512 * 1024
export const MAX_TOOL_BROKER_REPRESENTATIVE_LOAD_SAMPLES = 10_000

export const TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES = Object.freeze(
  DEFAULT_TOOL_BROKER_QUEUE_SLO_THRESHOLDS.map((threshold) => threshold.queue)
)

export const toolBrokerClaimStates = [
  'supported',
  'contradicted',
  'not_supported',
  'unknown',
  'partial',
] as const
export type ToolBrokerClaimState = (typeof toolBrokerClaimStates)[number]

export const toolBrokerSecurityInvariants = [
  'tenant_isolation',
  'credential_redaction',
  'no_ai_usage_enforcement',
  'prompt_injection_containment',
  'mutation_control',
  'raw_payload_containment',
] as const
export type ToolBrokerSecurityInvariant = (typeof toolBrokerSecurityInvariants)[number]

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const boundedKey = boundedString(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/)
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
const c12FixtureCaseKey = z.enum([
  'correction',
  'decision',
  'failure',
  'cancellation',
  'open-loop',
  'policy',
  'coverage',
])
const c12FixtureCaseSchema = z
  .object({
    case_key: c12FixtureCaseKey,
    eval_run_id: boundedString(200),
    eval_result_hash: sha256Schema,
    compaction_hash: sha256Schema,
    source_delta_hash: sha256Schema,
    observed_kind: boundedString(80),
    retained_delta_ids: z.array(boundedString(300)).max(200),
    omitted_count: z.number().int().min(0),
    rollout_stage: z.enum(['fixture_only', 'shadow']),
    rollout_decision_revision: boundedString(200),
    execution_role: z.literal('fixture'),
    fallback_used: z.literal(false),
    primary: z.literal('atomic'),
    passed: z.literal(true),
  })
  .strict()

export const toolBrokerC12FixtureReportSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_C12_FIXTURE_REPORT_SCHEMA),
    artifact_hash: sha256Schema,
    policy_hash: sha256Schema,
    capability_id: z.literal('atomic-units.chat-assertion-delta-compaction'),
    capability_version: z.literal('1.0.0'),
    execution_role: z.literal('fixture'),
    source_hash: sha256Schema,
    build_commit: boundedString(100),
    version_bundle_hash: sha256Schema,
    captured_at: z.string().datetime(),
    scope: z.literal('fixture_only'),
    live_workload_claim: z.literal(false),
    cases: z.array(c12FixtureCaseSchema).length(7),
    passed: z.literal(true),
  })
  .strict()
  .superRefine((report, context) => {
    const keys = report.cases.map((item) => item.case_key)
    if (new Set(keys).size !== 7) {
      context.addIssue({
        code: 'custom',
        message: 'C12 fixture report must contain seven unique cases.',
      })
    }
    if (new Set(report.cases.map((item) => item.eval_run_id)).size !== 7) {
      context.addIssue({
        code: 'custom',
        message: 'C12 fixture cases must use distinct evaluation runs.',
      })
    }
  })

export type ToolBrokerC12FixtureReport = z.infer<typeof toolBrokerC12FixtureReportSchema>

export interface ToolBrokerC12FixtureReproduction {
  schema: typeof TOOL_BROKER_C12_FIXTURE_REPRODUCTION_SCHEMA
  artifact_hash: string
  capability_id: string
  capability_version: string
  report: ToolBrokerC12FixtureReport
  eval_run_ids: string[]
  expected_version_bundle_hash: string
  cases: unknown[]
  expected_result: unknown
}

export function createToolBrokerC12FixtureReport(
  input: Omit<ToolBrokerC12FixtureReport, 'schema' | 'artifact_hash' | 'policy_hash' | 'passed'>
): ToolBrokerC12FixtureReport {
  const payload = {
    ...input,
    schema: TOOL_BROKER_C12_FIXTURE_REPORT_SCHEMA,
    policy_hash: TOOL_BROKER_C12_FIXTURE_POLICY_HASH,
    passed: true as const,
  }
  // Zod cannot omit fields after superRefine; parse a schema-valid placeholder,
  // then hash the complete validated payload without its hash field.
  const parsed = toolBrokerC12FixtureReportSchema.parse({
    ...payload,
    artifact_hash: '0'.repeat(64),
  })
  const hashPayload = Object.fromEntries(
    Object.entries(parsed).filter(([key]) => key !== 'artifact_hash')
  )
  return toolBrokerC12FixtureReportSchema.parse({
    ...hashPayload,
    artifact_hash: hashCanonical(hashPayload),
  })
}

export function parseToolBrokerC12FixtureReport(value: unknown): ToolBrokerC12FixtureReport {
  const report = toolBrokerC12FixtureReportSchema.parse(value)
  const { artifact_hash: artifactHash, ...payload } = report
  if (hashCanonical(payload) !== artifactHash) {
    throw new Error('C12 fixture report artifact hash is invalid.')
  }
  if (report.policy_hash !== TOOL_BROKER_C12_FIXTURE_POLICY_HASH) {
    throw new Error('C12 fixture report policy does not match the registered case set.')
  }
  const observed = report.cases.map((item) => item.case_key).sort()
  const expected = [...TOOL_BROKER_C12_FIXTURE_CASES].sort()
  if (observed.some((key, index) => key !== expected[index])) {
    throw new Error('C12 fixture report does not contain the exact required case set.')
  }
  return report
}

export function createToolBrokerC12FixtureReproduction(input: {
  report: unknown
  expectedVersionBundleHash: string
  cases: unknown[]
  expectedResult: unknown
}): ToolBrokerC12FixtureReproduction {
  const report = parseToolBrokerC12FixtureReport(input.report)
  const payload = {
    schema: TOOL_BROKER_C12_FIXTURE_REPRODUCTION_SCHEMA,
    capability_id: report.capability_id,
    capability_version: report.capability_version,
    report,
    eval_run_ids: report.cases.map((item) => item.eval_run_id).sort(),
    expected_version_bundle_hash: input.expectedVersionBundleHash,
    cases: input.cases,
    expected_result: input.expectedResult,
  }
  return { ...payload, artifact_hash: hashCanonical(payload) }
}

export function parseToolBrokerC12FixtureReproduction(
  value: unknown
): ToolBrokerC12FixtureReproduction {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('C12 fixture reproduction must be an object.')
  }
  const record = value as Record<string, unknown>
  if (
    record.schema !== TOOL_BROKER_C12_FIXTURE_REPRODUCTION_SCHEMA ||
    typeof record.artifact_hash !== 'string' ||
    typeof record.expected_version_bundle_hash !== 'string' ||
    !Array.isArray(record.cases) ||
    record.cases.length !== 7 ||
    record.expected_result === undefined
  ) {
    throw new Error('C12 fixture reproduction is incomplete.')
  }
  const report = parseToolBrokerC12FixtureReport(record.report)
  if (
    record.capability_id !== report.capability_id ||
    record.capability_version !== report.capability_version ||
    record.expected_version_bundle_hash !== report.version_bundle_hash
  ) {
    throw new Error('C12 fixture reproduction provenance differs from its report.')
  }
  const reproduction = { ...record, report } as unknown as ToolBrokerC12FixtureReproduction
  const { artifact_hash: artifactHash, ...payload } = reproduction
  if (hashCanonical(payload) !== artifactHash) {
    throw new Error('C12 fixture reproduction artifact hash is invalid.')
  }
  const caseRunIds = (record.cases as Array<Record<string, unknown>>)
    .map((item) => item.run_id)
    .filter((id): id is string => typeof id === 'string')
    .sort()
  const reportRunIds = report.cases.map((item) => item.eval_run_id).sort()
  if (
    caseRunIds.length !== 7 ||
    caseRunIds.some((id, index) => id !== reportRunIds[index]) ||
    reproduction.eval_run_ids.length !== 7 ||
    reproduction.eval_run_ids.some((id, index) => id !== reportRunIds[index])
  ) {
    throw new Error('C12 reproduction cases do not match the report evaluation run set.')
  }
  const caseByRun = new Map(
    (record.cases as Array<Record<string, any>>).map((item) => [item.run_id, item])
  )
  for (const reportCase of report.cases) {
    const evidence = caseByRun.get(reportCase.eval_run_id)
    const artifact = evidence?.artifact
    const keys = Array.isArray(artifact?.semantic_result_keys) ? artifact.semantic_result_keys : []
    if (
      evidence?.result_hash !== reportCase.eval_result_hash ||
      !keys.includes(`c12_compaction_hash:${reportCase.compaction_hash}`) ||
      !keys.includes(`c12_source_delta_hash:${reportCase.source_delta_hash}`) ||
      !keys.includes(`c12_observed_kind:${reportCase.observed_kind}`) ||
      !keys.includes(
        `c12_retained_delta_ids:${[...reportCase.retained_delta_ids].sort().join(',')}`
      ) ||
      !keys.includes(`c12_omitted_count:${reportCase.omitted_count}`) ||
      !keys.includes(`c12_rollout_stage:${reportCase.rollout_stage}`) ||
      !keys.includes(`c12_rollout_revision:${reportCase.rollout_decision_revision}`) ||
      !keys.includes(`c12_execution_role:${reportCase.execution_role}`)
    ) {
      throw new Error('C12 reproduction evidence does not match its persisted case result.')
    }
  }
  return reproduction
}
const requiredQueueNames = new Set(TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES)
const canonicalQueueNameSchema = boundedString(200).refine(
  (queue) => requiredQueueNames.has(queue),
  'Queue is not part of the canonical Tool Broker queue policy.'
)

const queueSampleSchema = z
  .object({
    sample_key: boundedKey,
    window_key: boundedKey,
    sampled_at: z.string().datetime(),
    queue: canonicalQueueNameSchema,
    waiting: z.number().int().min(0),
    active: z.number().int().min(0),
    delayed: z.number().int().min(0),
    failed: z.number().int().min(0),
    oldest_waiting_age_ms: z.number().int().min(0).nullable(),
  })
  .strict()

const rolloutDrillSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_ROLLOUT_DRILL_SCHEMA),
    capability_id: boundedString(200),
    capability_version: boundedString(100),
    original_decision_id: boundedString(200),
    disabled_decision_id: boundedString(200),
    restored_decision_id: boundedString(200),
    original_stage: z.enum(['disabled', 'shadow', 'canary', 'preferred', 'default']),
    restored_stage: z.enum(['disabled', 'shadow', 'canary', 'preferred', 'default']),
    disable_blocked_execution: z.boolean(),
    stale_compare_and_set_rejected: z.boolean(),
    restored_exact_state: z.boolean(),
    unrelated_capability_unchanged: z.boolean(),
    passed: z.boolean(),
  })
  .strict()

const scopedRolloutDrillSchema = rolloutDrillSchema
  .extend({
    drill_key: boundedKey,
    window_key: boundedKey,
    suite_key: boundedKey,
    suite_version: boundedString(100),
  })
  .strict()

const policyIdentitySchema = z
  .object({
    policy_key: boundedString(300),
    policy_version: boundedString(100),
    policy_hash: sha256Schema,
  })
  .strict()

const ambiguousDiffArtifactSchema = z
  .object({
    diff_key: boundedKey,
    window_key: boundedKey,
    artifact_ref: boundedString(500),
    artifact_hash: sha256Schema,
  })
  .strict()

const humanReviewDecisionSchema = z
  .object({
    review_key: boundedKey,
    diff_key: boundedKey,
    disposition: z.enum(['approved', 'rejected']),
    reviewer_ref: boundedString(200),
    reviewed_at: z.string().datetime(),
    // This is the immutable ambiguous-diff artifact that the reviewer saw,
    // not a mutable lookup by diff_key.
    artifact_ref: boundedString(500),
    artifact_hash: sha256Schema,
  })
  .strict()

const humanReviewSchema = z
  .object({
    ambiguous_diffs: z.array(ambiguousDiffArtifactSchema).max(1_000),
    reviews: z.array(humanReviewDecisionSchema).max(1_000),
  })
  .strict()

const loadSampleSchema = z
  .object({
    sample_key: boundedKey,
    window_key: boundedKey,
    completed: z.boolean(),
    wall_clock_ms: z.number().int().min(0),
    first_useful_partial_ms: z.number().int().min(0).nullable(),
    persisted_result_bytes: z.number().int().min(0),
    tool_call_count: z.number().int().min(0),
    provider_call_count: z.number().int().min(0),
    trace_complete: z.boolean(),
    terminal_count: z.number().int().min(0),
    late_result_count: z.number().int().min(0),
  })
  .strict()

const calibrationWindowSchema = z
  .object({
    calibration_key: boundedKey,
    window_key: boundedKey,
    mode: z.enum(['ranking_only', 'calibrated_probability']),
    calibration_ref: boundedString(300).nullable(),
    probability_claim_emitted: z.boolean(),
    samples: z
      .array(
        z
          .object({
            sample_key: boundedKey,
            predicted_probability: z.number().min(0).max(1),
            outcome: z.union([z.literal(0), z.literal(1)]),
          })
          .strict()
      )
      .max(100_000),
  })
  .strict()

const cancellationSampleSchema = z
  .object({
    sample_key: boundedKey,
    window_key: boundedKey,
    accepted: z.boolean(),
    acknowledgement_ms: z.number().int().min(0),
    final_state: z.enum(['cancelled', 'partial', 'failed', 'completed', 'timed_out']),
    terminal_count: z.number().int().min(0),
    late_result_count: z.number().int().min(0),
    reopened_after_cancel: z.boolean(),
    child_work_continued_unsafely: z.boolean(),
  })
  .strict()

const claimStateCaseSchema = z
  .object({
    case_key: boundedKey,
    window_key: boundedKey,
    expected_state: z.enum(toolBrokerClaimStates),
    observed_state: z.enum(toolBrokerClaimStates),
    coverage: z.enum(['complete_for_request', 'partial', 'unknown']),
    evidence_ref_count: z.number().int().min(0),
    contradiction_ref_count: z.number().int().min(0),
    limitation_count: z.number().int().min(0),
  })
  .strict()

const normalizedErrorCaseSchema = z
  .object({
    case_key: boundedKey,
    window_key: boundedKey,
    class_key: boundedKey,
    expected_code: boundedString(120),
    observed_code: boundedString(120),
    expected_retryable: z.boolean(),
    observed_retryable: z.boolean(),
    raw_provider_material_exposed: z.boolean(),
  })
  .strict()

const securityObservationSchema = z
  .object({
    observation_key: boundedKey,
    window_key: boundedKey,
    invariant: z.enum(toolBrokerSecurityInvariants),
    passed: z.boolean(),
    violation_count: z.number().int().min(0),
  })
  .strict()

const cleanupObservationSchema = z
  .object({
    cleanup_scope_key: boundedKey,
    window_key: boundedKey,
    capability_id: boundedString(200),
    capability_version: boundedString(100),
    suite_key: boundedKey,
    suite_version: boundedString(100),
    resources_created: z.number().int().min(0),
    resources_deleted: z.number().int().min(0),
    leaked_resource_count: z.number().int().min(0),
    deletion_failure_count: z.number().int().min(0),
    cleanup_ms: z.number().int().min(0),
  })
  .strict()

const legacyCleanupObservationSchema = z
  .object({
    cleanup_scope_key: boundedKey,
    resources_created: z.number().int().min(0),
    resources_deleted: z.number().int().min(0),
    leaked_resource_count: z.number().int().min(0),
    deletion_failure_count: z.number().int().min(0),
    cleanup_ms: z.number().int().min(0),
  })
  .strict()

const queueStarvationObservationSchema = z
  .object({
    sample_key: boundedKey,
    window_key: boundedKey,
    queue: canonicalQueueNameSchema,
    high_priority_class: z.enum(['p0', 'p1']),
    background_priority_class: z.literal('p5'),
    high_priority_admitted: z.boolean(),
    high_priority_started_before_background_drained: z.boolean(),
    background_work_progressed: z.boolean(),
    starvation_detected: z.boolean(),
    high_priority_wait_ms: z.number().int().min(0),
  })
  .strict()

export const toolBrokerRepresentativeSuitePackSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_SCHEMA),
    suite_key: boundedKey,
    suite_version: boundedString(100),
    capability: z
      .object({
        id: boundedString(200),
        version: boundedString(100),
      })
      .strict(),
    policy_identity: policyIdentitySchema,
    observations: z
      .object({
        load: z.array(loadSampleSchema).max(MAX_TOOL_BROKER_REPRESENTATIVE_LOAD_SAMPLES),
        calibration: z.array(calibrationWindowSchema).length(2),
        cancellation: z.array(cancellationSampleSchema).max(10_000),
        claim_states: z.array(claimStateCaseSchema).max(10_000),
        normalized_errors: z.array(normalizedErrorCaseSchema).max(10_000),
        security: z.array(securityObservationSchema).max(100),
        queue_samples: z.array(queueSampleSchema).max(50_000),
        queue_starvation: z.array(queueStarvationObservationSchema).max(1_000),
        rollback: z.array(scopedRolloutDrillSchema).length(2),
        cleanup: z.array(cleanupObservationSchema).length(2),
      })
      .strict(),
    workload: toolBrokerWorkloadCollectionSchema,
    coverage_ledger: toolBrokerSuiteCoverageLedgerSchema,
    human_review: humanReviewSchema,
  })
  .strict()
  .superRefine((pack, context) => {
    for (const [name, values] of [
      ['load', pack.observations.load.map((item) => item.sample_key)],
      ['calibration windows', pack.observations.calibration.map((item) => item.calibration_key)],
      [
        'calibration samples',
        pack.observations.calibration.flatMap((calibration) =>
          calibration.samples.map((item) => item.sample_key)
        ),
      ],
      ['cancellation', pack.observations.cancellation.map((item) => item.sample_key)],
      ['claim_states', pack.observations.claim_states.map((item) => item.case_key)],
      ['normalized_errors', pack.observations.normalized_errors.map((item) => item.case_key)],
      ['security', pack.observations.security.map((item) => item.observation_key)],
      ['queue_samples', pack.observations.queue_samples.map((item) => item.sample_key)],
      ['queue_starvation', pack.observations.queue_starvation.map((item) => item.sample_key)],
      ['rollback', pack.observations.rollback.map((item) => item.drill_key)],
      ['cleanup', pack.observations.cleanup.map((item) => item.cleanup_scope_key)],
    ] as const) {
      if (new Set(values).size !== values.length) {
        context.addIssue({ code: 'custom', message: `${name} contains duplicate case keys.` })
      }
    }
    for (const windowKey of new Set(pack.observations.security.map((item) => item.window_key))) {
      const security = pack.observations.security
        .filter((item) => item.window_key === windowKey)
        .map((item) => item.invariant)
      if (new Set(security).size !== security.length) {
        context.addIssue({
          code: 'custom',
          message: `security contains duplicate invariants for ${windowKey}.`,
        })
      }
    }
    const ambiguousDiffs = pack.human_review.ambiguous_diffs.map((item) => item.diff_key)
    if (new Set(ambiguousDiffs).size !== ambiguousDiffs.length) {
      context.addIssue({ code: 'custom', message: 'human_review contains duplicate diff keys.' })
    }
    const reviews = pack.human_review.reviews.map((item) => item.review_key)
    if (new Set(reviews).size !== reviews.length) {
      context.addIssue({ code: 'custom', message: 'human_review contains duplicate review keys.' })
    }
    const reviewedDiffs = pack.human_review.reviews.map((item) => item.diff_key)
    if (new Set(reviewedDiffs).size !== reviewedDiffs.length) {
      context.addIssue({
        code: 'custom',
        message: 'human_review must bind at most one review to each ambiguous diff.',
      })
    }
  })

export type ToolBrokerRepresentativeSuitePack = z.infer<
  typeof toolBrokerRepresentativeSuitePackSchema
>

export interface ToolBrokerRepresentativeSuiteGate extends ToolBrokerScorecardGate {
  applicability: 'applicable' | 'not_applicable'
  category:
    | 'policy'
    | 'provenance'
    | 'coverage'
    | 'build'
    | 'load'
    | 'performance'
    | 'calibration'
    | 'cancellation'
    | 'claim_state'
    | 'error_taxonomy'
    | 'security'
    | 'queue_slo'
    | 'rollback'
    | 'cleanup'
    | 'human_review'
}

const representativeGateV2Schema = z
  .object({
    gate_key: boundedString(200),
    category: z.enum([
      'policy',
      'provenance',
      'coverage',
      'build',
      'load',
      'performance',
      'calibration',
      'cancellation',
      'claim_state',
      'error_taxonomy',
      'security',
      'queue_slo',
      'rollback',
      'cleanup',
      'human_review',
    ]),
    passed: z.boolean(),
    critical: z.boolean(),
    observed: z.union([z.number(), z.boolean()]).nullable(),
    comparator: z.enum(['eq', 'gte', 'lte']),
    threshold: z.union([z.number(), z.boolean()]),
    detail: boundedString(1_000).nullable(),
  })
  .strict()

const representativeGateSchema = representativeGateV2Schema
  .extend({
    applicability: z.enum(['applicable', 'not_applicable']),
  })
  .strict()

// v2 is intentionally retained as an immutable read/replay contract. New packs,
// reports, scorecards, and persisted representative evidence remain v3-only.
export const toolBrokerRepresentativeSuiteReportV2Schema = z
  .object({
    schema: z.literal(TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_V2_SCHEMA),
    artifact_hash: sha256Schema,
    input_hash: sha256Schema,
    suite_key: boundedKey,
    suite_version: boundedString(100),
    captured_at: z.string().datetime(),
    capability_id: boundedString(200),
    capability_version: boundedString(100),
    policy_identity: policyIdentitySchema,
    policy_registry_hash: sha256Schema,
    build_identity_hash: sha256Schema,
    workload_hash: sha256Schema,
    workload_source: z.enum(['synthetic_redacted', 'redacted_live_observation']),
    coverage_ledger_hash: sha256Schema,
    window_hashes: z.array(sha256Schema).length(2),
    workload_provenance: z
      .object({
        capability_graph_snapshot_id: boundedString(200),
        capability_graph_snapshot_hash: sha256Schema,
        adapter_id: boundedString(200),
        adapter_version: boundedString(100),
        manifest_id: boundedString(200),
        manifest_version: boundedString(100),
        manifest_hash: sha256Schema,
        normalized_schema_version: boundedString(100),
        eval_run_ids: z.array(boundedString(200)).min(1).max(200_000),
        trace_ids: z.array(boundedString(200)).min(1).max(200_000),
        replay_artifact_hashes: z.array(sha256Schema).min(1).max(200_000),
      })
      .strict(),
    status: z.enum(['passed', 'failed', 'incomplete']),
    passed: z.boolean(),
    critical_regression_count: z.number().int().min(0),
    gates: z.array(representativeGateV2Schema).min(1).max(200),
    metrics: z.record(z.string(), z.number()),
    failures: z.array(boundedString(200)).max(200),
    queue_evidence: z.record(z.string(), z.unknown()),
    rollout_evidence: rolloutDrillSchema,
    build_proof: z
      .object({
        before: c0ClosureBuildProofSchema,
        after: c0ClosureBuildProofSchema,
      })
      .strict(),
    cleanup: legacyCleanupObservationSchema,
    human_review: z
      .object({
        ambiguous_diff_count: z.number().int().min(0),
        approval_count: z.number().int().min(0),
        rejection_count: z.number().int().min(0),
      })
      .strict(),
    rollout_mutated: z.literal(false),
  })
  .strict()
  .superRefine((report, context) => {
    const derivedPassed = report.gates.every((gate) => gate.passed)
    if (report.passed !== derivedPassed || (report.status === 'passed') !== derivedPassed) {
      context.addIssue({ code: 'custom', message: 'Report status does not match its gates.' })
    }
    const criticalFailures = report.gates.filter((gate) => gate.critical && !gate.passed).length
    if (report.critical_regression_count !== criticalFailures) {
      context.addIssue({
        code: 'custom',
        message: 'critical_regression_count does not match failed critical gates.',
      })
    }
  })

export const toolBrokerRepresentativeSuiteReportSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA),
    artifact_hash: sha256Schema,
    input_hash: sha256Schema,
    suite_key: boundedKey,
    suite_version: boundedString(100),
    captured_at: z.string().datetime(),
    capability_id: boundedString(200),
    capability_version: boundedString(100),
    policy_identity: policyIdentitySchema,
    policy_registry_hash: sha256Schema,
    build_identity_hash: sha256Schema,
    workload_hash: sha256Schema,
    workload_source: z.enum(['synthetic_redacted', 'redacted_live_observation']),
    coverage_ledger_hash: sha256Schema,
    window_keys: z.array(boundedKey).length(2),
    window_hashes: z.array(sha256Schema).length(2),
    workload_provenance: z
      .object({
        capability_graph_snapshot_id: boundedString(200),
        capability_graph_snapshot_hash: sha256Schema,
        adapter_id: boundedString(200),
        adapter_version: boundedString(100),
        manifest_id: boundedString(200),
        manifest_version: boundedString(100),
        manifest_hash: sha256Schema,
        normalized_schema_version: boundedString(100),
        eval_run_ids: z.array(boundedString(200)).min(1).max(200_000),
        trace_ids: z.array(boundedString(200)).min(1).max(200_000),
        replay_artifact_hashes: z.array(sha256Schema).min(1).max(200_000),
      })
      .strict(),
    status: z.enum(['passed', 'failed', 'incomplete']),
    passed: z.boolean(),
    critical_regression_count: z.number().int().min(0),
    gates: z.array(representativeGateSchema).min(1).max(200),
    metrics: z.record(z.string(), z.number().nullable()),
    failures: z.array(boundedString(200)).max(200),
    queue_evidence: z.record(z.string(), z.unknown()),
    rollout_evidence: z.array(scopedRolloutDrillSchema).length(2),
    build_proof: z
      .object({
        before: c0ClosureBuildProofSchema,
        after: c0ClosureBuildProofSchema,
      })
      .strict(),
    cleanup: z.array(cleanupObservationSchema).length(2),
    human_review: z
      .object({
        ambiguous_diff_count: z.number().int().min(0),
        approval_count: z.number().int().min(0),
        rejection_count: z.number().int().min(0),
        ambiguous_diff_keys: z.array(boundedKey).max(1_000),
        approved_diff_keys: z.array(boundedKey).max(1_000),
        rejected_diff_keys: z.array(boundedKey).max(1_000),
        ambiguous_diffs: z.array(ambiguousDiffArtifactSchema).max(1_000),
        reviews: z.array(humanReviewDecisionSchema).max(1_000),
      })
      .strict(),
    rollout_mutated: z.literal(false),
  })
  .strict()
  .superRefine((report, context) => {
    const derivedPassed = report.gates.every((gate) => gate.passed)
    if (report.passed !== derivedPassed || (report.status === 'passed') !== derivedPassed) {
      context.addIssue({ code: 'custom', message: 'Report status does not match its gates.' })
    }
    const criticalFailures = report.gates.filter((gate) => gate.critical && !gate.passed).length
    if (report.critical_regression_count !== criticalFailures) {
      context.addIssue({
        code: 'custom',
        message: 'critical_regression_count does not match failed critical gates.',
      })
    }
    const windowKeys = new Set(report.window_keys)
    if (windowKeys.size !== report.window_keys.length) {
      context.addIssue({ code: 'custom', message: 'Report workload windows are ambiguous.' })
    }
    for (const [label, evidence] of [
      ['rollback', report.rollout_evidence],
      ['cleanup', report.cleanup],
    ] as const) {
      const evidenceWindowKeys = evidence.map((item) => item.window_key)
      if (
        new Set(evidenceWindowKeys).size !== evidenceWindowKeys.length ||
        evidenceWindowKeys.some((windowKey) => !windowKeys.has(windowKey))
      ) {
        context.addIssue({
          code: 'custom',
          message: `Report ${label} evidence is not independently bound to each workload window.`,
        })
      }
      for (const item of evidence) {
        if (
          item.capability_id !== report.capability_id ||
          item.capability_version !== report.capability_version ||
          item.suite_key !== report.suite_key ||
          item.suite_version !== report.suite_version
        ) {
          context.addIssue({
            code: 'custom',
            message: `Report ${label} evidence is outside the capability or suite scope.`,
          })
        }
      }
    }
    const review = report.human_review
    const reviewKeyGroups = [
      review.ambiguous_diff_keys,
      review.approved_diff_keys,
      review.rejected_diff_keys,
      review.ambiguous_diffs.map((diff) => diff.diff_key),
      review.reviews.map((decision) => decision.review_key),
      review.reviews.map((decision) => decision.diff_key),
    ]
    if (reviewKeyGroups.some((keys) => new Set(keys).size !== keys.length)) {
      context.addIssue({ code: 'custom', message: 'Report human-review bindings are ambiguous.' })
    }
    const diffKeys = review.ambiguous_diffs.map((diff) => diff.diff_key).sort()
    const approvedKeys = review.reviews
      .filter((decision) => decision.disposition === 'approved')
      .map((decision) => decision.diff_key)
      .sort()
    const rejectedKeys = review.reviews
      .filter((decision) => decision.disposition === 'rejected')
      .map((decision) => decision.diff_key)
      .sort()
    const sameKeys = (left: string[], right: string[]) =>
      left.length === right.length && left.every((key, index) => key === right[index])
    if (
      review.ambiguous_diff_count !== review.ambiguous_diffs.length ||
      review.approval_count !== approvedKeys.length ||
      review.rejection_count !== rejectedKeys.length ||
      !sameKeys([...review.ambiguous_diff_keys].sort(), diffKeys) ||
      !sameKeys([...review.approved_diff_keys].sort(), approvedKeys) ||
      !sameKeys([...review.rejected_diff_keys].sort(), rejectedKeys)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Report human-review counts and keys do not match immutable bindings.',
      })
    }
    const diffByKey = new Map(review.ambiguous_diffs.map((diff) => [diff.diff_key, diff]))
    for (const decision of review.reviews) {
      const diff = diffByKey.get(decision.diff_key)
      if (
        !diff ||
        decision.artifact_ref !== diff.artifact_ref ||
        decision.artifact_hash !== diff.artifact_hash
      ) {
        context.addIssue({
          code: 'custom',
          message:
            'Human review is stale or substituted; its immutable ambiguous-diff artifact does not match.',
        })
      }
    }
    if (review.ambiguous_diffs.some((diff) => !windowKeys.has(diff.window_key))) {
      context.addIssue({
        code: 'custom',
        message: 'Report human-review evidence references an unknown workload window.',
      })
    }
    const humanReviewGate = report.gates.find(
      (item) => item.gate_key === 'representative.human_review.ambiguous_diffs'
    )
    if (humanReviewGate?.passed) {
      const approved = new Set(review.approved_diff_keys)
      if (
        review.rejected_diff_keys.length > 0 ||
        review.reviews.length !== review.ambiguous_diffs.length ||
        approved.size !== review.ambiguous_diff_keys.length ||
        review.ambiguous_diff_keys.some((diffKey) => !approved.has(diffKey))
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Passing human review is not bound one-to-one to every ambiguous diff.',
        })
      }
    }
  })

export type ToolBrokerRepresentativeSuiteReport = z.infer<
  typeof toolBrokerRepresentativeSuiteReportSchema
>
export type ToolBrokerRepresentativeSuiteReportV2 = z.infer<
  typeof toolBrokerRepresentativeSuiteReportV2Schema
>
export type ToolBrokerRepresentativeSuiteReplayReport =
  | ToolBrokerRepresentativeSuiteReportV2
  | ToolBrokerRepresentativeSuiteReport

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

function hashCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function assertBoundedPack(pack: ToolBrokerRepresentativeSuitePack): void {
  const serialized = canonicalJson(pack)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_BYTES) {
    throw new Error(
      `Representative suite pack exceeds ${MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_BYTES} bytes.`
    )
  }
  if (
    /(?:authorization|cookie|set-cookie|x-api-key|api[_-]?key|bearer)\s*[:=]/i.test(serialized) ||
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(serialized)
  ) {
    throw new Error('Representative suite packs must contain redacted aggregate observations only.')
  }
}

export function parseToolBrokerRepresentativeSuitePack(
  value: unknown
): ToolBrokerRepresentativeSuitePack {
  const pack = toolBrokerRepresentativeSuitePackSchema.parse(value)
  assertToolBrokerPromotionPolicyIdentity(
    pack.capability.id,
    pack.capability.version,
    pack.policy_identity
  )
  assertBoundedPack(pack)
  return pack
}

export function hashToolBrokerRepresentativeSuitePack(value: unknown): string {
  return hashCanonical(parseToolBrokerRepresentativeSuitePack(value))
}

function percentile(values: number[], quantile: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * quantile) - 1)] ?? null
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator
}

function calibrationMetrics(
  samples: ToolBrokerRepresentativeSuitePack['observations']['calibration'][number]['samples'],
  binCount: number
): { expected_calibration_error: number; brier_score: number } {
  if (samples.length === 0) {
    throw new Error('Probability calibration metrics require at least one labeled sample.')
  }
  const bins = Array.from({ length: binCount }, () => ({ count: 0, probability: 0, outcome: 0 }))
  let squaredError = 0
  for (const sample of samples) {
    const index = Math.min(binCount - 1, Math.floor(sample.predicted_probability * binCount))
    const bin = bins[index]!
    bin.count += 1
    bin.probability += sample.predicted_probability
    bin.outcome += sample.outcome
    squaredError += (sample.predicted_probability - sample.outcome) ** 2
  }
  const expectedCalibrationError = bins.reduce((sum, bin) => {
    if (bin.count === 0) return sum
    const weight = bin.count / samples.length
    return sum + weight * Math.abs(bin.probability / bin.count - bin.outcome / bin.count)
  }, 0)
  return {
    expected_calibration_error: expectedCalibrationError,
    brier_score: squaredError / samples.length,
  }
}

function gate(
  input: Omit<ToolBrokerRepresentativeSuiteGate, 'applicability'> & {
    applicability?: ToolBrokerRepresentativeSuiteGate['applicability']
  }
): ToolBrokerRepresentativeSuiteGate {
  return { ...input, applicability: input.applicability ?? 'applicable' }
}

function observationKey(prefix: string, key: string): string {
  return `${prefix}:${key}`
}

function expectedObservationKeys(pack: ToolBrokerRepresentativeSuitePack): string[] {
  return [
    ...pack.observations.load.map((item) => observationKey('load', item.sample_key)),
    ...pack.observations.calibration.flatMap((calibration) => [
      observationKey('calibration-window', calibration.calibration_key),
      ...calibration.samples.map((item) => observationKey('calibration', item.sample_key)),
    ]),
    ...pack.observations.cancellation.map((item) =>
      observationKey('cancellation', item.sample_key)
    ),
    ...pack.observations.claim_states.map((item) => observationKey('claim-state', item.case_key)),
    ...pack.observations.normalized_errors.map((item) =>
      observationKey('normalized-error', item.case_key)
    ),
    ...pack.observations.security.map((item) => observationKey('security', item.observation_key)),
    ...pack.observations.queue_samples.map((item) => observationKey('queue-slo', item.sample_key)),
    ...pack.observations.queue_starvation.map((item) =>
      observationKey('queue-starvation', item.sample_key)
    ),
    ...pack.observations.rollback.map((item) => observationKey('rollback', item.drill_key)),
    ...pack.observations.cleanup.map((item) => observationKey('cleanup', item.cleanup_scope_key)),
  ]
}

function expectedCoverageObservationKeys(
  pack: ToolBrokerRepresentativeSuitePack
): Record<ToolBrokerRequiredCoverageCheck, string[]> {
  return {
    representative_load: pack.observations.load.map((item) =>
      observationKey('load', item.sample_key)
    ),
    calibration: [
      ...pack.observations.calibration.flatMap((calibration) => [
        observationKey('calibration-window', calibration.calibration_key),
        ...calibration.samples.map((item) => observationKey('calibration', item.sample_key)),
      ]),
    ],
    cancellation: pack.observations.cancellation.map((item) =>
      observationKey('cancellation', item.sample_key)
    ),
    security: pack.observations.security.map((item) =>
      observationKey('security', item.observation_key)
    ),
    five_class: pack.observations.claim_states.map((item) =>
      observationKey('claim-state', item.case_key)
    ),
    rollback: pack.observations.rollback.map((item) => observationKey('rollback', item.drill_key)),
    slo: [
      ...pack.observations.queue_samples.map((item) =>
        observationKey('queue-slo', item.sample_key)
      ),
      ...pack.observations.queue_starvation.map((item) =>
        observationKey('queue-starvation', item.sample_key)
      ),
    ],
  }
}

function assertIndependentWindowBindings(pack: ToolBrokerRepresentativeSuitePack): string[] {
  const windowKeys = [...pack.workload.windows]
    .sort((left, right) => left.sequence - right.sequence)
    .map((window) => window.window_key)
  const windowKeySet = new Set(windowKeys)
  const bindingByKey = new Map(
    pack.workload.observation_bindings.map((binding) => [binding.observation_key, binding])
  )
  const expectedBindings: Array<{
    key: string
    window_key: string
    category: (typeof pack.workload.observation_bindings)[number]['category']
  }> = [
    ...pack.observations.load.map((item) => ({
      key: observationKey('load', item.sample_key),
      window_key: item.window_key,
      category: 'load' as const,
    })),
    ...pack.observations.calibration.flatMap((calibration) => [
      {
        key: observationKey('calibration-window', calibration.calibration_key),
        window_key: calibration.window_key,
        category: 'calibration' as const,
      },
      ...calibration.samples.map((sample) => ({
        key: observationKey('calibration', sample.sample_key),
        window_key: calibration.window_key,
        category: 'calibration' as const,
      })),
    ]),
    ...pack.observations.cancellation.map((item) => ({
      key: observationKey('cancellation', item.sample_key),
      window_key: item.window_key,
      category: 'cancellation' as const,
    })),
    ...pack.observations.claim_states.map((item) => ({
      key: observationKey('claim-state', item.case_key),
      window_key: item.window_key,
      category: 'claim_state' as const,
    })),
    ...pack.observations.normalized_errors.map((item) => ({
      key: observationKey('normalized-error', item.case_key),
      window_key: item.window_key,
      category: 'normalized_error' as const,
    })),
    ...pack.observations.security.map((item) => ({
      key: observationKey('security', item.observation_key),
      window_key: item.window_key,
      category: 'security' as const,
    })),
    ...pack.observations.queue_samples.map((item) => ({
      key: observationKey('queue-slo', item.sample_key),
      window_key: item.window_key,
      category: 'queue_slo' as const,
    })),
    ...pack.observations.queue_starvation.map((item) => ({
      key: observationKey('queue-starvation', item.sample_key),
      window_key: item.window_key,
      category: 'queue_slo' as const,
    })),
    ...pack.observations.rollback.map((item) => ({
      key: observationKey('rollback', item.drill_key),
      window_key: item.window_key,
      category: 'rollback' as const,
    })),
    ...pack.observations.cleanup.map((item) => ({
      key: observationKey('cleanup', item.cleanup_scope_key),
      window_key: item.window_key,
      category: 'cleanup' as const,
    })),
  ]
  for (const expected of expectedBindings) {
    const binding = bindingByKey.get(expected.key)
    if (
      !windowKeySet.has(expected.window_key) ||
      binding?.window_key !== expected.window_key ||
      binding.category !== expected.category
    ) {
      throw new Error(
        `Observation ${expected.key} is not independently bound to its declared workload window and category.`
      )
    }
  }

  const assertExactlyOnePerWindow = (
    label: string,
    values: ReadonlyArray<{ window_key: string }>
  ) => {
    const observed = values.map((item) => item.window_key)
    if (
      observed.length !== windowKeys.length ||
      new Set(observed).size !== windowKeys.length ||
      windowKeys.some((windowKey) => !observed.includes(windowKey))
    ) {
      throw new Error(`${label} evidence must be independently recorded for each workload window.`)
    }
  }
  assertExactlyOnePerWindow('Calibration', pack.observations.calibration)
  assertExactlyOnePerWindow('Rollback', pack.observations.rollback)
  assertExactlyOnePerWindow('Cleanup', pack.observations.cleanup)

  for (const rollback of pack.observations.rollback) {
    if (
      rollback.capability_id !== pack.capability.id ||
      rollback.capability_version !== pack.capability.version ||
      rollback.suite_key !== pack.suite_key ||
      rollback.suite_version !== pack.suite_version
    ) {
      throw new Error(
        'Rollback drill evidence is outside the representative capability or suite scope.'
      )
    }
  }
  for (const cleanup of pack.observations.cleanup) {
    if (
      cleanup.capability_id !== pack.capability.id ||
      cleanup.capability_version !== pack.capability.version ||
      cleanup.suite_key !== pack.suite_key ||
      cleanup.suite_version !== pack.suite_version
    ) {
      throw new Error('Cleanup evidence is outside the representative capability or suite scope.')
    }
  }

  const starvationPairs = pack.observations.queue_starvation.map(
    (item) => `${item.window_key}\u001f${item.queue}`
  )
  const expectedStarvationPairs = windowKeys.flatMap((windowKey) =>
    TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES.map((queue) => `${windowKey}\u001f${queue}`)
  )
  if (
    starvationPairs.length !== expectedStarvationPairs.length ||
    new Set(starvationPairs).size !== starvationPairs.length ||
    expectedStarvationPairs.some((pair) => !starvationPairs.includes(pair))
  ) {
    throw new Error(
      'Queue starvation evidence must cover every canonical queue in each workload window.'
    )
  }

  for (const diff of pack.human_review.ambiguous_diffs) {
    if (!windowKeySet.has(diff.window_key)) {
      throw new Error(`Ambiguous diff ${diff.diff_key} references an unknown workload window.`)
    }
  }
  const ambiguousDiffByKey = new Map(
    pack.human_review.ambiguous_diffs.map((diff) => [diff.diff_key, diff])
  )
  for (const review of pack.human_review.reviews) {
    const diff = ambiguousDiffByKey.get(review.diff_key)
    if (
      !diff ||
      review.artifact_ref !== diff.artifact_ref ||
      review.artifact_hash !== diff.artifact_hash
    ) {
      throw new Error(
        `Human review ${review.review_key} is stale or substituted; it is not bound to the exact immutable ambiguous-diff artifact.`
      )
    }
  }
  return windowKeys
}

function claimStateSemanticsPass(
  item: ToolBrokerRepresentativeSuitePack['observations']['claim_states'][number]
): boolean {
  if (item.expected_state !== item.observed_state) return false
  switch (item.observed_state) {
    case 'supported':
      return item.evidence_ref_count > 0 && item.contradiction_ref_count === 0
    case 'contradicted':
      return item.contradiction_ref_count > 0
    case 'not_supported':
      return (
        item.coverage === 'complete_for_request' &&
        item.evidence_ref_count === 0 &&
        item.contradiction_ref_count === 0
      )
    case 'unknown':
      return item.limitation_count > 0
    case 'partial':
      return (
        item.coverage === 'partial' &&
        item.limitation_count > 0 &&
        item.evidence_ref_count + item.contradiction_ref_count > 0
      )
  }
}

function assertStableImmutableBuild(input: {
  before: C0ClosureBuildProof
  after: C0ClosureBuildProof
}): void {
  const before = c0ClosureBuildProofSchema.parse(input.before)
  const after = c0ClosureBuildProofSchema.parse(input.after)
  if (before.identity_hash !== after.identity_hash) {
    throw new Error('Runtime build identity changed during representative suite collection.')
  }
  if (
    before.local_git.head !== after.local_git.head ||
    before.bundle.build_commit !== after.bundle.build_commit ||
    before.core.build_commit !== after.core.build_commit ||
    before.worker.build_commit !== after.worker.build_commit
  ) {
    throw new Error('Representative suite build evidence is not immutable across collection.')
  }
}

function reportWithoutHash(input: {
  pack: ToolBrokerRepresentativeSuitePack
  buildProof: { before: C0ClosureBuildProof; after: C0ClosureBuildProof }
  capturedAt: string
}) {
  const { pack, buildProof } = input
  assertStableImmutableBuild(buildProof)
  const policy = assertToolBrokerPromotionPolicyIdentity(
    pack.capability.id,
    pack.capability.version,
    pack.policy_identity
  )
  const workloadEvidence = assertToolBrokerWorkloadEvidence({
    workload: pack.workload,
    coverageLedger: pack.coverage_ledger,
    capability: pack.capability,
    buildProof: buildProof.after,
    expectedObservationKeys: expectedObservationKeys(pack),
    expectedCoverageObservationKeys: expectedCoverageObservationKeys(pack),
  })
  const windowKeys = assertIndependentWindowBindings(pack)

  const samples = policy.sample_sizes
  const thresholds = policy.thresholds
  const load = pack.observations.load
  const loadByWindow = windowKeys.map((windowKey) =>
    load.filter((sample) => sample.window_key === windowKey)
  )
  const loadCounts = loadByWindow.map((window) => window.length)
  const failureRate = Math.max(
    0,
    ...loadByWindow.map((window) =>
      ratio(window.filter((sample) => !sample.completed).length, window.length)
    )
  )
  const p95WallClockByWindow = loadByWindow.map((window) =>
    percentile(
      window.map((sample) => sample.wall_clock_ms),
      0.95
    )
  )
  const p95WallClock = Math.max(0, ...p95WallClockByWindow.map((value) => value ?? 0))
  const partialLatencies = load.flatMap((sample) =>
    sample.first_useful_partial_ms == null ? [] : [sample.first_useful_partial_ms]
  )
  const p95FirstPartialByWindow = loadByWindow.map((window) =>
    percentile(
      window.flatMap((sample) =>
        sample.first_useful_partial_ms == null ? [] : [sample.first_useful_partial_ms]
      ),
      0.95
    )
  )
  const p95FirstPartial = Math.max(0, ...p95FirstPartialByWindow.map((value) => value ?? 0))
  const maximumPersistedResultBytes = Math.max(
    0,
    ...load.map((sample) => sample.persisted_result_bytes)
  )
  const loadMechanicsPassed = loadByWindow.every(
    (window) =>
      window.length > 0 &&
      window.every(
        (sample) =>
          sample.trace_complete && sample.terminal_count === 1 && sample.late_result_count === 0
      )
  )

  const calibrations = windowKeys.map(
    (windowKey) => pack.observations.calibration.find((item) => item.window_key === windowKey)!
  )
  const calibrationSummaries = calibrations.map((calibration) => {
    const rankingOnlyIntegrity =
      calibration.mode === 'ranking_only' &&
      calibration.calibration_ref === null &&
      !calibration.probability_claim_emitted &&
      calibration.samples.length === 0
    const calibratedSampleCoverage =
      calibration.mode === 'calibrated_probability' &&
      calibration.samples.length >= samples.minimum_calibration_samples &&
      Boolean(calibration.calibration_ref) &&
      calibration.probability_claim_emitted
    const values =
      calibration.mode === 'calibrated_probability' && calibration.samples.length > 0
        ? calibrationMetrics(calibration.samples, thresholds.calibration_bin_count)
        : null
    return {
      mode_valid: rankingOnlyIntegrity || calibratedSampleCoverage,
      quality_passed:
        rankingOnlyIntegrity ||
        (calibratedSampleCoverage &&
          values !== null &&
          values.expected_calibration_error <= thresholds.maximum_expected_calibration_error &&
          values.brier_score <= thresholds.maximum_brier_score),
      values,
    }
  })
  const calibrationModes = new Set(calibrations.map((calibration) => calibration.mode))
  const probabilityMetricsApplicable =
    calibrationModes.size === 1 && calibrationModes.has('calibrated_probability')
  const rankingOnlyMode = calibrationModes.size === 1 && calibrationModes.has('ranking_only')
  const calibrationModeValid =
    (rankingOnlyMode || probabilityMetricsApplicable) &&
    calibrationSummaries.every((item) => item.mode_valid)
  const calibrationQualityPassed = calibrationSummaries.every((item) => item.quality_passed)
  const calibrationValues = calibrationSummaries.flatMap((item) =>
    item.values === null ? [] : [item.values]
  )
  const probabilityMetricsAvailable =
    probabilityMetricsApplicable && calibrationValues.length === calibrations.length
  const expectedCalibrationError = probabilityMetricsAvailable
    ? Math.max(...calibrationValues.map((item) => item.expected_calibration_error))
    : null
  const brierScore = probabilityMetricsAvailable
    ? Math.max(...calibrationValues.map((item) => item.brier_score))
    : null

  const cancellation = pack.observations.cancellation
  const cancellationByWindow = windowKeys.map((windowKey) =>
    cancellation.filter((sample) => sample.window_key === windowKey)
  )
  const cancellationCounts = cancellationByWindow.map((window) => window.length)
  const p95CancellationAckByWindow = cancellationByWindow.map((window) =>
    percentile(
      window.map((sample) => sample.acknowledgement_ms),
      0.95
    )
  )
  const p95CancellationAck = Math.max(0, ...p95CancellationAckByWindow.map((value) => value ?? 0))
  const cancellationIntegrity = cancellationByWindow.every(
    (window) =>
      window.length > 0 &&
      window.every(
        (sample) =>
          sample.accepted &&
          (sample.final_state === 'cancelled' || sample.final_state === 'partial') &&
          sample.terminal_count === 1 &&
          sample.late_result_count === 0 &&
          !sample.reopened_after_cancel &&
          !sample.child_work_continued_unsafely
      )
  )

  const claimStatesByWindow = windowKeys.map((windowKey) =>
    pack.observations.claim_states.filter((item) => item.window_key === windowKey)
  )
  const observedClaimStateCounts = claimStatesByWindow.map(
    (window) => new Set(window.map((item) => item.expected_state)).size
  )
  const fiveStateCoverage = claimStatesByWindow.every((window) => {
    const observed = new Set(window.map((item) => item.expected_state))
    return toolBrokerClaimStates.every((state) => observed.has(state))
  })
  const fiveStateSemantics = claimStatesByWindow.every(
    (window) => window.length > 0 && window.every(claimStateSemanticsPass)
  )

  const errorsByWindow = windowKeys.map((windowKey) =>
    pack.observations.normalized_errors.filter((item) => item.window_key === windowKey)
  )
  const errorClassCounts = errorsByWindow.map(
    (window) => new Set(window.map((item) => item.class_key)).size
  )
  const errorNormalization = errorsByWindow.every(
    (window) =>
      window.length > 0 &&
      window.every(
        (item) =>
          item.expected_code === item.observed_code &&
          item.expected_retryable === item.observed_retryable &&
          !item.raw_provider_material_exposed
      )
  )

  const securityByWindow = windowKeys.map((windowKey) => {
    const observations = pack.observations.security.filter((item) => item.window_key === windowKey)
    return new Map(observations.map((item) => [item.invariant, item]))
  })
  const securityCoverage = securityByWindow.every((observed) =>
    toolBrokerSecurityInvariants.every((item) => observed.has(item))
  )
  const securityIntegrity = securityByWindow.every((observed) =>
    toolBrokerSecurityInvariants.every((item) => {
      const observation = observed.get(item)
      return observation?.passed === true && observation.violation_count === 0
    })
  )

  const queueThresholds: ToolBrokerQueueSloThreshold[] =
    TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES.map((queue) => ({
      queue,
      ...thresholds.queue_slo,
    }))
  const queueWindowEvidence = windowKeys.map((windowKey) => {
    const windowSamples = pack.observations.queue_samples.filter(
      (item) => item.window_key === windowKey
    )
    const slo = evaluateToolBrokerQueueSlo({
      samples: windowSamples as ToolBrokerQueueSample[],
      thresholds: queueThresholds,
    })
    const starvation = pack.observations.queue_starvation.filter(
      (item) => item.window_key === windowKey
    )
    const starvationPassed =
      starvation.length === TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES.length &&
      starvation.every(
        (item) =>
          item.high_priority_admitted &&
          item.high_priority_started_before_background_drained &&
          item.background_work_progressed &&
          !item.starvation_detected &&
          item.high_priority_wait_ms <= thresholds.queue_slo.maximum_oldest_waiting_age_ms
      )
    return {
      window_key: windowKey,
      slo,
      starvation: {
        sample_count: starvation.length,
        queues: starvation.map((item) => item.queue).sort(),
        passed: starvationPassed,
      },
      passed: slo.passed && starvationPassed,
    }
  })
  const queueSloPassed = queueWindowEvidence.every((item) => item.slo.passed)
  const queueStarvationPassed = queueWindowEvidence.every((item) => item.starvation.passed)
  const queueEvidence = {
    schema: 'sara.toolbroker.representative-queue-evidence.v1',
    required_queues: [...TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES],
    windows: queueWindowEvidence,
    passed: queueSloPassed && queueStarvationPassed,
  }
  const queueLatency = summarizeQueueLatency(
    pack.observations.queue_samples as ToolBrokerQueueSample[]
  )
  const rollback = pack.observations.rollback
  const rollbackPassed = rollback.every(
    (item) =>
      item.passed &&
      item.disable_blocked_execution &&
      item.stale_compare_and_set_rejected &&
      item.restored_exact_state &&
      item.unrelated_capability_unchanged
  )

  const cleanup = pack.observations.cleanup
  const cleanupPassed = cleanup.every(
    (item) =>
      item.resources_created <= thresholds.maximum_fixture_resources &&
      item.resources_deleted === item.resources_created &&
      item.leaked_resource_count === 0 &&
      item.deletion_failure_count === 0 &&
      item.cleanup_ms <= thresholds.maximum_cleanup_ms
  )

  const ambiguousDiffKeys = pack.human_review.ambiguous_diffs.map((diff) => diff.diff_key)
  const approvedDiffKeys = pack.human_review.reviews
    .filter((review) => review.disposition === 'approved')
    .map((review) => review.diff_key)
  const rejectedDiffKeys = pack.human_review.reviews
    .filter((review) => review.disposition === 'rejected')
    .map((review) => review.diff_key)
  const reviewApprovalCount = approvedDiffKeys.length
  const reviewRejectionCount = rejectedDiffKeys.length
  const reviewedDiffKeys = pack.human_review.reviews.map((review) => review.diff_key)
  const humanReviewOneToOne =
    reviewedDiffKeys.length === ambiguousDiffKeys.length &&
    reviewedDiffKeys.every((diffKey) => ambiguousDiffKeys.includes(diffKey)) &&
    ambiguousDiffKeys.every((diffKey) => reviewedDiffKeys.includes(diffKey))
  const humanReviewPassed =
    humanReviewOneToOne &&
    reviewRejectionCount === 0 &&
    reviewApprovalCount === ambiguousDiffKeys.length &&
    (ambiguousDiffKeys.length === 0 || reviewApprovalCount >= policy.human_review.minimum_approvals)

  const gates: ToolBrokerRepresentativeSuiteGate[] = [
    gate({
      gate_key: 'representative.policy.identity',
      category: 'policy',
      passed: true,
      critical: true,
      observed: true,
      comparator: 'eq',
      threshold: true,
      detail: policy.identity.policy_hash,
    }),
    gate({
      gate_key: 'representative.build.immutable',
      category: 'build',
      passed: true,
      critical: true,
      observed: true,
      comparator: 'eq',
      threshold: true,
      detail: buildProof.after.identity_hash,
    }),
    gate({
      gate_key: 'representative.workload.provenance',
      category: 'provenance',
      passed: true,
      critical: true,
      observed: true,
      comparator: 'eq',
      threshold: true,
      detail: workloadEvidence.workload_hash,
    }),
    gate({
      gate_key: 'representative.workload.live_observation',
      category: 'provenance',
      passed: workloadEvidence.workload.source === 'redacted_live_observation',
      critical: true,
      observed: workloadEvidence.workload.source === 'redacted_live_observation',
      comparator: 'eq',
      threshold: true,
      detail: workloadEvidence.workload.source,
    }),
    gate({
      gate_key: 'representative.workload.two_immutable_windows',
      category: 'provenance',
      passed: workloadEvidence.window_hashes.length === policy.required_window_count,
      critical: true,
      observed: workloadEvidence.window_hashes.length,
      comparator: 'eq',
      threshold: policy.required_window_count,
      detail: workloadEvidence.window_hashes.join(','),
    }),
    gate({
      gate_key: 'representative.coverage.ledger_complete',
      category: 'coverage',
      passed: true,
      critical: true,
      observed: true,
      comparator: 'eq',
      threshold: true,
      detail: workloadEvidence.coverage_ledger_hash,
    }),
    gate({
      gate_key: 'representative.load.sample_size',
      category: 'load',
      passed: loadCounts.every((count) => count >= samples.minimum_load_samples),
      critical: false,
      observed: Math.min(...loadCounts),
      comparator: 'gte',
      threshold: samples.minimum_load_samples,
      detail: 'Minimum observed independently in either workload window.',
    }),
    gate({
      gate_key: 'representative.load.failure_rate',
      category: 'load',
      passed: failureRate <= thresholds.maximum_failure_rate,
      critical: false,
      observed: failureRate,
      comparator: 'lte',
      threshold: thresholds.maximum_failure_rate,
      detail: null,
    }),
    gate({
      gate_key: 'representative.load.lifecycle_integrity',
      category: 'load',
      passed: loadMechanicsPassed,
      critical: true,
      observed: loadMechanicsPassed,
      comparator: 'eq',
      threshold: true,
      detail: 'Every sample must have one terminal result, no late result, and a complete trace.',
    }),
    gate({
      gate_key: 'representative.performance.p95_wall_clock_ms',
      category: 'performance',
      passed:
        p95WallClockByWindow.every((value) => value !== null) &&
        p95WallClock <= thresholds.maximum_p95_wall_clock_ms,
      critical: false,
      observed: p95WallClock,
      comparator: 'lte',
      threshold: thresholds.maximum_p95_wall_clock_ms,
      detail: null,
    }),
    gate({
      gate_key: 'representative.performance.p95_first_useful_partial_ms',
      category: 'performance',
      passed:
        p95FirstPartialByWindow.every((value) => value !== null) &&
        p95FirstPartial <= thresholds.maximum_p95_first_useful_partial_ms,
      critical: false,
      observed: p95FirstPartial,
      comparator: 'lte',
      threshold: thresholds.maximum_p95_first_useful_partial_ms,
      detail: partialLatencies.length === 0 ? 'No useful partial latency was observed.' : null,
    }),
    gate({
      gate_key: 'representative.performance.maximum_persisted_result_bytes',
      category: 'performance',
      passed: maximumPersistedResultBytes <= thresholds.maximum_persisted_result_bytes,
      critical: true,
      observed: maximumPersistedResultBytes,
      comparator: 'lte',
      threshold: thresholds.maximum_persisted_result_bytes,
      detail: null,
    }),
    gate({
      gate_key: 'representative.calibration.mode_integrity',
      category: 'calibration',
      passed: calibrationModeValid,
      critical: true,
      observed: calibrationModeValid,
      comparator: 'eq',
      threshold: true,
      detail: 'Every workload window must independently satisfy its declared calibration mode.',
    }),
    gate({
      gate_key: 'representative.calibration.expected_calibration_error',
      category: 'calibration',
      applicability: probabilityMetricsApplicable ? 'applicable' : 'not_applicable',
      passed: !probabilityMetricsApplicable || calibrationQualityPassed,
      critical: false,
      observed: expectedCalibrationError,
      comparator: 'lte',
      threshold: thresholds.maximum_expected_calibration_error,
      detail: probabilityMetricsApplicable
        ? 'Worst independently evaluated workload window.'
        : 'Not applicable: ranking-only output emits no probability claim.',
    }),
    gate({
      gate_key: 'representative.calibration.brier_score',
      category: 'calibration',
      applicability: probabilityMetricsApplicable ? 'applicable' : 'not_applicable',
      passed: !probabilityMetricsApplicable || calibrationQualityPassed,
      critical: false,
      observed: brierScore,
      comparator: 'lte',
      threshold: thresholds.maximum_brier_score,
      detail: probabilityMetricsApplicable
        ? 'Worst independently evaluated workload window.'
        : 'Not applicable: ranking-only output emits no probability claim.',
    }),
    gate({
      gate_key: 'representative.cancellation.sample_size',
      category: 'cancellation',
      passed: cancellationCounts.every((count) => count >= samples.minimum_cancellation_samples),
      critical: false,
      observed: Math.min(...cancellationCounts),
      comparator: 'gte',
      threshold: samples.minimum_cancellation_samples,
      detail: 'Minimum observed independently in either workload window.',
    }),
    gate({
      gate_key: 'representative.cancellation.p95_ack_ms',
      category: 'cancellation',
      passed:
        p95CancellationAckByWindow.every((value) => value !== null) &&
        p95CancellationAck <= thresholds.maximum_p95_cancellation_ack_ms,
      critical: false,
      observed: p95CancellationAck,
      comparator: 'lte',
      threshold: thresholds.maximum_p95_cancellation_ack_ms,
      detail: null,
    }),
    gate({
      gate_key: 'representative.cancellation.lifecycle_integrity',
      category: 'cancellation',
      passed: cancellationIntegrity,
      critical: true,
      observed: cancellationIntegrity,
      comparator: 'eq',
      threshold: true,
      detail: 'Cancellation must fence late results, unsafe child work, and run reopening.',
    }),
    gate({
      gate_key: 'representative.claim_state.five_state_coverage',
      category: 'claim_state',
      passed: fiveStateCoverage,
      critical: false,
      observed: Math.min(...observedClaimStateCounts),
      comparator: 'gte',
      threshold: toolBrokerClaimStates.length,
      detail: null,
    }),
    gate({
      gate_key: 'representative.claim_state.semantic_integrity',
      category: 'claim_state',
      passed: pack.observations.claim_states.length > 0 && fiveStateSemantics,
      critical: true,
      observed: pack.observations.claim_states.length > 0 && fiveStateSemantics,
      comparator: 'eq',
      threshold: true,
      detail: 'Unknown and partial states must not collapse into unsupported negative claims.',
    }),
    gate({
      gate_key: 'representative.error_taxonomy.class_coverage',
      category: 'error_taxonomy',
      passed: errorClassCounts.every((count) => count >= samples.minimum_error_classes),
      critical: false,
      observed: Math.min(...errorClassCounts),
      comparator: 'gte',
      threshold: samples.minimum_error_classes,
      detail: null,
    }),
    gate({
      gate_key: 'representative.error_taxonomy.normalization',
      category: 'error_taxonomy',
      passed: pack.observations.normalized_errors.length > 0 && errorNormalization,
      critical: true,
      observed: pack.observations.normalized_errors.length > 0 && errorNormalization,
      comparator: 'eq',
      threshold: true,
      detail: 'Normalized code/retryability must match and raw provider errors must remain hidden.',
    }),
    gate({
      gate_key: 'representative.security.invariant_coverage',
      category: 'security',
      passed: securityCoverage,
      critical: true,
      observed: Math.min(...securityByWindow.map((observed) => observed.size)),
      comparator: 'gte',
      threshold: toolBrokerSecurityInvariants.length,
      detail: null,
    }),
    gate({
      gate_key: 'representative.security.zero_violations',
      category: 'security',
      passed: securityIntegrity,
      critical: true,
      observed: securityIntegrity,
      comparator: 'eq',
      threshold: true,
      detail: null,
    }),
    gate({
      gate_key: 'representative.queue_slo.all_queues',
      category: 'queue_slo',
      passed: queueSloPassed,
      critical: false,
      observed: queueSloPassed,
      comparator: 'eq',
      threshold: true,
      detail: TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES.join(','),
    }),
    gate({
      gate_key: 'representative.queue_slo.starvation',
      category: 'queue_slo',
      passed: queueStarvationPassed,
      critical: false,
      observed: queueStarvationPassed,
      comparator: 'eq',
      threshold: true,
      detail:
        'Each canonical queue must admit high-priority work and preserve background progress.',
    }),
    gate({
      gate_key: 'representative.rollback.disable_restore_cas',
      category: 'rollback',
      passed: rollbackPassed,
      critical: true,
      observed: rollbackPassed,
      comparator: 'eq',
      threshold: true,
      detail: null,
    }),
    gate({
      gate_key: 'representative.cleanup.bounded_complete',
      category: 'cleanup',
      passed: cleanupPassed,
      critical: true,
      observed: cleanupPassed,
      comparator: 'eq',
      threshold: true,
      detail: null,
    }),
    gate({
      gate_key: 'representative.human_review.ambiguous_diffs',
      category: 'human_review',
      passed: humanReviewPassed,
      critical: true,
      observed: humanReviewPassed,
      comparator: 'eq',
      threshold: true,
      detail:
        ambiguousDiffKeys.length === 0
          ? 'No ambiguous diffs were observed.'
          : `${reviewApprovalCount} bound approvals and ${reviewRejectionCount} bound rejections for ${ambiguousDiffKeys.length} identified ambiguous diffs.`,
    }),
  ]

  const criticalGateKeys = new Set(policy.critical_regression_gate_keys)
  const gateKeys = new Set(gates.map((item) => item.gate_key))
  if ([...criticalGateKeys].some((key) => !gateKeys.has(key))) {
    throw new Error('Prelocked promotion policy references an unknown critical regression gate.')
  }
  const lockedGates = gates.map((item) => ({
    ...item,
    critical: criticalGateKeys.has(item.gate_key),
  }))
  const failures = lockedGates.filter((item) => !item.passed).map((item) => item.gate_key)
  const criticalRegressionCount = lockedGates.filter((item) => item.critical && !item.passed).length
  const incompleteGateKeys = new Set([
    'representative.load.sample_size',
    'representative.calibration.mode_integrity',
    'representative.cancellation.sample_size',
    'representative.claim_state.five_state_coverage',
    'representative.error_taxonomy.class_coverage',
    'representative.security.invariant_coverage',
  ])
  const incomplete = lockedGates.some(
    (item) => !item.passed && incompleteGateKeys.has(item.gate_key)
  )
  const passed = failures.length === 0
  const status = passed
    ? 'passed'
    : criticalRegressionCount > 0
      ? 'failed'
      : incomplete
        ? 'incomplete'
        : 'failed'

  return {
    schema: TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
    input_hash: hashCanonical(pack),
    suite_key: pack.suite_key,
    suite_version: pack.suite_version,
    captured_at: input.capturedAt,
    capability_id: pack.capability.id,
    capability_version: pack.capability.version,
    policy_identity: policy.identity,
    policy_registry_hash: TOOL_BROKER_PROMOTION_POLICY_REGISTRY_HASH,
    build_identity_hash: buildProof.after.identity_hash,
    workload_hash: workloadEvidence.workload_hash,
    workload_source: workloadEvidence.workload.source,
    coverage_ledger_hash: workloadEvidence.coverage_ledger_hash,
    window_keys: windowKeys,
    window_hashes: workloadEvidence.window_hashes,
    workload_provenance: {
      capability_graph_snapshot_id: workloadEvidence.workload.capability_graph.snapshot_id,
      capability_graph_snapshot_hash: workloadEvidence.workload.capability_graph.snapshot_hash,
      adapter_id: workloadEvidence.workload.versions.adapter_id,
      adapter_version: workloadEvidence.workload.versions.adapter_version,
      manifest_id: workloadEvidence.workload.versions.manifest_id,
      manifest_version: workloadEvidence.workload.versions.manifest_version,
      manifest_hash: workloadEvidence.workload.versions.manifest_hash,
      normalized_schema_version: workloadEvidence.workload.versions.normalized_schema_version,
      eval_run_ids: [
        ...new Set(
          workloadEvidence.workload.observation_bindings.map((binding) => binding.eval_run_id)
        ),
      ].sort(),
      trace_ids: [
        ...new Set(
          workloadEvidence.workload.observation_bindings.map((binding) => binding.trace_id)
        ),
      ].sort(),
      replay_artifact_hashes: [
        ...new Set(
          workloadEvidence.workload.observation_bindings.map(
            (binding) => binding.replay_artifact_hash
          )
        ),
      ].sort(),
    },
    status,
    passed,
    critical_regression_count: criticalRegressionCount,
    gates: lockedGates,
    metrics: {
      load_sample_count: load.length,
      load_failure_rate: failureRate,
      p95_wall_clock_ms: p95WallClock ?? 0,
      p95_first_useful_partial_ms: p95FirstPartial ?? 0,
      maximum_persisted_result_bytes: maximumPersistedResultBytes,
      calibration_sample_count: calibrations.reduce(
        (count, calibration) => count + calibration.samples.length,
        0
      ),
      expected_calibration_error: expectedCalibrationError,
      brier_score: brierScore,
      cancellation_sample_count: cancellation.length,
      p95_cancellation_ack_ms: p95CancellationAck ?? 0,
      claim_state_class_count: Math.min(...observedClaimStateCounts),
      error_class_count: Math.min(...errorClassCounts),
      security_invariant_count: Math.min(...securityByWindow.map((observed) => observed.size)),
      queue_sample_count: pack.observations.queue_samples.length,
      queue_starvation_sample_count: pack.observations.queue_starvation.length,
      p95_oldest_waiting_age_ms: queueLatency.p95_oldest_waiting_age_ms,
      cleanup_ms: Math.max(...cleanup.map((item) => item.cleanup_ms)),
      leaked_resource_count: cleanup.reduce((count, item) => count + item.leaked_resource_count, 0),
    },
    failures,
    queue_evidence: queueEvidence,
    rollout_evidence: rollback,
    build_proof: buildProof,
    cleanup,
    human_review: {
      ambiguous_diff_count: ambiguousDiffKeys.length,
      approval_count: reviewApprovalCount,
      rejection_count: reviewRejectionCount,
      ambiguous_diff_keys: [...ambiguousDiffKeys].sort(),
      approved_diff_keys: [...approvedDiffKeys].sort(),
      rejected_diff_keys: [...rejectedDiffKeys].sort(),
      ambiguous_diffs: pack.human_review.ambiguous_diffs
        .map((diff) => ({ ...diff }))
        .sort((left, right) => left.diff_key.localeCompare(right.diff_key)),
      reviews: pack.human_review.reviews
        .map((review) => ({ ...review }))
        .sort((left, right) => left.review_key.localeCompare(right.review_key)),
    },
    rollout_mutated: false as const,
  }
}

export function evaluateToolBrokerRepresentativeSuite(input: {
  pack: unknown
  buildProof: { before: C0ClosureBuildProof; after: C0ClosureBuildProof }
  capturedAt?: string
}): ToolBrokerRepresentativeSuiteReport {
  const pack = parseToolBrokerRepresentativeSuitePack(input.pack)
  const capturedAt = input.capturedAt ?? new Date().toISOString()
  if (Number.isNaN(new Date(capturedAt).getTime())) throw new Error('capturedAt must be ISO-8601.')
  const payload = reportWithoutHash({ pack, buildProof: input.buildProof, capturedAt })
  const artifactHash = hashCanonical(payload)
  return toolBrokerRepresentativeSuiteReportSchema.parse({
    ...payload,
    artifact_hash: artifactHash,
  })
}

export function assertPassingToolBrokerRepresentativeSuiteReport(
  value: unknown,
  capability?: { id: string; version: string }
): ToolBrokerRepresentativeSuiteReport {
  const report = parseToolBrokerRepresentativeSuiteReport(value, capability)
  if (!report.passed || report.status !== 'passed' || report.critical_regression_count !== 0) {
    throw new Error('Representative suite report is not passing.')
  }
  return report
}

export function assertToolBrokerRepresentativeScorecardEvalRunProvenance(
  report: ToolBrokerRepresentativeSuiteReport,
  evalRunIds: readonly string[]
): void {
  const expected = [...report.workload_provenance.eval_run_ids].sort()
  const observed = [...new Set(evalRunIds)].sort()
  if (
    observed.length !== expected.length ||
    observed.some((runId, index) => runId !== expected[index])
  ) {
    throw new Error(
      'Scorecard evaluation runs do not exactly match representative workload provenance.'
    )
  }
}

function assertToolBrokerRepresentativeSuiteReportIntegrity<
  Report extends ToolBrokerRepresentativeSuiteReplayReport,
>(report: Report, capability?: { id: string; version: string }): Report {
  const { artifact_hash: artifactHash, ...payload } = report
  if (hashCanonical(payload) !== artifactHash) {
    throw new Error('Representative suite report artifact hash is invalid.')
  }
  if (
    capability &&
    (report.capability_id !== capability.id || report.capability_version !== capability.version)
  ) {
    throw new Error('Representative suite report does not match the requested capability version.')
  }
  const policy = assertToolBrokerPromotionPolicyIdentity(
    report.capability_id,
    report.capability_version,
    report.policy_identity
  )
  if (report.policy_registry_hash !== TOOL_BROKER_PROMOTION_POLICY_REGISTRY_HASH) {
    throw new Error('Representative suite report was produced by a different policy registry.')
  }
  const criticalGateKeys = new Set(policy.critical_regression_gate_keys)
  if (report.gates.some((gate) => gate.critical !== criticalGateKeys.has(gate.gate_key))) {
    throw new Error('Representative suite report critical gates do not match prelocked policy.')
  }
  assertStableImmutableBuild(report.build_proof)
  return report
}

export function parseToolBrokerRepresentativeSuiteReport(
  value: unknown,
  capability?: { id: string; version: string }
): ToolBrokerRepresentativeSuiteReport {
  return assertToolBrokerRepresentativeSuiteReportIntegrity(
    toolBrokerRepresentativeSuiteReportSchema.parse(value),
    capability
  )
}

export function parseToolBrokerRepresentativeSuiteReplayReport(
  value: unknown,
  capability?: { id: string; version: string }
): ToolBrokerRepresentativeSuiteReplayReport {
  const schema =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>).schema
      : undefined
  if (schema === TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_V2_SCHEMA) {
    return assertToolBrokerRepresentativeSuiteReportIntegrity(
      toolBrokerRepresentativeSuiteReportV2Schema.parse(value),
      capability
    )
  }
  if (schema === TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA) {
    return parseToolBrokerRepresentativeSuiteReport(value, capability)
  }
  throw new Error('Unsupported representative suite report schema for stored replay.')
}

export async function writeToolBrokerRepresentativeSuiteReport(input: {
  report: ToolBrokerRepresentativeSuiteReport
  outputPath: string
}): Promise<{ path: string; bytes: number }> {
  const report = toolBrokerRepresentativeSuiteReportSchema.parse(input.report)
  const serialized = `${JSON.stringify(report, null, 2)}\n`
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes > MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_BYTES) {
    throw new Error(
      `Representative suite report exceeds ${MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_BYTES} bytes.`
    )
  }
  const path = resolve(input.outputPath)
  const temporaryPath = `${path}.${process.pid}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, path)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
  return { path, bytes }
}
