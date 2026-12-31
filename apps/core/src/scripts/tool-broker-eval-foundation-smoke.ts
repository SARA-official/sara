import { randomUUID } from 'node:crypto'

import pg from 'pg'

import { closeDatabase, getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  hashToolBrokerBaselinePack,
  loadToolBrokerBaselinePack,
} from '../toolbroker/rollout/BaselineReplayRegistry'
import {
  ToolBrokerEvaluationService,
  hashToolBrokerVersionBundle,
} from '../toolbroker/rollout/ToolBrokerEvaluationService'
import { ToolBrokerRolloutService } from '../toolbroker/rollout/ToolBrokerRolloutService'
import {
  TOOL_BROKER_BASELINE_PACK_SCHEMA,
  type ToolBrokerBaselinePack,
  type ToolBrokerVersionBundle,
} from '../toolbroker/rollout/types'

const capabilityId = 'fixture.wave0.canary'
const capabilityVersion = '1.0.0'

async function buildSyntheticPack(): Promise<ToolBrokerBaselinePack> {
  const { pack: canonicalPack } = await loadToolBrokerBaselinePack()
  const fixture = structuredClone(canonicalPack.fixtures[0])
  fixture.fixture_key = 'wave0-eval-rollout-canary'
  fixture.fixture_version = '1.0.0'
  fixture.scenario_class = 'synthetic_eval_rollout_canary'
  fixture.capability_id = capabilityId
  fixture.capability_version = capabilityVersion
  fixture.request_summary = 'Validate the synthetic evaluation and rollout lifecycle.'
  fixture.replay_snapshot.surface = 'api'
  fixture.replay_snapshot.transcript = [
    { role: 'user', content: 'Run the synthetic Tool Broker rollout canary.' },
  ]
  fixture.replay_snapshot.tool_scope = ['fixture_tool']
  fixture.replay_snapshot.deterministic_inputs = [
    {
      input_ref: 'fixture:wave0-canary',
      input_hash: 'a'.repeat(64),
      result_artifact_ref: 'fixture:baseline',
    },
  ]
  fixture.baseline.selected = {
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    provider: 'fixture',
    adapter_id: 'fixture.wave0.adapter',
    adapter_version: '1.0.0',
  }
  fixture.provenance = {
    source: 'synthetic_redacted',
    captured_at: new Date().toISOString(),
    mutable_history_dependency: false,
  }

  return {
    schema: TOOL_BROKER_BASELINE_PACK_SCHEMA,
    pack_key: 'tool-broker-wave0-live-smoke',
    pack_version: '1.0.0',
    fixtures: [fixture],
  }
}

function versionBundle(): ToolBrokerVersionBundle {
  return {
    service_version: '1.0.0',
    build_commit: 'wave0-canary-build',
    build_time: new Date().toISOString(),
    capability_snapshot_id: null,
    capability_snapshot_hash: null,
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    adapter_id: 'fixture.wave0.adapter',
    adapter_version: '1.0.0',
    manifest_id: 'fixture.wave0.adapter@1.0.0',
    manifest_version: '1.0.0',
    manifest_hash: '0'.repeat(64),
    normalized_schema_version: 'fixture.wave0.normalized.v1',
    model_id: null,
    index_versions: { fixture: '1.0.0' },
  }
}

async function main(): Promise<void> {
  const adminConnectionString =
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  const adminPool = new pg.Pool({ connectionString: adminConnectionString, max: 1 })
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const userId = randomUUID()
  const runNonce = randomUUID()

  try {
    await adminPool.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)', [
      tenantA,
      `tool-broker-canary-a-${runNonce.slice(0, 8)}`,
      tenantB,
      `tool-broker-canary-b-${runNonce.slice(0, 8)}`,
    ])

    const output = await runWithDatabaseTenantContext(
      {
        tenantId: tenantA,
        userId,
        tenantRole: 'admin',
        isPlatformAdmin: false,
      },
      async () => {
        const db = getDatabase() as any
        const evaluation = new ToolBrokerEvaluationService(db)
        const rollout = new ToolBrokerRolloutService(db)
        const pack = await buildSyntheticPack()
        const fixture = pack.fixtures[0]
        const packHash = hashToolBrokerBaselinePack(pack)
        const [fixtureRow] = await evaluation.registerBaselinePackMetadata({
          tenantId: tenantA,
          sourceRef: 'fixture:tool-broker-wave0-live-smoke',
          pack,
          contentHash: packHash,
        })
        const bundle = versionBundle()
        const run = await evaluation.createEvalRun({
          tenantId: tenantA,
          fixtureId: fixtureRow.id,
          idempotencyKey: `wave0-canary-run:${runNonce}`,
          evalName: 'Wave 0 synthetic rollout canary',
          mode: 'shadow',
          capabilityId,
          capabilityVersion,
          versionBundle: bundle,
        })
        await evaluation.startEvalRun({ tenantId: tenantA, runId: run.id })
        const completed = await evaluation.completeEvalRun({
          tenantId: tenantA,
          runId: run.id,
          fixture,
          artifact: fixture.baseline,
        })
        const shadow = await evaluation.recordShadowDiff({
          tenantId: tenantA,
          runId: run.id,
          fixture,
          artifact: fixture.baseline,
        })
        const scorecard = await evaluation.createCapabilityScorecard({
          tenantId: tenantA,
          capabilityId,
          capabilityVersion,
          minimumSampleSize: 1,
          minimumPassRate: 1,
          expectedVersionBundleHash: hashToolBrokerVersionBundle(bundle),
          evalRunIds: [run.id],
          anchorEvalRunId: run.id,
          idempotencyKey: `wave0-canary-scorecard:${runNonce}`,
        })
        const rejectedWithoutScorecard = await rollout.requestDecision({
          tenantId: tenantA,
          capabilityId,
          capabilityVersion,
          idempotencyKey: `wave0-canary-rejected:${runNonce}`,
          toStage: 'canary',
          reason: 'Verify that executable rollout is scorecard-gated.',
          executionRole: 'fixture',
        })
        const shadowDecision = await rollout.requestDecision({
          tenantId: tenantA,
          capabilityId,
          capabilityVersion,
          idempotencyKey: `wave0-canary-shadow:${runNonce}`,
          toStage: 'shadow',
          reason: 'Start synthetic evaluation-only rollout.',
          executionRole: 'fixture',
        })
        const canaryDecision = await rollout.requestDecision({
          tenantId: tenantA,
          capabilityId,
          capabilityVersion,
          idempotencyKey: `wave0-canary-promote:${runNonce}`,
          toStage: 'canary',
          reason: 'Promote the synthetic capability using its passing exact-version scorecard.',
          scorecardId: scorecard.id,
          executionRole: 'fixture',
        })
        if (canaryDecision.decision.decision !== 'applied') {
          throw new Error(
            `Synthetic canary promotion was rejected: ${JSON.stringify(canaryDecision)}`
          )
        }
        await rollout.assertExecutionAllowed(tenantA, capabilityId, capabilityVersion, {
          executionRole: 'fixture',
        })
        const disabledDecision = await rollout.requestDecision({
          tenantId: tenantA,
          capabilityId,
          capabilityVersion,
          idempotencyKey: `wave0-canary-disable:${runNonce}`,
          toStage: 'disabled',
          reason: 'Verify the synthetic emergency-disable boundary.',
          emergencyDisabled: true,
          executionRole: 'fixture',
        })
        let disabledBlocked = false
        try {
          await rollout.assertExecutionAllowed(tenantA, capabilityId, capabilityVersion, {
            executionRole: 'fixture',
          })
        } catch {
          disabledBlocked = true
        }

        const crossTenantVisible = await runWithDatabaseTenantContext(
          {
            tenantId: tenantB,
            userId,
            tenantRole: 'admin',
            isPlatformAdmin: false,
          },
          () => evaluation.getFixture(tenantB, fixtureRow.id)
        )

        return {
          fixture_id: fixtureRow.id,
          eval_run_id: run.id,
          eval_status: completed.status,
          eval_verdict: completed.verdict,
          shadow_verdict: shadow.verdict,
          scorecard_status: scorecard.status,
          rejected_without_scorecard: rejectedWithoutScorecard.decision.decision === 'rejected',
          shadow_stage: shadowDecision.effective.stage,
          canary_stage: canaryDecision.effective.stage,
          emergency_stage: disabledDecision.effective.stage,
          emergency_blocked: disabledBlocked,
          cross_tenant_visible: Boolean(crossTenantVisible),
        }
      }
    )

    const passed =
      output.eval_status === 'completed' &&
      output.eval_verdict === 'passed' &&
      output.shadow_verdict === 'equivalent' &&
      output.scorecard_status === 'passed' &&
      output.rejected_without_scorecard &&
      output.shadow_stage === 'shadow' &&
      output.canary_stage === 'canary' &&
      output.emergency_stage === 'disabled' &&
      output.emergency_blocked &&
      !output.cross_tenant_visible

    console.log(JSON.stringify({ status: passed ? 'passed' : 'failed', ...output }, null, 2))
    if (!passed) process.exitCode = 1
  } finally {
    await adminPool.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
      [tenantA, tenantB],
    ])
    await closeDatabase()
    await adminPool.end()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
