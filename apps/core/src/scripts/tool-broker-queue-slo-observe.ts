import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import dotenv from 'dotenv'

import type { ToolBrokerQueueSloThreshold } from '../toolbroker/rollout/ToolBrokerQueueSloService'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

const MAX_ARTIFACT_BYTES = 512 * 1024

function integerEnv(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name]?.trim()
  const value = raw ? Number(raw) : fallback
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}.`)
  }
  return value
}

function thresholdsFromEnv(): ToolBrokerQueueSloThreshold[] | undefined {
  const raw = process.env.SARA_TOOL_BROKER_QUEUE_THRESHOLDS_JSON?.trim()
  if (!raw) return undefined
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    throw new Error('SARA_TOOL_BROKER_QUEUE_THRESHOLDS_JSON must be a non-empty bounded array.')
  }
  return parsed as ToolBrokerQueueSloThreshold[]
}

async function writeArtifact(pathInput: string, value: unknown): Promise<void> {
  const path = resolve(pathInput)
  const temporaryPath = `${path}.${process.pid}.tmp`
  const serialized = `${JSON.stringify(value, null, 2)}\n`
  if (Buffer.byteLength(serialized, 'utf8') > MAX_ARTIFACT_BYTES) {
    throw new Error(`Queue SLO artifact exceeds ${MAX_ARTIFACT_BYTES} bytes.`)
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
  const [{ closeRedisConnection }, queueModule] = await Promise.all([
    import('../config/redis'),
    import('../toolbroker/rollout/ToolBrokerQueueSloService'),
  ])
  const intervalMs = integerEnv('SARA_TOOL_BROKER_QUEUE_SAMPLE_INTERVAL_MS', 1_000, 100, 10_000)
  const durationMs = integerEnv('SARA_TOOL_BROKER_QUEUE_SAMPLE_DURATION_MS', 60_000, 1_000, 600_000)
  const maximumSamples = integerEnv('SARA_TOOL_BROKER_QUEUE_MAXIMUM_SAMPLES', 1_000, 2, 10_000)
  const service = new queueModule.ToolBrokerQueueSloService()
  const samples: Awaited<ReturnType<typeof service.sample>> = []
  try {
    const deadline = Date.now() + durationMs
    while (Date.now() <= deadline && samples.length < maximumSamples) {
      samples.push(...(await service.sample()))
      if (Date.now() < deadline) await sleep(Math.min(intervalMs, deadline - Date.now()))
    }
    const evidence = queueModule.evaluateToolBrokerQueueSlo({
      samples,
      thresholds: thresholdsFromEnv(),
    })
    const artifact = {
      captured_at: new Date().toISOString(),
      observation_duration_ms: durationMs,
      sample_interval_ms: intervalMs,
      latency: queueModule.summarizeQueueLatency(samples),
      evidence,
      samples,
    }
    const outputPath = process.env.SARA_TOOL_BROKER_QUEUE_SLO_OUTPUT_PATH?.trim()
    if (outputPath) await writeArtifact(outputPath, artifact)
    process.stdout.write(`${JSON.stringify(artifact, null, 2)}\n`)
    if (!evidence.passed) process.exitCode = 1
  } finally {
    await Promise.allSettled([service.close(), closeRedisConnection()])
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
