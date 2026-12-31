import type { z } from 'zod'

import type { toolBrokerReadInternalSchema, workspaceReadInternalSingleSchema } from '../ai-employees/canonical/tools/schemas'
import type { ToolBrokerEffectiveRollout } from './rollout/types'
import type {
  ToolBrokerCapabilityCardV2,
  ToolBrokerCapabilitySnapshotReference,
} from './capabilities/CapabilityGraphContracts'
import type { ToolBrokerAdapterManifestRecord } from './adapters/AdapterManifest'
import type { ReadAdapterMeta } from '../services/read-adapters/ReadAdapter'
import type { UconnectorAuthState } from '../services/uconnector/types'
import type { ConnectorReadTotal } from '../connectors/contracts'
import type { SearchResponse } from '../services/SearchService'

export type ToolBrokerOperation = 'read' | 'create' | 'update' | 'comment' | 'delete'

export type ToolBrokerResultLevel = 'preview' | 'summary' | 'full'

export type ToolBrokerSourceMode = 'live' | 'synced' | 'hybrid'

export type ToolBrokerFreshnessStatus = 'fresh' | 'stale' | 'unknown'

export type ToolBrokerCoverageStatus = 'complete_for_request' | 'partial' | 'unknown'

export type ToolBrokerCoverageMeasurementStatus = 'measured' | 'partial' | 'undetermined'

type CanonicalToolBrokerReadIntent = z.infer<typeof toolBrokerReadInternalSchema>

/**
 * The private typed workspace source request. The model contract replaces signed paging fields with page next.
 *
 * It travels as one field rather than as a dozen per-domain fields spread across the shared intent:
 * the discriminated union is the thing being carried, and flattening it into the intent would
 * rebuild the same undiscriminated bag the surface was replaced to get rid of.
 */
export type WorkspaceReadRequest = z.infer<typeof workspaceReadInternalSingleSchema> & {
  // Shared Broker tracing reads this only when a domain accepts a question.
  question?: string
}

export interface ToolBrokerIntent {
  operation: string
  /** Internal/persisted calls may carry legacy IDs that the model-facing schema no longer advertises. */
  capability_id?: string
  /** Optional model-supplied pin; omission keeps the immutable run-snapshot version authoritative. */
  capability_version?: string
  entity: string
  mode: string
  query_shape?: string
  workspace?: WorkspaceReadRequest
  /** Added by the authorized SDK host through the native workspace executor. */
  sdk_collection_read?: { singlePage: boolean; query?: string }
  /** What a calendar preparation or the overview of a person may bring along from other domains: true, or why not. Set by the executor, never by the
   * model. A kind that is missing here is not read. */
  calendar_context_access?: Partial<Record<'mail' | 'note' | 'knowledge' | 'task', true | string>>
  time_range?: { start: string; end: string }
  provider?: string
  /** Ordered independent source selectors. Broker fan-out preserves a full child result per key. */
  providers?: string[]
  count?: number
  coverage_goal?: 'bounded' | 'sufficient' | 'exhaustive'
  result_level: string
  connection_id?: string
  resource_key?: string
  mcp_arguments?: Record<string, unknown>
  query?: string
  asset_id?: string
  asset_version_id?: string
  compare_from?: CanonicalToolBrokerReadIntent['compare_from']
  compare_with?: CanonicalToolBrokerReadIntent['compare_with']
  asset_text_cursor?: string
  document_cursor?: CanonicalToolBrokerReadIntent['document_cursor']
  cursor?: CanonicalToolBrokerReadIntent['cursor']
  /** Opaque Broker-signed continuation for one exact provider/source; never a raw provider cursor. */
  read_cursor?: string
  question?: string
  entities?: CanonicalToolBrokerReadIntent['entities']
  direction?: CanonicalToolBrokerReadIntent['direction']
  date_range?: CanonicalToolBrokerReadIntent['date_range']
  /** Moco invoice aggregate only: additionally bucket the complete period by calendar month. */
  group_by?: CanonicalToolBrokerReadIntent['group_by']
  order_by?: CanonicalToolBrokerReadIntent['order_by']
  url?: string
  search_provider?: 'auto' | 'brave' | 'serper'
  freshness?: 'd' | 'w' | 'm' | 'y'
  country?: string
  language?: string
  max_chars?: number
  include_links?: boolean
  render_mode?: 'auto' | 'never' | 'force'
  section?: CanonicalToolBrokerReadIntent['section']
  section_occurrence?: CanonicalToolBrokerReadIntent['section_occurrence']
  object_ref_id?: string
  profile?:
    | 'current'
    | 'recent_changes'
    | 'decisions'
    | 'open_loops'
    | 'relationships'
    | 'timeline'
    | 'evidence'
    | 'contradictions'
  after?: string
  events_after?: string
  label_keys?: string[]
  record_ref?: string
  filters?: Record<string, unknown>
  sort?: {
    semantic_field: string
    direction: 'asc' | 'desc'
  }
}

export interface ToolBrokerConnectionDescriptor {
  id: string
  display_name: string
  base_url: string
  mcp_url?: string | null
  status: string
  /** Server-resolved pinned connector definition key; never populated from a model request. */
  connector_key?: string | null
  /** Server-resolved canonical identity and current immutable pin metadata. */
  canonical_account_id?: string | null
  connector_definition_revision_id?: string | null
  connector_definition_hash?: string | null
  config_revision?: number | null
  metadata_json: Record<string, unknown>
}

export interface ToolBrokerResourceDescriptor {
  id: string
  resource_key: string
  display_name: string
  source_type?: string
  /**
   * `schema_json` carries the discovered OpenAPI operation object, including its `parameters`
   * list. It is present on the LIVE descriptor (`resourceDescriptor()` forwards
   * `uconnector_resource.operations_json` verbatim) and absent on the capability-graph snapshot
   * projection, which strips it. Declaring it optional is what lets `DeclaredParameterGuard`
   * compare an outgoing query against what the provider actually declares instead of appending
   * every key blind — and what lets it tell "not declared" apart from "nothing discovered".
   */
  operations: Array<{
    method: string
    path: string
    operation_id?: string | null
    summary?: string | null
    schema_json?: Record<string, unknown> | null
    effect_assessment?: import('../services/uconnector/types').UconnectorOperationEffectAssessment
  }>
}

export interface ToolBrokerCapabilityCard extends Omit<
  ToolBrokerCapabilityCardV2,
  'operations' | 'result_levels'
> {
  operations: ToolBrokerOperation[]
  result_levels: ToolBrokerResultLevel[]
}

export interface ToolBrokerCapabilityAvailability {
  card: ToolBrokerCapabilityCard
  available: boolean
  unavailable_reason: string | null
  connection: {
    id: string
    display_name: string
    base_host: string | null
    status: string
  }
  resource: {
    id: string
    resource_key: string
    display_name: string
  } | null
  source_modes: ToolBrokerSourceMode[]
  supported_operations?: ToolBrokerOperation[]
  coverage: {
    cached_record_count: number
    latest_sync_status: string | null
    latest_sync_completed_at: string | null
  }
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerReadinessDisclosure {
  status: 'unknown'
  reason: 'not_measured'
}

export type ToolBrokerPublicWebReadinessDisclosure =
  | {
      probe_id: 'public_web_search_provider_readiness'
      label: 'Public Web Search'
      probe_status: 'determined'
      providers: readonly ('brave' | 'serper')[]
      decision: 'available' | 'unavailable'
    }
  | {
      probe_id: 'public_web_search_provider_readiness'
      label: 'Public Web Search'
      probe_status: 'undetermined'
      providers: null
      decision: 'available_unverified'
    }

/**
 * Runtime-discovered connector metadata. It is an observation catalog, not a
 * list of automatically callable model tools. Semantic adapters decide which
 * catalog entries become promoted capabilities.
 */
export interface ToolBrokerConnectorCatalogOperation {
  method: string
  path: string
  operation_id: string | null
  summary: string | null
  mcp?: {
    description: string | null
    input_schema: Record<string, unknown>
    effect: 'read' | 'change'
    approved: boolean
  }
}

export interface ToolBrokerConnectorCatalogResource {
  id: string
  resource_key: string
  display_name: string
  source_type: string
  operations: ToolBrokerConnectorCatalogOperation[]
}

export interface ToolBrokerConnectorCatalogConnection {
  id: string
  display_name: string
  base_host: string | null
  status: string
  read_access?: {
    enabled: boolean
    revision: number
    disabled_reason: string | null
  }
  canonical_account_id: string | null
  connector_key: string | null
  connector_definition_revision_id: string | null
  connector_definition_hash: string | null
  config_revision: number | null
  /** Provider credential proof observed when this catalog snapshot was built. */
  health?: {
    auth_state: UconnectorAuthState
    verified_at: string | null
    checked_at: string | null
    stale_at: string | null
  }
  resources: ToolBrokerConnectorCatalogResource[]
}

export interface ToolBrokerEmailIntelligenceCapability {
  id: 'sara.email_intelligence.signals'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'email_classification_read'
  coverage: {
    measurement_status: ToolBrokerCoverageMeasurementStatus
    message_count: number | null
    rspamd_scanned_count: number | null
    gate_completed_count: number | null
    semantic_completed_count: number | null
    prepared_signal_count: number | null
    configured_mailbox_count: number | null
    active_owned_reply_identity_count: number | null
  }
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

/** Probe determinacy is independent of availability and rollout admission. */
export interface ToolBrokerCapabilityProbeReadiness {
  probe_status: 'determined' | 'undetermined'
}

export interface ToolBrokerOpportunityResearchCapability {
  readiness: ToolBrokerCapabilityProbeReadiness
  id: 'opportunity.research'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'opportunity_research'
  profiles: ['missed_unanswered_inbound_requests']
  coverage: {
    measurement_status: ToolBrokerCoverageMeasurementStatus
    coverage_loaded: boolean
    message_count: number | null
    prepared_signal_count: number | null
    configured_mailbox_count: number | null
    metadata_candidate_retrieval_available: boolean
  }
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerSourceChainCapability {
  id: 'sara.source_chain.trace'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'source_chain_trace'
  coverage: {
    measurement_status: ToolBrokerCoverageMeasurementStatus
    prepared_chain_count: number | null
    deterministic_edge_count: number | null
    probabilistic_edge_count: number | null
    visual_page_available_count: number | null
    visual_page_pending_count: number | null
  }
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerCaseResearchCapability {
  readiness: ToolBrokerCapabilityProbeReadiness
  id: 'case.research'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'evidence_dossier_create'
  profiles: ['forensic_evidence']
  budget_profiles: ['balanced', 'deep', 'forensic']
  coverage: {
    measurement_status: ToolBrokerCoverageMeasurementStatus
    workplanner_ready: boolean
    source_chain_ready: boolean
    dossier_store_ready: boolean
    visual_page_available_count: number | null
    visual_page_pending_count: number | null
  }
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerBriefCapability {
  id: 'toolbroker.brief'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'source_summary_create'
  source_kinds: ['email_retrieval', 'semantic_connector_read']
  budget_profiles: ['fast', 'balanced', 'deep']
  result_modes: ['preview', 'summary']
  constraints: {
    min_sources: 2
    max_sources: 8
    normalized_previews_only: true
    raw_provider_payloads_allowed: false
  }
  coverage: {
    broker_schema_ready: boolean
    workplanner_schema_ready: boolean
    worker_queue_enabled: boolean
  }
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerEvidenceResearchCapability {
  id: 'workspace.evidence-research'
  version: '2.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'connected_system_read'
  operations: readonly ['read']
  modes: readonly ['research']
  constraints: {
    server_chat_lineage_authority: true
    private_chat_thread_required: true
    requester_active_mailboxes_only: true
    requested_source_accounts_only_narrow_scope: true
    durable_workplanner_handoff: true
    workplanner_is_sole_scheduler: true
    raw_bodies_in_prompt: false
  }
  coverage: {
    current_active_requester_mailboxes: true
    selected_foreign_messages_are_not_read: true
    resumable_background_work: true
  }
  readiness: ToolBrokerReadinessDisclosure
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerMemoryFirewallCapability {
  readiness: ToolBrokerCapabilityProbeReadiness
  id: 'memory.firewall'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tools: [
    'item_find_by_name',
    'relationship_propose',
    'knowledge_entry_propose',
    'pending_proposals_read',
  ]
  policies: {
    model_can_propose: true
    model_can_promote: false
    deterministic_auto_accept_only: true
    sensitive_memory_requires_human_review: true
  }
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerAtomicContextReadCapability {
  id: 'atomic-context.read'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'connected_system_read'
  profiles: readonly [
    'current',
    'recent_changes',
    'decisions',
    'open_loops',
    'relationships',
    'timeline',
    'evidence',
    'contradictions',
  ]
  operations: readonly ['read']
  constraints: {
    max_items: 100
    prompt_authority: false
    raw_atomic_unit_write_allowed: false
  }
  raw_atomic_unit_write_allowed: false
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerPublicWebCapability {
  id: 'sara.web.research'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'connected_system_read'
  operations: readonly ['read']
  modes: readonly ('search' | 'page_read')[]
  constraints: {
    tenant_scoped_search_credentials: true
    public_http_urls_only: true
    raw_native_web_tools_exposed_to_chat: false
  }
  coverage: {
    search_provider_resolution: 'tenant_runtime'
    search_available: boolean
    page_read_available: true
  }
  readiness: ToolBrokerPublicWebReadinessDisclosure
  unavailable_reason: string | null
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerTaskRetrievalCapability {
  id: 'sara.task.retrieval'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'connected_system_read'
  operations: readonly ['read']
  modes: readonly ['search']
  constraints: {
    server_tenant_authority: true
    structured_filter_fields: readonly [
      'page',
      'status',
      'status_not',
      'priority',
      'board_id',
      'project_id',
      'initiative_id',
      'assignee_user_profile_id',
      'assigned_agent_id',
    ]
    default_page: 1
    literal_query_fields: readonly ['title', 'description']
    omit_query_for_unfiltered_list: true
    sort_fields: readonly ['created_at', 'updated_at', 'title', 'due_date', 'priority', 'status']
    max_page_size: 100
    raw_user_text_routing: false
  }
  coverage: {
    read_model: 'task.read-model.v1'
    truthful_pagination: true
    status_totals: true
  }
  unavailable_reason: string | null
  readiness?: ToolBrokerReadinessDisclosure
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerDocumentRetrievalCapability {
  id: 'sara.document.retrieval'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'connected_system_read'
  operations: readonly ['read']
  modes: readonly ['search']
  constraints: {
    server_tenant_authority: true
    asset_type: 'document_or_audio_with_current_text'
    optional_query: true
    sort_fields: readonly ['created_at']
    sort_directions: readonly ['desc']
    max_page_size: 100
    continuation_field: 'document_cursor'
    continuation_token: 'opaque_tenant_and_query_bound'
    no_ai_usage_excluded: true
    raw_user_text_routing: false
  }
  coverage: {
    read_model: 'workspace-document.discovery.v1'
    truthful_has_more: true
    resumable_pagination: true
    content_read_included: false
  }
  unavailable_reason: string | null
  readiness?: ToolBrokerReadinessDisclosure
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerAssetTextReadCapability {
  id: 'sara.asset.text.read'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'connected_system_read'
  operations: readonly ['read']
  modes: readonly ['read']
  constraints: {
    exact_version_required: true
    server_tenant_authority: true
    text_page_chars: 12000
  }
  coverage: { version_and_hash_bound_continuation: true; explicit_source_coverage: true }
  unavailable_reason: string | null
  readiness?: ToolBrokerReadinessDisclosure
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerDocumentCompareCapability
  extends Omit<ToolBrokerAssetTextReadCapability, 'id' | 'modes' | 'constraints' | 'coverage'> {
  id: 'document.compare'
  modes: readonly ['compare']
  constraints: {
    exact_versions_required: true
    server_tenant_authority: true
    continuation_field: 'document_cursor'
    canonical_asset_text_reader: true
    no_ai_usage_enforced: true
    ai_calls: false
    text_page_chars: 12000
  }
  coverage: {
    complete_available_text_read: true
    missing_pages_explicit: true
    exact_version_and_content_hash_bound_continuation: true
    semantic_judgment: false
  }
}

export interface ToolBrokerNoteRetrievalCapability {
  id: 'sara.note.retrieval'
  version: '1.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'connected_system_read'
  operations: readonly ['read']
  modes: readonly ['search', 'read']
  constraints: {
    server_tenant_authority: true
    workspace_model: 'notes'
    connector_notes_secondary_only: true
    default_page: 1
    searchable_fields: readonly ['title', 'preview_text', 'content']
    sort_fields: readonly ['created_at', 'updated_at']
    max_page_size: 100
    content_page_chars: 12000
    raw_user_text_routing: false
  }
  coverage: {
    read_model: 'note-service.v1'
    truthful_pagination: true
    exact_content_pagination: true
  }
  unavailable_reason: string | null
  readiness?: ToolBrokerReadinessDisclosure
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerWorkspaceReadCapability {
  id: 'workspace.read'
  version: '2.0.0'
  available: boolean
  purpose: string
  when_to_use: string
  when_not_to_use: string
  tool: 'workspace_read'
  operations: readonly ['read']
  modes: readonly ['read']
  constraints: {
    server_tenant_authority: true
    /** Derived from the one domain constant, so the card cannot name a domain nothing serves. */
    domains: readonly string[]
    domain_contract: 'typed_enum'
    registry_resolution: 'server_start'
    max_items: 100
  }
  coverage: {
    envelope: 'sara.read-adapter.v1'
    explicit_continuation: true
    negative_claims_governed: true
  }
  unavailable_reason: string | null
  readiness?: ToolBrokerReadinessDisclosure
  rollout: ToolBrokerEffectiveRollout
}

export interface ToolBrokerCapabilitySnapshot {
  schema: 'sara.toolbroker.capability-snapshot.v1'
  generated_at: string
  tenant_id: string
  capabilities: ToolBrokerCapabilityAvailability[]
  /** Present on graph snapshots produced by builder v1.1.0 and newer. */
  adapter_manifests?: ToolBrokerAdapterManifestRecord[]
  connector_catalog: ToolBrokerConnectorCatalogConnection[]
  email_intelligence: ToolBrokerEmailIntelligenceCapability
  opportunity_research: ToolBrokerOpportunityResearchCapability
  source_chain: ToolBrokerSourceChainCapability
  evidence_dossier_create: ToolBrokerCaseResearchCapability
  source_summary_create: ToolBrokerBriefCapability
  /** Optional only for snapshots persisted before Evidence Research was disclosed. */
  evidence_research?: ToolBrokerEvidenceResearchCapability
  youtube_transcript?: import('../youtube/capability').YouTubeCapability
  memory_firewall: ToolBrokerMemoryFirewallCapability
  atomic_context_read: ToolBrokerAtomicContextReadCapability
  public_web: ToolBrokerPublicWebCapability
  task_retrieval: ToolBrokerTaskRetrievalCapability
  document_retrieval: ToolBrokerDocumentRetrievalCapability
  document_compare?: ToolBrokerDocumentCompareCapability
  asset_text_read?: ToolBrokerAssetTextReadCapability
  note_retrieval?: ToolBrokerNoteRetrievalCapability
  workspace_read?: ToolBrokerWorkspaceReadCapability
  graph_errors: Array<{
    code: string
    connection_id: string | null
    message: string
  }>
}

export interface ToolBrokerPersistedCapabilitySnapshot extends ToolBrokerCapabilitySnapshot {
  snapshot_ref: ToolBrokerCapabilitySnapshotReference
}

export interface MocoLatestInvoicesIntent extends ToolBrokerIntent {
  operation: 'read'
  entity: 'invoice'
  mode: 'latest_n'
  provider: 'moco'
  count: number
  result_level: 'preview'
  connection_id?: string
}

export interface ToolBrokerProviderRequest {
  method: 'GET' | 'MCP'
  path: string
  query: Record<string, string | number | boolean>
  mcp_arguments?: Record<string, unknown>
}

export interface ToolBrokerNormalizationContext {
  connection_ref: string
  source_mode: ToolBrokerSourceMode
  fetched_at: string
  freshness_status?: ToolBrokerFreshnessStatus
  source_updated_at?: string | null
  request_ref?: string | null
  /** Current connected provider identity from an authorized read composition, never model input. */
  connected_provider_user_id?: number | null
  /** Server proof: this Moco collection was paged to exhaustion, never a model argument. */
  moco_complete_collection?: boolean
  /** Server-applied provider status scope; absent means all invoice statuses were read. */
  moco_collection_statuses?: readonly string[]
}

export interface ToolBrokerWarning {
  code:
    | 'UNDECLARED_CONTEXT_FIELD_DROPPED'
    | 'DUPLICATE_RECORD'
    | 'INVALID_AMOUNT'
    | 'INVALID_DATE'
    | 'INVALID_RECORD'
    | 'MISSING_EXTERNAL_ID'
    | 'RESULT_COUNT_INCOMPLETE'
    | 'PARTIAL_RESULT'
    | 'PAGINATION_LIMIT_REACHED'
    | 'UNSUPPORTED_FILTER'
    | 'UNSUPPORTED_SORT'
    | 'TEXT_TRUNCATED'
    /**
     * The result window is full, so records may lie beyond it: it holds one end of the order only.
     * The message names the input that reads the other end (order_by).
     */
    | 'RESULT_WINDOW_LIMITED'
    /** Two or more leading records share the date the read is ordered by. */
    | 'RESULT_ORDER_TIE'
    /** An outgoing query key the provider's discovered operation does not declare; it was dropped. */
    | 'PROVIDER_PARAMETER_NOT_DECLARED'
    /** The discovery carries no parameter list for this operation, so nothing could be verified. */
    | 'PROVIDER_PARAMETER_SURFACE_UNKNOWN'
    /** The provider has no free-text search here; the adapter filtered the returned page itself. */
    | 'SEARCH_FILTERED_CLIENT_SIDE'
    /** A Moco invoice aggregate was requested; totals wait for complete provider-page coverage. */
    | 'MOCO_AGGREGATE_AWAITING_COVERAGE'
    /** The Moco invoice aggregate could not be verified, so its totals are withheld. */
    | 'MOCO_AGGREGATE_NOT_READY'
    /** A `query` was given on a mode that does not filter by it; the records are unfiltered. */
    | 'QUERY_NOT_APPLIED'
    /** A Moco invoice customer query was resolved to a Moco company and filtered by company_id. */
    | 'MOCO_CUSTOMER_MATCHED'
    /** No Moco company matched the customer query; Moco's full-text term search was used instead. */
    | 'MOCO_CUSTOMER_NOT_MATCHED'
    /** A Dolibarr invoice customer name was resolved to a thirdparty and filtered by its id. */
    | 'DOLIBARR_CUSTOMER_MATCHED'
    /** The Dolibarr customer name was not applied; the invoices are not filtered by customer. */
    | 'DOLIBARR_CUSTOMER_NOT_MATCHED'
  message: string
  field?: string
  record_ref?: string
}

export interface ToolBrokerTrustMetadata {
  tier: 'connected_provider'
  data_classification: 'untrusted_observation'
  prompt_authority: false
  tool_control_authority: false
}

export interface ToolBrokerFreshness {
  source_mode: ToolBrokerSourceMode
  status: ToolBrokerFreshnessStatus
  fetched_at: string
  source_updated_at: string | null
}

export interface ToolBrokerCoverage {
  /** Provider discussion scope total, before any later adapter free-text filter. */
  source_total?: ConnectorReadTotal
  /** Role counts describe only these returned records, including after local filters. */
  role_counts_scope?: 'returned_records'
  role_counts_record_count?: number
  connected_provider_user_id?: number | null
  assigned_to_me_count?: number | null
  created_by_me_count?: number | null
  owner_is_me_count?: number | null
  mentioned_to_me_count?: number | null
  role_unknown_counts?: Record<string, number>
  status: ToolBrokerCoverageStatus
  scope: 'requested_window' | 'search_scope' | 'record_scope'
  completeness?: 'complete_for_request' | 'exhaustive_for_scope' | 'bounded' | 'partial' | 'unknown'
  /**
   * What the MODEL asked for. Under `coverage_goal: 'exhaustive'` the delivery budget is widened
   * to the provider's page, but that widening must never overwrite the request — deciding
   * "complete" against the provider's own page size is what made `complete_for_request`
   * unfalsifiable. Absent when the caller sent no count (an un-narrowed knowledge page); the
   * byte-limited returned page must never be reported as a requested count.
   */
  requested_count?: number
  returned_count: number
  /** How many records the provider handed back before the adapter sliced or filtered them. */
  provider_returned_count?: number
  /** Present when the free-text match was applied by the adapter, not by the provider. */
  filter_mode?: 'client_side' | 'local_typed'
  /** Records the client-side filter examined, i.e. everything the bounded page contained. */
  filtered_from_n?: number
  /** Whether the provider itself applied the free-text query. `false` forbids a negative claim. */
  provider_query_applied?: boolean
  examined_count: number
  normalized_count: number
  omitted_count: number
  provider_page: number | null
  provider_page_size: number
  semantic_sort: {
    field: string
    direction: 'asc' | 'desc'
  }
  provider_sort: {
    field: string
    direction: 'asc' | 'desc'
    expression: string
  } | null
  has_more: boolean | null
  negative_claims_allowed: boolean
  /** Source-owned window facts for the bounded canonical email retrieval capability. */
  mailbox_window?: {
    requested_per_mailbox: number
    mailbox_count: number
    examined_message_count: number
    matching_message_count: number
    oldest_message_at: string | null
    newest_message_at: string | null
    fully_searched: boolean
    requested_query_term_count: number
    searched_query_term_count: number
    dropped_query_term_count: number
    disclosure: string
  }
}

export interface MocoInvoiceMoneyTotal {
  currency: string
  invoice_count: number
  credit_count: number
  invoice_total: string
  /** Positive credit magnitude; subtract this from invoice_total to get net_total. */
  credit_total: string
  net_total: string
}

export interface MocoInvoiceStatusMoneyTotal extends MocoInvoiceMoneyTotal {
  status: string
}

/** One calendar month (by invoice date) of a Moco aggregate; zero months are present with 0.00. */
export interface MocoInvoiceMonthTotal {
  /** Calendar month `YYYY-MM` of the invoice `date`, the same field the period filter uses. */
  month: string
  invoice_count: number
  credit_count: number
  invoice_total: string
  credit_total: string
  net_total: string
}

/** One currency's gap-free monthly series covering every month the period touches. */
export interface MocoInvoiceMonthlySeries {
  currency: string
  months: MocoInvoiceMonthTotal[]
}

/** Explicitly period-scoped Moco result; totals exist only after the complete API window is read. */
export interface MocoInvoiceAggregate {
  status: 'complete' | 'not_ready'
  period: { date_from: string; date_to: string }
  coverage: { page_count: number; invoice_count: number; exhausted: boolean }
  /** Present when the request asked for group_by=month. */
  group_by?: 'month'
  totals_by_currency?: MocoInvoiceMoneyTotal[]
  totals_by_status_currency?: MocoInvoiceStatusMoneyTotal[]
  /** group_by=month only: one series per currency, never converted, with every month listed. */
  monthly_totals_by_currency?: MocoInvoiceMonthlySeries[]
  reason?:
    | 'coverage_incomplete'
    | 'query_parameters_unverified'
    | 'invoice_data_incomplete'
    | 'coverage_goal_not_exhaustive'
}

/** Fixed business view over the entire authorized non-status scope, independent of caller status. */
export interface MocoOpenInvoiceView {
  amount_basis: 'net'
  status: 'complete' | 'not_ready'
  included_statuses: readonly string[]
  excluded_statuses: readonly string[]
  records: ToolBrokerSemanticPreview[]
  /** Global count is unknown until complete source and valid invoice data are proven. */
  invoice_count: number | null
  totals_by_currency?: Array<{ currency: string; invoice_count: number; credit_count: number; total: string }>
  totals_by_status_currency?: Array<{ status: string; currency: string; invoice_count: number; credit_count: number; total: string }>
  reason?: 'invoice_data_incomplete' | 'coverage_incomplete'
}

export interface ToolBrokerProvenance {
  provider: string
  connection_ref: string
  resource: string
  operation: string
  request_ref: string | null
  adapter: {
    id: string
    version: string
  }
  source_refs: string[]
}

export interface ToolBrokerTaskScope {
  query_applied: boolean
  query_match_count: number
  structural_scope_count: number
  /** Applied task creation-time window. Supplied endpoints are inclusive UTC instants. */
  date_range?: {
    field: 'created_at'
    from: string | null
    to: string | null
    timezone: 'UTC'
    bounds: 'inclusive'
  }
}

export interface MocoInvoicePreview {
  ref: string
  provider: 'moco'
  entity: 'invoice'
  external_id: string
  identifier: string | null
  date: string | null
  due_date: string | null
  customer_id: string | null
  customer_name: string | null
  status: string | null
  net_total: number | null
  gross_total: number | null
  currency: string | null
}

export interface MocoInvoiceCustomerFilter {
  query: string
  /** `matched`: filtered by company_id. Otherwise Moco's full-text `term` search was used. */
  status: 'matched' | 'not_matched' | 'lookup_unavailable'
  applied_as: 'company_id' | 'term' | 'not_applied'
  company_id: string | null
  company_name: string | null
  /** Other companies that matched equally well; a different one can be selected by exact name. */
  alternatives: Array<{ id: string; name: string }>
}

export interface DolibarrInvoiceCustomerFilter {
  query: string
  /** `matched`: a thirdparty was found. Only `applied_as` says whether the filter was sent. */
  status: 'matched' | 'not_matched' | 'lookup_unavailable'
  applied_as: 'thirdparty_ids' | 'not_applied'
  thirdparty_id: string | null
  thirdparty_name: string | null
  /** Other thirdparties that matched equally well; a different one can be selected by exact name. */
  alternatives: Array<{ id: string; name: string }>
}

export interface ToolBrokerReadResult<TRecord> {
  status: 'success' | 'partial'
  intent: {
    operation: ToolBrokerOperation
    entity: string
    mode: string
    provider: string
    /** Absent when the caller sent no count; never synthesized from the returned page. */
    count?: number
    coverage_goal: 'bounded' | 'sufficient' | 'exhaustive'
    result_level: ToolBrokerResultLevel
    /** The filter the caller asked for; echoed so a dropped filter cannot look applied. */
    query?: string
    /** Explicit caller-selected web locale; resolved defaults are recorded separately in locale. */
    country?: string
    language?: string
    /** Exact structured filters, echoed so provider/local application can be assessed. */
    filters?: Record<string, unknown>
  }
  records: TRecord[]
  /** Original metadata for every admitted source page; records stay in the canonical array. */
  page_metadata?: Array<Omit<ToolBrokerReadResult<TRecord>, 'records' | 'page_metadata'>>
  locale?: SearchResponse['locale']
  search_passes?: SearchResponse['search_passes']
  /** Capability-owned continuation, present only when that normalized read contract supports it. */
  continuation?: {
    supported: boolean
    token: string | null
  }
  /** Present when a first-party Read Adapter produced the records. */
  read_adapter_meta?: ReadAdapterMeta
  /** Canonical page metadata when the selected capability is a paginated first-party read. */
  page_info?: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
  /** Unpaginated status totals for the read scope. Absent status keys are unknown, not zero. */
  status_totals?: Record<string, number>
  /** Moco invoice net aggregate; present only for a complete, explicit period read. */
  moco_invoice_aggregate?: MocoInvoiceAggregate
  /** Tool-owned open definition and exact totals; never a model-selected subset. */
  moco_open_invoices?: MocoOpenInvoiceView
  /** Moco invoice list reads with a customer query: which customer the filter resolved to. */
  moco_customer_filter?: MocoInvoiceCustomerFilter
  /** Dolibarr invoice list reads with a customer name: which thirdparty the filter resolved to. */
  dolibarr_customer_filter?: DolibarrInvoiceCustomerFilter
  /** Query matches and the query-independent structured task scope, when this is a task read. */
  task_scope?: ToolBrokerTaskScope
  coverage: ToolBrokerCoverage
  freshness: ToolBrokerFreshness
  provenance: ToolBrokerProvenance
  trust: ToolBrokerTrustMetadata
  warnings: ToolBrokerWarning[]
}

export interface ToolBrokerSemanticPreview {
  /** Additive display wording; source status and selector fields remain unchanged. */
  display_labels?: { de: Record<string, string> }
  ref: string
  provider: string
  entity: string
  external_id: string
  title: string | null
  subtitle: string | null
  date: string | null
  customer_id: string | null
  customer_name: string | null
  status: string | null
  amount: number | null
  currency: string | null
  fields: Record<string, unknown>
}
