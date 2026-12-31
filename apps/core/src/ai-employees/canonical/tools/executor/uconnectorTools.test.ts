import { beforeEach, describe, expect, it, vi } from 'vitest'

const listConnections = vi.hoisted(() => vi.fn())
const listResources = vi.hoisted(() => vi.fn())
const queryRecords = vi.hoisted(() => vi.fn())
const getResourceActivation = vi.hoisted(() => vi.fn())
const ensureResourceFreshForToolRead = vi.hoisted(() => vi.fn())
const snapshotById = vi.hoisted(() => vi.fn())

vi.mock('../../../../services/uconnector/UniversalConnectorService', () => ({
  UniversalConnectorService: class UniversalConnectorService {
    listConnections = listConnections
    listResources = listResources
    queryRecords = queryRecords
    getResourceActivation = getResourceActivation
    ensureResourceFreshForToolRead = ensureResourceFreshForToolRead
  },
}))

vi.mock(
  '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService')
    >()),
    CapabilityGraphSnapshotService: class CapabilityGraphSnapshotService {
      getSnapshotById = snapshotById
    },
  })
)

import { executeCanonicalAgentUconnectorTool } from './uconnectorTools'
import { buildCanonicalAgentRawConnectorFallbackPolicy } from '../surfaces/fallbackPolicy'

const tenantId = '11111111-1111-4111-8111-111111111111'
const connection = {
  id: 'pipedrive-connection',
  tenant_id: tenantId,
  display_name: 'Pipedrive',
  base_url: 'https://api.pipedrive.example/v1',
  auth_mode: 'api_key_header',
  auth_header_name: 'Authorization',
  auth_query_param_name: null,
  credential_api_key_id: 'credential-ref',
  openapi_url: null,
  postman_url: null,
  docs_url: null,
  status: 'connected',
  status_message: null,
  last_tested_at: null,
  last_discovered_at: null,
  last_error_json: null,
  metadata_json: {},
  created_at: '2026-07-11T08:00:00.000Z',
  updated_at: '2026-07-11T08:00:00.000Z',
  hat_ids: [],
}
const notes = {
  id: 'resource-notes',
  tenant_id: tenantId,
  connection_id: connection.id,
  discovery_run_id: 'discovery-1',
  resource_key: 'notes',
  display_name: 'Notes',
  description: null,
  source_type: 'openapi',
  sample_path: '/notes',
  operations_json: [{ method: 'GET', path: '/notes', operation_id: 'getNotes' }],
  schema_json: {},
  raw_json: {},
  created_at: '2026-07-11T08:00:00.000Z',
  updated_at: '2026-07-11T08:00:00.000Z',
}

function graph(capabilities: unknown[]) {
  return {
    reference: { id: 'snapshot-1' },
    snapshot: { capabilities },
  }
}

function semanticCapability(stage: 'canary' | 'default' = 'canary') {
  return {
    card: {
      id: 'pipedrive.interaction.semantic',
      version: '1.0.0',
      provider: 'pipedrive',
      entities: ['interaction'],
      modes: ['search', 'latest_n', 'get_detail'],
    },
    available: true,
    unavailable_reason: null,
    connection: {
      id: connection.id,
      display_name: connection.display_name,
      base_host: 'api.pipedrive.example',
      status: 'connected',
    },
    resource: {
      id: notes.id,
      resource_key: notes.resource_key,
      display_name: notes.display_name,
    },
    source_modes: ['live'],
    coverage: {
      cached_record_count: 0,
      latest_sync_status: null,
      latest_sync_completed_at: null,
    },
    rollout: {
      capability_id: 'pipedrive.interaction.semantic',
      capability_version: '1.0.0',
      managed: true,
      stage,
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: 'decision-1',
      reason: 'Test only.',
    },
  }
}

function context(
  payload: Record<string, unknown>,
  snapshotId: string | null = 'snapshot-1',
  rawConnectorFallbackPolicy?: ReturnType<typeof buildCanonicalAgentRawConnectorFallbackPolicy>
) {
  return {
    input: {
      tenantId,
      agentId: '22222222-2222-4222-8222-222222222222',
      toolName: 'uconnector_connection_action',
      payload,
      runtime:
        snapshotId || rawConnectorFallbackPolicy
          ? {
              capabilityGraphSnapshotId: snapshotId,
              ...(rawConnectorFallbackPolicy ? { rawConnectorFallbackPolicy } : {}),
            }
          : undefined,
    },
    db: {},
    parsed: { data: payload },
  } as any
}

describe('Canonical agent runtime raw uConnector semantic-primary policy', () => {
  beforeEach(() => {
    listConnections.mockReset()
    listResources.mockReset()
    queryRecords.mockReset()
    getResourceActivation.mockReset()
    ensureResourceFreshForToolRead.mockReset()
    snapshotById.mockReset()
    listConnections.mockResolvedValue([connection])
    listResources.mockResolvedValue([notes])
    getResourceActivation.mockResolvedValue(null)
    ensureResourceFreshForToolRead.mockResolvedValue({
      attempted: false,
      status: 'skipped',
      reason: 'test',
      sync_run_id: null,
      records_synced: 0,
      page_count: 0,
      coverage_before: null,
      coverage_after: null,
      warning: null,
    })
  })

  it('returns the complete tenant-scoped on-demand resource inventory with operations and activation', async () => {
    const resources = Array.from({ length: 35 }, (_, index) => ({
      ...notes,
      id: `resource-${index}`,
      resource_key: `resource_${index}`,
      operations_json: [{ method: 'GET', path: `/resource_${index}`, operation_id: `read${index}` }],
    }))
    listResources.mockResolvedValue(resources)
    getResourceActivation.mockResolvedValue({ activation: { status: 'active', object_type: 'contact' } })
    const result = JSON.parse((await executeCanonicalAgentUconnectorTool(context({
      action: 'list_resources', connection_id: connection.id,
    })))!)
    expect(listConnections).toHaveBeenCalledWith(tenantId)
    expect(listResources).toHaveBeenCalledWith(tenantId, connection.id)
    expect(result.resources.map((resource: any) => resource.resource_key)).toEqual(resources.map(resource => resource.resource_key))
    expect(result.resources[34]).toMatchObject({
      resource_key: resources[34].resource_key,
      operations: resources[34].operations_json,
      activation: { status: 'active', object_type: 'contact' },
    })
    expect(getResourceActivation).toHaveBeenLastCalledWith(tenantId, connection.id, resources[34].resource_key)
    expect(result.suggested_sources).toHaveLength(resources.length + 1)
    expect(queryRecords).not.toHaveBeenCalled()
    expect(ensureResourceFreshForToolRead).not.toHaveBeenCalled()
  })

  it('denies resource discovery for a connection outside the tenant before loading its resources', async () => {
    const result = JSON.parse((await executeCanonicalAgentUconnectorTool(context({
      action: 'list_resources', connection_id: 'foreign-connection',
    })))!)
    expect(result.error_code).toBe('NOT_FOUND')
    expect(listConnections).toHaveBeenCalledWith(tenantId)
    expect(listResources).not.toHaveBeenCalled()
    expect(getResourceActivation).not.toHaveBeenCalled()
  })

  it('redirects a broad raw query to the reviewed semantic capability from the pinned graph', async () => {
    snapshotById.mockResolvedValue(graph([semanticCapability()]))
    const payload = {
      action: 'query_records',
      connection_id: connection.id,
      resource_key: notes.resource_key,
      search: 'Fabian',
    }

    const raw = await executeCanonicalAgentUconnectorTool(context(payload))
    const result = JSON.parse(raw!)

    expect(result).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: {
        policy: 'semantic_broker_primary_path.v1',
        raw_action: 'query_records',
        connection_id: connection.id,
        resource_key: notes.resource_key,
        semantic_capabilities: [
          expect.objectContaining({ capability_id: 'pipedrive.interaction.semantic' }),
        ],
      },
      recovery: { tool_name: 'connected_system_read' },
    })
    expect(queryRecords).not.toHaveBeenCalled()
  })

  it('blocks an exact logically retired fallback before raw execution when the harness is unavailable', async () => {
    const retiredCapability = semanticCapability('default')
    const fallbackPolicy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [retiredCapability as any],
      retirementStates: [
        {
          capability_id: 'pipedrive.interaction.semantic',
          capability_version: '1.0.0',
          fallback_capability_id: 'pipedrive.interaction.search',
          fallback_capability_version: 'legacy-baseline',
          decision_id: 'retirement-1',
          action: 'retire',
        },
      ],
    })
    snapshotById.mockResolvedValue(graph([retiredCapability]))
    const payload = {
      action: 'query_records_all',
      connection_id: connection.id,
      resource_key: notes.resource_key,
      search: 'Fabian',
    }

    const raw = await executeCanonicalAgentUconnectorTool(
      context(payload, 'snapshot-1', fallbackPolicy)
    )
    const result = JSON.parse(raw!)

    expect(result).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: {
        policy: 'capability_local_fallback_retirement.v1',
        reason: 'capability_local_fallback_logically_retired',
        capability_id: 'pipedrive.interaction.semantic',
        capability_version: '1.0.0',
        fallback_capability_id: 'pipedrive.interaction.search',
        fallback_capability_version: 'legacy-baseline',
        rollout_stage: 'default',
        lifecycle: 'logically_retired',
      },
      recovery: { tool_name: 'connected_system_read' },
    })
    expect(snapshotById).not.toHaveBeenCalled()
    expect(queryRecords).not.toHaveBeenCalled()
  })

  it('fails closed instead of falling back to current graph state when the pinned graph is missing', async () => {
    snapshotById.mockResolvedValue(null)
    const payload = {
      action: 'query_records_all',
      connection_id: connection.id,
      resource_key: notes.resource_key,
    }

    const raw = await executeCanonicalAgentUconnectorTool(context(payload))
    const result = JSON.parse(raw!)

    expect(result).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      detected: {
        policy: 'semantic_broker_primary_path.v1',
        capability_graph_snapshot_id: 'snapshot-1',
      },
    })
    expect(queryRecords).not.toHaveBeenCalled()
  })

  it('keeps raw fallback available for a resource with no reviewed semantic card', async () => {
    snapshotById.mockResolvedValue(graph([]))
    queryRecords.mockResolvedValue({
      records: [],
      filters: [],
      sort: null,
      coverage: { mode: 'complete', warning: null },
      page_info: { has_more: false, next_offset: null, negative_claim_allowed: true },
    })
    const payload = {
      action: 'query_records',
      connection_id: connection.id,
      resource_key: notes.resource_key,
    }

    const raw = await executeCanonicalAgentUconnectorTool(context(payload))
    const result = JSON.parse(raw!)

    expect(result.action).toBe('query_records')
    expect(queryRecords).toHaveBeenCalledWith(
      tenantId,
      connection.id,
      notes.resource_key,
      expect.any(Object)
    )
  })
})
