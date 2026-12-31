import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
const mocked = vi.hoisted(() => ({
  search: vi.fn(),
  getAvailableProviders: vi.fn(),
  resolveTenantPolicy: vi.fn(),
  testAllProviders: vi.fn(),
  testProvider: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({ requireAuth: async (request: any) => {
  request.tenantId = 'server-tenant'; request.user = { id: 'server-user' }
} }))
vi.mock('../services/SearchService', () => ({ searchService: mocked, SearchError: class extends Error {} }))
import { searchRoutes } from './search'
it('forwards absent locale without US/en defaults, keeps verified scope and serializes locale/pass provenance', async () => {
  mocked.search.mockResolvedValue({ provider: 'brave', results: [{ title: 'fixture', url: 'https://example.test', snippet: '',
    search_scope: 'country', search_country: 'AT' }, { title: 'global', url: 'https://global.test', snippet: '', search_scope: 'global', search_country: null }], locale: { country: 'AT', language: 'de' },
    search_passes: [{ scope: 'country', country: 'AT', language: 'de', result_count: 1 }] })
  const app = Fastify(); await app.register(searchRoutes)
  try {
    const result = await app.inject({ method: 'GET', url: '/api/search?query=PV&tenantId=client-tenant' })
    expect(result.statusCode).toBe(200)
    expect(mocked.search).toHaveBeenCalledWith(expect.objectContaining({ country: undefined, language: undefined }),
      { tenantId: 'server-tenant', userId: 'server-user' })
    expect(result.json()).toMatchObject({ locale: { country: 'AT', language: 'de' },
      search_passes: [{ scope: 'country', country: 'AT' }], results: [{ search_scope: 'country', search_country: 'AT' }, { search_scope: 'global', search_country: null }] })
  } finally { await app.close() }
})

it('lists configured providers and the default without testing connections', async () => {
  mocked.getAvailableProviders.mockResolvedValue(['brave', 'serper'])
  mocked.resolveTenantPolicy.mockResolvedValue({ provider: 'auto' })
  const app = Fastify()
  await app.register(searchRoutes)
  try {
    const result = await app.inject({ method: 'GET', url: '/api/search/providers' })
    expect(result.statusCode).toBe(200)
    expect(result.json()).toEqual({ available: ['brave', 'serper'], default: 'auto' })
    expect(mocked.testAllProviders).not.toHaveBeenCalled()
    expect(mocked.testProvider).not.toHaveBeenCalled()
  } finally {
    await app.close()
  }
})
