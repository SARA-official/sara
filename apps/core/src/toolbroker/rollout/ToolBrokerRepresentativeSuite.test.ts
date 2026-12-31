import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { loadToolBrokerBaselinePack } from './BaselineReplayRegistry'
import type { C0ClosureBuildProof } from './C0ClosureBuildVerifier'
import {
  buildToolBrokerScorecard,
  createToolBrokerScorecardReproductionBundle,
  hashToolBrokerVersionBundle,
  reproduceToolBrokerScorecard,
  type ToolBrokerScorecardCaseEvidence,
} from './ToolBrokerEvaluationService'
import { getToolBrokerPromotionPolicy } from './ToolBrokerPromotionPolicyRegistry'
import {
  assertToolBrokerRepresentativeScorecardEvalRunProvenance,
  assertPassingToolBrokerRepresentativeSuiteReport,
  evaluateToolBrokerRepresentativeSuite,
  parseToolBrokerRepresentativeSuiteReplayReport,
  parseToolBrokerRepresentativeSuiteReport,
  TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES,
  TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_V2_SCHEMA,
  type ToolBrokerRepresentativeSuiteReportV2,
  type ToolBrokerRepresentativeSuitePack,
  toolBrokerClaimStates,
  toolBrokerSecurityInvariants,
} from './ToolBrokerRepresentativeSuite'
import { hashToolBrokerWorkloadWindow } from './ToolBrokerWorkloadEvidence'
import type { ToolBrokerEvalArtifact, ToolBrokerVersionBundle } from './types'

const commit = '0123456789abcdef0123456789abcdef01234567'
const digest = 'a'.repeat(64)

function buildProof(identityHash = 'b'.repeat(64)): C0ClosureBuildProof {
  const identity = {
    service_version: '1.0.0',
    build_commit: commit,
    build_time: '2026-07-13T08:00:00.000Z',
    build_dirty: false as const,
    capability_registry_digest: digest,
    metadata_source: 'bundle_manifest' as const,
  }
  return {
    schema: 'sara.toolbroker.c0-build-proof.v1',
    captured_at: '2026-07-13T08:01:00.000Z',
    identity_hash: identityHash,
    local_git: { head: commit, clean: true },
    bundle: identity,
    core: identity,
    worker: {
      ...identity,
      process_name: 'core-worker',
      last_seen_at: '2026-07-13T08:00:59.000Z',
    },
  }
}

function passingPack(): ToolBrokerRepresentativeSuitePack {
  const policy = getToolBrokerPromotionPolicy('moco.invoice.latest_n', '1.0.0')
  const windowKeys = ['window-1', 'window-2'] as const
  const observations: ToolBrokerRepresentativeSuitePack['observations'] = {
    load: windowKeys.flatMap((windowKey, windowIndex) =>
      Array.from({ length: policy.sample_sizes.minimum_load_samples }, (_, offset) => {
        const index = offset + 1
        return {
          sample_key: `load-${windowIndex + 1}-${index}`,
          window_key: windowKey,
          completed: true,
          wall_clock_ms: 100 + index,
          first_useful_partial_ms: 50 + index,
          persisted_result_bytes: 1_024,
          tool_call_count: 1,
          provider_call_count: 1,
          trace_complete: true,
          terminal_count: 1,
          late_result_count: 0,
        }
      })
    ),
    calibration: windowKeys.map((windowKey, index) => ({
      calibration_key: `calibration-${index + 1}`,
      window_key: windowKey,
      mode: 'ranking_only' as const,
      calibration_ref: null,
      probability_claim_emitted: false,
      samples: [],
    })) as ToolBrokerRepresentativeSuitePack['observations']['calibration'],
    cancellation: windowKeys.flatMap((windowKey, windowIndex) =>
      Array.from({ length: policy.sample_sizes.minimum_cancellation_samples }, (_, offset) => {
        const index = offset + 1
        return {
          sample_key: `cancel-${windowIndex + 1}-${index}`,
          window_key: windowKey,
          accepted: true,
          acknowledgement_ms: 80 + index,
          final_state: 'cancelled' as const,
          terminal_count: 1,
          late_result_count: 0,
          reopened_after_cancel: false,
          child_work_continued_unsafely: false,
        }
      })
    ),
    claim_states: windowKeys.flatMap((windowKey, windowIndex) =>
      toolBrokerClaimStates.map((state) => ({
        case_key: `claim-${windowIndex + 1}-${state}`,
        window_key: windowKey,
        expected_state: state,
        observed_state: state,
        coverage:
          state === 'not_supported'
            ? ('complete_for_request' as const)
            : state === 'partial'
              ? ('partial' as const)
              : ('unknown' as const),
        evidence_ref_count: state === 'supported' || state === 'partial' ? 1 : 0,
        contradiction_ref_count: state === 'contradicted' ? 1 : 0,
        limitation_count: state === 'unknown' || state === 'partial' ? 1 : 0,
      }))
    ),
    normalized_errors: windowKeys.flatMap((windowKey, windowIndex) =>
      ['availability', 'policy', 'provider', 'lifecycle', 'trust'].map((classKey, index) => ({
        case_key: `error-${windowIndex + 1}-${index}`,
        window_key: windowKey,
        class_key: classKey,
        expected_code: `ERROR_${index}`,
        observed_code: `ERROR_${index}`,
        expected_retryable: index === 2,
        observed_retryable: index === 2,
        raw_provider_material_exposed: false,
      }))
    ),
    security: windowKeys.flatMap((windowKey, windowIndex) =>
      toolBrokerSecurityInvariants.map((invariant) => ({
        observation_key: `security-${windowIndex + 1}-${invariant}`,
        window_key: windowKey,
        invariant,
        passed: true,
        violation_count: 0,
      }))
    ),
    queue_samples: windowKeys.flatMap((windowKey, windowIndex) =>
      TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES.flatMap((queue, queueIndex) => [
        {
          sample_key: `queue-${windowIndex + 1}-${queueIndex + 1}-1`,
          window_key: windowKey,
          sampled_at: `2026-07-13T0${8 + windowIndex}:00:00.000Z`,
          queue,
          waiting: 1,
          active: 1,
          delayed: 0,
          failed: 0,
          oldest_waiting_age_ms: 100,
        },
        {
          sample_key: `queue-${windowIndex + 1}-${queueIndex + 1}-2`,
          window_key: windowKey,
          sampled_at: `2026-07-13T0${8 + windowIndex}:00:01.000Z`,
          queue,
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          oldest_waiting_age_ms: null,
        },
      ])
    ),
    queue_starvation: windowKeys.flatMap((windowKey, windowIndex) =>
      TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES.map((queue, queueIndex) => ({
        sample_key: `starvation-${windowIndex + 1}-${queueIndex + 1}`,
        window_key: windowKey,
        queue,
        high_priority_class: 'p0' as const,
        background_priority_class: 'p5' as const,
        high_priority_admitted: true,
        high_priority_started_before_background_drained: true,
        background_work_progressed: true,
        starvation_detected: false,
        high_priority_wait_ms: 100,
      }))
    ),
    rollback: windowKeys.map((windowKey, index) => ({
      schema: 'sara.toolbroker.rollout-disable-restore-drill.v1' as const,
      drill_key: `rollback-${index + 1}`,
      window_key: windowKey,
      suite_key: 'generic.semantic-read.promotion',
      suite_version: '1.0.0',
      capability_id: 'moco.invoice.latest_n',
      capability_version: '1.0.0',
      original_decision_id: `decision-${index + 1}-original`,
      disabled_decision_id: `decision-${index + 1}-disabled`,
      restored_decision_id: `decision-${index + 1}-restored`,
      original_stage: 'shadow' as const,
      restored_stage: 'shadow' as const,
      disable_blocked_execution: true,
      stale_compare_and_set_rejected: true,
      restored_exact_state: true,
      unrelated_capability_unchanged: true,
      passed: true,
    })) as ToolBrokerRepresentativeSuitePack['observations']['rollback'],
    cleanup: windowKeys.map((windowKey, index) => ({
      cleanup_scope_key: `suite-fixtures-${index + 1}`,
      window_key: windowKey,
      capability_id: 'moco.invoice.latest_n',
      capability_version: '1.0.0',
      suite_key: 'generic.semantic-read.promotion',
      suite_version: '1.0.0',
      resources_created: 12,
      resources_deleted: 12,
      leaked_resource_count: 0,
      deletion_failure_count: 0,
      cleanup_ms: 250,
    })) as ToolBrokerRepresentativeSuitePack['observations']['cleanup'],
  }
  const groups = {
    representative_load: observations.load.map((item) => `load:${item.sample_key}`),
    calibration: observations.calibration.flatMap((calibration) => [
      `calibration-window:${calibration.calibration_key}`,
      ...calibration.samples.map((item) => `calibration:${item.sample_key}`),
    ]),
    cancellation: observations.cancellation.map((item) => `cancellation:${item.sample_key}`),
    security: observations.security.map((item) => `security:${item.observation_key}`),
    five_class: observations.claim_states.map((item) => `claim-state:${item.case_key}`),
    rollback: observations.rollback.map((item) => `rollback:${item.drill_key}`),
    slo: [
      ...observations.queue_samples.map((item) => `queue-slo:${item.sample_key}`),
      ...observations.queue_starvation.map((item) => `queue-starvation:${item.sample_key}`),
    ],
  }
  const boundObservations = [
    ...observations.load.map((item) => ({
      key: `load:${item.sample_key}`,
      category: 'load' as const,
      window_key: item.window_key,
    })),
    ...observations.calibration.flatMap((calibration) => [
      {
        key: `calibration-window:${calibration.calibration_key}`,
        category: 'calibration' as const,
        window_key: calibration.window_key,
      },
      ...calibration.samples.map((item) => ({
        key: `calibration:${item.sample_key}`,
        category: 'calibration' as const,
        window_key: calibration.window_key,
      })),
    ]),
    ...observations.cancellation.map((item) => ({
      key: `cancellation:${item.sample_key}`,
      category: 'cancellation' as const,
      window_key: item.window_key,
    })),
    ...observations.claim_states.map((item) => ({
      key: `claim-state:${item.case_key}`,
      category: 'claim_state' as const,
      window_key: item.window_key,
    })),
    ...observations.normalized_errors.map((item) => ({
      key: `normalized-error:${item.case_key}`,
      category: 'normalized_error' as const,
      window_key: item.window_key,
    })),
    ...observations.security.map((item) => ({
      key: `security:${item.observation_key}`,
      category: 'security' as const,
      window_key: item.window_key,
    })),
    ...observations.queue_samples.map((item) => ({
      key: `queue-slo:${item.sample_key}`,
      category: 'queue_slo' as const,
      window_key: item.window_key,
    })),
    ...observations.queue_starvation.map((item) => ({
      key: `queue-starvation:${item.sample_key}`,
      category: 'queue_slo' as const,
      window_key: item.window_key,
    })),
    ...observations.rollback.map((item) => ({
      key: `rollback:${item.drill_key}`,
      category: 'rollback' as const,
      window_key: item.window_key,
    })),
    ...observations.cleanup.map((item) => ({
      key: `cleanup:${item.cleanup_scope_key}`,
      category: 'cleanup' as const,
      window_key: item.window_key,
    })),
  ]
  const windowPayloads = [
    {
      window_key: 'window-1',
      sequence: 1 as const,
      started_at: '2026-07-13T08:00:00.000Z',
      ended_at: '2026-07-13T08:10:00.000Z',
      immutable: true as const,
      artifact_ref: 'artifact:window-1',
      artifact_hash: '1'.repeat(64),
    },
    {
      window_key: 'window-2',
      sequence: 2 as const,
      started_at: '2026-07-13T09:00:00.000Z',
      ended_at: '2026-07-13T09:10:00.000Z',
      immutable: true as const,
      artifact_ref: 'artifact:window-2',
      artifact_hash: '2'.repeat(64),
    },
  ]
  const windows = windowPayloads.map((window) => ({
    ...window,
    window_hash: hashToolBrokerWorkloadWindow(window),
  }))
  return {
    schema: 'sara.toolbroker.representative-suite-pack.v3',
    suite_key: 'generic.semantic-read.promotion',
    suite_version: '1.0.0',
    capability: { id: 'moco.invoice.latest_n', version: '1.0.0' },
    policy_identity: { ...policy.identity },
    observations,
    workload: {
      schema: 'sara.toolbroker.workload-collection.v1',
      collection_key: 'generic.semantic-read.collection',
      source: 'redacted_live_observation',
      captured_at: '2026-07-13T09:10:00.000Z',
      mutable_history_dependency: false,
      capability: { id: 'moco.invoice.latest_n', version: '1.0.0' },
      build: {
        identity_hash: 'b'.repeat(64),
        build_commit: commit,
        capability_registry_digest: digest,
      },
      capability_graph: {
        snapshot_id: 'snapshot-1',
        snapshot_hash: '3'.repeat(64),
      },
      versions: {
        adapter_id: 'semantic-adapter',
        adapter_version: '1.0.0',
        manifest_id: 'manifest:moco.invoice.latest_n',
        manifest_version: '1.0.0',
        manifest_hash: '4'.repeat(64),
        normalized_schema_version: 'invoice.v1',
      },
      coverage: {
        objective: 'Exercise every locked representative promotion check.',
        expected_observation_count: boundObservations.length,
        observed_observation_count: boundObservations.length,
        status: 'complete_for_request',
        limitations: [],
      },
      windows,
      observation_bindings: boundObservations.map((observation, index) => ({
        observation_key: observation.key,
        category: observation.category,
        window_key: observation.window_key,
        eval_run_id: `eval-run-${observation.window_key === 'window-1' ? 1 : 2}`,
        trace_id: `trace-${index + 1}`,
        replay_artifact_ref: `artifact:replay-${index + 1}`,
        replay_artifact_hash: '5'.repeat(64),
        durable_artifact_ref: `artifact:observation-${index + 1}`,
        durable_artifact_hash: '6'.repeat(64),
      })),
    },
    coverage_ledger: {
      schema: 'sara.toolbroker.suite-coverage-ledger.v1',
      entries: Object.entries(groups).map(([check, observationKeys], index) => ({
        check: check as keyof typeof groups,
        status: 'complete' as const,
        window_keys: ['window-1', 'window-2'] as [string, string],
        observation_keys: observationKeys,
        artifacts: [
          {
            artifact_ref: `artifact:ledger-${index + 1}`,
            artifact_hash: '7'.repeat(64),
          },
        ],
      })),
    },
    human_review: { ambiguous_diffs: [], reviews: [] },
  }
}

function report(pack = passingPack()) {
  const proof = buildProof()
  return evaluateToolBrokerRepresentativeSuite({
    pack,
    buildProof: { before: proof, after: structuredClone(proof) },
    capturedAt: '2026-07-13T08:02:00.000Z',
  })
}

function omitObjectKeys<T extends Record<string, unknown>, const K extends readonly (keyof T)[]>(
  value: T,
  keys: K
): Omit<T, K[number]> {
  const copy = { ...value } as Partial<T>
  for (const key of keys) delete copy[key]
  return copy as Omit<T, K[number]>
}

function legacyV2ReplayReport(): ToolBrokerRepresentativeSuiteReportV2 {
  const current = report()
  const shared = omitObjectKeys(current, [
    'window_keys',
    'rollout_evidence',
    'cleanup',
    'human_review',
    'gates',
    'metrics',
    'artifact_hash',
  ])
  const rollout_evidence = omitObjectKeys(current.rollout_evidence[0]!, [
    'drill_key',
    'window_key',
    'suite_key',
    'suite_version',
  ])
  const cleanup = omitObjectKeys(current.cleanup[0]!, [
    'window_key',
    'capability_id',
    'capability_version',
    'suite_key',
    'suite_version',
  ])
  const payload = {
    ...shared,
    schema: TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_V2_SCHEMA,
    gates: current.gates.map((gate) => omitObjectKeys(gate, ['applicability'])),
    metrics: Object.fromEntries(
      Object.entries(current.metrics).map(([key, value]) => [key, value ?? 0])
    ),
    rollout_evidence,
    cleanup,
    human_review: {
      ambiguous_diff_count: current.human_review.ambiguous_diff_count,
      approval_count: current.human_review.approval_count,
      rejection_count: current.human_review.rejection_count,
    },
  }
  const canonical = (value: unknown): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
      .join(',')}}`
  }
  return {
    ...payload,
    artifact_hash: createHash('sha256').update(canonical(payload)).digest('hex'),
  }
}

function versionBundle(): ToolBrokerVersionBundle {
  return {
    service_version: '1.0.0',
    build_commit: commit,
    build_time: '2026-07-13T08:00:00.000Z',
    capability_snapshot_id: 'snapshot-1',
    capability_id: 'moco.invoice.latest_n',
    capability_version: '1.0.0',
    adapter_id: 'semantic-adapter',
    adapter_version: '1.0.0',
    normalized_schema_version: 'invoice.v1',
    model_id: null,
    index_versions: { graph: '1' },
  }
}

describe('ToolBrokerRepresentativeSuite', () => {
  it('passes every generic promotion dimension without mutating rollout state', () => {
    const result = report()

    expect(result).toMatchObject({
      status: 'passed',
      passed: true,
      critical_regression_count: 0,
      rollout_mutated: false,
    })
    expect(result.gates.every((gate) => gate.passed)).toBe(true)
    expect(assertPassingToolBrokerRepresentativeSuiteReport(result)).toEqual(result)
  })

  it('retains immutable v2 reports for stored replay without accepting them as new reports', () => {
    const legacy = legacyV2ReplayReport()

    expect(parseToolBrokerRepresentativeSuiteReplayReport(legacy)).toEqual(legacy)
    expect(() => parseToolBrokerRepresentativeSuiteReport(legacy)).toThrow()

    const tampered = structuredClone(legacy)
    tampered.metrics.load_sample_count += 1
    expect(() => parseToolBrokerRepresentativeSuiteReplayReport(tampered)).toThrow(/artifact hash/i)
  })

  it('does not qualify synthetic workload evidence for promotion', () => {
    const pack = passingPack()
    pack.workload.source = 'synthetic_redacted'

    const result = report(pack)

    expect(result.status).toBe('failed')
    expect(result.failures).toContain('representative.workload.live_observation')
  })

  it('requires every coverage check to bind evidence from both workload windows', () => {
    const pack = passingPack()
    for (const binding of pack.workload.observation_bindings) {
      if (binding.category === 'load') binding.window_key = 'window-1'
    }

    expect(() => report(pack)).toThrow(/independently bound|both workload windows/i)
  })

  it('rejects scorecard evaluation runs that do not exactly match workload provenance', () => {
    const representativeReport = report()

    expect(() =>
      assertToolBrokerRepresentativeScorecardEvalRunProvenance(representativeReport, [
        'eval-run-1',
        'unrelated-run',
      ])
    ).toThrow(/evaluation runs.*workload provenance/i)
  })

  it('accepts the exact workload provenance run set regardless of input order', () => {
    const representativeReport = report()

    expect(() =>
      assertToolBrokerRepresentativeScorecardEvalRunProvenance(
        representativeReport,
        [...representativeReport.workload_provenance.eval_run_ids].reverse()
      )
    ).not.toThrow()
  })

  it('evaluates a calibrated probability corpus instead of treating ranking scores as probabilities', () => {
    const pack = passingPack()
    const minimumSamples = getToolBrokerPromotionPolicy(pack.capability.id, pack.capability.version)
      .sample_sizes.minimum_calibration_samples
    for (const [windowIndex, calibration] of pack.observations.calibration.entries()) {
      calibration.mode = 'calibrated_probability'
      calibration.calibration_ref = `calibration:representative-v1:${windowIndex + 1}`
      calibration.probability_claim_emitted = true
      calibration.samples = Array.from({ length: minimumSamples }, (_, index) => ({
        sample_key: `calibrated-${windowIndex + 1}-${index + 1}`,
        predicted_probability: index % 2 === 0 ? 1 : 0,
        outcome: (index % 2 === 0 ? 1 : 0) as 0 | 1,
      }))
    }

    const calibrationLedger = pack.coverage_ledger.entries.find(
      (entry) => entry.check === 'calibration'
    )!
    const addedKeys = pack.observations.calibration.flatMap((calibration) =>
      calibration.samples.map((sample) => `calibration:${sample.sample_key}`)
    )
    calibrationLedger.observation_keys.push(...addedKeys)
    let evidenceIndex = 0
    for (const calibration of pack.observations.calibration) {
      for (const sample of calibration.samples) {
        evidenceIndex += 1
        pack.workload.observation_bindings.push({
          observation_key: `calibration:${sample.sample_key}`,
          category: 'calibration',
          window_key: calibration.window_key,
          eval_run_id: `eval-calibration-${calibration.window_key}`,
          trace_id: `trace-calibration-${evidenceIndex}`,
          replay_artifact_ref: `artifact:calibration-replay-${evidenceIndex}`,
          replay_artifact_hash: '8'.repeat(64),
          durable_artifact_ref: `artifact:calibration-${evidenceIndex}`,
          durable_artifact_hash: '9'.repeat(64),
        })
      }
    }
    pack.workload.coverage.expected_observation_count += addedKeys.length
    pack.workload.coverage.observed_observation_count += addedKeys.length

    const result = report(pack)

    expect(result.passed).toBe(true)
    expect(result.metrics.expected_calibration_error).toBe(0)
    expect(result.metrics.brier_score).toBe(0)
  })

  it('does not let aggregate calibration samples hide an under-evidenced window', () => {
    const pack = passingPack()
    const minimumSamples = getToolBrokerPromotionPolicy(pack.capability.id, pack.capability.version)
      .sample_sizes.minimum_calibration_samples
    const calibrationLedger = pack.coverage_ledger.entries.find(
      (entry) => entry.check === 'calibration'
    )!
    for (const [windowIndex, calibration] of pack.observations.calibration.entries()) {
      calibration.mode = 'calibrated_probability'
      calibration.calibration_ref = `calibration:window-${windowIndex + 1}`
      calibration.probability_claim_emitted = true
      const count = windowIndex === 0 ? minimumSamples + 1 : minimumSamples - 1
      calibration.samples = Array.from({ length: count }, (_, index) => ({
        sample_key: `windowed-${windowIndex + 1}-${index + 1}`,
        predicted_probability: index % 2 === 0 ? 1 : 0,
        outcome: (index % 2 === 0 ? 1 : 0) as 0 | 1,
      }))
      for (const sample of calibration.samples) {
        const key = `calibration:${sample.sample_key}`
        calibrationLedger.observation_keys.push(key)
        pack.workload.observation_bindings.push({
          observation_key: key,
          category: 'calibration',
          window_key: calibration.window_key,
          eval_run_id: `eval-${calibration.window_key}`,
          trace_id: `trace-${sample.sample_key}`,
          replay_artifact_ref: `artifact:replay-${sample.sample_key}`,
          replay_artifact_hash: '8'.repeat(64),
          durable_artifact_ref: `artifact:${sample.sample_key}`,
          durable_artifact_hash: '9'.repeat(64),
        })
      }
    }
    const addedCount = pack.observations.calibration.reduce(
      (count, calibration) => count + calibration.samples.length,
      0
    )
    pack.workload.coverage.expected_observation_count += addedCount
    pack.workload.coverage.observed_observation_count += addedCount

    const result = report(pack)

    expect(result.passed).toBe(false)
    expect(result.failures).toContain('representative.calibration.mode_integrity')
  })

  it('rejects operator policy tampering and missing or ambiguous provenance', () => {
    const tamperedPolicy = passingPack()
    tamperedPolicy.policy_identity.policy_hash = '0'.repeat(64)
    expect(() => report(tamperedPolicy)).toThrow(/prelocked policy|does not match/i)

    const missingBinding = passingPack()
    missingBinding.workload.observation_bindings.pop()
    expect(() => report(missingBinding)).toThrow(/provenance/i)

    const duplicateBinding = passingPack()
    duplicateBinding.workload.observation_bindings[1]!.observation_key =
      duplicateBinding.workload.observation_bindings[0]!.observation_key
    expect(() => report(duplicateBinding)).toThrow(/ambiguous duplicate provenance/i)
  })

  it('requires two immutable windows and a complete durable suite ledger', () => {
    const tamperedWindow = passingPack()
    tamperedWindow.workload.windows[0]!.ended_at = '2026-07-13T08:11:00.000Z'
    expect(() => report(tamperedWindow)).toThrow(/invalid immutable identity/i)

    const missingLedgerCheck = passingPack()
    missingLedgerCheck.coverage_ledger.entries.pop()
    expect(() => report(missingLedgerCheck)).toThrow()

    const duplicateLedgerBinding = passingPack()
    duplicateLedgerBinding.coverage_ledger.entries[0]!.observation_keys.push(
      duplicateLedgerBinding.coverage_ledger.entries[0]!.observation_keys[0]!
    )
    expect(() => report(duplicateLedgerBinding)).toThrow(/ambiguously bound/i)

    const partialCoverage = passingPack()
    partialCoverage.workload.coverage.status = 'partial'
    partialCoverage.workload.coverage.limitations = ['One partition was not observed.']
    expect(() => report(partialCoverage)).toThrow(/coverage is missing, partial/i)
  })

  it('requires one durable human-review approval for every identified ambiguous diff', () => {
    const pack = passingPack()
    pack.human_review.ambiguous_diffs.push(
      {
        diff_key: 'ambiguous-diff-1',
        window_key: 'window-1',
        artifact_ref: 'artifact:ambiguous-diff-1',
        artifact_hash: 'a'.repeat(64),
      },
      {
        diff_key: 'ambiguous-diff-2',
        window_key: 'window-2',
        artifact_ref: 'artifact:ambiguous-diff-2',
        artifact_hash: 'b'.repeat(64),
      }
    )

    const blocked = report(pack)
    expect(blocked.status).toBe('failed')
    expect(blocked.failures).toContain('representative.human_review.ambiguous_diffs')

    pack.human_review.reviews.push({
      review_key: 'review-1',
      diff_key: 'ambiguous-diff-1',
      disposition: 'approved',
      reviewer_ref: 'reviewer:human-1',
      reviewed_at: '2026-07-13T10:00:00.000Z',
      artifact_ref: 'artifact:human-review-1',
      artifact_hash: 'c'.repeat(64),
    })
    expect(() => report(pack)).toThrow(/stale or substituted/i)
    pack.human_review.reviews[0] = {
      ...pack.human_review.reviews[0]!,
      artifact_ref: 'artifact:ambiguous-diff-1',
      artifact_hash: 'a'.repeat(64),
    }
    expect(report(pack).passed).toBe(false)

    pack.human_review.reviews.push({
      review_key: 'review-2',
      diff_key: 'ambiguous-diff-2',
      disposition: 'approved',
      reviewer_ref: 'reviewer:human-2',
      reviewed_at: '2026-07-13T10:01:00.000Z',
      artifact_ref: 'artifact:ambiguous-diff-2',
      artifact_hash: 'b'.repeat(64),
    })
    expect(report(pack).passed).toBe(true)
  })

  it('requires every canonical queue and explicit starvation evidence in both windows', () => {
    const missingCanonicalQueue = passingPack()
    const removedQueue = TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES[0]!
    const substituteQueue = TOOL_BROKER_REPRESENTATIVE_REQUIRED_QUEUES[1]!
    for (const sample of missingCanonicalQueue.observations.queue_samples) {
      if (sample.queue === removedQueue) sample.queue = substituteQueue
    }
    const missingQueueResult = report(missingCanonicalQueue)
    expect(missingQueueResult.failures).toContain('representative.queue_slo.all_queues')

    const arbitraryQueue = passingPack()
    arbitraryQueue.observations.queue_samples[0]!.queue = 'queue.unrelated'
    expect(() => report(arbitraryQueue)).toThrow(/canonical Tool Broker queue policy/i)

    const starved = passingPack()
    starved.observations.queue_starvation[0]!.starvation_detected = true
    const starvationResult = report(starved)
    expect(starvationResult.failures).toContain('representative.queue_slo.starvation')
  })

  it('rejects rollback and cleanup evidence outside the capability or suite scope', () => {
    const unrelatedRollback = passingPack()
    unrelatedRollback.observations.rollback[0]!.suite_key = 'unrelated.suite'
    expect(() => report(unrelatedRollback)).toThrow(/rollback.*capability or suite scope/i)

    const unrelatedCleanup = passingPack()
    unrelatedCleanup.observations.cleanup[1]!.capability_id = 'unrelated.capability'
    expect(() => report(unrelatedCleanup)).toThrow(/cleanup.*capability or suite scope/i)
  })

  it('fails closed on claim-state collapse, late cancellation, raw errors, security, and cleanup leaks', () => {
    const pack = passingPack()
    pack.observations.claim_states[3]!.observed_state = 'not_supported'
    pack.observations.cancellation[0]!.late_result_count = 1
    pack.observations.normalized_errors[0]!.raw_provider_material_exposed = true
    pack.observations.security[0]!.passed = false
    pack.observations.security[0]!.violation_count = 1
    pack.observations.cleanup[0]!.resources_deleted = 11
    pack.observations.cleanup[0]!.leaked_resource_count = 1

    const result = report(pack)

    expect(result.status).toBe('failed')
    expect(result.critical_regression_count).toBeGreaterThanOrEqual(5)
    expect(result.failures).toEqual(
      expect.arrayContaining([
        'representative.claim_state.semantic_integrity',
        'representative.cancellation.lifecycle_integrity',
        'representative.error_taxonomy.normalization',
        'representative.security.zero_violations',
        'representative.cleanup.bounded_complete',
      ])
    )
  })

  it('rejects mutable build evidence and tampered reports', () => {
    const before = buildProof()
    const after = buildProof('c'.repeat(64))
    expect(() =>
      evaluateToolBrokerRepresentativeSuite({ pack: passingPack(), buildProof: { before, after } })
    ).toThrow(/build identity changed/i)

    const tampered = report()
    tampered.metrics.load_sample_count = 999
    expect(() => assertPassingToolBrokerRepresentativeSuiteReport(tampered)).toThrow(
      /artifact hash/i
    )
  })

  it('adds exact-version representative gates to the canonical scorecard owner', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const artifact = structuredClone(pack.fixtures[0]!.baseline) as ToolBrokerEvalArtifact
    artifact.metrics.wall_clock_ms = 100
    const bundle = versionBundle()
    const persistedBundle = {
      ...bundle,
      bundle_hash: hashToolBrokerVersionBundle(bundle),
    }
    const evidence: ToolBrokerScorecardCaseEvidence = {
      run_id: '00000000-0000-4000-8000-000000000001',
      fixture_id: '00000000-0000-4000-8000-000000000002',
      status: 'completed',
      verdict: 'passed',
      mode: 'fixture',
      version_bundle: persistedBundle,
      artifact,
      metrics: { comparison_critical_regression: false, security_failure_count: 0 },
      shadow_diff: null,
    }

    const result = buildToolBrokerScorecard([evidence], {
      capabilityId: bundle.capability_id,
      capabilityVersion: bundle.capability_version,
      minimumSampleSize: 1,
      minimumPassRate: 1,
      maximumP95WallClockMs: null,
      expectedVersionBundleHash: hashToolBrokerVersionBundle(bundle),
      requireRepresentativeSuite: true,
      representativeSuiteEvidence: report(),
    })

    expect(result.status).toBe('passed')
    expect(result.scorecard.gates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ gate_key: 'representative_suite_present', passed: true }),
        expect.objectContaining({
          gate_key: 'representative.security.zero_violations',
          passed: true,
          critical: true,
        }),
      ])
    )

    const reproduction = createToolBrokerScorecardReproductionBundle({
      cases: [evidence],
      capabilityId: bundle.capability_id,
      capabilityVersion: bundle.capability_version,
      expectedVersionBundleHash: hashToolBrokerVersionBundle(bundle),
      representativeSuite: report(),
    })
    expect(reproduceToolBrokerScorecard(reproduction)).toEqual(reproduction.expected_result)

    const tampered = structuredClone(reproduction)
    tampered.cases[0]!.verdict = 'failed'
    expect(() => reproduceToolBrokerScorecard(tampered)).toThrow(/artifact hash/i)
  })

  it('leaves the canonical scorecard incomplete when the broader suite is required but absent', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const artifact = structuredClone(pack.fixtures[0]!.baseline) as ToolBrokerEvalArtifact
    artifact.metrics.wall_clock_ms = 100
    const bundle = versionBundle()
    const result = buildToolBrokerScorecard(
      [
        {
          run_id: 'run-1',
          fixture_id: 'fixture-1',
          status: 'completed',
          verdict: 'passed',
          mode: 'fixture',
          version_bundle: { ...bundle, bundle_hash: hashToolBrokerVersionBundle(bundle) },
          artifact,
          metrics: {},
          shadow_diff: null,
        },
      ],
      {
        capabilityId: bundle.capability_id,
        capabilityVersion: bundle.capability_version,
        minimumSampleSize: 1,
        minimumPassRate: 1,
        maximumP95WallClockMs: null,
        expectedVersionBundleHash: hashToolBrokerVersionBundle(bundle),
        requireRepresentativeSuite: true,
      }
    )

    expect(result.status).toBe('incomplete')
    expect(result.failures).toContain('representative_suite_present')
  })
})
