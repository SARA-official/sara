import type { Kysely } from 'kysely'
import type {
  ConnectorDefinitionBindingAuthority,
  ConnectorDefinitionBindingV1,
} from '../../connectors/ConnectorDefinitionCompiler'
import { getDatabase } from '../../config/database'
import { CONNECTOR_READ_ACCESS_DISABLED_REASON } from '../../connectors/contracts'
import { PreparedEmailIntelligenceService } from '../../services/prepared-metadata/PreparedEmailIntelligenceService'
import { PreparedSourceChainService } from '../../services/prepared-metadata/PreparedSourceChainService'
import { EmailRetrievalGatewayService } from '../../services/retrieval/EmailRetrievalGatewayService'
import { searchService, type SearchService } from '../../services/SearchService'
import {
  isUconnectorConnectionUsable,
  UniversalConnectorService,
  type UconnectorResourceStructure,
  type UconnectorResourceStructureByConnection,
} from '../../services/uconnector/UniversalConnectorService'
import type {
  UconnectorActivationSummary,
  UconnectorConnection,
  UconnectorResource,
} from '../../services/uconnector/types'
import { defaultToolBrokerCapabilityAdapters } from '../adapters/MocoInvoiceAdapter'
import { approvedMcpResourceOperation, mcpReadAdapter } from '../adapters/McpReadAdapter'
import {
  getCaseResearchReadiness,
  getMemoryFirewallReadiness,
  getToolBrokerBriefReadiness,
} from '../runtime'
import {
  buildCaseResearchCapability,
  buildAtomicContextReadCapability,
  buildMemoryFirewallCapability,
  buildOpportunityResearchCapability,
  buildPublicWebResearchCapability,
  buildTaskRetrievalCapability,
  buildDocumentRetrievalCapability,
  buildAssetTextReadCapability,
  buildDocumentCompareCapability,
  buildNoteRetrievalCapability,
  buildWorkspaceReadCapability,
  buildToolBrokerBriefCapability,
  buildEvidenceResearchCapability,
  internalToolBrokerCapabilityRefs,
} from './InternalCapabilityCards'
import { governedUconnectorWriteCapabilityCard, connectorDealStatusUpdateCard, pipedriveDealStatusUpdateOperation } from './GovernedWriteCapabilityCard'
import { ConnectorDefinitionRepository } from '../../connectors/ConnectorDefinitionRepository'
import { parseConnectorDefinition, PIPEDRIVE_DEAL_DISCUSSION_COMPOSITION, PIPEDRIVE_ASSIGNED_ACTIVITIES_COMPOSITION, PIPEDRIVE_OWNED_DEALS_COMPOSITION } from '../../connectors/ConnectorDefinitionCompiler'
import type { ProviderAdapter } from '../adapters/ProviderAdapter'
import { hashToolBrokerAdapterManifest } from '../adapters/AdapterManifest'
import { hashCapabilityGraphValue } from './CapabilityGraphContracts'
import {
  defaultToolBrokerInternalCapabilityExecutors,
  type ToolBrokerInternalCapabilityExecutor,
} from '../internal/InternalCapabilityExecutors'
import {
  ToolBrokerRolloutService,
  toolBrokerRolloutUnavailableReason,
} from '../rollout/ToolBrokerRolloutService'
import { getToolBrokerCapabilityOwner } from '../governance/CapabilityOwnershipRegistry'
import {
  EVIDENCE_RESEARCH_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CAPABILITY_VERSION,
} from '../../workplanner/EvidenceResearchPlanBuilder'
import type { ToolBrokerEffectiveRollout } from '../rollout/types'
import { buildYouTubeCapability } from '../../youtube/capability'
import type {
  ToolBrokerCapabilityAvailability,
  ToolBrokerCapabilitySnapshot,
  ToolBrokerConnectionDescriptor,
  ToolBrokerConnectorCatalogConnection,
  ToolBrokerIntent,
  ToolBrokerResourceDescriptor,
  ToolBrokerReadinessDisclosure,
} from '../types'

type AnyProviderAdapter = ProviderAdapter<ToolBrokerIntent, unknown>

type CoverageSnapshot = {
  cached_record_count: number
  latest_sync_status: string | null
  latest_sync_completed_at: string | null
}

type CoverageLoader = (
  tenantId: string,
  connectionId: string,
  resourceKey: string
) => Promise<CoverageSnapshot>

type EmailIntelligenceCoverageLoader = Pick<PreparedEmailIntelligenceService, 'getCoverageSnapshot'>

type SourceChainCoverageLoader = Pick<PreparedSourceChainService, 'getCoverageSnapshot'>

type EmailRetrievalCoverageLoader = Pick<EmailRetrievalGatewayService, 'getCoverageSnapshot'>

type CaseResearchReadinessLoader = typeof getCaseResearchReadiness
type MemoryFirewallReadinessLoader = typeof getMemoryFirewallReadiness
type ToolBrokerBriefReadinessLoader = typeof getToolBrokerBriefReadiness
type RolloutLoader = Pick<ToolBrokerRolloutService, 'getEffectiveRollouts'>
export type PublicWebSearchReadinessPort = Pick<SearchService, 'getProviderReadiness'>

export type CapabilityGraphConnectorResourceReader = (scope: {
  db: Kysely<any>
  tenantId: string
  connectionIds: readonly string[]
  cacheRevision?: string
}) => Promise<UconnectorResourceStructureByConnection | undefined>

export interface CapabilityGraphConnectorPort {
  listConnections(tenantId: string): Promise<UconnectorConnection[]>
  listResources(tenantId: string, connectionId: string): Promise<UconnectorResource[]>
  listResourceStructures?(
    tenantId: string, connectionIds: readonly string[]
  ): Promise<UconnectorResourceStructureByConnection>
  listActivationSummaries(
    tenantId: string,
    connectionId: string
  ): Promise<UconnectorActivationSummary[]>
}

interface ConnectorCapabilityBindingEvidence {
  credential_revision: number
  credential_verified_revision: number
  credential_verified_at: string
  credential_stale_at: string | null
  canonical_account_id: string | null
  connector_key: string | null
  connector_definition_revision_id: string | null
  connector_definition_hash: string | null
  config_revision: number | null
  adapter_manifest_version: string
  adapter_manifest_hash: string
  normalized_schema_version: string
  resource_schema_hash: string
}

type CapabilityWithBindingEvidence = Omit<ToolBrokerCapabilityAvailability, 'rollout'> & {
  binding_evidence?: ConnectorCapabilityBindingEvidence | null
}

function rolloutKey(capabilityId: string, capabilityVersion: string): string {
  return `${capabilityId}\u0000${capabilityVersion}`
}

function hasEvidenceResearchNativeOwnerBinding(): boolean {
  const owner = getToolBrokerCapabilityOwner(
    EVIDENCE_RESEARCH_CAPABILITY_ID,
    EVIDENCE_RESEARCH_CAPABILITY_VERSION
  )
  return Boolean(
    owner &&
    owner.capability_id === EVIDENCE_RESEARCH_CAPABILITY_ID &&
    owner.capability_version === EVIDENCE_RESEARCH_CAPABILITY_VERSION &&
    owner.owner_module === 'apps/core/src/toolbroker/EvidenceResearchBrokerService.ts' &&
    owner.exposure === 'runtime' &&
    owner.execution_entrypoints.length === 1 &&
    owner.execution_entrypoints[0] === 'connected_system_read'
  )
}

function withEffectiveRollout<T extends { available: boolean; unavailable_reason: string | null }>(
  capability: T,
  rollout: ToolBrokerEffectiveRollout
): T & { rollout: ToolBrokerEffectiveRollout } {
  if (!capability.available || rollout.execution_allowed) return { ...capability, rollout }
  return {
    ...capability,
    available: false,
    unavailable_reason:
      toolBrokerRolloutUnavailableReason(rollout) ?? capability.unavailable_reason,
    rollout,
  }
}

function hasCurrentAdapterBinding(adapter: AnyProviderAdapter): boolean {
  const card = adapter.capability_card
  const manifest = adapter.adapter_manifest
  return (
    adapter.adapter_id === card.adapter.id &&
    adapter.adapter_version === card.adapter.version &&
    manifest.manifest.adapter.id === adapter.adapter_id &&
    manifest.manifest.adapter.version === adapter.adapter_version &&
    manifest.manifest.adapter.manifest_version === card.adapter.manifest_version &&
    manifest.manifest.capability.id === card.id &&
    manifest.manifest.capability.version === card.version &&
    manifest.manifest.capability.provider === card.provider &&
    manifest.manifest.capability.normalized_schema_version === card.normalized_schema_version &&
    hashToolBrokerAdapterManifest(manifest.manifest) === manifest.manifest_hash
  )
}

function currentCredentialProof(connection: UconnectorConnection, now = Date.now()) {
  const revision = connection.credential_revision
  const health = connection.health
  const verifiedAt = health?.verified_at ? new Date(health.verified_at).getTime() : null
  const staleAt = health?.stale_at ? new Date(health.stale_at).getTime() : null
  if (
    connection.credential_present !== true ||
    revision === undefined ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    health?.auth_state !== 'verified' ||
    health.verified_revision !== revision ||
    !health.verified_at ||
    verifiedAt === null ||
    !Number.isFinite(verifiedAt) ||
    new Date(verifiedAt).toISOString() !== health.verified_at ||
    verifiedAt > now ||
    (staleAt !== null && (!Number.isFinite(staleAt) || staleAt <= now))
  ) {
    return null
  }
  return {
    credential_revision: revision,
    credential_verified_revision: health.verified_revision,
    credential_verified_at: health.verified_at,
    credential_stale_at: health.stale_at,
  }
}

function connectorBindingEvidence(input: {
  connection: UconnectorConnection
  resource: UconnectorResourceStructure
  adapter: AnyProviderAdapter
}): ConnectorCapabilityBindingEvidence | null {
  const credential = currentCredentialProof(input.connection)
  if (!credential || !hasCurrentAdapterBinding(input.adapter)) return null
  return {
    ...credential,
    canonical_account_id:
      typeof (input.connection as UconnectorConnection & { canonical_account_id?: unknown })
        .canonical_account_id === 'string'
        ? (input.connection as UconnectorConnection & { canonical_account_id: string })
            .canonical_account_id
        : null,
    connector_key:
      typeof (input.connection as UconnectorConnection & { connector_key?: unknown })
        .connector_key === 'string'
        ? (input.connection as UconnectorConnection & { connector_key: string }).connector_key
        : null,
    connector_definition_revision_id:
      typeof (
        input.connection as UconnectorConnection & { connector_definition_revision_id?: unknown }
      ).connector_definition_revision_id === 'string'
        ? (
            input.connection as UconnectorConnection & {
              connector_definition_revision_id: string
            }
          ).connector_definition_revision_id
        : null,
    connector_definition_hash:
      typeof (input.connection as UconnectorConnection & { connector_definition_hash?: unknown })
        .connector_definition_hash === 'string'
        ? (input.connection as UconnectorConnection & { connector_definition_hash: string })
            .connector_definition_hash
        : null,
    config_revision:
      Number.isSafeInteger(
        (input.connection as UconnectorConnection & { config_revision?: unknown }).config_revision
      ) &&
      Number(
        (input.connection as UconnectorConnection & { config_revision?: unknown }).config_revision
      ) > 0
        ? Number(
            (input.connection as UconnectorConnection & { config_revision?: unknown })
              .config_revision
          )
        : null,
    adapter_manifest_version: input.adapter.adapter_manifest.manifest.adapter.manifest_version,
    adapter_manifest_hash: input.adapter.adapter_manifest.manifest_hash,
    normalized_schema_version: input.adapter.capability_card.normalized_schema_version,
    resource_schema_hash: hashCapabilityGraphValue({
      source_type: input.resource.source_type,
      operations: input.resource.operations_json,
      schema: input.resource.schema_json,
    }),
  }
}

function withRegisteredInternalExecutor<
  T extends { id: string; version: string; available: boolean; unavailable_reason: string | null },
>(capability: T, executors: readonly ToolBrokerInternalCapabilityExecutor[]): T {
  if (!capability.available) return capability
  const registered = executors.some(
    (executor) =>
      executor.capability_id === capability.id && executor.capability_version === capability.version
  )
  return registered
    ? capability
    : {
        ...capability,
        available: false,
        unavailable_reason:
          'No matching internal Tool Broker executor is registered in this runtime.',
      }
}

function discloseUnknownReadiness<
  T extends { available: boolean; unavailable_reason: string | null },
>(capability: T): T & { readiness: ToolBrokerReadinessDisclosure } {
  return {
    ...capability,
    readiness: { status: 'unknown', reason: 'not_measured' },
  }
}

function connectionDescriptor(connection: UconnectorConnection): ToolBrokerConnectionDescriptor {
  const pinned = connection as UconnectorConnection & {
    connector_key?: unknown
    canonical_account_id?: unknown
    connector_definition_revision_id?: unknown
    connector_definition_hash?: unknown
    config_revision?: unknown
  }
  return {
    id: connection.id,
    display_name: connection.display_name,
    base_url: connection.base_url,
    mcp_url: connection.mcp_url,
    status: connection.overall_status ?? connection.status,
    connector_key: typeof pinned.connector_key === 'string' ? pinned.connector_key : null,
    canonical_account_id:
      typeof pinned.canonical_account_id === 'string' ? pinned.canonical_account_id : null,
    connector_definition_revision_id:
      typeof pinned.connector_definition_revision_id === 'string'
        ? pinned.connector_definition_revision_id
        : null,
    connector_definition_hash:
      typeof pinned.connector_definition_hash === 'string' ? pinned.connector_definition_hash : null,
    config_revision:
      Number.isSafeInteger(pinned.config_revision) && Number(pinned.config_revision) > 0
        ? Number(pinned.config_revision)
        : null,
    metadata_json: connection.metadata_json,
  }
}

function resourceDescriptor(resource: UconnectorResourceStructure): ToolBrokerResourceDescriptor {
  return {
    id: resource.id,
    resource_key: resource.resource_key,
    display_name: resource.display_name,
    source_type: resource.source_type,
    operations: resource.operations_json,
  }
}

function baseHost(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return null
  }
}

function toCatalogConnection(
  connection: UconnectorConnection,
  resources: UconnectorResourceStructure[]
): ToolBrokerConnectorCatalogConnection {
  return {
    id: connection.id,
    display_name: connection.display_name,
    base_host: baseHost(connection.mcp_url ?? connection.base_url),
    status: connection.overall_status ?? connection.status,
    read_access: connection.read_access,
    canonical_account_id:
      typeof (connection as UconnectorConnection & { canonical_account_id?: unknown })
        .canonical_account_id === 'string'
        ? (connection as UconnectorConnection & { canonical_account_id: string })
            .canonical_account_id
        : null,
    connector_key:
      typeof (connection as UconnectorConnection & { connector_key?: unknown }).connector_key ===
      'string'
        ? (connection as UconnectorConnection & { connector_key: string }).connector_key
        : null,
    connector_definition_revision_id:
      typeof (
        connection as UconnectorConnection & { connector_definition_revision_id?: unknown }
      ).connector_definition_revision_id === 'string'
        ? (
            connection as UconnectorConnection & {
              connector_definition_revision_id: string
            }
          ).connector_definition_revision_id
        : null,
    connector_definition_hash:
      typeof (connection as UconnectorConnection & { connector_definition_hash?: unknown })
        .connector_definition_hash === 'string'
        ? (connection as UconnectorConnection & { connector_definition_hash: string })
            .connector_definition_hash
        : null,
    config_revision:
      Number.isSafeInteger(
        (connection as UconnectorConnection & { config_revision?: unknown }).config_revision
      ) &&
      Number(
        (connection as UconnectorConnection & { config_revision?: unknown }).config_revision
      ) > 0
        ? Number((connection as UconnectorConnection & { config_revision?: unknown }).config_revision)
        : null,
    ...(connection.health
      ? {
          health: {
            auth_state: connection.health.auth_state,
            verified_at: connection.health.verified_at,
            checked_at: connection.health.checked_at,
            stale_at: connection.health.stale_at,
          },
        }
      : {}),
    resources: resources
      .map((resource) => ({
        id: resource.id,
        resource_key: resource.resource_key,
        display_name: resource.display_name,
        source_type: resource.source_type,
        operations: (resource.operations_json ?? [])
          .map((operation) => ({
            method: String(operation.method ?? '').toUpperCase(),
            path: String(operation.path ?? ''),
            operation_id: operation.operation_id ?? null,
            summary: operation.summary ?? null,
            ...(resource.source_type === 'mcp' ? { mcp: {
              description: operation.description ?? null,
              input_schema: operation.schema_json?.input_schema ?? {},
              effect: operation.schema_json?.read_only_hint === true ? 'read' as const : 'change' as const,
              approved: Boolean(approvedMcpResourceOperation(resourceDescriptor(resource))),
            } } : {}),
          }))
          .filter((operation) => Boolean(operation.method && operation.path))
          .sort((left, right) => {
            const leftKey = `${left.method}\u0000${left.path}\u0000${left.operation_id ?? ''}`
            const rightKey = `${right.method}\u0000${right.path}\u0000${right.operation_id ?? ''}`
            return leftKey.localeCompare(rightKey)
          }),
      }))
      .sort((left, right) => left.resource_key.localeCompare(right.resource_key)),
  }
}

function modelConnectorCatalog(snapshot: ToolBrokerCapabilitySnapshot) {
  return snapshot.connector_catalog.map((connection) => ({
    id: connection.id,
    display_name: connection.display_name,
    base_host: connection.base_host,
    status: connection.overall_status ?? connection.status,
    read_access: connection.read_access,
    resources: connection.resources.map((resource) => ({
      id: resource.id,
      resource_key: resource.resource_key,
      display_name: resource.display_name,
      source_type: resource.source_type,
      read_operation_count: resource.operations.filter((operation) => operation.method === 'GET' || operation.mcp?.approved)
        .length,
      operation_count: resource.operations.length,
      semantic_capability_available: snapshot.capabilities.some(
        (capability) =>
          capability.connection.id === connection.id && capability.resource?.id === resource.id
      ),
    })),
  }))
}

export class CapabilityGraphService {
  private readonly adapters: AnyProviderAdapter[]

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    private readonly connector: CapabilityGraphConnectorPort = new UniversalConnectorService(db),
    adapters: AnyProviderAdapter[] = defaultToolBrokerCapabilityAdapters(),
    private readonly coverageLoader?: CoverageLoader,
    private readonly emailIntelligence: EmailIntelligenceCoverageLoader = new PreparedEmailIntelligenceService(
      db as any
    ),
    private readonly sourceChain: SourceChainCoverageLoader = new PreparedSourceChainService(
      db as any
    ),
    private readonly emailRetrieval: EmailRetrievalCoverageLoader = new EmailRetrievalGatewayService(
      db as any
    ),
    private readonly caseResearchReadiness: CaseResearchReadinessLoader = getCaseResearchReadiness,
    private readonly memoryFirewallReadiness: MemoryFirewallReadinessLoader = getMemoryFirewallReadiness,
    private readonly rollout: RolloutLoader = new ToolBrokerRolloutService(db),
    private readonly toolBrokerBriefReadiness: ToolBrokerBriefReadinessLoader = getToolBrokerBriefReadiness,
    private readonly publicWebSearchReadiness: PublicWebSearchReadinessPort = searchService,
    private readonly internalExecutors: readonly ToolBrokerInternalCapabilityExecutor[] = defaultToolBrokerInternalCapabilityExecutors(
      db
    )
  ) {
    this.adapters = adapters
  }

  /**
   * Resolves the narrow trusted semantic contract used by published connector read definitions.
   * Availability comes from the same graph used for model-facing capabilities; tenant definition
   * documents never supply adapter identity, canonical fields, or parameter authority.
   */
  async resolveConnectorDefinitionBinding(input: {
    tenantId: string
    legacyConnectionId: string
    /** Canonical server-resolved pin, not a value read from the definition document. */
    connectorKey?: string
    /** Version of the server-resolved immutable definition pin. */
    definitionVersion?: string
    binding: ConnectorDefinitionBindingV1
  }, serverSnapshot?: ToolBrokerCapabilitySnapshot): Promise<ConnectorDefinitionBindingAuthority | null> {
    // Only the canonical resolver supplies this internal argument, freshly loaded for one
    // compilation. It is never read from the definition document or a client request.
    const snapshot = serverSnapshot ?? await this.getSnapshot(input.tenantId)
    const connectorKey = input.connectorKey ?? 'pipedrive'
    const isCustomContact = /^custom\.[a-z0-9][a-z0-9-]{0,62}$/.test(connectorKey)
    if (!isCustomContact && !['pipedrive', 'hubspot'].includes(connectorKey)) return null
    const adapterProvider = isCustomContact ? 'custom' : connectorKey
    if (input.binding.capability_id === 'crm.deal.update') {
      const admitted = snapshot.capabilities.find((capability) =>
        capability.available && capability.card.id === connectorDealStatusUpdateCard.id &&
        capability.card.version === input.binding.capability_version &&
        capability.card.adapter.id === connectorDealStatusUpdateCard.adapter.id &&
        (capability as CapabilityWithBindingEvidence).binding_evidence?.connector_key === connectorKey &&
        (capability as CapabilityWithBindingEvidence).binding_evidence?.canonical_account_id &&
        (capability as any).legacy_connection_id === input.legacyConnectionId)
      if (!admitted || connectorKey !== 'pipedrive' || input.binding.operation !== 'deal.update' ||
          input.binding.normalized_schema !== 'crm.deal.v1') return null
      return {
        capability_id: connectorDealStatusUpdateCard.id,
        capability_version: connectorDealStatusUpdateCard.version,
        normalized_schema: 'crm.deal.v1',
        adapter_id: connectorDealStatusUpdateCard.adapter.id,
        adapter_version: connectorDealStatusUpdateCard.adapter.version,
        adapter_manifest_hash: hashCapabilityGraphValue(pipedriveDealStatusUpdateOperation),
        canonical_fields: ['external_id', 'title', 'status', 'amount', 'currency'],
        allowed_parameters: {},
        allowed_write_operations: { 'deal.update': pipedriveDealStatusUpdateOperation },
      }
    }
    const expectedAdapterIds: Record<string, string> = {
      'crm.contact.search': isCustomContact
        ? 'custom.rest.contact.search'
        : `${connectorKey}.crm.contact.search`,
      'crm.contact.read': isCustomContact
        ? 'custom.rest.contact.read'
        : `${connectorKey}.crm.contact.read`,
      'crm.interaction.search': 'pipedrive.crm.interaction.search',
      'crm.activity.search': 'pipedrive.crm.activity.search',
      'crm.deal.search': 'pipedrive.crm.deal.search',
      'crm.deal.read': 'pipedrive.crm.deal.read',
    }
    const adapter = this.adapters.find(
      (candidate) =>
        candidate.capability_card.id === input.binding.capability_id &&
        candidate.capability_card.version === input.binding.capability_version &&
        candidate.provider === adapterProvider &&
        candidate.adapter_id === expectedAdapterIds[input.binding.capability_id]
    )
    if (
      !adapter ||
      !hasCurrentAdapterBinding(adapter) ||
      adapter.provider !== adapterProvider ||
      adapter.adapter_id !== expectedAdapterIds[input.binding.capability_id] ||
      adapter.adapter_version !== '1.0.0' ||
      adapter.capability_card.normalized_schema_version !== input.binding.normalized_schema
    ) {
      return null
    }

    const availableCapability = snapshot.capabilities.find(
      (capability) =>
        capability.available &&
        capability.connection.id === input.legacyConnectionId &&
        capability.card.id === adapter.capability_card.id &&
        capability.card.version === adapter.capability_card.version &&
        capability.card.adapter.id === adapter.adapter_id &&
        capability.card.adapter.version === adapter.adapter_version &&
        capability.card.normalized_schema_version === input.binding.normalized_schema
    )
    if (!availableCapability) return null

    const noPagination = { kind: 'none' as const }
    const cursorPagination = (
      parameter: string,
      responsePath: string,
      responseHasMorePath?: string
    ) => ({
      kind: 'cursor' as const,
      request_parameter: parameter,
      response_cursor_path: responsePath,
      ...(responseHasMorePath ? { response_has_more_path: responseHasMorePath } : {}),
      terminal_when: 'cursor_is_null' as const,
    })
    const operationParameters = isCustomContact
      ? input.binding.capability_id === 'crm.contact.search' &&
        input.binding.operation === 'customer.list'
        ? {
            path_parameters: [],
            query_parameters: ['limit', 'cursor'],
            required_pagination: cursorPagination('cursor', 'next_cursor'),
            required_fields: ['external_id', 'title'],
          }
        : input.binding.capability_id === 'crm.contact.read' &&
            input.binding.operation === 'customer.get'
          ? {
              path_parameters: ['id'],
              query_parameters: [],
              required_pagination: noPagination,
              required_fields: ['external_id', 'title'],
            }
          : null
      : connectorKey === 'hubspot'
        ? input.binding.capability_id === 'crm.contact.search' &&
            input.binding.operation === 'contact.list'
          ? {
              path_parameters: [],
              query_parameters: ['limit', 'after'],
              required_path: '/crm/v3/objects/contacts',
              required_pagination: cursorPagination('after', 'paging.next.after'),
            }
          : input.binding.capability_id === 'crm.contact.read' &&
              input.binding.operation === 'contact.get'
            ? {
                path_parameters: ['id'],
                query_parameters: [],
                required_path: '/crm/v3/objects/contacts/{id}',
                required_pagination: noPagination,
              }
            : null
      : input.binding.capability_id === 'crm.contact.search' &&
          input.binding.operation === 'contact.list'
        ? {
            path_parameters: [],
            query_parameters: ['limit', 'cursor'],
            required_pagination: cursorPagination('cursor', 'additional_data.next_cursor'),
          }
        : input.binding.capability_id === 'crm.contact.read' &&
            input.binding.operation === 'contact.get'
          ? {
              path_parameters: ['id'],
              query_parameters: [],
              required_pagination: noPagination,
            }
          : input.binding.capability_id === 'crm.interaction.search' &&
              input.binding.operation === 'interaction.list'
            ? {
                path_parameters: [],
                query_parameters: [
                  'limit',
                  'start',
                  'sort',
                  'start_date',
                  'end_date',
                  'org_id',
                  'person_id',
                  'deal_id',
                  'lead_id',
                  'user_id',
                ],
                required_pagination: cursorPagination(
                  'start',
                  'additional_data.pagination.next_start',
                  'additional_data.pagination.more_items_in_collection'
                ),
              }
            : input.binding.capability_id === 'crm.interaction.search' &&
                input.binding.operation === 'interaction.discussion.list'
              ? {
                  path_parameters: [],
                  query_parameters: ['limit', 'start', 'sort', 'start_date', 'end_date',
                    'org_id', 'person_id', 'deal_id', 'lead_id', 'user_id', 'mentioned_user_id'],
                  required_path: '/api/v1/notes',
                  required_pagination: cursorPagination('start', 'additional_data.pagination.next_start',
                    'additional_data.pagination.more_items_in_collection'),
                  read_composition: PIPEDRIVE_DEAL_DISCUSSION_COMPOSITION,
                }
              : input.binding.capability_id === 'crm.interaction.search' &&
                  input.binding.operation === 'interaction.comments'
                ? {
                    path_parameters: ['id'], query_parameters: ['start', 'limit'],
                    required_path: '/api/v1/notes/{id}/comments',
                    required_pagination: cursorPagination('start', 'additional_data.pagination.next_start',
                      'additional_data.pagination.more_items_in_collection'),
                  }
                : ['crm.interaction.search', 'crm.activity.search', ...(input.definitionVersion === '1.2.2' ? ['crm.deal.search'] : [])].includes(input.binding.capability_id) &&
                    input.binding.operation === 'user.me'
                  ? {
                      path_parameters: [], query_parameters: [],
                      required_path: '/api/v1/users/me', response_shape: 'record' as const,
                      required_pagination: noPagination,
                    }
                  : input.binding.capability_id === 'crm.interaction.search' &&
                      input.binding.operation === 'user.list'
                    ? {
                        path_parameters: [], query_parameters: [],
                        required_path: '/api/v1/users',
                        required_pagination: noPagination,
                      }
            : input.binding.capability_id === 'crm.activity.search' &&
                input.binding.operation === 'activity.list'
              ? {
                  path_parameters: [], query_parameters: ['limit', 'cursor', 'owner_id', 'done'],
                  required_path: '/api/v2/activities',
                  required_pagination: cursorPagination('cursor', 'additional_data.next_cursor'),
                  read_composition: PIPEDRIVE_ASSIGNED_ACTIVITIES_COMPOSITION,
                }
              : input.binding.capability_id === 'crm.activity.search' &&
                  input.binding.operation === 'activity.get'
                ? {
                    path_parameters: ['id'], query_parameters: [],
                    required_path: '/api/v2/activities/{id}',
                    required_pagination: noPagination,
                  }
            : input.binding.capability_id === 'crm.deal.search' &&
                input.binding.operation === 'deal.list'
              ? {
                  path_parameters: [],
                  query_parameters: [
                    'limit',
                    'cursor',
                    'status',
                    'sort_by',
                    'sort_direction',
                    ...(input.definitionVersion === '1.2.2' ? ['owner_id'] : []),
                  ],
                  required_pagination: cursorPagination('cursor', 'additional_data.next_cursor'),
                  ...(input.definitionVersion === '1.2.2' ? {
                    required_path: '/api/v2/deals',
                    read_composition: PIPEDRIVE_OWNED_DEALS_COMPOSITION,
                  } : {}),
                }
              : input.binding.capability_id === 'crm.deal.read' &&
                  input.binding.operation === 'deal.get'
                ? {
                    path_parameters: ['id'],
                    query_parameters: [],
                    required_pagination: noPagination,
                  }
                : null
    if (!operationParameters) return null

    return {
      capability_id: adapter.capability_card.id,
      capability_version: adapter.capability_card.version,
      normalized_schema: adapter.capability_card.normalized_schema_version,
      adapter_id: adapter.adapter_id,
      adapter_version: adapter.adapter_version,
      adapter_manifest_hash: adapter.adapter_manifest.manifest_hash,
      canonical_fields: adapter.adapter_manifest.manifest.normalization_contract.canonical_fields,
      allowed_parameters: { [input.binding.operation]: operationParameters },
    }
  }

  workspaceReadCapability(rollout: ToolBrokerEffectiveRollout) {
    return withEffectiveRollout(
      discloseUnknownReadiness(
        withRegisteredInternalExecutor(buildWorkspaceReadCapability(), this.internalExecutors)
      ),
      rollout
    )
  }

  async getSnapshot(
    tenantId: string,
    readSharedResources?: (connectionIds: readonly string[]) => Promise<UconnectorResourceStructureByConnection | undefined>
  ): Promise<ToolBrokerCapabilitySnapshot> {
    const capabilities: CapabilityWithBindingEvidence[] = []
    const graphErrors: ToolBrokerCapabilitySnapshot['graph_errors'] = []
    const connectorCatalog: ToolBrokerConnectorCatalogConnection[] = []
    let connections: UconnectorConnection[] = []

    try {
      connections = await this.connector.listConnections(tenantId)
    } catch {
      graphErrors.push({
        code: 'CONNECTOR_DISCOVERY_FAILED',
        connection_id: null,
        message: 'Connected capability catalog could not be loaded.',
      })
    }

    const connectionIds = connections.map(connection => connection.id)
    const loadResources = async () => {
      const shared = await readSharedResources?.(connectionIds)
      return shared ?? await this.connector.listResourceStructures?.(tenantId, connectionIds)
    }
    const resourceBatch = connectionIds.length > 0 && (readSharedResources || this.connector.listResourceStructures)
      ? loadResources().catch((): UconnectorResourceStructureByConnection => new Map())
      : undefined
    const loadConnection = async (connection: UconnectorConnection) => {
      const connectionCapabilities: CapabilityWithBindingEvidence[] = []
      const connectionErrors: ToolBrokerCapabilitySnapshot['graph_errors'] = []
      const descriptor = connectionDescriptor(connection)
      const matchingAdapters = this.adapters.filter((adapter) =>
        adapter.adapter_id !== mcpReadAdapter.adapter_id && adapter.matchesConnection(descriptor)
      )

      let resources: UconnectorResourceStructure[] = []
      try {
        const batch = await resourceBatch
        if (batch) {
          const result = batch.get(connection.id)
          if (result?.status !== 'loaded') throw new Error('RESOURCE_DISCOVERY_FAILED')
          resources = result.resources
        } else {
          resources = await this.connector.listResources(tenantId, connection.id)
        }
      } catch {
        connectionErrors.push({
          code: 'RESOURCE_DISCOVERY_FAILED',
          connection_id: connection.id,
          message: 'Connected resource capabilities could not be loaded.',
        })
      }
      const catalog = toCatalogConnection(connection, resources)
      const mcpAdapter = this.adapters.find(adapter =>
        adapter.adapter_id === mcpReadAdapter.adapter_id && adapter.matchesConnection(descriptor))
      if (mcpAdapter) {
        for (const resource of resources.filter(resource => resource.source_type === 'mcp')) {
          const reason = connection.read_access?.enabled !== true
            ? CONNECTOR_READ_ACCESS_DISABLED_REASON
            : !isUconnectorConnectionUsable(connection)
              ? 'The MCP connection is not verified for reads.'
              : !mcpAdapter.matchesResource(resourceDescriptor(resource))
                ? (resource.operations_json.some(operation => operation.schema_json?.read_only_hint === true)
                    ? 'This MCP operation has no current read approval.'
                    : 'MCP writes are disabled.')
                : null
          connectionCapabilities.push({
            card: mcpAdapter.capability_card,
            available: reason === null,
            unavailable_reason: reason,
            connection: { id: connection.id, display_name: connection.display_name,
              base_host: baseHost(connection.mcp_url ?? connection.base_url), status: catalog.status },
            resource: { id: resource.id, resource_key: resource.resource_key, display_name: resource.display_name },
            source_modes: ['live'],
            supported_operations: resource.operations_json.some(operation => operation.schema_json?.read_only_hint === true)
              ? ['read'] : [],
            coverage: { cached_record_count: 0, latest_sync_status: null, latest_sync_completed_at: null },
          })
        }
      }

      let activationSummaries: UconnectorActivationSummary[] = []
      try {
        activationSummaries = await this.connector.listActivationSummaries(tenantId, connection.id)
      } catch {
        connectionErrors.push({
          code: 'ACTIVATION_DISCOVERY_FAILED',
          connection_id: connection.id,
          message: 'Connected resource activation state could not be loaded.',
        })
      }
      const pinned = connection as UconnectorConnection & {
        canonical_account_id?: string; connector_key?: string;
        connector_definition_revision_id?: string; connector_definition_hash?: string;
        config_revision?: number;
      }
      if (pinned.connector_key === 'pipedrive' && pinned.canonical_account_id &&
          pinned.connector_definition_revision_id) {
        try {
          const revision = await new ConnectorDefinitionRepository(this.db)
            .getPublishedByIdVisibleToTenant(tenantId, pinned.connector_definition_revision_id)
          const manifest = revision ? parseConnectorDefinition(revision.manifest_json) : null
          const declared = manifest?.bindings.find((binding) =>
            binding.capability_id === 'crm.deal.update' && binding.capability_version === '1.0.0' &&
            binding.normalized_schema === 'crm.deal.v1' && binding.operation === 'deal.update')
          const operation = declared ? manifest?.operations[declared.operation] : null
          const resource = resources.find((item) => item.resource_key === 'deals')
          if (resource && !('tenant_id' in resource)) throw new Error('CONNECTOR_WRITE_BINDING_UNAVAILABLE')
          const currentCredential = currentCredentialProof(connection)
          if (revision && revision.connector_key === pinned.connector_key &&
              revision.content_hash === pinned.connector_definition_hash &&
              declared && operation?.effect === 'write' && resource) {
            const exactOperation = hashCapabilityGraphValue({
              effect: operation.effect, role: operation.role, method: operation.method,
              path: operation.path, target: operation.target, body_fields: operation.body_fields,
            }) === hashCapabilityGraphValue(pipedriveDealStatusUpdateOperation)
            const available = exactOperation && isUconnectorConnectionUsable(connection) &&
              Boolean(currentCredential) && connection.write_access.enabled
            connectionCapabilities.push({
              card: connectorDealStatusUpdateCard,
              available,
              unavailable_reason: !exactOperation ? 'Published write operation does not match reviewed authority.'
                : !isUconnectorConnectionUsable(connection) || !currentCredential
                  ? 'Current verified connector credentials are required.'
                  : !connection.write_access.enabled ? 'Connection write access is disabled.' : null,
              connection: { id: pinned.canonical_account_id, display_name: connection.display_name,
                base_host: baseHost(connection.base_url), status: connection.overall_status ?? connection.status },
              resource: { id: resource.id, resource_key: resource.resource_key, display_name: resource.display_name },
              source_modes: ['live'], supported_operations: ['update'],
              coverage: await this.loadCoverage(tenantId, connection.id, resource.resource_key),
              legacy_connection_id: connection.id,
              binding_evidence: currentCredential ? {
                ...currentCredential, canonical_account_id: pinned.canonical_account_id,
                connector_key: 'pipedrive', connector_definition_revision_id: revision.id,
                connector_definition_hash: revision.content_hash, config_revision: pinned.config_revision ?? null,
                adapter_manifest_version: connectorDealStatusUpdateCard.adapter.manifest_version,
                adapter_manifest_hash: hashCapabilityGraphValue(pipedriveDealStatusUpdateOperation),
                normalized_schema_version: 'crm.deal.v1', resource_schema_hash: hashCapabilityGraphValue(resource),
              } : null,
            } as CapabilityWithBindingEvidence & { legacy_connection_id: string })
          }
        } catch {
          connectionErrors.push({ code: 'CONNECTOR_WRITE_BINDING_UNAVAILABLE', connection_id: connection.id,
            message: 'The pinned connector write definition could not be resolved.' })
        }
      }
      const activationByResource = new Map(
        activationSummaries.map((activation) => [activation.resource_key, activation])
      )

      for (const resource of resources) {
        const activation = activationByResource.get(resource.resource_key)
        const supportedOperations = (activation?.enabled_operations ?? [])
          .filter(
            (operation): operation is 'create' | 'update' | 'comment' | 'delete' =>
              operation !== 'list' && operation !== 'get'
          )
          .sort()
        if (supportedOperations.length === 0) continue

        const connectionUsable = isUconnectorConnectionUsable(connection)
        const activationActive = activation?.status === 'active'
        const writeAuthorized = connection.write_access.enabled
        connectionCapabilities.push({
          card: governedUconnectorWriteCapabilityCard,
          available: connectionUsable && activationActive && writeAuthorized,
          unavailable_reason: !connectionUsable
            ? `Connection verification status is ${connection.overall_status ?? connection.status}.`
            : !activationActive
              ? 'The resource activation is not active for controlled writes.'
              : !writeAuthorized
                ? 'Connection write access is disabled.'
                : null,
          connection: {
            id: connection.id,
            display_name: connection.display_name,
            base_host: baseHost(connection.base_url),
            status: connection.overall_status ?? connection.status,
          },
          resource: {
            id: resource.id,
            resource_key: resource.resource_key,
            display_name: resource.display_name,
          },
          source_modes: ['live'],
          supported_operations: supportedOperations,
          coverage: await this.loadCoverage(tenantId, connection.id, resource.resource_key),
        })
      }

      for (const adapter of matchingAdapters) {
        const resource = resources.find((candidate) =>
          adapter.matchesResource(resourceDescriptor(candidate))
        )
        const active = resource ? activationByResource.get(resource.resource_key) : null

        const coverage = resource
          ? await this.loadCoverage(tenantId, connection.id, resource.resource_key)
          : {
              cached_record_count: 0,
              latest_sync_status: null,
              latest_sync_completed_at: null,
            }
        const adapterBindingCurrent = hasCurrentAdapterBinding(adapter)
        const bindingEvidence = resource
          ? connectorBindingEvidence({ connection, resource, adapter })
          : null
        const available =
          connection.read_access?.enabled === true &&
          isUconnectorConnectionUsable(connection) &&
          Boolean(resource) &&
          adapterBindingCurrent &&
          bindingEvidence !== null

        connectionCapabilities.push({
          card: adapter.capability_card,
          available,
          unavailable_reason: connection.read_access?.enabled !== true
            ? CONNECTOR_READ_ACCESS_DISABLED_REASON
            : !isUconnectorConnectionUsable(connection)
            ? `Connection verification status is ${connection.overall_status ?? connection.status}.`
            : !resource
              ? 'The required provider resource or read operation was not discovered.'
              : !adapterBindingCurrent
                ? 'The active adapter implementation does not match its declared capability binding.'
                : !bindingEvidence
                  ? 'The connection has no current protected-read credential proof.'
                  : null,
          connection: {
            id: connection.id,
            display_name: connection.display_name,
            base_host: baseHost(connection.base_url),
            status: connection.overall_status ?? connection.status,
          },
          resource: resource
            ? {
                id: resource.id,
                resource_key: resource.resource_key,
                display_name: resource.display_name,
              }
            : null,
          source_modes: active?.status === 'active' ? ['synced', 'live', 'hybrid'] : ['live'],
          coverage,
          binding_evidence: bindingEvidence,
        })
      }
      return { catalog, capabilities: connectionCapabilities, errors: connectionErrors }
    }

    for (let index = 0; index < connections.length; index += 2) {
      // Pair the existing readers and merge in connection order, even when the second finishes first.
      const results = await Promise.all(connections.slice(index, index + 2).map(loadConnection))
      for (const result of results) {
        connectorCatalog.push(result.catalog)
        capabilities.push(...result.capabilities)
        graphErrors.push(...result.errors)
      }
    }

    const emailIntelligence = await this.emailIntelligence
      .getCoverageSnapshot(tenantId)
      .catch(() => ({
        available: false,
        measurement_status: 'undetermined' as const,
        message_count: null,
        rspamd_scanned_count: null,
        gate_completed_count: null,
        semantic_completed_count: null,
        prepared_signal_count: null,
        configured_mailbox_count: null,
        active_owned_reply_identity_count: null,
        unavailable_reason: 'Prepared email-intelligence coverage could not be loaded.',
      }))

    const sourceChain = await this.sourceChain.getCoverageSnapshot(tenantId).catch(() => ({
      available: false,
      measurement_status: 'undetermined' as const,
      prepared_chain_count: null,
      deterministic_edge_count: null,
      probabilistic_edge_count: null,
      visual_page_available_count: null,
      visual_page_pending_count: null,
      unavailable_reason: 'Prepared source-chain coverage could not be loaded.',
    }))
    const emailIntelligenceMeasurementStatus =
      emailIntelligence.measurement_status ??
      (emailIntelligence.available ? ('measured' as const) : ('undetermined' as const))

    const [
      emailRetrieval,
      caseResearch,
      memoryFirewall,
      toolBrokerBrief,
      publicWebSearchReadiness,
    ] = await Promise.all([
      // `emailIntelligence` above is the same tenant's coverage, loaded moments earlier in this
      // same build. Handing it over stops the retrieval gateway from recomputing an identical
      // one: without it this build runs the tenant-wide email aggregate twice, which is why
      // `pg_stat_statements` recorded 923 intelligence-coverage calls against 449 gateway calls.
      this.emailRetrieval.getCoverageSnapshot(tenantId, emailIntelligence).catch(() => ({
        available: false,
        measurement_status: 'undetermined' as const,
        message_count: null,
        prepared_signal_count: null,
        configured_mailbox_count: null,
        metadata_candidate_retrieval_available: false,
        unavailable_reason: 'Email retrieval coverage could not be loaded.',
      })),
      this.caseResearchReadiness(this.db).catch(() => ({
        probe_status: 'undetermined' as const,
        probe_error: null,
        feature_enabled: false,
        worker_queue_enabled: false,
        schema_ready: false,
        ready: false,
        unavailable_reason: 'Case research readiness could not be checked.',
      })),
      this.memoryFirewallReadiness(this.db).catch(() => ({
        probe_status: 'undetermined' as const,
        probe_error: null,
        feature_enabled: false,
        worker_enabled: false,
        schema_ready: false,
        ready: false,
        unavailable_reason: 'Memory Firewall readiness could not be checked.',
      })),
      this.toolBrokerBriefReadiness(this.db).catch(() => ({
        feature_enabled: false,
        worker_queue_enabled: false,
        broker_schema_ready: false,
        workplanner_schema_ready: false,
        schema_ready: false,
        ready: false,
        unavailable_reason: 'Multi-source Tool Broker brief readiness could not be checked.',
      })),
      this.publicWebSearchReadiness.getProviderReadiness({ tenantId }),
    ])

    const effectiveRollouts = await this.rollout.getEffectiveRollouts(tenantId, [
      ...capabilities.map((capability) => ({
        capabilityId: capability.card.id,
        capabilityVersion: capability.card.version,
      })),
      ...internalToolBrokerCapabilityRefs.map((capability) => ({
        capabilityId: capability.capability_id,
        capabilityVersion: capability.capability_version,
      })),
    ])
    const rolloutByCapability = new Map(
      effectiveRollouts.map((effective) => [
        rolloutKey(effective.capability_id, effective.capability_version),
        effective,
      ])
    )
    const rolloutFor = (capabilityId: string, capabilityVersion: string) => {
      const effective = rolloutByCapability.get(rolloutKey(capabilityId, capabilityVersion))
      if (!effective) throw new Error('Effective Tool Broker rollout state is incomplete.')
      return effective
    }

    const opportunityResearch = withEffectiveRollout(
      buildOpportunityResearchCapability({
        available: emailRetrieval.available,
        readiness: {
          probe_status:
            emailRetrieval.measurement_status === 'undetermined' ? 'undetermined' : 'determined',
        },
        unavailableReason: emailRetrieval.unavailable_reason,
        coverage: {
          measurement_status: emailRetrieval.measurement_status,
          message_count: emailRetrieval.message_count,
          prepared_signal_count: emailRetrieval.prepared_signal_count,
          configured_mailbox_count: emailRetrieval.configured_mailbox_count,
          metadata_candidate_retrieval_available:
            emailRetrieval.metadata_candidate_retrieval_available,
        },
      }),
      rolloutFor('opportunity.research', '1.0.0')
    )
    const caseResearchCapability = withEffectiveRollout(
      buildCaseResearchCapability({
        available: caseResearch.ready && sourceChain.available,
        readiness: {
          probe_status:
            caseResearch.probe_status === 'determined' &&
            sourceChain.measurement_status !== 'undetermined'
              ? 'determined'
              : 'undetermined',
        },
        unavailableReason: caseResearch.ready
          ? sourceChain.unavailable_reason
          : caseResearch.unavailable_reason,
        workplannerReady: caseResearch.schema_ready,
        sourceChainReady: sourceChain.available,
        dossierStoreReady: caseResearch.schema_ready,
        measurementStatus: sourceChain.measurement_status,
        visualPageAvailableCount: sourceChain.visual_page_available_count,
        visualPagePendingCount: sourceChain.visual_page_pending_count,
      }),
      rolloutFor('case.research', '1.0.0')
    )
    const memoryFirewallCapability = withEffectiveRollout(
      buildMemoryFirewallCapability({
        available: memoryFirewall.ready,
        readiness: { probe_status: memoryFirewall.probe_status ?? 'undetermined' },
        unavailableReason: memoryFirewall.unavailable_reason,
      }),
      rolloutFor('memory.firewall', '1.0.0')
    )
    const toolBrokerBriefCapability = withEffectiveRollout(
      buildToolBrokerBriefCapability({
        available: toolBrokerBrief.ready,
        unavailableReason: toolBrokerBrief.unavailable_reason,
        brokerSchemaReady: toolBrokerBrief.broker_schema_ready,
        workplannerSchemaReady: toolBrokerBrief.workplanner_schema_ready,
        workerQueueEnabled: toolBrokerBrief.worker_queue_enabled,
      }),
      rolloutFor('toolbroker.brief', '1.0.0')
    )
    const evidenceResearchBase = buildEvidenceResearchCapability()
    const evidenceResearchCapability = withEffectiveRollout(
      hasEvidenceResearchNativeOwnerBinding()
        ? evidenceResearchBase
        : {
            ...evidenceResearchBase,
            available: false,
            unavailable_reason:
              'Evidence Research has no exact registered native Broker executor binding.',
          },
      rolloutFor(EVIDENCE_RESEARCH_CAPABILITY_ID, EVIDENCE_RESEARCH_CAPABILITY_VERSION)
    )
    const atomicContextReadCapability = withEffectiveRollout(
      withRegisteredInternalExecutor(
        buildAtomicContextReadCapability({ available: true, unavailableReason: null }),
        this.internalExecutors
      ),
      rolloutFor('atomic-context.read', '1.0.0')
    )
    const publicWebCapability = withEffectiveRollout(
      withRegisteredInternalExecutor(
        buildPublicWebResearchCapability({ readiness: publicWebSearchReadiness }),
        this.internalExecutors
      ),
      rolloutFor('sara.web.research', '1.0.0')
    )
    const taskRetrievalCapability = withEffectiveRollout(
      discloseUnknownReadiness(
        withRegisteredInternalExecutor(buildTaskRetrievalCapability(), this.internalExecutors)
      ),
      rolloutFor('sara.task.retrieval', '1.0.0')
    )
    const documentRetrievalCapability = withEffectiveRollout(
      discloseUnknownReadiness(
        withRegisteredInternalExecutor(buildDocumentRetrievalCapability(), this.internalExecutors)
      ),
      rolloutFor('sara.document.retrieval', '1.0.0')
    )
    const documentCompareCapability = withEffectiveRollout(
      discloseUnknownReadiness(
        withRegisteredInternalExecutor(buildDocumentCompareCapability(), this.internalExecutors)
      ),
      rolloutFor('document.compare', '1.0.0')
    )
    const assetTextReadCapability = withEffectiveRollout(
      discloseUnknownReadiness(
        withRegisteredInternalExecutor(buildAssetTextReadCapability(), this.internalExecutors)
      ),
      rolloutFor('sara.asset.text.read', '1.0.0')
    )
    const noteRetrievalCapability = withEffectiveRollout(
      discloseUnknownReadiness(
        withRegisteredInternalExecutor(buildNoteRetrievalCapability(), this.internalExecutors)
      ),
      rolloutFor('sara.note.retrieval', '1.0.0')
    )
    const workspaceReadCapability = this.workspaceReadCapability(rolloutFor('workspace.read', '2.0.0'))
    const youtubeTranscriptCapability = withEffectiveRollout(
      await buildYouTubeCapability(this.db),
      rolloutFor('sara.youtube.transcript', '1.0.0')
    )

    return {
      schema: 'sara.toolbroker.capability-snapshot.v1',
      generated_at: new Date().toISOString(),
      tenant_id: tenantId,
      capabilities: capabilities.map((capability) =>
        withEffectiveRollout(capability, rolloutFor(capability.card.id, capability.card.version))
      ),
      adapter_manifests: this.adapters
        .map((adapter) => adapter.adapter_manifest)
        .sort((left, right) => {
          const leftKey = `${left.manifest.adapter.id}@${left.manifest.adapter.version}`
          const rightKey = `${right.manifest.adapter.id}@${right.manifest.adapter.version}`
          return leftKey.localeCompare(rightKey)
        }),
      connector_catalog: connectorCatalog.sort((left, right) => left.id.localeCompare(right.id)),
      email_intelligence: withEffectiveRollout(
        {
          id: 'sara.email_intelligence.signals' as const,
          version: '1.0.0' as const,
          available: emailIntelligence.available,
          purpose:
            'Read source-backed email noise, mailbox-identity, reply-state, and semantic-hint signals without scanning message bodies.',
          when_to_use:
            'Use after a specific email is identified when reply coverage, spam/noise context, owned mailbox scope, or prepared semantic hints affect the answer.',
          when_not_to_use:
            'Do not use as a substitute for raw email detail, evidence retrieval, or an opportunity verdict; reply and semantic outputs carry explicit coverage and hint boundaries.',
          tool: 'email_classification_read' as const,
          coverage: {
            measurement_status: emailIntelligenceMeasurementStatus,
            message_count: emailIntelligence.message_count,
            rspamd_scanned_count: emailIntelligence.rspamd_scanned_count,
            gate_completed_count: emailIntelligence.gate_completed_count,
            semantic_completed_count: emailIntelligence.semantic_completed_count,
            prepared_signal_count: emailIntelligence.prepared_signal_count,
            configured_mailbox_count: emailIntelligence.configured_mailbox_count,
            active_owned_reply_identity_count: emailIntelligence.active_owned_reply_identity_count,
          },
          unavailable_reason: emailIntelligence.unavailable_reason,
        },
        rolloutFor('sara.email_intelligence.signals', '1.0.0')
      ),
      opportunity_research: opportunityResearch,
      source_chain: withEffectiveRollout(
        {
          id: 'sara.source_chain.trace' as const,
          version: '1.0.0' as const,
          available: sourceChain.available,
          purpose:
            'Trace source-backed email, attachment, DAM asset, asset version, source-file metadata, extraction state, and visual-page readiness without reading bodies or file bytes.',
          when_to_use:
            'Use after a specific message, attachment, asset, asset version, or prepared object is identified and provenance or evidence-grade file linkage matters.',
          when_not_to_use:
            'Do not use as a substitute for document-text retrieval, visual inspection, or a legal conclusion. Probabilistic mirror candidates do not prove attachment attribution.',
          tool: 'source_chain_trace' as const,
          coverage: {
            measurement_status: sourceChain.measurement_status,
            prepared_chain_count: sourceChain.prepared_chain_count,
            deterministic_edge_count: sourceChain.deterministic_edge_count,
            probabilistic_edge_count: sourceChain.probabilistic_edge_count,
            visual_page_available_count: sourceChain.visual_page_available_count,
            visual_page_pending_count: sourceChain.visual_page_pending_count,
          },
          unavailable_reason: sourceChain.unavailable_reason,
        },
        rolloutFor('sara.source_chain.trace', '1.0.0')
      ),
      evidence_dossier_create: caseResearchCapability,
      source_summary_create: toolBrokerBriefCapability,
      evidence_research: evidenceResearchCapability,
      memory_firewall: memoryFirewallCapability,
      atomic_context_read: atomicContextReadCapability,
      public_web: publicWebCapability,
      task_retrieval: taskRetrievalCapability,
      document_retrieval: documentRetrievalCapability,
      document_compare: documentCompareCapability,
      asset_text_read: assetTextReadCapability,
      note_retrieval: noteRetrievalCapability,
      workspace_read: workspaceReadCapability,
      youtube_transcript: youtubeTranscriptCapability,
      graph_errors: graphErrors,
    }
  }

  toModelManifest(snapshot: ToolBrokerCapabilitySnapshot) {
    return {
      schema: snapshot.schema,
      generated_at: snapshot.generated_at,
      capabilities: snapshot.capabilities.map((capability) => ({
        id: capability.card.id,
        version: capability.card.version,
        provider: capability.card.provider,
        purpose: capability.card.purpose,
        when_to_use: capability.card.when_to_use,
        when_not_to_use: capability.card.when_not_to_use,
        ...(capability.card.filter_contract ? { filter_contract: capability.card.filter_contract } : {}),
        operations: capability.card.operations,
        risk: capability.card.risk,
        risk_class: capability.card.risk_class,
        entities: capability.card.entities,
        modes: capability.card.modes,
        result_levels: capability.card.result_levels,
        available: capability.available,
        unavailable_reason: capability.unavailable_reason,
        connection: capability.connection,
        resource: capability.resource,
        source_modes: capability.source_modes,
        supported_operations: capability.supported_operations,
        coverage: capability.coverage,
        rollout: capability.rollout,
        binding:
          capability.card.risk === 'read_only' && capability.resource && capability.available
            ? {
                capability_id: capability.card.id,
                capability_version: capability.card.version,
                provider: capability.card.provider,
                adapter_id: capability.card.adapter.id,
                adapter_version: capability.card.adapter.version,
                connection_id: capability.connection.id,
                resource_id: capability.resource.id,
                ...((capability as CapabilityWithBindingEvidence).binding_evidence ?? {}),
              }
            : null,
      })),
      adapter_manifests: (snapshot.adapter_manifests ?? []).map((entry) => ({
        adapter_id: entry.manifest.adapter.id,
        adapter_version: entry.manifest.adapter.version,
        manifest_version: entry.manifest.adapter.manifest_version,
        manifest_hash: entry.manifest_hash,
      })),
      connector_catalog: modelConnectorCatalog(snapshot),
      email_intelligence: snapshot.email_intelligence,
      opportunity_research: snapshot.opportunity_research,
      source_chain: snapshot.source_chain,
      evidence_dossier_create: snapshot.evidence_dossier_create,
      source_summary_create: snapshot.source_summary_create,
      evidence_research: snapshot.evidence_research,
      memory_firewall: snapshot.memory_firewall,
      atomic_context_read: snapshot.atomic_context_read,
      public_web: snapshot.public_web,
      task_retrieval: snapshot.task_retrieval,
      document_retrieval: snapshot.document_retrieval,
      document_compare: snapshot.document_compare,
      asset_text_read: snapshot.asset_text_read,
      note_retrieval: snapshot.note_retrieval,
      workspace_read: snapshot.workspace_read,
      youtube_transcript: snapshot.youtube_transcript,
      errors: snapshot.graph_errors,
    }
  }

  private async loadCoverage(tenantId: string, connectionId: string, resourceKey: string) {
    if (this.coverageLoader) {
      return this.coverageLoader(tenantId, connectionId, resourceKey)
    }
    const [countRow, latestRun] = await Promise.all([
      (this.db as any)
        .selectFrom('uconnector_record')
        .select(({ fn }: any) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('connection_id', '=', connectionId)
        .where('resource_key', '=', resourceKey)
        .where('deleted_remote_at', 'is', null)
        .executeTakeFirst(),
      (this.db as any)
        .selectFrom('uconnector_sync_run')
        .select(['status', 'completed_at'])
        .where('tenant_id', '=', tenantId)
        .where('connection_id', '=', connectionId)
        .where('resource_key', '=', resourceKey)
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
    ])

    return {
      cached_record_count: Number(countRow?.count ?? 0),
      latest_sync_status: latestRun?.status ?? null,
      latest_sync_completed_at:
        latestRun?.completed_at instanceof Date
          ? latestRun.completed_at.toISOString()
          : latestRun?.completed_at
            ? new Date(latestRun.completed_at).toISOString()
            : null,
    }
  }
}
