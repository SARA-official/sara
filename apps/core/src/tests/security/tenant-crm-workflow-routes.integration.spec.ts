import { randomUUID } from 'crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { companyRoutes } from '../../routes/companies'
import { initiativeRoutes } from '../../routes/initiatives'
import { projectRoutes } from '../../routes/projects'
import { taskRoutes } from '../../routes/tasks'

interface CrmTenantSeed {
  tenantId: string
  userId: string
  email: string
  hatId: string
  companyId: string
  projectId: string
  taskId: string
  companyProjectId: string
  projectTaskId: string
  directAndProjectTaskId: string
}

function buildSeed(label: 'a' | 'b'): CrmTenantSeed {
  const userId = randomUUID()
  return {
    tenantId: randomUUID(),
    userId,
    email: `tenant-crm-${label}-${userId.slice(0, 8)}@tenant-isolation.invalid`,
    hatId: randomUUID(),
    companyId: randomUUID(),
    projectId: randomUUID(),
    taskId: randomUUID(),
    companyProjectId: randomUUID(),
    projectTaskId: randomUUID(),
    directAndProjectTaskId: randomUUID(),
  }
}

const tenantA = buildSeed('a')
const tenantB = buildSeed('b')
const tenantIds = [tenantA.tenantId, tenantB.tenantId]
const userIds = [tenantA.userId, tenantB.userId]

const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 2,
})

let app: FastifyInstance | null = null

function marker(seed: CrmTenantSeed): string {
  return seed.email.split('@')[0]
}

function authToken(seed: CrmTenantSeed): string {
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

function authHeaders(seed: CrmTenantSeed): Record<string, string> {
  return {
    authorization: `Bearer ${authToken(seed)}`,
  }
}

async function cleanupSeededData(): Promise<void> {
  const client = await adminPool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    await client.query('DELETE FROM public.task WHERE tenant_id = ANY($1::uuid[])', [tenantIds])
    await client.query('DELETE FROM public.project WHERE tenant_id = ANY($1::uuid[])', [tenantIds])
    await client.query('DELETE FROM public.initiative WHERE tenant_id = ANY($1::uuid[])', [
      tenantIds,
    ])
    await client.query('DELETE FROM public.company WHERE tenant_id = ANY($1::uuid[])', [tenantIds])
    await client.query('DELETE FROM public.hats WHERE tenant_id = ANY($1::uuid[])', [tenantIds])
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

async function seedTenant(seed: CrmTenantSeed, label: 'a' | 'b'): Promise<void> {
  const client = await adminPool.connect()
  const seedMarker = marker(seed)
  try {
    await client.query('BEGIN')
    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      seed.tenantId,
      `tenant-crm-${label}-${seed.tenantId.slice(0, 8)}`,
    ])
    await client.query(
      `
        INSERT INTO auth.users (
          id, aud, role, email, confirmed_at,
          raw_app_meta_data, raw_user_meta_data, created_at, updated_at
        )
        VALUES ($1, 'authenticated', 'authenticated', $2, now(), $3::jsonb, $3::jsonb, now(), now())
      `,
      [seed.userId, seed.email, JSON.stringify({ tenant_id: seed.tenantId })]
    )
    await client.query(
      `
        INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
        VALUES ($1, $1, $2, $3, 'admin')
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
      [seed.userId, seed.tenantId, 'admin']
    )
    await client.query('INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, $3)', [
      seed.hatId,
      seed.tenantId,
      'Unassigned',
    ])
    await client.query('INSERT INTO public.company (id, tenant_id, name) VALUES ($1, $2, $3)', [
      seed.companyId,
      seed.tenantId,
      `CRM Company ${seedMarker}`,
    ])
    await client.query(
      `
        INSERT INTO public.initiative (id, tenant_id, hat_id, name, status, type)
        VALUES ($1, $2, $3, $4, 'active', 'standard')
      `,
      [seed.projectId, seed.tenantId, seed.hatId, `CRM Project ${seedMarker}`]
    )
    await client.query(
      `
        INSERT INTO public.project (id, tenant_id, company_id, hat_id, name, status, priority)
        VALUES ($1, $2, $3, $4, $5, 'active', 'medium')
      `,
      [
        seed.companyProjectId,
        seed.tenantId,
        seed.companyId,
        seed.hatId,
        `CRM Company Project ${seedMarker}`,
      ]
    )
    await client.query(
      'INSERT INTO public.task (id, tenant_id, hat_id, company_id, initiative_id, title) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        seed.taskId,
        seed.tenantId,
        seed.hatId,
        seed.companyId,
        seed.projectId,
        `CRM Task ${seedMarker}`,
      ]
    )
    await client.query(
      'INSERT INTO public.task (id, tenant_id, hat_id, project_id, title) VALUES ($1, $2, $3, $4, $5)',
      [
        seed.projectTaskId,
        seed.tenantId,
        seed.hatId,
        seed.companyProjectId,
        `CRM Project Task ${seedMarker}`,
      ]
    )
    await client.query(
      'INSERT INTO public.task (id, tenant_id, hat_id, company_id, project_id, title) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        seed.directAndProjectTaskId,
        seed.tenantId,
        seed.hatId,
        seed.companyId,
        seed.companyProjectId,
        `CRM Direct and Project Task ${seedMarker}`,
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
  await server.register(companyRoutes, { prefix: '/api/companies' })
  await server.register(initiativeRoutes, { prefix: '/api/initiatives' })
  await server.register(projectRoutes, { prefix: '/api/projects' })
  await server.register(taskRoutes, { prefix: '/api/tasks' })
  await server.ready()
  return server
}

describe('tenant CRM workflow route isolation', () => {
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

  it('keeps company list/detail/mutations scoped to the authenticated tenant', async () => {
    const [
      listResponse,
      detailResponse,
      crossDetailResponse,
      crossPatchResponse,
      crossDeleteResponse,
    ] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/companies',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/companies/${tenantA.companyId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/companies/${tenantB.companyId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'PATCH',
        url: `/api/companies/${tenantB.companyId}`,
        headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
        payload: { name: 'cross-tenant overwrite' },
      }),
      app!.inject({
        method: 'DELETE',
        url: `/api/companies/${tenantB.companyId}`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(listResponse.statusCode).toBe(200)
    const companies = listResponse.json<Array<{ id: string; name: string }>>()
    expect(companies.map((company) => company.id)).toContain(tenantA.companyId)
    expect(companies.map((company) => company.id)).not.toContain(tenantB.companyId)

    const projectionResponse = await app!.inject({
      method: 'GET',
      url: '/api/companies?projection=list&page=1&page_size=25',
      headers: authHeaders(tenantA),
    })
    expect(projectionResponse.statusCode).toBe(200)
    const projection = projectionResponse.json<{
      items: Array<{
        id: string
        open_task_count: number
        open_task_preview: Array<{ id: string }>
      }>
      page_info: { total: number; has_next_page: boolean }
    }>()
    expect(projection.items.map((company) => company.id)).toContain(tenantA.companyId)
    expect(projection.items.map((company) => company.id)).not.toContain(tenantB.companyId)
    expect(projection.items.find((company) => company.id === tenantA.companyId)).toMatchObject({
      open_task_count: 3,
    })
    const tenantAOpenTasks = projection.items.find(
      (company) => company.id === tenantA.companyId
    )?.open_task_preview
    expect(tenantAOpenTasks).toHaveLength(2)
    expect(
      tenantAOpenTasks?.every((task) =>
        [tenantA.taskId, tenantA.projectTaskId, tenantA.directAndProjectTaskId].includes(task.id)
      )
    ).toBe(true)
    expect(
      tenantAOpenTasks?.some((task) =>
        [tenantB.taskId, tenantB.projectTaskId, tenantB.directAndProjectTaskId].includes(task.id)
      )
    ).toBe(false)
    expect(projection.page_info).toMatchObject({ total: 1, has_next_page: false })

    expect(detailResponse.statusCode).toBe(200)
    expect(detailResponse.json<{ id: string }>().id).toBe(tenantA.companyId)
    expect(crossDetailResponse.statusCode).toBe(404)
    expect(crossPatchResponse.statusCode).not.toBe(200)
    expect(crossDeleteResponse.statusCode).not.toBe(204)
  })

  it('rejects invalid company path ids before database casts', async () => {
    const validContactId = randomUUID()
    const invalidCompanyResponses = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/companies/new',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: '/api/companies/new/details',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: '/api/companies/new/contacts',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: '/api/companies/new/projects',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'POST',
        url: '/api/companies/new/contacts',
        headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
        payload: { contact_id: validContactId },
      }),
      app!.inject({
        method: 'POST',
        url: '/api/companies/new/contacts/by-domain',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'PATCH',
        url: '/api/companies/new',
        headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
        payload: { name: 'Invalid Company Id' },
      }),
      app!.inject({
        method: 'DELETE',
        url: '/api/companies/new',
        headers: authHeaders(tenantA),
      }),
    ])

    for (const response of invalidCompanyResponses) {
      expect(response.statusCode).toBe(400)
      expect(response.json<{ error: { code: string; message: string } }>().error).toMatchObject({
        code: 'INVALID_COMPANY_ID',
        message: 'Invalid company ID format',
      })
    }

    const invalidContactResponse = await app!.inject({
      method: 'PATCH',
      url: `/api/companies/${tenantA.companyId}/contacts/not-a-uuid`,
      headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
      payload: { role_title: 'Primary' },
    })

    expect(invalidContactResponse.statusCode).toBe(400)
    expect(
      invalidContactResponse.json<{ error: { code: string; message: string } }>().error
    ).toMatchObject({
      code: 'INVALID_PERSON_ID',
      message: 'Invalid person ID format',
    })
  })

  it('keeps project list/detail/mutations scoped to the authenticated tenant', async () => {
    const [
      listResponse,
      detailResponse,
      crossDetailResponse,
      crossPatchResponse,
      crossDeleteResponse,
    ] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/projects',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/projects/${tenantA.projectId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/projects/${tenantB.projectId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'PATCH',
        url: `/api/projects/${tenantB.projectId}`,
        headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
        payload: { name: 'cross-tenant overwrite' },
      }),
      app!.inject({
        method: 'DELETE',
        url: `/api/projects/${tenantB.projectId}`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(listResponse.statusCode).toBe(200)
    const projects = listResponse.json<Array<{ id: string; name: string }>>()
    expect(projects.map((project) => project.id)).toContain(tenantA.projectId)
    expect(projects.map((project) => project.id)).not.toContain(tenantB.projectId)

    expect(detailResponse.statusCode).toBe(200)
    expect(detailResponse.json<{ id: string }>().id).toBe(tenantA.projectId)
    expect(crossDetailResponse.statusCode).toBe(404)
    expect(crossPatchResponse.statusCode).not.toBe(200)
    expect(crossDeleteResponse.statusCode).not.toBe(204)

    const legacyDeleteRequestId = randomUUID()
    const legacyDeleteResponse = await app!.inject({
      method: 'DELETE',
      url: `/api/projects/${tenantA.projectId}`,
      headers: { ...authHeaders(tenantA), 'x-request-id': legacyDeleteRequestId },
    })
    expect(legacyDeleteResponse.statusCode).toBe(409)
    expect(legacyDeleteResponse.json<{ error: { code: string } }>().error.code).toBe(
      'PROJECT_DELETE_COMPATIBILITY_ONLY'
    )

    const projectAfterLegacyDelete = await app!.inject({
      method: 'GET',
      url: `/api/projects/${tenantA.projectId}`,
      headers: authHeaders(tenantA),
    })
    expect(projectAfterLegacyDelete.statusCode).toBe(200)
    expect(projectAfterLegacyDelete.json<{ status: string }>().status).toBe('active')
    const legacyActionLog = await adminPool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM public.action_log WHERE tenant_id = $1 AND trace_id = $2',
      [tenantA.tenantId, legacyDeleteRequestId]
    )
    expect(Number(legacyActionLog.rows[0]?.count ?? 0)).toBe(0)
  })

  it('keeps canonical initiative list/detail/mutations scoped to the authenticated tenant', async () => {
    const [
      listResponse,
      detailResponse,
      crossDetailResponse,
      crossPatchResponse,
      crossArchiveResponse,
    ] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/initiatives',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/initiatives/${tenantA.projectId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/initiatives/${tenantB.projectId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'PATCH',
        url: `/api/initiatives/${tenantB.projectId}`,
        headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
        payload: { name: 'cross-tenant overwrite' },
      }),
      app!.inject({
        method: 'POST',
        url: `/api/initiatives/${tenantB.projectId}/archive`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(listResponse.statusCode).toBe(200)
    const initiatives = listResponse.json<Array<{ id: string; name: string }>>()
    expect(initiatives.map((initiative) => initiative.id)).toContain(tenantA.projectId)
    expect(initiatives.map((initiative) => initiative.id)).not.toContain(tenantB.projectId)

    expect(detailResponse.statusCode).toBe(200)
    expect(detailResponse.json<{ id: string }>().id).toBe(tenantA.projectId)
    expect(crossDetailResponse.statusCode).toBe(404)
    expect(crossPatchResponse.statusCode).toBe(404)
    expect(crossArchiveResponse.statusCode).toBe(404)

    const current = detailResponse.json<{ updated_at: string; status: string }>()
    expect(current.status).toBe('active')

    const unconfirmedResponse = await app!.inject({
      method: 'POST',
      url: `/api/initiatives/${tenantA.projectId}/archive`,
      headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
      payload: { expected_updated_at: current.updated_at },
    })
    expect(unconfirmedResponse.statusCode).toBe(409)
    expect(unconfirmedResponse.json<{ error: { code: string } }>().error.code).toBe(
      'ARCHIVE_CONFIRMATION_REQUIRED'
    )

    const staleResponse = await app!.inject({
      method: 'POST',
      url: `/api/initiatives/${tenantA.projectId}/archive`,
      headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
      payload: {
        confirmed: true,
        expected_updated_at: '2020-01-01T00:00:00.000Z',
      },
    })
    expect(staleResponse.statusCode).toBe(409)
    expect(staleResponse.json<{ error: { code: string } }>().error.code).toBe('STALE_INITIATIVE')

    const archiveResponse = await app!.inject({
      method: 'POST',
      url: `/api/initiatives/${tenantA.projectId}/archive`,
      headers: {
        ...authHeaders(tenantA),
        'content-type': 'application/json',
        'x-actor-type': 'system',
      },
      payload: {
        confirmed: true,
        expected_updated_at: current.updated_at,
      },
    })
    expect(archiveResponse.statusCode).toBe(200)
    const archivePayload = archiveResponse.json<{
      initiative: {
        status: string
        archived_at: string | null
        updated_at: string
      }
      trace_id: string
    }>()
    const archived = archivePayload.initiative
    expect(archived.status).toBe('archived')
    expect(archived.archived_at).not.toBeNull()
    expect(new Date(archived.updated_at).getTime()).toBeGreaterThan(
      new Date(current.updated_at).getTime()
    )
    const archiveActionLog = await adminPool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM public.action_log WHERE tenant_id = $1 AND trace_id = $2 AND status = $3',
      [tenantA.tenantId, archivePayload.trace_id, 'success']
    )
    expect(Number(archiveActionLog.rows[0]?.count ?? 0)).toBe(1)

    const retryResponse = await app!.inject({
      method: 'POST',
      url: `/api/initiatives/${tenantA.projectId}/archive`,
      headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
      payload: {
        confirmed: true,
        expected_updated_at: current.updated_at,
      },
    })
    expect(retryResponse.statusCode).toBe(409)
    expect(retryResponse.json<{ error: { code: string } }>().error.code).toBe('STALE_INITIATIVE')
  })

  it('keeps task list/detail/mutations scoped to the authenticated tenant', async () => {
    const [
      listResponse,
      detailResponse,
      crossDetailResponse,
      crossPatchResponse,
      crossDeleteResponse,
    ] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/tasks/${tenantA.taskId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/tasks/${tenantB.taskId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'PATCH',
        url: `/api/tasks/${tenantB.taskId}`,
        headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
        payload: { title: 'cross-tenant overwrite' },
      }),
      app!.inject({
        method: 'DELETE',
        url: `/api/tasks/${tenantB.taskId}`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(listResponse.statusCode).toBe(200)
    const tasks = listResponse.json<Array<{ id: string; title: string }>>()
    expect(tasks.map((task) => task.id)).toContain(tenantA.taskId)
    expect(tasks.map((task) => task.id)).not.toContain(tenantB.taskId)

    expect(detailResponse.statusCode).toBe(200)
    expect(detailResponse.json<{ id: string }>().id).toBe(tenantA.taskId)
    expect(crossDetailResponse.statusCode).toBe(404)
    expect(crossPatchResponse.statusCode).not.toBe(200)
    expect(crossDeleteResponse.statusCode).not.toBe(204)
  })
})
