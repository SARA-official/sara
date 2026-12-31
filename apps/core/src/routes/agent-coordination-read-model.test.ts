import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn() }))

import type { AuthUser } from '../middleware/auth'
import {
  claimExplanationReadModelRoutes,
  employeeMailboxReadModelRoutes,
  subprocessReadModelRoutes,
  taskCoordinationReadModelRoutes,
  teamOverviewReadModelRoutes,
} from './agent-coordination-read-model'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ACTOR = '22222222-2222-4222-8222-222222222222'

async function authenticated(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  request.tenantId = TENANT
  request.user = {
    id: ACTOR,
    email: 'operator@example.invalid',
    tenant_id: 'legacy-token-tenant-must-not-win',
    tenant_role: 'admin',
    role: 'admin',
    is_platform_admin: false,
  } satisfies AuthUser
}

async function unauthenticated(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await reply.status(401).send({ error: 'Unauthorized' })
}

function service() {
  return {
    overview: vi.fn(async () => ({ endpoint: 'overview' })),
    mailbox: vi.fn(async () => ({ endpoint: 'mailbox' })),
    taskCoordination: vi.fn(async () => ({ endpoint: 'task' })),
    subprocess: vi.fn(async () => ({ endpoint: 'subprocess' })),
    claimExplanation: vi.fn(async () => ({ endpoint: 'claims' })),
  }
}

/**
 * Every subject below is registered as its own independent Fastify plugin (see
 * `agent-coordination-read-model.ts`) so each can be enabled on its own timeline. This suite
 * registers all five together, the way `readModel.source-contract.test.ts` requires `server.ts`
 * never does today, purely to exercise the shared request-parsing, auth-context, and
 * error-mapping helpers once across every route shape.
 */
async function buildApp(readService: ReturnType<typeof service>, authPreHandler = authenticated) {
  const app = Fastify()
  await app.register(teamOverviewReadModelRoutes, {
    authPreHandler,
    service: readService as never,
  })
  await app.register(employeeMailboxReadModelRoutes, {
    authPreHandler,
    service: readService as never,
  })
  await app.register(taskCoordinationReadModelRoutes, {
    authPreHandler,
    service: readService as never,
  })
  await app.register(subprocessReadModelRoutes, {
    authPreHandler,
    service: readService as never,
  })
  await app.register(claimExplanationReadModelRoutes, {
    authPreHandler,
    service: readService as never,
  })
  return app
}

describe('P20 unregistered agent coordination read API contract', () => {
  it('derives tenant and actor only from authenticated server request context', async () => {
    const readService = service()
    const app = await buildApp(readService)

    const response = await app.inject({
      method: 'GET',
      url: '/api/system/agent-runtime/team/overview?limit=20',
    })
    expect(response.statusCode).toBe(200)
    expect(readService.overview).toHaveBeenCalledWith(
      { tenantId: TENANT, actorId: ACTOR },
      { limit: 20 }
    )
    expect(readService.overview).not.toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'legacy-token-tenant-must-not-win' }),
      expect.anything()
    )
    await app.close()
  })

  it('rejects client tenant selectors and malformed or unbounded pagination before service reads', async () => {
    const readService = service()
    const app = await buildApp(readService)

    for (const url of [
      `/api/system/agent-runtime/team/overview?tenant_id=${TENANT}`,
      '/api/system/agent-runtime/team/overview?limit=101',
      '/api/system/agent-runtime/employees/not%20safe/mailbox',
      '/api/system/agent-runtime/claims/explain?agent_id=employee-a&unexpected=true',
    ]) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode, url).toBe(400)
    }
    expect(readService.overview).not.toHaveBeenCalled()
    expect(readService.mailbox).not.toHaveBeenCalled()
    expect(readService.claimExplanation).not.toHaveBeenCalled()
    await app.close()
  })

  it('maps the five read-only paths without accepting a write body or tenant selector', async () => {
    const readService = service()
    const app = await buildApp(readService)

    const cases = [
      ['/api/system/agent-runtime/team/overview', 'overview'],
      ['/api/system/agent-runtime/employees/employee-a/mailbox', 'mailbox'],
      ['/api/system/agent-runtime/tasks/task-a/coordination', 'task'],
      ['/api/system/agent-runtime/subprocesses/subprocess-a', 'subprocess'],
      ['/api/system/agent-runtime/claims/explain?agent_id=employee-a', 'claims'],
    ] as const
    for (const [url, endpoint] of cases) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode, url).toBe(200)
      expect(response.json()).toEqual({ endpoint })
      const post = await app.inject({ method: 'POST', url, payload: { tenant_id: TENANT } })
      expect(post.statusCode, url).toBe(404)
    }
    await app.close()
  })

  it('does not reach the service without authenticated tenant context', async () => {
    const readService = service()
    const app = await buildApp(readService, unauthenticated)
    const response = await app.inject({
      method: 'GET',
      url: '/api/system/agent-runtime/team/overview',
    })
    expect(response.statusCode).toBe(401)
    expect(readService.overview).not.toHaveBeenCalled()
    await app.close()
  })

  it('registers each subject as an independently usable plugin', async () => {
    const readService = service()

    const subprocessOnly = Fastify()
    await subprocessOnly.register(subprocessReadModelRoutes, {
      authPreHandler: authenticated,
      service: readService as never,
    })
    const subprocessResponse = await subprocessOnly.inject({
      method: 'GET',
      url: '/api/system/agent-runtime/subprocesses/subprocess-a',
    })
    expect(subprocessResponse.statusCode).toBe(200)
    const overviewResponse = await subprocessOnly.inject({
      method: 'GET',
      url: '/api/system/agent-runtime/team/overview',
    })
    expect(overviewResponse.statusCode).toBe(404)
    await subprocessOnly.close()
  })
})
