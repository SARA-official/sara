import type {
  ToolBrokerIntent,
  ToolBrokerCapabilityCard,
  ToolBrokerConnectionDescriptor,
  ToolBrokerNormalizationContext,
  ToolBrokerProviderRequest,
  ToolBrokerReadResult,
  ToolBrokerResourceDescriptor,
} from '../types'
import type { ConnectorRecord, ConnectorRecordQueryInput } from '../../connectors/contracts'
import type {
  ToolBrokerAdapterManifestRecord,
  ToolBrokerAdapterReplayInputV1,
} from './AdapterManifest'

export interface ProviderAdapter<TIntent extends ToolBrokerIntent, TRecord> {
  readonly provider: TIntent['provider']
  readonly adapter_id: string
  readonly adapter_version: string
  readonly capability_card: ToolBrokerCapabilityCard
  readonly adapter_manifest: ToolBrokerAdapterManifestRecord

  matchesConnection(connection: ToolBrokerConnectionDescriptor): boolean

  matchesResource(resource: ToolBrokerResourceDescriptor): boolean

  canHandle(intent: ToolBrokerIntent): intent is TIntent

  validateIntent(intent: ToolBrokerIntent): TIntent

  buildRequest(intent: TIntent): ToolBrokerProviderRequest

  buildRequestForResource?(
    intent: TIntent,
    resource: ToolBrokerResourceDescriptor
  ): ToolBrokerProviderRequest

  normalize(
    response: unknown,
    intent: TIntent,
    context: ToolBrokerNormalizationContext
  ): ToolBrokerReadResult<TRecord>

  /**
   * True when the provider request for this intent carries a filter the synced record store
   * cannot express (a period, an exact id). The Broker then reads the provider, not the copy.
   */
  requiresProviderRead?(intent: TIntent): boolean

  /**
   * Request parameters that carry the ordering of a list read. When the declared-parameter guard
   * drops one of them, the provider did not order the read and the result must not claim it did.
   */
  readonly providerOrderParameters?: readonly string[]

  /** Optional normalized read path for activated/synced uConnector records. */
  buildRecordQuery?(intent: TIntent): ConnectorRecordQueryInput

  normalizeRecords?(
    records: ConnectorRecord[],
    intent: TIntent,
    context: ToolBrokerNormalizationContext
  ): ToolBrokerReadResult<TRecord>

  captureReplayInput?(
    records: unknown[],
    intent: TIntent,
    context: ToolBrokerNormalizationContext,
    normalizationPath: 'live' | 'synced'
  ): ToolBrokerAdapterReplayInputV1

  replayNormalization?(input: ToolBrokerAdapterReplayInputV1): ToolBrokerReadResult<TRecord>
}
