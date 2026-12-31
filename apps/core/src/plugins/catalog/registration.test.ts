import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

import {
  PLUGIN_RUNTIME_VERSION_SET_V1,
  getBundleSignatureSigningBytesV1,
} from '@sara/plugin-contracts'
import { beforeEach, describe, expect, it } from 'vitest'

import {
  PLUGIN_REGISTRATION_DETAIL_MAX_LENGTH,
  PluginRegistrationError,
  PluginVersionRegistrationService,
  type CatalogRow,
  type NewAuditRow,
  type NewCatalogRow,
  type NewVersionRow,
  type RegistrationStore,
  type RegistrationTransaction,
  type VersionRow,
} from './registration'
import {
  REVIEWED_TRUSTED_PUBLISHER_KEYS,
  createTrustedPublisherKeyRegistry,
  resolvePluginKeyDeployment,
  type PluginKeyDeployment,
  type TrustedPublisherKey,
} from './trusted-publisher-keys'

const KEY_ID = 'sara-internal-2026-09'
const PUBLISHER = 'sara-internal'
const BUNDLE_SHA = 'a'.repeat(64)
const CONTENT_SHA = 'b'.repeat(64)
const ACTOR = { actorId: '22222222-2222-4222-8222-222222222222', requestId: 'req-1' }
const ADMIN_CONTEXT = () => ({ isPlatformAdmin: true, userId: ACTOR.actorId })

const manifest = {
  schema_version: '1',
  plugin: {
    slug: 'hello-plugin',
    name: 'Hello Plugin',
    version: '0.1.0',
    api_version: '1',
    publisher: PUBLISHER,
    description: 'Says hello.',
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
}

function rawPublicKeyBase64(publicKey: KeyObject): string {
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  return Buffer.from(spki.subarray(spki.length - 32)).toString('base64')
}

const signer = generateKeyPairSync('ed25519')
const otherSigner = generateKeyPairSync('ed25519')

function trustedKey(overrides: Partial<TrustedPublisherKey> = {}): TrustedPublisherKey {
  return {
    keyId: KEY_ID,
    publicKeyBase64: rawPublicKeyBase64(signer.publicKey),
    publisher: PUBLISHER,
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: ['dev-preview'],
    ...overrides,
  }
}

function signDescriptor(
  fields: { manifestJson: string; version: string; slug: string; bundleSha256: string },
  privateKey: KeyObject = signer.privateKey,
  keyId = KEY_ID
): string {
  const payload = {
    signature_payload_version: 1,
    signature_context: 'sara.plugin-bundle.v1',
    signature_algorithm: 'ed25519',
    key_id: keyId,
    plugin_slug: fields.slug,
    plugin_version: fields.version,
    manifest_sha256: createHash('sha256').update(fields.manifestJson, 'utf8').digest('hex'),
    content_tree_sha256: CONTENT_SHA,
    bundle_sha256: fields.bundleSha256,
    runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
  }
  return sign(null, getBundleSignatureSigningBytesV1(payload), privateKey).toString('base64')
}

function descriptor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const manifestJson = JSON.stringify(manifest, null, 2)
  return {
    slug: 'hello-plugin',
    name: 'Hello Plugin',
    description: 'Says hello.',
    publisher: PUBLISHER,
    trustLevel: 'internal',
    version: '0.1.0',
    apiVersion: '1',
    manifestJson,
    bundleRef: `sha256/${BUNDLE_SHA}`,
    bundleSha256: BUNDLE_SHA,
    uiContentSha256: CONTENT_SHA,
    bundleSizeBytes: 4096,
    signature: signDescriptor({
      manifestJson,
      version: '0.1.0',
      slug: 'hello-plugin',
      bundleSha256: BUNDLE_SHA,
    }),
    signingKeyId: KEY_ID,
    ...overrides,
  }
}

interface FakeState {
  present: boolean
  catalogs: Map<string, CatalogRow & { slug: string }>
  versions: (VersionRow & { pluginId: string })[]
  audits: NewAuditRow[]
  log: string[]
  failOn?: { method: keyof RegistrationTransaction; error: unknown }
}

/**
 * In-memory stand-in for the Kysely store. Staged writes are only committed when the unit of work
 * resolves, so a throw inside the transaction leaves no trace — the same all-or-nothing the real
 * transaction gives, which is what the "audit in the same transaction" tests rely on.
 */
class FakeStore implements RegistrationStore {
  transactions = 0
  constructor(readonly state: FakeState) {}

  async transaction<T>(work: (transaction: RegistrationTransaction) => Promise<T>): Promise<T> {
    this.transactions += 1
    const state = this.state
    const staged = {
      catalogs: new Map(state.catalogs),
      versions: [...state.versions],
      audits: [...state.audits],
    }
    let sequence = 0
    const guard = (method: keyof RegistrationTransaction) => {
      state.log.push(method)
      if (state.failOn?.method === method) throw state.failOn.error
    }
    const transaction: RegistrationTransaction = {
      controlPlanePresent: async () => {
        guard('controlPlanePresent')
        return state.present
      },
      lockSlug: async () => guard('lockSlug'),
      findCatalogBySlug: async (slug) => {
        guard('findCatalogBySlug')
        return staged.catalogs.get(slug) ?? null
      },
      insertCatalog: async (row: NewCatalogRow) => {
        guard('insertCatalog')
        const id = `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
        staged.catalogs.set(row.slug, {
          id,
          slug: row.slug,
          publisher: row.publisher,
          trustLevel: row.trustLevel,
          status: 'active',
        })
        return { id }
      },
      findVersionsByIdentity: async (pluginId, version, bundleSha256) => {
        guard('findVersionsByIdentity')
        return staged.versions.filter(
          (row) =>
            row.pluginId === pluginId &&
            (row.version === version || row.bundleSha256 === bundleSha256)
        )
      },
      insertVersion: async (row: NewVersionRow) => {
        guard('insertVersion')
        const id = `10000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
        staged.versions.push({
          id,
          pluginId: row.pluginId,
          version: row.version,
          apiVersion: row.apiVersion,
          manifestJson: JSON.parse(JSON.stringify(row.manifestJson)),
          bundleRef: row.bundleRef,
          bundleSha256: row.bundleSha256,
          uiContentSha256: row.uiContentSha256,
          bundleSizeBytes: row.bundleSizeBytes,
          signature: Buffer.from(row.signature),
          signingKeyId: row.signingKeyId,
        })
        lastVersionInsert = row
        return { id }
      },
      insertAudit: async (row) => {
        guard('insertAudit')
        staged.audits.push(row)
      },
    }
    const result = await work(transaction)
    state.catalogs = staged.catalogs
    state.versions = staged.versions
    state.audits = staged.audits
    return result
  }
}

let lastVersionInsert: NewVersionRow | null = null
let state: FakeState
let store: FakeStore

function service(
  keys: readonly TrustedPublisherKey[] = [trustedKey()],
  readDatabaseContext: () => { isPlatformAdmin: boolean } | null = ADMIN_CONTEXT,
  readDeployment: () => PluginKeyDeployment | null = () => 'dev-preview'
) {
  return new PluginVersionRegistrationService({
    store,
    trustedKeys: createTrustedPublisherKeyRegistry(keys),
    readDatabaseContext,
    readDeployment,
    now: () => new Date('2026-09-25T10:00:00.000Z'),
    newCorrelationId: () => '33333333-3333-4333-8333-333333333333',
  })
}

async function expectRefusal(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(PluginRegistrationError)
  expect((error as PluginRegistrationError).code).toBe(code)
}

function expectNoDatabaseAccess(): void {
  expect(store.transactions).toBe(0)
  expect(state.log).toEqual([])
}

beforeEach(() => {
  lastVersionInsert = null
  state = { present: true, catalogs: new Map(), versions: [], audits: [], log: [] }
  store = new FakeStore(state)
})

describe('PluginVersionRegistrationService — happy path', () => {
  it('registers catalog + version with one audit row per insert, all in one transaction', async () => {
    const result = await service().register(descriptor(), ACTOR)

    expect(result.status).toBe('registered')
    expect(store.transactions).toBe(1)
    expect(state.log).toEqual([
      'controlPlanePresent',
      'lockSlug',
      'findCatalogBySlug',
      'insertCatalog',
      'insertAudit',
      'findVersionsByIdentity',
      'insertVersion',
      'insertAudit',
    ])
    expect(state.audits.map((audit) => [audit.operation, audit.subjectType])).toEqual([
      ['plugin.catalog.register', 'plugin_catalog'],
      ['plugin.version.register', 'plugin_version'],
    ])
    expect(state.audits.every((audit) => audit.pluginId === result.pluginId)).toBe(true)
    expect(state.audits[1]?.pluginVersionId).toBe(result.versionId)
    expect(new Set(state.audits.map((audit) => audit.correlationId)).size).toBe(1)
    expect(state.audits.every((audit) => audit.actorId === ACTOR.actorId)).toBe(true)
    expect(state.audits.every((audit) => audit.requestId === 'req-1')).toBe(true)
  })

  it('records honest lifecycle state: uploaded + unreleased, bundle bytes not verified', async () => {
    await service().register(descriptor(), ACTOR)

    expect(lastVersionInsert?.validationStatus).toBe('uploaded')
    expect(lastVersionInsert?.releaseStatus).toBe('unreleased')
    expect(lastVersionInsert?.validationReport).toMatchObject({
      descriptor_verified: true,
      signature_verified: true,
      bundle_bytes_verified: false,
      content_tree_sha256: CONTENT_SHA,
      trust: { signing_key_id: KEY_ID, trust_level: 'internal', publisher: PUBLISHER },
    })
    expect(lastVersionInsert?.signature).toEqual(
      Buffer.from(descriptor().signature as string, 'base64')
    )
  })

  it('adds a version to an existing catalog entry without writing the catalog', async () => {
    await service().register(descriptor(), ACTOR)
    state.log = []

    const manifestJson = JSON.stringify({
      ...manifest,
      plugin: { ...manifest.plugin, version: '0.2.0' },
    })
    const bundleSha256 = 'c'.repeat(64)
    const result = await service().register(
      descriptor({
        version: '0.2.0',
        manifestJson,
        bundleSha256,
        bundleRef: `sha256/${bundleSha256}`,
        signature: signDescriptor({
          manifestJson,
          version: '0.2.0',
          slug: 'hello-plugin',
          bundleSha256,
        }),
      }),
      ACTOR
    )

    expect(result.status).toBe('registered')
    expect(state.log).not.toContain('insertCatalog')
    expect(state.catalogs.size).toBe(1)
    expect(state.versions).toHaveLength(2)
    expect(state.audits).toHaveLength(3)
  })
})

describe('PluginVersionRegistrationService — trust and signature refuse before any write', () => {
  it('fails closed when the trust store is empty', async () => {
    await expectRefusal(service([]).register(descriptor(), ACTOR), 'PLUGIN_TRUST_STORE_EMPTY')
    expectNoDatabaseAccess()
  })

  it('the committed reviewed trust store does not trust a key id it does not list', async () => {
    await expectRefusal(
      service(REVIEWED_TRUSTED_PUBLISHER_KEYS).register(descriptor(), ACTOR),
      'PLUGIN_SIGNING_KEY_UNKNOWN'
    )
    expectNoDatabaseAccess()
  })

  it('refuses an unknown signing key id', async () => {
    await expectRefusal(
      service([trustedKey({ keyId: 'some-other-key' })]).register(descriptor(), ACTOR),
      'PLUGIN_SIGNING_KEY_UNKNOWN'
    )
    expectNoDatabaseAccess()
  })

  it('refuses a revoked signing key', async () => {
    await expectRefusal(
      service([trustedKey({ status: 'revoked' })]).register(descriptor(), ACTOR),
      'PLUGIN_SIGNING_KEY_REVOKED'
    )
    expectNoDatabaseAccess()
  })

  it('refuses a trust level or publisher the key was not reviewed for', async () => {
    await expectRefusal(
      service([trustedKey({ trustLevel: 'verified' })]).register(descriptor(), ACTOR),
      'PLUGIN_PUBLISHER_NOT_TRUSTED'
    )
    await expectRefusal(
      service([trustedKey({ publisher: 'someone-else' })]).register(descriptor(), ACTOR),
      'PLUGIN_PUBLISHER_NOT_TRUSTED'
    )
    expectNoDatabaseAccess()
  })

  it('refuses a signature made by a different key', async () => {
    const manifestJson = descriptor().manifestJson as string
    const forged = signDescriptor(
      { manifestJson, version: '0.1.0', slug: 'hello-plugin', bundleSha256: BUNDLE_SHA },
      otherSigner.privateKey
    )
    await expectRefusal(
      service().register(descriptor({ signature: forged }), ACTOR),
      'PLUGIN_SIGNATURE_INVALID'
    )
    expectNoDatabaseAccess()
  })

  it('refuses when a signed field was altered after signing', async () => {
    // The bundle hash the publisher signed is not the one submitted.
    const altered = 'd'.repeat(64)
    await expectRefusal(
      service().register(
        descriptor({ bundleSha256: altered, bundleRef: `sha256/${altered}` }),
        ACTOR
      ),
      'PLUGIN_SIGNATURE_INVALID'
    )
    // The content-tree (UI content) hash was swapped.
    await expectRefusal(
      service().register(descriptor({ uiContentSha256: 'e'.repeat(64) }), ACTOR),
      'PLUGIN_SIGNATURE_INVALID'
    )
    // The manifest bytes changed (whitespace only) — manifest_sha256 digests the exact bytes.
    await expectRefusal(
      service().register(descriptor({ manifestJson: JSON.stringify(manifest) }), ACTOR),
      'PLUGIN_SIGNATURE_INVALID'
    )
    expectNoDatabaseAccess()
  })

  it('refuses a well-formed but zeroed signature', async () => {
    await expectRefusal(
      service().register(descriptor({ signature: Buffer.alloc(64, 0).toString('base64') }), ACTOR),
      'PLUGIN_SIGNATURE_INVALID'
    )
    expectNoDatabaseAccess()
  })

  it('refuses without platform-admin database context even with a valid signature', async () => {
    await expectRefusal(
      service(undefined, () => ({ isPlatformAdmin: false })).register(descriptor(), ACTOR),
      'PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED'
    )
    await expectRefusal(
      service(undefined, () => null).register(descriptor(), ACTOR),
      'PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED'
    )
    expectNoDatabaseAccess()
  })
})

describe('PluginVersionRegistrationService — descriptor and manifest validation', () => {
  it.each([
    ['unknown field', { extra: true }],
    ['bad hash format', { bundleSha256: 'A'.repeat(64) }],
    ['bad slug', { slug: 'Hello_Plugin' }],
    ['bundle too large', { bundleSizeBytes: 512 * 1024 * 1024 + 1 }],
    ['empty bundle', { bundleSizeBytes: 0 }],
    ['non-base64 signature', { signature: 'not-a-signature' }],
    ['unsupported api version', { apiVersion: '2' }],
    ['unknown trust level', { trustLevel: 'community' }],
  ])('refuses %s as PLUGIN_REGISTRATION_INVALID', async (_label, overrides) => {
    await expectRefusal(
      service().register(descriptor(overrides), ACTOR),
      'PLUGIN_REGISTRATION_INVALID'
    )
    expectNoDatabaseAccess()
  })

  it('refuses a manifest that is not JSON or fails contract validation', async () => {
    await expectRefusal(
      service().register(descriptor({ manifestJson: '{not json' }), ACTOR),
      'PLUGIN_MANIFEST_INVALID'
    )
    await expectRefusal(
      service().register(
        descriptor({ manifestJson: JSON.stringify({ ...manifest, handlers: [] }) }),
        ACTOR
      ),
      'PLUGIN_MANIFEST_INVALID'
    )
    expectNoDatabaseAccess()
  })

  it('refuses a descriptor whose identity disagrees with its manifest', async () => {
    const error = await service()
      .register(descriptor({ version: '0.1.1' }), ACTOR)
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PluginRegistrationError)
    expect((error as PluginRegistrationError).code).toBe('PLUGIN_MANIFEST_MISMATCH')
    expect((error as PluginRegistrationError).details).toEqual(['version'])

    await expectRefusal(
      service().register(descriptor({ name: 'Renamed' }), ACTOR),
      'PLUGIN_MANIFEST_MISMATCH'
    )
    await expectRefusal(
      service().register(descriptor({ publisher: 'someone-else' }), ACTOR),
      'PLUGIN_MANIFEST_MISMATCH'
    )
    expectNoDatabaseAccess()
  })

  it('refuses a bundle reference that is not the content address of the signed hash', async () => {
    for (const bundleRef of ['https://example.invalid/bundle.tgz', `sha256/${'f'.repeat(64)}`]) {
      await expectRefusal(
        service().register(descriptor({ bundleRef }), ACTOR),
        'PLUGIN_DESCRIPTOR_INCONSISTENT'
      )
    }
    expectNoDatabaseAccess()
  })
})

describe('PluginVersionRegistrationService — duplicates and catalog identity', () => {
  it('replays a byte-identical registration without writing or auditing', async () => {
    const first = await service().register(descriptor(), ACTOR)
    state.log = []

    const replay = await service().register(descriptor(), ACTOR)

    expect(replay).toEqual({ ...first, status: 'replayed' })
    expect(state.log).not.toContain('insertVersion')
    expect(state.log).not.toContain('insertAudit')
    expect(state.versions).toHaveLength(1)
    expect(state.audits).toHaveLength(2)
  })

  it('refuses the same version with different content as 409, writing nothing', async () => {
    await service().register(descriptor(), ACTOR)
    const bundleSha256 = 'c'.repeat(64)
    const manifestJson = descriptor().manifestJson as string

    await expectRefusal(
      service().register(
        descriptor({
          bundleSha256,
          bundleRef: `sha256/${bundleSha256}`,
          signature: signDescriptor({
            manifestJson,
            version: '0.1.0',
            slug: 'hello-plugin',
            bundleSha256,
          }),
        }),
        ACTOR
      ),
      'PLUGIN_VERSION_CONFLICT'
    )
    expect(state.versions).toHaveLength(1)
    expect(state.audits).toHaveLength(2)
  })

  it('refuses the same bundle under a different version as 409', async () => {
    await service().register(descriptor(), ACTOR)
    const manifestJson = JSON.stringify({
      ...manifest,
      plugin: { ...manifest.plugin, version: '0.2.0' },
    })

    await expectRefusal(
      service().register(
        descriptor({
          version: '0.2.0',
          manifestJson,
          signature: signDescriptor({
            manifestJson,
            version: '0.2.0',
            slug: 'hello-plugin',
            bundleSha256: BUNDLE_SHA,
          }),
        }),
        ACTOR
      ),
      'PLUGIN_VERSION_CONFLICT'
    )
  })

  it('never overwrites an existing catalog entry with a different publisher or trust level', async () => {
    state.catalogs.set('hello-plugin', {
      id: '44444444-4444-4444-8444-444444444444',
      slug: 'hello-plugin',
      publisher: 'original-publisher',
      trustLevel: 'verified',
      status: 'active',
    })

    await expectRefusal(service().register(descriptor(), ACTOR), 'PLUGIN_CATALOG_CONFLICT')
    expect(state.log).not.toContain('insertCatalog')
    expect(state.log).not.toContain('insertVersion')
    expect(state.catalogs.get('hello-plugin')?.publisher).toBe('original-publisher')
  })

  it('refuses new versions of a blocked catalog entry', async () => {
    state.catalogs.set('hello-plugin', {
      id: '44444444-4444-4444-8444-444444444444',
      slug: 'hello-plugin',
      publisher: PUBLISHER,
      trustLevel: 'internal',
      status: 'blocked',
    })
    await expectRefusal(service().register(descriptor(), ACTOR), 'PLUGIN_CATALOG_CONFLICT')
    expect(state.versions).toHaveLength(0)
  })

  it('refuses new versions of a deprecated catalog entry with PLUGIN_CATALOG_DEPRECATED', async () => {
    state.catalogs.set('hello-plugin', {
      id: '44444444-4444-4444-8444-444444444444',
      slug: 'hello-plugin',
      publisher: PUBLISHER,
      trustLevel: 'internal',
      status: 'deprecated',
    })
    const error = await service()
      .register(descriptor(), ACTOR)
      .catch((caught: unknown) => caught)

    expect((error as PluginRegistrationError).code).toBe('PLUGIN_CATALOG_DEPRECATED')
    expect((error as PluginRegistrationError).statusCode).toBe(409)
    expect(state.log).not.toContain('findVersionsByIdentity')
    expect(state.log).not.toContain('insertVersion')
    expect(state.versions).toHaveLength(0)
    expect(state.audits).toHaveLength(0)
  })

  it('refuses a catalog status it does not know rather than treating it as active', async () => {
    state.catalogs.set('hello-plugin', {
      id: '44444444-4444-4444-8444-444444444444',
      slug: 'hello-plugin',
      publisher: PUBLISHER,
      trustLevel: 'internal',
      status: 'archived',
    })
    await expectRefusal(service().register(descriptor(), ACTOR), 'PLUGIN_CATALOG_CONFLICT')
    expect(state.versions).toHaveLength(0)
  })
})

describe('PluginVersionRegistrationService — schema absence and database errors', () => {
  it('fails closed with a distinct code when the control-plane tables are absent', async () => {
    state.present = false
    await expectRefusal(service().register(descriptor(), ACTOR), 'PLUGIN_CATALOG_UNAVAILABLE')
    expect(state.log).toEqual(['controlPlanePresent'])
  })

  it('maps undefined_table (42P01) to the same fail-closed code', async () => {
    state.failOn = {
      method: 'findCatalogBySlug',
      error: Object.assign(new Error('relation "public.plugin_catalog" does not exist'), {
        code: '42P01',
      }),
    }
    await expectRefusal(service().register(descriptor(), ACTOR), 'PLUGIN_CATALOG_UNAVAILABLE')
  })

  it('rolls the catalog row and its audit back when the version audit fails', async () => {
    state.failOn = {
      method: 'insertAudit',
      error: Object.assign(new Error('secret-bearing raw database detail'), { code: '23503' }),
    }
    const error = await service()
      .register(descriptor(), ACTOR)
      .catch((caught: unknown) => caught)

    expect((error as PluginRegistrationError).code).toBe('PLUGIN_REGISTRATION_FAILED')
    expect((error as Error).message).not.toContain('secret-bearing')
    expect(state.catalogs.size).toBe(0)
    expect(state.versions).toHaveLength(0)
    expect(state.audits).toHaveLength(0)
  })

  it('maps unique and RLS violations to bounded codes', async () => {
    state.failOn = {
      method: 'insertVersion',
      error: Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'plugin_version_identity_key',
      }),
    }
    await expectRefusal(service().register(descriptor(), ACTOR), 'PLUGIN_VERSION_CONFLICT')

    state.failOn = {
      method: 'insertCatalog',
      error: Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'plugin_catalog_slug_key',
      }),
    }
    await expectRefusal(service().register(descriptor(), ACTOR), 'PLUGIN_CATALOG_CONFLICT')

    state.failOn = {
      method: 'insertCatalog',
      error: Object.assign(new Error('new row violates row-level security policy'), {
        code: '42501',
      }),
    }
    await expectRefusal(
      service().register(descriptor(), ACTOR),
      'PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED'
    )
  })
})

describe('createTrustedPublisherKeyRegistry', () => {
  it('rejects malformed keys and duplicate key ids instead of widening trust', () => {
    expect(() =>
      createTrustedPublisherKeyRegistry([trustedKey({ publicKeyBase64: 'short' })])
    ).toThrow()
    expect(() => createTrustedPublisherKeyRegistry([trustedKey(), trustedKey()])).toThrow(
      /Duplicate/
    )
    expect(() =>
      createTrustedPublisherKeyRegistry([{ ...trustedKey(), trustLevel: 'community' }])
    ).toThrow()
  })
})

/**
 * The deployment gate (decided 2026-09-25, Option A). The deployment comes from
 * `resolvePluginKeyDeployment` over the root-managed identity — the same values `sara-deploy` pins —
 * so these tests feed that resolver exactly what each deployment's Core process carries.
 */
const DEPLOYMENT_SOURCES = {
  devPreview: { SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
  production: { SARA_RUNTIME_ENVIRONMENT: 'production', SARA_PROCESS_NAME: 'sara-core-dev' },
  demo: { SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-demo' },
} as const

function serviceOn(source: Readonly<Record<string, string | undefined>>) {
  return service([trustedKey()], ADMIN_CONTEXT, () => resolvePluginKeyDeployment(source))
}

describe('PluginVersionRegistrationService — deployment-bound keys', () => {
  it('(a) dev-preview accepts a registration signed by a key allowed only on dev-preview', async () => {
    const result = await serviceOn(DEPLOYMENT_SOURCES.devPreview).register(descriptor(), ACTOR)

    expect(result.status).toBe('registered')
    expect(state.versions).toHaveLength(1)
  })

  it('(b) app/production refuses a dev-preview-only key before any write', async () => {
    const error = await serviceOn(DEPLOYMENT_SOURCES.production)
      .register(descriptor(), ACTOR)
      .catch((caught: unknown) => caught)

    expect((error as PluginRegistrationError).code).toBe('PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED')
    expect((error as PluginRegistrationError).details).toEqual(['deployment_not_allowed'])
    expect((error as PluginRegistrationError).statusCode).toBe(422)
    expectNoDatabaseAccess()
  })

  it('(b) Demo refuses a dev-preview-only key although it runs with SARA_RUNTIME_ENVIRONMENT=dev', async () => {
    await expectRefusal(
      serviceOn(DEPLOYMENT_SOURCES.demo).register(descriptor(), ACTOR),
      'PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED'
    )
    expectNoDatabaseAccess()
  })

  it('(c) a missing deployment identity refuses a dev-preview-only key before any write', async () => {
    for (const source of [
      {},
      { SARA_RUNTIME_ENVIRONMENT: '', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      { SARA_RUNTIME_ENVIRONMENT: '   ', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      // The process name alone is not an identity: the runtime environment must be present too.
      { SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      // ...and the runtime environment alone is not dev-preview either.
      { SARA_RUNTIME_ENVIRONMENT: 'dev' },
      { SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: '' },
    ]) {
      const error = await serviceOn(source)
        .register(descriptor(), ACTOR)
        .catch((caught: unknown) => caught)
      expect((error as PluginRegistrationError).code).toBe('PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED')
      expect((error as PluginRegistrationError).details).toEqual(['deployment_unidentified'])
    }
    expectNoDatabaseAccess()
  })

  it('(d) an unknown deployment identity refuses a dev-preview-only key before any write', async () => {
    for (const source of [
      { SARA_RUNTIME_ENVIRONMENT: 'staging', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      { SARA_RUNTIME_ENVIRONMENT: 'DEV', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      { SARA_RUNTIME_ENVIRONMENT: 'dev-preview', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      { SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-dev' },
      { SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-worker-dev' },
      { SARA_RUNTIME_ENVIRONMENT: 'demo', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
    ]) {
      await expectRefusal(
        serviceOn(source).register(descriptor(), ACTOR),
        'PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED'
      )
    }
    expectNoDatabaseAccess()
  })

  it('checks the deployment only after the key is known and active', async () => {
    await expectRefusal(
      service([trustedKey({ status: 'revoked' })], ADMIN_CONTEXT, () => null).register(
        descriptor(),
        ACTOR
      ),
      'PLUGIN_SIGNING_KEY_REVOKED'
    )
    await expectRefusal(
      service([trustedKey({ keyId: 'other' })], ADMIN_CONTEXT, () => null).register(
        descriptor(),
        ACTOR
      ),
      'PLUGIN_SIGNING_KEY_UNKNOWN'
    )
  })

  it('honours a key on every deployment in its list and none outside it', async () => {
    const both = trustedKey({ allowedDeployments: ['dev-preview', 'demo'] })
    await expect(
      service([both], ADMIN_CONTEXT, () => 'demo').register(descriptor(), ACTOR)
    ).resolves.toMatchObject({ status: 'registered' })
    await expectRefusal(
      service([both], ADMIN_CONTEXT, () => 'production').register(descriptor(), ACTOR),
      'PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED'
    )
  })
})

describe('PluginVersionRegistrationService — manifest encoding, error cause, bounded details', () => {
  it('refuses manifest text that does not round-trip through UTF-8 (lone surrogate)', async () => {
    const manifestJson = JSON.stringify(manifest).replace('Says hello.', 'Says hello.\uD800')
    expect(Buffer.from(manifestJson, 'utf8').toString('utf8')).not.toBe(manifestJson)
    const error = await service()
      .register(descriptor({ manifestJson }), ACTOR)
      .catch((caught: unknown) => caught)

    expect((error as PluginRegistrationError).code).toBe('PLUGIN_MANIFEST_INVALID')
    expect((error as PluginRegistrationError).details).toEqual(['manifestJson'])
    expectNoDatabaseAccess()
  })

  it('maps untranslatable_character (22P05) to PLUGIN_MANIFEST_INVALID', async () => {
    state.failOn = {
      method: 'insertVersion',
      error: Object.assign(new Error('unsupported Unicode escape sequence'), { code: '22P05' }),
    }
    const error = await service()
      .register(descriptor(), ACTOR)
      .catch((caught: unknown) => caught)

    expect((error as PluginRegistrationError).code).toBe('PLUGIN_MANIFEST_INVALID')
    expect((error as PluginRegistrationError).statusCode).toBe(422)
    expect((error as PluginRegistrationError).sqlState).toBe('22P05')
    expect(state.versions).toHaveLength(0)
  })

  it('keeps the original database error as cause and its SQLSTATE, never in the message', async () => {
    const original = Object.assign(new Error('secret-bearing raw database detail'), {
      code: 'XX000',
    })
    state.failOn = { method: 'insertVersion', error: original }
    const error = (await service()
      .register(descriptor(), ACTOR)
      .catch((caught: unknown) => caught)) as PluginRegistrationError

    expect(error.code).toBe('PLUGIN_REGISTRATION_FAILED')
    expect(error.cause).toBe(original)
    expect(error.sqlState).toBe('XX000')
    expect(error.message).not.toContain('secret-bearing')
    expect(error.details).toBeUndefined()
  })

  it('truncates every issue path in details to 200 characters', async () => {
    const longLocale = 'x'.repeat(450)
    const manifestJson = JSON.stringify({
      ...manifest,
      ui: { surfaces: [], translations: { [longLocale]: 'ui/locales/en.json' } },
    })
    const error = (await service()
      .register(descriptor({ manifestJson }), ACTOR)
      .catch((caught: unknown) => caught)) as PluginRegistrationError

    expect(error.code).toBe('PLUGIN_MANIFEST_INVALID')
    expect(error.details?.some((detail) => detail.includes('xxxx'))).toBe(true)
    for (const detail of error.details ?? []) {
      expect(detail.length).toBeLessThanOrEqual(PLUGIN_REGISTRATION_DETAIL_MAX_LENGTH)
    }
  })
})

/**
 * The committed Demo-only SARA key (`sara-internal-demo-2026-09-29`, lane decision D1=B). Its
 * private half is never read by a test, so a real signature cannot be produced here. The trust gate
 * (known key, active, allowed on THIS deployment, publisher + trust level) runs before the signature
 * check, so the observable split is: on Demo the gate is passed and the forged signature is what is
 * refused; on every other deployment the gate itself refuses before the signature is looked at.
 * A second test swaps in a locally generated key under the identical record to prove a correctly
 * signed version then registers on Demo.
 */
describe('PluginVersionRegistrationService — the committed Demo-only SARA key', () => {
  const DEMO_KEY_ID = 'sara-internal-demo-2026-09-29'
  const demoManifest = { ...manifest, plugin: { ...manifest.plugin, publisher: 'SARA' } }
  const demoManifestJson = JSON.stringify(demoManifest, null, 2)
  const demoDescriptor = (privateKey: KeyObject = otherSigner.privateKey) =>
    descriptor({
      publisher: 'SARA',
      manifestJson: demoManifestJson,
      signingKeyId: DEMO_KEY_ID,
      signature: signDescriptor(
        {
          manifestJson: demoManifestJson,
          version: '0.1.0',
          slug: 'hello-plugin',
          bundleSha256: BUNDLE_SHA,
        },
        privateKey,
        DEMO_KEY_ID
      ),
    })
  const committedOn = (source: Readonly<Record<string, string | undefined>>) =>
    service(REVIEWED_TRUSTED_PUBLISHER_KEYS, ADMIN_CONTEXT, () =>
      resolvePluginKeyDeployment(source)
    )

  it('Demo passes the trust gate for the committed key (only the forged signature is refused)', async () => {
    await expectRefusal(
      committedOn(DEPLOYMENT_SOURCES.demo).register(demoDescriptor(), ACTOR),
      'PLUGIN_SIGNATURE_INVALID'
    )
    await expectRefusal(
      committedOn({
        SARA_RUNTIME_ENVIRONMENT: 'demo',
        SARA_PROCESS_NAME: 'sara-core-demo-candidate',
      }).register(demoDescriptor(), ACTOR),
      'PLUGIN_SIGNATURE_INVALID'
    )
    expectNoDatabaseAccess()
  })

  it('a correctly signed version under the identical Demo record registers on Demo', async () => {
    const committed = REVIEWED_TRUSTED_PUBLISHER_KEYS.find((key) => key.keyId === DEMO_KEY_ID)!
    const local = { ...committed, publicKeyBase64: rawPublicKeyBase64(signer.publicKey) }
    const result = await service([local], ADMIN_CONTEXT, () =>
      resolvePluginKeyDeployment(DEPLOYMENT_SOURCES.demo)
    ).register(demoDescriptor(signer.privateKey), ACTOR)
    expect(result.status).toBe('registered')
    // ...and the very same record refuses on dev-preview and production.
    for (const source of [DEPLOYMENT_SOURCES.devPreview, DEPLOYMENT_SOURCES.production]) {
      await expectRefusal(
        service([local], ADMIN_CONTEXT, () => resolvePluginKeyDeployment(source)).register(
          demoDescriptor(signer.privateKey),
          ACTOR
        ),
        'PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED'
      )
    }
  })

  it.each([
    ['dev-preview', DEPLOYMENT_SOURCES.devPreview, 'deployment_not_allowed'],
    ['production', DEPLOYMENT_SOURCES.production, 'deployment_not_allowed'],
    [
      'dev (runtime dev, no dev-preview/demo process name)',
      { SARA_RUNTIME_ENVIRONMENT: 'dev' },
      'deployment_unidentified',
    ],
    [
      'dev (production Core name under runtime dev)',
      { SARA_RUNTIME_ENVIRONMENT: 'dev', SARA_PROCESS_NAME: 'sara-core-dev' },
      'deployment_unidentified',
    ],
    ['unknown (empty identity)', {}, 'deployment_unidentified'],
    [
      'unknown (staging runtime with a Demo process name)',
      { SARA_RUNTIME_ENVIRONMENT: 'staging', SARA_PROCESS_NAME: 'sara-core-demo' },
      'deployment_unidentified',
    ],
  ] as const)(
    '%s refuses the committed Demo key before any write',
    async (_label, source, detail) => {
      const error = await committedOn(source)
        .register(demoDescriptor(), ACTOR)
        .catch((caught: unknown) => caught)
      expect((error as PluginRegistrationError).code).toBe('PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED')
      expect((error as PluginRegistrationError).details).toEqual([detail])
      expectNoDatabaseAccess()
    }
  )

  it('the Demo key cannot register a version for another publisher or trust level', async () => {
    const otherPublisherManifest = JSON.stringify(
      { ...manifest, plugin: { ...manifest.plugin, publisher: 'sara-dev-preview-only' } },
      null,
      2
    )
    await expectRefusal(
      committedOn(DEPLOYMENT_SOURCES.demo).register(
        descriptor({
          publisher: 'sara-dev-preview-only',
          manifestJson: otherPublisherManifest,
          signingKeyId: DEMO_KEY_ID,
        }),
        ACTOR
      ),
      'PLUGIN_PUBLISHER_NOT_TRUSTED'
    )
    await expectRefusal(
      committedOn(DEPLOYMENT_SOURCES.demo).register(
        { ...demoDescriptor(), trustLevel: 'verified' },
        ACTOR
      ),
      'PLUGIN_PUBLISHER_NOT_TRUSTED'
    )
    expectNoDatabaseAccess()
  })
})
