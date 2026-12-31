import { describe, expect, it, vi } from 'vitest'
import {
  compilePublishedConnectorDefinition,
  ConnectorReadBindingNotAdmittedError,
  compilePublishedConnectorDealUpdate,
  connectorDefinitionContentHash,
  parseConnectorDefinition,
  type ConnectorDefinitionRevision,
} from './ConnectorDefinitionCompiler'

function customDefinition() {
  return {
    schema: 'sara.connector-definition.v1',
    connector_key: 'custom.acme-erp',
    version: '1.0.0',
    profile: 'custom',
    owner: { scope: 'tenant' },
    supported_owner_scopes: ['tenant', 'user'],
    auth: { kind: 'bearer' },
    transport: {
      kind: 'http_json',
      path_resolution: 'origin_relative',
      require_https: true,
    },
    operations: {
      'customer.list': {
        effect: 'read',
        method: 'GET',
        path: '/api/customers',
        query_parameters: ['cursor', 'limit'],
        response_root_path: 'data',
        pagination: {
          kind: 'cursor',
          request_parameter: 'cursor',
          response_cursor_path: 'next_cursor',
          terminal_when: 'cursor_is_null',
        },
      },
      'customer.get': {
        effect: 'read',
        method: 'GET',
        path: '/api/customers/{id}',
        path_parameters: ['id'],
        response_root_path: 'data',
        pagination: { kind: 'none' },
      },
    },
    bindings: [
      {
        capability_id: 'crm.contact.search',
        capability_version: '1.0.0',
        operation: 'customer.list',
        normalized_schema: 'crm.contact.v1',
        field_maps: [
          { field_key: 'external_id', external_path: 'id', value_type: 'string' },
          { field_key: 'display_name', external_path: 'name', value_type: 'string' },
        ],
        filter_strategy: 'scan_authorized_pages_then_filter',
        unsupported_filters: 'reject',
      },
      {
        capability_id: 'crm.contact.read',
        capability_version: '1.0.0',
        operation: 'customer.get',
        normalized_schema: 'crm.contact.v1',
      },
    ],
  }
}

function managedDefinition() {
  return {
    schema: 'sara.connector-definition.v1',
    connector_key: 'pipedrive',
    version: '1.0.0',
    profile: 'managed',
    supported_owner_scopes: ['tenant', 'user'],
    auth_profiles: [
      { kind: 'api_key_header', header_name: 'x-api-token' },
      { kind: 'oauth2', provider_profile: 'pipedrive' },
    ],
    transport: {
      kind: 'http_json',
      path_resolution: 'origin_relative',
      require_https: true,
    },
    operations: {
      'deal.list': {
        effect: 'read',
        method: 'GET',
        path: '/api/v2/deals',
        query_parameters: ['limit', 'cursor'],
        response_root_path: 'data',
        pagination: {
          kind: 'cursor',
          request_parameter: 'cursor',
          response_cursor_path: 'additional_data.next_cursor',
          terminal_when: 'cursor_is_null',
        },
      },
      'deal.get': {
        effect: 'read',
        method: 'GET',
        path: '/api/v2/deals/{id}',
        path_parameters: ['id'],
        response_root_path: 'data',
        pagination: { kind: 'none' },
      },
    },
    bindings: [
      {
        capability_id: 'crm.deal.search',
        capability_version: '1.0.0',
        operation: 'deal.list',
        normalized_schema: 'crm.deal.v1',
        field_maps: [
          { field_key: 'external_id', external_path: 'id', value_type: 'string' },
          { field_key: 'display_name', external_path: 'title', value_type: 'string' },
        ],
        filter_strategy: 'scan_authorized_pages_then_filter',
        unsupported_filters: 'reject',
      },
      {
        capability_id: 'crm.deal.read',
        capability_version: '1.0.0',
        operation: 'deal.get',
        normalized_schema: 'crm.deal.v1',
      },
    ],
  }
}

function addDealStatusUpdate(definition: any, path = '/api/v2/deals/{id}', bodyField = 'status') {
  definition.operations['deal.update'] = {
    effect: 'write',
    role: 'update',
    method: 'PATCH',
    path,
    path_parameters: ['id'],
    target: { resource_key: 'deal', path_parameter: 'id' },
    body_fields: [
      {
        canonical_field: 'status',
        body_field: bodyField,
        value_type: 'enum',
        allowed_values: ['open', 'won', 'lost'],
      },
    ],
  }
  definition.bindings.push({
    capability_id: 'crm.deal.update',
    capability_version: '1.0.0',
    operation: 'deal.update',
    normalized_schema: 'crm.deal.v1',
  })
  return definition
}

function dealUpdateAuthorityFor(binding: { operation: string }, path: string, bodyField: string) {
  return {
    capability_id: 'crm.deal.update',
    capability_version: '1.0.0',
    normalized_schema: 'crm.deal.v1',
    adapter_id: 'fixture.trusted.crm.deal-update',
    adapter_version: '1.0.0',
    adapter_manifest_hash: 'c'.repeat(64),
    canonical_fields: [],
    allowed_parameters: {},
    allowed_write_operations: {
      [binding.operation]: {
        effect: 'write' as const,
        role: 'update' as const,
        method: 'PATCH' as const,
        path,
        target: { resource_key: 'deal' as const, path_parameter: 'id' },
        body_fields: [
          {
            canonical_field: 'status' as const,
            body_field: bodyField,
            value_type: 'enum' as const,
            allowed_values: ['open', 'won', 'lost'] as const,
          },
        ],
      },
    },
  }
}

function customRevision(
  definition: ReturnType<typeof customDefinition>
): ConnectorDefinitionRevision {
  const parsed = parseConnectorDefinition(definition)
  return {
    id: 'revision-1',
    owner_scope: 'tenant',
    tenant_id: 'tenant-1',
    connector_key: parsed.connector_key,
    version: parsed.version,
    state: 'published',
    manifest_json: parsed,
    content_hash: connectorDefinitionContentHash(parsed),
    created_by: 'actor-1',
    created_at: '2026-10-07T00:00:00.000Z',
    published_by: 'actor-1',
    published_at: '2026-10-07T00:00:00.000Z',
  }
}

function authorityFor(binding: { operation: string }) {
  const operationParameters =
    binding.operation === 'customer.list'
      ? { path_parameters: [], query_parameters: ['cursor', 'limit'] }
      : { path_parameters: ['id'], query_parameters: [] }
  return {
    capability_id:
      binding.operation === 'customer.list' ? 'crm.contact.search' : 'crm.contact.read',
    capability_version: '1.0.0',
    normalized_schema: 'crm.contact.v1',
    adapter_id: 'semantic.crm.contacts',
    adapter_version: '1.0.0',
    adapter_manifest_hash: 'a'.repeat(64),
    canonical_fields: ['external_id', 'display_name'],
    allowed_parameters: { [binding.operation]: operationParameters },
  }
}

describe('connector definition compiler', () => {
  it('validates a bounded custom read definition and preserves explicit cursor metadata', () => {
    const parsed = parseConnectorDefinition(customDefinition())

    expect(parsed.connector_key).toBe('custom.acme-erp')
    expect(parsed.operations['customer.list']?.pagination).toEqual({
      kind: 'cursor',
      request_parameter: 'cursor',
      response_cursor_path: 'next_cursor',
      terminal_when: 'cursor_is_null',
    })
    expect(parsed.supported_owner_scopes).toEqual(['tenant', 'user'])
    expect(parsed.operations['customer.list']?.query_parameters).toEqual(['cursor', 'limit'])
    expect(parsed.operations['customer.get']?.query_parameters).toEqual([])
    expect(parsed.bindings[0]).toMatchObject({
      filter_strategy: 'scan_authorized_pages_then_filter',
      unsupported_filters: 'reject',
    })
  })

  it('accepts an explicit provider has-more path alongside the terminal cursor contract', () => {
    const definition: any = customDefinition()
    definition.operations['customer.list'].pagination.response_has_more_path =
      'additional_data.pagination.more_items_in_collection'

    const parsed = parseConnectorDefinition(definition)

    expect(parsed.operations['customer.list']?.pagination).toEqual({
      kind: 'cursor',
      request_parameter: 'cursor',
      response_cursor_path: 'next_cursor',
      response_has_more_path: 'additional_data.pagination.more_items_in_collection',
      terminal_when: 'cursor_is_null',
    })
  })

  it('accepts the completed managed Pipedrive reference with explicit auth and operation contracts', () => {
    const parsed = parseConnectorDefinition(managedDefinition())

    expect(parsed.profile).toBe('managed')
    expect(parsed.auth_profiles).toEqual([
      { kind: 'api_key_header', header_name: 'x-api-token' },
      { kind: 'oauth2', provider_profile: 'pipedrive' },
    ])
    expect(parsed.operations['deal.list']?.pagination).toMatchObject({
      kind: 'cursor',
      response_cursor_path: 'additional_data.next_cursor',
      terminal_when: 'cursor_is_null',
    })
  })

  it('accepts only an exact-target Deal status update with an explicit enum body map', () => {
    const definition: any = addDealStatusUpdate(managedDefinition())
    const parsed = parseConnectorDefinition(definition)

    expect(parsed.operations['deal.update']).toMatchObject({
      effect: 'write',
      role: 'update',
      method: 'PATCH',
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
    })

    const extraBodyField = structuredClone(definition)
    extraBodyField.operations['deal.update'].body_fields.push({
      canonical_field: 'description',
      body_field: 'description',
      value_type: 'string',
    })
    expect(() => parseConnectorDefinition(extraBodyField)).toThrow()

    const deletedStatus = structuredClone(definition)
    deletedStatus.operations['deal.update'].body_fields[0].allowed_values.push('deleted')
    expect(() => parseConnectorDefinition(deletedStatus)).toThrow()

    const multipleTargets = structuredClone(definition)
    multipleTargets.operations['deal.update'].path = '/api/v2/deals/{id}/owners/{owner_id}'
    multipleTargets.operations['deal.update'].path_parameters = ['id', 'owner_id']
    expect(() => parseConnectorDefinition(multipleTargets)).toThrow(/single declared path placeholder/)
  })

  it('rejects tenant namespace shadowing, platform ownership claims, and unknown fields', () => {
    const shadow: any = customDefinition()
    shadow.connector_key = 'pipedrive'
    expect(() => parseConnectorDefinition(shadow)).toThrow()

    const customClaimsPlatform = {
      ...customDefinition(),
      owner: { scope: 'platform' },
    }
    expect(() => parseConnectorDefinition(customClaimsPlatform)).toThrow()

    expect(() =>
      parseConnectorDefinition({ ...customDefinition(), arbitrary_mapping: 'return value' })
    ).toThrow()

    expect(() =>
      parseConnectorDefinition({
        ...customDefinition(),
        auth: { kind: 'oauth2', provider_profile: 'pipedrive' },
      })
    ).toThrow(/platform OAuth profile/)
  })

  it('rejects mutation-as-read, undeclared path/query parameters, and incomplete cursor metadata', () => {
    const mutation: any = customDefinition()
    mutation.operations['customer.list']!.method = 'POST'
    expect(() => parseConnectorDefinition(mutation)).toThrow()

    const undeclaredPath: any = customDefinition()
    undeclaredPath.operations['customer.get']!.path_parameters = []
    expect(() => parseConnectorDefinition(undeclaredPath)).toThrow(/path placeholders/)

    const undeclaredCursor: any = customDefinition()
    undeclaredCursor.operations['customer.list']!.query_parameters = ['limit']
    expect(() => parseConnectorDefinition(undeclaredCursor)).toThrow(/query_parameters/)

    const incompleteCursor: any = customDefinition()
    delete (incompleteCursor.operations['customer.list'] as any).pagination.response_cursor_path
    expect(() => parseConnectorDefinition(incompleteCursor)).toThrow()
  })

  it('does not compile a draft until its exact semantic and adapter authority exists', async () => {
    const draft = parseConnectorDefinition(customDefinition())
    const missingAuthority = { resolve: vi.fn(async () => null) }
    const revision = customRevision(customDefinition())

    await expect(compilePublishedConnectorDefinition(revision, missingAuthority)).rejects.toThrow(
      /not admitted/
    )
    expect(missingAuthority.resolve).toHaveBeenCalledWith(draft.bindings[0])
  })

  it('compiles an explicit admitted read view without requiring unrelated read authority', async () => {
    const revision = customRevision(customDefinition())
    const resolver = { resolve: vi.fn(async (binding: any) =>
      binding.capability_id === 'crm.contact.search' ? authorityFor(binding) : null) }
    const selection = { capability_id: 'crm.contact.search', capability_version: '1.0.0' }

    const compiled = await compilePublishedConnectorDefinition(revision, resolver, selection)
    expect(Object.keys(compiled.operations)).toEqual(['customer.list'])
    expect(compiled.revision.content_hash).toBe(revision.content_hash)
    expect(resolver.resolve).toHaveBeenCalledTimes(1)
    expect(resolver.resolve.mock.calls[0]?.[0]).toMatchObject(selection)

    // Unscoped callers still require every read binding; no unavailable binding is skipped.
    await expect(compilePublishedConnectorDefinition(revision, resolver)).rejects.toThrow(
      ConnectorReadBindingNotAdmittedError
    )
  })

  it('fails closed for unavailable or absent requested read authority', async () => {
    const revision = customRevision(customDefinition())
    const selection = { capability_id: 'crm.contact.search', capability_version: '1.0.0' }
    await expect(compilePublishedConnectorDefinition(revision, {
      resolve: async () => null,
    }, selection)).rejects.toMatchObject({ code: 'CONNECTOR_READ_BINDING_NOT_ADMITTED' })

    const resolver = { resolve: vi.fn(async (binding: any) => authorityFor(binding)) }
    await expect(compilePublishedConnectorDefinition(revision, resolver, {
      ...selection, capability_version: '9.0.0',
    })).rejects.toThrow(ConnectorReadBindingNotAdmittedError)
    expect(resolver.resolve).not.toHaveBeenCalled()
  })

  it('preserves parameter authority checks in a requested read view', async () => {
    const manifest = customDefinition()
    manifest.operations['customer.list'].query_parameters.push('unreviewed')
    await expect(compilePublishedConnectorDefinition(customRevision(manifest), {
      resolve: async (binding) => authorityFor(binding),
    }, { capability_id: 'crm.contact.search', capability_version: '1.0.0' }))
      .rejects.toThrow(/parameters do not match canonical adapter authority/)
  })

  it('compiles only the matching published revision and canonical field bindings', async () => {
    const revision = customRevision(customDefinition())
    const resolver = { resolve: vi.fn(async (binding: any) => authorityFor(binding)) }

    const compiled = await compilePublishedConnectorDefinition(revision, resolver)

    expect(compiled.revision).toMatchObject({
      id: 'revision-1',
      tenant_id: 'tenant-1',
      connector_key: 'custom.acme-erp',
      content_hash: revision.content_hash,
    })
    expect(compiled.operations['customer.list']?.bindings[0]).toMatchObject({
      capability_id: 'crm.contact.search',
      adapter_id: 'semantic.crm.contacts',
      adapter_manifest_hash: 'a'.repeat(64),
    })
    expect(compiled.operations['customer.get']?.bindings[0]).toMatchObject({
      capability_id: 'crm.contact.read',
      operation: 'customer.get',
    })
  })

  it('accepts migration-owned platform publication but requires a tenant publisher', async () => {
    const revision = customRevision(customDefinition())
    const resolver = { resolve: vi.fn(async (binding: any) => authorityFor(binding)) }
    revision.published_by = null
    await expect(compilePublishedConnectorDefinition(revision, resolver)).rejects.toThrow(/not published/)

    const manifest: any = customDefinition()
    manifest.profile = 'managed'
    manifest.connector_key = 'pipedrive'
    delete manifest.owner
    const parsed = parseConnectorDefinition(manifest)
    Object.assign(revision, {
      owner_scope: 'platform', tenant_id: null, connector_key: 'pipedrive',
      manifest_json: parsed, content_hash: connectorDefinitionContentHash(parsed), created_by: null,
    })
    const compiled = await compilePublishedConnectorDefinition(revision, resolver)
    expect(compiled.revision.owner_scope).toBe('platform')
    expect(compiled.revision.tenant_id).toBeNull()
    revision.published_at = null
    await expect(compilePublishedConnectorDefinition(revision, resolver)).rejects.toThrow(/not published/)
  })

  it('keeps mixed-definition reads available when write authority is absent', async () => {
    const definition = addDealStatusUpdate(customDefinition())
    const resolver = {
      resolve: vi.fn(async (binding: any) =>
        binding.operation === 'deal.update' ? null : authorityFor(binding)
      ),
    }
    const revision = customRevision(definition)

    const compiled = await compilePublishedConnectorDefinition(revision, resolver)

    expect(Object.keys(compiled.operations)).toEqual(['deal.list', 'deal.get'])
    expect('write_operations' in compiled).toBe(false)
    expect(resolver.resolve).toHaveBeenCalledTimes(2)
    await expect(compilePublishedConnectorDealUpdate(revision, resolver)).rejects.toThrow(
      /not admitted/
    )
  })

  it('compiles a Deal update only when the full canonical write mapping matches', async () => {
    const definition = addDealStatusUpdate(customDefinition(), '/tenant/api/deals/{id}', 'stage')
    const revision = customRevision(definition)
    const resolver = {
      resolve: vi.fn(async (binding: any) =>
        binding.operation === 'deal.update'
          ? dealUpdateAuthorityFor(binding, '/tenant/api/deals/{id}', 'stage')
          : authorityFor(binding)
      ),
    }

    const compiled = await compilePublishedConnectorDealUpdate(revision, resolver)

    expect(Object.keys(compiled.operations)).toEqual(['deal.list', 'deal.get'])
    expect(compiled.write_operations['deal.update']).toMatchObject({
      method: 'PATCH',
      path: '/tenant/api/deals/{id}',
      target: { resource_key: 'deal', path_parameter: 'id' },
      body_fields: [{ canonical_field: 'status', body_field: 'stage' }],
      bindings: [{ capability_id: 'crm.deal.update', adapter_id: 'fixture.trusted.crm.deal-update' }],
    })

    const mismatchedAuthority = {
      resolve: vi.fn(async (binding: any) =>
        binding.operation === 'deal.update'
          ? dealUpdateAuthorityFor(binding, '/api/v2/deals/{id}', 'status')
          : authorityFor(binding)
      ),
    }
    await expect(
      compilePublishedConnectorDealUpdate(revision, mismatchedAuthority)
    ).rejects.toThrow(/exact canonical write authority/)

    const readOnlyAuthority = {
      resolve: vi.fn(async (binding: any) => {
        if (binding.operation !== 'deal.update') return authorityFor(binding)
        const authority = dealUpdateAuthorityFor(binding, '/tenant/api/deals/{id}', 'stage') as any
        delete authority.allowed_write_operations
        return authority
      }),
    }
    await expect(
      compilePublishedConnectorDealUpdate(revision, readOnlyAuthority)
    ).rejects.toThrow(/exact canonical write authority/)
  })

  it('enforces trusted required pagination metadata before compiling a read plan', async () => {
    const requiredPagination = {
      kind: 'cursor' as const,
      request_parameter: 'cursor',
      response_cursor_path: 'next_cursor',
      response_has_more_path: 'has_more',
      terminal_when: 'cursor_is_null' as const,
    }
    const resolver = {
      resolve: vi.fn(async (binding: any) => {
        const authority = authorityFor(binding)
        const operationPagination =
          binding.operation === 'customer.list' ? requiredPagination : { kind: 'none' as const }
        return {
          ...authority,
          allowed_parameters: {
            ...authority.allowed_parameters,
            [binding.operation]: {
              ...authority.allowed_parameters[binding.operation],
              required_pagination: operationPagination,
            },
          },
        }
      }),
    }

    const matching: any = customDefinition()
    matching.operations['customer.list'].pagination = requiredPagination
    const compiled = await compilePublishedConnectorDefinition(customRevision(matching), resolver)
    expect(compiled.operations['customer.list']?.pagination).toEqual(requiredPagination)

    const missing: any = customDefinition()
    missing.operations['customer.list'].pagination = { kind: 'none' }
    await expect(
      compilePublishedConnectorDefinition(customRevision(missing), resolver)
    ).rejects.toThrow(/pagination does not match canonical adapter authority/)

    const mismatched: any = customDefinition()
    mismatched.operations['customer.list'].pagination.response_has_more_path = 'has_items'
    await expect(
      compilePublishedConnectorDefinition(customRevision(mismatched), resolver)
    ).rejects.toThrow(/pagination does not match canonical adapter authority/)
  })

  it('rejects parameter widening beyond the registered adapter contract', async () => {
    const definition = customDefinition() as any
    definition.operations['customer.list'].query_parameters.push('min_value')
    const revision = customRevision(definition)
    await expect(
      compilePublishedConnectorDefinition(revision, {
        resolve: async (binding: any) => authorityFor(binding),
      })
    ).rejects.toThrow(/parameters do not match canonical adapter authority/)
  })

  it('rejects oversized and structurally excessive definition input without truncation', () => {
    expect(() => parseConnectorDefinition({ payload: 'x'.repeat(262_145) })).toThrow(/256 KiB/)
    let nested: any = { value: 'x' }
    for (let index = 0; index < 18; index += 1) nested = { next: nested }
    expect(() => parseConnectorDefinition(nested)).toThrow(/structural complexity/)
  })

  it('rejects changed bytes, retired rows, cross-scope rows, and noncanonical field maps', async () => {
    const wrongHash = customRevision(customDefinition())
    wrongHash.content_hash = 'b'.repeat(64)
    await expect(
      compilePublishedConnectorDefinition(wrongHash, {
        resolve: async (binding: any) => authorityFor(binding),
      })
    ).rejects.toThrow(/immutable identity/)

    const retired = customRevision(customDefinition())
    retired.state = 'retired'
    await expect(
      compilePublishedConnectorDefinition(retired, {
        resolve: async (binding: any) => authorityFor(binding),
      })
    ).rejects.toThrow(/retired/)

    const crossScope = customRevision(customDefinition())
    crossScope.tenant_id = null
    await expect(
      compilePublishedConnectorDefinition(crossScope, {
        resolve: async (binding: any) => authorityFor(binding),
      })
    ).rejects.toThrow(/owner/)

    const unknownField = customRevision(customDefinition())
    const resolver = {
      resolve: async (binding: any) => ({
        ...authorityFor(binding),
        canonical_fields: ['external_id'],
      }),
    }
    await expect(compilePublishedConnectorDefinition(unknownField, resolver)).rejects.toThrow(
      /noncanonical output field/
    )
  })
})
