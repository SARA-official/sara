import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

// Executed half of V20260925002000__board_value_revisions.sql (static half:
// scripts/db-v1/board-value-revisions-migration.test.mjs). Fixtures are written by the admin
// connection; every value write under test runs as sara_app through the tenant policy, as the
// runtime role does. The child bump is SECURITY DEFINER and reaches the parent through the
// trigger-only owner policies, so the cascades at the end run as sara_app and service_role.
//
// Revisions are int8 and arrive as strings from node-postgres, so they are compared as strings.

function runtimeUrl(adminUrl: string, tenantId: string, userId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.user_id=${userId} -c app.tenant_role=admin -c app.is_platform_admin=false`
  )
  return url.toString()
}

async function revisionOf(
  pool: pg.Pool,
  table: 'entity_field_value' | 'board_membership_field_value',
  id: string
): Promise<string | null> {
  const result = await pool.query<{ value_revision: string }>(
    `SELECT value_revision FROM public.${table} WHERE id = $1`,
    [id]
  )
  return result.rows[0]?.value_revision ?? null
}

async function childCount(
  pool: pg.Pool,
  table: 'entity_field_value_option' | 'board_membership_field_value_option',
  valueId: string
): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*) AS count FROM public.${table} WHERE value_id = $1`,
    [valueId]
  )
  return Number(result.rows[0].count)
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const userA = randomUUID()
  const userB = randomUUID()
  const entityType = randomUUID()
  const objectRef = randomUUID()
  const board = randomUUID()
  const membership = randomUUID()
  const textField = randomUUID()
  const multiField = randomUUID()
  const boardTextField = randomUUID()
  const boardMultiField = randomUUID()
  const [optionA, optionB, optionC, boardOptionA, boardOptionB] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ]

  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const runtimeA = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantA, userA), max: 1 })
  const runtimeB = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantB, userB), max: 1 })
  let tenantsDeleted = false

  try {
    // ---------------------------------------------------------------- catalog shape
    const columns = await admin.query<{
      table_name: string
      data_type: string
      not_null: boolean
      default_expression: string | null
    }>(`
      SELECT
        attribute.attrelid::regclass::text AS table_name,
        pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type,
        attribute.attnotnull AS not_null,
        pg_catalog.pg_get_expr(default_record.adbin, default_record.adrelid) AS default_expression
      FROM pg_catalog.pg_attribute AS attribute
      LEFT JOIN pg_catalog.pg_attrdef AS default_record
        ON default_record.adrelid = attribute.attrelid
       AND default_record.adnum = attribute.attnum
      WHERE attribute.attrelid IN (
          'public.entity_field_value'::regclass,
          'public.board_membership_field_value'::regclass
        )
        AND attribute.attname = 'value_revision'
        AND NOT attribute.attisdropped
      ORDER BY 1
    `)
    assert.deepEqual(columns.rows, [
      {
        table_name: 'board_membership_field_value',
        data_type: 'bigint',
        not_null: true,
        default_expression: '1',
      },
      {
        table_name: 'entity_field_value',
        data_type: 'bigint',
        not_null: true,
        default_expression: '1',
      },
    ])

    const functions = await admin.query<{
      name: string
      security_definer: boolean
      owner: string
      config: string[] | null
      runtime_execute: boolean
    }>(`
      SELECT
        function_record.proname AS name,
        function_record.prosecdef AS security_definer,
        pg_catalog.pg_get_userbyid(function_record.proowner) AS owner,
        function_record.proconfig AS config,
        pg_catalog.has_function_privilege('sara_app', function_record.oid, 'EXECUTE')
          AS runtime_execute
      FROM pg_catalog.pg_proc AS function_record
      WHERE function_record.oid IN (
          'public.board_value_revision_bump_parent_v1()'::regprocedure,
          'public.board_value_revision_stamp_v1()'::regprocedure
        )
      ORDER BY 1
    `)
    assert.deepEqual(
      functions.rows,
      [
        ['board_value_revision_bump_parent_v1', true],
        ['board_value_revision_stamp_v1', false],
      ].map(([name, securityDefiner]) => ({
        name,
        security_definer: securityDefiner,
        owner: 'sara_migration_admin',
        config: ['search_path=pg_catalog, public'],
        runtime_execute: false,
      }))
    )

    const ownerPolicies = await admin.query<{ table_name: string; name: string; command: string }>(`
      SELECT
        policy.polrelid::regclass::text AS table_name,
        policy.polname AS name,
        policy.polcmd::text AS command
      FROM pg_catalog.pg_policy AS policy
      WHERE policy.polrelid IN (
          'public.entity_field_value'::regclass,
          'public.board_membership_field_value'::regclass
        )
        AND policy.polroles = ARRAY[
          (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_admin')
        ]::oid[]
        AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, true) = 'pg_trigger_depth() > 0'
      ORDER BY 1, 2
    `)
    assert.deepEqual(ownerPolicies.rows, [
      {
        table_name: 'board_membership_field_value',
        name: 'board_membership_field_value_owner_select_v1',
        command: 'r',
      },
      {
        table_name: 'board_membership_field_value',
        name: 'board_membership_field_value_owner_update_v1',
        command: 'w',
      },
      {
        table_name: 'entity_field_value',
        name: 'entity_field_value_owner_select_v1',
        command: 'r',
      },
      {
        table_name: 'entity_field_value',
        name: 'entity_field_value_owner_update_v1',
        command: 'w',
      },
    ])

    // ---------------------------------------------------------------- fixtures (admin)
    await admin.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)`, [
      tenantA,
      `schema-v1-value-revision-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `schema-v1-value-revision-b-${tenantB.slice(0, 8)}`,
    ])
    await admin.query(
      `INSERT INTO public.entity_type_definition (
         id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type
       ) VALUES ($1, $2, 'value_revision_smoke', 'Revision smoke', 'Revision smokes', 'custom', 'generic_record')`,
      [entityType, tenantA]
    )
    await admin.query(
      `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_kind, source_hash)
       VALUES ($1, $2, 'task', $3, 'system_created', 'schema-v1-value-revision-smoke')`,
      [objectRef, tenantA, randomUUID()]
    )
    await admin.query(
      `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
       VALUES ($1, $2, 'Schema V1 value revision smoke', 'none')`,
      [board, tenantA]
    )
    await admin.query(
      `INSERT INTO public.board_membership (id, tenant_id, board_id, object_ref_id)
       VALUES ($1, $2, $3, $4)`,
      [membership, tenantA, board, objectRef]
    )
    await admin.query(
      `INSERT INTO public.entity_field_definition (
         id, tenant_id, entity_type_id, board_id, key, name, field_type, scope
       ) VALUES
         ($1, $5, $6, NULL, 'rev_text', 'Revision text', 'text', 'object'),
         ($2, $5, $6, NULL, 'rev_multi', 'Revision multi', 'multi_select', 'object'),
         ($3, $5, $6, $7, 'rev_board_text', 'Board revision text', 'text', 'board_membership'),
         ($4, $5, $6, $7, 'rev_board_multi', 'Board revision multi', 'multi_select', 'board_membership')`,
      [textField, multiField, boardTextField, boardMultiField, tenantA, entityType, board]
    )
    await admin.query(
      `INSERT INTO public.entity_field_option (id, tenant_id, field_definition_id, key, label)
       VALUES
         ($1, $6, $7, 'a', 'A'),
         ($2, $6, $7, 'b', 'B'),
         ($3, $6, $7, 'c', 'C'),
         ($4, $6, $8, 'a', 'A'),
         ($5, $6, $8, 'b', 'B')`,
      [optionA, optionB, optionC, boardOptionA, boardOptionB, tenantA, multiField, boardMultiField]
    )

    const identity = await runtimeA.query<{ current_user: string }>('SELECT current_user')
    assert.deepEqual(identity.rows, [{ current_user: 'sara_app' }])

    // ---------------------------------------------------------------- entity_field_value, scalar
    const textValue = randomUUID()
    const inserted = await runtimeA.query<{ value_revision: string }>(
      `INSERT INTO public.entity_field_value (
         id, tenant_id, object_ref_id, field_definition_id, field_type, value_text, value_revision
       ) VALUES ($1, $2, $3, $4, 'text', 'first', 99)
       RETURNING value_revision`,
      [textValue, tenantA, objectRef, textField]
    )
    assert.deepEqual(inserted.rows, [{ value_revision: '1' }], 'insert stamps 1, ignoring 99')

    const updated = await runtimeA.query<{ value_revision: string }>(
      `UPDATE public.entity_field_value SET value_text = 'second' WHERE id = $1
       RETURNING value_revision`,
      [textValue]
    )
    assert.deepEqual(updated.rows, [{ value_revision: '2' }])

    const clientHigh = await runtimeA.query<{ value_revision: string }>(
      `UPDATE public.entity_field_value SET value_revision = 1000 WHERE id = $1
       RETURNING value_revision`,
      [textValue]
    )
    assert.deepEqual(clientHigh.rows, [{ value_revision: '3' }], 'client 1000 is ignored')

    const clientZero = await runtimeA.query<{ value_revision: string }>(
      `UPDATE public.entity_field_value SET value_revision = 0 WHERE id = $1
       RETURNING value_revision`,
      [textValue]
    )
    assert.deepEqual(clientZero.rows, [{ value_revision: '4' }], 'client 0 is ignored')

    const noOp = await runtimeA.query<{ value_revision: string }>(
      `UPDATE public.entity_field_value SET value_text = value_text WHERE id = $1
       RETURNING value_revision`,
      [textValue]
    )
    assert.deepEqual(noOp.rows, [{ value_revision: '5' }], 'every update advances')

    const staleCas = await runtimeA.query(
      `UPDATE public.entity_field_value SET value_text = 'stale' WHERE id = $1 AND value_revision = 4`,
      [textValue]
    )
    assert.equal(staleCas.rowCount, 0, 'a stale token matches nothing')

    const upsert = await runtimeA.query<{ id: string; value_revision: string }>(
      `INSERT INTO public.entity_field_value (
         tenant_id, object_ref_id, field_definition_id, field_type, value_text, value_revision
       ) VALUES ($1, $2, $3, 'text', 'upserted', 1)
       ON CONFLICT (tenant_id, object_ref_id, field_definition_id) DO UPDATE
       SET value_text = EXCLUDED.value_text, value_revision = EXCLUDED.value_revision
       RETURNING id, value_revision`,
      [tenantA, objectRef, textField]
    )
    assert.deepEqual(upsert.rows, [{ id: textValue, value_revision: '6' }])

    // Another tenant can neither see nor advance the row.
    const crossTenant = await runtimeB.query(
      `UPDATE public.entity_field_value SET value_text = 'cross' WHERE id = $1`,
      [textValue]
    )
    assert.equal(crossTenant.rowCount, 0)
    assert.equal(await revisionOf(admin, 'entity_field_value', textValue), '6')

    // The CHECK holds on its own, with the stamp trigger bypassed.
    const checkClient = await admin.connect()
    try {
      await checkClient.query('BEGIN')
      await checkClient.query(`SET LOCAL session_replication_role = replica`)
      await assert.rejects(
        checkClient.query(`UPDATE public.entity_field_value SET value_revision = 0 WHERE id = $1`, [
          textValue,
        ]),
        (error: unknown) =>
          error instanceof Error &&
          'code' in error &&
          error.code === '23514' &&
          'constraint' in error &&
          error.constraint === 'entity_field_value_value_revision_check'
      )
    } finally {
      await checkClient.query('ROLLBACK').catch(() => undefined)
      checkClient.release()
    }
    assert.equal(await revisionOf(admin, 'entity_field_value', textValue), '6')

    // ---------------------------------------------------------------- entity_field_value, multi_select
    const multiValue = randomUUID()
    await runtimeA.query(
      `INSERT INTO public.entity_field_value (
         id, tenant_id, object_ref_id, field_definition_id, field_type
       ) VALUES ($1, $2, $3, $4, 'multi_select')`,
      [multiValue, tenantA, objectRef, multiField]
    )
    assert.equal(await revisionOf(runtimeA, 'entity_field_value', multiValue), '1')

    // Row-level: one statement inserting two child rows advances the parent twice.
    await runtimeA.query(
      `INSERT INTO public.entity_field_value_option (tenant_id, value_id, option_id, sort_order)
       VALUES ($1, $2, $3, 0), ($1, $2, $4, 1)`,
      [tenantA, multiValue, optionA, optionB]
    )
    assert.equal(await revisionOf(runtimeA, 'entity_field_value', multiValue), '3')

    await runtimeA.query(
      `DELETE FROM public.entity_field_value_option WHERE value_id = $1 AND option_id = $2`,
      [multiValue, optionA]
    )
    assert.equal(await revisionOf(runtimeA, 'entity_field_value', multiValue), '4')

    await runtimeA.query(
      `UPDATE public.entity_field_value_option SET sort_order = 5 WHERE value_id = $1`,
      [multiValue]
    )
    assert.equal(await revisionOf(runtimeA, 'entity_field_value', multiValue), '5')

    // Deleting an option from the catalogue cascades into the mapping and still advances the value.
    await runtimeA.query(`DELETE FROM public.entity_field_option WHERE id = $1`, [optionB])
    assert.equal(await childCount(runtimeA, 'entity_field_value_option', multiValue), 0)
    assert.equal(await revisionOf(runtimeA, 'entity_field_value', multiValue), '6')

    // Parent deletion cascades to its child rows without error.
    await runtimeA.query(
      `INSERT INTO public.entity_field_value_option (tenant_id, value_id, option_id)
       VALUES ($1, $2, $3)`,
      [tenantA, multiValue, optionC]
    )
    assert.equal(await revisionOf(runtimeA, 'entity_field_value', multiValue), '7')
    const parentDelete = await runtimeA.query(
      `DELETE FROM public.entity_field_value WHERE id = $1`,
      [multiValue]
    )
    assert.equal(parentDelete.rowCount, 1)
    assert.equal(await childCount(admin, 'entity_field_value_option', multiValue), 0)
    assert.equal(await revisionOf(admin, 'entity_field_value', multiValue), null)

    // Re-creating the cell starts again at 1 (ABA on absence is accepted by contract).
    await runtimeA.query(
      `INSERT INTO public.entity_field_value (
         id, tenant_id, object_ref_id, field_definition_id, field_type
       ) VALUES ($1, $2, $3, $4, 'multi_select')`,
      [multiValue, tenantA, objectRef, multiField]
    )
    assert.equal(await revisionOf(runtimeA, 'entity_field_value', multiValue), '1')

    // ---------------------------------------------------------------- board_membership_field_value
    const boardText = randomUUID()
    const boardInserted = await runtimeA.query<{ value_revision: string }>(
      `INSERT INTO public.board_membership_field_value (
         id, tenant_id, board_id, board_membership_id, field_definition_id, field_type,
         field_board_id, value_text, value_revision
       ) VALUES ($1, $2, $3, $4, $5, 'text', $3, 'first', 42)
       RETURNING value_revision`,
      [boardText, tenantA, board, membership, boardTextField]
    )
    assert.deepEqual(boardInserted.rows, [{ value_revision: '1' }])

    const boardUpdated = await runtimeA.query<{ value_revision: string }>(
      `UPDATE public.board_membership_field_value
       SET value_text = 'second', value_revision = 77
       WHERE id = $1
       RETURNING value_revision`,
      [boardText]
    )
    assert.deepEqual(boardUpdated.rows, [{ value_revision: '2' }])

    const boardMulti = randomUUID()
    await runtimeA.query(
      `INSERT INTO public.board_membership_field_value (
         id, tenant_id, board_id, board_membership_id, field_definition_id, field_type,
         field_board_id
       ) VALUES ($1, $2, $3, $4, $5, 'multi_select', $3)`,
      [boardMulti, tenantA, board, membership, boardMultiField]
    )
    assert.equal(await revisionOf(runtimeA, 'board_membership_field_value', boardMulti), '1')
    await runtimeA.query(
      `INSERT INTO public.board_membership_field_value_option (tenant_id, value_id, option_id)
       VALUES ($1, $2, $3), ($1, $2, $4)`,
      [tenantA, boardMulti, boardOptionA, boardOptionB]
    )
    assert.equal(await revisionOf(runtimeA, 'board_membership_field_value', boardMulti), '3')
    await runtimeA.query(
      `DELETE FROM public.board_membership_field_value_option WHERE value_id = $1 AND option_id = $2`,
      [boardMulti, boardOptionA]
    )
    assert.equal(await revisionOf(runtimeA, 'board_membership_field_value', boardMulti), '4')

    const boardParentDelete = await runtimeA.query(
      `DELETE FROM public.board_membership_field_value WHERE id = $1`,
      [boardMulti]
    )
    assert.equal(boardParentDelete.rowCount, 1)
    assert.equal(await childCount(admin, 'board_membership_field_value_option', boardMulti), 0)

    // ---------------------------------------------------------------- deep cascades
    // Rebuild a multi_select Board value with a child row, then delete the Board as sara_app and
    // the tenant as service_role -- neither is a superuser, so the cascades exercise the definer
    // bump the way a real deleter does. Every child trigger must stay quiet.
    await runtimeA.query(
      `INSERT INTO public.board_membership_field_value (
         id, tenant_id, board_id, board_membership_id, field_definition_id, field_type,
         field_board_id
       ) VALUES ($1, $2, $3, $4, $5, 'multi_select', $3)`,
      [boardMulti, tenantA, board, membership, boardMultiField]
    )
    await runtimeA.query(
      `INSERT INTO public.board_membership_field_value_option (tenant_id, value_id, option_id)
       VALUES ($1, $2, $3)`,
      [tenantA, boardMulti, boardOptionB]
    )
    await runtimeA.query(
      `INSERT INTO public.entity_field_value_option (tenant_id, value_id, option_id)
       VALUES ($1, $2, $3)`,
      [tenantA, multiValue, optionC]
    )
    const boardDelete = await runtimeA.query('DELETE FROM public.task_board WHERE id = $1', [board])
    assert.equal(boardDelete.rowCount, 1)
    assert.equal(await revisionOf(admin, 'board_membership_field_value', boardMulti), null)
    assert.equal(await revisionOf(admin, 'board_membership_field_value', boardText), null)
    assert.equal(await childCount(admin, 'board_membership_field_value_option', boardMulti), 0)

    // A non-superuser that may delete tenants but holds nothing on the value tables. Before the
    // bump was a definer function this cascade failed with 42501 inside it.
    const deleter = await admin.connect()
    try {
      await deleter.query('BEGIN')
      await deleter.query('SET LOCAL ROLE service_role')
      const deleterRole = await deleter.query<{
        superuser: boolean
        delete_tenant: boolean
        select_value: boolean
        update_value: boolean
        update_board_value: boolean
      }>(`
        SELECT
          (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS superuser,
          pg_catalog.has_table_privilege('public.tenant', 'DELETE') AS delete_tenant,
          pg_catalog.has_table_privilege('public.entity_field_value', 'SELECT') AS select_value,
          pg_catalog.has_table_privilege('public.entity_field_value', 'UPDATE') AS update_value,
          pg_catalog.has_table_privilege('public.board_membership_field_value', 'UPDATE')
            AS update_board_value
      `)
      assert.deepEqual(deleterRole.rows, [
        {
          superuser: false,
          delete_tenant: true,
          select_value: false,
          update_value: false,
          update_board_value: false,
        },
      ])
      const tenantDelete = await deleter.query('DELETE FROM public.tenant WHERE id IN ($1, $2)', [
        tenantA,
        tenantB,
      ])
      assert.equal(tenantDelete.rowCount, 2)
      await deleter.query('COMMIT')
    } catch (error) {
      await deleter.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      deleter.release()
    }
    tenantsDeleted = true
    assert.equal(await revisionOf(admin, 'entity_field_value', multiValue), null)
    assert.equal(await childCount(admin, 'entity_field_value_option', multiValue), 0)

    process.stdout.write('Schema V1 Board value revision smoke passed.\n')
  } finally {
    await Promise.allSettled([runtimeA.end(), runtimeB.end()])
    if (!tenantsDeleted) {
      await admin
        .query('DELETE FROM public.task_board WHERE tenant_id IN ($1, $2)', [tenantA, tenantB])
        .catch(() => undefined)
      await admin
        .query('DELETE FROM public.tenant WHERE id IN ($1, $2)', [tenantA, tenantB])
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
