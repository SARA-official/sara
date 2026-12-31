import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import dotenv from 'dotenv'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function listEnv(name: string): string[] {
  return Array.from(
    new Set(
      requiredEnv(name)
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    )
  )
}

function configureBuildManifest(): void {
  if (process.env.SARA_BUILD_METADATA_PATH?.trim()) return
  const candidate = resolve(process.cwd(), 'dist/runtime-build-metadata.json')
  if (existsSync(candidate)) process.env.SARA_BUILD_METADATA_PATH = candidate
}

async function main(): Promise<void> {
  if (process.argv[2] !== '--confirm-create-scorecard') {
    throw new Error('Explicit --confirm-create-scorecard is required.')
  }
  configureBuildManifest()
  const [
    { closeDatabase, getDatabase },
    { closeRedisConnection },
    { runWithDatabaseTenantContext },
    { ToolBrokerEvaluationService, normalizeToolBrokerVersionBundle, reproduceToolBrokerScorecard },
    { assertImmutablePromotionBuildMetadata },
    { getToolBrokerPromotionPolicy },
    {
      assertPassingToolBrokerRepresentativeSuiteReport,
      assertToolBrokerRepresentativeScorecardEvalRunProvenance,
      MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_BYTES,
    },
  ] = await Promise.all([
    import('../config/database'),
    import('../config/redis'),
    import('../services/DatabaseTenantContext'),
    import('../toolbroker/rollout/ToolBrokerEvaluationService'),
    import('../toolbroker/rollout/PromotionBuildProvenance'),
    import('../toolbroker/rollout/ToolBrokerPromotionPolicyRegistry'),
    import('../toolbroker/rollout/ToolBrokerRepresentativeSuite'),
  ])

  const tenantId = requiredEnv('SARA_TOOL_BROKER_SCORECARD_TENANT_ID')
  const userId = requiredEnv('SARA_TOOL_BROKER_SCORECARD_USER_ID')
  const reportPath = resolve(requiredEnv('SARA_TOOL_BROKER_REPRESENTATIVE_REPORT_PATH'))
  const reproductionPath = resolve(requiredEnv('SARA_TOOL_BROKER_SCORECARD_REPRODUCTION_PATH'))
  const evalRunIds = listEnv('SARA_TOOL_BROKER_SCORECARD_EVAL_RUN_IDS')
  const anchorEvalRunId =
    process.env.SARA_TOOL_BROKER_SCORECARD_ANCHOR_RUN_ID?.trim() || evalRunIds[0]
  if (!anchorEvalRunId) throw new Error('An anchor evaluation run is required.')
  const reportBytes = await readFile(reportPath)
  if (reportBytes.byteLength > MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_BYTES) {
    throw new Error('Representative suite report exceeds the bounded artifact limit.')
  }
  const report = assertPassingToolBrokerRepresentativeSuiteReport(
    JSON.parse(reportBytes.toString('utf8'))
  )
  assertToolBrokerRepresentativeScorecardEvalRunProvenance(report, evalRunIds)
  const currentBuild = assertImmutablePromotionBuildMetadata()
  if (report.build_proof.after.bundle.build_commit !== currentBuild.build_commit) {
    throw new Error('Representative suite report does not match the current immutable build.')
  }

  const evaluations = new ToolBrokerEvaluationService(getDatabase())
  try {
    const output = await runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
      async () => {
        const anchor = await evaluations.getEvalRun(tenantId, anchorEvalRunId)
        if (!anchor) throw new Error('Anchor evaluation run was not found.')
        const expectedVersionBundle = normalizeToolBrokerVersionBundle(anchor.version_bundle_json)
        if (
          expectedVersionBundle.capability_id !== report.capability_id ||
          expectedVersionBundle.capability_version !== report.capability_version
        ) {
          throw new Error('Anchor evaluation run does not match the representative suite report.')
        }
        if (
          expectedVersionBundle.build_commit !== report.build_proof.after.bundle.build_commit ||
          expectedVersionBundle.capability_snapshot_id !==
            report.workload_provenance.capability_graph_snapshot_id ||
          expectedVersionBundle.capability_snapshot_hash !==
            report.workload_provenance.capability_graph_snapshot_hash ||
          expectedVersionBundle.adapter_id !== report.workload_provenance.adapter_id ||
          expectedVersionBundle.adapter_version !== report.workload_provenance.adapter_version ||
          expectedVersionBundle.manifest_id !== report.workload_provenance.manifest_id ||
          expectedVersionBundle.manifest_version !== report.workload_provenance.manifest_version ||
          expectedVersionBundle.manifest_hash !== report.workload_provenance.manifest_hash ||
          expectedVersionBundle.normalized_schema_version !==
            report.workload_provenance.normalized_schema_version
        ) {
          throw new Error(
            'Anchor evaluation run does not match representative workload provenance.'
          )
        }
        const policy = getToolBrokerPromotionPolicy(report.capability_id, report.capability_version)
        return evaluations.createCapabilityScorecard({
          tenantId,
          capabilityId: report.capability_id,
          capabilityVersion: report.capability_version,
          minimumSampleSize: policy.sample_sizes.minimum_eval_runs,
          minimumPassRate: policy.thresholds.minimum_eval_pass_rate,
          maximumP95WallClockMs: policy.thresholds.maximum_scorecard_p95_wall_clock_ms,
          expectedVersionBundle,
          evalRunIds,
          anchorEvalRunId,
          idempotencyKey: requiredEnv('SARA_TOOL_BROKER_SCORECARD_IDEMPOTENCY_KEY'),
          requireRepresentativeSuite: true,
          representativeSuiteEvidence: report,
        })
      }
    )
    if (!output.reproduction) {
      throw new Error('Representative scorecard did not produce a reproduction bundle.')
    }
    reproduceToolBrokerScorecard(output.reproduction)
    const serializedReproduction = `${JSON.stringify(output.reproduction, null, 2)}\n`
    const temporaryPath = `${reproductionPath}.${process.pid}.tmp`
    await mkdir(dirname(reproductionPath), { recursive: true })
    try {
      await writeFile(temporaryPath, serializedReproduction, { encoding: 'utf8', mode: 0o600 })
      await rename(temporaryPath, reproductionPath)
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
    process.stdout.write(
      `${JSON.stringify(
        {
          status: output.status,
          scorecard_id: output.id,
          capability_id: output.capability_id,
          capability_version: output.capability_version,
          sample_size: output.sample_size,
          critical_regression_count: output.critical_regression_count,
          representative_suite_artifact_hash: report.artifact_hash,
          promotion_policy_hash: report.policy_identity.policy_hash,
          reproduction_artifact_hash: output.reproduction.artifact_hash,
          persisted_evaluation_artifact_ids: output.evaluation_artifacts.map(
            (artifact: { id: string }) => artifact.id
          ),
          reproduction_path: reproductionPath,
          rollout_mutated: false,
        },
        null,
        2
      )}\n`
    )
    if (output.status !== 'passed') process.exitCode = 1
  } finally {
    await Promise.allSettled([closeRedisConnection(), closeDatabase()])
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
