import { Readable } from 'node:stream'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({
  selection: vi.fn(),
  createJob: vi.fn(),
  readJob: vi.fn(),
  advance: vi.fn(),
  capabilities: vi.fn(),
  listOutcomes: vi.fn(),
  exportStream: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    user?: { id: string }
  }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.tenantRole = 'user'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))
import { contactBulkRoutes } from './contact-bulk'
import { ContactBulkError } from '../services/contacts/bulk/service'
import { ContactSelectionError } from '../services/contacts/read/selection/snapshot'

async function app() {
  const server = Fastify()
  await server.register(contactBulkRoutes, {
    prefix: '/api/contacts',
    service: {
      createSelection: mock.selection,
      createJob: mock.createJob,
      readJob: mock.readJob,
      advance: mock.advance,
      capabilities: mock.capabilities,
      listOutcomes: mock.listOutcomes,
    } as never,
    exports: { stream: mock.exportStream } as never,
  })
  return server
}

describe('W04-A1 bulk/export route contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('W04-A1-T03 sends the authenticated principal and frozen selection request to Core', async () => {
    mock.selection.mockResolvedValue({ token: 'signed', target_count: 101 })
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/contacts/selections',
      payload: {
        request_key: 'selection-1',
        mode: 'entire_query',
        query: { record_domain: 'active' },
      },
    })
    expect(response.statusCode).toBe(201)
    expect(mock.selection).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: '00000000-0000-4000-8000-000000000001',
        user: { id: '00000000-0000-4000-8000-000000000002' },
      }),
      expect.objectContaining({ mode: 'entire_query', contactIds: undefined })
    )
    await server.close()
  })

  it('M1 answers a trash job with schema_pending while its database objects are missing', async () => {
    mock.createJob.mockRejectedValue(new ContactBulkError('schema_pending'))
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/contacts/bulk-jobs',
      payload: {
        request_key: 'job-1',
        selection_token: 'signed',
        operation: { kind: 'trash' },
      },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ error: 'schema_pending' })
    expect(mock.createJob).toHaveBeenCalledWith(expect.anything(), 'job-1', 'signed', {
      kind: 'trash',
    })
    await server.close()
  })

  it('still rejects an operation outside the contract before creating a job', async () => {
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/contacts/bulk-jobs',
      payload: {
        request_key: 'job-1',
        selection_token: 'signed',
        operation: { kind: 'purge' },
      },
    })
    expect(response.statusCode).toBe(400)
    expect(mock.createJob).not.toHaveBeenCalled()
    await server.close()
  })

  it('refuses a whole-view selection whose membership Core cannot establish', async () => {
    mock.selection.mockRejectedValue(new ContactSelectionError('unknown_membership'))
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/contacts/selections',
      payload: {
        request_key: 'selection-2',
        mode: 'entire_query',
        query: { record_domain: 'active', view: 'frequent' },
      },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ error: 'unknown_membership' })
    await server.close()
  })

  it('serves bulk capabilities and paged outcomes for the authenticated principal', async () => {
    mock.capabilities.mockResolvedValue({ operations: {}, schema: 'ready' })
    mock.listOutcomes.mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null })
    const server = await app()
    const capabilities = await server.inject({
      method: 'GET',
      url: '/api/contacts/bulk-capabilities',
    })
    expect(capabilities.statusCode).toBe(200)
    const jobId = '00000000-0000-4000-8000-000000000101'
    const after = '00000000-0000-4000-8000-000000000201'
    const outcomes = await server.inject({
      method: 'GET',
      url: `/api/contacts/bulk-jobs/${jobId}/outcomes?outcome=missing&outcome=forbidden&after=${after}&limit=25`,
    })
    expect(outcomes.statusCode).toBe(200)
    expect(mock.listOutcomes).toHaveBeenCalledWith(expect.anything(), jobId, {
      outcomes: ['missing', 'forbidden'],
      after,
      limit: 25,
    })
    const single = await server.inject({
      method: 'GET',
      url: `/api/contacts/bulk-jobs/${jobId}/outcomes?outcome=failed`,
    })
    expect(single.statusCode).toBe(200)
    expect(mock.listOutcomes).toHaveBeenLastCalledWith(expect.anything(), jobId, {
      outcomes: ['failed'],
      after: undefined,
      limit: 50,
    })
    const invalid = await server.inject({
      method: 'GET',
      url: `/api/contacts/bulk-jobs/${jobId}/outcomes?outcome=everything`,
    })
    expect(invalid.statusCode).toBe(400)
    await server.close()
  })

  it('W04-A1-T04 exports only after the scoped selection service authorizes the token', async () => {
    mock.exportStream.mockResolvedValue(Readable.from(['id,first_name\r\n']))
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/contacts/export',
      payload: {
        selection_token: 'signed',
        format: 'csv',
      },
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-disposition']).toContain('attachment; filename="contacts.csv"')
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(mock.exportStream).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: '00000000-0000-4000-8000-000000000001',
      }),
      'signed',
      'csv'
    )
    await server.close()
  })
})
