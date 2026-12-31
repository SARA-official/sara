import { describe, expect, it, vi } from 'vitest'

import { readPresentedServiceRoleKeys, serviceRoleKeyMatches } from './serviceRoleKey'

const KEY = 'sara-service-role-key-0123456789abcdef'

function requestWithHeaders(headers: Record<string, string | string[] | undefined>) {
  return { headers } as unknown as Parameters<typeof readPresentedServiceRoleKeys>[0]
}

describe('serviceRoleKeyMatches', () => {
  it('accepts the exact key', () => {
    expect(serviceRoleKeyMatches(KEY, KEY)).toBe(true)
  })

  it('rejects a wrong key of the same length', () => {
    const wrong = `${KEY.slice(0, -1)}0`
    expect(wrong).toHaveLength(KEY.length)
    expect(serviceRoleKeyMatches(wrong, KEY)).toBe(false)
  })

  it('rejects a correct prefix', () => {
    expect(serviceRoleKeyMatches(KEY.slice(0, KEY.length - 1), KEY)).toBe(false)
  })

  it('rejects a value that merely starts with the key', () => {
    expect(serviceRoleKeyMatches(`${KEY}extra`, KEY)).toBe(false)
  })

  it('rejects absent values on either side rather than treating them as equal', () => {
    expect(serviceRoleKeyMatches(null, KEY)).toBe(false)
    expect(serviceRoleKeyMatches(undefined, KEY)).toBe(false)
    expect(serviceRoleKeyMatches('', KEY)).toBe(false)
    expect(serviceRoleKeyMatches(KEY, null)).toBe(false)
    expect(serviceRoleKeyMatches(KEY, '')).toBe(false)
    expect(serviceRoleKeyMatches(null, null)).toBe(false)
  })

  it('compares over fixed-width digests, so a length mismatch cannot throw', () => {
    // timingSafeEqual rejects differing buffer lengths; hashing first is what makes a
    // one-character candidate a plain false instead of a 500.
    expect(() => serviceRoleKeyMatches('x', KEY)).not.toThrow()
    expect(serviceRoleKeyMatches('x', KEY)).toBe(false)
  })

  it('does not short-circuit on the first differing byte', () => {
    // A digest comparison of two equal-length buffers reads the whole buffer. This asserts the
    // property the implementation relies on rather than timing, which is not testable reliably:
    // both a near-miss and a total miss must reach the same negative answer.
    const nearMiss = `${KEY.slice(0, -1)}Z`
    const totalMiss = 'Z'.repeat(KEY.length)
    expect(serviceRoleKeyMatches(nearMiss, KEY)).toBe(false)
    expect(serviceRoleKeyMatches(totalMiss, KEY)).toBe(false)
  })
})

describe('readPresentedServiceRoleKeys', () => {
  it('reads the internal header and the bearer token', () => {
    const presented = readPresentedServiceRoleKeys(
      requestWithHeaders({ 'x-service-role-key': KEY, authorization: `Bearer ${KEY}` })
    )
    expect(presented).toEqual({ internalHeader: KEY, bearer: KEY })
  })

  it('takes the first value when a header is repeated', () => {
    const presented = readPresentedServiceRoleKeys(
      requestWithHeaders({ 'x-service-role-key': [KEY, 'second'] })
    )
    expect(presented.internalHeader).toBe(KEY)
  })

  it('ignores a non-bearer authorization scheme', () => {
    const presented = readPresentedServiceRoleKeys(
      requestWithHeaders({ authorization: `Basic ${KEY}` })
    )
    expect(presented.bearer).toBeNull()
  })

  it('reports both as absent when no header is present', () => {
    expect(readPresentedServiceRoleKeys(requestWithHeaders({}))).toEqual({
      internalHeader: null,
      bearer: null,
    })
  })
})

describe('requireServiceRoleKey', () => {
  // Annotated up front: `reply` returns itself from both methods, and without an explicit type
  // TypeScript cannot infer one from an initializer that references the binding being declared.
  interface ReplyStub {
    status: (code: number) => ReplyStub
    send: (body: unknown) => ReplyStub
  }

  interface SentResponse {
    status?: number
    body?: unknown
  }

  function replyStub(): { reply: ReplyStub; sent: SentResponse } {
    const sent: SentResponse = {}
    const reply: ReplyStub = {
      status: vi.fn((code: number) => {
        sent.status = code
        return reply
      }),
      send: vi.fn((body: unknown) => {
        sent.body = body
        return reply
      }),
    }
    return { reply, sent }
  }

  async function callGuard(
    headers: Record<string, string | string[] | undefined>,
    configuredKey: string | undefined
  ) {
    vi.resetModules()
    const previous = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (configuredKey === undefined) {
      delete process.env.SUPABASE_SERVICE_ROLE_KEY
    } else {
      process.env.SUPABASE_SERVICE_ROLE_KEY = configuredKey
    }
    try {
      const guard = await import('./serviceRoleKey')
      const { reply, sent } = replyStub()
      await guard.requireServiceRoleKey(requestWithHeaders(headers) as any, reply as any)
      return sent
    } finally {
      if (previous === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY
      else process.env.SUPABASE_SERVICE_ROLE_KEY = previous
    }
  }

  it('fails closed with 503 when no key is configured', async () => {
    const sent = await callGuard({ 'x-service-role-key': KEY }, undefined)
    expect(sent.status).toBe(503)
  })

  it('rejects a wrong key with 401', async () => {
    const sent = await callGuard({ 'x-service-role-key': 'wrong' }, KEY)
    expect(sent.status).toBe(401)
  })

  it('rejects a request presenting no credential at all', async () => {
    const sent = await callGuard({}, KEY)
    expect(sent.status).toBe(401)
  })

  it('admits the internal header', async () => {
    const sent = await callGuard({ 'x-service-role-key': KEY }, KEY)
    expect(sent.status).toBeUndefined()
  })

  it('admits the bearer token', async () => {
    const sent = await callGuard({ authorization: `Bearer ${KEY}` }, KEY)
    expect(sent.status).toBeUndefined()
  })
})
