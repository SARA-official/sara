import { sql } from 'kysely'
import { CHAT_TEST_ACTOR_PATTERN } from '../../../types'
import { readChatTurnSnapshot } from '../../../../services/chat/ChatTurnSnapshot'
import type { TenantSettingsService } from '../../../../services/TenantSettingsService'
import type { CanonicalAgentRegistryToolName } from '../registry'
import { CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES } from '../schemas'
import {
  canonicalAgentNativeToolDefinitions,
  type CanonicalAgentToolDefinition,
} from '../definitions'
import {
  getCanonicalAgentToolNamesForSource,
  type CanonicalAgentToolSourceScope,
} from '../registry'
import {
  getCanonicalAgentAtomicContextReadEnabledProfiles,
  getCanonicalAgentToolGatedReason,
  type CanonicalAgentToolAvailabilityCapabilities,
  type CanonicalAgentToolGatedReason,
} from '../contracts'

export type CanonicalAgentToolSurfaceSource = CanonicalAgentToolSourceScope

export interface CanonicalAgentChatToolCapabilityState extends CanonicalAgentToolAvailabilityCapabilities {
  chore_create_ready?: boolean
  toolBrokerConnectorReadsReady?: boolean
  toolBrokerHarnessReady?: boolean
  toolBrokerBriefReady?: boolean
  opportunityResearchReady?: boolean
  caseResearchReady?: boolean
  memoryFirewallReady?: boolean
  atomicUnitChatShadowReady?: boolean
}

export interface CanonicalAgentToolSurfaceCapabilities
  extends CanonicalAgentToolAvailabilityCapabilities, CanonicalAgentChatToolCapabilityState {}

export interface CanonicalAgentToolSurfaceResolution {
  sourceType: CanonicalAgentToolSurfaceSource
  tools: CanonicalAgentToolDefinition[]
  gatedTools: CanonicalAgentToolGatedReason[]
}

/** Schema delivery only: source scope, policy and readiness still decide authorization. */
export const CANONICAL_AGENT_CORE_TOOL_NAMES = [
  'calculate', 'chat_message_create', 'workspace_read', 'knowledge_retract', 'user_info_send', 'request_user_approval',
  'knowledge_remember', 'knowledge_correct', 'my_topics',
  'connected_system_read', 'connected_system_operations_list', 'connected_record_find',
  'web_browse', 'artifact_create', 'presentation_create', 'presentation_revise',
  'email_draft_create', 'calendar_event_create', 'calendar_event_update', 'calendar_event_cancel',
  'task_create', 'task_update', 'task_status_move', 'note_create', 'get_my_capabilities', 'helper_run_start',
  // Already immediately available for the mail-to-contact workflow (5.1).
  'crm_contact_enrich_from_mail',
] as const satisfies readonly CanonicalAgentRegistryToolName[]

export type ChatToolCatalogVariant = 'default' | 'memory_pass'
export function canonicalAgentCoreToolNames(variant: ChatToolCatalogVariant = 'default'): readonly CanonicalAgentRegistryToolName[] {
  return variant === 'memory_pass'
    ? [...CANONICAL_AGENT_CORE_TOOL_NAMES, 'memory_commit']
    : CANONICAL_AGENT_CORE_TOOL_NAMES
}

export function buildCanonicalAgentToolCatalog(
  tools: readonly { name: string; description: string }[],
  sourceType: string = 'chat'
) {
  const core = new Set<string>(CANONICAL_AGENT_CORE_TOOL_NAMES)
  // A purpose sentence is a discovery card, never a replacement for the full native contract.
  const cards = tools.filter(tool => sourceType === 'chat' ? !CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES.includes(tool.name) : tool.name !== 'crm_contact_create').map(tool => ({
    name: tool.name,
    description: tool.description.split(/(?<=[.!?])\s+/u)[0]!,
  }))
  return {
    core_tools: cards.filter(tool => core.has(tool.name)),
    exotic_tools: cards.filter(tool => !core.has(tool.name)),
  }
}

const CHAT_NATIVE_RESEARCH_IDENTITIES = {
  opportunity_research: {
    capabilityId: 'opportunity.research',
    capabilityVersion: '1.0.0',
  },
  evidence_dossier_create: {
    capabilityId: 'case.research',
    capabilityVersion: '1.0.0',
  },
} as const

function toolNamesForSource(
  sourceType: CanonicalAgentToolSurfaceSource,
  capabilities: CanonicalAgentToolSurfaceCapabilities,
  chatToolSurface: ChatToolSurface = 'classic'
): CanonicalAgentRegistryToolName[] {
  const scopedNames = getCanonicalAgentToolNamesForSource(sourceType)
  if (sourceType === 'chat') {
    // Classic Chat retains its child-only surface. The pinned two-rail surface also offers
    // the named workflow alias into the same durable Broker/WorkPlanner owner.
    const chatNames = chatToolSurface === 'two_rail' ? scopedNames
      : scopedNames.filter((tool) => tool !== 'evidence_research_start')
    return capabilities.chore_create_ready === false
      ? chatNames.filter((tool) => tool !== 'employee_hidden_work_create')
      : chatNames
  }
  return scopedNames
}

function restrictContextReadProfiles(
  tool: CanonicalAgentToolDefinition,
  profiles: readonly string[]
): CanonicalAgentToolDefinition {
  if (tool.name !== 'item_open_questions_read' || profiles.length === 0) return tool

  const properties = tool.inputSchema.properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return tool

  const propertyMap = properties as Record<string, unknown>
  const profileSchema = propertyMap.profile
  if (!profileSchema || typeof profileSchema !== 'object' || Array.isArray(profileSchema)) {
    return tool
  }

  const profileSchemaRecord = profileSchema as Record<string, unknown>
  const defaultProfile = profiles.includes(String(profileSchemaRecord.default))
    ? profileSchemaRecord.default
    : profiles[0]

  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...propertyMap,
        profile: {
          ...profileSchemaRecord,
          enum: [...profiles],
          default: defaultProfile,
        },
      },
    },
  }
}

function requireAtomicUnitShadowDecision(
  tool: CanonicalAgentToolDefinition,
  enabled: boolean
): CanonicalAgentToolDefinition {
  // Atomic Unit generation is now a post-terminal prepared workflow. The
  // reply model must never be forced to emit shadow metadata.
  void enabled
  return tool

  /* Legacy shadow-schema injection retained for migration traceability only.
  if (!enabled || tool.name !== 'chat_message_create') return tool

  const properties = tool.inputSchema.properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return tool

  const required = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((key): key is string => typeof key === 'string')
    : []

  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      required: [...new Set([...required, 'atomic_unit_shadow'])],
    },
  }
  */
}

function projectNativeResearchIdentity(
  tool: CanonicalAgentToolDefinition,
  sourceType: CanonicalAgentToolSurfaceSource
): CanonicalAgentToolDefinition {
  const identity =
    CHAT_NATIVE_RESEARCH_IDENTITIES[tool.name as keyof typeof CHAT_NATIVE_RESEARCH_IDENTITIES]
  if (!identity) return tool

  const properties = tool.inputSchema.properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return tool
  const propertyMap = properties as Record<string, unknown>
  const capabilityIdSchema =
    propertyMap.capability_id &&
    typeof propertyMap.capability_id === 'object' &&
    !Array.isArray(propertyMap.capability_id)
      ? (propertyMap.capability_id as Record<string, unknown>)
      : {}
  const capabilityVersionSchema =
    propertyMap.capability_version &&
    typeof propertyMap.capability_version === 'object' &&
    !Array.isArray(propertyMap.capability_version)
      ? (propertyMap.capability_version as Record<string, unknown>)
      : {}
  const required = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((key): key is string => typeof key === 'string')
    : []

  if (sourceType === 'chat') {
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...propertyMap,
          capability_id: { ...capabilityIdSchema, const: identity.capabilityId },
          capability_version: {
            ...capabilityVersionSchema,
            const: identity.capabilityVersion,
          },
        },
        required: [...new Set([...required, 'capability_id', 'capability_version'])],
      },
    }
  }

  const {
    capability_id: _capabilityId,
    capability_version: _capabilityVersion,
    ...domainProperties
  } = propertyMap
  const domainRequired = required.filter(
    (key) => key !== 'capability_id' && key !== 'capability_version'
  )
  const { required: _required, ...inputSchemaWithoutRequired } = tool.inputSchema
  return {
    ...tool,
    inputSchema: {
      ...inputSchemaWithoutRequired,
      properties: domainProperties,
      ...(domainRequired.length > 0 ? { required: domainRequired } : {}),
    },
  }
}

function filterNativeTools(
  toolNames: CanonicalAgentRegistryToolName[],
  sourceType: CanonicalAgentToolSurfaceSource,
  contextReadProfiles: readonly string[] = [],
  capabilities: CanonicalAgentToolSurfaceCapabilities = {}
): CanonicalAgentToolDefinition[] {
  const allowed = new Set(toolNames)
  return canonicalAgentNativeToolDefinitions
    .filter((tool) => allowed.has(tool.name))
    .map((tool) => projectNativeResearchIdentity(tool, sourceType))
    .map((tool) => restrictContextReadProfiles(tool, contextReadProfiles))
    .map((tool) =>
      requireAtomicUnitShadowDecision(tool, Boolean(capabilities.atomicUnitChatShadowReady))
    )
}

/**
 * A type alias, not an interface, on purpose: the loop spreads this into the run's
 * `Record<string, unknown>` scope snapshot, and only a type alias carries the implicit index
 * signature that assignment needs.
 */
export type CanonicalAgentWithheldToolRecord = {
  withheld_tools: Array<{
    name: string
    status: 'withheld'
    reason: string
    message: string
  }>
  capability_probes: readonly unknown[]
}

/**
 * The withheld half of a scope decision, in the shape the run's durable scope snapshot stores.
 *
 * It lives here rather than in the loop because this module is where the decision is made: the
 * resolver has always computed `gatedTools` and every caller discarded it, so a capability could
 * disappear from a turn with nothing anywhere recording that it had. The record is the other half
 * of `tools`.
 *
 * It is deliberately NOT merged into the snapshot's `tools` array:
 * `AgentSessionService.getToolRegistry` builds `snapshotToolKeys` from `snapshot.tools` and uses it
 * to suppress the `step_tools_missing_from_current_surface` diagnostic, so a withheld tool listed
 * among the offered ones would silence a real finding.
 */
export function buildWithheldToolScopeRecord(
  gatedTools: readonly CanonicalAgentToolGatedReason[],
  capabilityProbes: readonly unknown[] = []
): CanonicalAgentWithheldToolRecord {
  return {
    withheld_tools: gatedTools.map((gated) => ({
      name: gated.tool,
      status: 'withheld' as const,
      reason: gated.reason,
      message: gated.message,
    })),
    capability_probes: capabilityProbes,
  }
}

export function resolveCanonicalAgentToolSurface(input: {
  sourceType: CanonicalAgentToolSurfaceSource
  tenantId?: string
  capabilities?: CanonicalAgentToolSurfaceCapabilities
  chatToolSurface?: ChatToolSurface
}): CanonicalAgentToolSurfaceResolution {
  const capabilities = input.capabilities ?? {}
  const candidateNames = toolNamesForSource(input.sourceType, capabilities, input.chatToolSurface)
  const contextReadProfiles = getCanonicalAgentAtomicContextReadEnabledProfiles(capabilities, {
    tenant_id: input.tenantId,
    consumer: input.sourceType,
  })
  const gatedTools: CanonicalAgentToolGatedReason[] = []
  const enabledNames = candidateNames.filter((tool) => {
    const gated = getCanonicalAgentToolGatedReason(tool, capabilities, {
      tenant_id: input.tenantId,
      consumer: input.sourceType,
    })
    if (gated) {
      gatedTools.push(gated)
      return false
    }
    return true
  })

  return {
    sourceType: input.sourceType,
    tools: filterNativeTools(enabledNames, input.sourceType, contextReadProfiles, capabilities),
    gatedTools,
  }
}

export const canonicalAgentTaskToolNames = getCanonicalAgentToolNamesForSource('task')
export const canonicalAgentChatToolNames = getCanonicalAgentToolNamesForSource('chat')
export const canonicalAgentChoreToolNames = getCanonicalAgentToolNamesForSource('chore')


export type ChatToolSurface = 'classic' | 'two_rail'
export function resolveChatToolSurface(value: unknown): ChatToolSurface {
  if (value == null || value === 'classic') return 'classic'
  if (value === 'two_rail') return 'two_rail'
  throw new Error('CHAT_TOOL_SURFACE_INVALID')
}

/** A run owns its pin, including across context refreshes; no process/tenant-wide mode cache. */
const chatSurfacePins = new WeakMap<object, Promise<ChatToolSurface>>()
export function pinChatToolSurface(run: object, read: () => Promise<unknown>): Promise<ChatToolSurface> {
  let pin = chatSurfacePins.get(run)
  if (!pin) {
    pin = read().then(resolveChatToolSurface)
    chatSurfacePins.set(run, pin)
  }
  return pin
}

export async function readChatToolSurface(
  db: ConstructorParameters<typeof TenantSettingsService>[0], tenantId: string,
  testTurn?: { chatTurnId?: string | null; threadId?: string | null; userId?: string | null }
): Promise<ChatToolSurface> {
  // Ingress admits this choice only for an authenticated owner of a marked acceptance thread.
  // Read the exact durable turn event, never a latest-thread value or client-supplied tenant.
  if (testTurn?.chatTurnId && testTurn.threadId && testTurn.userId) {
    const event = await readChatTurnSnapshot(
      `chat:turn_surface:${tenantId}:${testTurn.chatTurnId}`,
      () => db.selectFrom('chat_turn as turn')
      .innerJoin('chat_threads as thread', join => join
        .onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
      .innerJoin('agent_session_pending_event as event', join => join
        .onRef('event.tenant_id', '=', 'turn.tenant_id').onRef('event.session_id', '=', 'turn.agent_session_id'))
      .select('event.event_payload')
      .where('turn.id', '=', testTurn.chatTurnId).where('turn.tenant_id', '=', tenantId)
      .where('turn.thread_id', '=', testTurn.threadId).where('thread.owner_user_id', '=', testTurn.userId)
      .where('turn.requested_by_user_id', '=', testTurn.userId)
      .where('event.dedupe_key', '=', sql<string>`'chat:user_message:' || turn.thread_id::text || ':' || turn.user_message_id::text`)
      .executeTakeFirst())
    const payload = event?.event_payload as Record<string, unknown> | undefined
    if (payload?.run_origin === 'acceptance' && typeof payload.test_actor === 'string' &&
        CHAT_TEST_ACTOR_PATTERN.test(payload.test_actor) && payload.chat_turn_id === testTurn.chatTurnId &&
        payload.chat_tool_surface !== undefined) return resolveChatToolSurface(payload.chat_tool_surface)
  }
  const { TenantSettingsService } = await import('../../../../services/TenantSettingsService')
  const settings = await new TenantSettingsService(db).getSetting<Record<string, unknown>>(tenantId, 'ai_runtime')
  return resolveChatToolSurface(settings?.chat_tool_surface)
}
