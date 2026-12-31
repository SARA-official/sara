import { randomUUID } from 'crypto'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database'
import { env } from '../../config/env'
import type { AuthUser } from '../../middleware/auth'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'

interface SettingsRow {
  current_user: string
  tenant_id: string | null
  user_id: string | null
  tenant_role: string | null
  is_platform_admin: string | null
}

interface ContactRow {
  id: string
  tenant_id: string
}

interface RouteBody {
  settings: SettingsRow
  person: ContactRow | null
}

const tenantA = randomUUID()
const tenantB = randomUUID()
const userA = randomUUID()
const contactA = randomUUID()
const contactB = randomUUID()

const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 2,
})

let app: FastifyInstance | null = null

function firstHeader(value: string | string[] | undefined): string | null {
  if (!value) {
    return null
  }
  const header = Array.isArray(value) ? value[0] : value
  return header?.trim() || null
}

async function attachSyntheticAuth(request: FastifyRequest): Promise<void> {
  const tenantId = firstHeader(request.headers['x-test-tenant-id'])
  if (!tenantId) {
    return
  }

  const userId = firstHeader(request.headers['x-test-user-id']) ?? userA
  request.tenantId = tenantId
  request.tenantRole = 'user'
  request.isPlatformAdmin = false
  request.user = {
    id: userId,
    email: 'tenant-route-context@example.invalid',
    tenant_id: tenantId,
    tenant_role: 'user',
    is_platform_admin: false,
  } satisfies AuthUser
}

async function cleanupSeededData(): Promise<void> {
  const client = await adminPool.connect()
  const tenantIds = [tenantA, tenantB]
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM public.contact WHERE tenant_id = ANY($1::uuid[])', [tenantIds])
    await client.query('DELETE FROM public.user_roles WHERE user_id = $1', [userA])
    await client.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [tenantIds])
    await client.query('DELETE FROM auth.users WHERE id = $1', [userA])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function seedTenant(tenantId: string, contactId: string, label: string): Promise<void> {
  await adminPool.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
    tenantId,
    `tenant-route-context-${label}-${tenantId.slice(0, 8)}`,
  ])
  await adminPool.query(
    'INSERT INTO public.contact (id, tenant_id, first_name, last_name) VALUES ($1, $2, $3, $4)',
    [contactId, tenantId, 'Route', `Person ${label}`]
  )
}

// The route scope resolves the membership of the caller before the handler runs.
async function seedMembership(): Promise<void> {
  await adminPool.query(
    `INSERT INTO auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data)
     VALUES ($1, 'authenticated', 'authenticated', $2, '{}', jsonb_build_object('tenant_id', $3::uuid))`,
    [userA, `${userA}@tenant-isolation.invalid`, tenantA]
  )
  await adminPool.query(
    "INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'user')",
    [userA, tenantA]
  )
}

async function buildApp(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false })
  registerRequestContextHooks(server)
  registerDatabaseTenantRouteScope(server)

  server.get<{ Params: { id: string } }>(
    '/test/person/:id',
    { preHandler: [attachSyntheticAuth] },
    async (request): Promise<RouteBody> => {
      const db = getDatabase()
      const settings = await sql<SettingsRow>`
        SELECT
          current_user,
          current_setting('app.tenant_id', true) AS tenant_id,
          current_setting('app.user_id', true) AS user_id,
          current_setting('app.tenant_role', true) AS tenant_role,
          current_setting('app.is_platform_admin', true) AS is_platform_admin
      `.execute(db)
      const person = await sql<ContactRow>`
        SELECT id::text AS id, tenant_id::text AS tenant_id
        FROM public.contact
        WHERE id = CAST(${request.params.id} AS uuid)
      `.execute(db)

      return {
        settings: settings.rows[0],
        person: person.rows[0] ?? null,
      }
    }
  )

  await server.ready()
  return server
}

describe('tenant route database context', () => {
  beforeAll(async () => {
    expect(env.DATABASE_URL).toContain('sara_app')
    await cleanupSeededData()
    await seedTenant(tenantA, contactA, 'a')
    await seedTenant(tenantB, contactB, 'b')
    await seedMembership()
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

  it('applies the authenticated tenant context to route-handler database queries', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: `/test/person/${contactA}`,
      headers: {
        'x-test-tenant-id': tenantA,
        'x-test-user-id': userA,
      },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json<RouteBody>()
    expect(body.settings).toMatchObject({
      current_user: 'sara_app',
      tenant_id: tenantA,
      user_id: userA,
      tenant_role: 'user',
      is_platform_admin: 'false',
    })
    expect(body.person).toEqual({ id: contactA, tenant_id: tenantA })
  })

  it('does not expose another tenant row through a tenant-scoped route handler', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: `/test/person/${contactB}`,
      headers: {
        'x-test-tenant-id': tenantA,
        'x-test-user-id': userA,
      },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json<RouteBody>()
    expect(body.settings.tenant_id).toBe(tenantA)
    expect(body.person).toBeNull()
  })

  it('does not expose tenant rows when no authenticated tenant is attached', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: `/test/person/${contactA}`,
    })

    expect(response.statusCode).toBe(200)
    const body = response.json<RouteBody>()
    expect(body.settings.tenant_id).toBe('')
    expect(body.person).toBeNull()
  })
})
