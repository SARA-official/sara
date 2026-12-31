import type { Kysely } from 'kysely'
import { getDatabase } from '../../config/database'
import { getRuntimeBuildMetadata } from '../../services/RuntimeInstanceHeartbeatService'
import { defaultSemanticConnectorAdapters } from '../adapters/SemanticConnectorAdapters'
import {
  TOOL_BROKER_ADAPTER_REPLAY_INPUT_SCHEMA,
  hashToolBrokerAdapterManifest,
  type ToolBrokerAdapterManifestRecord,
  type ToolBrokerAdapterReplayInputV1,
} from '../adapters/AdapterManifest'
import type { ProviderAdapter } from '../adapters/ProviderAdapter'
import {
  hashCapabilityGraphValue,
  hashToolBrokerCapabilityGraph,
} from '../capabilities/CapabilityGraphContracts'
import { CapabilityGraphSnapshotService } from '../capabilities/CapabilityGraphSnapshotService'
import type {
  ToolBrokerIntent,
  ToolBrokerPersistedCapabilitySnapshot,
  ToolBrokerResourceDescriptor,
} from '../types'
import {
  TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA,
  TOOL_BROKER_HISTORICAL_REPLAY_REPORT_SCHEMA,
  TOOL_BROKER_REPLAY_ARTIFACT_SCHEMA,
  buildToolBrokerReplayVersionBundle,
  hashToolBrokerExecutionContract,
  hashToolBrokerNormalizedResult,
  hashToolBrokerReplayInput,
  hashToolBrokerRequest,
  type ToolBrokerExecutionSnapshotV2,
  type ToolBrokerHistoricalReplayReportV1,
} from './HistoricalReplayContracts'

type AnyProviderAdapter = ProviderAdapter<any, any>

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function unavailable(
  brokerRunId: string,
  code: ToolBrokerHistoricalReplayReportV1['code'],
  message: string,
  input?: {
    snapshotId?: string | null
    manifestHash?: string | null
    executionContractHash?: string | null
    resultHash?: string | null
    replayInputHash?: string | null
    normalizationOutputHash?: string | null
    checks?: Partial<ToolBrokerHistoricalReplayReportV1['checks']>
  }
): ToolBrokerHistoricalReplayReportV1 {
  return {
    schema: TOOL_BROKER_HISTORICAL_REPLAY_REPORT_SCHEMA,
    broker_run_id: brokerRunId,
    status: code.endsWith('_MISMATCH') ? 'failed' : 'unavailable',
    code,
    message,
    network_access: 'forbidden',
    mutable_catalog_access: 'forbidden',
    provider_requery: 'forbidden',
    capability_graph_snapshot_id: input?.snapshotId ?? null,
    adapter_manifest_hash: input?.manifestHash ?? null,
    execution_contract_hash: input?.executionContractHash ?? null,
    replay_input_hash: input?.replayInputHash ?? null,
    normalization_output_hash: input?.normalizationOutputHash ?? null,
    normalized_result_hash: input?.resultHash ?? null,
    checks: {
      capability_graph: false,
      adapter_manifest: false,
      adapter_executor: false,
      request_contract: false,
      execution_contract: false,
      normalization_replay: false,
      normalized_result: false,
      ...(input?.checks ?? {}),
    },
  }
}

function parseExecutionSnapshot(value: unknown): ToolBrokerExecutionSnapshotV2 | null {
  if (!isRecord(value) || value.schema !== TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA) return null
  if (
    !isRecord(value.capability_graph) ||
    !isRecord(value.capability_card) ||
    !isRecord(value.adapter_manifest) ||
    !isRecord(value.target) ||
    !isRecord(value.request) ||
    !isRecord(value.runtime_build) ||
    !isRecord(value.agent_runtime)
  ) {
    return null
  }
  return value as unknown as ToolBrokerExecutionSnapshotV2
}

function pinnedManifest(
  snapshot: ToolBrokerPersistedCapabilitySnapshot,
  execution: ToolBrokerExecutionSnapshotV2
): ToolBrokerAdapterManifestRecord | null {
  return (
    snapshot.adapter_manifests?.find(
      (entry) =>
        entry.manifest.adapter.id === execution.adapter_manifest.adapter_id &&
        entry.manifest.adapter.version === execution.adapter_manifest.adapter_version &&
        entry.manifest.capability.id === execution.capability_card.id &&
        entry.manifest.capability.version === execution.capability_card.version
    ) ?? null
  )
}

function pinnedResource(
  snapshot: ToolBrokerPersistedCapabilitySnapshot,
  execution: ToolBrokerExecutionSnapshotV2
): ToolBrokerResourceDescriptor | null {
  const connection = snapshot.connector_catalog.find(
    (candidate) => candidate.id === execution.target.connection_id
  )
  const resource = connection?.resources.find(
    (candidate) =>
      candidate.id === execution.target.resource_id &&
      candidate.resource_key === execution.target.resource_key
  )
  if (!resource) return null
  return {
    id: resource.id,
    resource_key: resource.resource_key,
    display_name: resource.display_name,
    operations: resource.operations,
  }
}

export class ToolBrokerHistoricalReplayService {
  private readonly adapters: AnyProviderAdapter[]

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    adapters: AnyProviderAdapter[] = defaultSemanticConnectorAdapters(),
    private readonly snapshots: Pick<
      CapabilityGraphSnapshotService,
      'getSnapshotById'
    > = new CapabilityGraphSnapshotService(db),
    private readonly runtimeBuild = getRuntimeBuildMetadata
  ) {
    this.adapters = adapters
  }

  async replay(tenantId: string, brokerRunId: string): Promise<ToolBrokerHistoricalReplayReportV1> {
    const run = await (this.db as any)
      .selectFrom('tool_broker_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', brokerRunId)
      .executeTakeFirst()
    if (!run) return unavailable(brokerRunId, 'RUN_NOT_FOUND', 'Tool Broker run not found.')
    if (!run.capability_graph_snapshot_id) {
      return unavailable(
        brokerRunId,
        'CAPABILITY_SNAPSHOT_NOT_PINNED',
        'This legacy Broker run did not pin an immutable capability graph snapshot.'
      )
    }
    if (run.status !== 'completed' && run.status !== 'partial') {
      return unavailable(
        brokerRunId,
        'RUN_NOT_TERMINAL',
        'Only completed or partial Broker runs have a replayable result artifact.',
        { snapshotId: run.capability_graph_snapshot_id }
      )
    }

    const execution = parseExecutionSnapshot(run.execution_snapshot_json)
    if (!execution) {
      return unavailable(
        brokerRunId,
        'ADAPTER_MANIFEST_NOT_PINNED',
        'This Broker run does not contain the versioned execution snapshot required for exact contract replay.',
        { snapshotId: run.capability_graph_snapshot_id }
      )
    }

    const snapshot = await this.snapshots.getSnapshotById(
      tenantId,
      run.capability_graph_snapshot_id
    )
    if (!snapshot) {
      return unavailable(
        brokerRunId,
        'CAPABILITY_SNAPSHOT_MISSING',
        'The immutable capability graph snapshot pinned by this Broker run is unavailable.',
        { snapshotId: run.capability_graph_snapshot_id }
      )
    }

    // Asked before the hash comparison below, because to that comparison the two look identical
    // and they are not the same event. A snapshot row commits ahead of its graph rows; inside that
    // window the graph read back is empty and hashes to something the reference does not name.
    // Calling that a contract mismatch reports a drift that did not happen, and reports `failed`
    // for a state that resolves on its own a moment later.
    if (snapshot.materialization.state !== 'complete') {
      return unavailable(
        brokerRunId,
        'CAPABILITY_SNAPSHOT_NOT_MATERIALIZED',
        'The capability graph of the snapshot pinned by this run has not been written yet, so the run cannot be replayed against it right now.',
        { snapshotId: run.capability_graph_snapshot_id }
      )
    }

    const graphValid =
      snapshot.reference.id === execution.capability_graph.id &&
      snapshot.reference.graph_hash === execution.capability_graph.graph_hash &&
      snapshot.reference.manifest_hash === execution.capability_graph.manifest_hash &&
      hashToolBrokerCapabilityGraph(snapshot.graph) === snapshot.reference.graph_hash &&
      hashCapabilityGraphValue(snapshot.manifest) === snapshot.reference.manifest_hash
    if (!graphValid) {
      return unavailable(
        brokerRunId,
        'REPLAY_CONTRACT_MISMATCH',
        'The persisted capability graph no longer matches the immutable reference pinned by this run.',
        { snapshotId: run.capability_graph_snapshot_id }
      )
    }

    const manifest = pinnedManifest(snapshot.snapshot, execution)
    if (!manifest) {
      return unavailable(
        brokerRunId,
        'ADAPTER_MANIFEST_MISSING',
        'The immutable adapter manifest pinned by this run is unavailable in its capability snapshot.',
        { snapshotId: run.capability_graph_snapshot_id, checks: { capability_graph: true } }
      )
    }
    const manifestValid =
      manifest.manifest_hash === execution.adapter_manifest.manifest_hash &&
      hashToolBrokerAdapterManifest(manifest.manifest) === manifest.manifest_hash
    if (!manifestValid) {
      return unavailable(
        brokerRunId,
        'REPLAY_CONTRACT_MISMATCH',
        'The persisted adapter manifest does not match the hash pinned by this run.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: execution.adapter_manifest.manifest_hash,
          checks: { capability_graph: true },
        }
      )
    }

    const adapter = this.adapters.find(
      (candidate) =>
        candidate.adapter_id === execution.adapter_manifest.adapter_id &&
        candidate.adapter_version === execution.adapter_manifest.adapter_version
    )
    if (
      !adapter ||
      !adapter.replayNormalization ||
      adapter.adapter_manifest.manifest_hash !== manifest.manifest_hash
    ) {
      return unavailable(
        brokerRunId,
        'ADAPTER_EXECUTOR_UNAVAILABLE',
        'The exact adapter executor version required by this historical run is not available.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          checks: { capability_graph: true, adapter_manifest: true },
        }
      )
    }

    const activeBuild = this.runtimeBuild()
    const historicalBuild = execution.runtime_build
    if (
      historicalBuild.metadata_source !== 'bundle_manifest' ||
      historicalBuild.build_dirty !== false ||
      activeBuild.metadata_source !== 'bundle_manifest' ||
      activeBuild.build_dirty !== false ||
      activeBuild.build_commit !== historicalBuild.build_commit ||
      activeBuild.build_time !== historicalBuild.build_time ||
      activeBuild.capability_registry_digest !== historicalBuild.capability_registry_digest
    ) {
      return unavailable(
        brokerRunId,
        'BUILD_EXECUTOR_UNAVAILABLE',
        'The immutable runtime build that executed this historical adapter is not active, so exact normalization replay is unavailable.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          checks: { capability_graph: true, adapter_manifest: true },
        }
      )
    }

    const resource = pinnedResource(snapshot.snapshot, execution)
    if (!resource) {
      return unavailable(
        brokerRunId,
        'REPLAY_CONTRACT_MISMATCH',
        'The pinned resource descriptor is absent from the immutable capability snapshot.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          checks: { capability_graph: true, adapter_manifest: true, adapter_executor: true },
        }
      )
    }

    let request
    try {
      const intent = adapter.validateIntent(run.intent_json as ToolBrokerIntent)
      request = adapter.buildRequestForResource
        ? adapter.buildRequestForResource(intent, resource)
        : adapter.buildRequest(intent)
    } catch {
      return unavailable(
        brokerRunId,
        'REPLAY_CONTRACT_MISMATCH',
        'The pinned adapter could not reconstruct the historical request contract.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          checks: { capability_graph: true, adapter_manifest: true, adapter_executor: true },
        }
      )
    }

    const requestValid =
      request.method === execution.request.method &&
      request.path === execution.request.path &&
      hashToolBrokerRequest(request) === execution.request.query_hash &&
      JSON.stringify(Object.keys(request.query).sort()) ===
        JSON.stringify([...execution.request.query_keys].sort())
    if (!requestValid) {
      return unavailable(
        brokerRunId,
        'REPLAY_CONTRACT_MISMATCH',
        'The exact adapter version did not reconstruct the request contract pinned by this run.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          checks: { capability_graph: true, adapter_manifest: true, adapter_executor: true },
        }
      )
    }

    const artifact = await (this.db as any)
      .selectFrom('tool_broker_run_replay_artifact')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('broker_run_id', '=', brokerRunId)
      .executeTakeFirst()
    if (!artifact || artifact.schema_version !== TOOL_BROKER_REPLAY_ARTIFACT_SCHEMA) {
      return unavailable(
        brokerRunId,
        'REPLAY_ARTIFACT_MISSING',
        'This Broker run has no append-only historical replay artifact.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
          },
        }
      )
    }
    if (
      artifact.replay_input_schema_version !== TOOL_BROKER_ADAPTER_REPLAY_INPUT_SCHEMA ||
      !isRecord(artifact.replay_input_json) ||
      !isRecord(artifact.expected_artifact_json) ||
      !isRecord(artifact.version_bundle_json) ||
      artifact.redaction_state !== 'adapter_allowlisted_projection'
    ) {
      return unavailable(
        brokerRunId,
        'NORMALIZATION_INPUT_NOT_CAPTURED',
        'The historical run does not contain a valid allowlisted normalization replay input.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
          },
        }
      )
    }
    if (!isRecord(run.result_json)) {
      return unavailable(
        brokerRunId,
        'REPLAY_RESULT_UNAVAILABLE',
        'The historical Broker run has no persisted normalized result artifact.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          executionContractHash: artifact.execution_contract_hash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
          },
        }
      )
    }

    const executionContractHash = hashToolBrokerExecutionContract({
      execution_snapshot: execution,
      intent: run.intent_json,
      plan: run.plan_json,
      policy_decision: run.policy_decision_json,
    })
    if (
      artifact.capability_graph_snapshot_id !== run.capability_graph_snapshot_id ||
      artifact.adapter_manifest_hash !== manifest.manifest_hash ||
      artifact.execution_contract_hash !== executionContractHash
    ) {
      return unavailable(
        brokerRunId,
        'REPLAY_CONTRACT_MISMATCH',
        'The persisted execution contract does not match its append-only replay artifact.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          executionContractHash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
          },
        }
      )
    }

    const replayInput = artifact.replay_input_json as ToolBrokerAdapterReplayInputV1
    const replayInputHash = hashToolBrokerReplayInput(replayInput)
    const expectedArtifactHash = hashToolBrokerNormalizedResult(artifact.expected_artifact_json)
    const expectedVersionBundle = buildToolBrokerReplayVersionBundle({
      execution_snapshot: execution,
      policy_decision: run.policy_decision_json,
    })
    const versionBundleHash = hashCapabilityGraphValue(artifact.version_bundle_json)
    if (
      replayInputHash !== artifact.replay_input_hash ||
      expectedArtifactHash !== artifact.expected_artifact_hash ||
      versionBundleHash !== artifact.version_bundle_hash ||
      versionBundleHash !== hashCapabilityGraphValue(expectedVersionBundle)
    ) {
      return unavailable(
        brokerRunId,
        'REPLAY_CONTRACT_MISMATCH',
        'The immutable replay input, expected artifact, or version bundle failed integrity verification.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          executionContractHash,
          replayInputHash,
          normalizationOutputHash: artifact.normalization_output_hash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
            execution_contract: true,
          },
        }
      )
    }

    let replayedNormalization: Record<string, unknown>
    try {
      replayedNormalization = adapter.replayNormalization(replayInput) as unknown as Record<
        string,
        unknown
      >
    } catch {
      return unavailable(
        brokerRunId,
        'NORMALIZATION_REPLAY_MISMATCH',
        'The exact adapter executor could not rerun the captured normalization input.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          executionContractHash,
          replayInputHash,
          normalizationOutputHash: artifact.normalization_output_hash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
            execution_contract: true,
          },
        }
      )
    }
    const normalizationOutputHash = hashToolBrokerNormalizedResult(replayedNormalization)
    if (
      normalizationOutputHash !== artifact.normalization_output_hash ||
      normalizationOutputHash !== expectedArtifactHash
    ) {
      return unavailable(
        brokerRunId,
        'NORMALIZATION_REPLAY_MISMATCH',
        'The historical adapter replay produced a different normalized artifact.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          executionContractHash,
          replayInputHash,
          normalizationOutputHash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
            execution_contract: true,
          },
        }
      )
    }

    const resultHash = hashToolBrokerNormalizedResult(run.result_json)
    if (artifact.persisted_result_hash !== resultHash) {
      return unavailable(
        brokerRunId,
        'REPLAY_RESULT_MISMATCH',
        'The persisted normalized result does not match its append-only replay artifact.',
        {
          snapshotId: run.capability_graph_snapshot_id,
          manifestHash: manifest.manifest_hash,
          executionContractHash,
          replayInputHash,
          normalizationOutputHash,
          resultHash,
          checks: {
            capability_graph: true,
            adapter_manifest: true,
            adapter_executor: true,
            request_contract: true,
            execution_contract: true,
            normalization_replay: true,
          },
        }
      )
    }

    return {
      schema: TOOL_BROKER_HISTORICAL_REPLAY_REPORT_SCHEMA,
      broker_run_id: brokerRunId,
      status: 'passed',
      code: 'EXACT_CONTRACT_REPLAY_PASSED',
      message:
        'The historical production execution contract and normalized result were reproduced from immutable provenance without provider or mutable catalog access.',
      network_access: 'forbidden',
      mutable_catalog_access: 'forbidden',
      provider_requery: 'forbidden',
      capability_graph_snapshot_id: run.capability_graph_snapshot_id,
      adapter_manifest_hash: manifest.manifest_hash,
      execution_contract_hash: executionContractHash,
      replay_input_hash: replayInputHash,
      normalization_output_hash: normalizationOutputHash,
      normalized_result_hash: resultHash,
      checks: {
        capability_graph: true,
        adapter_manifest: true,
        adapter_executor: true,
        request_contract: true,
        execution_contract: true,
        normalization_replay: true,
        normalized_result: true,
      },
    }
  }
}
