import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'

import {
  PLUGIN_RUNTIME_VERSION_SET_V1,
  getBundleSignatureSigningBytesV1,
} from '@sara/plugin-contracts'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { env } from '../../config/env'
import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import { PluginCatalogListing } from './listing'
import { PluginVersionRegistrationService } from './registration'
import { KyselyRegistrationStore } from './registration-store'
import {
  REVIEWED_TRUSTED_PUBLISHER_KEYS,
  createTrustedPublisherKeyRegistry,
  type TrustedPublisherKey,
} from './trusted-publisher-keys'

/**
 * Deployment-scoped catalog listing against a disposable Schema V1 database, connected as
 * `sara_app` (the integration runner sets `-c role=sara_app` when
 * `SARA_INTEGRATION_RUNTIME_ROLE=sara_app`).
 *
 * Registers, as platform admin, one catalog entry under the committed dev-preview-only publisher
 * and one under a test publisher, then lists as a tenant: production does not list the
 * dev-preview-only entry although the row exists and the tenant's RLS admits it, and dev-preview
 * does. The production listing is given a test key allowed on production, so it runs the real
 * `publisher = ANY($2::text[])` predicate instead of the empty-set short cut. Slugs are unique per
 * run; nothing is cleaned up (`sara_app` has no DELETE) — the database is disposable.
 */

const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 })
installTenantContextPoolHardening(pool)
const db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) })

const DEV_PREVIEW_PUBLISHER = 'sara-dev-preview-only'
const PRODUCTION_TEST_PUBLISHER = 'sara-integration-listing-production'

function rawPublicKeyBase64(publicKey: KeyObject): string {
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  return Buffer.from(spki.subarray(spki.length - 32)).toString('base64')
}

const devPreviewSigner = generateKeyPairSync('ed25519')
const productionSigner = generateKeyPairSync('ed25519')

/** Registration-side keys: in-memory signers, registered on dev-preview. */
const registrationKeys: TrustedPublisherKey[] = [
  {
    keyId: 'plat102-listing-dev-preview',
    publicKeyBase64: rawPublicKeyBase64(devPreviewSigner.publicKey),
    publisher: DEV_PREVIEW_PUBLISHER,
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: ['dev-preview'],
  },
  {
    keyId: 'plat102-listing-production',
    publicKeyBase64: rawPublicKeyBase64(productionSigner.publicKey),
    publisher: PRODUCTION_TEST_PUBLISHER,
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: ['dev-preview'],
  },
]

/** Listing-side keys: the committed registry plus a test publisher allowed on production. */
const listingKeys: TrustedPublisherKey[] = [
  ...REVIEWED_TRUSTED_PUBLISHER_KEYS,
  {
    keyId: 'plat102-listing-production-visibility',
    publicKeyBase64: rawPublicKeyBase64(productionSigner.publicKey),
    publisher: PRODUCTION_TEST_PUBLISHER,
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: ['production'],
  },
]

function signedDescriptor(
  slug: string,
  key: TrustedPublisherKey,
  privateKey: KeyObject
): Record<string, unknown> {
  const bundleSha256 = createHash('sha256').update(`bundle:${slug}`).digest('hex')
  const uiContentSha256 = createHash('sha256').update(`ui:${slug}`).digest('hex')
  const manifestJson = JSON.stringify({
    schema_version: '1',
    plugin: {
      slug,
      name: 'Listing Integration Plugin',
      version: '1.0.0',
      api_version: '1',
      publisher: key.publisher,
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
    key_id: key.keyId,
    plugin_slug: slug,
    plugin_version: '1.0.0',
    manifest_sha256: createHash('sha256').update(manifestJson, 'utf8').digest('hex'),
    content_tree_sha256: uiContentSha256,
    bundle_sha256: bundleSha256,
    runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
  }
  return {
    slug,
    name: 'Listing Integration Plugin',
    publisher: key.publisher,
    trustLevel: 'internal',
    version: '1.0.0',
    apiVersion: '1',
    manifestJson,
    bundleRef: `sha256/${bundleSha256}`,
    bundleSha256,
    uiContentSha256,
    bundleSizeBytes: 2048,
    signature: sign(null, getBundleSignatureSigningBytesV1(payload), privateKey).toString('base64'),
    signingKeyId: key.keyId,
  }
}

const actorId = randomUUID()
const tenantId = randomUUID()
const run = randomUUID().slice(0, 8)
const devPreviewSlug = `plat102-dev-preview-${run}`
const productionSlug = `plat102-production-${run}`

/** Every slug the listing returns for this tenant, following the cursor to the end. */
async function listedSlugs(listing: PluginCatalogListing): Promise<string[]> {
  const slugs: string[] = []
  let cursor: string | undefined
  for (let guard = 0; guard < 1_000; guard += 1) {
    const page = await runWithDatabaseTenantContext({ tenantId, userId: actorId }, () =>
      listing.list({ tenantId, limit: 100, cursor })
    )
    slugs.push(...page.items.map((item) => item.slug))
    if (page.page.next_cursor === null) return slugs
    cursor = page.page.next_cursor
  }
  throw new Error('listing did not terminate')
}

beforeAll(async () => {
  const registration = new PluginVersionRegistrationService({
    store: new KyselyRegistrationStore(db),
    trustedKeys: createTrustedPublisherKeyRegistry(registrationKeys),
    readDatabaseContext: getDatabaseTenantContext,
    readDeployment: () => 'dev-preview',
  })
  await runWithDatabaseTenantContext({ userId: actorId, isPlatformAdmin: true }, async () => {
    await registration.register(
      signedDescriptor(devPreviewSlug, registrationKeys[0]!, devPreviewSigner.privateKey),
      { actorId }
    )
    await registration.register(
      signedDescriptor(productionSlug, registrationKeys[1]!, productionSigner.privateKey),
      { actorId }
    )
  })
})

afterAll(async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await db.destroy()
})

describe('PLAT-102 listing is deployment-scoped, as sara_app under W1-B RLS', () => {
  it('the tenant can SELECT the dev-preview-only catalog row directly (so the filter, not RLS, hides it)', async () => {
    const visible = await runWithDatabaseTenantContext({ tenantId, userId: actorId }, () =>
      pool.query('SELECT publisher FROM public.plugin_catalog WHERE slug = $1', [devPreviewSlug])
    )
    expect(visible.rows).toEqual([{ publisher: DEV_PREVIEW_PUBLISHER }])
  })

  it('(i) production does not list the sara-dev-preview-only entry; it lists the production-trusted one', async () => {
    const listing = new PluginCatalogListing(db as unknown as Kysely<Database>, {
      trustedKeys: listingKeys,
      readDeployment: () => 'production',
    })
    const slugs = await listedSlugs(listing)
    expect(slugs).toContain(productionSlug)
    expect(slugs).not.toContain(devPreviewSlug)
    expect(slugs.filter((slug) => slug.startsWith('plat102-dev-preview-'))).toEqual([])
  })

  it('(i) production with only the committed keys lists nothing at all', async () => {
    const listing = new PluginCatalogListing(db as unknown as Kysely<Database>, {
      readDeployment: () => 'production',
    })
    expect(await listedSlugs(listing)).toEqual([])
  })

  it('(iv) dev-preview with the committed keys lists the sara-dev-preview-only entry and not the other publisher', async () => {
    const listing = new PluginCatalogListing(db as unknown as Kysely<Database>, {
      readDeployment: () => 'dev-preview',
    })
    const slugs = await listedSlugs(listing)
    expect(slugs).toContain(devPreviewSlug)
    expect(slugs).not.toContain(productionSlug)
  })
})
