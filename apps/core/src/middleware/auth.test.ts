import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const authMocks = vi.hoisted(() => ({
  verifySupabaseAccessToken: vi.fn(),
  resolveTenantContext: vi.fn(),
}))

vi.mock('../security/SupabaseJwtVerifier', () => ({
  SupabaseJwtVerificationError: class SupabaseJwtVerificationError extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message)
    }
  },
  verifySupabaseAccessToken: authMocks.verifySupabaseAccessToken,
}))

vi.mock('../services/TenantAccessService', () => ({
  TenantAccessError: class TenantAccessError extends Error {
    constructor(
      message: string,
      readonly statusCode = 403
    ) {
      super(message)
    }
  },
  tenantAccessService: { resolveTenantContext: authMocks.resolveTenantContext },
}))

import { normalizeTenantScope, requireAuthHook } from './auth'

const tenantId = '00000000-0000-4000-8000-000000000001'
const otherTenantId = '10000000-0000-4000-8000-000000000001'
const clientTraceId = '55555555-5555-4555-8555-555555555555'

beforeEach(() => {
  authMocks.verifySupabaseAccessToken.mockReset()
  authMocks.resolveTenantContext.mockReset()
})

function request(input: {
  query?: Record<string, unknown>
  body?: Record<string, unknown>
}): FastifyRequest {
  return {
    tenantId,
    user: { id: 'user-1', email: 'user@example.com', tenant_id: tenantId },
    query: input.query ?? {},
    body: input.body,
    url: '/test',
    log: { warn: vi.fn() },
  } as unknown as FastifyRequest
}

describe('normalizeTenantScope', () => {
  it('does not inject tenant_id into strict route payloads', () => {
    const value = request({ query: {}, body: { capability_id: 'example' } })

    normalizeTenantScope(value)

    expect(value.query).toEqual({})
    expect(value.body).toEqual({ capability_id: 'example' })
    expect(value.log.warn).not.toHaveBeenCalled()
  })

  it('coerces only an explicitly supplied mismatched body tenant', () => {
    const value = request({ query: {}, body: { tenant_id: otherTenantId } })

    normalizeTenantScope(value)

    expect(value.query).toEqual({})
    expect(value.body).toEqual({ tenant_id: tenantId })
    expect(value.log.warn).toHaveBeenCalledOnce()
  })

  it('coerces only an explicitly supplied mismatched query tenant', () => {
    const value = request({ query: { tenant_id: otherTenantId }, body: { value: true } })

    normalizeTenantScope(value)

    expect(value.query).toEqual({ tenant_id: tenantId })
    expect(value.body).toEqual({ value: true })
    expect(value.log.warn).toHaveBeenCalledOnce()
  })
})

describe('requireAuthHook observability', () => {
  it('records a privacy-safe reason and route template for a missing token', async () => {
    const warn = vi.fn()
    const error = vi.fn()
    const authRequest = {
      headers: {},
      method: 'POST',
      routeOptions: { url: '/api/activity-events/batch' },
      log: { warn, error },
    } as unknown as FastifyRequest
    const send = vi.fn()
    const status = vi.fn(() => ({ send }))
    const header = vi.fn()
    const reply = { status, header } as unknown as FastifyReply

    await requireAuthHook(authRequest, reply)

    expect(status).toHaveBeenCalledWith(401)
    expect(header).toHaveBeenCalledWith('Cache-Control', 'private, no-store')
    expect(send).toHaveBeenCalledWith({ error: 'Unauthorized - No token provided' })
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'auth.request_denied',
        reason: 'missing_bearer_token',
        statusCode: 401,
        method: 'POST',
        route: '/api/activity-events/batch',
      },
      'Authentication denied'
    )
    expect(error).not.toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('authorization')
  })

  it('replaces a client trace id immediately after token verification', async () => {
    authMocks.verifySupabaseAccessToken.mockResolvedValue({
      sub: 'user-1',
      email: 'user@example.com',
      user_metadata: { tenant_id: tenantId },
      app_metadata: {},
    })
    authMocks.resolveTenantContext.mockResolvedValue({
      tenantId,
      tenantRole: 'admin',
      isPlatformAdmin: false,
      memberships: [],
    })

    const authRequest = {
      headers: { authorization: 'Bearer valid-token', 'x-trace-id': clientTraceId },
      method: 'GET',
      routeOptions: { url: '/api/protected' },
      url: '/api/protected',
      query: {},
      traceId: clientTraceId,
      log: { warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as FastifyRequest
    const send = vi.fn()
    const status = vi.fn(() => ({ send }))
    const header = vi.fn()
    const reply = { status, header } as unknown as FastifyReply

    await requireAuthHook(authRequest, reply)

    expect(authRequest.traceId).not.toBe(clientTraceId)
    expect(authRequest.traceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
    expect(header).toHaveBeenCalledWith('x-trace-id', authRequest.traceId)
    expect(authRequest.user?.id).toBe('user-1')
    expect(status).not.toHaveBeenCalled()
  })
})
