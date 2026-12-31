import { describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import { formatToolBrokerError } from '../ai-employees/canonical/tools/executor/toolBrokerTools'
import type { UconnectorConnection, UconnectorResource } from '../services/uconnector/types'
import {
  ToolBrokerService,
  type ExecuteToolBrokerReadInput,
  type ExecuteToolBrokerReadOutput,
} from './ToolBrokerService'
import { brokerPagingQuery, compactBrokerPagingState, type BrokerPagingState } from './ToolBrokerPaging'
import { ToolBrokerError } from './errors/ToolBrokerError'
import { BrokerRunAbortRegistry } from './BrokerRunAbortRegistry'
import { defaultToolBrokerRuntimeAdapters } from './adapters/MocoInvoiceAdapter'
import { defaultSemanticConnectorAdapters } from './adapters/SemanticConnectorAdapters'
import type { ToolBrokerEffectiveRollout } from './rollout/ToolBrokerRolloutService'
import type { ToolBrokerIntent } from './types'

function adapterManifest(adapterId: string) {
  const adapter = defaultSemanticConnectorAdapters().find(
    (candidate) => candidate.adapter_id === adapterId
  )
  if (!adapter) throw new Error(`Missing test adapter ${adapterId}`)
  return adapter.adapter_manifest
}

function connection(id = 'moco-1'): UconnectorConnection {
  return {
    id,
    tenant_id: 'tenant-1',
    display_name: `MOCO ${id}`,
    base_url: 'https://tenant.mocoapp.com/api/v1',
    auth_mode: 'api_key_header',
    auth_header_name: 'Authorization',
    auth_query_param_name: null,
    credential_api_key_id: 'secret-ref',
    credential_revision: 7,
    write_access: {
      enabled: false,
      revision: 0,
      enabled_at: null,
      enabled_by: null,
    },
    openapi_url: null,
    postman_url: null,
    docs_url: null,
    status: 'connected',
    status_message: null,
    last_tested_at: null,
    last_discovered_at: null,
    last_error_json: null,
    metadata_json: {},
    created_at: '2026-07-09T10:00:00.000Z',
    updated_at: '2026-07-09T10:00:00.000Z',
    hat_ids: [],
  }
}

function connectorSourceTarget(overrides: Record<string, unknown> = {}) {
  return {
    connection_id: 'moco-1',
    resource_id: 'resource-invoices',
    resource_key: 'invoices',
    provider: 'moco',
    entity: 'invoice',
    capability_id: 'moco.invoice.semantic',
    capability_version: '2.0.0',
    adapter_id: 'moco.invoice.semantic',
    adapter_version: '2.0.0',
    credential_api_key_id: 'secret-ref',
    credential_revision: 7,
    ...overrides,
  }
}

function connectorSourceAuthorization(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'sara.toolbroker.source-authorization.v1',
    kind: 'source_set',
    email_scopes: [],
    connector_targets: [connectorSourceTarget(overrides)],
  }
}

function invoicesResource(path = '/invoices'): UconnectorResource {
  return {
    id: 'resource-invoices',
    tenant_id: 'tenant-1',
    connection_id: 'moco-1',
    discovery_run_id: 'discovery-1',
    resource_key: 'invoices',
    display_name: 'Invoices',
    description: null,
    source_type: 'openapi',
    sample_path: path,
    operations_json: [{ method: 'GET', path, operation_id: 'listInvoices' }],
    schema_json: {},
    raw_json: {},
    created_at: '2026-07-09T10:00:00.000Z',
    updated_at: '2026-07-09T10:00:00.000Z',
  }
}

function pipedriveConnection(): UconnectorConnection {
  return {
    ...connection('pipedrive-1'),
    display_name: 'Pipedrive',
    base_url: 'https://api.pipedrive.com/v1',
  }
}

function notesResource(): UconnectorResource {
  return {
    ...invoicesResource('/notes'),
    id: 'resource-notes',
    connection_id: 'pipedrive-1',
    resource_key: 'notes',
    display_name: 'Notes',
    operations_json: [{ method: 'GET', path: '/notes', operation_id: 'getNotes' }],
  }
}

function pipedriveRecord(externalId: number) {
  return {
    id: `record-${externalId}`,
    tenant_id: 'tenant-1',
    connection_id: 'pipedrive-1',
    activation_id: 'activation-notes',
    resource_key: 'notes',
    external_id: String(externalId),
    object_ref_id: null,
    display_name: `@Erika Muster note ${externalId}`,
    payload_hash: `hash-${externalId}`,
    payload_json: {
      id: externalId,
      content: `<a href="/users/23788188">@Erika Muster</a> note ${externalId}`,
      add_time: `2026-07-${String((externalId % 9) + 1).padStart(2, '0')}T10:00:00Z`,
      deal_id: externalId,
      deal: { title: `Deal ${externalId}` },
      user: { name: 'Alex Example' },
    },
    last_sync_run_id: 'sync-1',
    last_seen_at: '2026-07-10T12:00:00.000Z',
    last_synced_at: '2026-07-10T12:00:00.000Z',
    deleted_remote_at: null,
    created_at: '2026-07-10T12:00:00.000Z',
    updated_at: '2026-07-10T12:00:00.000Z',
  }
}

function runLedger(existing?: {
  status: string
  result_json?: unknown
  error_json?: unknown
  requested_by?: string | null
  agent_session_run_id?: string | null
  execution_snapshot_json?: Record<string, unknown>
  capability_id?: string
  capability_version?: string
  adapter_key?: string
  adapter_version?: string
  idempotency_key?: string
}) {
  const terminal = existing?.status === 'completed' || existing?.status === 'partial'
  const state: Record<string, any> = {
    id: 'broker-run-1',
    trace_id: 'trace-1',
    status: existing?.status ?? 'created',
    result_json: existing?.result_json ?? null,
    error_json: existing?.error_json ?? null,
    requested_by: existing?.requested_by ?? null,
    agent_session_run_id: existing?.agent_session_run_id ?? null,
    execution_snapshot_json:
      existing?.execution_snapshot_json ??
      ({
        target: {
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
        ...(terminal
          ? {
              source_authorization: connectorSourceAuthorization(),
            }
          : {}),
      } as Record<string, unknown>),
    capability_id: existing?.capability_id ?? 'moco.invoice.semantic',
    capability_version: existing?.capability_version ?? '2.0.0',
    adapter_key: existing?.adapter_key ?? 'moco.invoice.semantic',
    adapter_version: existing?.adapter_version ?? '2.0.0',
    normalized_schema_version: 'semantic.preview.v1',
    capability_graph_snapshot_id: '11111111-1111-4111-8111-111111111111',
    intent_json: { ...latestIntent(), coverage_goal: 'bounded' },
    idempotency_key:
      existing?.idempotency_key ?? 'toolbroker-brief:workplanner-run-1:source-billing:attempt:2',
  }
  const appendedEvents: Array<Record<string, any>> = []
  return {
    state,
    appendedEvents,
    create: vi.fn(async (input: any) =>
      existing
        ? { ...state }
        : {
            ...state,
            requested_by: input.requestedBy ?? null,
            agent_session_run_id: input.agentSessionRunId ?? null,
            capability_id: input.capabilityId,
            capability_version: input.capabilityVersion,
            adapter_key: input.adapterKey ?? null,
            adapter_version: input.adapterVersion ?? null,
            normalized_schema_version: input.normalizedSchemaVersion,
            capability_graph_snapshot_id: input.capabilityGraphSnapshotId ?? null,
            intent_json: input.intent,
            execution_snapshot_json: {
              ...(input.executionSnapshot ?? {}),
              ...(input.serverRunLineage
                ? {
                    server_run_lineage: {
                      schema: 'sara.toolbroker.server-run-lineage.v1',
                      kind: input.serverRunLineage.kind,
                      run_id: input.serverRunLineage.runId,
                    },
                  }
                : {}),
            },
          }
    ),
    createOrReplay: vi.fn(async (input: any) => ({
      fresh: !existing,
      run: existing
        ? { ...state }
        : {
            ...state,
            requested_by: input.requestedBy ?? null,
            agent_session_run_id: input.agentSessionRunId ?? null,
            capability_id: input.capabilityId,
            capability_version: input.capabilityVersion,
            adapter_key: input.adapterKey ?? null,
            adapter_version: input.adapterVersion ?? null,
            normalized_schema_version: input.normalizedSchemaVersion,
            capability_graph_snapshot_id: input.capabilityGraphSnapshotId ?? null,
            intent_json: input.intent,
            execution_snapshot_json: {
              ...(input.executionSnapshot ?? {}),
              ...(input.serverRunLineage
                ? {
                    server_run_lineage: {
                      schema: 'sara.toolbroker.server-run-lineage.v1',
                      kind: input.serverRunLineage.kind,
                      run_id: input.serverRunLineage.runId,
                    },
                  }
                : {}),
            },
          },
    })),
    get: vi.fn(async () => ({ ...state })),
    transition: vi.fn(async (input: any) => {
      state.status = input.to
      if (input.result !== undefined) state.result_json = input.result
      if (input.error !== undefined) state.error_json = input.error
      return { ...state }
    }),
    appendEvent: vi.fn(async (input: Record<string, any>) => {
      appendedEvents.push(input)
      return {}
    }),
    resolvePersistedResult: vi.fn(async () => state.result_json),
    isCancellationRequested: vi.fn(async () => false),
  }
}

function rolloutGate() {
  return {
    assertExecutionAllowed: vi.fn(
      async (
        _tenantId: string,
        capabilityId: string,
        version: string
      ): Promise<ToolBrokerEffectiveRollout> => ({
        capability_id: capabilityId,
        capability_version: version,
        managed: false,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
        reason: null,
      })
    ),
  }
}

function graphSnapshots(options?: { connectionIds?: string[]; resourceKey?: string }) {
  const connectionIds = options?.connectionIds ?? ['moco-1']
  const resourceKey = options?.resourceKey ?? 'invoices'
  const snapshot = {
    reference: {
      id: '11111111-1111-4111-8111-111111111111',
      schema: 'sara.toolbroker.capability-graph.v1',
      graph_hash: 'a'.repeat(64),
      manifest_hash: 'b'.repeat(64),
      source_fingerprint: 'c'.repeat(64),
      generated_at: '2026-07-10T12:00:00.000Z',
    },
    input_versions: {},
    snapshot: {
      adapter_manifests: [adapterManifest('moco.invoice.semantic')],
      capabilities: connectionIds.map((connectionId) => ({
        card: {
          id: 'moco.invoice.semantic',
          version: '2.0.0',
          provider: 'moco',
        },
        available: true,
        unavailable_reason: null,
        connection: {
          id: connectionId,
          display_name: `MOCO ${connectionId}`,
          base_host: 'tenant.mocoapp.com',
          status: 'connected',
        },
        resource: {
          id: resourceKey === 'invoices' ? 'resource-invoices' : `resource-${resourceKey}`,
          resource_key: resourceKey,
          display_name: resourceKey,
        },
        source_modes: ['live'],
        coverage: {
          cached_record_count: 0,
          latest_sync_status: null,
          latest_sync_completed_at: null,
        },
        rollout: {
          capability_id: 'moco.invoice.semantic',
          capability_version: '2.0.0',
          managed: true,
          stage: 'canary',
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: 'decision-1',
          reason: 'Test capability.',
        },
      })),
      connector_catalog: connectionIds.map((connectionId) => ({
        id: connectionId,
        display_name: `MOCO ${connectionId}`,
        base_host: 'tenant.mocoapp.com',
        status: 'connected',
        resources: [
          {
            id: resourceKey === 'invoices' ? 'resource-invoices' : `resource-${resourceKey}`,
            resource_key: resourceKey,
            display_name: resourceKey,
            source_type: 'openapi',
            operations: [{ method: 'GET', path: '/invoices', operation_id: 'listInvoices' }],
          },
        ],
      })),
    },
  }
  return {
    getCurrentSnapshot: vi.fn(async () => snapshot),
    getSnapshotById: vi.fn(async (_tenantId: string, id: string) =>
      id === snapshot.reference.id ? snapshot : null
    ),
  }
}

function mocoLatestGraphSnapshots(options?: { connectionIds?: string[] }) {
  const connectionIds = options?.connectionIds ?? ['moco-1']
  const adapter = defaultToolBrokerRuntimeAdapters().find(
    (candidate) => candidate.capability_card.id === 'moco.invoice.latest_n'
  )
  if (!adapter) throw new Error('Missing reviewed MOCO invoice adapter')
  const snapshot = {
    reference: {
      id: '22222222-2222-4222-8222-222222222222',
      schema: 'sara.toolbroker.capability-graph.v1',
      graph_hash: 'd'.repeat(64),
      manifest_hash: 'e'.repeat(64),
      source_fingerprint: 'f'.repeat(64),
      generated_at: '2026-08-23T12:00:00.000Z',
    },
    input_versions: {},
    snapshot: {
      adapter_manifests: [adapter.adapter_manifest],
      capabilities: connectionIds.map((connectionId) => ({
        card: adapter.capability_card,
        available: true,
        unavailable_reason: null,
        connection: {
          id: connectionId,
          display_name: `MOCO ${connectionId}`,
          base_host: 'tenant.mocoapp.com',
          status: 'connected',
        },
        resource: {
          id: 'resource-invoices',
          resource_key: 'invoices',
          display_name: 'Invoices',
        },
        source_modes: ['live'],
        coverage: {
          cached_record_count: 0,
          latest_sync_status: null,
          latest_sync_completed_at: null,
        },
        rollout: {
          capability_id: adapter.capability_card.id,
          capability_version: adapter.capability_card.version,
          managed: true,
          stage: 'canary',
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: 'decision-moco-latest',
          reason: 'Reviewed MOCO invoice capability.',
        },
      })),
      connector_catalog: connectionIds.map((connectionId) => ({
        id: connectionId,
        display_name: `MOCO ${connectionId}`,
        base_host: 'tenant.mocoapp.com',
        status: 'connected',
        resources: [
          {
            id: 'resource-invoices',
            resource_key: 'invoices',
            display_name: 'Invoices',
            source_type: 'openapi',
            operations: [{ method: 'GET', path: '/invoices', operation_id: 'listInvoices' }],
          },
        ],
      })),
    },
  }
  return {
    getCurrentSnapshot: vi.fn(async () => snapshot),
    getSnapshotById: vi.fn(async (_tenantId: string, id: string) =>
      id === snapshot.reference.id ? snapshot : null
    ),
  }
}

function pipedriveGraphSnapshots() {
  const snapshot = {
    reference: {
      id: '22222222-2222-4222-8222-222222222222',
      schema: 'sara.toolbroker.capability-graph.v1',
      graph_hash: 'd'.repeat(64),
      manifest_hash: 'e'.repeat(64),
      source_fingerprint: 'f'.repeat(64),
      generated_at: '2026-07-10T12:00:00.000Z',
    },
    input_versions: {},
    snapshot: {
      adapter_manifests: [adapterManifest('pipedrive.interaction.semantic')],
      capabilities: [
        {
          card: {
            id: 'pipedrive.interaction.semantic',
            version: '1.0.0',
            provider: 'pipedrive',
          },
          available: true,
          unavailable_reason: null,
          connection: {
            id: 'pipedrive-1',
            display_name: 'Pipedrive',
            base_host: 'api.pipedrive.com',
            status: 'connected',
          },
          resource: {
            id: 'resource-notes',
            resource_key: 'notes',
            display_name: 'Notes',
          },
          source_modes: ['synced', 'live'],
          coverage: {
            cached_record_count: 224,
            latest_sync_status: 'completed',
            latest_sync_completed_at: '2026-07-10T12:00:00.000Z',
          },
          rollout: {
            capability_id: 'pipedrive.interaction.semantic',
            capability_version: '1.0.0',
            managed: true,
            stage: 'canary',
            execution_allowed: true,
            emergency_disabled: false,
            decision_id: 'decision-pipedrive',
            reason: 'Test capability.',
          },
        },
      ],
      connector_catalog: [
        {
          id: 'pipedrive-1',
          display_name: 'Pipedrive',
          base_host: 'api.pipedrive.com',
          status: 'connected',
          resources: [
            {
              id: 'resource-notes',
              resource_key: 'notes',
              display_name: 'Notes',
              source_type: 'openapi',
              operations: [{ method: 'GET', path: '/notes', operation_id: 'getNotes' }],
            },
          ],
        },
      ],
    },
  }
  return {
    getCurrentSnapshot: vi.fn(async () => snapshot),
    getSnapshotById: vi.fn(async (_tenantId: string, id: string) =>
      id === snapshot.reference.id ? snapshot : null
    ),
  }
}

function dolibarrConnection(): UconnectorConnection {
  return {
    ...connection('dolibarr-1'),
    display_name: 'Dolibarr',
    base_url: 'https://erp.example.invalid/api/index.php',
  }
}

function dolibarrResource(
  key: 'invoices' | 'thirdparties',
  parameters: string[]
): UconnectorResource {
  return {
    ...invoicesResource(`/${key}`),
    id: `resource-dolibarr-${key}`,
    connection_id: 'dolibarr-1',
    resource_key: key,
    display_name: key,
    operations_json: [
      {
        method: 'GET',
        path: `/${key}`,
        operation_id: `list-${key}`,
        schema_json: { parameters: parameters.map((name) => ({ in: 'query', name })) },
      },
    ],
  }
}

function dolibarrGraphSnapshots() {
  const base = pipedriveGraphSnapshots()
  return {
    getCurrentSnapshot: vi.fn(async () => {
      const snapshot = structuredClone(await base.getCurrentSnapshot())
      const capability = snapshot.snapshot.capabilities[0]!
      snapshot.snapshot.adapter_manifests = [adapterManifest('dolibarr.invoice.semantic')]
      capability.card = { id: 'dolibarr.invoice.semantic', version: '1.0.0', provider: 'dolibarr' }
      capability.connection = {
        id: 'dolibarr-1',
        display_name: 'Dolibarr',
        base_host: 'erp.example.invalid',
        status: 'connected',
      }
      capability.resource = {
        id: 'resource-dolibarr-invoices',
        resource_key: 'invoices',
        display_name: 'invoices',
      }
      capability.rollout = {
        ...capability.rollout,
        capability_id: 'dolibarr.invoice.semantic',
        capability_version: '1.0.0',
      }
      snapshot.snapshot.connector_catalog = [
        {
          id: 'dolibarr-1',
          display_name: 'Dolibarr',
          base_host: 'erp.example.invalid',
          status: 'connected',
          resources: [
            {
              id: 'resource-dolibarr-invoices',
              resource_key: 'invoices',
              display_name: 'invoices',
              source_type: 'openapi',
              operations: [{ method: 'GET', path: '/invoices', operation_id: 'list-invoices' }],
            },
          ],
        },
      ]
      return snapshot
    }),
    getSnapshotById: vi.fn(async () => null),
  }
}

function createService(
  connector: unknown,
  runs: unknown,
  rollout = rolloutGate(),
  aborts: BrokerRunAbortRegistry | undefined = undefined,
  graphs: unknown = graphSnapshots(),
  sessions?: unknown,
  cancellationPollMs?: number
) {
  return new ToolBrokerService(
    undefined as any,
    connector as any,
    runs as any,
    undefined,
    rollout as any,
    aborts,
    graphs as any,
    sessions as any,
    cancellationPollMs
  )
}

function latestIntent(connectionId?: string) {
  return {
    operation: 'read',
    entity: 'invoice',
    mode: 'latest_n',
    provider: 'moco',
    count: 3,
    result_level: 'preview',
    ...(connectionId ? { connection_id: connectionId } : {}),
  }
}

function mocoLatestCapabilityIntent(connectionId?: string) {
  return {
    operation: 'read',
    capability_id: 'moco.invoice.latest_n',
    entity: 'invoice',
    mode: 'latest_n',
    count: 3,
    result_level: 'preview',
    ...(connectionId ? { connection_id: connectionId } : {}),
  }
}

describe('Tool Broker chat continuation', () => {
  const intent: ToolBrokerIntent = {
    operation: 'read', entity: 'workspace', mode: 'read', result_level: 'preview',
    workspace: { domain: 'knowledge', read_mode: 'search', question: 'same selector', answer_contract: 'list' },
  }
  const input = {
    tenantId: 'tenant', requestedBy: 'owner', chatThreadId: 'thread', agentSessionId: 'agent-session',
    toolBrokerSessionId: 'broker-session', surface: 'chat', intent, pageNext: true,
    dataQueryAll: true, workspaceResultFits: () => false,
  } satisfies Omit<ExecuteToolBrokerReadInput, 'agentSessionRunId'>
  const root = { id: 'root', agent_session_run_id: 'first-turn', tool_broker_session_id: input.toolBrokerSessionId }
  const page = (id: string, records: unknown[], token: string | null = null): ExecuteToolBrokerReadOutput => ({
    broker_run_id: id, trace_id: 'trace',
    capability: { id: 'workspace.read', version: '1', adapter_id: 'sara', adapter_version: '1' },
    suggested_sources: [],
    result: {
      status: 'success', records, continuation: { supported: true, token },
      coverage: { has_more: token !== null, returned_count: records.length },
      provenance: { source_refs: [] }, warnings: [],
    } as ExecuteToolBrokerReadOutput['result'],
  })

  function fixture(pending: BrokerPagingState['pending'], rootSessionOverrides?: {
    status?: string
    expiresAt?: Date
  }) {
    const state: BrokerPagingState = {
      schema: 'sara.broker-paging.v1', query: brokerPagingQuery(intent), thread: input.chatThreadId,
      surface: 'chat', version: 1, rootRunId: root.id, rootTask: { kind: 'source', intent, key: 'root-key' },
      pending, deferred: [], visited: ['root-key'], pages: 1,
    }
    let saved = compactBrokerPagingState(state)
    const rootSession = {
      status: 'active', expiresAt: new Date('9999-12-31T00:00:00Z'), ...rootSessionOverrides,
    }
    const receipt = {
      tenant: input.tenantId, owner: input.requestedBy, thread: input.chatThreadId,
      session: input.agentSessionId, broker: input.toolBrokerSessionId,
      run: 'other-previous-turn-page', key: 'exact-read-key',
    }
    const query = async (statement: string, parameters: unknown[]) => {
      const bound = (comparison: RegExp) => {
        const match = comparison.exec(statement)
        expect(match, statement).not.toBeNull()
        return parameters[Number(match![1]) - 1]
      }
      const matchesChat = (scope: typeof receipt) => {
        expect(statement).toContain('"tool_broker_session"')
        expect(statement).toContain("surface = 'chat'")
        expect(statement).toContain('"tool_broker_session"."id" = "tool_broker_run"."tool_broker_session_id"')
        const statusList = /"status" in \(((?:\$\d+, )*\$\d+)\)/.exec(statement)
        const statuses = Array.from(statusList?.[1].matchAll(/\$(\d+)/g) ?? [],
          ([, index]) => parameters[Number(index) - 1])
        const now = bound(/"expires_at" > \$(\d+)/) as Date
        return bound(/"tenant_id" = \$(\d+)/) === scope.tenant &&
          bound(/"requested_by" = \$(\d+)/) === scope.owner &&
          bound(/"chat_thread_id" = \$(\d+)/) === scope.thread &&
          bound(/\bagent_session_id = \$(\d+)/) === scope.session &&
          scope.broker === root.tool_broker_session_id &&
          statuses.includes(rootSession.status) && rootSession.expiresAt > now
      }
      const selected = (rows: unknown[]) => ({ command: 'SELECT', rows, rowCount: rows.length })
      if (statement.startsWith('update')) {
        expect(bound(/\bid = \$(\d+)/)).toBe(root.id)
        expect(bound(/\bagent_session_run_id = \$(\d+)/)).toBe(root.agent_session_run_id)
        expect(bound(/\btool_broker_session_id = \$(\d+)/)).toBe(root.tool_broker_session_id)
        const version = bound(/::integer, 0\) = \$(\d+)/)
        const rowCount = version === saved.version ? 1 : 0
        if (rowCount) saved = JSON.parse(String(parameters[0]))
        return { command: 'UPDATE', rows: [], rowCount }
      }
      if (statement.startsWith('select "result_json"')) {
        const match = matchesChat(receipt) && bound(/"id" = \$(\d+)/) === receipt.run &&
          bound(/"idempotency_key" = \$(\d+)/) === receipt.key
        return selected(match ? [{ result_json: page(receipt.run, [{ full_record_cursor: 'signed-content' }]) }] : [])
      }
      if (statement.startsWith('select "id", "plan_json"')) {
        expect(statement).toContain('order by "created_at" desc')
        const match = matchesChat({ ...receipt, tenant: input.tenantId, owner: input.requestedBy,
          thread: input.chatThreadId, session: input.agentSessionId, broker: input.toolBrokerSessionId }) &&
          bound(/\{s13_paging,query\}' = \$(\d+)/) === state.query
        return selected(match ? [{ ...root, plan_json: { s13_paging: saved } }] : [])
      }
      // The lookup for a call that left selectors out sees the same root under the same scope.
      if (statement.startsWith('select * from (select distinct on')) {
        const match = matchesChat({ ...receipt, tenant: input.tenantId, owner: input.requestedBy,
          thread: input.chatThreadId, session: input.agentSessionId, broker: input.toolBrokerSessionId })
        return selected(match ? [{ ...root, plan_json: { s13_paging: saved } }] : [])
      }
      expect(statement).toContain('NOT (octet_length')
      return selected([])
    }
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
      connect: async () => ({ query, release() {} }), end: async () => {},
    } as any }) })
    const service = new ToolBrokerService(db)
    const readMeasured = vi.spyOn(service as unknown as {
      readMeasured(input: ExecuteToolBrokerReadInput): Promise<ExecuteToolBrokerReadOutput>
    }, 'readMeasured')
    return { service, readMeasured, receipt, savedVersion: () => saved.version }
  }

  const source = {
    kind: 'source', key: 'next-page', intent: { ...intent, workspace: { ...intent.workspace!, knowledge_cursor: 'page-2' } },
  } satisfies BrokerPagingState['pending'][number]

  it('resumes page two from a reusable prior broker session in the same chat and agent session', async () => {
    const { service, readMeasured, savedVersion } = fixture([source])
    const next = { ...input, agentSessionRunId: 'second-turn', toolBrokerSessionId: 'new-broker-session' }
    readMeasured.mockResolvedValueOnce(page('second-page', [{ ref: 'record-2' }]))

    const result = await service.read(next)

    expect(result.result.records).toEqual([{ ref: 'record-2' }])
    expect(readMeasured).toHaveBeenCalledTimes(1)
    expect(readMeasured).toHaveBeenCalledWith(expect.objectContaining({
      agentSessionRunId: next.agentSessionRunId,
      toolBrokerSessionId: next.toolBrokerSessionId,
      intent: source.intent,
    }))
    expect(savedVersion()).toBe(2)
  })

  it.each([
    { reason: 'closed broker session', rootSession: { status: 'closed' }, overrides: {} },
    { reason: 'expired broker session', rootSession: { expiresAt: new Date(0) }, overrides: {} },
    { reason: 'another thread', rootSession: {}, overrides: { chatThreadId: 'foreign-thread' } },
    { reason: 'another agent session', rootSession: {}, overrides: { agentSessionId: 'foreign-session' } },
    { reason: 'another requester', rootSession: {}, overrides: { requestedBy: 'foreign-owner' } },
  ])('requires a restart when the matching root belongs to $reason', async ({ rootSession, overrides }) => {
    const { service, readMeasured, savedVersion } = fixture([source], rootSession)

    await expect(service.read({
      ...input, agentSessionRunId: 'second-turn', toolBrokerSessionId: 'new-broker-session', ...overrides,
    })).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE', message: expect.stringContaining('first page') })
    expect(readMeasured).not.toHaveBeenCalled()
    expect(savedVersion()).toBe(1)
  })

  it('advances three separate turns on the original root and asks for an explicit restart when selectors change', async () => {
    const { service, readMeasured, savedVersion } = fixture([source])
    for (const index of [2, 3, 4]) {
      readMeasured.mockResolvedValueOnce(page('run-' + index, [{ ref: 'record-' + index }], index < 4 ? 'page-' + (index + 1) : null))
      const read = await service.read({ ...input, agentSessionRunId: 'turn-' + index })
      expect(read.result.records).toEqual([{ ref: 'record-' + index }])
      expect(read.paging?.has_more).toBe(index < 4)
      expect(readMeasured).toHaveBeenLastCalledWith(expect.objectContaining({
        agentSessionRunId: 'turn-' + index,
        intent: expect.objectContaining({ workspace: expect.objectContaining({ knowledge_cursor: 'page-' + index }) }),
      }))
    }
    expect(savedVersion()).toBe(4)
    await expect(service.read({ ...input, agentSessionRunId: 'new-turn',
      intent: { ...intent, workspace: { ...intent.workspace!, question: 'changed selector' } },
    })).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE', message: expect.stringContaining('first page') })
    await expect(service.read({ ...input, agentSessionRunId: 'new-turn', chatThreadId: 'empty-thread' }))
      .rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE', message: expect.stringContaining('first page') })
    expect(readMeasured).toHaveBeenCalledTimes(3)
  })

  it('opens only the exact authorized receipt and sends its signed position through the current source read', async () => {
    const { service, readMeasured, receipt } = fixture([{
      kind: 'content_of', intent, offset: 0, runId: 'other-previous-turn-page', readKey: 'exact-read-key',
    }])
    const next = { ...input, agentSessionRunId: 'current-turn', toolBrokerSessionId: 'new-broker-session' }
    for (const key of ['tenant', 'owner', 'thread', 'session', 'broker', 'run', 'key'] as const) {
      const original = receipt[key]
      receipt[key] = 'foreign'
      await expect(service.read(next)).rejects.toMatchObject({ error_class: 'PAGING_RECEIPT_UNAVAILABLE' })
      receipt[key] = original
    }
    expect(readMeasured).not.toHaveBeenCalled()
    const denied = new ToolBrokerError({ code: 'AUTHORIZATION_DENIED', message: 'Source access revoked.' })
    readMeasured.mockRejectedValueOnce(denied)
    await expect(service.read(next)).rejects.toBe(denied)
    expect(readMeasured).toHaveBeenLastCalledWith(expect.objectContaining({
      agentSessionRunId: next.agentSessionRunId,
      intent: expect.objectContaining({ workspace: expect.objectContaining({ knowledge_cursor: 'signed-content' }) }),
    }))
    readMeasured.mockResolvedValueOnce(page('current-source-page', [{ ref: 'current-record' }]))
    const result = await service.read(next)
    expect(result.result.records).toEqual([{ ref: 'current-record' }])
  })

  it('allows exactly one concurrent turn to persist the same prior root version', async () => {
    const { service, readMeasured, savedVersion } = fixture([source])
    let release!: () => void
    const bothRead = new Promise<void>(resolve => { release = resolve })
    readMeasured.mockImplementation(async request => {
      if (readMeasured.mock.calls.length === 2) release()
      await bothRead
      return page(request.agentSessionRunId!, [{ ref: 'record-2' }])
    })
    const outcomes = await Promise.allSettled(['turn-2a', 'turn-2b'].map(agentSessionRunId =>
      service.read({ ...input, agentSessionRunId })))
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'fulfilled' }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'RUN_ALREADY_ACTIVE' }) }),
    ]))
    expect(savedVersion()).toBe(2)
  })
})

describe('ToolBrokerService', () => {
  it('returns ordered full child results and a normalized error for each selected provider', async () => {
    const service = Object.assign(Object.create(ToolBrokerService.prototype), {
      internalExecutors: [],
    }) as ToolBrokerService
    const read = vi.spyOn(service, 'read').mockImplementation(async (input) => {
      if (input.intent.provider === 'moco') {
        throw new ToolBrokerError({
          code: 'CONNECTOR_UNAVAILABLE',
          message: 'The selected connector is unavailable.',
          retryable: false,
          provider: 'moco',
        })
      }
      return {
        broker_run_id: 'run-pipedrive',
        trace_id: 'trace-pipedrive',
        capability: {
          id: 'crm.deal.search',
          version: '1.0.0',
          adapter_id: 'pipedrive.crm',
          adapter_version: '1.0.0',
        },
        result: { records: [{ ref: 'pipedrive:deal:1' }], continuation: { token: 'next' } },
        suggested_sources: [],
      } as any
    })

    const result = await service.readMany({
      tenantId: 'tenant-1',
      intent: {
        operation: 'read',
        entity: 'deal',
        mode: 'search',
        result_level: 'preview',
        providers: ['pipedrive', 'moco'],
      },
    })

    expect(read.mock.calls.map(([input]) => input.intent.provider)).toEqual(['pipedrive', 'moco'])
    expect(result).toMatchObject({ mode: 'multi_source', status: 'partial' })
    expect(result.sources[0]).toMatchObject({
      provider: 'pipedrive',
      broker_run_id: 'run-pipedrive',
      status: 'success',
      output: {
        result: {
          records: [{ ref: 'pipedrive:deal:1' }],
          continuation: { token: 'next' },
        },
      },
    })
    expect(result.sources[1]).toMatchObject({
      provider: 'moco',
      status: 'error',
      error: { code: 'CONNECTOR_UNAVAILABLE' },
    })
  })

  it('links an in-flight Broker run to its durable session before provider execution', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 1, date: '2026-07-09', identifier: 'AR-1' }],
      })),
    }
    const sessions = {
      markBrokerRunActive: vi.fn(async () => ({})),
      attachBrokerRun: vi.fn(async () => ({})),
      close: vi.fn(async () => ({})),
    }
    const service = createService(
      connector,
      runLedger(),
      rolloutGate(),
      undefined,
      graphSnapshots(),
      sessions
    )

    await service.read({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
      toolBrokerSessionId: 'broker-session-1',
      intent: latestIntent(),
    })

    expect(sessions.markBrokerRunActive).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sessionId: 'broker-session-1',
      brokerRunId: 'broker-run-1',
      agentSessionRunId: 'agent-run-1',
    })
    expect(sessions.attachBrokerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        sessionId: 'broker-session-1',
        brokerRunId: 'broker-run-1',
        eventType: 'broker.read.completed',
      })
    )
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
  })

  it('releases a failed provider read back to an idle durable session', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: false, status: 401, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 0,
        records: [],
      })),
    }
    const sessions = {
      markBrokerRunActive: vi.fn(async () => ({})),
      attachBrokerRun: vi.fn(async () => ({})),
      close: vi.fn(async () => ({})),
    }
    const runs = runLedger()
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      undefined,
      graphSnapshots(),
      sessions
    )

    await expect(
      service.read({
        tenantId: 'tenant-1',
        agentSessionRunId: 'agent-run-1',
        toolBrokerSessionId: 'broker-session-1',
        intent: latestIntent(),
      })
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH_REJECTED', retryable: false })

    expect(sessions.attachBrokerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        sessionId: 'broker-session-1',
        brokerRunId: 'broker-run-1',
        eventType: 'broker.read.failed',
        summary: expect.objectContaining({ status: 'error', error_code: 'PROVIDER_AUTH_REJECTED' }),
        statePatch: {
          last_error: expect.objectContaining({
            schema: 'sara.tool-broker-error.v2',
            code: 'PROVIDER_AUTH_REJECTED',
            retryable: false,
            runtime_retryable: false,
            recovery: {
              strategy: 'refresh_connection_credential',
              automatic: false,
            },
          }),
        },
      })
    )
    const persistedError = runs.state.error_json
    const terminalEvent = runs.appendedEvents.find(
      (input) => input.eventType === 'broker.read.failed'
    )
    expect(terminalEvent).toBeDefined()
    expect(terminalEvent?.safeDetail?.error).toEqual(persistedError)
    expect(terminalEvent?.safeDetail).toMatchObject({
      error_class: persistedError.error_class,
      retryable: persistedError.runtime_retryable,
    })
    expect(sessions.close).not.toHaveBeenCalled()
  })

  it('terminalizes a newly created run when session linkage fails before provider execution', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const sessions = {
      markBrokerRunActive: vi.fn(async () => {
        throw new Error('Session expired')
      }),
    }
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      undefined,
      graphSnapshots(),
      sessions
    )

    await expect(
      service.read({
        tenantId: 'tenant-1',
        toolBrokerSessionId: 'broker-session-1',
        intent: latestIntent(),
      })
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT', retryable: true })
    expect(runs.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'failed',
        statusMessage: expect.stringContaining('unavailable'),
      })
    )
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('names the terminal session state and stops advertising a retry that cannot work', async () => {
    /*
     * Measured: all 16 INVALID_EXECUTION_CONTEXT runs in the live DB (the complete set across
     * 297 runs, all tenants, all time) have a session row that exists, has not expired, and was
     * already closed 3.4-63.3 s earlier.
     *
     * Those 16 have two different causes - see toolBrokerSessionLifecycle.test.ts for the
     * 11/5 split - and this arm is the one part of the fix that applies to BOTH. Whatever
     * terminalized the session, `markBrokerRunActive` throws one generic string for a missing
     * row, an expired row and an already-terminal row alike, and the caller previously reported
     * all of them as a blanket retryable "session unavailable". So the operator got a symptom
     * with no state, and the model retried into `... WHERE status IN
     * ('active','idle','compacted')`, which can never match again once the session is terminal.
     */
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const sessions = {
      markBrokerRunActive: vi.fn(async () => {
        throw new Error('Tool Broker session is unavailable for this run.')
      }),
      getStatus: vi.fn(async () => 'failed'),
    }
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      undefined,
      graphSnapshots(),
      sessions
    )

    await expect(
      service.read({
        tenantId: 'tenant-1',
        toolBrokerSessionId: 'broker-session-1',
        intent: latestIntent(),
      })
    ).rejects.toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      retryable: false,
      message: expect.stringContaining('already failed'),
      safe_details: { tool_broker_session_id: 'broker-session-1', session_status: 'failed' },
    })
    expect(runs.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'failed',
        statusMessage: expect.stringContaining('already failed'),
      })
    )
  })

  it('executes one provider-aware request and returns compact normalized previews', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: {
          ok: true,
          status: 200,
          url: 'https://tenant.mocoapp.com/api/v1/invoices',
          body_bytes: 123,
        },
        record_count: 3,
        records: [
          { id: 1, date: '2026-07-01', identifier: 'AR-1', raw_secret: 'do-not-return' },
          { id: 3, date: '2026-07-03', identifier: 'AR-3' },
          { id: 2, date: '2026-07-02', identifier: 'AR-2' },
        ],
      })),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    const onProgress = vi.fn()
    const output = await service.read({
      tenantId: 'tenant-1',
      intent: latestIntent(),
      onProgress,
    })

    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(connector.executeReadOperation).toHaveBeenCalledWith(
      'tenant-1',
      'moco-1',
      'invoices',
      expect.objectContaining({
        operation: { method: 'GET', path: '/invoices' },
        query_params: { page: 1, per_page: 3, sort_by: 'date desc' },
        limit: 3,
      })
    )
    expect(output.result.records.map((record: any) => record.external_id)).toEqual(['3', '2', '1'])
    expect(JSON.stringify(output)).not.toContain('do-not-return')
    expect(output.result.trust).toMatchObject({
      data_classification: 'untrusted_observation',
      prompt_authority: false,
    })
    expect(runs.transition).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'completed', result: expect.any(Object) })
    )
    expect(runs.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityGraphSnapshotId: '11111111-1111-4111-8111-111111111111',
        executionSnapshot: expect.objectContaining({
          capability_graph: expect.objectContaining({
            graph_hash: 'a'.repeat(64),
            manifest_hash: 'b'.repeat(64),
          }),
          capability_card: expect.objectContaining({
            id: 'moco.invoice.semantic',
            version: '2.0.0',
          }),
        }),
        policyDecision: expect.objectContaining({
          rollout: expect.objectContaining({
            schema: 'sara.toolbroker.effective-rollout.v1',
            capability_id: 'moco.invoice.semantic',
            execution_allowed: true,
          }),
        }),
      })
    )
    expect(runs.createOrReplay.mock.calls[0]![0].executionSnapshot).not.toHaveProperty(
      'source_authorization'
    )
    const terminalTransition = runs.transition.mock.calls.find(
      ([transition]) => transition.to === 'completed' || transition.to === 'partial'
    )?.[0]
    expect(terminalTransition?.sourceAuthorization).toEqual(connectorSourceAuthorization())
    expect(terminalTransition?.metrics).not.toHaveProperty('provider_payload_bytes')
    expect(terminalTransition?.metrics).toMatchObject({
      provider_response_bytes: 123,
      provider_page_count: 1,
      provider_retry_count: 0,
      normalization_latency_ms: expect.any(Number),
    })
    expect(onProgress).toHaveBeenNthCalledWith(1, {
      progressKey: 'tool_broker:broker-run-1:capability.resolving',
      label: 'Resolving the connected provider capability.',
    })
    expect(onProgress).toHaveBeenNthCalledWith(2, {
      progressKey: 'tool_broker:broker-run-1:provider.read.started',
      label: 'Reading Invoices from MOCO moco-1.',
    })
    expect(onProgress).toHaveBeenNthCalledWith(3, {
      progressKey: 'tool_broker:broker-run-1:provider.response.normalizing',
      label: 'Normalizing the provider response.',
    })
  })

  it('executes a live provider read without inventing source authority when credential revision is absent', async () => {
    const connector = {
      listConnections: vi.fn(async () => [
        { ...connection(), credential_revision: undefined as any },
      ]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: {
          ok: true,
          status: 200,
          url: 'https://tenant.mocoapp.com/api/v1/invoices',
        },
        record_count: 1,
        records: [{ id: 1, date: '2026-07-09', identifier: 'AR-1' }],
      })),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    const output = await service.read({ tenantId: 'tenant-1', intent: latestIntent() })

    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(connector.listConnections).toHaveBeenCalledTimes(2)
    expect(connector.listResources).toHaveBeenCalledTimes(2)
    expect(output.source_replay).toEqual({
      status: 'unavailable',
      reason: 'credential_revision_unavailable',
      message:
        'This live provider result has no exact credential revision and will be re-read instead of replayed.',
    })
    const terminal = runs.transition.mock.calls.find(
      ([input]) => input.to === 'completed' || input.to === 'partial'
    )?.[0]
    expect(terminal).not.toHaveProperty('sourceAuthorization')
    expect(terminal).not.toHaveProperty('replayArtifact')
    expect(terminal.metrics).toMatchObject({
      replay_capture_status: 'source_authorization_unavailable',
    })
  })

  it('does not publish a terminal result when the credential epoch drifts during the read', async () => {
    const connector = {
      listConnections: vi
        .fn()
        .mockResolvedValueOnce([connection()])
        .mockResolvedValueOnce([{ ...connection(), credential_revision: 8 }]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: {
          ok: true,
          status: 200,
          url: 'https://tenant.mocoapp.com/api/v1/invoices',
          body_bytes: 123,
        },
        record_count: 1,
        records: [{ id: 1, date: '2026-07-01', identifier: 'AR-1' }],
      })),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT', retryable: false })
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(runs.transition).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: 'completed', sourceAuthorization: expect.any(Object) })
    )
    expect(runs.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
  })

  it('passes an explicit server-owned evaluation role to every rollout gate and records it safely', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 1, date: '2026-07-01', identifier: 'AR-1' }],
      })),
    }
    const runs = runLedger()
    const rollout = {
      assertExecutionAllowed: vi.fn(async () => ({
        capability_id: 'moco.invoice.semantic',
        capability_version: '2.0.0',
        managed: true,
        stage: 'shadow',
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: 'decision-shadow',
        reason: 'Server-owned shadow evaluation.',
      })),
    }
    const service = createService(connector, runs, rollout as any)

    await service.read({
      tenantId: 'tenant-1',
      executionRole: 'shadow',
      intent: latestIntent(),
    })

    expect(rollout.assertExecutionAllowed).toHaveBeenCalledWith(
      'tenant-1',
      'moco.invoice.semantic',
      '2.0.0',
      { executionRole: 'shadow' }
    )
    expect(runs.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        policyDecision: expect.objectContaining({ execution_role: 'shadow' }),
      })
    )
  })

  it('pins a requested capability graph snapshot instead of reloading the current graph', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 1, date: '2026-07-01', identifier: 'AR-1' }],
      })),
    }
    const graphs = graphSnapshots()
    const service = createService(connector, runLedger(), rolloutGate(), undefined, graphs)

    await service.read({
      tenantId: 'tenant-1',
      capabilityGraphSnapshotId: '11111111-1111-4111-8111-111111111111',
      intent: latestIntent(),
    })

    expect(graphs.getSnapshotById).toHaveBeenCalledWith(
      'tenant-1',
      '11111111-1111-4111-8111-111111111111'
    )
    expect(graphs.getCurrentSnapshot).not.toHaveBeenCalled()
  })

  it.each(['1.0.0', ' 2.0.0 '])(
    'rejects exact capability version mismatch %j against the pinned graph before provider execution',
    async (capabilityVersion) => {
      const connector = {
        listConnections: vi.fn(),
        listResources: vi.fn(),
        executeReadOperation: vi.fn(),
      }
      const runs = runLedger()
      const rollout = rolloutGate()
      const graphs = graphSnapshots()
      const service = createService(connector, runs, rollout, undefined, graphs)

      await expect(
        service.read({
          tenantId: 'tenant-1',
          capabilityGraphSnapshotId: '11111111-1111-4111-8111-111111111111',
          intent: {
            ...latestIntent(),
            capability_id: 'moco.invoice.semantic',
            capability_version: capabilityVersion,
          },
        })
      ).rejects.toMatchObject({
        code: 'INVALID_EXECUTION_CONTEXT',
        field: 'capability_version',
        retryable: false,
      })

      expect(graphs.getSnapshotById).toHaveBeenCalledTimes(1)
      expect(rollout.assertExecutionAllowed).not.toHaveBeenCalled()
      expect(connector.listConnections).not.toHaveBeenCalled()
      expect(connector.executeReadOperation).not.toHaveBeenCalled()
      expect(runs.createOrReplay).not.toHaveBeenCalled()
    }
  )

  it('requires explicit connection selection when multiple provider instances are connected', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection('moco-1'), connection('moco-2')]),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      undefined,
      graphSnapshots({ connectionIds: ['moco-1', 'moco-2'] })
    )

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'AMBIGUOUS_CONNECTOR' })
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.createOrReplay).not.toHaveBeenCalled()
    expect(runs.transition).not.toHaveBeenCalled()
  })

  it('resolves a unique reviewed MOCO binding without repeated provider metadata', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection('moco-1'), pipedriveConnection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 1, date: '2026-08-22', identifier: 'AR-1' }],
      })),
    }
    const service = createService(
      connector,
      runLedger(),
      rolloutGate(),
      undefined,
      mocoLatestGraphSnapshots()
    )

    const output = await service.read({
      tenantId: 'tenant-1',
      intent: mocoLatestCapabilityIntent(),
    })

    expect(output.capability).toMatchObject({
      id: 'moco.invoice.latest_n',
      version: '1.0.0',
      adapter_id: 'moco.invoice.latest_n',
      adapter_version: '1.0.0',
    })
    expect(connector.executeReadOperation).toHaveBeenCalledWith(
      'tenant-1',
      'moco-1',
      'invoices',
      expect.any(Object)
    )
  })

  it('honours an explicit connection selector for an exact reviewed capability', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection('moco-1'), connection('moco-2')]),
      listResources: vi.fn(async (_tenantId: string, connectionId: string) => [
        { ...invoicesResource(), connection_id: connectionId },
      ]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 2, date: '2026-08-22', identifier: 'AR-2' }],
      })),
    }
    const service = createService(
      connector,
      runLedger(),
      rolloutGate(),
      undefined,
      mocoLatestGraphSnapshots({ connectionIds: ['moco-1', 'moco-2'] })
    )

    await service.read({
      tenantId: 'tenant-1',
      intent: mocoLatestCapabilityIntent('moco-2'),
    })

    expect(connector.executeReadOperation).toHaveBeenCalledWith(
      'tenant-1',
      'moco-2',
      'invoices',
      expect.any(Object)
    )
  })

  it('keeps a genuine multi-binding reviewed capability ambiguous without a selector', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection('moco-1'), connection('moco-2')]),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      undefined,
      mocoLatestGraphSnapshots({ connectionIds: ['moco-1', 'moco-2'] })
    )

    await expect(
      service.read({ tenantId: 'tenant-1', intent: mocoLatestCapabilityIntent() })
    ).rejects.toMatchObject({ code: 'AMBIGUOUS_CONNECTOR' })
    expect(connector.listConnections).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.createOrReplay).not.toHaveBeenCalled()
  })

  it('uses fresh activated records before making a live provider request', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      getResourceActivation: vi.fn(async () => ({ id: 'activation-1' })),
      ensureResourceFreshForToolRead: vi.fn(async () => ({
        attempted: false,
        status: 'skipped',
        reason: 'semantic_read:latest_n',
        sync_run_id: 'sync-1',
        records_synced: 3,
        page_count: 1,
        coverage_before: null,
        coverage_after: null,
        warning: null,
      })),
      queryRecords: vi.fn(async () => ({
        records: [
          {
            id: 'record-3',
            tenant_id: 'tenant-1',
            connection_id: 'moco-1',
            activation_id: 'activation-1',
            resource_key: 'invoices',
            external_id: '3',
            object_ref_id: null,
            display_name: 'AR-3',
            payload_hash: 'hash-3',
            payload_json: { date: '2026-07-03', identifier: 'AR-3' },
            last_sync_run_id: 'sync-1',
            last_seen_at: '2026-07-10T12:00:00.000Z',
            last_synced_at: '2026-07-10T12:00:00.000Z',
            deleted_remote_at: null,
            created_at: '2026-07-10T12:00:00.000Z',
            updated_at: '2026-07-10T12:00:00.000Z',
          },
        ],
        page_info: { has_more: false, next_offset: null, negative_claim_allowed: false },
      })),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    const output = await service.read({ tenantId: 'tenant-1', intent: latestIntent() })

    expect(connector.ensureResourceFreshForToolRead).toHaveBeenCalledWith(
      'tenant-1',
      null,
      'moco-1',
      'invoices',
      expect.objectContaining({ max_age_ms: 60_000 })
    )
    expect(connector.queryRecords).toHaveBeenCalledTimes(1)
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(output.result.freshness).toMatchObject({ source_mode: 'synced', status: 'fresh' })
    expect(output.result.records[0]).toMatchObject({ external_id: '3', title: 'AR-3' })
  })

  it('reads the provider, not the synced copy, when the request carries a period', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      getResourceActivation: vi.fn(async () => ({ id: 'activation-1' })),
      ensureResourceFreshForToolRead: vi.fn(),
      queryRecords: vi.fn(),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 7, date: '2026-02-03', identifier: 'AR-7' }],
      })),
    }
    const service = createService(connector, runLedger())

    const output = await service.read({
      tenantId: 'tenant-1',
      intent: {
        ...latestIntent(),
        time_range: { start: '2026-01-01T00:00:00.000Z', end: '2026-03-31T23:59:59.999Z' },
        order_by: 'oldest_first',
      },
    })

    // The record store cannot be trusted to express the period; Moco applies it exactly.
    expect(connector.queryRecords).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(connector.executeReadOperation.mock.calls[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          query_params: expect.objectContaining({
            date_from: '2026-01-01',
            date_to: '2026-03-31',
            sort_by: 'date asc',
          }),
        }),
      ])
    )
    expect(output.result.freshness).toMatchObject({ source_mode: 'live' })
    expect(output.result.records[0]).toMatchObject({ external_id: '7' })
    expect(
      output.result.warnings.filter((warning) => warning.code.startsWith('UNSUPPORTED_'))
    ).toEqual([])
  })

  it('owns exhaustive Pipedrive note pagination and returns searchable bounded content', async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) => pipedriveRecord(index + 1))
    const secondPage = Array.from({ length: 26 }, (_, index) => pipedriveRecord(index + 51))
    const connector = {
      listConnections: vi.fn(async () => [pipedriveConnection()]),
      listResources: vi.fn(async () => [notesResource()]),
      getResourceActivation: vi.fn(async () => ({ id: 'activation-notes' })),
      ensureResourceFreshForToolRead: vi.fn(async () => ({
        attempted: false,
        status: 'skipped',
        reason: 'semantic_read:search',
        sync_run_id: 'sync-1',
        records_synced: 224,
        page_count: 1,
        coverage_before: null,
        coverage_after: null,
        warning: null,
      })),
      queryRecords: vi
        .fn()
        .mockResolvedValueOnce({
          records: firstPage,
          page_info: {
            has_more: true,
            next_offset: 50,
            negative_claim_allowed: false,
          },
          coverage: { mode: 'complete', warning: null },
        })
        .mockResolvedValueOnce({
          records: secondPage,
          page_info: {
            has_more: false,
            next_offset: null,
            negative_claim_allowed: true,
          },
          coverage: { mode: 'complete', warning: null },
        }),
      executeReadOperation: vi.fn(),
    }
    const service = createService(
      connector,
      runLedger(),
      rolloutGate(),
      undefined,
      pipedriveGraphSnapshots()
    )

    const output = await service.read({
      tenantId: 'tenant-1',
      intent: {
        operation: 'read',
        provider: 'pipedrive',
        entity: 'interaction',
        mode: 'search',
        query: 'Erika Muster',
        count: 20,
        coverage_goal: 'exhaustive',
        result_level: 'preview',
      },
    })

    expect(connector.queryRecords).toHaveBeenCalledTimes(2)
    expect(connector.queryRecords).toHaveBeenNthCalledWith(
      1,
      'tenant-1',
      'pipedrive-1',
      'notes',
      expect.objectContaining({ search: 'Erika Muster', limit: 100, offset: 0 })
    )
    expect(connector.queryRecords).toHaveBeenNthCalledWith(
      2,
      'tenant-1',
      'pipedrive-1',
      'notes',
      expect.objectContaining({ offset: 50 })
    )
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(output.result.records).toHaveLength(76)
    expect(output.result.records[0]).toMatchObject({
      entity: 'interaction',
      fields: expect.objectContaining({
        content_excerpt: expect.stringContaining('@Erika Muster'),
      }),
    })
    expect(output.result.coverage).toMatchObject({
      status: 'complete_for_request',
      completeness: 'exhaustive_for_scope',
      returned_count: 76,
      examined_count: 76,
      has_more: false,
      negative_claims_allowed: true,
    })
  })

  it('selects the requested connection and rejects a non-list invoice operation', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection('moco-1'), connection('moco-2')]),
      listResources: vi.fn(async () => [invoicesResource('/invoices/locked')]),
      executeReadOperation: vi.fn(),
    }
    const service = createService(
      connector,
      runLedger(),
      rolloutGate(),
      undefined,
      graphSnapshots({ connectionIds: ['moco-2'] })
    )

    try {
      await service.read({ tenantId: 'tenant-1', intent: latestIntent('moco-2') })
      throw new Error('Expected the resource lookup to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ToolBrokerError)
      expect(error).toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    }
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('fails closed when the current resource no longer matches the pinned graph target', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [
        {
          ...invoicesResource(),
          resource_key: 'archived_invoices',
          display_name: 'Archived invoices',
        },
      ]),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({
      code: 'RESOURCE_UNAVAILABLE',
      provider: 'moco',
      entity: 'invoice',
    })
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
  })

  it('fails closed when an explicit connection is absent from the pinned graph', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent('moco-other') })
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT', retryable: true })
    expect(connector.listConnections).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.createOrReplay).not.toHaveBeenCalled()
    expect(runs.transition).not.toHaveBeenCalled()
  })

  it('returns an idempotent completed result without repeating the provider read', async () => {
    const persisted = {
      broker_run_id: 'broker-run-1',
      trace_id: 'trace-1',
      capability: {
        id: 'moco.invoice.semantic',
        version: '2.0.0',
        adapter_id: 'moco.invoice.semantic',
        adapter_version: '2.0.0',
      },
      result: { status: 'success', records: [] },
      suggested_sources: [],
    }
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger({ status: 'completed', result_json: persisted })
    const service = createService(connector, runs)

    await expect(service.read({ tenantId: 'tenant-1', intent: latestIntent() })).resolves.toEqual(
      persisted
    )
    expect(connector.listConnections).toHaveBeenCalledTimes(1)
    expect(connector.listResources).toHaveBeenCalledTimes(1)
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.resolvePersistedResult).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'broker-run-1',
        requestedBy: null,
        binding: expect.objectContaining({
          capability_id: 'moco.invoice.semantic',
          capability_version: '2.0.0',
          adapter_key: 'moco.invoice.semantic',
          adapter_version: '2.0.0',
          normalized_schema_version: 'semantic.preview.v1',
          intent: expect.objectContaining(latestIntent()),
          target: {
            connection_id: 'moco-1',
            resource_id: 'resource-invoices',
            resource_key: 'invoices',
          },
        }),
      })
    )
  })

  it('rehydrates backed idempotent results only after current source and requester gates', async () => {
    const persisted = {
      broker_run_id: 'broker-run-1',
      trace_id: 'trace-1',
      capability: {
        id: 'moco.invoice.semantic',
        version: '2.0.0',
        adapter_id: 'moco.invoice.semantic',
        adapter_version: '2.0.0',
      },
      result: { status: 'success', records: [{ id: 1 }] },
      suggested_sources: [],
    }
    const envelope = {
      schema: 'sara.toolbroker.persistence-partial.v1',
      partial: true,
      status: 'partial',
      backing: { asset_version_id: 'version-1' },
    }
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger({
      status: 'completed',
      result_json: envelope,
      requested_by: 'user-1',
    })
    ;(runs.resolvePersistedResult as any).mockImplementation(async (input: any) => {
      const authorized = await input.authorizeBeforeBackingRead(connectorSourceAuthorization())
      return authorized ? persisted : null
    })
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: latestIntent() })
    ).resolves.toEqual(persisted)
    expect(runs.resolvePersistedResult).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'broker-run-1',
        requestedBy: 'user-1',
        authorizeBeforeBackingRead: expect.any(Function),
        binding: expect.objectContaining({
          intent: expect.objectContaining(latestIntent()),
          target: {
            connection_id: 'moco-1',
            resource_id: 'resource-invoices',
            resource_key: 'invoices',
          },
        }),
      })
    )
    expect(connector.listConnections.mock.invocationCallOrder[0]).toBeLessThan(
      runs.resolvePersistedResult.mock.invocationCallOrder[0]!
    )
    expect(connector.listResources.mock.invocationCallOrder[0]).toBeLessThan(
      runs.resolvePersistedResult.mock.invocationCallOrder[0]!
    )
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('does not resolve a cached backing after its live connection is revoked', async () => {
    const runs = runLedger({
      status: 'completed',
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: { asset_version_id: 'version-1' },
      },
    })
    const connector = {
      listConnections: vi.fn(async () => []),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT', retryable: false })
    expect(runs.resolvePersistedResult).not.toHaveBeenCalled()
    expect(connector.listResources).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('runs a fresh durable provider read when the stored credential epoch no longer authorizes replay', async () => {
    const runs = runLedger({
      status: 'completed',
      requested_by: 'user-1',
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: { asset_version_id: 'version-1' },
      },
    })
    const connector = {
      listConnections: vi.fn(async () => [{ ...connection(), credential_revision: 8 }]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: {
          ok: true,
          status: 200,
          url: 'https://tenant.mocoapp.com/api/v1/invoices',
        },
        record_count: 1,
        records: [{ id: 2, date: '2026-07-10', identifier: 'AR-2' }],
      })),
    }
    runs.createOrReplay
      .mockResolvedValueOnce({ run: { ...runs.state }, fresh: false })
      .mockImplementationOnce(async (input: any) => ({
        fresh: true,
        run: {
          ...runs.state,
          id: 'broker-run-2',
          trace_id: 'trace-2',
          status: 'created',
          result_json: null,
          requested_by: input.requestedBy ?? null,
          agent_session_run_id: input.agentSessionRunId ?? null,
          capability_id: input.capabilityId,
          capability_version: input.capabilityVersion,
          adapter_key: input.adapterKey,
          adapter_version: input.adapterVersion,
          normalized_schema_version: input.normalizedSchemaVersion,
          capability_graph_snapshot_id: input.capabilityGraphSnapshotId,
          intent_json: input.intent,
          execution_snapshot_json: input.executionSnapshot,
        },
      }))
    const service = createService(connector, runs)

    const output = await service.read({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: latestIntent(),
    })

    expect(output).toMatchObject({
      broker_run_id: 'broker-run-2',
      fresh_reexecution: {
        re_read_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        stored_result_reused: false,
        message: expect.stringMatching(/^Re-read at .* stored result not reused\.$/),
      },
    })
    expect(runs.resolvePersistedResult).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(runs.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedBy: 'user-1',
        idempotencyKey: expect.stringMatching(/^toolbroker:fresh:/),
        plan: expect.objectContaining({
          fresh_reexecution_started_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
      })
    )
    expect(runs.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'broker-run-2',
        result: expect.objectContaining({ fresh_reexecution: output.fresh_reexecution }),
      })
    )
  })

  it('rejects legacy connector descriptors before any live source or backing read', async () => {
    const runs = runLedger({
      status: 'completed',
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: { asset_version_id: 'version-1' },
      },
      execution_snapshot_json: {
        target: {
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
        source_authorization: {
          schema: 'sara.toolbroker.source-authorization.v1',
          kind: 'connector_resource',
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
      },
    })
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT', retryable: false })
    expect(connector.listConnections).not.toHaveBeenCalled()
    expect(runs.resolvePersistedResult).not.toHaveBeenCalled()
  })

  it('authorizes only the exact current connector credential and resource leaf', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(),
    }
    const service = createService(connector, runLedger())

    await expect(
      service.authorizeSourceAuthorization({
        tenantId: 'tenant-1',
        sourceAuthorization: connectorSourceTarget(),
      })
    ).resolves.toBe(true)
    await expect(
      service.authorizeSourceAuthorization({
        tenantId: 'tenant-1',
        sourceAuthorization: connectorSourceTarget({ credential_revision: 6 }),
      })
    ).resolves.toBe(false)
    await expect(
      service.authorizeSourceAuthorization({
        tenantId: 'tenant-1',
        sourceAuthorization: {
          ...connectorSourceTarget(),
          unreviewed_authority: true,
        } as any,
      })
    ).resolves.toBe(false)
  })

  it('returns a stored connector leaf only for its terminal requester and headless lineage', async () => {
    const lineage = {
      schema: 'sara.toolbroker.server-run-lineage.v1',
      kind: 'workplanner_run',
      run_id: 'workplanner-run-1',
    }
    const runs = runLedger({
      status: 'completed',
      requested_by: null,
      execution_snapshot_json: {
        target: {
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
        server_run_lineage: lineage,
        source_authorization: connectorSourceAuthorization(),
      },
    })
    const service = createService(
      { listConnections: vi.fn(), listResources: vi.fn(), executeReadOperation: vi.fn() },
      runs
    )

    await expect(
      service.getStoredSourceAuthorizationForRun({
        tenantId: 'tenant-1',
        requestedBy: null,
        brokerRunId: 'broker-run-1',
        workPlannerRunId: 'workplanner-run-1',
        nodeKey: 'source-billing',
        attempt: 2,
      })
    ).resolves.toEqual(connectorSourceTarget())
    await expect(
      service.getStoredSourceAuthorizationForRun({
        tenantId: 'tenant-1',
        requestedBy: null,
        brokerRunId: 'broker-run-1',
        workPlannerRunId: 'workplanner-run-1',
        nodeKey: 'foreign-node',
        attempt: 2,
      })
    ).resolves.toBeNull()
    await expect(
      service.getStoredSourceAuthorizationForRun({
        tenantId: 'tenant-1',
        requestedBy: null,
        brokerRunId: 'broker-run-1',
        workPlannerRunId: 'foreign-run',
        nodeKey: 'source-billing',
        attempt: 2,
      })
    ).resolves.toBeNull()
  })

  it('returns exact Brief evidence captured by the current nested run', async () => {
    const output = {
      broker_run_id: 'broker-run-1',
      trace_id: 'trace-1',
      capability: {
        id: 'moco.invoice.semantic',
        version: '2.0.0',
        adapter_id: 'moco.invoice.semantic',
        adapter_version: '2.0.0',
      },
      result: { status: 'success', records: [], coverage: {} },
      suggested_sources: [],
    }
    const runs = runLedger({
      status: 'completed',
      requested_by: null,
      result_json: output,
      idempotency_key: 'toolbroker-brief:workplanner-run-1:source-billing:attempt:2',
      execution_snapshot_json: {
        target: {
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'workplanner-run-1',
        },
        source_authorization: connectorSourceAuthorization(),
      },
    })
    const service = createService(
      { listConnections: vi.fn(), listResources: vi.fn(), executeReadOperation: vi.fn() },
      runs
    )
    await expect(
      service.getBriefSourceEvidenceForRun({
        tenantId: 'tenant-1',
        requestedBy: null,
        brokerRunId: 'broker-run-1',
        workPlannerRunId: 'workplanner-run-1',
        nodeKey: 'source-billing',
        attempt: 2,
      })
    ).resolves.toEqual({
      kind: 'exact',
      nested_run_id: 'broker-run-1',
      source_authorization: connectorSourceTarget(),
    })
  })

  it('keeps brief-node source provenance for a bounded fresh-read descendant only', async () => {
    const rootKey = 'toolbroker-brief:workplanner-run-1:source-billing:attempt:2'
    const runs = runLedger({
      status: 'completed',
      requested_by: null,
      idempotency_key: `toolbroker:fresh:${'a'.repeat(64)}`,
      execution_snapshot_json: {
        target: {
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'workplanner-run-1',
        },
        source_authorization: connectorSourceAuthorization(),
      },
    })
    runs.state.plan_json = {
      fresh_replay_lineage: {
        schema: 'sara.toolbroker.fresh-replay-lineage.v1',
        root_idempotency_key: rootKey,
        parent_run_id: 'broker-run-parent',
        generation: 1,
      },
    }
    const service = createService(
      { listConnections: vi.fn(), listResources: vi.fn(), executeReadOperation: vi.fn() },
      runs
    )
    const request = {
      tenantId: 'tenant-1',
      requestedBy: null,
      brokerRunId: 'broker-run-1',
      workPlannerRunId: 'workplanner-run-1',
      nodeKey: 'source-billing',
      attempt: 2,
    }

    await expect(service.getStoredSourceAuthorizationForRun(request)).resolves.toEqual(
      connectorSourceTarget()
    )

    runs.state.plan_json.fresh_replay_lineage.root_idempotency_key =
      'toolbroker-brief:foreign-run:source-billing:attempt:2'
    await expect(service.getStoredSourceAuthorizationForRun(request)).resolves.toBeNull()
  })

  it('allows first publication of a newly executed no-revision Brief source without replay authority', async () => {
    const freshOutput = {
      broker_run_id: 'broker-run-1',
      trace_id: 'trace-1',
      capability: {
        id: 'moco.invoice.semantic',
        version: '2.0.0',
        adapter_id: 'moco.invoice.semantic',
        adapter_version: '2.0.0',
      },
      result: { status: 'success', records: [], coverage: {} },
      suggested_sources: [],
      source_replay: {
        status: 'unavailable' as const,
        reason: 'credential_revision_unavailable' as const,
        message:
          'This live provider result has no exact credential revision and will be re-read instead of replayed.',
      },
    }
    const runs = runLedger({
      status: 'completed',
      requested_by: null,
      idempotency_key: 'toolbroker-brief:workplanner-run-1:source-billing:attempt:2',
      result_json: freshOutput,
      execution_snapshot_json: {
        target: {
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'workplanner-run-1',
        },
      },
    })
    const service = createService(
      { listConnections: vi.fn(), listResources: vi.fn(), executeReadOperation: vi.fn() },
      runs
    )
    const request = {
      tenantId: 'tenant-1',
      requestedBy: null,
      brokerRunId: 'broker-run-1',
      workPlannerRunId: 'workplanner-run-1',
      nodeKey: 'source-billing',
      attempt: 2,
    }

    await expect(service.getBriefSourceEvidenceForRun(request)).resolves.toMatchObject({
      kind: 'fresh_only',
      nested_run_id: 'broker-run-1',
      limitation: expect.stringContaining('cannot reuse the stored result'),
    })
  })

  it('denies a foreign Brief lineage before attempting a fresh provider read', async () => {
    const runs = runLedger({
      status: 'completed',
      requested_by: null,
      idempotency_key: 'toolbroker-brief:workplanner-run-1:source-billing:attempt:2',
      execution_snapshot_json: {
        target: {
          connection_id: 'moco-1',
          resource_id: 'resource-invoices',
          resource_key: 'invoices',
        },
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'foreign-run',
        },
      },
    })
    const service = createService(
      { listConnections: vi.fn(), listResources: vi.fn(), executeReadOperation: vi.fn() },
      runs
    )
    const read = vi.spyOn(service, 'read')

    await expect(
      service.getBriefSourceEvidenceForRun({
        tenantId: 'tenant-1',
        requestedBy: null,
        brokerRunId: 'broker-run-1',
        workPlannerRunId: 'workplanner-run-1',
        nodeKey: 'source-billing',
        attempt: 2,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'nested_run_lineage_mismatch' })
    expect(read).not.toHaveBeenCalled()

    runs.get.mockResolvedValue({
      ...runs.state,
      requested_by: 'foreign-user',
      execution_snapshot_json: {
        ...runs.state.execution_snapshot_json,
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'workplanner-run-1',
        },
      },
    })
    await expect(
      service.getBriefSourceEvidenceForRun({
        tenantId: 'tenant-1',
        requestedBy: null,
        brokerRunId: 'broker-run-1',
        workPlannerRunId: 'workplanner-run-1',
        nodeKey: 'source-billing',
        attempt: 2,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'nested_run_requester_mismatch' })
    expect(read).not.toHaveBeenCalled()
  })

  it('replays the original typed provider failure without repeating a failed read', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: {
          ok: false,
          status: 503,
          url: 'https://tenant.mocoapp.com/api/v1/invoices',
        },
        record_count: 0,
        records: [],
      })),
    }
    const runs = runLedger()
    const service = createService(connector, runs)
    const input = {
      tenantId: 'tenant-1',
      idempotencyKey: 'provider-read-503',
      intent: latestIntent(),
    }

    let firstFailure: unknown
    try {
      await service.read(input)
    } catch (error) {
      firstFailure = error
    }

    expect(firstFailure).toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Provider read failed with HTTP 503.',
      retryable: true,
      provider: 'moco',
      entity: 'invoice',
      safe_details: { status: 503 },
    })
    expect(runs.state).toMatchObject({
      status: 'failed',
      error_json: {
        schema: 'sara.tool-broker-error.v2',
        code: 'PROVIDER_REQUEST_FAILED',
        message: 'Provider read failed with HTTP 503.',
        retryable: true,
        runtime_retryable: true,
        planner_retryable: true,
        recovery: {
          strategy: 'retry_or_use_another_semantic_read',
          automatic: false,
        },
      },
    })

    let replayedFailure: unknown
    try {
      await service.read(input)
    } catch (error) {
      replayedFailure = error
    }

    expect(replayedFailure).toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Provider read failed with HTTP 503.',
      retryable: true,
      provider: 'moco',
      entity: 'invoice',
      safe_details: { status: 503 },
    })
    expect(replayedFailure).not.toMatchObject({ code: 'PRIOR_RUN_TERMINAL' })
    expect((replayedFailure as ToolBrokerError).toJSON()).toEqual(runs.state.error_json)
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(runs.transition).toHaveBeenCalledTimes(3)
  })

  it('terminalizes cancellation before issuing the provider request', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    runs.isCancellationRequested.mockResolvedValueOnce(true)
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'cancelled' }))
  })

  it('aborts an in-flight provider request and records a cancelled Broker run', async () => {
    const aborts = new BrokerRunAbortRegistry()
    let providerSignal: AbortSignal | undefined
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(
        async (
          _tenantId: string,
          _connectionId: string,
          _resourceKey: string,
          input: { signal?: AbortSignal }
        ) =>
          new Promise((_, reject) => {
            providerSignal = input.signal
            input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {
              once: true,
            })
          })
      ),
    }
    const runs = runLedger()
    const service = createService(connector, runs, rolloutGate(), aborts)
    const request = service.read({ tenantId: 'tenant-1', intent: latestIntent() })

    await vi.waitFor(() => expect(providerSignal).toBeDefined())
    expect(aborts.abort('broker-run-1', 'User stopped the run.')).toBe(true)

    await expect(request).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(providerSignal?.aborted).toBe(true)
    expect(runs.transition).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'cancelled', statusMessage: 'Tool Broker read was cancelled.' })
    )
    expect(aborts.isActive('broker-run-1')).toBe(false)
  })

  it('observes durable cross-process cancellation and aborts the worker provider signal', async () => {
    let providerSignal: AbortSignal | undefined
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(
        async (
          _tenantId: string,
          _connectionId: string,
          _resourceKey: string,
          input: { signal?: AbortSignal }
        ) =>
          new Promise((_, reject) => {
            providerSignal = input.signal
            input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {
              once: true,
            })
          })
      ),
    }
    const runs = runLedger()
    let cancellationRequested = false
    runs.isCancellationRequested.mockImplementation(async () => cancellationRequested)
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      new BrokerRunAbortRegistry(),
      graphSnapshots(),
      undefined,
      5
    )
    const request = service.read({ tenantId: 'tenant-1', intent: latestIntent() })

    await vi.waitFor(() => expect(providerSignal).toBeDefined())
    cancellationRequested = true

    await expect(request).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(providerSignal?.aborted).toBe(true)
    expect(runs.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'cancelled' }))
  })

  it('propagates durable cancellation into an activated uConnector freshness refresh', async () => {
    let refreshSignal: AbortSignal | undefined
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      getResourceActivation: vi.fn(async () => ({ id: 'activation-1' })),
      ensureResourceFreshForToolRead: vi.fn(
        async (
          _tenantId: string,
          _actorId: string | null,
          _connectionId: string,
          _resourceKey: string,
          input: { signal?: AbortSignal }
        ) =>
          new Promise((_, reject) => {
            refreshSignal = input.signal
            input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {
              once: true,
            })
          })
      ),
      queryRecords: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    let cancellationRequested = false
    runs.isCancellationRequested.mockImplementation(async () => cancellationRequested)
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      new BrokerRunAbortRegistry(),
      graphSnapshots(),
      undefined,
      5
    )
    const request = service.read({ tenantId: 'tenant-1', intent: latestIntent() })

    await vi.waitFor(() => expect(refreshSignal).toBeDefined())
    cancellationRequested = true

    await expect(request).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(refreshSignal?.aborted).toBe(true)
    expect(connector.queryRecords).not.toHaveBeenCalled()
  })

  it('does not duplicate an idempotent request that is already running', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const service = createService(connector, runLedger({ status: 'waiting_for_provider' }))

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'RUN_ALREADY_ACTIVE', retryable: true })
    expect(connector.listConnections).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('does not execute a colliding created row that another worker is initializing', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger({ status: 'created' })
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'RUN_ALREADY_ACTIVE', retryable: true })
    expect(runs.transition).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('routes a terminal row with no stored result into the durable fresh key', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger({ status: 'completed', result_json: null })
    runs.createOrReplay
      .mockResolvedValueOnce({ run: { ...runs.state }, fresh: false })
      .mockImplementationOnce(async (input: any) => ({
        fresh: false,
        run: {
          ...runs.state,
          id: 'fresh-failed-run',
          status: 'failed',
          idempotency_key: input.idempotencyKey,
          plan_json: input.plan,
        },
      }))
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'PRIOR_RUN_TERMINAL' })
    expect(runs.createOrReplay).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^toolbroker:fresh:/) })
    )
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('does not mutate a created run owned by another requester after an idempotency collision', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger({ status: 'created', requested_by: 'user-2' })
    const sessions = {
      markBrokerRunActive: vi.fn(),
      attachBrokerRun: vi.fn(),
      close: vi.fn(),
    }
    const service = createService(
      connector,
      runs,
      rolloutGate(),
      undefined,
      graphSnapshots(),
      sessions
    )

    await expect(
      service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT', retryable: false })
    expect(runs.transition).not.toHaveBeenCalled()
    expect(sessions.markBrokerRunActive).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('keeps a same-requester active collision replayable across session-run lineage', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger({
      status: 'planning',
      requested_by: 'user-1',
      agent_session_run_id: 'agent-run-old',
    })
    const service = createService(connector, runs)

    await expect(
      service.read({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        agentSessionRunId: 'agent-run-new',
        intent: latestIntent(),
      })
    ).rejects.toMatchObject({ code: 'RUN_ALREADY_ACTIVE', retryable: true })
    expect(runs.transition).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('returns one structured unavailable error when capability graph startup fails before a run exists', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const service = createService(connector, runs, rolloutGate(), undefined, {
      getCurrentSnapshot: vi.fn(async () => {
        throw new Error('Capability graph storage is unavailable.')
      }),
    })

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({
      code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE',
      retryable: true,
      provider: 'moco',
      entity: 'invoice',
    })
    expect(runs.createOrReplay).not.toHaveBeenCalled()
    expect(connector.listConnections).not.toHaveBeenCalled()
  })

  it('classifies rejected provider credentials without claiming they expired', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: {
          ok: false,
          status: 401,
          url: 'https://tenant.mocoapp.com/api/v1/invoices',
        },
        record_count: 0,
        records: [],
      })),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_REJECTED',
      retryable: false,
      message: 'The moco provider rejected the configured connection credential.',
      safe_details: { status: 401 },
    })
    expect(runs.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'failed',
        error: expect.objectContaining({ code: 'PROVIDER_AUTH_REJECTED' }),
      })
    )
  })

  it.each([
    {
      status: 403,
      code: 'PROVIDER_AUTH_REJECTED',
      retryable: false,
      message: 'The moco credential lacks permission for this protected read.',
    },
    {
      status: 429,
      code: 'PROVIDER_REQUEST_FAILED',
      retryable: true,
      message: 'The moco provider rate-limited the protected read.',
    },
    {
      status: 503,
      code: 'PROVIDER_REQUEST_FAILED',
      retryable: true,
      message: 'Provider read failed with HTTP 503.',
    },
  ])(
    'rejects provider HTTP $status before normalization or result persistence',
    async ({ status, code, retryable, message }) => {
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [invoicesResource()]),
        executeReadOperation: vi.fn(async () => ({
          response: {
            ok: false,
            status,
            url: 'https://tenant.mocoapp.com/api/v1/invoices',
          },
          record_count: 1,
          records: [{ id: 'must-not-normalize', api_key: 'must-not-persist' }],
        })),
      }
      const runs = runLedger()
      const service = createService(connector, runs)

      await expect(
        service.read({ tenantId: 'tenant-1', intent: latestIntent() })
      ).rejects.toMatchObject({ code, retryable, message, safe_details: { status } })
      expect(runs.transition).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'failed',
          error: expect.objectContaining({ code }),
        })
      )
      expect(JSON.stringify(runs.transition.mock.calls)).not.toContain('must-not-persist')
    }
  )

  it('returns a durable terminal result when terminal progress telemetry cannot be persisted', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 1, date: '2026-07-09', identifier: 'AR-1' }],
      })),
    }
    const runs = runLedger()
    runs.appendEvent
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('progress ledger unavailable'))
    const service = createService(connector, runs)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).resolves.toMatchObject({
      result: { records: [expect.objectContaining({ external_id: '1' })] },
    })
    expect(
      runs.transition.mock.calls.some(
        ([transition]) => transition.to === 'completed' || transition.to === 'partial'
      )
    ).toBe(true)
    expect(runs.transition).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
  })

  it('blocks an applied disable before creating or replaying a broker run', async () => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger({ status: 'completed', result_json: { stale: true } })
    const rollout = rolloutGate()
    rollout.assertExecutionAllowed.mockRejectedValueOnce(
      new ToolBrokerError({
        code: 'TOOL_DISABLED',
        message: 'The capability is disabled by an applied rollout decision.',
      })
    )
    const service = createService(connector, runs, rollout)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(runs.createOrReplay).not.toHaveBeenCalled()
    expect(connector.listConnections).not.toHaveBeenCalled()
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
  })

  it('rechecks rollout after planning and blocks provider work after an emergency disable', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(),
    }
    const runs = runLedger()
    const rollout = rolloutGate()
    rollout.assertExecutionAllowed
      .mockResolvedValueOnce({
        capability_id: 'moco.invoice.semantic',
        capability_version: '2.0.0',
        managed: true,
        stage: 'canary',
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: 'canary-1',
        reason: 'Canary enabled.',
      })
      .mockRejectedValueOnce(
        new ToolBrokerError({
          code: 'TOOL_DISABLED',
          message: 'The capability is emergency-disabled by an applied rollout decision.',
        })
      )
    const service = createService(connector, runs, rollout)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(runs.createOrReplay).toHaveBeenCalledTimes(1)
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
  })

  it('discards an in-flight provider response when emergency disable applies before exposure', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 1,
        records: [{ id: 1, date: '2026-07-09', identifier: 'AR-1' }],
      })),
    }
    const runs = runLedger()
    const rollout = rolloutGate()
    const allowed = {
      capability_id: 'moco.invoice.semantic',
      capability_version: '2.0.0',
      managed: true,
      stage: 'canary' as const,
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: 'canary-1',
      reason: 'Canary enabled.',
    }
    rollout.assertExecutionAllowed
      .mockResolvedValueOnce(allowed)
      .mockResolvedValueOnce(allowed)
      .mockRejectedValueOnce(
        new ToolBrokerError({
          code: 'TOOL_DISABLED',
          message: 'The capability is emergency-disabled by an applied rollout decision.',
        })
      )
    const service = createService(connector, runs, rollout)

    await expect(
      service.read({ tenantId: 'tenant-1', intent: latestIntent() })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(runs.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
    expect(runs.transition).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: 'completed', result: expect.any(Object) })
    )
  })

  describe('declared-parameter guard', () => {
    function declaringInvoicesResource(names: string[] | null): UconnectorResource {
      return {
        ...invoicesResource(),
        operations_json: [
          {
            method: 'GET',
            path: '/invoices',
            operation_id: 'listInvoices',
            ...(names
              ? { schema_json: { parameters: names.map((name) => ({ in: 'query', name })) } }
              : {}),
          },
        ],
      }
    }

    function mocoSearchConnector(resource: UconnectorResource, recordCount = 3) {
      return {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [resource]),
        executeReadOperation: vi.fn(async () => ({
          response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
          record_count: recordCount,
          records: Array.from({ length: recordCount }, (_, index) => ({
            id: index + 1,
            identifier: `AR-${index + 1}`,
            date: `2026-07-${String((index % 28) + 1).padStart(2, '0')}`,
          })),
        })),
      }
    }

    function mocoSearchIntent(overrides?: Record<string, unknown>) {
      return {
        operation: 'read',
        entity: 'invoice',
        mode: 'search',
        provider: 'moco',
        query: 'ORMAVO',
        count: 3,
        result_level: 'preview',
        ...overrides,
      }
    }

    function mocoAggregateIntent() {
      return {
        operation: 'read',
        entity: 'invoice',
        mode: 'aggregate',
        provider: 'moco',
        date_range: {
          from: '2026-08-01T00:00:00.000Z',
          to: '2026-08-31T23:59:59.999Z',
        },
        result_level: 'preview',
      }
    }

    function invoicePage(start: number, count: number) {
      return Array.from({ length: count }, (_, index) => ({
        id: start + index + 1,
        date: '2026-08-15',
        status: 'paid',
        net_total: '1.00',
        currency: 'EUR',
      }))
    }

    it('drops a query parameter the provider does not declare and says so', async () => {
      const connector = mocoSearchConnector(
        declaringInvoicesResource(['page', 'per_page', 'sort_by'])
      )
      const service = createService(connector, runLedger())

      const output = await service.read({ tenantId: 'tenant-1', intent: mocoSearchIntent() })

      expect(connector.executeReadOperation).toHaveBeenCalledWith(
        'tenant-1',
        'moco-1',
        'invoices',
        expect.objectContaining({
          query_params: { page: 1, per_page: 3, sort_by: 'date desc' },
        })
      )
      expect(output.result.warnings).toContainEqual(
        expect.objectContaining({ code: 'PROVIDER_PARAMETER_NOT_DECLARED', field: 'term' })
      )
      expect(output.result.coverage).toMatchObject({
        status: 'partial',
        provider_query_applied: false,
        negative_claims_allowed: false,
      })
      expect(output.result.status).toBe('partial')
    })

    describe('Moco invoice customer filter', () => {
      const invoiceParameters = ['page', 'per_page', 'sort_by', 'term', 'company_id']

      function companiesResource(): UconnectorResource {
        return {
          ...invoicesResource('/companies'),
          id: 'resource-companies',
          resource_key: 'companies',
          display_name: 'Companies',
          operations_json: [
            {
              method: 'GET',
              path: '/companies',
              operation_id: 'listCompanies',
              schema_json: {
                parameters: ['page', 'per_page', 'type', 'term'].map((name) => ({
                  in: 'query',
                  name,
                })),
              },
            },
          ],
        }
      }

      // Recorded shapes of Moco GET /companies?term= and GET /invoices?company_id=.
      const recordedCompanies = [
        { id: 77, name: 'Muehlhof Digital GmbH', type: 'customer' },
        { id: 78, name: 'Muehlhof Digital GmbH', type: 'supplier' },
      ]
      const recordedInvoices = [
        {
          id: 501,
          identifier: 'AR-2026-0391',
          date: '2026-09-12',
          customer_id: 77,
          recipient_address: 'MUEHLHOF DIGITAL\nFrau Muster',
        },
        {
          id: 502,
          identifier: 'AR-2026-0402',
          date: '2026-09-20',
          customer_id: 77,
          recipient_address: 'MUEHLHOF DIGITAL\nFrau Muster',
        },
        {
          id: 503,
          identifier: 'AR-2026-0417',
          date: '2026-09-28',
          customer_id: 77,
          recipient_address: 'MUEHLHOF DIGITAL\nFrau Muster',
        },
      ]

      function customerConnector(companies: unknown[], withCompaniesResource = true) {
        return {
          listConnections: vi.fn(async () => [connection()]),
          listResources: vi.fn(async () => [
            declaringInvoicesResource(invoiceParameters),
            ...(withCompaniesResource ? [companiesResource()] : []),
          ]),
          executeReadOperation: vi.fn(
            async (_tenantId: string, _connectionId: string, key: string) => {
              const records = key === 'companies' ? companies : recordedInvoices
              return {
                response: {
                  ok: true,
                  status: 200,
                  url: `https://tenant.mocoapp.com/api/v1/${key}`,
                },
                record_count: records.length,
                records,
              }
            }
          ),
        }
      }

      function latestMuehlhof() {
        return { ...latestIntent(), query: 'Muehlhof' }
      }

      it('filters latest_n by the resolved Moco company_id and names the customer', async () => {
        const connector = customerConnector(recordedCompanies)
        const service = createService(connector, runLedger())

        const output = await service.read({ tenantId: 'tenant-1', intent: latestMuehlhof() })

        expect(connector.executeReadOperation).toHaveBeenCalledTimes(2)
        expect(connector.executeReadOperation).toHaveBeenNthCalledWith(
          1,
          'tenant-1',
          'moco-1',
          'companies',
          expect.objectContaining({
            operation: { method: 'GET', path: '/companies' },
            query_params: { term: 'Muehlhof', page: 1, per_page: 25 },
          })
        )
        expect(connector.executeReadOperation).toHaveBeenNthCalledWith(
          2,
          'tenant-1',
          'moco-1',
          'invoices',
          expect.objectContaining({
            query_params: { page: 1, per_page: 3, sort_by: 'date desc', company_id: '77' },
          })
        )
        expect(output.result.moco_customer_filter).toEqual({
          query: 'Muehlhof',
          status: 'matched',
          applied_as: 'company_id',
          company_id: '77',
          company_name: 'Muehlhof Digital GmbH',
          alternatives: [],
        })
        expect(output.result.records.map((record: any) => record.title)).toEqual([
          'AR-2026-0417',
          'AR-2026-0402',
          'AR-2026-0391',
        ])
        expect(
          output.result.records.every(
            (record: any) => record.customer_name === 'Muehlhof Digital GmbH'
          )
        ).toBe(true)
        expect(output.result.coverage.provider_query_applied).toBe(true)
        const codes = output.result.warnings.map((warning) => warning.code)
        expect(codes).toContain('MOCO_CUSTOMER_MATCHED')
        expect(codes).not.toContain('QUERY_NOT_APPLIED')
        expect(codes).not.toContain('PROVIDER_PARAMETER_NOT_DECLARED')
      })

      /*
       * Conversation 15471eae (2026-10-05): "Was ist die älteste Moco-Rechnung an Muehlhof?" was
       * read newest first with a large count and answered from the last row of a full window.
       */
      it('reads the oldest invoice of a customer ascending from the provider', async () => {
        const connector = customerConnector(recordedCompanies)
        const service = createService(connector, runLedger())

        const output = await service.read({
          tenantId: 'tenant-1',
          intent: { ...latestMuehlhof(), count: 1, order_by: 'oldest_first' },
        })

        expect(connector.executeReadOperation).toHaveBeenNthCalledWith(
          2,
          'tenant-1',
          'moco-1',
          'invoices',
          expect.objectContaining({
            query_params: { page: 1, per_page: 1, sort_by: 'date asc', company_id: '77' },
          })
        )
        expect(output.result.records.map((record: any) => record.title)).toEqual(['AR-2026-0391'])
        expect(output.result.coverage.semantic_sort).toEqual({ field: 'date', direction: 'asc' })
        expect(output.result.coverage.provider_sort).toMatchObject({
          direction: 'asc',
          expression: 'date asc',
        })
        expect(output.result.moco_customer_filter).toMatchObject({ status: 'matched' })
        const window = output.result.warnings.find(
          (warning) => warning.code === 'RESULT_WINDOW_LIMITED'
        )
        expect(window?.message).toContain('the 1 oldest by date')
        expect(output.result.warnings.map((warning) => warning.code)).not.toContain(
          'UNSUPPORTED_SORT'
        )
      })

      it('says that a full newest-first window does not hold the oldest invoice', async () => {
        const connector = customerConnector(recordedCompanies)
        const service = createService(connector, runLedger())

        const output = await service.read({ tenantId: 'tenant-1', intent: latestMuehlhof() })

        expect(output.result.records).toHaveLength(3)
        const window = output.result.warnings.find(
          (warning) => warning.code === 'RESULT_WINDOW_LIMITED'
        )
        expect(window?.message).toContain(
          'The result window is full (3 records returned, as many as were asked for)'
        )
        expect(window?.message).toContain('the last row is NOT the oldest record overall')
        expect(window?.message).toContain('order_by=oldest_first')
      })

      it('states that an oldest-first window holds the oldest and only newer lie beyond', async () => {
        const connector = customerConnector(recordedCompanies)
        const service = createService(connector, runLedger())

        const output = await service.read({
          tenantId: 'tenant-1',
          intent: { ...latestMuehlhof(), order_by: 'oldest_first' },
        })

        expect(output.result.records.map((record: any) => record.title)).toEqual([
          'AR-2026-0391',
          'AR-2026-0402',
          'AR-2026-0417',
        ])
        const window = output.result.warnings.find(
          (warning) => warning.code === 'RESULT_WINDOW_LIMITED'
        )
        expect(window?.message).toContain('GUARANTEED: these are the 3 oldest by date of this read')
        expect(window?.message).toContain('no older record lies beyond the window')
        expect(window?.message).toContain('Only newer records can lie beyond the window')
        expect(window?.message).not.toContain('Only older records')
        expect(window?.message).not.toContain('more records may exist')
        expect(output.result.warnings.map((warning) => warning.code)).not.toContain(
          'RESULT_ORDER_TIE'
        )
      })

      it('claims neither end when the ordering parameter is not declared by the provider', async () => {
        const connector = customerConnector(recordedCompanies)
        connector.listResources.mockImplementation(async () => [
          declaringInvoicesResource(['page', 'per_page', 'term', 'company_id']),
          companiesResource(),
        ])
        const service = createService(connector, runLedger())

        const output = await service.read({
          tenantId: 'tenant-1',
          intent: { ...latestMuehlhof(), order_by: 'oldest_first' },
        })

        expect(connector.executeReadOperation).toHaveBeenNthCalledWith(
          2,
          'tenant-1',
          'moco-1',
          'invoices',
          expect.objectContaining({
            query_params: { page: 1, per_page: 3, company_id: '77' },
          })
        )
        expect(output.result.warnings).toContainEqual(
          expect.objectContaining({ code: 'PROVIDER_PARAMETER_NOT_DECLARED', field: 'sort_by' })
        )
        const window = output.result.warnings.find(
          (warning) => warning.code === 'RESULT_WINDOW_LIMITED'
        )
        expect(window?.message).toContain('both older and newer records may lie beyond the window')
        expect(window?.message).not.toContain('GUARANTEED')
        expect(window?.message).not.toContain('Only newer records')
      })

      it('names the invoices that share the oldest date instead of picking one', async () => {
        const connector = customerConnector(recordedCompanies)
        const tied = [
          { ...recordedInvoices[1], id: 611, identifier: 'AR-2019-0011', date: '2019-01-31' },
          { ...recordedInvoices[0], id: 610, identifier: 'AR-2019-0010', date: '2019-01-31' },
          recordedInvoices[2],
        ]
        connector.executeReadOperation.mockImplementation(
          async (_tenantId: string, _connectionId: string, key: string) => {
            const records = key === 'companies' ? recordedCompanies : tied
            return {
              response: {
                ok: true,
                status: 200,
                url: `https://tenant.mocoapp.com/api/v1/${key}`,
              },
              record_count: records.length,
              records,
            }
          }
        )
        const service = createService(connector, runLedger())

        const output = await service.read({
          tenantId: 'tenant-1',
          intent: { ...latestMuehlhof(), order_by: 'oldest_first' },
        })

        // Within one date the list is ordered by number, whatever order the provider used.
        expect(output.result.records.map((record: any) => record.title)).toEqual([
          'AR-2019-0010',
          'AR-2019-0011',
          'AR-2026-0417',
        ])
        const tie = output.result.warnings.find((warning) => warning.code === 'RESULT_ORDER_TIE')
        expect(tie?.message).toContain(
          '2 records share the oldest date 2019-01-31 (AR-2019-0010, AR-2019-0011)'
        )
        expect(tie?.message).toContain('name all of them')
      })

      it('withdraws the window note when the provider says nothing lies beyond it', async () => {
        const connector = customerConnector(recordedCompanies)
        connector.executeReadOperation.mockImplementation(
          async (_tenantId: string, _connectionId: string, key: string) => {
            const records = key === 'companies' ? recordedCompanies : recordedInvoices
            return {
              response: {
                ok: true,
                status: 200,
                url: `https://tenant.mocoapp.com/api/v1/${key}`,
                page_info: { has_more: false, next_offset: null },
              },
              record_count: records.length,
              records,
            }
          }
        )
        const service = createService(connector, runLedger())

        const output = await service.read({ tenantId: 'tenant-1', intent: latestMuehlhof() })

        expect(output.result.records).toHaveLength(3)
        expect(output.result.coverage.has_more).toBe(false)
        expect(output.result.warnings.map((warning) => warning.code)).not.toContain(
          'RESULT_WINDOW_LIMITED'
        )
      })

      it('says explicitly that no customer matched and falls back to Moco term search', async () => {
        const connector = customerConnector([])
        const service = createService(connector, runLedger())

        const output = await service.read({ tenantId: 'tenant-1', intent: latestMuehlhof() })

        expect(connector.executeReadOperation).toHaveBeenLastCalledWith(
          'tenant-1',
          'moco-1',
          'invoices',
          expect.objectContaining({
            query_params: { page: 1, per_page: 3, sort_by: 'date desc', term: 'Muehlhof' },
          })
        )
        expect(output.result.moco_customer_filter).toMatchObject({
          status: 'not_matched',
          applied_as: 'term',
          company_id: null,
        })
        const warning = output.result.warnings.find(
          (candidate) => candidate.code === 'MOCO_CUSTOMER_NOT_MATCHED'
        )
        expect(warning?.message).toContain("No Moco customer matched 'Muehlhof'")
        expect(output.result.warnings.map((candidate) => candidate.code)).not.toContain(
          'QUERY_NOT_APPLIED'
        )
        // Without a company match the customer name still comes from the invoice address.
        expect(output.result.records[0]).toMatchObject({ customer_name: 'MUEHLHOF DIGITAL' })
      })

      it('falls back to term search when the connection exposes no companies resource', async () => {
        const connector = customerConnector(recordedCompanies, false)
        const service = createService(connector, runLedger())

        const output = await service.read({ tenantId: 'tenant-1', intent: latestMuehlhof() })

        expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
        expect(output.result.moco_customer_filter).toMatchObject({
          status: 'lookup_unavailable',
          applied_as: 'term',
        })
        expect(output.result.warnings.map((candidate) => candidate.code)).toContain(
          'MOCO_CUSTOMER_NOT_MATCHED'
        )
      })

      it('leaves a Moco latest_n without query untouched', async () => {
        const connector = customerConnector(recordedCompanies)
        const service = createService(connector, runLedger())

        const output = await service.read({ tenantId: 'tenant-1', intent: latestIntent() })

        expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
        expect(connector.executeReadOperation).toHaveBeenCalledWith(
          'tenant-1',
          'moco-1',
          'invoices',
          expect.objectContaining({
            query_params: { page: 1, per_page: 3, sort_by: 'date desc' },
          })
        )
        expect(output.result.moco_customer_filter).toBeUndefined()
      })
    })

    describe('customer name given as a filter or an entity', () => {
      function mocoCustomerConnector() {
        const invoices = {
          ...invoicesResource(),
          operations_json: [
            {
              method: 'GET',
              path: '/invoices',
              operation_id: 'listInvoices',
              schema_json: {
                parameters: ['page', 'per_page', 'sort_by', 'term', 'company_id'].map((name) => ({
                  in: 'query',
                  name,
                })),
              },
            },
          ],
        }
        const companies = {
          ...invoicesResource('/companies'),
          id: 'resource-companies',
          resource_key: 'companies',
          operations_json: [
            {
              method: 'GET',
              path: '/companies',
              operation_id: 'listCompanies',
              schema_json: {
                parameters: ['page', 'per_page', 'term'].map((name) => ({ in: 'query', name })),
              },
            },
          ],
        }
        return {
          listConnections: vi.fn(async () => [connection()]),
          listResources: vi.fn(async () => [invoices, companies]),
          executeReadOperation: vi.fn(
            async (_tenantId: string, _connectionId: string, key: string) => {
              const records =
                key === 'companies'
                  ? [{ id: 77, name: 'Muehlhof Digital GmbH', type: 'customer' }]
                  : [{ id: 501, identifier: 'AR-1', date: '2026-09-12', customer_id: 77 }]
              return {
                response: {
                  ok: true,
                  status: 200,
                  url: `https://tenant.mocoapp.com/api/v1/${key}`,
                },
                record_count: records.length,
                records,
              }
            }
          ),
        }
      }

      it.each([
        ['filters', { filters: { customer: 'Muehlhof' } }],
        ['entities', { entities: [{ kind: 'company', value: 'Muehlhof', role: 'unknown' }] }],
      ] as Array<[string, Partial<ToolBrokerIntent>]>)(
        'resolves a Moco customer named in %s and withdraws its note',
        async (field, extra) => {
          const connector = mocoCustomerConnector()
          const service = createService(connector, runLedger())

          const output = await service.read({
            tenantId: 'tenant-1',
            intent: { ...latestIntent(), ...extra },
          })

          expect(connector.executeReadOperation).toHaveBeenLastCalledWith(
            'tenant-1',
            'moco-1',
            'invoices',
            expect.objectContaining({
              query_params: { page: 1, per_page: 3, sort_by: 'date desc', company_id: '77' },
            })
          )
          expect(output.result.moco_customer_filter).toMatchObject({
            status: 'matched',
            applied_as: 'company_id',
            company_id: '77',
          })
          expect(
            output.result.warnings.filter((warning) => warning.code === 'UNSUPPORTED_FILTER')
          ).toEqual([])
          expect(
            output.result.warnings.find((warning) => warning.code === 'MOCO_CUSTOMER_MATCHED')
          ).toMatchObject({ field })
        }
      )

      it('lets an exact company id win over a name', async () => {
        const connector = mocoCustomerConnector()
        const service = createService(connector, runLedger())

        const output = await service.read({
          tenantId: 'tenant-1',
          intent: { ...latestIntent(), filters: { company_id: 91, customer: 'Muehlhof' } },
        })

        expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
        expect(connector.executeReadOperation).toHaveBeenCalledWith(
          'tenant-1',
          'moco-1',
          'invoices',
          expect.objectContaining({
            query_params: { page: 1, per_page: 3, sort_by: 'date desc', company_id: '91' },
          })
        )
        expect(output.result.moco_customer_filter).toBeUndefined()
        // The name was not applied and the result says so.
        expect(
          output.result.warnings.filter((warning) => warning.code === 'UNSUPPORTED_FILTER')
        ).toMatchObject([{ field: 'filters' }])
      })
    })

    describe('Dolibarr invoice customer filter', () => {
      const recordedInvoices = [
        { id: 81, ref: 'FA2602-0081', socid: 12, datef: '2026-02-01', total_ht: '1200.00' },
        { id: 80, ref: 'FA2601-0080', socid: 12, datef: '2026-01-15', total_ht: '300.00' },
      ]

      function dolibarrConnector(thirdparties: unknown[], invoiceParameters?: string[]) {
        return {
          listConnections: vi.fn(async () => [dolibarrConnection()]),
          listResources: vi.fn(async () => [
            dolibarrResource(
              'invoices',
              invoiceParameters ?? [
                'sortfield',
                'sortorder',
                'limit',
                'page',
                'thirdparty_ids',
                'status',
                'sqlfilters',
              ]
            ),
            dolibarrResource('thirdparties', ['sortfield', 'sortorder', 'limit', 'sqlfilters']),
          ]),
          // Activated only when a customer resolves: that is the case that must bypass the copy.
          getResourceActivation: vi.fn(async () =>
            thirdparties.length > 0 ? { id: 'activation-invoices' } : null
          ),
          ensureResourceFreshForToolRead: vi.fn(),
          queryRecords: vi.fn(),
          executeReadOperation: vi.fn(
            async (_tenantId: string, _connectionId: string, key: string) => {
              const records = key === 'thirdparties' ? thirdparties : recordedInvoices
              return {
                response: {
                  ok: true,
                  status: 200,
                  url: `https://erp.example.invalid/api/index.php/${key}`,
                },
                record_count: records.length,
                records,
              }
            }
          ),
        }
      }

      function dolibarrService(connector: unknown) {
        return createService(
          connector,
          runLedger(),
          rolloutGate(),
          undefined,
          dolibarrGraphSnapshots()
        )
      }

      function dolibarrIntent(mode: string, extra: object = {}) {
        return {
          operation: 'read',
          provider: 'dolibarr',
          entity: 'invoice',
          mode,
          count: 3,
          result_level: 'preview',
          ...extra,
        }
      }

      const muehlhof = [
        { id: 12, name: 'Muehlhof Digital GmbH', name_alias: 'Muehlhof', client: '1' },
      ]

      it('filters latest_n by the resolved thirdparty and names the customer', async () => {
        const connector = dolibarrConnector(muehlhof)

        const output = await dolibarrService(connector).read({
          tenantId: 'tenant-1',
          intent: dolibarrIntent('latest_n', { query: 'Muehlhof' }),
        })

        expect(connector.executeReadOperation).toHaveBeenNthCalledWith(
          1,
          'tenant-1',
          'dolibarr-1',
          'thirdparties',
          expect.objectContaining({
            operation: { method: 'GET', path: '/thirdparties' },
            query_params: {
              sqlfilters: "(t.nom:like:'%Muehlhof%') or (t.name_alias:like:'%Muehlhof%')",
              limit: 25,
            },
          })
        )
        expect(connector.executeReadOperation).toHaveBeenNthCalledWith(
          2,
          'tenant-1',
          'dolibarr-1',
          'invoices',
          expect.objectContaining({
            query_params: {
              limit: 3,
              sortfield: 't.datef',
              sortorder: 'DESC',
              thirdparty_ids: '12',
            },
          })
        )
        // The provider applies the customer filter exactly; the synced copy is not consulted.
        expect(connector.queryRecords).not.toHaveBeenCalled()
        expect(output.result.dolibarr_customer_filter).toEqual({
          query: 'Muehlhof',
          status: 'matched',
          applied_as: 'thirdparty_ids',
          thirdparty_id: '12',
          thirdparty_name: 'Muehlhof Digital GmbH',
          alternatives: [],
        })
        expect(
          output.result.records.every(
            (record: any) => record.customer_name === 'Muehlhof Digital GmbH'
          )
        ).toBe(true)
        const codes = output.result.warnings.map((warning) => warning.code)
        expect(codes).toContain('DOLIBARR_CUSTOMER_MATCHED')
        expect(codes).not.toContain('QUERY_NOT_APPLIED')
      })

      it('replaces the invoice-number search by the customer filter in search mode', async () => {
        const connector = dolibarrConnector(muehlhof)

        await dolibarrService(connector).read({
          tenantId: 'tenant-1',
          intent: dolibarrIntent('search', { query: 'Muehlhof', order_by: 'oldest_first' }),
        })

        expect(connector.executeReadOperation).toHaveBeenLastCalledWith(
          'tenant-1',
          'dolibarr-1',
          'invoices',
          expect.objectContaining({
            query_params: {
              limit: 3,
              sortfield: 't.datef',
              sortorder: 'ASC',
              thirdparty_ids: '12',
            },
          })
        )
      })

      it('says that no customer matched and leaves the read as it was', async () => {
        const connector = dolibarrConnector([])

        const output = await dolibarrService(connector).read({
          tenantId: 'tenant-1',
          intent: dolibarrIntent('search', { query: 'Muehlhof' }),
        })

        expect(connector.executeReadOperation).toHaveBeenLastCalledWith(
          'tenant-1',
          'dolibarr-1',
          'invoices',
          expect.objectContaining({
            query_params: {
              limit: 3,
              sortfield: 't.datef',
              sortorder: 'DESC',
              sqlfilters: "(t.ref:like:'%Muehlhof%')",
            },
          })
        )
        expect(output.result.dolibarr_customer_filter).toMatchObject({
          status: 'not_matched',
          applied_as: 'not_applied',
        })
        const warning = output.result.warnings.find(
          (candidate) => candidate.code === 'DOLIBARR_CUSTOMER_NOT_MATCHED'
        )
        expect(warning?.message).toContain("No Dolibarr customer matched 'Muehlhof'")
        expect(warning?.message).toContain('NOT filtered by customer')
        expect(warning?.message).toContain('invoice number (ref) only')
      })

      it('says so when the connection does not declare the thirdparty filter', async () => {
        const connector = dolibarrConnector(muehlhof, ['sortfield', 'sortorder', 'limit'])

        const output = await dolibarrService(connector).read({
          tenantId: 'tenant-1',
          intent: dolibarrIntent('latest_n', { filters: { customer: 'Muehlhof' } }),
        })

        expect(output.result.dolibarr_customer_filter).toMatchObject({
          status: 'matched',
          applied_as: 'not_applied',
        })
        const codes = output.result.warnings.map((warning) => warning.code)
        expect(codes).toContain('DOLIBARR_CUSTOMER_NOT_MATCHED')
        expect(codes).toContain('PROVIDER_PARAMETER_NOT_DECLARED')
        expect(codes).not.toContain('DOLIBARR_CUSTOMER_MATCHED')
        // The adapter's own note about filters.customer stays: nothing was applied.
        expect(codes).toContain('UNSUPPORTED_FILTER')
      })
    })

    function completeMocoConnector(rows: Array<Record<string, unknown>>) {
      return {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [declaringInvoicesResource(['page', 'per_page', 'sort_by', 'status'])]),
        executeReadOperation: vi.fn(async (_tenant: string, _connection: string, _key: string, input: any) => {
          const start = (Number(input.query_params.page) - 1) * Number(input.query_params.per_page)
          const statuses = typeof input.query_params.status === 'string' ? input.query_params.status.split(',') : null
          const selected = statuses ? rows.filter(row => statuses.includes(row.status)) : rows
          const records = selected.slice(start, start + Number(input.query_params.per_page))
          return { response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
            records, record_count: records.length }
        }),
      }
    }

    it('Moco collection never substitutes a sufficient 100-row window for global financial totals', async () => {
      const rows = invoicePage(0, 140).map((row, index) => ({ ...row,
        status: index < 29 || index >= 137 ? 'sent' : 'paid' }))
      const connector = completeMocoConnector(rows)
      const output = await createService(connector, runLedger()).read({ tenantId: 'tenant-1',
        intent: { ...latestIntent(), count: 100, coverage_goal: 'sufficient' } })
      expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
      expect(output.result.records).toHaveLength(100)
      expect(output.result.intent.coverage_goal).toBe('sufficient')
      expect(output.result.moco_open_invoices).toMatchObject({ status: 'not_ready',
        invoice_count: null, reason: 'coverage_incomplete' })
      expect(output.result.moco_open_invoices?.records).toHaveLength(0)
      expect(output.result.records.filter((record: any) => record.status === 'sent')).toHaveLength(29)
      expect(output.result.moco_open_invoices?.totals_by_currency).toBeUndefined()
    })

    it('complete Moco collection filters open statuses at the provider and keeps exhaustive search complete', async () => {
      const rows = invoicePage(0, 140).map((row, index) => ({ ...row,
        status: index < 29 || index >= 137 ? 'sent' : 'paid' }))
      const connector = completeMocoConnector(rows)
      const output = await createService(connector, runLedger()).read({ tenantId: 'tenant-1',
        intent: { ...latestIntent(), mode: 'search', count: 100,
          coverage_goal: 'exhaustive', filters: { status: 'open' } } })
      expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
      expect(output.result.moco_open_invoices).toMatchObject({ status: 'complete', invoice_count: 32,
        totals_by_currency: [{ currency: 'EUR', invoice_count: 32, total: '32.00' }] })
      expect(connector.executeReadOperation.mock.calls[0]![3].query_params.status)
        .toBe('created,sent,partially_paid,overdue')
      expect(output.result.status_totals).toEqual({ created: 0, sent: 32, partially_paid: 0, overdue: 0 })
      expect(output.result.status_totals).not.toHaveProperty('draft')
      expect(output.result.coverage.examined_count).toBe(32)
      expect(output.result.status).toBe('success')
      expect(output.result.coverage).toMatchObject({ status: 'complete_for_request',
        completeness: 'exhaustive_for_scope', has_more: false, provider_query_applied: false })
    })

    it('complete Moco collection rejects a provider that ignores the status filter', async () => {
      const connector = completeMocoConnector([])
      connector.executeReadOperation.mockResolvedValue({
        response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        records: [{ id: 1, status: 'paid', total: '10.00', currency: 'EUR' }], record_count: 1,
      })
      await expect(createService(connector, runLedger()).read({ tenantId: 'tenant-1',
        intent: { ...latestIntent(), mode: 'search', coverage_goal: 'exhaustive', filters: { status: 'open' } } }))
        .rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' })
    })

    it('complete Moco collection reaches invoices beyond both 100 and 1000 without pagination metadata', async () => {
      const rows = invoicePage(0, 1101).map((row, index) => ({ ...row, status: index === 1100 ? 'overdue' : 'paid' }))
      const connector = completeMocoConnector(rows)
      const output = await createService(connector, runLedger()).read({ tenantId: 'tenant-1',
        intent: { ...latestIntent(), count: 1, coverage_goal: 'exhaustive' } })
      expect(connector.executeReadOperation).toHaveBeenCalledTimes(12)
      expect(output.result.records).toHaveLength(1101)
      expect(output.result.moco_open_invoices).toMatchObject({ status: 'complete', invoice_count: 1,
        records: [expect.objectContaining({ external_id: '1101' })],
        totals_by_currency: [{ currency: 'EUR', invoice_count: 1, total: '1.00' }] })
      expect(output.result.coverage).toMatchObject({ has_more: false, omitted_count: 0,
        provider_page: 12, provider_page_size: 100, examined_count: 1101, completeness: 'exhaustive_for_scope' })
      for (const [tenant, connectionId, resource, args] of connector.executeReadOperation.mock.calls) {
        expect([tenant, connectionId, resource]).toEqual(['tenant-1', 'moco-1', 'invoices'])
        expect(args.context.tenant_id).toBe('tenant-1')
        expect(args.query_params.per_page).toBe(100)
        expect(args.limit).toBe(100)
      }
    })

    it('complete Moco collection applies status locally while its open view includes every open state', async () => {
      const rows = invoicePage(0, 100).map((row, index) => ({ ...row,
        status: index === 0 ? 'sent' : index === 99 ? 'overdue' : index === 98 ? 'draft' : 'paid' }))
      const connector = completeMocoConnector(rows)
      const output = await createService(connector, runLedger()).read({ tenantId: 'tenant-1',
        intent: { ...latestIntent(), coverage_goal: 'exhaustive', filters: { status: 'sent' } } })
      expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
      expect(connector.executeReadOperation.mock.calls[0]![3].query_params.status)
        .toBe('sent,created,partially_paid,overdue')
      expect(output.result.status_totals).not.toHaveProperty('draft')
      expect(output.result.records).toHaveLength(1)
      expect(output.result.moco_open_invoices).toMatchObject({ status: 'complete', invoice_count: 2,
        totals_by_currency: [{ currency: 'EUR', invoice_count: 2, total: '2.00' }] })
      expect(output.result.moco_open_invoices?.records.map(record => record.status).sort()).toEqual(['overdue', 'sent'])
    })

    it.each(['cancel', 'repeat', 'denied'] as const)('complete Moco collection refuses an incomplete financial view after %s', async outcome => {
      const connector = completeMocoConnector(invoicePage(0, 100))
      const abort = new AbortController()
      const first = connector.executeReadOperation.getMockImplementation()!
      connector.executeReadOperation.mockImplementation(async (...args: Parameters<typeof first>) => {
        if (Number(args[3].query_params.page) > 1) {
          if (outcome === 'denied') return { response: { ok: false, status: 403, url: 'https://tenant.mocoapp.com/api/v1/invoices' }, records: [], record_count: 0 }
          return first(args[0], args[1], args[2], { ...args[3], query_params: { ...args[3].query_params, page: 1 } })
        }
        const result = await first(...args)
        if (outcome === 'cancel') abort.abort()
        return result
      })
      await expect(createService(connector, runLedger()).read({ tenantId: 'tenant-1', signal: abort.signal,
        intent: { ...latestIntent(), coverage_goal: 'exhaustive' } })).rejects.toMatchObject({
          code: outcome === 'cancel' ? 'CANCELLED' : outcome === 'denied' ? 'PROVIDER_AUTH_REJECTED' : 'PROVIDER_RESPONSE_INVALID',
        })
      expect(connector.executeReadOperation).toHaveBeenCalledTimes(outcome === 'cancel' ? 1 : 2)
    })

    it('pages Moco period totals until a short page proves exhaustion, including exact multiples', async () => {
      const pageRows = [invoicePage(0, 100), []]
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'date_from', 'date_to']),
        ]),
        executeReadOperation: vi.fn(
          async (_tenantId: string, _connectionId: string, _key: string, input: any) => {
            const index = Number(input.query_params.page) - 1
            const records = pageRows[index] ?? []
            return {
              response: {
                ok: true,
                status: 200,
                url: 'https://tenant.mocoapp.com/api/v1/invoices',
              },
              record_count: records.length,
              records,
            }
          }
        ),
      }
      const service = createService(connector, runLedger())

      const output = await service.read({ tenantId: 'tenant-1', intent: mocoAggregateIntent() })

      expect(connector.executeReadOperation).toHaveBeenCalledTimes(2)
      expect(
        connector.executeReadOperation.mock.calls.map(([, , , input]) => input.query_params)
      ).toEqual([
        {
          page: 1,
          per_page: 100,
          sort_by: 'date desc',
          date_from: '2026-08-01',
          date_to: '2026-08-31',
        },
        {
          page: 2,
          per_page: 100,
          sort_by: 'date desc',
          date_from: '2026-08-01',
          date_to: '2026-08-31',
        },
      ])
      expect(output.result).toMatchObject({
        status: 'success',
        records: [],
        moco_invoice_aggregate: {
          status: 'complete',
          coverage: { page_count: 2, invoice_count: 100, exhausted: true },
          totals_by_currency: [
            {
              currency: 'EUR',
              invoice_count: 100,
              net_total: '100.00',
            },
          ],
        },
        coverage: { has_more: false, negative_claims_allowed: true },
      })
    })

    it('withholds totals when the 1,000-row ceiling probe finds a 1,001st Moco invoice', async () => {
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'date_from', 'date_to']),
        ]),
        executeReadOperation: vi.fn(
          async (_tenantId: string, _connectionId: string, _key: string, input: any) => {
            const page = Number(input.query_params.page)
            const count = page <= 10 ? 100 : 1
            const records = invoicePage((page - 1) * 100, count)
            return {
              response: {
                ok: true,
                status: 200,
                url: 'https://tenant.mocoapp.com/api/v1/invoices',
              },
              record_count: records.length,
              records,
            }
          }
        ),
      }
      const service = createService(connector, runLedger())

      const output = await service.read({ tenantId: 'tenant-1', intent: mocoAggregateIntent() })

      expect(connector.executeReadOperation).toHaveBeenCalledTimes(11)
      expect(connector.executeReadOperation.mock.calls.at(-1)?.[3]).toMatchObject({
        query_params: {
          page: 11,
          per_page: 100,
          date_from: '2026-08-01',
          date_to: '2026-08-31',
        },
      })
      expect(output.result).toMatchObject({
        status: 'partial',
        moco_invoice_aggregate: {
          status: 'not_ready',
          reason: 'coverage_incomplete',
          coverage: { page_count: 11, invoice_count: 1_000, exhausted: false },
        },
        coverage: {
          has_more: true,
          negative_claims_allowed: false,
        },
      })
      expect(output.result.moco_invoice_aggregate).not.toHaveProperty('totals_by_currency')
      expect(output.result.moco_invoice_aggregate).not.toHaveProperty('totals_by_status_currency')
    })

    it('accepts exactly 1,000 Moco invoices only after an empty eleventh-page probe', async () => {
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'date_from', 'date_to']),
        ]),
        executeReadOperation: vi.fn(
          async (_tenantId: string, _connectionId: string, _key: string, input: any) => {
            const page = Number(input.query_params.page)
            const records = page <= 10 ? invoicePage((page - 1) * 100, 100) : []
            return {
              response: {
                ok: true,
                status: 200,
                url: 'https://tenant.mocoapp.com/api/v1/invoices',
              },
              record_count: records.length,
              records,
            }
          }
        ),
      }
      const service = createService(connector, runLedger())

      const output = await service.read({ tenantId: 'tenant-1', intent: mocoAggregateIntent() })

      expect(connector.executeReadOperation).toHaveBeenCalledTimes(11)
      expect(connector.executeReadOperation.mock.calls.at(-1)?.[3]).toMatchObject({
        query_params: { page: 11, per_page: 100 },
      })
      expect(output.result).toMatchObject({
        status: 'success',
        moco_invoice_aggregate: {
          status: 'complete',
          coverage: { page_count: 11, invoice_count: 1_000, exhausted: true },
          totals_by_currency: [{ currency: 'EUR', invoice_count: 1_000, net_total: '1000.00' }],
        },
        coverage: { has_more: false, negative_claims_allowed: true },
      })
    })

    it('refuses period totals when the discovered query surface cannot verify date filters', async () => {
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [declaringInvoicesResource(null)]),
        executeReadOperation: vi.fn(async () => ({
          response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
          record_count: 1,
          records: invoicePage(0, 1),
        })),
      }
      const service = createService(connector, runLedger())

      const output = await service.read({ tenantId: 'tenant-1', intent: mocoAggregateIntent() })

      expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
      expect(output.result).toMatchObject({
        status: 'partial',
        moco_invoice_aggregate: {
          status: 'not_ready',
          reason: 'query_parameters_unverified',
        },
        coverage: { has_more: true, provider_query_applied: false },
      })
      expect(output.result.moco_invoice_aggregate).not.toHaveProperty('totals_by_currency')
    })

    it('reads every page of a year before returning gap-free monthly Moco buckets', async () => {
      // 250 invoices spread over Jan-Nov 2025 (December empty), served newest first over 3 pages.
      const yearRows = Array.from({ length: 250 }, (_, index) => ({
        id: index + 1,
        date: `2025-${String((index % 11) + 1).padStart(2, '0')}-15`,
        status: 'paid',
        net_total: '10.00',
        currency: 'EUR',
      })).sort((left, right) => right.date.localeCompare(left.date) || right.id - left.id)
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'date_from', 'date_to']),
        ]),
        executeReadOperation: vi.fn(
          async (_tenantId: string, _connectionId: string, _key: string, input: any) => {
            const page = Number(input.query_params.page)
            const records = yearRows.slice((page - 1) * 100, page * 100)
            return {
              response: {
                ok: true,
                status: 200,
                url: 'https://tenant.mocoapp.com/api/v1/invoices',
              },
              record_count: records.length,
              records,
            }
          }
        ),
      }
      const service = createService(connector, runLedger())

      const output = await service.read({
        tenantId: 'tenant-1',
        intent: {
          ...mocoAggregateIntent(),
          group_by: 'month',
          date_range: {
            from: '2025-01-01T00:00:00.000Z',
            to: '2025-12-31T23:59:59.999Z',
          },
        },
      })

      expect(connector.executeReadOperation).toHaveBeenCalledTimes(3)
      expect(
        connector.executeReadOperation.mock.calls.map(([, , , input]) => input.query_params)
      ).toEqual(
        [1, 2, 3].map((page) => ({
          page,
          per_page: 100,
          sort_by: 'date desc',
          date_from: '2025-01-01',
          date_to: '2025-12-31',
        }))
      )
      const aggregate = output.result.moco_invoice_aggregate!
      expect(output.result.status).toBe('success')
      expect(output.result.records).toEqual([])
      expect(aggregate).toMatchObject({
        status: 'complete',
        group_by: 'month',
        coverage: { page_count: 3, invoice_count: 250, exhausted: true },
        totals_by_currency: [{ currency: 'EUR', invoice_count: 250, net_total: '2500.00' }],
      })
      const [eur] = aggregate.monthly_totals_by_currency!
      expect(eur.months).toHaveLength(12)
      // index % 11 puts 23 invoices in Jan-Mar and 22 in Apr-Nov; rows from all three pages land.
      expect(eur.months.map((row) => row.invoice_count)).toEqual([
        23, 23, 23, 23, 23, 23, 23, 23, 22, 22, 22, 0,
      ])
      expect(eur.months[11]).toMatchObject({ month: '2025-12', net_total: '0.00' })
      expect(eur.months.reduce((sum, row) => sum + Number(row.net_total), 0).toFixed(2)).toBe(
        '2500.00'
      )
      expect(output.result.coverage).toMatchObject({
        has_more: false,
        negative_claims_allowed: true,
      })
    })

    it('withholds monthly Moco buckets when a page fails before coverage is complete', async () => {
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'date_from', 'date_to']),
        ]),
        executeReadOperation: vi.fn(
          async (_tenantId: string, _connectionId: string, _key: string, input: any) => {
            const page = Number(input.query_params.page)
            if (page === 2) {
              return {
                response: {
                  ok: false,
                  status: 502,
                  url: 'https://tenant.mocoapp.com/api/v1/invoices',
                },
                record_count: 0,
                records: [],
              }
            }
            const records = invoicePage(0, 100)
            return {
              response: {
                ok: true,
                status: 200,
                url: 'https://tenant.mocoapp.com/api/v1/invoices',
              },
              record_count: records.length,
              records,
            }
          }
        ),
      }
      const service = createService(connector, runLedger())

      // A failed page is a failed read: no partial month series can escape as a chart.
      await expect(
        service.read({
          tenantId: 'tenant-1',
          intent: { ...mocoAggregateIntent(), group_by: 'month' },
        })
      ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' })
      expect(connector.executeReadOperation).toHaveBeenCalledTimes(2)
    })

    it('sends a declared query parameter untouched and warns about nothing', async () => {
      const connector = mocoSearchConnector(
        declaringInvoicesResource(['page', 'per_page', 'sort_by', 'term'])
      )
      const service = createService(connector, runLedger())

      const output = await service.read({ tenantId: 'tenant-1', intent: mocoSearchIntent() })

      expect(connector.executeReadOperation).toHaveBeenCalledWith(
        'tenant-1',
        'moco-1',
        'invoices',
        expect.objectContaining({
          query_params: { page: 1, per_page: 3, sort_by: 'date desc', term: 'ORMAVO' },
        })
      )
      expect(output.result.warnings.map((warning) => warning.code)).not.toContain(
        'PROVIDER_PARAMETER_NOT_DECLARED'
      )
      expect(output.result.coverage.status).toBe('complete_for_request')
    })

    it.each([
      { status: 401, code: 'PROVIDER_AUTH_REJECTED', retryable: false },
      { status: 403, code: 'PROVIDER_AUTH_REJECTED', retryable: false },
      { status: 429, code: 'PROVIDER_REQUEST_FAILED', retryable: true },
      { status: 503, code: 'PROVIDER_REQUEST_FAILED', retryable: true },
    ])('keeps a later-page HTTP $status failure visible without persisting the earlier page as success', async ({ status, code, retryable }) => {
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'term']),
        ]),
        executeReadOperation: vi.fn()
          .mockResolvedValueOnce({
            response: {
              ok: true,
              status: 200,
              url: 'https://tenant.mocoapp.com/api/v1/invoices',
              page_info: { has_more: true, next_offset: null, continuation: 'next-page' },
            },
            record_count: 1,
            records: [{ id: 1, identifier: 'AR-1', date: '2026-07-01' }],
          })
          .mockResolvedValueOnce({
            response: { ok: false, status, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
            record_count: 1,
            records: [{ id: 'failed-page-body-must-not-persist' }],
          }),
      }
      const runs = runLedger()
      const service = createService(connector, runs)

      await expect(service.read({ tenantId: 'tenant-1', intent: mocoSearchIntent() }))
        .rejects.toMatchObject({ code, retryable, safe_details: { status } })

      expect(connector.executeReadOperation).toHaveBeenCalledTimes(2)
      expect(connector.executeReadOperation).toHaveBeenNthCalledWith(
        2, 'tenant-1', 'moco-1', 'invoices', expect.objectContaining({ read_cursor: 'next-page' })
      )
      expect(runs.state.status).toBe('failed')
      expect(runs.state.result_json).toBeNull()
      expect(JSON.stringify(runs.transition.mock.calls)).not.toContain('failed-page-body-must-not-persist')
    })

    it('preserves a live provider remainder when the broker record budget stops pagination', async () => {
      const records = Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        identifier: `AR-${index + 1}`,
        date: `2026-07-${String((index % 28) + 1).padStart(2, '0')}`,
      }))
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'term']),
        ]),
        executeReadOperation: vi.fn(async () => ({
          response: {
            ok: true,
            status: 200,
            url: 'https://tenant.mocoapp.com/api/v1/invoices',
            page_info: { has_more: true, next_offset: 100 },
          },
          record_count: records.length,
          records,
        })),
      }
      const runs = runLedger()
      const service = createService(connector, runs)

      const output = await service.read({
        tenantId: 'tenant-1',
        intent: mocoSearchIntent({ count: 100, coverage_goal: 'exhaustive' }),
      })

      // The first page fills the Broker's safe record budget, so no second provider request is
      // made. The provider's `has_more` is still part of the answer and must survive into both the
      // model-facing return and the durable run payload.
      expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
      expect(output.result).toMatchObject({
        status: 'partial',
        coverage: {
          status: 'partial',
          completeness: 'bounded',
          has_more: true,
          omitted_count: 1,
          negative_claims_allowed: false,
        },
      })
      expect(output.result.warnings).toContainEqual(
        expect.objectContaining({ code: 'PAGINATION_LIMIT_REACHED' })
      )
      expect(runs.state).toMatchObject({
        status: 'partial',
        result_json: {
          result: {
            status: 'partial',
            coverage: {
              status: 'partial',
              completeness: 'bounded',
              has_more: true,
              omitted_count: 1,
              negative_claims_allowed: false,
            },
          },
        },
      })
    })

    it('keeps a truly exhausted live provider response complete', async () => {
      const records = Array.from({ length: 3 }, (_, index) => ({
        id: index + 1,
        identifier: `AR-${index + 1}`,
        date: `2026-07-0${index + 1}`,
      }))
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [
          declaringInvoicesResource(['page', 'per_page', 'sort_by', 'term']),
        ]),
        executeReadOperation: vi.fn(async () => ({
          response: {
            ok: true,
            status: 200,
            url: 'https://tenant.mocoapp.com/api/v1/invoices',
            page_info: { has_more: false, next_offset: null },
          },
          record_count: records.length,
          records,
        })),
      }
      const runs = runLedger()
      const service = createService(connector, runs)

      const output = await service.read({
        tenantId: 'tenant-1',
        intent: mocoSearchIntent(),
      })

      expect(output.result).toMatchObject({
        status: 'success',
        coverage: {
          status: 'complete_for_request',
          has_more: false,
          omitted_count: 0,
        },
      })
      expect(output.result.warnings.map((warning) => warning.code)).not.toContain(
        'PAGINATION_LIMIT_REACHED'
      )
      expect(runs.state).toMatchObject({
        status: 'completed',
        result_json: {
          result: {
            status: 'success',
            coverage: {
              status: 'complete_for_request',
              has_more: false,
              omitted_count: 0,
            },
          },
        },
      })
    })

    it('never takes a read offline when the discovery carries no parameter metadata', async () => {
      const connector = mocoSearchConnector(declaringInvoicesResource(null))
      const service = createService(connector, runLedger())

      const output = await service.read({ tenantId: 'tenant-1', intent: mocoSearchIntent() })

      // The parameter is still sent -- a thin discovery is not evidence that it is wrong.
      expect(connector.executeReadOperation).toHaveBeenCalledWith(
        'tenant-1',
        'moco-1',
        'invoices',
        expect.objectContaining({
          query_params: expect.objectContaining({ term: 'ORMAVO' }),
        })
      )
      expect(output.result.warnings).toContainEqual(
        expect.objectContaining({ code: 'PROVIDER_PARAMETER_SURFACE_UNKNOWN' })
      )
      expect(output.result.coverage.negative_claims_allowed).toBe(false)
      expect(output.result.records).toHaveLength(3)
    })
  })

  /*
   * The 53C regression. Live run 0d718498-5d18-4166-8a50-151eb40242d2: intent count 3, coverage
   * goal exhaustive, query "Nora", Pipedrive returned an unfiltered page of 30, and the coverage
   * record read `requested_count: 30, returned_count: 30, omitted_count: 0, warnings: []` --
   * `complete_for_request` for a search that never ran.
   */
  it('refuses to satisfy an exhaustive request out of the provider page size', async () => {
    const page = Array.from({ length: 30 }, (_, index) => ({
      id: index + 1,
      content: index === 7 ? 'Termin mit Nora am Freitag' : 'Unrelated note',
      add_time: `2026-07-${String((index % 28) + 1).padStart(2, '0')}T10:00:00Z`,
    }))
    const connector = {
      listConnections: vi.fn(async () => [pipedriveConnection()]),
      listResources: vi.fn(async () => [notesResource()]),
      executeReadOperation: vi.fn(async () => ({
        response: { ok: true, status: 200, url: 'https://api.pipedrive.com/v1/notes' },
        record_count: page.length,
        records: page,
      })),
    }
    const service = createService(
      connector,
      runLedger(),
      rolloutGate(),
      undefined,
      pipedriveGraphSnapshots()
    )

    const output = await service.read({
      tenantId: 'tenant-1',
      intent: {
        operation: 'read',
        provider: 'pipedrive',
        entity: 'interaction',
        mode: 'search',
        query: 'Nora',
        count: 3,
        coverage_goal: 'exhaustive',
        result_level: 'preview',
      },
    })

    expect(output.result.coverage).toMatchObject({
      requested_count: 3,
      provider_returned_count: 30,
      returned_count: 1,
      filter_mode: 'client_side',
      filtered_from_n: 30,
      provider_query_applied: false,
      negative_claims_allowed: false,
      status: 'partial',
    })
    expect(output.result.intent.count).toBe(3)
    expect(output.result.status).toBe('partial')
    expect(output.result.warnings.map((warning) => warning.code)).toContain(
      'SEARCH_FILTERED_CLIENT_SIDE'
    )
  })

  describe('automatic connector retry', () => {
    function transitionTo(runs: ReturnType<typeof runLedger>, ...statuses: string[]) {
      return runs.transition.mock.calls
        .map(([argument]) => argument as Record<string, any>)
        .find((argument) => statuses.includes(argument.to))
    }

    function providerFailure(status: number) {
      return Object.assign(
        new Error(`PROVIDER_REQUEST_FAILED: Provider returned HTTP ${status}.`),
        {
          code: status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_REQUEST_FAILED',
          status,
        }
      )
    }

    const successfulRead = {
      response: { ok: true, status: 200, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
      record_count: 1,
      records: [{ id: 1, date: '2026-07-09', identifier: 'AR-1' }],
    }

    it('converts a transient 503 into a slow turn rather than a lost one', async () => {
      const executeReadOperation = vi
        .fn()
        .mockRejectedValueOnce(providerFailure(503))
        .mockResolvedValueOnce(successfulRead)
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [invoicesResource()]),
        executeReadOperation,
      }
      const runs = runLedger()
      const service = createService(connector, runs)

      await service.read({ tenantId: 'tenant-1', intent: latestIntent() })

      expect(executeReadOperation).toHaveBeenCalledTimes(2)
      const completed = transitionTo(runs, 'completed', 'partial')
      expect(completed?.metrics.provider_retry_count).toBe(1)
      expect(completed?.retries).toHaveLength(1)
      expect(completed?.retries[0]).toMatchObject({
        attempt: 1,
        reason: 'provider_5xx',
        http_status: 503,
        error_class: 'PROVIDER_REQUEST_FAILED',
        outcome: 'succeeded',
      })
      expect(completed?.retries[0].delay_ms).toBeGreaterThan(0)
      expect(
        runs.appendedEvents.some((event) => event.eventType === 'provider.request.retrying')
      ).toBe(true)
    })

    it('tells the model it already tried again when the second attempt also fails', async () => {
      const executeReadOperation = vi
        .fn()
        .mockRejectedValueOnce(providerFailure(503))
        .mockRejectedValueOnce(providerFailure(503))
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [invoicesResource()]),
        executeReadOperation,
      }
      const runs = runLedger()
      const service = createService(connector, runs)

      await expect(
        service.read({ tenantId: 'tenant-1', intent: latestIntent() })
      ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' })

      expect(executeReadOperation).toHaveBeenCalledTimes(2)
      const failed = transitionTo(runs, 'failed')
      expect(failed?.retries).toHaveLength(1)
      expect(failed?.retries[0]).toMatchObject({ attempt: 1, outcome: 'failed' })
      expect(runs.state.error_json.recovery.automatic).toBe(true)
    })

    it('does not retry a 404, which is the provider stating something about the request', async () => {
      const executeReadOperation = vi.fn().mockRejectedValue(providerFailure(404))
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [invoicesResource()]),
        executeReadOperation,
      }
      const runs = runLedger()
      const service = createService(connector, runs)

      await expect(
        service.read({ tenantId: 'tenant-1', intent: latestIntent() })
      ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' })

      expect(executeReadOperation).toHaveBeenCalledTimes(1)
      expect(transitionTo(runs, 'failed')?.retries).toEqual([])
      expect(runs.state.error_json.recovery.automatic).toBe(false)
      expect(
        runs.appendedEvents.some((event) => event.eventType === 'provider.request.retrying')
      ).toBe(false)
    })

    it('never issues the retry when the run is cancelled during the backoff', async () => {
      const aborts = new BrokerRunAbortRegistry()
      const executeReadOperation = vi.fn(async () => {
        setTimeout(() => aborts.abort('broker-run-1', 'User stopped the run.'), 10)
        throw providerFailure(503)
      })
      const connector = {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [invoicesResource()]),
        executeReadOperation,
      }
      const runs = runLedger()
      const service = createService(connector, runs, rolloutGate(), aborts)

      await expect(
        service.read({ tenantId: 'tenant-1', intent: latestIntent() })
      ).rejects.toMatchObject({ code: 'CANCELLED' })

      expect(executeReadOperation).toHaveBeenCalledTimes(1)
      expect(transitionTo(runs, 'cancelled')?.retries).toEqual([])
    })
  })

  it('keeps raw driver text off the model contract while the operator keeps it (#53C C7)', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [invoicesResource()]),
      executeReadOperation: vi.fn(async () => {
        throw Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        })
      }),
    }
    const runs = runLedger()
    const service = createService(connector, runs)

    const failure = await service
      .read({ tenantId: 'tenant-1', intent: latestIntent() })
      .then(() => null)
      .catch((error: ToolBrokerError) => error)

    // A driver failure is not a transport failure: nothing about the query changed, so nothing is
    // retried and the model gets one honest sentence.
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
    expect(failure?.error_class).toBe('READ_TIME_BUDGET_EXCEEDED')
    expect(failure?.message).toBe(
      'The read exceeded its time budget before results were ready. This does not establish an empty result. Preserve the requested scope and ordering intent; a smaller result count may still require ranking the full population. Narrow only with a user-supplied selector or after clarifying the intended scope, and disclose any scope change. A narrower read is not guaranteed to succeed.'
    )

    // The operator still has everything, on the run row.
    expect(runs.state.error_json.raw_message).toContain('canceling statement')
    expect(runs.state.error_json.safe_details).toMatchObject({ sqlstate: '57014' })

    // The model has none of it, in any field of the serialized tool result.
    const modelVisible = formatToolBrokerError(failure as ToolBrokerError)
    expect(modelVisible).not.toContain('canceling statement')
    expect(modelVisible).not.toContain('57014')
    expect(modelVisible).toContain('READ_TIME_BUDGET_EXCEEDED')
  })
})

describe('ToolBrokerService shared durable cancellation monitor', () => {
  const T = 'tenant-1'
  function setup(cancelled: Set<string>) {
    const batch = vi.fn(async (_tenant: string, ids: readonly string[]) => new Set(ids.filter((id) => cancelled.has(id))))
    const single = vi.fn(async (_tenant: string, id: string) => cancelled.has(id))
    const aborts = new BrokerRunAbortRegistry()
    const abortSpy = vi.spyOn(aborts, 'abort')
    const service = createService({}, { isCancellationRequested: single, cancellationRequestedRunIds: batch }, rolloutGate(), aborts, undefined, undefined, 1000) as any
    return { service, batch, single, abortSpy }
  }

  it('reads once per second for three concurrent runs of one agent run and aborts only the cancelled one', async () => {
    vi.useFakeTimers()
    try {
      const cancelled = new Set<string>()
      const { service, batch, single, abortSpy } = setup(cancelled)
      const stops = ['r1', 'r2', 'r3'].map((runId) =>
        service.startDurableCancellationMonitor({ tenantId: T, runId, agentSessionRunId: 'agent-run-1' }))
      await vi.advanceTimersByTimeAsync(3000)
      expect(batch).toHaveBeenCalledTimes(3)
      expect(batch.mock.calls[0]).toEqual([T, ['r1', 'r2', 'r3']])
      expect(single).not.toHaveBeenCalled()
      cancelled.add('r2')
      await vi.advanceTimersByTimeAsync(1000)
      expect(abortSpy).toHaveBeenCalledTimes(1)
      expect(abortSpy).toHaveBeenCalledWith('r2', expect.any(String))
      stops.forEach((stop) => stop())
      await vi.advanceTimersByTimeAsync(5000)
      expect(batch).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shouldCancel uses the monitor read when at most one poll old, a cancelled run is reported, otherwise reads as before', async () => {
    vi.useFakeTimers()
    try {
      const cancelled = new Set<string>()
      const { service, single } = setup(cancelled)
      const stop = service.startDurableCancellationMonitor({ tenantId: T, runId: 'r1', agentSessionRunId: 'agent-run-1' })
      const input = { tenantId: T } as any
      await service.shouldCancel(input, 'r1')
      expect(single).toHaveBeenCalledTimes(1) // before the first monitor read: as before
      await vi.advanceTimersByTimeAsync(1000)
      expect(await service.shouldCancel(input, 'r1')).toBe(false)
      expect(single).toHaveBeenCalledTimes(1) // answered from the monitor read
      cancelled.add('r1')
      await vi.advanceTimersByTimeAsync(1000)
      expect(await service.shouldCancel(input, 'r1')).toBe(true)
      expect(single).toHaveBeenCalledTimes(1)
      stop()
      expect(await service.shouldCancel(input, 'r1')).toBe(true) // no monitor: direct read
      expect(single).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shares the monitor between the services that parallel tool calls build, and stops each read as fast as before', async () => {
    vi.useFakeTimers()
    try {
      const cancelled = new Set<string>()
      const batch = vi.fn(async (_tenant: string, ids: readonly string[]) => new Set(ids.filter((id) => cancelled.has(id))))
      const runs = { isCancellationRequested: vi.fn(async () => false), cancellationRequestedRunIds: batch }
      const aborts = new BrokerRunAbortRegistry()
      const signals = ['r1', 'r2'].map((runId) => {
        const service = createService({}, runs, rolloutGate(), aborts, undefined, undefined, 1000) as any
        return { signal: aborts.register(runId), stop: service.startDurableCancellationMonitor({ tenantId: T, runId, agentSessionRunId: 'agent-run-1' }) }
      })
      await vi.advanceTimersByTimeAsync(2000)
      expect(batch.mock.calls.map((call) => call[1])).toEqual([['r1', 'r2'], ['r1', 'r2']])
      signals[0]!.stop() // the read that opened the monitor ends first
      cancelled.add('r2')
      await vi.advanceTimersByTimeAsync(1000)
      expect(signals.map(({ signal }) => signal.aborted)).toEqual([false, true])
      signals[1]!.stop()
      await vi.advanceTimersByTimeAsync(5000)
      expect(batch).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a run without an agent run id keeps its own monitor', async () => {
    vi.useFakeTimers()
    try {
      const { service, batch } = setup(new Set())
      const a = service.startDurableCancellationMonitor({ tenantId: T, runId: 'r1' })
      const b = service.startDurableCancellationMonitor({ tenantId: T, runId: 'r2' })
      await vi.advanceTimersByTimeAsync(1000)
      expect(batch).toHaveBeenCalledTimes(2)
      expect(batch.mock.calls.map((c) => c[1])).toEqual([['r1'], ['r2']])
      a(); b()
    } finally {
      vi.useRealTimers()
    }
  })
})
