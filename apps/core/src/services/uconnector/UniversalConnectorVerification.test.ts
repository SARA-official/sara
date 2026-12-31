import { OperationEffectClassifier } from './OperationEffectClassifier'
import { operationEffectFingerprint } from './recordUtils'
import { describe, expect, it, vi } from 'vitest'

import {
  isProtectedReadAuthenticationProof,
  UniversalConnectorService,
} from './UniversalConnectorService'

describe('uConnector protected-read verification', () => {
  it('offers MCP in each workspace and still requires an actor and a same-origin endpoint', async () => {
    const service = new UniversalConnectorService({} as any, {} as any, {} as any)
    const create = vi.spyOn((service as any).connections, 'createLegacyConnection').mockResolvedValue(undefined)
    vi.spyOn(service, 'getConnection').mockResolvedValue({} as never)
    const input = { display_name: 'Example', base_url: 'https://example.com', mcp_url: 'https://example.com/mcp',
      auth_mode: 'none' as const }
    expect((await service.getProviders()).providers[0].discovery_sources).toContain('mcp')
    for (const tenantId of ['00000000-0000-4000-8000-000000000001', 'ffffffff-ffff-4fff-8fff-ffffffffffff']) {
      await service.createConnection(tenantId, 'actor', input)
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId, actorId: 'actor',
        row: expect.objectContaining({ writes_enabled: false, mcp_url: input.mcp_url }) }))
      await expect(service.createConnection(tenantId, null, input)).rejects.toThrow('authenticated actor')
      await expect(service.createConnection(tenantId, 'actor', { ...input, mcp_url: 'https://example.org/mcp' }))
        .rejects.toThrow('same origin')
    }
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('keeps irreversible, sending and deleting model decisions disabled without rewriting source quotes', async () => {
    const effects = ['read', 'create_draft', 'change', 'irreversible', 'send_to_third_parties', 'delete', 'unknown'] as const
    const operations = effects.map((effect, index) => ({ method: effect === 'read' ? 'GET' : 'POST',
      path: `/operations/${index}`, summary: `Provider evidence ${index}`,
      documentation: { source_url: 'https://example.test/docs', retrieved_at: '2026-10-27T00:00:00.000Z',
        excerpt: `Provider evidence ${index}` } }))
    const generate = vi.fn(async () => ({ provider: 'fixture', model: 'fixture', final_text: JSON.stringify({
      operations: operations.map((operation, index) => ({ operation_fingerprint: operationEffectFingerprint(operation),
        effects: [effects[index]], explanation: 'Aus der Anbieter-Dokumentation bewertet.', evidence_ids: ['e0'] })),
    }) }))
    const assessed = await new OperationEffectClassifier({ generate } as any).classify({
      tenantId: 'tenant-1', actorId: 'actor-1', traceId: 'trace-1', operations,
    })
    expect(assessed.map(operation => operation.effect_assessment!.authorization.enabled))
      .toEqual([true, true, true, false, false, false, false])
    expect(assessed.map(operation => operation.effect_assessment!.evidence_quotes))
      .toEqual(operations.map(operation => [operation.summary]))
    expect(generate).toHaveBeenCalledOnce()
  })

  it('keeps validated manifest read authority without requiring a fabricated legacy assessment', () => {
    const service = new UniversalConnectorService({} as any, {} as any, {} as any) as any
    const operation = { method: 'GET', path: '/api/v2/deals' }
    const manifest = { operations: { 'deal.list': { ...operation, effect: 'read' } },
      bindings: [{ operation: 'deal.list' }] }
    expect(service.isAuthorizedReadOperation(operation, manifest)).toBe(true)
    expect(service.isAuthorizedReadOperation(operation)).toBe(false)
    expect(service.isAuthorizedReadOperation({ ...operation, path: '/api/v2/deals/finalize' }, manifest)).toBe(false)
    expect(service.isAuthorizedReadOperation(operation, { ...manifest,
      operations: { 'deal.list': { ...operation, effect: 'write' } } })).toBe(false)
  })

  it('discovers only read resources from a definition that also declares a governed update', async () => {
    const query: any = {
      insertInto: vi.fn(() => query),
      values: vi.fn(() => query),
      returning: vi.fn(() => query),
      executeTakeFirstOrThrow: vi.fn(async () => ({ id: 'discovery-1' })),
    }
    const http = { fetchUrl: vi.fn() }
    const service = new UniversalConnectorService(query, undefined, http as any)
    vi.spyOn(service as any, 'getConnectionRow').mockResolvedValue({ id: 'connection-1' })
    vi.spyOn(service as any, 'publishedDefinitionForRow').mockResolvedValue({
      revision: { id: 'definition-1', content_hash: 'hash-1' },
      manifest: {
        operations: {
          'deal.list': {
            effect: 'read',
            method: 'GET',
            path: '/api/v2/deals',
            response_root_path: 'data',
            path_parameters: [],
            query_parameters: [],
          },
          'deal.update': {
            effect: 'write',
            role: 'update',
            method: 'PATCH',
            path: '/api/v2/deals/{id}',
            path_parameters: ['id'],
            query_parameters: [],
          },
        },
      },
    })
    vi.spyOn((service as any).connections, 'resolveHandle').mockResolvedValue({ id: 'account-1' })
    const replace = vi.spyOn(service as any, 'replaceResources').mockResolvedValue(undefined)
    const authorizeUse = vi.fn(async () => {})

    await expect(
      service.discoverConnection(
        'tenant-1',
        'user-1',
        'connection-1',
        {
          tenant_id: 'tenant-1',
          principal: { kind: 'human', id: 'user-1', on_behalf_of_user_id: null },
          hat_id: null,
          trace_id: 'trace-1',
          server_run_lineage_id: null,
        },
        authorizeUse
      )
    ).resolves.toEqual({
      run_id: 'discovery-1',
      status: 'completed',
      resource_count: 1,
    })
    expect(replace).toHaveBeenCalledWith(
      'tenant-1',
      'connection-1',
      'discovery-1',
      [
        expect.objectContaining({
          resource_key: 'deal.list',
          operations_json: [expect.objectContaining({ method: 'GET', path: '/api/v2/deals' })],
        }),
      ],
      expect.any(String)
    )
    expect(authorizeUse).toHaveBeenCalledWith(expect.objectContaining({ use: 'read' }))
    expect(http.fetchUrl).not.toHaveBeenCalled()
  })

  it('requires authenticated success and an explicit anonymous authentication denial', () => {
    expect(
      isProtectedReadAuthenticationProof({ authenticatedStatus: 200, anonymousStatus: 401 })
    ).toBe(true)
    expect(
      isProtectedReadAuthenticationProof({ authenticatedStatus: 204, anonymousStatus: 403 })
    ).toBe(true)

    for (const anonymousStatus of [200, 404, 429, 500, 503]) {
      expect(
        isProtectedReadAuthenticationProof({ authenticatedStatus: 200, anonymousStatus })
      ).toBe(false)
    }
    expect(
      isProtectedReadAuthenticationProof({ authenticatedStatus: 401, anonymousStatus: 401 })
    ).toBe(false)
  })

  it('fences verification writes to the credential revision and auth configuration observed', async () => {
    const connection = {
      id: 'connection-1',
      tenant_id: 'tenant-1',
      status: 'draft',
      credential_api_key_id: 'credential-1',
      credential_revision: 3,
      auth_config_fingerprint: 'fingerprint-3',
    }
    const service = new UniversalConnectorService({} as any)
    vi.spyOn(service as any, 'getConnectionRow').mockResolvedValue(connection)
    const updateLegacyConnection = vi
      .spyOn((service as any).connections, 'updateLegacyConnection')
      .mockRejectedValueOnce(
        Object.assign(new Error('verification invalidated'), {
          code: 'CONNECTION_VERIFICATION_INVALIDATED',
        })
      )
      .mockResolvedValueOnce({})
    const mark = (service as any).markConnectionVerification.bind(service)
    const input = {
      expected: {
        credentialApiKeyId: 'credential-1',
        credentialRevision: 3,
        authConfigFingerprint: 'fingerprint-3',
      },
    }

    await expect(mark('tenant-1', 'connection-1', 'verifying', input)).resolves.toBe(false)
    await expect(mark('tenant-1', 'connection-1', 'verifying', input)).resolves.toBe(true)

    expect(updateLegacyConnection).toHaveBeenCalledTimes(2)
    expect(updateLegacyConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        connectionId: 'connection-1',
        expectedVerificationFence: {
          credential_api_key_id: 'credential-1',
          credential_revision: 3,
          auth_config_fingerprint: 'fingerprint-3',
        },
      })
    )
  })
})
