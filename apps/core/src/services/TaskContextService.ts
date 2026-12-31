import { getDatabase, type Database } from '../config/database'
import type { Transaction } from 'kysely'
import { preparedWorkspaceService } from './PreparedWorkspaceService'
import { hatContextHubService } from './HatContextHubService'
import { agentRuntimeService } from './AgentRuntimeService'
import {
  taskService,
  type Task,
  type TaskComment,
  type TaskResult,
  type TaskService,
} from './TaskService'
import {
  loadTaskArtifactRefPresentation,
  parseTaskArtifactRefPayload,
  requiredTaskArtifactOutputFormats,
  type TaskArtifactRefPresentation,
} from './taskArtifactBridge'
import type { ArtifactTaskResultRow } from '../artifacts/types'
import { taskslabService } from './TasksLabService'
import { projectService } from './ProjectService'
import { companyService } from './CompanyService'
import { contactService } from './PersonService'
import { taskBoardService } from './TaskBoardService'

const RESULT_NOT_FINAL = 'Result exists but is not final yet.'

export type TaskProtocolName =
  | 'plan'
  | 'research'
  | 'analysis'
  | 'draft'
  | 'execution'
  | 'coordination'

export interface TaskProtocolResolution {
  protocol: TaskProtocolName
  source: 'policy' | 'heuristic' | 'fallback'
  reason: string
  confidence: number
  required_context_sources: string[]
  recommended_completion_rule: string
  recommended_next_tools: string[]
}

export interface TaskContextBundle {
  task: Task
  protocol: TaskProtocolResolution
  policy: {
    name: string
    enabled: boolean
    role_mode: string
    autonomy_level: string
    action_rules_json: Record<string, unknown>
    readiness_rules_json: Record<string, unknown>
    followup_rules_json: Record<string, unknown>
    collaboration_rules_json: Record<string, unknown>
    prompt_overlay: string | null
  }
  sources: {
    hat: Record<string, unknown> | null
    resolved_prompt_preview: Record<string, unknown> | null
    board: Record<string, unknown> | null
    goal: Record<string, unknown> | null
    initiative: Record<string, unknown> | null
    project: Record<string, unknown> | null
    company: Record<string, unknown> | null
    contact: Record<string, unknown> | null
    workspace_brief: Record<string, unknown> | null
    latest_result: TaskResult | null
    recent_comments: TaskComment[]
    comments_total: number
    comments_omitted: number
    comments_read_path: string
    recent_timeline_events: Array<Record<string, unknown>>
  }
  /** Human-readable projection of the latest result's artifact reference (PPW-301 bridge):
      the resolver's title + revision lifted into the agent's context, never a cached guess. */
  artifact_ref_view: TaskArtifactRefPresentation | null
  available_context_sources: string[]
  context_gaps: string[]
  close_readiness: {
    can_finalize: boolean
    reasons: string[]
  }
}

export interface TaskResultValidation {
  task_id: string
  result_id: string | null
  protocol: TaskProtocolResolution
  result_status: TaskResult['status'] | null
  result_type: TaskResult['result_type'] | null
  artifact_ref_view: TaskArtifactRefPresentation | null
  is_valid: boolean
  can_finalize: boolean
  missing_context_sources: string[]
  missing_result_fields: string[]
  missing_sections: string[]
  reasons: string[]
  warnings: string[]
  recommended_next_tools: string[]
}

type TaskContextTaskReader = Pick<
  TaskService,
  'getTaskForTenant' | 'getLatestResult' | 'listComments' | 'listSubtasks'
>

const PROTOCOL_KEYWORDS: Array<{ protocol: TaskProtocolName; patterns: RegExp[] }> = [
  {
    protocol: 'research',
    patterns: [
      /\bresearch\b/i,
      /\binvestigat(e|ion)\b/i,
      /\bbenchmark\b/i,
      /\bcompare\b/i,
      /\bscan\b/i,
      /\bfind out\b/i,
    ],
  },
  {
    protocol: 'analysis',
    patterns: [
      /\banaly[sz]e\b/i,
      /\baudit\b/i,
      /\breview\b/i,
      /\bdiagnos(e|is)\b/i,
      /\bevaluate\b/i,
    ],
  },
  {
    protocol: 'draft',
    patterns: [
      /\bdraft\b/i,
      /\bwrite\b/i,
      /\bcompose\b/i,
      /\bcopy\b/i,
      /\bbrief\b/i,
      /\bproposal\b/i,
    ],
  },
  {
    protocol: 'plan',
    patterns: [
      /\bplan\b/i,
      /\bstrategy\b/i,
      /\bgo[- ]?to[- ]?market\b/i,
      /\broadmap\b/i,
      /\blaunch\b/i,
      /\bpositioning\b/i,
      /\bplaybook\b/i,
    ],
  },
  {
    protocol: 'coordination',
    patterns: [
      /\bcoordinate\b/i,
      /\bfollow[- ]?up\b/i,
      /\borganize\b/i,
      /\bschedule\b/i,
      /\balign\b/i,
    ],
  },
]

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
}

function normalizeProtocol(value: unknown): TaskProtocolName | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (
    normalized === 'plan' ||
    normalized === 'research' ||
    normalized === 'analysis' ||
    normalized === 'draft' ||
    normalized === 'execution' ||
    normalized === 'coordination'
  ) {
    return normalized
  }
  return null
}

function buildProtocolHints(task: {
  title: string
  description: string | null
}): TaskProtocolName[] {
  const corpus = `${task.title}\n${task.description || ''}`
  const hits: TaskProtocolName[] = []
  for (const entry of PROTOCOL_KEYWORDS) {
    if (entry.patterns.some((pattern) => pattern.test(corpus))) {
      hits.push(entry.protocol)
    }
  }
  return hits
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
}

function sourceLabel(source: string): string {
  switch (source) {
    case 'hat':
      return 'hat'
    case 'resolved_prompt_preview':
      return 'resolved prompt preview'
    case 'initiative':
      return 'initiative'
    case 'goal':
      return 'goal'
    case 'board':
      return 'task board'
    case 'project':
      return 'project'
    case 'company':
      return 'company'
    case 'contact':
      return 'contact'
    case 'workspace_brief':
      return 'workspace brief'
    case 'latest_result':
      return 'result'
    case 'recent_comments':
      return 'discussion'
    case 'recent_timeline_events':
      return 'timeline'
    default:
      return source
  }
}

function recommendedToolForSource(source: string): string {
  switch (source) {
    case 'hat':
      return 'hat_get_context_pack'
    case 'resolved_prompt_preview':
      return 'agent.get_resolved_prompt_preview'
    case 'initiative':
      return 'initiative.bundle.read'
    case 'goal':
      return 'initiative_goal.lookup_one'
    case 'board':
      return 'tasks.context_bundle.read'
    case 'project':
      return 'project.read_current'
    case 'company':
      return 'company.read_current'
    case 'contact':
      return 'contact.read_current'
    case 'workspace_brief':
      return 'workspace.latest_prepared_brief'
    case 'latest_result':
      return 'tasks.result.read_current'
    case 'recent_comments':
      return 'tasks.context_bundle.read'
    case 'recent_timeline_events':
      return 'tasks.context_bundle.read'
    default:
      return 'tasks.context_bundle.read'
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function protocolRequiredSections(protocol: TaskProtocolName): string[] {
  switch (protocol) {
    case 'plan':
      return ['Objective', 'Context', 'Plan', 'Risks', 'Next steps']
    case 'research':
      return ['Findings', 'Evidence', 'Open questions', 'Next actions']
    case 'analysis':
      return ['Diagnosis', 'Options', 'Recommendation', 'Risks']
    case 'draft':
      return ['Draft', 'Notes', 'Next steps']
    case 'coordination':
      return ['Summary', 'Blockers', 'Next steps']
    default:
      return []
  }
}

function hasRequiredSection(content: string, section: string): boolean {
  const normalized = content.toLowerCase()
  const sectionPattern = new RegExp(`(^|\\n)\\s*(#{1,6}\\s*)?${escapeRegExp(section)}\\b`, 'i')
  return sectionPattern.test(content) || normalized.includes(section.toLowerCase())
}

/** Bridge rows travel to S1's resolver in exactly the columns it reads (PPW-301). */
function taskResultToArtifactRow(result: TaskResult): ArtifactTaskResultRow {
  return {
    id: result.id,
    tenant_id: result.tenant_id,
    result_type: result.result_type,
    title: result.title,
    content: result.content,
    content_json: result.content_json ?? null,
    status: result.status,
  }
}

export class TaskContextService {
  constructor(
    private readonly db = getDatabase(),
    private readonly injectedTasks?: TaskContextTaskReader
  ) {}

  // Resolved on use, not in the constructor: this module and TaskService import each other, and the
  // module-level singleton below is constructed before `taskService` is initialized.
  private get tasks(): TaskContextTaskReader {
    return this.injectedTasks ?? taskService
  }

  private async getUserIdForUserProfileId(
    profileId: string,
    tenantId: string
  ): Promise<string | null> {
    const row = await this.db
      .selectFrom('user_profiles' as any)
      .select(['user_id'])
      .where('tenant_id', '=', tenantId as any)
      .where('id', '=', profileId as any)
      .executeTakeFirst()
    return typeof row?.user_id === 'string' ? row.user_id : null
  }

  private resolveProtocol(
    task: Task,
    effectiveAgentId: string | null,
    policy: {
      action_rules_json: Record<string, unknown>
      readiness_rules_json: Record<string, unknown>
      followup_rules_json: Record<string, unknown>
    }
  ): TaskProtocolResolution {
    const explicitProtocol = normalizeProtocol(policy.action_rules_json.default_protocol)
    const hints = buildProtocolHints(task)
    const protocol = explicitProtocol ?? hints[0] ?? 'execution'
    const source: TaskProtocolResolution['source'] =
      explicitProtocol !== null ? 'policy' : hints.length > 0 ? 'heuristic' : 'fallback'
    const reason =
      source === 'policy'
        ? `Default protocol set by policy: ${protocol}`
        : source === 'heuristic'
          ? `Protocol inferred from task text: ${protocol}`
          : 'No protocol hint found; falling back to execution'
    const requiredFromPolicy = unique([
      ...asStringArray(policy.action_rules_json.required_context_sources),
      ...(effectiveAgentId ? ['resolved_prompt_preview'] : []),
    ])

    const recommendedCompletionRule =
      protocol === 'plan' || protocol === 'research' || protocol === 'analysis'
        ? 'Create a final result artifact before closing.'
        : protocol === 'draft'
          ? 'Create a draft result artifact and finalize after review.'
          : protocol === 'coordination'
            ? 'Ask, tag, or delegate until the work is unblocked.'
            : 'Use task execution tools until the current work unit is complete.'

    return {
      protocol,
      source,
      reason,
      confidence: source === 'policy' ? 0.8 : source === 'heuristic' ? 0.7 : 0.4,
      required_context_sources: requiredFromPolicy,
      recommended_completion_rule: recommendedCompletionRule,
      recommended_next_tools: unique([
        effectiveAgentId &&
        (protocol === 'plan' ||
          protocol === 'research' ||
          protocol === 'analysis' ||
          protocol === 'draft')
          ? 'agent.get_resolved_prompt_preview'
          : '',
        task.hat_id ? 'hat_get_context_pack' : '',
        task.board_id ? 'tasks.context_bundle.read' : '',
        task.goal_id ? 'initiative_goal.lookup_one' : '',
        task.initiative_id ? 'initiative.bundle.read' : '',
        task.project_id ? 'project.read_current' : '',
        task.company_id ? 'company.read_current' : '',
        task.contact_id || task.person_id ? 'contact.read_current' : '',
        ...requiredFromPolicy.map((item) => recommendedToolForSource(item)),
      ]),
    }
  }

  private async loadInitiativeBundle(tenantId: string, initiativeId: string) {
    const initiative = await this.db
      .selectFrom('initiative')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', initiativeId)
      .executeTakeFirst()

    if (!initiative) {
      return null
    }

    const [goals, deliverables, stakeholders, dependencies, notes, tags] = await Promise.all([
      this.db
        .selectFrom('initiative_goal')
        .leftJoin(
          'initiative_goal_current',
          'initiative_goal_current.goal_id',
          'initiative_goal.id'
        )
        .select([
          'initiative_goal.id',
          'initiative_goal.title',
          'initiative_goal.status',
          'initiative_goal.priority',
          'initiative_goal.start_date',
          'initiative_goal.end_date',
          'initiative_goal.metric_id',
          'initiative_goal.target_value',
          'initiative_goal.notes',
          'initiative_goal_current.current_value',
        ])
        .where('initiative_goal.tenant_id', '=', tenantId)
        .where('initiative_goal.initiative_id', '=', initiativeId)
        .orderBy('initiative_goal.priority', 'desc')
        .orderBy('initiative_goal.created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('initiative_deliverable')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', initiativeId)
        .orderBy('sort_order', 'asc')
        .execute(),
      this.db
        .selectFrom('initiative_stakeholder')
        .leftJoin('contact', 'contact.id', 'initiative_stakeholder.person_id')
        .select([
          'initiative_stakeholder.initiative_id',
          'initiative_stakeholder.person_id',
          'initiative_stakeholder.agent_id',
          'initiative_stakeholder.role',
          'initiative_stakeholder.influence',
          'initiative_stakeholder.note',
        ])
        .where('initiative_stakeholder.initiative_id', '=', initiativeId)
        .execute(),
      this.db
        .selectFrom('initiative_dependency')
        .leftJoin(
          'initiative as dependency',
          'dependency.id',
          'initiative_dependency.depends_on_initiative_id'
        )
        .select([
          'initiative_dependency.initiative_id',
          'initiative_dependency.depends_on_initiative_id',
          'initiative_dependency.dependency_type',
          'initiative_dependency.note',
          'dependency.name as depends_on_name',
          'dependency.status as depends_on_status',
        ])
        .where('initiative_dependency.tenant_id', '=', tenantId)
        .where('initiative_dependency.initiative_id', '=', initiativeId)
        .execute(),
      this.db
        .selectFrom('initiative_context_note')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', initiativeId)
        .orderBy('sort_order', 'asc')
        .orderBy('created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('initiative_tag')
        .innerJoin('tag', 'tag.id', 'initiative_tag.tag_id')
        .select(['tag.id', 'tag.name', 'tag.color', 'tag.created_at'])
        .where('initiative_tag.initiative_id', '=', initiativeId)
        .execute(),
    ])

    return {
      initiative,
      goals,
      deliverables,
      stakeholders,
      dependencies,
      notes,
      tags,
    }
  }

  async getInitiativeBundle(tenantId: string, initiativeId: string) {
    return this.loadInitiativeBundle(tenantId, initiativeId)
  }

  private async loadGoal(tenantId: string, goalId: string) {
    const goal = await this.db
      .selectFrom('initiative_goal')
      .leftJoin('initiative_goal_current', 'initiative_goal_current.goal_id', 'initiative_goal.id')
      .select([
        'initiative_goal.id',
        'initiative_goal.tenant_id',
        'initiative_goal.initiative_id',
        'initiative_goal.title',
        'initiative_goal.status',
        'initiative_goal.priority',
        'initiative_goal.start_date',
        'initiative_goal.end_date',
        'initiative_goal.metric_id',
        'initiative_goal.target_value',
        'initiative_goal.notes',
        'initiative_goal.created_at',
        'initiative_goal.updated_at',
        'initiative_goal.archived_at',
        'initiative_goal_current.current_value',
        'initiative_goal_current.updated_at as current_updated_at',
      ])
      .where('initiative_goal.tenant_id', '=', tenantId)
      .where('initiative_goal.id', '=', goalId)
      .executeTakeFirst()

    return (goal as Record<string, unknown> | undefined) ?? null
  }

  async getTaskProtocol(tenantId: string, taskId: string, agentId?: string | null) {
    const task = await this.tasks.getTaskForTenant(taskId, tenantId)
    if (!task) {
      return null
    }

    const effectiveAgentId = agentId || task.assigned_agent_id || task.created_by_agent_id || null
    if (!effectiveAgentId) {
      return null
    }
    const policy = effectiveAgentId
      ? await taskslabService.getEffectivePolicy(tenantId, effectiveAgentId)
      : {
          name: 'Default Task Policy',
          enabled: true,
          role_mode: 'planner',
          autonomy_level: 'propose',
          readiness_rules_json: {},
          followup_rules_json: {},
          collaboration_rules_json: {},
          action_rules_json: { default_protocol: null },
          prompt_overlay: null,
        }

    return this.resolveProtocol(task, effectiveAgentId, {
      action_rules_json: asRecord(policy.action_rules_json),
      readiness_rules_json: asRecord(policy.readiness_rules_json),
      followup_rules_json: asRecord(policy.followup_rules_json),
    })
  }

  async getTaskContextBundle(tenantId: string, taskId: string, agentId?: string | null) {
    const task = await this.tasks.getTaskForTenant(taskId, tenantId)
    if (!task) {
      return null
    }

    const rawTaskRow = await this.db
      .selectFrom('task')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirst()
    if (!rawTaskRow) {
      return null
    }

    const effectiveAgentId = agentId || task.assigned_agent_id || task.created_by_agent_id || null
    if (!effectiveAgentId) {
      return null
    }

    const protocol = await this.getTaskProtocol(tenantId, taskId, agentId)
    if (!protocol) {
      return null
    }

    const policy = await taskslabService.getEffectivePolicy(tenantId, effectiveAgentId)
    const latestResult = await this.tasks.getLatestResult(taskId, tenantId)
    const comments = await this.tasks.listComments(taskId, tenantId, this.db)
    const recentComments = comments.slice(-5)
    const taskTimelineConditions: Array<(eb: any) => unknown> = [
      (eb: any) => eb('task_id', '=', taskId),
    ]
    if (task.project_id) {
      taskTimelineConditions.push((eb: any) => eb('project_id', '=', task.project_id))
    }
    if (task.company_id) {
      taskTimelineConditions.push((eb: any) => eb('company_id', '=', task.company_id))
    }
    if (task.contact_id || task.person_id) {
      taskTimelineConditions.push((eb: any) => {
        const contactId = task.contact_id ?? task.person_id
        return contactId ? eb('contact_id', '=', contactId) : eb('task_id', '=', taskId)
      })
    }
    const recentTimelineEvents = await this.db
      .selectFrom('timeline_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where((eb) => eb.or(taskTimelineConditions.map((condition) => condition(eb)) as any))
      .orderBy('occurred_at', 'desc')
      .limit(10)
      .execute()

    const initiativeBundle = task.initiative_id
      ? await this.loadInitiativeBundle(tenantId, task.initiative_id)
      : null
    const board = task.board_id
      ? await taskBoardService.getByIdForTenant(task.board_id, tenantId, { includeArchived: true })
      : null
    const goal = task.goal_id ? await this.loadGoal(tenantId, task.goal_id) : null
    const resolvedPromptPreview = await agentRuntimeService.getResolvedPromptPreview(
      tenantId,
      effectiveAgentId,
      task.hat_id ?? null
    )
    const project = task.project_id
      ? await projectService.getByIdForTenant(task.project_id, tenantId)
      : null
    const company = task.company_id
      ? await companyService.getByIdForTenant(task.company_id, tenantId)
      : null
    const contact = task.contact_id
      ? await contactService.getByIdForTenant(task.contact_id, tenantId)
      : null
    const hat = task.hat_id
      ? await hatContextHubService.getContextPack(tenantId, task.hat_id, {
          mode: 'runtime',
          limitTasks: 5,
        })
      : null

    let workspaceBrief: Record<string, unknown> | null = null
    const creatorUserProfileId =
      task.created_by_user_profile_id || task.assignee_user_profile_id || null
    let creatorAuthUserId: string | null = null
    if (creatorUserProfileId) {
      creatorAuthUserId = await this.getUserIdForUserProfileId(creatorUserProfileId, tenantId)
      if (creatorAuthUserId) {
        const brief = await preparedWorkspaceService.getLatestPreparedBrief({
          tenant_id: tenantId,
          user_id: creatorAuthUserId,
          domains: ['emails', 'schedules'],
          limit: 5,
        })
        workspaceBrief = brief as unknown as Record<string, unknown>
      }
    }
    // PPW-301 bridge: an `artifact_ref` result is lifted into the agent's context as the
    // resolver's human-readable title + revision view, read with the task creator's authority
    // (never agent_id as owner) and failing soft into the neutral marker.
    const artifactRefView =
      latestResult && latestResult.result_type === 'artifact_ref'
        ? await loadTaskArtifactRefPresentation(taskResultToArtifactRow(latestResult), {
            tenant_id: tenantId,
            owner_user_id: creatorAuthUserId,
            agent_id: effectiveAgentId,
          })
        : null

    const openSubtasks = await this.tasks.listSubtasks(taskId, tenantId)
    const openSubtaskCount = openSubtasks.filter((subtask) => subtask.status !== 'completed').length
    const requiredSources = protocol.required_context_sources
    const availableSources = unique([
      resolvedPromptPreview ? 'resolved_prompt_preview' : '',
      task.hat_id ? 'hat' : '',
      task.board_id ? 'board' : '',
      task.goal_id ? 'goal' : '',
      task.initiative_id ? 'initiative' : '',
      task.project_id ? 'project' : '',
      task.company_id ? 'company' : '',
      task.contact_id ? 'contact' : '',
      workspaceBrief ? 'workspace_brief' : '',
      latestResult ? 'latest_result' : '',
      recentComments.length > 0 ? 'recent_comments' : '',
      recentTimelineEvents.length > 0 ? 'recent_timeline_events' : '',
    ])
    const contextGaps = requiredSources.filter((source) => !availableSources.includes(source))
    if (protocol.protocol === 'plan' && !task.initiative_id && !task.goal_id && !task.board_id) {
      contextGaps.unshift('initiative')
    }
    if (protocol.protocol === 'plan' && !task.project_id && !task.board_id) {
      contextGaps.unshift('project')
    }

    const closeReasons: string[] = []
    if (!latestResult) {
      closeReasons.push('No result artifact exists yet.')
    } else if (latestResult.status !== 'final') {
      closeReasons.push(RESULT_NOT_FINAL)
    }
    if (latestResult?.result_type === 'artifact_ref') {
      if (artifactRefView?.availability !== 'available') {
        closeReasons.push('Required artifact reference is not available.')
      }
    }
    const artifactResultPayload =
      latestResult?.result_type === 'artifact_ref'
        ? parseTaskArtifactRefPayload(latestResult.content_json)
        : null
    const requiredArtifactOutputs = artifactResultPayload
      ? requiredTaskArtifactOutputFormats(
          artifactResultPayload.required_outputs,
          artifactRefView?.availability === 'available' ? artifactRefView.artifact_type : null
        )
      : []
    if (requiredArtifactOutputs.length > 0) {
      if (artifactRefView?.availability !== 'available') {
        closeReasons.push('Required artifact outputs are not ready.')
      } else {
        const outputReadyByFormat: Record<string, boolean> = {}
        for (const output of artifactRefView.outputs) {
          if (output.state === 'ready') {
            outputReadyByFormat[output.format] = true
          }
        }
        if (requiredArtifactOutputs.some((format) => outputReadyByFormat[format] !== true)) {
          closeReasons.push('Required artifact outputs are not ready.')
        }
      }
    }
    if (openSubtaskCount > 0) {
      closeReasons.push(`${openSubtaskCount} subtask(s) still open.`)
    }
    if (
      contextGaps.length > 0 &&
      ['plan', 'research', 'analysis', 'draft'].includes(protocol.protocol)
    ) {
      closeReasons.push('Required planning context is missing.')
    }

    return {
      task,
      protocol,
      policy: {
        name: policy.name,
        enabled: policy.enabled,
        role_mode: policy.role_mode,
        autonomy_level: policy.autonomy_level,
        action_rules_json: asRecord(policy.action_rules_json),
        readiness_rules_json: asRecord(policy.readiness_rules_json),
        followup_rules_json: asRecord(policy.followup_rules_json),
        collaboration_rules_json: asRecord(policy.collaboration_rules_json),
        prompt_overlay: policy.prompt_overlay,
      },
      sources: {
        hat,
        resolved_prompt_preview: resolvedPromptPreview as Record<string, unknown> | null,
        board: board as Record<string, unknown> | null,
        goal,
        initiative: initiativeBundle,
        project,
        company,
        contact,
        workspace_brief: workspaceBrief,
        latest_result: latestResult,
        recent_comments: recentComments,
        comments_total: comments.length,
        comments_omitted: comments.length - recentComments.length,
        comments_read_path: `GET /api/tasks/${taskId}/comments`,
        recent_timeline_events: recentTimelineEvents as Array<Record<string, unknown>>,
      },
      artifact_ref_view: artifactRefView,
      available_context_sources: availableSources,
      context_gaps: contextGaps,
      close_readiness: {
        can_finalize: closeReasons.length === 0,
        reasons: closeReasons.length > 0 ? closeReasons : ['Ready to finalize.'],
      },
    }
  }

  async getTaskContextGaps(tenantId: string, taskId: string, agentId?: string | null) {
    const bundle = await this.getTaskContextBundle(tenantId, taskId, agentId)
    if (!bundle) return null
    return {
      task_id: taskId,
      protocol: bundle.protocol,
      missing_context_sources: bundle.context_gaps,
      recommended_next_tools: bundle.protocol.recommended_next_tools,
      reasons: bundle.context_gaps.length
        ? bundle.context_gaps.map((item) => `Missing ${sourceLabel(item)}`)
        : ['No critical context gaps detected.'],
    }
  }

  async getDraftResultCloseReason(
    trx: Transaction<Database>,
    tenantId: string,
    taskId: string
  ): Promise<string | null> {
    const draft = await trx
      .selectFrom('task_result')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('deleted_at', 'is', null)
      .where('status', '=', 'draft')
      .limit(1)
      .executeTakeFirst()
    return draft ? RESULT_NOT_FINAL : null
  }

  async getTaskCloseReadiness(tenantId: string, taskId: string, agentId?: string | null) {
    const bundle = await this.getTaskContextBundle(tenantId, taskId, agentId)
    if (!bundle) return null
    return {
      task_id: taskId,
      protocol: bundle.protocol,
      can_finalize: bundle.close_readiness.can_finalize,
      reasons: bundle.close_readiness.reasons,
      result_status: bundle.sources.latest_result?.status ?? null,
      open_subtask_count: (await this.tasks.listSubtasks(taskId, tenantId)).filter(
        (subtask) => subtask.status !== 'completed'
      ).length,
    }
  }

  async validateTaskResult(
    tenantId: string,
    taskId: string,
    resultId?: string | null,
    agentId?: string | null
  ): Promise<TaskResultValidation | null> {
    const bundle = await this.getTaskContextBundle(tenantId, taskId, agentId)
    if (!bundle) return null

    const result = resultId
      ? await taskService.getResultById(resultId, tenantId)
      : bundle.sources.latest_result

    const missingContextSources = bundle.context_gaps.slice()
    const missingResultFields: string[] = []
    const reasons: string[] = []
    const warnings: string[] = []
    const missingSections: string[] = []
    // The validated result's bridge view; stays null for every other result_type.
    let artifactRefView: TaskArtifactRefPresentation | null = null

    if (!result) {
      missingResultFields.push('result')
      reasons.push('No result artifact exists yet.')
    } else {
      if (result.status !== 'final') {
        missingResultFields.push('final status')
        reasons.push(`Result status is "${result.status}" instead of "final".`)
      }

      const textBody =
        `${result.content || ''}\n${result.content_json ? JSON.stringify(result.content_json) : ''}`.trim()
      if (
        ['text', 'markdown', 'proposal', 'link', 'file'].includes(result.result_type) &&
        !textBody
      ) {
        missingResultFields.push('result body')
        reasons.push('Result does not include a text body or structured content.')
      }
      if (result.result_type === 'json' && !result.content_json && !result.content?.trim()) {
        missingResultFields.push('json content')
        reasons.push('JSON result does not include structured content.')
      }
      // PPW-301: an artifact_ref result is final only if its reference parses AND resolves with
      // this task owner's authority. Existing result_types keep their unchanged predicates above;
      // this branch adds no requirement to them.
      if (result.result_type === 'artifact_ref') {
        const ownerProfileId =
          result.created_by_user_profile_id ??
          bundle.task.created_by_user_profile_id ??
          bundle.task.assignee_user_profile_id ??
          null
        const ownerUserId = ownerProfileId
          ? await this.getUserIdForUserProfileId(ownerProfileId, tenantId)
          : null
        artifactRefView = await loadTaskArtifactRefPresentation(taskResultToArtifactRow(result), {
          tenant_id: tenantId,
          owner_user_id: ownerUserId,
          agent_id:
            agentId ?? bundle.task.assigned_agent_id ?? bundle.task.created_by_agent_id ?? null,
        })
        const payload = parseTaskArtifactRefPayload(result.content_json)
        if (!payload) {
          missingResultFields.push('artifact reference')
          reasons.push(
            'Result must include the complete artifact reference (task-artifact-ref.v1) payload.'
          )
        } else if (artifactRefView.availability !== 'available') {
          missingResultFields.push('artifact reference')
          reasons.push(
            'Result references an artifact revision that is not readable with this task owner context.'
          )
        } else {
          const readyFormats: Record<string, boolean> = {}
          for (const output of artifactRefView.outputs) {
            if (output.state === 'ready') {
              readyFormats[output.format] = true
            }
          }
          const requiredOutputs = requiredTaskArtifactOutputFormats(
            payload.required_outputs,
            artifactRefView.artifact_type
          )
          if (requiredOutputs.some((format) => readyFormats[format] !== true)) {
            missingResultFields.push('required artifact outputs')
            reasons.push('Required artifact outputs are not ready.')
          }
        }
      }

      const requiredSections = protocolRequiredSections(bundle.protocol.protocol)
      if (requiredSections.length > 0 && textBody) {
        for (const section of requiredSections) {
          if (!hasRequiredSection(textBody, section)) {
            missingSections.push(section)
          }
        }
      }
    }

    if (missingContextSources.length > 0) {
      reasons.push(
        `Missing required context: ${missingContextSources.map(sourceLabel).join(', ')}.`
      )
    }

    if (missingSections.length > 0) {
      warnings.push(`Result is missing suggested sections: ${missingSections.join(', ')}.`)
    }

    const isValid = missingResultFields.length === 0 && missingContextSources.length === 0
    const canFinalize = isValid

    return {
      task_id: taskId,
      result_id: result?.id ?? resultId ?? null,
      protocol: bundle.protocol,
      result_status: result?.status ?? null,
      result_type: result?.result_type ?? null,
      artifact_ref_view: artifactRefView,
      is_valid: isValid,
      can_finalize: canFinalize,
      missing_context_sources: missingContextSources,
      missing_result_fields: missingResultFields,
      missing_sections: missingSections,
      reasons: reasons.length > 0 ? reasons : ['Result is ready for review.'],
      warnings,
      recommended_next_tools: bundle.protocol.recommended_next_tools,
    }
  }
}

export const taskContextService = new TaskContextService()
