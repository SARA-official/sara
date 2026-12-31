import { randomUUID } from 'crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { Database } from '../config/database'
import { PreparedWorkAdmissionService } from '../services/prepared-work/PreparedWorkAdmissionService'
import { PreparedWorkLedgerService } from '../services/prepared-work/PreparedWorkLedgerService'

async function main() {
  const connectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() ||
    process.env.ADMIN_DATABASE_URL?.trim() ||
    'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, max: 2 }) }),
  })
  const tenantId = randomUUID()
  const objectRefId = randomUUID()
  const sourceHash = `starvation-${randomUUID()}`
  const workerId = `m4-starvation-${randomUUID()}`

  try {
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `m4-starvation-${tenantId.slice(0, 8)}` })
      .execute()
    await db
      .insertInto('object_ref')
      .values({
        id: objectRefId,
        tenant_id: tenantId,
        object_type: 'contact',
        object_id: randomUUID(),
        source_hash: sourceHash,
      })
      .execute()

    const ledger = new PreparedWorkLedgerService(db)
    const backfill = []
    for (let index = 0; index < 10; index += 1) {
      backfill.push(
        await ledger.ensure({
          tenantId,
          objectRefId,
          lane: 'prepared.chunk',
          requirementKey: 'chunks',
          requirementVariant: `backfill-${index}`,
          sourceHash,
          jobVersion: 'starvation-smoke.v1',
          idempotencyKey: `m4-starvation:${objectRefId}:backfill:${index}`,
          priorityClass: 'p5',
        })
      )
    }
    const interactive = await ledger.ensure({
      tenantId,
      objectRefId,
      lane: 'prepared.chunk',
      requirementKey: 'chunks',
      requirementVariant: 'interactive',
      sourceHash,
      jobVersion: 'starvation-smoke.v1',
      idempotencyKey: `m4-starvation:${objectRefId}:interactive`,
      priorityClass: 'p0',
    })
    const admission = new PreparedWorkAdmissionService(db)
    const started = performance.now()
    const pausedBackfill = await admission.evaluate({
      tenantId,
      preparedJobId: backfill[0].id,
      enforceQueueLimits: true,
    })
    const interactiveClaim = await ledger.claim({
      tenantId,
      preparedJobId: interactive.id,
      workerId,
      leaseSeconds: 60,
    })
    const decisionLatencyMs = performance.now() - started
    if (pausedBackfill.admitted || pausedBackfill.reason !== 'interactive_capacity_reserved') {
      throw new Error(`Backfill was not paused for interactive work: ${pausedBackfill.reason}`)
    }
    if (!interactiveClaim.claimed) {
      throw new Error(`Interactive work was not admitted: ${interactiveClaim.reason}`)
    }
    await ledger.cancel({
      tenantId,
      preparedJobId: interactive.id,
      reason: 'starvation_smoke_cleanup',
    })

    await db
      .updateTable('prepared_job')
      .set({ created_at: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000) })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', backfill[0].id)
      .execute()
    const agedClaim = await ledger.claim({
      tenantId,
      preparedJobId: backfill[0].id,
      workerId,
      leaseSeconds: 60,
    })
    if (!agedClaim.claimed || agedClaim.envelope?.priorityClass !== 'p5') {
      throw new Error(`Aged backfill did not make progress: ${agedClaim.reason}`)
    }
    const agedAdmission = await admission.evaluate({
      tenantId,
      preparedJobId: backfill[0].id,
      enforceQueueLimits: true,
    })
    if (agedAdmission.effectivePriority !== 'p1') {
      throw new Error(`Aged backfill did not receive bounded priority aging.`)
    }

    process.stdout.write(
      `${JSON.stringify({
        schema: 'sara.toolbroker.m4.starvation-smoke.v1',
        passed: true,
        backfill_jobs: backfill.length,
        interactive_reserved: true,
        interactive_claimed: true,
        aged_backfill_progressed: true,
        aged_effective_priority: agedAdmission.effectivePriority,
        decision_latency_ms: Number(decisionLatencyMs.toFixed(2)),
        chat_queue_mutations: 0,
        broad_backfill_enabled: false,
      })}\n`
    )
  } finally {
    await db
      .deleteFrom('tenant')
      .where('id', '=', tenantId)
      .execute()
      .catch(() => undefined)
    await db.destroy()
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
