import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { z } from 'zod'

import { canonicalAtomicUnitEvaluationJson } from '../atomic-units/AtomicUnitAu3FixtureRegistry'
import {
  AtomicUnitAu3PromotionDecisionService,
  atomicUnitAu3ScorecardSetHash,
} from '../atomic-units/AtomicUnitAu3PromotionDecisionService'
import {
  atomicUnitAu3CellCapabilityRef,
  atomicUnitAu3CellKey,
  atomicUnitAu3RequiredPolicies,
} from '../../src/services/atomic-units/promotion/AtomicUnitAu3PolicyRegistry'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

const sourceFamilies = ['initiative', 'dam_document', 'chat_explicit', 'memory_firewall'] as const
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)

const cellSchema = z
  .object({
    cell_key: z.string().min(1),
    source_family: z.enum(sourceFamilies),
    status: z.enum(['passed', 'failed', 'incomplete']),
  })
  .passthrough()

const reportSchema = z
  .object({
    report_id: z.string().min(1),
    report_hash: hashSchema,
    cells: z.array(cellSchema),
    capability_scorecards: z.array(
      z
        .object({
          source_family: z.enum(sourceFamilies),
          status: z.enum(['passed', 'failed', 'incomplete']),
          decision: z.enum(['shadow_eligible', 'retain_shadow', 'blocked']),
        })
        .passthrough()
    ),
    canary_coverage: z.record(z.enum(sourceFamilies), z.number().int().min(0)),
  })
  .passthrough()

const scorecardSchema = z
  .object({
    scope: z.literal('cell'),
    source_family: z.enum(sourceFamilies),
    cell_key: z.string().min(1),
    scorecard_id: z.string().min(1),
    scorecard_hash: hashSchema,
    capability_id: z.string().min(1),
    capability_version: z.string().min(1),
    status: z.enum(['passed', 'failed', 'incomplete']),
    critical_regression_count: z.number().int().min(0),
  })
  .strict()

const operatorEnvelopeSchema = z
  .object({
    artifact_hash: hashSchema,
    reports: z.object({ au3: reportSchema }).passthrough(),
    canonical_evaluation: z
      .object({ capability_scorecards: z.array(scorecardSchema) })
      .passthrough(),
  })
  .passthrough()

const expectedDecisionSchema = z.object({
  initiative: z.string().min(1).nullable(),
  dam_document: z.string().min(1).nullable(),
  chat_explicit: z.string().min(1).nullable(),
  memory_firewall: z.string().min(1).nullable(),
})

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function requiredOption(name: string): string {
  const value = option(name)
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function printHelp(): void {
  process.stdout.write(
    'Usage: pnpm atomic-units:au3:decide --tenant-id ID --report PATH --expected-report-hash SHA256 --expected-scorecard-set-hash SHA256 --expected-decisions PATH [--decided-by ID] [--dry-run]\n'
  )
}

async function boundedJson(path: string, maximumBytes: number): Promise<unknown> {
  const bytes = await readFile(resolve(path))
  if (bytes.byteLength > maximumBytes) throw new Error(`Input exceeds ${maximumBytes} bytes.`)
  return JSON.parse(bytes.toString('utf8'))
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    printHelp()
    return
  }
  const tenantId = requiredOption('--tenant-id')
  const expectedReportHash = hashSchema.parse(requiredOption('--expected-report-hash'))
  const expectedScorecardSetHash = hashSchema.parse(requiredOption('--expected-scorecard-set-hash'))
  const envelope = operatorEnvelopeSchema.parse(
    await boundedJson(requiredOption('--report'), 32 * 1024 * 1024)
  )
  const { artifact_hash: artifactHash, ...withoutArtifactHash } = envelope
  const computedArtifactHash = createHash('sha256')
    .update(canonicalAtomicUnitEvaluationJson(withoutArtifactHash))
    .digest('hex')
  if (computedArtifactHash !== artifactHash) throw new Error('AU3 operator artifact hash mismatch.')
  if (envelope.reports.au3.report_hash !== expectedReportHash) {
    throw new Error('AU3 report hash mismatch.')
  }
  const scorecards = envelope.canonical_evaluation.capability_scorecards
  const expectedCells = new Set(atomicUnitAu3RequiredPolicies.map(atomicUnitAu3CellKey))
  if (
    envelope.reports.au3.cells.length !== expectedCells.size ||
    scorecards.length !== expectedCells.size ||
    envelope.reports.au3.cells.some((cell) => !expectedCells.has(cell.cell_key)) ||
    scorecards.some((scorecard) => {
      const capability = atomicUnitAu3CellCapabilityRef(scorecard.cell_key)
      return (
        !expectedCells.has(scorecard.cell_key) ||
        scorecard.capability_id !== capability.capabilityId ||
        scorecard.capability_version !== capability.capabilityVersion
      )
    })
  ) {
    throw new Error('AU3 decision requires the exact 42-cell canonical scorecard set.')
  }
  if (atomicUnitAu3ScorecardSetHash(scorecards) !== expectedScorecardSetHash) {
    throw new Error('AU3 scorecard set hash mismatch.')
  }
  const expectedDecisionIds = expectedDecisionSchema.parse(
    await boundedJson(requiredOption('--expected-decisions'), 64 * 1024)
  )
  if (process.argv.includes('--dry-run')) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schema: 'sara.atomic-unit.au3-shadow-decision-plan.v1',
          report_hash: expectedReportHash,
          scorecard_set_hash: expectedScorecardSetHash,
          exact_cell_scorecards: scorecards.length,
          expected_decision_ids: expectedDecisionIds,
          target_stage: 'shadow',
          consumer_promotion_allowed: false,
        },
        null,
        2
      )}\n`
    )
    return
  }

  const [
    { closeDatabase, getDatabase },
    { runWithDatabaseTenantContext },
    { ToolBrokerRolloutService },
  ] = await Promise.all([
    import('../../src/config/database'),
    import('../../src/services/DatabaseTenantContext'),
    import('../../src/toolbroker/rollout/ToolBrokerRolloutService'),
  ])
  try {
    const results = await runWithDatabaseTenantContext(
      { tenantId, userId: option('--decided-by'), tenantRole: 'admin', isPlatformAdmin: false },
      () =>
        new AtomicUnitAu3PromotionDecisionService(
          new ToolBrokerRolloutService(getDatabase())
        ).applyShadowDecisions({
          tenantId,
          report: envelope.reports.au3,
          scorecards,
          expectedReportHash,
          expectedScorecardSetHash,
          expectedDecisionIds,
          decidedBy: option('--decided-by'),
        })
    )
    process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`)
  } finally {
    await closeDatabase()
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
