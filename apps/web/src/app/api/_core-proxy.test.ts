import type { NextRequest } from 'next/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAuthenticatedCoreForwardHeaders, buildCoreForwardHeaders, proxyToAuthenticatedCore } from './_core-proxy'

function request(headers: HeadersInit): NextRequest {
  return { headers: new Headers(headers) } as NextRequest
}

describe('Core proxy forwarding headers', () => {
  it('forwards a canonical tenant UUID with the existing authenticated request context', async () => {
    const input = request({
      authorization: 'Bearer token',
      cookie: 'session=active',
      'x-trace-id': 'trace-1',
      'x-sara-tenant-id': '123e4567-e89b-12d3-a456-426614174000',
      'x-sara-role': 'platform_admin',
    })

    const headers = new Headers(await buildAuthenticatedCoreForwardHeaders(input))

    expect(headers.get('authorization')).toBe('Bearer token')
    expect(headers.get('cookie')).toBe('session=active')
    expect(headers.get('x-trace-id')).toBe('trace-1')
    expect(headers.get('x-sara-tenant-id')).toBe('123e4567-e89b-12d3-a456-426614174000')
    expect(headers.has('x-sara-role')).toBe(false)
  })

  it.each(['tenant-1', '123e4567-e89b-12d3-a456-42661417400z'])(
    'does not forward a malformed tenant selector: %s',
    (tenantId) => {
      const headers = new Headers(
        buildCoreForwardHeaders(request({ 'x-sara-tenant-id': tenantId }))
      )

      expect(headers.has('x-sara-tenant-id')).toBe(false)
    }
  )
})

describe('Core proxy answers', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  it('tells the browser that its sign-in has ended', async () => {
    vi.stubEnv('SARA_CORE_API_URL', 'http://core.invalid')
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Session ended' }, { status: 401, headers: { 'x-sara-session': 'ended' } })))
    const answer = await proxyToAuthenticatedCore({ ...request({ authorization: 'Bearer token' }), method: 'GET' } as NextRequest, '/api/user/sessions')
    expect([answer.status, answer.headers.get('x-sara-session')]).toEqual([401, 'ended'])
  })
})
