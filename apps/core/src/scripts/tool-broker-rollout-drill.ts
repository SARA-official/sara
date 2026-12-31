import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import dotenv from 'dotenv'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

const MAX_ARTIFACT_BYTES = 128 * 1024

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

async function writeArtifact(pathInput: string, value: unknown): Promise<void> {
  const path = resolve(pathInput)
  const temporaryPath = `${path}.${process.pid}.tmp`
  const serialized = `${JSON.stringify(value, null, 2)}\n`
  if (Buffer.byteLength(serialized, 'utf8') > MAX_ARTIFACT_BYTES) {
    throw new Error(`Rollout drill artifact exceeds ${MAX_ARTIFACT_BYTES} bytes.`)
  }
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, path)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function main(): Promise<void> {
  if (process.argv[2] !== '--confirm-disable-restore-drill') {
    throw new Error('Explicit --confirm-disable-restore-drill is required.')
  }
  const [
    { closeDatabase, getDatabase },
    { closeRedisConnection },
    { runWithDatabaseTenantContext },
    { assertImmutablePromotionBuildMetadata },
    { ToolBrokerRolloutDrillService },
    { ToolBrokerRolloutService },
  ] = await Promise.all([
    import('../config/database'),
    import('../config/redis'),
    import('../services/DatabaseTenantContext'),
    import('../toolbroker/rollout/PromotionBuildProvenance'),
    import('../toolbroker/rollout/ToolBrokerRolloutDrillService'),
    import('../toolbroker/rollout/ToolBrokerRolloutService'),
  ])
  const tenantId = requiredEnv('SARA_TOOL_BROKER_DRILL_TENANT_ID')
  const userId = requiredEnv('SARA_TOOL_BROKER_DRILL_USER_ID')
  const capabilityId = requiredEnv('SARA_TOOL_BROKER_DRILL_CAPABILITY_ID')
  const capabilityVersion = requiredEnv('SARA_TOOL_BROKER_DRILL_CAPABILITY_VERSION')
  const unrelatedCapabilityId =
    process.env.SARA_TOOL_BROKER_DRILL_UNRELATED_CAPABILITY_ID?.trim() || null
  const unrelatedCapabilityVersion =
    process.env.SARA_TOOL_BROKER_DRILL_UNRELATED_CAPABILITY_VERSION?.trim() || null
  if (Boolean(unrelatedCapabilityId) !== Boolean(unrelatedCapabilityVersion)) {
    throw new Error('Both unrelated capability id and version must be supplied together.')
  }
  const buildBefore = assertImmutablePromotionBuildMetadata()
  const database = getDatabase()
  try {
    const result = await runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
      () =>
        new ToolBrokerRolloutDrillService(new ToolBrokerRolloutService(database as any)).run({
          tenantId,
          capability: { capabilityId, capabilityVersion },
          unrelatedCapability:
            unrelatedCapabilityId && unrelatedCapabilityVersion
              ? {
                  capabilityId: unrelatedCapabilityId,
                  capabilityVersion: unrelatedCapabilityVersion,
                }
              : null,
          decidedBy: userId,
          drillKey: requiredEnv('SARA_TOOL_BROKER_DRILL_KEY'),
        })
    )
    const buildAfter = assertImmutablePromotionBuildMetadata()
    if (
      buildAfter.build_commit !== buildBefore.build_commit ||
      buildAfter.build_time !== buildBefore.build_time
    ) {
      throw new Error('Runtime build identity changed during the rollout drill.')
    }
    const artifact = {
      captured_at: new Date().toISOString(),
      build_commit: buildAfter.build_commit,
      result,
    }
    const outputPath = process.env.SARA_TOOL_BROKER_DRILL_OUTPUT_PATH?.trim()
    if (outputPath) await writeArtifact(outputPath, artifact)
    process.stdout.write(`${JSON.stringify(artifact, null, 2)}\n`)
    if (!result.passed) process.exitCode = 1
  } finally {
    await Promise.allSettled([closeRedisConnection(), closeDatabase()])
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
