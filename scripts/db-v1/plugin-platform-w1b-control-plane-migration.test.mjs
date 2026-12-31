import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { Client } = require('pg')
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const migrationPath = resolve(
  repositoryRoot,
  'database/archive/schema-v1-folded-2026-10-05/migrations/V20260924230000__plugin_platform_w1b_control_plane.sql'
)
const migrationSql = await readFile(migrationPath, 'utf8')
const integrationEnabled =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  typeof process.env.SARA_TEST_ADMIN_DATABASE_URL === 'string'

const relations = [
  'plugin_catalog',
  'plugin_version',
  'plugin_installation',
  'plugin_release',
  'plugin_publication',
  'plugin_audit',
]

test('W1-B creates exactly the six prefixed public control-plane relations', () => {
  assert.deepEqual(
    [...migrationSql.matchAll(/CREATE TABLE public\.(plugin_[a-z_]+) \(/gu)].map(
      ([, relation]) => relation
    ),
    relations
  )
  assert.doesNotMatch(migrationSql, /\bCREATE SCHEMA\b/iu)
  assert.doesNotMatch(migrationSql, /\bCREATE ROLE\b|\bCREATEROLE\b|\bGRANT CREATE\b/iu)
  assert.doesNotMatch(migrationSql, /plugin_platform|permission_grant/u)
  assert.match(migrationSql, /current_user <> 'sara_migration_admin'/u)
})

test('every W1-B relation is migration-owned, forced through RLS, and denied by default', () => {
  for (const relation of relations) {
    assert.match(
      migrationSql,
      new RegExp(`ALTER TABLE public\\.${relation} OWNER TO sara_migration_admin`, 'u')
    )
    assert.match(
      migrationSql,
      new RegExp(`ALTER TABLE public\\.${relation} ENABLE ROW LEVEL SECURITY`, 'u')
    )
    assert.match(
      migrationSql,
      new RegExp(`ALTER TABLE public\\.${relation} FORCE ROW LEVEL SECURITY`, 'u')
    )
  }
  assert.match(
    migrationSql,
    /REVOKE ALL ON TABLE[\s\S]*public\.plugin_catalog,[\s\S]*public\.plugin_audit[\s\S]*FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor/u
  )
})

test('catalog writes require platform authority while tenant rows use the direct tenant predicate', () => {
  for (const relation of ['plugin_catalog', 'plugin_version']) {
    assert.match(
      migrationSql,
      new RegExp(
        `CREATE POLICY sara_app_${relation}_(?:insert|update)[\\s\\S]*public\\.app_is_platform_admin\\(\\)`,
        'u'
      )
    )
  }
  for (const relation of ['plugin_installation', 'plugin_release', 'plugin_publication']) {
    const policy = migrationSql.match(
      new RegExp(`CREATE POLICY sara_app_${relation}_tenant[\\s\\S]*?;`, 'u')
    )?.[0]
    assert.ok(policy, `${relation} tenant policy is missing`)
    assert.match(policy, /tenant_id = public\.app_current_tenant_id\(\)/u)
    assert.doesNotMatch(policy, /app_is_platform_admin/u)
  }
})

test('content identities and publication pointers are constrained through composite foreign keys', () => {
  assert.match(
    migrationSql,
    /plugin_version_release_identity_key[\s\S]*UNIQUE \(plugin_id, id, bundle_sha256, ui_content_sha256\)/u
  )
  assert.match(
    migrationSql,
    /plugin_release_version_fkey[\s\S]*FOREIGN KEY \(plugin_id, plugin_version_id, bundle_sha256, ui_content_sha256\)[\s\S]*REFERENCES public\.plugin_version\(plugin_id, id, bundle_sha256, ui_content_sha256\)/u
  )
  assert.match(
    migrationSql,
    /plugin_publication_release_fkey[\s\S]*FOREIGN KEY \(tenant_id, installation_id, active_release_id, ui_content_sha256\)[\s\S]*REFERENCES public\.plugin_release\(tenant_id, installation_id, id, ui_content_sha256\)/u
  )
  assert.match(
    migrationSql,
    /plugin_release_previous_fkey[\s\S]*FOREIGN KEY \(tenant_id, installation_id, previous_release_id\)[\s\S]*REFERENCES public\.plugin_release\(tenant_id, installation_id, id\)/u
  )
  assert.doesNotMatch(migrationSql, /ON DELETE CASCADE/u)
})

test('runtime update privileges exclude immutable identities and signed content', () => {
  for (const column of [
    'plugin_id',
    'version',
    'manifest_json',
    'bundle_ref',
    'bundle_sha256',
    'ui_content_sha256',
    'bundle_size_bytes',
    'signature',
    'signing_key_id',
  ]) {
    assert.doesNotMatch(
      migrationSql,
      new RegExp(
        `GRANT UPDATE \\([^)]*\\b${column}\\b[^)]*\\)[\\s\\S]*ON TABLE public\\.plugin_version`,
        'u'
      )
    )
  }
  assert.match(
    migrationSql,
    /GRANT UPDATE \([\s\S]*validation_status,[\s\S]*release_status,[\s\S]*revocation_reason,[\s\S]*updated_at[\s\S]*\) ON TABLE public\.plugin_version TO sara_app/u
  )
  assert.doesNotMatch(
    migrationSql,
    /GRANT UPDATE \([^)]*\b(?:tenant_id|plugin_id|storage_schema|storage_role)\b[^)]*\)[\s\S]*ON TABLE public\.plugin_installation/u
  )
  assert.doesNotMatch(
    migrationSql,
    /GRANT UPDATE \([^)]*\b(?:tenant_id|installation_id|plugin_version_id|bundle_sha256|ui_content_sha256|previous_release_id)\b[^)]*\)[\s\S]*ON TABLE public\.plugin_release/u
  )
})

test('plugin audit is append-only for both ACL and database-owner mutation paths', () => {
  assert.match(migrationSql, /GRANT SELECT, INSERT ON TABLE public\.plugin_audit TO sara_app/u)
  assert.doesNotMatch(
    migrationSql,
    /GRANT[^;]*(?:UPDATE|DELETE)[^;]*public\.plugin_audit TO sara_app/iu
  )
  assert.match(
    migrationSql,
    /CREATE TRIGGER plugin_audit_append_only\s+BEFORE UPDATE OR DELETE ON public\.plugin_audit/u
  )
  assert.match(migrationSql, /plugin audit records are append-only[\s\S]*ERRCODE = '55000'/u)
})

const withRuntimeTransaction = async (client, settings, operation) => {
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL ROLE sara_app')
    for (const [name, value] of Object.entries(settings)) {
      await client.query('SELECT set_config($1, $2, true)', [name, value])
    }
    return await operation()
  } finally {
    await client.query('ROLLBACK')
  }
}

const expectSqlState = async (operation, expected) => {
  try {
    await operation()
  } catch (error) {
    assert.equal(error?.code, expected)
    return
  }
  assert.fail(`database operation unexpectedly succeeded; expected SQLSTATE ${expected}`)
}

test(
  'governed Schema V1 rehearsal proves catalog authority, tenant isolation, and append-only audit',
  {
    skip: integrationEnabled ? false : 'run inside the governed Schema V1 test-db lifecycle',
    timeout: 60_000,
  },
  async () => {
    const client = new Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    const tenantA = '11111111-1111-4111-8111-111111111111'
    const tenantB = '22222222-2222-4222-8222-222222222222'
    const suffix = randomUUID().replaceAll('-', '').slice(0, 20)
    const pluginId = randomUUID()
    const versionId = randomUUID()
    const installationId = randomUUID()
    const releaseId = randomUUID()
    const tenantBInstallationId = randomUUID()
    const tenantBReleaseId = randomUUID()
    const auditId = randomUUID()
    const bundleSha = 'a'.repeat(64)
    const uiSha = 'b'.repeat(64)

    await client.connect()
    try {
      const inventory = await client.query(
        `SELECT relation.relname,
                owner_role.rolname AS owner_name,
                relation.relrowsecurity,
                relation.relforcerowsecurity
           FROM pg_catalog.pg_class AS relation
           JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
           JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation.relowner
          WHERE namespace.nspname = 'public'
            AND relation.relname = ANY($1::text[])
          ORDER BY relation.relname`,
        [relations]
      )
      assert.deepEqual(
        inventory.rows.map((row) => row.relname),
        [...relations].sort()
      )
      for (const row of inventory.rows) {
        assert.equal(row.owner_name, 'sara_migration_admin')
        assert.equal(row.relrowsecurity, true)
        assert.equal(row.relforcerowsecurity, true)
      }

      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_app')
      await client.query("SET LOCAL app.is_platform_admin = 'true'")
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantA])
      await client.query(
        `INSERT INTO public.plugin_catalog
           (id, slug, name, publisher, trust_level)
         VALUES ($1, $2, 'Integration plugin', 'sara', 'internal')`,
        [pluginId, `integration-${suffix}`]
      )
      await client.query(
        `INSERT INTO public.plugin_version
           (id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
            ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
            release_status, released_at)
         VALUES ($1, $2, '1.0.0', '1', '{}'::jsonb, 'sha256:$3', $3, $4, 1,
                 decode('00', 'hex'), 'integration-key', 'validated', 'released', now())`,
        [versionId, pluginId, bundleSha, uiSha]
      )
      await client.query(
        `INSERT INTO public.plugin_installation
           (id, tenant_id, plugin_id, storage_schema, storage_role, created_by_actor_id)
         VALUES ($1, $2, $3, $4, $5, 'integration-actor')`,
        [installationId, tenantA, pluginId, `plugin_i_${suffix}`, `plugin_r_${suffix}`]
      )
      await client.query(
        `INSERT INTO public.plugin_release
           (id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
            ui_content_sha256, status, created_by_actor_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'eligible', 'integration-actor')`,
        [releaseId, tenantA, installationId, pluginId, versionId, bundleSha, uiSha]
      )
      await client.query(
        `INSERT INTO public.plugin_publication
           (installation_id, tenant_id, active_release_id, ui_content_sha256,
            activated_by_actor_id)
         VALUES ($1, $2, $3, $4, 'integration-actor')`,
        [installationId, tenantA, releaseId, uiSha]
      )
      await client.query(
        `INSERT INTO public.plugin_audit
           (id, tenant_id, installation_id, plugin_id, plugin_version_id, operation, result,
            actor_type, actor_id, subject_type, subject_id, correlation_id)
         VALUES ($1, $2, $3, $4, $5, 'publish', 'succeeded', 'user',
                 'integration-actor', 'installation', ($3::uuid)::text, $6)`,
        [auditId, tenantA, installationId, pluginId, versionId, randomUUID()]
      )
      await client.query('COMMIT')

      await client.query(
        `INSERT INTO public.plugin_installation
           (id, tenant_id, plugin_id, storage_schema, storage_role, created_by_actor_id)
         VALUES ($1, $2, $3, $4, $5, 'integration-actor')`,
        [
          tenantBInstallationId,
          tenantB,
          pluginId,
          `plugin_i_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
          `plugin_r_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
        ]
      )
      await client.query(
        `INSERT INTO public.plugin_release
           (id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
            ui_content_sha256, status, created_by_actor_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'eligible', 'integration-actor')`,
        [tenantBReleaseId, tenantB, tenantBInstallationId, pluginId, versionId, bundleSha, uiSha]
      )

      await withRuntimeTransaction(
        client,
        { 'app.tenant_id': tenantA, 'app.is_platform_admin': 'false' },
        async () => {
          const visible = await client.query(
            'SELECT id FROM public.plugin_installation WHERE id = $1',
            [installationId]
          )
          assert.equal(visible.rowCount, 1)
        }
      )
      await withRuntimeTransaction(
        client,
        { 'app.tenant_id': tenantB, 'app.is_platform_admin': 'false' },
        async () => {
          const hidden = await client.query(
            'SELECT id FROM public.plugin_installation WHERE id = $1',
            [installationId]
          )
          assert.equal(hidden.rowCount, 0)
          const catalog = await client.query('SELECT id FROM public.plugin_catalog WHERE id = $1', [
            pluginId,
          ])
          assert.equal(catalog.rowCount, 1)
        }
      )
      await expectSqlState(
        () =>
          withRuntimeTransaction(
            client,
            { 'app.tenant_id': tenantB, 'app.is_platform_admin': 'false' },
            () =>
              client.query(
                `INSERT INTO public.plugin_catalog
                   (slug, name, publisher, trust_level)
                 VALUES ($1, 'Denied plugin', 'sara', 'internal')`,
                [`denied-${suffix}`]
              )
          ),
        '42501'
      )

      await expectSqlState(
        () =>
          withRuntimeTransaction(
            client,
            { 'app.tenant_id': '', 'app.is_platform_admin': 'true' },
            () =>
              client.query(
                `INSERT INTO public.plugin_installation
                   (tenant_id, plugin_id, storage_schema, storage_role, created_by_actor_id)
                 VALUES ($1, $2, $3, $4, 'platform-admin')`,
                [
                  tenantA,
                  pluginId,
                  `plugin_i_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
                  `plugin_r_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
                ]
              )
          ),
        '42501'
      )

      await expectSqlState(
        () =>
          withRuntimeTransaction(
            client,
            { 'app.tenant_id': tenantA, 'app.is_platform_admin': 'false' },
            () =>
              client.query(
                `INSERT INTO public.plugin_release
                   (tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
                    ui_content_sha256, status, previous_release_id, created_by_actor_id)
                 VALUES ($1, $2, $3, $4, $5, $6, 'eligible', $7, 'integration-actor')`,
                [tenantA, installationId, pluginId, versionId, bundleSha, uiSha, tenantBReleaseId]
              )
          ),
        '23503'
      )

      for (const [statement, id, settings] of [
        [
          'UPDATE public.plugin_version SET bundle_sha256 = bundle_sha256 WHERE id = $1',
          versionId,
          { 'app.tenant_id': tenantA, 'app.is_platform_admin': 'true' },
        ],
        [
          'UPDATE public.plugin_installation SET storage_schema = storage_schema WHERE id = $1',
          installationId,
          { 'app.tenant_id': tenantA, 'app.is_platform_admin': 'false' },
        ],
        [
          'UPDATE public.plugin_release SET plugin_version_id = plugin_version_id WHERE id = $1',
          releaseId,
          { 'app.tenant_id': tenantA, 'app.is_platform_admin': 'false' },
        ],
      ]) {
        await expectSqlState(
          () => withRuntimeTransaction(client, settings, () => client.query(statement, [id])),
          '42501'
        )
      }

      for (const statement of [
        "UPDATE public.plugin_audit SET reason = 'changed' WHERE id = $1",
        'DELETE FROM public.plugin_audit WHERE id = $1',
      ]) {
        await client.query('BEGIN')
        try {
          await expectSqlState(() => client.query(statement, [auditId]), '55000')
        } finally {
          await client.query('ROLLBACK')
        }
      }
    } finally {
      await client.end()
    }
  }
)
