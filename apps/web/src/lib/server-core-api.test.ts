import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [] }) }))
vi.mock('./supabase/server', () => ({
  createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }),
}))

import { getCoreApiBaseUrl } from './server-core-api'

describe('getCoreApiBaseUrl', () => {
  const original = process.env.NEXT_PUBLIC_API_URL

  afterEach(() => {
    if (original === undefined) delete process.env.NEXT_PUBLIC_API_URL
    else process.env.NEXT_PUBLIC_API_URL = original
  })

  it('returns the Core origin when the variable already ends with /api', () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://demo.example/api'
    expect(getCoreApiBaseUrl()).toBe('https://demo.example')
    process.env.NEXT_PUBLIC_API_URL = 'https://demo.example/api/'
    expect(getCoreApiBaseUrl()).toBe('https://demo.example')
  })

  it('keeps an origin without the /api segment unchanged', () => {
    process.env.NEXT_PUBLIC_API_URL = 'http://localhost:3011/'
    expect(getCoreApiBaseUrl()).toBe('http://localhost:3011')
    process.env.NEXT_PUBLIC_API_URL = 'https://core.example/apiary'
    expect(getCoreApiBaseUrl()).toBe('https://core.example/apiary')
  })

  it('falls back to the local Core when the variable is unset', () => {
    delete process.env.NEXT_PUBLIC_API_URL
    expect(getCoreApiBaseUrl()).toBe('http://localhost:3001')
  })
})
