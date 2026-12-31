import type { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const proxyToAuthenticatedCore = vi.hoisted(() => vi.fn())

vi.mock('@/app/api/_core-proxy', () => ({ proxyToAuthenticatedCore }))

import { PATCH, POST } from '../route'

function request(search = ''): NextRequest {
  return {
    method: 'POST',
    nextUrl: { search },
  } as unknown as NextRequest
}

describe('Formality proxy route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    proxyToAuthenticatedCore.mockResolvedValue(new Response('{}', { status: 200 }))
  })

  it('forwards POST to the encoded Core contact path', async () => {
    const input = request()

    await POST(input, { params: Promise.resolve({ id: 'contact/1' }) })

    expect(proxyToAuthenticatedCore).toHaveBeenCalledWith(
      input,
      '/api/contacts/contact%2F1/formality',
      { method: 'POST' }
    )
  })

  it('preserves the request query string', async () => {
    const input = request('?tenant_id=tenant-1')

    await POST(input, { params: Promise.resolve({ id: 'contact-1' }) })

    expect(proxyToAuthenticatedCore).toHaveBeenCalledWith(
      input,
      '/api/contacts/contact-1/formality?tenant_id=tenant-1',
      { method: 'POST' }
    )
  })

  it('forwards PATCH with the PATCH method contract', async () => {
    const input = request()

    await PATCH(input, { params: Promise.resolve({ id: 'contact-1' }) })

    expect(proxyToAuthenticatedCore).toHaveBeenCalledWith(
      input,
      '/api/contacts/contact-1/formality',
      { method: 'PATCH' }
    )
  })
})
