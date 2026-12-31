import type {
  ToolBrokerCapabilityProbeReadiness,
  ToolBrokerCaseResearchCapability,
  ToolBrokerMemoryFirewallCapability,
  ToolBrokerOpportunityResearchCapability,
  ToolBrokerBriefCapability,
  ToolBrokerAtomicContextReadCapability,
  ToolBrokerPublicWebCapability,
  ToolBrokerTaskRetrievalCapability,
  ToolBrokerDocumentRetrievalCapability,
  ToolBrokerNoteRetrievalCapability,
  ToolBrokerAssetTextReadCapability,
  ToolBrokerDocumentCompareCapability,
  ToolBrokerWorkspaceReadCapability,
  ToolBrokerEvidenceResearchCapability,
} from '../types'
import { ATOMIC_CONTEXT_READ_PROFILES } from '../../services/atomic-units/AtomicContextProfileContract'
import { WORKSPACE_READ_DOMAINS } from '../../services/read-adapters/domains'
import type { SearchProviderReadiness } from '../../services/SearchService'

export { ATOMIC_CONTEXT_READ_PROFILES }

export interface ReservedDisabledSemanticCapabilityRef {
  readonly capability_id: string
  readonly capability_version: '1.0.0'
  readonly state: 'reserved_disabled'
  readonly instruction_authority: false
}

const reservedDisabledSemanticCapabilities = [
  'semantics.resolve',
  'semantics.represent',
  'semantics.evidence.read',
  'semantics.explain',
  'semantics.procedure.resolve',
  'semantics.source.configure',
  'semantics.processing.reprocess',
] as const

/**
 * `semantics.wiki.edit` (AU7.semantic-wiki-actions) has also been promoted out
 * of this list. It is the governed identity of the wiki item actions
 * (Confirm / Correct / Withdraw) owned by
 * `apps/core/src/services/semantic-memory/wiki/ObjectWikiItemActionService.ts`,
 * registered in the ownership registry with explicit operator activation, per
 * docs/atomic-units/au-llm-wiki-e2e-design-2026-08-28.md section E. It is a
 * server-side write identity only: it has no capability card, no tool, and is
 * never disclosed to a model.
 *
 * `semantics.context.read` (AU4.context-read / C5) has been promoted out of
 * this list: it is now a registered, rollout-gated capability owned by
 * `apps/core/src/services/atomic-units/AtomicContextReadCapability.ts`, with
 * `atomic-context.read` as its pre-cutover compatibility alias. See
 * `apps/core/src/toolbroker/governance/CapabilityOwnershipRegistry.ts` and
 * docs/SARA-Semantic-Memory-Wave-1-Production-Spec.md:2002.
 *
 * F0 identity reservations only. These references are intentionally excluded
 * from every runtime capability-card and tool list.
 */
export const reservedDisabledSemanticCapabilityRefs: readonly ReservedDisabledSemanticCapabilityRef[] =
  Object.freeze(
    reservedDisabledSemanticCapabilities.map((capabilityId) =>
      Object.freeze({
        capability_id: capabilityId,
        capability_version: '1.0.0' as const,
        state: 'reserved_disabled' as const,
        instruction_authority: false as const,
      })
    )
  )

/**
 * `atomic-units.wiki-projection@1.0.0` (AU6 object wiki) is a governed *writer* identity, not a
 * model-callable tool: the read route and the `knowledge` read domain consume the page, the model
 * never invokes the projection. It is therefore deliberately absent from
 * `internalToolBrokerCapabilityRefs` and from every capability card, so it adds zero bytes to the
 * bounded model manifest (ledger: the floor is already over budget). The rollout
 * decision row it needs is owned in `CapabilityOwnershipRegistry.ts`.
 */
export const objectWikiProjectionCapabilityRef = Object.freeze({
  capability_id: 'atomic-units.wiki-projection',
  capability_version: '1.0.0',
  disclosure: 'internal',
  model_callable: false,
} as const)

export const internalToolBrokerCapabilityRefs = [
  { capability_id: 'sara.email_intelligence.signals', capability_version: '1.0.0' },
  { capability_id: 'opportunity.research', capability_version: '1.0.0' },
  { capability_id: 'sara.source_chain.trace', capability_version: '1.0.0' },
  { capability_id: 'case.research', capability_version: '1.0.0' },
  { capability_id: 'toolbroker.brief', capability_version: '1.0.0' },
  { capability_id: 'workspace.evidence-research', capability_version: '2.0.0' },
  { capability_id: 'memory.firewall', capability_version: '1.0.0' },
  { capability_id: 'atomic-context.read', capability_version: '1.0.0' },
  { capability_id: 'sara.web.research', capability_version: '1.0.0' },
  { capability_id: 'sara.task.retrieval', capability_version: '1.0.0' },
  { capability_id: 'sara.document.retrieval', capability_version: '1.0.0' },
  { capability_id: 'sara.asset.text.read', capability_version: '1.0.0' },
  { capability_id: 'document.compare', capability_version: '1.0.0' },
  { capability_id: 'sara.note.retrieval', capability_version: '1.0.0' },
  { capability_id: 'sara.youtube.transcript', capability_version: '1.0.0' },
  // 2.0.0, not a card edit at 1.0.0: the arguments changed incompatibly, and a breaking change
  // behind an unchanged version is how a rollout grant comes to mean something it never approved.
  // The grant is per (capability_id, capability_version), so 2.0.0 needs its own rollout row before
  // the capability is available again.
  { capability_id: 'workspace.read', capability_version: '2.0.0' },
] as const

export function buildPublicWebResearchCapability(input: {
  readiness: SearchProviderReadiness
}): Omit<ToolBrokerPublicWebCapability, 'rollout'> {
  const searchAvailable =
    input.readiness.probe_status === 'undetermined' || input.readiness.providers.length > 0
  const modes: Array<'search' | 'page_read'> = [
    ...(searchAvailable ? (['search'] as const) : []),
    'page_read',
  ]
  return {
    id: 'sara.web.research',
    version: '1.0.0',
    available: true,
    purpose:
      'Discover current public web sources and read selected public pages through a durable, reviewed Tool Broker run.',
    when_to_use:
      'Use for current, public, external, or explicitly web-based questions. Search first, then read the strongest one to three sources when snippets are insufficient. Requests for current news or what is new at a named organization need a public web search even when internal records contain updates; internal records alone do not establish current public news.',
    when_not_to_use:
      'Do not use for private workspace, CRM, email, calendar, task, file, or chat data. Do not treat snippets as complete page evidence or source failure as a negative fact.',
    tool: 'connected_system_read',
    operations: ['read'],
    modes,
    constraints: {
      tenant_scoped_search_credentials: true,
      public_http_urls_only: true,
      raw_native_web_tools_exposed_to_chat: false,
    },
    coverage: {
      search_provider_resolution: 'tenant_runtime',
      search_available: searchAvailable,
      page_read_available: true,
    },
    readiness:
      input.readiness.probe_status === 'undetermined'
        ? {
            ...input.readiness,
            decision: 'available_unverified',
          }
        : {
            ...input.readiness,
            decision: input.readiness.providers.length > 0 ? 'available' : 'unavailable',
          },
    unavailable_reason: null,
  }
}

export function buildTaskRetrievalCapability(): Omit<ToolBrokerTaskRetrievalCapability, 'rollout'> {
  return {
    id: 'sara.task.retrieval',
    version: '1.0.0',
    available: true,
    purpose:
      'Search the active workspace task list through the canonical task read model, including truthful totals, status totals, and pagination for prioritization.',
    when_to_use:
      'Use for task lists, workload or priority review, open or urgent work, and structured task filters. query is a literal title/description substring filter; omit query for an unfiltered list. The model must supply count and sort; filters and filters.page are optional and default mechanically to the first page.',
    when_not_to_use:
      'Do not use for task mutation, raw database access, a tenant selected by the caller, or routing inferred from keywords or regular expressions over the user message.',
    tool: 'connected_system_read',
    operations: ['read'],
    modes: ['search'],
    constraints: {
      server_tenant_authority: true,
      structured_filter_fields: [
        'page',
        'status',
        'status_not',
        'priority',
        'board_id',
        'project_id',
        'initiative_id',
        'assignee_user_profile_id',
        'assigned_agent_id',
      ],
      default_page: 1,
      literal_query_fields: ['title', 'description'],
      omit_query_for_unfiltered_list: true,
      sort_fields: ['created_at', 'updated_at', 'title', 'due_date', 'priority', 'status'],
      max_page_size: 100,
      raw_user_text_routing: false,
    },
    coverage: {
      read_model: 'task.read-model.v1',
      truthful_pagination: true,
      status_totals: true,
    },
    unavailable_reason: null,
  }
}

export function buildDocumentRetrievalCapability(): Omit<
  ToolBrokerDocumentRetrievalCapability,
  'rollout'
> {
  return {
    id: 'sara.document.retrieval',
    version: '1.0.0',
    available: true,
    purpose:
      'Search or list bounded document metadata and original audio recordings with current stored transcripts from the active workspace asset library through the canonical tenant-scoped workspace document read model.',
    when_to_use:
      'Use for named recordings with stored transcripts, the latest or recent documents, a bounded document list, or document discovery by a model-selected title, filename, description, or current stored-text query. Preview asset_id and asset_version_id are distinct: use both verbatim for asset text reads, never infer a version from an asset ID. text_readiness describes stored current text; status ready does not. Known audio-derived metadata without text is excluded; a derivative never substitutes for unread original content. The model must supply count and the supported structured sort. If the source changes after discovery, repeat discovery rather than substitute another version. While coverage.has_more is true and result.continuation.token is non-null, repeat the exact read with that token as document_cursor to continue.',
    when_not_to_use:
      'Do not use for document bytes, full extracted text, OCR, proof across multiple sources, or corpus-wide negative claims. Do not route here from keywords or regular expressions over raw user text; the primary model selects this capability.',
    tool: 'connected_system_read',
    operations: ['read'],
    modes: ['search'],
    constraints: {
      server_tenant_authority: true,
      asset_type: 'document_or_audio_with_current_text',
      optional_query: true,
      sort_fields: ['created_at'],
      sort_directions: ['desc'],
      max_page_size: 100,
      continuation_field: 'document_cursor',
      continuation_token: 'opaque_tenant_and_query_bound',
      no_ai_usage_excluded: true,
      raw_user_text_routing: false,
    },
    coverage: {
      read_model: 'workspace-document.discovery.v1',
      truthful_has_more: true,
      resumable_pagination: true,
      content_read_included: false,
    },
    unavailable_reason: null,
  }
}

type AssetReadInput = import('zod').input<typeof import('../../ai-employees/canonical/tools/schemas').exposedToolSchemas.connected_system_read>

/** Both the manifest template and pinned source reads use the public, server-paged contract. */
export function assetTextReadRequest(version: string, assetId: string, versionId: string,
  coverage: AssetReadInput['coverage_goal'], maxChars?: number) {
  const card = buildAssetTextReadCapability()
  return {
    capability_id: card.id, capability_version: version, entity: 'asset', mode: 'read',
    asset_id: assetId, asset_version_id: versionId, coverage_goal: coverage, max_chars: maxChars ?? card.constraints.text_page_chars,
  } satisfies AssetReadInput
}

export function buildAssetTextReadCapability(): Omit<ToolBrokerAssetTextReadCapability, 'rollout'> {
  return {
    id: 'sara.asset.text.read',
    version: '1.0.0',
    available: true,
    purpose:
      'Read the complete extracted text of one exact readable asset version through a durable Broker run.',
    when_to_use:
      'Use whenever an attached asset excerpt is insufficient. Supply its exact asset_id and asset_version_id, entity=asset, mode=read and max_chars=12000. Supply coverage_goal and repeat the same read with page=next until access.has_more=false. Distinguish returned range coverage from stored extraction coverage.',
    when_not_to_use:
      'Do not substitute another asset or version, treat a preview as a storage limit, claim missing text on denied or unknown access, or claim complete source coverage when extraction coverage is partial or unknown.',
    tool: 'connected_system_read',
    operations: ['read'],
    modes: ['read'],
    constraints: {
      exact_version_required: true,
      server_tenant_authority: true,
      text_page_chars: 12000,
    },
    coverage: { version_and_hash_bound_continuation: true, explicit_source_coverage: true },
    unavailable_reason: null,
  }
}

/** On-demand exotic behind the existing Broker read; never a new native tool. */
export function buildDocumentCompareCapability(): Omit<ToolBrokerDocumentCompareCapability, 'rollout'> {
  return {
    id: 'document.compare' as const,
    version: '1.0.0' as const,
    available: true,
    purpose: 'Align and diff two exact document versions, with original quotes, pages and explicit extraction coverage. No AI call or interpretation.',
    when_to_use: 'Use document.compare whenever the user asks to compare two versions or documents, including contracts and NDAs. Discover their exact asset/version pins first if needed. Set entity=document, mode=compare, asset_id and asset_version_id for the left version; compare_with supplies the right pair. Cite each pair using its pages and exact quotes from both versions, and report the top-level pages_read for both. Read all parts using document_cursor until has_more=false. For an oversized pair, concatenate clause_comparison_json fragments by pair_index and character_start before interpreting it. The main loop explains the meaning from the complete evidence.',
    when_not_to_use: 'Do not claim a complete document comparison from partial extraction or missing page provenance, substitute another version, infer semantic equivalence from token overlap, or treat mechanical alignment as legal judgment.',
    tool: 'connected_system_read' as const,
    operations: ['read'] as const,
    modes: ['compare'] as const,
    constraints: { server_tenant_authority: true, exact_versions_required: true,
      canonical_asset_text_reader: true, no_ai_usage_enforced: true, ai_calls: false,
      continuation_field: 'document_cursor', text_page_chars: 12000 },
    coverage: { complete_available_text_read: true, missing_pages_explicit: true,
      exact_version_and_content_hash_bound_continuation: true, semantic_judgment: false },
    unavailable_reason: null,
  }
}

export function buildNoteRetrievalCapability(): Omit<ToolBrokerNoteRetrievalCapability, 'rollout'> {
  return {
    id: 'sara.note.retrieval',
    version: '1.0.0',
    available: true,
    purpose:
      'Search Workspace Notes or read one selected note through the canonical tenant-scoped Notes model with explicit page coverage.',
    when_to_use:
      'Use for Workspace Notes, recent notes, note discovery, and the bounded content of one selected note. Search pages and exact-note content pages both report total pages and continuation state.',
    when_not_to_use:
      'Do not use a Pipedrive or other connector Notes resource as the first-level Workspace Notes model. Do not infer routing from raw user-text keywords and do not claim complete coverage while page_info reports another page.',
    tool: 'connected_system_read',
    operations: ['read'],
    modes: ['search', 'read'],
    constraints: {
      server_tenant_authority: true,
      workspace_model: 'notes',
      connector_notes_secondary_only: true,
      default_page: 1,
      searchable_fields: ['title', 'preview_text', 'content'],
      sort_fields: ['created_at', 'updated_at'],
      max_page_size: 100,
      content_page_chars: 12_000,
      raw_user_text_routing: false,
    },
    coverage: {
      read_model: 'note-service.v1',
      truthful_pagination: true,
      exact_content_pagination: true,
    },
    unavailable_reason: null,
  }
}

export function buildWorkspaceReadCapability(): Omit<ToolBrokerWorkspaceReadCapability, 'rollout'> {
  return {
    id: 'workspace.read',
    version: '2.0.0',
    available: true,
    purpose:
      "Read the user's own calendar, email, contacts, tasks, notes, documents, initiatives, companies, Boards, chat history, recorded knowledge and recorded activity, plus the reviewed global SARA Help catalogue, through one typed, tenant-authoritative envelope that reports whether the result can carry the answer.",
    when_to_use:
      'Primary door for the calendar, the mailbox, the contacts, the task board, workspace notes and documents, the projects (initiatives), the companies, visible Boards, this user\'s own past conversations, what SARA has recorded about a subject, and this user\'s own recent activity: use it for any question about the user\'s own calendar, email, contacts, tasks, notes, documents, projects, companies, visible Boards and their records, what was discussed with SARA before, what SARA knows about one person or one project, what the user has recently worked on, or where one object or task is getting stuck. Board directory reads use domain=board read_mode=list; record queries require a visible board_id and use read_mode=query_page with the Board filter/sort syntax. Continue a partial Board query with board_cursor from read_adapter_meta.continuation.token; a sort alone does not establish a population-wide extremum. Questions about using SARA are answered from Product Help, a static global catalogue that requires an explicit de or en locale. Projects are initiatives here. Pick the domain, declare answer_contract, and supply only the selectors the question actually provides. For "what do you know about X", read domain=knowledge read_mode=object without count and without section for the recorded object page, and also read domain=knowledge read_mode=search with name=<person> or object_type plus the resolved record_ref for the separate older knowledge store; omit count for its default historical page. The object page does not cover historical summaries, even when its own page coverage is complete. Historical search resolves an explicit person name through the contacts or matches an explicit entity reference; it never extracts a subject from the question. Without a subject selector it searches the question as before. Omit section. Complete both authorized reads before answering; state each historical record\'s returned Stand date and do not describe it as fresh knowledge. Keep that summary date distinct from dates of its cited source events. While coverage.has_more is true and read_adapter_meta.continuation.token is present, read the same mode again with that knowledge_cursor before answering. A missing token leaves the disclosed source gap unresolved; tell the user what each store did not cover. For "what has this person been working on" read domain=activity read_mode=recents; for "where is work getting stuck" read domain=activity read_mode=object_behavior or task_support on the object or task in question.',
    when_not_to_use:
      'Do not use for mutation, executing Product Help action keys, public web research, connected third-party systems, cross-source orchestration, or deciding whether more sources are necessary.',
    tool: 'workspace_read',
    operations: ['read'],
    modes: ['read'],
    constraints: {
      server_tenant_authority: true,
      // Derived, never restated: a card that lists a domain the registry cannot serve advertises a
      // capability that refuses after the model has already committed to a plan.
      domains: WORKSPACE_READ_DOMAINS,
      domain_contract: 'typed_enum',
      registry_resolution: 'server_start',
      max_items: 100,
    },
    coverage: {
      envelope: 'sara.read-adapter.v1',
      explicit_continuation: true,
      negative_claims_governed: true,
    },
    unavailable_reason: null,
  }
}

export function buildAtomicContextReadCapability(input: {
  available: boolean
  unavailableReason: string | null
}): Omit<ToolBrokerAtomicContextReadCapability, 'rollout'> {
  return {
    id: 'atomic-context.read',
    version: '1.0.0',
    available: input.available,
    purpose:
      'Read bounded, policy-visible Atomic Context with explicit lineage, contradictions, coverage, omissions, and continuation state.',
    when_to_use:
      'Use when current object context or one frozen semantic context profile is required with source lineage and coverage.',
    when_not_to_use:
      'Do not use to mutate Atomic Units, recover policy-hidden source content, or treat omitted or unavailable context as a negative fact.',
    tool: 'connected_system_read',
    profiles: ATOMIC_CONTEXT_READ_PROFILES,
    operations: ['read'],
    constraints: {
      max_items: 100,
      prompt_authority: false,
      raw_atomic_unit_write_allowed: false,
    },
    raw_atomic_unit_write_allowed: false,
    unavailable_reason: input.unavailableReason,
  }
}

export function buildOpportunityResearchCapability(input: {
  available: boolean
  readiness?: ToolBrokerCapabilityProbeReadiness
  unavailableReason: string | null
  coverage?: {
    measurement_status: 'measured' | 'partial' | 'undetermined'
    message_count: number | null
    prepared_signal_count: number | null
    configured_mailbox_count: number | null
    metadata_candidate_retrieval_available: boolean
  } | null
}): Omit<ToolBrokerOpportunityResearchCapability, 'rollout'> {
  return {
    id: 'opportunity.research',
    version: '1.0.0',
    available: input.available,
    readiness: { probe_status: input.readiness?.probe_status ?? 'undetermined' },
    purpose:
      'Run adaptive indexed inbound-email retrieval, exact semantic opportunity review, and reply/noise coverage checks, returning qualified candidates plus explicit exclusions, unknowns, and continuation state.',
    when_to_use:
      'Use when the user asks about missed inbound project, lead, inquiry, quote, proposal, consulting, or implementation opportunities in email.',
    when_not_to_use:
      'Do not use for a simple exact-message lookup, attachment proof, or a complete no-reply claim when corpus or owned-identity coverage is partial.',
    tool: 'opportunity_research',
    profiles: ['missed_unanswered_inbound_requests'],
    coverage: {
      measurement_status: input.coverage?.measurement_status ?? 'undetermined',
      coverage_loaded:
        Boolean(input.coverage) && input.coverage?.measurement_status !== 'undetermined',
      message_count: input.coverage?.message_count ?? null,
      prepared_signal_count: input.coverage?.prepared_signal_count ?? null,
      configured_mailbox_count: input.coverage?.configured_mailbox_count ?? null,
      metadata_candidate_retrieval_available:
        input.coverage?.metadata_candidate_retrieval_available ?? false,
    },
    unavailable_reason: input.unavailableReason,
  }
}

export function buildMemoryFirewallCapability(input: {
  available: boolean
  readiness?: ToolBrokerCapabilityProbeReadiness
  unavailableReason: string | null
}): Omit<ToolBrokerMemoryFirewallCapability, 'rollout'> {
  return {
    id: 'memory.firewall',
    version: '1.0.0',
    available: input.available,
    readiness: { probe_status: input.readiness?.probe_status ?? 'undetermined' },
    purpose:
      'Resolve object identity and create evidence-linked relation or memory candidates without allowing the model to mutate canonical relations or durable memory.',
    when_to_use:
      'Use when reusable identity, relationship, or memory context should be proposed from explicit evidence and reviewed under tenant policy.',
    when_not_to_use:
      'Do not use to bypass human review, promote sensitive memory, merge ambiguous identities, or treat a ranking score as truth.',
    tools: [
      'item_find_by_name',
      'relationship_propose',
      'knowledge_entry_propose',
      'pending_proposals_read',
    ],
    policies: {
      model_can_propose: true,
      model_can_promote: false,
      deterministic_auto_accept_only: true,
      sensitive_memory_requires_human_review: true,
    },
    unavailable_reason: input.unavailableReason,
  }
}

export function buildCaseResearchCapability(input: {
  available: boolean
  readiness?: ToolBrokerCapabilityProbeReadiness
  unavailableReason: string | null
  workplannerReady: boolean
  sourceChainReady: boolean
  dossierStoreReady: boolean
  measurementStatus?: 'measured' | 'partial' | 'undetermined'
  visualPageAvailableCount?: number | null
  visualPagePendingCount?: number | null
}): Omit<ToolBrokerCaseResearchCapability, 'rollout'> {
  return {
    id: 'case.research',
    version: '1.0.0',
    available: input.available,
    readiness: { probe_status: input.readiness?.probe_status ?? 'undetermined' },
    purpose:
      'Build a durable, auditable evidence dossier from exact source references, source-chain provenance, explicit claim states, contradictions, false positives, and limitations.',
    when_to_use:
      'Use for forensic or proof-oriented research that must persist beyond the chat and distinguish source linkage, document state, transmission state, and visual verification.',
    when_not_to_use:
      'Do not use for a simple keyword lookup, an unsupported negative claim, or a visual/signature conclusion without an available inspected page reference.',
    tool: 'evidence_dossier_create',
    profiles: ['forensic_evidence'],
    budget_profiles: ['balanced', 'deep', 'forensic'],
    coverage: {
      measurement_status:
        input.measurementStatus ?? (input.sourceChainReady ? 'measured' : 'undetermined'),
      workplanner_ready: input.workplannerReady,
      source_chain_ready: input.sourceChainReady,
      dossier_store_ready: input.dossierStoreReady,
      visual_page_available_count: input.visualPageAvailableCount ?? null,
      visual_page_pending_count: input.visualPagePendingCount ?? null,
    },
    unavailable_reason: input.unavailableReason,
  }
}

export function buildToolBrokerBriefCapability(input: {
  available: boolean
  unavailableReason: string | null
  brokerSchemaReady: boolean
  workplannerSchemaReady: boolean
  workerQueueEnabled: boolean
}): Omit<ToolBrokerBriefCapability, 'rollout'> {
  return {
    id: 'toolbroker.brief',
    version: '1.0.0',
    available: input.available,
    purpose:
      'Build one compact, coverage-aware brief from two to eight independent indexed-email or semantic-connector reads through a durable WorkPlanner run.',
    when_to_use:
      'Use when one subject requires a combined view across multiple independent read sources and each source must retain its own freshness, coverage, limitations, and evidence references.',
    when_not_to_use:
      'Do not use for a single-source lookup, a raw provider operation, a write, or a complete negative claim when any relevant source reports partial or unknown coverage.',
    tool: 'source_summary_create',
    source_kinds: ['email_retrieval', 'semantic_connector_read'],
    budget_profiles: ['fast', 'balanced', 'deep'],
    result_modes: ['preview', 'summary'],
    constraints: {
      min_sources: 2,
      max_sources: 8,
      normalized_previews_only: true,
      raw_provider_payloads_allowed: false,
    },
    coverage: {
      broker_schema_ready: input.brokerSchemaReady,
      workplanner_schema_ready: input.workplannerSchemaReady,
      worker_queue_enabled: input.workerQueueEnabled,
    },
    unavailable_reason: input.unavailableReason,
  }
}

export function buildEvidenceResearchCapability(): Omit<
  ToolBrokerEvidenceResearchCapability,
  'rollout'
> {
  return {
    id: 'workspace.evidence-research',
    version: '2.0.0',
    available: true,
    purpose:
      'Plan proof-oriented workspace and public-web research as one durable Tool Broker run with resumable WorkPlanner background handoff.',
    when_to_use:
      'Use for an explicitly requested thorough/background investigation or source-backed report across requester’s active mailboxes, linked docs, or public web pages. Set include_web=true for public web research; the durable run searches and reads pages and delivers its source card in the background. Ordinary brief public or unqualified person/topic lookups remain foreground reads using the existing web search. Supply the research subject and its source/time/output scope, with only subject-specific anchors; exclude unrelated context and separate actions. Coverage defaults to sufficient; exhaustive only for explicitly requested complete source coverage, bounded for selected evidence.',
    when_not_to_use:
      'Ordinary brief mail/fact/verification/citation lookups stay foreground. Private Chat only. Never read another user’s mail; account filters only narrow requester-owned active mailboxes, never grant access.',
    tool: 'connected_system_read',
    operations: ['read'],
    modes: ['research'],
    constraints: {
      server_chat_lineage_authority: true,
      private_chat_thread_required: true,
      requester_active_mailboxes_only: true,
      requested_source_accounts_only_narrow_scope: true,
      durable_workplanner_handoff: true,
      workplanner_is_sole_scheduler: true,
      raw_bodies_in_prompt: false,
    },
    coverage: {
      current_active_requester_mailboxes: true,
      selected_foreign_messages_are_not_read: true,
      resumable_background_work: true,
    },
    readiness: { status: 'unknown', reason: 'not_measured' },
    unavailable_reason: null,
  }
}
