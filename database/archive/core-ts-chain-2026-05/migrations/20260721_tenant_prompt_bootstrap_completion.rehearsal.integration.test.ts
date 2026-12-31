import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from './20260721_tenant_prompt_bootstrap_completion'

const databaseUrl = process.env.TEST_DATABASE_URL || null
const rehearsal = databaseUrl ? describe.sequential : describe.skip
const safeDatabaseName = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu

function assertSafeDatabaseUrl(value: string): void {
  const parsed = new URL(value)
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  if (!safeDatabaseName.test(databaseName)) {
    throw new Error(`Refusing tenant prompt repair rehearsal database "${databaseName}".`)
  }
}

const ids = {
  canonicalTenant: randomUUID(),
  manualTenant: randomUUID(),
  actor: randomUUID(),
  operation: randomUUID(),
  idempotency: randomUUID(),
}

rehearsal('REL-M03 tenant prompt bootstrap repair on isolated PostgreSQL', () => {
  let pool: pg.Pool
  let client: pg.PoolClient

  beforeAll(async () => {
    assertSafeDatabaseUrl(databaseUrl!)
    pool = new pg.Pool({ connectionString: databaseUrl!, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.tenant (id, name, status, settings)
       VALUES ($1, $2, 'active', '{}'::jsonb), ($3, $4, 'active', '{}'::jsonb)`,
      [
        ids.canonicalTenant,
        `REL-M03 canonical ${ids.canonicalTenant}`,
        ids.manualTenant,
        `REL-M03 manual ${ids.manualTenant}`,
      ]
    )
    await client.query(
      `INSERT INTO auth.users (
         id, aud, role, email, email_confirmed_at,
         raw_app_meta_data, raw_user_meta_data, created_at, updated_at
       ) VALUES (
         $1, 'authenticated', 'authenticated', $2, NOW(), $3::jsonb, $4::jsonb, NOW(), NOW()
       )`,
      [
        ids.actor,
        `rel-m03-${ids.actor}@example.test`,
        JSON.stringify({ tenant_id: ids.canonicalTenant }),
        JSON.stringify({ tenant_id: ids.canonicalTenant, full_name: 'REL-M03 rehearsal actor' }),
      ]
    )
    await client.query(
      `INSERT INTO public.tenant_bootstrap_operation (
         id, idempotency_key, request_hash, actor_user_id, reason, request_id,
         tenant_id, tenant_name, owner_email, owner_role, status, current_step,
         steps_json, completed_at
       ) VALUES (
         $1, $2, $3, $4, 'REL-M03 rehearsal', 'rel-m03-rehearsal',
         $5, $6, 'owner@example.test', 'admin', 'succeeded', 'complete',
         '{}'::jsonb, NOW()
       )`,
      [
        ids.operation,
        ids.idempotency,
        'a'.repeat(64),
        ids.actor,
        ids.canonicalTenant,
        `REL-M03 canonical ${ids.canonicalTenant}`,
      ]
    )
    await client.query(migrationSql)
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool?.end()
  }, 30_000)

  it('repairs exactly the successful bootstrap tenant and remains idempotent', async () => {
    const counts = await client.query<{ tenant_id: string; profiles: string; modes: string }>(
      `SELECT tenant.id AS tenant_id,
              (SELECT count(*) FROM public.prompt_profiles p WHERE p.tenant_id = tenant.id)::text AS profiles,
              (SELECT count(*) FROM public.ai_modes m WHERE m.tenant_id = tenant.id)::text AS modes
       FROM public.tenant tenant
       WHERE tenant.id = ANY($1::uuid[])
       ORDER BY tenant.id`,
      [[ids.canonicalTenant, ids.manualTenant]]
    )
    const byTenant = Object.fromEntries(counts.rows.map((row) => [row.tenant_id, row]))
    expect(byTenant[ids.canonicalTenant]).toMatchObject({ profiles: '1', modes: '5' })
    expect(byTenant[ids.manualTenant]).toMatchObject({ profiles: '0', modes: '0' })
  })

  it('records the reconciled prompt step in successful operation evidence', async () => {
    const result = await client.query<{ status: string }>(
      `SELECT steps_json -> 'sara_prompt_defaults' ->> 'status' AS status
       FROM public.tenant_bootstrap_operation WHERE id = $1`,
      [ids.operation]
    )
    expect(result.rows).toEqual([{ status: 'succeeded' }])
  })
})
