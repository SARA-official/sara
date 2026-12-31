import { createHash } from 'node:crypto'

import { getDatabase } from '../../src/config/database'
import { getRuntimeBuildMetadata } from '../../src/services/RuntimeInstanceHeartbeatService'
import {
  buildC0BaselineFixture,
  buildC0EvalArtifact,
  evaluateC0ResearchObservations,
  type C0ResearchObservation,
  type C0ResearchScorecard,
} from './C0ResearchEvaluationService'
import {
  hashC0ResearchFixturePack,
  loadC0ResearchFixturePack,
  type C0ResearchFixture,
  type C0ResearchFixturePack,
} from './C0ResearchFixtureRegistry'
import { ToolBrokerEvaluationService } from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import {
  assertImmutablePromotionBuildMetadata,
  type ToolBrokerRuntimeBuildMetadata,
} from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import {
  assertPassingC0OperationalEvidence,
  hashC0OperationalEvidence,
  hashC0OperationalEvidenceContract,
  type C0OperationalEvidence,
} from './C0OperationalEvidence'
import {
  toolBrokerEvalArtifactSchema,
  type ToolBrokerEvalArtifact,
  type ToolBrokerEvalMode,
  type ToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/types'

export interface ToolBrokerC0PromotionRunInput {
  tenantId: string
  idempotencyKey: string
  mode: Extract<ToolBrokerEvalMode, 'fixture' | 'shadow' | 'live_smoke'>
  observations: C0ResearchObservation[]
  fixtureKinds?: C0ResearchFixture['kind'][]
  capabilitySnapshotId?: string | null
  modelId?: string | null
  createScorecards?: boolean
  operationalEvidence?: C0OperationalEvidence | null
  expectedPackHash?: string | null
}

export interface ToolBrokerC0PromotionRunOutput {
  pack_key: string
  pack_version: string
  pack_hash: string
  operational_evidence_hash: string | null
  persistence_state: 'created' | 'reused' | 'mixed'
  scorecard: C0ResearchScorecard
  eval_runs: Array<{
    fixture_key: string
    capability_id: string
    capability_version: string
    eval_run_id: string
    verdict: string | null
    critical_regression: boolean
  }>
  capability_scorecards: Array<{
    capability_id: string
    capability_version: string
    scorecard_id: string
    status: string
  }>
}

type RuntimeBuildMetadata = ToolBrokerRuntimeBuildMetadata

type EvaluationStore = Pick<
  ToolBrokerEvaluationService,
  | 'registerFixtureMetadata'
  | 'createEvalRun'
  | 'startEvalRun'
  | 'completeEvalRun'
  | 'recordShadowDiff'
  | 'createCapabilityScorecard'
>

function capabilityForFixture(fixture: C0ResearchFixture): {
  id: string
  version: string
} {
  if (fixture.kind === 'opportunity') return { id: 'opportunity.research', version: '1.0.0' }
  if (fixture.kind === 'evidence_dossier_create') return { id: 'case.research', version: '1.0.0' }
  return { id: 'sara.chat.harness.reliability', version: '1.0.0' }
}

function versionBundle(input: {
  fixture: C0ResearchFixture
  packHash: string
  build: RuntimeBuildMetadata
  capabilitySnapshotId?: string | null
  modelId?: string | null
  operationalEvidenceContractHash?: string | null
}): ToolBrokerVersionBundle {
  const capability = capabilityForFixture(input.fixture)
  return {
    service_version: input.build.service_version,
    build_commit: input.build.build_commit,
    build_time: input.build.build_time,
    capability_snapshot_id: input.capabilitySnapshotId ?? null,
    capability_snapshot_hash: null,
    capability_id: capability.id,
    capability_version: capability.version,
    adapter_id: null,
    adapter_version: null,
    manifest_id: null,
    manifest_version: null,
    manifest_hash: null,
    normalized_schema_version: 'sara.toolbroker.c0-research-scorecard.v1',
    model_id: input.modelId ?? null,
    index_versions: {
      c0_research_fixture_pack: input.packHash,
      ...(input.operationalEvidenceContractHash
        ? { c0_operational_evidence_contract: input.operationalEvidenceContractHash }
        : {}),
    },
  }
}

export function assertC0PromotionBuildMetadata(
  build: RuntimeBuildMetadata = getRuntimeBuildMetadata()
): RuntimeBuildMetadata {
  return assertImmutablePromotionBuildMetadata(build)
}

function stableIdempotencyKey(namespace: string, fixture: C0ResearchFixture): string {
  return `c0:${createHash('sha256')
    .update(`${namespace}\u0000${fixture.fixture_key}\u0000${fixture.fixture_version}`)
    .digest('hex')}`
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

function stableC0Artifact(value: unknown): ToolBrokerEvalArtifact {
  const parsed = toolBrokerEvalArtifactSchema.parse(value)
  return {
    ...parsed,
    semantic_result_keys: [...parsed.semantic_result_keys].sort(),
    coverage: {
      ...parsed.coverage,
      limitations: [...parsed.coverage.limitations].sort(),
    },
    metrics: {
      ...parsed.metrics,
      wall_clock_ms: null,
    },
  }
}

export function assertC0RetryCompatibleArtifact(
  persisted: unknown,
  observed: ToolBrokerEvalArtifact
): ToolBrokerEvalArtifact {
  const stablePersisted = stableC0Artifact(persisted)
  const stableObserved = stableC0Artifact(observed)
  if (canonicalJson(stablePersisted) !== canonicalJson(stableObserved)) {
    throw new Error('Completed C0 evaluation differs from the current semantic observation.')
  }
  return toolBrokerEvalArtifactSchema.parse(persisted)
}

/**
 * Persists C0 observations through the canonical evaluation ledger. It never
 * executes product logic and never applies a rollout decision; callers must
 * supply observations captured from the production contract under test.
 */
export class ToolBrokerC0PromotionRunner {
  constructor(
    private readonly evaluations: EvaluationStore = new ToolBrokerEvaluationService(
      getDatabase() as any
    ),
    private readonly loadPack: () => Promise<{
      pack: C0ResearchFixturePack
      content_hash: string
    }> = loadC0ResearchFixturePack,
    private readonly loadBuildMetadata: () => RuntimeBuildMetadata = getRuntimeBuildMetadata
  ) {}

  async run(input: ToolBrokerC0PromotionRunInput): Promise<ToolBrokerC0PromotionRunOutput> {
    if (!input.tenantId.trim()) throw new Error('tenantId is required.')
    if (!input.idempotencyKey.trim()) throw new Error('idempotencyKey is required.')
    if (input.createScorecards && input.mode !== 'shadow') {
      throw new Error('Capability scorecards require shadow-mode C0 observations.')
    }
    const build = this.loadBuildMetadata()
    if (input.createScorecards) assertC0PromotionBuildMetadata(build)
    const operationalEvidence = input.createScorecards
      ? assertPassingC0OperationalEvidence(input.operationalEvidence)
      : input.operationalEvidence
        ? assertPassingC0OperationalEvidence(input.operationalEvidence)
        : null
    const operationalEvidenceHash = operationalEvidence
      ? hashC0OperationalEvidence(operationalEvidence)
      : null
    const operationalEvidenceContractHash = operationalEvidence
      ? hashC0OperationalEvidenceContract(operationalEvidence)
      : null
    const { pack, content_hash: packHash } = await this.loadPack()
    if (hashC0ResearchFixturePack(pack) !== packHash) {
      throw new Error('C0 research fixture pack changed during evaluation.')
    }
    if (input.expectedPackHash && input.expectedPackHash !== packHash) {
      throw new Error('C0 research fixture pack changed after closure preflight.')
    }
    const selectedKinds = new Set(input.fixtureKinds ?? [])
    const selectedFixtures =
      selectedKinds.size > 0
        ? pack.fixtures.filter((fixture) => selectedKinds.has(fixture.kind))
        : pack.fixtures
    if (selectedFixtures.length === 0) {
      throw new Error('The selected C0 fixture subset is empty.')
    }
    const scorecard = evaluateC0ResearchObservations({
      pack: { ...pack, fixtures: selectedFixtures },
      observations: input.observations,
    })
    const observations = new Map(
      input.observations.map((observation) => [
        `${observation.fixture_key}@${observation.fixture_version}`,
        observation,
      ])
    )
    const evalRuns: ToolBrokerC0PromotionRunOutput['eval_runs'] = []
    let createdRunCount = 0
    let reusedRunCount = 0
    const evalRunIdsByCapability = new Map<
      string,
      {
        capability_id: string
        capability_version: string
        ids: string[]
        bundle: ToolBrokerVersionBundle
      }
    >()

    for (const fixture of selectedFixtures) {
      const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
      const observation = observations.get(identity)
      if (!observation) throw new Error(`Missing C0 observation: ${identity}`)
      const baseline = buildC0BaselineFixture(fixture)
      const capability = capabilityForFixture(fixture)
      const bundle = versionBundle({
        fixture,
        packHash,
        build,
        capabilitySnapshotId: input.capabilitySnapshotId,
        modelId: input.modelId,
        operationalEvidenceContractHash,
      })
      const fixtureRow = await this.evaluations.registerFixtureMetadata({
        tenantId: input.tenantId,
        packKey: pack.pack_key,
        packVersion: pack.pack_version,
        packHash,
        sourceRef: `fixture:${pack.pack_key}#${identity}`,
        fixture: baseline,
      })
      const evalRun = await this.evaluations.createEvalRun({
        tenantId: input.tenantId,
        fixtureId: fixtureRow.id,
        idempotencyKey: stableIdempotencyKey(input.idempotencyKey, fixture),
        evalName: `C0 ${input.mode} ${fixture.fixture_key}`,
        mode: input.mode,
        capabilityId: capability.id,
        capabilityVersion: capability.version,
        versionBundle: bundle,
        thresholds: { wall_clock_ms_max: pack.promotion_policy.maximum_p95_wall_clock_ms },
      })
      if (evalRun.status === 'completed') {
        reusedRunCount += 1
      } else {
        createdRunCount += 1
        await this.evaluations.startEvalRun({ tenantId: input.tenantId, runId: evalRun.id })
      }
      const observedArtifact = buildC0EvalArtifact({ fixture, observation })
      const artifact =
        evalRun.status === 'completed'
          ? assertC0RetryCompatibleArtifact(evalRun.result_json, observedArtifact)
          : observedArtifact
      const completed = await this.evaluations.completeEvalRun({
        tenantId: input.tenantId,
        runId: evalRun.id,
        fixture: baseline,
        artifact,
      })
      const shadow =
        input.mode === 'shadow'
          ? await this.evaluations.recordShadowDiff({
              tenantId: input.tenantId,
              runId: evalRun.id,
              fixture: baseline,
              ...(evalRun.status === 'completed' ? {} : { artifact }),
            })
          : null
      evalRuns.push({
        fixture_key: fixture.fixture_key,
        capability_id: capability.id,
        capability_version: capability.version,
        eval_run_id: evalRun.id,
        verdict: completed.verdict ?? null,
        critical_regression: Boolean(
          completed.case_result?.critical_regression || shadow?.critical_regression
        ),
      })
      if (fixture.kind !== 'harness') {
        const capabilityKey = `${capability.id}@${capability.version}`
        const group = evalRunIdsByCapability.get(capabilityKey) ?? {
          capability_id: capability.id,
          capability_version: capability.version,
          ids: [],
          bundle,
        }
        group.ids.push(evalRun.id)
        evalRunIdsByCapability.set(capabilityKey, group)
      }
    }

    const capabilityScorecards: ToolBrokerC0PromotionRunOutput['capability_scorecards'] = []
    if (input.createScorecards) {
      for (const group of evalRunIdsByCapability.values()) {
        const persisted = await this.evaluations.createCapabilityScorecard({
          tenantId: input.tenantId,
          capabilityId: group.capability_id,
          capabilityVersion: group.capability_version,
          minimumSampleSize: group.ids.length,
          minimumPassRate: 1,
          maximumP95WallClockMs: pack.promotion_policy.maximum_p95_wall_clock_ms,
          expectedVersionBundle: group.bundle,
          evalRunIds: group.ids,
          anchorEvalRunId: group.ids[0] ?? null,
          idempotencyKey: `c0-scorecard:${createHash('sha256')
            .update(
              `${input.idempotencyKey}\u0000${group.capability_id}\u0000${group.capability_version}`
            )
            .digest('hex')}`,
        })
        capabilityScorecards.push({
          capability_id: group.capability_id,
          capability_version: group.capability_version,
          scorecard_id: persisted.id,
          status: persisted.status,
        })
      }
    }

    return {
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      pack_hash: packHash,
      operational_evidence_hash: operationalEvidenceHash,
      persistence_state:
        createdRunCount === 0 ? 'reused' : reusedRunCount === 0 ? 'created' : 'mixed',
      scorecard,
      eval_runs: evalRuns,
      capability_scorecards: capabilityScorecards,
    }
  }
}
