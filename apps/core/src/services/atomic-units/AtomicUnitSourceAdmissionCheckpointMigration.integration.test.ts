import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import pg from 'pg'
import { describe, expect, it } from 'vitest'

const repositoryRoot = resolve(process.cwd(), '../..')
const migrationPath = resolve(
  repositoryRoot,
  'database/forward/migrations/20260802010000_semantic_source_admission_checkpoint_v1.sql'
)
const tenantId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const checkpointTimestamp = '2026-08-02T12:34:56.000Z'

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error('Checkpoint migration rehearsal requires the managed isolated test database')
}

describe('semantic source checkpoint migration forced-RLS backfill', () => {
  it('backfills existing rows as the real migration role and removes its temporary policies', async () => {
    const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
    await client.connect()
    try {
      await client.query(
        `INSERT INTO public.tenant (id, name, status, settings)
         VALUES ($1::uuid, 'Checkpoint migration tenant', 'active', '{}'::jsonb)`,
        [tenantId]
      )
      await client.query(
        `INSERT INTO public.semantic_source_admission_checkpoint (
           tenant_id, source_family, scan_floor_at, last_scanned_at
         ) VALUES ($1::uuid, 'chat', $2::timestamptz, $2::timestamptz)`,
        [tenantId, checkpointTimestamp]
      )

      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      const hiddenBefore = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM public.semantic_source_admission_checkpoint
         WHERE tenant_id = $1::uuid`,
        [tenantId]
      )
      expect(hiddenBefore.rows).toEqual([{ count: 0 }])
      await client.query('ROLLBACK')

      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(readFileSync(migrationPath, 'utf8'))
      await client.query('COMMIT')

      const checkpoint = await client.query<{
        admission_policy_revision: string
        admission_policy_hash: string
        coverage_state: string
        backfill_timestamp_matches: boolean
      }>(
        `SELECT
           admission_policy_revision,
           admission_policy_hash,
           coverage_state,
           last_successful_discovery_at IS NOT DISTINCT FROM last_scanned_at
             AS backfill_timestamp_matches
         FROM public.semantic_source_admission_checkpoint
         WHERE tenant_id = $1::uuid`,
        [tenantId]
      )
      expect(checkpoint.rows).toEqual([
        {
          admission_policy_revision: 'chat-explicit-user-only.v1',
          admission_policy_hash: '0674407106a63ef37d4711ddf1105e6af85dc2530b5892745fdcf34711e99985',
          coverage_state: 'current',
          backfill_timestamp_matches: true,
        },
      ])

      const policies = await client.query<{ policyname: string; roles: string; cmd: string }>(
        `SELECT policyname, roles, cmd
         FROM pg_catalog.pg_policies
         WHERE schemaname = 'public'
           AND tablename = 'semantic_source_admission_checkpoint'
         ORDER BY policyname`
      )
      expect(policies.rows).toEqual([
        { policyname: 'sara_app_tenant_isolation', roles: '{sara_app}', cmd: 'ALL' },
      ])

      const rls = await client.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity
         FROM pg_catalog.pg_class
         WHERE oid = 'public.semantic_source_admission_checkpoint'::regclass`
      )
      expect(rls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }])

      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      const hiddenAfter = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM public.semantic_source_admission_checkpoint
         WHERE tenant_id = $1::uuid`,
        [tenantId]
      )
      expect(hiddenAfter.rows).toEqual([{ count: 0 }])
      await client.query('ROLLBACK')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      await client.end()
    }
  })
})
