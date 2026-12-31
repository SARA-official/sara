import { describe, expect, it, vi } from 'vitest'
import type { ConnectorContext, ReadBinding } from '../contracts'
import type {
  CompiledConnectorDealUpdateDefinition,
  CompiledConnectorDefinition,
} from '../ConnectorDefinitionCompiler'
import {
  GenericHttpAdapter,
  type AuthorizedGenericHttpDealUpdateResolver,
  type AuthorizedGenericHttpReadResolver,
  type GenericHttpDealUpdateBinding,
} from './GenericHttpAdapter'
import { UniversalConnectorHttpClient } from '../../services/uconnector/UniversalConnectorHttpClient'
import { hashToolBrokerWriteValue } from '../../toolbroker/writes/contracts'
import hubspotManifest from '../definitions/hubspot.json'
import {
  compilePublishedConnectorDefinition,
  connectorDefinitionContentHash,
  parseConnectorDefinition,
} from '../ConnectorDefinitionCompiler'

const context: ConnectorContext = {
  tenant_id: 'tenant-1',
  principal: { kind: 'human', id: 'user-1', on_behalf_of_user_id: null },
  hat_id: null,
  trace_id: 'trace-1',
  server_run_lineage_id: null,
}

const binding: ReadBinding = {
  connection_id: 'connection-1',
  capability_id: 'crm.contact.search',
  capability_version: '1.0.0',
  definition_id: 'definition-1',
  definition_hash: 'a'.repeat(64),
  operation_key: 'customer.list',
  adapter_id: 'semantic.crm.contacts',
  adapter_version: '1.0.0',
  config_revision: 3,
  credential_revision: 4,
}

const compiledDefinition: CompiledConnectorDefinition = {
  revision: {
    id: 'definition-1',
    owner_scope: 'tenant',
    tenant_id: 'tenant-1',
    connector_key: 'custom.acme-erp',
    version: '1.0.0',
    content_hash: 'a'.repeat(64),
  },
  auth_profiles: [{ kind: 'bearer' }],
  require_https: true,
  operations: {
    'customer.list': {
      key: 'customer.list',
      method: 'GET',
      path: '/api/customers',
      path_parameters: [],
      query_parameters: ['cursor', 'limit'],
      response_root_path: 'data',
      pagination: {
        kind: 'cursor',
        request_parameter: 'cursor',
        response_cursor_path: 'next_cursor',
        terminal_when: 'cursor_is_null',
      },
      bindings: [
        {
          capability_id: 'crm.contact.search',
          capability_version: '1.0.0',
          normalized_schema: 'crm.contact.v1',
          adapter_id: 'semantic.crm.contacts',
          adapter_version: '1.0.0',
          adapter_manifest_hash: 'b'.repeat(64),
          operation: 'customer.list',
          field_maps: [{ field_key: 'external_id', external_path: 'id', value_type: 'string' }],
          filter_strategy: 'scan_authorized_pages_then_filter',
          unsupported_filters: 'surface_as_unsupported',
        },
      ],
    },
    'customer.get': {
      key: 'customer.get',
      method: 'GET',
      path: '/api/customers/{id}',
      path_parameters: ['id'],
      query_parameters: [],
      response_root_path: 'data',
      pagination: { kind: 'none' },
      bindings: [
        {
          capability_id: 'crm.contact.read',
          capability_version: '1.0.0',
          normalized_schema: 'crm.contact.v1',
          adapter_id: 'semantic.crm.contacts',
          adapter_version: '1.0.0',
          adapter_manifest_hash: 'b'.repeat(64),
          operation: 'customer.get',
          field_maps: [{ field_key: 'external_id', external_path: 'id', value_type: 'string' }],
          filter_strategy: undefined,
          unsupported_filters: undefined,
        },
      ],
    },
  },
}

function makeAdapter(
  responseBody: unknown,
  pagination = compiledDefinition.operations['customer.list']!.pagination
) {
  const fetch = vi.fn(
    async (_url: URL, _init: any) =>
      new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
  )
  const http = new UniversalConnectorHttpClient(
    async () => [{ address: '93.184.216.34', family: 4 }],
    fetch as any
  )
  const resolver: AuthorizedGenericHttpReadResolver = {
    resolveRead: async () => ({
      connection: {
        id: 'connection-1',
        tenantId: 'tenant-1',
        connectorKey: 'custom.acme-erp',
        definitionRevisionId: 'definition-1',
        baseOrigin: 'https://api.example.test',
        configRevision: 3,
        credentialRevision: 4,
      },
      compiledDefinition: {
        ...compiledDefinition,
        operations: {
          ...compiledDefinition.operations,
          'customer.list': {
            ...compiledDefinition.operations['customer.list']!,
            query_parameters:
              pagination.kind === 'cursor'
                ? [
                    ...compiledDefinition.operations['customer.list']!.query_parameters.filter(
                      (name) => name !== 'cursor'
                    ),
                    pagination.request_parameter,
                  ]
                : compiledDefinition.operations['customer.list']!.query_parameters,
            pagination,
          },
        },
      },
      auth: { mode: 'bearer', apiKey: 'fake-read-token' },
    }),
  }
  return { adapter: new GenericHttpAdapter(resolver, http), fetch }
}

function makeInput(overrides: Partial<Parameters<GenericHttpAdapter['executeRead']>[0]> = {}) {
  return {
    context,
    binding,
    parameters: { limit: 25 },
    cursor: null,
    ...overrides,
  }
}

function makeDealUpdateHarness(
  options: {
    record?: Record<string, unknown>
    preimage?: boolean
    getStatus?: number
  } = {}
) {
  const record = options.record ?? {
    id: 'deal-42',
    title: 'Ava renewal',
    status: 'open',
    value: 1250,
    currency: 'EUR',
  }
  const preparedRecord = {
    id: 'deal-42',
    title: 'Ava renewal',
    status: 'open',
    value: 1250,
    currency: 'EUR',
  }
  const observedAt = '2026-10-08T12:00:00.000Z'
  const dealBinding: GenericHttpDealUpdateBinding = {
    connection_id: 'canonical-1',
    legacy_connection_id: 'legacy-1',
    capability: { id: 'crm.deal.update', version: '1.0.0' },
    definition: { id: 'definition-1', hash: 'a'.repeat(64) },
    adapter: {
      id: 'connector.http.deal-status-update',
      version: '1.0.0',
      manifest_hash: 'b'.repeat(64),
    },
    operation_key: 'deal.update',
    external_target: { resource_key: 'deal', external_id: 'deal-42' },
    config_revision: 3,
    credential_revision: 4,
    auth_verified_revision: 4,
    auth_config_fingerprint: 'c'.repeat(64),
    write_authorization_revision: 2,
    parameters: { status: 'won' },
    ...(options.preimage === false
      ? {}
      : {
          preimage: {
            values: { status: 'open' as const },
            remote_hash: hashToolBrokerWriteValue(preparedRecord),
            observed_at: observedAt,
          },
        }),
  }
  const dealDefinition: CompiledConnectorDealUpdateDefinition = {
    revision: {
      id: 'definition-1',
      owner_scope: 'tenant',
      tenant_id: 'tenant-1',
      connector_key: 'pipedrive',
      version: '1.0.0',
      content_hash: 'a'.repeat(64),
    },
    auth_profiles: [{ kind: 'oauth2', provider_profile: 'pipedrive' }],
    require_https: true,
    operations: {
      'deal.get': {
        key: 'deal.get',
        method: 'GET',
        path: '/api/v2/deals/{id}',
        path_parameters: ['id'],
        query_parameters: [],
        response_root_path: 'data',
        pagination: { kind: 'none' },
        bindings: [
          {
            capability_id: 'crm.deal.read',
            capability_version: '1.0.0',
            normalized_schema: 'crm.deal.v1',
            adapter_id: 'pipedrive.crm.deal.read',
            adapter_version: '1.0.0',
            adapter_manifest_hash: 'd'.repeat(64),
            operation: 'deal.get',
            field_maps: [
              { field_key: 'external_id', external_path: 'id', value_type: 'string' },
              { field_key: 'status', external_path: 'status', value_type: 'string' },
            ],
          },
        ],
      },
    },
    write_operations: {
      'deal.update': {
        key: 'deal.update',
        effect: 'write',
        role: 'update',
        method: 'PATCH',
        path: '/api/v2/deals/{id}',
        path_parameters: ['id'],
        target: { resource_key: 'deal', path_parameter: 'id' },
        body_fields: [
          {
            canonical_field: 'status',
            body_field: 'status',
            value_type: 'enum',
            allowed_values: ['open', 'won', 'lost'],
          },
        ],
        bindings: [
          {
            capability_id: 'crm.deal.update',
            capability_version: '1.0.0',
            normalized_schema: 'crm.deal.v1',
            adapter_id: 'connector.http.deal-status-update',
            adapter_version: '1.0.0',
            adapter_manifest_hash: 'b'.repeat(64),
            operation: 'deal.update',
          },
        ],
      },
    },
  }
  const connection = {
    id: 'canonical-1',
    tenantId: 'tenant-1',
    connectorKey: 'pipedrive',
    definitionRevisionId: 'definition-1',
    baseOrigin: 'https://api.pipedrive.test',
    configRevision: 3,
    credentialRevision: 4,
  }
  const persistedBinding = structuredClone(dealBinding)
  const writeResolver: AuthorizedGenericHttpDealUpdateResolver = {
    resolveDealUpdate: async () => ({
      connection,
      legacyConnectionId: 'legacy-1',
      compiledDefinition: dealDefinition,
      persistedBinding,
      authVerifiedRevision: 4,
      authConfigFingerprint: 'c'.repeat(64),
      writeAuthorizationRevision: 2,
      auth: { mode: 'bearer', apiKey: 'fixture-only-token' },
    }),
  }
  const fetchUrl = vi.fn(async (url: string, init: any) => {
    if (init.method === 'PATCH') {
      return {
        status: 200,
        ok: true,
        url,
        bodyBytes: 0,
        data: { success: true, data: { id: 'deal-42', status: 'won' } },
      }
    }
    return {
      status: options.getStatus ?? 200,
      ok: (options.getStatus ?? 200) >= 200 && (options.getStatus ?? 200) < 300,
      url,
      bodyBytes: 0,
      data: { success: true, data: record },
    }
  })
  const http = { fetchUrl } as unknown as UniversalConnectorHttpClient
  const adapter = new GenericHttpAdapter(
    { resolveRead: vi.fn() },
    http,
    writeResolver
  )
  return {
    adapter,
    binding: dealBinding,
    fetchUrl,
    record,
    persistedBinding,
  }
}

describe('GenericHttpAdapter', () => {
  it('reads the full Deal preimage, then dispatches one exact status PATCH', async () => {
    const { adapter, binding, fetchUrl, record, persistedBinding } = makeDealUpdateHarness()
    const preimage = await adapter.readDealStatusPreimage({ context, binding })

    expect(preimage).toEqual({
      values: { status: 'open' },
      remote_hash: hashToolBrokerWriteValue(record),
      observed_at: expect.any(String),
    })
    expect(fetchUrl).toHaveBeenCalledOnce()
    expect(fetchUrl.mock.calls[0]?.[0]).toBe('https://api.pipedrive.test/api/v2/deals/deal-42')
    expect(fetchUrl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })

    binding.preimage = preimage
    persistedBinding.preimage = structuredClone(preimage)
    const result = await adapter.executeDealStatusUpdate({ context, binding })

    expect(fetchUrl).toHaveBeenCalledTimes(3)
    expect(fetchUrl.mock.calls[1]?.[0]).toBe('https://api.pipedrive.test/api/v2/deals/deal-42')
    expect(fetchUrl.mock.calls[1]?.[1]).toMatchObject({ method: 'GET' })
    expect(fetchUrl.mock.calls[2]?.[0]).toBe('https://api.pipedrive.test/api/v2/deals/deal-42')
    expect(fetchUrl.mock.calls[2]?.[1]).toMatchObject({ method: 'PATCH', body: { status: 'won' } })
    expect(result).toMatchObject({
      connection_id: 'canonical-1',
      operation_key: 'deal.update',
      external_target: { resource_key: 'deal', external_id: 'deal-42' },
      status: 200,
      ok: true,
    })

    persistedBinding.external_target.external_id = 'different-deal'
    await expect(adapter.executeDealStatusUpdate({ context, binding })).rejects.toThrow(
      /confirmed persisted mechanics/
    )
    expect(fetchUrl).toHaveBeenCalledTimes(3)
    persistedBinding.external_target.external_id = 'deal-42'
    fetchUrl.mockResolvedValueOnce({
      status: 200,
      ok: true,
      url: 'https://api.pipedrive.test/api/v2/deals/deal-42',
      bodyBytes: 0,
      data: { success: true, data: record },
    })
    fetchUrl.mockRejectedValueOnce(new Error('fixture transport error'))
    await expect(adapter.executeDealStatusUpdate({ context, binding })).rejects.toMatchObject({
      code: 'CONNECTOR_WRITE_OUTCOME_AMBIGUOUS',
      outcome: 'ambiguous',
    })
    expect(fetchUrl).toHaveBeenCalledTimes(5)
  })

  it('rejects a changed full-record preimage without dispatching PATCH', async () => {
    const { adapter, binding, fetchUrl } = makeDealUpdateHarness({
      record: { id: 'deal-42', title: 'Changed title', status: 'open', value: 1250 },
    })
    await expect(adapter.executeDealStatusUpdate({ context, binding })).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
      details: {
        issues: [expect.objectContaining({ code: 'TARGET_RECORD_CHANGED', field: 'target_record' })],
      },
    })
    expect(fetchUrl).toHaveBeenCalledTimes(1)
    expect(fetchUrl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
  })

  it('also checks the bound status value when the full-record hash matches', async () => {
    const { adapter, binding, fetchUrl, persistedBinding } = makeDealUpdateHarness()
    binding.preimage!.values.status = 'won'
    persistedBinding.preimage!.values.status = 'won'
    await expect(adapter.executeDealStatusUpdate({ context, binding })).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
      details: {
        issues: [expect.objectContaining({ code: 'TARGET_RECORD_CHANGED', field: 'target_record' })],
      },
    })
    expect(fetchUrl).toHaveBeenCalledTimes(1)
    expect(fetchUrl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
  })

  it('rejects a missing historical preimage before any HTTP request', async () => {
    const { adapter, binding, fetchUrl } = makeDealUpdateHarness({ preimage: false })
    await expect(adapter.executeDealStatusUpdate({ context, binding })).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
    })
    expect(fetchUrl).not.toHaveBeenCalled()
  })

  it('fails closed on an unreadable preimage without dispatching PATCH', async () => {
    const { adapter, binding, fetchUrl } = makeDealUpdateHarness({ getStatus: 503 })
    await expect(adapter.executeDealStatusUpdate({ context, binding })).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
      details: {
        issues: [expect.objectContaining({ code: 'TARGET_RECORD_READ_FAILED' })],
      },
    })
    expect(fetchUrl).toHaveBeenCalledTimes(1)
    expect(fetchUrl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
  })

  it('rejects a 2xx response without the declared success envelope before PATCH', async () => {
    const { adapter, binding, fetchUrl, record } = makeDealUpdateHarness()
    fetchUrl.mockResolvedValueOnce({
      status: 200,
      ok: true,
      url: 'https://api.pipedrive.test/api/v2/deals/deal-42',
      bodyBytes: 0,
      data: { data: record },
    })
    await expect(adapter.executeDealStatusUpdate({ context, binding })).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
      details: {
        issues: [expect.objectContaining({ code: 'TARGET_RECORD_READ_FAILED' })],
      },
    })
    expect(fetchUrl).toHaveBeenCalledOnce()
    expect(fetchUrl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
  })

  it('executes a compiled origin-relative read and reports its explicit provider cursor', async () => {
    const { adapter, fetch } = makeAdapter({
      data: [{ id: '42', name: 'Ava' }],
      next_cursor: 'next-1',
    })

    const result = await adapter.executeRead(makeInput())

    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      'https://api.example.test/api/customers?limit=25'
    )
    expect(result.records).toEqual([{ id: '42', name: 'Ava' }])
    expect(result.has_more).toBe(true)
    expect(result.continuation).toEqual({ kind: 'provider_cursor', value: 'next-1' })
    expect(result.coverage).toMatchObject({ status: 'partial', negative_claim_allowed: false })
    expect(result.applied_parameters).toEqual(['limit'])
  })

  it('keeps missing cursor metadata unknown and accepts only explicit null as terminal', async () => {
    const missing = makeAdapter({ data: [{ id: '42' }] })
    const unknown = await missing.adapter.executeRead(makeInput())
    expect(unknown.has_more).toBeNull()
    expect(unknown.continuation).toBeNull()
    expect(unknown.coverage).toMatchObject({ status: 'unknown', negative_claim_allowed: false })

    const terminal = makeAdapter({ data: [], next_cursor: null })
    const complete = await terminal.adapter.executeRead(makeInput())
    expect(complete.has_more).toBe(false)
    expect(complete.continuation).toBeNull()
    expect(complete.coverage).toMatchObject({ status: 'complete', negative_claim_allowed: true })
  })

  it('ends a compiled HubSpot list after two pages when the final cursor is absent (11.8 S7)', async () => {
    const definition = parseConnectorDefinition(hubspotManifest)
    const compiled = await compilePublishedConnectorDefinition(
      {
        ...compiledDefinition.revision,
        owner_scope: 'platform',
        tenant_id: null,
        connector_key: 'hubspot',
        state: 'published',
        manifest_json: definition,
        content_hash: connectorDefinitionContentHash(definition),
        created_by: null,
        published_by: null,
        created_at: '2026-11-15T00:00:00Z',
        published_at: '2026-11-15T00:00:00Z',
      },
      {
        resolve: async (entry) => ({
          capability_id: entry.capability_id,
          capability_version: entry.capability_version,
          normalized_schema: entry.normalized_schema,
          adapter_id: binding.adapter_id,
          adapter_version: binding.adapter_version,
          adapter_manifest_hash: 'b'.repeat(64),
          canonical_fields: ['external_id', 'title'],
          allowed_parameters: {
            'contact.list': { path_parameters: [], query_parameters: ['limit', 'after'] },
            'contact.get': { path_parameters: ['id'], query_parameters: [] },
          },
        }),
      }
    )
    expect(compiled.operations['contact.list'].pagination).toMatchObject({
      cursor_absent_means_end: true,
    })
    const bodies = [
      { results: [{ id: '118', properties: { firstname: 'TEST' } }], paging: { next: { after: '119' } } },
      { results: [{ id: '119', properties: { firstname: 'TEST' } }] },
    ]
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify(bodies.shift()), {
      status: 200, headers: { 'content-type': 'application/json' },
    }))
    const http = new UniversalConnectorHttpClient(
      async () => [{ address: '93.184.216.34', family: 4 }], fetch as any
    )
    const adapter = new GenericHttpAdapter({ resolveRead: async () => ({
      connection: { id: binding.connection_id, tenantId: context.tenant_id, connectorKey: 'hubspot',
        definitionRevisionId: compiled.revision.id, baseOrigin: 'https://api.hubapi.com',
        configRevision: binding.config_revision, credentialRevision: binding.credential_revision },
      compiledDefinition: compiled,
      auth: { mode: 'bearer', apiKey: 'fixture-only-token' },
    }) }, http)
    const read = (cursor: string | null) => adapter.executeRead(makeInput({
      binding: { ...binding, operation_key: 'contact.list', definition_hash: compiled.revision.content_hash },
      cursor,
    }))
    const first = await read(null)
    expect(first.records.map(record => record.id)).toEqual(['118'])
    expect(first.has_more).toBe(true)
    expect(first.continuation).toEqual({ kind: 'provider_cursor', value: '119' })
    expect(first.coverage.status).toBe('partial')
    const last = await read(first.continuation!.value)
    expect(fetch.mock.calls[1]?.[0].toString()).toBe('https://api.hubapi.com/crm/v3/objects/contacts?limit=25&after=119')
    expect(last.records.map(record => record.id)).toEqual(['119'])
    expect(last.has_more).toBe(false)
    expect(last.continuation).toBeNull()
    expect(last.coverage).toMatchObject({ status: 'complete', negative_claim_allowed: true })
  })

  it('keeps the opt-in false and malformed cursors unknown, and rejects a non-boolean switch', async () => {
    const pagination = compiledDefinition.operations['customer.list']!.pagination
    if (pagination.kind !== 'cursor') throw new Error('Expected cursor fixture')
    const disabled = makeAdapter({ data: [] }, { ...pagination, cursor_absent_means_end: false })
    expect((await disabled.adapter.executeRead(makeInput())).has_more).toBeNull()
    const malformed = makeAdapter({ data: [], next_cursor: true }, { ...pagination, cursor_absent_means_end: true })
    expect((await malformed.adapter.executeRead(makeInput())).has_more).toBeNull()
    const invalid = structuredClone(hubspotManifest) as any
    invalid.operations['contact.list'].pagination.cursor_absent_means_end = 'true'
    expect(() => parseConnectorDefinition(invalid)).toThrow()
  })

  it('uses explicit Pipedrive has-more metadata to govern numeric next_start', async () => {
    const pagination = {
      kind: 'cursor' as const,
      request_parameter: 'start',
      response_cursor_path: 'additional_data.pagination.next_start',
      response_has_more_path: 'additional_data.pagination.more_items_in_collection',
      terminal_when: 'cursor_is_null' as const,
    }
    const next = makeAdapter(
      {
        data: [{ id: '42', name: 'Ava' }],
        additional_data: {
          pagination: { more_items_in_collection: true, next_start: 100 },
        },
      },
      pagination
    )
    const nextResult = await next.adapter.executeRead(makeInput())
    expect(nextResult.has_more).toBe(true)
    expect(nextResult.continuation).toEqual({ kind: 'provider_cursor', value: '100' })
    await next.adapter.executeRead(makeInput({ cursor: nextResult.continuation?.value ?? null }))
    expect(next.fetch.mock.calls[1]?.[0].searchParams.get('start')).toBe('100')

    const terminal = makeAdapter(
      {
        data: [{ id: '42', name: 'Ava' }],
        additional_data: {
          pagination: { more_items_in_collection: false, next_start: 200 },
        },
      },
      pagination
    )
    const terminalResult = await terminal.adapter.executeRead(makeInput())
    expect(terminalResult.has_more).toBe(false)
    expect(terminalResult.continuation).toBeNull()
    expect(terminalResult.coverage).toMatchObject({
      status: 'complete',
      negative_claim_allowed: true,
    })
  })

  it('rejects missing or malformed explicit pagination before returning records', async () => {
    const pagination = {
      kind: 'cursor' as const,
      request_parameter: 'start',
      response_cursor_path: 'additional_data.pagination.next_start',
      response_has_more_path: 'additional_data.pagination.more_items_in_collection',
      terminal_when: 'cursor_is_null' as const,
    }
    for (const body of [
      { data: [{ id: '42' }] },
      {
        data: [{ id: '42' }],
        additional_data: { pagination: { more_items_in_collection: 'false', next_start: null } },
      },
      {
        data: [{ id: '42' }],
        additional_data: { pagination: { more_items_in_collection: true, next_start: null } },
      },
      {
        data: [{ id: '42' }],
        additional_data: { pagination: { more_items_in_collection: true, next_start: true } },
      },
    ]) {
      const { adapter } = makeAdapter(body, pagination)
      await expect(adapter.executeRead(makeInput())).rejects.toThrow(/pagination|continuation/i)
    }
  })

  it('surfaces unsupported inputs and rejects stale revisions before dispatch', async () => {
    const surfaced = makeAdapter({ data: [], next_cursor: null })
    const result = await surfaced.adapter.executeRead(
      makeInput({ parameters: { limit: 25, search: 'Ava' } })
    )
    expect(result.unsupported_parameters).toEqual(['search'])
    expect(result.applied_parameters).toEqual(['limit'])
    expect(result.coverage).toMatchObject({
      status: 'partial',
      negative_claim_allowed: false,
      reason: 'unsupported_parameters',
    })

    const stale = makeAdapter({ data: [], next_cursor: null })
    const staleInput = { ...makeInput(), binding: { ...binding, credential_revision: 5 } }
    await expect(stale.adapter.executeRead(staleInput)).rejects.toThrow(/stale/)
    expect(stale.fetch).not.toHaveBeenCalled()
  })

  it('rejects incorrect response roots and mapped field types', async () => {
    const wrongRoot = makeAdapter({ data: { unexpected: true }, next_cursor: null })
    await expect(wrongRoot.adapter.executeRead(makeInput())).rejects.toThrow(
      /root must be an array/
    )

    const wrongType = makeAdapter({ data: [{ id: 42 }], next_cursor: null })
    await expect(wrongType.adapter.executeRead(makeInput())).rejects.toThrow(/declared type/)
  })

  it('encodes exact path parameters and validates single-record identity', async () => {
    const detailBinding: ReadBinding = {
      ...binding,
      capability_id: 'crm.contact.read',
      operation_key: 'customer.get',
    }
    const detail = makeAdapter({ data: { id: 'a/b', name: 'Ava' } })
    const result = await detail.adapter.executeRead(
      makeInput({ binding: detailBinding, parameters: { id: 'a/b' } })
    )
    expect(result.records).toEqual([{ id: 'a/b', name: 'Ava' }])
    expect(detail.fetch.mock.calls[0]?.[0].toString()).toBe(
      'https://api.example.test/api/customers/a%2Fb'
    )

    const mismatch = makeAdapter({ data: { id: 'other' } })
    await expect(
      mismatch.adapter.executeRead(makeInput({ binding: detailBinding, parameters: { id: '42' } }))
    ).rejects.toThrow(/exact-record validation/)
  })
})
