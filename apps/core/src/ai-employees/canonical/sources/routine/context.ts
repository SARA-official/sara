import { KnowledgePreferenceService } from '../../../../services/atomic-units/KnowledgePreferenceService'
import { projectUserConventions, type UserConventionRead } from '../chat/ChatMemoryRuleContext'
import { loadMailRoutineInput } from '../../../../services/MailRoutineService'
import { getDatabase } from '../../../../config/database'
import { getToolBrokerConnectorReadiness, getToolBrokerHarnessReadiness } from '../../../../toolbroker/runtime'
import type { AgentLoopVersionId } from '../../../types'
import { loadCanonicalPromptContext } from '../../promptContext'
import { loadCurrentInteractionRow } from '../research/context'
import { loadAgentRow } from '../shared/agentRow'
import type {
  CanonicalAgentContextBundle,
  CanonicalAgentCurrentInteractionRow,
  CanonicalAgentTaskRow,
} from '../task/context'

type Db = ReturnType<typeof getDatabase>

export interface CanonicalAgentRoutineContextLoadInput {
  tenantId: string
  sourceEntityId?: string | null
  routineText?: string | null
  mailRoutine?: boolean
  agentId?: string | null
  versionId?: AgentLoopVersionId | null
  requestedByUserId?: string | null
}

export interface CanonicalAgentRoutineContextBundle extends CanonicalAgentContextBundle {
  mailMessageId?: string
  conventions?: UserConventionRead
  routine: {
    runId: string
    name: string
    text: string
    plannedAt: Date | null
    lastRun: { status: string; at: Date } | null
    runKind: 'main' | 'vorbereitung'
    preparation: string | null
    origin: 'acceptance' | 'lane_test' | null
  }
}

function buildRoutineTaskSurrogate(params: {
  runId: string
  name: string
  text: string
  tenantId: string
  createdAt: Date
  agentId: string | null
  currentInteraction: CanonicalAgentCurrentInteractionRow | null
}): CanonicalAgentTaskRow {
  const { currentInteraction } = params
  return {
    id: params.runId,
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
    assigned_agent_id: params.agentId,
    created_by_user_profile_id: null,
    created_by_agent_id: params.agentId,
    origin_proposal_id: null,
    title: params.name,
    description: params.text,
    status: 'in_progress',
    control_state: 'active',
    due_date: null,
    priority: 'medium',
    completed_at: null,
    tenant_id: params.tenantId,
    created_at: params.createdAt,
    updated_at: params.createdAt,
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

export async function loadCanonicalAgentRoutineContext(
  input: CanonicalAgentRoutineContextLoadInput,
  db: Db = getDatabase()
): Promise<CanonicalAgentRoutineContextBundle> {
  const runId = input.sourceEntityId
  let text = input.mailRoutine ? input.routineText : input.routineText?.trim()
  // The caller must match both the creator and the stored run before loading personal context.
  if (!runId || !text?.trim() || !input.requestedByUserId) {
    throw new Error('AI_EMPLOYEE_ROUTINE_SOURCE_INVALID')
  }
  const mail = input.mailRoutine ? await loadMailRoutineInput(db, {
    tenantId: input.tenantId, messageId: runId, userId: input.requestedByUserId,
  }) : null
  if (input.mailRoutine && (!mail || mail.agentId !== input.agentId)) throw new Error('MAIL_ROUTINE_NOT_ADMITTED')
  if (mail) text = mail.text
  const row = mail ? {
    automation_id: runId, planned_at: null, run_kind: 'main', created_at: mail.receivedAt,
    name: 'Mail routine', origin: null,
  } : await db
    .selectFrom('automation_run as run')
    .innerJoin('automation', (join) =>
      join.onRef('automation.id', '=', 'run.automation_id').onRef('automation.tenant_id', '=', 'run.tenant_id')
    )
    .select([
      'run.automation_id as automation_id',
      'run.planned_at as planned_at',
      'run.run_kind as run_kind',
      'run.created_at as created_at',
      'automation.name as name',
      'automation.origin as origin',
    ])
    .where('run.tenant_id', '=', input.tenantId)
    .where('run.id', '=', runId)
    .where('automation.created_by', '=', input.requestedByUserId)
    .where('run.user_id', '=', input.requestedByUserId)
    .executeTakeFirst()
  if (!row) throw new Error('AI_EMPLOYEE_ROUTINE_RUN_NOT_FOUND')

  const lastRun = mail ? null : await db
    .selectFrom('automation_run')
    .select(['status', 'created_at'])
    .where('tenant_id', '=', input.tenantId)
    .where('automation_id', '=', row.automation_id)
    .where('id', '!=', runId)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()

  // The evening-before run of the same slot hands its sentence to the main run.
  const preparation = !mail && row.run_kind === 'main' && row.planned_at
    ? await db
        .selectFrom('automation_run as prep')
        .innerJoin('workflow_result_artifact as result', 'result.automation_run_id', 'prep.id')
        .select('result.summary_text')
        .where('prep.tenant_id', '=', input.tenantId)
        .where('prep.automation_id', '=', row.automation_id)
        .where('prep.user_id', '=', input.requestedByUserId)
        .where('prep.planned_at', '=', row.planned_at)
        .where('prep.run_kind', '=', 'vorbereitung')
        .executeTakeFirst()
    : null

  const agentId = input.agentId ?? null
  const agent = agentId ? await loadAgentRow(db, input.tenantId, agentId) : null
  const currentInteraction = await loadCurrentInteractionRow(db, input.tenantId, input.requestedByUserId)
  const task = buildRoutineTaskSurrogate({
    runId,
    name: row.name,
    text,
    tenantId: input.tenantId,
    createdAt: row.created_at as Date,
    agentId,
    currentInteraction,
  })
  const actor = { tenantId: input.tenantId, userId: input.requestedByUserId }
  const [promptContext, preferences] = await Promise.all([
    loadCanonicalPromptContext(db, {
      tenantId: input.tenantId, userId: currentInteraction?.user_id ?? actor.userId,
    }),
    new KnowledgePreferenceService(db).readCurrent(actor).catch(() => null),
  ])
  const conventions: UserConventionRead = preferences
    ? await projectUserConventions(db, actor, preferences) : { status: 'unavailable', rows: [] }

  const toolCapabilities = !mail ? await (async () => {
    const [connector, harness] = await Promise.all([
      getToolBrokerConnectorReadiness(db),
      getToolBrokerHarnessReadiness(db),
    ])
    // An unanswered probe is distinct from a confirmed unavailable broker.
    if (harness.probe_status === 'undetermined') {
      throw new Error(`TOOL_BROKER_READINESS_UNDETERMINED: ${harness.probe_error ?? 'unknown probe failure'}`)
    }
    return { toolBrokerConnectorReadsReady: connector.ready, toolBrokerHarnessReady: harness.ready }
  })() : undefined

  return {
    prompt_context: promptContext,
    conventions,
    ...(toolCapabilities ? { tool_capabilities: toolCapabilities } : {}),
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
    ...(mail ? { mailMessageId: runId } : {}),
    routine: {
      runId,
      name: row.name,
      text,
      plannedAt: (row.planned_at as Date | null) ?? null,
      lastRun: lastRun ? { status: lastRun.status, at: lastRun.created_at as Date } : null,
      runKind: row.run_kind === 'vorbereitung' ? 'vorbereitung' : 'main',
      preparation: preparation?.summary_text ?? null,
      origin: row.origin === 'acceptance' || row.origin === 'lane_test' ? row.origin : null,
    },
  } as CanonicalAgentRoutineContextBundle
}
