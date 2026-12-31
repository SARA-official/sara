import type { ToolBrokerCapabilitySnapshotReference } from '../capabilities/CapabilityGraphContracts'
import { hashCapabilityGraphValue } from '../capabilities/CapabilityGraphContracts'
import type { ToolBrokerAdapterReplayInputV1 } from '../adapters/AdapterManifest'

export const TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA =
  'sara.toolbroker.execution-snapshot.v2' as const
export const TOOL_BROKER_REPLAY_ARTIFACT_SCHEMA =
  'sara.toolbroker.historical-replay-artifact.v1' as const
export const TOOL_BROKER_HISTORICAL_REPLAY_REPORT_SCHEMA =
  'sara.toolbroker.historical-replay-report.v1' as const

export interface ToolBrokerExecutionSnapshotV2 {
  schema: typeof TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA
  capability_graph: ToolBrokerCapabilitySnapshotReference
  capability_card: {
    id: string
    version: string
    schema: string
  }
  adapter_manifest: {
    adapter_id: string
    adapter_version: string
    manifest_version: string
    manifest_hash: string
    replay_executor_key: string
  }
  normalized_schema_version: string
  target: {
    connection_id: string
    resource_id: string
    resource_key: string
  }
  request: {
    method: 'GET'
    path: string
    query_keys: string[]
    query_hash: string
  }
  input_versions_hash: string
  runtime_build: {
    service_version: string
    build_commit: string
    build_time: string | null
    build_dirty: boolean | null
    capability_registry_digest: string | null
    metadata_source: 'bundle_manifest' | 'environment' | 'unknown'
  }
  agent_runtime: {
    agent_session_run_id: string | null
    agent_loop_version: string | null
    execution_mode: string | null
    model_id: string | null
    policy_id: string | null
    prompt_hash: string | null
    tool_scope_hash: string | null
    provenance_status: 'pinned' | 'not_applicable' | 'unavailable'
  }
}

export interface ToolBrokerReplayArtifactV1 {
  schema: typeof TOOL_BROKER_REPLAY_ARTIFACT_SCHEMA
  capability_graph_snapshot_id: string
  adapter_manifest_hash: string
  execution_contract_hash: string
  replay_input: ToolBrokerAdapterReplayInputV1
  replay_input_hash: string
  normalization_output_hash: string
  expected_artifact_schema_version: string
  expected_artifact: Record<string, unknown>
  expected_artifact_hash: string
  persisted_result_hash: string
  version_bundle: Record<string, unknown>
  version_bundle_hash: string
  redaction_state: 'adapter_allowlisted_projection'
  replay_mode: 'historical_contract_and_artifact_verification'
}

export interface ToolBrokerHistoricalReplayReportV1 {
  schema: typeof TOOL_BROKER_HISTORICAL_REPLAY_REPORT_SCHEMA
  broker_run_id: string
  status: 'passed' | 'unavailable' | 'failed'
  code:
    | 'EXACT_CONTRACT_REPLAY_PASSED'
    | 'RUN_NOT_FOUND'
    | 'RUN_NOT_TERMINAL'
    | 'CAPABILITY_SNAPSHOT_NOT_PINNED'
    | 'CAPABILITY_SNAPSHOT_MISSING'
    /**
     * The pinned snapshot row exists but its graph rows have not been written yet. Distinct from
     * `REPLAY_CONTRACT_MISMATCH` on purpose: nothing has diverged, the write is still in flight, and
     * the same replay run a moment later will succeed. Reported as `unavailable`, not `failed`.
     */
    | 'CAPABILITY_SNAPSHOT_NOT_MATERIALIZED'
    | 'ADAPTER_MANIFEST_NOT_PINNED'
    | 'ADAPTER_MANIFEST_MISSING'
    | 'ADAPTER_EXECUTOR_UNAVAILABLE'
    | 'BUILD_EXECUTOR_UNAVAILABLE'
    | 'NORMALIZATION_INPUT_NOT_CAPTURED'
    | 'REPLAY_ARTIFACT_MISSING'
    | 'REPLAY_RESULT_UNAVAILABLE'
    | 'REPLAY_CONTRACT_MISMATCH'
    | 'NORMALIZATION_REPLAY_MISMATCH'
    | 'REPLAY_RESULT_MISMATCH'
  message: string
  network_access: 'forbidden'
  mutable_catalog_access: 'forbidden'
  provider_requery: 'forbidden'
  capability_graph_snapshot_id: string | null
  adapter_manifest_hash: string | null
  execution_contract_hash: string | null
  replay_input_hash: string | null
  normalization_output_hash: string | null
  normalized_result_hash: string | null
  checks: {
    capability_graph: boolean
    adapter_manifest: boolean
    adapter_executor: boolean
    request_contract: boolean
    execution_contract: boolean
    normalization_replay: boolean
    normalized_result: boolean
  }
}

export function hashToolBrokerRequest(input: {
  method: string
  path: string
  query: Record<string, unknown>
  mcp_arguments?: Record<string, unknown>
}): string {
  return hashCapabilityGraphValue(input)
}

export function hashToolBrokerExecutionContract(input: {
  execution_snapshot: ToolBrokerExecutionSnapshotV2
  intent: Record<string, unknown>
  plan: Record<string, unknown>
  policy_decision: Record<string, unknown>
}): string {
  return hashCapabilityGraphValue(input)
}

export function buildToolBrokerReplayVersionBundle(input: {
  execution_snapshot: ToolBrokerExecutionSnapshotV2
  policy_decision: Record<string, unknown>
}): Record<string, unknown> {
  return {
    schema: 'sara.toolbroker.historical-replay-version-bundle.v1',
    capability_graph: input.execution_snapshot.capability_graph,
    capability_card: input.execution_snapshot.capability_card,
    adapter_manifest: input.execution_snapshot.adapter_manifest,
    normalized_schema_version: input.execution_snapshot.normalized_schema_version,
    input_versions_hash: input.execution_snapshot.input_versions_hash,
    runtime_build: input.execution_snapshot.runtime_build,
    agent_runtime: input.execution_snapshot.agent_runtime,
    policy_decision_hash: hashCapabilityGraphValue(input.policy_decision),
  }
}

export function hashToolBrokerNormalizedResult(result: Record<string, unknown>): string {
  return hashCapabilityGraphValue(result)
}

export function hashToolBrokerReplayInput(input: ToolBrokerAdapterReplayInputV1): string {
  return hashCapabilityGraphValue(input)
}
