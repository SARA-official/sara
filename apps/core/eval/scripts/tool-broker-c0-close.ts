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

function optionalEnv(name: string): string | null {
  return process.env[name]?.trim() || null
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
    { C0ClosureRunner },
    { C0ClosureBuildVerifier },
    { buildC0ClosureReport, writeC0ClosureReport },
    { C0ObserverProcessSource },
    { C0TransactionalPromotionPublisher },
  ] = await Promise.all([
    import('../../src/config/database'),
    import('../../src/config/redis'),
    import('../../src/services/DatabaseTenantContext'),
    import('../toolbroker/C0ClosureRunner'),
    import('../../src/toolbroker/rollout/C0ClosureBuildVerifier'),
    import('../toolbroker/C0ClosureReport'),
    import('../toolbroker/C0ObserverProcessSource'),
    import('../toolbroker/C0TransactionalPromotionPublisher'),
  ])

  const tenantId = requiredEnv('SARA_C0_EVAL_TENANT_ID')
  const userId = requiredEnv('SARA_C0_EVAL_USER_ID')
  const idempotencyKey = requiredEnv('SARA_C0_EVAL_IDEMPOTENCY_KEY')
  const coreHealthUrl = requiredEnv('SARA_C0_CORE_HEALTH_URL')
  const db = getDatabase()
  const transactionalPromotion = new C0TransactionalPromotionPublisher(db)
  const buildVerifier = new C0ClosureBuildVerifier({
    repositoryRoot: resolve(process.cwd(), '../..'),
    coreHealthUrl,
    loadWorkerBuild: async () => {
      const row = await db
        .selectFrom('runtime_instance_heartbeat')
        .select(['process_name', 'last_seen_at', 'status', 'config'])
        .where('runtime_role', '=', 'core_worker')
        .where('status', '=', 'running')
        .orderBy('last_seen_at', 'desc')
        .executeTakeFirst()
      return row ?? null
    },
  })
  const runner = new C0ClosureRunner(
    new C0ObserverProcessSource(),
    transactionalPromotion as any,
    undefined,
    undefined,
    () => buildVerifier.verify()
  )
  const result = await runWithDatabaseTenantContext(
    {
      tenantId,
      userId,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    },
    () =>
      runner.run({
        tenantId,
        idempotencyKey,
        capabilitySnapshotId: optionalEnv('SARA_C0_EVAL_CAPABILITY_SNAPSHOT_ID'),
        modelId: optionalEnv('SARA_C0_EVAL_MODEL_ID'),
      })
  )

  const repositoryRoot = resolve(process.cwd(), '../..')
  const report = buildC0ClosureReport({ tenantId, idempotencyKey, result })
  const artifact = await writeC0ClosureReport({
    report,
    repositoryRoot,
    outputPath: optionalEnv('SARA_C0_CLOSURE_REPORT_PATH'),
  })

  process.stdout.write(
    `${JSON.stringify(
      {
        ...report,
        artifact_path: artifact.path,
        artifact_bytes: artifact.bytes,
      },
      null,
      2
    )}\n`
  )

  await Promise.allSettled([closeRedisConnection(), closeDatabase()])
}

void main().catch(async (error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
  try {
    const [{ closeDatabase }, { closeRedisConnection }] = await Promise.all([
      import('../../src/config/database'),
      import('../../src/config/redis'),
    ])
    await Promise.allSettled([closeRedisConnection(), closeDatabase()])
  } catch {
    // The primary failure remains authoritative.
  }
})
