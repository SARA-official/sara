/**
 * Isolated-PostgreSQL verification of `V20260924220000__board_query_epoch.sql` (migration train 1,
 * BRD4 slice B's data epoch).
 *
 * Runs against the disposable Schema V1 clone built by `pnpm test-db run --mode schema-v1`, where
 * Flyway has already applied the migration and the synthetic fixtures (two tenants) were inserted
 * afterwards -- so the tenant initializer, not the backfill, created their epoch rows. The backfill
 * is therefore proved separately: one tenant's row is removed and the committed migration file is
 * re-executed as `sara_migration_admin` inside a transaction that is rolled back.
 *
 * Both poles are asserted wherever a pole exists: a bump happens on insert, update and delete and
 * is visible only after commit; it does not happen on rollback, on a rolled-back savepoint, or for
 * a profile column no access decision reads; and a transaction writing many rows advances the
 * epoch once.
 */

import pg from 'pg'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BOARD_NATIVE_ENTITY_ADAPTERS_V1 } from '../../services/BoardNativeEntityAdapters'

const MIGRATION_FILE = resolve(
  __dirname,
  '../../../../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260924220000__board_query_epoch.sql'
)

const ALPHA = '11111111-1111-4111-8111-111111111111'
const BETA = '22222222-2222-4222-8222-222222222222'

/** The accepted census, excluding the native adapters, which are read from the registry itself. */
const NON_ADAPTER_SOURCES = [
  'object_ref',
  'object_relationship',
  'task_board',
  'entity_type_definition',
  'custom_entity_record',
  'entity_field_definition',
  'entity_field_option',
  'entity_field_value',
  'entity_field_value_option',
  'board_membership_field_value',
  'board_membership_field_value_option',
  'board_view_config',
  'user_roles',
  'user_profiles',
] as const

/** Owned by supabase_admin and pinned by verify.sql; covered by the explicit bump instead. */
const EXPLICIT_BUMP_SOURCES = [
  'board_scope',
  'board_membership',
  'board_membership_origin',
  'board_view',
  'board_view_item_position',
] as const

const FUNCTIONS = [
  'public.board_query_epoch_advance_v1(uuid)',
  'public.board_query_epoch_bump_trigger_v1()',
  'public.board_query_epoch_initialize_tenant_v1()',
  'public.board_query_epoch_bump_v1(uuid)',
] as const

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 4 })

let hatId = ''

async function epochOf(tenantId: string): Promise<bigint> {
  const result = await pool.query<{ epoch: string }>(
    'SELECT epoch FROM public.board_query_epoch WHERE tenant_id = $1',
    [tenantId]
  )
  expect(result.rows).toHaveLength(1)
  return BigInt(result.rows[0].epoch)
}

/** A connection acting as the restricted runtime role inside one tenant. */
async function runtimeClient(tenantId: string): Promise<pg.PoolClient> {
  const client = await pool.connect()
  await client.query('SET ROLE sara_app')
  await client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
  await client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
  return client
}

async function releaseRuntime(client: pg.PoolClient): Promise<void> {
  await client.query('ROLLBACK').catch(() => undefined)
  await client.query('RESET ROLE')
  await client.query('RESET app.tenant_id')
  client.release()
}

async function insertTask(client: pg.PoolClient, title: string): Promise<string> {
  const result = await client.query<{ id: string }>(
    'INSERT INTO public.task (tenant_id, hat_id, title) VALUES ($1, $2, $3) RETURNING id',
    [ALPHA, hatId, title]
  )
  return result.rows[0].id
}

describe('BRD4 board_query_epoch migration (Schema V1, isolated)', () => {
  beforeAll(async () => {
    expect(adminUrl).not.toBe('')
    const hat = await pool.query<{ id: string }>(
      "INSERT INTO public.hats (tenant_id, name) VALUES ($1, 'Board query epoch probe') RETURNING id",
      [ALPHA]
    )
    hatId = hat.rows[0].id
  })

  afterAll(async () => {
    await pool.end()
  })

  it('holds exactly one epoch row per tenant, all at a positive epoch', async () => {
    const result = await pool.query<{
      tenants: string
      rows: string
      unmatched: string
      orphaned: string
      nonpositive: string
    }>(`
      SELECT
        (SELECT count(*) FROM public.tenant) AS tenants,
        (SELECT count(*) FROM public.board_query_epoch) AS rows,
        (SELECT count(*) FROM public.tenant AS t
           LEFT JOIN public.board_query_epoch AS e ON e.tenant_id = t.id
          WHERE e.tenant_id IS NULL) AS unmatched,
        (SELECT count(*) FROM public.board_query_epoch AS e
           LEFT JOIN public.tenant AS t ON t.id = e.tenant_id
          WHERE t.id IS NULL) AS orphaned,
        (SELECT count(*) FROM public.board_query_epoch WHERE epoch <= 0) AS nonpositive
    `)
    const row = result.rows[0]
    expect(Number(row.tenants)).toBeGreaterThanOrEqual(2)
    expect(row.rows).toBe(row.tenants)
    expect(row.unmatched).toBe('0')
    expect(row.orphaned).toBe('0')
    expect(row.nonpositive).toBe('0')
  })

  it('has the reviewed column shape: uuid key, int8 epoch, timestamptz updated_at', async () => {
    const result = await pool.query<{
      column_name: string
      data_type: string
      is_nullable: string
    }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'board_query_epoch'
        ORDER BY ordinal_position`
    )
    expect(result.rows).toEqual([
      { column_name: 'tenant_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'epoch', data_type: 'bigint', is_nullable: 'NO' },
      { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    ])
  })

  it('puts the deferred bump trigger on every registered native adapter and every accepted source', async () => {
    const expected = [
      ...new Set([
        ...BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => adapter.backing_table),
        ...NON_ADAPTER_SOURCES,
      ]),
    ].sort()
    expect(expected).toHaveLength(25)

    const result = await pool.query<{ table_name: string }>(
      `SELECT relation.relname AS table_name
         FROM pg_catalog.pg_trigger AS trigger_record
         JOIN pg_catalog.pg_class AS relation ON relation.oid = trigger_record.tgrelid
         JOIN pg_catalog.pg_namespace AS namespace_record ON namespace_record.oid = relation.relnamespace
        WHERE namespace_record.nspname = 'public'
          AND trigger_record.tgname = 'board_query_epoch_bump'
          AND trigger_record.tgfoid = 'public.board_query_epoch_bump_trigger_v1()'::regprocedure
          AND trigger_record.tgconstraint <> 0
          AND trigger_record.tgdeferrable
          AND trigger_record.tginitdeferred
          AND trigger_record.tgenabled = 'O'
          AND (trigger_record.tgtype & 29) = 29
        ORDER BY 1`
    )
    expect(result.rows.map((row) => row.table_name)).toEqual(expected)

    const initializer = await pool.query(
      `SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid = 'public.tenant'::regclass
          AND tgname = 'board_query_epoch_initialize_tenant'
          AND tgfoid = 'public.board_query_epoch_initialize_tenant_v1()'::regprocedure`
    )
    expect(initializer.rowCount).toBe(1)
  })

  it('leaves the five supabase_admin Board tables untriggered, so their coverage is the explicit bump', async () => {
    const result = await pool.query<{ table_name: string; owner: string; epoch_triggers: string }>(
      `SELECT relation.relname AS table_name,
              pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
              (SELECT count(*) FROM pg_catalog.pg_trigger AS t
                WHERE t.tgrelid = relation.oid AND t.tgname LIKE 'board_query_epoch%') AS epoch_triggers
         FROM pg_catalog.pg_class AS relation
        WHERE relation.oid = ANY ($1::regclass[])
        ORDER BY 1`,
      [EXPLICIT_BUMP_SOURCES.map((name) => `public.${name}`)]
    )
    expect(result.rows).toHaveLength(EXPLICIT_BUMP_SOURCES.length)
    for (const row of result.rows) {
      expect(row.owner).toBe('supabase_admin')
      expect(row.epoch_triggers).toBe('0')
    }
  })

  it('owns every function as sara_migration_admin, SECURITY DEFINER, with a fixed search_path', async () => {
    const result = await pool.query<{
      signature: string
      owner: string
      prosecdef: boolean
      proconfig: string[]
      sara_app_execute: boolean
      public_execute: boolean
    }>(
      `SELECT routine.oid::regprocedure::text AS signature,
              pg_catalog.pg_get_userbyid(routine.proowner) AS owner,
              routine.prosecdef,
              routine.proconfig,
              pg_catalog.has_function_privilege('sara_app', routine.oid, 'EXECUTE') AS sara_app_execute,
              EXISTS (
                SELECT 1 FROM pg_catalog.aclexplode(
                  COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
                ) AS privilege WHERE privilege.grantee = 0
              ) AS public_execute
         FROM pg_catalog.pg_proc AS routine
        WHERE routine.oid = ANY ($1::regprocedure[])
        ORDER BY 1`,
      [[...FUNCTIONS]]
    )
    expect(result.rows).toHaveLength(FUNCTIONS.length)
    for (const row of result.rows) {
      expect(row.owner).toBe('sara_migration_admin')
      expect(row.prosecdef).toBe(true)
      expect(row.proconfig).toEqual(['search_path=pg_catalog, public'])
      expect(row.public_execute).toBe(false)
      expect(row.sara_app_execute).toBe(row.signature === 'board_query_epoch_bump_v1(uuid)')
    }
  })

  it('forces RLS, admits sara_app to SELECT only, and grants nothing to browser or platform roles', async () => {
    const table = await pool.query<{
      owner: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(
      `SELECT pg_catalog.pg_get_userbyid(relowner) AS owner, relrowsecurity, relforcerowsecurity
         FROM pg_catalog.pg_class WHERE oid = 'public.board_query_epoch'::regclass`
    )
    expect(table.rows[0]).toEqual({
      owner: 'sara_migration_admin',
      relrowsecurity: true,
      relforcerowsecurity: true,
    })

    const privileges = await pool.query<{ role: string; privilege: string; allowed: boolean }>(
      `SELECT role, privilege,
              pg_catalog.has_table_privilege(role, 'public.board_query_epoch', privilege) AS allowed
         FROM unnest(ARRAY['sara_app', 'service_role', 'anon', 'authenticated']) AS role
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS privilege
        ORDER BY 1, 2`
    )
    for (const row of privileges.rows) {
      expect(row.allowed, `${row.role} ${row.privilege}`).toBe(
        row.role === 'sara_app' && row.privilege === 'SELECT'
      )
    }

    const policies = await pool.query<{ policyname: string; cmd: string; roles: string[] }>(
      `SELECT policyname, cmd, roles::text[] AS roles FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = 'board_query_epoch' ORDER BY policyname`
    )
    expect(policies.rows).toEqual([
      {
        policyname: 'board_query_epoch_owner_insert_v1',
        cmd: 'INSERT',
        roles: ['sara_migration_admin'],
      },
      {
        policyname: 'board_query_epoch_owner_select_v1',
        cmd: 'SELECT',
        roles: ['sara_migration_admin'],
      },
      {
        policyname: 'board_query_epoch_owner_update_v1',
        cmd: 'UPDATE',
        roles: ['sara_migration_admin'],
      },
      { policyname: 'board_query_epoch_tenant_select_v1', cmd: 'SELECT', roles: ['sara_app'] },
    ])
  })

  it('shows the runtime role its own tenant only and refuses a direct write', async () => {
    const client = await runtimeClient(ALPHA)
    try {
      const visible = await client.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM public.board_query_epoch ORDER BY tenant_id'
      )
      expect(visible.rows).toEqual([{ tenant_id: ALPHA }])
      await expect(
        client.query('UPDATE public.board_query_epoch SET epoch = epoch + 1')
      ).rejects.toMatchObject({ code: '42501' })
    } finally {
      await releaseRuntime(client)
    }
  })

  it('advances on insert, update and delete, visibly only after commit', async () => {
    const client = await runtimeClient(ALPHA)
    try {
      const before = await epochOf(ALPHA)

      await client.query('BEGIN')
      const taskId = await insertTask(client, 'epoch insert')
      expect(await epochOf(ALPHA)).toBe(before)
      await client.query('COMMIT')
      expect(await epochOf(ALPHA)).toBe(before + 1n)

      await client.query("UPDATE public.task SET title = 'epoch update' WHERE id = $1", [taskId])
      expect(await epochOf(ALPHA)).toBe(before + 2n)

      await client.query('DELETE FROM public.task WHERE id = $1', [taskId])
      expect(await epochOf(ALPHA)).toBe(before + 3n)

      // The other tenant is untouched by all three.
      const betaBefore = await epochOf(BETA)
      await insertTask(client, 'epoch alpha only')
      expect(await epochOf(BETA)).toBe(betaBefore)
    } finally {
      await releaseRuntime(client)
    }
  })

  it('advances once for a transaction that writes many rows across several sources', async () => {
    const client = await runtimeClient(ALPHA)
    try {
      const before = await epochOf(ALPHA)
      await client.query('BEGIN')
      const first = await insertTask(client, 'batch 1')
      await insertTask(client, 'batch 2')
      await client.query(
        "INSERT INTO public.task (tenant_id, hat_id, title) SELECT $1, $2, 'batch ' || g FROM generate_series(3, 50) AS g",
        [ALPHA, hatId]
      )
      await client.query("UPDATE public.task SET title = 'batch updated' WHERE id = $1", [first])
      await client.query(
        "INSERT INTO public.company (tenant_id, name) VALUES ($1, 'Epoch batch company')",
        [ALPHA]
      )
      await client.query('COMMIT')
      expect(await epochOf(ALPHA)).toBe(before + 1n)
    } finally {
      await releaseRuntime(client)
    }
  })

  it('does not advance when the writing transaction or its savepoint rolls back', async () => {
    const client = await runtimeClient(ALPHA)
    try {
      const before = await epochOf(ALPHA)

      await client.query('BEGIN')
      await insertTask(client, 'rolled back')
      await client.query('ROLLBACK')
      expect(await epochOf(ALPHA)).toBe(before)

      // A rolled-back savepoint discards its deferred events; and an immediate bump inside it is
      // reverted together with its once-per-transaction guard, so a later write still advances.
      await client.query('BEGIN')
      await client.query('SAVEPOINT epoch_probe')
      await insertTask(client, 'savepoint rolled back')
      await client.query('SET CONSTRAINTS ALL IMMEDIATE')
      await insertTask(client, 'savepoint immediate')
      await client.query('ROLLBACK TO SAVEPOINT epoch_probe')
      await client.query('SET CONSTRAINTS ALL DEFERRED')
      await client.query('COMMIT')
      expect(await epochOf(ALPHA)).toBe(before)

      await client.query('BEGIN')
      await client.query('SAVEPOINT epoch_probe')
      await client.query('SELECT public.board_query_epoch_bump_v1($1)', [ALPHA])
      await client.query('ROLLBACK TO SAVEPOINT epoch_probe')
      await insertTask(client, 'after reverted bump')
      await client.query('COMMIT')
      expect(await epochOf(ALPHA)).toBe(before + 1n)
    } finally {
      await releaseRuntime(client)
    }
  })

  it('fires user_profiles only for the columns tenant access reads', async () => {
    const target = await pool.query<{ id: string; role: string }>(
      'SELECT id, role FROM public.user_profiles WHERE tenant_id = $1 ORDER BY id LIMIT 1',
      [ALPHA]
    )
    const { id: profileId, role: originalRole } = target.rows[0]
    const before = await epochOf(ALPHA)

    await pool.query("UPDATE public.user_profiles SET bio = 'epoch probe' WHERE id = $1", [
      profileId,
    ])
    expect(await epochOf(ALPHA)).toBe(before)

    await pool.query("UPDATE public.user_profiles SET role = 'viewer' WHERE id = $1", [profileId])
    expect(await epochOf(ALPHA)).toBe(before + 1n)
    await pool.query('UPDATE public.user_profiles SET role = $2 WHERE id = $1', [
      profileId,
      originalRole,
    ])
    expect(await epochOf(ALPHA)).toBe(before + 2n)
  })

  it('lets the runtime bump its own tenant explicitly and refuses another tenant', async () => {
    const client = await runtimeClient(ALPHA)
    try {
      const before = await epochOf(ALPHA)
      await client.query('BEGIN')
      await client.query('SELECT public.board_query_epoch_bump_v1($1)', [ALPHA])
      await client.query('SELECT public.board_query_epoch_bump_v1($1)', [ALPHA])
      await insertTask(client, 'after explicit bump')
      await client.query('COMMIT')
      expect(await epochOf(ALPHA)).toBe(before + 1n)

      const betaBefore = await epochOf(BETA)
      await expect(
        client.query('SELECT public.board_query_epoch_bump_v1($1)', [BETA])
      ).rejects.toMatchObject({ code: '42501' })
      await expect(
        client.query('SELECT public.board_query_epoch_advance_v1($1)', [BETA])
      ).rejects.toMatchObject({ code: '42501' })
      expect(await epochOf(BETA)).toBe(betaBefore)
    } finally {
      await releaseRuntime(client)
    }
  })

  it('initializes a new tenant at epoch 1 and still lets a tenant with sourced rows be deleted', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const tenant = await client.query<{ id: string }>(
        "INSERT INTO public.tenant (name, status, settings) VALUES ('Epoch probe tenant', 'active', '{}'::jsonb) RETURNING id"
      )
      const tenantId = tenant.rows[0].id
      const initialized = await client.query<{ epoch: string }>(
        'SELECT epoch FROM public.board_query_epoch WHERE tenant_id = $1',
        [tenantId]
      )
      expect(initialized.rows).toEqual([{ epoch: '1' }])

      const hat = await client.query<{ id: string }>(
        "INSERT INTO public.hats (tenant_id, name) VALUES ($1, 'probe') RETURNING id",
        [tenantId]
      )
      await client.query(
        "INSERT INTO public.task (tenant_id, hat_id, title) VALUES ($1, $2, 'probe')",
        [tenantId, hat.rows[0].id]
      )
      await client.query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
      // Fire every pending deferred bump now, after the cascade removed the epoch row: the advance
      // must skip the deleted tenant instead of failing the deletion on the foreign key.
      await client.query('SET CONSTRAINTS ALL IMMEDIATE')
      const remaining = await client.query(
        'SELECT 1 FROM public.board_query_epoch WHERE tenant_id = $1',
        [tenantId]
      )
      expect(remaining.rowCount).toBe(0)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('backfills an existing tenant through forced RLS when the committed file runs as the migration role', async () => {
    const migrationSql = readFileSync(MIGRATION_FILE, 'utf8')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('DELETE FROM public.board_query_epoch WHERE tenant_id = $1', [BETA])
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(migrationSql)
      await client.query('RESET ROLE')
      const restored = await client.query<{ epoch: string }>(
        'SELECT epoch FROM public.board_query_epoch WHERE tenant_id = $1',
        [BETA]
      )
      expect(restored.rows).toEqual([{ epoch: '1' }])
      const forced = await client.query<{ tenant: boolean; epoch: boolean }>(
        `SELECT
           (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.tenant'::regclass) AS tenant,
           (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.board_query_epoch'::regclass) AS epoch`
      )
      expect(forced.rows[0]).toEqual({ tenant: true, epoch: true })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})
