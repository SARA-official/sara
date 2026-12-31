import type { RegisteredInternalWriteName } from '../../../../toolbroker/writes/PlannerReportCapability'
import { ROUTINE_OWNER_CHAT_REQUIRED, ROUTINE_SET_STATE } from '../../../../toolbroker/writes/RoutineCapabilities'
import { PLANNER_REPORT_OWNER_TENANT_ID } from '../../../../services/PlannerReportService'
import type { ExposedCanonicalAgentToolName } from '../schemas'

export type CanonicalAgentToolDisabledReason =
  | 'proactive_user_denied'
  | 'active_user_required'
  | 'internal_write_not_offered'
  | 'web_search_unavailable'
  | 'tool_broker_unavailable'
  | 'tool_broker_session_unavailable'
  | 'tool_broker_brief_unavailable'
  | 'tool_broker_controlled_writes_unavailable'
  | 'opportunity_research_unavailable'
  | 'case_research_unavailable'
  | 'memory_firewall_unavailable'
  | 'atomic_context_read_unavailable'
  | 'atomic_context_read_shadow_only'
  | 'subprocess_creation_unavailable'
  | 'subprocess_cancellation_unavailable'
  | 'employee_mailbox_unavailable'
  | 'thread_tools_temporarily_disabled'

export const CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_ID = 'atomic-context.read' as const
export const CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_VERSION = '1.0.0' as const
export const CANONICAL_AGENT_ATOMIC_CONTEXT_READ_PROFILES = [
  'current',
  'recent_changes',
  'decisions',
  'open_loops',
  'relationships',
  'timeline',
  'evidence',
  'contradictions',
] as const

export type CanonicalAgentAtomicContextReadProfile =
  (typeof CANONICAL_AGENT_ATOMIC_CONTEXT_READ_PROFILES)[number]
export type CanonicalAgentAtomicContextReadConsumer = 'chat' | 'task' | 'chore' | 'routine' | 'mail_routine'
export type CanonicalAgentAtomicContextReadGateState =
  | 'enabled'
  | 'shadow'
  | 'disabled'
  | 'revoked'
  | 'undetermined'

/**
 * A model surface may trust only an exact, server-owned Atomic Context cell.
 * A readiness boolean, capability hint, or rollout stage by itself is not a
 * valid exposure grant.
 */
export interface CanonicalAgentAtomicContextReadGate {
  tenant_id: string
  consumer: CanonicalAgentAtomicContextReadConsumer
  profile: CanonicalAgentAtomicContextReadProfile
  capability_id: typeof CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_ID
  capability_version: typeof CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_VERSION
  cell_id: string
  state: CanonicalAgentAtomicContextReadGateState
}

export interface CanonicalAgentAtomicContextReadGateContext {
  tenant_id?: string
  consumer?: CanonicalAgentAtomicContextReadConsumer
}

export interface CanonicalAgentToolAvailabilityCapabilities {
  subprocessCreationReady?: boolean
  employeeMailboxReady?: boolean
  hasActiveUser?: boolean
  webSearchAvailable?: boolean
  publicWebSearchReadiness?: CanonicalAgentPublicWebSearchReadinessReport
  toolBrokerConnectorReadsReady?: boolean
  toolBrokerHarnessReady?: boolean
  toolBrokerBriefReady?: boolean
  toolBrokerControlledWritesReady?: boolean
  opportunityResearchReady?: boolean
  caseResearchReady?: boolean
  opportunityResearchChatBindingReady?: boolean
  caseResearchChatBindingReady?: boolean
  memoryFirewallReady?: boolean
  memoryFirewallReadiness?: CanonicalAgentResearchReadinessReport
  atomicContextReadGates?: readonly CanonicalAgentAtomicContextReadGate[]
}

/** Sanitized probe evidence; the existing readiness boolean remains admission authority. */
export interface CanonicalAgentResearchReadinessReport {
  capability: 'opportunity_research' | 'evidence_dossier_create' | 'memory_firewall'
  probe_status: 'determined' | 'undetermined'
  probe_error: null
  decision: 'available' | 'available_unverified' | 'withheld' | 'withheld_unverified'
}

export function describeResearchProbe(
  capability: 'opportunity_research' | 'evidence_dossier_create' | 'memory_firewall',
  readiness: { ready: boolean; probe_status: 'determined' | 'undetermined' }
): CanonicalAgentResearchReadinessReport {
  const undetermined = readiness.probe_status !== 'determined'
  return {
    capability,
    probe_status: undetermined ? 'undetermined' : 'determined',
    probe_error: null,
    decision: readiness.ready
      ? undetermined
        ? 'available_unverified'
        : 'available'
      : undetermined
        ? 'withheld_unverified'
        : 'withheld',
  }
}

export interface CanonicalAgentPublicWebSearchReadinessReport {
  capability: 'public_web_search_provider_readiness'
  label: 'Public Web Search'
  probe_status: 'determined' | 'undetermined'
  decision: 'available' | 'available_unverified' | 'withheld'
}

export interface CanonicalAgentToolGatedReason {
  tool: ExposedCanonicalAgentToolName | RegisteredInternalWriteName
  reason: CanonicalAgentToolDisabledReason
  message: string
}

const calendarTools = new Set<ExposedCanonicalAgentToolName>([
  'calendar_event_lookup_many',
  'calendar_event_lookup_one',
  'calendar_account_list',
])

const webSearchTools = new Set<ExposedCanonicalAgentToolName>(['web_search'])


const toolBrokerReadTools = new Set<ExposedCanonicalAgentToolName>(['connected_system_read'])
const toolBrokerSessionTools = new Set<ExposedCanonicalAgentToolName>(['connected_result_read'])
const toolBrokerBriefTools = new Set<ExposedCanonicalAgentToolName>(['source_summary_create'])
const toolBrokerControlledWriteTools = new Set<ExposedCanonicalAgentToolName>([
  'connected_change_propose',
])
const opportunityResearchTools = new Set<ExposedCanonicalAgentToolName>(['opportunity_research'])
const caseResearchTools = new Set<ExposedCanonicalAgentToolName>([
  'signature_status_verification',
  'evidence_dossier_create',
  'evidence_dossier_get',
])
const memoryFirewallTools = new Set<ExposedCanonicalAgentToolName>([
  'item_find_by_name',
  'relationship_propose',
  'knowledge_entry_propose',
  'pending_proposals_read',
])
const atomicContextReadTools = new Set<ExposedCanonicalAgentToolName>(['item_open_questions_read'])
const subprocessCreationTools = new Set<ExposedCanonicalAgentToolName>(['helper_run_start'])
const subprocessCancellationTools = new Set<ExposedCanonicalAgentToolName>(['helper_run_cancel'])
const employeeMailboxTools = new Set<ExposedCanonicalAgentToolName>(['team_message_send'])

function isAtomicContextReadProfile(
  value: unknown
): value is CanonicalAgentAtomicContextReadProfile {
  return (CANONICAL_AGENT_ATOMIC_CONTEXT_READ_PROFILES as readonly unknown[]).includes(value)
}

function isAtomicContextReadConsumer(
  value: unknown
): value is CanonicalAgentAtomicContextReadConsumer {
  return value === 'chat' || value === 'task' || value === 'chore' || value === 'mail_routine'
}

function atomicContextReadCellId(profile: CanonicalAgentAtomicContextReadProfile): string {
  return `au4.context-read.${profile.replace('_', '-')}.v1`
}

function isExactAtomicContextReadGate(
  gate: CanonicalAgentAtomicContextReadGate,
  context: CanonicalAgentAtomicContextReadGateContext = {}
): boolean {
  if (!gate || typeof gate !== 'object') return false
  if (!context.tenant_id || !context.consumer) return false

  return (
    typeof gate.tenant_id === 'string' &&
    gate.tenant_id.trim().length > 0 &&
    gate.tenant_id === context.tenant_id &&
    isAtomicContextReadConsumer(gate.consumer) &&
    isAtomicContextReadProfile(gate.profile) &&
    gate.capability_id === CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_ID &&
    gate.capability_version === CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_VERSION &&
    gate.consumer === context.consumer &&
    gate.cell_id === atomicContextReadCellId(gate.profile)
  )
}

function matchingAtomicContextReadGates(
  capabilities: CanonicalAgentToolAvailabilityCapabilities,
  context: CanonicalAgentAtomicContextReadGateContext = {}
): CanonicalAgentAtomicContextReadGate[] {
  const gates = capabilities.atomicContextReadGates
  return Array.isArray(gates)
    ? gates.filter((gate) => isExactAtomicContextReadGate(gate, context))
    : []
}

export function getCanonicalAgentAtomicContextReadGateStatus(
  capabilities: CanonicalAgentToolAvailabilityCapabilities = {},
  context: CanonicalAgentAtomicContextReadGateContext = {}
): 'enabled' | 'shadow' | 'unavailable' {
  const gates = matchingAtomicContextReadGates(capabilities, context)
  if (gates.some((gate) => gate.state === 'enabled')) return 'enabled'
  if (gates.some((gate) => gate.state === 'shadow')) return 'shadow'
  return 'unavailable'
}

export function getCanonicalAgentAtomicContextReadEnabledProfiles(
  capabilities: CanonicalAgentToolAvailabilityCapabilities = {},
  context: CanonicalAgentAtomicContextReadGateContext = {}
): CanonicalAgentAtomicContextReadProfile[] {
  return CANONICAL_AGENT_ATOMIC_CONTEXT_READ_PROFILES.filter((profile) =>
    matchingAtomicContextReadGates(capabilities, context).some(
      (gate) => gate.profile === profile && gate.state === 'enabled'
    )
  )
}

export function getCanonicalAgentToolGatedReason(
  tool: ExposedCanonicalAgentToolName | RegisteredInternalWriteName,
  capabilities: CanonicalAgentToolAvailabilityCapabilities = {},
  context: CanonicalAgentAtomicContextReadGateContext = {}
): CanonicalAgentToolGatedReason | null {
  if (tool === ROUTINE_SET_STATE && context.consumer !== 'chat') {
    return { tool, reason: 'internal_write_not_offered', message: ROUTINE_OWNER_CHAT_REQUIRED.en }
  }
  if (tool === 'planner_report') {
    if (context.tenant_id === PLANNER_REPORT_OWNER_TENANT_ID && ['chat', 'task', 'routine'].includes(context.consumer ?? '')) return null
    return { tool, reason: 'internal_write_not_offered',
      message: 'Diese interne Fähigkeit ist nur in berechtigten Eigentümer-Läufen verfügbar.' }
  }
  if (subprocessCreationTools.has(tool) && capabilities.subprocessCreationReady !== true) {
    return {
      tool,
      reason: 'subprocess_creation_unavailable',
      message:
        'Subprocess creation remains disabled until child-session, result delivery, cancellation, and recovery gates are verified.',
    }
  }

  if (subprocessCancellationTools.has(tool) && capabilities.subprocessCreationReady !== true) {
    return {
      tool,
      reason: 'subprocess_cancellation_unavailable',
      message:
        'Subprocess cancellation remains disabled until child-session, result-delivery, cancellation, and recovery gates are verified.',
    }
  }

  if (employeeMailboxTools.has(tool) && capabilities.employeeMailboxReady !== true) {
    return {
      tool,
      reason: 'employee_mailbox_unavailable',
      message:
        'Employee mailbox creation remains disabled until its schema, durable reply wait, ordered event producer, and transaction port are integrated.',
    }
  }

  if (calendarTools.has(tool) && capabilities.hasActiveUser === false) {
    return {
      tool,
      reason: 'active_user_required',
      message: 'Calendar tools require an active user context.',
    }
  }

  if (webSearchTools.has(tool) && capabilities.webSearchAvailable === false) {
    return {
      tool,
      reason: 'web_search_unavailable',
      message: 'Web search tools require at least one configured search provider.',
    }
  }

  if ((toolBrokerReadTools.has(tool) || (tool === 'connected_system_operations_list' && context.consumer === 'routine')) && capabilities.toolBrokerHarnessReady !== true) {
    return {
      tool,
      reason: 'tool_broker_unavailable',
      message: 'Durable Tool Broker sessions are not enabled in this runtime.',
    }
  }

  if (toolBrokerSessionTools.has(tool) && capabilities.toolBrokerHarnessReady !== true) {
    return {
      tool,
      reason: 'tool_broker_session_unavailable',
      message: 'Tool Broker sessions are not enabled in this runtime.',
    }
  }

  if (toolBrokerBriefTools.has(tool) && capabilities.toolBrokerBriefReady !== true) {
    return {
      tool,
      reason: 'tool_broker_brief_unavailable',
      message:
        'Multi-source briefs require enabled Tool Broker and WorkPlanner infrastructure with their durable schemas.',
    }
  }

  if (
    toolBrokerControlledWriteTools.has(tool) &&
    capabilities.toolBrokerControlledWritesReady !== true
  ) {
    return {
      tool,
      reason: 'tool_broker_controlled_writes_unavailable',
      message:
        'Diese Aktion steht in diesem Gespräch derzeit nicht zur Verfügung. Prüfe die Freigaben des betroffenen Tools unter Einstellungen → Integrationen bei der jeweiligen Verbindung. Daraus folgt nicht automatisch, dass die Verbindung ausgeschaltet ist; auch der benötigte Schreibablauf kann hier fehlen.',
    }
  }

  if (
    opportunityResearchTools.has(tool) &&
    (capabilities.opportunityResearchReady === false ||
      (context.consumer === 'chat' &&
        (capabilities.toolBrokerHarnessReady !== true ||
          capabilities.opportunityResearchChatBindingReady !== true)))
  ) {
    return {
      tool,
      reason: 'opportunity_research_unavailable',
      message:
        'Opportunity research requires the indexed email-retrieval and prepared-signal schema.',
    }
  }

  if (
    caseResearchTools.has(tool) &&
    (capabilities.caseResearchReady !== true ||
      (context.consumer === 'chat' &&
        (capabilities.toolBrokerHarnessReady !== true ||
          capabilities.caseResearchChatBindingReady !== true)))
  ) {
    return {
      tool,
      reason: 'case_research_unavailable',
      message:
        'Case research requires enabled WorkPlanner research, prepared source chains, and the evidence-dossier store.',
    }
  }

  if (memoryFirewallTools.has(tool) && capabilities.memoryFirewallReady !== true) {
    return {
      tool,
      reason: 'memory_firewall_unavailable',
      message:
        'Identity and memory candidate tools require the Memory Firewall lifecycle schema and worker boundary.',
    }
  }

  if (atomicContextReadTools.has(tool)) {
    const status = getCanonicalAgentAtomicContextReadGateStatus(capabilities, context)
    if (status === 'enabled') return null
    if (status === 'shadow') {
      return {
        tool,
        reason: 'atomic_context_read_shadow_only',
        message:
          'Atomic Context shadow evaluation is internal-only and does not expose a callable model tool.',
      }
    }
    return {
      tool,
      reason: 'atomic_context_read_unavailable',
      message:
        'Atomic Context reads require an exact server-owned tenant, consumer, profile, capability, and version grant.',
    }
  }

  return null
}
