import type { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET, HEAD, PATCH, POST, PUT } from './route'

const ORIGINAL_SUPABASE_URL = process.env.SUPABASE_URL
const ORIGINAL_PUBLIC_SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const PUBLIC_AVATAR_OBJECT_PATH = ['storage', 'v1', 'object', 'public', 'avatars', 'a.png'].join(
  '/'
)

function request(url: string, headers: Record<string, string> = {}): NextRequest {
  return {
    method: 'GET',
    headers: new Headers(headers),
    nextUrl: new URL(url),
  } as unknown as NextRequest
}

function context(path: string[]) {
  return { params: Promise.resolve({ path }) }
}

describe('Storage proxy storage-base selection', () => {
  /** Every URL the route actually attempted to fetch, in order. */
  let requested: string[]

  beforeEach(() => {
    delete process.env.SUPABASE_URL
    delete process.env.NEXT_PUBLIC_SUPABASE_URL
    requested = []
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      requested.push(String(input))
      return Promise.resolve(new Response('object-bytes', { status: 200 }))
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    if (ORIGINAL_SUPABASE_URL === undefined) delete process.env.SUPABASE_URL
    else process.env.SUPABASE_URL = ORIGINAL_SUPABASE_URL
    if (ORIGINAL_PUBLIC_SUPABASE_URL === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL
    else process.env.NEXT_PUBLIC_SUPABASE_URL = ORIGINAL_PUBLIC_SUPABASE_URL
  })

  it('refuses a storage base that is the forwarded origin the request arrived on', async () => {
    process.env.SUPABASE_URL = 'https://demo.hosted-sara.example'

    await GET(
      request('http://127.0.0.1:3010/storage/.env', {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'demo.hosted-sara.example',
        host: 'demo.hosted-sara.example',
      }),
      context(['.env'])
    )

    expect(requested).toEqual(['http://127.0.0.1:54321/storage/.env'])
    expect(requested.some((url) => url.includes('demo.hosted-sara.example'))).toBe(false)
  })

  it('refuses a self origin written with a trailing slash', async () => {
    process.env.SUPABASE_URL = 'https://demo.hosted-sara.example/'

    await GET(
      request('http://127.0.0.1:3010/storage/.env', {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'demo.hosted-sara.example',
      }),
      context(['.env'])
    )

    expect(requested).toEqual(['http://127.0.0.1:54321/storage/.env'])
  })

  it('refuses the self origin derived from Host when no forwarded host is present', async () => {
    process.env.SUPABASE_URL = 'http://uconnector.hosted-sara.example'

    await GET(
      request('http://127.0.0.1:3010/storage/.env', { host: 'uconnector.hosted-sara.example' }),
      context(['.env'])
    )

    expect(requested).toEqual(['http://127.0.0.1:54321/storage/.env'])
  })

  it('still proxies to an unrelated SUPABASE_URL on a normal request', async () => {
    process.env.SUPABASE_URL = 'https://project.supabase.co'

    const response = await GET(
      request(`http://127.0.0.1:3010/${PUBLIC_AVATAR_OBJECT_PATH}?width=64`, {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'app.hosted-sara.example',
      }),
      context(['v1', 'object', 'public', 'avatars', 'a.png'])
    )

    expect(requested).toEqual([`https://project.supabase.co/${PUBLIC_AVATAR_OBJECT_PATH}?width=64`])
    expect(response.status).toBe(200)
  })

  it('still falls back to http://127.0.0.1:54321 when no Supabase URL is configured', async () => {
    const response = await GET(
      request(`http://127.0.0.1:3010/${PUBLIC_AVATAR_OBJECT_PATH}`, {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'app.hosted-sara.example',
      }),
      context(['v1', 'object', 'public', 'avatars', 'a.png'])
    )

    expect(requested).toEqual([`http://127.0.0.1:54321/${PUBLIC_AVATAR_OBJECT_PATH}`])
    expect(response.status).toBe(200)
  })

  it('fails closed when every candidate is the request origin', async () => {
    process.env.SUPABASE_URL = 'http://127.0.0.1:54321'
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321/'

    const response = await GET(
      request('http://127.0.0.1:54321/storage/.env', { host: '127.0.0.1:54321' }),
      context(['.env'])
    )

    expect(requested).toEqual([])
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toEqual({
      error: 'Storage proxy is not configured with a usable backend origin',
    })
  })
})

function signedRequest(method: string, path: string, headers: Record<string, string> = {}): NextRequest {
  return {
    method,
    body: method === 'HEAD' ? null : new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close() },
    }),
    signal: new AbortController().signal,
    headers: new Headers({
      host: 'demo.hosted-sara.example', 'x-forwarded-proto': 'https',
      'x-signature': 'TEST-signature', ...headers,
    }),
    nextUrl: new URL(`https://demo.hosted-sara.example/storage/${path}`),
  } as unknown as NextRequest
}

describe('Storage proxy signed uploads', () => {
  beforeEach(() => {
    process.env.SUPABASE_URL = 'http://127.0.0.1:55121'
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://another-storage.example'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (ORIGINAL_SUPABASE_URL === undefined) delete process.env.SUPABASE_URL
    else process.env.SUPABASE_URL = ORIGINAL_SUPABASE_URL
    if (ORIGINAL_PUBLIC_SUPABASE_URL === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL
    else process.env.NEXT_PUBLIC_SUPABASE_URL = ORIGINAL_PUBLIC_SUPABASE_URL
  })

  it('streams a signed object PUT to one configured backend without ambient credentials', async () => {
    const path = ['v1', 'object', 'upload', 'sign', 'assets', 'owner', 'TEST.olm']
    const req = signedRequest('PUT', `${path.join('/')}?token=TEST-token`, {
      'content-type': 'application/x-outlook-olm', authorization: 'Bearer TEST-session',
      cookie: 'TEST-cookie', apikey: 'TEST-api-key',
    })
    const response = await PUT(req, context(path))
    expect(response.status).toBe(204)
    const [url, init] = vi.mocked(fetch).mock.calls[0]
    expect(url).toBe(`http://127.0.0.1:55121/storage/${path.join('/')}?token=TEST-token`)
    expect(init).toMatchObject({ method: 'PUT', body: req.body, duplex: 'half', redirect: 'manual' })
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      'content-type': 'application/x-outlook-olm',
    })
  })

  it('forwards only the signed TUS protocol headers and normalizes the resource Location', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 201, headers: {
      location: 'https://127.0.0.1:55121/upload/resumable/sign/VEVTVC1yZXNvdXJjZQ',
      'tus-resumable': '1.0.0', 'upload-offset': '3', 'upload-length': '6291457',
      'set-cookie': 'TEST-upstream-cookie',
    } }))
    const path = ['v1', 'upload', 'resumable', 'sign']
    const response = await POST(signedRequest('POST', path.join('/'), {
      'tus-resumable': '1.0.0', 'upload-length': '6291457',
      'upload-metadata': 'bucketName YXNzZXRz', 'content-type': 'application/offset+octet-stream',
      authorization: 'Bearer TEST-session', cookie: 'TEST-cookie', apikey: 'TEST-api-key',
      'x-upsert': 'true',
    }), context(path))
    expect(response.status).toBe(201)
    expect(response.headers.get('location')).toBe(
      'https://demo.hosted-sara.example/storage/v1/upload/resumable/sign/VEVTVC1yZXNvdXJjZQ'
    )
    expect(response.headers.get('upload-offset')).toBe('3')
    expect(response.headers.get('tus-resumable')).toBe('1.0.0')
    expect(response.headers.get('set-cookie')).toBeNull()
    const headers = new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers)
    expect(headers.get('x-signature')).toBe('TEST-signature')
    expect(headers.get('upload-metadata')).toBe('bucketName YXNzZXRz')
    for (const name of ['authorization', 'cookie', 'apikey', 'x-upsert']) expect(headers.has(name)).toBe(false)
  })

  it.each(['PATCH', 'HEAD'])('supports a signed TUS resource %s without read-backend fallback', async (method) => {
    const path = ['v1', 'upload', 'resumable', 'sign', 'VEVTVC1yZXNvdXJjZQ']
    const handler = method === 'HEAD' ? HEAD : PATCH
    const response = await handler(signedRequest(method, path.join('/'), {
      'tus-resumable': '1.0.0', 'upload-offset': '3',
    }), context(path))
    expect(response.status).toBe(204)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch).mock.calls[0][1]?.method).toBe(method)
  })

  it.each([
    ['POST', ['v1', 'upload', 'resumable']],
    ['PATCH', ['v1', 'object', 'public', 'assets', 'TEST.olm']],
    ['PUT', ['v1', 'object', 'assets', 'TEST.olm']],
    ['HEAD', ['v1', 'upload', 'resumable', 'unsigned-resource']],
  ] as Array<[string, string[]]>)('rejects an unsupported %s path before contacting Storage', async (method, path) => {
    const handler = { POST, PATCH, PUT, HEAD }[method as 'POST' | 'PATCH' | 'PUT' | 'HEAD']
    const response = await handler(signedRequest(method, path.join('/')), context(path))
    expect(response.status).toBe(405)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['POST', 'HEAD'])('requires x-signature for signed TUS %s', async (method) => {
    const path = ['v1', 'upload', 'resumable', 'sign', ...(method === 'HEAD' ? ['TEST'] : [])]
    const handler = method === 'HEAD' ? HEAD : POST
    const response = await handler(signedRequest(method, path.join('/'), { 'x-signature': '' }), context(path))
    expect(response.status).toBe(401)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('requires a token for a signed object PUT', async () => {
    const path = ['v1', 'object', 'upload', 'sign', 'assets', 'TEST.olm']
    const response = await PUT(signedRequest('PUT', path.join('/')), context(path))
    expect(response.status).toBe(401)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not use the App read fallback when both configured origins are missing or self', async () => {
    process.env.SUPABASE_URL = 'https://demo.hosted-sara.example'
    delete process.env.NEXT_PUBLIC_SUPABASE_URL
    const path = ['v1', 'upload', 'resumable', 'sign']
    const response = await POST(signedRequest('POST', path.join('/')), context(path))
    expect(response.status).toBe(502)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not retry another backend after an upload transport failure', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('TEST transport failure'))
    const path = ['v1', 'upload', 'resumable', 'sign']
    const response = await POST(signedRequest('POST', path.join('/')), context(path))
    expect(response.status).toBe(502)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not follow upload redirects or forward their location', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, {
      status: 307, headers: { location: 'https://foreign-storage.example/TEST' },
    }))
    const path = ['v1', 'upload', 'resumable', 'sign']
    const response = await POST(signedRequest('POST', path.join('/')), context(path))
    expect(response.status).toBe(502)
    expect(response.headers.has('location')).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch).mock.calls[0][1]?.redirect).toBe('manual')
  })

  it('rejects an upload Location outside the signed TUS resource path', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, {
      status: 201, headers: { location: '/internal/TEST' },
    }))
    const path = ['v1', 'upload', 'resumable', 'sign']
    const response = await POST(signedRequest('POST', path.join('/')), context(path))
    expect(response.status).toBe(502)
    expect(response.headers.has('location')).toBe(false)
  })
})
