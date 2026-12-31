import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { z } from 'zod'

import { closeDatabase } from '../../src/config/database'
import { runWithDatabaseTenantContext } from '../../src/services/DatabaseTenantContext'
import { c0ResearchObservationSchema } from '../toolbroker/C0ResearchEvaluationService'
import { c0OperationalEvidenceSchema } from '../toolbroker/C0OperationalEvidence'
import {
  ToolBrokerC0PromotionRunner,
  assertC0PromotionBuildMetadata,
} from '../toolbroker/ToolBrokerC0PromotionRunner'

const inputFileSchema = z
  .object({
    observations: z.array(c0ResearchObservationSchema),
    operational_evidence: c0OperationalEvidenceSchema.nullish(),
  })
  .strict()

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function optionalEnv(name: string): string | null {
  return process.env[name]?.trim() || null
}

function booleanEnv(name: string): boolean {
  return ['1', 'true', 'yes'].includes(process.env[name]?.trim().toLowerCase() ?? '')
}

function configureBuildManifest(): void {
  if (process.env.SARA_BUILD_METADATA_PATH?.trim()) return
  const candidate = resolve(__dirname, '../../dist/runtime-build-metadata.json')
  if (existsSync(candidate)) process.env.SARA_BUILD_METADATA_PATH = candidate
}

function evalMode(): 'fixture' | 'shadow' | 'live_smoke' {
  const value = process.env.SARA_C0_EVAL_MODE?.trim() || 'fixture'
  if (value === 'fixture' || value === 'shadow' || value === 'live_smoke') return value
  throw new Error('SARA_C0_EVAL_MODE must be fixture, shadow, or live_smoke.')
}

function fixtureKinds(): Array<'opportunity' | 'harness' | 'evidence_dossier_create'> | undefined {
  const raw = process.env.SARA_C0_EVAL_FIXTURE_KINDS?.trim()
  if (!raw) return undefined
  return raw.split(',').map((value) => {
    const normalized = value.trim()
    if (
      normalized === 'opportunity' ||
      normalized === 'harness' ||
      normalized === 'evidence_dossier_create'
    ) {
      return normalized
    }
    throw new Error('SARA_C0_EVAL_FIXTURE_KINDS accepts opportunity, harness, and evidence_dossier_create.')
  })
}

async function loadObservations(path: string) {
  const parsed = JSON.parse(await readFile(resolve(path), 'utf8'))
  return inputFileSchema.parse(Array.isArray(parsed) ? { observations: parsed } : parsed)
}

async function main(): Promise<void> {
  configureBuildManifest()
  const tenantId = requiredEnv('SARA_C0_EVAL_TENANT_ID')
  const observationsFile = requiredEnv('SARA_C0_EVAL_OBSERVATIONS_FILE')
  const idempotencyKey = requiredEnv('SARA_C0_EVAL_IDEMPOTENCY_KEY')
  const mode = evalMode()
  const createScorecards = booleanEnv('SARA_C0_EVAL_CREATE_SCORECARDS')
  if (createScorecards && mode !== 'shadow') {
    throw new Error('SARA_C0_EVAL_CREATE_SCORECARDS requires SARA_C0_EVAL_MODE=shadow.')
  }
  if (createScorecards) assertC0PromotionBuildMetadata()

  const inputFile = await loadObservations(observationsFile)
  const result = await runWithDatabaseTenantContext(
    {
      tenantId,
      userId: optionalEnv('SARA_C0_EVAL_USER_ID'),
      tenantRole: 'admin',
      isPlatformAdmin: false,
    },
    () =>
      new ToolBrokerC0PromotionRunner().run({
        tenantId,
        idempotencyKey,
        mode,
        observations: inputFile.observations,
        operationalEvidence: inputFile.operational_evidence ?? null,
        fixtureKinds: fixtureKinds(),
        capabilitySnapshotId: optionalEnv('SARA_C0_EVAL_CAPABILITY_SNAPSHOT_ID'),
        modelId: optionalEnv('SARA_C0_EVAL_MODEL_ID'),
        createScorecards,
      })
  )

  process.stdout.write(
    `${JSON.stringify(
      {
        status: result.scorecard.passed ? 'passed' : 'failed',
        pack_key: result.pack_key,
        pack_version: result.pack_version,
        pack_hash: result.pack_hash,
        operational_evidence_hash: result.operational_evidence_hash,
        persistence_state: result.persistence_state,
        scorecard: result.scorecard,
        eval_runs: result.eval_runs,
        capability_scorecards: result.capability_scorecards,
      },
      null,
      2
    )}\n`
  )
  if (
    !result.scorecard.passed ||
    (createScorecards &&
      (result.capability_scorecards.length === 0 ||
        result.capability_scorecards.some((scorecard) => scorecard.status !== 'passed')))
  ) {
    process.exitCode = 1
  }
}

main()
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDatabase()
  })
