import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildRegistrationBody,
  describeBundleDirectory,
} from '../../../../../scripts/plugin-platform/sign-plugin-version.mjs'
import { storeBundle } from '../../../../../scripts/plugin-platform/store-plugin-bundle.mjs'
import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  ReleaseLifecycleRefusedError,
  ReleaseLifecycleService,
} from '../installation/release-lifecycle'
import { PluginVersionRegistrationService } from './registration'
import { KyselyRegistrationStore } from './registration-store'
import { createTrustedPublisherKeyRegistry } from './trusted-publisher-keys'
import {
  PLUGIN_VERSION_RELEASE_OPERATION,
  PluginVersionReleaseError,
  PluginVersionReleaseService,
} from './version-release'

/**
 * Verify + release against a disposable Schema V1 database, as `sara_app` under W1-B RLS, with a
 * REAL signed bundle: the signing tool's library builds and signs it, the store tool's library
 * unpacks it into a temporary bundle store, registration writes it `uploaded/unreleased`, and
 * this step must move it to `validated/released` so PLAT-105 `stage` accepts it.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=900 pnpm test-db run --mode schema-v1 --timeout 600 -- \
 *    pnpm test:integration:core -- src/plugins/catalog/version-release.integration.test.ts`.
 * No storage is provisioned, so no plugin role or schema is ever created; control-plane rows are
 * removed in afterAll.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const KEY_ID = 'version-release-integration'
const PUBLISHER = 'sara-integration'
const signer = generateKeyPairSync('ed25519')
const spki = signer.publicKey.export({ format: 'der', type: 'spki' })
const publicKeyBase64 = Buffer.from(spki.subarray(spki.length - 32)).toString('base64')
const trustedKeys = createTrustedPublisherKeyRegistry([
  {
    keyId: KEY_ID,
    publicKeyBase64,
    publisher: PUBLISHER,
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: ['dev-preview'],
  },
])

const NOTE_SQL = 'CREATE TABLE note (id bigint PRIMARY KEY, tenant_id uuid NOT NULL);\n'

function manifestFor(slug: string): string {
  return JSON.stringify({
    schema_version: '1',
    plugin: {
      slug,
      name: 'Release Plugin',
      version: '1.0.0',
      api_version: '1',
      publisher: PUBLISHER,
    },
    backend: { entrypoint: 'backend/index.mjs', node_range: '>=22 <23' },
    runtime: { timeout_ms: 1000, max_concurrency: 1, max_attempts: 1, result_limit_bytes: 262_144 },
    handlers: [
      {
        key: 'test.health',
        export: 'testHealth',
        invocation_types: ['test'],
        idempotency: 'required',
      },
    ],
    permissions: [],
    hooks: [],
    gateway_routes: [],
    ui: { surfaces: [], translations: {} },
    settings: {
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      defaults: {},
    },
    secrets: [],
    storage: {
      migrations: [
        {
          key: '0001_note',
          path: 'sql/0001_note.sql',
          sha256: createHash('sha256').update(NOTE_SQL, 'utf8').digest('hex'),
          destructive: false,
        },
      ],
    },
  })
}

describe.skipIf(!enabled)('plugin version verify + release (sara_app, W1-B)', () => {
  const actorId = randomUUID()
  const platformAdmin = { userId: actorId, isPlatformAdmin: true }
  const tenantId = randomUUID()
  const workDir = mkdtempSync(join(tmpdir(), 'sara-version-release-'))
  const storeDir = join(workDir, 'store')
  const pluginIds: string[] = []
  const installationIds: string[] = []
  let admin: pg.Pool
  let appPool: pg.Pool
  let db: Kysely<any>

  const releaseService = (bundleStoreRoot: string | null = storeDir) =>
    new PluginVersionReleaseService({
      db,
      bundleStoreRoot,
      trustedKeys,
      readDeployment: () => 'dev-preview',
    })

  /** Sign a real bundle directory, register it, and (optionally) unpack it into the store. */
  const registerBundle = async (options: { store: boolean }) => {
    const slug = `vrel-${randomUUID().slice(0, 8)}`
    const bundleDir = join(workDir, slug)
    mkdirSync(join(bundleDir, 'backend'), { recursive: true })
    mkdirSync(join(bundleDir, 'sql'), { recursive: true })
    writeFileSync(join(bundleDir, 'manifest.json'), manifestFor(slug))
    writeFileSync(join(bundleDir, 'backend', 'index.mjs'), 'export const testHealth = () => ({})\n')
    writeFileSync(join(bundleDir, 'sql', '0001_note.sql'), NOTE_SQL)
    const described = describeBundleDirectory(bundleDir)
    const { body } = buildRegistrationBody({
      manifestBytes: described.manifestBytes,
      bundleSha256: described.bundleSha256,
      bundleSizeBytes: described.bundleSizeBytes,
      contentTreeSha256: described.contentTreeSha256,
      keyId: KEY_ID,
      privateKey: signer.privateKey,
      publicKeyBase64,
    })
    const registered = await runWithDatabaseTenantContext(platformAdmin, () =>
      new PluginVersionRegistrationService({
        store: new KyselyRegistrationStore(db),
        trustedKeys,
        readDeployment: () => 'dev-preview',
      }).register(body, { actorId, requestId: 'version-release-integration' })
    )
    pluginIds.push(registered.pluginId)
    let releaseRoot: string | null = null
    if (options.store) {
      releaseRoot = (
        await storeBundle({
          archiveBytes: described.archive,
          expectedSha256: described.bundleSha256,
          storeDir,
        })
      ).releaseRoot
    }
    return { ...registered, releaseRoot, bundleSha256: described.bundleSha256 }
  }

  const versionRow = async (versionId: string) =>
    (
      await admin.query(
        `SELECT validation_status, release_status, released_at,
                validation_report_json->'bundle_bytes_verified' AS verified
           FROM public.plugin_version WHERE id = $1::uuid`,
        [versionId]
      )
    ).rows[0]

  const releaseAudits = async (versionId: string) =>
    (
      await admin.query(
        `SELECT result, actor_id, tenant_id, before_json, after_json FROM public.plugin_audit
          WHERE plugin_version_id = $1::uuid AND operation = $2`,
        [versionId, PLUGIN_VERSION_RELEASE_OPERATION]
      )
    ).rows

  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(PluginVersionReleaseError)
    return error as PluginVersionReleaseError
  }

  const createInstallation = async (pluginId: string): Promise<string> => {
    const installationId = randomUUID()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'draft', $4, $5, 'version-release-test')`,
      [installationId, tenantId, pluginId, names.schemaName, names.roleName]
    )
    installationIds.push(installationId)
    return installationId
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    appPool = new pg.Pool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL,
      options: '-c role=sara_app',
      max: 4,
    })
    installTenantContextPoolHardening(appPool)
    db = new Kysely<any>({ dialect: new PostgresDialect({ pool: appPool }) })
    const identity = await appPool.query('SELECT current_user::text AS role')
    expect(identity.rows[0].role).toBe('sara_app')
    await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2)', [
      tenantId,
      `vrel-${tenantId.slice(0, 8)}`,
    ])
  })

  afterAll(async () => {
    await db?.destroy().catch(() => undefined)
    rmSync(workDir, { recursive: true, force: true })
    if (!admin) return
    const client = await admin.connect()
    try {
      // Disposable database: the append-only audit trigger is skipped for this cleanup only.
      await client.query('BEGIN')
      await client.query("SET LOCAL session_replication_role = 'replica'")
      await client.query('DELETE FROM public.plugin_audit WHERE plugin_id = ANY($1::uuid[])', [
        pluginIds,
      ])
      await client.query(
        'DELETE FROM public.plugin_release WHERE installation_id = ANY($1::uuid[])',
        [installationIds]
      )
      await client.query('DELETE FROM public.plugin_installation WHERE id = ANY($1::uuid[])', [
        installationIds,
      ])
      await client.query('DELETE FROM public.plugin_version WHERE plugin_id = ANY($1::uuid[])', [
        pluginIds,
      ])
      await client.query('DELETE FROM public.plugin_catalog WHERE id = ANY($1::uuid[])', [
        pluginIds,
      ])
      await client.query('DELETE FROM public.tenant WHERE id = $1::uuid', [tenantId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      process.stderr.write(`version-release cleanup failed: ${(error as Error).message}\n`)
    } finally {
      client.release()
      await admin.end()
    }
  })

  it('register -> store -> release makes the version stageable; replay is a no-op', async () => {
    const version = await registerBundle({ store: true })
    const installationId = await createInstallation(version.pluginId)
    const lifecycle = new ReleaseLifecycleService({ db, bundleReader: null })
    const stage = () =>
      lifecycle.stage({
        tenantId,
        installationId,
        actor: { type: 'platform_admin', id: actorId },
        pluginVersionId: version.versionId,
      })

    // The acceptance blocker, reproduced: a registered version is not stageable.
    const before = await stage().then(
      () => null,
      (caught: unknown) => caught
    )
    expect(before).toBeInstanceOf(ReleaseLifecycleRefusedError)
    expect((before as ReleaseLifecycleRefusedError).code).toBe('plugin_version_not_visible')

    const released = await runWithDatabaseTenantContext(platformAdmin, () =>
      releaseService().release(version.versionId, { actorId, requestId: 'vrel-1' })
    )
    expect(released).toEqual({
      pluginId: version.pluginId,
      versionId: version.versionId,
      status: 'released',
      releaseStatus: 'released',
    })
    const row = await versionRow(version.versionId)
    expect(row).toMatchObject({
      validation_status: 'validated',
      release_status: 'released',
      verified: true,
    })
    expect(row.released_at).not.toBeNull()
    const audits = await releaseAudits(version.versionId)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      result: 'succeeded',
      actor_id: actorId,
      tenant_id: null,
      before_json: { validation_status: 'uploaded', release_status: 'unreleased' },
      after_json: { validation_status: 'validated', release_status: 'released' },
    })

    const replay = await runWithDatabaseTenantContext(platformAdmin, () =>
      releaseService().release(version.versionId, { actorId })
    )
    expect(replay.status).toBe('replayed')
    expect(await releaseAudits(version.versionId)).toHaveLength(1)

    const staged = await stage()
    expect(staged.status).toBe('staged')
  })

  it('refuses a tampered stored file with bundle_digest_mismatch and leaves the version unreleased', async () => {
    const version = await registerBundle({ store: true })
    writeFileSync(join(version.releaseRoot!, 'sql', '0001_note.sql'), 'DROP TABLE note;\n')
    const error = await refusal(
      runWithDatabaseTenantContext(platformAdmin, () =>
        releaseService().release(version.versionId, { actorId })
      )
    )
    expect(error.code).toBe('bundle_digest_mismatch')
    expect(error.statusCode).toBe(409)
    expect(await versionRow(version.versionId)).toMatchObject({
      validation_status: 'uploaded',
      release_status: 'unreleased',
    })
    expect(await releaseAudits(version.versionId)).toHaveLength(0)
  })

  it('refuses an extra file in the stored tree (content tree no longer the signed one)', async () => {
    const version = await registerBundle({ store: true })
    writeFileSync(join(version.releaseRoot!, 'backend', 'extra.mjs'), 'export {}\n')
    const error = await refusal(
      runWithDatabaseTenantContext(platformAdmin, () =>
        releaseService().release(version.versionId, { actorId })
      )
    )
    expect(error.code).toBe('bundle_digest_mismatch')
    expect((await versionRow(version.versionId)).release_status).toBe('unreleased')
  })

  it('answers bundle_store_unavailable (503) without a store, and never names a path', async () => {
    const version = await registerBundle({ store: false })
    for (const root of [null, join(workDir, 'no-such-store')]) {
      const error = await refusal(
        runWithDatabaseTenantContext(platformAdmin, () =>
          releaseService(root).release(version.versionId, { actorId })
        )
      )
      expect(error.code).toBe('bundle_store_unavailable')
      expect(error.statusCode).toBe(503)
      expect(`${error.message} ${error.detail ?? ''}`).not.toContain(workDir)
    }
    expect((await versionRow(version.versionId)).release_status).toBe('unreleased')
  })

  it('answers bundle_missing (409) when the store has no unpacked bundle for the version', async () => {
    const version = await registerBundle({ store: false })
    mkdirSync(join(storeDir, 'sha256'), { recursive: true })
    const error = await refusal(
      runWithDatabaseTenantContext(platformAdmin, () =>
        releaseService().release(version.versionId, { actorId })
      )
    )
    expect(error.code).toBe('bundle_missing')
    expect(error.statusCode).toBe(409)
  })

  it('refuses without platform-admin context and for an unknown version', async () => {
    const version = await registerBundle({ store: true })
    const denied = await refusal(
      runWithDatabaseTenantContext({ userId: actorId, tenantId, isPlatformAdmin: false }, () =>
        releaseService().release(version.versionId, { actorId })
      )
    )
    expect(denied.code).toBe('platform_admin_context_required')
    // RLS, not only the service guard: a tenant context cannot even see the unreleased row.
    const hidden = await refusal(
      runWithDatabaseTenantContext({ userId: actorId, tenantId, isPlatformAdmin: false }, () =>
        new PluginVersionReleaseService({
          db,
          bundleStoreRoot: storeDir,
          trustedKeys,
          readDeployment: () => 'dev-preview',
          readDatabaseContext: () => ({ isPlatformAdmin: true }),
        }).release(version.versionId, { actorId })
      )
    )
    expect(hidden.code).toBe('version_not_found')
    const unknown = await refusal(
      runWithDatabaseTenantContext(platformAdmin, () =>
        releaseService().release(randomUUID(), { actorId })
      )
    )
    expect(unknown.code).toBe('version_not_found')
    expect((await versionRow(version.versionId)).release_status).toBe('unreleased')
  })
})
