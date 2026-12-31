import { taskCategoryPredicate } from './TaskDevelopmentScope'
import { notInProjectInbox } from './work/orderRules'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { chatFileAccessPredicate, workspaceAssetVisibility } from '../db/repositories/asset'
import { sql, type Kysely } from 'kysely'
import { countTasksClosedToAi, taskOpenToAi } from '../db/repositories/objectRef'
import {
  TASK_WORKFLOW_STATUS_KEYS,
  TASK_STATUS_GROUP_KEYS,
  type TaskGroupTotals,
  type TaskStatusGroupKey,
  DEFAULT_TIME_ZONE,
  isValidTimeZone,
  type TaskOrigin,
  type TaskPriorityKey,
  type TaskFlowReadModel,
  type TaskReadModelItem,
  type TaskAcceptanceSummary,
  type TaskReadModelPage,
  type TaskSortDirection,
  type TaskSortKey,
  type TaskStatusTotals,
  type TaskWorkflowStatusKey,
} from '@sara/contracts'
import type { Database } from '../config/database'
import { getDatabase } from '../config/database'
import { taskStatusGroupSql, taskStatusJoin } from './BoardTaskStatusService'
import { deriveTaskPresentation } from './TaskReadModelPresentation'
import { isTestMarker } from './lagebild/semantics'
import { applyTestObjectMarkers } from './TestObjectMarkerService'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import {
  mailAttachmentAssetAccessPredicate,
  resolvePreparedObjectMailboxAccess,
} from './prepared-metadata/PreparedObjectReadService'
import {
  loadOpenTaskHumanQuestions,
  type OpenTaskHumanQuestion,
  type TaskHumanQuestionRecipient,
} from './TaskWaitRecipient'

export const TASK_WORKFLOW_STATUSES = TASK_WORKFLOW_STATUS_KEYS
export type TaskWorkflowStatus = TaskWorkflowStatusKey

export interface TaskReadModelFilters {
  tenantId: string
  flowProjection?: boolean
  viewerUserId?: string
  page: number
  pageSize: number
  search?: string
  status?: TaskWorkflowStatus
  /** Single-valued exclusion, so a board can drop cancelled work without over-fetching. */
  statusNot?: TaskWorkflowStatus
  /** Excludes done/cancelled unless an explicit status filter is supplied. */
  openOnly?: boolean
  priority?: TaskPriorityKey
  /**
   * Explicit task ids. Narrows like every other structural filter — combined with `boardId` it
   * means "these ids, on that board" — so a caller that wants a task wherever it now sits sends
   * the ids and nothing else. Tenant scope is never one of the things it replaces.
   */
  taskIds?: readonly string[]
  boardId?: string
  companyId?: string
  projectId?: string
  initiativeId?: string
  oneOffOnly?: boolean
  assigneeUserProfileId?: string
  assignedAgentId?: string
  /** For a reader that is SARA: without tasks that are closed to AI, in rows and in every total. */
  openToAi?: true
  /** Inclusive UTC timestamp bounds on the canonical task creation time. */
  createdAtRange?: { from: Date | null; to: Date | null }
  /** Inclusive lower and exclusive upper UTC bounds on task completion time. */
  completedAtRange?: { from: Date | null; to: Date | null }
  sort: TaskSortKey
  direction: TaskSortDirection
}

/**
 * Narrow read port for callers that need the canonical task list without owning task-query
 * business logic. The stronger result type records what this service already guarantees at
 * runtime: every list response includes unpaginated, zero-filled status totals for its scope.
 */
export interface TaskReadModelListResult extends TaskReadModelPage {
  status_totals: TaskStatusTotals
  unassigned_count: number
  task_scope: {
    query_applied: boolean
    query_match_count: number
    structural_scope_count: number
  }
  /** Only for `openToAi`: tasks of the whole workspace that are closed to AI. */
  closed_to_ai_count?: number
}

export interface TaskReadModelReader {
  list(input: TaskReadModelFilters): Promise<TaskReadModelListResult>
}

export interface TaskReadModelRow {
  runs_per_day_limit: number | string
  runs_today_count: number | string
  runs_per_day_limit_active: boolean
  id: string
  parent_task_id: string | null
  title: string
  capture_raw_text: string | null
  description: string | null
  status: string
  status_id: string | null
  status_group: TaskStatusGroupKey
  status_label: string
  waiting_reason: string | null
  closed_reason: string | null
  not_reviewed: TaskOrigin | null
  acceptance: TaskAcceptanceSummary
  blocked: string | null
  priority: string
  control_state: string
  start_date: Date | string | null
  effort_minutes: number | null
  comment_count: number | string
  file_count: number | string
  due_date: Date | string | null
  waiting_for_person_name: string | null
  completed_at: Date | string | null
  created_at: Date | string
  updated_at: Date | string
  assignee_user_profile_id: string | null
  user_display_name: string | null
  user_full_name: string | null
  user_email: string | null
  user_avatar_url: string | null
  assigned_agent_id: string | null
  agent_display_name: string | null
  agent_name: string | null
  agent_role_name: string | null
  agent_role: string | null
  agent_avatar_url: string | null
  project_id: string | null
  project_name: string | null
  company_id: string | null
  company_name: string | null
  person_id: string | null
  person_name: string | null
  board_id: string | null
  board_name: string | null
  area: NonNullable<TaskReadModelItem['area']> | null
  category: NonNullable<TaskReadModelItem['category']> | null
  milestone: NonNullable<TaskReadModelItem['milestone']> | null
  tags: NonNullable<TaskReadModelItem['tags']>
  initiative_id: string | null
  initiative_name: string | null
  hat_id: string | null
  hat_name: string | null
  hat_is_system: boolean | null
  subtask_total: number | string
  completed_subtask_count: number | string
}

export interface TaskFlowProjectionRow {
  task_id: string
  today_recorded_count: number | string
  one_month_recorded_count: number | string
  two_month_recorded_count: number | string
  last_recorded_at: Date | string | null
  recorded_days_since_last: number | string | null
  not_moving: boolean | null
  inactivity_threshold_days: string
  next_todo: { id: string; title: string; due_date: Date | string } | null
  undated_open_subtask_count: number | string
  ownership_bucket: TaskFlowReadModel['ownership']['bucket']
  viewer_is_assignee: boolean
  addressed_wait: TaskFlowReadModel['ownership']['addressed_wait']
}

interface CountRow {
  structural_scope_total: number | string
  unassigned_count: number | string
}

interface StatusCountRow {
  status: string
  total: number | string
}

interface StatusGroupCountRow extends StatusCountRow {
  status_group: TaskStatusGroupKey
  group_total: number | string
}

/**
 * Zero-fills every workflow status so a board column or lens segment always has a real number to
 * print. `task_status_canonical_check` constrains the column to exactly these keys, so the
 * returned values sum to the row count of the scope they were measured in.
 */
export function buildTaskStatusTotals(rows: readonly StatusCountRow[]): TaskStatusTotals {
  const totals = Object.fromEntries(
    TASK_WORKFLOW_STATUS_KEYS.map((key) => [key, 0])
  ) as TaskStatusTotals
  for (const row of rows) {
    const key = row.status as TaskWorkflowStatusKey
    if (!TASK_WORKFLOW_STATUS_KEYS.includes(key)) continue
    totals[key] += Number(row.total ?? 0)
  }
  return totals
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function firstLabel(...values: Array<string | null>): string | null {
  for (const value of values) {
    const normalized = value?.trim()
    if (normalized) return normalized
  }
  return null
}

function safeTimezone(
  value: string | null | undefined
): { timezone: string; source: 'profile' | 'default' } {
  return isValidTimeZone(value)
    ? { timezone: value, source: 'profile' }
    : { timezone: DEFAULT_TIME_ZONE, source: 'default' }
}

export class TaskReadModelService implements TaskReadModelReader {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async getCompanyOpenTaskProjection(companyIds: string[], tenantId: string) {
    if (companyIds.length === 0) return []

    const result = await sql<{
      company_id: string
      total_count: string
      id: string
      title: string
      status: string
    }>`
      select ranked.company_id, ranked.total_count, ranked.id, ranked.title, ranked.status
      from (
        select company_tasks.company_id, company_tasks.id, company_tasks.title, company_tasks.status,
          count(*) over (partition by company_tasks.company_id)::text as total_count,
          row_number() over (
            partition by company_tasks.company_id
            order by company_tasks.updated_at desc, company_tasks.id
          ) as preview_rank
        from (
          select direct_task.company_id, direct_task.id, direct_task.title,
            direct_task.status, direct_task.updated_at
          from task as direct_task
          where direct_task.tenant_id = ${tenantId}::uuid
            and direct_task.company_id = any(${sql`${companyIds}::uuid[]`})
            and direct_task.deleted_at is null
            and direct_task.status in ('backlog', 'todo', 'in_progress', 'review')
          union
          select company_project.company_id, project_task.id, project_task.title,
            project_task.status, project_task.updated_at
          from project as company_project
          inner join task as project_task
            on project_task.project_id = company_project.id
           and project_task.tenant_id = company_project.tenant_id
           and project_task.deleted_at is null
          where company_project.tenant_id = ${tenantId}::uuid
            and company_project.company_id = any(${sql`${companyIds}::uuid[]`})
            and project_task.status in ('backlog', 'todo', 'in_progress', 'review')
        ) as company_tasks
      ) ranked
      where ranked.preview_rank <= 2
      order by ranked.company_id, ranked.preview_rank
    `.execute(this.db)

    return result.rows
  }

  async list(input: TaskReadModelFilters): Promise<TaskReadModelListResult> {
    // Structural filters describe the requested tenant-owned task scope. A literal title/
    // description query narrows matches inside that scope but never changes how many tasks the
    // structural scope contains; keeping those counts separate prevents a zero query match from
    // being misreported as an empty workspace.
    const structuralFilters = [
      sql<boolean>`task.tenant_id = ${input.tenantId}`,
      sql<boolean>`task.deleted_at is null`,
    ]

    if (input.openToAi) structuralFilters.push(taskOpenToAi('task'))

    const companyScopeJoin = input.companyId
      ? sql`
          inner join (
            select direct_task.id
            from task as direct_task
            where direct_task.tenant_id = ${input.tenantId}::uuid
              and direct_task.company_id = ${input.companyId}::uuid
              and direct_task.deleted_at is null
            union
            select project_task.id
            from project as company_project
            inner join task as project_task
              on project_task.project_id = company_project.id
             and project_task.tenant_id = company_project.tenant_id
             and project_task.deleted_at is null
            where company_project.tenant_id = ${input.tenantId}::uuid
              and company_project.company_id = ${input.companyId}::uuid
          ) as company_task_scope on company_task_scope.id = task.id
        `
      : sql``

    if (input.priority) structuralFilters.push(sql<boolean>`task.priority = ${input.priority}`)
    if (input.taskIds && input.taskIds.length > 0) {
      // Bound by the route's cap, so the list stays a list rather than growing into a scan.
      structuralFilters.push(
        sql<boolean>`task.id in (${sql.join(input.taskIds.map((taskId) => sql`${taskId}`))})`
      )
    }
    if (input.boardId === 'none') {
      structuralFilters.push(sql<boolean>`task.board_id is null`)
    } else if (input.boardId) {
      structuralFilters.push(sql<boolean>`task.board_id = ${input.boardId}`)
    }
    if (input.projectId) {
      structuralFilters.push(sql<boolean>`task.project_id = ${input.projectId}`)
    }
    if (input.initiativeId) {
      structuralFilters.push(sql<boolean>`task.initiative_id = ${input.initiativeId}`)
    } else if (!input.taskIds?.length) {
      structuralFilters.push(taskCategoryPredicate('task'))
      // A board shows its own inbox; a list over everything shows work, not proposals.
      if (!input.boardId) structuralFilters.push(notInProjectInbox('task'))
    }
    if (input.oneOffOnly) {
      structuralFilters.push(sql<boolean>`task.project_id is null and task.initiative_id is null`)
    }
    if (input.assigneeUserProfileId) {
      structuralFilters.push(
        sql<boolean>`task.assignee_user_profile_id = ${input.assigneeUserProfileId}`
      )
    }
    if (input.assignedAgentId) {
      structuralFilters.push(sql<boolean>`task.assigned_agent_id = ${input.assignedAgentId}`)
    }
    if (input.createdAtRange?.from) {
      structuralFilters.push(sql<boolean>`task.created_at >= ${input.createdAtRange.from}`)
    }
    if (input.createdAtRange?.to) {
      structuralFilters.push(sql<boolean>`task.created_at <= ${input.createdAtRange.to}`)
    }
    if (input.completedAtRange?.from) {
      structuralFilters.push(sql<boolean>`task.completed_at >= ${input.completedAtRange.from}`)
    }
    if (input.completedAtRange?.to) {
      structuralFilters.push(sql<boolean>`task.completed_at < ${input.completedAtRange.to}`)
    }

    const statusFilters = []
    if (input.status) statusFilters.push(sql<boolean>`task.status = ${input.status}`)
    if (input.statusNot) statusFilters.push(sql<boolean>`task.status <> ${input.statusNot}`)
    if (input.openOnly && !input.status) {
      statusFilters.push(sql<boolean>`task.status not in ('done', 'cancelled')`)
    }

    const queryApplied = Boolean(input.search)
    const queryPredicate = input.search
      ? sql<boolean>`(task.title ilike ${`%${input.search}%`} or coalesce(task.description, '') ilike ${`%${input.search}%`})`
      : sql<boolean>`true`
    const structuralWhere = sql.join([...structuralFilters, ...statusFilters], sql` and `)
    const where = sql.join([...structuralFilters, queryPredicate, ...statusFilters], sql` and `)
    const statusAgnosticWhere = sql.join([...structuralFilters, queryPredicate], sql` and `)
    const filteredStatusWhere = statusFilters.length ? sql.join(statusFilters, sql` and `) : sql`true`

    const tenantContext = getDatabaseTenantContext()
    const humanAssetRead = Boolean(input.viewerUserId) && !tenantContext?.canonicalAgentOperation
    const [countResult, statusTotalsResult, assetAccess] = await Promise.all([
      sql<CountRow>`
        select
          count(*)::bigint as structural_scope_total,
          -- Picker counts cover the tenant workspace, regardless of the active list filters.
          (
            select count(*)::bigint from task as unassigned_task
            where unassigned_task.tenant_id = ${input.tenantId}
              and unassigned_task.deleted_at is null
              and unassigned_task.board_id is null
          ) as unassigned_count
        from task
        ${companyScopeJoin}
        where ${structuralWhere}
      `.execute(this.db),
      sql<StatusGroupCountRow>`
        select task.status as status, ${taskStatusGroupSql} as status_group,
          count(*)::bigint as total,
          count(*) filter (where ${filteredStatusWhere})::bigint as group_total
        from task
        ${companyScopeJoin}
        ${taskStatusJoin}
        where ${statusAgnosticWhere}
        group by task.status, 2
      `.execute(this.db),
      resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
        tenantId: input.tenantId,
        userId: input.viewerUserId ?? tenantContext?.userId,
        humanAssetRead,
      }),
    ])
    const structuralScopeTotal = Number(countResult.rows[0]?.structural_scope_total ?? 0)
    const statusTotals = buildTaskStatusTotals(statusTotalsResult.rows)
    const groupTotals = Object.fromEntries(TASK_STATUS_GROUP_KEYS.map((key) => [key, 0])) as TaskGroupTotals
    for (const row of statusTotalsResult.rows) {
      groupTotals[row.status_group] += Number(row.group_total)
    }
    const total = Object.values(groupTotals).reduce((sum, count) => sum + count, 0)

    const sortColumn = {
      created_at: sql.ref('task.created_at'),
      updated_at: sql.ref('task.updated_at'),
      title: sql.ref('task.title'),
      due_date: sql.ref('task.due_date'),
      priority: sql.ref('task.priority_rank'),
      status: sql.ref('task.status'),
      company: sql`lower(company.name)`,
      assignee: sql`lower(coalesce(
        nullif(btrim(task_user.display_name), ''),
        nullif(btrim(task_user.full_name), ''),
        nullif(btrim(task_user.email), ''),
        nullif(btrim(task_agent.display_name), ''),
        nullif(btrim(task_agent.name), ''),
        nullif(btrim(task_agent.role_name), ''),
        nullif(btrim(task_agent.role), '')
      ))`,
    }[input.sort]
    const direction = input.direction === 'asc' ? sql`asc` : sql`desc`
    const offset = (input.page - 1) * input.pageSize

    const fileVisibility = sql<boolean>`(
      ${workspaceAssetVisibility('file', assetAccess.mailboxOwnerUserId, humanAssetRead)}
      and ${chatFileAccessPredicate('file', input.tenantId, assetAccess.mailboxOwnerUserId)}
      and ${mailAttachmentAssetAccessPredicate(
        { tenantId: 'file.tenant_id', assetId: 'file.id' },
        assetAccess
      )}
      and (${humanAssetRead} or (
        not file.no_ai_usage and (file.work_capture_id is null or file.processing_authorized_at is not null)
      ))
    )`
    const scope = agentSessionRepository.agentSessionScope(input.tenantId, this.db)
    const result = await (async () => {
      const rows = []
      let after: string | null = null
      do {
        const page = await agentSessionRepository.readTaskListWithRuntimePage(
          scope,
          { where, companyScopeJoin, sortColumn, direction, pageSize: input.pageSize, offset, fileVisibility },
          { after }
        )
        rows.push(...page.rows)
        after = page.next
      } while (after)
      return { rows }
    })()

    const pageTaskIds = result.rows.map((row) => row.id)
    const [childCountsResult, flowByTaskId, questions] = await Promise.all([
      pageTaskIds.length > 0
        ? sql<{ parent_task_id: string; child_task_count: number | string }>`
            select parent_task_id, count(*)::bigint as child_task_count
            from task
            where tenant_id = ${input.tenantId}::uuid
              and parent_task_id = any(${sql`${pageTaskIds}::uuid[]`})
              and deleted_at is null
              ${input.openToAi ? sql`and ${taskOpenToAi('task')}` : sql``}
            group by parent_task_id
          `.execute(this.db)
        : { rows: [] },
      input.flowProjection ? this.loadFlowProjection(input, result.rows) : undefined,
      // Questions are canonical task content, including in the drawer's by-id lookup. Only the
      // movement/ownership Flow projection is optional; it must not decide whether a question exists.
      loadOpenTaskHumanQuestions(this.db, {
        tenantId: input.tenantId,
        taskIds: pageTaskIds,
      }),
    ])
    const childCountsByTaskId = new Map(
      childCountsResult.rows.map((row) => [row.parent_task_id, Number(row.child_task_count)])
    )
    const questionsByTask = new Map<string, OpenTaskHumanQuestion[]>()
    for (const question of questions) {
      const current = questionsByTask.get(question.task_id) ?? []
      current.push(question)
      questionsByTask.set(question.task_id, current)
    }
    const items = await applyTestObjectMarkers(this.db, input.tenantId, result.rows.map((row) =>
      this.mapRow(
        row,
        flowByTaskId?.get(row.id),
        questionsByTask.get(row.id) ?? [],
        input.viewerUserId,
        childCountsByTaskId.get(row.id) ?? 0
      )
    ), item => `task:${item.id}`)
    const totalPages = total === 0 ? 0 : Math.ceil(total / input.pageSize)
    return {
      items,
      page_info: {
        page: input.page,
        page_size: input.pageSize,
        total,
        total_pages: totalPages,
        has_next_page: input.page < totalPages,
        has_previous_page: input.page > 1 && total > 0,
      },
      status_totals: statusTotals,
      group_totals: groupTotals,
      unassigned_count: Number(countResult.rows[0].unassigned_count),
      task_scope: {
        query_applied: queryApplied,
        query_match_count: total,
        structural_scope_count: structuralScopeTotal,
      },
      ...(input.openToAi ? { closed_to_ai_count: await countTasksClosedToAi(this.db, input.tenantId) } : {}),
    }
  }

  private async loadFlowProjection(
    input: TaskReadModelFilters,
    pageRows: readonly TaskReadModelRow[]
  ): Promise<Map<string, TaskFlowReadModel>> {
    if (pageRows.length === 0) return new Map()

    const viewerProfile = input.viewerUserId
      ? await this.db
          .selectFrom('user_profiles')
          .select(['id', 'timezone'])
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.viewerUserId)
          .executeTakeFirst()
      : undefined
    const { timezone, source: timezoneSource } = safeTimezone(viewerProfile?.timezone)
    const pageIds = pageRows.map((row) => row.id)

    const result = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.readTaskFlowWithRuntimePage(agentSessionRepository.agentSessionScope(input.tenantId, this.db), { taskIds: pageIds, timezone, viewerProfileId: viewerProfile?.id ?? null }, { after }); rows.push(...page.rows); after = page.next } while (after); return { rows } })()

    const flowByTaskId = new Map<string, TaskFlowReadModel>()
    for (const row of result.rows) {
      flowByTaskId.set(row.task_id, {
        timezone,
        timezone_source: timezoneSource,
        movement: {
          today: Number(row.today_recorded_count ?? 0),
          one_month: Number(row.one_month_recorded_count ?? 0),
          two_months: Number(row.two_month_recorded_count ?? 0),
          last_recorded_at: toIso(row.last_recorded_at),
          recorded_days_since_last:
            row.recorded_days_since_last === null
              ? null
              : Number(row.recorded_days_since_last),
          not_moving: row.not_moving,
          no_recorded_movement_for_7_days: row.not_moving,
          history_coverage: 'partial_task_audit',
        },
        inactivity_threshold_days: Number(row.inactivity_threshold_days),
        next_todo: row.next_todo
          ? {
              id: row.next_todo.id,
              title: row.next_todo.title,
              due_date: toIso(row.next_todo.due_date) as string,
            }
          : null,
        undated_open_subtask_count: Number(row.undated_open_subtask_count ?? 0),
        ownership: {
          bucket: row.ownership_bucket,
          viewer_is_assignee: row.viewer_is_assignee,
          addressed_wait: row.addressed_wait,
        },
      })
    }
    return flowByTaskId
  }

  private mapRow(
    row: TaskReadModelRow,
    flow?: TaskFlowReadModel,
    questions: readonly OpenTaskHumanQuestion[] = [],
    viewerUserId?: string,
    childTaskCount = 0
  ): TaskReadModelItem {
    const userLabel = firstLabel(row.user_display_name, row.user_full_name, row.user_email)
    const agentLabel = firstLabel(
      row.agent_display_name,
      row.agent_name,
      row.agent_role_name,
      row.agent_role
    )
    const user =
      row.assignee_user_profile_id && userLabel
        ? {
            id: row.assignee_user_profile_id,
            label: userLabel,
            email: row.user_email,
            avatar_url: row.user_avatar_url,
          }
        : null
    const agent =
      row.assigned_agent_id && agentLabel
        ? {
            id: row.assigned_agent_id,
            label: agentLabel,
            role: firstLabel(row.agent_role_name, row.agent_role),
            avatar_url: row.agent_avatar_url,
          }
        : null
    // Several questions can address different people. Keep every question, and choose a shared
    // recipient label only when all current questions agree on that recipient.
    const recipientIds = new Set(questions.map((question) => question.recipient_profile_id))
    const firstQuestion = questions[0]
    const questionRecipient: TaskHumanQuestionRecipient | undefined =
      recipientIds.size === 1 && firstQuestion?.recipient_profile_id && firstQuestion.recipient_user_id
        ? { userProfileId: firstQuestion.recipient_profile_id, userId: firstQuestion.recipient_user_id, name: firstQuestion.recipient_name }
        : undefined
    const recordedWaitingName = firstLabel(row.waiting_for_person_name)
    const waitingName = recordedWaitingName ?? questionRecipient?.name ?? null
    const waitingForViewer =
      !recordedWaitingName &&
      Boolean(questionRecipient && questionRecipient.userId === viewerUserId)
    const status = row.status as TaskWorkflowStatus
    const presentation = deriveTaskPresentation({
      status,
      priority: row.priority,
      controlState: row.control_state,
      dueDate: row.due_date,
      completedSubtasks: Number(row.completed_subtask_count),
      totalSubtasks: Number(row.subtask_total),
    })

    return {
      id: row.id,
      parent_task_id: row.parent_task_id,
      child_task_count: childTaskCount,
      display_id: null,
      milestone: row.milestone,
      milestone_label: firstLabel(row.milestone?.title ?? null),
      title: row.title,
      is_test: isTestMarker(row.title) || isTestMarker(row.capture_raw_text) || questions.some((question) => question.is_test),
      description: row.description,
      status,
      status_id: row.status_id,
      status_group: row.status_group,
      status_label: row.status_label,
      waiting_reason: row.waiting_reason,
      closed_reason: row.closed_reason,
      not_reviewed: row.not_reviewed,
      acceptance: row.acceptance,
      blocked: row.blocked,
      priority: row.priority as TaskReadModelItem['priority'],
      control_state: row.control_state,
      runs_per_day_limit: Number(row.runs_per_day_limit ?? 10),
      runs_today_count: Number(row.runs_today_count ?? 0),
      runs_per_day_limit_active: row.runs_per_day_limit_active === true,
      start_date: toIso(row.start_date),
      effort_minutes: row.effort_minutes,
      comment_count: Number(row.comment_count),
      file_count: Number(row.file_count),
      due_date: toIso(row.due_date),
      waiting_for_person_name: waitingName,
      waiting_for_recipient_is_viewer: waitingForViewer,
      open_questions: questions.map((question) => ({
        ask_id: question.ask_id,
        question: question.question,
        recipient_is_viewer: question.recipient_user_id === viewerUserId,
      })),
      completed_at: toIso(row.completed_at),
      created_at: toIso(row.created_at) as string,
      updated_at: toIso(row.updated_at) as string,
      assignee: user
        ? { kind: 'user', id: user.id, label: user.label, avatar_url: user.avatar_url }
        : agent
          ? { kind: 'agent', id: agent.id, label: agent.label, avatar_url: agent.avatar_url }
          : null,
      user,
      agent,
      project:
        row.project_id && row.project_name ? { id: row.project_id, label: row.project_name } : null,
      company:
        row.company_id && row.company_name ? { id: row.company_id, label: row.company_name } : null,
      person:
        row.person_id && row.person_name ? { id: row.person_id, label: row.person_name } : null,
      board: row.board_id && row.board_name ? { id: row.board_id, label: row.board_name } : null,
      area: row.area,
      category: row.category,
      tags: row.tags,
      initiative:
        row.initiative_id && row.initiative_name
          ? { id: row.initiative_id, label: row.initiative_name }
          : null,
      hat:
        row.hat_id && row.hat_name !== null
          ? { id: row.hat_id, label: row.hat_name, is_system: row.hat_is_system === true }
          : null,
      ...(flow ? { flow } : {}),
      ...presentation,
    }
  }
}

export const taskReadModelService = new TaskReadModelService()
