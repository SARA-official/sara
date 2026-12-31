import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ tenantId: '', userId: '' }))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!session.tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = session.tenantId
    request.user = { id: session.userId } as never
  },
  requirePlatformAdmin: async () => undefined,
}))

import { buildInstallationStorageProvisioningSql } from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'
import { devControlItemsRoutes } from '../../routes/plugins-dev-control'
import {
  createInstallationIdFactory,
  sweepPluginObjects,
} from '../installation/__tests__/plugin-db-test-cleanup'
import {
  InstallationAdminRefusedError,
  PluginInstallationAdminService,
} from '../installation/installation-admin'
import { createDirectoryBundleReader } from '../installation/migration-source'
import { applyReleaseStorage } from '../installation/storage-installer'
import { readEffectiveGrants } from '../permissions/effective-grants'
import { createPluginStoragePool, type PluginStoragePool } from '../storage/pool'

import {
  composeInstallationRunnerAuthority,
  type InstallationRunnerAuthority,
} from './installation-authority'
import { InstallationInvocationService } from './installation-invocation'

/**
 * PLG-L07 end to end on a disposable Schema V1 database: dev-control (its REAL manifest and built
 * bundle, served from a temporary bundle store) installed, provisioned and published for tenant A
 * -> `approvePermissions` now writes the PLAT-106 allow grants in the same transaction ->
 * `readEffectiveGrants` returns the approved scopes -> the tenant route
 * `POST/GET /api/plugins/dev-control/work-items` (session tenant, auth mocked) runs
 * `workitems.upsert` then `workitems.list` through the invoke-by-installation service and returns
 * the item. A user-level deny still wins; tenant B neither approves A's installation nor sees it.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=900 pnpm test-db run --mode schema-v1 --timeout 900 -- \
 *    pnpm test:integration:core -- src/plugins/runner-host/dev-control-work-items.integration.test.ts`.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const SUITE_KEY = 'apps/core/plugins/runner-host/dev-control-work-items.integration.test'
const RESERVED_INSTALLATION_IDS = 4
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const DEV_CONTROL_ROOT = join(REPOSITORY_ROOT, 'plugins', 'dev-control')
const RUN_TIMEOUT_MS = 90_000
const ROUTE = '/api/plugins/dev-control/work-items'

const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

describe.skipIf(!enabled)('dev-control work items through the tenant route (PLG-L07)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const ownerA = randomUUID()
  const deniedUserA = randomUUID()
  const platformAdmin = { type: 'platform_admin' as const, id: randomUUID() }
  const pools: PluginStoragePool[] = []
  let pluginId = ''
  let admin: pg.Pool
  let appPool: pg.Pool
  let db: Kysely<any>
  let storeRoot: string
  let authority: InstallationRunnerAuthority
  let installations: PluginInstallationAdminService
  let app: ReturnType<typeof Fastify>
  let installationId = ''
  let releaseId = ''
  let scopes: string[] = []

  const effective = (tenantId: string, actorId: string | null = null) =>
    readEffectiveGrants(authority.permissionStoreFor(tenantId), {
      tenantId,
      installationId,
      actorId,
    })

  const epoch = async (): Promise<number> =>
    Number(
      (
        await admin.query(
          'SELECT permission_epoch FROM public.plugin_installation WHERE id = $1::uuid',
          [installationId]
        )
      ).rows[0].permission_epoch
    )

  const as = (tenantId: string, userId: string) => {
    session.tenantId = tenantId
    session.userId = userId
  }

  beforeAll(async () => {
    await execFileAsync('node', ['build-bundle.mjs'], { cwd: DEV_CONTROL_ROOT })
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    expect((await admin.query('SELECT session_user::text AS role')).rows[0].role).toBe(
      'supabase_admin'
    )
    await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)

    appPool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 })
    db = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: appPool,
        onCreateConnection: async (connection) => {
          await connection.executeQuery(CompiledQuery.raw('SET SESSION AUTHORIZATION sara_app'))
        },
      }),
    })
    const brokerPool = createPluginStoragePool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 2,
      initializeConnection: async (client) => {
        await client.query('SET SESSION AUTHORIZATION sara_app')
      },
    })
    pools.push(brokerPool)
    authority = composeInstallationRunnerAuthority({ storage: brokerPool })
    installations = new PluginInstallationAdminService({
      db,
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
      newInstallationId: () => installationIds.next(),
    })

    // The release bundle store: sha256/<bundle>/{manifest.json, backend entrypoint}.
    const manifestJson = await readFile(join(DEV_CONTROL_ROOT, 'plugin.manifest.json'), 'utf8')
    const manifest = JSON.parse(manifestJson)
    scopes = [...new Set<string>(manifest.permissions.map((p: { key: string }) => p.key))].sort()
    const entrypoint = await readFile(join(DEV_CONTROL_ROOT, manifest.backend.entrypoint))
    const bundleSha256 = sha256(Buffer.concat([Buffer.from(manifestJson), entrypoint]))
    storeRoot = await mkdtemp(join(tmpdir(), 'sara-plg-l07-store-'))
    const releaseRoot = join(storeRoot, 'sha256', bundleSha256)
    await mkdir(join(releaseRoot, 'backend'), { recursive: true })
    await writeFile(join(releaseRoot, 'manifest.json'), manifestJson)
    await writeFile(join(releaseRoot, manifest.backend.entrypoint), entrypoint)

    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [tenantA, `plg-l07-a-${tenantA.slice(0, 8)}`, tenantB, `plg-l07-b-${tenantB.slice(0, 8)}`]
    )
    pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, 'dev-control', 'SARA Dev Control', 'SARA', 'internal')`,
      [pluginId]
    )
    const versionId = randomUUID()
    const uiSha = sha256(`ui:${bundleSha256}`)
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         validation_report_json, release_status, released_at)
       VALUES ($1::uuid, $2::uuid, $3, '1', $4::jsonb, $5, $6, $7, $8, '\\x00'::bytea,
               'plg-l07-test-key', 'validated', $9::jsonb, 'released', now())`,
      [
        versionId,
        pluginId,
        manifest.plugin.version,
        manifestJson,
        `sha256/${bundleSha256}`,
        bundleSha256,
        uiSha,
        entrypoint.length,
        JSON.stringify({ manifest_sha256: sha256(manifestJson) }),
      ]
    )
    installationId = installationIds.next()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'active', $4, $5, 'plg-l07-test')`,
      [installationId, tenantA, pluginId, names.schemaName, names.roleName]
    )
    await admin.query(
      buildInstallationStorageProvisioningSql({ installationId, tenantId: tenantA })
    )
    releaseId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_release (
         id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
         ui_content_sha256, status, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, 'eligible', 'plg-l07-test')`,
      [releaseId, tenantA, installationId, pluginId, versionId, bundleSha256, uiSha]
    )
    await applyReleaseStorage(
      { tenantId: tenantA, installationId, releaseId, actor: { type: 'system', id: 'plg-l07' } },
      {
        db,
        bundleReader: createDirectoryBundleReader(() => DEV_CONTROL_ROOT),
        lockTimeoutMs: 10_000,
        statementTimeoutMs: 30_000,
      }
    )
    await admin.query(
      `INSERT INTO public.plugin_publication
         (installation_id, tenant_id, active_release_id, ui_content_sha256, activated_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'plg-l07-test')`,
      [installationId, tenantA, releaseId, uiSha]
    )

    app = Fastify()
    await devControlItemsRoutes(app, {
      db,
      invocationService: new InstallationInvocationService({
        db,
        bundleStoreRoot: storeRoot,
        runnerAuthority: () => authority,
        statementTimeoutMs: 30_000,
      }),
      env: { NODE_ENV: 'development', SARA_RUNTIME_ENVIRONMENT: 'demo' } as NodeJS.ProcessEnv,
    })
    await app.ready()
  }, 180_000)

  afterAll(async () => {
    await app?.close().catch(() => undefined)
    for (const pool of pools) await pool.end().catch(() => undefined)
    await db?.destroy().catch(() => undefined)
    if (storeRoot) await rm(storeRoot, { recursive: true, force: true })
    if (!admin) return
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      // Disposable database: the append-only triggers are skipped for this cleanup only.
      await client.query("SET LOCAL session_replication_role = 'replica'")
      const ids = [...installationIds.issued]
      for (const text of [
        'DELETE FROM public.plugin_permission_grant WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_permission_approval WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_installation_migration WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_audit WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_publication WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_release WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_installation WHERE id = ANY($1::uuid[])',
      ]) {
        await client.query(text, [ids])
      }
      if (pluginId) {
        await client.query('DELETE FROM public.plugin_audit WHERE plugin_id = $1::uuid', [pluginId])
        await client.query('DELETE FROM public.plugin_version WHERE plugin_id = $1::uuid', [
          pluginId,
        ])
        await client.query('DELETE FROM public.plugin_catalog WHERE id = $1::uuid', [pluginId])
      }
      await client.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
        [tenantA, tenantB],
      ])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      process.stderr.write(`plg-l07 cleanup failed: ${(error as Error).message}\n`)
    }
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    process.stdout.write(`plg-l07 cleanup: own leftover roles=${leftovers.length}\n`)
    client.release()
    await admin.end()
    expect(leftovers).toEqual([])
  }, 120_000)

  it('an approval writes the grants: effective scopes appear, epoch advances, all audited', async () => {
    expect((await effective(tenantA))?.granted_scopes).toEqual([])
    const before = await epoch()

    // Tenant B cannot approve tenant A's installation, and writes nothing.
    const crossTenant = await installations
      .approvePermissions({
        tenantId: tenantB,
        installationId,
        actor: platformAdmin,
        releaseId,
        scopes,
      })
      .catch((error: unknown) => error)
    expect((crossTenant as InstallationAdminRefusedError).code).toBe('installation_not_found')

    const approval = await installations.approvePermissions({
      tenantId: tenantA,
      installationId,
      actor: platformAdmin,
      releaseId,
      scopes,
    })
    expect(approval).toMatchObject({ declaredScopes: scopes, grantedScopes: scopes })
    expect(approval.permissionEpoch).toBe(before + scopes.length)
    expect(await epoch()).toBe(before + scopes.length)

    const grants = await effective(tenantA)
    expect(grants).toMatchObject({
      installation_state: 'active',
      active_release_id: releaseId,
      granted_scopes: scopes,
      permission_epoch: before + scopes.length,
    })
    // Another tenant does not see the installation at all.
    expect(await effective(tenantB)).toBeNull()

    const audit = await admin.query(
      `SELECT operation, count(*)::int AS n FROM public.plugin_audit
        WHERE installation_id = $1::uuid AND operation IN ('permission.approve', 'permission.grant')
        GROUP BY operation ORDER BY operation`,
      [installationId]
    )
    expect(audit.rows).toEqual([
      { operation: 'permission.approve', n: 1 },
      { operation: 'permission.grant', n: scopes.length },
    ])
  })

  it(
    'POST then GET through the tenant route stores and lists the item for tenant A only',
    async () => {
      as(tenantA, ownerA)
      const title = `PLG-L07 ${randomBytes(3).toString('hex')}`
      const created = await app.inject({
        method: 'POST',
        url: ROUTE,
        payload: { title, status: 'in_progress' },
      })
      expect(created.statusCode, created.body).toBe(201)
      expect(created.json()).toMatchObject({
        state: 'ok',
        installationId,
        created: true,
        item: { title, status: 'in_progress', sources: ['manual'] },
      })

      const listed = await app.inject({ method: 'GET', url: ROUTE })
      expect(listed.statusCode, listed.body).toBe(200)
      const body = listed.json()
      expect(body).toMatchObject({ state: 'ok', installationId, truncated: false })
      expect(body.items.map((item: { title: string }) => item.title)).toContain(title)

      // The run was audited as the session user, not as a platform admin.
      const audit = await admin.query(
        `SELECT actor_type, actor_id, result FROM public.plugin_audit
          WHERE installation_id = $1::uuid AND operation = 'plugin.invocation.run'
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [installationId]
      )
      expect(audit.rows[0]).toEqual({ actor_type: 'user', actor_id: ownerA, result: 'succeeded' })

      // Tenant B: its own session sees "not installed", never tenant A's items.
      as(tenantB, randomUUID())
      const other = await app.inject({ method: 'GET', url: ROUTE })
      expect(other.statusCode).toBe(200)
      expect(other.json()).toEqual({ state: 'not_installed', installation: null })
    },
    RUN_TIMEOUT_MS * 2
  )

  it(
    "a user's deny still wins over the approval's allow",
    async () => {
      await admin.query(
        `INSERT INTO public.plugin_permission_grant
           (tenant_id, installation_id, subject_type, subject_id, scope, effect, created_by_actor_id)
         VALUES ($1::uuid, $2::uuid, 'user', $3, 'storage.query', 'deny', 'plg-l07-test')`,
        [tenantA, installationId, deniedUserA]
      )
      expect((await effective(tenantA, deniedUserA))?.granted_scopes).not.toContain('storage.query')
      expect((await effective(tenantA, ownerA))?.granted_scopes).toContain('storage.query')

      as(tenantA, deniedUserA)
      const denied = await app.inject({ method: 'GET', url: ROUTE })
      expect(denied.statusCode, denied.body).toBe(502)
      expect(denied.json().error.code).toBe('PLUGIN_CAPABILITY_DENIED')

      as(tenantA, ownerA)
      expect((await app.inject({ method: 'GET', url: ROUTE })).statusCode).toBe(200)
    },
    RUN_TIMEOUT_MS * 2
  )
})
