import type { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const forwardToCore = vi.hoisted(() => vi.fn())

vi.mock('@/app/api/_core-proxy', async (importActual) => {
  const actual = await importActual<typeof import('@/app/api/_core-proxy')>()
  return { ...actual, forwardToCore }
})

import { GET } from './route'

function request(pathSuffix: string, search = ''): NextRequest {
  return {
    method: 'GET',
    nextUrl: { search },
    headers: new Headers({ authorization: 'Bearer token' }),
  } as unknown as NextRequest
}

function ctx(path: string[] | undefined) {
  return { params: Promise.resolve({ path }) }
}

describe('Contacts proxy route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    forwardToCore.mockResolvedValue(new Response('{}', { status: 200 }))
  })

  it('refuses a .. dot-segment traversal attempt with 400 and never calls upstream', async () => {
    const response = await GET(request('..'), ctx(['..', '..', 'internal', 'secret']))

    expect(response.status).toBe(400)
    expect(forwardToCore).not.toHaveBeenCalled()
  })

  it('refuses a percent-encoded .. traversal attempt with 400', async () => {
    const response = await GET(request('%2e%2e'), ctx(['%2e%2e', 'internal']))

    expect(response.status).toBe(400)
    expect(forwardToCore).not.toHaveBeenCalled()
  })

  it('still proxies a normal path to the intended Core prefix', async () => {
    const response = await GET(request('contact-1'), ctx(['contact-1']))

    expect(response.status).toBe(200)
    expect(forwardToCore).toHaveBeenCalledTimes(1)
    const [, corePath] = forwardToCore.mock.calls[0]
    expect(corePath).toBe('/api/contacts/contact-1')
  })

  it('still proxies the bare prefix when no path segments are given', async () => {
    const response = await GET(request(''), ctx(undefined))

    expect(response.status).toBe(200)
    const [, corePath] = forwardToCore.mock.calls[0]
    expect(corePath).toBe('/api/contacts')
  })
})
