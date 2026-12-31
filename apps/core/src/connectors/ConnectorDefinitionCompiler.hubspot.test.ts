import { describe, expect, it, vi } from 'vitest'
import hubspotManifest from './definitions/hubspot.json'
import pipedriveManifest from './definitions/pipedrive.json'
import {
  compilePublishedConnectorDefinition,
  connectorDefinitionContentHash,
  parseConnectorDefinition,
  type ConnectorDefinitionBindingV1,
  type ConnectorDefinitionRevision,
} from './ConnectorDefinitionCompiler'
import { GenericHttpAdapter } from './adapters/GenericHttpAdapter'
import { UniversalConnectorHttpClient } from '../services/uconnector/UniversalConnectorHttpClient'

function revision(manifest: unknown = hubspotManifest): ConnectorDefinitionRevision {
  const parsed = parseConnectorDefinition(manifest)
  return {
    id: 'hubspot-definition',
    owner_scope: 'platform',
    tenant_id: null,
    connector_key: parsed.connector_key,
    version: parsed.version,
    state: 'published',
    manifest_json: parsed,
    content_hash: connectorDefinitionContentHash(parsed),
    created_by: null,
    published_by: null,
    created_at: '2026-11-15T00:00:00Z',
    published_at: '2026-11-15T00:00:00Z',
  }
}

// A local compile/transport fixture, not the production capability admission owner.
const authority = {
  resolve: async (binding: ConnectorDefinitionBindingV1) => ({
    capability_id: binding.capability_id,
    capability_version: binding.capability_version,
    normalized_schema: 'crm.contact.v1',
    adapter_id: 'fixture.hubspot.contacts',
    adapter_version: '1.0.0',
    adapter_manifest_hash: 'b'.repeat(64),
    canonical_fields: ['external_id', 'title'],
    allowed_parameters: {
      'contact.list': {
        path_parameters: [],
        query_parameters: ['limit', 'after'],
        required_path: '/crm/v3/objects/contacts',
        required_pagination: {
          kind: 'cursor' as const,
          request_parameter: 'after',
          response_cursor_path: 'paging.next.after',
          terminal_when: 'cursor_is_null' as const,
        },
      },
      'contact.get': {
        path_parameters: ['id'],
        query_parameters: [],
        required_path: '/crm/v3/objects/contacts/{id}',
        required_pagination: { kind: 'none' as const },
      },
    },
  }),
}

const contact = {
  id: '118',
  properties: {
    firstname: 'TEST',
    lastname: 'Kontakt',
    email: 'sara.test_user+test118@gmail.com',
  },
}

async function reader(bodies: unknown[]) {
  const published = revision()
  const compiled = await compilePublishedConnectorDefinition(published, authority)
  const fetch = vi.fn(
    async (_url: URL, _init: RequestInit) =>
      new Response(JSON.stringify(bodies.shift()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
  )
  const http = new UniversalConnectorHttpClient(
    async () => [{ address: '93.184.216.34', family: 4 }],
    fetch as any
  )
  const adapter = new GenericHttpAdapter(
    {
      resolveRead: async () => ({
        connection: {
          id: 'connection',
          tenantId: 'tenant',
          connectorKey: 'hubspot',
          definitionRevisionId: published.id,
          baseOrigin: 'https://api.hubapi.com',
          configRevision: 1,
          credentialRevision: 1,
        },
        compiledDefinition: compiled,
        auth: { mode: 'bearer', apiKey: 'fixture-test-token' },
      }),
    },
    http
  )
  const read = (
    operation: 'contact.list' | 'contact.get',
    parameters: Record<string, unknown>,
    cursor: string | null = null
  ) =>
    adapter.executeRead({
      context: {
        tenant_id: 'tenant',
        principal: { kind: 'human', id: 'actor', on_behalf_of_user_id: null },
        hat_id: null,
        trace_id: 'trace',
        server_run_lineage_id: null,
      },
      binding: {
        connection_id: 'connection',
        capability_id: operation === 'contact.list' ? 'crm.contact.search' : 'crm.contact.read',
        capability_version: '1.0.0',
        definition_id: published.id,
        definition_hash: published.content_hash,
        operation_key: operation,
        adapter_id: 'fixture.hubspot.contacts',
        adapter_version: '1.0.0',
        config_revision: 1,
        credential_revision: 1,
      },
      parameters,
      cursor,
    })
  return { read, fetch, compiled }
}

describe('HubSpot managed connector definition (11.8 S2)', () => {
  it('compiles a publishable OAuth-only read definition and requires independent canonical authority', async () => {
    const parsed = parseConnectorDefinition(hubspotManifest)
    expect(parsed.auth_profiles).toEqual([{ kind: 'oauth2', provider_profile: 'hubspot' }])
    expect(parsed.supported_owner_scopes).toEqual(['tenant', 'user'])
    expect(Object.keys(parsed.operations)).toEqual(['contact.list', 'contact.get'])
    expect(
      Object.values(parsed.operations).every((op) => op.effect === 'read' && op.method === 'GET')
    ).toBe(true)
    const compiled = await compilePublishedConnectorDefinition(revision(), authority)
    expect(compiled.operations['contact.get']?.response_root_path).toBeNull()
    await expect(
      compilePublishedConnectorDefinition(revision(), { resolve: async () => null })
    ).rejects.toThrow(/not admitted/)
  })

  it('reads results and sends the provider continuation as after without dropping raw fields', async () => {
    const { read, fetch } = await reader([
      {
        results: [contact],
        paging: { next: { after: '119', link: 'https://untrusted.test/ignored' } },
      },
      { results: [{ ...contact, id: '119' }] },
    ])
    const first = await read('contact.list', { limit: 1 })
    expect(first.records).toEqual([contact])
    expect(first.canonical_records).toEqual([{ external_id: '118', title: 'TEST' }])
    expect(first.continuation).toEqual({ kind: 'provider_cursor', value: '119' })
    expect(first.has_more).toBe(true)
    const last = await read('contact.list', { limit: 1 }, first.continuation!.value)
    expect(new URL(String(fetch.mock.calls[1]?.[0])).href).toBe(
      'https://api.hubapi.com/crm/v3/objects/contacts?limit=1&after=119'
    )
    expect(last.records[0]?.id).toBe('119')
  })

  it('reads an unwrapped contact and still rejects a mismatching requested ID', async () => {
    const { read } = await reader([contact, contact])
    expect((await read('contact.get', { id: '118' })).records).toEqual([contact])
    await expect(read('contact.get', { id: '119' })).rejects.toThrow(/identity_mismatch/)
  })

  it('rejects a missing list root and does not admit unwrapped lists or record-shape bypasses', async () => {
    const { read } = await reader([{ data: [contact] }])
    await expect(read('contact.list', {})).rejects.toThrow(/missing the declared response root/)
    const list = structuredClone(hubspotManifest) as any
    list.operations['contact.list'].response_root_path = null
    expect(() => parseConnectorDefinition(list)).toThrow(/declared response root/)
    const detail = structuredClone(hubspotManifest) as any
    detail.operations['contact.get'].response_shape = 'record'
    expect(() => parseConnectorDefinition(detail)).toThrow(/declared response root/)
  })

  it('preserves the stored Pipedrive manifest and rejects HubSpot writes', () => {
    expect(parseConnectorDefinition(pipedriveManifest)).toEqual(pipedriveManifest)
    const write = structuredClone(hubspotManifest) as any
    write.operations['contact.list'].method = 'POST'
    expect(() => parseConnectorDefinition(write)).toThrow()
  })
})
