import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'

import {
  PLUGIN_RUNTIME_VERSION_SET_V1,
  getBundleSignatureSigningBytesV1,
} from '@sara/plugin-contracts'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'

import { env } from '../../config/env'
import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import { PluginRegistrationError, PluginVersionRegistrationService } from './registration'
import { KyselyRegistrationStore } from './registration-store'
import { createTrustedPublisherKeyRegistry } from './trusted-publisher-keys'

/**
 * PLAT-103 against a disposable Schema V1 database, connected as `sara_app` (the integration runner
 * sets `-c role=sara_app` when `SARA_INTEGRATION_RUNTIME_ROLE=sara_app`).
 *
 * Proves the part a fake store cannot: the W1-B GRANTs admit exactly the columns this adapter
 * writes, the RLS WITH CHECK `app_is_platform_admin()` admits the platform-admin request context
 * set by the hardened pool, and refuses the same write without it. Every slug is unique per run;
 * `sara_app` has no DELETE and `plugin_audit` is append-only, so nothing is cleaned up — the
 * database is disposable.
 */

const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 })
installTenantContextPoolHardening(pool)
const db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) })

const signer = generateKeyPairSync('ed25519')
const spki = signer.publicKey.export({ format: 'der', type: 'spki' })
const KEY_ID = 'plat103-integration'
const PUBLISHER = 'sara-integration'
const trustedKeys = createTrustedPublisherKeyRegistry([
  {
    keyId: KEY_ID,
    publicKeyBase64: Buffer.from(spki.subarray(spki.length - 32)).toString('base64'),
    publisher: PUBLISHER,
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: ['dev-preview'],
  },
])

function signedDescriptor(slug: string): Record<string, unknown> {
  const bundleSha256 = createHash('sha256').update(`bundle:${slug}`).digest('hex')
  const uiContentSha256 = createHash('sha256').update(`ui:${slug}`).digest('hex')
  const manifestJson = JSON.stringify({
    schema_version: '1',
    plugin: {
      slug,
      name: 'Integration Plugin',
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
    storage: { migrations: [] },
  })
  const payload = {
    signature_payload_version: 1,
    signature_context: 'sara.plugin-bundle.v1',
    signature_algorithm: 'ed25519',
    key_id: KEY_ID,
    plugin_slug: slug,
    plugin_version: '1.0.0',
    manifest_sha256: createHash('sha256').update(manifestJson, 'utf8').digest('hex'),
    content_tree_sha256: uiContentSha256,
    bundle_sha256: bundleSha256,
    runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
  }
  return {
    slug,
    name: 'Integration Plugin',
    publisher: PUBLISHER,
    trustLevel: 'internal',
    version: '1.0.0',
    apiVersion: '1',
    manifestJson,
    bundleRef: `sha256/${bundleSha256}`,
    bundleSha256,
    uiContentSha256,
    bundleSizeBytes: 2048,
    signature: sign(null, getBundleSignatureSigningBytesV1(payload), signer.privateKey).toString(
      'base64'
    ),
    signingKeyId: KEY_ID,
  }
}

const actorId = randomUUID()
const platformAdminContext = { userId: actorId, isPlatformAdmin: true }

function service(readDatabaseContext = getDatabaseTenantContext) {
  return new PluginVersionRegistrationService({
    store: new KyselyRegistrationStore(db),
    trustedKeys,
    readDatabaseContext,
    // The disposable database is not a deployment; the deployment gate has its own unit tests.
    readDeployment: () => 'dev-preview',
  })
}

afterAll(async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await db.destroy()
})

describe('PLAT-103 registration as sara_app under W1-B RLS', () => {
  it('registers catalog, version and two audit rows with platform-admin context, then replays', async () => {
    const slug = `plat103-${randomUUID().slice(0, 8)}`
    const input = signedDescriptor(slug)

    const result = await runWithDatabaseTenantContext(platformAdminContext, () =>
      service().register(input, { actorId, requestId: 'plat103-integration' })
    )
    expect(result.status).toBe('registered')

    const readBack = await runWithDatabaseTenantContext(platformAdminContext, async () => {
      const version = await pool.query(
        `SELECT v.validation_status, v.release_status, v.bundle_ref, length(v.signature) AS signature_bytes,
                c.slug, c.trust_level
           FROM public.plugin_version v JOIN public.plugin_catalog c ON c.id = v.plugin_id
          WHERE v.id = $1`,
        [result.versionId]
      )
      const audits = await pool.query(
        `SELECT operation, subject_type, tenant_id FROM public.plugin_audit
          WHERE plugin_id = $1 ORDER BY created_at, operation`,
        [result.pluginId]
      )
      return { version: version.rows[0], audits: audits.rows }
    })
    expect(readBack.version).toMatchObject({
      validation_status: 'uploaded',
      release_status: 'unreleased',
      signature_bytes: 64,
      slug,
      trust_level: 'internal',
    })
    expect(readBack.audits.map((row) => row.operation).sort()).toEqual([
      'plugin.catalog.register',
      'plugin.version.register',
    ])
    expect(readBack.audits.every((row) => row.tenant_id === null)).toBe(true)

    const replay = await runWithDatabaseTenantContext(platformAdminContext, () =>
      service().register(input, { actorId })
    )
    expect(replay).toEqual({ ...result, status: 'replayed' })
  })

  it('is refused by RLS when the connection carries no platform-admin context', async () => {
    const slug = `plat103-${randomUUID().slice(0, 8)}`
    // The service-level guard is stubbed open so the database policy is what decides.
    const error = await runWithDatabaseTenantContext(
      { userId: actorId, isPlatformAdmin: false },
      () =>
        service(() => ({ isPlatformAdmin: true }))
          .register(signedDescriptor(slug), { actorId })
          .catch((caught: unknown) => caught)
    )
    expect(error).toBeInstanceOf(PluginRegistrationError)
    expect((error as PluginRegistrationError).code).toBe('PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED')

    const leaked = await runWithDatabaseTenantContext(platformAdminContext, () =>
      pool.query('SELECT count(*)::int AS n FROM public.plugin_catalog WHERE slug = $1', [slug])
    )
    expect(leaked.rows[0]?.n).toBe(0)
  })
})
