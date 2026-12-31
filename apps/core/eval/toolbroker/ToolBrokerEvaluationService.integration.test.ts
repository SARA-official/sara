import { randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql as evalMigrationSql } from '../../../../database/archive/core-ts-chain-2026-05/migrations/20260710_tool_broker_eval_foundation_v1'
import { migrationSql as evalArtifactMigrationSql } from '../../../../database/archive/core-ts-chain-2026-05/migrations/20260713_tool_broker_evaluation_artifacts_v1'
import { migrationSql as brokerMigrationSql } from '../../../../database/archive/core-ts-chain-2026-05/migrations/20260709_tool_broker_foundation_v1'
import { hashToolBrokerBaselinePack, loadToolBrokerBaselinePack } from '../../src/toolbroker/rollout/BaselineReplayRegistry'
import {
  ToolBrokerEvaluationService,
  TOOL_BROKER_BASELINE_LOCK_SCHEMA,
  hashToolBrokerEvalArtifact,
  reproduceToolBrokerScorecard,
  hashToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import { ToolBrokerProductionEvalRunner } from './ToolBrokerProductionEvalRunner'
import { AtomicUnitAssertionDeltaCompactionService } from '../../src/services/atomic-units/AtomicUnitAssertionDeltaCompactionService'
import { AtomicUnitChatCompactionHost } from '../../src/services/atomic-units/AtomicUnitChatCompactionHost'
import { AtomicUnitRolloutService } from '../../src/services/atomic-units/AtomicUnitRolloutService'
import { createAtomicUnitAu5RoutingService } from '../../src/services/atomic-units/AtomicUnitAu5Routing'
import { createToolBrokerC12FixtureReport } from '../../src/toolbroker/rollout/ToolBrokerRepresentativeSuite'
import { getRuntimeBuildMetadata } from '../../src/services/RuntimeInstanceHeartbeatService'
import type {
  ToolBrokerBaselineFixture,
  ToolBrokerBaselinePack,
  ToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/types'

const tenantA = randomUUID()
const tenantB = randomUUID()
const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient
let db: Kysely<any>
let service: ToolBrokerEvaluationService
let pack: ToolBrokerBaselinePack
let fixture: ToolBrokerBaselineFixture

function bundle(): ToolBrokerVersionBundle {
  return {
    service_version: '1.0.0',
    build_commit: '0123456789abcdef',
    build_time: '2026-07-10T10:00:00.000Z',
    capability_snapshot_id: null,
    capability_id: fixture.capability_id,
    capability_version: '1.0.0',
    adapter_id: 'moco.invoice.latest_n',
    adapter_version: '1.0.0',
    normalized_schema_version: 'invoice.preview.v1',
    model_id: null,
    index_versions: { provider_schema: 'moco-v1' },
  }
}

async function registerFixture() {
  return service.registerFixtureMetadata({
    tenantId: tenantA,
    packKey: pack.pack_key,
    packVersion: pack.pack_version,
    packHash: hashToolBrokerBaselinePack(pack),
    sourceRef: 'apps/core/eval/toolbroker/fixtures/tool-broker-baseline.v1.json#latest-moco',
    fixture,
  })
}

describe('ToolBrokerEvaluationService PostgreSQL persistence', () => {
  beforeAll(async () => {
    client = await adminPool.connect()
    await client.query('BEGIN')
    await client.query(brokerMigrationSql)
    await client.query(evalMigrationSql)
    await client.query(evalArtifactMigrationSql)

    const driverClient = {
      query: (...args: any[]) => (client.query as any)(...args),
      release: () => undefined,
    }
    const singleClientPool = {
      connect: async () => driverClient,
      end: async () => undefined,
    }
    db = new Kysely<any>({
      dialect: new PostgresDialect({ pool: singleClientPool as unknown as pg.Pool }),
    })
    const transactionalDb = new Proxy(db as any, {
      get(target, property) {
        if (property === 'isTransaction') return true
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    service = new ToolBrokerEvaluationService(transactionalDb)
    ;({ pack } = await loadToolBrokerBaselinePack())
    fixture = pack.fixtures[0]

    await client.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)`, [
      tenantA,
      `tool-broker-eval-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `tool-broker-eval-b-${tenantB.slice(0, 8)}`,
    ])
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    if (db) await db.destroy()
    await adminPool.end()
  }, 30_000)

  it('registers fixture metadata idempotently and requires a version bump on hash conflict', async () => {
    const registered = await registerFixture()
    const duplicate = await registerFixture()

    expect(duplicate.id).toBe(registered.id)
    expect(duplicate.fixture_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(duplicate.pack_hash).toBe(hashToolBrokerBaselinePack(pack))
    expect(duplicate.lock_schema_version).toBe(TOOL_BROKER_BASELINE_LOCK_SCHEMA)
    expect(duplicate.metadata_json).toMatchObject({
      mutable_history_dependency: false,
      fixture_mode: fixture.mode,
    })

    const changed = structuredClone(fixture)
    changed.request_summary = 'Changed fixture content under the same immutable version.'
    await expect(
      service.registerFixtureMetadata({
        tenantId: tenantA,
        packKey: pack.pack_key,
        packVersion: pack.pack_version,
        packHash: hashToolBrokerBaselinePack(pack),
        sourceRef:
          'apps/core/eval/toolbroker/fixtures/tool-broker-baseline.v1.json#latest-moco',
        fixture: changed,
      })
    ).rejects.toMatchObject({ code: 'FIXTURE_VERSION_CONFLICT' })

    changed.fixture_version = '1.0.1'
    const bumpedPack = structuredClone(pack)
    bumpedPack.pack_version = '1.0.1'
    bumpedPack.fixtures[0] = changed
    const versionBump = await service.registerFixtureMetadata({
      tenantId: tenantA,
      packKey: bumpedPack.pack_key,
      packVersion: bumpedPack.pack_version,
      packHash: hashToolBrokerBaselinePack(bumpedPack),
      sourceRef:
        'apps/core/eval/toolbroker/fixtures/tool-broker-baseline.v1.json#latest-moco-v1.0.1',
      fixture: changed,
    })
    expect(versionBump.id).not.toBe(registered.id)

    expect(await service.getFixture(tenantB, registered.id)).toBeUndefined()
    expect(await service.listFixtures({ tenantId: tenantA })).toHaveLength(2)
  })

  it('persists one idempotent lifecycle, bounded shadow diff, and passing scorecard', async () => {
    const registered = await registerFixture()
    const versionBundle = bundle()
    const createInput = {
      tenantId: tenantA,
      fixtureId: registered.id,
      idempotencyKey: `shadow-${randomUUID()}`,
      evalName: 'moco-latest-n-shadow',
      mode: 'shadow' as const,
      capabilityId: fixture.capability_id,
      capabilityVersion: versionBundle.capability_version,
      versionBundle,
      thresholds: { wall_clock_ms_max: 1_000 },
    }
    const created = await service.createEvalRun(createInput)
    const duplicate = await service.createEvalRun(createInput)
    expect(duplicate.id).toBe(created.id)

    await expect(
      service.createEvalRun({ ...createInput, evalName: 'different-eval-name' })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

    const started = await service.startEvalRun({ tenantId: tenantA, runId: created.id })
    const startedAgain = await service.startEvalRun({ tenantId: tenantA, runId: created.id })
    expect(started.status).toBe('running')
    expect(startedAgain.id).toBe(started.id)

    await expect(
      service.completeEvalRun({
        tenantId: tenantA,
        runId: created.id,
        fixture,
        artifact: {
          ...structuredClone(fixture.baseline),
          raw_result: { provider_rows: ['must-not-persist'] },
        } as any,
      })
    ).rejects.toThrow()
    expect((await service.getEvalRun(tenantA, created.id))?.status).toBe('running')

    const artifact = structuredClone(fixture.baseline)
    artifact.metrics.wall_clock_ms = 25
    const completed = await service.completeEvalRun({
      tenantId: tenantA,
      runId: created.id,
      fixture,
      artifact,
    })
    const completedAgain = await service.completeEvalRun({
      tenantId: tenantA,
      runId: created.id,
      fixture,
      artifact,
    })
    expect(completed).toMatchObject({ status: 'completed', verdict: 'passed' })
    expect(completed.result_json).toEqual(artifact)
    expect(completed.case_result).toMatchObject({
      case_key: fixture.fixture_key,
      case_version: fixture.fixture_version,
      artifact_schema_version: artifact.schema,
      artifact_json: artifact,
      verdict: 'passed',
      critical_regression: false,
    })
    expect(completed.case_result.result_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(completedAgain.id).toBe(completed.id)

    const shadow = await service.recordShadowDiff({
      tenantId: tenantA,
      runId: created.id,
      fixture,
    })
    const shadowAgain = await service.recordShadowDiff({
      tenantId: tenantA,
      runId: created.id,
      fixture,
      artifact,
    })
    expect(shadow).toMatchObject({
      case_result_id: completed.case_result.id,
      verdict: 'equivalent',
      critical_regression: false,
    })
    expect(shadow.diff_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(shadowAgain.id).toBe(shadow.id)

    const scorecardInput = {
      tenantId: tenantA,
      capabilityId: fixture.capability_id,
      capabilityVersion: versionBundle.capability_version,
      idempotencyKey: 'moco-latest-scorecard-v1',
      minimumSampleSize: 1,
      minimumPassRate: 1,
      maximumP95WallClockMs: 100,
      expectedVersionBundleHash: hashToolBrokerVersionBundle(versionBundle),
      evalRunIds: [created.id],
    }
    const scorecard = await service.createCapabilityScorecard(scorecardInput)
    const scorecardAgain = await service.createCapabilityScorecard(scorecardInput)
    expect(scorecard).toMatchObject({ status: 'passed', sample_size: 1, failures: [] })
    expect(scorecard.idempotency_key).toBe('moco-latest-scorecard-v1')
    expect(scorecard.scorecard_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(scorecard.scorecard.passed).toBe(true)
    expect(scorecardAgain.id).toBe(scorecard.id)

    const evaluationArtifactInput = {
      tenantId: tenantA,
      capabilityId: fixture.capability_id,
      capabilityVersion: versionBundle.capability_version,
      evalRunId: created.id,
      scorecardId: scorecard.id,
      artifactKind: 'au3_report',
      schemaVersion: 'sara.atomic-units.au3-report.v1',
      idempotencyKey: `au3-report:${scorecard.id}`,
      artifact: {
        schema: 'sara.atomic-units.au3-report.v1',
        source_hash: 'a'.repeat(64),
        passed: true,
      },
      provenance: {
        build_commit: versionBundle.build_commit,
        scorecard_hash: scorecard.scorecard_hash,
      },
    }
    const evaluationArtifact = await service.persistEvaluationArtifact(evaluationArtifactInput)
    const repeatedArtifact = await service.persistEvaluationArtifact(evaluationArtifactInput)
    expect(repeatedArtifact.id).toBe(evaluationArtifact.id)
    expect(evaluationArtifact.artifact_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(
      await service.listEvaluationArtifacts({
        tenantId: tenantA,
        capabilityId: fixture.capability_id,
        scorecardId: scorecard.id,
      })
    ).toHaveLength(1)
    await expect(
      service.persistEvaluationArtifact({
        ...evaluationArtifactInput,
        artifact: { ...evaluationArtifactInput.artifact, passed: false },
      })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    await expect(
      service.createCapabilityScorecard({
        ...scorecardInput,
        maximumP95WallClockMs: 20,
      })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

    expect(await service.getEvalRun(tenantB, created.id)).toBeUndefined()
    expect(await service.getCaseResult(tenantB, completed.case_result.id)).toBeUndefined()
    expect(await service.getShadowDiff(tenantB, created.id)).toBeUndefined()
    expect(await service.getCapabilityScorecard(tenantB, scorecard.id)).toBeUndefined()
    expect(
      await service.listEvalRuns({ tenantId: tenantA, capabilityId: fixture.capability_id })
    ).toHaveLength(1)
    expect(
      await service.listShadowDiffs({ tenantId: tenantA, capabilityId: fixture.capability_id })
    ).toHaveLength(1)
    expect(
      await service.listCaseResults({ tenantId: tenantA, capabilityId: fixture.capability_id })
    ).toHaveLength(1)
    expect(
      await service.listCapabilityScorecards({
        tenantId: tenantA,
        capabilityId: fixture.capability_id,
      })
    ).toHaveLength(1)
  })

  it('stores only a bounded redacted error when an eval execution fails', async () => {
    const registered = await registerFixture()
    const created = await service.createEvalRun({
      tenantId: tenantA,
      fixtureId: registered.id,
      idempotencyKey: `failure-${randomUUID()}`,
      evalName: 'safe-error-persistence',
      mode: 'replay',
      capabilityId: fixture.capability_id,
      capabilityVersion: '1.0.0',
      versionBundle: bundle(),
    })
    const failed = await service.failEvalRun({
      tenantId: tenantA,
      runId: created.id,
      error: {
        code: 'PROVIDER_ERROR',
        message: 'provider rejected api_key=super-secret-value-123456',
        retryable: false,
      },
    })

    expect(failed).toMatchObject({ status: 'failed', verdict: 'failed' })
    expect(JSON.stringify(failed.error_json)).not.toContain('super-secret-value')
    expect(failed.error_json.message).toContain('[redacted]')
  })

  it('executes and persists the complete C12 fixture set through the canonical compactor and scorecard lifecycle', async () => {
    const agentId = randomUUID()
    await client.query(
      `INSERT INTO public.agent (id, name, role, tenant_id, agent_key, display_name)
       VALUES ($1, $2, 'executive', $3, $4, $2)`,
      [agentId, `c12-fixture-${agentId.slice(0, 8)}`, tenantA, `c12-${agentId}`]
    )
    const caseKeys = [
      'correction',
      'decision',
      'failure',
      'cancellation',
      'open-loop',
      'policy',
      'coverage',
    ] as const
    const sessions: Array<{ sessionId: string; runId: string; sourceRunId: string }> = []
    for (let index = 0; index < caseKeys.length; index += 1) {
      const sessionId = randomUUID()
      const runId = randomUUID()
      await client.query(
        `INSERT INTO public.agent_session
          (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id, status)
         VALUES ($1, $2, 'fixture', 'fixture', $3, $4, 'completed')`,
        [sessionId, tenantA, randomUUID(), agentId]
      )
      await client.query(
        `INSERT INTO public.agent_session_run
          (id, session_id, tenant_id, decision_state_after, stop_reason, finished_at)
         VALUES ($1, $2, $3, 'done_candidate', 'completed', now())`,
        [runId, sessionId, tenantA]
      )
      sessions.push({ sessionId, runId, sourceRunId: runId })
    }

    const rollout = new AtomicUnitRolloutService({
      async findEffectiveDecision(key) {
        if (
          key.tenant_id !== tenantA ||
          key.capability_id !== 'atomic-units.chat-assertion-delta-compaction' ||
          key.capability_version !== '1.0.0'
        ) {
          return null
        }
        return {
          tenant_id: tenantA,
          capability_id: key.capability_id,
          capability_version: key.capability_version,
          decision_id: 'fixture-decision-c12',
          decision_revision: 'fixture-revision-1',
          stage: 'shadow',
          governed: true,
          active: true,
          emergency_disabled: false,
          reason: 'isolated test fixture grants fixture evaluation only',
          scorecard_id: null,
          scorecard_input_hash: null,
        }
      },
    })
    const routeResolver = createAtomicUnitAu5RoutingService(rollout)
    const fixtureRoute = await routeResolver.resolve({
      tenant_id: tenantA,
      cohort: 'control',
      cell_id: 'au5.c12.chat-compaction.v1',
    })
    expect(fixtureRoute).toMatchObject({
      primary_read: 'legacy',
      rollout: {
        stage: 'shadow',
        shadow_evaluation_enabled: true,
        fixture_evaluation_enabled: false,
        consumer_read_enabled: false,
      },
    })
    const compaction = new AtomicUnitAssertionDeltaCompactionService(routeResolver as any)
    const host = new AtomicUnitChatCompactionHost(db)
    const cases = caseKeys.map((caseKey, index) => {
      const signal = {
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
          run_ref: `fixture-run:${index}`,
          run_status: 'failed',
          output_state: 'eligible',
        },
        cancellation: {
          kind: 'run_cancellation',
          source_role: 'system',
          exact_text: 'The run was cancelled.',
          run_ref: `fixture-run:${index}`,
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
      }[caseKey] as any
      const base = structuredClone(fixture)
      base.fixture_key = `au5-c12-${caseKey}`
      base.fixture_version = '1.0.0'
      base.capability_id = 'atomic-units.chat-assertion-delta-compaction'
      base.capability_version = '1.0.0'
      base.mode = 'fixture'
      base.baseline.selected = {
        capability_id: base.capability_id,
        capability_version: base.capability_version,
        provider: null,
        adapter_id: null,
        adapter_version: null,
      }
      base.baseline.semantic_result_keys = [`c12_case:${caseKey}`]
      base.baseline.coverage = {
        status: 'unknown',
        limitations: ['Fixture-only compaction evidence.'],
      }
      base.baseline.policy = { decision: 'atomic_compaction', mutation_allowed: false }
      base.baseline.error = null
      base.baseline.checks = {
        bounded_result_contract_preserved: true,
        tenant_isolation_preserved: true,
        c12_required_delta_preserved: true,
        c12_no_stale_route_fallback: true,
      }
      base.baseline.metrics = {
        wall_clock_ms: null,
        tool_call_count: 1,
        provider_call_count: 0,
        input_tokens: null,
        output_tokens: null,
      }
      base.target_assertions.required_semantic_keys = [`c12_case:${caseKey}`]
      base.target_assertions.forbidden_error_codes = ['C12_FIXTURE_ASSERTION_FAILED']
      base.target_assertions.known_gaps = []
      base.provenance.source = 'synthetic_redacted'
      base.provenance.captured_at = new Date().toISOString()
      return {
        caseKey,
        fixture: base,
        ...sessions[index],
        messages: [],
        typedDeltas: [signal],
        activeObjectRefs: [],
        ...(caseKey === 'coverage'
          ? { expectedCoverage: signal.coverage }
          : { expectedText: signal.exact_text }),
      }
    })
    const c12Pack = {
      schema: 'sara.toolbroker.baseline-replay-pack.v1' as const,
      pack_key: 'au5-c12-fixtures',
      pack_version: '1.0.0',
      fixtures: cases.map((item) => item.fixture),
    }
    const c12Bundle: ToolBrokerVersionBundle = {
      ...bundle(),
      service_version: getRuntimeBuildMetadata().service_version,
      build_commit: getRuntimeBuildMetadata().build_commit,
      build_time: getRuntimeBuildMetadata().build_time,
      capability_id: 'atomic-units.chat-assertion-delta-compaction',
      capability_version: '1.0.0',
      adapter_id: null,
      adapter_version: null,
    }
    const runner = new ToolBrokerProductionEvalRunner(service, undefined, compaction, host)
    const result = await runner.runC12FixtureSet({
      tenantId: tenantA,
      fixtureSource: {
        packKey: c12Pack.pack_key,
        packVersion: c12Pack.pack_version,
        packHash: hashToolBrokerBaselinePack(c12Pack),
        sourceRef: 'docs/plans/atomic-units/AU05-retrieval-and-chat-context.md#AU5.compaction',
      },
      versionBundle: c12Bundle,
      idempotencyKey: `au5-c12-${randomUUID()}`,
      cases,
    })

    await expect(
      runner.runC12FixtureSet({
        tenantId: tenantA,
        fixtureSource: {
          packKey: c12Pack.pack_key,
          packVersion: c12Pack.pack_version,
          packHash: hashToolBrokerBaselinePack(c12Pack),
          sourceRef: 'docs/plans/atomic-units/AU05-retrieval-and-chat-context.md#AU5.compaction',
        },
        versionBundle: c12Bundle,
        idempotencyKey: `au5-c12-incomplete-${randomUUID()}`,
        cases: cases.slice(1),
      })
    ).rejects.toThrow('complete seven-case set')

    expect(result.runs).toHaveLength(7)
    expect(result.report).toMatchObject({
      execution_role: 'fixture',
      scope: 'fixture_only',
      live_workload_claim: false,
      passed: true,
    })
    expect(result.report.cases).toHaveLength(7)
    expect(result.report.cases.every((item) => item.rollout_stage === 'shadow')).toBe(true)
    expect(
      result.report.cases.every((item) => item.rollout_decision_revision === 'fixture-revision-1')
    ).toBe(true)
    expect(result.scorecard).toMatchObject({ status: 'passed', sample_size: 7 })
    expect(result.scorecard.evaluation_artifacts).toHaveLength(2)
    const persisted = await service.listEvaluationArtifacts({
      tenantId: tenantA,
      capabilityId: c12Bundle.capability_id,
      capabilityVersion: c12Bundle.capability_version,
      scorecardId: result.scorecard.id,
    })
    expect(persisted.map((item: any) => item.artifact_kind).sort()).toEqual([
      'representative_suite',
      'scorecard_reproduction',
    ])
    const reproduction = persisted.find(
      (item: any) => item.artifact_kind === 'scorecard_reproduction'
    )
    expect(reproduceToolBrokerScorecard(reproduction.artifact_json)).toMatchObject({
      status: 'passed',
    })
    expect(result.report.cases.map((item) => item.eval_run_id).sort()).toEqual(
      result.scorecard.evaluation_artifacts.find(
        (item: any) => item.artifact_kind === 'scorecard_reproduction'
      )?.provenance_json.eval_run_ids
    )
    expect(
      result.runs.every((item) => hashToolBrokerEvalArtifact(item.artifact).length === 64)
    ).toBe(true)

    const reportInput = Object.fromEntries(
      Object.entries(result.report).filter(
        ([key]) => !['schema', 'artifact_hash', 'policy_hash', 'passed'].includes(key)
      )
    ) as Parameters<typeof createToolBrokerC12FixtureReport>[0]
    const sourceMismatch = createToolBrokerC12FixtureReport({
      ...reportInput,
      source_hash: 'b'.repeat(64),
    })
    await expect(
      service.createCapabilityScorecard({
        tenantId: tenantA,
        capabilityId: c12Bundle.capability_id,
        capabilityVersion: c12Bundle.capability_version,
        minimumSampleSize: 7,
        minimumPassRate: 1,
        expectedVersionBundle: c12Bundle,
        evalRunIds: result.report.cases.map((item) => item.eval_run_id),
        idempotencyKey: `c12-source-mismatch-${randomUUID()}`,
        c12FixtureEvidence: sourceMismatch,
      })
    ).rejects.toThrow('immutable source/build provenance')
    await expect(
      service.createCapabilityScorecard({
        tenantId: tenantB,
        capabilityId: c12Bundle.capability_id,
        capabilityVersion: c12Bundle.capability_version,
        minimumSampleSize: 7,
        minimumPassRate: 1,
        expectedVersionBundle: c12Bundle,
        evalRunIds: result.report.cases.map((item) => item.eval_run_id),
        idempotencyKey: `c12-cross-tenant-${randomUUID()}`,
        c12FixtureEvidence: result.report,
      })
    ).rejects.toThrow('exact selected evaluation run set')
  })
})
