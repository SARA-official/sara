import { describe, expect, it, vi } from 'vitest'
import { defaultSemanticConnectorAdapters } from '../adapters/SemanticConnectorAdapters'
import {
  EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH,
  hashCapabilityGraphValue,
  hashToolBrokerCapabilityGraph,
} from '../capabilities/CapabilityGraphContracts'
import {
  TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA,
  buildToolBrokerReplayVersionBundle,
  hashToolBrokerExecutionContract,
  hashToolBrokerNormalizedResult,
  hashToolBrokerReplayInput,
  hashToolBrokerRequest,
} from './HistoricalReplayContracts'
import { ToolBrokerHistoricalReplayService } from './ToolBrokerHistoricalReplayService'

const build = {
  service_version: '1.0.0',
  build_commit: 'a'.repeat(40),
  build_time: '2026-07-12T06:00:00.000Z',
  build_dirty: false,
  capability_registry_digest: 'b'.repeat(64),
  metadata_source: 'bundle_manifest' as const,
}

function queryDb(rows: Record<string, unknown>) {
  return {
    selectFrom(table: string) {
      const chain: any = {
        selectAll: () => chain,
        where: () => chain,
        executeTakeFirst: async () => rows[table] ?? null,
      }
      return chain
    },
  }
}

function fixture() {
  const adapter = defaultSemanticConnectorAdapters().find(
    (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
  )!
  const intent = {
    operation: 'read',
    provider: 'moco',
    entity: 'invoice',
    mode: 'latest_n',
    count: 2,
    result_level: 'preview',
  }
  const context = {
    connection_ref: 'connection-1',
    source_mode: 'live' as const,
    fetched_at: '2026-07-12T06:00:01.000Z',
    freshness_status: 'fresh' as const,
    source_updated_at: null,
    request_ref: 'trace-1',
  }
  const records = [
    { id: 1, identifier: 'AR-1', date: '2026-07-01', api_key: 'forbidden' },
    { id: 2, identifier: 'AR-2', date: '2026-07-02' },
  ]
  const expected = adapter.normalize(records, intent, context)
  const replayInput = adapter.captureReplayInput!(records, intent, context, 'live')
  const request = adapter.buildRequest(intent)
  const graph = {
    schema: 'sara.toolbroker.capability-graph.v1' as const,
    nodes: [],
    edges: [],
  }
  const modelManifest = { schema: 'sara.toolbroker.model-manifest.v1', capabilities: [] }
  const snapshotId = '11111111-1111-4111-8111-111111111111'
  const reference = {
    id: snapshotId,
    schema: 'sara.toolbroker.capability-graph.v1' as const,
    graph_hash: hashToolBrokerCapabilityGraph(graph),
    manifest_hash: hashCapabilityGraphValue(modelManifest),
    source_fingerprint: 'c'.repeat(64),
    generated_at: '2026-07-12T06:00:00.000Z',
  }
  const policy = { decision: 'read_allowed', mutation_allowed: false }
  const executionSnapshot = {
    schema: TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA,
    capability_graph: reference,
    capability_card: {
      id: adapter.capability_card.id,
      version: adapter.capability_card.version,
      schema: adapter.capability_card.schema,
    },
    adapter_manifest: {
      adapter_id: adapter.adapter_id,
      adapter_version: adapter.adapter_version,
      manifest_version: adapter.adapter_manifest.manifest.adapter.manifest_version,
      manifest_hash: adapter.adapter_manifest.manifest_hash,
      replay_executor_key: adapter.adapter_manifest.manifest.adapter.replay_executor_key,
    },
    normalized_schema_version: adapter.capability_card.normalized_schema_version,
    target: {
      connection_id: 'connection-1',
      resource_id: 'resource-1',
      resource_key: 'invoices',
    },
    request: {
      method: request.method,
      path: request.path,
      query_keys: Object.keys(request.query).sort(),
      query_hash: hashToolBrokerRequest(request),
    },
    input_versions_hash: 'd'.repeat(64),
    runtime_build: build,
    agent_runtime: {
      agent_session_run_id: null,
      agent_loop_version: null,
      execution_mode: null,
      model_id: null,
      policy_id: null,
      prompt_hash: null,
      tool_scope_hash: null,
      provenance_status: 'not_applicable' as const,
    },
  }
  const plan = {
    operation: 'read',
    provider: 'moco',
    adapter_id: adapter.adapter_id,
    adapter_version: adapter.adapter_version,
    request: {
      method: request.method,
      path: request.path,
      query_keys: Object.keys(request.query).sort(),
    },
    result_level: 'preview',
  }
  const result = {
    broker_run_id: 'run-1',
    trace_id: 'trace-1',
    capability: {
      id: adapter.capability_card.id,
      version: adapter.capability_card.version,
      adapter_id: adapter.adapter_id,
      adapter_version: adapter.adapter_version,
    },
    result: expected,
    suggested_sources: [],
  }
  const versionBundle = buildToolBrokerReplayVersionBundle({
    execution_snapshot: executionSnapshot,
    policy_decision: policy,
  })
  const run = {
    id: 'run-1',
    status: 'completed',
    capability_graph_snapshot_id: snapshotId,
    adapter_key: adapter.adapter_id,
    adapter_version: adapter.adapter_version,
    normalized_schema_version: adapter.capability_card.normalized_schema_version,
    execution_snapshot_json: executionSnapshot,
    intent_json: intent,
    plan_json: plan,
    policy_decision_json: policy,
    result_json: result,
  }
  const artifact = {
    schema_version: 'sara.toolbroker.historical-replay-artifact.v1',
    capability_graph_snapshot_id: snapshotId,
    adapter_manifest_hash: adapter.adapter_manifest.manifest_hash,
    execution_contract_hash: hashToolBrokerExecutionContract({
      execution_snapshot: executionSnapshot,
      intent,
      plan,
      policy_decision: policy,
    }),
    replay_input_schema_version: replayInput.schema,
    replay_input_json: replayInput,
    replay_input_hash: hashToolBrokerReplayInput(replayInput),
    normalization_output_hash: hashToolBrokerNormalizedResult({ ...expected }),
    expected_artifact_schema_version: adapter.capability_card.normalized_schema_version,
    expected_artifact_json: expected,
    expected_artifact_hash: hashToolBrokerNormalizedResult({ ...expected }),
    persisted_result_hash: hashToolBrokerNormalizedResult(result),
    version_bundle_json: versionBundle,
    version_bundle_hash: hashCapabilityGraphValue(versionBundle),
    redaction_state: 'adapter_allowlisted_projection',
    replay_mode: 'historical_contract_and_artifact_verification',
  }
  const snapshot = {
    reference,
    graph,
    manifest: modelManifest,
    materialization: { state: 'complete' as const },
    input_versions: {},
    snapshot: {
      adapter_manifests: [adapter.adapter_manifest],
      connector_catalog: [
        {
          id: 'connection-1',
          display_name: 'MOCO',
          base_host: 'tenant.mocoapp.com',
          status: 'connected',
          resources: [
            {
              id: 'resource-1',
              resource_key: 'invoices',
              display_name: 'Invoices',
              source_type: 'openapi',
              operations: [{ method: 'GET', path: '/invoices', operation_id: 'listInvoices' }],
            },
          ],
        },
      ],
    },
  }
  return { adapter, artifact, run, snapshot }
}

describe('ToolBrokerHistoricalReplayService', () => {
  it('reruns the exact historical normalizer without provider or mutable catalog access', async () => {
    const { artifact, run, snapshot } = fixture()
    const snapshots = { getSnapshotById: vi.fn(async () => snapshot) }
    const service = new ToolBrokerHistoricalReplayService(
      queryDb({
        tool_broker_run: run,
        tool_broker_run_replay_artifact: artifact,
      }) as any,
      defaultSemanticConnectorAdapters(),
      snapshots as any,
      () => build
    )

    await expect(service.replay('tenant-1', 'run-1')).resolves.toMatchObject({
      status: 'passed',
      code: 'EXACT_CONTRACT_REPLAY_PASSED',
      network_access: 'forbidden',
      mutable_catalog_access: 'forbidden',
      provider_requery: 'forbidden',
      checks: {
        capability_graph: true,
        adapter_manifest: true,
        adapter_executor: true,
        request_contract: true,
        execution_contract: true,
        normalization_replay: true,
        normalized_result: true,
      },
    })
    expect(snapshots.getSnapshotById).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(artifact.replay_input_json)).not.toContain('forbidden')
  })

  it('reports a snapshot whose graph rows are not written yet as not materialised, not as drift', async () => {
    const { artifact, run, snapshot } = fixture()
    // The base fixture's graph is empty, so its reference already names the empty graph and the
    // window would be invisible. This run pins a reference to a graph WITH content — the shape the
    // defect actually has — and then reads back no rows at all, which is what a second process gets
    // inside the deferred-write window.
    const populatedGraph = {
      schema: snapshot.graph.schema,
      nodes: [{ key: 'tool:connected_system_read', type: 'tool' as const, version: null, attributes: {} }],
      edges: [],
    }
    const reference = {
      ...snapshot.reference,
      graph_hash: hashToolBrokerCapabilityGraph(populatedGraph),
    }
    const unmaterialised = {
      ...snapshot,
      reference,
      graph: { schema: snapshot.graph.schema, nodes: [], edges: [] },
      materialization: {
        state: 'incomplete' as const,
        reason: 'graph_rows_not_materialized' as const,
        expected_graph_hash: reference.graph_hash,
        observed_graph_hash: EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH,
        observed_node_count: 0,
        observed_edge_count: 0,
      },
    }
    const pinnedRun = {
      ...run,
      execution_snapshot_json: { ...run.execution_snapshot_json, capability_graph: reference },
    }
    const service = new ToolBrokerHistoricalReplayService(
      queryDb({
        tool_broker_run: pinnedRun,
        tool_broker_run_replay_artifact: artifact,
      }) as any,
      defaultSemanticConnectorAdapters(),
      { getSnapshotById: vi.fn(async () => unmaterialised) } as any,
      () => build
    )

    const report = await service.replay('tenant-1', 'run-1')
    // `unavailable`, not `failed`: nothing diverged, the write had not landed. Reporting this as
    // REPLAY_CONTRACT_MISMATCH tells an operator the persisted graph no longer matches its
    // reference, which is a claim about drift that never happened.
    expect(report.code).toBe('CAPABILITY_SNAPSHOT_NOT_MATERIALIZED')
    expect(report.code).not.toBe('REPLAY_CONTRACT_MISMATCH')
    expect(report.status).toBe('unavailable')
    expect(report.checks.capability_graph).toBe(false)
    expect(report.message).toContain('has not been written yet')
    expect(report.capability_graph_snapshot_id).toBe(pinnedRun.capability_graph_snapshot_id)
  })

  it('reports the missing historical build executor instead of claiming exact replay', async () => {
    const { artifact, run, snapshot } = fixture()
    const service = new ToolBrokerHistoricalReplayService(
      queryDb({
        tool_broker_run: run,
        tool_broker_run_replay_artifact: artifact,
      }) as any,
      defaultSemanticConnectorAdapters(),
      { getSnapshotById: vi.fn(async () => snapshot) } as any,
      () => ({ ...build, build_commit: 'e'.repeat(40) })
    )

    await expect(service.replay('tenant-1', 'run-1')).resolves.toMatchObject({
      status: 'unavailable',
      code: 'BUILD_EXECUTOR_UNAVAILABLE',
      checks: { capability_graph: true, adapter_manifest: true },
    })
  })
})
