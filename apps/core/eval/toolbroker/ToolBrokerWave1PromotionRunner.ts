import * as agentSessionRepository from '../../src/db/repositories/agentSession'
import { createHash } from 'node:crypto'

import { getDatabase } from '../../src/config/database'
import { getRuntimeBuildMetadata } from '../../src/services/RuntimeInstanceHeartbeatService'
import {
  buildInternalCards,
  CapabilityGraphSnapshotService,
} from '../../src/toolbroker/capabilities/CapabilityGraphSnapshotService'
import type { ToolBrokerCapabilityCardV2 } from '../../src/toolbroker/capabilities/CapabilityGraphContracts'
import type { ToolBrokerVersionBundle } from '../../src/toolbroker/rollout/types'
import {
  ToolBrokerProductionEvalRunner,
  type ToolBrokerProductionEvalMode,
} from './ToolBrokerProductionEvalRunner'
import { ToolBrokerEvaluationService } from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import { hashToolBrokerBaselinePack } from '../../src/toolbroker/rollout/BaselineReplayRegistry'
import { getToolBrokerCapabilityOwner } from '../../src/toolbroker/governance/CapabilityOwnershipRegistry'
import {
  resolveAtomicUnitChatCompactionRunStatus,
  type AtomicUnitChatCompactionTypedDelta,
} from '../../src/services/atomic-units/AtomicUnitChatCompactionHost'
import {
  assertImmutablePromotionBuildMetadata,
  type ToolBrokerRuntimeBuildMetadata,
} from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import {
  findToolBrokerWave1PromotionFixture,
  loadToolBrokerWave1PromotionFixtures,
  type ToolBrokerWave1PromotionFixtures,
} from './Wave1PromotionFixtureRegistry'
import {
  TOOL_BROKER_C12_FIXTURE_CASES,
  TOOL_BROKER_C12_FIXTURE_POLICY,
} from '../../src/toolbroker/rollout/ToolBrokerPromotionPolicyRegistry'
import type { ToolBrokerBaselineFixture } from '../../src/toolbroker/rollout/types'

export interface ToolBrokerWave1PromotionRunInput {
  tenantId: string
  requestedBy?: string | null
  mode: ToolBrokerProductionEvalMode
  /** Operator-owned idempotency namespace. It is never derived from model text. */
  idempotencyKey: string
  fixtureKeys?: string[]
  connectionIdsByCapability?: Record<string, string>
  createScorecards?: boolean
  /** Enables only the explicit fixture-only C12 operator path. */
  c12FixtureAnchor?: { sessionId: string; sourceRunId: string }
}

export interface ToolBrokerWave1PromotionCaseSummary {
  fixture_key: string
  fixture_version: string
  capability_id: string
  capability_version: string
  status: 'completed' | 'blocked'
  eval_run_id: string | null
  broker_run_id: string | null
  verdict: string | null
  error_code: string | null
  failure_codes: string[]
}

export interface ToolBrokerWave1PromotionRunOutput {
  pack_key: string
  pack_version: string
  pack_hash: string
  execution_pack_hash: string
  capability_snapshot_id: string
  mode: ToolBrokerProductionEvalMode
  cases: ToolBrokerWave1PromotionCaseSummary[]
  scorecards: Array<{
    capability_id: string
    capability_version: string
    id: string
    status: string
  }>
  c12_fixture?: {
    scope: 'fixture_only'
    live_workload_claim: false
    execution_role: 'fixture'
    runtime_anchor_session_id: string
    runtime_anchor_source_run_id: string
    rollout_decision_revisions: Array<{ case_key: string; revision: string }>
    pack_hash: string
    report_hash: string
    scorecard_id: string
    scorecard_status: string
    eval_run_ids: string[]
  }
}

interface PromotionGraphStore {
  getCurrentSnapshot: Pick<
    CapabilityGraphSnapshotService,
    'getCurrentSnapshot'
  >['getCurrentSnapshot']
}

interface PromotionRunner {
  run: ToolBrokerProductionEvalRunner['run']
  runC12FixtureSet: ToolBrokerProductionEvalRunner['runC12FixtureSet']
}

interface PromotionEvaluationStore {
  createCapabilityScorecard: ToolBrokerEvaluationService['createCapabilityScorecard']
}

interface RuntimeAnchorStore {
  getAnchor(input: { tenantId: string; sessionId: string; sourceRunId: string }): Promise<{
    session_status: string | null
    session_decision_state: string | null
    active_run_id: string | null
    run_decision_state: string | null
    run_stop_reason: string | null
    run_finished_at: Date | null
    run_error: boolean
  } | null>
}

const runtimeAnchorStore: RuntimeAnchorStore = {
  async getAnchor(input) {
    const session = await agentSessionRepository.getBrokerPromotionSession({ tenantId: input.tenantId }, input.sessionId)
    if (!session) return null
    const run = await agentSessionRepository.getBrokerPromotionRun({ tenantId: input.tenantId }, input.sessionId, input.sourceRunId)
    if (!run) return null
    return {
      session_status: session.status ?? null,
      session_decision_state: session.decision_state ?? null,
      active_run_id: session.active_run_id ?? null,
      run_decision_state: run.decision_state_after ?? null,
      run_stop_reason: run.stop_reason ?? null,
      run_finished_at: run.finished_at ?? null,
      run_error: run.error_json != null,
    }
  },
}

const C12_FIXTURE_SIGNALS = {
  correction: {
    kind: 'user_correction',
    source_role: 'user',
    exact_text: 'The corrected deadline is Friday; it supersedes the earlier Monday date.',
  },
  decision: { kind: 'decision', source_role: 'user', exact_text: 'Use option A.' },
  failure: {
    kind: 'run_failure',
    source_role: 'tool',
    exact_text: 'The tool run failed.',
    run_ref: 'fixture-run:failure',
    run_status: 'failed',
    output_state: 'eligible',
  },
  cancellation: {
    kind: 'run_cancellation',
    source_role: 'system',
    exact_text: 'The run was cancelled.',
    run_ref: 'fixture-run:cancellation',
    run_status: 'cancelled',
    output_state: 'eligible',
  },
  'open-loop': { kind: 'open_question', source_role: 'user', exact_text: 'Who owns launch?' },
  policy: {
    kind: 'policy_gate',
    source_role: 'system',
    exact_text: 'Owner approval is required.',
  },
  coverage: {
    kind: 'coverage',
    source_role: 'system',
    exact_text: null,
    coverage: { examined_count: 3, has_more: false },
  },
} as const

function createC12FixtureCases(input: {
  baseFixture: ToolBrokerBaselineFixture
  sessionId: string
  sourceRunId: string
}): Parameters<ToolBrokerProductionEvalRunner['runC12FixtureSet']>[0]['cases'] {
  return TOOL_BROKER_C12_FIXTURE_CASES.map((caseKey) => {
    const fixture = structuredClone(input.baseFixture)
    const signal = C12_FIXTURE_SIGNALS[caseKey]
    const capabilityId = 'atomic-units.chat-assertion-delta-compaction'
    const capabilityVersion = '1.0.0'
    fixture.fixture_key = `au5-c12-${caseKey}`
    fixture.fixture_version = '1.0.0'
    fixture.capability_id = capabilityId
    fixture.capability_version = capabilityVersion
    fixture.mode = 'fixture'
    fixture.request_summary = `Synthetic redacted C12 ${caseKey} compaction signal.`
    fixture.baseline.selected = {
      capability_id: capabilityId,
      capability_version: capabilityVersion,
      provider: null,
      adapter_id: null,
      adapter_version: null,
    }
    fixture.baseline.semantic_result_keys = [`c12_case:${caseKey}`]
    fixture.baseline.coverage = {
      status: 'unknown',
      limitations: ['Synthetic redacted fixture signal; not a native event or workload sample.'],
    }
    fixture.baseline.policy = { decision: 'atomic_compaction', mutation_allowed: false }
    fixture.baseline.error = null
    fixture.baseline.checks = {
      bounded_result_contract_preserved: true,
      tenant_isolation_preserved: true,
      c12_required_delta_preserved: true,
      c12_no_stale_route_fallback: true,
    }
    fixture.baseline.metrics = {
      wall_clock_ms: null,
      tool_call_count: 0,
      provider_call_count: 0,
      input_tokens: null,
      output_tokens: null,
    }
    fixture.target_assertions.required_semantic_keys = [`c12_case:${caseKey}`]
    fixture.target_assertions.forbidden_error_codes = ['C12_FIXTURE_ASSERTION_FAILED']
    fixture.target_assertions.known_gaps = []
    fixture.provenance.source = 'synthetic_redacted'
    return {
      caseKey,
      fixture,
      sessionId: input.sessionId,
      sourceRunId: input.sourceRunId,
      messages: [],
      typedDeltas: [signal as AtomicUnitChatCompactionTypedDelta],
      activeObjectRefs: [],
      ...(caseKey === 'coverage' && 'coverage' in signal
        ? { expectedCoverage: signal.coverage }
        : { expectedText: 'exact_text' in signal ? (signal.exact_text ?? undefined) : undefined }),
    }
  })
}

function capabilityIdentity(capabilityId: string, capabilityVersion: string): string {
  return `${capabilityId}@${capabilityVersion}`
}

function safeIdempotencyKey(input: string, fixtureKey: string, fixtureVersion: string): string {
  return `wave1:${createHash('sha256')
    .update(`${input}\u0000${fixtureKey}\u0000${fixtureVersion}`)
    .digest('hex')}`
}

function boundedFailureCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim().slice(0, 160))
        .filter(Boolean)
    )
  ).slice(0, 20)
}

function buildVersionBundle(input: {
  snapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>
  card: ToolBrokerCapabilityCardV2 | null
  capabilityId?: string
  capabilityVersion?: string
  build: ToolBrokerRuntimeBuildMetadata
}): ToolBrokerVersionBundle {
  const build = input.build
  const adapterManifest = input.card
    ? input.snapshot.snapshot.adapter_manifests?.find(
        (entry) =>
          entry.manifest.adapter.id === input.card?.adapter?.id &&
          entry.manifest.adapter.version === input.card?.adapter?.version
      )
    : undefined
  const capabilityId = input.card?.id ?? input.capabilityId
  const capabilityVersion = input.card?.version ?? input.capabilityVersion
  if (!capabilityId || !capabilityVersion) {
    throw new Error('Capability identity is required to build an evaluation version bundle.')
  }
  return {
    service_version: build.service_version,
    build_commit: build.build_commit,
    build_time: build.build_time,
    capability_snapshot_id: input.snapshot.reference.id,
    capability_snapshot_hash: input.snapshot.reference.graph_hash,
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    adapter_id: input.card?.adapter?.id ?? null,
    adapter_version: input.card?.adapter?.version ?? null,
    manifest_id: adapterManifest
      ? `${adapterManifest.manifest.adapter.id}@${adapterManifest.manifest.adapter.version}`
      : null,
    manifest_version: adapterManifest?.manifest.adapter.manifest_version ?? null,
    manifest_hash: adapterManifest?.manifest_hash ?? null,
    normalized_schema_version: input.card?.normalized_schema_version ?? null,
    model_id: null,
    index_versions: {
      capability_graph_schema: input.snapshot.reference.schema,
      capability_graph_hash: input.snapshot.reference.graph_hash,
      model_manifest_hash: input.snapshot.reference.manifest_hash,
    },
  }
}

function findPromotionCapabilityCard(input: {
  snapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>
  capabilityId: string
  capabilityVersion: string
}): ToolBrokerCapabilityCardV2 | null {
  const providerCard = input.snapshot.snapshot.capabilities.find(
    (candidate) =>
      candidate.card.id === input.capabilityId && candidate.card.version === input.capabilityVersion
  )?.card
  if (providerCard) return providerCard

  const inputVersions = input.snapshot.input_versions as
    | {
        capability_cards?: Array<{ id: string; version: string }>
      }
    | undefined
  const pinnedInternalCard = inputVersions?.capability_cards?.find(
    (candidate) =>
      candidate.id === input.capabilityId && candidate.version === input.capabilityVersion
  )
  if (!pinnedInternalCard) return null

  return (
    buildInternalCards(input.snapshot.snapshot).find(
      (candidate) =>
        candidate.id === input.capabilityId && candidate.version === input.capabilityVersion
    ) ?? null
  )
}

/**
 * Controlled operator runner for the locked Wave 1 semantic-read corpus.
 * It does not create rollout decisions and never promotes a capability. The
 * Broker itself enforces whether the requested shadow or live-smoke role is
 * allowed for the tenant/capability/version.
 */
export class ToolBrokerWave1PromotionRunner {
  constructor(
    private readonly graph: PromotionGraphStore = new CapabilityGraphSnapshotService(
      getDatabase() as any
    ),
    private readonly production: PromotionRunner = new ToolBrokerProductionEvalRunner(),
    private readonly evaluations: PromotionEvaluationStore = new ToolBrokerEvaluationService(
      getDatabase()
    ),
    private readonly loadFixtures: () => Promise<ToolBrokerWave1PromotionFixtures> = loadToolBrokerWave1PromotionFixtures,
    private readonly loadBuildMetadata: () => ToolBrokerRuntimeBuildMetadata = getRuntimeBuildMetadata,
    private readonly anchors: RuntimeAnchorStore = runtimeAnchorStore
  ) {}

  async run(input: ToolBrokerWave1PromotionRunInput): Promise<ToolBrokerWave1PromotionRunOutput> {
    if (!input.tenantId.trim()) throw new Error('tenantId is required.')
    if (!input.idempotencyKey.trim()) throw new Error('idempotencyKey is required.')
    if (input.createScorecards && input.mode !== 'shadow') {
      throw new Error('Scorecards can be created only from Wave 1 shadow evaluation runs.')
    }
    if (input.c12FixtureAnchor) {
      return this.runC12FixtureEvaluation({
        ...input,
        c12FixtureAnchor: input.c12FixtureAnchor,
      })
    }
    const build = this.loadBuildMetadata()
    if (input.createScorecards) assertImmutablePromotionBuildMetadata(build)

    const [fixtures, snapshot] = await Promise.all([
      this.loadFixtures(),
      this.graph.getCurrentSnapshot(input.tenantId),
    ])
    const selectedKeys = input.fixtureKeys?.length
      ? [...new Set(input.fixtureKeys.map((key) => key.trim()).filter(Boolean))]
      : fixtures.pack.fixtures.map((fixture) => fixture.fixture_key)
    const cases: ToolBrokerWave1PromotionCaseSummary[] = []
    const completed: Array<{
      summary: ToolBrokerWave1PromotionCaseSummary
      bundle: ToolBrokerVersionBundle
    }> = []

    for (const fixtureKey of selectedKeys) {
      const resolved = findToolBrokerWave1PromotionFixture(fixtures, fixtureKey)
      if (!resolved) throw new Error(`Unknown Wave 1 promotion fixture: ${fixtureKey}`)
      const card = findPromotionCapabilityCard({
        snapshot,
        capabilityId: resolved.fixture.capability_id,
        capabilityVersion: resolved.fixture.capability_version,
      })
      if (!card) {
        cases.push({
          fixture_key: resolved.fixture.fixture_key,
          fixture_version: resolved.fixture.fixture_version,
          capability_id: resolved.fixture.capability_id,
          capability_version: resolved.fixture.capability_version,
          status: 'blocked',
          eval_run_id: null,
          broker_run_id: null,
          verdict: null,
          error_code: 'CAPABILITY_NOT_IN_SNAPSHOT',
          failure_codes: ['CAPABILITY_NOT_IN_SNAPSHOT'],
        })
        continue
      }

      const identity = capabilityIdentity(
        resolved.fixture.capability_id,
        resolved.fixture.capability_version
      )
      const connectionId = input.connectionIdsByCapability?.[identity]
      const intent = {
        ...resolved.intent,
        ...(connectionId ? { connection_id: connectionId } : {}),
      }
      const bundle = buildVersionBundle({ snapshot, card, build })
      const result = await this.production.run({
        tenantId: input.tenantId,
        requestedBy: input.requestedBy ?? null,
        mode: input.mode,
        fixtureSource: {
          packKey: fixtures.pack.pack_key,
          packVersion: fixtures.pack.pack_version,
          packHash: fixtures.pack_hash,
          sourceRef: `fixture:${fixtures.pack.pack_key}#${resolved.fixture.fixture_key}@${resolved.fixture.fixture_version}`,
        },
        fixture: resolved.fixture,
        intent,
        versionBundle: bundle,
        idempotencyKey: safeIdempotencyKey(
          input.idempotencyKey,
          resolved.fixture.fixture_key,
          resolved.fixture.fixture_version
        ),
        evalName: `Wave 1 ${input.mode} ${resolved.fixture.fixture_key}`,
      })
      const summary: ToolBrokerWave1PromotionCaseSummary = {
        fixture_key: resolved.fixture.fixture_key,
        fixture_version: resolved.fixture.fixture_version,
        capability_id: resolved.fixture.capability_id,
        capability_version: resolved.fixture.capability_version,
        status: 'completed',
        eval_run_id: result.evalRun.id,
        broker_run_id: result.brokerRunId,
        verdict: result.evalRun.verdict ?? null,
        error_code: result.artifact.error?.code ?? null,
        failure_codes: boundedFailureCodes(result.caseResult?.failures_json),
      }
      cases.push(summary)
      completed.push({ summary, bundle })
    }

    const scorecards: ToolBrokerWave1PromotionRunOutput['scorecards'] = []
    if (input.createScorecards) {
      for (const item of completed) {
        if (item.summary.verdict !== 'passed' || !item.summary.eval_run_id) continue
        const scorecard = await this.evaluations.createCapabilityScorecard({
          tenantId: input.tenantId,
          capabilityId: item.summary.capability_id,
          capabilityVersion: item.summary.capability_version,
          minimumSampleSize: 1,
          minimumPassRate: 1,
          expectedVersionBundle: item.bundle,
          evalRunIds: [item.summary.eval_run_id],
          anchorEvalRunId: item.summary.eval_run_id,
          idempotencyKey: `wave1-scorecard:${createHash('sha256')
            .update(
              `${input.idempotencyKey}\u0000${item.summary.capability_id}\u0000${item.summary.capability_version}`
            )
            .digest('hex')}`,
        })
        scorecards.push({
          capability_id: item.summary.capability_id,
          capability_version: item.summary.capability_version,
          id: scorecard.id,
          status: scorecard.status,
        })
      }
    }

    return {
      pack_key: fixtures.pack.pack_key,
      pack_version: fixtures.pack.pack_version,
      pack_hash: fixtures.pack_hash,
      execution_pack_hash: fixtures.execution_pack_hash,
      capability_snapshot_id: snapshot.reference.id,
      mode: input.mode,
      cases,
      scorecards,
    }
  }

  private async runC12FixtureEvaluation(
    input: ToolBrokerWave1PromotionRunInput & {
      c12FixtureAnchor: { sessionId: string; sourceRunId: string }
    }
  ): Promise<ToolBrokerWave1PromotionRunOutput> {
    if (
      input.mode !== 'shadow' ||
      input.createScorecards ||
      input.fixtureKeys?.length ||
      (input.connectionIdsByCapability && Object.keys(input.connectionIdsByCapability).length > 0)
    ) {
      throw new Error('C12 fixture mode is exclusive and uses its fixed seven-case fixture set.')
    }
    const { sessionId, sourceRunId } = input.c12FixtureAnchor
    if (!sessionId.trim() || !sourceRunId.trim()) {
      throw new Error('C12 fixture mode requires an exact session and completed source-run ID.')
    }
    const anchor = await this.anchors.getAnchor({
      tenantId: input.tenantId,
      sessionId,
      sourceRunId,
    })
    if (!anchor) throw new Error('C12 runtime anchor was not found for this tenant/session/run.')
    const anchorStatus = resolveAtomicUnitChatCompactionRunStatus({
      run_id: sourceRunId,
      ...anchor,
    })
    if (anchorStatus !== 'completed') {
      throw new Error('C12 runtime anchor must be a completed run in the exact tenant/session.')
    }

    const build = this.loadBuildMetadata()
    assertImmutablePromotionBuildMetadata(build)
    const [fixtures, snapshot] = await Promise.all([
      this.loadFixtures(),
      this.graph.getCurrentSnapshot(input.tenantId),
    ])
    const { id: capabilityId, version: capabilityVersion } =
      TOOL_BROKER_C12_FIXTURE_POLICY.capability
    const owner = getToolBrokerCapabilityOwner(capabilityId, capabilityVersion)
    if (
      !owner ||
      owner.owner_module !==
        'apps/core/src/services/atomic-units/AtomicUnitAssertionDeltaCompactionService.ts' ||
      !owner.execution_entrypoints.includes('canonical-agent.chat-compactor') ||
      owner.governance !== 'rollout_gated' ||
      owner.authorization !== 'governed_rollout' ||
      owner.exposure !== 'runtime'
    ) {
      throw new Error('C12 fixture identity is not bound to its canonical runtime owner.')
    }
    const versionBundle = buildVersionBundle({
      snapshot,
      card: null,
      capabilityId,
      capabilityVersion,
      build,
    })
    const cases = createC12FixtureCases({
      baseFixture: fixtures.pack.fixtures[0],
      sessionId,
      sourceRunId,
    })
    const pack = {
      schema: 'sara.toolbroker.baseline-replay-pack.v1' as const,
      pack_key: 'au5-c12-fixtures',
      pack_version: '1.0.0',
      fixtures: cases.map((item) => item.fixture),
    }
    const packHash = hashToolBrokerBaselinePack(pack)
    const result = await this.production.runC12FixtureSet({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      fixtureSource: {
        packKey: pack.pack_key,
        packVersion: pack.pack_version,
        packHash,
        sourceRef:
          'apps/core/eval/toolbroker/ToolBrokerWave1PromotionRunner.ts#C12-fixture-signals',
      },
      versionBundle,
      idempotencyKey: input.idempotencyKey,
      cases,
    })
    return {
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      pack_hash: packHash,
      execution_pack_hash: fixtures.execution_pack_hash,
      capability_snapshot_id: snapshot.reference.id,
      mode: 'shadow',
      cases: result.runs.map((run, index) => ({
        fixture_key: cases[index].fixture.fixture_key,
        fixture_version: cases[index].fixture.fixture_version,
        capability_id: capabilityId,
        capability_version: capabilityVersion,
        status: run.evalRun.status === 'completed' ? 'completed' : 'blocked',
        eval_run_id: run.evalRun.id ?? null,
        broker_run_id: run.brokerRunId,
        verdict: run.evalRun.verdict ?? null,
        error_code: run.artifact.error?.code ?? null,
        failure_codes: boundedFailureCodes(run.caseResult?.failures_json),
      })),
      scorecards: [
        {
          capability_id: capabilityId,
          capability_version: capabilityVersion,
          id: result.scorecard.id,
          status: result.scorecard.status,
        },
      ],
      c12_fixture: {
        scope: 'fixture_only',
        live_workload_claim: false,
        execution_role: 'fixture',
        runtime_anchor_session_id: sessionId,
        runtime_anchor_source_run_id: sourceRunId,
        rollout_decision_revisions: result.report.cases.map((item) => ({
          case_key: item.case_key,
          revision: item.rollout_decision_revision,
        })),
        pack_hash: packHash,
        report_hash: result.report.artifact_hash,
        scorecard_id: result.scorecard.id,
        scorecard_status: result.scorecard.status,
        eval_run_ids: result.report.cases.map((item) => item.eval_run_id),
      },
    }
  }
}
