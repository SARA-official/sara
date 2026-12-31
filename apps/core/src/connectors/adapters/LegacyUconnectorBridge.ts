import type { Kysely } from 'kysely'
import { getDatabase } from '../../config/database'
import { UniversalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import type {
  UconnectorConnection,
  UconnectorRecord,
  UconnectorResource,
} from '../../services/uconnector/types'
import type {
  ConnectorConnection,
  ConnectorGateway,
  ConnectorRecord,
  ConnectorRecordPage,
  ConnectorResource,
} from '../contracts'

type LegacyReadService = Pick<
  UniversalConnectorService,
  | 'listConnections'
  | 'listResources'
  | 'getResourceActivation'
  | 'ensureResourceFreshForToolRead'
  | 'queryRecords'
  | 'executeReadOperation'
>
type EnsureFreshForToolRead = NonNullable<ConnectorGateway['ensureResourceFreshForToolRead']>
type QueryRecords = NonNullable<ConnectorGateway['queryRecords']>

/** Transitional adapter that keeps the existing uConnector service as the read owner. */
export class LegacyUconnectorBridge implements ConnectorGateway {
  private readonly legacy: LegacyReadService

  constructor(
    db: Kysely<any> = getDatabase() as any,
    legacy: LegacyReadService = new UniversalConnectorService(db)
  ) {
    this.legacy = legacy
  }

  async listConnections(tenantId: string): Promise<ConnectorConnection[]> {
    const connections = await this.legacy.listConnections(tenantId)
    return connections.map((connection) => this.mapConnection(connection))
  }

  async listResources(tenantId: string, connectionId: string): Promise<ConnectorResource[]> {
    const resources = await this.legacy.listResources(tenantId, connectionId)
    return resources.map((resource) => this.mapResource(resource))
  }

  getResourceActivation(tenantId: string, connectionId: string, resourceKey: string) {
    return this.legacy.getResourceActivation(tenantId, connectionId, resourceKey)
  }

  async ensureResourceFreshForToolRead(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    input?: Parameters<EnsureFreshForToolRead>[4]
  ) {
    return this.legacy.ensureResourceFreshForToolRead(
      tenantId,
      actorId,
      connectionId,
      resourceKey,
      input
    )
  }

  async queryRecords(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input?: Parameters<QueryRecords>[3]
  ): Promise<ConnectorRecordPage> {
    const page = await this.legacy.queryRecords(tenantId, connectionId, resourceKey, input)
    return {
      records: page.records.map((record) => this.mapRecord(record)),
      page_info: {
        has_more: page.page_info.has_more,
        next_offset: page.page_info.next_offset,
        negative_claim_allowed: page.page_info.negative_claim_allowed,
      },
      coverage: page.coverage,
    }
  }

  executeReadOperation(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: Parameters<ConnectorGateway['executeReadOperation']>[3]
  ) {
    return this.legacy.executeReadOperation(tenantId, connectionId, resourceKey, input)
  }

  private mapConnection(connection: UconnectorConnection): ConnectorConnection {
    // These fields are added by the canonical account/revision join. Older callers and injected
    // legacy fakes may not provide them, so carry them through without inventing defaults.
    const canonical = connection as UconnectorConnection &
      Partial<
        Pick<
          ConnectorConnection,
          | 'canonical_account_id'
          | 'connector_key'
          | 'connector_definition_revision_id'
          | 'connector_definition_hash'
          | 'config_revision'
        >
      >
    return {
      id: connection.id,
      tenant_id: connection.tenant_id,
      display_name: connection.display_name,
      base_url: connection.base_url,
      ...(connection.mcp_url ? { mcp_url: connection.mcp_url, auth_mode: connection.auth_mode,
        read_access: connection.read_access } : {}),
      status: connection.status,
      overall_status: connection.overall_status,
      credential_api_key_id: connection.credential_api_key_id,
      credential_revision: connection.credential_revision,
      metadata_json: connection.metadata_json,
      canonical_account_id: canonical.canonical_account_id,
      connector_key: canonical.connector_key,
      connector_definition_revision_id: canonical.connector_definition_revision_id,
      connector_definition_hash: canonical.connector_definition_hash,
      config_revision: canonical.config_revision,
    }
  }

  private mapResource(resource: UconnectorResource): ConnectorResource {
    return {
      id: resource.id,
      tenant_id: resource.tenant_id,
      connection_id: resource.connection_id,
      resource_key: resource.resource_key,
      display_name: resource.display_name,
      ...(resource.source_type === 'mcp' ? { source_type: resource.source_type } : {}),
      operations_json: resource.operations_json.map((operation) => ({
        method: operation.method,
        path: operation.path,
        operation_id: operation.operation_id,
        summary: operation.summary,
        schema_json: operation.schema_json,
        ...(resource.source_type === 'mcp' ? { effect_assessment: operation.effect_assessment } : {}),
      })),
    }
  }

  private mapRecord(record: UconnectorRecord): ConnectorRecord {
    return {
      external_id: record.external_id,
      display_name: record.display_name,
      payload_json: record.payload_json,
    }
  }
}
