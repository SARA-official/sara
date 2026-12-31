import { describe, expect, it, vi } from 'vitest'
vi.mock('../../services/uconnector/UniversalConnectorHttpClient', () => ({
  UniversalConnectorHttpClient: class {},
  universalConnectorHttpClient: {},
}))
import { UniversalConnectorDiscoveryService } from '../../services/uconnector/UniversalConnectorDiscoveryService'

function createService(payload: any, contentType = 'application/json') {
  return new UniversalConnectorDiscoveryService({
    fetchUrl: async (url: string) => ({
      status: 200,
      ok: true,
      url,
      contentType,
      data: payload,
    }),
  } as any)
}

function createInspectableService(payload: any, calls: any[]) {
  return new UniversalConnectorDiscoveryService({
    fetchUrl: async (url: string, options: Record<string, unknown>) => {
      calls.push({ url, options })
      return {
        status: 200,
        ok: true,
        url,
        contentType: 'application/json',
        data: payload,
      }
    },
  } as any)
}

describe('UniversalConnectorDiscoveryService', () => {
  it('normalizes OpenAPI paths into resources', async () => {
    const service = createService({
      openapi: '3.0.0',
      info: {
        title: 'Example API',
        version: '1.0.0',
      },
      paths: {
        '/deals': {
          get: {
            tags: ['Deals'],
            operationId: 'listDeals',
            summary: 'List deals',
            parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
            responses: {
              '200': {
                description: 'OK',
              },
            },
          },
        },
        '/deals/{id}': {
          get: {
            tags: ['Deals'],
            operationId: 'getDeal',
            responses: {
              '200': {
                description: 'OK',
              },
            },
          },
        },
      },
    })

    const result = await service.discover({
      baseUrl: 'https://api.example.test',
      auth: { mode: 'bearer', apiKey: 'secret' },
      openapiUrl: 'https://api.example.test/openapi.json',
    })

    expect(result.status).toBe('completed')
    expect(result.resources).toHaveLength(1)
    expect(result.resources[0].resource_key).toBe('deals')
    expect(result.resources[0].operations_json).toHaveLength(2)
    expect(result.resources[0].sample_path).toBe('/deals')
    expect(result.resources[0].operations_json[0].schema_json?.parameters).toEqual([
      { name: 'limit', in: 'query', schema: { type: 'integer' } },
    ])
  })

  it('preserves OpenAPI security mechanics for protected-read verification', async () => {
    const service = createService({
      openapi: '3.0.0',
      info: { title: 'Protected API', version: '1.0.0' },
      components: {
        securitySchemes: {
          accountToken: { type: 'http', scheme: 'bearer' },
        },
      },
      security: [{ accountToken: [] }],
      paths: {
        '/invoices': {
          get: {
            tags: ['Invoices'],
            responses: {
              '200': { description: 'OK' },
              '401': { description: 'Authentication required' },
            },
          },
        },
      },
    })

    const result = await service.discover({
      baseUrl: 'https://api.example.test',
      auth: { mode: 'bearer', apiKey: 'secret' },
      openapiUrl: 'https://api.example.test/openapi.json',
    })

    expect(result.resources[0].operations_json[0].schema_json).toMatchObject({
      security: [{ accountToken: [] }],
      security_schemes: {
        accountToken: { type: 'http', scheme: 'bearer' },
      },
    })
  })

  it('normalizes YAML OpenAPI documents into resources', async () => {
    const service = createService(
      [
        'openapi: 3.0.3',
        'info:',
        '  title: YAML Fixture API',
        '  version: 1.0.0',
        'paths:',
        '  /deals:',
        '    get:',
        '      tags:',
        '        - Deals',
        '      operationId: listDeals',
        '      summary: List deals',
        '      responses:',
        "        '200':",
        '          description: OK',
      ].join('\n'),
      'text/yaml'
    )

    const result = await service.discover({
      baseUrl: 'https://api.example.test',
      auth: { mode: 'api_key_header', headerName: 'x-api-token', apiKey: 'secret' },
      openapiUrl: 'https://api.example.test/openapi.yaml',
    })

    expect(result.status).toBe('completed')
    expect(result.resources).toHaveLength(1)
    expect(result.resources[0].resource_key).toBe('deals')
    expect(result.resources[0].operations_json[0]).toMatchObject({
      method: 'GET',
      path: '/deals',
      operation_id: 'listDeals',
    })
  })

  it('normalizes Postman collections into resources', async () => {
    const service = createService({
      info: {
        name: 'Example Collection',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      item: [
        {
          name: 'List projects',
          request: {
            method: 'GET',
            url: {
              raw: 'https://api.example.test/projects',
              protocol: 'https',
              host: ['api', 'example', 'test'],
              path: ['projects'],
            },
          },
        },
        {
          name: 'Get project',
          request: {
            method: 'GET',
            url: {
              raw: 'https://api.example.test/projects/:id',
              protocol: 'https',
              host: ['api', 'example', 'test'],
              path: ['projects', ':id'],
            },
          },
        },
      ],
    })

    const result = await service.discover({
      baseUrl: 'https://api.example.test',
      auth: { mode: 'api_key_header', headerName: 'x-api-token', apiKey: 'secret' },
      postmanUrl: 'https://postman.example.test/collection.json',
    })

    expect(result.status).toBe('completed')
    expect(result.resources).toHaveLength(1)
    expect(result.resources[0].resource_key).toBe('projects')
    expect(result.resources[0].operations_json).toHaveLength(2)
  })

  it('passes static headers into OpenAPI fetches', async () => {
    const calls: any[] = []
    const service = createInspectableService(
      {
        openapi: '3.0.0',
        info: { title: 'Header API', version: '1.0.0' },
        paths: {
          '/records': {
            get: {
              tags: ['Records'],
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      },
      calls
    )

    await service.discover({
      baseUrl: 'https://api.example.test',
      auth: { mode: 'api_key_header', headerName: 'x-api-key', apiKey: 'secret' },
      headers: { DOLAPIENTITY: '1' },
      openapiUrl: 'https://api.example.test/openapi.json',
    })

    expect(calls[0].options.headers).toEqual({ DOLAPIENTITY: '1' })
  })

  it('falls back to raw OpenAPI document parsing when strict validation fails', async () => {
    const service = createService({
      swagger: '2.0',
      info: {
        title: 'Loose Swagger API',
        version: '1.0.0',
      },
      paths: {
        '/invoices': {
          get: {
            tags: ['Invoices'],
            operationId: 'listInvoices',
            parameters: [
              {
                name: 'limit',
                in: 'query',
                type: 'integer',
                defaultValue: 100,
              },
            ],
            responses: {
              '200': {
                description: 'OK',
              },
            },
          },
        },
      },
    })

    const result = await service.discover({
      baseUrl: 'https://api.example.test',
      auth: { mode: 'api_key_header', headerName: 'DOLAPIKEY', apiKey: 'secret' },
      openapiUrl: 'https://api.example.test/explorer/swagger.json',
    })

    expect(result.status).toBe('completed')
    expect(result.resources[0].resource_key).toBe('invoices')
    expect(result.resources[0].operations_json[0]).toMatchObject({
      method: 'GET',
      path: '/invoices',
      operation_id: 'listInvoices',
    })
    expect(result.result_json).toMatchObject({
      validation_mode: 'raw_document_fallback',
    })
    expect(String(result.result_json?.validation_error).length).toBeGreaterThan(0)
    expect(String(result.result_json?.validation_error).length).toBeLessThanOrEqual(500)
  })

  it('requires approval before HTML docs parsing', async () => {
    const service = createService({})

    const result = await service.discover({
      baseUrl: 'https://api.example.test',
      auth: { mode: 'bearer', apiKey: 'secret' },
      docsUrl: 'https://docs.example.test/api',
    })

    expect(result.status).toBe('needs_approval')
    expect(result.resources).toHaveLength(0)
  })

  it('keeps API credentials and static headers off unrelated documentation origins', async () => {
    for (const source of ['openapi', 'postman'] as const) {
      const calls: any[] = []
      const payload = source === 'openapi'
        ? { openapi: '3.0.0', info: { title: 'API', version: '1' }, paths: { '/Contact': { get: { responses: { 200: { description: 'OK' } } } } } }
        : { info: { name: 'API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ name: 'Contacts', request: { method: 'GET', url: 'https://my.sevdesk.de/Contact' } }] }
      const service = createInspectableService(payload, calls)
      await service.discover({
        baseUrl: 'https://my.sevdesk.de/api/v1',
        auth: { mode: 'api_key_header', headerName: 'Authorization', apiKey: 'fixture-secret' },
        headers: { 'X-Tenant': 'private-tenant-context' },
        [source === 'openapi' ? 'openapiUrl' : 'postmanUrl']: 'https://docs.other.test/spec.json',
      })
      expect(calls[0].options.auth).toBeUndefined()
      expect(calls[0].options.headers).toBeUndefined()
      expect(JSON.stringify(calls[0])).not.toContain('fixture-secret')
    }
  })

  it('rejects another providers specification before exposing its operations', async () => {
    const service = createService({
      openapi: '3.0.3', info: { title: 'MOCO', version: '1' },
      servers: [{ url: 'https://{account}.mocoapp.com/api/v1', variables: { account: { default: 'demo' } } }],
      paths: { '/invoices': { get: { responses: { 200: { description: 'OK' } } } } },
    })
    await expect(service.discover({
      baseUrl: 'https://my.sevdesk.de/api/v1', auth: { mode: 'bearer', apiKey: 'fixture-secret' },
      openapiUrl: 'https://docs.mocoapp.com/api/docs/v1.yaml',
    })).rejects.toThrow(/server does not match/)
    const own = await service.discover({
      baseUrl: 'https://customer.mocoapp.com/api/v1', auth: { mode: 'bearer', apiKey: 'fixture-secret' },
      openapiUrl: 'https://docs.mocoapp.com/api/docs/v1.yaml',
    })
    expect(own.resources[0].operations_json[0].path).toBe('/invoices')
  })

  it('matches path and port server variables while retaining their enum restrictions', async () => {
    const service = createService({
      openapi: '3.0.3', info: { title: 'Variable API', version: '1' },
      servers: [{ url: 'https://api.example.test:{port}/{version}', variables: {
        port: { default: '443', enum: ['443', '8443'] },
        version: { default: 'v1', enum: ['v1', 'v2'] },
      } }],
      paths: { '/Contact': { get: { responses: { 200: { description: 'OK' } } } } },
    })
    for (const baseUrl of ['https://api.example.test/v1', 'https://api.example.test:8443/v2']) {
      const result = await service.discover({ baseUrl, auth: { mode: 'bearer' }, openapiUrl: 'https://docs.example.test/openapi.yaml' })
      expect(result.status).toBe('completed')
    }
    for (const baseUrl of ['https://api.example.test:8999/v1', 'https://api.example.test:8443/v3', 'https://other.example.test/v1']) {
      await expect(service.discover({ baseUrl, auth: { mode: 'bearer' }, openapiUrl: 'https://docs.example.test/openapi.yaml' }))
        .rejects.toThrow(/server does not match/)
    }
  })

  it('inherits path parameters and applies operation overrides by name and location', async () => {
    const service = createService({
      openapi: '3.0.3', info: { title: 'Inherited parameters', version: '1' },
      components: { parameters: { scope: { name: 'scope', in: 'query', required: true, schema: { type: 'string' } } } },
      paths: { '/Contact': {
        parameters: [{ $ref: '#/components/parameters/scope' }, { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } }],
        get: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', default: 1 } }], responses: { 200: { description: 'OK' } } },
      } },
    })
    const result = await service.discover({ baseUrl: 'https://api.example.test', auth: { mode: 'bearer' }, openapiUrl: 'https://api.example.test/openapi.json' })
    expect(result.resources[0].operations_json[0].schema_json?.parameters).toEqual([
      { name: 'scope', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 1 } },
    ])
  })

  it('refuses external refs without running parser HTTP or file resolvers', async () => {
    for (const reference of ['file:///etc/passwd', 'http://127.0.0.1/private', './other.yaml#/parameters/id']) {
      const calls: any[] = []
      const service = createInspectableService({
        openapi: '3.0.0', info: { title: 'Ref fixture', version: '1' },
        paths: { '/Contact': { get: { parameters: [{ $ref: reference }], responses: { 200: { description: 'OK' } } } } },
      }, calls)
      await expect(service.discover({ baseUrl: 'https://api.example.test', auth: { mode: 'bearer' }, openapiUrl: 'https://api.example.test/openapi.json' })).rejects.toThrow(/bundled document/)
      expect(calls).toHaveLength(1)
    }
  })

  it('retains referenced required inputs on the raw-document validation fallback', async () => {
    const service = createService({
      openapi: '3.0.0', info: { title: 'Loose provider spec', version: '1' },
      components: { parameters: { tenant: { name: 'tenant', in: 'query', required: true, schema: { type: 'string' } } }, schemas: { Invalid: { type: 'object', required: [] } } },
      paths: { '/records': { parameters: [{ $ref: '#/components/parameters/tenant' }], get: { responses: { 200: { description: 'OK' } } } } },
    })
    const result = await service.discover({ baseUrl: 'https://api.example.test', auth: { mode: 'bearer' }, openapiUrl: 'https://api.example.test/openapi.json' })
    expect(result.result_json?.validation_mode).toBe('raw_document_fallback')
    expect(result.resources[0].operations_json[0].schema_json?.parameters).toEqual([{ name: 'tenant', in: 'query', required: true, schema: { type: 'string' } }])
  })

  it('keeps recursive local schemas JSON-serializable for resource persistence', async () => {
    const service = createService({
      openapi: '3.0.3', info: { title: 'Recursive schema', version: '1' },
      components: { schemas: { Node: { type: 'object', properties: { next: { $ref: '#/components/schemas/Node' } } } } },
      paths: { '/Node': { get: { responses: { 200: { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } } } } } } },
    })
    const result = await service.discover({ baseUrl: 'https://api.example.test', auth: { mode: 'bearer' }, openapiUrl: 'https://api.example.test/openapi.json' })
    expect(result.status).toBe('completed')
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  it('does not report discovery completion for HTTP errors, HTML or empty operation sets', async () => {
    const input = { baseUrl: 'https://api.example.test', auth: { mode: 'bearer' as const }, openapiUrl: 'https://api.example.test/openapi.json' }
    const denied = new UniversalConnectorDiscoveryService({ fetchUrl: async () => ({ ok: false, status: 401, data: { message: 'Denied' } }) } as any)
    expect(await denied.discover(input)).toMatchObject({ status: 'failed', resources: [], error_json: { status: 401 } })
    await expect(createService('<html>Sign in</html>', 'text/html').discover(input)).rejects.toThrow(/object|OpenAPI/)
    expect(await createService({ openapi: '3.0.0', info: { title: 'Empty', version: '1' }, paths: {} }).discover(input)).toMatchObject({ status: 'failed', resources: [] })
  })

  it('retains the first available GET sample when a tag begins with a write', async () => {
    const service = createService({ openapi: '3.0.0', info: { title: 'Order', version: '1' }, paths: {
      '/Contact': { post: { tags: ['Contact'], responses: { 200: { description: 'OK' } } }, get: { tags: ['Contact'], responses: { 200: { description: 'OK' } } } },
    } })
    const result = await service.discover({ baseUrl: 'https://api.example.test', auth: { mode: 'bearer' }, openapiUrl: 'https://api.example.test/openapi.json' })
    expect(result.resources[0].sample_path).toBe('/Contact')
  })

  it('adds reviewed Invoice parameters only from the exact official sevDesk source', async () => {
    const specification = {
      openapi: '3.0.0', info: { title: 'sevdesk API', version: '2.0.0', description: 'Documented query fields: limit offset countAll embed.' },
      servers: [{ url: 'https://my.sevdesk.de/api/v1' }],
      tags: [{ name: 'Invoice', description: 'Invoice query fields: fulltextSearch showAll.' }],
      paths: {
        '/Invoice': { get: { tags: ['Invoice'], parameters: [{ name: 'status', in: 'query', schema: { type: 'number' } }], responses: { 200: { description: 'OK' } } } },
        '/Contact': { get: { tags: ['Contact'], responses: { 200: { description: 'OK' } } } },
      },
    }
    for (const source of ['https://api.sevdesk.de/openapi.yaml', 'https://unreviewed.test/openapi.yaml']) {
      const result = await createService(specification).discover({ baseUrl: 'https://my.sevdesk.de/api/v1', auth: { mode: 'api_key_header', headerName: 'Authorization' }, openapiUrl: source })
      const parameters = result.resources.find((item) => item.resource_key === 'invoice')!.operations_json[0].schema_json!.parameters as any[]
      expect(parameters.map((item) => item.name)).toEqual(source.startsWith('https://api.sevdesk.de/')
        ? ['status', 'limit', 'offset', 'countAll', 'embed', 'showAll', 'fulltextSearch'] : ['status'])
      expect(result.resources.find((item) => item.resource_key === 'contact')!.operations_json[0].schema_json!.parameters).toEqual([])
      if (parameters.length > 1) expect(parameters[1]['x-sara-parameter-source']).toBe('https://api.sevdesk.de/openapi.yaml#/info/description')
    }
  })
})
