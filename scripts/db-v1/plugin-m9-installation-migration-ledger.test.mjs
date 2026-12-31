import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// PLAT-101..104 S2 / M9: public.plugin_installation_migration, the per-installation plugin
// migration ledger (design decision D-B).
//
// The migration is found by its description, not its version, so a maintainer renumbering inside
// the train does not need an edit here. On a database whose Flyway run already applied it, the
// integration test uses what Flyway built; otherwise it applies the file itself as
// sara_migration_admin in one transaction, exactly as Flyway would.

const require = createRequire(import.meta.url)
const { Client } = require('pg')
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const migrationsDirectory = resolve(
  repositoryRoot,
  'database/archive/schema-v1-folded-2026-10-05/migrations'
)
const MIGRATION_NAME = /^V[0-9]{14}__plugin_installation_migration_ledger\.sql$/u
const migrationNames = (await readdir(migrationsDirectory)).filter((name) =>
  MIGRATION_NAME.test(name)
)
if (migrationNames.length !== 1) {
  throw new Error(`expected exactly one M9 ledger migration, found ${migrationNames.length}`)
}
const migrationPath = resolve(migrationsDirectory, migrationNames[0])
const migrationSql = await readFile(migrationPath, 'utf8')
const integrationEnabled =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  typeof process.env.SARA_TEST_ADMIN_DATABASE_URL === 'string'

const relation = 'plugin_installation_migration'
const withoutComments = migrationSql.replace(/--.*$/gmu, '')
// Function and DO bodies run later (or only check); top-level statements are what the migration does.
const topLevel = withoutComments.replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gu, '$$body$$')

test('the migration names its version owner and creates exactly the ledger relation', () => {
  assert.match(
    migrationSql,
    /^-- Migration version assigned by the Dev Master: V[0-9]{14} \(migration train 12\)$/mu
  )
  assert.equal(
    migrationSql.match(/^-- Migration version assigned by the Dev Master: (V[0-9]{14})/mu)[1],
    migrationNames[0].slice(0, 15)
  )
  assert.deepEqual(
    [...migrationSql.matchAll(/CREATE TABLE public\.([a-z_]+) \(/gu)].map(([, name]) => name),
    [relation]
  )
  assert.deepEqual(
    [...migrationSql.matchAll(/CREATE FUNCTION public\.([a-z_]+)\(/gu)].map(([, name]) => name),
    ['plugin_installation_migration_guard']
  )
  assert.doesNotMatch(migrationSql, /\bCREATE SCHEMA\b/iu)
  assert.doesNotMatch(migrationSql, /\bCREATE ROLE\b|\bCREATEROLE\b|\bGRANT CREATE\b/iu)
  assert.doesNotMatch(migrationSql, /\bSECURITY DEFINER\b/u)
  assert.match(migrationSql, /current_user <> 'sara_migration_admin'/u)
  assert.match(
    migrationSql,
    /SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '5min';/u
  )
})

test('the column contract, keys and checks match the ledger spec', () => {
  const body = migrationSql.match(
    /CREATE TABLE public\.plugin_installation_migration \(([\s\S]*?)\n\);/u
  )[1]
  for (const column of [
    'id uuid PRIMARY KEY DEFAULT gen_random_uuid()',
    'tenant_id uuid NOT NULL',
    'installation_id uuid NOT NULL',
    'release_id uuid NOT NULL',
    'plugin_version_id uuid NOT NULL',
    'migration_key text NOT NULL',
    'ordinal integer NOT NULL',
    'sha256 text NOT NULL',
    'destructive boolean NOT NULL DEFAULT false',
    'applied_by_actor_id text',
    'applied_at timestamptz NOT NULL DEFAULT now()',
  ]) {
    assert.ok(body.includes(`  ${column},`), `missing column definition: ${column}`)
  }
  assert.match(body, /UNIQUE \(installation_id, migration_key\)/u)
  assert.match(body, /UNIQUE \(installation_id, ordinal\)/u)
  assert.match(body, /CHECK \(ordinal >= 1\)/u)
  assert.match(body, /CHECK \(sha256 ~ '\^\[0-9a-f\]\{64\}\$'\)/u)
  assert.match(
    body,
    /FOREIGN KEY \(tenant_id, installation_id\)\s+REFERENCES public\.plugin_installation\(tenant_id, id\) ON DELETE RESTRICT/u
  )
  assert.match(
    body,
    /FOREIGN KEY \(tenant_id, installation_id, release_id\)\s+REFERENCES public\.plugin_release\(tenant_id, installation_id, id\) ON DELETE RESTRICT/u
  )
  assert.match(
    body,
    /FOREIGN KEY \(plugin_version_id\)\s+REFERENCES public\.plugin_version\(id\) ON DELETE RESTRICT/u
  )
})

test('additive only: nothing outside the new relation and function is altered', () => {
  for (const [, name] of withoutComments.matchAll(/ALTER TABLE public\.([a-z_]+)/gu)) {
    assert.equal(name, relation)
  }
  for (const [, name] of withoutComments.matchAll(/ALTER FUNCTION public\.([a-z_]+)/gu)) {
    assert.equal(name, 'plugin_installation_migration_guard')
  }
  for (const [, name] of withoutComments.matchAll(
    /CREATE TRIGGER [a-z_]+\s+BEFORE [A-Z ]+ ON public\.([a-z_]+)/gu
  )) {
    assert.equal(name, relation)
  }
  assert.doesNotMatch(
    withoutComments,
    /\bDROP\b|\bTRUNCATE\b|\bALTER COLUMN\b|\bRENAME\b|\bCREATE OR REPLACE\b|ON DELETE CASCADE/u
  )
  assert.doesNotMatch(topLevel, /^\s*(?:INSERT INTO|UPDATE|DELETE FROM) /mu)
})

test('the ledger is migration-owned, forced through RLS, and append-only for sara_app', () => {
  for (const clause of [
    'OWNER TO sara_migration_admin',
    'ENABLE ROW LEVEL SECURITY',
    'FORCE ROW LEVEL SECURITY',
  ]) {
    assert.match(migrationSql, new RegExp(`ALTER TABLE public\\.${relation} ${clause};`, 'u'))
  }
  assert.match(
    migrationSql,
    /REVOKE ALL ON TABLE public\.plugin_installation_migration\s+FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;/u
  )
  const grants = [...withoutComments.matchAll(/GRANT [^;]*;/gu)].map(([text]) => text)
  assert.deepEqual(grants, [
    'GRANT SELECT, INSERT ON TABLE public.plugin_installation_migration TO sara_app;',
  ])
  assert.doesNotMatch(withoutComments, /GRANT[^;]*\b(?:UPDATE|DELETE|TRUNCATE|ALL)\b[^;]*TO/u)
  assert.match(
    migrationSql,
    /CREATE TRIGGER plugin_installation_migration_append_only\s+BEFORE UPDATE OR DELETE ON public\.plugin_installation_migration\s+FOR EACH ROW EXECUTE FUNCTION public\.plugin_reject_record_mutation\(\);/u
  )
  assert.match(
    migrationSql,
    /CREATE TRIGGER plugin_installation_migration_guard\s+BEFORE INSERT ON public\.plugin_installation_migration/u
  )
})

test('tenant policies use the direct tenant predicate, SELECT and INSERT only, no bypass', () => {
  const policies = [...migrationSql.matchAll(/CREATE POLICY [\s\S]*?;/gu)].map(([text]) => text)
  assert.equal(policies.length, 2)
  assert.match(
    policies[0],
    /FOR SELECT TO sara_app\s+USING \(tenant_id = public\.app_current_tenant_id\(\)\)/u
  )
  assert.match(
    policies[1],
    /FOR INSERT TO sara_app\s+WITH CHECK \(tenant_id = public\.app_current_tenant_id\(\)\)/u
  )
  for (const policy of policies) {
    assert.doesNotMatch(policy, /app_is_platform_admin|app_can_access_tenant/u)
  }
  assert.doesNotMatch(migrationSql, /FOR (?:ALL|UPDATE|DELETE) TO/u)
})

const setContext = async (client, context) => {
  for (const [name, value] of Object.entries({
    'app.tenant_id': context.tenantId ?? '',
    'app.tenant_role': context.role ?? '',
    'app.user_id': context.userId ?? '',
    'app.is_platform_admin': context.platformAdmin ? 'true' : 'false',
  })) {
    await client.query('SELECT set_config($1, $2, true)', [name, value])
  }
}

// Runs `operation` as sara_app with the given request context. Commits only when asked.
const asApp = async (client, context, operation, { commit = false } = {}) => {
  await client.query('BEGIN')
  let committed = false
  try {
    await client.query('SET LOCAL ROLE sara_app')
    await setContext(client, context)
    const result = await operation()
    if (commit) {
      await client.query('COMMIT')
      committed = true
    }
    return result
  } finally {
    if (!committed) await client.query('ROLLBACK')
  }
}

const asOwnerRolledBack = async (client, operation) => {
  await client.query('BEGIN')
  try {
    return await operation()
  } finally {
    await client.query('ROLLBACK')
  }
}

const expectSqlState = async (operation, expected, message) => {
  try {
    await operation()
  } catch (error) {
    assert.equal(error?.code, expected, `expected SQLSTATE ${expected}: ${error?.message}`)
    if (message) assert.match(error.message, message)
    return
  }
  assert.fail(`database operation unexpectedly succeeded; expected SQLSTATE ${expected}`)
}

const hex20 = () => randomUUID().replaceAll('-', '').slice(0, 20)

test(
  'governed Schema V1 rehearsal proves tenant isolation, append-only and ledger uniqueness',
  {
    skip: integrationEnabled ? false : 'run inside the governed Schema V1 test-db lifecycle',
    timeout: 120_000,
  },
  async (t) => {
    const client = new Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    const tenantA = '11111111-1111-4111-8111-111111111111'
    const tenantB = '22222222-2222-4222-8222-222222222222'
    const pluginId = randomUUID()
    const versionOne = randomUUID()
    const versionTwo = randomUUID()
    const installationA = randomUUID()
    const releaseA = randomUUID()
    const installationB = randomUUID()
    const releaseB = randomUUID()
    const shaOne = 'e'.repeat(64)
    const shaTwo = 'f'.repeat(64)
    const contextA = { tenantId: tenantA, role: 'admin', userId: randomUUID() }
    const contextB = { tenantId: tenantB, role: 'admin', userId: randomUUID() }

    await client.connect()
    try {
      const present = await client.query(
        `SELECT to_regclass('public.${relation}') IS NOT NULL AS present`
      )
      if (present.rows[0].present) {
        t.diagnostic(`${migrationNames[0]} already applied by the Flyway run; not re-applied`)
        const history = await client.query(
          `SELECT count(*)::int AS rows FROM sara_migrations.flyway_schema_history
            WHERE script = $1 AND success`,
          [migrationNames[0]]
        )
        // Folded into the 2026-10-05 baseline: present in the catalog, with no Flyway row of its own.
        const folded = JSON.parse(
          await readFile(
            resolve(repositoryRoot, 'database/schema-v1/rebaseline.generated.json'),
            'utf8'
          )
        ).folded_migrations.includes(migrationNames[0])
        assert.deepEqual(history.rows, [{ rows: folded ? 0 : 1 }])
      } else {
        await client.query('BEGIN')
        try {
          await client.query('SET LOCAL ROLE sara_migration_admin')
          await client.query(migrationSql)
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        }
        t.diagnostic(`${migrationNames[0]} applied by this test as sara_migration_admin`)
      }

      // --- inventory: owner, forced RLS, sara_app privileges ---------------------------------------
      const inventory = await client.query(
        `SELECT pg_catalog.pg_get_userbyid(relation.relowner) AS owner_name,
                relation.relrowsecurity,
                relation.relforcerowsecurity,
                ARRAY(SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                                           ELSE pg_catalog.pg_get_userbyid(acl.grantee)::text END
                        FROM aclexplode(relation.relacl) AS acl
                       ORDER BY 1) AS grantees,
                ARRAY(SELECT acl.privilege_type::text
                        FROM aclexplode(relation.relacl) AS acl
                       WHERE acl.grantee = 'sara_app'::regrole
                       ORDER BY 1) AS app_privileges
           FROM pg_catalog.pg_class AS relation
          WHERE relation.oid = $1::regclass`,
        [`public.${relation}`]
      )
      assert.deepEqual(inventory.rows, [
        {
          owner_name: 'sara_migration_admin',
          relrowsecurity: true,
          relforcerowsecurity: true,
          grantees: ['sara_app', 'sara_migration_admin'],
          app_privileges: ['INSERT', 'SELECT'],
        },
      ])
      const columnGrants = await client.query(
        `SELECT count(*)::int AS grants FROM information_schema.column_privileges
          WHERE table_schema = 'public' AND table_name = $1 AND grantee = 'sara_app'
            AND privilege_type IN ('UPDATE', 'DELETE')`,
        [relation]
      )
      assert.deepEqual(columnGrants.rows, [{ grants: 0 }])

      // --- fixtures, written by the superuser admin connection ------------------------------------
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
         VALUES ($1, $2, 'M9 ledger plugin', 'sara', 'internal')`,
        [pluginId, `m9-${hex20()}`]
      )
      for (const [id, version, bundle] of [
        [versionOne, '1.0.0', 'a'.repeat(64)],
        [versionTwo, '1.1.0', 'b'.repeat(64)],
      ]) {
        await client.query(
          `INSERT INTO public.plugin_version
             (id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
              ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
              release_status, released_at)
           VALUES ($1, $2, $3, '1', '{}'::jsonb, 'bundle', $4, $4, 1, decode('00', 'hex'),
                   'm9-key', 'validated', 'released', now())`,
          [id, pluginId, version, bundle]
        )
      }
      for (const [tenant, installation, release] of [
        [tenantA, installationA, releaseA],
        [tenantB, installationB, releaseB],
      ]) {
        await client.query(
          `INSERT INTO public.plugin_installation
             (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
           VALUES ($1, $2, $3, 'active', $4, $5, 'm9-fixture')`,
          [installation, tenant, pluginId, `plugin_i_${hex20()}`, `plugin_r_${hex20()}`]
        )
        await client.query(
          `INSERT INTO public.plugin_release
             (id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
              ui_content_sha256, status, created_by_actor_id)
           VALUES ($1, $2, $3, $4, $5, $6, $6, 'eligible', 'm9-fixture')`,
          [release, tenant, installation, pluginId, versionOne, 'a'.repeat(64)]
        )
      }
      await client.query('COMMIT')

      const insertLedger = (row) =>
        client.query(
          `INSERT INTO public.plugin_installation_migration
             (tenant_id, installation_id, release_id, plugin_version_id, migration_key, ordinal,
              sha256, destructive, applied_by_actor_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'm9-actor')
           RETURNING id`,
          [
            row.tenantId,
            row.installationId,
            row.releaseId,
            row.versionId ?? versionOne,
            row.key,
            row.ordinal,
            row.sha256 ?? shaOne,
            row.destructive ?? false,
          ]
        )
      const rowA1 = {
        tenantId: tenantA,
        installationId: installationA,
        releaseId: releaseA,
        key: '0001_init',
        ordinal: 1,
      }

      // --- own-tenant insert succeeds and is visible only to its tenant ----------------------------
      const ledgerId = await asApp(
        client,
        contextA,
        async () => (await insertLedger(rowA1)).rows[0].id,
        { commit: true }
      )
      await asApp(
        client,
        contextA,
        async () =>
          (await insertLedger({ ...rowA1, key: '0002_more', ordinal: 2, sha256: shaTwo })).rows,
        { commit: true }
      )
      const visibleToA = await asApp(client, contextA, () =>
        client.query(
          `SELECT migration_key, ordinal, destructive, applied_by_actor_id
             FROM public.plugin_installation_migration
            WHERE installation_id = $1 ORDER BY ordinal`,
          [installationA]
        )
      )
      assert.deepEqual(visibleToA.rows, [
        {
          migration_key: '0001_init',
          ordinal: 1,
          destructive: false,
          applied_by_actor_id: 'm9-actor',
        },
        {
          migration_key: '0002_more',
          ordinal: 2,
          destructive: false,
          applied_by_actor_id: 'm9-actor',
        },
      ])
      const visibleToB = await asApp(client, contextB, () =>
        client.query(`SELECT id FROM public.plugin_installation_migration WHERE id = $1`, [
          ledgerId,
        ])
      )
      assert.equal(visibleToB.rowCount, 0, 'tenant B must not read tenant A ledger rows')

      // --- cross-tenant inserts are rejected --------------------------------------------------------
      // The BEFORE INSERT guard runs before the INSERT policy and the foreign keys, and it reads
      // plugin_release under the caller's own tenant policy. Any row naming a release the caller's
      // tenant cannot see therefore stops there, with the guard's message. The INSERT policy and the
      // composite foreign keys stay as independent layers behind it; the keys' own
      // job is ON DELETE RESTRICT, proven below.
      const notTheRelease = /is not the version of release/u
      // Tenant B writing a row that claims tenant A.
      await expectSqlState(
        () => asApp(client, contextB, () => insertLedger({ ...rowA1, key: '0003_x', ordinal: 3 })),
        '23514',
        notTheRelease
      )
      // Tenant B stamping its own tenant on tenant A's installation and release.
      await expectSqlState(
        () =>
          asApp(client, contextB, () =>
            insertLedger({ ...rowA1, tenantId: tenantB, key: '0003_x', ordinal: 3 })
          ),
        '23514',
        notTheRelease
      )
      // A release of another installation cannot be recorded against this one.
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            insertLedger({ ...rowA1, releaseId: releaseB, key: '0003_x', ordinal: 3 })
          ),
        '23514',
        notTheRelease
      )
      // No tenant context at all.
      await expectSqlState(
        () => asApp(client, {}, () => insertLedger({ ...rowA1, key: '0003_x', ordinal: 3 })),
        '23514',
        notTheRelease
      )
      // --- UPDATE and DELETE are rejected: by privilege for sara_app, by trigger for the owner ------
      for (const statement of [
        `UPDATE public.plugin_installation_migration SET sha256 = '${shaTwo}' WHERE id = $1`,
        'DELETE FROM public.plugin_installation_migration WHERE id = $1',
      ]) {
        await expectSqlState(
          () => asApp(client, contextA, () => client.query(statement, [ledgerId])),
          '42501'
        )
        await expectSqlState(
          () => asOwnerRolledBack(client, () => client.query(statement, [ledgerId])),
          '55000'
        )
      }

      // --- uniqueness, checks and the release/version binding --------------------------------------
      await expectSqlState(
        () => asApp(client, contextA, () => insertLedger({ ...rowA1, ordinal: 3 })),
        '23505'
      )
      await expectSqlState(
        () => asApp(client, contextA, () => insertLedger({ ...rowA1, key: '0003_x' })),
        '23505'
      )
      // The same key on another installation is a different ledger and is admitted.
      await asApp(client, contextB, () =>
        insertLedger({
          tenantId: tenantB,
          installationId: installationB,
          releaseId: releaseB,
          key: '0001_init',
          ordinal: 1,
        })
      )
      for (const bad of [
        { ordinal: 0 },
        { sha256: 'E'.repeat(64) },
        { sha256: 'e'.repeat(63) },
        { key: 'Bad Key' },
        { key: '' },
      ]) {
        await expectSqlState(
          () =>
            asApp(client, contextA, () =>
              insertLedger({ ...rowA1, key: '0009_y', ordinal: 9, ...bad })
            ),
          '23514'
        )
      }
      // plugin_version_id must be the recorded release's version.
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            insertLedger({ ...rowA1, key: '0009_y', ordinal: 9, versionId: versionTwo })
          ),
        '23514'
      )

      // --- the referenced release and installation cannot be deleted under the ledger -----------
      await expectSqlState(
        () =>
          asOwnerRolledBack(client, () =>
            client.query('DELETE FROM public.plugin_release WHERE id = $1', [releaseA])
          ),
        '23503'
      )

      const committed = await client.query(
        `SELECT count(*)::int AS rows FROM public.plugin_installation_migration
          WHERE installation_id = ANY($1::uuid[])`,
        [[installationA, installationB]]
      )
      assert.deepEqual(committed.rows, [{ rows: 2 }])
    } finally {
      await client.end()
    }
  }
)
