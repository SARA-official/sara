import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

// Executed half of the train-8 Board primary entity type migration (placeholder file name
// V20260925224500__board_primary_entity_type.sql; static half:
// scripts/db-v1/board-primary-entity-type-migration.test.mjs). Fixtures are written by the admin
// connection; every Board write under test runs as sara_app through the tenant policy, as the
// runtime role does. The native Task types are created by the fixture because no tenant
// initializer exists (a tenant created after the migration has none; see the migration header).
//
// version is int8 and arrives as a string from node-postgres, so it is compared as a string.

function runtimeUrl(adminUrl: string, tenantId: string, userId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.user_id=${userId} -c app.tenant_role=admin -c app.is_platform_admin=false`
  )
  return url.toString()
}

function roleUrl(adminUrl: string, role: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set('options', `-c role=${role}`)
  return url.toString()
}

function hasCode(code: string, pattern?: RegExp) {
  return (error: unknown): boolean =>
    error instanceof Error &&
    'code' in error &&
    error.code === code &&
    (pattern === undefined || pattern.test(error.message))
}

async function boardState(
  pool: pg.Pool,
  boardId: string
): Promise<{ primary_entity_type_id: string | null; version: string } | null> {
  const result = await pool.query<{ primary_entity_type_id: string | null; version: string }>(
    'SELECT primary_entity_type_id, version FROM public.task_board WHERE id = $1',
    [boardId]
  )
  return result.rows[0] ?? null
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const tenantC = randomUUID()
  const userA = randomUUID()
  const userB = randomUUID()
  const userC = randomUUID()
  const taskTypeA = randomUUID()
  const taskTypeB = randomUUID()
  const customTypeA = randomUUID()
  const customTypeB = randomUUID()
  const taskTypeC = randomUUID()
  const customTypeC = randomUUID()
  const tenants = [tenantA, tenantB, tenantC]

  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const runtimeA = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantA, userA), max: 2 })
  const runtimeB = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantB, userB), max: 1 })
  const runtimeC = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantC, userC), max: 1 })
  const serviceRole = new pg.Pool({ connectionString: roleUrl(target.url, 'service_role'), max: 1 })
  let tenantsDeleted = false

  try {
    // ---------------------------------------------------------------- catalog shape
    const columns = await admin.query<{
      name: string
      data_type: string
      not_null: boolean
      default_expression: string | null
    }>(`
      SELECT
        attribute.attname AS name,
        pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type,
        attribute.attnotnull AS not_null,
        pg_catalog.pg_get_expr(default_record.adbin, default_record.adrelid) AS default_expression
      FROM pg_catalog.pg_attribute AS attribute
      LEFT JOIN pg_catalog.pg_attrdef AS default_record
        ON default_record.adrelid = attribute.attrelid
       AND default_record.adnum = attribute.attnum
      WHERE attribute.attrelid = 'public.task_board'::regclass
        AND attribute.attname IN ('primary_entity_type_id', 'version')
        AND NOT attribute.attisdropped
      ORDER BY 1
    `)
    assert.deepEqual(columns.rows, [
      {
        name: 'primary_entity_type_id',
        data_type: 'uuid',
        not_null: false,
        default_expression: null,
      },
      { name: 'version', data_type: 'bigint', not_null: true, default_expression: '1' },
    ])

    const foreignKey = await admin.query<{ definition: string; validated: boolean }>(`
      SELECT pg_catalog.pg_get_constraintdef(oid) AS definition, convalidated AS validated
      FROM pg_catalog.pg_constraint
      WHERE conrelid = 'public.task_board'::regclass
        AND conname = 'task_board_primary_entity_type_tenant_fkey'
    `)
    assert.equal(foreignKey.rowCount, 1)
    assert.match(
      foreignKey.rows[0].definition,
      /^FOREIGN KEY \(tenant_id, primary_entity_type_id\) REFERENCES (public\.)?entity_type_definition\(tenant_id, id\)$/u
    )
    assert.equal(foreignKey.rows[0].validated, true)

    const functions = await admin.query<{
      name: string
      security_definer: boolean
      owner: string
      config: string[] | null
      runtime_execute: boolean
    }>(`
      SELECT
        routine.proname AS name,
        routine.prosecdef AS security_definer,
        pg_catalog.pg_get_userbyid(routine.proowner) AS owner,
        routine.proconfig AS config,
        pg_catalog.has_function_privilege('sara_app', routine.oid, 'EXECUTE') AS runtime_execute
      FROM pg_catalog.pg_proc AS routine
      WHERE routine.oid IN (
          'public.task_board_primary_entity_type_default_v1()'::regprocedure,
          'public.task_board_primary_entity_type_guard_v1()'::regprocedure,
          'public.task_board_version_stamp_v1()'::regprocedure
        )
      ORDER BY 1
    `)
    assert.deepEqual(
      functions.rows,
      [
        'task_board_primary_entity_type_default_v1',
        'task_board_primary_entity_type_guard_v1',
        'task_board_version_stamp_v1',
      ].map((name) => ({
        name,
        security_definer: false,
        owner: 'sara_migration_admin',
        config: ['search_path=pg_catalog, public'],
        runtime_execute: false,
      }))
    )

    const protection = await admin.query<{ name: string; owner: string; forced: boolean }>(`
      SELECT relname AS name, pg_catalog.pg_get_userbyid(relowner) AS owner,
             relrowsecurity AND relforcerowsecurity AS forced
      FROM pg_catalog.pg_class
      WHERE oid IN (
        'public.task_board'::regclass,
        'public.entity_type_definition'::regclass,
        'public.board_membership'::regclass
      )
      ORDER BY 1
    `)
    // `cli.mjs fresh` runs scripts/db-v1/board-ownership-transfer.sql, so on this governed clone
    // board_membership is sara_migration_admin-owned. The migration itself reads it and never
    // alters it, so it holds for either owner; the live cluster may still show supabase_admin.
    assert.deepEqual(protection.rows, [
      { name: 'board_membership', owner: 'sara_migration_admin', forced: true },
      { name: 'entity_type_definition', owner: 'sara_migration_admin', forced: true },
      { name: 'task_board', owner: 'sara_migration_admin', forced: true },
    ])

    // ---------------------------------------------------------------- fixtures (admin)
    await admin.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4), ($5, $6)`, [
      tenantA,
      `schema-v1-primary-type-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `schema-v1-primary-type-b-${tenantB.slice(0, 8)}`,
      tenantC,
      `schema-v1-primary-type-c-${tenantC.slice(0, 8)}`,
    ])
    // No initializer: a tenant created after the migration has no native Task type.
    const seeded = await admin.query(
      'SELECT 1 FROM public.entity_type_definition WHERE tenant_id = ANY($1::uuid[])',
      [tenants]
    )
    assert.equal(seeded.rowCount, 0)
    await admin.query(
      `INSERT INTO public.entity_type_definition (
         id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type,
         backing_object_type, backing_table
       ) VALUES
         ($1, $3, 'task', 'Task', 'Tasks', 'system', 'native_table', 'task', 'task'),
         ($2, $4, 'task', 'Task', 'Tasks', 'system', 'native_table', 'task', 'task')`,
      [taskTypeA, taskTypeB, tenantA, tenantB]
    )
    await admin.query(
      `INSERT INTO public.entity_type_definition (
         id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type
       ) VALUES
         ($1, $3, 'opportunity', 'Opportunity', 'Opportunities', 'custom', 'generic_record'),
         ($2, $4, 'opportunity', 'Opportunity', 'Opportunities', 'custom', 'generic_record')`,
      [customTypeA, customTypeB, tenantA, tenantB]
    )

    const identity = await runtimeA.query<{ current_user: string }>('SELECT current_user')
    assert.deepEqual(identity.rows, [{ current_user: 'sara_app' }])

    // ---------------------------------------------------------------- legacy insert defaults to Task
    const legacyBoard = randomUUID()
    const legacy = await runtimeA.query<{ primary_entity_type_id: string; version: string }>(
      `INSERT INTO public.task_board (id, tenant_id, name, owner_type, version)
       VALUES ($1, $2, 'Legacy Task board', 'none', 99)
       RETURNING primary_entity_type_id, version`,
      [legacyBoard, tenantA]
    )
    assert.deepEqual(legacy.rows, [{ primary_entity_type_id: taskTypeA, version: '1' }])

    // An explicit own-tenant type is kept.
    const customBoard = randomUUID()
    const custom = await runtimeA.query<{ primary_entity_type_id: string }>(
      `INSERT INTO public.task_board (id, tenant_id, name, owner_type, primary_entity_type_id)
       VALUES ($1, $2, 'Opportunity board', 'none', $3)
       RETURNING primary_entity_type_id`,
      [customBoard, tenantA, customTypeA]
    )
    assert.deepEqual(custom.rows, [{ primary_entity_type_id: customTypeA }])

    // Cross-tenant primary type: the tenant-composite key refuses it.
    await assert.rejects(
      runtimeA.query(
        `INSERT INTO public.task_board (tenant_id, name, owner_type, primary_entity_type_id)
         VALUES ($1, 'Cross-tenant board', 'none', $2)`,
        [tenantA, customTypeB]
      ),
      hasCode('23503', /task_board_primary_entity_type_tenant_fkey/u)
    )
    await assert.rejects(
      runtimeA.query('UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2', [
        taskTypeB,
        customBoard,
      ]),
      hasCode('23503')
    )

    // ---------------------------------------------------------------- server-owned version
    const renamed = await runtimeA.query<{ version: string }>(
      `UPDATE public.task_board SET name = 'Legacy Task board, renamed', version = 1000
       WHERE id = $1 RETURNING version`,
      [legacyBoard]
    )
    assert.deepEqual(renamed.rows, [{ version: '2' }], 'client 1000 is ignored')
    const noOp = await runtimeA.query<{ version: string }>(
      'UPDATE public.task_board SET name = name WHERE id = $1 RETURNING version',
      [legacyBoard]
    )
    assert.deepEqual(noOp.rows, [{ version: '3' }], 'every update advances')
    const staleCas = await runtimeA.query(
      `UPDATE public.task_board SET name = 'stale' WHERE id = $1 AND version = 2`,
      [legacyBoard]
    )
    assert.equal(staleCas.rowCount, 0, 'a stale version matches nothing')

    // ---------------------------------------------------------------- mutable while empty
    const retyped = await runtimeA.query<{ primary_entity_type_id: string; version: string }>(
      `UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2
       RETURNING primary_entity_type_id, version`,
      [customTypeA, legacyBoard]
    )
    assert.deepEqual(retyped.rows, [{ primary_entity_type_id: customTypeA, version: '4' }])
    await runtimeA.query('UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2', [
      taskTypeA,
      legacyBoard,
    ])

    // Never cleared once bound.
    await assert.rejects(
      runtimeA.query('UPDATE public.task_board SET primary_entity_type_id = NULL WHERE id = $1', [
        legacyBoard,
      ]),
      hasCode('23514', /cannot be cleared/u)
    )

    // A bound type cannot be deleted.
    await assert.rejects(
      runtimeA.query('DELETE FROM public.entity_type_definition WHERE id = $1', [customTypeA]),
      hasCode('23503', /task_board_primary_entity_type_tenant_fkey/u)
    )

    // ---------------------------------------------------------------- immutable once populated
    const objectRefA = randomUUID()
    await admin.query(
      `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_kind, source_hash)
       VALUES ($1, $2, 'task', $3, 'system_created', 'schema-v1-primary-type-smoke')`,
      [objectRefA, tenantA, randomUUID()]
    )
    await runtimeA.query(
      `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id) VALUES ($1, $2, $3)`,
      [tenantA, legacyBoard, objectRefA]
    )
    const beforeRefusal = await boardState(admin, legacyBoard)
    await assert.rejects(
      runtimeA.query('UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2', [
        customTypeA,
        legacyBoard,
      ]),
      hasCode('23514', /immutable once the Board has memberships/u)
    )
    assert.deepEqual(await boardState(admin, legacyBoard), beforeRefusal)
    // Other columns stay writable on a populated Board.
    const populatedRename = await runtimeA.query(
      `UPDATE public.task_board SET name = 'Populated' WHERE id = $1`,
      [legacyBoard]
    )
    assert.equal(populatedRename.rowCount, 1)

    // Another tenant can neither see nor change the Board.
    const crossTenant = await runtimeB.query(
      'UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2',
      [taskTypeB, customBoard]
    )
    assert.equal(crossTenant.rowCount, 0)

    // service_role has rolbypassrls, so it passes the guard's visibility check; it is refused when
    // the guard reads board_membership, on which it holds no grant. The message is matched too: if
    // board_membership ever gains a service_role grant, this refusal disappears and must be noticed.
    const serviceRoleFlags = await serviceRole.query<{
      bypass: boolean
      membership_select: boolean
    }>(
      `SELECT rolbypassrls AS bypass,
              pg_catalog.has_table_privilege('public.board_membership', 'SELECT') AS membership_select
         FROM pg_catalog.pg_roles WHERE rolname = current_user`
    )
    assert.deepEqual(serviceRoleFlags.rows, [{ bypass: true, membership_select: false }])
    await assert.rejects(
      serviceRole.query('UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2', [
        taskTypeA,
        customBoard,
      ]),
      hasCode('42501', /permission denied for table board_membership/u)
    )
    assert.equal((await boardState(admin, customBoard))?.primary_entity_type_id, customTypeA)

    // ---------------------------------------------------------------- race with a membership insert
    // An uncommitted membership holds FOR KEY SHARE on its Board. The guard's row lock waits for it
    // and then sees the membership, so the concurrent type change is refused.
    const objectRefRace = randomUUID()
    await admin.query(
      `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_kind, source_hash)
       VALUES ($1, $2, 'task', $3, 'system_created', 'schema-v1-primary-type-smoke')`,
      [objectRefRace, tenantA, randomUUID()]
    )
    const membershipWriter = await runtimeA.connect()
    const typeWriter = await runtimeA.connect()
    try {
      await membershipWriter.query('BEGIN')
      await membershipWriter.query(
        `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id) VALUES ($1, $2, $3)`,
        [tenantA, customBoard, objectRefRace]
      )
      let settled = false
      const change = typeWriter
        .query('UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2', [
          taskTypeA,
          customBoard,
        ])
        .finally(() => {
          settled = true
        })
      change.catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 750))
      assert.equal(settled, false, 'the type change waits for the uncommitted membership')
      await membershipWriter.query('COMMIT')
      await assert.rejects(change, hasCode('23514', /immutable once the Board has memberships/u))
    } finally {
      await membershipWriter.query('ROLLBACK').catch(() => undefined)
      membershipWriter.release()
      typeWriter.release()
    }
    assert.equal((await boardState(admin, customBoard))?.primary_entity_type_id, customTypeA)

    // ---------------------------------------------------------------- unbound legacy Board
    // Tenant C has no native Task type yet: the default leaves the Board unbound, never fails.
    const unboundBoard = randomUUID()
    const unbound = await runtimeC.query<{ primary_entity_type_id: string | null }>(
      `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
       VALUES ($1, $2, 'Unbound legacy board', 'none')
       RETURNING primary_entity_type_id`,
      [unboundBoard, tenantC]
    )
    assert.deepEqual(unbound.rows, [{ primary_entity_type_id: null }])
    const objectRefC = randomUUID()
    await admin.query(
      `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_kind, source_hash)
       VALUES ($1, $2, 'task', $3, 'system_created', 'schema-v1-primary-type-smoke')`,
      [objectRefC, tenantC, randomUUID()]
    )
    await runtimeC.query(
      `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id) VALUES ($1, $2, $3)`,
      [tenantC, unboundBoard, objectRefC]
    )
    await admin.query(
      `INSERT INTO public.entity_type_definition (
         id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type,
         backing_object_type, backing_table
       ) VALUES ($1, $2, 'task', 'Task', 'Tasks', 'system', 'native_table', 'task', 'task')`,
      [taskTypeC, tenantC]
    )
    await admin.query(
      `INSERT INTO public.entity_type_definition (
         id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type
       ) VALUES ($1, $2, 'opportunity', 'Opportunity', 'Opportunities', 'custom', 'generic_record')`,
      [customTypeC, tenantC]
    )
    // A populated unbound Board may only complete its binding to the native Task type.
    await assert.rejects(
      runtimeC.query('UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2', [
        customTypeC,
        unboundBoard,
      ]),
      hasCode('23514', /immutable once the Board has memberships/u)
    )
    const completed = await runtimeC.query<{ primary_entity_type_id: string }>(
      `UPDATE public.task_board SET primary_entity_type_id = $1 WHERE id = $2
       RETURNING primary_entity_type_id`,
      [taskTypeC, unboundBoard]
    )
    assert.deepEqual(completed.rows, [{ primary_entity_type_id: taskTypeC }])

    // ---------------------------------------------------------------- tenant deletion still cascades
    const deleted = await admin.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
      tenants,
    ])
    assert.equal(deleted.rowCount, 3)
    tenantsDeleted = true
    const remaining = await admin.query(
      'SELECT 1 FROM public.task_board WHERE tenant_id = ANY($1::uuid[])',
      [tenants]
    )
    assert.equal(remaining.rowCount, 0)

    process.stdout.write('Schema V1 Board primary entity type smoke passed.\n')
  } finally {
    await Promise.allSettled([runtimeA.end(), runtimeB.end(), runtimeC.end(), serviceRole.end()])
    if (!tenantsDeleted) {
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
