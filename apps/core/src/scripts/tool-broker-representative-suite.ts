import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import dotenv from 'dotenv'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function requiredOption(name: string): string {
  const value = option(name)
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function configureBuildManifest(): void {
  if (process.env.SARA_BUILD_METADATA_PATH?.trim()) return
  const candidate = resolve(process.cwd(), 'dist/runtime-build-metadata.json')
  if (existsSync(candidate)) process.env.SARA_BUILD_METADATA_PATH = candidate
}

async function main(): Promise<void> {
  configureBuildManifest()
  const inputPath = resolve(requiredOption('--input'))
  const outputPath = resolve(requiredOption('--output'))
  const coreHealthUrl =
    option('--core-health-url') ??
    process.env.SARA_TOOL_BROKER_CORE_HEALTH_URL?.trim() ??
    'http://127.0.0.1:3001/health'
  const repositoryRoot = resolve(process.cwd(), '../..')
  const [
    { closeDatabase, getDatabase },
    { closeRedisConnection },
    { C0ClosureBuildVerifier },
    {
      evaluateToolBrokerRepresentativeSuite,
      parseToolBrokerRepresentativeSuitePack,
      writeToolBrokerRepresentativeSuiteReport,
      MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_BYTES,
    },
  ] = await Promise.all([
    import('../config/database'),
    import('../config/redis'),
    import('../toolbroker/rollout/C0ClosureBuildVerifier'),
    import('../toolbroker/rollout/ToolBrokerRepresentativeSuite'),
  ])
  const database = getDatabase()
  const buildVerifier = new C0ClosureBuildVerifier({
    repositoryRoot,
    coreHealthUrl,
    loadWorkerBuild: async () => {
      return (
        (await database
          .selectFrom('runtime_instance_heartbeat')
          .select(['process_name', 'last_seen_at', 'status', 'config'])
          .where('runtime_role', '=', 'core_worker')
          .where('status', '=', 'running')
          .orderBy('last_seen_at', 'desc')
          .executeTakeFirst()) ?? null
      )
    },
  })

  try {
    const buildBefore = await buildVerifier.verify()
    const inputBytes = await readFile(inputPath)
    if (inputBytes.byteLength > MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_BYTES) {
      throw new Error(`Input exceeds ${MAX_TOOL_BROKER_REPRESENTATIVE_SUITE_PACK_BYTES} bytes.`)
    }
    const inputHash = createHash('sha256').update(inputBytes).digest('hex')
    const pack = parseToolBrokerRepresentativeSuitePack(JSON.parse(inputBytes.toString('utf8')))
    const buildAfter = await buildVerifier.verify()
    const finalInputHash = createHash('sha256')
      .update(await readFile(inputPath))
      .digest('hex')
    if (finalInputHash !== inputHash) {
      throw new Error('Representative suite input changed during evaluation.')
    }
    const report = evaluateToolBrokerRepresentativeSuite({
      pack,
      buildProof: { before: buildBefore, after: buildAfter },
    })
    const artifact = await writeToolBrokerRepresentativeSuiteReport({ report, outputPath })
    process.stdout.write(
      `${JSON.stringify(
        {
          status: report.status,
          passed: report.passed,
          artifact_hash: report.artifact_hash,
          input_hash: report.input_hash,
          capability_id: report.capability_id,
          capability_version: report.capability_version,
          critical_regression_count: report.critical_regression_count,
          failures: report.failures,
          artifact_path: artifact.path,
          artifact_bytes: artifact.bytes,
          rollout_mutated: false,
        },
        null,
        2
      )}\n`
    )
    if (!report.passed) process.exitCode = 1
  } finally {
    await Promise.allSettled([closeRedisConnection(), closeDatabase()])
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
