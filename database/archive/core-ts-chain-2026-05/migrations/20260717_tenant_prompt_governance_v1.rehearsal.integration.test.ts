import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260717_tenant_prompt_governance_v1'

const databaseUrl =
  process.env.SARA_PROMPT_REHEARSAL_DATABASE_URL || process.env.TEST_DATABASE_URL || null
const rehearsal = databaseUrl ? describe.sequential : describe.skip
const safeDatabaseName = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu

function assertSafeDatabaseUrl(value: string): void {
  const parsed = new URL(value)
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  if (!safeDatabaseName.test(databaseName)) {
    throw new Error(
      `Refusing prompt migration rehearsal database "${databaseName}"; use an isolated test/ci/rehearsal/scratch database.`
    )
  }
}

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  profileA: randomUUID(),
  profileB: randomUUID(),
  promptA: randomUUID(),
  modeA: randomUUID(),
  versionA: randomUUID(),
}

let pool: pg.Pool | null = null
let client: pg.PoolClient | null = null

async function setTenantRole(tenantId: string): Promise<void> {
  await client!.query('SET LOCAL ROLE sara_app')
  await client!.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
}

async function resetRole(): Promise<void> {
  await client!.query('RESET ROLE')
}

async function failureWithinSavepoint(name: string, operation: () => Promise<unknown>) {
  await client!.query(`SAVEPOINT ${name}`)
  try {
    await operation()
    return null
  } catch (error: any) {
    await client!.query(`ROLLBACK TO SAVEPOINT ${name}`)
    return error
  } finally {
    await client!.query(`RELEASE SAVEPOINT ${name}`)
  }
}

rehearsal('SET-M01 tenant prompt migration rehearsal', () => {
  beforeAll(async () => {
    assertSafeDatabaseUrl(databaseUrl!)
    pool = new pg.Pool({ connectionString: databaseUrl!, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')

    const legacyRows = await client.query<{ row_count: string }>(`
      SELECT (
        (SELECT count(*) FROM public.prompt_profiles) +
        (SELECT count(*) FROM public.system_prompts) +
        (SELECT count(*) FROM public.ai_modes) +
        (SELECT count(*) FROM public.ai_mode_versions)
      )::text AS row_count
    `)
    if (legacyRows.rows[0]?.row_count !== '0') {
      throw new Error('Prompt rehearsal fixture must start with empty legacy prompt tables.')
    }

    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [ids.tenantA, `Prompt A ${ids.tenantA}`, ids.tenantB, `Prompt B ${ids.tenantB}`]
    )
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool?.end()
  }, 30_000)

  it('supports independent tenant defaults and hides the other tenant under sara_app', async () => {
    await setTenantRole(ids.tenantA)
    await client!.query(
      `INSERT INTO public.prompt_profiles (id, tenant_id, name, is_default)
       VALUES ($1::uuid, $2::uuid, 'Default', true)`,
      [ids.profileA, ids.tenantA]
    )
    await resetRole()

    await setTenantRole(ids.tenantB)
    await client!.query(
      `INSERT INTO public.prompt_profiles (id, tenant_id, name, is_default)
       VALUES ($1::uuid, $2::uuid, 'Default', true)`,
      [ids.profileB, ids.tenantB]
    )
    await resetRole()

    await setTenantRole(ids.tenantA)
    const visible = await client!.query<{ id: string; tenant_id: string }>(
      'SELECT id, tenant_id FROM public.prompt_profiles ORDER BY id'
    )
    expect(visible.rows).toEqual([{ id: ids.profileA, tenant_id: ids.tenantA }])

    const duplicateDefault = await failureWithinSavepoint('duplicate_default', () =>
      client!.query(
        `INSERT INTO public.prompt_profiles (tenant_id, name, is_default)
         VALUES ($1::uuid, 'Another default', true)`,
        [ids.tenantA]
      )
    )
    expect(duplicateDefault).toMatchObject({ code: '23505' })
    await resetRole()
  })

  it('enforces same-tenant profile/mode ownership at the database boundary', async () => {
    await setTenantRole(ids.tenantA)
    const foreignProfile = await failureWithinSavepoint('foreign_profile', () =>
      client!.query(
        `INSERT INTO public.system_prompts
           (id, tenant_id, profile_id, content, version, is_active)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'cross tenant', 1, true)`,
        [ids.promptA, ids.tenantA, ids.profileB]
      )
    )
    expect(foreignProfile).toMatchObject({ code: '23503' })

    await client!.query(
      `INSERT INTO public.ai_modes
         (id, tenant_id, profile_id, key, label, content, sort_order, is_active)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'standard', 'Standard', '', 0, true)`,
      [ids.modeA, ids.tenantA, ids.profileA]
    )
    await client!.query(
      `INSERT INTO public.ai_mode_versions
         (id, tenant_id, mode_id, content, version)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'v1', 1)`,
      [ids.versionA, ids.tenantA, ids.modeA]
    )
    await resetRole()

    // Rerun after tenant-owned rows exist to prove the migration is idempotent,
    // not merely repeatable while the tables are empty.
    await client!.query(migrationSql)
  })

  it('rehearses forward compensation without dropping tenant ownership', async () => {
    await client!.query(rollbackSql)
    const columns = await client!.query<{ table_name: string }>(
      `
      SELECT table_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND column_name = 'tenant_id'
        AND table_name = ANY($1::text[])
      ORDER BY table_name
    `,
      [['prompt_profiles', 'system_prompts', 'ai_modes', 'ai_mode_versions']]
    )
    expect(columns.rows.map((row) => row.table_name)).toEqual([
      'ai_mode_versions',
      'ai_modes',
      'prompt_profiles',
      'system_prompts',
    ])

    const privilege = await client!.query<{ can_select: boolean }>(`
      SELECT has_table_privilege('sara_app', 'public.prompt_profiles', 'SELECT') AS can_select
    `)
    expect(privilege.rows).toEqual([{ can_select: false }])
  })
})
