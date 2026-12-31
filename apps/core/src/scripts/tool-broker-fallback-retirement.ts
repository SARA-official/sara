import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { z } from 'zod'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

const bounded = (maximum: number) => z.string().trim().min(1).max(maximum)
const optionalUuid = z.string().uuid().nullable()

const environmentSchema = z
  .object({
    tenantId: z.string().uuid(),
    userId: z.string().uuid(),
    capabilityId: bounded(200),
    capabilityVersion: bounded(100),
    fallbackCapabilityId: bounded(200),
    fallbackCapabilityVersion: bounded(100),
    action: z.enum(['retire', 'restore']),
    idempotencyKey: bounded(200),
    expectedDecisionId: optionalUuid,
    rolloutDecisionId: optionalUuid,
    scorecardId: optionalUuid,
    representativeSuite: optionalUuid,
    scorecardReproduction: optionalUuid,
    zeroReader: optionalUuid,
    restoreRehearsal: optionalUuid,
    reason: bounded(2_000),
  })
  .strict()

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function nullableEnvironment(name: string): string | null {
  const value = requiredEnvironment(name)
  return value === 'none' ? null : value
}

function parseEnvironment() {
  return environmentSchema.parse({
    tenantId: requiredEnvironment('SARA_FALLBACK_DECISION_TENANT_ID'),
    userId: requiredEnvironment('SARA_FALLBACK_DECISION_USER_ID'),
    capabilityId: requiredEnvironment('SARA_FALLBACK_DECISION_CAPABILITY_ID'),
    capabilityVersion: requiredEnvironment('SARA_FALLBACK_DECISION_CAPABILITY_VERSION'),
    fallbackCapabilityId: requiredEnvironment('SARA_FALLBACK_DECISION_FALLBACK_ID'),
    fallbackCapabilityVersion: requiredEnvironment('SARA_FALLBACK_DECISION_FALLBACK_VERSION'),
    action: requiredEnvironment('SARA_FALLBACK_DECISION_ACTION'),
    idempotencyKey: requiredEnvironment('SARA_FALLBACK_DECISION_IDEMPOTENCY_KEY'),
    expectedDecisionId: nullableEnvironment('SARA_FALLBACK_DECISION_EXPECTED_ID'),
    rolloutDecisionId: nullableEnvironment('SARA_FALLBACK_DECISION_ROLLOUT_ID'),
    scorecardId: nullableEnvironment('SARA_FALLBACK_DECISION_SCORECARD_ID'),
    representativeSuite: nullableEnvironment('SARA_FALLBACK_DECISION_REPRESENTATIVE_ID'),
    scorecardReproduction: nullableEnvironment('SARA_FALLBACK_DECISION_REPRODUCTION_ID'),
    zeroReader: nullableEnvironment('SARA_FALLBACK_DECISION_ZERO_READER_ID'),
    restoreRehearsal: nullableEnvironment('SARA_FALLBACK_DECISION_RESTORE_REHEARSAL_ID'),
    reason: requiredEnvironment('SARA_FALLBACK_DECISION_REASON'),
  })
}

function evidenceIds(input: ReturnType<typeof parseEnvironment>) {
  const values = [
    input.representativeSuite,
    input.scorecardReproduction,
    input.zeroReader,
    input.restoreRehearsal,
  ]
  if (values.every((value) => value === null)) return null
  if (values.some((value) => value === null)) {
    throw new Error('All four fallback evidence artifact ids must be supplied together.')
  }
  const [representativeSuite, scorecardReproduction, zeroReader, restoreRehearsal] = values
  if (!representativeSuite || !scorecardReproduction || !zeroReader || !restoreRehearsal) {
    throw new Error('Fallback evidence ids could not be resolved.')
  }
  return { representativeSuite, scorecardReproduction, zeroReader, restoreRehearsal }
}

async function main(): Promise<void> {
  if (!process.argv.includes('--confirm-fallback-decision')) {
    throw new Error('Explicit --confirm-fallback-decision is required.')
  }
  const input = parseEnvironment()
  const [
    { closeDatabase, getDatabase },
    tenantAccessModule,
    authorizationModule,
    storeModule,
    serviceModule,
  ] = await Promise.all([
    import('../config/database'),
    import('../services/TenantAccessService'),
    import('../toolbroker/governance/FallbackRetirementOperatorAuthorization'),
    import('../toolbroker/governance/KyselyToolBrokerFallbackRetirementStore'),
    import('../toolbroker/governance/ToolBrokerFallbackRetirementService'),
  ])
  const database = getDatabase()
  try {
    const result = await authorizationModule.runWithAuthorizedFallbackRetirementOperator(
      { tenantId: input.tenantId, userId: input.userId },
      tenantAccessModule.tenantAccessService,
      () =>
        new serviceModule.ToolBrokerFallbackRetirementService(
          new storeModule.KyselyToolBrokerFallbackRetirementStore(database)
        ).requestDecision({
          tenantId: input.tenantId,
          capabilityId: input.capabilityId,
          capabilityVersion: input.capabilityVersion,
          fallbackCapabilityId: input.fallbackCapabilityId,
          fallbackCapabilityVersion: input.fallbackCapabilityVersion,
          action: input.action,
          idempotencyKey: input.idempotencyKey,
          expectedDecisionId: input.expectedDecisionId,
          rolloutDecisionId: input.rolloutDecisionId,
          scorecardId: input.scorecardId,
          evidenceArtifactIds: evidenceIds(input),
          reason: input.reason,
          decidedBy: input.userId,
        })
    )
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } finally {
    await closeDatabase()
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
