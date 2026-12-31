/**
 * Round-trip budget for runtime profile default seeding.
 *
 * `ensureTenantDefaults` runs on the read path of every runtime profile lookup,
 * so it runs several times per chat turn. It is cheap in database execution time
 * and expensive in round trips, which is the cost that dominates worker setup.
 * This test pins the number of statements it issues rather than its duration:
 * duration on a loaded host is noise, statement count is not.
 *
 * The numbers are asserted for both arms because they differ in kind:
 * - the cold arm has to write, so its cost is irreducible seeding work;
 * - the warm arm writes nothing and is the one every chat turn pays.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  dbStatementCounterPlugin,
  measureDbStatements,
  type DbStatementCounterSnapshot,
} from '../../config/db-statement-counter'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { RuntimeProfileResolver } from './RuntimeProfileResolver'
import { RuntimeProfileService } from './RuntimeProfileService'

const tenantId = id()
let db: Kysely<Database>
let countedDb: Kysely<Database>

async function cleanupRuntimeRows() {
  await db.deleteFrom('ai_runtime_profile_binding').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('ai_runtime_profile').where('tenant_id', '=', tenantId).execute()
}

function describeSnapshot(label: string, snapshot: DbStatementCounterSnapshot): void {
  const shapes = snapshot.setup.shapes.map((entry) => `${entry.shape}=${entry.calls}`).join(' ')
  console.log(`[statements] ${label}: total=${snapshot.total} ${shapes}`)
}

describe('runtime profile default seeding round trips', () => {
  beforeAll(async () => {
    db = createTestDb()
    countedDb = db.withPlugin(dbStatementCounterPlugin)
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupRuntimeRows()
  })

  afterAll(async () => {
    await cleanupRuntimeRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('seeds a cold tenant and then costs a bounded number of statements per repeat call', async () => {
    const service = new RuntimeProfileService(countedDb)

    const cold = await measureDbStatements(() => service.ensureTenantDefaults(tenantId))
    describeSnapshot('ensureTenantDefaults cold', cold.snapshot)

    const warm = await measureDbStatements(() => service.ensureTenantDefaults(tenantId))
    describeSnapshot('ensureTenantDefaults warm', warm.snapshot)

    // The warm call has nothing to write. Reading the whole default set is two
    // queries — one per table — so anything above a handful is per-template
    // fan-out. This is the assertion the pre-fix code fails.
    expect(warm.snapshot.total).toBeLessThanOrEqual(2)

    // The cold call has to write, but it must still read in bulk and write in
    // bulk: two reads, one profile insert, one binding insert.
    expect(cold.snapshot.total).toBeLessThanOrEqual(4)

    // Seeding is idempotent regardless of how it is batched.
    const profiles = await db
      .selectFrom('ai_runtime_profile')
      .select('profile_key')
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(profiles.length).toBe(10)
    const bindings = await db
      .selectFrom('ai_runtime_profile_binding')
      .select('runtime_key')
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(bindings.length).toBe(9)
  })

  it('resolves a runtime profile within a bounded number of statements', async () => {
    const service = new RuntimeProfileService(countedDb)
    await service.ensureTenantDefaults(tenantId)

    const resolver = new RuntimeProfileResolver(countedDb)
    const resolved = await measureDbStatements(() =>
      resolver.resolve({ tenantId, runtimeKey: 'canonical_agent.chat' })
    )
    describeSnapshot('resolver.resolve warm', resolved.snapshot)

    expect(resolved.value.source).toBe('runtime_profile_binding')
    // ensureTenantDefaults (<=2) + binding lookup + profile lookup.
    expect(resolved.snapshot.total).toBeLessThanOrEqual(4)
  })

  it('attributes statements to setup and run around the agent run insert', async () => {
    // The counter's phase boundary is the INSERT that stamps
    // agent_session_run.started_at. Prove it splits, rather than trusting that
    // the shape matcher fires, by counting a statement on either side of one.
    const seen = await measureDbStatements(async () => {
      await countedDb.selectFrom('tenant').select('id').where('id', '=', tenantId).execute()
      await countedDb
        .insertInto('agent_session_run')
        .values({ id: id() } as never)
        .execute()
        .catch(() => undefined)
      await countedDb.selectFrom('tenant').select('id').where('id', '=', tenantId).execute()
    })
    describeSnapshot('phase split probe', seen.snapshot)
    expect(seen.snapshot.boundaryObserved).toBe(true)
    expect(seen.snapshot.setup.total).toBe(2)
    expect(seen.snapshot.run.total).toBe(1)
  })
})
