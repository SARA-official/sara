import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { derivePluginInstallationNames, PluginManifestSchema } from '@sara/plugin-contracts'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import { createInstallationIdFactory, sweepPluginObjects } from './__tests__/plugin-db-test-cleanup'
import {
  PluginConfigurationRefusedError,
  PluginConfigurationService,
  type PluginSecretCipher,
} from './configuration'
import { ReleaseLifecycleService } from './release-lifecycle'

/**
 * PLG-L02 settings + secrets against a disposable Schema V1 database with
 * `V20260929120000__plugin_secret.sql` applied by Flyway.
 *
 * The service runs on a pool whose every connection is `SET SESSION AUTHORIZATION sara_app`; the
 * admin pool (supabase_admin) only seeds rows and observes. The cipher is a local AES-GCM stand-in
 * in the general envelope shape, so the database only ever sees ciphertext, as with the real
 * `EncryptionService`.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=900 pnpm test-db run --mode schema-v1 --timeout 900 -- \
 *    pnpm test:integration:core -- src/plugins/installation/configuration.integration.test.ts`.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const SUITE_KEY = 'apps/core/plugins/installation/configuration.integration.test'
const RESERVED_INSTALLATION_IDS = 4
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const PROBE_MANIFEST = PluginManifestSchema.parse(
  JSON.parse(
    readFileSync(join(REPOSITORY_ROOT, 'plugins', 'mvp-light-probe', 'manifest.json'), 'utf8')
  )
)

const SECRET_VALUE = `plg-l02-canary-${randomBytes(12).toString('hex')}`

const testCipher = (): PluginSecretCipher => {
  const key = randomBytes(32)
  return {
    async encrypt(plaintext) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      const payload = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
      return `sara-general:v1:test:${payload}`
    },
    async decrypt(ciphertext) {
      const raw = Buffer.from(ciphertext.slice('sara-general:v1:test:'.length), 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}

interface Seeded {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly releaseId: string
}

describe.skipIf(!enabled)(
  'plugin settings and secrets (sara_app, PLAT-106 + plugin_secret)',
  () => {
    const tenantA = randomUUID()
    const tenantB = randomUUID()
    const actor = { type: 'platform_admin' as const, id: 'plg-l02-test-admin' }
    const pluginIds: string[] = []
    const seeded: Seeded[] = []
    let admin: pg.Pool
    let appPool: pg.Pool
    let db: Kysely<any>
    let service: PluginConfigurationService
    let a: Seeded
    let b: Seeded

    const seed = async (tenantId: string): Promise<Seeded> => {
      const pluginId = randomUUID()
      const versionId = randomUUID()
      const releaseId = randomUUID()
      const installationId = installationIds.next()
      const names = derivePluginInstallationNames(installationId)
      const bundleSha = randomBytes(32).toString('hex')
      const uiSha = randomBytes(32).toString('hex')
      await admin.query(
        `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, $2, 'PLG-L02 configuration', 'SARA', 'internal')`,
        [pluginId, `plgl02-${randomBytes(5).toString('hex')}`]
      )
      pluginIds.push(pluginId)
      await admin.query(
        `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         release_status, released_at)
       VALUES ($1::uuid, $2::uuid, '0.2.0', '1', $3::jsonb, 'test-bundle', $4, $5, 1,
               '\\x00'::bytea, 'plgl02-key', 'validated', 'released', now())`,
        [versionId, pluginId, JSON.stringify(PROBE_MANIFEST), bundleSha, uiSha]
      )
      await admin.query(
        `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'active', $4, $5, 'plgl02-test')`,
        [installationId, tenantId, pluginId, names.schemaName, names.roleName]
      )
      await admin.query(
        `INSERT INTO public.plugin_release
         (id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
          ui_content_sha256, status, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, 'eligible', 'plgl02-test')`,
        [releaseId, tenantId, installationId, pluginId, versionId, bundleSha, uiSha]
      )
      await admin.query(
        `INSERT INTO public.plugin_publication
         (installation_id, tenant_id, active_release_id, ui_content_sha256, activated_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'plgl02-test')`,
        [installationId, tenantId, releaseId, uiSha]
      )
      const row = { tenantId, installationId, pluginId, releaseId }
      seeded.push(row)
      return row
    }

    const ref = (installation: Seeded, tenantId = installation.tenantId) => ({
      tenantId,
      installationId: installation.installationId,
      actor,
    })

    const expectRefused = async (promise: Promise<unknown>, code: string) => {
      const error = await promise.then(
        () => null,
        (caught: unknown) => caught
      )
      expect(error, `expected refusal ${code}`).toBeInstanceOf(PluginConfigurationRefusedError)
      expect((error as PluginConfigurationRefusedError).code).toBe(code)
    }

    /** Runs `body` as sara_app with a transaction-local tenant context, always rolled back. */
    const asApp = async <T>(
      context: { tenantId: string; role: string },
      body: (client: pg.PoolClient) => Promise<T>
    ): Promise<T> => {
      const client = await admin.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL ROLE sara_app')
        await client.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.tenant_role', $2, true),
                set_config('app.is_platform_admin', 'false', true)`,
          [context.tenantId, context.role]
        )
        return await body(client)
      } finally {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }

    const sqlStateOf = async (operation: Promise<unknown>): Promise<string | null> =>
      operation.then(
        () => null,
        (error: { code?: string }) => error.code ?? 'unknown'
      )

    beforeAll(async () => {
      admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 3 })
      await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)
      appPool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 })
      installTenantContextPoolHardening(appPool)
      db = new Kysely<any>({
        dialect: new PostgresDialect({
          pool: appPool,
          onCreateConnection: async (connection) => {
            await connection.executeQuery(CompiledQuery.raw('SET SESSION AUTHORIZATION sara_app'))
          },
        }),
      })
      service = new PluginConfigurationService({ db, cipher: testCipher() })
      await admin.query(
        'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
        [tenantA, `plgl02-a-${tenantA.slice(0, 8)}`, tenantB, `plgl02-b-${tenantB.slice(0, 8)}`]
      )
      a = await seed(tenantA)
      b = await seed(tenantB)
    })

    afterAll(async () => {
      await db?.destroy().catch(() => undefined)
      if (!admin) return
      const client = await admin.connect()
      try {
        await client.query('BEGIN')
        await client.query("SET LOCAL session_replication_role = 'replica'")
        const ids = seeded.map((row) => row.installationId)
        for (const text of [
          'DELETE FROM public.plugin_secret WHERE installation_id = ANY($1::uuid[])',
          'DELETE FROM public.plugin_setting WHERE installation_id = ANY($1::uuid[])',
          'DELETE FROM public.plugin_audit WHERE installation_id = ANY($1::uuid[])',
          'DELETE FROM public.plugin_publication WHERE installation_id = ANY($1::uuid[])',
          'DELETE FROM public.plugin_release WHERE installation_id = ANY($1::uuid[])',
          'DELETE FROM public.plugin_installation WHERE id = ANY($1::uuid[])',
        ]) {
          await client.query(text, [ids])
        }
        await client.query('DELETE FROM public.plugin_version WHERE plugin_id = ANY($1::uuid[])', [
          pluginIds,
        ])
        await client.query('DELETE FROM public.plugin_catalog WHERE id = ANY($1::uuid[])', [
          pluginIds,
        ])
        await client.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
          [tenantA, tenantB],
        ])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
        await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)
        await admin.end()
        await appPool?.end().catch(() => undefined)
      }
    })

    it('the migration: owner, forced RLS, sara_app-only grants and least column privilege', async () => {
      const { rows } = await admin.query(
        `SELECT pg_catalog.pg_get_userbyid(relation.relowner) AS owner_name,
              relation.relrowsecurity, relation.relforcerowsecurity,
              ARRAY(SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                                         ELSE pg_catalog.pg_get_userbyid(acl.grantee)::text END
                      FROM aclexplode(relation.relacl) AS acl ORDER BY 1) AS grantees,
              ARRAY(SELECT DISTINCT acl.privilege_type::text
                      FROM aclexplode(relation.relacl) AS acl
                     WHERE pg_catalog.pg_get_userbyid(acl.grantee) = 'sara_app'
                     ORDER BY 1) AS app_table_privileges
         FROM pg_catalog.pg_class AS relation
        WHERE relation.oid = 'public.plugin_secret'::regclass`
      )
      expect(rows).toEqual([
        {
          owner_name: 'sara_migration_admin',
          relrowsecurity: true,
          relforcerowsecurity: true,
          grantees: ['sara_app', 'sara_migration_admin'],
          app_table_privileges: ['DELETE', 'INSERT', 'SELECT'],
        },
      ])
      const columns = await admin.query(
        `SELECT column_name FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = 'plugin_secret'
          AND grantee = 'sara_app' AND privilege_type = 'UPDATE'
        ORDER BY column_name`
      )
      expect(columns.rows.map((row) => row.column_name)).toEqual([
        'ciphertext',
        'updated_at',
        'updated_by_actor_id',
      ])
    })

    it('the migration: own-tenant admin insert works; non-admin, cross-tenant and plaintext fail', async () => {
      const ciphertext = await testCipher().encrypt('x')
      const insert = (
        client: pg.PoolClient,
        tenantId: string,
        installationId: string,
        value: string
      ) =>
        client.query(
          `INSERT INTO public.plugin_secret
           (tenant_id, installation_id, secret_key, ciphertext, created_by_actor_id,
            updated_by_actor_id)
         VALUES ($1::uuid, $2::uuid, 'PROBE_TOKEN', $3, 't', 't')`,
          [tenantId, installationId, value]
        )
      expect(
        await asApp({ tenantId: tenantA, role: 'admin' }, (client) =>
          sqlStateOf(insert(client, tenantA, a.installationId, ciphertext))
        )
      ).toBeNull()
      // Not the tenant's admin role.
      expect(
        await asApp({ tenantId: tenantA, role: 'member' }, (client) =>
          sqlStateOf(insert(client, tenantA, a.installationId, ciphertext))
        )
      ).toBe('42501')
      // Another tenant's installation, written from tenant A's context.
      expect(
        await asApp({ tenantId: tenantA, role: 'admin' }, (client) =>
          sqlStateOf(insert(client, tenantB, b.installationId, ciphertext))
        )
      ).toBe('42501')
      // A plaintext-looking value is not ciphertext.
      expect(
        await asApp({ tenantId: tenantA, role: 'admin' }, (client) =>
          sqlStateOf(insert(client, tenantA, a.installationId, 'hunter2 plain text!'))
        )
      ).toBe('23514')
      // The key is immutable for sara_app.
      expect(
        await asApp({ tenantId: tenantA, role: 'admin' }, (client) =>
          sqlStateOf(client.query(`UPDATE public.plugin_secret SET secret_key = 'OTHER_KEY'`))
        )
      ).toBe('42501')
    })

    it('settings: admitted against the active manifest, revisioned, and delivered to a run', async () => {
      const initial = await service.getSettings(ref(a))
      expect(initial).toMatchObject({ revision: 0, values: {}, defaults: { greeting: 'hello' } })
      const written = await service.putSettings({
        ...ref(a),
        values: { greeting: 'servus' },
        expectedRevision: 0,
      })
      expect(written).toMatchObject({ revision: 1, values: { greeting: 'servus' } })
      await expectRefused(
        service.putSettings({ ...ref(a), values: { greeting: 'x' }, expectedRevision: 0 }),
        'settings_revision_conflict'
      )
      await expectRefused(
        service.putSettings({ ...ref(a), values: { PROBE_TOKEN: 'x' }, expectedRevision: 1 }),
        'settings_rejected'
      )
      await expectRefused(
        service.putSettings({ ...ref(a), values: { unknown: 1 }, expectedRevision: 1 }),
        'settings_rejected'
      )
      await expectRefused(service.getSettings(ref(a, tenantB)), 'installation_not_found')
      expect(
        await service.readRunSettings(
          { tenantId: tenantA, installationId: a.installationId },
          PROBE_MANIFEST
        )
      ).toEqual({ greeting: 'servus' })
    })

    it('secrets: declared keys only, stored as ciphertext, never read back, audited by key', async () => {
      await expectRefused(
        service.putSecret({ ...ref(a), key: 'NOT_DECLARED', value: SECRET_VALUE }),
        'secret_not_declared'
      )
      await expectRefused(
        service.putSecret({ ...ref(a, tenantB), key: 'PROBE_TOKEN', value: SECRET_VALUE }),
        'installation_not_found'
      )
      const stored = await service.putSecret({ ...ref(a), key: 'PROBE_TOKEN', value: SECRET_VALUE })
      expect(stored).toMatchObject({ key: 'PROBE_TOKEN', configured: true })
      expect(JSON.stringify(stored)).not.toContain(SECRET_VALUE)
      // Replace keeps one row.
      await service.putSecret({ ...ref(a), key: 'PROBE_TOKEN', value: SECRET_VALUE })

      const listed = await service.listSecrets(ref(a))
      expect(listed.secrets).toEqual([
        {
          key: 'PROBE_TOKEN',
          required: false,
          usage: ['probe.config'],
          configured: true,
          updatedAt: expect.any(String),
        },
      ])
      expect(JSON.stringify(listed)).not.toContain(SECRET_VALUE)
      expect((await service.listSecrets(ref(b))).secrets[0]?.configured).toBe(false)

      const rows = await admin.query(
        'SELECT ciphertext FROM public.plugin_secret WHERE installation_id = $1::uuid',
        [a.installationId]
      )
      expect(rows.rows).toHaveLength(1)
      expect(rows.rows[0].ciphertext).toMatch(/^sara-general:v1:test:/u)
      expect(rows.rows[0].ciphertext).not.toContain(SECRET_VALUE)

      const audit = await admin.query(
        `SELECT operation, after_json, metadata_json, before_json
         FROM public.plugin_audit WHERE installation_id = $1::uuid AND subject_type = 'plugin_secret'`,
        [a.installationId]
      )
      expect(audit.rows.map((row) => row.operation)).toEqual(['secret.set', 'secret.set'])
      expect(audit.rows.map((row) => row.after_json.key)).toEqual(['PROBE_TOKEN', 'PROBE_TOKEN'])
      const everything = JSON.stringify(
        (
          await admin.query('SELECT * FROM public.plugin_audit WHERE installation_id = $1::uuid', [
            a.installationId,
          ])
        ).rows
      )
      expect(everything).not.toContain(SECRET_VALUE)
      expect(everything).not.toContain(rows.rows[0].ciphertext)
    })

    it('the run port resolves only for a handler in usage, on its own installation', async () => {
      const signal = new AbortController().signal
      const subject = (installation: Seeded) =>
        ({
          tenantId: installation.tenantId,
          installationId: installation.installationId,
          pluginId: installation.pluginId,
          pluginSlug: 'mvp-light-probe',
          actor: { actor_id: null, actor_type: 'system', scopes: [] },
          permissionEpoch: 1,
          dispatchId: randomUUID(),
          attemptId: randomUUID(),
        }) as const
      const port = (handlerKey: string) =>
        service.secretPortFor({
          tenantId: tenantA,
          installationId: a.installationId,
          handlerKey,
          manifest: PROBE_MANIFEST,
        })
      expect(
        await port('probe.config').get({ subject: subject(a), key: 'PROBE_TOKEN', signal })
      ).toEqual({ value: SECRET_VALUE })
      // Handler not in the declaration's usage.
      expect(
        await port('probe.run').get({ subject: subject(a), key: 'PROBE_TOKEN', signal })
      ).toBeNull()
      // Undeclared key.
      expect(
        await port('probe.config').get({ subject: subject(a), key: 'OTHER', signal })
      ).toBeNull()
      // A subject of another installation.
      expect(
        await port('probe.config').get({ subject: subject(b), key: 'PROBE_TOKEN', signal })
      ).toBeNull()
    })

    it('uninstall complete deletes the secret rows and audits each deletion by key', async () => {
      const lifecycle = new ReleaseLifecycleService({ db, bundleReader: null })
      await lifecycle.requestUninstall(ref(a))
      await expectRefused(
        service.putSecret({ ...ref(a), key: 'PROBE_TOKEN', value: SECRET_VALUE }),
        'installation_state_refused'
      )
      await lifecycle.completeUninstall(ref(a))
      const rows = await admin.query(
        'SELECT count(*)::int AS n FROM public.plugin_secret WHERE installation_id = $1::uuid',
        [a.installationId]
      )
      expect(rows.rows[0].n).toBe(0)
      const deletions = await admin.query(
        `SELECT actor_id, after_json FROM public.plugin_audit
        WHERE installation_id = $1::uuid AND operation = 'secret.delete'`,
        [a.installationId]
      )
      expect(deletions.rows).toEqual([
        { actor_id: actor.id, after_json: expect.objectContaining({ key: 'PROBE_TOKEN' }) },
      ])
      const complete = await admin.query(
        `SELECT after_json FROM public.plugin_audit
        WHERE installation_id = $1::uuid AND operation = 'plugin.installation.uninstall_complete'`,
        [a.installationId]
      )
      expect(complete.rows[0]?.after_json).toMatchObject({
        state: 'uninstalled',
        secrets_deleted: 1,
      })
      // Tenant B's installation is untouched by A's uninstall.
      expect((await service.listSecrets(ref(b))).installationId).toBe(b.installationId)
    })
  }
)
