import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

const migrationSql = readFileSync(
  new URL(
    '../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260928123112__board_custom_record_version.sql',
    import.meta.url
  ),
  'utf8'
)

function runtimeUrl(adminUrl: string, tenantId: string, userId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.user_id=${userId} -c app.tenant_role=admin -c app.is_platform_admin=false`
  )
  return url.toString()
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const userA = randomUUID()
  const userB = randomUUID()
  const typeA = randomUUID()
  const typeB = randomUUID()
  const recordA = randomUUID()
  const recordB = randomUUID()
  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const runtimeA = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantA, userA), max: 1 })
  const runtimeB = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantB, userB), max: 1 })

  try {
    const shape = await admin.query<{
      data_type: string
      not_null: boolean
      default_expression: string
      owner: string
      rls: boolean
      force_rls: boolean
    }>(`
      SELECT pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type,
             attribute.attnotnull AS not_null,
             pg_catalog.pg_get_expr(column_default.adbin, column_default.adrelid) AS default_expression,
             pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
             relation.relrowsecurity AS rls,
             relation.relforcerowsecurity AS force_rls
      FROM pg_catalog.pg_attribute AS attribute
      JOIN pg_catalog.pg_class AS relation ON relation.oid = attribute.attrelid
      JOIN pg_catalog.pg_attrdef AS column_default
        ON column_default.adrelid = attribute.attrelid AND column_default.adnum = attribute.attnum
      WHERE attribute.attrelid = 'public.custom_entity_record'::regclass
        AND attribute.attname = 'record_version'
        AND NOT attribute.attisdropped
    `)
    assert.deepEqual(shape.rows, [
      {
        data_type: 'bigint',
        not_null: true,
        default_expression: '1',
        owner: 'sara_migration_admin',
        rls: true,
        force_rls: true,
      },
    ])

    await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)', [
      tenantA,
      `board-record-version-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `board-record-version-b-${tenantB.slice(0, 8)}`,
    ])
    await admin.query(
      `INSERT INTO public.entity_type_definition
         (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type)
       VALUES
         ($1, $2, 'version_smoke', 'Version smoke', 'Version smokes', 'custom', 'generic_record'),
         ($3, $4, 'version_smoke', 'Version smoke', 'Version smokes', 'custom', 'generic_record')`,
      [typeA, tenantA, typeB, tenantB]
    )
    await admin.query(
      `INSERT INTO public.custom_entity_record
         (id, tenant_id, entity_type_id, title, created_by_type)
       VALUES ($1, $2, $3, 'A', 'system'), ($4, $5, $6, 'B', 'system')`,
      [recordA, tenantA, typeA, recordB, tenantB, typeB]
    )

    const visibleA = await runtimeA.query<{ id: string; record_version: string }>(
      'SELECT id, record_version FROM public.custom_entity_record ORDER BY title'
    )
    const visibleB = await runtimeB.query<{ id: string; record_version: string }>(
      'SELECT id, record_version FROM public.custom_entity_record ORDER BY title'
    )
    assert.deepEqual(visibleA.rows, [{ id: recordA, record_version: '1' }])
    assert.deepEqual(visibleB.rows, [{ id: recordB, record_version: '1' }])

    // Rewind only this disposable database's column inside one transaction, then run the actual
    // migration SQL against already-populated rows. Rollback restores the Fresh Schema V1 image.
    const connection = await admin.connect()
    try {
      await connection.query('BEGIN')
      await connection.query('ALTER TABLE public.custom_entity_record DROP COLUMN record_version')
      await connection.query('SET LOCAL ROLE sara_migration_admin')
      await connection.query(migrationSql)
      await connection.query('RESET ROLE')
      const backfilled = await connection.query<{ id: string; record_version: string }>(
        'SELECT id, record_version FROM public.custom_entity_record ORDER BY title'
      )
      assert.deepEqual(backfilled.rows, [
        { id: recordA, record_version: '1' },
        { id: recordB, record_version: '1' },
      ])
    } finally {
      await connection.query('ROLLBACK')
      connection.release()
    }

    const runtimeDefault = await runtimeA.query<{ record_version: string }>(
      `INSERT INTO public.custom_entity_record
         (tenant_id, entity_type_id, title, created_by_type, created_by_id)
       VALUES ($1, $2, 'A new', 'user', $3)
       RETURNING record_version`,
      [tenantA, typeA, userA]
    )
    assert.deepEqual(runtimeDefault.rows, [{ record_version: '1' }])
    const crossTenant = await runtimeA.query(
      'UPDATE public.custom_entity_record SET title = $1 WHERE id = $2',
      ['foreign', recordB]
    )
    assert.equal(crossTenant.rowCount, 0, 'tenant RLS still fences updates')
  } finally {
    await Promise.allSettled([runtimeA.end(), runtimeB.end()])
    try {
      await admin.query('DELETE FROM public.tenant WHERE id IN ($1, $2)', [tenantA, tenantB])
    } finally {
      await admin.end()
    }
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
  process.exitCode = 1
})
