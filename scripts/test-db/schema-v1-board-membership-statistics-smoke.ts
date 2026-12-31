import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

// Executed half of the train-9 board_membership statistics migration
// (V20260926183600__board_membership_statistics.sql; static half:
// scripts/db-v1/board-membership-statistics-migration.test.mjs). A Fresh database has no rows,
// so the migration's own ANALYZE builds no statistics data there; this smoke seeds a correlated
// fixture, analyzes it, and proves both poles on the same data:
//   * the independence product the planner would use without the object (tenant frequency x
//     Board frequency x rows, read from pg_stats) misses the actual count by about half, so the
//     fixture discriminates;
//   * the planner's actual estimate, with the object, is within 10 % of the actual count.
// Fixtures are written by the admin connection (a superuser, so FORCE RLS does not apply to it).

const BOARD_ROWS = [3_000, 1_000]

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenants = [randomUUID(), randomUUID()]
  const boards = tenants.map(() => BOARD_ROWS.map(() => randomUUID()))
  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  let tenantsDeleted = false

  try {
    // ---------------------------------------------------------------- catalog shape
    const shape = await admin.query<{
      name: string
      relation: string
      kinds: string
      owner: string
      columns: string
      expressions: boolean
    }>(`
      SELECT
        statistics_object.stxnamespace::regnamespace::text || '.' || statistics_object.stxname AS name,
        statistics_object.stxrelid::regclass::text AS relation,
        statistics_object.stxkind::text AS kinds,
        pg_catalog.pg_get_userbyid(statistics_object.stxowner)::text AS owner,
        (
          SELECT string_agg(attribute.attname, ',' ORDER BY attribute.attnum)
          FROM pg_catalog.pg_attribute AS attribute
          WHERE attribute.attrelid = statistics_object.stxrelid
            AND attribute.attnum = ANY (statistics_object.stxkeys::int2[])
        ) AS columns,
        statistics_object.stxexprs IS NOT NULL AS expressions
      FROM pg_catalog.pg_statistic_ext AS statistics_object
      WHERE statistics_object.stxrelid = 'public.board_membership'::regclass
    `)
    assert.deepEqual(shape.rows, [
      {
        name: 'public.board_membership_tenant_board_stats_v1',
        relation: 'board_membership',
        kinds: '{d,f}',
        owner: 'sara_migration_admin',
        columns: 'tenant_id,board_id',
        expressions: false,
      },
    ])

    // ---------------------------------------------------------------- correlated fixture
    // Two tenants, each with a 3,000-row and a 1,000-row Board: board_id determines tenant_id.
    for (const [t, tenantId] of tenants.entries()) {
      await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
        tenantId,
        `schema-v1-membership-statistics-${tenantId.slice(0, 8)}`,
      ])
      for (const [b, boardId] of boards[t]!.entries()) {
        await admin.query(
          `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
           VALUES ($1, $2, $3, 'none')`,
          [boardId, tenantId, `statistics smoke ${b}`]
        )
        await admin.query(
          `WITH refs AS (
             INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash)
             SELECT $1, 'task', gen_random_uuid(), 'system_created', 'schema-v1-membership-statistics-smoke'
             FROM generate_series(1, $3::int)
             RETURNING id
           )
           INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
           SELECT $1, $2, refs.id FROM refs`,
          [tenantId, boardId, BOARD_ROWS[b]]
        )
      }
    }
    await admin.query('ANALYZE public.board_membership')

    const tenantId = tenants[0]!
    const boardId = boards[0]![0]!
    const actual = BOARD_ROWS[0]!

    // ---------------------------------------------------------------- pole 1: without the object
    const frequencies = await admin.query<{ attname: string; frequency: number | null }>(
      `SELECT stats.attname::text AS attname,
              (stats.most_common_freqs)[pg_catalog.array_position(
                stats.most_common_vals::text::uuid[], $2::uuid
              )] AS frequency
         FROM pg_catalog.pg_stats AS stats
        WHERE stats.schemaname = 'public'
          AND stats.tablename = 'board_membership'
          AND stats.attname = 'tenant_id'
       UNION ALL
       SELECT stats.attname::text,
              (stats.most_common_freqs)[pg_catalog.array_position(
                stats.most_common_vals::text::uuid[], $3::uuid
              )]
         FROM pg_catalog.pg_stats AS stats
        WHERE stats.schemaname = 'public'
          AND stats.tablename = 'board_membership'
          AND stats.attname = 'board_id'
       UNION ALL
       SELECT 'reltuples', reltuples::float8 FROM pg_catalog.pg_class WHERE oid = $1::regclass`,
      ['public.board_membership', tenantId, boardId]
    )
    const byName = Object.fromEntries(frequencies.rows.map((row) => [row.attname, row.frequency]))
    assert.ok(byName.tenant_id && byName.board_id && byName.reltuples, JSON.stringify(byName))
    const independent = byName.reltuples! * byName.tenant_id! * byName.board_id!
    assert.ok(
      independent < actual * 0.75,
      `the independence product ${independent.toFixed(0)} must miss ${actual} for the fixture to discriminate`
    )

    // ---------------------------------------------------------------- pole 2: with the object
    const plan = await admin.query<{ 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }>(
      `EXPLAIN (FORMAT JSON)
       SELECT id FROM public.board_membership WHERE tenant_id = $1 AND board_id = $2`,
      [tenantId, boardId]
    )
    const estimate = plan.rows[0]!['QUERY PLAN'][0]!.Plan['Plan Rows']
    assert.ok(
      estimate >= actual * 0.9 && estimate <= actual * 1.1,
      `estimate ${estimate} for ${actual} actual (independence product ${independent.toFixed(0)})`
    )

    // ---------------------------------------------------------------- cleanup
    await admin.query('DELETE FROM public.board_membership WHERE tenant_id = ANY($1::uuid[])', [
      tenants,
    ])
    await admin.query('DELETE FROM public.object_ref WHERE tenant_id = ANY($1::uuid[])', [tenants])
    const deleted = await admin.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
      tenants,
    ])
    assert.equal(deleted.rowCount, 2)
    tenantsDeleted = true

    process.stdout.write(
      `Schema V1 board_membership statistics smoke passed: estimate ${estimate} for ${actual} actual; independence product ${independent.toFixed(0)}.\n`
    )
  } finally {
    if (!tenantsDeleted) {
      await admin
        .query('DELETE FROM public.board_membership WHERE tenant_id = ANY($1::uuid[])', [tenants])
        .catch(() => undefined)
      await admin
        .query('DELETE FROM public.object_ref WHERE tenant_id = ANY($1::uuid[])', [tenants])
        .catch(() => undefined)
      await admin
        .query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [tenants])
        .catch(() => undefined)
    }
    await admin.end()
  }
}

void main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  process.exitCode = 1
})
