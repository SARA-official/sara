import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import dotenv from 'dotenv'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function optionalInteger(name: string): number | undefined {
  const value = process.env[name]?.trim()
  if (!value) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be positive.`)
  return parsed
}

function configureBuildManifest(): void {
  if (process.env.SARA_BUILD_METADATA_PATH?.trim()) return
  const candidate = resolve(process.cwd(), 'dist/runtime-build-metadata.json')
  if (existsSync(candidate)) process.env.SARA_BUILD_METADATA_PATH = candidate
}

async function main(): Promise<void> {
  configureBuildManifest()
  const [
    { closeDatabase, getDatabase },
    { closeRedisConnection },
    { runWithDatabaseTenantContext },
    { CapabilityGraphSnapshotService },
    { ToolBrokerEvaluationService },
    { ToolBrokerOperatorInspectionService, writeToolBrokerOperatorInspection },
    { ToolBrokerQueueSloService },
    { ToolBrokerRolloutService },
  ] = await Promise.all([
    import('../../src/config/database'),
    import('../../src/config/redis'),
    import('../../src/services/DatabaseTenantContext'),
    import('../../src/toolbroker/capabilities/CapabilityGraphSnapshotService'),
    import('../../src/toolbroker/rollout/ToolBrokerEvaluationService'),
    import('../toolbroker/ToolBrokerOperatorInspectionService'),
    import('../../src/toolbroker/rollout/ToolBrokerQueueSloService'),
    import('../../src/toolbroker/rollout/ToolBrokerRolloutService'),
  ])
  const tenantId = requiredEnv('SARA_TOOL_BROKER_INSPECTION_TENANT_ID')
  const userId = requiredEnv('SARA_TOOL_BROKER_INSPECTION_USER_ID')
  const outputPath = process.env.SARA_TOOL_BROKER_INSPECTION_OUTPUT_PATH?.trim() || null
  const database = getDatabase()
  const queues = new ToolBrokerQueueSloService()
  try {
    const inspection = await runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
      () =>
        new ToolBrokerOperatorInspectionService({
          graph: new CapabilityGraphSnapshotService(database as any),
          evaluations: new ToolBrokerEvaluationService(database),
          rollouts: new ToolBrokerRolloutService(database as any),
          queues,
        }).inspect({
          tenantId,
          staleEvalRunAgeMs: optionalInteger('SARA_TOOL_BROKER_STALE_EVAL_RUN_AGE_MS'),
          queueWarningAgeMs: optionalInteger('SARA_TOOL_BROKER_QUEUE_WARNING_AGE_MS'),
        })
    )
    const artifact = outputPath
      ? await writeToolBrokerOperatorInspection({ inspection, outputPath })
      : null
    process.stdout.write(
      `${JSON.stringify(
        {
          ...inspection,
          artifact_path: artifact?.path ?? null,
          artifact_bytes: artifact?.bytes ?? null,
        },
        null,
        2
      )}\n`
    )
    if (inspection.alerts.some((alert) => alert.severity === 'critical')) process.exitCode = 1
  } finally {
    await Promise.allSettled([queues.close(), closeRedisConnection(), closeDatabase()])
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
