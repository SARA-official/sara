import { loadAgentRow } from '../shared/agentRow'
import { loadCanonicalPromptContext } from '../../promptContext'
import { sql, type Kysely, type Selectable } from 'kysely'
import {
  getDatabase,
  type AgentSubprocessDispatchTable,
  type AgentSubprocessResultTable,
  type Database,
} from '../../../../config/database'
import type {
  CanonicalAgentContextBundle,
  CanonicalAgentCurrentInteractionRow,
  CanonicalAgentTaskRow,
} from '../task/context'
import type { AgentLoopVersionId } from '../../../types'

type Db = ReturnType<typeof getDatabase>

/**
 * A detached research subprocess is dispatched via the CoreEngine subprocess authority
 * (`coreengine/subprocessPersistencePorts.ts`), which is this row's one writer. It has no
 * `status` column of its own — the outcome lives on `agent_subprocess_result.terminal_status`,
 * which is why context loading also reads that table (see `CanonicalAgentSubprocessResultRow`).
 */
export type CanonicalAgentSubprocessDispatchRow = Selectable<AgentSubprocessDispatchTable>

/**
 * The terminal outcome of a subprocess dispatch, when one has been written. Absent while the
 * child session is still running.
 */
export type CanonicalAgentSubprocessResultRow = Selectable<AgentSubprocessResultTable>

export interface CanonicalAgentResearchContextLoadInput {
  tenantId: string
  dispatchId: string
  agentId?: string | null
  versionId?: AgentLoopVersionId | null
  requestedByUserId?: string | null
}

export interface CanonicalAgentResearchContextBundle extends CanonicalAgentContextBundle {
  dispatch: CanonicalAgentSubprocessDispatchRow
  result: CanonicalAgentSubprocessResultRow | null
}


export async function loadCurrentInteractionRow(
  db: Db,
  tenantId: string,
  requestedByUserId?: string | null
): Promise<CanonicalAgentCurrentInteractionRow | null> {
  if (!requestedByUserId) return null
  // `user_profiles` is not a key of the Kysely `Database` interface (see the identical,
  // already-admitted pattern in `../task/context.ts` and `../chore/context.ts`), so this query is
  // typed through `any` like its siblings there rather than left to fail a brand-new-file compile
  // that cannot pre-admit debt the way an existing file's ledger entry can.
  const row = await (db as any)
    .selectFrom('user_profiles')
    .select(['id', 'user_id', 'display_name', 'full_name', 'email'])
    .where('tenant_id', '=', tenantId)
    .where((eb: any) =>
      eb.or([eb('id', '=', requestedByUserId), eb('user_id', '=', requestedByUserId)])
    )
    // The requester is an auth id: when both spellings match, the row it owns wins.
    .orderBy(sql`(user_id = ${requestedByUserId})`, 'desc')
    .executeTakeFirst()
  return (row as CanonicalAgentCurrentInteractionRow | undefined) ?? null
}

async function loadDispatchRow(
  db: Db,
  tenantId: string,
  dispatchId: string
): Promise<CanonicalAgentSubprocessDispatchRow> {
  const row = await db
    .selectFrom('agent_subprocess_dispatch')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', '=', dispatchId)
    .executeTakeFirst()
  if (!row) {
    throw new Error(`Subprocess dispatch not found: ${dispatchId}`)
  }
  return row
}

async function loadResultRow(
  db: Db,
  tenantId: string,
  dispatchId: string
): Promise<CanonicalAgentSubprocessResultRow | null> {
  const row = await db
    .selectFrom('agent_subprocess_result')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('subprocess_id', '=', dispatchId)
    .executeTakeFirst()
  return row ?? null
}

/**
 * The dispatch row carries no status of its own; the terminal result is the only source of truth
 * for whether the detached run finished, and how. No result yet means still running.
 */
export function mapDispatchStatusToTaskStatus(
  result: CanonicalAgentSubprocessResultRow | null
): CanonicalAgentTaskRow['status'] {
  if (!result) return 'in_progress'
  switch (result.terminal_status) {
    case 'completed':
      return 'done'
    case 'cancelled':
      return 'cancelled'
    case 'needs_input':
      return 'in_progress'
    case 'failed':
    case 'budget_exhausted':
    case 'deadline_exceeded':
    default:
      return 'blocked'
  }
}

export function summarizeObjective(objective: string): string {
  const singleLine = objective.replace(/\s+/g, ' ').trim()
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine
}

export function buildResearchTaskSurrogate(params: {
  dispatch: CanonicalAgentSubprocessDispatchRow
  result: CanonicalAgentSubprocessResultRow | null
  agentId: string | null
  currentInteraction: CanonicalAgentCurrentInteractionRow | null
}): CanonicalAgentTaskRow {
  const { dispatch, result, agentId, currentInteraction } = params
  return {
    id: dispatch.id,
    parent_task_id: null,
    contact_id: null,
    company_id: null,
    board_id: null,
    goal_id: null,
    project_id: null,
    initiative_id: null,
    hat_id: '00000000-0000-4000-8000-000000000000',
    agent_loop_version: 'canonical',
    assignee_user_profile_id: null,
    assigned_agent_id: agentId ?? dispatch.owner_employee_id,
    created_by_user_profile_id: null,
    created_by_agent_id: dispatch.owner_employee_id,
    origin_proposal_id: null,
    title: summarizeObjective(dispatch.objective),
    description: dispatch.objective,
    status: mapDispatchStatusToTaskStatus(result),
    control_state: 'active',
    // Dispatch expiry governs spawn admission, not the research task duration.
    due_date: null,
    priority: 'medium',
    completed_at: result?.delivered_at ?? null,
    tenant_id: dispatch.tenant_id,
    created_at: dispatch.created_at,
    updated_at: dispatch.created_at,
    deleted_at: null,
    created_by_profile_display_name: null,
    created_by_profile_full_name: null,
    created_by_profile_email: null,
    created_by_profile_avatar_url: null,
    created_by_agent_name: null,
    created_by_agent_display_name: null,
    created_by_agent_role: null,
    created_by_agent_role_name: null,
    created_by_agent_avatar_url: null,
    created_by_override_avatar_url: null,
    assignee_profile_display_name: currentInteraction?.display_name ?? null,
    assignee_profile_full_name: currentInteraction?.full_name ?? null,
    assignee_profile_email: currentInteraction?.email ?? null,
    assignee_profile_avatar_url: null,
    assignee_agent_name: null,
    assignee_agent_display_name: null,
    assignee_agent_role: null,
    assignee_agent_role_name: null,
    assignee_agent_avatar_url: null,
    assignee_override_avatar_url: null,
  }
}

export async function loadCanonicalAgentResearchContext(
  input: CanonicalAgentResearchContextLoadInput,
  db: Kysely<Database> = getDatabase()
): Promise<CanonicalAgentResearchContextBundle> {
  const dispatch = await loadDispatchRow(db, input.tenantId, input.dispatchId)
  const result = await loadResultRow(db, input.tenantId, input.dispatchId)
  const agentId = input.agentId ?? dispatch.owner_employee_id ?? null
  const agent = agentId ? await loadAgentRow(db, input.tenantId, agentId) : null
  const currentInteraction = await loadCurrentInteractionRow(
    db,
    input.tenantId,
    input.requestedByUserId ?? null
  )

  const task = buildResearchTaskSurrogate({
    dispatch,
    result,
    agentId,
    currentInteraction,
  })

  const promptContext = await loadCanonicalPromptContext(db, { tenantId: input.tenantId, userId: currentInteraction?.user_id ?? input.requestedByUserId ?? null })

  return {
    prompt_context: promptContext,
    agent,
    availableAgents: [],
    policy: null,
    task,
    currentInteraction,
    childTasks: [],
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
    dispatch,
    result,
  }
}
