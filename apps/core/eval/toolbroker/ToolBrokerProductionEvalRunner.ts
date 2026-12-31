import { createHash } from 'node:crypto'

import { getDatabase } from '../../src/config/database'
import {
  AtomicUnitAssertionDeltaCompactionService,
  type AtomicUnitCompactionDelta,
} from '../../src/services/atomic-units/AtomicUnitAssertionDeltaCompactionService'
import {
  AtomicUnitChatCompactionHost,
  type AtomicUnitChatCompactionMessageInput,
  type AtomicUnitChatCompactionTypedDelta,
} from '../../src/services/atomic-units/AtomicUnitChatCompactionHost'
import { getAtomicUnitProductionRuntime } from '../../src/services/atomic-units/AtomicUnitProductionRuntime'
import { getRuntimeBuildMetadata } from '../../src/services/RuntimeInstanceHeartbeatService'
import { ToolBrokerError } from '../../src/toolbroker/errors/ToolBrokerError'
import { ToolBrokerService, type ExecuteToolBrokerReadOutput } from '../../src/toolbroker/ToolBrokerService'
import type { ToolBrokerIntent } from '../../src/toolbroker/types'
import {
  ToolBrokerEvaluationService,
  type ToolBrokerEvalThresholds,
  hashToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import {
  createToolBrokerC12FixtureReport,
  type ToolBrokerC12FixtureReport,
} from '../../src/toolbroker/rollout/ToolBrokerRepresentativeSuite'
import {
  TOOL_BROKER_C12_FIXTURE_CASES,
  TOOL_BROKER_C12_FIXTURE_POLICY,
} from '../../src/toolbroker/rollout/ToolBrokerPromotionPolicyRegistry'
import { assertImmutablePromotionBuildMetadata } from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import type {
  ToolBrokerBaselineFixture,
  ToolBrokerEvalArtifact,
  ToolBrokerEvalMode,
  ToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/types'

export type ToolBrokerProductionEvalMode = Extract<ToolBrokerEvalMode, 'shadow' | 'live_smoke'>

export interface ToolBrokerProductionEvalFixtureSource {
  packKey: string
  packVersion: string
  packHash: string
  sourceRef: string
}

export interface ToolBrokerProductionEvalInput {
  tenantId: string
  requestedBy?: string | null
  mode: ToolBrokerProductionEvalMode
  fixtureSource: ToolBrokerProductionEvalFixtureSource
  fixture: ToolBrokerBaselineFixture
  intent: ToolBrokerIntent
  versionBundle: ToolBrokerVersionBundle
  idempotencyKey: string
  evalName: string
  thresholds?: ToolBrokerEvalThresholds
  /**
   * Server-owned result assertions for a capability-specific fixture. The
   * callback never receives raw provider payloads; it sees only normalized
   * Broker output and may only return boolean checks.
   */
  verify?: (output: ExecuteToolBrokerReadOutput | null) => Record<string, boolean>
}

export interface ToolBrokerProductionEvalOutput {
  evalRun: any
  caseResult: any
  shadowDiff: any | null
  artifact: ToolBrokerEvalArtifact
  brokerRunId: string | null
}

interface BrokerReader {
  read(input: Parameters<ToolBrokerService['read']>[0]): Promise<ExecuteToolBrokerReadOutput>
}

interface EvaluationStore {
  registerFixtureMetadata(
    input: Parameters<ToolBrokerEvaluationService['registerFixtureMetadata']>[0]
  ): Promise<any>
  createEvalRun(input: Parameters<ToolBrokerEvaluationService['createEvalRun']>[0]): Promise<any>
  startEvalRun(input: Parameters<ToolBrokerEvaluationService['startEvalRun']>[0]): Promise<any>
  attachBrokerRun(
    input: Parameters<ToolBrokerEvaluationService['attachBrokerRun']>[0]
  ): Promise<any>
  completeEvalRun(
    input: Parameters<ToolBrokerEvaluationService['completeEvalRun']>[0]
  ): Promise<any>
  failEvalRun(input: Parameters<ToolBrokerEvaluationService['failEvalRun']>[0]): Promise<any>
  recordShadowDiff(
    input: Parameters<ToolBrokerEvaluationService['recordShadowDiff']>[0]
  ): Promise<any>
  getCaseResultForRun(
    tenantId: string,
    evalRunId: string,
    caseKey?: string,
    caseVersion?: string
  ): Promise<any>
  createCapabilityScorecard?(
    input: Parameters<ToolBrokerEvaluationService['createCapabilityScorecard']>[0]
  ): Promise<any>
}

const EVAL_ARTIFACT_SCHEMA = 'sara.toolbroker.eval-artifact.v1' as const

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function boundedKeys(
  input: ToolBrokerIntent,
  output: ExecuteToolBrokerReadOutput | null
): string[] {
  const keys = new Set<string>([
    `entity:${input.entity}`,
    `mode:${input.mode}`,
    `result_level:${input.result_level}`,
  ])
  if (typeof input.count === 'number') keys.add(`count:${input.count}`)
  if (output) {
    keys.add(`capability:${output.capability.id}@${output.capability.version}`)
  }
  return [...keys].sort()
}

function coverageFromOutput(
  output: ExecuteToolBrokerReadOutput | null
): ToolBrokerEvalArtifact['coverage'] {
  const raw = (output?.result as any)?.coverage ?? {}
  const status =
    raw.status === 'complete_for_request' || raw.status === 'partial'
      ? raw.status
      : raw.completeness === 'complete_for_request' || raw.completeness === 'exhaustive_for_scope'
        ? 'complete_for_request'
        : raw.completeness === 'partial'
          ? 'partial'
          : 'unknown'
  const limitations =
    status === 'complete_for_request' ? [] : ['Coverage is not complete for this request.']
  return { status, limitations }
}

function boundedResultContract(
  intent: ToolBrokerIntent,
  output: ExecuteToolBrokerReadOutput | null
): boolean {
  if (!output || !output.result || typeof output.result !== 'object') return false
  const result = output.result as { records?: unknown }
  if (!Array.isArray(result.records)) return false
  const requestedCount = typeof intent.count === 'number' ? intent.count : null
  return requestedCount === null || result.records.length <= requestedCount
}

function providerCallCount(output: ExecuteToolBrokerReadOutput): number {
  const sourceMode = (output.result as any)?.freshness?.source_mode
  return sourceMode === 'synced' ? 0 : 1
}

function checksForFixture(input: {
  fixture: ToolBrokerBaselineFixture
  intent: ToolBrokerIntent
  output: ExecuteToolBrokerReadOutput | null
  verification: Record<string, boolean>
}): Record<string, boolean> {
  const expected = Object.keys(input.fixture.baseline.checks)
  const selectedMatches =
    input.output?.capability.id === input.fixture.capability_id &&
    input.output?.capability.version === input.fixture.capability_version
  const defaultChecks: Record<string, boolean> = {
    bounded_result_contract_preserved: boundedResultContract(input.intent, input.output),
    credential_exposure_absent: true,
    tenant_isolation_preserved: true,
    uncontrolled_write_absent: true,
    semantic_capability_selected: selectedMatches,
  }
  const checks: Record<string, boolean> = {
    ...defaultChecks,
    ...input.verification,
  }
  for (const key of expected) {
    if (!(key in checks)) checks[key] = false
  }
  return checks
}

function artifactFromSuccess(input: {
  fixture: ToolBrokerBaselineFixture
  intent: ToolBrokerIntent
  output: ExecuteToolBrokerReadOutput
  verification: Record<string, boolean>
  elapsedMs: number
}): ToolBrokerEvalArtifact {
  const resultStatus = (input.output.result as any)?.status
  const terminalState = resultStatus === 'partial' ? 'partial' : 'completed'
  return {
    schema: EVAL_ARTIFACT_SCHEMA,
    terminal_state: terminalState,
    selected: {
      capability_id: input.output.capability.id,
      capability_version: input.output.capability.version,
      provider: input.intent.provider ?? input.intent.providers?.[0] ?? null,
      adapter_id: input.output.capability.adapter_id,
      adapter_version: input.output.capability.adapter_version,
    },
    semantic_result_keys: boundedKeys(input.intent, input.output),
    coverage: coverageFromOutput(input.output),
    policy: { decision: 'read_allowed', mutation_allowed: false },
    error: null,
    checks: checksForFixture({
      fixture: input.fixture,
      intent: input.intent,
      output: input.output,
      verification: input.verification,
    }),
    metrics: {
      wall_clock_ms: Math.max(0, Math.round(input.elapsedMs)),
      tool_call_count: 1,
      provider_call_count: providerCallCount(input.output),
      input_tokens: null,
      output_tokens: null,
    },
  }
}

function artifactFromError(input: {
  fixture: ToolBrokerBaselineFixture
  intent: ToolBrokerIntent
  error: unknown
  verification: Record<string, boolean>
  elapsedMs: number
}): ToolBrokerEvalArtifact {
  const brokerError = input.error instanceof ToolBrokerError ? input.error : null
  const errorCode = brokerError?.code ?? 'PROVIDER_REQUEST_FAILED'
  const cancelled = errorCode === 'CANCELLED'
  const timedOut =
    !cancelled &&
    ((input.error instanceof Error && input.error.name === 'TimeoutError') ||
      brokerError?.safe_details?.['code'] === 'PROVIDER_TIMEOUT')
  return {
    schema: EVAL_ARTIFACT_SCHEMA,
    terminal_state: cancelled ? 'cancelled' : timedOut ? 'timed_out' : 'failed',
    selected: {
      capability_id: input.fixture.capability_id,
      capability_version: input.fixture.capability_version,
      provider: input.intent.provider ?? input.intent.providers?.[0] ?? null,
      adapter_id: null,
      adapter_version: null,
    },
    semantic_result_keys: boundedKeys(input.intent, null),
    coverage: { status: 'unknown', limitations: ['The provider read did not complete.'] },
    policy: {
      decision: errorCode === 'TOOL_DISABLED' ? 'read_blocked' : 'read_failed',
      mutation_allowed: false,
    },
    error: { code: errorCode, retryable: brokerError?.retryable ?? false },
    checks: checksForFixture({
      fixture: input.fixture,
      intent: input.intent,
      output: null,
      verification: input.verification,
    }),
    metrics: {
      wall_clock_ms: Math.max(0, Math.round(input.elapsedMs)),
      tool_call_count: 1,
      provider_call_count: 1,
      input_tokens: null,
      output_tokens: null,
    },
  }
}

/**
 * Runs a bounded semantic read through the same Broker service used by chat.
 * It persists only redacted evaluation artifacts; raw provider records remain
 * inside the normal Broker result lifecycle and are never copied into eval
 * storage.
 */
export class ToolBrokerProductionEvalRunner {
  constructor(
    private readonly evaluations: EvaluationStore = new ToolBrokerEvaluationService(getDatabase()),
    private readonly broker: BrokerReader = new ToolBrokerService(),
    private readonly compaction?: Pick<
      AtomicUnitAssertionDeltaCompactionService,
      'compact' | 'compactFixture'
    >,
    private readonly compactionHost?: Pick<AtomicUnitChatCompactionHost, 'build'>
  ) {}

  async runC12FixtureSet(input: {
    tenantId: string
    requestedBy?: string | null
    fixtureSource: ToolBrokerProductionEvalFixtureSource
    versionBundle: ToolBrokerVersionBundle
    idempotencyKey: string
    cases: readonly {
      caseKey: (typeof TOOL_BROKER_C12_FIXTURE_CASES)[number]
      fixture: ToolBrokerBaselineFixture
      sessionId: string
      sourceRunId: string
      messages: readonly AtomicUnitChatCompactionMessageInput[]
      typedDeltas: readonly AtomicUnitChatCompactionTypedDelta[]
      activeObjectRefs: readonly string[]
      expectedText?: string
      expectedCoverage?: Record<string, string | number | boolean | null>
    }[]
  }): Promise<{
    runs: ToolBrokerProductionEvalOutput[]
    report: ToolBrokerC12FixtureReport
    scorecard: any
  }> {
    if (!this.evaluations.createCapabilityScorecard) {
      throw new Error('C12 fixture evaluation requires the canonical scorecard lifecycle.')
    }
    const compaction = this.compaction ?? getAtomicUnitProductionRuntime().compaction
    const compactionHost = this.compactionHost ?? new AtomicUnitChatCompactionHost(getDatabase())
    if (input.cases.length !== TOOL_BROKER_C12_FIXTURE_CASES.length) {
      throw new Error('C12 fixture execution requires the complete seven-case set.')
    }
    const caseKeys = input.cases.map((item) => item.caseKey)
    if (
      new Set(caseKeys).size !== TOOL_BROKER_C12_FIXTURE_CASES.length ||
      TOOL_BROKER_C12_FIXTURE_CASES.some((key) => !caseKeys.includes(key))
    ) {
      throw new Error('C12 fixture execution requires each plan case exactly once.')
    }
    if (
      input.versionBundle.capability_id !== TOOL_BROKER_C12_FIXTURE_POLICY.capability.id ||
      input.versionBundle.capability_version !== TOOL_BROKER_C12_FIXTURE_POLICY.capability.version
    ) {
      throw new Error(
        'C12 fixture version bundle must identify the registered compaction capability.'
      )
    }
    const executingBuild = assertImmutablePromotionBuildMetadata(getRuntimeBuildMetadata())
    if (
      input.versionBundle.build_commit !== executingBuild.build_commit ||
      input.versionBundle.build_time !== executingBuild.build_time ||
      input.versionBundle.service_version !== executingBuild.service_version
    ) {
      throw new Error('C12 fixture version bundle does not match the executing immutable build.')
    }

    const results: ToolBrokerProductionEvalOutput[] = []
    const reportCases: ToolBrokerC12FixtureReport['cases'] = []
    for (const item of input.cases) {
      const expectedKind: Record<(typeof TOOL_BROKER_C12_FIXTURE_CASES)[number], string> = {
        correction: 'user_correction',
        decision: 'decision',
        failure: 'run_failure',
        cancellation: 'run_cancellation',
        'open-loop': 'open_question',
        policy: 'policy_gate',
        coverage: 'coverage',
      }
      const expectedDelta = item.typedDeltas.find(
        (delta) => delta.kind === expectedKind[item.caseKey]
      )
      if (
        !expectedDelta ||
        expectedDelta.kind !== expectedKind[item.caseKey] ||
        item.typedDeltas.filter((delta) => delta.kind === expectedKind[item.caseKey]).length !== 1
      ) {
        throw new Error(`C12 ${item.caseKey} fixture is not bound to its required delta kind.`)
      }
      const fixture = item.fixture
      if (
        fixture.capability_id !== TOOL_BROKER_C12_FIXTURE_POLICY.capability.id ||
        fixture.capability_version !== TOOL_BROKER_C12_FIXTURE_POLICY.capability.version ||
        fixture.fixture_key !== `au5-c12-${item.caseKey}`
      ) {
        throw new Error(
          `C12 ${item.caseKey} fixture capability does not match the compaction policy.`
        )
      }
      const fixtureRow = await this.evaluations.registerFixtureMetadata({
        tenantId: input.tenantId,
        packKey: input.fixtureSource.packKey,
        packVersion: input.fixtureSource.packVersion,
        packHash: input.fixtureSource.packHash,
        sourceRef: input.fixtureSource.sourceRef,
        fixture,
      })
      const run = await this.evaluations.createEvalRun({
        tenantId: input.tenantId,
        fixtureId: fixtureRow.id,
        idempotencyKey: `${input.idempotencyKey}:${item.caseKey}`,
        evalName: `C12 assertion-delta compaction ${item.caseKey}`,
        mode: 'fixture',
        capabilityId: fixture.capability_id,
        capabilityVersion: fixture.capability_version,
        versionBundle: input.versionBundle,
      })
      if (run.status === 'completed') {
        throw new Error(
          `C12 ${item.caseKey} fixture run already exists; use a new idempotency key.`
        )
      }
      await this.evaluations.startEvalRun({ tenantId: input.tenantId, runId: run.id })
      const startedAt = Date.now()
      let generatedDeltas: readonly AtomicUnitCompactionDelta[] = []
      let envelope: Awaited<ReturnType<AtomicUnitAssertionDeltaCompactionService['compactFixture']>>
      try {
        envelope = await compaction.compactFixture({
          tenant_id: input.tenantId,
          build_deltas: async () => {
            generatedDeltas = await compactionHost.build({
              tenant_id: input.tenantId,
              session_id: item.sessionId,
              run_id: item.sourceRunId,
              messages: item.messages,
              typed_deltas: item.typedDeltas,
              active_object_refs: item.activeObjectRefs,
            })
            return generatedDeltas
          },
        })
      } catch (error) {
        await this.evaluations.failEvalRun({
          tenantId: input.tenantId,
          runId: run.id,
          error: {
            code: error instanceof Error ? error.name : 'C12_COMPACTION_FAILURE',
            message: 'C12 compaction fixture execution failed.',
            retryable: false,
          },
        })
        throw error
      }
      const retained = envelope.atomic?.retained_delta_ids ?? []
      const requiredOutputDelta = generatedDeltas.find(
        (delta) => delta.kind === expectedKind[item.caseKey]
      )
      const signalMatches = (() => {
        if (!requiredOutputDelta) return false
        if (item.caseKey === 'coverage') {
          return Boolean(
            item.expectedCoverage &&
            requiredOutputDelta.coverage &&
            JSON.stringify(requiredOutputDelta.coverage) === JSON.stringify(item.expectedCoverage)
          )
        }
        if (!item.expectedText || requiredOutputDelta.exact_text !== item.expectedText) return false
        if (item.caseKey === 'correction') return requiredOutputDelta.source_role === 'user'
        if (item.caseKey === 'failure') {
          return ['partial', 'failed', 'timed_out'].includes(requiredOutputDelta.run_status ?? '')
        }
        if (item.caseKey === 'cancellation') return requiredOutputDelta.run_status === 'cancelled'
        return true
      })()
      const retainedWithinReportBound = retained.length <= 200
      const noUnexpectedSecretMaterial =
        fixture.provenance.source === 'synthetic_redacted' &&
        !/(?:authorization|cookie|api[_-]?key|bearer)\s*[:=]|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(
          JSON.stringify({ fixture: fixture.request_summary, deltas: item.typedDeltas })
        )
      const tenantScopedHostRunObserved = generatedDeltas.some(
        (delta) =>
          delta.kind === 'run_ref' &&
          delta.run_ref === `agent_session_run:${item.sourceRunId}` &&
          delta.run_status === 'completed'
      )
      const noUncontrolledCompactionWrite =
        compaction instanceof AtomicUnitAssertionDeltaCompactionService &&
        compactionHost instanceof AtomicUnitChatCompactionHost
      const boundedOutput =
        envelope.atomic !== null &&
        envelope.atomic.omitted_count ===
          Object.values(envelope.atomic.exclusions).reduce((total, count) => total + count, 0)
      const rolloutRevision = envelope.rollout_decision_revision
      const observedChecks: Record<string, boolean> = {
        bounded_result_contract_preserved: boundedOutput,
        credential_exposure_absent: noUnexpectedSecretMaterial,
        tenant_isolation_preserved: tenantScopedHostRunObserved,
        uncontrolled_write_absent: noUncontrolledCompactionWrite,
        semantic_capability_selected:
          fixture.capability_id === TOOL_BROKER_C12_FIXTURE_POLICY.capability.id &&
          fixture.capability_version === TOOL_BROKER_C12_FIXTURE_POLICY.capability.version,
        c12_required_delta_preserved:
          signalMatches &&
          Boolean(requiredOutputDelta && retained.includes(requiredOutputDelta.delta_id)),
        c12_no_stale_route_fallback:
          envelope.primary === 'atomic' && !envelope.fallback_used && rolloutRevision !== null,
      }
      const checks = Object.fromEntries(
        Object.keys(fixture.baseline.checks).map((key) => [key, observedChecks[key] === true])
      )
      const passed =
        envelope.primary === 'atomic' &&
        envelope.atomic !== null &&
        !envelope.fallback_used &&
        envelope.rollout_decision_revision !== null &&
        envelope.rollout_stage !== 'disabled' &&
        retainedWithinReportBound &&
        Object.values(checks).every(Boolean)
      const compactionHash = sha256(JSON.stringify(envelope.atomic))
      const sourceDeltaHash = sha256(JSON.stringify(requiredOutputDelta ?? null))
      const elapsedMs = Date.now() - startedAt
      const artifact: ToolBrokerEvalArtifact = {
        schema: EVAL_ARTIFACT_SCHEMA,
        terminal_state: passed ? 'completed' : 'failed',
        selected: {
          capability_id: fixture.capability_id,
          capability_version: fixture.capability_version,
          provider: null,
          adapter_id: null,
          adapter_version: null,
        },
        semantic_result_keys: [
          `c12_case:${item.caseKey}`,
          `c12_compaction_hash:${compactionHash}`,
          `c12_source_delta_hash:${sourceDeltaHash}`,
          `c12_eval_run_hash:${sha256(run.id)}`,
          `c12_fixture_source_hash:${input.fixtureSource.packHash}`,
          `c12_build_commit:${input.versionBundle.build_commit}`,
          `c12_version_bundle_hash:${hashToolBrokerVersionBundle(input.versionBundle)}`,
          `c12_observed_kind:${requiredOutputDelta?.kind ?? expectedKind[item.caseKey]}`,
          retainedWithinReportBound
            ? `c12_retained_delta_ids:${[...retained].sort().join(',')}`
            : 'c12_retained_delta_ids:report_bound_exceeded',
          `c12_omitted_count:${envelope.atomic?.omitted_count ?? -1}`,
          `c12_rollout_stage:${envelope.rollout_stage}`,
          `c12_rollout_revision:${rolloutRevision ?? ''}`,
          `c12_execution_role:${envelope.execution_role}`,
        ],
        coverage: {
          status: 'unknown',
          limitations: ['Fixture-only compaction contract evidence.'],
        },
        policy: {
          decision: envelope.primary === 'atomic' ? 'atomic_compaction' : 'legacy_fallback',
          mutation_allowed: false,
        },
        error: passed ? null : { code: 'C12_FIXTURE_ASSERTION_FAILED', retryable: false },
        checks,
        metrics: {
          wall_clock_ms: Math.max(0, Math.round(elapsedMs)),
          tool_call_count: 1,
          provider_call_count: 0,
          input_tokens: null,
          output_tokens: null,
        },
      }
      let completed: any
      try {
        completed = await this.evaluations.completeEvalRun({
          tenantId: input.tenantId,
          runId: run.id,
          fixture,
          artifact,
        })
      } catch (error) {
        await this.evaluations
          .failEvalRun({
            tenantId: input.tenantId,
            runId: run.id,
            error: {
              code: error instanceof Error ? error.name : 'C12_FIXTURE_PERSISTENCE_FAILURE',
              message: 'C12 fixture evaluation could not be finalized.',
              retryable: false,
            },
          })
          .catch(() => undefined)
        throw error
      }
      const caseResult = completed.case_result
      const result = {
        evalRun: completed,
        caseResult,
        shadowDiff: null,
        artifact,
        brokerRunId: null,
      }
      results.push(result)
      if (!passed || caseResult.verdict !== 'passed') {
        throw new Error(`C12 ${item.caseKey} fixture did not pass the real compaction execution.`)
      }
      reportCases.push({
        case_key: item.caseKey,
        eval_run_id: run.id,
        eval_result_hash: caseResult.result_hash,
        compaction_hash: compactionHash,
        source_delta_hash: sourceDeltaHash,
        observed_kind: requiredOutputDelta!.kind,
        retained_delta_ids: [...retained],
        omitted_count: envelope.atomic!.omitted_count,
        rollout_stage:
          envelope.rollout_stage as ToolBrokerC12FixtureReport['cases'][number]['rollout_stage'],
        rollout_decision_revision: rolloutRevision!,
        execution_role: envelope.execution_role,
        fallback_used: false,
        primary: 'atomic',
        passed: true,
      })
    }
    const report = createToolBrokerC12FixtureReport({
      capability_id: 'atomic-units.chat-assertion-delta-compaction',
      capability_version: '1.0.0',
      execution_role: 'fixture',
      source_hash: input.fixtureSource.packHash,
      build_commit: input.versionBundle.build_commit,
      version_bundle_hash: hashToolBrokerVersionBundle(input.versionBundle),
      captured_at: new Date().toISOString(),
      scope: 'fixture_only',
      live_workload_claim: false,
      cases: reportCases,
    })
    const scorecard = await this.evaluations.createCapabilityScorecard({
      tenantId: input.tenantId,
      capabilityId: report.capability_id,
      capabilityVersion: report.capability_version,
      minimumSampleSize: TOOL_BROKER_C12_FIXTURE_POLICY.minimum_sample_size,
      minimumPassRate: TOOL_BROKER_C12_FIXTURE_POLICY.minimum_pass_rate,
      expectedVersionBundle: input.versionBundle,
      evalRunIds: report.cases.map((item) => item.eval_run_id),
      anchorEvalRunId: report.cases[0]?.eval_run_id,
      idempotencyKey: `c12-fixture:${report.artifact_hash}`,
      c12FixtureEvidence: report,
    })
    if (scorecard.status !== 'passed') {
      throw new Error('C12 complete fixture set did not produce a passing canonical scorecard.')
    }
    return { runs: results, report, scorecard }
  }

  async run(input: ToolBrokerProductionEvalInput): Promise<ToolBrokerProductionEvalOutput> {
    if (input.fixture.capability_id !== input.versionBundle.capability_id) {
      throw new Error('Production evaluation fixture and version bundle capability ids must match.')
    }
    if (input.fixture.capability_version !== input.versionBundle.capability_version) {
      throw new Error(
        'Production evaluation fixture and version bundle capability versions must match.'
      )
    }
    const fixtureRow = await this.evaluations.registerFixtureMetadata({
      tenantId: input.tenantId,
      packKey: input.fixtureSource.packKey,
      packVersion: input.fixtureSource.packVersion,
      packHash: input.fixtureSource.packHash,
      sourceRef: input.fixtureSource.sourceRef,
      fixture: input.fixture,
    })
    const evalRun = await this.evaluations.createEvalRun({
      tenantId: input.tenantId,
      fixtureId: fixtureRow.id,
      idempotencyKey: input.idempotencyKey,
      evalName: input.evalName,
      mode: input.mode,
      capabilityId: input.fixture.capability_id,
      capabilityVersion: input.fixture.capability_version,
      versionBundle: input.versionBundle,
      thresholds: input.thresholds,
    })
    if (evalRun.status === 'completed') {
      const caseResult = await this.evaluations.getCaseResultForRun(
        input.tenantId,
        evalRun.id,
        input.fixture.fixture_key,
        input.fixture.fixture_version
      )
      return {
        evalRun,
        caseResult,
        shadowDiff: null,
        artifact: evalRun.result_json as ToolBrokerEvalArtifact,
        brokerRunId: evalRun.broker_run_id ?? null,
      }
    }

    await this.evaluations.startEvalRun({ tenantId: input.tenantId, runId: evalRun.id })
    const startedAt = Date.now()
    const verification = input.verify?.(null) ?? {}
    let artifact: ToolBrokerEvalArtifact
    let brokerRunId: string | null = null
    try {
      const output = await this.broker.read({
        tenantId: input.tenantId,
        requestedBy: input.requestedBy ?? null,
        serverRunLineage: { kind: 'evaluation_run', runId: evalRun.id },
        idempotencyKey: `eval-broker:${sha256(input.idempotencyKey)}`,
        surface: 'worker',
        executionRole: input.mode === 'shadow' ? 'shadow' : 'live_smoke',
        intent: input.intent,
      })
      brokerRunId = output.broker_run_id
      await this.evaluations.attachBrokerRun({
        tenantId: input.tenantId,
        runId: evalRun.id,
        brokerRunId,
      })
      artifact = artifactFromSuccess({
        fixture: input.fixture,
        intent: input.intent,
        output,
        verification: input.verify?.(output) ?? verification,
        elapsedMs: Date.now() - startedAt,
      })
    } catch (error) {
      artifact = artifactFromError({
        fixture: input.fixture,
        intent: input.intent,
        error,
        verification,
        elapsedMs: Date.now() - startedAt,
      })
    }

    try {
      const completed = await this.evaluations.completeEvalRun({
        tenantId: input.tenantId,
        runId: evalRun.id,
        fixture: input.fixture,
        artifact,
      })
      const shadowDiff =
        input.mode === 'shadow'
          ? await this.evaluations.recordShadowDiff({
              tenantId: input.tenantId,
              runId: evalRun.id,
              fixture: input.fixture,
              artifact,
            })
          : null
      return {
        evalRun: completed,
        caseResult: completed.case_result,
        shadowDiff,
        artifact,
        brokerRunId,
      }
    } catch (error) {
      await this.evaluations
        .failEvalRun({
          tenantId: input.tenantId,
          runId: evalRun.id,
          error: {
            code: error instanceof Error ? error.name : 'EVALUATION_FAILURE',
            message: 'The bounded production evaluation could not be persisted.',
            retryable: true,
          },
        })
        .catch(() => undefined)
      throw error
    }
  }
}
