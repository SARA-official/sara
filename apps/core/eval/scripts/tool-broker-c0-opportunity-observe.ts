import { closeDatabase } from '../../src/config/database'
import { runWithDatabaseTenantContext } from '../../src/services/DatabaseTenantContext'
import { C0OpportunityObservationCollector } from '../toolbroker/C0OpportunityObservationCollector'
import { evaluateC0ResearchObservations } from '../toolbroker/C0ResearchEvaluationService'
import { loadC0ResearchFixturePack } from '../toolbroker/C0ResearchFixtureRegistry'
import { emitC0ObserverOutput } from '../toolbroker/C0ObserverProtocol'

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

async function main(): Promise<void> {
  const tenantId = requiredEnv('SARA_C0_EVAL_TENANT_ID')
  const userId = process.env.SARA_C0_EVAL_USER_ID?.trim() || null
  const observations = await runWithDatabaseTenantContext(
    {
      tenantId,
      userId,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    },
    () => new C0OpportunityObservationCollector().collect({ tenantId, requestedBy: userId })
  )
  const { pack } = await loadC0ResearchFixturePack()
  const scorecard = evaluateC0ResearchObservations({
    pack: {
      ...pack,
      fixtures: pack.fixtures.filter((fixture) => fixture.kind === 'opportunity'),
    },
    observations,
  })
  emitC0ObserverOutput({
    schema: 'sara.toolbroker.c0-observer-output.v1',
    kind: 'opportunity',
    observations,
    scorecard,
  })
  if (!scorecard.passed) process.exitCode = 1
}

main()
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDatabase()
  })
