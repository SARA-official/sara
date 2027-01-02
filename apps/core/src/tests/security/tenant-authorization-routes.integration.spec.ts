import { randomBytes, randomUUID } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import Fastify, { type FastifyInstance } from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { integrationRoutes } from '../../routes/integrations'
import { searchSettingsRoutes } from '../../routes/settings-search'
import { tenantCurrentRoutes } from '../../routes/tenant-current'
import { tenantRoutes } from '../../routes/tenants'
import { userRoutes } from '../../routes/user'

interface UserSeed {
  userId: string
  email: string
  role: 'user' | 'admin'
  platformAdmin?: boolean
}

const tenantId = randomUUID()
const normalUser: UserSeed = {
  userId: randomUUID(),
  email: `tenant-authz-user-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`,
  role: 'user',
}
const platformUser: UserSeed = {
  userId: randomUUID(),
  email: `tenant-authz-platform-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`,
  role: 'admin',
  platformAdmin: true,
}

const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 2,
})

let app: FastifyInstance | null = null
let keyRingDirectory: string | null = null

// The bootstrap preview encrypts its invitation. The key exists only for this run.
function provideKeyRing(): void {
  if (process.env.GENERAL_ENCRYPTION_KEYRING_FILE) return
  keyRingDirectory = mkdtempSync(path.join(tmpdir(), 'sara-tenant-authz-'))
  const file = path.join(keyRingDirectory, 'general.json')
  writeFileSync(
    file,
    JSON.stringify({ active: 'test-v1', keys: { 'test-v1': randomBytes(32).toString('hex') } }),
    { mode: 0o600 }
  )
  process.env.GENERAL_ENCRYPTION_KEYRING_FILE = file
}

function authToken(user: UserSeed): string {
  const secret = env.SUPABASE_JWT_SECRET
  if (!secret) {
    throw new Error('SUPABASE_JWT_SECRET is required for tenant authorization tests.')
  }
  return jwt.sign(
    {
      sub: user.userId,
      aud: 'authenticated',
      role: 'authenticated',
      email: user.email,
      app_metadata: {
        tenant_id: tenantId,
      },
      user_metadata: {
        tenant_id: tenantId,
      },
    },
    secret,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
}

function authHeaders(user: UserSeed): Record<string, string> {
  return {
    authorization: `Bearer ${authToken(user)}`,
    'x-sara-tenant-id': tenantId,
  }
}

async function cleanupSeededData(): Promise<void> {
  const client = await adminPool.connect()
  const userIds = [normalUser.userId, platformUser.userId]
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM public.tenant_invitations WHERE tenant_id = $1', [tenantId])
    await client.query(
      "DELETE FROM public.tenant_invitations WHERE email LIKE 'bootstrap-owner-%@tenant-isolation.invalid'"
    )
    await client.query('DELETE FROM public.tenant_api_keys WHERE tenant_id = $1', [tenantId])
    await client.query('DELETE FROM public.tenant_settings WHERE tenant_id = $1', [tenantId])
    await client.query('DELETE FROM public.user_roles WHERE user_id = ANY($1::uuid[])', [userIds])
    await client.query('DELETE FROM public.user_profiles WHERE user_id = ANY($1::uuid[])', [
      userIds,
    ])
    await client.query('DELETE FROM public.platform_admins WHERE user_id = ANY($1::uuid[])', [
      userIds,
    ])
    await client.query(
      "DELETE FROM public.tenant WHERE name LIKE 'tenant-authz-bootstrap-%' OR id = $1",
      [tenantId]
    )
    await client.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [userIds])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function seedUser(client: pg.PoolClient, user: UserSeed): Promise<void> {
  await client.query(
    `
      INSERT INTO auth.users (
        id, aud, role, email, confirmed_at,
        raw_app_meta_data, raw_user_meta_data, created_at, updated_at
      )
      VALUES ($1, 'authenticated', 'authenticated', $2, now(), $3::jsonb, $3::jsonb, now(), now())
    `,
    [user.userId, user.email, JSON.stringify({ tenant_id: tenantId })]
  )
  await client.query(
    `
      INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
      VALUES ($1, $1, $2, $3, $4)
      ON CONFLICT (user_id) DO UPDATE SET
        email = EXCLUDED.email,
        tenant_id = EXCLUDED.tenant_id,
        role = EXCLUDED.role,
        updated_at = now()
    `,
    [user.userId, user.email, tenantId, user.role]
  )
  await client.query(
    'INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, $3)',
    [user.userId, tenantId, user.role]
  )
  if (user.platformAdmin) {
    await client.query('INSERT INTO public.platform_admins (user_id, note) VALUES ($1, $2)', [
      user.userId,
      'tenant authorization route test',
    ])
  }
}

async function seedData(): Promise<void> {
  const client = await adminPool.connect()
  try {
    await client.query('BEGIN')
    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      tenantId,
      `tenant-authz-${tenantId.slice(0, 8)}`,
    ])
    await seedUser(client, normalUser)
    await seedUser(client, platformUser)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function buildApp(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false })
  registerRequestContextHooks(server)
  registerDatabaseTenantRouteScope(server)
  await server.register(tenantRoutes, { prefix: '/api/tenants' })
  await server.register(tenantCurrentRoutes, { prefix: '/api/tenant' })
  await server.register(integrationRoutes, { prefix: '' })
  await server.register(searchSettingsRoutes, { prefix: '' })
  await server.register(userRoutes, { prefix: '/api/user' })
  await server.ready()
  return server
}

describe('tenant settings authorization boundaries', () => {
  beforeAll(async () => {
    expect(env.DATABASE_URL).toContain('sara_app')
    provideKeyRing()
    await cleanupSeededData()
    await seedData()
    app = await buildApp()
  }, 30_000)

  afterAll(async () => {
    if (app) {
      await app.close()
    }
    await closeDatabase()
    await cleanupSeededData()
    await adminPool.end()
    if (keyRingDirectory) {
      delete process.env.GENERAL_ENCRYPTION_KEYRING_FILE
      rmSync(keyRingDirectory, { recursive: true })
    }
  }, 30_000)

  it('rejects normal-user tenant CRUD, bootstrap, and invitations', async () => {
    const [createTenant, updateTenant, deleteTenant, bootstrap, invitation] = await Promise.all([
      app!.inject({
        method: 'POST',
        url: '/api/tenants',
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: { name: 'tenant-authz-denied' },
      }),
      app!.inject({
        method: 'PATCH',
        url: `/api/tenants/${tenantId}`,
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: { name: 'tenant-authz-denied' },
      }),
      app!.inject({
        method: 'DELETE',
        url: `/api/tenants/${tenantId}`,
        headers: authHeaders(normalUser),
      }),
      app!.inject({
        method: 'POST',
        url: '/api/tenants/bootstrap',
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: {
          name: 'tenant-authz-bootstrap-denied',
          owner_email: 'bootstrap-owner-denied@tenant-isolation.invalid',
        },
      }),
      app!.inject({
        method: 'POST',
        url: '/api/tenant/invitations',
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: { email: 'invite-denied@tenant-isolation.invalid', role: 'user' },
      }),
    ])

    for (const response of [createTenant, updateTenant, deleteTenant, bootstrap, invitation]) {
      expect(response.statusCode, response.body).toBe(403)
    }
  })

  it('rejects normal-user platform OAuth and tenant provider settings writes', async () => {
    const [
      oauthPatch,
      oauthDelete,
      apiKeyCreate,
      apiKeyDelete,
      searchPatch,
      searchDelete,
      aiRuntime,
    ] = await Promise.all([
      app!.inject({
        method: 'PATCH',
        url: '/api/integrations/oauth-config/google',
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: {
          client_id: 'google-client',
          client_secret: 'google-secret',
          redirect_uri: 'https://app.hosted-sara.example/api/integrations/google/callback',
        },
      }),
      app!.inject({
        method: 'DELETE',
        url: '/api/integrations/oauth-config/google',
        headers: authHeaders(normalUser),
      }),
      app!.inject({
        method: 'POST',
        url: '/api/user/api-keys',
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: { provider: 'openai', api_key: 'sk-tenant-authz-denied' },
      }),
      app!.inject({
        method: 'DELETE',
        url: `/api/user/api-keys/${randomUUID()}`,
        headers: authHeaders(normalUser),
      }),
      app!.inject({
        method: 'PATCH',
        url: '/api/users/settings/search',
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: { provider: 'brave', brave_api_key: 'brave-denied' },
      }),
      app!.inject({
        method: 'DELETE',
        url: '/api/users/settings/search/api-key?provider=brave',
        headers: authHeaders(normalUser),
      }),
      app!.inject({
        method: 'PATCH',
        url: '/api/user/ai-runtime',
        headers: { ...authHeaders(normalUser), 'content-type': 'application/json' },
        payload: { default_model: 'gpt-5-mini' },
      }),
    ])

    for (const response of [
      oauthPatch,
      oauthDelete,
      apiKeyCreate,
      apiKeyDelete,
      searchPatch,
      searchDelete,
      aiRuntime,
    ]) {
      expect(response.statusCode, response.body).toBe(403)
    }
  })

  it('allows platform admins to dry-run tenant bootstrap without creating a tenant', async () => {
    const bootstrapName = `tenant-authz-bootstrap-${randomUUID().slice(0, 8)}`
    const response = await app!.inject({
      method: 'POST',
      url: '/api/tenants/bootstrap',
      headers: { ...authHeaders(platformUser), 'content-type': 'application/json' },
      payload: {
        name: bootstrapName,
        owner_email: `bootstrap-owner-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`,
        dry_run: true,
      },
    })

    expect(response.statusCode, response.body).toBe(200)
    const body = response.json<{
      preview_id: string
      preview_token: string
      preview_hash: string
      normalized_input: { name: string; owner_email: string; owner_role: string }
      planned: { defaults: { owner_invitation: string } }
    }>()
    expect(body.preview_id).toEqual(expect.any(String))
    expect(body.preview_token).toEqual(expect.any(String))
    expect(body.preview_hash).toEqual(expect.any(String))
    expect(body.normalized_input).toMatchObject({
      name: bootstrapName,
      owner_role: 'admin',
    })
    expect(body.planned.defaults.owner_invitation).toBe('planned')

    const created = await adminPool.query('SELECT id FROM public.tenant WHERE name = $1', [
      bootstrapName,
    ])
    expect(created.rowCount).toBe(0)
  })
})
