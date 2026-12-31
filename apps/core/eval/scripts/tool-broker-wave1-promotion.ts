import { randomUUID } from 'node:crypto'

import { closeDatabase } from '../../src/config/database'
import { runWithDatabaseTenantContext } from '../../src/services/DatabaseTenantContext'
import { ToolBrokerWave1PromotionRunner } from '../toolbroker/ToolBrokerWave1PromotionRunner'

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function optionalList(name: string): string[] | undefined {
  const raw = process.env[name]?.trim()
  if (!raw) return undefined
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    )
  )
}

function optionalConnectionOverrides(): Record<string, string> | undefined {
  const raw = process.env.TOOL_BROKER_WAVE1_CONNECTION_IDS_JSON?.trim()
  if (!raw) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('TOOL_BROKER_WAVE1_CONNECTION_IDS_JSON must be a JSON object.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('TOOL_BROKER_WAVE1_CONNECTION_IDS_JSON must be a JSON object.')
  }
  const entries = Object.entries(parsed as Record<string, unknown>)
  const normalized: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error('TOOL_BROKER_WAVE1_CONNECTION_IDS_JSON values must be connection ids.')
    }
    normalized[key.trim()] = value.trim()
  }
  return normalized
}

function modeFromEnv(): 'shadow' | 'live_smoke' {
  const raw = (process.env.TOOL_BROKER_WAVE1_MODE ?? 'shadow').trim()
  if (raw === 'shadow' || raw === 'live_smoke') return raw
  throw new Error('TOOL_BROKER_WAVE1_MODE must be shadow or live_smoke.')
}

function executionFromEnv(): 'wave1' | 'c12_fixture' {
  const raw = (process.env.TOOL_BROKER_WAVE1_EXECUTION ?? 'wave1').trim()
  if (raw === 'wave1' || raw === 'c12_fixture') return raw
  throw new Error('TOOL_BROKER_WAVE1_EXECUTION must be wave1 or c12_fixture.')
}

function enabled(name: string): boolean {
  return process.env[name]?.trim().toLowerCase() === 'true'
}

async function main(): Promise<void> {
  const tenantId = requiredEnv('TOOL_BROKER_WAVE1_TENANT_ID')
  const mode = modeFromEnv()
  const execution = executionFromEnv()
  const requestedBy = process.env.TOOL_BROKER_WAVE1_REQUESTED_BY?.trim() || null
  const idempotencyKey =
    process.env.TOOL_BROKER_WAVE1_RUN_KEY?.trim() || `manual-wave1-${randomUUID()}`
  const createScorecards = enabled('TOOL_BROKER_WAVE1_CREATE_SCORECARDS')
  if (createScorecards && mode !== 'shadow') {
    throw new Error('TOOL_BROKER_WAVE1_CREATE_SCORECARDS requires TOOL_BROKER_WAVE1_MODE=shadow.')
  }
  const fixtureKeys = optionalList('TOOL_BROKER_WAVE1_FIXTURES')
  const connectionIdsByCapability = optionalConnectionOverrides()
  const c12FixtureAnchor =
    execution === 'c12_fixture'
      ? {
          sessionId: requiredEnv('TOOL_BROKER_C12_SESSION_ID'),
          sourceRunId: requiredEnv('TOOL_BROKER_C12_SOURCE_RUN_ID'),
        }
      : undefined
  if (
    execution === 'c12_fixture' &&
    (mode !== 'shadow' ||
      createScorecards ||
      fixtureKeys?.length ||
      (connectionIdsByCapability && Object.keys(connectionIdsByCapability).length > 0))
  ) {
    throw new Error(
      'C12 fixture execution requires shadow mode and cannot be combined with Wave 1 fixtures, connection overrides, or scorecard flags.'
    )
  }

  const output = await runWithDatabaseTenantContext(
    {
      tenantId,
      userId: requestedBy,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    },
    () =>
      new ToolBrokerWave1PromotionRunner().run({
        tenantId,
        requestedBy,
        mode,
        idempotencyKey,
        fixtureKeys,
        connectionIdsByCapability,
        createScorecards,
        ...(c12FixtureAnchor ? { c12FixtureAnchor } : {}),
      })
  )

  const passed =
    output.cases.every(
      (item) => item.status === 'completed' && item.verdict === 'passed' && item.error_code === null
    ) &&
    (!output.c12_fixture || output.c12_fixture.scorecard_status === 'passed')
  process.stdout.write(
    `${JSON.stringify(
      {
        status: passed ? 'passed' : 'failed',
        pack_key: output.pack_key,
        pack_version: output.pack_version,
        pack_hash: output.pack_hash,
        execution_pack_hash: output.execution_pack_hash,
        capability_snapshot_id: output.capability_snapshot_id,
        mode: output.mode,
        cases: output.cases,
        scorecards: output.scorecards,
      },
      null,
      2
    )}\n`
  )
  if (!passed) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDatabase()
  })
