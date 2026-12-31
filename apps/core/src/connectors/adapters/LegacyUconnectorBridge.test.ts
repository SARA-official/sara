import { describe, expect, it, vi } from 'vitest'
import { LegacyUconnectorBridge } from './LegacyUconnectorBridge'

function legacyFake() {
  return {
    listConnections: vi.fn(async () => [
      {
        id: 'connection-1',
        tenant_id: 'tenant-1',
        display_name: 'Test connection',
        base_url: 'http://127.0.0.1:9',
        status: 'connected',
        overall_status: 'verification_stale',
        credential_api_key_id: 'test-secret-ref',
        credential_revision: 4,
        metadata_json: { retained: true },
      },
    ]),
    listResources: vi.fn(async () => [
      {
        id: 'resource-1',
        tenant_id: 'tenant-1',
        connection_id: 'connection-1',
        resource_key: 'contacts',
        display_name: 'Contacts',
        operations_json: [
          {
            method: 'GET',
            path: '/contacts',
            operation_id: 'listContacts',
            summary: 'List contacts',
            schema_json: { parameters: [{ name: 'limit', in: 'query' }] },
          },
        ],
      },
    ]),
    getResourceActivation: vi.fn(async () => ({ status: 'active' })),
    ensureResourceFreshForToolRead: vi.fn(async () => ({ status: 'synced' })),
    queryRecords: vi.fn(async () => ({
      records: [
        {
          external_id: 'contact-1',
          display_name: 'Example contact',
          payload_json: { name: 'Example contact', owner_id: 12 },
        },
      ],
      page_info: { has_more: true, next_offset: 20, negative_claim_allowed: false },
      coverage: { mode: 'partial', warning: 'another page remains' },
    })),
    executeReadOperation: vi.fn(async () => ({
      response: {
        ok: true,
        status: 200,
        url: 'http://127.0.0.1:9/contacts',
        page_info: { has_more: false, next_offset: null },
      },
      records: [{ id: 'contact-1' }],
      record_count: 1,
    })),
  }
}

describe('LegacyUconnectorBridge', () => {
  it('maps only broker-consumed connection, resource, and record fields', async () => {
    const legacy = legacyFake()
    const bridge = new LegacyUconnectorBridge({} as never, legacy as never)

    await expect(bridge.listConnections('tenant-1')).resolves.toEqual([
      {
        id: 'connection-1',
        tenant_id: 'tenant-1',
        display_name: 'Test connection',
        base_url: 'http://127.0.0.1:9',
        status: 'connected',
        overall_status: 'verification_stale',
        credential_api_key_id: 'test-secret-ref',
        credential_revision: 4,
        metadata_json: { retained: true },
      },
    ])
    await expect(bridge.listResources('tenant-1', 'connection-1')).resolves.toEqual([
      {
        id: 'resource-1',
        tenant_id: 'tenant-1',
        connection_id: 'connection-1',
        resource_key: 'contacts',
        display_name: 'Contacts',
        operations_json: [
          {
            method: 'GET',
            path: '/contacts',
            operation_id: 'listContacts',
            summary: 'List contacts',
            schema_json: { parameters: [{ name: 'limit', in: 'query' }] },
          },
        ],
      },
    ])

    const page = await bridge.queryRecords!('tenant-1', 'connection-1', 'contacts', {
      search: 'Example',
      offset: 10,
    })
    expect(page).toEqual({
      records: [
        {
          external_id: 'contact-1',
          display_name: 'Example contact',
          payload_json: { name: 'Example contact', owner_id: 12 },
        },
      ],
      page_info: { has_more: true, next_offset: 20, negative_claim_allowed: false },
      coverage: { mode: 'partial', warning: 'another page remains' },
    })
    expect(legacy.queryRecords).toHaveBeenCalledWith('tenant-1', 'connection-1', 'contacts', {
      search: 'Example',
      offset: 10,
    })
  })

  it('delegates freshness, activation, and provider read options without changing them', async () => {
    const legacy = legacyFake()
    const bridge = new LegacyUconnectorBridge({} as never, legacy as never)
    const abortController = new AbortController()
    const options = {
      reason: 'semantic_read:search',
      max_age_ms: 60_000,
      max_pages: 10,
      page_size: 100,
      signal: abortController.signal,
    }
    const operationInput = {
      operation: { method: 'GET', path: '/contacts', operation_id: 'listContacts' },
      query_params: { start: 0, limit: 25 },
      limit: 25,
      signal: abortController.signal,
    }

    await expect(bridge.getResourceActivation!('tenant-1', 'connection-1', 'contacts')).resolves
      .toEqual({ status: 'active' })
    await expect(
      bridge.ensureResourceFreshForToolRead!(
        'tenant-1',
        'actor-1',
        'connection-1',
        'contacts',
        options
      )
    ).resolves.toEqual({ status: 'synced' })
    await expect(
      bridge.executeReadOperation('tenant-1', 'connection-1', 'contacts', operationInput)
    ).resolves.toMatchObject({
      response: { ok: true, status: 200, page_info: { has_more: false, next_offset: null } },
      records: [{ id: 'contact-1' }],
      record_count: 1,
    })
    expect(legacy.ensureResourceFreshForToolRead).toHaveBeenCalledWith(
      'tenant-1',
      'actor-1',
      'connection-1',
      'contacts',
      options
    )
    expect(legacy.executeReadOperation).toHaveBeenCalledWith(
      'tenant-1',
      'connection-1',
      'contacts',
      operationInput
    )
  })
})
