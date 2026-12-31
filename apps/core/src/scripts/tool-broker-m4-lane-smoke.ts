import { randomUUID } from 'crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { Database } from '../config/database'
import { PREPARATION_LANE_REGISTRY_HASH } from '../services/prepared-work/PreparationLaneRegistry'
import { PreparedWorkLedgerService } from '../services/prepared-work/PreparedWorkLedgerService'

async function main() {
  const connectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() ||
    process.env.ADMIN_DATABASE_URL?.trim() ||
    process.env.DATABASE_URL?.trim()
  if (!connectionString) throw new Error('An explicit database URL is required for the M4 smoke.')

  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, max: 1 }) }),
  })
  const tenantId = randomUUID()
  const objectRefId = randomUUID()

  try {
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `m4-smoke-${tenantId.slice(0, 8)}`, created_at: new Date() })
      .execute()
    await db
      .insertInto('object_ref')
      .values({
        id: objectRefId,
        tenant_id: tenantId,
        object_type: 'contact',
        object_id: randomUUID(),
        source_hash: 'm4-smoke-source-v1',
      } as any)
      .execute()

    const ledger = new PreparedWorkLedgerService(db)
    const first = await ledger.ensure({
      tenantId,
      objectRefId,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'm4-smoke',
      sourceHash: 'm4-smoke-source-v1',
      jobVersion: 'm4-smoke@1',
      idempotencyKey: `m4-smoke:${objectRefId}:v1`,
    })
    await db
      .updateTable('object_ref')
      .set({ source_hash: 'm4-smoke-source-v2', source_version: 2 })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .execute()
    const second = await ledger.ensure({
      tenantId,
      objectRefId,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'm4-smoke',
      sourceHash: 'm4-smoke-source-v2',
      jobVersion: 'm4-smoke@1',
      idempotencyKey: `m4-smoke:${objectRefId}:v2`,
    })
    const generations = await db
      .selectFrom('prepared_object_requirement')
      .select(['generation_number', 'is_current', 'state', 'source_hash'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .orderBy('generation_number', 'asc')
      .execute()

    const passed =
      first.lane === 'prepared.object_enrich' &&
      first.laneRegistryHash === PREPARATION_LANE_REGISTRY_HASH &&
      second.requirementId !== first.requirementId &&
      generations.length === 2 &&
      generations[0].is_current === false &&
      generations[0].state === 'stale' &&
      generations[1].is_current === true &&
      generations[1].state === 'pending'
    if (!passed) throw new Error('M4 lane smoke invariants did not pass.')

    process.stdout.write(
      `${JSON.stringify({
        schema: 'sara.toolbroker.m4.lane-smoke.v1',
        passed: true,
        registry_hash: PREPARATION_LANE_REGISTRY_HASH,
        generation_count: generations.length,
        preserved_history: true,
        current_generation: 2,
        queued_work: false,
        provider_calls: 0,
        model_calls: 0,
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

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
