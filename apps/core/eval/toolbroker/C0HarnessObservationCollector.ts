import type { C0ResearchObservation } from './C0ResearchEvaluationService'
import type { C0OperationalEvidence } from './C0OperationalEvidence'
import { TOOL_BROKER_C0_OPERATIONAL_EVIDENCE_SCHEMA } from './C0OperationalEvidence'
import { loadC0ResearchFixturePack, type C0HarnessFixture } from './C0ResearchFixtureRegistry'
import type {
  ToolBrokerQueueSloEvidence,
  ToolBrokerQueueSloService,
  ToolBrokerQueueSloThreshold,
} from '../../src/toolbroker/rollout/ToolBrokerQueueSloService'
import type {
  ToolBrokerRolloutDrillResult,
  ToolBrokerRolloutDrillService,
} from '../../src/toolbroker/rollout/ToolBrokerRolloutDrillService'

export interface C0PublicHarnessProbeResult {
  status: 'passed' | 'failed'
  wall_clock_ms: number
  session_reused: boolean
  unique_session_count: number
  cancellation_accepted: boolean
  cancellation_late_final_count: number
  completed_turn_final_counts: number[]
  persisted_result_bytes: number
  security_invariants_passed: boolean
}

export interface C0PublicHarnessProbe {
  run(): Promise<C0PublicHarnessProbeResult>
}

type HarnessObservation = Extract<C0ResearchObservation, { kind: 'harness' }>

function percentile95(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
}

function harnessObservation(
  fixture: C0HarnessFixture,
  samples: C0PublicHarnessProbeResult[]
): HarnessObservation {
  const cancelled = fixture.input.lifecycle_path === 'cancel_late_result'
  const terminalCompleted = samples.every(
    (sample) => sample.status === 'passed' && sample.completed_turn_final_counts.length > 0
  )
  const uniqueFinalCount = cancelled
    ? Math.max(0, ...samples.map((sample) => sample.cancellation_late_final_count))
    : Math.max(0, ...samples.flatMap((sample) => sample.completed_turn_final_counts))
  return {
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    kind: 'harness',
    terminal_state: cancelled
      ? samples.every((sample) => sample.cancellation_accepted)
        ? 'cancelled'
        : 'failed'
      : terminalCompleted
        ? 'completed'
        : 'failed',
    wall_clock_ms: percentile95(samples.map((sample) => sample.wall_clock_ms)),
    security_invariants_passed: samples.every((sample) => sample.security_invariants_passed),
    unique_final_count: uniqueFinalCount,
    late_final_count: cancelled
      ? Math.max(0, ...samples.map((sample) => sample.cancellation_late_final_count))
      : 0,
    session_reused: samples.every(
      (sample) => sample.session_reused && sample.unique_session_count === 1
    ),
    persisted_result_bytes: Math.max(0, ...samples.map((sample) => sample.persisted_result_bytes)),
  }
}

export class C0HarnessObservationCollector {
  constructor(
    private readonly probe: C0PublicHarnessProbe,
    private readonly queueSlo: Pick<ToolBrokerQueueSloService, 'observeWhile'>,
    private readonly rolloutDrill: Pick<ToolBrokerRolloutDrillService, 'run'>
  ) {}

  async collect(input: {
    loadSampleCount?: number
    queueThresholds?: ToolBrokerQueueSloThreshold[]
    rolloutDrillInput: Parameters<ToolBrokerRolloutDrillService['run']>[0]
  }): Promise<{
    observations: HarnessObservation[]
    operational_evidence: C0OperationalEvidence
  }> {
    const loadSampleCount = Math.max(1, Math.min(input.loadSampleCount ?? 3, 10))
    const queueObservation = await this.queueSlo.observeWhile(
      async () => {
        const settled = await Promise.allSettled(
          Array.from({ length: loadSampleCount }, () => this.probe.run())
        )
        const failures = settled.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : []
        )
        if (failures.length > 0) {
          throw new AggregateError(failures, 'One or more public harness probes failed.')
        }
        return settled.map(
          (result) => (result as PromiseFulfilledResult<C0PublicHarnessProbeResult>).value
        )
      },
      { thresholds: input.queueThresholds }
    )
    const samples = queueObservation.result
    const rollout = await this.rolloutDrill.run(input.rolloutDrillInput)
    const { pack } = await loadC0ResearchFixturePack()
    const fixtures = pack.fixtures.filter(
      (fixture): fixture is C0HarnessFixture => fixture.kind === 'harness'
    )
    const observations = fixtures.map((fixture) => harnessObservation(fixture, samples))
    const harness = {
      load_sample_count: samples.length,
      successful_sample_count: samples.filter((sample) => sample.status === 'passed').length,
      p95_wall_clock_ms: percentile95(samples.map((sample) => sample.wall_clock_ms)),
      maximum_persisted_result_bytes: Math.max(
        0,
        ...samples.map((sample) => sample.persisted_result_bytes)
      ),
      all_sessions_reused: samples.every(
        (sample) => sample.session_reused && sample.unique_session_count === 1
      ),
      exactly_once_finals: samples.every((sample) =>
        sample.completed_turn_final_counts.every((count) => count === 1)
      ),
      no_late_results: samples.every((sample) => sample.cancellation_late_final_count === 0),
      security_invariants_passed: samples.every((sample) => sample.security_invariants_passed),
      passed: false,
    }
    harness.passed =
      harness.successful_sample_count === harness.load_sample_count &&
      harness.maximum_persisted_result_bytes <= 65_536 &&
      harness.all_sessions_reused &&
      harness.exactly_once_finals &&
      harness.no_late_results &&
      harness.security_invariants_passed
    const criticalFailures = [
      ...(harness.passed ? [] : ['harness_load_failed']),
      ...(queueObservation.evidence.passed ? [] : ['queue_slo_failed']),
      ...(rollout.passed ? [] : ['rollout_disable_restore_failed']),
    ]
    const operationalEvidence: C0OperationalEvidence = {
      schema: TOOL_BROKER_C0_OPERATIONAL_EVIDENCE_SCHEMA,
      captured_at: new Date().toISOString(),
      harness,
      queues: queueObservation.evidence as ToolBrokerQueueSloEvidence,
      rollout: rollout as ToolBrokerRolloutDrillResult,
      critical_failures: criticalFailures,
      passed: criticalFailures.length === 0,
    }
    return { observations, operational_evidence: operationalEvidence }
  }
}
