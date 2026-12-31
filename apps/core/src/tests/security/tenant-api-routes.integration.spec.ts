import { randomUUID } from 'crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { contactRoutes } from '../../routes/contacts'
import { meRoutes } from '../../routes/me'
import { tenantCurrentRoutes } from '../../routes/tenant-current'
import { tenantRoutes } from '../../routes/tenants'

interface TenantSeed {
  tenantId: string
  userId: string
  contactId: string
  email: string
}

const tenantA: TenantSeed = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  contactId: randomUUID(),
  email: `tenant-api-a-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`,
}

const tenantB: TenantSeed = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  contactId: randomUUID(),
  email: `tenant-api-b-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`,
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

function authToken(seed: TenantSeed): string {
  const jwtSecret = env.SUPABASE_JWT_SECRET
  if (!jwtSecret) {
    throw new Error('SUPABASE_JWT_SECRET is required for this integration test')
  }
  return jwt.sign(
    {
      sub: seed.userId,
      aud: 'authenticated',
      role: 'authenticated',
      email: seed.email,
      app_metadata: {
        tenant_id: seed.tenantId,
      },
      user_metadata: {
        tenant_id: seed.tenantId,
      },
    },
    jwtSecret,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
}

async function cleanupSeededData(): Promise<void> {
  const client = await adminPool.connect()
  const tenantIds = [tenantA.tenantId, tenantB.tenantId]
  const userIds = [tenantA.userId, tenantB.userId]

  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM public.contact WHERE tenant_id = ANY($1::uuid[])', [tenantIds])
    await client.query('DELETE FROM public.user_roles WHERE tenant_id = ANY($1::uuid[])', [
      tenantIds,
    ])
    await client.query('DELETE FROM public.user_profiles WHERE user_id = ANY($1::uuid[])', [
      userIds,
    ])
    await client.query('DELETE FROM public.user_preferences WHERE user_id = ANY($1::uuid[])', [
      userIds,
    ])
    await client.query('DELETE FROM public.platform_admins WHERE user_id = ANY($1::uuid[])', [
      userIds,
    ])
    await client.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [tenantIds])
    await client.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [userIds])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function seedTenant(seed: TenantSeed, label: 'a' | 'b'): Promise<void> {
  const client = await adminPool.connect()
  try {
    await client.query('BEGIN')
    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      seed.tenantId,
      `tenant-api-route-${label}-${seed.tenantId.slice(0, 8)}`,
    ])
    await client.query(
      `
        INSERT INTO auth.users (
          id, aud, role, email, confirmed_at,
          raw_app_meta_data, raw_user_meta_data, created_at, updated_at
        )
        VALUES ($1, 'authenticated', 'authenticated', $2, now(), $3::jsonb, $4::jsonb, now(), now())
      `,
      [
        seed.userId,
        seed.email,
        JSON.stringify({ tenant_id: seed.tenantId }),
        JSON.stringify({ tenant_id: seed.tenantId, full_name: `Tenant API ${label}` }),
      ]
    )
    await client.query(
      `
        INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
        VALUES ($1, $1, $2, $3, 'user')
        ON CONFLICT (user_id) DO UPDATE SET
          email = EXCLUDED.email,
          tenant_id = EXCLUDED.tenant_id,
          role = EXCLUDED.role,
          updated_at = now()
      `,
      [seed.userId, seed.email, seed.tenantId]
    )
    await client.query(
      'INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, $3)',
      [seed.userId, seed.tenantId, 'user']
    )
    await client.query(
      `
        INSERT INTO public.contact (id, tenant_id, first_name, last_name, contacts)
        VALUES ($1, $2, $3, $4, $5::jsonb)
      `,
      [
        seed.contactId,
        seed.tenantId,
        'Tenant API',
        `Person ${label.toUpperCase()}`,
        JSON.stringify({ email: `person-${label}@tenant-isolation.invalid` }),
      ]
    )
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
  await server.register(meRoutes, { prefix: '/api/me' })
  await server.register(contactRoutes, { prefix: '/api/contacts' })
  await server.ready()
  return server
}

describe('tenant API route isolation', () => {
  beforeAll(async () => {
    expect(env.DATABASE_URL).toContain('sara_app')
    await cleanupSeededData()
    await seedTenant(tenantA, 'a')
    await seedTenant(tenantB, 'b')
    app = await buildApp()
  }, 30_000)

  afterAll(async () => {
    if (app) {
      await app.close()
    }
    await closeDatabase()
    await cleanupSeededData()
    await adminPool.end()
  }, 30_000)

  it('lists only tenants available to the authenticated user', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: '/api/tenants',
      headers: {
        authorization: `Bearer ${authToken(tenantA)}`,
      },
    })

    expect(response.statusCode).toBe(200)
    const tenants = response.json<Array<{ id: string; settings?: unknown }>>()
    expect(tenants.map((tenant) => tenant.id)).toEqual([tenantA.tenantId])
    expect(tenants.map((tenant) => tenant.id)).not.toContain(tenantB.tenantId)
    expect(tenants[0]?.settings).toBeUndefined()
    expect(response.headers['cache-control']).toBe('private, no-store')
  })

  it('returns the authenticated current tenant and membership context', async () => {
    const [currentResponse, meResponse] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/tenant/current',
        headers: {
          authorization: `Bearer ${authToken(tenantA)}`,
        },
      }),
      app!.inject({
        method: 'GET',
        url: '/api/me',
        headers: {
          authorization: `Bearer ${authToken(tenantA)}`,
        },
      }),
    ])

    expect(currentResponse.statusCode).toBe(200)
    expect(currentResponse.json<{ id: string; role: string }>()).toMatchObject({
      id: tenantA.tenantId,
      role: 'user',
    })
    expect(currentResponse.json<{ settings?: unknown }>().settings).toBeUndefined()

    expect(meResponse.statusCode).toBe(200)
    const me = meResponse.json<{
      current_tenant: { id: string; settings?: unknown } | null
      memberships: Array<{ tenant_id: string }>
    }>()
    expect(me.current_tenant?.id).toBe(tenantA.tenantId)
    expect(me.current_tenant?.settings).toBeUndefined()
    expect(me.memberships.map((membership) => membership.tenant_id)).toEqual([tenantA.tenantId])
  })

  it('rejects an unavailable requested active tenant', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: '/api/tenant/current',
      headers: {
        authorization: `Bearer ${authToken(tenantA)}`,
        'x-sara-tenant-id': tenantB.tenantId,
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.json<{ error: string }>().error).toMatch(/not available/i)
  })

  it('does not expose another tenant through tenant detail or tenant mutation routes', async () => {
    const [detailResponse, createResponse] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: `/api/tenants/${tenantB.tenantId}`,
        headers: {
          authorization: `Bearer ${authToken(tenantA)}`,
        },
      }),
      app!.inject({
        method: 'POST',
        url: '/api/tenants',
        headers: {
          authorization: `Bearer ${authToken(tenantA)}`,
          'content-type': 'application/json',
        },
        payload: {
          name: 'Forbidden Tenant',
        },
      }),
    ])

    expect(detailResponse.statusCode).toBe(403)
    expect(createResponse.statusCode).toBe(403)
  })

  it('coerces mismatched contact list tenant_id to the authenticated tenant', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: `/api/contacts/enhanced?tenant_id=${tenantB.tenantId}&pageSize=100`,
      headers: {
        authorization: `Bearer ${authToken(tenantA)}`,
      },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json<{ data: Array<{ id: string; tenant_id: string }> }>()
    expect(body.data.map((person) => person.id)).toContain(tenantA.contactId)
    expect(body.data.map((person) => person.id)).not.toContain(tenantB.contactId)
    expect(new Set(body.data.map((person) => person.tenant_id))).toEqual(
      new Set([tenantA.tenantId])
    )
  })

  it('does not expose another tenant contact by id', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: `/api/contacts/${tenantB.contactId}`,
      headers: {
        authorization: `Bearer ${authToken(tenantA)}`,
      },
    })

    expect(response.statusCode).toBe(404)
  })
})
