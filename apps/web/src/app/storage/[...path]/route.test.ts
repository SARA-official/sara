import type { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GET } from './route'

function request(search = ''): NextRequest {
  return {
    method: 'GET',
    nextUrl: { search, origin: 'http://localhost:3000' },
    headers: new Headers(),
  } as unknown as NextRequest
}

function ctx(path: string[] | undefined) {
  return { params: Promise.resolve({ path }) }
}

describe('Storage proxy route', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }))
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  it('refuses a .. dot-segment traversal attempt with 400 and never calls upstream', async () => {
    const response = await GET(request(), ctx(['..', '..', 'internal', 'secret']))

    expect(response.status).toBe(400)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('refuses a percent-encoded .. traversal attempt with 400', async () => {
    const response = await GET(request(), ctx(['%2e%2e', 'internal']))

    expect(response.status).toBe(400)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('still proxies a normal path under the /storage prefix', async () => {
    const response = await GET(request(), ctx(['bucket-1', 'file.png']))

    expect(response.status).toBe(200)
    expect(global.fetch).toHaveBeenCalledTimes(1)
    const [url] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string]
    expect(url.endsWith('/storage/bucket-1/file.png')).toBe(true)
  })
})
