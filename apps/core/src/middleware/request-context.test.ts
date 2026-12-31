import Fastify, { type FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {} from './auth'
import { SYSTEM_ACTOR_ID } from '../services/logging/types'
import { RequestConnectionProvider } from '../config/database-connection-scope'
import { enterDatabaseTenantContext, getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import type { ConnectionProvider, DatabaseConnection } from 'kysely'
import {
  finalizeAuthenticatedRequestTraceId,
  getRequestActorContext,
  registerRequestContextHooks,
  resolveRequestId,
} from './request-context'

const SERVICE_ROLE_KEY = 'request-context-test-service-role-key'

describe('request database connection lifetime', () => {
  it('uses one checkout across verified auth context changes and releases after the response', async () => {
    const app = Fastify({ logger: false }); apps.push(app)
    let acquired = 0, released = 0
    let releaseFirst!: () => void
    const firstReleased = new Promise<void>(resolve => { releaseFirst = resolve })
    const root: ConnectionProvider = {
      async provideConnection<T>(consumer: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
        acquired += 1
        try { return await consumer({} as DatabaseConnection) }
        finally { released += 1; releaseFirst() }
      },
    }
    const provider = new RequestConnectionProvider(root)
    const identities: unknown[] = []
    registerRequestContextHooks(app)
    app.get('/database-scope', async () => {
      enterDatabaseTenantContext({ tenantId: 'tenant-a', userId: 'actor-a' })
      await provider.provideConnection(async () => { identities.push(getDatabaseTenantContext()?.tenantId) })
      enterDatabaseTenantContext({ tenantId: 'tenant-b', userId: 'actor-b' })
      await provider.provideConnection(async () => { identities.push(getDatabaseTenantContext()?.tenantId) })
      return { ok: true }
    })
    const response = await app.inject({ method: 'GET', url: '/database-scope' })
    await firstReleased
    expect(response.statusCode).toBe(200)
    expect(identities).toEqual(['tenant-a', 'tenant-b'])
    expect({ acquired, released }).toEqual({ acquired: 1, released: 1 })
  })

  it('releases at the SSE header boundary rather than reserving a pool slot for the open stream', async () => {
    const app = Fastify({ logger: false }); apps.push(app)
    let acquired = 0, released = 0
    let releaseFirst!: () => void
    const firstReleased = new Promise<void>(resolve => { releaseFirst = resolve })
    const root: ConnectionProvider = {
      async provideConnection<T>(consumer: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
        const id = ++acquired
        try { return await consumer({} as DatabaseConnection) }
        finally { released += 1; if (id === 1) releaseFirst() }
      },
    }
    const provider = new RequestConnectionProvider(root)
    registerRequestContextHooks(app)
    app.get('/stream-scope', async (_request, reply) => {
      await provider.provideConnection(async () => {})
      reply.hijack()
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // This resolves while the stream is still open. A finish-only scope would deadlock.
      await firstReleased
      await provider.provideConnection(async () => {})
      await provider.provideConnection(async () => {})
      expect(released).toBe(3)
      reply.raw.end('data: complete\n\n')
    })
    const response = await app.inject({ method: 'GET', url: '/stream-scope' })
    expect(response.statusCode).toBe(200)
    expect(response.body).toBe('data: complete\n\n')
    expect({ acquired, released }).toEqual({ acquired: 3, released: 3 })
  })
})

vi.mock('../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/env')>()
  return {
    ...actual,
    env: { ...actual.env, SUPABASE_SERVICE_ROLE_KEY: 'request-context-test-service-role-key' },
  }
})

const VALID_REQUEST_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_USER_ID = '33333333-3333-4333-8333-333333333333'
const AI_EMPLOYEE_ID = '44444444-4444-4444-8444-444444444444'

const apps: Array<ReturnType<typeof Fastify>> = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

async function buildApp() {
  const app = Fastify({
    logger: false,
    genReqId: (request) => resolveRequestId(request.headers['x-request-id']),
  })
  apps.push(app)
  registerRequestContextHooks(app)
  app.get('/context', async (request) => ({
    request_id: request.id,
    correlation_id: request.requestCorrelationId,
    trace_id: request.traceId,
  }))
  await app.ready()
  return app
}

describe('request context identity', () => {
  it('uses one validated inbound UUID for Fastify logs, application context, and response', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: '/context',
      headers: { 'x-request-id': VALID_REQUEST_ID },
    })

    expect(response.statusCode).toBe(200)
    expect(response.headers['x-request-id']).toBe(VALID_REQUEST_ID)
    expect(response.json()).toMatchObject({
      request_id: VALID_REQUEST_ID,
      correlation_id: VALID_REQUEST_ID,
      trace_id: VALID_REQUEST_ID,
    })
  })

  it('rejects unsafe inbound identifiers and generates one authoritative UUID', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: '/context',
      headers: { 'x-request-id': 'tenant-a:secret/value' },
    })
    const body = response.json<{
      request_id: string
      correlation_id: string
      trace_id: string
    }>()

    expect(body.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
    expect(body.correlation_id).toBe(body.request_id)
    expect(body.trace_id).toBe(body.request_id)
    expect(response.headers['x-request-id']).toBe(body.request_id)
    expect(response.headers['x-request-id']).not.toContain('secret')
  })
})

/**
 * Mirrors the real route shape: request-context hooks on every request, then a route preHandler
 * that authenticates. `x-test-user` stands in for a verified bearer JWT so the test controls
 * `request.user` exactly as `requireAuth` would set it.
 */
async function buildActorApp() {
  const app = Fastify({ logger: false })
  apps.push(app)
  registerRequestContextHooks(app)
  app.get(
    '/actor',
    {
      preHandler: async (request: FastifyRequest) => {
        const userId = request.headers['x-test-user']
        if (typeof userId === 'string') {
          request.user = { id: userId, email: 'member@example.test' }
        }
      },
    },
    async (request) => {
      const context = getRequestActorContext(request, 'api')
      return { actor_type: context.actorType, actor_id: context.actorId }
    }
  )
  await app.ready()
  return app
}

async function resolveActor(headers: Record<string, string>) {
  const app = await buildActorApp()
  const response = await app.inject({ method: 'GET', url: '/actor', headers })
  expect(response.statusCode).toBe(200)
  return response.json<{ actor_type: string; actor_id: string }>()
}

describe('request actor attribution', () => {
  it('records the authenticated user even when the client claims to be an AI employee', async () => {
    await expect(
      resolveActor({ 'x-test-user': USER_ID, 'x-actor-type': 'ai_employee' })
    ).resolves.toEqual({ actor_type: 'user', actor_id: USER_ID })
  })

  it('records the authenticated user even when the client names another user', async () => {
    await expect(
      resolveActor({ 'x-test-user': USER_ID, 'x-actor-id': OTHER_USER_ID })
    ).resolves.toEqual({ actor_type: 'user', actor_id: USER_ID })
  })

  it('records the authenticated user when both headers impersonate an AI employee', async () => {
    await expect(
      resolveActor({
        'x-test-user': USER_ID,
        'x-actor-type': 'ai_employee',
        'x-actor-id': AI_EMPLOYEE_ID,
      })
    ).resolves.toEqual({ actor_type: 'user', actor_id: USER_ID })
  })

  it('accepts headers that merely restate the authenticated identity', async () => {
    await expect(
      resolveActor({ 'x-test-user': USER_ID, 'x-actor-type': 'user', 'x-actor-id': USER_ID })
    ).resolves.toEqual({ actor_type: 'user', actor_id: USER_ID })
  })

  it('does not let a user request borrow the service override by also presenting the key', async () => {
    await expect(
      resolveActor({
        'x-test-user': USER_ID,
        'x-service-role-key': SERVICE_ROLE_KEY,
        'x-actor-type': 'ai_employee',
        'x-actor-id': AI_EMPLOYEE_ID,
      })
    ).resolves.toEqual({ actor_type: 'user', actor_id: USER_ID })
  })

  it('keeps the override for a service caller presenting the service-role key header', async () => {
    await expect(
      resolveActor({
        'x-service-role-key': SERVICE_ROLE_KEY,
        'x-actor-type': 'ai_employee',
        'x-actor-id': AI_EMPLOYEE_ID,
      })
    ).resolves.toEqual({ actor_type: 'ai_employee', actor_id: AI_EMPLOYEE_ID })
  })

  it('keeps the override for a service caller presenting the key as a bearer token', async () => {
    await expect(
      resolveActor({
        authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'x-actor-type': 'ai_employee',
        'x-actor-id': AI_EMPLOYEE_ID,
      })
    ).resolves.toEqual({ actor_type: 'ai_employee', actor_id: AI_EMPLOYEE_ID })
  })

  it('ignores the override when the presented service-role key is wrong', async () => {
    await expect(
      resolveActor({
        'x-service-role-key': `${SERVICE_ROLE_KEY}-wrong`,
        'x-actor-type': 'ai_employee',
        'x-actor-id': AI_EMPLOYEE_ID,
      })
    ).resolves.toEqual({ actor_type: 'system', actor_id: SYSTEM_ACTOR_ID })
  })

  it('ignores the override on an unauthenticated request without any key', async () => {
    await expect(
      resolveActor({ 'x-actor-type': 'user', 'x-actor-id': OTHER_USER_ID })
    ).resolves.toEqual({ actor_type: 'system', actor_id: SYSTEM_ACTOR_ID })
  })
})

const CLIENT_TRACE_ID = '55555555-5555-4555-8555-555555555555'

/**
 * Mirrors `buildActorApp`, but the route returns the trace id `getRequestActorContext` resolved
 * and echoes back whatever `x-trace-id` response header the hooks settled on, so a test can check
 * both the value recorded for audit correlation and the value a client reading the header back
 * (e.g. for support correlation, see apps/web's hat-deletion error path) would see.
 */
async function buildTraceApp() {
  const app = Fastify({ logger: false })
  apps.push(app)
  registerRequestContextHooks(app)
  app.get(
    '/trace',
    {
      preHandler: async (request: FastifyRequest) => {
        const userId = request.headers['x-test-user']
        if (typeof userId === 'string') {
          request.user = { id: userId, email: 'member@example.test' }
        }
      },
    },
    async (request) => {
      const context = getRequestActorContext(request, 'api')
      return { trace_id: context.traceId }
    }
  )
  await app.ready()
  return app
}

describe('request trace id attribution', () => {
  it('generates the trace id server-side for a user request, ignoring a client-supplied one', async () => {
    const app = await buildTraceApp()
    const response = await app.inject({
      method: 'GET',
      url: '/trace',
      headers: { 'x-test-user': USER_ID, 'x-trace-id': CLIENT_TRACE_ID },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json<{ trace_id: string }>()

    // Negative check against the pre-fix behaviour: the old resolver returned the client header
    // verbatim, so `body.trace_id` would have equaled `CLIENT_TRACE_ID` here.
    expect(body.trace_id).not.toBe(CLIENT_TRACE_ID)
    expect(body.trace_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
    // The response header must agree with what was actually recorded, not the client's value.
    expect(response.headers['x-trace-id']).toBe(body.trace_id)
  })

  it('keeps the client-supplied trace id for a service-role-key caller without a user', async () => {
    const app = await buildTraceApp()
    const response = await app.inject({
      method: 'GET',
      url: '/trace',
      headers: { 'x-service-role-key': SERVICE_ROLE_KEY, 'x-trace-id': CLIENT_TRACE_ID },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json<{ trace_id: string }>()
    expect(body.trace_id).toBe(CLIENT_TRACE_ID)
    expect(response.headers['x-trace-id']).toBe(CLIENT_TRACE_ID)
  })

  it('keeps one trace id across multiple resolutions within the same user request', async () => {
    const app = Fastify({ logger: false })
    apps.push(app)
    registerRequestContextHooks(app)
    app.get(
      '/trace-twice',
      {
        preHandler: async (request: FastifyRequest) => {
          request.user = { id: USER_ID, email: 'member@example.test' }
        },
      },
      async (request) => {
        const first = getRequestActorContext(request, 'api')
        const second = getRequestActorContext(request, 'api')
        return { first: first.traceId, second: second.traceId }
      }
    )
    await app.ready()

    const response = await app.inject({
      method: 'GET',
      url: '/trace-twice',
      headers: { 'x-trace-id': CLIENT_TRACE_ID },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json<{ first: string; second: string }>()
    expect(body.first).toBe(body.second)
    expect(body.first).not.toBe(CLIENT_TRACE_ID)
  })

  it('finalizes an authenticated route before handlers read the request trace directly', async () => {
    const app = Fastify({ logger: false })
    apps.push(app)
    registerRequestContextHooks(app)
    app.get(
      '/authenticated-direct-reader',
      {
        preHandler: async (request: FastifyRequest, reply) => {
          request.user = { id: USER_ID, email: 'member@example.test' }
          finalizeAuthenticatedRequestTraceId(request, reply)
        },
      },
      async (request) => ({ trace_id: request.traceId })
    )
    await app.ready()

    const response = await app.inject({
      method: 'GET',
      url: '/authenticated-direct-reader',
      headers: { 'x-trace-id': CLIENT_TRACE_ID },
    })

    const body = response.json<{ trace_id: string }>()
    expect(body.trace_id).not.toBe(CLIENT_TRACE_ID)
    expect(response.headers['x-trace-id']).toBe(body.trace_id)
  })

  it('finalizes the response header before authenticated raw/SSE-style writes bypass onSend', async () => {
    const app = Fastify({ logger: false })
    apps.push(app)
    registerRequestContextHooks(app)
    app.get(
      '/authenticated-raw',
      {
        preHandler: async (request: FastifyRequest, reply) => {
          request.user = { id: USER_ID, email: 'member@example.test' }
          finalizeAuthenticatedRequestTraceId(request, reply)
        },
      },
      async (request, reply) => {
        reply.hijack()
        reply.raw.statusCode = 200
        reply.raw.setHeader('content-type', 'text/plain')
        reply.raw.end(request.traceId)
      }
    )
    await app.ready()

    const response = await app.inject({
      method: 'GET',
      url: '/authenticated-raw',
      headers: { 'x-trace-id': CLIENT_TRACE_ID },
    })

    expect(response.body).not.toBe(CLIENT_TRACE_ID)
    expect(response.headers['x-trace-id']).toBe(response.body)
  })
})
