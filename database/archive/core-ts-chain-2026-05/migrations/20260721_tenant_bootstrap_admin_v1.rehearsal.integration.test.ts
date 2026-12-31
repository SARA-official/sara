import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from './20260721_tenant_bootstrap_admin_v1'

const databaseUrl = process.env.SARA_TENANT_BOOTSTRAP_REHEARSAL_DATABASE_URL
const rehearsal = databaseUrl ? describe.sequential : describe.skip

rehearsal('SET-M15 tenant bootstrap migration on isolated PostgreSQL', () => {
  let pool: pg.Pool
  let client: pg.PoolClient
  const actorId = '11111111-1111-4111-8111-111111111111'

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl!, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(`
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      DO $block$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_app') THEN
          CREATE ROLE sara_app NOLOGIN;
        END IF;
      END $block$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE auth.users (id UUID PRIMARY KEY);
      INSERT INTO auth.users(id) VALUES ('${actorId}');
      CREATE TABLE public.tenant (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE public.tenant_invitations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL REFERENCES public.tenant(id),
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        invited_by UUID NULL REFERENCES auth.users(id),
        accepted_by UUID NULL REFERENCES auth.users(id),
        accepted_at TIMESTAMPTZ NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE OR REPLACE FUNCTION public.app_is_platform_admin()
      RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
        SELECT COALESCE(current_setting('app.is_platform_admin', true), '') = 'true'
      $$;
      GRANT USAGE ON SCHEMA public, auth TO sara_app;
      GRANT SELECT, INSERT, UPDATE ON public.tenant, public.tenant_invitations TO sara_app;
      GRANT SELECT ON auth.users TO sara_app;
      GRANT EXECUTE ON FUNCTION public.app_is_platform_admin() TO sara_app;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
        GRANT ALL ON TABLES TO sara_app;
    `)
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    if (pool) await pool.end()
  })

  it('creates the durable tables and forced-RLS policies', async () => {
    const result = await client.query(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      WHERE c.oid IN (
        'public.tenant_bootstrap_operation'::regclass,
        'public.tenant_bootstrap_operation_event'::regclass
      )
      ORDER BY c.relname
    `)
    expect(result.rows).toEqual([
      {
        relname: 'tenant_bootstrap_operation',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'tenant_bootstrap_operation_event',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ])

    const privileges = await client.query(`
      SELECT
        has_table_privilege('sara_app', 'public.tenant_bootstrap_operation', 'SELECT,INSERT,UPDATE') AS operation_expected,
        has_table_privilege('sara_app', 'public.tenant_bootstrap_operation', 'DELETE') AS operation_delete_forbidden,
        has_table_privilege('sara_app', 'public.tenant_bootstrap_operation_event', 'SELECT,INSERT') AS event_expected,
        has_table_privilege('sara_app', 'public.tenant_bootstrap_operation_event', 'UPDATE') AS event_update_forbidden,
        has_table_privilege('sara_app', 'public.tenant_bootstrap_operation_event', 'DELETE') AS event_delete_forbidden
    `)
    expect(privileges.rows[0]).toEqual({
      operation_expected: true,
      operation_delete_forbidden: false,
      event_expected: true,
      event_update_forbidden: false,
      event_delete_forbidden: false,
    })
  })

  it('rejects normalized duplicate tenant names', async () => {
    await client.query(`INSERT INTO public.tenant(name) VALUES ('Example GmbH')`)
    await client.query('SAVEPOINT duplicate_name')
    await expect(
      client.query(`INSERT INTO public.tenant(name) VALUES ('  example gmbh  ')`)
    ).rejects.toMatchObject({ code: '23505' })
    await client.query('ROLLBACK TO SAVEPOINT duplicate_name')
  })

  it('fails closed for sara_app without platform authority and allows an authorized append', async () => {
    await client.query('SET LOCAL ROLE sara_app')
    await client.query(`SELECT set_config('app.is_platform_admin', 'false', true)`)
    await client.query('SAVEPOINT unauthorized_insert')
    await expect(
      client.query(
        `INSERT INTO public.tenant_bootstrap_operation (
          idempotency_key, request_hash, actor_user_id, reason, request_id,
          tenant_name, owner_email, owner_role, current_step
        ) VALUES ($1, $2, $3, 'Unauthorized rehearsal', 'request-denied',
          'Denied tenant', 'owner@example.test', 'admin', 'tenant')`,
        ['22222222-2222-4222-8222-222222222222', 'a'.repeat(64), actorId]
      )
    ).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT unauthorized_insert')

    await client.query(`SELECT set_config('app.is_platform_admin', 'true', true)`)
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO public.tenant_bootstrap_operation (
        idempotency_key, request_hash, actor_user_id, reason, request_id,
        tenant_name, owner_email, owner_role, current_step
      ) VALUES ($1, $2, $3, 'Authorized rehearsal', 'request-allowed',
        'Allowed tenant', 'owner@example.test', 'admin', 'tenant') RETURNING id`,
      ['33333333-3333-4333-8333-333333333333', 'b'.repeat(64), actorId]
    )
    await client.query(
      `INSERT INTO public.tenant_bootstrap_operation_event (
        operation_id, actor_user_id, event_type, step_key, status, request_id
      ) VALUES ($1, $2, 'operation_created', 'tenant', 'running', 'request-allowed')`,
      [inserted.rows[0].id, actorId]
    )
    await client.query('RESET ROLE')
  })
})
