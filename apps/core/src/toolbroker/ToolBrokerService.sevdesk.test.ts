import { describe, expect, it, vi } from 'vitest'

// The Broker, its adapter, parameter audit, signed cursor, persistence budgets and source
// reauthorization execute unchanged. External DB/runtime owners are injected through existing ports.
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../connectors/adapters/LegacyUconnectorBridge', () => ({ LegacyUconnectorBridge: class {} }))
vi.mock('../services/RuntimeInstanceHeartbeatService', () => ({ getRuntimeBuildMetadata: () => ({
  service_version: 'unit-test', build_commit: 'synthetic-offline-test', build_time: null,
  build_dirty: false, capability_registry_digest: null, metadata_source: 'unknown',
}) }))
vi.mock('./rollout/ToolBrokerRolloutService', () => ({ ToolBrokerRolloutService: class {},
  toToolBrokerRolloutPolicyEvidence: (value: unknown) => value }))
vi.mock('./capabilities/CapabilityGraphSnapshotService', () => ({ CapabilityGraphSnapshotService: class {} }))
vi.mock('./ToolBrokerRunService', () => ({ ToolBrokerRunService: class {},
  resolveToolBrokerServerRunLineage: () => null }))
vi.mock('./ToolBrokerSessionService', () => ({ ToolBrokerSessionService: class {},
  REUSABLE_SESSION_STATUSES: new Set(['active', 'idle']),
  buildBoundedToolBrokerSessionJson: (value: unknown) => value }))
vi.mock('./internal/InternalCapabilityExecutors', () => ({ defaultToolBrokerInternalCapabilityExecutors: () => [] }))
vi.mock('./internal/InternalCapabilityRead', () => ({ executeInternalCapabilityRead: vi.fn() }))

import { ToolBrokerService } from './ToolBrokerService'
import { BrokerRunAbortRegistry } from './BrokerRunAbortRegistry'
import { defaultSemanticConnectorAdapters } from './adapters/SemanticConnectorAdapters'
import type { ToolBrokerIntent } from './types'

const adapter = defaultSemanticConnectorAdapters().find((entry) => entry.adapter_id === 'sevdesk.invoice.semantic')!
const observedAt = '2026-10-18T14:00:00.000Z'
const parameters = ['limit', 'offset', 'countAll', 'embed', 'showAll', 'fulltextSearch',
  'contact[id]', 'contact[objectName]', 'startDate', 'endDate', 'status', 'invoiceNumber']

function invoice(id: number, invoiceDate = '2026-01-01') {
  return { id: String(id), objectName: 'Invoice', invoiceNumber: `RE-${id}`, invoiceDate,
    sumNet: '100.00', sumGross: '119.00', currency: 'EUR', status: '200',
    contact: { id: '42', objectName: 'Contact', name: 'WMV Synthetic Fixture' } }
}

function fixture(readPage: (offset: number, query: Record<string, unknown>) => {
  records: unknown[]; hasMore: boolean | null; nextOffset: number | null
}) {
  const connection = {
    id: 'sevdesk-1', tenant_id: 'tenant-1', display_name: 'sevDesk',
    base_url: 'https://my.sevdesk.de/api/v1', status: 'connected',
    credential_api_key_id: 'synthetic-credential-reference', credential_revision: 7,
    metadata_json: {}, write_access: { enabled: false, revision: 0 },
  }
  const operation = { method: 'GET', path: '/Invoice', operation_id: 'getInvoices',
    schema_json: { parameters: parameters.map((name) => ({ in: 'query', name })) } }
  const resource = { id: 'resource-invoice', tenant_id: 'tenant-1', connection_id: connection.id,
    discovery_run_id: 'discovery-1', discovery_current: true, resource_key: 'invoice',
    display_name: 'Invoice', source_type: 'openapi', sample_path: '/Invoice',
    operations_json: [operation, { method: 'GET', path: '/Invoice/{invoiceId}',
      operation_id: 'getInvoiceById', schema_json: { parameters: [] } }],
  }
  const snapshot = {
    reference: { id: '11111111-1111-4111-8111-111111111111',
      schema: 'sara.toolbroker.capability-graph.v1', graph_hash: 'a'.repeat(64),
      manifest_hash: 'b'.repeat(64), source_fingerprint: 'c'.repeat(64), generated_at: observedAt },
    input_versions: {},
    snapshot: {
      adapter_manifests: [adapter.adapter_manifest],
      capabilities: [{ card: adapter.capability_card, available: true, unavailable_reason: null,
        connection: { id: connection.id, display_name: connection.display_name,
          base_host: 'my.sevdesk.de', status: 'connected' },
        resource: { id: resource.id, resource_key: resource.resource_key, display_name: resource.display_name },
        source_modes: ['live'], coverage: { cached_record_count: 0, latest_sync_status: null,
          latest_sync_completed_at: null },
        rollout: { capability_id: adapter.capability_card.id, capability_version: '1.0.0',
          managed: true, stage: 'canary', execution_allowed: true, emergency_disabled: false,
          decision_id: 'synthetic-offline-decision', reason: 'Test port only; no live activation.' },
      }],
      connector_catalog: [{ id: connection.id, display_name: connection.display_name,
        base_host: 'my.sevdesk.de', status: 'connected', resources: [{ id: resource.id,
          resource_key: resource.resource_key, display_name: resource.display_name,
          source_type: 'openapi', operations: resource.operations_json }] }],
    },
  }
  let sequence = 0
  const states = new Map<string, Record<string, any>>()
  const runs = {
    createOrReplay: vi.fn(async (input: any) => {
      const run = { id: `broker-run-${++sequence}`, trace_id: `trace-${sequence}`, status: 'created',
        intent_json: input.intent, execution_snapshot_json: input.executionSnapshot,
        requested_by: input.requestedBy, agent_session_run_id: input.agentSessionRunId,
        capability_id: input.capabilityId, capability_version: input.capabilityVersion,
        adapter_key: input.adapterKey, adapter_version: input.adapterVersion,
        capability_graph_snapshot_id: input.capabilityGraphSnapshotId,
        result_json: null, error_json: null }
      states.set(run.id, run)
      return { fresh: true, run: { ...run } }
    }),
    get: vi.fn(async (_tenantId: string, runId: string) => states.get(runId)),
    transition: vi.fn(async (input: any) => {
      const state = states.get(input.runId)!
      state.status = input.to
      if (input.result !== undefined) state.result_json = input.result
      if (input.error !== undefined) state.error_json = input.error
      return { ...state }
    }),
    appendEvent: vi.fn(async () => ({})),
    resolvePersistedResult: vi.fn(async (run: any) => run.result_json),
    isCancellationRequested: vi.fn(async () => false),
  }
  const connector = {
    listConnections: vi.fn(async () => [connection]),
    listResources: vi.fn(async () => [resource]),
    getResourceActivation: vi.fn(async () => null),
    executeReadOperation: vi.fn(async (_tenantId: string, _connectionId: string,
      _resourceKey: string, input: any) => {
      const page = readPage(Number(input.query_params.offset ?? 0), input.query_params)
      return { response: { ok: true, status: 200, duration_ms: 1, body_bytes: 300,
        page_info: { has_more: page.hasMore, next_offset: page.nextOffset } },
        records: page.records, record_count: page.records.length }
    }),
  }
  const graphs = { getCurrentSnapshot: vi.fn(async () => snapshot),
    getSnapshotById: vi.fn(async (_tenantId: string, id: string) => id === snapshot.reference.id ? snapshot : null) }
  const rollout = { assertExecutionAllowed: vi.fn(async () => snapshot.snapshot.capabilities[0]!.rollout) }
  // Failure telemetry reads the run's creation timestamp; there is no persisted database in this test.
  const telemetryQuery = { select: () => telemetryQuery, where: () => telemetryQuery,
    executeTakeFirst: async () => null }
  const db = { selectFrom: () => telemetryQuery }
  const service = new ToolBrokerService(db as never, connector as never, runs as never,
    [adapter], rollout as never, new BrokerRunAbortRegistry(), graphs as never, {} as never, 1_000, [])
  const read = (patch: Partial<ToolBrokerIntent> = {}, actor = 'user-1') => service.read({
    tenantId: 'tenant-1', requestedBy: actor, capabilityGraphSnapshotId: snapshot.reference.id,
    intent: { operation: 'read', capability_id: adapter.capability_card.id, capability_version: '1.0.0',
      provider: 'sevdesk', connection_id: connection.id, entity: 'invoice', mode: 'latest_n',
      count: 2, query: 'WMV', result_level: 'preview', ...patch },
  })
  return { service, read, connector, connection, resource, snapshot, graphs, rollout, runs }
}

describe('sevDesk invoice Broker reads', () => {
  it('finds the newest invoices across provider pages without inventing a provider date sort', async () => {
    const f = fixture((offset) => offset === 0
      ? { records: Array.from({ length: 100 }, (_, index) => invoice(index + 1)), hasMore: true, nextOffset: 100 }
      : { records: [invoice(101, '2026-10-15'), invoice(102, '2026-10-18')], hasMore: false, nextOffset: null })
    const output = await f.read()
    expect(f.connector.executeReadOperation).toHaveBeenCalledTimes(2)
    expect(f.graphs.getCurrentSnapshot).not.toHaveBeenCalled()
    expect(f.graphs.getSnapshotById).toHaveBeenCalledWith('tenant-1', f.snapshot.reference.id)
    for (const call of f.connector.executeReadOperation.mock.calls) {
      expect(call.slice(0, 3)).toEqual(['tenant-1', 'sevdesk-1', 'invoice'])
      expect(call[3]).toMatchObject({ operation: { method: 'GET', path: '/Invoice' },
        query_params: { fulltextSearch: 'WMV', limit: 100, countAll: true, showAll: true, embed: 'contact' } })
      expect(call[3].query_params).not.toHaveProperty('sort_by')
      expect(call[3].query_params).not.toHaveProperty('orderByInvoiceNumber')
    }
    expect(f.connector.executeReadOperation.mock.calls[1]![3].query_params.offset).toBe(100)
    expect(output.result.records.map((record) => record.ref)).toEqual(['sevdesk:invoice:102', 'sevdesk:invoice:101'])
    expect(output.result.status).toBe('success')
    expect(output.result.coverage).toMatchObject({ status: 'complete_for_request', has_more: false,
      provider_page: 2, provider_returned_count: 102, provider_query_applied: true, negative_claims_allowed: false })
    expect(output.result.records[0]).toMatchObject({ provider: 'sevdesk', amount: 100,
      fields: { amount_basis: 'net', gross_amount: 119 } })
    expect(output.result.provenance.connection_ref).toBe('sevdesk-1')
  })

  it('continues the exact bounded scan and rejects a changed actor, query or credential epoch before egress', async () => {
    const f = fixture((offset) => offset < 1_000
      ? { records: Array.from({ length: 100 }, (_, index) => invoice(offset + index + 1)),
          hasMore: true, nextOffset: offset + 100 }
      : { records: [invoice(1_001, '2026-10-18')], hasMore: false, nextOffset: null })
    const first = await f.read()
    expect(f.connector.executeReadOperation).toHaveBeenCalledTimes(10)
    expect(first.result.status).toBe('partial')
    expect(first.result.coverage.has_more).toBe(true)
    const token = first.result.continuation?.token
    expect(typeof token).toBe('string')
    f.connector.executeReadOperation.mockClear()
    await expect(f.read({ read_cursor: token! }, 'other-user')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(f.read({ read_cursor: token!, query: 'other-term' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    f.connection.credential_revision = 8
    await expect(f.read({ read_cursor: token! })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(f.connector.executeReadOperation).not.toHaveBeenCalled()
    f.connection.credential_revision = 7
    const resumed = await f.read({ read_cursor: token! })
    expect(f.connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(f.connector.executeReadOperation.mock.calls[0]![3].query_params.offset).toBe(1_000)
    expect(resumed.result.records[0]!.ref).toBe('sevdesk:invoice:1001')
    expect(resumed.result.coverage).toMatchObject({ status: 'partial', has_more: false, negative_claims_allowed: false })
    expect(resumed.result.continuation?.token).toBeNull()
  })

  it('refuses stale parameter discovery rather than sending an unfiltered read', async () => {
    const f = fixture(() => ({ records: [], hasMore: false, nextOffset: null }))
    f.resource.operations_json[0]!.schema_json.parameters = [{ in: 'query', name: 'status' }]
    await expect(f.read()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT',
      safe_details: { undeclared_parameters: expect.arrayContaining(['fulltextSearch', 'offset', 'countAll']) } })
    expect(f.connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it.each(['verification_required', 'error'])(
    'does not replace sevDesk with another provider when its connection is %s', async (status) => {
      const f = fixture(() => ({ records: [], hasMore: false, nextOffset: null }))
      f.connection.status = status
      await expect(f.read()).rejects.toMatchObject({ code: 'CONNECTOR_UNAVAILABLE', provider: 'sevdesk' })
      expect(f.connector.executeReadOperation).not.toHaveBeenCalled()
    }
  )

  it('rejects a renamed foreign connection even when a pinned card points at it', async () => {
    const f = fixture(() => ({ records: [], hasMore: false, nextOffset: null }))
    f.connection.base_url = 'https://example.mocoapp.com/api/v1'
    await expect(f.read()).rejects.toMatchObject({ code: 'CONNECTOR_UNAVAILABLE', provider: 'sevdesk' })
    expect(f.connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('permits a global empty claim only for an explicitly exhausted unfiltered read', async () => {
    const f = fixture(() => ({ records: [], hasMore: false, nextOffset: null }))
    const output = await f.read({ mode: 'latest_n', count: 3, query: undefined })
    expect(f.connector.executeReadOperation.mock.calls[0]![3].query_params)
      .not.toHaveProperty('fulltextSearch')
    expect(output.result.coverage).toMatchObject({ status: 'complete_for_request', has_more: false,
      negative_claims_allowed: true, provider_query_applied: true })
    expect(output.result.warnings).toContainEqual(expect.objectContaining({
      code: 'SEVDESK_INVOICE_SCOPE_COMPLETE',
      message: expect.stringContaining('unfiltered sevDesk invoices'),
    }))
  })

  it('preserves an exhausted literal search finding while excluding a global empty-invoice claim', async () => {
    const f = fixture(() => ({ records: [], hasMore: false, nextOffset: null }))
    const output = await f.read({
      mode: 'search',
      count: 3,
      query: 'letzte drei Rechnungen',
    })
    expect(f.connector.executeReadOperation.mock.calls[0]![3].query_params)
      .toHaveProperty('fulltextSearch', 'letzte drei Rechnungen')
    expect(output.result.coverage).toMatchObject({
      status: 'complete_for_request',
      scope: 'search_scope',
      has_more: false,
      provider_query_applied: true,
      negative_claims_allowed: true,
    })
    expect(output.result.warnings).toContainEqual(expect.objectContaining({
      code: 'SEVDESK_INVOICE_SCOPE_COMPLETE',
      message: expect.stringMatching(
        /fulltextSearch=letzte drei Rechnungen.*do not establish that sevDesk has no invoices overall/
      ),
    }))
  })

  it('returns the newest three invoices from an unfiltered latest_n read', async () => {
    const f = fixture(() => ({
      records: [
        invoice(1, '2026-10-01'),
        invoice(3, '2026-10-18'),
        invoice(2, '2026-10-15'),
      ],
      hasMore: false,
      nextOffset: null,
    }))
    const output = await f.read({ mode: 'latest_n', count: 3, query: undefined })
    expect(f.connector.executeReadOperation.mock.calls[0]![3].query_params)
      .not.toHaveProperty('fulltextSearch')
    expect(output.result.records.map((record) => record.ref)).toEqual([
      'sevdesk:invoice:3',
      'sevdesk:invoice:2',
      'sevdesk:invoice:1',
    ])
    expect(output.result.coverage).toMatchObject({
      status: 'complete_for_request',
      returned_count: 3,
      provider_returned_count: 3,
      negative_claims_allowed: false,
    })
  })

  it('keeps unknown pagination and invalid dates partial', async () => {
    const unknown = fixture(() => ({ records: [], hasMore: null, nextOffset: null }))
    expect((await unknown.read()).result.coverage).toMatchObject({ status: 'partial',
      has_more: null, negative_claims_allowed: false })
    const invalid = fixture(() => ({ records: [invoice(1, 'invalid-date')], hasMore: false, nextOffset: null }))
    expect((await invalid.read()).result.coverage).toMatchObject({ status: 'partial', negative_claims_allowed: false })
  })
})
