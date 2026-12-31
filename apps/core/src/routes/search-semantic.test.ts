import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { semanticSearchRoutes } from './search-semantic'

const { retrieve } = vi.hoisted(() => ({ retrieve: vi.fn() }))
vi.mock('../services/KnowledgeRetrievalService', () => ({
  getKnowledgeRetrievalService: () => ({ retrieve }),
}))
vi.mock('../services/KnowledgeFragmentService', () => ({ getKnowledgeFragmentService: vi.fn() }))
vi.mock('../services/LegacyKnowledgeFragmentCompatibilityService', () => ({
  getLegacyKnowledgeFragmentCompatibilityService: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.headers.authorization) return reply.code(401).send({ error: 'Unauthorized' })
    request.user = { id: 'owner-user', tenant_id: 'verified-owner-tenant' }
  },
}))

let app: ReturnType<typeof Fastify>
let logs: string[]
beforeEach(async () => {
  retrieve.mockReset()
  logs = []
  app = Fastify({ logger: { stream: { write: (line: string) => { logs.push(line) } } } })
  await app.register(semanticSearchRoutes)
})
afterEach(async () => { await app.close() })

describe('semantic search failures', () => {
  it('logs error class and message with request provenance while redacting credentials', async () => {
    retrieve.mockRejectedValue(new TypeError('Provider unavailable api_key=synthetic-secret-value'))
    const response = await app.inject({
      url: '/api/search/semantic?query=Ormavo&limit=20&threshold=0.7',
      headers: { authorization: 'test-session' },
    })
    expect(response.statusCode).toBe(500)
    const log = logs.map(line => JSON.parse(line)).find(row => row.msg === 'Semantic search request failed')
    expect(log).toMatchObject({ error: { name: 'TypeError', message: 'Provider unavailable api_key=[redacted]' } })
    expect(log.reqId).toBeTruthy()
    expect(logs.join('')).not.toContain('synthetic-secret-value')
    expect(response.body).not.toContain('synthetic-secret-value')
  })

  it('reports request-bound numeric phase timings without changing results', async () => {
    retrieve.mockImplementation(async (input) => {
      Object.assign(input.stageTimingsMs, { mailbox: 10, lexical: 1200, vector: 5, legacy: 20, trace: 30 })
      return { traceId: 'trace-test', results: [] }
    })
    const response = await app.inject({ url: '/api/search/semantic?query=Ormavo',
      headers: { authorization: 'test-session' } })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ results: [], total: 0 })
    expect(response.headers['server-timing']).toContain('semantic_lexical;dur=1200')
    expect(response.headers['server-timing']).not.toContain('Ormavo')
    const logged = logs.map(line => JSON.parse(line)).find(row => row.msg === 'Semantic search completed')
    expect(logged.reqId).toBeTruthy()
    expect(logged.stageTimingsMs).toMatchObject({ mailbox: 10, lexical: 1200, vector: 5, legacy: 20, trace: 30 })
  })

  it('keeps search authenticated and forwards only verified tenant scope', async () => {
    const denied = await app.inject('/api/search/semantic?query=Ormavo')
    expect(denied.statusCode).toBe(401)
    expect(retrieve).not.toHaveBeenCalled()
    retrieve.mockResolvedValue({ traceId: 'trace-test', results: [] })
    const allowed = await app.inject({
      url: '/api/search/semantic?query=Ormavo&tenant_id=foreign-tenant',
      headers: { authorization: 'test-session' },
    })
    expect(allowed.statusCode).toBe(200)
    expect(retrieve).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'verified-owner-tenant', userId: 'owner-user', query: 'Ormavo',
    }))
  })
})
