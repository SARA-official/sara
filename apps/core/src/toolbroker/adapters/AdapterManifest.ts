import { hashCapabilityGraphValue } from '../capabilities/CapabilityGraphContracts'
import type { ToolBrokerIntent, ToolBrokerNormalizationContext } from '../types'

export const TOOL_BROKER_ADAPTER_MANIFEST_SCHEMA = 'sara.toolbroker.adapter-manifest.v1' as const

export interface ToolBrokerAdapterManifestV1 {
  schema: typeof TOOL_BROKER_ADAPTER_MANIFEST_SCHEMA
  adapter: {
    id: string
    version: string
    manifest_version: string
    replay_executor_key: string
  }
  capability: {
    id: string
    version: string
    provider: string
    normalized_schema_version: string
  }
  semantic_contract: {
    operations: string[]
    entities: string[]
    modes: string[]
    result_levels: string[]
    count: { default: number; minimum: number; maximum: number }
  }
  resource_contract: {
    keys: string[]
    collection_paths: string[]
    read_method: 'GET' | 'MCP'
    detail_path_strategy: 'append_external_id' | 'path_parameter_or_append_external_id'
  }
  request_contract: {
    semantic_sort_field: string
    provider_sort: {
      field: string
      direction: 'asc' | 'desc'
      expression: string
    } | null
    mode_parameters: Record<string, Record<string, string | number | boolean>>
    query_parameter: string | null
  }
  normalization_contract: {
    projection_version: string
    canonical_fields: string[]
    text_limits: Record<string, number>
  }
  replay_contract: {
    mode: 'historical_contract_and_artifact_verification'
    provider_requery: 'forbidden'
    mutable_catalog_lookup: 'forbidden'
  }
}

export interface ToolBrokerAdapterManifestRecord {
  manifest: ToolBrokerAdapterManifestV1
  manifest_hash: string
}

export const TOOL_BROKER_ADAPTER_REPLAY_INPUT_SCHEMA =
  'sara.toolbroker.adapter-replay-input.v1' as const

export interface ToolBrokerAdapterReplayInputV1 {
  schema: typeof TOOL_BROKER_ADAPTER_REPLAY_INPUT_SCHEMA
  adapter_id: string
  adapter_version: string
  normalization_path: 'live' | 'synced'
  intent: ToolBrokerIntent
  context: ToolBrokerNormalizationContext
  examined_count: number
  records: Array<Record<string, unknown>>
}

interface AdapterCapabilityCardSource {
  id: string
  version: string
  provider: string
  operations: readonly string[]
  entities: readonly string[]
  modes: readonly string[]
  result_levels: readonly string[]
  normalized_schema_version: string
  adapter: {
    id: string
    version: string
    manifest_version: string
  }
}

function sortedUnique(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort()
}

export function createToolBrokerAdapterManifest(input: {
  card: AdapterCapabilityCardSource
  readMethod?: 'GET' | 'MCP'
  resourceKeys: readonly string[]
  collectionPaths: readonly string[]
  semanticSortField: string
  providerSort: {
    field: string
    direction: 'asc' | 'desc'
    expression: string
  } | null
  modeParameters: Record<string, Record<string, string | number | boolean>>
  queryParameter?: string | null
  detailPathStrategy?: 'append_external_id' | 'path_parameter_or_append_external_id'
  projectionVersion: string
  canonicalFields: readonly string[]
  textLimits?: Record<string, number>
  defaultCount?: number
  minimumCount?: number
  maximumCount?: number
}): ToolBrokerAdapterManifestRecord {
  const manifest: ToolBrokerAdapterManifestV1 = {
    schema: TOOL_BROKER_ADAPTER_MANIFEST_SCHEMA,
    adapter: {
      id: input.card.adapter.id,
      version: input.card.adapter.version,
      manifest_version: input.card.adapter.manifest_version,
      replay_executor_key: `${input.card.adapter.id}@${input.card.adapter.version}`,
    },
    capability: {
      id: input.card.id,
      version: input.card.version,
      provider: input.card.provider,
      normalized_schema_version: input.card.normalized_schema_version,
    },
    semantic_contract: {
      operations: sortedUnique(input.card.operations),
      entities: sortedUnique(input.card.entities),
      modes: sortedUnique(input.card.modes),
      result_levels: sortedUnique(input.card.result_levels),
      count: {
        default: input.defaultCount ?? 3,
        minimum: input.minimumCount ?? 1,
        maximum: input.maximumCount ?? 100,
      },
    },
    resource_contract: {
      keys: sortedUnique(input.resourceKeys),
      collection_paths: sortedUnique(input.collectionPaths),
      read_method: input.readMethod ?? 'GET',
      detail_path_strategy: input.detailPathStrategy ?? 'path_parameter_or_append_external_id',
    },
    request_contract: {
      semantic_sort_field: input.semanticSortField,
      provider_sort: input.providerSort,
      mode_parameters: input.modeParameters,
      query_parameter: input.queryParameter ?? null,
    },
    normalization_contract: {
      projection_version: input.projectionVersion,
      canonical_fields: sortedUnique(input.canonicalFields),
      text_limits: input.textLimits ?? {},
    },
    replay_contract: {
      mode: 'historical_contract_and_artifact_verification',
      provider_requery: 'forbidden',
      mutable_catalog_lookup: 'forbidden',
    },
  }

  return {
    manifest,
    manifest_hash: hashCapabilityGraphValue(manifest),
  }
}

export function hashToolBrokerAdapterManifest(manifest: ToolBrokerAdapterManifestV1): string {
  return hashCapabilityGraphValue(manifest)
}
