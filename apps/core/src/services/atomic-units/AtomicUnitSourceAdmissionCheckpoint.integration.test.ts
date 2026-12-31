import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from './AtomicUnitSourceAdmissionCheckpointContract'

const repositoryRoot = resolve(process.cwd(), '../..')
const migrationId = '20260802010000_semantic_source_admission_checkpoint_v1'
const migrationSha256 = '7f039320375704d2b98c06bae579521e100d81597a53f198136c00f0ce4ff62f'

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error(
    'Semantic source checkpoint rehearsal requires the managed isolated test database'
  )
}

const tenantA = randomUUID()
const tenantB = randomUUID()
const actorId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const accountA = randomUUID()
const accountAOther = randomUUID()
const accountB = randomUUID()
const containerA = randomUUID()
const containerAOther = randomUUID()
const containerB = randomUUID()
const policyRevision = `rules.sha256:${'a'.repeat(64)}`
const policyHash = 'b'.repeat(64)

function reviewedPostconditionSql(): string {
  const result = spawnSync(
    'node',
    [
      '--input-type=module',
      '--eval',
      `
        import { readFileSync } from 'node:fs'
        import { getReviewedMigration } from './scripts/db-forward-shared/reviewed-migrations.mjs'
        const segment = JSON.parse(
          readFileSync('./database/forward/v2/${migrationId}.json', 'utf8')
        )
        process.stdout.write(getReviewedMigration(segment.migration).postconditionSql)
      `,
    ],
    { cwd: repositoryRoot, encoding: 'utf8' }
  )
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

function checkpointInsert(input: {
  tenantId?: string
  sourceFamily?: 'chat' | 'email_message'
  sourceAccountId?: string | null
  externalContainerId?: string | null
}) {
  return sql<{ id: string }>`
    INSERT INTO public.semantic_source_admission_checkpoint (
      tenant_id,
      workspace_key,
      scope_kind,
      owner_user_id,
      source_family,
      source_account_id,
      external_container_id,
      admission_policy_revision,
      admission_policy_hash,
      scan_floor_at
    ) VALUES (
      ${input.tenantId ?? tenantA}::uuid,
      ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}::uuid,
      'tenant',
      NULL,
      ${input.sourceFamily ?? 'email_message'},
      ${input.sourceAccountId ?? accountA}::uuid,
      ${input.externalContainerId ?? containerA}::uuid,
      ${policyRevision},
      ${policyHash},
      '2026-08-01T00:00:00.000Z'::timestamptz
    )
    RETURNING id::text
  `
}

describe('semantic source admission checkpoint extension', () => {
  let pool: pg.Pool
  let db: Kysely<Database>
  let checkpointId: string

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 })
    db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
    await sql`
      INSERT INTO public.tenant (id, name, status, settings)
      VALUES
        (${tenantA}::uuid, 'Checkpoint Tenant A', 'active', '{}'::jsonb),
        (${tenantB}::uuid, 'Checkpoint Tenant B', 'active', '{}'::jsonb)
    `.execute(db)
    await sql`
      INSERT INTO public.user_roles (user_id, tenant_id, role)
      VALUES
        (${actorId}::uuid, ${tenantA}::uuid, 'admin'),
        (${actorId}::uuid, ${tenantB}::uuid, 'admin')
      ON CONFLICT (user_id, tenant_id) DO NOTHING
    `.execute(db)
    await sql`
      INSERT INTO public.integration_account (
        id, tenant_id, user_id, provider, account_label, provider_account_id
      ) VALUES
        (${accountA}::uuid, ${tenantA}::uuid, ${actorId}::uuid,
         'google', 'Checkpoint A', ${`checkpoint-a-${accountA}`}),
        (${accountAOther}::uuid, ${tenantA}::uuid, ${actorId}::uuid,
         'google', 'Checkpoint A Other', ${`checkpoint-a-other-${accountAOther}`}),
        (${accountB}::uuid, ${tenantB}::uuid, ${actorId}::uuid,
         'google', 'Checkpoint B', ${`checkpoint-b-${accountB}`})
    `.execute(db)
    await sql`
      INSERT INTO public.external_container (
        id, tenant_id, user_id, source_provider, source_account_id,
        product, container_type, source_container_id, name
      ) VALUES
        (${containerA}::uuid, ${tenantA}::uuid, ${actorId}::uuid, 'google',
         ${accountA}::uuid, 'mail', 'folder', ${`checkpoint-folder-a-${containerA}`}, 'Folder A'),
        (${containerAOther}::uuid, ${tenantA}::uuid, ${actorId}::uuid, 'google',
         ${accountAOther}::uuid, 'mail', 'folder',
         ${`checkpoint-folder-a-other-${containerAOther}`}, 'Folder A Other'),
        (${containerB}::uuid, ${tenantB}::uuid, ${actorId}::uuid, 'google',
         ${accountB}::uuid, 'mail', 'folder', ${`checkpoint-folder-b-${containerB}`}, 'Folder B')
    `.execute(db)
    checkpointId = (await checkpointInsert({}).execute(db)).rows[0]!.id
  })

  afterAll(async () => {
    if (db) await db.destroy()
  })

  it('binds the checkpoint bytes and exact measured schema head to its Database-v0 child', () => {
    const segment = JSON.parse(
      readFileSync(resolve(repositoryRoot, `database/forward/v2/${migrationId}.json`), 'utf8')
    ) as {
      parent: { path: string; sha256: string }
      migration: { id: string; sha256: string }
      schema_head: {
        public_security_inventory: {
          relations: { sha256: string }
          function_acls: { count: number; sha256: string }
        }
        expected_public_fk_constraints: number
      }
    }
    expect(segment).toMatchObject({
      parent: {
        path: 'database/forward/v2/20260802000000_semantic_source_admission_v1.json',
        sha256: '830811c05692a2819d43f025aa5acb27768c59a3069dbbf65b9a754316c87841',
      },
      migration: { id: migrationId, sha256: migrationSha256 },
      schema_head: {
        public_security_inventory: {
          relations: {
            sha256: '269a67aa8b4f1a50d38e0d2b2da1ed87a98491d8882c1ad634c28a1c907772bf',
          },
          function_acls: {
            count: 291,
            sha256: '5ae0dcfafa3a1a28184a21d901155acc36eb32a8e33f2b19696fce2d501cd4b4',
          },
        },
        expected_public_fk_constraints: 1140,
      },
    })
  })

  it('installs the exact reviewed checkpoint postcondition', async () => {
    await expect(sql.raw(reviewedPostconditionSql()).execute(db)).resolves.toBeDefined()
  })

  it('stores one tenant-bound partition with a semantic keyset alias and no raw provider cursor', async () => {
    const row = await db
      .selectFrom('semantic_source_admission_checkpoint')
      .selectAll()
      .where('id', '=', checkpointId)
      .executeTakeFirstOrThrow()

    expect(row).toMatchObject({
      tenant_id: tenantA,
      workspace_key: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
      scope_kind: 'tenant',
      owner_user_id: null,
      source_family: 'email_message',
      source_account_id: accountA,
      external_container_id: containerA,
      admission_policy_revision: policyRevision,
      admission_policy_hash: policyHash,
      coverage_state: 'idle',
      policy_change_kind: 'none',
      control_state: 'active',
      cursor_completed_at: null,
      cursor_occurred_at: null,
      provider_cursor_state: 'not_applicable',
    })
    expect(Object.keys(row)).not.toContain('provider_cursor')
  })

  it('rejects dangling, cross-tenant, account-container-mismatched and duplicate partitions', async () => {
    await expect(
      checkpointInsert({ sourceAccountId: randomUUID(), externalContainerId: null }).execute(db)
    ).rejects.toMatchObject({ code: '23503' })
    await expect(
      checkpointInsert({ sourceAccountId: accountB, externalContainerId: containerB }).execute(db)
    ).rejects.toMatchObject({ code: '23503' })
    await expect(
      checkpointInsert({
        sourceAccountId: accountA,
        externalContainerId: containerAOther,
      }).execute(db)
    ).rejects.toMatchObject({ code: '23503' })
    await expect(
      checkpointInsert({
        sourceFamily: 'chat',
        sourceAccountId: accountA,
        externalContainerId: containerA,
      }).execute(db)
    ).rejects.toMatchObject({ code: '23514' })
    await expect(checkpointInsert({}).execute(db)).rejects.toMatchObject({ code: '23505' })
  })

  it('fences content-safe codes, policy generations, counters, leases and tenant reads', async () => {
    await expect(
      sql`UPDATE public.semantic_source_admission_checkpoint
          SET gap_count = 1, gap_codes = ARRAY['raw source text']::text[]
          WHERE id = ${checkpointId}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '23514' })

    await expect(
      sql`UPDATE public.semantic_source_admission_checkpoint
          SET admission_policy_hash = ${'c'.repeat(64)}
          WHERE id = ${checkpointId}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '55000' })

    await sql`UPDATE public.semantic_source_admission_checkpoint
              SET discovered_count = 2, eligible_count = 1, lease_generation = 2
              WHERE id = ${checkpointId}::uuid`.execute(db)
    await expect(
      sql`UPDATE public.semantic_source_admission_checkpoint
          SET discovered_count = 1, eligible_count = 1
          WHERE id = ${checkpointId}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '55000' })
    await expect(
      sql`UPDATE public.semantic_source_admission_checkpoint
          SET lease_generation = 1
          WHERE id = ${checkpointId}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '55000' })
    await expect(
      sql`UPDATE public.semantic_source_admission_checkpoint
          SET source_family = 'email_thread'
          WHERE id = ${checkpointId}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '55000' })

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB])
      await client.query('SET LOCAL ROLE sara_app')
      const hidden = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM public.semantic_source_admission_checkpoint
         WHERE tenant_id = $1`,
        [tenantA]
      )
      expect(hidden.rows).toEqual([{ count: '0' }])
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })
})
