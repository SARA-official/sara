import crypto from 'crypto'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { sql } from 'kysely'

type TasksLabPolicyPayload = {
  name: string
  enabled: boolean
  role_mode: string
  autonomy_level: string
  readiness_rules_json: Record<string, unknown>
  followup_rules_json: Record<string, unknown>
  collaboration_rules_json: Record<string, unknown>
  action_rules_json: Record<string, unknown>
  prompt_overlay: string | null
}

type PreviewState =
  | 'ready_to_act'
  | 'needs_follow_up'
  | 'waiting_for_human'
  | 'waiting_for_ai'
  | 'blocked'
  | 'escalate'
  | 'done_candidate'

function defaultPolicy(agentName?: string | null): TasksLabPolicyPayload {
  return {
    name: agentName ? `${agentName} Task Policy` : 'Task Policy',
    enabled: true,
    role_mode: 'planner',
    autonomy_level: 'assist',
    readiness_rules_json: {
      require_description: true,
      require_project: false,
      require_contact: false,
      require_company: false,
      require_due_date: false,
      allow_assumptions: true,
    },
    followup_rules_json: {
      ask_one_question_at_a_time: true,
      max_follow_up_rounds: 1,
      prefer_human_owner: true,
      mention_in_comment: true,
    },
    collaboration_rules_json: {
      allow_tag_users: true,
      allow_tag_agents: true,
      allow_cross_ai_collaboration: true,
    },
    action_rules_json: {
      may_comment: true,
      may_create_subtasks: true,
      may_execute_subtasks: true,
      may_complete_subtasks: true,
      may_delegate_subtasks_to_humans: true,
      may_finalize_parent_task: true,
      max_subtask_steps_per_run: 6,
      may_change_status: false,
      may_close_task: false,
      execution_mode: 'guided',
      default_protocol: null,
      required_context_sources: [],
    },
    prompt_overlay: null,
  }
}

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

export class TasksLabService {
  evaluateTask(
    task: {
      id: string
      title: string
      description: string | null
      status: string
      priority: string
      due_date: Date | null
      hat_id: string | null
      initiative_id: string | null
      project_id: string | null
      company_id: string | null
      person_id?: string | null
      subtask_total?: number
      completed_subtask_count?: number
      comment_count?: number
    },
    policy: TasksLabPolicyPayload
  ) {
    const readiness = asRecord(policy.readiness_rules_json)
    const followup = asRecord(policy.followup_rules_json)
    const collaboration = asRecord(policy.collaboration_rules_json)
    const actions = asRecord(policy.action_rules_json)
    const requiredContextSources = asStringArray(actions.required_context_sources)

    const missing: string[] = []
    if (readiness.require_hat && !task.hat_id) missing.push('hat')
    if (readiness.require_initiative && !task.initiative_id) missing.push('initiative')
    if (readiness.require_project && !task.project_id) missing.push('project')
    if (readiness.require_contact && !task.person_id) missing.push('contact')
    if (readiness.require_company && !task.company_id) missing.push('company')
    if (readiness.require_due_date && !task.due_date) missing.push('due date')
    for (const source of requiredContextSources) {
      if (source === 'hat' && !task.hat_id) missing.push('hat')
      if (source === 'initiative' && !task.initiative_id) missing.push('initiative')
      if (source === 'project' && !task.project_id) missing.push('project')
      if (source === 'company' && !task.company_id) missing.push('company')
      if (source === 'contact' && !task.person_id) missing.push('contact')
      if (source === 'recent_comments' && Number(task.comment_count ?? 0) === 0) {
        missing.push('recent comments')
      }
    }

    const isDone = task.status === 'done'
    const ready = missing.length === 0
    const mayCreateSubtasks = Boolean(actions.may_create_subtasks)
    const mayExecuteSubtasks =
      actions.may_execute_subtasks === undefined
        ? mayCreateSubtasks
        : Boolean(actions.may_execute_subtasks)
    const mayCompleteSubtasks =
      actions.may_complete_subtasks === undefined
        ? mayExecuteSubtasks
        : Boolean(actions.may_complete_subtasks)
    const mayFinalizeParentTask =
      actions.may_finalize_parent_task === undefined
        ? Boolean(actions.may_change_status) || Boolean(actions.may_close_task)
        : Boolean(actions.may_finalize_parent_task)
    const mayTagUser = Boolean(collaboration.allow_tag_users)
    const mayTagAgent = Boolean(collaboration.allow_tag_agents)
    const preferHumanOwner = Boolean(followup.prefer_human_owner)
    const openSubtaskCount = Math.max(
      0,
      Number(task.subtask_total ?? 0) - Number(task.completed_subtask_count ?? 0)
    )

    let state: PreviewState = 'ready_to_act'
    if (isDone) {
      state = 'done_candidate'
    } else if (!ready) {
      if (preferHumanOwner && mayTagUser) {
        state = 'waiting_for_human'
      } else if (mayTagAgent) {
        state = 'waiting_for_ai'
      } else {
        state = 'needs_follow_up'
      }
    } else if (task.priority === 'urgent' && !actions.may_change_status) {
      state = 'escalate'
    } else if (openSubtaskCount > 0 && mayExecuteSubtasks) {
      state = 'ready_to_act'
    } else if (
      Number(task.subtask_total ?? 0) > 0 &&
      openSubtaskCount === 0 &&
      mayCompleteSubtasks &&
      mayFinalizeParentTask
    ) {
      state = 'done_candidate'
    } else if (mayCreateSubtasks && (task.subtask_total ?? 0) === 0) {
      state = 'ready_to_act'
    }

    const reasons = isDone
      ? ['Task is already done.']
      : Number(task.subtask_total ?? 0) > 0 && openSubtaskCount === 0 && ready
        ? ['All current subtasks are completed.']
        : ready
          ? ['Enough context to proceed.']
          : missing.map((item) => `Missing ${item}`)

    const recommendedNextStep = isDone
      ? 'Review completion and close the loop if needed.'
      : Number(task.subtask_total ?? 0) > 0 && openSubtaskCount === 0 && mayFinalizeParentTask
        ? 'Finalize the parent task.'
        : openSubtaskCount > 0 && mayExecuteSubtasks
          ? 'Continue the next open subtask.'
          : !ready
            ? `Ask for ${missing[0]} before proceeding.`
            : mayCreateSubtasks && (task.subtask_total ?? 0) === 0
              ? 'Break the task into actionable subtasks.'
              : actions.may_comment
                ? 'Post a progress comment and continue.'
                : 'Prepare the next action proposal.'

    return {
      state,
      reasons,
      recommendedNextStep,
      would_comment: Boolean(actions.may_comment),
      would_create_subtasks: mayCreateSubtasks,
      would_execute_subtasks: mayExecuteSubtasks,
      would_complete_subtasks: mayCompleteSubtasks,
      would_change_status: Boolean(actions.may_change_status),
      would_close_task: Boolean(actions.may_close_task),
      would_finalize_parent_task: mayFinalizeParentTask,
      would_tag_user: !ready && mayTagUser,
      would_tag_agent: !ready && mayTagAgent,
    }
  }

  async getPolicy(tenantId: string, agentId: string) {
    const db = getDatabase()
    const [agent, policy] = await Promise.all([
      db
        .selectFrom('agent')
        .select(['id', 'name', 'display_name', 'role', 'role_name'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', agentId)
        .executeTakeFirst(),
      db
        .selectFrom('taskslab_policy')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('agent_id', '=', agentId)
        .executeTakeFirst(),
    ])

    if (!agent) {
      throw new OperationError('AI employee not found for tenant', 'NOT_FOUND', 404)
    }

    return {
      agent: {
        id: agent.id,
        name: agent.display_name || agent.name,
        role: agent.role_name || agent.role || 'AI Employee',
      },
      policy: policy
        ? {
            ...policy,
          }
        : {
            id: null,
            tenant_id: tenantId,
            agent_id: agentId,
            ...defaultPolicy(agent.display_name || agent.name),
            created_at: null,
            updated_at: null,
          },
    }
  }

  async upsertPolicy(
    tenantId: string,
    agentId: string,
    userId: string | null,
    input: TasksLabPolicyPayload
  ) {
    const db = getDatabase()
    const agent = await db
      .selectFrom('agent')
      .select(['id', 'name', 'display_name'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', agentId)
      .executeTakeFirst()

    if (!agent) {
      throw new OperationError('AI employee not found for tenant', 'NOT_FOUND', 404)
    }

    const existing = await db
      .selectFrom('taskslab_policy')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    const saved = existing
      ? await db
          .updateTable('taskslab_policy')
          .set({
            ...input,
            updated_at: new Date(),
          })
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      : await db
          .insertInto('taskslab_policy')
          .values({
            id: crypto.randomUUID(),
            tenant_id: tenantId,
            agent_id: agentId,
            ...input,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()

    let createdByUserProfileId: string | null = null
    if (userId) {
      const profile = await db
        .selectFrom('user_profiles' as any)
        .select(['id'])
        .where('user_id', '=', userId as any)
        .where('tenant_id', '=', tenantId as any)
        .executeTakeFirst()
      createdByUserProfileId = (profile?.id as string | undefined) || null
    }

    const versionRow = await db
      .selectFrom('taskslab_policy_version')
      .select((eb) => eb.fn.max<number>('version').as('max_version'))
      .where('taskslab_policy_id', '=', saved.id)
      .executeTakeFirst()

    await db
      .insertInto('taskslab_policy_version')
      .values({
        id: crypto.randomUUID(),
        taskslab_policy_id: saved.id,
        tenant_id: tenantId,
        version: Number(versionRow?.max_version ?? 0) + 1,
        snapshot_json: saved as any,
        created_by_user_profile_id: createdByUserProfileId,
        created_at: new Date(),
      })
      .execute()

    return saved
  }

  async getConnections(tenantId: string, agentId: string) {
    const policyBundle = await this.getPolicy(tenantId, agentId)
    const db = getDatabase()
    const tasks = await db
      .selectFrom('task')
      .select([
        'id',
        'title',
        'description',
        'status',
        'priority',
        'due_date',
        'project_id',
        'company_id',
        'person_id',
        'created_at',
        'updated_at',
      ] as any)
      .where('tenant_id', '=', tenantId)
      .where('assigned_agent_id', '=', agentId)
      .where('deleted_at', 'is', null)
      .orderBy('updated_at', 'desc')
      .limit(100)
      .execute()

    const taskIds = tasks.map((task) => task.id)
    const [subtaskStats, commentStats] = await Promise.all([
      taskIds.length
        ? db
            .selectFrom('task_subtask')
            .select([
              'task_id',
              (eb) => eb.fn.count<number>('id').as('subtask_total'),
              (eb) =>
                eb.fn
                  .sum<number>(sql<number>`case when completed then 1 else 0 end`)
                  .as('completed_subtask_count'),
            ])
            .where('task_id', 'in', taskIds)
            .groupBy('task_id')
            .execute()
        : Promise.resolve(
            [] as Array<{ task_id: string; subtask_total: number; completed_subtask_count: number }>
          ),
      taskIds.length
        ? db
            .selectFrom('task_comment')
            .select(['task_id', (eb) => eb.fn.count<number>('id').as('comment_count')])
            .where('task_id', 'in', taskIds)
            .where('deleted_at', 'is', null)
            .groupBy('task_id')
            .execute()
        : Promise.resolve([] as Array<{ task_id: string; comment_count: number }>),
    ])

    const subtaskByTask = new Map(
      subtaskStats.map((row) => [
        row.task_id,
        {
          total: Number(row.subtask_total ?? 0),
          completed: Number(row.completed_subtask_count ?? 0),
        },
      ])
    )
    const commentByTask = new Map(
      commentStats.map((row) => [row.task_id, Number(row.comment_count ?? 0)])
    )

    const now = new Date()
    const startOfToday = new Date(now)
    startOfToday.setHours(0, 0, 0, 0)
    const endOfToday = new Date(startOfToday)
    endOfToday.setDate(endOfToday.getDate() + 1)

    const enrichedTasks = tasks.map((task: any) => {
      const subtask = subtaskByTask.get(task.id) || { total: 0, completed: 0 }
      const commentCount = commentByTask.get(task.id) || 0
      const evaluation = this.evaluateTask(
        {
          ...task,
          subtask_total: subtask.total,
          completed_subtask_count: subtask.completed,
          comment_count: commentCount,
        },
        policyBundle.policy as unknown as TasksLabPolicyPayload
      )
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        due_date: task.due_date?.toISOString() || null,
        has_description: Boolean(task.description?.trim()),
        has_project: Boolean(task.project_id),
        has_contact: Boolean(task.person_id),
        has_company: Boolean(task.company_id),
        subtask_total: subtask.total,
        completed_subtask_count: subtask.completed,
        comment_count: commentCount,
        state: evaluation.state,
        recommended_next_step: evaluation.recommendedNextStep,
        updated_at: task.updated_at.toISOString(),
      }
    })

    const openTasks = enrichedTasks.filter(
      (task) => task.status !== 'done' && task.status !== 'cancelled'
    )
    const overdueTasks = enrichedTasks.filter(
      (task) => task.due_date && new Date(task.due_date) < now
    )
    const dueTodayTasks = enrichedTasks.filter(
      (task) =>
        task.due_date &&
        new Date(task.due_date) >= startOfToday &&
        new Date(task.due_date) < endOfToday
    )
    const missingContextTasks = enrichedTasks.filter(
      (task) => !task.has_description || !task.has_project || !task.has_contact || !task.has_company
    )

    return {
      agent: policyBundle.agent,
      policy: policyBundle.policy,
      summary: {
        assigned_total: enrichedTasks.length,
        open_total: openTasks.length,
        overdue_total: overdueTasks.length,
        due_today_total: dueTodayTasks.length,
        missing_context_total: missingContextTasks.length,
        comments_total: enrichedTasks.reduce((sum, task) => sum + task.comment_count, 0),
        subtasks_total: enrichedTasks.reduce((sum, task) => sum + task.subtask_total, 0),
      },
      tasks: enrichedTasks.slice(0, 12),
    }
  }

  async preview(tenantId: string, agentId: string, limit = 20) {
    const policyBundle = await this.getPolicy(tenantId, agentId)
    const policy = policyBundle.policy

    const tasks = await getDatabase()
      .selectFrom('task')
      .select([
        'id',
        'title',
        'description',
        'status',
        'priority',
        'due_date',
        'project_id',
        'company_id',
        'person_id',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('assigned_agent_id', '=', agentId)
      .where('deleted_at', 'is', null)
      .orderBy('updated_at', 'desc')
      .limit(limit)
      .execute()

    const taskIds = tasks.map((task) => task.id)
    const [subtaskStats, commentStats] = await Promise.all([
      taskIds.length
        ? getDatabase()
            .selectFrom('task_subtask')
            .select([
              'task_id',
              (eb) => eb.fn.count<number>('id').as('subtask_total'),
              (eb) =>
                eb.fn
                  .sum<number>(sql<number>`case when completed then 1 else 0 end`)
                  .as('completed_subtask_count'),
            ])
            .where('task_id', 'in', taskIds)
            .groupBy('task_id')
            .execute()
        : Promise.resolve(
            [] as Array<{ task_id: string; subtask_total: number; completed_subtask_count: number }>
          ),
      taskIds.length
        ? getDatabase()
            .selectFrom('task_comment')
            .select(['task_id', (eb) => eb.fn.count<number>('id').as('comment_count')])
            .where('task_id', 'in', taskIds)
            .where('deleted_at', 'is', null)
            .groupBy('task_id')
            .execute()
        : Promise.resolve([] as Array<{ task_id: string; comment_count: number }>),
    ])

    const subtaskByTask = new Map(
      subtaskStats.map((row) => [
        row.task_id,
        {
          total: Number(row.subtask_total ?? 0),
          completed: Number(row.completed_subtask_count ?? 0),
        },
      ])
    )
    const commentByTask = new Map(
      commentStats.map((row) => [row.task_id, Number(row.comment_count ?? 0)])
    )

    const items = tasks.map((task: any) => {
      const subtask = subtaskByTask.get(task.id) || { total: 0, completed: 0 }
      const commentCount = commentByTask.get(task.id) || 0
      const evaluation = this.evaluateTask(
        {
          ...task,
          subtask_total: subtask.total,
          completed_subtask_count: subtask.completed,
          comment_count: commentCount,
        },
        policy as unknown as TasksLabPolicyPayload
      )

      return {
        task_id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        due_date: task.due_date?.toISOString() || null,
        has_description: Boolean(task.description?.trim()),
        has_project: Boolean(task.project_id),
        has_contact: Boolean(task.person_id),
        has_company: Boolean(task.company_id),
        subtask_total: subtask.total,
        completed_subtask_count: subtask.completed,
        comment_count: commentCount,
        state: evaluation.state,
        reasons: evaluation.reasons,
        recommended_next_step: evaluation.recommendedNextStep,
        would_comment: evaluation.would_comment,
        would_create_subtasks: evaluation.would_create_subtasks,
        would_change_status: evaluation.would_change_status,
        would_close_task: evaluation.would_close_task,
        would_tag_user: evaluation.would_tag_user,
        would_tag_agent: evaluation.would_tag_agent,
      }
    })

    return {
      agent: policyBundle.agent,
      policy,
      items,
    }
  }

  async getEffectivePolicy(tenantId: string, agentId: string): Promise<TasksLabPolicyPayload> {
    const { policy } = await this.getPolicy(tenantId, agentId)
    return {
      name: policy.name,
      enabled: policy.enabled,
      role_mode: policy.role_mode,
      autonomy_level: policy.autonomy_level,
      readiness_rules_json: asRecord(policy.readiness_rules_json),
      followup_rules_json: asRecord(policy.followup_rules_json),
      collaboration_rules_json: asRecord(policy.collaboration_rules_json),
      action_rules_json: asRecord(policy.action_rules_json),
      prompt_overlay: policy.prompt_overlay,
    }
  }
}

export const taskslabService = new TasksLabService()
