import { loadAgentRow } from '../shared/agentRow'
import { loadCanonicalPromptContext } from '../../promptContext'
import { describeResearchProbe } from '../../tools/contracts/availability'
import { sql } from 'kysely'
import { getDatabase } from '../../../../config/database'
import type {
  CanonicalAgentContextBundle,
  CanonicalAgentCurrentInteractionRow,
  CanonicalAgentTaskRow,
} from '../task/context'
import type { AgentLoopVersionId } from '../../../types'
import { getMemoryFirewallReadiness } from '../../../../toolbroker/runtime'
import { createAtomicUnitProductionRollout } from '../../../../services/atomic-units/AtomicUnitProductionRollout'
import { loadCanonicalAgentAtomicContextReadGates } from '../../tools'
import { resolveAgentRuntimeSchemaReadiness } from '../../runtime/schemaReadiness'

type Db = ReturnType<typeof getDatabase>

export interface CanonicalAgentAiChoreRow {
  id: string
  tenant_id: string
  agent_id: string
  agent_loop_version: string
  origin_source_type: string | null
  origin_source_id: string | null
  origin_message_id: string | null
  origin_session_id: string | null
  origin_run_id: string | null
  title: string
  description: string
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'cancelled'
  result_json: unknown | null
  error_json: unknown | null
  expected_updated_at: Date | null
  created_at: Date
  updated_at: Date
  completed_at: Date | null
}

export interface CanonicalAgentChoreContextLoadInput {
  tenantId: string
  choreId: string
  agentId?: string | null
  versionId?: AgentLoopVersionId | null
  requestedByUserId?: string | null
}

export interface CanonicalAgentChoreContextBundle extends CanonicalAgentContextBundle {
  chore: CanonicalAgentAiChoreRow
}


async function loadCurrentInteractionRow(
  db: Db,
  tenantId: string,
  requestedByUserId?: string | null
): Promise<CanonicalAgentCurrentInteractionRow | null> {
  if (!requestedByUserId) return null
  const row = await db
    .selectFrom('user_profiles')
    .select(['id', 'user_id', 'display_name', 'full_name', 'email'])
    .where('tenant_id', '=', tenantId)
    .where((eb) => eb.or([eb('id', '=', requestedByUserId), eb('user_id', '=', requestedByUserId)]))
    // The requester is an auth id: when both spellings match, the row it owns wins.
    .orderBy(sql`(user_id = ${requestedByUserId})`, 'desc')
    .executeTakeFirst()
  return (row as CanonicalAgentCurrentInteractionRow | undefined) ?? null
}

async function loadChoreRow(
  db: Db,
  tenantId: string,
  choreId: string
): Promise<CanonicalAgentAiChoreRow> {
  const row = await db
    .selectFrom('ai_chore')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', '=', choreId)
    .executeTakeFirst()
  if (!row) {
    throw new Error(`AI chore not found: ${choreId}`)
  }
  return row as CanonicalAgentAiChoreRow
}

function mapChoreStatusToTaskStatus(
  status: CanonicalAgentAiChoreRow['status']
): CanonicalAgentTaskRow['status'] {
  if (status === 'pending') return 'todo'
  if (status === 'in_progress') return 'in_progress'
  if (status === 'cancelled') return 'cancelled'
  if (status === 'failed') return 'blocked'
  return 'done'
}

function buildChoreTaskSurrogate(params: {
  chore: CanonicalAgentAiChoreRow
  agentId: string | null
  currentInteraction: CanonicalAgentCurrentInteractionRow | null
}): CanonicalAgentTaskRow {
  const now = params.chore.updated_at
  return {
    id: params.chore.id,
    contact_id: null,
    company_id: null,
    board_id: null,
    goal_id: null,
    project_id: null,
    initiative_id: null,
    hat_id: '00000000-0000-4000-8000-000000000000',
    agent_loop_version: params.chore.agent_loop_version || 'canonical',
    assignee_user_profile_id: params.currentInteraction?.id ?? null,
    assigned_agent_id: params.agentId ?? params.chore.agent_id,
    created_by_user_profile_id: params.currentInteraction?.id ?? null,
    created_by_agent_id: null,
    origin_proposal_id: null,
    title: params.chore.title,
    description: params.chore.description,
    status: mapChoreStatusToTaskStatus(params.chore.status),
    due_date: null,
    priority: 'medium',
    completed_at: params.chore.completed_at,
    tenant_id: params.chore.tenant_id,
    created_at: params.chore.created_at,
    updated_at: now,
    deleted_at: null,
    created_by_profile_display_name: params.currentInteraction?.display_name ?? null,
    created_by_profile_full_name: params.currentInteraction?.full_name ?? null,
    created_by_profile_email: params.currentInteraction?.email ?? null,
    created_by_profile_avatar_url: null,
    created_by_agent_name: null,
    created_by_agent_display_name: null,
    created_by_agent_role: null,
    created_by_agent_role_name: null,
    created_by_agent_avatar_url: null,
    created_by_override_avatar_url: null,
    assignee_profile_display_name: params.currentInteraction?.display_name ?? null,
    assignee_profile_full_name: params.currentInteraction?.full_name ?? null,
    assignee_profile_email: params.currentInteraction?.email ?? null,
    assignee_profile_avatar_url: null,
    assignee_agent_name: null,
    assignee_agent_display_name: null,
    assignee_agent_role: null,
    assignee_agent_role_name: null,
    assignee_agent_avatar_url: null,
    assignee_override_avatar_url: null,
  }
}

export async function loadCanonicalAgentChoreContext(
  input: CanonicalAgentChoreContextLoadInput,
  db: Db = getDatabase()
): Promise<CanonicalAgentChoreContextBundle> {
  const chore = await loadChoreRow(db, input.tenantId, input.choreId)
  const agentId = input.agentId ?? chore.agent_id ?? null
  const agent = agentId ? await loadAgentRow(db, input.tenantId, agentId) : null
  const currentInteraction = await loadCurrentInteractionRow(
    db,
    input.tenantId,
    input.requestedByUserId ?? null
  )
  const [memoryFirewall, atomicContextReadGates, subprocessRuntimeReadiness] = await Promise.all([
    getMemoryFirewallReadiness(db).catch(() => ({
      ready: false,
      probe_status: 'undetermined' as const,
    })),
    loadCanonicalAgentAtomicContextReadGates({
      tenantId: input.tenantId,
      consumer: 'chore',
      rollout: createAtomicUnitProductionRollout(db as any),
    }),
    // Gate 3: same census-backed derivation as the task source — `helper_run_start` is also
    // registered for `chore` (registry.ts), so it must not default to visible here either.
    resolveAgentRuntimeSchemaReadiness({ db }),
  ])

  const task = buildChoreTaskSurrogate({
    chore,
    agentId,
    currentInteraction,
  })

  const promptContext = await loadCanonicalPromptContext(db, { tenantId: input.tenantId, userId: currentInteraction?.user_id ?? input.requestedByUserId ?? null })

  return {
    prompt_context: promptContext,
    agent,
    policy: null,
    task,
    currentInteraction,
    subtasks: [],
    comments: [],
    history: [],
    results: [],
    latestSession: null,
    sessionRuns: [],
    sessionAsks: [],
    sessionContextBlocks: [],
    loadedAt: new Date(),
    tenantId: input.tenantId,
    taskId: task.id,
    agentId,
    versionId: input.versionId ?? null,
    tool_capabilities: {
      memoryFirewallReady: memoryFirewall.ready,
      memoryFirewallReadiness: describeResearchProbe('memory_firewall', memoryFirewall),
      atomicContextReadGates,
      subprocessCreationReady: subprocessRuntimeReadiness.ready,
    },
    chore,
  } as CanonicalAgentChoreContextBundle
}
