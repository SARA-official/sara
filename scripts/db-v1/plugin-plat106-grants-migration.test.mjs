import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// PLAT-106 M2 + M3 draft migration: permission grants, permission epoch, approvals, settings.
//
// The draft is found by its description, not by its version, so this file survives the Dev
// Master's rename from VPLACEHOLDER_PLAT106 to a real V<14 digits> without an edit. On a database
// whose Flyway run already applied it (after the rename), the integration test uses what Flyway
// built. On a database without it (the draft stage, run from a checkout whose migration set does not
// contain the placeholder), the test applies the draft itself, as sara_migration_admin, exactly as
// Flyway would: one transaction, SET LOCAL ROLE, the file's bytes unchanged. No temporary Flyway
// version is invented for that.

const require = createRequire(import.meta.url)
const { Client } = require('pg')
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const migrationsDirectory = resolve(
  repositoryRoot,
  'database/archive/schema-v1-folded-2026-10-05/migrations'
)
const DRAFT_NAME = /^V(?:PLACEHOLDER_PLAT106|[0-9]{14})__plugin_grants_epoch_settings\.sql$/u
const draftNames = (await readdir(migrationsDirectory)).filter((name) => DRAFT_NAME.test(name))
if (draftNames.length !== 1) {
  throw new Error(`expected exactly one PLAT-106 grants migration, found ${draftNames.length}`)
}
const migrationPath = resolve(migrationsDirectory, draftNames[0])
const migrationSql = await readFile(migrationPath, 'utf8')
const integrationEnabled =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  typeof process.env.SARA_TEST_ADMIN_DATABASE_URL === 'string'

const relations = ['plugin_permission_approval', 'plugin_permission_grant', 'plugin_setting']
const functions = [
  'plugin_installation_advance_permission_epoch',
  'plugin_reject_record_mutation',
  'plugin_permission_approval_guard',
  'plugin_permission_approval_record',
  'plugin_permission_grant_guard',
  'plugin_permission_grant_record',
  'plugin_setting_record',
  'plugin_effective_grants',
]

const withoutComments = migrationSql.replace(/--.*$/gmu, '')
// Function and DO bodies run later (or only check); top-level statements are what the migration does.
const topLevel = withoutComments.replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gu, '$$body$$')

test('the draft names its version owner and creates exactly the three PLAT-106 relations', () => {
  assert.match(migrationSql, /version assigned by the Dev Master/iu)
  assert.deepEqual(
    [...migrationSql.matchAll(/CREATE TABLE public\.(plugin_[a-z_]+) \(/gu)].map(
      ([, relation]) => relation
    ),
    relations
  )
  assert.deepEqual(
    [...migrationSql.matchAll(/CREATE FUNCTION public\.(plugin_[a-z_]+)\(/gu)].map(
      ([, name]) => name
    ),
    functions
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

test('the only change to an existing relation is the additive permission_epoch column', () => {
  const alters = [...withoutComments.matchAll(/ALTER TABLE public\.([a-z_]+)\s+([^;]*);/gu)]
  for (const [, relation, action] of alters) {
    if (relations.includes(relation)) continue
    assert.equal(relation, 'plugin_installation')
    assert.match(
      action,
      /^(?:ADD COLUMN permission_epoch bigint NOT NULL DEFAULT 1|ADD CONSTRAINT plugin_installation_permission_epoch_check CHECK \(permission_epoch >= 1\))$/u
    )
  }
  assert.doesNotMatch(withoutComments, /\bDROP\b|\bALTER COLUMN\b|\bRENAME\b|ON DELETE CASCADE/u)
  assert.doesNotMatch(topLevel, /^\s*(?:INSERT INTO|UPDATE|DELETE FROM) /mu)
})

test('every new relation is migration-owned, forced through RLS, and denied by default', () => {
  for (const relation of relations) {
    for (const clause of [
      `OWNER TO sara_migration_admin`,
      `ENABLE ROW LEVEL SECURITY`,
      `FORCE ROW LEVEL SECURITY`,
    ]) {
      assert.match(migrationSql, new RegExp(`ALTER TABLE public\\.${relation} ${clause}`, 'u'))
    }
  }
  assert.match(
    migrationSql,
    /REVOKE ALL ON TABLE\s+public\.plugin_permission_approval,\s+public\.plugin_permission_grant,\s+public\.plugin_setting\s+FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor/u
  )
})

test('tenant policies use the direct tenant predicate and no platform-admin bypass', () => {
  const policies = [...migrationSql.matchAll(/CREATE POLICY [\s\S]*?;/gu)].map(([text]) => text)
  assert.equal(policies.length, 7)
  for (const policy of policies) {
    assert.match(policy, /tenant_id = public\.app_current_tenant_id\(\)/u)
    assert.doesNotMatch(policy, /app_is_platform_admin|app_can_access_tenant/u)
    if (/FOR (?:INSERT|UPDATE)/u.test(policy)) {
      assert.match(policy, /public\.app_current_tenant_role\(\) = 'admin'/u)
    }
  }
  assert.doesNotMatch(migrationSql, /FOR ALL TO/u)
})

test('ACLs keep approvals and settings append-only and grants revocable only', () => {
  assert.match(
    migrationSql,
    /GRANT SELECT, INSERT ON TABLE public\.plugin_permission_approval TO sara_app;/u
  )
  assert.match(migrationSql, /GRANT SELECT, INSERT ON TABLE public\.plugin_setting TO sara_app;/u)
  assert.match(
    migrationSql,
    /GRANT UPDATE \(revoked_at, revoked_by_actor_id, updated_at\)\s+ON TABLE public\.plugin_permission_grant TO sara_app;/u
  )
  assert.doesNotMatch(migrationSql, /GRANT[^;]*\bDELETE\b[^;]*TO sara_app/u)
  assert.doesNotMatch(migrationSql, /GRANT[^;]*permission_epoch[^;]*TO sara_app/u)
  assert.doesNotMatch(migrationSql, /GRANT[^;]*public\.plugin_audit/u)
  assert.match(
    migrationSql,
    /GRANT EXECUTE ON FUNCTION public\.plugin_effective_grants\(uuid, text\) TO sara_app;/u
  )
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

// Runs `operation` as the superuser admin connection, always rolled back.
const asOwnerRolledBack = async (client, operation) => {
  await client.query('BEGIN')
  try {
    return await operation()
  } finally {
    await client.query('ROLLBACK')
  }
}

const expectSqlState = async (operation, expected) => {
  try {
    await operation()
  } catch (error) {
    assert.equal(error?.code, expected, `expected SQLSTATE ${expected}: ${error?.message}`)
    return
  }
  assert.fail(`database operation unexpectedly succeeded; expected SQLSTATE ${expected}`)
}

const hex20 = () => randomUUID().replaceAll('-', '').slice(0, 20)

test(
  'governed Schema V1 rehearsal proves isolation, deny-wins, epoch, declaration bound, settings and audit',
  {
    skip: integrationEnabled ? false : 'run inside the governed Schema V1 test-db lifecycle',
    timeout: 120_000,
  },
  async (t) => {
    const client = new Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    const tenantA = '11111111-1111-4111-8111-111111111111'
    const tenantB = '22222222-2222-4222-8222-222222222222'
    const adminA = randomUUID()
    const userOne = randomUUID()
    const userTwo = randomUUID()
    const adminB = randomUUID()
    const pluginId = randomUUID()
    const versionId = randomUUID()
    const installationA = randomUUID()
    const releaseA = randomUUID()
    const installationB = randomUUID()
    const releaseB = randomUUID()
    const bundleSha = 'c'.repeat(64)
    const uiSha = 'd'.repeat(64)
    const manifest = {
      permissions: [
        { key: 'contacts.read', required: true, reason_i18n_key: 'perm.read' },
        { key: 'contacts.write', required: false, reason_i18n_key: 'perm.write' },
      ],
      settings: {
        schema: {
          type: 'object',
          properties: { max_items: { type: 'integer', minimum: 1 } },
          additionalProperties: false,
        },
        defaults: { max_items: 10 },
      },
    }
    const contextA = { tenantId: tenantA, role: 'admin', userId: adminA }
    const contextB = { tenantId: tenantB, role: 'admin', userId: adminB }

    await client.connect()
    try {
      // --- apply the draft unless Flyway already did -------------------------------------------
      const present = await client.query(
        "SELECT to_regclass('public.plugin_permission_grant') IS NOT NULL AS present"
      )
      if (present.rows[0].present) {
        t.diagnostic(`${draftNames[0]} already applied by the Flyway run; not re-applied`)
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
        t.diagnostic(`${draftNames[0]} applied by this test as sara_migration_admin`)
      }

      // --- inventory: owner, forced RLS, and no grantee besides sara_app ----------------------------
      const inventory = await client.query(
        `SELECT relation.relname,
                pg_catalog.pg_get_userbyid(relation.relowner) AS owner_name,
                relation.relrowsecurity,
                relation.relforcerowsecurity,
                -- text[], not name[]: node-postgres parses text[] into an array, name[] stays a string.
                ARRAY(SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                                           ELSE pg_catalog.pg_get_userbyid(acl.grantee)::text END
                        FROM aclexplode(relation.relacl) AS acl
                       ORDER BY 1) AS grantees
           FROM pg_catalog.pg_class AS relation
          WHERE relation.relnamespace = 'public'::regnamespace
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
        assert.deepEqual(row.grantees, ['sara_app', 'sara_migration_admin'])
      }
      const epochColumn = await client.query(
        `SELECT data_type, is_nullable, column_default
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'plugin_installation'
            AND column_name = 'permission_epoch'`
      )
      assert.deepEqual(epochColumn.rows, [
        { data_type: 'bigint', is_nullable: 'NO', column_default: '1' },
      ])

      // --- fixtures, written by the superuser admin connection ------------------------------------
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
         VALUES ($1, $2, 'PLAT-106 plugin', 'sara', 'internal')`,
        [pluginId, `plat106-${hex20()}`]
      )
      await client.query(
        `INSERT INTO public.plugin_version
           (id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
            ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
            release_status, released_at)
         VALUES ($1, $2, '1.0.0', '1', $3::jsonb, 'bundle', $4, $5, 1, decode('00', 'hex'),
                 'plat106-key', 'validated', 'released', now())`,
        [versionId, pluginId, JSON.stringify(manifest), bundleSha, uiSha]
      )
      for (const [tenant, installation, release] of [
        [tenantA, installationA, releaseA],
        [tenantB, installationB, releaseB],
      ]) {
        // The supplied epoch is ignored: INSERT stamps 1.
        await client.query(
          `INSERT INTO public.plugin_installation
             (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id,
              permission_epoch)
           VALUES ($1, $2, $3, 'active', $4, $5, 'plat106-fixture', 42)`,
          [installation, tenant, pluginId, `plugin_i_${hex20()}`, `plugin_r_${hex20()}`]
        )
        await client.query(
          `INSERT INTO public.plugin_release
             (id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
              ui_content_sha256, status, created_by_actor_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'eligible', 'plat106-fixture')`,
          [release, tenant, installation, pluginId, versionId, bundleSha, uiSha]
        )
        await client.query(
          `INSERT INTO public.plugin_publication
             (installation_id, tenant_id, active_release_id, ui_content_sha256,
              activated_by_actor_id)
           VALUES ($1, $2, $3, $4, 'plat106-fixture')`,
          [installation, tenant, release, uiSha]
        )
      }
      await client.query('COMMIT')

      const epochOf = async (installation) =>
        Number(
          (
            await client.query(
              'SELECT permission_epoch FROM public.plugin_installation WHERE id = $1',
              [installation]
            )
          ).rows[0].permission_epoch
        )
      assert.equal(await epochOf(installationA), 1, 'INSERT stamps permission_epoch 1')

      const effective = (context, installation, actorId = null) =>
        asApp(client, context, async () => {
          const result = await client.query(
            `SELECT permission_epoch::text AS permission_epoch, granted_scopes
               FROM public.plugin_effective_grants($1, $2)`,
            [installation, actorId]
          )
          return result.rows.map((row) => ({
            permission_epoch: Number(row.permission_epoch),
            granted_scopes: row.granted_scopes,
          }))
        })

      // --- approval: the scope set is stamped from the manifest, never taken from the client ---------
      const approvalId = await asApp(
        client,
        contextA,
        async () => {
          const inserted = await client.query(
            `INSERT INTO public.plugin_permission_approval
               (tenant_id, installation_id, release_id, approved_by_actor_id)
             VALUES ($1, $2, $3, $4)
             RETURNING id, declared_scopes`,
            [tenantA, installationA, releaseA, adminA]
          )
          assert.deepEqual(inserted.rows[0].declared_scopes, ['contacts.read', 'contacts.write'])
          return inserted.rows[0].id
        },
        { commit: true }
      )
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            client.query(
              `INSERT INTO public.plugin_permission_approval
                 (tenant_id, installation_id, release_id, declared_scopes, approved_by_actor_id)
               VALUES ($1, $2, $3, ARRAY['contacts.read','contacts.delete'], $4)`,
              [tenantA, installationA, releaseA, adminA]
            )
          ),
        '22023'
      )
      assert.equal(await epochOf(installationA), 1, 'an approval alone does not change grants')

      const insertGrant = (context, values) =>
        client.query(
          `INSERT INTO public.plugin_permission_grant
             (tenant_id, installation_id, approval_id, subject_type, subject_id, scope, effect,
              created_by_actor_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id`,
          [
            values.tenantId,
            values.installationId,
            values.approvalId ?? null,
            values.subjectType ?? 'installation',
            values.subjectId ?? values.installationId,
            values.scope,
            values.effect,
            context.userId,
          ]
        )

      // --- grants bounded by the declaration ------------------------------------------------------
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            insertGrant(contextA, {
              tenantId: tenantA,
              installationId: installationA,
              approvalId,
              scope: 'contacts.delete',
              effect: 'allow',
            })
          ),
        '23514'
      )
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            insertGrant(contextA, {
              tenantId: tenantA,
              installationId: installationA,
              scope: 'contacts.read',
              effect: 'allow',
            })
          ),
        '23514'
      )
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            insertGrant(contextA, {
              tenantId: tenantA,
              installationId: installationA,
              approvalId,
              subjectType: 'user',
              subjectId: userOne,
              scope: 'contacts.read',
              effect: 'allow',
            })
          ),
        '23514'
      )

      // --- allow both declared scopes; the epoch advances with every grant row ---------------------
      await asApp(
        client,
        contextA,
        async () => {
          for (const scope of ['contacts.read', 'contacts.write']) {
            await insertGrant(contextA, {
              tenantId: tenantA,
              installationId: installationA,
              approvalId,
              scope,
              effect: 'allow',
            })
          }
        },
        { commit: true }
      )
      const afterAllow = await epochOf(installationA)
      assert.equal(afterAllow, 3)
      assert.deepEqual(
        await effective({ ...contextA, role: 'user', userId: userOne }, installationA),
        [{ permission_epoch: 3, granted_scopes: ['contacts.read', 'contacts.write'] }]
      )

      // --- deny wins: installation-level and user-level ---------------------------------------------
      const denyWriteId = await asApp(
        client,
        contextA,
        async () =>
          (
            await insertGrant(contextA, {
              tenantId: tenantA,
              installationId: installationA,
              scope: 'contacts.write',
              effect: 'deny',
            })
          ).rows[0].id,
        { commit: true }
      )
      await asApp(
        client,
        contextA,
        () =>
          insertGrant(contextA, {
            tenantId: tenantA,
            installationId: installationA,
            subjectType: 'user',
            subjectId: userTwo,
            scope: 'contacts.read',
            effect: 'deny',
          }),
        { commit: true }
      )
      assert.equal(await epochOf(installationA), 5)
      assert.deepEqual(
        await effective(
          { tenantId: tenantA, role: 'user', userId: userOne },
          installationA,
          userOne
        ),
        [{ permission_epoch: 5, granted_scopes: ['contacts.read'] }]
      )
      assert.deepEqual(
        await effective(
          { tenantId: tenantA, role: 'user', userId: userOne },
          installationA,
          userTwo
        ),
        [{ permission_epoch: 5, granted_scopes: [] }]
      )
      // The request's own user is always applied, even when the caller passes no actor.
      assert.deepEqual(
        await effective({ tenantId: tenantA, role: 'user', userId: userTwo }, installationA),
        [{ permission_epoch: 5, granted_scopes: [] }]
      )

      // --- revocation is terminal and advances the epoch -------------------------------------------
      await asApp(
        client,
        contextA,
        () =>
          client.query(
            `UPDATE public.plugin_permission_grant
                SET revoked_at = now(), revoked_by_actor_id = $2, updated_at = now()
              WHERE id = $1`,
            [denyWriteId, adminA]
          ),
        { commit: true }
      )
      assert.equal(await epochOf(installationA), 6)
      assert.deepEqual(await effective(contextA, installationA, userOne), [
        { permission_epoch: 6, granted_scopes: ['contacts.read', 'contacts.write'] },
      ])
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            client.query(
              `UPDATE public.plugin_permission_grant
                  SET revoked_at = NULL, revoked_by_actor_id = NULL
                WHERE id = $1`,
              [denyWriteId]
            )
          ),
        '55000'
      )
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            client.query(
              `UPDATE public.plugin_permission_grant SET scope = 'contacts.read' WHERE id = $1`,
              [denyWriteId]
            )
          ),
        '42501'
      )
      await expectSqlState(
        () =>
          asOwnerRolledBack(client, () =>
            client.query('DELETE FROM public.plugin_permission_grant WHERE id = $1', [denyWriteId])
          ),
        '55000'
      )

      // --- the epoch cannot go backwards on any path --------------------------------------------------
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            client.query(
              'UPDATE public.plugin_installation SET permission_epoch = 1 WHERE id = $1',
              [installationA]
            )
          ),
        '42501'
      )
      const ownerAttempt = await asOwnerRolledBack(client, () =>
        client.query(
          `UPDATE public.plugin_installation SET permission_epoch = 0 WHERE id = $1
           RETURNING permission_epoch::text AS permission_epoch`,
          [installationA]
        )
      )
      assert.equal(Number(ownerAttempt.rows[0].permission_epoch), 7, 'owner write still advances')
      // A lifecycle transition also advances it, so a disabled installation invalidates sessions,
      // and a disabled installation has no effective scopes.
      await asApp(client, contextA, async () => {
        await client.query(
          `UPDATE public.plugin_installation
              SET state = 'disabled', disabled_reason = 'plat106 rehearsal', disabled_at = now()
            WHERE id = $1`,
          [installationA]
        )
        const disabled = await client.query(
          `SELECT permission_epoch::text AS permission_epoch, granted_scopes
             FROM public.plugin_effective_grants($1, NULL)`,
          [installationA]
        )
        assert.deepEqual(disabled.rows, [{ permission_epoch: '7', granted_scopes: [] }])
      })
      assert.equal(await epochOf(installationA), 6, 'rolled-back transitions leave no trace')

      // --- tenant isolation, as sara_app ---------------------------------------------------------------
      await asApp(client, contextB, async () => {
        for (const relation of relations) {
          const hidden = await client.query(
            `SELECT 1 FROM public.${relation} WHERE installation_id = $1`,
            [installationA]
          )
          assert.equal(hidden.rowCount, 0, `${relation} leaked across tenants`)
        }
        const effectiveHidden = await client.query(
          'SELECT 1 FROM public.plugin_effective_grants($1, NULL)',
          [installationA]
        )
        assert.equal(effectiveHidden.rowCount, 0)
        const auditHidden = await client.query(
          'SELECT 1 FROM public.plugin_audit WHERE installation_id = $1',
          [installationA]
        )
        assert.equal(auditHidden.rowCount, 0)
        const revoked = await client.query(
          `UPDATE public.plugin_permission_grant
              SET revoked_at = now(), revoked_by_actor_id = $2
            WHERE installation_id = $1`,
          [installationA, adminB]
        )
        assert.equal(revoked.rowCount, 0)
      })
      for (const [write, expected] of [
        [
          () =>
            insertGrant(contextB, {
              tenantId: tenantA,
              installationId: installationA,
              scope: 'contacts.read',
              effect: 'deny',
            }),
          '42501',
        ],
        [
          () =>
            insertGrant(contextB, {
              tenantId: tenantB,
              installationId: installationA,
              subjectType: 'user',
              subjectId: userOne,
              scope: 'contacts.read',
              effect: 'deny',
            }),
          '23503',
        ],
        [
          () =>
            client.query(
              `INSERT INTO public.plugin_setting
                 (tenant_id, installation_id, revision, release_id, values_json, created_by_actor_id)
               VALUES ($1, $2, 1, $3, '{}'::jsonb, $4)`,
              [tenantA, installationA, releaseA, adminB]
            ),
          '42501',
        ],
        [
          () =>
            client.query(
              `INSERT INTO public.plugin_permission_approval
                 (tenant_id, installation_id, release_id, approved_by_actor_id)
               VALUES ($1, $2, $3, $4)`,
              [tenantB, installationB, releaseA, adminB]
            ),
          '42501',
        ],
      ]) {
        await expectSqlState(() => asApp(client, contextB, write), expected)
      }
      // Tenant B's own approval path works, and its epoch moves independently of tenant A's.
      await asApp(client, contextB, async () => {
        const approvalB = await client.query(
          `INSERT INTO public.plugin_permission_approval
             (tenant_id, installation_id, release_id, approved_by_actor_id)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [tenantB, installationB, releaseB, adminB]
        )
        await insertGrant(contextB, {
          tenantId: tenantB,
          installationId: installationB,
          approvalId: approvalB.rows[0].id,
          scope: 'contacts.read',
          effect: 'allow',
        })
        // A tenant-B approval cannot authorize an allow on tenant A's installation.
        await expectSqlState(
          () =>
            client.query('SAVEPOINT cross_tenant').then(async () => {
              try {
                await insertGrant(contextB, {
                  tenantId: tenantA,
                  installationId: installationA,
                  approvalId: approvalB.rows[0].id,
                  scope: 'contacts.read',
                  effect: 'allow',
                })
              } finally {
                await client.query('ROLLBACK TO SAVEPOINT cross_tenant')
              }
            }),
          '23514'
        )
      })

      // Platform admin without, or with another, tenant context; and a non-admin tenant member.
      for (const context of [
        { tenantId: '', role: 'platform_admin', userId: adminB, platformAdmin: true },
        { tenantId: tenantB, role: 'platform_admin', userId: adminB, platformAdmin: true },
        { tenantId: tenantA, role: 'user', userId: userOne },
      ]) {
        await expectSqlState(
          () =>
            asApp(client, context, () =>
              insertGrant(context, {
                tenantId: tenantA,
                installationId: installationA,
                scope: 'contacts.read',
                effect: 'deny',
              })
            ),
          '42501'
        )
      }
      await asApp(
        client,
        { tenantId: '', role: 'platform_admin', platformAdmin: true },
        async () => {
          const hidden = await client.query(
            'SELECT 1 FROM public.plugin_permission_grant WHERE installation_id = $1',
            [installationA]
          )
          assert.equal(hidden.rowCount, 0)
        }
      )
      await asApp(client, { tenantId: tenantA, role: 'user', userId: userOne }, async () => {
        const visible = await client.query(
          'SELECT 1 FROM public.plugin_permission_grant WHERE installation_id = $1',
          [installationA]
        )
        assert.equal(visible.rowCount, 4, 'tenant members read their own grants')
      })

      // --- settings: SQL accepts a schema violation (Core refuses it); revisions collide ------------
      const insertSetting = (revision, values) =>
        client.query(
          `INSERT INTO public.plugin_setting
             (tenant_id, installation_id, revision, release_id, values_json, created_by_actor_id)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id`,
          [tenantA, installationA, revision, releaseA, values, adminA]
        )
      const settingId = await asApp(
        client,
        contextA,
        async () =>
          (await insertSetting(1, JSON.stringify({ max_items: 'not-a-number' }))).rows[0].id,
        { commit: true }
      )
      await asApp(client, contextA, () => insertSetting(2, JSON.stringify({ max_items: 5 })), {
        commit: true,
      })
      await expectSqlState(
        () => asApp(client, contextA, () => insertSetting(2, JSON.stringify({ max_items: 7 }))),
        '23505'
      )
      await expectSqlState(
        () => asApp(client, contextA, () => insertSetting(3, JSON.stringify([1, 2]))),
        '23514'
      )
      await expectSqlState(
        () =>
          asApp(client, contextA, () =>
            client.query(`UPDATE public.plugin_setting SET values_json = '{}' WHERE id = $1`, [
              settingId,
            ])
          ),
        '42501'
      )
      for (const statement of [
        `UPDATE public.plugin_setting SET values_json = '{}' WHERE id = $1`,
        'DELETE FROM public.plugin_setting WHERE id = $1',
      ]) {
        await expectSqlState(
          () => asOwnerRolledBack(client, () => client.query(statement, [settingId])),
          '55000'
        )
      }
      await expectSqlState(
        () =>
          asOwnerRolledBack(client, () =>
            client.query(
              `UPDATE public.plugin_permission_approval SET approved_by_actor_id = 'x' WHERE id = $1`,
              [approvalId]
            )
          ),
        '55000'
      )
      assert.equal(await epochOf(installationA), 6, 'settings writes do not move the epoch')

      // --- audit: one row per change, values never copied, still append-only ---------------------------
      const audit = await client.query(
        `SELECT operation, count(*)::int AS rows,
                bool_or(after_json::text LIKE '%not-a-number%') AS leaked_value
           FROM public.plugin_audit
          WHERE installation_id = $1
          GROUP BY operation ORDER BY operation`,
        [installationA]
      )
      assert.deepEqual(audit.rows, [
        { operation: 'permission.approve', rows: 1, leaked_value: false },
        { operation: 'permission.deny', rows: 2, leaked_value: false },
        { operation: 'permission.grant', rows: 2, leaked_value: false },
        { operation: 'permission.revoke', rows: 1, leaked_value: false },
        { operation: 'setting.update', rows: 2, leaked_value: false },
      ])
      const auditId = (
        await client.query(
          `SELECT id FROM public.plugin_audit WHERE installation_id = $1 LIMIT 1`,
          [installationA]
        )
      ).rows[0].id
      for (const statement of [
        "UPDATE public.plugin_audit SET reason = 'changed' WHERE id = $1",
        'DELETE FROM public.plugin_audit WHERE id = $1',
      ]) {
        await expectSqlState(
          () => asApp(client, contextA, () => client.query(statement, [auditId])),
          '42501'
        )
        await expectSqlState(
          () => asOwnerRolledBack(client, () => client.query(statement, [auditId])),
          '55000'
        )
      }
    } finally {
      await client.end()
    }
  }
)
