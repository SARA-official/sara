import { beforeAll, describe, expect, it, vi } from 'vitest'

const credentialStore = vi.hoisted(() => ({
  getTenantApiKey: vi.fn(async () => ({ apiKey: 'fixture-key' })),
}))
vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../ai-runtime/gateway', () => ({ AIModelGateway: class {} }))
vi.mock('../../ai-runtime/messages', () => ({ textBlock: (text: string) => ({ type: 'text', text }) }))
vi.mock('../../services/TenantApiKeyService', () => ({ tenantApiKeyService: credentialStore }))
vi.mock('../../services/uconnector/UniversalConnectorHttpClient', () => ({
  UniversalConnectorHttpClient: class {}, universalConnectorHttpClient: {},
}))
vi.mock('../../services/uconnector/UniversalConnectorService', () => ({
  UniversalConnectorService: class {}, universalConnectorService: {},
}))

let internals: typeof import('../../services/uconnector/UniversalConnectorSetupAssistantService').__uconnectorSetupAssistantTestInternals
let SetupService: typeof import('../../services/uconnector/UniversalConnectorSetupAssistantService').UniversalConnectorSetupAssistantService

function validRecipe() {
  return {
    schema: 'uconnector.recipe.v1',
    provider: {
      key: 'dolibarr',
      label: 'Dolibarr',
      confidence: 'high',
      evidence: ['OpenAPI title matched Dolibarr'],
    },
    auth: {
      mode: 'api_key_header',
      header_name: 'DOLAPIKEY',
      query_param_name: null,
      required_user_fields: ['base_url', 'api_key'],
    },
    static_headers: {
      DOLAPIENTITY: '1',
    },
    discovery: {
      openapi_url: null,
      postman_url: null,
      docs_url: 'https://erp.example.test/api/docs',
    },
    operation_policies: {
      read: 'allowed_after_connection_test',
      write: 'preview_and_human_approval_required',
      delete: 'exact_target_tool_broker_confirmation_and_coreengine_required',
    },
    resources: [
      {
        resource_key: 'deals',
        display_name: 'Deals',
        activation: {
          external_id_path: 'id',
          display_path: 'ref',
          object_type: 'uconnector.deals',
          operations: {
            list: {
              method: 'GET',
              path_template: '/deals',
              response_root_path: 'data',
            },
            get: {
              method: 'GET',
              path_template: '/deals/{id}',
            },
          },
          field_maps: [
            {
              field_key: 'ref',
              external_path: 'ref',
              value_type: 'string',
              direction: 'read',
            },
          ],
          sync_profile: {
            page_param: 'page',
            page_size_param: 'limit',
            page_size: 50,
            response_root_path: 'data',
            max_pages: 2,
          },
        },
      },
      {
        resource_key: 'contacts',
        display_name: 'Contacts',
        activation: {
          external_id_path: 'id',
          display_path: 'name',
          object_type: 'uconnector.contacts',
          operations: {
            list: {
              method: 'GET',
              path_template: '/contacts',
              response_root_path: 'items',
            },
          },
          field_maps: [
            {
              field_key: 'name',
              external_path: 'name',
              value_type: 'string',
              direction: 'read',
            },
          ],
          sync_profile: {
            page_param: 'page',
            page_size_param: 'limit',
            page_size: 25,
            response_root_path: 'items',
            max_pages: 1,
          },
        },
      },
    ],
  }
}

describe('uConnector setup assistant internals', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test'
    internals = (await import('../../services/uconnector/UniversalConnectorSetupAssistantService'))
      .__uconnectorSetupAssistantTestInternals
    SetupService = (await import('../../services/uconnector/UniversalConnectorSetupAssistantService')).UniversalConnectorSetupAssistantService
  })

  it('allows non-secret static headers and blocks credential headers', () => {
    expect(internals.sanitizeStaticHeaders({ DOLAPIENTITY: 1 })).toEqual({
      DOLAPIENTITY: '1',
    })
    expect(() => internals.sanitizeStaticHeaders({ Authorization: 'Bearer secret' })).toThrow(
      /not allowed/
    )
    expect(() => internals.sanitizeStaticHeaders({ DOLAPIKEY: 'secret' })).toThrow(/not allowed/)
  })

  it('summarizes response shapes without retaining raw payload values', () => {
    expect(
      internals.shapeSummary([
        {
          id: 1,
          email: 'customer@example.test',
          total_ttc: 123.45,
        },
      ])
    ).toEqual({
      type: 'array',
      length: 1,
      first_item_keys: ['id', 'email', 'total_ttc'],
    })
  })

  it('builds field maps for stable nested sample fields', () => {
    expect(
      internals.buildFieldMaps({
        id: 42,
        ref: 'INV-42',
        customer: {
          id: 7,
          name: 'Example GmbH',
        },
        totals: {
          total_ttc: '123.45',
        },
      })
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field_key: 'customer_name',
          external_path: 'customer.name',
          value_type: 'string',
        }),
        expect.objectContaining({
          field_key: 'totals_total_ttc',
          external_path: 'totals.total_ttc',
          value_type: 'currency',
        }),
      ])
    )
  })

  it('detects sync parameters from operation and resource schemas', () => {
    const operations = [
      {
        method: 'GET',
        path: '/invoices',
        schema_json: {
          parameters: [
            { name: 'page', in: 'query' },
            { name: 'limit', in: 'query' },
            { name: 'id', in: 'path' },
          ],
        },
      },
      {
        method: 'GET',
        path: '/payments?date_from=&date_to=',
      },
    ]

    expect(internals.firstParameterName(operations, ['page', 'p'])).toBe('page')
    expect(internals.firstParameterName(operations, ['limit', 'page_size'])).toBe('limit')
    expect(internals.firstParameterName(operations, ['id'])).toBeNull()
    expect(internals.firstParameterName(operations, ['date_from', 'from'])).toBe('date_from')
    expect(
      internals.firstParameterName(operations, ['per_page'], {
        query: [{ key: 'per_page' }],
      })
    ).toBe('per_page')
  })

  it('flags destructive and lifecycle write operations without flagging normal creates', () => {
    expect(
      internals.operationRisk('invoices', [
        { method: 'POST', path: '/invoices' },
        { method: 'POST', path: '/invoices/{id}/validate' },
        { method: 'DELETE', path: '/invoices/{id}' },
      ])
    ).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/invoices/{id}/validate',
        reason: expect.stringMatching(/manual review/),
      }),
      expect.objectContaining({
        method: 'DELETE',
        path: '/invoices/{id}',
        reason: expect.stringMatching(/exact-target Tool Broker proposal/),
      }),
    ])
  })

  it('detects providers from evidence while falling back to generic REST', () => {
    const dolibarr = internals.providerFromEvidence({
      baseUrl: 'https://erp.example.test/htdocs/api/index.php',
      sourceResult: {
        source_type: 'openapi',
        source_url: 'https://erp.example.test/htdocs/api/index.php/explorer/swagger.json',
        status: 'completed',
        resources: [],
        result_json: { title: 'Dolibarr REST API' },
      },
      authResult: {
        candidate: { mode: 'api_key_header', headerName: 'DOLAPIKEY', label: 'DOLAPIKEY' },
        test_path: '/users/info',
        status: 200,
        shape: { type: 'object' },
      },
    } as any)
    expect(dolibarr).toMatchObject({
      key: 'dolibarr',
      confidence: 'high',
    })

    const dolibarrRestler = internals.providerFromEvidence({
      baseUrl: 'https://erp.example.test/htdocs/api/index.php',
      sourceResult: {
        source_type: 'openapi',
        source_url: 'https://erp.example.test/htdocs/api/index.php/explorer/swagger.json',
        status: 'completed',
        resources: [],
        result_json: { title: 'Restler API Explorer' },
      },
      authResult: {
        candidate: { mode: 'api_key_header', headerName: 'DOLAPIKEY', label: 'DOLAPIKEY' },
        test_path: '/users/info',
        status: 200,
        shape: { type: 'object' },
      },
    } as any)
    expect(dolibarrRestler).toMatchObject({
      key: 'dolibarr',
      label: 'Dolibarr ERP CRM',
      confidence: 'high',
    })

    const generic = internals.providerFromEvidence({
      baseUrl: 'https://api.example.test/v1',
      sourceResult: {
        source_type: 'manual',
        source_url: null,
        status: 'failed',
        resources: [],
        result_json: {},
      },
      authResult: {
        candidate: { mode: 'bearer', label: 'Bearer' },
        test_path: '/status',
        status: 200,
        shape: { type: 'object' },
      },
    } as any)
    expect(generic.key).toMatch(/^generic_/)
  })

  it('normalizes Dolibarr setup inputs into API-ready defaults', () => {
    const defaults = internals.buildSetupConnectionDefaults({
      display_name: 'Dolibarr',
      base_url: 'https://erp.example.test/htdocs',
      api_key: 'secret',
      target_use_case: 'read invoices',
    })

    expect(defaults).toEqual({
      baseUrl: 'https://erp.example.test/htdocs/api/index.php',
      authHeaderName: 'DOLAPIKEY',
      authMode: 'api_key_header',
      authQueryParamName: null,
      authValueTemplate: null,
      openapiUrl: 'https://erp.example.test/htdocs/api/index.php/explorer/swagger.json',
      postmanUrl: null,
      docsUrl: null,
      providerHint: 'dolibarr',
    })
  })

  it('keeps nullable setup JSON fields as SQL NULL instead of JSON null', () => {
    expect(internals.nullableJsonb(null)).toBeNull()
    expect(internals.nullableJsonb(undefined)).toBeNull()
    expect(internals.nullableJsonb({ message: 'failed' })).not.toBeNull()
  })

  it('keeps generic setup inputs generic', () => {
    const defaults = internals.buildSetupConnectionDefaults({
      display_name: 'Custom API',
      base_url: 'https://api.example.test/v1',
      api_key: 'secret',
      openapi_url: 'https://api.example.test/openapi.json',
    })

    expect(defaults).toEqual({
      baseUrl: 'https://api.example.test/v1',
      authHeaderName: 'x-api-key',
      authMode: 'api_key_header',
      authQueryParamName: null,
      authValueTemplate: null,
      openapiUrl: 'https://api.example.test/openapi.json',
      postmanUrl: null,
      docsUrl: null,
      providerHint: null,
    })
  })

  it('validates and normalizes secret-free imported recipes', () => {
    const recipe = internals.validateImportedRecipe(validRecipe())

    expect(recipe).toMatchObject({
      schema: 'uconnector.recipe.v1',
      provider: {
        key: 'dolibarr',
        label: 'Dolibarr',
      },
      auth: {
        mode: 'api_key_header',
        header_name: 'DOLAPIKEY',
      },
      static_headers: {
        DOLAPIENTITY: '1',
      },
    })
    expect(recipe.resources.map((resource) => resource.resource_key)).toEqual(['deals', 'contacts'])
  })

  it('accepts only exact-target DELETE bindings in imported recipes', () => {
    const recipe: any = validRecipe()
    recipe.resources[0]!.activation.operations.delete = {
      method: 'DELETE',
      path_template: '/deals/{id}',
    }

    const imported = internals.validateImportedRecipe(recipe)
    expect(imported.resources[0]!.activation.operations.delete).toEqual({
      method: 'DELETE',
      path_template: '/deals/{id}',
      response_root_path: null,
    })

    recipe.resources[0]!.activation.operations.delete = {
      method: 'POST',
      path_template: '/deals/{id}',
    }
    expect(() => internals.validateImportedRecipe(recipe)).toThrow(/incompatible with POST/)

    recipe.resources[0]!.activation.operations.delete = {
      method: 'DELETE',
      path_template: '/deals',
    }
    expect(() => internals.validateImportedRecipe(recipe)).toThrow(/exact target path parameter/)
  })

  it('rejects imported recipes with secret-bearing fields or headers', () => {
    expect(() =>
      internals.validateImportedRecipe({
        ...validRecipe(),
        api_key: 'should-not-be-in-recipe',
      })
    ).toThrow(/secret-bearing field/)

    expect(() =>
      internals.validateImportedRecipe({
        ...validRecipe(),
        static_headers: {
          Authorization: 'Bearer abcdefghijklmnop',
        },
      })
    ).toThrow(/secret/)

    expect(() =>
      internals.validateImportedRecipe({
        ...validRecipe(),
        static_headers: {
          'X-Entity': { nested: true },
        },
      })
    ).toThrow(/string, number, or boolean/)
  })

  it('rejects imported recipes with the wrong schema', () => {
    expect(() =>
      internals.validateImportedRecipe({
        ...validRecipe(),
        schema: 'uconnector.recipe.v2',
      })
    ).toThrow(/uconnector\.recipe\.v1/)
  })

  it('builds a selected-resource import plan without applying unselected resources', () => {
    const plan = internals.buildRecipeImportPlan({
      recipe: validRecipe(),
      display_name: 'Imported Dolibarr',
      apply_resource_keys: ['contacts'],
    })
    const repeated = internals.buildRecipeImportPlan({
      recipe: validRecipe(),
      display_name: 'Imported Dolibarr',
      apply_resource_keys: ['contacts'],
    })

    expect(plan.recipe_key).toBe(repeated.recipe_key)
    expect(plan.selected_resource_keys).toEqual(['contacts'])
    expect(plan.recipe.resources.map((resource) => resource.resource_key)).toEqual(['contacts'])
    expect(plan.recipe.static_headers).toEqual({ DOLAPIENTITY: '1' })
    expect(plan.preview).toMatchObject({
      display_name: 'Imported Dolibarr',
      resource_count: 1,
      selected_resource_keys: ['contacts'],
      static_header_names: ['DOLAPIENTITY'],
    })
  })

  it('imports all recipe resources by default and rejects an empty explicit selection', () => {
    const plan = internals.buildRecipeImportPlan({
      recipe: validRecipe(),
      display_name: 'Imported Dolibarr',
      apply_resource_keys: null,
    })

    expect(plan.selected_resource_keys).toEqual(['deals', 'contacts'])
    expect(() =>
      internals.buildRecipeImportPlan({
        recipe: validRecipe(),
        display_name: 'Imported Dolibarr',
        apply_resource_keys: [],
      })
    ).toThrow(/At least one recipe resource/)
  })

  it('preserves explicit auth transport instead of forcing a generic header', () => {
    expect(internals.buildSetupConnectionDefaults({
      display_name: 'sevDesk', base_url: 'https://my.sevdesk.de/api/v1',
      auth_mode: 'api_key_header', auth_header_name: 'Authorization', auth_value_template: '{api_key}',
    })).toMatchObject({ authMode: 'api_key_header', authHeaderName: 'Authorization', authValueTemplate: '{api_key}' })
    expect(internals.buildSetupConnectionDefaults({
      display_name: 'Custom', base_url: 'https://api.example.test', auth_mode: 'api_key_query', auth_query_param_name: 'access_key',
    })).toMatchObject({ authMode: 'api_key_query', authHeaderName: null, authQueryParamName: 'access_key' })
  })

  it('retains all fields including the sevDesk objects root', () => {
    expect(internals.responseRootCandidate({ objects: [{ id: '1', objectName: 'Invoice' }] })).toBe('objects')
    const sample = Object.fromEntries(Array.from({ length: 90 }, (_, index) => [`field${index}`, index]))
    expect(internals.buildFieldMaps(sample)).toHaveLength(90)
    const recipe: any = validRecipe()
    recipe.resources[0].activation.field_maps = Array.from({ length: 130 }, (_, index) => ({ field_key: `field${index}`, external_path: `field${index}`, value_type: 'string', direction: 'read' }))
    expect(internals.validateImportedRecipe(recipe).resources[0].activation.field_maps).toHaveLength(130)
  })

  it('round-trips auth templates without accepting embedded credentials', () => {
    const recipe: any = validRecipe()
    recipe.auth.value_template = 'Token token={api_key}'
    expect(internals.validateImportedRecipe(recipe).auth.value_template).toBe('Token token={api_key}')
    recipe.auth.value_template = 'literal-without-placeholder'
    expect(() => internals.validateImportedRecipe(recipe)).toThrow(/must contain/)
    recipe.auth.value_template = 'Bearer abcdefghijklmnop'
    expect(() => internals.validateImportedRecipe(recipe)).toThrow(/secret/)
  })

  function fixture() {
    const connection: any = {
      id: 'connection', credential_api_key_id: 'credential', base_url: 'https://my.sevdesk.de/api/v1',
      auth_mode: 'api_key_header', auth_header_name: 'Authorization', auth_query_param_name: null, auth_value_template: null,
      auth_state: 'unverified', openapi_url: 'https://api.sevdesk.de/openapi.yaml', postman_url: null, docs_url: 'https://api.sevdesk.de/', metadata_json: {},
    }
    const run: any = { id: 'setup', connection_id: connection.id, status: 'draft', trace_json: [] }
    const resource: any = {
      discovery_run_id: 'discovery', resource_key: 'invoice', display_name: 'Invoice', source_type: 'openapi', sample_path: '/Invoice',
      operations_json: [{ method: 'GET', path: '/Invoice', schema_json: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }] } }], schema_json: {},
    }
    const connector: any = {
      getConnection: vi.fn(async () => connection),
      assertConnectionManagementActor: vi.fn(async () => {}),
      updateConnection: vi.fn(async (_tenant, _actor, _id, patch) => Object.assign(connection, patch)),
      discoverConnection: vi.fn(async () => ({ run_id: 'discovery', status: 'completed', source_type: 'openapi', source_url: connection.openapi_url, resource_count: 1, result_json: { title: 'sevdesk API', version: '2.0.0' } })),
      listResources: vi.fn(async () => [resource]),
      testConnection: vi.fn(async () => { connection.auth_state = 'verified'; return { ok: true, probe: { path: '/Invoice', authenticated_status: 200 } } }),
      activateResource: vi.fn(async () => ({})),
    }
    const http: any = {
      fetchUrl: vi.fn(async () => ({ ok: true, status: 200, data: 'openapi: 3.0.0\ninfo: {title: sevdesk API, version: 2.0.0}\npaths: {}' })),
      fetchPath: vi.fn(async () => ({ ok: true, status: 200, contentType: 'application/json', data: { objects: [{ id: '42', invoiceNumber: 'RE-42' }] } })),
    }
    const gateway: any = { generate: vi.fn(async () => ({ final_text: '{}' })) }
    const service: any = new SetupService({} as any, connector, http, gateway)
    service.getSetupRunRow = vi.fn(async () => run)
    service.updateSetupRun = vi.fn(async (_tenant, _id, patch) => Object.assign(run, patch))
    service.getSetupRun = vi.fn(async () => run)
    return { service, connector, http, gateway, connection, resource, run }
  }

  it('uses one canonical structured discovery result and keeps the actual provider title', async () => {
    const { service, connector, http } = fixture()
    const result = await service.runSetupRun('tenant', 'actor', 'setup')
    expect(connector.discoverConnection).toHaveBeenCalledTimes(1)
    expect(http.fetchUrl).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'completed', stage: 'proposal_ready', detected_provider_label: 'sevdesk API' })
    expect(result.proposal_json.resources[0]).toMatchObject({ discovery_run_id: 'discovery', activation: { external_id_path: 'id', operations: { list: { path_template: '/Invoice', response_root_path: 'objects' } } } })
  })

  it('recognizes YAML when discovering an automatic OpenAPI location', async () => {
    const { service, http } = fixture()
    http.fetchPath.mockResolvedValue({ ok: true, status: 200, data: 'openapi: 3.0.0\ninfo: {title: YAML API, version: 1.0.0}\npaths: {}' })
    const result = await service.findOpenApiUrl('https://api.example.test/v1', { mode: 'bearer' }, {})
    expect(result).toMatchObject({ title: 'YAML API', version: '1.0.0' })
  })

  it('keeps needs-approval discovery as a draft without an installable proposal', async () => {
    const { service, connection, gateway } = fixture()
    connection.openapi_url = null
    service.detectAuth = vi.fn(async () => ({ candidate: { mode: 'api_key_header', headerName: 'Authorization' }, test_path: '/me', status: 200, shape: {} }))
    service.discoverSources = vi.fn(async () => ({ source_type: 'html_docs', source_url: connection.docs_url, status: 'needs_approval', resources: [], result_json: {} }))
    const result = await service.runSetupRun('tenant', 'actor', 'setup')
    expect(result).toMatchObject({ status: 'draft', stage: 'source_approval_required', proposal_json: null })
    expect(gateway.generate).not.toHaveBeenCalled()
  })

  it('does not verify or complete setup after failed structured discovery', async () => {
    const { service, connector, run } = fixture()
    connector.discoverConnection.mockResolvedValue({ run_id: 'discovery', status: 'failed', resource_count: 0, result_json: {} })
    await expect(service.runSetupRun('tenant', 'actor', 'setup')).rejects.toThrow(/Structured discovery/)
    expect(connector.testConnection).not.toHaveBeenCalled()
    expect(run).toMatchObject({ status: 'failed', proposal_json: null })
  })

  it('does not treat an anonymous 500 as proof that credentials work', async () => {
    const { service, http } = fixture()
    service.authCandidates = vi.fn(() => [{ mode: 'api_key_header', headerName: 'Authorization', valueTemplate: 'Token {api_key}', label: 'configured' }])
    service.safeTestPaths = vi.fn(() => ['/Contact'])
    http.fetchPath.mockResolvedValueOnce({ ok: true, status: 200, data: [] }).mockResolvedValueOnce({ ok: false, status: 500, data: {} })
    await expect(service.detectAuth('https://api.example.test', 'fixture-key', {})).rejects.toThrow(/No supported auth transport/)
    expect(http.fetchPath.mock.calls[0][2].auth.valueTemplate).toBe('Token {api_key}')
    http.fetchPath.mockResolvedValueOnce({ ok: true, status: 200, data: [] }).mockResolvedValueOnce({ ok: false, status: 401, data: {} })
    expect(await service.detectAuth('https://api.example.test', 'fixture-key', {})).toMatchObject({ status: 200, test_path: '/Contact' })
  })

  it('probes the canonical list read and never interprets an error envelope as a sample', async () => {
    const { service, http, resource } = fixture()
    resource.operations_json.unshift({ method: 'GET', path: '/Invoice/{id}/sendBy', operation_id: 'sendInvoice' })
    const proposal = service.proposalFromResourceLike(resource, null, null)
    http.fetchPath.mockResolvedValue({ ok: false, status: 400, data: { objects: [{ error: 'Invalid request' }] } })
    const result = await service.probeResource('https://my.sevdesk.de/api/v1', proposal, { mode: 'bearer' }, {})
    expect(http.fetchPath.mock.calls[0][1]).toBe('/Invoice?limit=1')
    expect(result.validation).toMatchObject({ probe_status: 'failed', status: 400 })
    expect(result.activation.field_maps.some((item: any) => item.field_key === 'error')).toBe(false)
  })

  it('retains every proposal resource and passes every resource to the model', async () => {
    const { service, gateway, resource } = fixture()
    service.probeResource = vi.fn(async (_base, proposal) => proposal)
    const resources = Array.from({ length: 85 }, (_, index) => ({ ...resource, resource_key: `resource${index}` }))
    const proposal = await service.buildProposal({ tenantId: 'tenant', actorId: 'actor', setupRunId: 'setup', connectionId: 'connection', baseUrl: 'https://my.sevdesk.de/api/v1', authResult: { candidate: { mode: 'api_key_header', headerName: 'Authorization' }, test_path: '/Invoice', status: 200, shape: {} }, sourceResult: { source_type: 'openapi', source_url: 'https://api.sevdesk.de/openapi.yaml', status: 'completed', resources, result_json: { title: 'sevdesk API' } }, staticHeaders: {}, credentialApiKey: 'fixture-key', trace: [] })
    expect(proposal.resources).toHaveLength(85)
    const modelInput = JSON.parse(gateway.generate.mock.calls[0][0].messages[1].content[0].text)
    expect(modelInput.resources).toHaveLength(85)
  })

  it('rejects empty explicit apply selection and stale proposal state before activation', async () => {
    const { service, connector, run, resource } = fixture()
    run.status = 'completed'
    run.proposal_json = { schema: 'uconnector.setup_proposal.v1', resources: [service.proposalFromResourceLike(resource, null, null)] }
    await expect(service.applySetupRun('tenant', 'actor', 'setup', { selected_resource_keys: [] })).rejects.toThrow(/Select at least one/)
    run.status = 'failed'
    await expect(service.applySetupRun('tenant', 'actor', 'setup')).rejects.toThrow(/installable proposal/)
    expect(connector.activateResource).not.toHaveBeenCalled()
  })

  it('reuses the stored credential, configured transport and static headers during intake', async () => {
    const { service, connector, connection } = fixture()
    connection.auth_value_template = 'Token {api_key}'
    connection.metadata_json = { static_headers_json: { DOLAPIENTITY: '2' } }
    const row = { id: 'created', connection_id: connection.id, trace_json: [] }
    const builder: any = { values: vi.fn(() => builder), returningAll: () => builder, executeTakeFirstOrThrow: async () => row }
    service.db = { insertInto: () => builder }
    await service.createSetupRun('tenant', 'actor', { connection_id: connection.id, display_name: 'sevDesk', base_url: connection.base_url })
    expect(connector.updateConnection.mock.calls[0][3]).toMatchObject({ api_key: null, auth_mode: 'api_key_header', auth_header_name: 'Authorization', auth_value_template: 'Token {api_key}', static_headers_json: { DOLAPIENTITY: '2' } })
    await expect(service.createSetupRun('tenant', 'actor', { display_name: 'New', base_url: 'https://api.example.test' })).rejects.toThrow(/API key is required/)
  })
})
