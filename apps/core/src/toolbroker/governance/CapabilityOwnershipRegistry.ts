import { listAtomicContextProfileContracts } from '../../services/atomic-units/AtomicContextProfileContract'
import { ATOMIC_UNIT_AU5_CAPABILITIES } from '../../services/atomic-units/AtomicUnitAu5Routing'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../services/semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import { reservedDisabledSemanticCapabilityRefs } from '../capabilities/InternalCapabilityCards'

/**
 * Canonical ownership and rollout classification for Tool Broker capabilities.
 *
 * This registry covers the bounded semantic capability surface governed by
 * `ToolBrokerRolloutService` and the locked M0 baseline fixtures. It does not
 * replace the broader native-tool catalog; that catalog remains owned by the
 * Canonical-agent tool registry and will be unified in the M1/M3 contracts.
 */
export type ToolBrokerCapabilityGovernance = 'legacy_compatibility' | 'rollout_gated'
export type ToolBrokerCapabilityExposure = 'runtime' | 'fixture_only'
export type ToolBrokerCapabilityAuthorization =
  | 'verified_connection_read'
  | 'governed_write'
  | 'governed_rollout'
  | 'legacy_compatibility'

export interface ToolBrokerCapabilityOwner {
  capability_id: string
  capability_version: string
  owner_module: string
  execution_entrypoints: readonly string[]
  governance: ToolBrokerCapabilityGovernance
  authorization: ToolBrokerCapabilityAuthorization
  exposure: ToolBrokerCapabilityExposure
  fixture_keys: readonly string[]
  baseline_exception: string | null
  /**
   * Allows the coordinator to activate an exact, low-risk capability directly
   * at canary from the unmanaged initial state after scorecard validation.
   * This is an owner declaration, not a user-controlled rollout bypass.
   */
  direct_canary_allowed?: boolean
  /**
   * Allows a platform operator to activate this exact capability directly at
   * the declared live stage. This records an explicit production decision and
   * preserves emergency rollback, but does not require evaluation artifacts.
   */
  operator_activation?: {
    readonly target_stage: 'canary' | 'preferred' | 'default'
    readonly scorecard_required: boolean
  }
}

function capabilityKey(capabilityId: string, capabilityVersion: string): string {
  return `${capabilityId}\u0000${capabilityVersion}`
}

/**
 * Existing deployed capabilities are explicitly compatibility-registered so
 * this guard does not unexpectedly turn off live behavior. Any newly added
 * capability or version is denied until it is registered here with an owner,
 * replay/eval posture, and an explicit rollout policy.
 */
export const toolBrokerCapabilityOwners: readonly ToolBrokerCapabilityOwner[] = [
  {
    capability_id: 'uconnector.mcp.read',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/McpReadAdapter.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception: 'Uses the existing tenant connection and exact, revocable read approval for the discovered MCP operation.',
  },
  {
    capability_id: 'planner_report', capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/writes/PlannerReportCapability.ts',
    execution_entrypoints: ['capability_use'], governance: 'rollout_gated',
    authorization: 'governed_write', exposure: 'runtime', fixture_keys: [],
    baseline_exception: 'Owner-only internal planner mailbox note, B57 S5/R19/R20; exact operator activation required, no external connector effect.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'crm.deal.update',
    capability_version: '1.0.0',
    operator_activation: { target_stage: 'default', scorecard_required: false },
    owner_module: 'apps/core/src/toolbroker/capabilities/GovernedWriteCapabilityCard.ts',
    execution_entrypoints: ['tool_broker_controlled_write'],
    governance: 'rollout_gated',
    authorization: 'governed_write',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Published deal status bindings use the existing proposal, human confirmation, CoreEngine and dispatch fence.',
  },
  {
    capability_id: 'uconnector.governed-write',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/capabilities/GovernedWriteCapabilityCard.ts',
    execution_entrypoints: ['tool_broker_controlled_write'],
    governance: 'rollout_gated',
    authorization: 'governed_write',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Controlled writes use the M14 proposal, confirmation, CoreEngine, audit, and canary gates.',
  },
  {
    capability_id: 'moco.invoice.latest_n',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/MocoInvoiceAdapter.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['latest-moco-invoices'],
    baseline_exception: null,
  },
  {
    capability_id: 'sara.youtube.transcript',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/youtube/host/BrokerService.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Reviewed native first-party YouTube capability. Focused owner/version/asset-scope, protected-caption-egress, durable Broker/WorkPlanner handoff and independent youtube.analysis model-binding proofs cover this implementation outside the locked M0 connector fixture pack. Live use requires an explicit platform-operator decision for the exact tenant and capability version; this does not claim a representative evaluation scorecard or authorize preferred/default promotion.',
    operator_activation: { target_stage: 'canary', scorecard_required: false },
  },
  {
    capability_id: 'moco.invoice.semantic',
    capability_version: '2.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['latest-moco-invoices'],
    baseline_exception: null,
  },
  {
    capability_id: 'sevdesk.invoice.semantic',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['latest-sevdesk-invoices'],
    baseline_exception: null,
  },
  {
    capability_id: 'dolibarr.invoice.semantic',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['latest-dolibarr-invoices'],
    baseline_exception: null,
  },
  {
    capability_id: 'dolibarr.customer.semantic',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['dolibarr-customer-resolution'],
    baseline_exception: null,
  },
  {
    capability_id: 'pipedrive.interaction.semantic',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['pipedrive-person-mentions'],
    baseline_exception: null,
  },
  {
    capability_id: 'pipedrive.contact.semantic',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['pipedrive-person-mentions'],
    baseline_exception: null,
  },
  {
    capability_id: 'crm.contact.search',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['crm-contact-search-pipedrive'],
    baseline_exception: null,
  },
  {
    capability_id: 'crm.contact.read',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['crm-contact-read-pipedrive'],
    baseline_exception: null,
  },
  {
    capability_id: 'crm.interaction.search',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['crm-interaction-search-pipedrive'],
    baseline_exception: null,
  },
  {
    capability_id: 'crm.activity.search',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['crm-activity-search-pipedrive'],
    baseline_exception: null,
  },
  {
    capability_id: 'crm.deal.search',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['crm-deal-search-pipedrive'],
    baseline_exception: null,
  },
  {
    capability_id: 'crm.deal.read',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/adapters/SemanticConnectorAdapters.ts',
    execution_entrypoints: ['connected_system_read', 'connected_record_find'],
    governance: 'rollout_gated',
    authorization: 'verified_connection_read',
    exposure: 'runtime',
    fixture_keys: ['crm-deal-read-pipedrive'],
    baseline_exception: null,
  },
  {
    capability_id: 'dolibarr.invoice.latest_n',
    capability_version: 'legacy-baseline',
    owner_module: 'apps/core/src/ai-employees/canonical/tools/executor/uconnectorTools.ts',
    execution_entrypoints: ['uconnector_connection_action'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'fixture_only',
    fixture_keys: ['latest-dolibarr-invoices'],
    baseline_exception:
      'Legacy raw uConnector behavior is baseline-only until a reviewed Dolibarr semantic capability is registered.',
  },
  {
    capability_id: 'pipedrive.interaction.search',
    capability_version: 'legacy-baseline',
    owner_module: 'apps/core/src/ai-employees/canonical/tools/executor/uconnectorTools.ts',
    execution_entrypoints: ['uconnector_connection_action'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'fixture_only',
    fixture_keys: ['pipedrive-person-mentions'],
    baseline_exception:
      'Legacy raw uConnector behavior is baseline-only until a reviewed Pipedrive semantic capability is registered.',
  },
  {
    capability_id: 'opportunity.research',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/OpportunityResearchBrokerService.ts',
    execution_entrypoints: ['opportunity_research'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: ['missed-email-opportunity'],
    baseline_exception: null,
  },
  {
    capability_id: 'sara.web.research',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/internal/InternalCapabilityExecutors.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'The reviewed public-web capability is covered by focused durable Broker, disclosure, tenant-scoped search, SSRF-safe page-read, replay, cancellation, and idempotency tests outside the locked M0 provider pack.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'sara.task.retrieval',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/TaskReadModelService.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Tenant-authoritative task search reuses the canonical task read model through a durable internal Tool Broker run. Explicit platform activation is sufficient for this read-only path; task mutation remains independently governed.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'sara.asset.text.read',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/ai-employees/canonical/tools/executor/sourceDetailTools.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Exact version text reads reuse the canonical asset text executor and its tenant, private capture, mailbox and AI-use boundaries inside durable Broker session/run ownership. Existing signed version/hash cursors retain complete access.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'document.compare',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/document-compare/DocumentCompareService.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Version-bound read-only comparison uses the canonical authorized asset reader and durable Broker execution; no AI judgment or document mutation.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'sara.document.retrieval',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/AssetService.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Tenant-authoritative document discovery reuses AssetService.list through a durable internal Tool Broker run; raw bytes and extracted-text detail remain outside this bounded metadata capability.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'sara.note.retrieval',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/NoteService.ts',
    execution_entrypoints: ['connected_system_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Tenant-authoritative Workspace Notes search and exact bounded content reads reuse NoteService through a durable internal Tool Broker run. Connector note resources are secondary and do not gate this capability.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'workspace.read',
    capability_version: '2.0.0',
    owner_module: 'apps/core/src/services/read-adapters/ReadAdapterRegistry.ts',
    execution_entrypoints: ['workspace_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Tenant-authoritative workspace reads use a typed domain enum resolved against an exhaustive Read Adapter Registry and one durable Tool Broker capability. Adapters preserve their canonical domain read paths and explicit coverage envelope, and the envelope reports answerability against the declared answer contract.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'sara.email_intelligence.signals',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/prepared-metadata/PreparedEmailIntelligenceService.ts',
    execution_entrypoints: ['email_classification_read'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: ['missed-email-opportunity'],
    baseline_exception: null,
  },
  {
    capability_id: 'sara.source_chain.trace',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/prepared-metadata/PreparedSourceChainService.ts',
    execution_entrypoints: ['source_chain_trace'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: ['manual-forensic-evidence-benchmark'],
    baseline_exception: null,
  },
  {
    capability_id: 'case.research',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/CaseResearchBrokerService.ts',
    execution_entrypoints: ['evidence_dossier_create'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: ['manual-forensic-evidence-benchmark'],
    baseline_exception: null,
  },
  {
    capability_id: 'toolbroker.brief',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/ToolBrokerBriefBrokerService.ts',
    execution_entrypoints: ['source_summary_create'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'The M8 multi-source brief capability is governed by focused WorkPlanner, partial-coverage, restart, cancellation, and exact-handoff gates outside the locked M0 provider pack.',
  },
  {
    capability_id: 'workspace.evidence-research',
    capability_version: '2.0.0',
    owner_module: 'apps/core/src/toolbroker/EvidenceResearchBrokerService.ts',
    execution_entrypoints: ['connected_system_read'],
    // This is an existing canonical Broker/WorkPlanner route, not a newly granted capability.
    // Compatibility default preserves that authority when no decision exists; an applied exact
    // disabled/emergency-disabled decision still denies execution through ToolBrokerRolloutService.
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Canonical private-Chat invocation creates the single durable Evidence Research Broker run and WorkPlanner handoff. WorkPlanner is the sole scheduler and revalidates the requesting user’s active mailbox scope before candidate, selected-message, attachment, document, and evaluation reads; explicit account filters only narrow that scope.',
  },
  {
    capability_id: 'memory.firewall',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/memory/MemoryFirewallService.ts',
    execution_entrypoints: [
      'item_find_by_name',
      'relationship_propose',
      'knowledge_entry_propose',
      'pending_proposals_read',
    ],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'The M11 memory benchmark is not part of the locked five-scenario M0 pack; M11 has its own focused evaluation gate.',
  },
  {
    capability_id: 'start.recent_learnings',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/StartService.ts',
    execution_entrypoints: ['start.recent_learnings'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Start recent-learnings uses its own same-request Atomic Unit shadow comparison and linked structural evaluation artifact; the locked M0 fixtures do not cover this consumer.',
  },
  {
    capability_id: 'fixture.wave0.canary',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/scripts/tool-broker-eval-foundation-smoke.ts',
    execution_entrypoints: [],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'fixture_only',
    fixture_keys: [],
    baseline_exception:
      'Synthetic M13 lifecycle canary; it is not user-visible and has no runtime tool entrypoint.',
  },
  ...reservedDisabledSemanticCapabilityRefs.map(
    (capability): ToolBrokerCapabilityOwner => ({
      capability_id: capability.capability_id,
      capability_version: capability.capability_version,
      owner_module: 'apps/core/src/toolbroker/capabilities/InternalCapabilityCards.ts',
      execution_entrypoints: [],
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'fixture_only',
      fixture_keys: [],
      baseline_exception:
        'Semantic Memory F0 disabled baseline reservation; this identity has no runtime card, tool, caller, or execution entrypoint.',
    })
  ),
  {
    capability_id: 'atomic-units.chat-explicit-materialization',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/atomic-units/AtomicUnitReconciler.ts',
    execution_entrypoints: ['prepared.atomic_unit'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Exact tenant-scoped explicit chat materialization. A platform operator may activate the real production path directly for an explicitly selected tenant; evaluation remains observational and does not block activation.',
    direct_canary_allowed: true,
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'atomic-units.wiki-projection',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/semantic-memory/wiki/ObjectWikiProjectionService.ts',
    execution_entrypoints: ['object_wiki_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'AU6 object wiki projection writer (design docs/atomic-units/au-llm-wiki-e2e-design-2026-08-28.md). Internal, never disclosed to the model: the read route and the knowledge read domain consume the page. The applied decision row is the writer_decision of every object_projection the wiki persists; emergency-disable degrades the page to deterministic rendering, a missing decision disables generation and says why.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'semantics.wiki.edit',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/semantic-memory/wiki/ObjectWikiItemActionService.ts',
    execution_entrypoints: ['object_wiki_item_action'],
    governance: 'rollout_gated',
    authorization: 'governed_write',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'AU7 wiki item actions (design docs/atomic-units/au-llm-wiki-e2e-design-2026-08-28.md section E). Promoted out of `reservedDisabledSemanticCapabilities` by that design. This is a WRITE identity activated without a scorecard, and that is the deliberate trade: every mutation it can reach already runs through the AtomicUnitGovernedActionCoordinator, which requires its own per-scope `atomic_unit_au7_governance_decision` at stage >= canary, blocks stale heads and policy revisions, and writes a hashed audit trail with compensation. It never proposes a CoreEngine canonical update (AU0: units never mutate canonical state), it reaches exactly three actions -- confirm, correct, retract -- and emergency-disabling this capability switches the page actions off in one step while the page itself keeps rendering.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  ...Object.entries(EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY).map(
    ([family, capabilityId]): ToolBrokerCapabilityOwner => ({
      capability_id: capabilityId,
      capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
      owner_module:
        'apps/core/src/services/prepared-work/PreparedAtomicUnitEmailProductionFactory.ts',
      execution_entrypoints: ['prepared.atomic_unit'],
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      fixture_keys: [],
      baseline_exception:
        family === 'email_message'
          ? 'Email Atomic Unit materialization retains family-specific qualification and rollout gates. Owner-authorized operator activation at canary remains available for email_message only; the provider-facing extractor additionally requires the audited tenant setting semantic_memory.email_processing_allowed.v1=true. Missing or false permission denies every claim, independent of sender, tenant identity or environment. Source no-AI, rights, processing policy and emergency-disable fences remain in force.'
          : 'Email Atomic Unit materialization requires family-specific extraction scorecard evidence before activation.',
      ...((family === 'email_message' ||
        (capabilityId === 'atomic-units.email-attachment-visual' &&
          EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION === '1.0.0'))
        ? {
            operator_activation: {
              target_stage: 'canary' as const,
              scorecard_required: false,
            },
          }
        : {}),
    })
  ),
  {
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.retrieval.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.retrieval.version,
    owner_module: 'apps/core/src/services/atomic-units/AtomicUnitRetrievalBranchService.ts',
    execution_entrypoints: ['retrieval-gateway.atomic-unit-branch'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'AU5 retrieval uses the server-owned au5.c9.retrieval-gateway.v1 route and focused AtomicUnitRetrievalBranchService tests. The locked M0 provider replay pack does not execute this internal retrieval branch. Registration grants no execution; an exact tenant/version rollout decision, route revision fence, and gateway coverage still govern reads.',
  },
  {
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.version,
    owner_module:
      'apps/core/src/services/atomic-units/AtomicUnitCanonicalAgentContextInjectionService.ts',
    execution_entrypoints: ['Canonical-agent verified facts bundle'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Tenant-scoped live Atomic Unit context injection. Explicit platform activation is sufficient; evaluation remains available for quality monitoring.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.chatContext.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.chatContext.version,
    owner_module: 'apps/core/src/services/atomic-units/AtomicUnitChatContextSemanticSource.ts',
    execution_entrypoints: ['Chat context tier-3 semantic resolution'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Tenant-scoped live Atomic Unit chat-context resolution through the semantic facade (AU5 C11). Explicit platform activation is sufficient; the Broker run per resolution carries the content-free coverage.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.chatCompaction.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.chatCompaction.version,
    owner_module:
      'apps/core/src/services/atomic-units/AtomicUnitAssertionDeltaCompactionService.ts',
    execution_entrypoints: ['canonical-agent.chat-compactor'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'AU5 C12 compaction uses its focused service contract fixtures rather than a locked Tool Broker M0 replay fixture. This registration does not bypass normal governed rollout evaluation or authorize operator activation.',
  },
  {
    capability_id: 'atomic-units.initiative-shadow',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/atomic-units/AtomicUnitInitiativePilotService.ts',
    execution_entrypoints: ['prepared.atomic_unit'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'fixture_only',
    fixture_keys: [],
    baseline_exception:
      'AU2 tenant-allowlisted shadow producer; it has no model-facing tool or consumer-read authority.',
  },
  {
    capability_id: 'atomic-units.dam-document-shadow',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/atomic-units/AtomicUnitDamPilotService.ts',
    execution_entrypoints: ['prepared.atomic_unit'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'fixture_only',
    fixture_keys: [],
    baseline_exception:
      'AU2 selected-DAM shadow producer; it cannot activate units or mutate canonical DAM state.',
  },
  {
    capability_id: 'atomic-units.chat-explicit-shadow',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/atomic-units/AtomicUnitChatPilotService.ts',
    execution_entrypoints: ['chat terminal shadow hook'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'fixture_only',
    fixture_keys: [],
    baseline_exception:
      'AU2 explicit-message and fenced-terminal shadow producer; it has no consumer-read authority.',
  },
  {
    capability_id: 'atomic-units.memory-firewall-shadow',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/atomic-units/AtomicUnitMemoryFirewallPilotService.ts',
    execution_entrypoints: ['Memory Firewall reviewed dual-write hook'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'AU2 reviewed-memory dual-write shadow; the existing Memory Firewall write remains primary.',
  },
  {
    capability_id: 'semantics.context.read',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/atomic-units/AtomicContextReadCapability.ts',
    execution_entrypoints: ['item_open_questions_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'AU4.context-read (C5) promotion: the live capability id for bounded Atomic Context reads. AU4 exposes the capability card only after its base availability gate; execution additionally requires one exact profile-local rollout cell. Platform activation may enable the live tenant path without evaluation blocking it. `atomic-context.read` (below) is its pre-cutover compatibility alias — an execution-allowed check must accept an applied decision under either id.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  {
    capability_id: 'atomic-context.read',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/services/atomic-units/AtomicContextReadCapability.ts',
    execution_entrypoints: ['item_open_questions_read'],
    governance: 'rollout_gated',
    authorization: 'governed_rollout',
    exposure: 'runtime',
    fixture_keys: [],
    baseline_exception:
      'Pre-cutover compatibility alias of `semantics.context.read` (AU4.context-read C5, docs/SARA-Semantic-Memory-Wave-1-Production-Spec.md:2002). One live tenant holds nine applied rollout decisions keyed on this exact id; kept registered, rollout-gated and runtime so those existing decisions keep resolving. Do not remove until the decision rows are migrated to the new id.',
    operator_activation: { target_stage: 'default', scorecard_required: false },
  },
  ...listAtomicContextProfileContracts().map(
    (profile): ToolBrokerCapabilityOwner => ({
      capability_id: profile.rolloutCapabilityId,
      capability_version: profile.rolloutCapabilityVersion,
      owner_module: 'apps/core/src/services/atomic-units/AtomicContextProfileContract.ts',
      execution_entrypoints: ['item_open_questions_read'],
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      fixture_keys: [],
      baseline_exception:
        'AU4 context reads are authorized only by the exact server-owned profile cell; the base capability card is not profile authority. Explicit tenant activation is sufficient for live reads.',
      operator_activation: { target_stage: 'default', scorecard_required: false },
    })
  ),
]

const ownersByKey = new Map(
  toolBrokerCapabilityOwners.map((owner) => [
    capabilityKey(owner.capability_id, owner.capability_version),
    owner,
  ])
)

export function getToolBrokerCapabilityOwner(
  capabilityId: string,
  capabilityVersion: string
): ToolBrokerCapabilityOwner | null {
  return ownersByKey.get(capabilityKey(capabilityId, capabilityVersion)) ?? null
}

export function listToolBrokerCapabilityOwners(): readonly ToolBrokerCapabilityOwner[] {
  return toolBrokerCapabilityOwners
}

export function assertToolBrokerCapabilityOwnershipRegistry(): void {
  const seen = new Set<string>()
  for (const owner of toolBrokerCapabilityOwners) {
    const identity = capabilityKey(owner.capability_id, owner.capability_version)
    if (seen.has(identity)) {
      throw new Error(
        `Duplicate canonical Tool Broker capability owner: ${owner.capability_id}@${owner.capability_version}.`
      )
    }
    seen.add(identity)
    if (!owner.owner_module.startsWith('apps/core/src/')) {
      throw new Error(`Capability ${identity} has a non-canonical owner module.`)
    }
    if (owner.exposure === 'runtime' && owner.execution_entrypoints.length === 0) {
      throw new Error(
        `Runtime capability ${identity} must declare a Canonical-agent execution entrypoint.`
      )
    }
    if (owner.fixture_keys.length === 0 && !owner.baseline_exception) {
      throw new Error(
        `Capability ${identity} has neither a locked fixture nor an explicit baseline exception.`
      )
    }
    if (
      owner.governance === 'rollout_gated' &&
      owner.exposure === 'runtime' &&
      owner.authorization !== 'governed_write' &&
      owner.authorization !== 'governed_rollout' &&
      owner.fixture_keys.length === 0
    ) {
      throw new Error(`Rollout-gated runtime capability ${identity} must declare a locked fixture.`)
    }
  }
}
