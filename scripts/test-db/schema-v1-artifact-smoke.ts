import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

// Executed half of PPW-102 train 13 (static half: scripts/db-v1/artifact-identity-migration.test.mjs).
// Idioms: schema-v1-board-record-version-smoke.ts (shape deep-equal, runtimeUrl, crossTenant 0-row
// RLS proof) and fixtures.sql:60-125 (auth.users -> user_profiles -> user_roles seeding order).
// Fixtures go in through the admin connection (superuser; FORCE RLS does not apply) while every
// artifact write under test runs as sara_app through the owner-private / tenant policies.

const TABLES = [
  'artifact_instance',
  'artifact_revision',
  'artifact_output',
  'artifact_relation',
  'artifact_render_operation',
] as const

function runtimeUrl(adminUrl: string, tenantId: string, userId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.user_id=${userId} -c app.tenant_role=admin -c app.is_platform_admin=false`
  )
  return url.toString()
}

async function expectPgError(
  label: string,
  code: string,
  attempt: () => Promise<unknown>
): Promise<void> {
  await assert.rejects(
    attempt,
    (error: unknown) => {
      const pgError = error as { code?: string }
      assert.equal(pgError.code, code, `${label}: expected pg ${code}, got ${pgError.code}`)
      return true
    },
    label
  )
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const ownerA = randomUUID()
  const ownerB = randomUUID()
  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const runtimeA = new pg.Pool({
    connectionString: runtimeUrl(target.url, tenantA, ownerA),
    max: 1,
  })
  const runtimeB = new pg.Pool({
    connectionString: runtimeUrl(target.url, tenantB, ownerB),
    max: 1,
  })

  try {
    // 1 — catalog shape: five new tables, migration-owner, forced RLS, exactly one
    //     sara_app_tenant_isolation policy per table.
    const shape = await admin.query<{
      relname: string
      owner: string
      rls: boolean
      force_rls: boolean
      policies: string[]
    }>(
      `
      SELECT c.relname,
             pg_catalog.pg_get_userbyid(c.relowner) AS owner,
             c.relrowsecurity AS rls,
             c.relforcerowsecurity AS force_rls,
             (SELECT array_agg(p.policyname::text ORDER BY p.policyname)
                FROM pg_catalog.pg_policies p
               WHERE p.tablename = c.relname AND p.schemaname = 'public') AS policies
      FROM pg_catalog.pg_class c
      WHERE c.oid = ANY($1::regclass[])
      ORDER BY c.relname
    `,
      [TABLES.map((table) => `public.${table}`)]
    )
    assert.deepEqual(
      shape.rows.map((row) => ({ ...row, policies: row.policies ?? [] })),
      [...TABLES].sort().map((table) => ({
        relname: table,
        owner: 'sara_migration_admin',
        rls: true,
        force_rls: true,
        policies: ['sara_app_tenant_isolation'],
      })),
      'exactly the five artifact tables, owner-enforced, one isolation policy each'
    )

    // 2 — fixtures (admin, in FK order): tenants, auth users, profiles, memberships.
    await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)', [
      tenantA,
      `ppw-artifact-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `ppw-artifact-b-${tenantB.slice(0, 8)}`,
    ])
    for (const [userId, email] of [
      [ownerA, `ppw-owner-a-${ownerA.slice(0, 8)}@test.example.com`],
      [ownerB, `ppw-owner-b-${ownerB.slice(0, 8)}@test.example.com`],
    ] as const) {
      await admin.query(
        `INSERT INTO auth.users
           (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data,
            created_at, updated_at)
         VALUES ($1, 'authenticated', 'authenticated', $2, 'x', '{}'::jsonb, '{}'::jsonb,
                now(), now())`,
        [userId, email]
      )
    }
    await admin.query(
      `INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id, role)
       VALUES ($1, $1, $2, 'PPW Owner A', $3, 'admin'), ($4, $4, $5, 'PPW Owner B', $6, 'admin')`,
      [
        ownerA,
        `ppw-owner-a-${ownerA.slice(0, 8)}@test.example.com`,
        tenantA,
        ownerB,
        `ppw-owner-b-${ownerB.slice(0, 8)}@test.example.com`,
        tenantB,
      ]
    )
    await admin.query(
      `INSERT INTO public.user_roles (user_id, tenant_id, role)
       VALUES ($1, $2, 'admin'), ($3, $4, 'admin')`,
      [ownerA, tenantA, ownerB, tenantB]
    )

    // 3 — deferred current_revision pointer works as the owner in ONE transaction.
    const instanceId = randomUUID()
    const revisionId = randomUUID()
    const sha64 = 'a'.repeat(64)
    {
      const client = await runtimeA.connect()
      try {
        await client.query('BEGIN')
        await client.query(
          `INSERT INTO public.artifact_instance
             (id, tenant_id, public_id, owner_user_id, artifact_type, title, summary)
           VALUES ($1, $2, 'ppw-smoke-chart', $3, 'chart', 'PPW smoke chart', 'executed smoke')`,
          [instanceId, tenantA, ownerA]
        )
        await client.query(
          `INSERT INTO public.artifact_revision
             (id, tenant_id, artifact_id, revision_number, source_schema_version, source_kind,
              source_sha256)
           VALUES ($1, $2, $3, 1, 1, 'agent_created', $4)`,
          [revisionId, tenantA, instanceId, sha64]
        )
        await client.query(
          'UPDATE public.artifact_instance SET current_revision_id = $1 WHERE id = $2',
          [revisionId, instanceId]
        )
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    }
    const pointer = await runtimeA.query<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM public.artifact_instance WHERE id = $1',
      [instanceId]
    )
    assert.deepEqual(pointer.rows, [{ current_revision_id: revisionId }])

    // Monotone revision numbers and the sha digest CHECK are enforced.
    await expectPgError('duplicate revision_number', '23505', () =>
      runtimeA.query(
        `INSERT INTO public.artifact_revision
           (tenant_id, artifact_id, revision_number, source_schema_version, source_kind,
            source_sha256)
         VALUES ($1, $2, 1, 1, 'agent_created', $3)`,
        [tenantA, instanceId, sha64]
      )
    )
    await expectPgError('source_sha256 shape', '23514', () =>
      runtimeA.query(
        `INSERT INTO public.artifact_revision
           (tenant_id, artifact_id, revision_number, source_schema_version, source_kind,
            source_sha256)
         VALUES ($1, $2, 2, 1, 'agent_created', 'short')`,
        [tenantA, instanceId]
      )
    )

    // 4 — owner privacy and append-only revision.
    const foreign = await runtimeB.query('SELECT id FROM public.artifact_instance', [])
    assert.deepEqual(foreign.rows, [], 'other tenant sees zero instances')
    const crossOwner = await runtimeA.query(
      'UPDATE public.artifact_instance SET title = $1 WHERE tenant_id = $2',
      ['hijack', tenantB]
    )
    assert.equal(crossOwner.rowCount, 0, 'RLS filters foreign tenants entirely')
    await expectPgError('revision is append-only for sara_app', '42501', () =>
      runtimeA.query('DELETE FROM public.artifact_revision WHERE tenant_id = $1', [tenantA])
    )
    await expectPgError('revision has no UPDATE grant', '42501', () =>
      runtimeA.query('UPDATE public.artifact_revision SET locale = $1 WHERE tenant_id = $2', [
        'de',
        tenantA,
      ])
    )

    // 5 — output slot lifecycle (binding columns writable, identity columns not).
    const outputId = randomUUID()
    await runtimeA.query(
      `INSERT INTO public.artifact_output (id, tenant_id, revision_id, format, role)
       VALUES ($1, $2, $3, 'pdf', 'primary')`,
      [outputId, tenantA, revisionId]
    )
    await expectPgError('ready requires full binding', '23514', () =>
      runtimeA.query('UPDATE public.artifact_output SET state = $1 WHERE id = $2', [
        'ready',
        outputId,
      ])
    )
    await runtimeA.query(
      `UPDATE public.artifact_output
          SET state = 'ready', asset_version_id = $1, byte_sha256 = $2, mime = 'application/pdf',
              size_bytes = 1234
        WHERE id = $3`,
      [randomUUID(), sha64, outputId]
    )
    await expectPgError('format is identity, not grantable', '42501', () =>
      runtimeA.query('UPDATE public.artifact_output SET format = $1 WHERE id = $2', [
        'png',
        outputId,
      ])
    )

    // terminal shapes (review 17:14Z): failed must not keep bytes, retired must keep them,
    // and the retired slot re-binds to ready — the swap promised by this migration's header.
    await expectPgError('failed cannot hold a binding', '23514', () =>
      runtimeA.query(
        `UPDATE public.artifact_output
            SET state = 'failed', mime = 'application/pdf', size_bytes = 1
          WHERE id = $1`,
        [outputId]
      )
    )
    await runtimeA.query(
      `UPDATE public.artifact_output
          SET state = 'retired', asset_version_id = $1, byte_sha256 = $2, mime = 'application/pdf',
              size_bytes = 1234
        WHERE id = $3`,
      [randomUUID(), sha64, outputId]
    )
    await runtimeA.query(
      `UPDATE public.artifact_output
          SET state = 'ready', asset_version_id = $1, byte_sha256 = $2
        WHERE id = $3`,
      [randomUUID(), sha64, outputId]
    )
    const rebindRow = await runtimeA.query<{ state: string }>(
      'SELECT state FROM public.artifact_output WHERE id = $1',
      [outputId]
    )
    assert.deepEqual(rebindRow.rows, [{ state: 'ready' }], 'retired slot re-binds to ready')

    // 6 — relation edges: dedupe, self-loop and message-part tool_call rules.
    const taskResultRef = randomUUID()
    await runtimeA.query(
      `INSERT INTO public.artifact_relation
         (tenant_id, from_kind, from_id, to_kind, to_id, relation_type)
       VALUES ($1, 'artifact_revision', $2, 'task_result', $3, 'renders_from')`,
      [tenantA, revisionId, taskResultRef]
    )
    await expectPgError('edge dedupe', '23505', () =>
      runtimeA.query(
        `INSERT INTO public.artifact_relation
           (tenant_id, from_kind, from_id, to_kind, to_id, relation_type)
         VALUES ($1, 'artifact_revision', $2, 'task_result', $3, 'renders_from')`,
        [tenantA, revisionId, taskResultRef]
      )
    )
    await expectPgError('self-loop rejected', '23514', () =>
      runtimeA.query(
        `INSERT INTO public.artifact_relation
           (tenant_id, from_kind, from_id, to_kind, to_id, relation_type)
         VALUES ($1, 'artifact_revision', $2, 'artifact_revision', $2, 'supersedes')`,
        [tenantA, revisionId]
      )
    )
    await expectPgError('message_part edge needs the causative tool_call', '23514', () =>
      runtimeA.query(
        `INSERT INTO public.artifact_relation
           (tenant_id, from_kind, from_id, to_kind, to_id, relation_type)
         VALUES ($1, 'artifact_revision', $2, 'message_part', $3, 'attached_to')`,
        [tenantA, revisionId, randomUUID()]
      )
    )

    // 7 — render operation: idempotency, state machine, fence CAS, outbox shape.
    const operationKey = `ppw-smoke-${operationSeed()}`
    const operationId = randomUUID()
    await runtimeA.query(
      `INSERT INTO public.artifact_render_operation
         (id, tenant_id, artifact_id, revision_id, requested_formats_json, idempotency_key)
       VALUES ($1, $2, $3, $4, '["pdf"]'::jsonb, $5)`,
      [operationId, tenantA, instanceId, revisionId, operationKey]
    )
    await expectPgError('idempotency key is tenant-unique', '23505', () =>
      runtimeA.query(
        `INSERT INTO public.artifact_render_operation
           (tenant_id, artifact_id, revision_id, requested_formats_json, idempotency_key)
         VALUES ($1, $2, $3, '["pdf"]'::jsonb, $4)`,
        [tenantA, instanceId, revisionId, operationKey]
      )
    )
    await expectPgError('running needs started_at', '23514', () =>
      runtimeA.query(
        'UPDATE public.artifact_render_operation SET state = $1, fence = fence + 1 WHERE id = $2',
        ['running', operationId]
      )
    )
    const claimed = await runtimeA.query<{ fence: string }>(
      `UPDATE public.artifact_render_operation
          SET state = 'running', started_at = now(), fence = fence + 1
        WHERE id = $1 AND fence = 1
        RETURNING fence`,
      [operationId]
    )
    assert.deepEqual(claimed.rows, [{ fence: '2' }], 'fence CAS advances exactly one')
    const staleClaim = await runtimeA.query(
      `UPDATE public.artifact_render_operation SET attempt = attempt + 1
        WHERE id = $1 AND fence = 1`,
      [operationId]
    )
    assert.equal(staleClaim.rowCount, 0, 'a stale fence cannot write')
    await expectPgError('requested formats are identity', '42501', () =>
      runtimeA.query(
        `UPDATE public.artifact_render_operation SET requested_formats_json = '["svg"]'::jsonb
          WHERE id = $1`,
        [operationId]
      )
    )
    await expectPgError('delivering needs a live lease', '23514', () =>
      runtimeA.query(
        'UPDATE public.artifact_render_operation SET outbox_state = $1 WHERE id = $2',
        ['delivering', operationId]
      )
    )

    // 8 — tenant cascade through the composite chains (admin).
    await admin.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [[tenantA]])
    for (const table of TABLES) {
      const residue = await admin.query(
        `SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`,
        [tenantA]
      )
      assert.equal(residue.rows[0]?.n, 0, `${table} cascaded with the tenant`)
    }
    process.stdout.write('schema-v1-artifact-smoke: all sections passed\n')
  } finally {
    try {
      for (const table of [...TABLES].reverse()) {
        await admin
          .query(`DELETE FROM public.${table} WHERE tenant_id = ANY($1::uuid[])`, [
            [tenantA, tenantB],
          ])
          .catch(() => undefined)
      }
      await admin
        .query('DELETE FROM public.user_roles WHERE tenant_id = ANY($1::uuid[])', [
          [tenantA, tenantB],
        ])
        .catch(() => undefined)
      await admin
        .query('DELETE FROM public.user_profiles WHERE tenant_id = ANY($1::uuid[])', [
          [tenantA, tenantB],
        ])
        .catch(() => undefined)
      await admin
        .query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]])
        .catch(() => undefined)
      await admin
        .query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [[tenantA, tenantB]])
        .catch(() => undefined)
    } finally {
      await Promise.allSettled([admin.end(), runtimeA.end(), runtimeB.end()])
    }
  }
}

function operationSeed(): string {
  return randomUUID().slice(0, 8)
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  process.exitCode = 1
})
