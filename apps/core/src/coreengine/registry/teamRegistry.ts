import { getDatabase } from '../../config/database'
import { getOrCreateUnassignedHatId } from '../../services/hat-context'
import { OperationError } from '../../utils/errors'
import type { CorePrincipalType } from '../types'

const REGISTRY_TTL_MS = 60_000

interface AgentRegistryEntry {
  id: string
  agent_key: string
  name: string
  display_name: string
  status: 'active' | 'disabled' | 'archived'
  is_enabled: boolean
  policy_id: string | null
  sort_order: number
}

interface PolicyAssignmentEntry {
  principal_type: 'human' | 'agent'
  principal_id: string
  policy_id: string
  scope_hat_id: string | null
  created_at: Date
}

interface RoutingEntry {
  route_key: string
  agent_id: string
  constraints_json: unknown
}

interface TeamModelConfig {
  agent_id: string
  provider: string
  model: string
  temperature: number | null
  max_tokens: number | null
  json_mode: boolean
  updated_at: Date
}

interface TeamRegistrySnapshot {
  tenant_id: string
  team_config_id: string | null
  version: number
  hash: string
  loaded_at: string
  agents_by_id: Map<string, AgentRegistryEntry>
  agents_by_key: Map<string, AgentRegistryEntry>
  policies_by_id: Map<string, { id: string; name: string; is_default: boolean }>
  default_policy_id: string | null
  policy_assignments: PolicyAssignmentEntry[]
  model_config_by_agent_id: Map<string, TeamModelConfig>
  routing_by_key: Map<string, RoutingEntry>
}

interface TeamRewireState {
  last_rewire_at: string | null
  last_rewire_reason: string | null
  last_rewire_error: string | null
}

const tenantRegistryCache = new Map<
  string,
  {
    expires_at: number
    snapshot: TeamRegistrySnapshot
  }
>()

const tenantRewireState = new Map<string, TeamRewireState>()

function coerceNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

async function buildSnapshot(tenantId: string): Promise<TeamRegistrySnapshot> {
  const db = getDatabase()
  const now = new Date()

  const activeConfig = await db
    .selectFrom('team_config')
    .select(['id', 'version', 'hash'])
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'active')
    .orderBy('version', 'desc')
    .executeTakeFirst()

  let members: AgentRegistryEntry[] = []
  if (activeConfig?.id) {
    const rows = await db
      .selectFrom('agent_team_membership as membership')
      .innerJoin('agent as agent', 'agent.id', 'membership.agent_id')
      .select([
        'agent.id as id',
        'agent.agent_key as agent_key',
        'agent.name as name',
        'agent.display_name as display_name',
        'agent.status as status',
        'membership.is_enabled as is_enabled',
        'agent.policy_id as policy_id',
        'membership.sort_order as sort_order',
      ])
      .where('membership.team_config_id', '=', activeConfig.id)
      .where('agent.tenant_id', '=', tenantId)
      .orderBy('membership.sort_order', 'asc')
      .execute()

    members = rows.map((row) => ({
      id: row.id,
      agent_key: row.agent_key,
      name: row.name,
      display_name: row.display_name,
      status: row.status,
      is_enabled: row.is_enabled,
      policy_id: row.policy_id,
      sort_order: row.sort_order,
    }))
  }

  // Backward-compatible fallback: if no active team exists yet, build from current agents.
  if (!members.length) {
    const rows = await db
      .selectFrom('agent')
      .select(['id', 'agent_key', 'name', 'display_name', 'status', 'policy_id', 'created_at'])
      .where('tenant_id', '=', tenantId)
      .where('status', '!=', 'archived')
      .orderBy('created_at', 'asc')
      .execute()

    members = rows.map((row, index) => ({
      id: row.id,
      agent_key: row.agent_key,
      name: row.name,
      display_name: row.display_name,
      status: row.status,
      is_enabled: row.status === 'active',
      policy_id: row.policy_id,
      sort_order: index,
    }))
  }

  const policyRows = await db
    .selectFrom('ai_policy')
    .select(['id', 'name', 'is_default'])
    .where('tenant_id', '=', tenantId)
    .execute()

  const assignmentRows = await db
    .selectFrom('policy_assignment')
    .select(['principal_type', 'principal_id', 'policy_id', 'scope_hat_id', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .orderBy('created_at', 'desc')
    .execute()

  const agentIds = members.map((member) => member.id)
  const modelRows = agentIds.length
    ? await db
        .selectFrom('agent_model_config')
        .selectAll()
        .where('agent_id', 'in', agentIds)
        .execute()
    : []

  const routingRows = activeConfig?.id
    ? await db
        .selectFrom('team_routing')
        .select(['route_key', 'agent_id', 'constraints_json'])
        .where('team_config_id', '=', activeConfig.id)
        .execute()
    : []

  const agentsById = new Map<string, AgentRegistryEntry>()
  const agentsByKey = new Map<string, AgentRegistryEntry>()
  for (const member of members) {
    agentsById.set(member.id, member)
    agentsByKey.set(member.agent_key, member)
  }

  const policiesById = new Map<string, { id: string; name: string; is_default: boolean }>()
  for (const row of policyRows) {
    policiesById.set(row.id, {
      id: row.id,
      name: row.name,
      is_default: Boolean(row.is_default),
    })
  }

  const routingByKey = new Map<string, RoutingEntry>()
  for (const row of routingRows) {
    routingByKey.set(row.route_key, row)
  }

  const modelConfigByAgentId = new Map<string, TeamModelConfig>()
  for (const row of modelRows) {
    modelConfigByAgentId.set(row.agent_id, {
      ...row,
      temperature: coerceNumber(row.temperature),
      max_tokens: coerceNumber(row.max_tokens),
    })
  }

  const defaultPolicyId = policyRows.find((row) => Boolean(row.is_default))?.id ?? null

  return {
    tenant_id: tenantId,
    team_config_id: activeConfig?.id ?? null,
    version: activeConfig?.version ?? 0,
    hash: activeConfig?.hash ?? 'legacy-agent-fallback',
    loaded_at: now.toISOString(),
    agents_by_id: agentsById,
    agents_by_key: agentsByKey,
    policies_by_id: policiesById,
    default_policy_id: defaultPolicyId,
    policy_assignments: assignmentRows,
    model_config_by_agent_id: modelConfigByAgentId,
    routing_by_key: routingByKey,
  }
}

export async function getTenantTeamRegistry(tenantId: string): Promise<TeamRegistrySnapshot> {
  const cached = tenantRegistryCache.get(tenantId)
  const now = Date.now()
  if (cached && cached.expires_at > now) {
    return cached.snapshot
  }

  const snapshot = await buildSnapshot(tenantId)
  tenantRegistryCache.set(tenantId, {
    expires_at: now + REGISTRY_TTL_MS,
    snapshot,
  })

  return snapshot
}

export function invalidateTenantTeamRegistry(tenantId: string): void {
  tenantRegistryCache.delete(tenantId)
}

export async function resolveTeamAgentPrincipal(tenantId: string, principalId: string) {
  const registry = await getTenantTeamRegistry(tenantId)
  const agent = registry.agents_by_id.get(principalId)

  if (!agent) {
    throw new OperationError('Agent is not part of the active team config', 'FORBIDDEN', 403)
  }

  if (!agent.is_enabled || agent.status !== 'active') {
    throw new OperationError('Agent is disabled in active team config', 'FORBIDDEN', 403)
  }

  return agent
}

export async function getEffectivePolicyForPrincipal(params: {
  tenantId: string
  principalType: CorePrincipalType
  principalId: string
  hatId?: string | null
}): Promise<{ id: string; source: 'assignment' | 'agent' | 'default' } | null> {
  const registry = await getTenantTeamRegistry(params.tenantId)

  if (params.principalType === 'system') {
    return null
  }

  const principalType = params.principalType === 'human' ? 'human' : 'agent'
  const hatId = params.hatId ?? null

  const scopedAssignment = registry.policy_assignments.find(
    (assignment) =>
      assignment.principal_type === principalType &&
      assignment.principal_id === params.principalId &&
      assignment.scope_hat_id === hatId
  )

  if (scopedAssignment && registry.policies_by_id.has(scopedAssignment.policy_id)) {
    return { id: scopedAssignment.policy_id, source: 'assignment' }
  }

  const unscopedAssignment = registry.policy_assignments.find(
    (assignment) =>
      assignment.principal_type === principalType &&
      assignment.principal_id === params.principalId &&
      assignment.scope_hat_id === null
  )

  if (unscopedAssignment && registry.policies_by_id.has(unscopedAssignment.policy_id)) {
    return { id: unscopedAssignment.policy_id, source: 'assignment' }
  }

  if (params.principalType === 'agent') {
    const agent = registry.agents_by_id.get(params.principalId)
    if (agent?.policy_id && registry.policies_by_id.has(agent.policy_id)) {
      return { id: agent.policy_id, source: 'agent' }
    }
  }

  if (registry.default_policy_id && registry.policies_by_id.has(registry.default_policy_id)) {
    return { id: registry.default_policy_id, source: 'default' }
  }

  return null
}

export async function getAgentModelConfig(tenantId: string, agentId: string) {
  const registry = await getTenantTeamRegistry(tenantId)
  return registry.model_config_by_agent_id.get(agentId) ?? null
}

export async function selectAgentForRoute(
  tenantId: string,
  routeKey: string
): Promise<string | null> {
  const registry = await getTenantTeamRegistry(tenantId)
  const routed = registry.routing_by_key.get(routeKey)
  if (routed) {
    const candidate = registry.agents_by_id.get(routed.agent_id)
    if (candidate?.is_enabled && candidate.status === 'active') {
      return candidate.id
    }
  }

  for (const candidate of registry.agents_by_id.values()) {
    if (candidate.is_enabled && candidate.status === 'active') {
      return candidate.id
    }
  }

  return null
}

export async function emitTeamRewired(input: {
  tenant_id: string
  reason: string
  changed_entities?: string[]
  error?: string | null
}): Promise<void> {
  invalidateTenantTeamRegistry(input.tenant_id)

  tenantRewireState.set(input.tenant_id, {
    last_rewire_at: new Date().toISOString(),
    last_rewire_reason: input.reason,
    last_rewire_error: input.error ?? null,
  })

  try {
    const db = getDatabase()
    const hatId = await getOrCreateUnassignedHatId(db, input.tenant_id)
    const registry = await getTenantTeamRegistry(input.tenant_id)

    await db
      .insertInto('timeline_event')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenant_id,
        hat_id: hatId,
        occurred_at: new Date(),
        event_type: 'team.rewired',
        actor_contact_id: null,
        contact_id: null,
        company_id: null,
        project_id: null,
        task_id: null,
        interaction_id: null,
        calendar_event_id: null,
        payload: {
          reason: input.reason,
          changed_entities: input.changed_entities ?? [],
          new_team_config_version: registry.version,
          new_team_config_hash: registry.hash,
          error: input.error ?? null,
        },
        created_at: new Date(),
      })
      .execute()
  } catch (error) {
    console.warn('[TeamRegistry] Failed to journal team.rewired', {
      tenantId: input.tenant_id,
      error,
    })
  }
}

export async function getTeamStatus(tenantId: string) {
  const registry = await getTenantTeamRegistry(tenantId)
  const agents = Array.from(registry.agents_by_id.values())
  const enabledCount = agents.filter(
    (agent) => agent.is_enabled && agent.status === 'active'
  ).length
  const disabledCount = agents.length - enabledCount
  const state = tenantRewireState.get(tenantId)

  return {
    team_config_id: registry.team_config_id,
    version: registry.version,
    hash: registry.hash,
    loaded_at: registry.loaded_at,
    agent_count: agents.length,
    enabled_agent_count: enabledCount,
    disabled_agent_count: disabledCount,
    policy_assignment_count: registry.policy_assignments.length,
    last_rewire_at: state?.last_rewire_at ?? null,
    last_rewire_reason: state?.last_rewire_reason ?? null,
    last_rewire_error: state?.last_rewire_error ?? null,
  }
}
