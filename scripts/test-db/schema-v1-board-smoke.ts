import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'

import type { Database } from '../../apps/core/src/config/database'
import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

function tenantRuntimeUrl(adminUrl: string, tenantId: string, userId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.user_id=${userId} -c app.tenant_role=admin`
  )
  return url.toString()
}

function database(url: string): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 2 }) }),
  })
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const userA = randomUUID()
  const userB = randomUUID()
  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const runtimeAUrl = tenantRuntimeUrl(target.url, tenantA, userA)
  const runtimeBUrl = tenantRuntimeUrl(target.url, tenantB, userB)
  process.env.NODE_ENV = 'test'
  process.env.DATABASE_URL = runtimeAUrl
  process.env.SARA_BOARD_MEMBERSHIP_MODE = 'legacy'

  const [{ BoardService }, dbA, dbB] = await Promise.all([
    import('../../apps/core/src/services/BoardService'),
    Promise.resolve(database(runtimeAUrl)),
    Promise.resolve(database(runtimeBUrl)),
  ])
  const boardsA = new BoardService(dbA)
  const boardsB = new BoardService(dbB)

  try {
    await admin.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)`, [
      tenantA,
      `schema-v1-board-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `schema-v1-board-b-${tenantB.slice(0, 8)}`,
    ])
    const identity = await sql<{ current_user: string; tenant_id: string }>`
      SELECT current_user, current_setting('app.tenant_id', true) AS tenant_id
    `.execute(dbA)
    assert.deepEqual(identity.rows, [{ current_user: 'sara_app', tenant_id: tenantA }])

    const boardA = await boardsA.create({
      tenantId: tenantA,
      name: 'Schema V1 Fresh/Upgrade Board',
    })
    const boardB = await boardsB.create({ tenantId: tenantB, name: 'Schema V1 other tenant' })
    assert.equal((await boardsA.get(boardA.id, tenantA))?.name, boardA.name)
    assert.equal(await boardsA.get(boardB.id, tenantB), null)
    await assert.rejects(
      boardsA.update(boardB.id, tenantB, { name: 'forbidden cross-tenant update' }),
      /Task board not found/u
    )
    assert.equal(
      (await boardsA.update(boardA.id, tenantA, { name: 'Schema V1 updated' })).name,
      'Schema V1 updated'
    )
    assert.equal((await boardsA.archive(boardA.id, tenantA)).archived_at === null, false)
    assert.deepEqual(await boardsA.list(tenantA), [])
    process.stdout.write('Schema V1 Board/Core tenant smoke passed.\n')
  } finally {
    await Promise.allSettled([dbA.destroy(), dbB.destroy()])
    await admin.query('DELETE FROM public.task_board WHERE tenant_id IN ($1, $2)', [
      tenantA,
      tenantB,
    ])
    await admin.query('DELETE FROM public.tenant WHERE id IN ($1, $2)', [tenantA, tenantB])
    await admin.end()
  }
}

void main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  process.exitCode = 1
})
