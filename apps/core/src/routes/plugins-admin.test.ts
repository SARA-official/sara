import { createHash, generateKeyPairSync, sign } from 'node:crypto'

import {
  PLUGIN_RUNTIME_VERSION_SET_V1,
  getBundleSignatureSigningBytesV1,
} from '@sara/plugin-contracts'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked; requirePlatformAdmin stays real so the privilege decision is
  // the one the product makes.
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.headers['x-test-user'] !== '1') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      request.user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'operator@example.invalid',
        tenant_id: '11111111-1111-4111-8111-111111111111',
        role: 'admin',
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
      }
    },
  }
})

import {
  PluginRegistrationError,
  PluginVersionRegistrationService,
  type RegistrationStore,
} from '../plugins/catalog/registration'
import {
  REVIEWED_TRUSTED_PUBLISHER_KEYS,
  createTrustedPublisherKeyRegistry,
  resolvePluginKeyDeployment,
} from '../plugins/catalog/trusted-publisher-keys'
import { pluginAdminRoutes } from './plugins-admin'

const ROUTE = '/api/admin/plugins/versions'
const ADMIN = { 'x-test-user': '1', 'x-test-platform-admin': '1' }
const register = vi.fn()

async function buildApp() {
  const app = Fastify()
  await app.register(pluginAdminRoutes, { registrationService: { register } })
  return app
}

beforeEach(() => {
  register.mockReset()
})

describe('POST /api/admin/plugins/versions', () => {
  it('answers 401 without authentication and never reaches the service', async () => {
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, payload: {} })
    expect(response.statusCode).toBe(401)
    expect(register).not.toHaveBeenCalled()
    await app.close()
  })

  it('answers 403 to an authenticated tenant admin who is not a platform admin', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: { 'x-test-user': '1' },
      payload: {},
    })
    expect(response.statusCode).toBe(403)
    expect(register).not.toHaveBeenCalled()
    await app.close()
  })

  it('answers 400 with the bounded code for an invalid body', async () => {
    register.mockRejectedValue(
      new PluginRegistrationError('PLUGIN_REGISTRATION_INVALID', ['slug', 'signature'])
    )
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: ADMIN,
      payload: { slug: 'Nope' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: 'The plugin version descriptor is invalid.',
      code: 'PLUGIN_REGISTRATION_INVALID',
      details: ['slug', 'signature'],
    })
    await app.close()
  })

  it('answers a genuinely malformed body with 400 from the real service, before any transaction', async () => {
    const transaction = vi.fn()
    const app = Fastify()
    await app.register(pluginAdminRoutes, {
      registrationService: new PluginVersionRegistrationService({
        store: { transaction } as unknown as RegistrationStore,
        trustedKeys: createTrustedPublisherKeyRegistry([]),
        readDatabaseContext: () => ({ isPlatformAdmin: true }),
      }),
    })
    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: ADMIN,
      payload: { slug: 'hello-plugin', unexpected: true },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().code).toBe('PLUGIN_REGISTRATION_INVALID')
    expect(transaction).not.toHaveBeenCalled()
    await app.close()
  })

  it('passes the body, the authenticated actor and the request id to the service; 201 on register', async () => {
    register.mockResolvedValue({
      pluginId: '44444444-4444-4444-8444-444444444444',
      versionId: '55555555-5555-4555-8555-555555555555',
      status: 'registered',
    })
    const app = await buildApp()
    const payload = { slug: 'hello-plugin' }
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload })

    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({
      pluginId: '44444444-4444-4444-8444-444444444444',
      versionId: '55555555-5555-4555-8555-555555555555',
      status: 'registered',
    })
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0]).toEqual(payload)
    expect(register.mock.calls[0]?.[1]).toMatchObject({
      actorId: '22222222-2222-4222-8222-222222222222',
      requestId: expect.any(String),
    })
    await app.close()
  })

  it('answers 200 on an idempotent replay', async () => {
    register.mockResolvedValue({
      pluginId: '44444444-4444-4444-8444-444444444444',
      versionId: '55555555-5555-4555-8555-555555555555',
      status: 'replayed',
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    expect(response.statusCode).toBe(200)
    expect(response.json().status).toBe('replayed')
    await app.close()
  })

  it.each([
    ['PLUGIN_SIGNATURE_INVALID', 422],
    ['PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED', 422],
    ['PLUGIN_VERSION_CONFLICT', 409],
    ['PLUGIN_CATALOG_DEPRECATED', 409],
    ['PLUGIN_TRUST_STORE_EMPTY', 503],
    ['PLUGIN_CATALOG_UNAVAILABLE', 503],
  ] as const)('maps %s to HTTP %i', async (code, status) => {
    register.mockRejectedValue(new PluginRegistrationError(code))
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    expect(response.statusCode).toBe(status)
    expect(response.json().code).toBe(code)
    await app.close()
  })

  it('never echoes an unexpected error message', async () => {
    register.mockRejectedValue(new Error('password=hunter2 raw driver detail'))
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    expect(response.statusCode).toBe(500)
    expect(response.body).not.toContain('hunter2')
    expect(response.json().code).toBe('PLUGIN_REGISTRATION_FAILED')
    await app.close()
  })

  it('logs the SQLSTATE and the original error for a 5xx, and sends neither', async () => {
    const lines: string[] = []
    const original = Object.assign(new Error('raw driver detail for the operator'), {
      code: 'XX000',
    })
    register.mockRejectedValue(
      new PluginRegistrationError('PLUGIN_REGISTRATION_FAILED', undefined, {
        cause: original,
        sqlState: 'XX000',
      })
    )
    const app = Fastify({
      logger: { level: 'info', stream: { write: (line: string) => void lines.push(line) } },
    })
    await app.register(pluginAdminRoutes, { registrationService: { register } })
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })

    expect(response.statusCode).toBe(500)
    expect(response.body).not.toContain('raw driver detail')
    expect(response.body).not.toContain('XX000')
    const logged = lines.map((line) => JSON.parse(line) as Record<string, any>)
    const failure = logged.find((entry) => entry.msg === 'Plugin version registration failed')
    expect(failure).toBeDefined()
    expect(failure?.level).toBe(50)
    expect(failure?.code).toBe('PLUGIN_REGISTRATION_FAILED')
    expect(failure?.sqlState).toBe('XX000')
    expect(failure?.err?.message).toBe('raw driver detail for the operator')
    await app.close()
  })

  it('never logs a database error raw: a failing-row detail (manifest, signature) stays out', async () => {
    const lines: string[] = []
    const manifestEcho = `{"schema_version":"1","plugin":${'"x"'.repeat(80_000)}}`
    const original = Object.assign(
      new Error('new row for relation "plugin_version" violates check constraint "x_check"'),
      {
        code: '23514',
        constraint: 'x_check',
        table: 'plugin_version',
        detail: `Failing row contains (${manifestEcho}, \\x5349474e4154555245).`,
        where: 'SQL statement "INSERT INTO plugin_version ..."',
        internalQuery: 'SELECT 1',
      }
    )
    register.mockRejectedValue(
      new PluginRegistrationError('PLUGIN_REGISTRATION_FAILED', undefined, {
        cause: original,
        sqlState: '23514',
      })
    )
    const app = Fastify({
      logger: { level: 'info', stream: { write: (line: string) => void lines.push(line) } },
    })
    await app.register(pluginAdminRoutes, { registrationService: { register } })
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })

    expect(response.statusCode).toBe(500)
    const line = lines.find((entry) => entry.includes('Plugin version registration failed'))
    expect(line).toBeDefined()
    expect(line!.length).toBeLessThan(8_000)
    expect(line).not.toContain('Failing row contains')
    expect(line).not.toContain('5349474e4154555245')
    expect(line).not.toContain('INSERT INTO plugin_version')
    const failure = JSON.parse(line!) as Record<string, any>
    expect(failure.err).toMatchObject({
      name: 'Error',
      code: '23514',
      constraint: 'x_check',
      table: 'plugin_version',
    })
    expect(failure.err.detail).toBeUndefined()
    await app.close()
  })

  it('logs a 4xx refusal as a warning with its SQLSTATE when it was mapped from one', async () => {
    const lines: string[] = []
    register.mockRejectedValue(
      new PluginRegistrationError('PLUGIN_MANIFEST_INVALID', ['manifestJson'], {
        cause: Object.assign(new Error('unsupported Unicode escape sequence'), { code: '22P05' }),
        sqlState: '22P05',
      })
    )
    const app = Fastify({
      logger: { level: 'info', stream: { write: (line: string) => void lines.push(line) } },
    })
    await app.register(pluginAdminRoutes, { registrationService: { register } })
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })

    expect(response.statusCode).toBe(422)
    expect(response.json()).toEqual({
      error: 'The plugin manifest is invalid.',
      code: 'PLUGIN_MANIFEST_INVALID',
      details: ['manifestJson'],
    })
    const refusal = lines
      .map((line) => JSON.parse(line) as Record<string, any>)
      .find((entry) => entry.msg === 'Plugin version registration refused')
    expect(refusal?.level).toBe(40)
    expect(refusal?.sqlState).toBe('22P05')
    await app.close()
  })
})

describe('POST /api/admin/plugins/versions — committed trust store on production', () => {
  const DEV_PREVIEW_KEY_ID = 'sara-dev-preview-only-2026-09-25'
  const DEV_PREVIEW_PUBLISHER = 'sara-dev-preview-only'
  // An in-memory signer: the committed public key's private half never enters a test.
  const inMemorySigner = generateKeyPairSync('ed25519')

  function signedBody(signingKeyId: string): Record<string, unknown> {
    const slug = 'production-refusal-probe'
    const bundleSha256 = createHash('sha256').update(`bundle:${slug}`).digest('hex')
    const uiContentSha256 = createHash('sha256').update(`ui:${slug}`).digest('hex')
    const manifestJson = JSON.stringify({
      schema_version: '1',
      plugin: {
        slug,
        name: 'Production Refusal Probe',
        version: '1.0.0',
        api_version: '1',
        publisher: DEV_PREVIEW_PUBLISHER,
      },
      backend: { entrypoint: 'backend/index.mjs', node_range: '>=22 <23' },
      runtime: {
        timeout_ms: 1000,
        max_concurrency: 1,
        max_attempts: 1,
        result_limit_bytes: 262_144,
      },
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
      key_id: signingKeyId,
      plugin_slug: slug,
      plugin_version: '1.0.0',
      manifest_sha256: createHash('sha256').update(manifestJson, 'utf8').digest('hex'),
      content_tree_sha256: uiContentSha256,
      bundle_sha256: bundleSha256,
      runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
    }
    return {
      slug,
      name: 'Production Refusal Probe',
      publisher: DEV_PREVIEW_PUBLISHER,
      trustLevel: 'internal',
      version: '1.0.0',
      apiVersion: '1',
      manifestJson,
      bundleRef: `sha256/${bundleSha256}`,
      bundleSha256,
      uiContentSha256,
      bundleSizeBytes: 2048,
      signature: sign(
        null,
        getBundleSignatureSigningBytesV1(payload),
        inMemorySigner.privateKey
      ).toString('base64'),
      signingKeyId,
    }
  }

  it('production refuses every registration: no committed key is allowed on production', async () => {
    const deployment = resolvePluginKeyDeployment({
      SARA_RUNTIME_ENVIRONMENT: 'production',
      SARA_PROCESS_NAME: 'sara-core-dev',
    })
    expect(deployment).toBe('production')
    const transaction = vi.fn()
    const app = Fastify()
    await app.register(pluginAdminRoutes, {
      registrationService: new PluginVersionRegistrationService({
        store: { transaction } as unknown as RegistrationStore,
        trustedKeys: createTrustedPublisherKeyRegistry(REVIEWED_TRUSTED_PUBLISHER_KEYS),
        readDatabaseContext: () => ({ isPlatformAdmin: true }),
        readDeployment: () => deployment,
      }),
    })

    // Every committed key id, used exactly as its record says, is refused on production.
    expect(REVIEWED_TRUSTED_PUBLISHER_KEYS.map((key) => key.keyId)).toContain(DEV_PREVIEW_KEY_ID)
    for (const key of REVIEWED_TRUSTED_PUBLISHER_KEYS) {
      const refused = await app.inject({
        method: 'POST',
        url: ROUTE,
        headers: ADMIN,
        payload: signedBody(key.keyId),
      })
      expect(refused.statusCode).toBe(422)
      expect(refused.json()).toMatchObject({
        code: 'PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED',
        details: ['deployment_not_allowed'],
      })
    }

    const unknown = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: ADMIN,
      payload: signedBody('not-a-committed-key'),
    })
    expect(unknown.statusCode).toBe(422)
    expect(unknown.json().code).toBe('PLUGIN_SIGNING_KEY_UNKNOWN')

    expect(transaction).not.toHaveBeenCalled()
    await app.close()
  })
})
