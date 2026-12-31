import type { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const forwardToCore = vi.hoisted(() => vi.fn())

vi.mock('@/app/api/_core-proxy', async (importActual) => {
  const actual = await importActual<typeof import('@/app/api/_core-proxy')>()
  return { ...actual, forwardToCore }
})

import { GET, POST } from './route'

const request = (method: string, search = '') => ({
  method, nextUrl: { search }, headers: new Headers({ authorization: 'Bearer token' }), text: async () => '{}',
}) as unknown as NextRequest
const at = (path: string) => ({ params: Promise.resolve({ path: path.split('/') }) })
const limit = () => forwardToCore.mock.calls.at(-1)![2].timeoutMs

describe('Chat proxy route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    forwardToCore.mockResolvedValue(new Response('{}', { status: 200 }))
  })

  it('hands on the name of the file Core sends', async () => {
    const disposition = `attachment; filename="chat.md"; filename*=UTF-8''J%C3%A4nner.md`
    forwardToCore.mockResolvedValue(new Response('# Jänner', {
      headers: { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': disposition },
    }))
    const response = await GET(request('GET', '?format=markdown'), at('threads/one/transcript'))
    expect(forwardToCore.mock.calls[0][1]).toBe('/api/chat/threads/one/transcript?format=markdown')
    expect(response.headers.get('content-disposition')).toBe(disposition)
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await response.text()).toBe('# Jänner')
  })

  it('names no file where Core names none', async () => {
    const response = await GET(request('GET'), at('threads/one/overview'))
    expect(response.headers.has('content-disposition')).toBe(false)
  })

  it('lets a whole conversation finish and keeps the short limit for everything else', async () => {
    await GET(request('GET', '?format=plain'), at('threads/one/transcript'))
    expect(limit()).toBe(300_000)
    await POST(request('POST'), at('threads/one/duplicate'))
    expect(limit()).toBe(300_000)
    for (const path of ['threads/one/overview', 'threads/one/messages', 'threads/transcript', 'threads/one/transcript/x']) {
      await GET(request('GET'), at(path))
      expect(limit()).toBe(15_000)
    }
  })
})
