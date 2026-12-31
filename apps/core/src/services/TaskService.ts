import { taskCategoryPredicate } from './TaskDevelopmentScope'
import * as agentSessionRepository from '../db/repositories/agentSession'
/**
 * Task Service
 *
 * Manages general task CRUD operations for the Kanban board.
 * Tasks represent work items that can be assigned to people, linked to projects,
 * and moved through different statuses (backlog, todo, in_progress, review, done).
 */

import { closeAsksOfEndedSessions } from './AgentSessionAskClosure'
import { sql, type Kysely, type RawBuilder, type Selectable, type Transaction } from 'kysely'
import type { z } from 'zod'
import type {
  TaskAcceptanceCriterion,
  TaskAcceptanceCriterionPatchSchema,
  TaskAcceptanceCriterionWriteSchema,
  TaskOrigin,
  TaskReviewAction,
  TaskStatusGroupKey,
  TaskWorkflowStatusKey,
} from '@sara/contracts'
import {
  boardTaskStatusService,
  legacyTaskStatusDisplay,
  requireWaitingReason,
  taskStatusGroupSql,
  taskStatusLabelSql,
} from './BoardTaskStatusService'
import { getDatabase } from '../config/database'
import { createDbStatementCounterScope } from '../config/db-statement-counter'
import { withIndependentDatabaseConnectionScope } from '../config/database-connection-scope'
import type { Database, TaskAcceptanceCriterionTable, TaskReviewUndo } from '../config/database'
import type { ArtifactDatabase } from '../artifacts/types'
import { ConflictError, OperationError } from '../utils/errors'
import { auditLogService } from './logging/AuditLogService'
import { telemetryService } from './logging/TelemetryService'
import { resolveMutationContext } from './logging/types'
import type { RequestActorContext } from './logging/types'
import {
  assertHatBelongsToTenant,
  getOrCreateUnassignedHatId,
  getInitiativeHatId,
  getProjectHatId,
} from './hat-context'
import { getKnowledgeJobService } from './KnowledgeJobService'
import { publishTaskRealtimeEvent } from './TaskRealtimeService'
import { getDefaultNewTaskAgentLoopVersionId } from '../ai-employees/registry'
import { activityEventService, type ActivityActorType } from './ActivityEventService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { taskBoardService } from './TaskBoardService'
import { notificationService, type NotificationOrigin } from './NotificationService'
import { boardMembershipService } from './BoardMembershipService'
import { boardTaxonomyService } from './BoardTaxonomyService'
import { deliverFinalDelegatedTaskResultInTransaction } from '../coordination/delegation/resultDelivery'
import {
  assertOrderFieldsUnlocked,
  followsOrderRules,
  notInProjectInbox,
  orderFieldColumns,
  orderStatusColumns,
  type OrderFieldsInput,
  type OrderResultInput,
} from './work/orderRules'
import { recordedAuthor } from './DatabaseTenantContext'
import { asksMore, assertMayLetGoOn, assertOrderMayChange, assertOwnersChoiceKept, assertReleaseKept, assertWorkMayChange, commentAuthor, dropsQuestion, onlyProposes, OWNERS_DEFAULT, ownersChoiceOf } from './work/ownerDecides'
import { startFacts } from './work/orderStart'
import { readableRefusal } from './work/workErrors'
import { workNeedsYouChanged } from './work/workNotifications'

/** Internal handover, review undo and run attribution never leave the canonical Task history serializer. */
function publicTaskAuditRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key]) => !['work_capture_handover', 'run_provenance', 'review_undo', 'origin_kind', 'origin_ref'].includes(key)
    )
  )
}

/**
 * Loop of a task whose employee runs in an external harness. No SARA loop has this version, so also
 * a Core or worker of an older release, which does not know `agent.harness`, never picks it up.
 * The rule itself is the start guard in ai-employees/canonical/index.ts.
 */
const EXTERNAL_LOOP_VERSION = 'external'

type TaskCriterionWrite = z.infer<typeof TaskAcceptanceCriterionWriteSchema>
type TaskCriterionPatch = z.infer<typeof TaskAcceptanceCriterionPatchSchema>

class TaskCloseNotReadyError extends OperationError {
  constructor(public readonly reasons: string[]) {
    super(`Task cannot be closed yet: ${reasons.join(' ')}`, 'TASK_CLOSE_NOT_READY', 409)
  }
}

function toTaskCriterion(row: Selectable<TaskAcceptanceCriterionTable>): TaskAcceptanceCriterion {
  return {
    id: row.id,
    text: row.text,
    met: row.met,
    evidence_text: row.evidence_text,
    evidence_url: row.evidence_url,
    sort_order: Number(row.sort_order),
    unmet_state: row.unmet_state,
    note: row.verdict_note,
  }
}

// Database table interface
interface TaskRow {
  id: string
  parent_task_id: string | null
  contact_id?: string | null
  // Transitional legacy column during person->contact migration.
  person_id?: string | null
  company_id: string | null
  board_id: string | null
  area_id?: string | null
  category_id?: string | null
  milestone_id?: string | null
  tag_ids?: string[]
  goal_id: string | null
  project_id: string | null
  initiative_id: string | null
  hat_id: string
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  ai_assignment_mode: 'explicit' | 'team_queue'
  ai_routing_keys: string[]
  ai_assignment_source: 'explicit' | 'delegated' | 'self_claim'
  ai_assignment_version: string
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  origin_proposal_id: string | null
  agent_loop_version: string
  title: string
  description: string | null
  status: string
  status_id?: string | null
  status_group?: TaskStatusGroupKey
  status_label?: string
  waiting_reason?: string | null
  closed_reason?: string | null
  review_state?: 'not_reviewed' | 'reviewed' | null
  origin_kind?: TaskOrigin['origin_kind'] | null
  origin_ref?: string | null
  /** A task with a number is an order of a project; see services/work/orderRules.ts. */
  order_no?: string | null
  blocked_reason?: string | null
  control_state: string
  paused_at: Date | null
  stopped_at: Date | null
  start_date: Date | null
  effort_minutes: number | null
  due_date: Date | null
  priority: string
  completed_at: Date | null
  tenant_id: string
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

interface TaskSubtaskRow {
  id: string
  task_id: string
  tenant_id: string
  title: string
  completed: boolean
  status: string
  control_state: string
  paused_at: Date | null
  stopped_at: Date | null
  blocked_reason: string | null
  sort_order: number
  assignee_user_profile_id: string | null
  due_date: Date | null
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

interface TaskResultRow {
  id: string
  task_id: string
  subtask_id: string | null
  tenant_id: string
  result_type: string
  title: string
  content: string | null
  content_json: unknown | null
  metadata_json: unknown
  status: 'draft' | 'final' | 'superseded'
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  agent_session_step_id: string | null
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export function canActorStopTask(input: {
  actorUserId: string | null
  actorTenantId: string | null
  taskTenantId: string
  tenantAdmin: boolean
  creatorUserId: string | null
  assigneeUserId: string | null
}): boolean {
  if (!input.actorUserId || input.actorTenantId !== input.taskTenantId) return false
  if (input.tenantAdmin) return true
  return input.actorUserId === input.creatorUserId || input.actorUserId === input.assigneeUserId
}

// Input interfaces
export interface CreateTaskInput {
  originProposalId?: string
  origin?: TaskOrigin
  explicitOrigin?: boolean
  parentTaskId?: string | null
  contactId?: string
  companyId?: string
  boardId?: string | null
  milestoneId?: string | null
  goalId?: string | null
  assigneeUserProfileId?: string
  assignedAgentId?: string
  aiAssignmentMode?: 'explicit' | 'team_queue'
  aiRoutingKeys?: string[]
  projectId?: string
  initiativeId?: string
  hatId?: string
  agentLoopVersion?: string
  title: string
  description?: string
  status?: TaskWorkflowStatusKey
  statusId?: string
  waitingReason?: string | null
  blockedReason?: string | null
  startDate?: Date | null
  effortMinutes?: number | null
  dueDate?: Date
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  /** Only for a task of a project with order rules. */
  order?: OrderFieldsInput & { toInbox?: boolean }
  tenantId: string
}

function taskCreationReviewFields(
  agentId: string | null, origin?: TaskOrigin, explicitOrigin?: boolean, toInbox?: boolean
) {
  if (agentId || toInbox) {
    return {
      review_state: 'not_reviewed' as const,
      origin_kind: origin?.origin_kind ?? 'other',
      origin_ref: origin?.origin_ref ?? null,
    }
  }
  if (explicitOrigin && origin) {
    return { origin_kind: origin.origin_kind, origin_ref: origin.origin_ref }
  }
  return {}
}

interface TaskReviewWrite {
  review_state: 'not_reviewed' | 'reviewed'
  review_undo: TaskReviewUndo | null
  waiting_reason?: string | null
  closed_reason?: string | null
  completed_at?: RawBuilder<Date | null>
}

function isTaskStatusOnlyUpdate(input: UpdateTaskInput): boolean {
  return (
    (input.status !== undefined || input.statusId !== undefined) &&
    Object.entries(input).every(([key, value]) =>
      value === undefined || ['status', 'statusId', 'waitingReason', 'expectedUpdatedAt'].includes(key)
    )
  )
}

export interface UpdateTaskInput {
  runsPerDayLimit?: number
  title?: string
  description?: string
  status?: TaskWorkflowStatusKey
  statusId?: string
  waitingReason?: string | null
  blockedReason?: string | null
  startDate?: Date | null
  effortMinutes?: number | null
  areaId?: string | null
  categoryId?: string | null
  tagIds?: string[]
  dueDate?: Date | null
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  completedAt?: Date
  contactId?: string | null
  companyId?: string | null
  boardId?: string | null
  milestoneId?: string | null
  parentTaskId?: string | null
  goalId?: string | null
  assigneeUserProfileId?: string | null
  assignedAgentId?: string | null
  aiAssignmentMode?: 'explicit' | 'team_queue'
  aiRoutingKeys?: string[]
  responsibility?: {
    responsibleEmployeeId: string
    /** Zero creates a mandate; transfers require the current version. */
    expectedMandateVersion: number
  }
  projectId?: string | null
  initiativeId?: string | null
  hatId?: string
  agentLoopVersion?: string
  expectedUpdatedAt?: Date | string | null
  /** Orders only. `result` goes with a status that closes the order. */
  order?: OrderFieldsInput & { result?: OrderResultInput; /** Sent back: the reason, and the next run begins. */ returned?: { reason: string } }
}

export interface TaskContextUpdatePatch {
  board_id?: string | null
  project_id?: string | null
  initiative_id?: string | null
  goal_id?: string | null
  hat_id?: string
}

/**
 * Build only the context columns explicitly controlled by a Task update.
 *
 * Board placement is independent from intrinsic Task context after creation:
 * assigning or removing the legacy board projection must not derive, clear, or
 * otherwise rewrite the Task's project, initiative, goal, or hat.
 */
export function buildTaskContextUpdatePatch(
  input: Pick<UpdateTaskInput, 'boardId' | 'projectId' | 'initiativeId' | 'hatId'>
): TaskContextUpdatePatch {
  const patch: TaskContextUpdatePatch = {}

  if (input.boardId !== undefined) {
    patch.board_id = input.boardId
  }
  if (input.projectId !== undefined) {
    patch.project_id = input.projectId
    patch.goal_id = null
  }
  if (input.initiativeId !== undefined) {
    patch.initiative_id = input.initiativeId
    patch.goal_id = null
  }
  if (
    input.hatId !== undefined &&
    input.projectId === undefined &&
    input.initiativeId === undefined
  ) {
    patch.hat_id = input.hatId
  }

  return patch
}

export interface TaskFilters {
  tenantId: string
  status?: string
  boardId?: string
  withoutBoard?: boolean
  parentTaskId?: string
  projectId?: string
  initiativeId?: string
  contactId?: string
  priority?: string
  search?: string
}

export interface CreateTaskResultInput {
  taskId: string
  subtaskId?: string | null
  tenantId: string
  resultType: 'text' | 'markdown' | 'json' | 'link' | 'file' | 'proposal' | 'artifact_ref'
  title: string
  content?: string | null
  contentJson?: unknown | null
  metadataJson?: Record<string, unknown>
  status?: 'draft' | 'final' | 'superseded'
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  agentSessionStepId?: string | null
  expectedTaskUpdatedAt?: Date | string | null
}

export interface UpdateTaskResultInput {
  title?: string
  content?: string | null
  contentJson?: unknown | null
  metadataJson?: Record<string, unknown>
  status?: 'draft' | 'final' | 'superseded'
}

export interface TaskArtifactCompletionContext {
  tenantId: string
  ownerUserId: string | null
  agentId?: string | null
  actorTenantId?: string | null
}

export interface TaskArtifactCompletionCandidate {
  result_type: string
  content_json: unknown
}

export interface AttachTaskResultRuntimeProvenanceInput {
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  agentSessionStepId?: string | null
}

// Output interface (matches API response)
export interface Task {
  id: string
  parent_task_id: string | null
  person_id: string | null
  contact_id: string | null
  company_id: string | null
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  ai_assignment_mode?: 'explicit' | 'team_queue'
  ai_routing_keys?: string[]
  ai_assignment_source?: 'explicit' | 'delegated' | 'self_claim'
  ai_assignment_version?: string
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  opened_by_type: 'user' | 'agent' | 'system' | null
  opened_by_label: string | null
  opened_by_avatar_url: string | null
  opened_by_subtitle: string | null
  board_id: string | null
  area_id?: string | null
  category_id?: string | null
  milestone_id?: string | null
  tag_ids?: string[]
  goal_id: string | null
  project_id: string | null
  initiative_id: string | null
  hat_id: string
  origin_proposal_id: string | null
  agent_loop_version: string
  title: string
  description: string | null
  status: string
  status_id?: string | null
  status_group?: TaskStatusGroupKey
  status_label?: string
  waiting_reason?: string | null
  closed_reason: string | null
  origin: TaskOrigin | null
  not_reviewed: TaskOrigin | null
  /** A task with a number is an order. */
  order_no?: string | null
  blocked_reason?: string | null
  control_state: string
  paused_at: string | null
  stopped_at: string | null
  start_date?: string | null
  effort_minutes?: number | null
  due_date: string | null
  priority: string
  completed_at: string | null
  tenant_id: string
  subtask_total: number
  completed_subtask_count: number
  child_task_count: number
  comment_count: number
  ai_employee_active?: boolean
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export interface TaskControlStateResult {
  task: Task
  affectedTaskIds: string[]
  affectedSubtaskIds: string[]
  archivedTaskIds: string[]
}

export interface TaskSubtask {
  id: string
  task_id: string
  tenant_id: string
  title: string
  completed: boolean
  status: string
  control_state: string
  paused_at: string | null
  stopped_at: string | null
  blocked_reason: string | null
  sort_order: number
  assignee_user_profile_id: string | null
  due_date: string | null
  started_at: string | null
  completed_at: string | null
  created_at: string
  updated_at: string
}

export interface TaskCommentMention {
  id: string
  type: 'user' | 'agent'
  user_profile_id: string | null
  agent_id: string | null
  label: string
  avatar_url: string | null
  subtitle: string | null
}

export interface TaskComment {
  id: string
  task_id: string
  tenant_id: string
  parent_comment_id: string | null
  body: string
  author_type: 'user' | 'agent'
  author_user_profile_id: string | null
  author_agent_id: string | null
  author_label: string
  author_avatar_url: string | null
  author_subtitle: string | null
  mentions: TaskCommentMention[]
  created_at: string
  updated_at: string
}

/** A custom Board record comment sharing Task's canonical comment and mention storage. */
export interface BoardRecordComment extends Omit<TaskComment, 'task_id'> {
  record_id: string
}

type CommentOwner = { kind: 'task' | 'record'; id: string }

interface CommentMaterialization extends Omit<TaskComment, 'task_id'> {
  task_id: string | null
  custom_record_id: string | null
}

export interface TaskResult {
  id: string
  task_id: string
  subtask_id: string | null
  tenant_id: string
  result_type: string
  title: string
  content: string | null
  content_json: unknown | null
  metadata_json: Record<string, unknown>
  status: 'draft' | 'final' | 'superseded'
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  agent_session_step_id: string | null
  created_at: string
  updated_at: string
}

export interface TaskHistoryEntry {
  id: string
  activity_id: string
  principal_mail_provenance?: import('./logging/AuditLogService').PrincipalMailAuditProvenance
  entity: 'task' | 'subtask'
  entity_id: string
  label: string
  action: 'create' | 'update' | 'delete' | 'soft_delete' | 'restore'
  op: 'I' | 'U' | 'D'
  actor_type: 'user' | 'agent' | 'system'
  actor_label: string
  actor_avatar_url: string | null
  actor_subtitle: string | null
  changed_fields: string[]
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  patch: Record<string, unknown>
  created_at: string
}

export class TaskService {
  private taskPhase<T>(
    phase: string,
    operation: 'tasks.create' | 'tasks.move_status',
    actorContext: RequestActorContext | undefined,
    work: () => Promise<T>
  ): Promise<T> {
    if (actorContext?.source !== 'ui') return work()
    const scope = createDbStatementCounterScope()
    const started = performance.now()
    return scope.run(async () => {
      try {
        return await work()
      } finally {
        try {
          console.info('[TaskLatency] phase', {
            event: 'tasks.phase', phase, operation, trace_id: actorContext.traceId,
            elapsed_ms: Number((performance.now() - started).toFixed(3)),
            wire_queries: scope.wireQueries(),
            count_scope: 'shared_pg_client_calls_including_tenant_context',
          })
        } catch { /* Preserve the mutation outcome if logging is unavailable. */ }
      }
    })
  }

  private readonly injectedDb?: Kysely<Database>
  private taskAssigneeColumnCache: 'contact_id' | 'person_id' | null = null
  private timelineColumnsCache: {
    actor?: 'actor_contact_id' | 'actor_person_id'
    assignee?: 'contact_id' | 'person_id'
  } | null = null

  constructor(db?: Kysely<Database>) {
    this.injectedDb = db
  }

  private taskArtifactCompletionContext(
    tenantId: string,
    actorContext?: RequestActorContext
  ): TaskArtifactCompletionContext {
    return {
      tenantId,
      // A user actor is its own owner principal. For an agent mutation, only a server-resolved
      // human principal is artifact authority; task/result authors and assignees are not fallback.
      ownerUserId:
        actorContext?.actorType === 'user'
          ? actorContext.actorId
          : actorContext?.actorType === 'ai_employee'
            ? (actorContext.principalUserId ?? null)
            : null,
      agentId: actorContext?.actorType === 'ai_employee' ? actorContext.actorId : null,
      actorTenantId: actorContext?.tenantId ?? null,
    }
  }

  /**
   * Enforce readiness only for the native `artifact_ref` result type. This uses the exact pinned
   * reference reader with the caller's transaction and trusted owner context; all other result
   * types retain their existing completion behavior.
   */
  async assertArtifactResultReadyForCompletion(
    trx: Transaction<Database>,
    candidate: TaskArtifactCompletionCandidate,
    context: TaskArtifactCompletionContext
  ): Promise<void> {
    if (candidate.result_type !== 'artifact_ref') return

    if (context.actorTenantId != null && context.actorTenantId !== context.tenantId) {
      throw new OperationError(
        'Task artifact reference is unavailable under the current owner context.',
        'REFERENCE_NOT_ACCESSIBLE',
        409
      )
    }
    if (!context.tenantId) {
      throw new OperationError(
        'Task artifact reference is unavailable under the current owner context.',
        'REFERENCE_NOT_ACCESSIBLE',
        409
      )
    }
    if (!context.ownerUserId?.trim()) {
      throw new OperationError(
        'Task artifact owner context is required to finalize this reference.',
        'OWNER_CONTEXT_REQUIRED',
        403
      )
    }

    const [{ CanonicalArtifactService }, bridge] = await Promise.all([
      import('../artifacts/service'),
      import('./taskArtifactBridge'),
    ])
    const payload = bridge.parseTaskArtifactRefPayload(candidate.content_json)
    if (!payload) {
      throw new OperationError(
        'Task artifact reference is unavailable under the current owner context.',
        'REFERENCE_NOT_ACCESSIBLE',
        409
      )
    }
    const completionPayload = bridge.parseTaskArtifactRefCompletionPayload(candidate.content_json)
    if (!completionPayload) {
      throw new OperationError(
        'The required artifact output declaration is invalid.',
        'TASK_ARTIFACT_NOT_READY',
        409,
        { missing_formats: 'unknown' }
      )
    }

    const artifactReader = new CanonicalArtifactService(trx as unknown as Kysely<ArtifactDatabase>)
    const presentation = await bridge.loadTaskArtifactRefPresentation(
      {
        id: 'task-artifact-completion-candidate',
        tenant_id: context.tenantId,
        result_type: candidate.result_type,
        title: '',
        content: null,
        content_json: candidate.content_json,
        status: 'final',
      },
      {
        tenant_id: context.tenantId,
        owner_user_id: context.ownerUserId,
        agent_id: context.agentId ?? null,
      },
      artifactReader
    )
    if (presentation.availability !== 'available') {
      throw new OperationError(
        'Task artifact reference is unavailable under the current owner context.',
        'REFERENCE_NOT_ACCESSIBLE',
        409
      )
    }

    const requiredFormats = bridge.requiredTaskArtifactOutputFormats(
      completionPayload.required_outputs,
      presentation.artifact_type
    )
    const readyFormats = new Set(
      presentation.outputs
        .filter((output) => output.state === 'ready')
        .map((output) => output.format)
    )
    const missingFormats = requiredFormats.filter((format) => !readyFormats.has(format))
    if (missingFormats.length > 0) {
      throw new OperationError(
        `Required artifact outputs are not ready: ${missingFormats.join(', ')}.`,
        'TASK_ARTIFACT_NOT_READY',
        409,
        { missing_formats: missingFormats.map((format) => format.toUpperCase()).join('/') }
      )
    }
  }

  /**
   * A Task transition to done is blocked by every current, non-superseded artifact_ref result
   * that is inaccessible or missing one of its required outputs. The read is scoped by tenant
   * and Task and shares the caller's completion transaction.
   */
  async assertTaskArtifactResultsReadyForCompletion(
    trx: Transaction<Database>,
    taskId: string,
    context: TaskArtifactCompletionContext
  ): Promise<void> {
    const rows = await trx
      .selectFrom('task_result')
      .select(['result_type', 'content_json'])
      .where('tenant_id', '=', context.tenantId)
      .where('task_id', '=', taskId)
      .where('deleted_at', 'is', null)
      .where('status', '!=', 'superseded')
      .where('result_type', '=', 'artifact_ref')
      .execute()

    for (const row of rows) {
      await this.assertArtifactResultReadyForCompletion(trx, row, context)
    }
  }

  private taskCriteria(db: Kysely<Database>, tenantId: string, taskId: string) {
    return db.selectFrom('task_acceptance_criterion')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .orderBy('sort_order')
      .orderBy('created_at')
      .orderBy('id')
  }

  private async requireCriteriaTask(
    db: Kysely<Database>,
    tenantId: string,
    taskId: string,
    lock = false
  ) {
    const task = await db.selectFrom('task')
      .select(['id', 'fields_locked_at', 'order_no'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .where('deleted_at', 'is', null)
      // Criterion edits and transitions to done serialize on the same Task row.
      .$if(lock, (query) => query.forUpdate())
      .executeTakeFirst()
    if (!task) throw new OperationError('Task not found', 'TASK_NOT_FOUND', 404)
    return task
  }

  /** Who delivered the evidence of a criterion, and when. */
  private async criterionEvidenceAuthor(
    trx: Transaction<Database>,
    tenantId: string,
    input: { evidence_text?: string | null; evidence_url?: string | null },
    actor: RequestActorContext | undefined,
    before?: { evidence_text: string | null; evidence_url: string | null; evidence_run_id: string | null },
    /** Attempt that delivers the evidence. The same words count again in a later attempt. */
    runId: string | null = null
  ) {
    const text = input.evidence_text === undefined ? (before?.evidence_text ?? null) : input.evidence_text
    const url = input.evidence_url === undefined ? (before?.evidence_url ?? null) : input.evidence_url
    if (!actor || (text === (before?.evidence_text ?? null) && url === (before?.evidence_url ?? null)
      && (runId === null || runId === before?.evidence_run_id))) return {}
    const present = Boolean(text || url)
    const author = recordedAuthor(actor.actorType, actor.actorId)
    return {
      evidence_by_user_profile_id: present && author.actorType === 'user'
        ? await this.getUserProfileIdForUserId(trx, author.actorId, tenantId) : null,
      evidence_by_agent_id: present && author.actorType === 'ai_employee' ? author.actorId : null,
      evidence_run_id: present ? runId : null,
      evidence_at: present ? new Date() : null,
    }
  }

  async listAcceptanceCriteria(tenantId: string, taskId: string): Promise<TaskAcceptanceCriterion[]> {
    await this.requireCriteriaTask(this.db, tenantId, taskId)
    const rows = await this.taskCriteria(this.db, tenantId, taskId).selectAll().execute()
    return rows.map(toTaskCriterion)
  }

  async createAcceptanceCriterion(
    tenantId: string,
    taskId: string,
    input: TaskCriterionWrite,
    actor?: RequestActorContext,
    transaction?: Transaction<Database>
  ): Promise<TaskAcceptanceCriterion> {
    const write = async (trx: Transaction<Database>) => {
      const task = await this.requireCriteriaTask(trx, tenantId, taskId, true)
      if (task.order_no != null && !transaction) await assertOrderMayChange(trx, tenantId, taskId, actor, 'wording')
      assertOrderFieldsUnlocked(task.fields_locked_at)
      const row = await trx.insertInto('task_acceptance_criterion')
        .values({
          tenant_id: tenantId,
          task_id: taskId,
          text: input.text,
          met: input.met ?? false,
          evidence_text: input.evidence_text ?? null,
          evidence_url: input.evidence_url ?? null,
          sort_order: input.sort_order ?? 0,
          unmet_state: input.met ? null : (input.unmet_state ?? null),
          verdict_note: input.note ?? null,
          ...(await this.criterionEvidenceAuthor(trx, tenantId, input, actor)),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await this.auditOrderCriterion(trx, tenantId, task, actor, null, row)
      return toTaskCriterion(row)
    }
    return transaction ? write(transaction) : this.db.transaction().execute(write)
  }

  async updateAcceptanceCriterion(
    tenantId: string,
    taskId: string,
    criterionId: string,
    input: TaskCriterionPatch,
    actor?: RequestActorContext,
    evidenceRunId: string | null = null
  ): Promise<TaskAcceptanceCriterion> {
    return this.db.transaction().execute(async (trx) => {
      const task = await this.requireCriteriaTask(trx, tenantId, taskId, true)
      const criterion = await this.taskCriteria(trx, tenantId, taskId)
        .selectAll()
        .where('id', '=', criterionId)
        .executeTakeFirst()
      if (!criterion) {
        throw new OperationError('Acceptance criterion not found', 'TASK_CRITERION_NOT_FOUND', 404)
      }
      if (!Object.keys(input).length) return toTaskCriterion(criterion)
      if (task.order_no != null) {
        const evidenceOnly = Object.keys(input).every((key) => key === 'evidence_text' || key === 'evidence_url')
        await assertOrderMayChange(trx, tenantId, taskId, actor, evidenceOnly ? 'adds' : 'wording')
      }
      if (input.text !== undefined && input.text !== criterion.text) assertOrderFieldsUnlocked(task.fields_locked_at)
      const { note, unmet_state: unmetState, ...fields } = input
      // "Failed" and "not measurable yet" say why a check is not met, so they take back "met".
      const met = unmetState ? false : fields.met
      const updated = await trx.updateTable('task_acceptance_criterion')
        .set({
          ...fields,
          ...(met === undefined ? {} : { met }),
          ...(met === true ? { unmet_state: null } : unmetState === undefined ? {} : { unmet_state: unmetState }),
          ...(note === undefined ? {} : { verdict_note: note }),
          ...(await this.criterionEvidenceAuthor(trx, tenantId, input, actor, criterion, evidenceRunId)),
        })
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', taskId)
        .where('id', '=', criterionId)
        .returningAll()
        .executeTakeFirstOrThrow()
      await this.auditOrderCriterion(trx, tenantId, task, actor, criterion, updated)
      return toTaskCriterion(updated)
    })
  }

  async deleteAcceptanceCriterion(
    tenantId: string,
    taskId: string,
    criterionId: string,
    actor?: RequestActorContext,
    transaction?: Transaction<Database>
  ): Promise<void> {
    const remove = async (trx: Transaction<Database>) => {
      const task = await this.requireCriteriaTask(trx, tenantId, taskId, true)
      if (task.order_no != null) await assertOrderMayChange(trx, tenantId, taskId, actor, 'wording')
      assertOrderFieldsUnlocked(task.fields_locked_at)
      const deleted = await trx.deleteFrom('task_acceptance_criterion')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', taskId)
        .where('id', '=', criterionId)
        .returningAll()
        .executeTakeFirst()
      if (!deleted) {
        throw new OperationError('Acceptance criterion not found', 'TASK_CRITERION_NOT_FOUND', 404)
      }
      await this.auditOrderCriterion(trx, tenantId, task, actor, deleted, null)
    }
    await (transaction ? remove(transaction) : this.db.transaction().execute(remove))
  }

  /** The checks of an order are part of what was agreed, so the history says who changed them. */
  private async auditOrderCriterion(
    trx: Transaction<Database>,
    tenantId: string,
    task: { id: string; order_no: string | null },
    actor: RequestActorContext | undefined,
    before: Selectable<TaskAcceptanceCriterionTable> | null,
    after: Selectable<TaskAcceptanceCriterionTable> | null
  ): Promise<void> {
    if (task.order_no == null) return
    await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
      action: 'update',
      entityType: 'task',
      entityId: task.id,
      revisions: [{
        tableName: 'task_acceptance_criterion',
        recordPk: (after ?? before)!.id,
        op: before === null ? 'I' : after === null ? 'D' : 'U',
        ...(before ? { before: before as unknown as Record<string, unknown> } : {}),
        ...(after ? { after: after as unknown as Record<string, unknown> } : {}),
      }],
    })
  }

  private async assertTaskCloseReadiness(
    trx: Transaction<Database>,
    tenantId: string,
    task: Pick<TaskRow, 'id' | 'assigned_agent_id' | 'created_by_agent_id'>
  ): Promise<void> {
    const missingEvidence = await this.taskCriteria(trx, tenantId, task.id)
      .select('text')
      .where('evidence_text', 'is', null)
      .execute()
    const { taskContextService } = await import('./TaskContextService')
    const draft = await taskContextService.getDraftResultCloseReason(trx, tenantId, task.id)
    const reasons = missingEvidence.map((criterion) => `Criterion "${criterion.text}" has no evidence.`)
    // The existing protocol also reads the task's work context, so it uses its own scoped
    // connection while the transition retains its lock on the Task row.
    const protocol = task.assigned_agent_id || task.created_by_agent_id
      ? await withIndependentDatabaseConnectionScope(() =>
          taskContextService.getTaskCloseReadiness(tenantId, task.id))
      : null
    if (draft && !protocol?.reasons.includes(draft)) reasons.push(draft)
    if (protocol && !protocol.can_finalize) reasons.push(...protocol.reasons)
    if (reasons.length) throw new TaskCloseNotReadyError(reasons)
  }

  private async requireTaskStopAuthorization(
    trx: Transaction<Database>,
    task: Pick<TaskRow, 'tenant_id' | 'created_by_user_profile_id' | 'assignee_user_profile_id'>,
    tenantId: string,
    actorContext: RequestActorContext | undefined,
    authorization: { actorUserId: string; tenantAdmin: boolean }
  ): Promise<void> {
    const actorMatchesContext =
      actorContext?.actorType === 'user' &&
      actorContext.actorId === authorization.actorUserId &&
      actorContext.tenantId === tenantId

    let creatorUserId: string | null = null
    let assigneeUserId: string | null = null
    if (!authorization.tenantAdmin) {
      const profileIds = [task.created_by_user_profile_id, task.assignee_user_profile_id].filter(
        (value): value is string => Boolean(value)
      )
      const profiles = profileIds.length
        ? await (trx as any)
            .selectFrom('user_profiles')
            .innerJoin('user_roles as membership', 'membership.user_id', 'user_profiles.user_id')
            .select(['user_profiles.id', 'user_profiles.user_id'])
            .where('membership.tenant_id', '=', tenantId)
            .where('user_profiles.id', 'in', profileIds)
            .forUpdate('membership')
            .execute()
        : []
      const userByProfileId = new Map<string, string>(
        profiles
          .filter((profile: { id: string; user_id: string | null }) => Boolean(profile.user_id))
          .map((profile: { id: string; user_id: string }) => [profile.id, profile.user_id])
      )
      creatorUserId = task.created_by_user_profile_id
        ? (userByProfileId.get(task.created_by_user_profile_id) ?? null)
        : null
      assigneeUserId = task.assignee_user_profile_id
        ? (userByProfileId.get(task.assignee_user_profile_id) ?? null)
        : null
    }

    if (
      !actorMatchesContext ||
      !canActorStopTask({
        actorUserId: authorization.actorUserId,
        actorTenantId: actorContext?.tenantId ?? null,
        taskTenantId: task.tenant_id,
        tenantAdmin: authorization.tenantAdmin,
        creatorUserId,
        assigneeUserId,
      })
    ) {
      throw new OperationError(
        'Only the task owner or a tenant administrator may stop this task',
        'FORBIDDEN',
        403
      )
    }
  }

  private get db(): Kysely<Database> {
    return this.injectedDb ?? getDatabase()
  }

  private validateAiRoutingKeys(keys: readonly string[]): string[] {
    if (!Array.isArray(keys) || keys.length > 32) {
      throw new OperationError(
        'AI routing keys must contain at most 32 values',
        'VALIDATION_ERROR',
        400
      )
    }
    const normalized = keys.map((key) => {
      if (typeof key !== 'string' || key.length < 1 || key.length > 128 || key !== key.trim()) {
        throw new OperationError(
          'AI routing keys must be non-empty, trim-canonical strings of at most 128 characters',
          'VALIDATION_ERROR',
          400
        )
      }
      return key
    })
    if (new Set(normalized).size !== normalized.length) {
      throw new OperationError('AI routing keys must be unique', 'VALIDATION_ERROR', 400)
    }
    return normalized
  }

  private async assertActiveTeamRoutingKeys(
    trx: Transaction<Database>,
    tenantId: string,
    routingKeys: readonly string[]
  ): Promise<void> {
    const team = await trx
      .selectFrom('team_config')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .executeTakeFirst()
    if (!team) {
      throw new OperationError(
        'An active publishing team is required for team-queue Tasks',
        'TEAM_QUEUE_UNAVAILABLE',
        409
      )
    }
    if (routingKeys.length === 0) return

    const configured = await trx
      .selectFrom('team_routing')
      .select('route_key')
      .where('team_config_id', '=', team.id)
      .where('route_key', 'in', [...routingKeys])
      .execute()
    const available = new Set(configured.map((row) => row.route_key))
    const missing = routingKeys.filter((routeKey) => !available.has(routeKey))
    if (missing.length > 0) {
      throw new OperationError(
        'AI routing keys must exist in the active publishing team configuration',
        'VALIDATION_ERROR',
        400
      )
    }
  }

  private async getTaskAssigneeColumn(
    db: Kysely<Database> = getDatabase()
  ): Promise<'contact_id' | 'person_id'> {
    if (this.taskAssigneeColumnCache) {
      return this.taskAssigneeColumnCache
    }

    const detected = await sql<{ column_name: string }>`
      select column_name
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'task'
        and column_name in ('contact_id', 'person_id')
    `.execute(db)

    const columns = new Set(detected.rows.map((row) => row.column_name))
    if (!columns.has('contact_id') && !columns.has('person_id')) {
      throw new OperationError(
        'Task table is missing both contact_id and person_id columns',
        'INTERNAL_ERROR',
        500
      )
    }
    this.taskAssigneeColumnCache = columns.has('contact_id') ? 'contact_id' : 'person_id'
    return this.taskAssigneeColumnCache
  }

  private getTaskContactId(task: TaskRow): string | null {
    return task.contact_id ?? task.person_id ?? null
  }

  private async getUserProfileIdForUserId(
    db: Kysely<Database> | Transaction<Database>,
    userId: string,
    tenantId: string
  ): Promise<string> {
    const profile = await (db as any)
      .selectFrom('user_profiles')
      .innerJoin('user_roles as membership', 'membership.user_id', 'user_profiles.user_id')
      .select(['user_profiles.id'])
      .where('user_profiles.user_id', '=', userId as any)
      .where('membership.tenant_id', '=', tenantId as any)
      .executeTakeFirst()

    if (!profile?.id) {
      throw new OperationError('User profile not found for tenant', 'NOT_FOUND', 404)
    }

    return profile.id as string
  }

  private async assertUserProfileBelongsToTenant(
    db: Kysely<Database>,
    userProfileId: string,
    tenantId: string
  ): Promise<void> {
    const profile = await (db as any)
      .selectFrom('user_profiles')
      .innerJoin('user_roles as membership', 'membership.user_id', 'user_profiles.user_id')
      .select(['user_profiles.id'])
      .where('user_profiles.id', '=', userProfileId as any)
      .where('membership.tenant_id', '=', tenantId as any)
      .executeTakeFirst()

    if (!profile) {
      throw new OperationError('Assigned user not found for tenant', 'NOT_FOUND', 404)
    }
  }

  private async assertAgentBelongsToTenant(
    db: Kysely<Database>,
    agentId: string,
    tenantId: string
  ): Promise<{ external: boolean }> {
    const agent = await db
      .selectFrom('agent')
      .select(['id', 'tenant_id', 'harness'])
      .where('id', '=', agentId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!agent) {
      throw new OperationError('Assigned AI employee not found for tenant', 'NOT_FOUND', 404)
    }
    return { external: agent.harness !== 'sara' }
  }

  private async assertCompanyBelongsToTenant(
    db: Kysely<Database>,
    companyId: string,
    tenantId: string
  ): Promise<void> {
    const company = await db
      .selectFrom('company')
      .select(['id', 'tenant_id'])
      .where('id', '=', companyId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!company) {
      throw new OperationError('Related company not found for tenant', 'NOT_FOUND', 404)
    }
  }

  private assertExpectedTimestamp(params: {
    expected: Date | string | null | undefined
    actual: Date
    resourceLabel: string
  }): void {
    if (!params.expected) return
    const expectedDate =
      params.expected instanceof Date ? params.expected : new Date(params.expected)
    if (
      Number.isNaN(expectedDate.getTime()) ||
      expectedDate.getTime() !== params.actual.getTime()
    ) {
      throw new ConflictError(
        `${params.resourceLabel} was modified by another request. Please refresh and retry.`
      )
    }
  }

  private async getTimelineEventColumns(db: Kysely<Database> = getDatabase()): Promise<{
    actor?: 'actor_contact_id' | 'actor_person_id'
    assignee?: 'contact_id' | 'person_id'
  }> {
    if (this.timelineColumnsCache) {
      return this.timelineColumnsCache
    }

    const detected = await sql<{ column_name: string }>`
      select column_name
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'timeline_event'
        and column_name in ('actor_contact_id', 'actor_person_id', 'contact_id', 'person_id')
    `.execute(db)

    const columns = new Set(detected.rows.map((row) => row.column_name))
    this.timelineColumnsCache = {
      actor: columns.has('actor_contact_id')
        ? 'actor_contact_id'
        : columns.has('actor_person_id')
          ? 'actor_person_id'
          : undefined,
      assignee: columns.has('contact_id')
        ? 'contact_id'
        : columns.has('person_id')
          ? 'person_id'
          : undefined,
    }

    return this.timelineColumnsCache
  }

  private async recordTaskTimelineEvent(
    trx: ReturnType<typeof getDatabase>,
    task: TaskRow,
    eventType: 'task.created' | 'task.completed'
  ): Promise<void> {
    try {
      const timelineColumns = await this.getTimelineEventColumns(trx)
      const values: Record<string, unknown> = {
        id: crypto.randomUUID(),
        tenant_id: task.tenant_id,
        hat_id: task.hat_id,
        occurred_at: new Date(),
        event_type: eventType,
        company_id: null,
        project_id: task.project_id,
        task_id: task.id,
        interaction_id: null,
        calendar_event_id: null,
        payload: {
          task_id: task.id,
          title: task.title,
          status: task.status,
          priority: task.priority,
          board_id: task.board_id,
          goal_id: task.goal_id,
          initiative_id: task.initiative_id,
        },
        created_at: new Date(),
      }

      if (timelineColumns.actor) {
        values[timelineColumns.actor] = null
      }
      if (timelineColumns.assignee) {
        values[timelineColumns.assignee] = this.getTaskContactId(task)
      }

      await trx
        .insertInto('timeline_event')
        .values(values as any)
        .execute()
    } catch (error) {
      console.warn('[TaskService] Failed to insert timeline_event for task lifecycle', {
        taskId: task.id,
        eventType,
        error,
      })
    }
  }

  private toActivityActorType(actorType: RequestActorContext['actorType']): ActivityActorType {
    if (actorType === 'user') return 'human_user'
    if (actorType === 'ai_employee') return 'sara_ai'
    return 'system'
  }

  private getTaskParent(task: TaskRow): { type: string | null; id: string | null } {
    if (task.parent_task_id) return { type: 'task', id: task.parent_task_id }
    if (task.goal_id) return { type: 'goal', id: task.goal_id }
    if (task.initiative_id) return { type: 'initiative', id: task.initiative_id }
    if (task.project_id) return { type: 'project', id: task.project_id }
    if (task.board_id) return { type: 'task_board', id: task.board_id }
    return { type: null, id: null }
  }

  private taskChangedFields(before: TaskRow, after: TaskRow): string[] {
    const fields = [
      'title',
      'description',
      'status',
      'status_id',
      'waiting_reason',
      'closed_reason',
      'review_state',
      'blocked_reason',
      'start_date',
      'effort_minutes',
      'area_id',
      'category_id',
      'due_date',
      'priority',
      'parent_task_id',
      'board_id',
      'goal_id',
      'contact_id',
      'company_id',
      'project_id',
      'initiative_id',
      'hat_id',
      'assignee_user_profile_id',
      'assigned_agent_id',
      'ai_assignment_mode',
      'ai_routing_keys',
      'ai_assignment_source',
      'agent_loop_version',
      'milestone_id',
      'work_topic_id',
      'why',
      'how',
      'is_incident',
      'outcome',
      'session_mode',
      'acceptance_by',
      'acceptor_agent_id',
    ] as const

    return fields.filter((field) => {
      const beforeValue = before[field as keyof TaskRow]
      const afterValue = after[field as keyof TaskRow]
      return JSON.stringify(beforeValue) !== JSON.stringify(afterValue)
    })
  }

  private async emitTaskActivityEvent(
    executor: Kysely<Database> | Transaction<Database>,
    context: ReturnType<typeof resolveMutationContext>,
    task: TaskRow,
    input: {
      eventType: string
      action: string
      result?:
        | 'success'
        | 'failure'
        | 'cancelled'
        | 'ignored'
        | 'accepted'
        | 'rejected'
        | 'snoozed'
        | 'unknown'
      metadata?: Record<string, unknown>
    }
  ): Promise<void> {
    const parent = this.getTaskParent(task)
    await activityEventService.emitObjectLifecycleEventBestEffort(
      {
        eventType: input.eventType,
        tenantId: task.tenant_id,
        workspaceId: task.tenant_id,
        userId: context.actorType === 'user' ? context.actorId : null,
        hatId: task.hat_id,
        actorType: this.toActivityActorType(recordedAuthor(context.actorType, context.actorId).actorType),
        objectType: 'task',
        objectId: task.id,
        objectTitle: task.title,
        parentObjectType: parent.type,
        parentObjectId: parent.id,
        action: input.action,
        result: input.result ?? 'success',
        metadata: {
          source: context.source,
          trace_id: context.traceId,
          status: task.status,
          priority: task.priority,
          board_id: task.board_id,
          goal_id: task.goal_id,
          initiative_id: task.initiative_id,
          due_date: task.due_date?.toISOString() ?? null,
          assignee_user_profile_id: task.assignee_user_profile_id,
          assigned_agent_id: task.assigned_agent_id,
          ...input.metadata,
        },
      },
      executor
    )
  }

  private async getCommentStats(taskIds: string[]): Promise<Map<string, number>> {
    if (!taskIds.length) {
      return new Map()
    }

    const rows = await this.db
      .selectFrom('task_comment')
      .select(['task_id', (eb) => eb.fn.count<number>('id').as('total')])
      .where('task_id', 'in', taskIds)
      .where('deleted_at', 'is', null)
      .groupBy('task_id')
      .execute()

    return new Map(rows.map((row) => [row.task_id, Number(row.total ?? 0)]))
  }

  private async getTaskAiActivityStats(
    taskIds: string[],
    tenantId: string
  ): Promise<Map<string, boolean>> {
    if (!taskIds.length || !tenantId) {
      return new Map()
    }

    const rows = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listTaskStatusSessionsPage(agentSessionRepository.agentSessionScope(tenantId, this.db), taskIds, { after }); rows.push(...page.rows); after = page.next } while (after); return rows })()

    const seen = new Set<string>()
    const activeTaskIds = new Set<string>()

    for (const row of rows as Array<{ task_id: string; status: string }>) {
      if (seen.has(row.task_id)) continue
      seen.add(row.task_id)

      const isActive =
        row.status !== 'completed' &&
        row.status !== 'failed' &&
        row.status !== 'cancelled' &&
        row.status !== 'paused' &&
        row.status !== 'escalated'

      if (isActive) {
        activeTaskIds.add(row.task_id)
      }
    }

    return new Map(taskIds.map((taskId) => [taskId, activeTaskIds.has(taskId)]))
  }

  private async getTaskCreatorMeta(taskIds: string[]): Promise<
    Map<
      string,
      {
        type: 'user' | 'agent' | 'system' | null
        label: string | null
        avatarUrl: string | null
        subtitle: string | null
      }
    >
  > {
    if (!taskIds.length) {
      return new Map()
    }

    const rows = await (this.db as any)
      .selectFrom('task as task')
      .leftJoin('user_profiles as profile', 'profile.id', 'task.created_by_user_profile_id')
      .leftJoin('agent as agent', 'agent.id', 'task.created_by_agent_id')
      .leftJoin('agent_user_override as override', 'override.agent_id', 'agent.id')
      .select([
        'task.id as task_id',
        'task.created_by_user_profile_id',
        'task.created_by_agent_id',
        'profile.display_name as profile_display_name',
        'profile.full_name as profile_full_name',
        'profile.email as profile_email',
        'profile.avatar_url as profile_avatar_url',
        'agent.name as agent_name',
        'agent.display_name as agent_display_name',
        'agent.role as agent_role',
        'agent.role_name as agent_role_name',
        'agent.avatar_url as agent_avatar_url',
        'override.avatar_override as override_avatar_url',
      ])
      .where('task.id', 'in', taskIds)
      .execute()

    return new Map(
      rows.map((row: any) => [
        row.task_id,
        row.created_by_user_profile_id
          ? {
              type: 'user' as const,
              label:
                row.profile_full_name || row.profile_display_name || row.profile_email || 'User',
              avatarUrl: row.profile_avatar_url || null,
              subtitle: 'Owner',
            }
          : row.created_by_agent_id
            ? {
                type: 'agent' as const,
                label:
                  row.agent_display_name ||
                  row.agent_name ||
                  row.agent_role_name ||
                  row.agent_role ||
                  'AI Employee',
                avatarUrl: row.override_avatar_url || row.agent_avatar_url || null,
                subtitle: row.agent_role_name || row.agent_role || 'AI Employee',
              }
            : {
                type: 'system' as const,
                label: 'System',
                avatarUrl: null,
                subtitle: 'System',
              },
      ])
    )
  }

  /**
   * Create a new task
   */
  async create(input: CreateTaskInput, actorContext?: RequestActorContext): Promise<Task> {
    const result = await this.taskPhase('task_transaction', 'tasks.create', actorContext, () =>
      this.db.transaction().execute((trx) => this.createWithinTransaction(trx, input, actorContext)))
    if (result.created) {
      await this.afterTaskCreateCommitted(result.id, input.tenantId, actorContext)
    }
    const task = await this.getTaskForTenant(result.id, input.tenantId)
    if (!task) {
      throw new OperationError('Created task not found for tenant', 'NOT_FOUND', 404)
    }
    return task
  }

  /**
   * Create a personal todo for an authenticated tenant user from a caller-owned transaction.
   * The profile assignee is resolved here from the user UUID, so callers cannot choose an
   * assignee or create an unassigned task when the user has no profile in this tenant.
   */
  async createAssignedToUserWithinTransaction(
    trx: Transaction<Database>,
    input: Pick<CreateTaskInput, 'tenantId' | 'title' | 'description'>,
    authenticatedUserId: string,
    actorContext: RequestActorContext
  ): Promise<{ id: string; created: boolean }> {
    if (
      actorContext.actorType !== 'user' ||
      actorContext.actorId !== authenticatedUserId ||
      (actorContext.tenantId != null && actorContext.tenantId !== input.tenantId)
    ) {
      throw new OperationError(
        'Authenticated task actor does not match the request',
        'POLICY_VIOLATION',
        403
      )
    }

    const assigneeUserProfileId = await this.getUserProfileIdForUserId(
      trx,
      authenticatedUserId,
      input.tenantId
    )
    return this.createWithinTransaction(
      trx,
      {
        tenantId: input.tenantId,
        title: input.title,
        ...(input.description === undefined ? {} : { description: input.description }),
        status: 'todo',
        assigneeUserProfileId,
      },
      actorContext
    )
  }

  /** Resolve an explicit tenant recipient without substituting a default or impersonating it. */
  async resolveCaptureHandoverRecipient(
    trx: Transaction<Database>,
    tenantId: string,
    recipient: { kind: 'person' | 'agent'; id: string }
  ): Promise<{ kind: 'person' | 'agent'; id: string; label: string }> {
    if (recipient.kind === 'agent') {
      const agent = await trx
        .selectFrom('agent')
        .select(['id', 'display_name', 'name'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', recipient.id)
        .where('status', '=', 'active')
        .forShare()
        .executeTakeFirst()
      if (!agent) {
        throw new OperationError(
          'The selected AI colleague is unavailable.',
          'CAPTURE_RECIPIENT_UNAVAILABLE',
          409,
          { reason: 'agent_not_active_in_tenant' }
        )
      }
      return { kind: 'agent', id: agent.id, label: agent.display_name || agent.name }
    }
    const profile = await trx
      .selectFrom('user_profiles' as any)
      .select(['id', 'full_name', 'display_name', 'email', 'user_id'])
      .where('tenant_id', '=', tenantId as any)
      .where('id', '=', recipient.id as any)
      .where('is_active', '=', true as any)
      .forShare()
      .executeTakeFirst()
    if (!profile?.user_id) {
      throw new OperationError(
        'The selected person has no assignable user profile in this workspace.',
        'CAPTURE_RECIPIENT_UNAVAILABLE',
        409,
        { reason: 'person_not_assignable_in_tenant' }
      )
    }
    return {
      kind: 'person',
      id: profile.id as string,
      label: (profile.full_name || profile.display_name || profile.email) as string,
    }
  }

  /** The authenticated owner accepts a task for the explicit recipient; actor authority is unchanged. */
  async createCaptureHandoverWithinTransaction(
    trx: Transaction<Database>,
    input: Pick<CreateTaskInput, 'tenantId' | 'title' | 'description' | 'projectId'>,
    recipient: { kind: 'person' | 'agent'; id: string },
    actorContext: RequestActorContext,
    origin: { captureId: string; requestId: string }
  ): Promise<{
    id: string
    created: boolean
    recipient: { kind: 'person' | 'agent'; id: string; label: string }
  }> {
    const resolved = await this.resolveCaptureHandoverRecipient(trx, input.tenantId, recipient)
    if (input.projectId) {
      const project = await trx
        .selectFrom('project')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.projectId)
        .forShare()
        .executeTakeFirst()
      if (!project)
        throw new OperationError(
          'Selected project is unavailable.',
          'CAPTURE_PROJECT_UNAVAILABLE',
          409
        )
    }
    const result = await this.createWithinTransaction(
      trx,
      {
        ...input,
        status: 'todo',
        ...(resolved.kind === 'agent'
          ? { assignedAgentId: resolved.id, aiAssignmentMode: 'explicit' as const }
          : { assigneeUserProfileId: resolved.id }),
      },
      actorContext,
      {
        workCaptureHandover: {
          capture_id: origin.captureId,
          request_id: origin.requestId,
          touched: false,
        },
      }
    )
    return { ...result, recipient: resolved }
  }

  private async validateMilestone(
    trx: Transaction<Database>,
    input: { tenantId: string; boardId: string | null; initiativeId: string | null; milestoneId: string }
  ): Promise<void> {
    const milestone = await trx
      .selectFrom('initiative_deliverable')
      .select('initiative_id')
      .where('id', '=', input.milestoneId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst()
    if (!milestone) {
      throw new OperationError('Milestone not found', 'TASK_MILESTONE_NOT_FOUND', 404)
    }
    const board = input.boardId === null ? null : await trx
      .selectFrom('task_board')
      .select('initiative_id')
      .where('id', '=', input.boardId)
      .where('tenant_id', '=', input.tenantId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    const initiativeId = input.boardId === null ? input.initiativeId : board?.initiative_id
    if (milestone.initiative_id !== initiativeId) {
      throw new OperationError('Milestone does not belong to this project', 'TASK_MILESTONE_INVALID', 400)
    }
  }

  /**
   * The transactional half of {@link create}, for a caller that already owns the transaction.
   *
   * Every canonical database write remains in this method. A caller MUST invoke
   * {@link afterTaskCreateCommitted} after its transaction commits when `created` is true, and
   * must not invoke it when the transaction rolls back. An origin proposal is the serialization
   * owner for proposal-backed Task creation, so every canonical caller converges on one Task.
   */
  async createWithinTransaction(
    trx: Transaction<Database>,
    input: CreateTaskInput,
    actorContext?: RequestActorContext,
    options: {
      taskId?: string
      workCaptureHandover?: { capture_id: string; request_id: string; touched: false }
    } = {}
  ): Promise<{ id: string; created: boolean }> {
    if (
      options.taskId !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        options.taskId
      )
    ) {
      throw new OperationError('Preallocated Task id must be a UUID', 'VALIDATION_ERROR', 400)
    }
    const now = new Date()
    const taskId = options.taskId ?? crypto.randomUUID()
    const context = resolveMutationContext(input.tenantId, actorContext)

    if (input.originProposalId) {
      const origin = await trx
        .selectFrom('ai_proposal')
        .select('id')
        .where('id', '=', input.originProposalId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'accepted')
        .forUpdate()
        .executeTakeFirst()
      if (!origin) {
        throw new OperationError(
          'Accepted origin proposal not found for tenant',
          'POLICY_VIOLATION',
          403
        )
      }

      const existingTasks = await trx
        .selectFrom('task')
        .select(['id', 'deleted_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('origin_proposal_id', '=', input.originProposalId)
        .limit(2)
        .execute()
      if (existingTasks.length > 1) {
        throw new OperationError('Multiple Tasks have the same origin proposal', 'CONFLICT', 409)
      }
      const existingTask = existingTasks[0]
      if (existingTask?.deleted_at) {
        throw new OperationError('Origin proposal Task has been archived', 'CONFLICT', 409)
      }
      if (existingTask) {
        return { id: existingTask.id, created: false }
      }
    }

    let parentTask: TaskRow | null = null
    if (input.parentTaskId) {
      const loadedParent = await trx
        .selectFrom('task')
        .selectAll()
        .where('id', '=', input.parentTaskId)
        .where('tenant_id', '=', input.tenantId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()

      if (!loadedParent) {
        throw new OperationError('Parent task not found for tenant', 'NOT_FOUND', 404)
      }
      if ((loadedParent as unknown as TaskRow).parent_task_id) {
        throw new OperationError(
          'Child tasks cannot have child tasks in this version',
          'VALIDATION_ERROR',
          400
        )
      }
      parentTask = loadedParent as unknown as TaskRow
    }

    let resolvedHatId: string
    let resolvedBoardId: string | null = input.boardId ?? parentTask?.board_id ?? null
    let resolvedProjectId: string | null = input.projectId || parentTask?.project_id || null
    let resolvedInitiativeId: string | null =
      input.initiativeId || parentTask?.initiative_id || null
    let resolvedGoalId: string | null = input.goalId ?? parentTask?.goal_id ?? null
    const assigneeColumn = await this.getTaskAssigneeColumn(trx)
    let createdByUserProfileId: string | null = null
    let createdByAgentId: string | null = null
    if (input.assigneeUserProfileId && input.assignedAgentId) {
      throw new OperationError(
        'Task assignee can be either a user or an AI employee, not both',
        'VALIDATION_ERROR',
        400
      )
    }
    if (resolvedBoardId) {
      const boardContext = await taskBoardService.getTaskContextForBoard(
        trx,
        resolvedBoardId,
        input.tenantId
      )
      resolvedProjectId = boardContext.projectId
      resolvedInitiativeId = input.initiativeId ?? boardContext.initiativeId
      resolvedGoalId = boardContext.goalId
      resolvedHatId = boardContext.hatId
    } else if (resolvedInitiativeId) {
      const initiativeHatId = await getInitiativeHatId(trx, resolvedInitiativeId, input.tenantId)
      resolvedHatId = initiativeHatId || (await getOrCreateUnassignedHatId(trx, input.tenantId))
      if (resolvedProjectId) {
        const projectHatId = await getProjectHatId(trx, resolvedProjectId, input.tenantId)
        if (projectHatId && projectHatId !== initiativeHatId) {
          throw new OperationError(
            'project_id and initiative_id belong to different hats',
            'VALIDATION_ERROR',
            400
          )
        }
      }
    } else if (resolvedProjectId) {
      const projectHatId = await getProjectHatId(trx, resolvedProjectId, input.tenantId)
      resolvedHatId = projectHatId || (await getOrCreateUnassignedHatId(trx, input.tenantId))
    } else if (input.hatId) {
      await assertHatBelongsToTenant(trx, input.hatId, input.tenantId)
      resolvedHatId = input.hatId
    } else if (parentTask?.hat_id) {
      resolvedHatId = parentTask.hat_id
    } else {
      resolvedHatId = await getOrCreateUnassignedHatId(trx, input.tenantId)
    }

    if (input.milestoneId != null) {
      await this.validateMilestone(trx, {
        tenantId: input.tenantId,
        boardId: resolvedBoardId,
        initiativeId: resolvedInitiativeId,
        milestoneId: input.milestoneId,
      })
    }

    const isOrder = await followsOrderRules(trx, input.tenantId, resolvedInitiativeId)
    // A proposal waits in the inbox column until a person decides; it is not open work yet.
    const author = recordedAuthor(context.actorType, context.actorId)
    const proposed = isOrder && await onlyProposes(trx, input.tenantId, resolvedInitiativeId, author)
    const toInbox = isOrder && (input.order?.toInbox === true || proposed)
    // Another member cannot choose the column either; an employee keeps the one he names, still as a proposal.
    if (proposed && author.actorType !== 'ai_employee') input = { ...input, statusId: undefined, status: undefined }
    const inboxStatus = toInbox && input.statusId === undefined && input.status === undefined
      ? await boardTaskStatusService.findByGroup(trx, {
          tenantId: input.tenantId, boardId: resolvedBoardId, group: 'inbox',
        })
      : null
    const namedStatus = await boardTaskStatusService.resolve(trx, {
      tenantId: input.tenantId,
      boardId: resolvedBoardId,
      statusId: input.statusId ?? inboxStatus?.id,
      status: input.status,
      useDefault: true,
    })
    const workflowStatus = namedStatus?.legacy_status ?? input.status ?? 'todo'
    const waitingReason = namedStatus?.status_group === 'waiting'
      ? requireWaitingReason(input.waitingReason)
      : input.waitingReason?.trim() || null

    const newTask: Record<string, unknown> = {
      id: taskId,
      parent_task_id: parentTask?.id ?? null,
      company_id: input.companyId || null,
      board_id: resolvedBoardId,
      milestone_id: input.milestoneId ?? null,
      goal_id: resolvedGoalId,
      assignee_user_profile_id: input.assigneeUserProfileId || null,
      assigned_agent_id: input.assignedAgentId || null,
      ai_assignment_mode: input.aiAssignmentMode ?? 'explicit',
      ai_routing_keys: this.validateAiRoutingKeys(input.aiRoutingKeys ?? []),
      // Assignment provenance is owned by this server-side mutation path, never the caller.
      ai_assignment_source: 'explicit',
      project_id: resolvedProjectId,
      initiative_id: resolvedInitiativeId,
      hat_id: resolvedHatId,
      origin_proposal_id: input.originProposalId ?? null,
      agent_loop_version:
        input.agentLoopVersion ||
        parentTask?.agent_loop_version ||
        getDefaultNewTaskAgentLoopVersionId(),
      title: input.title,
      description: input.description || null,
      status: workflowStatus,
      status_id: namedStatus?.id ?? null,
      waiting_reason: waitingReason,
      blocked_reason: input.blockedReason ?? null,
      control_state: 'active',
      paused_at: null,
      stopped_at: null,
      start_date: input.startDate ?? null,
      effort_minutes: input.effortMinutes ?? null,
      due_date: input.dueDate || null,
      priority: input.priority || 'medium',
      completed_at: workflowStatus === 'done' ? now : null,
      tenant_id: input.tenantId,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    }

    if (isOrder) Object.assign(newTask, await orderFieldColumns(trx, input.tenantId, input.order ?? {}))

    if (newTask.ai_assignment_mode === 'team_queue') {
      if (input.assigneeUserProfileId || input.assignedAgentId) {
        throw new OperationError(
          'A team-queue Task must be unassigned when it is published',
          'VALIDATION_ERROR',
          400
        )
      }
      await this.assertActiveTeamRoutingKeys(
        trx,
        input.tenantId,
        newTask.ai_routing_keys as string[]
      )
    } else if ((newTask.ai_routing_keys as string[]).length > 0) {
      throw new OperationError(
        'AI routing keys require team-queue assignment mode',
        'VALIDATION_ERROR',
        400
      )
    }
    newTask[assigneeColumn] = input.contactId || null

    if (author.actorType === 'user' && author.actorId) {
      try {
        createdByUserProfileId = await this.getUserProfileIdForUserId(
          trx as any,
          author.actorId,
          input.tenantId
        )
      } catch (error) {
        if (
          error instanceof OperationError &&
          error.code === 'NOT_FOUND' &&
          error.message === 'User profile not found for tenant'
        ) {
          createdByUserProfileId = null
        } else {
          throw error
        }
      }
    } else if (author.actorType === 'ai_employee' && author.actorId) {
      await this.assertAgentBelongsToTenant(trx, author.actorId, input.tenantId)
      createdByAgentId = author.actorId
    }

    newTask.created_by_user_profile_id = createdByUserProfileId
    newTask.created_by_agent_id = createdByAgentId

    if (input.assigneeUserProfileId) {
      await this.assertUserProfileBelongsToTenant(
        trx as any,
        input.assigneeUserProfileId,
        input.tenantId
      )
    }
    if (input.assignedAgentId) {
      const { external } = await this.assertAgentBelongsToTenant(trx, input.assignedAgentId, input.tenantId)
      if (external) newTask.agent_loop_version = EXTERNAL_LOOP_VERSION
    }
    if (input.companyId) {
      await this.assertCompanyBelongsToTenant(trx, input.companyId, input.tenantId)
    }

    const created = await trx
      .insertInto('task')
      .values({
        ...newTask,
        ...taskCreationReviewFields(createdByAgentId, input.origin, input.explicitOrigin, toInbox),
        ...(options.workCaptureHandover
          ? { work_capture_handover: sql`${JSON.stringify(options.workCaptureHandover)}::jsonb` }
          : {}),
      } as any)
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => { throw readableRefusal(error) })

    await boardMembershipService.syncTaskMemberships(trx, created as unknown as TaskRow)

    await this.recordTaskTimelineEvent(trx, created as unknown as TaskRow, 'task.created')
    await this.emitTaskActivityEvent(trx, context, created as unknown as TaskRow, {
      eventType: 'task.created',
      action: 'created',
      metadata: {
        status_after: created.status,
        priority: created.priority,
        source: context.source,
      },
    })
    if (created.status === 'done') {
      await this.recordTaskTimelineEvent(trx, created as unknown as TaskRow, 'task.completed')
      await this.emitTaskActivityEvent(trx, context, created as unknown as TaskRow, {
        eventType: 'task.completed',
        action: 'completed',
        metadata: {
          status_after: created.status,
          completed_via: context.source,
        },
      })
    }

    await auditLogService.logMutation(trx, context, {
      action: 'create',
      entityType: 'task',
      entityId: created.id,
      revisions: [
        {
          tableName: 'task',
          recordPk: created.id,
          op: 'I',
          after: created as unknown as Record<string, unknown>,
        },
      ],
    })

    if (isOrder && (input.order?.acceptorAgentId || input.order?.ownerReleaseRequired != null)) {
      await assertOwnersChoiceKept(trx, input.tenantId, created.id, actorContext, {
        ...OWNERS_DEFAULT, projectId: created.initiative_id,
      })
    }

    return { id: created.id, created: true }
  }

  /**
   * Runs the commit-dependent half of {@link create}. Call it only after the transaction that ran
   * {@link createWithinTransaction} committed, and only for a newly created Task.
   */
  async afterTaskCreateCommitted(
    taskId: string, tenantId: string, actorContext?: RequestActorContext
  ): Promise<void> {
    // Post-commit registration, knowledge refresh and realtime use native source
    // fields only. Leave statistics/creator hydration to the response readers.
    const task = await this.getByIdForTenant(taskId, tenantId)
    if (!task) {
      throw new OperationError('Created task not found for tenant', 'NOT_FOUND', 404)
    }
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: task.tenant_id,
        entityType: 'task',
        entityId: task.id,
        source: 'task_service.create',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue task create refresh', error)
      )
    publishTaskRealtimeEvent({
      tenantId: task.tenant_id,
      taskId: task.id,
      kind: 'task.created',
      source: 'task_service.create',
    })
    await this.taskPhase('postcommit_register_task', 'tasks.create', actorContext, () =>
      preparedObjectRegistrationService.registerTask(task))
    if (task.assigned_agent_id) {
      // The receipt and Task committed together. This sealed handover uses the same trigger and
      // queue identity as heartbeat; a failed postcommit wake retains that existing fallback.
      void import('../ai-employees/agentTrigger')
        .then(async ({ dispatchCommittedWorkCaptureHandover, dispatchCommittedHumanTask }) => {
          const handover = await dispatchCommittedWorkCaptureHandover({ tenantId, taskId }, this.db)
          if (handover === null) {
            await dispatchCommittedHumanTask({ tenantId, taskId }, this.db)
              .catch(() => console.error('[TaskService]', { event: 'human_task_immediate_dispatch_failed' }))
          }
        })
        .catch(() => console.error('[TaskService]', { event: 'handover_immediate_dispatch_failed' }))
    }
  }

  async cloneTask(id: string, tenantId: string, actorContext?: RequestActorContext): Promise<Task> {
    const source = await this.getByIdForTenant(id, tenantId)
    if (!source) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }

    const sourceSubtasks = await getDatabase()
      .selectFrom('task_subtask')
      .selectAll()
      .where('task_id', '=', id)
      .where('tenant_id', '=', tenantId)
      .orderBy(sql`case when due_date is null then 1 else 0 end`, 'asc')
      .orderBy('due_date', 'asc')
      .orderBy('sort_order', 'asc')
      .orderBy('created_at', 'asc')
      .execute()

    const context = resolveMutationContext(tenantId, actorContext)
    const clonedTaskId = crypto.randomUUID()
    const now = new Date()

    await getDatabase()
      .transaction()
      .execute(async (trx) => {
        const assigneeColumn = await this.getTaskAssigneeColumn(trx)
        let createdByUserProfileId: string | null = null
        let createdByAgentId: string | null = null

        const author = recordedAuthor(context.actorType, context.actorId)
        if (author.actorType === 'user' && author.actorId) {
          try {
            createdByUserProfileId = await this.getUserProfileIdForUserId(
              trx as any,
              author.actorId,
              tenantId
            )
          } catch (error) {
            if (
              error instanceof OperationError &&
              error.code === 'NOT_FOUND' &&
              error.message === 'User profile not found for tenant'
            ) {
              createdByUserProfileId = null
            } else {
              throw error
            }
          }
        } else if (author.actorType === 'ai_employee' && author.actorId) {
          await this.assertAgentBelongsToTenant(trx, author.actorId, tenantId)
          createdByAgentId = author.actorId
        }

        // A copy of a closed order is new work: it has no result yet.
        // Of anybody but the owner it is a proposal, like every other order.
        const proposed = source.order_no != null && author.actorType !== 'ai_employee'
          && await onlyProposes(trx, tenantId, source.initiative_id, author)
        const inbox = proposed
          ? await boardTaskStatusService.findByGroup(trx, { tenantId, boardId: source.board_id, group: 'inbox' }) : null
        const reopened = inbox ?? (source.order_no != null && (['done', 'cancelled'].includes(source.status) || proposed)
          ? await boardTaskStatusService.resolve(trx, { tenantId, boardId: source.board_id, status: 'todo' })
          : undefined)
        const newTask: Record<string, unknown> = {
          id: clonedTaskId,
          parent_task_id: source.parent_task_id,
          company_id: source.company_id,
          board_id: source.board_id,
          goal_id: source.goal_id,
          assignee_user_profile_id: source.assignee_user_profile_id,
          assigned_agent_id: source.assigned_agent_id,
          project_id: source.project_id,
          initiative_id: source.initiative_id,
          hat_id: source.hat_id,
          // A clone is a new Task, never another execution of its source proposal.
          origin_proposal_id: null,
          agent_loop_version: source.agent_loop_version,
          title: source.title,
          description: source.description,
          status: reopened === undefined ? source.status : inbox?.legacy_status ?? 'todo',
          status_id: reopened === undefined ? (source.status_id ?? null) : (reopened?.id ?? null),
          ...(source.order_no != null
            ? {
                milestone_id: source.milestone_id ?? null,
                work_topic_id: (source as unknown as { work_topic_id: string | null }).work_topic_id,
                why: (source as unknown as { why: string | null }).why,
                how: (source as unknown as { how: string | null }).how,
              }
            : {}),
          waiting_reason: source.waiting_reason ?? null,
          blocked_reason: source.blocked_reason ?? null,
          control_state: 'active',
          paused_at: null,
          stopped_at: null,
          start_date: source.start_date,
          effort_minutes: source.effort_minutes,
          due_date: source.due_date,
          priority: source.priority,
          completed_at: reopened === undefined ? source.completed_at : null,
          tenant_id: tenantId,
          created_by_user_profile_id: createdByUserProfileId,
          created_by_agent_id: createdByAgentId,
          ...taskCreationReviewFields(createdByAgentId, undefined, undefined, proposed),
          created_at: now,
          updated_at: now,
          deleted_at: null,
        }
        newTask[assigneeColumn] = this.getTaskContactId(source)

        const created = await trx
          .insertInto('task')
          .values(newTask as any)
          .returningAll()
          .executeTakeFirstOrThrow()

        // A clone derives only intrinsic legacy-primary and scope origins. Explicit
        // origins belong to the source Task and are intentionally never copied.
        await boardMembershipService.syncTaskMemberships(trx, created as unknown as TaskRow)

        const clonedSubtasks: TaskSubtaskRow[] = []
        if (sourceSubtasks.length > 0) {
          for (const subtask of sourceSubtasks) {
            const clonedSubtask = {
              id: crypto.randomUUID(),
              task_id: created.id,
              tenant_id: tenantId,
              title: subtask.title,
              completed: subtask.completed,
              status: subtask.status,
              control_state: 'active',
              paused_at: null,
              stopped_at: null,
              blocked_reason: subtask.blocked_reason,
              sort_order: subtask.sort_order,
              assignee_user_profile_id: subtask.assignee_user_profile_id,
              due_date: subtask.due_date,
              started_at: subtask.started_at,
              completed_at: subtask.completed_at,
              created_at: now,
              updated_at: now,
            }
            clonedSubtasks.push(clonedSubtask)
          }

          await trx
            .insertInto('task_subtask')
            .values(clonedSubtasks as any)
            .execute()
        }

        await this.recordTaskTimelineEvent(trx, created as unknown as TaskRow, 'task.created')
        if (created.status === 'done') {
          await this.recordTaskTimelineEvent(trx, created as unknown as TaskRow, 'task.completed')
        }

        await auditLogService.logMutation(trx, context, {
          action: 'create',
          entityType: 'task',
          entityId: created.id,
          revisions: [
            {
              tableName: 'task',
              recordPk: created.id,
              op: 'I',
              after: created as unknown as Record<string, unknown>,
            },
            ...clonedSubtasks.map((subtask) => ({
              tableName: 'task_subtask',
              recordPk: subtask.id,
              op: 'I',
              after: subtask as unknown as Record<string, unknown>,
            })),
          ],
        })
      })

    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId,
        entityType: 'task',
        entityId: clonedTaskId,
        source: 'task_service.clone',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue task clone refresh', error)
      )

    const clonedTask = await this.getTaskForTenant(clonedTaskId, tenantId)
    if (!clonedTask) {
      throw new OperationError('Cloned task not found', 'NOT_FOUND', 404)
    }
    publishTaskRealtimeEvent({
      tenantId,
      taskId: clonedTask.id,
      kind: 'task.created',
      source: 'task_service.clone',
    })
    await preparedObjectRegistrationService.registerTask(clonedTask)

    return clonedTask
  }

  /**
   * Get task by ID
   */
  async getById(id: string): Promise<TaskRow | null> {
    const result = await getDatabase()
      .selectFrom('task')
      .selectAll()
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .limit(1)
      .execute()

    return result[0] || null
  }

  /**
   * Get task by ID scoped to tenant
   */
  async getByIdForTenant(
    id: string,
    tenantId: string,
    options: { includeDeleted?: boolean } = {}
  ): Promise<TaskRow | null> {
    let query = this.db
      .selectFrom('task')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
    if (!options.includeDeleted) query = query.where('deleted_at', 'is', null)
    const result = await query.limit(1).execute()

    return result[0] || null
  }

  private tasksWithStatus() {
    return this.db.selectFrom('task')
      .leftJoin('task_board_status as board_status', (join) => join
        .onRef('board_status.tenant_id', '=', 'task.tenant_id')
        .onRef('board_status.board_id', '=', 'task.board_id')
        .onRef('board_status.id', '=', 'task.status_id'))
      .selectAll('task')
      .select([taskStatusGroupSql.as('status_group'), taskStatusLabelSql.as('status_label')])
      .select(sql<string[]>`array(
        select task_tag.tag_id from task_tag
        where task_tag.tenant_id = task.tenant_id and task_tag.task_id = task.id
        order by task_tag.tag_id
      )`.as('tag_ids'))
  }

  async getTaskForTenant(
    id: string,
    tenantId: string,
    options: { includeDeleted?: boolean } = {}
  ): Promise<Task | null> {
    let query = this.tasksWithStatus().where('task.id', '=', id).where('task.tenant_id', '=', tenantId)
    if (!options.includeDeleted) query = query.where('task.deleted_at', 'is', null)
    const row = await query.executeTakeFirst()
    if (!row) return null
    const [subtaskStats, childTaskStats, commentStats, creatorMeta] = await Promise.all([
      this.getSubtaskStats([id]),
      this.getChildTaskStats([id]),
      this.getCommentStats([id]),
      this.getTaskCreatorMeta([id]),
    ])
    return this.mapTaskToResponse(
      row,
      subtaskStats.get(id),
      childTaskStats.get(id) ?? 0,
      commentStats.get(id),
      creatorMeta.get(id)
    )
  }

  /**
   * List all tasks for a tenant
   */
  async list(filters: TaskFilters): Promise<Task[]> {
    let query = this.tasksWithStatus()
      .where('task.tenant_id', '=', filters.tenantId)
      .where('task.deleted_at', 'is', null)

    // Apply filters
    if (filters.status) {
      query = query.where('task.status', '=', filters.status)
    }

    if (filters.boardId) {
      query = boardMembershipService.usesMembershipReads
        ? query.where(
            sql<boolean>`exists (
              select 1
              from board_membership membership
              inner join object_ref ref
                on ref.id = membership.object_ref_id
               and ref.tenant_id = membership.tenant_id
              where membership.tenant_id = task.tenant_id
                and membership.board_id = ${filters.boardId}::uuid
                and membership.is_active = true
                and ref.object_type = 'task'
                and ref.object_id = task.id
                and ref.deleted_at is null
            )`
          )
        : query.where('task.board_id', '=', filters.boardId)
    } else if (filters.withoutBoard) {
      query = boardMembershipService.usesMembershipReads
        ? query.where(
            sql<boolean>`not exists (
              select 1
              from board_membership membership
              inner join object_ref ref
                on ref.id = membership.object_ref_id
               and ref.tenant_id = membership.tenant_id
              where membership.tenant_id = task.tenant_id
                and membership.is_active = true
                and ref.object_type = 'task'
                and ref.object_id = task.id
                and ref.deleted_at is null
            )`
          )
        : query.where('task.board_id', 'is', null)
    }

    if (filters.parentTaskId) {
      query = query.where('task.parent_task_id', '=', filters.parentTaskId)
    }

    if (filters.projectId) {
      query = query.where('task.project_id', '=', filters.projectId)
    }

    if (filters.initiativeId) {
      query = query.where('task.initiative_id', '=', filters.initiativeId)
    } else {
      query = query.where(taskCategoryPredicate('task'))
      if (!filters.boardId) query = query.where(notInProjectInbox('task'))
    }

    if (filters.contactId) {
      const assigneeColumn = await this.getTaskAssigneeColumn()
      query = query.where(assigneeColumn as any, '=', filters.contactId)
    }

    if (filters.priority) {
      query = query.where('task.priority', '=', filters.priority)
    }

    if (filters.search) {
      query = query.where((eb) =>
        eb('title', 'ilike', `%${filters.search}%`).or(
          'description',
          'ilike',
          `%${filters.search}%`
        )
      )
    }

    const tasks = await query.orderBy('task.created_at', 'desc').execute()

    return this.mapTasksToResponse(tasks as TaskRow[])
  }

  async listChildTasks(taskId: string, tenantId: string): Promise<Task[]> {
    const parent = await this.getByIdForTenant(taskId, tenantId)
    if (!parent) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }

    return this.list({
      tenantId,
      parentTaskId: taskId,
    })
  }

  /**
   * Update a task
   */
  async update(
    id: string,
    input: UpdateTaskInput,
    actorContext: RequestActorContext | undefined,
    tenantId: string
  ): Promise<Task> {
    const statusOnly = isTaskStatusOnlyUpdate(input)
    const statusTelemetryContext = statusOnly ? actorContext : undefined
    const { task, previousStatus, previousAssignedAgentId } = await this.taskPhase(
      'task_transaction', 'tasks.move_status', statusTelemetryContext, () =>
        this.db.transaction().execute((trx) =>
          this.updateWithinTransaction(trx, id, input, actorContext, tenantId)))
    await this.afterTaskUpdateCommitted(task, previousStatus, actorContext, undefined, statusTelemetryContext)
    if (
      actorContext?.actorType === 'user' &&
      task.assigned_agent_id &&
      task.assigned_agent_id !== previousAssignedAgentId
    ) {
      void import('../ai-employees/agentTrigger')
        .then(({ dispatchCommittedHumanTask }) =>
          dispatchCommittedHumanTask({ tenantId, taskId: task.id }, this.db))
        .catch(() => console.error('[TaskService]', { event: 'human_task_immediate_dispatch_failed' }))
    }
    return task
  }

  async review(
    id: string,
    action: TaskReviewAction,
    actorContext: RequestActorContext,
    tenantId: string
  ): Promise<{ task: Task; changed: boolean }> {
    if (actorContext.actorType !== 'user') {
      throw new OperationError('Only a human can review a task', 'TASK_REVIEW_FORBIDDEN', 403)
    }

    const result = await this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('task')
        .select([
          'board_id', 'status', 'status_id', 'waiting_reason', 'closed_reason',
          'area_id', 'category_id', 'order_no', 'work_topic_id', 'milestone_id',
          'review_state', 'review_undo', 'outcome',
          sql<string | null>`completed_at::text`.as('completed_at'),
        ])
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!current) throw new OperationError('Task not found', 'NOT_FOUND', 404)

      const input: UpdateTaskInput = {}
      let write: TaskReviewWrite
      if (action.action === 'restore') {
        const previous = current.review_undo
        if (!previous) return null
        write = { review_state: 'not_reviewed', review_undo: null }
        if (previous.action !== 'accept') {
          input.boardId = previous.board_id
          if (previous.action === 'move' && previous.work_topic_id !== undefined) {
            input.order = { workTopicId: previous.work_topic_id }
            input.milestoneId = previous.milestone_id
          }
          if (previous.action === 'move') {
            // Catalog entries deleted since the move are cleared by the same rule as live links.
            if (previous.area_id !== undefined) {
              input.areaId = await boardTaxonomyService.findTaskReference(
                trx, tenantId, previous.board_id, 'areas', previous.area_id
              )
            }
            if (previous.category_id !== undefined) {
              input.categoryId = await boardTaxonomyService.findTaskReference(
                trx, tenantId, previous.board_id, 'categories', previous.category_id
              )
            }
          }
          input.status = previous.status
          input.statusId = previous.status_id ?? undefined
          input.waitingReason = previous.waiting_reason
          write.waiting_reason = previous.waiting_reason
          // The normal status write adjusts completion fields. Undoing a placement
          // change must preserve them, while undoing dismissal restores their prior values.
          const completedAt = previous.action === 'dismiss' ? previous.completed_at : current.completed_at
          write.completed_at = sql<Date | null>`${completedAt}::timestamptz`
          write.closed_reason = previous.action === 'dismiss' ? previous.closed_reason : current.closed_reason
        }
      } else {
        if (current.review_state !== 'not_reviewed') return null
        write = { review_state: 'reviewed', review_undo: { action: 'accept' } }
        const previousPlacement = {
          board_id: current.board_id,
          status: current.status as TaskWorkflowStatusKey,
          status_id: current.status_id,
          waiting_reason: current.waiting_reason,
        }
        if (action.action === 'accept' && current.order_no != null) {
          // An accepted proposal becomes open work, whatever state it was written with; "restore" puts it back as it was.
          // One that was withdrawn has its result and keeps it.
          if (current.outcome == null && current.status !== 'todo') input.status = 'todo'
          if (action.work_topic_id !== undefined) input.order = { workTopicId: action.work_topic_id }
          if (action.milestone_id !== undefined) input.milestoneId = action.milestone_id
          write.review_undo = {
            action: 'move',
            ...previousPlacement,
            area_id: current.area_id,
            category_id: current.category_id,
            work_topic_id: current.work_topic_id,
            milestone_id: current.milestone_id,
          }
        }
        if (action.action === 'move' && action.board_id !== current.board_id) {
          input.boardId = action.board_id
          write.review_undo = {
            action: 'move',
            ...previousPlacement,
            area_id: current.area_id,
            category_id: current.category_id,
          }
        }
        if (action.action === 'dismiss') {
          if (current.status !== 'cancelled') input.status = 'cancelled'
          write.closed_reason = action.reason ??
            (current.order_no == null ? 'Dismissed when reviewed' : null)
          write.review_undo = {
            action: 'dismiss',
            ...previousPlacement,
            completed_at: current.completed_at,
            closed_reason: current.closed_reason,
          }
        }
      }
      return this.updateWithinTransaction(trx, id, input, actorContext, tenantId, write)
    })

    if (result) {
      await this.afterTaskUpdateCommitted(result.task, result.previousStatus, actorContext)
    }
    const task = await this.getTaskForTenant(id, tenantId)
    if (!task) throw new OperationError('Task not found', 'NOT_FOUND', 404)
    return { task, changed: result !== null }
  }

  /**
   * The transactional half of {@link update}, for a caller that already owns the transaction.
   *
   * It performs exactly the writes `update` performs — the optimistic Task row update, membership
   * sync, audit revision, timeline and activity events — and nothing that must wait for a commit.
   * A caller MUST invoke {@link afterTaskUpdateCommitted} with the returned values after its own
   * transaction commits, and must not invoke it when that transaction rolls back. The Board item
   * move uses this so a Task status transition and its Board position commit or fail together.
   */
  async updateWithinTransaction(
    trx: Transaction<Database>,
    id: string,
    input: UpdateTaskInput,
    actorContext: RequestActorContext | undefined,
    tenantId: string,
    reviewWrite?: TaskReviewWrite,
    /** The write completes an order this same transaction has just created. */
    completesCreation = false
  ): Promise<{ task: Task; previousStatus: string; previousAssignedAgentId: string | null }> {
    const existingWithVersion = await trx
      .selectFrom('task')
      .selectAll()
      // node-postgres materializes timestamptz as a millisecond Date. Keep an
      // exact database token as well so legacy rows with microseconds do not
      // fail their own optimistic update comparison.
      .select(sql<string>`updated_at::text`.as('updated_at_version'))
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      // Serialize placement edits and tag replacement against the current Task.
      // An explicit caller version still rejects stale edits.
      .$if(
        input.status !== undefined || input.statusId !== undefined ||
          input.waitingReason !== undefined || input.boardId !== undefined ||
          input.areaId !== undefined || input.categoryId !== undefined || input.tagIds !== undefined ||
          input.milestoneId !== undefined || input.order !== undefined,
        (query) => query.forUpdate()
      )
      .executeTakeFirst()

    if (!existingWithVersion) {
      throw new OperationError('Task not found', 'NOT_FOUND')
    }
    const { updated_at_version: existingUpdatedAtVersion, ...existing } = existingWithVersion
    const previousStatus = existing.status
    if (input.runsPerDayLimit !== undefined) {
      if (!Number.isSafeInteger(input.runsPerDayLimit) || input.runsPerDayLimit < 1) {
        throw new OperationError('runs_per_day_limit must be a positive integer.', 'VALIDATION_ERROR', 400)
      }
      // Package5 groundwork must not write a column that arrives only with wave4a.
      if (!Object.hasOwn(existing, 'runs_per_day_limit')) {
        throw new OperationError('Das Tageslimit ist noch nicht aktiv.', 'TASK_DAILY_RUN_LIMIT_NOT_ACTIVE', 409)
      }
    }
    this.assertExpectedTimestamp({
      expected: input.expectedUpdatedAt ?? null,
      actual: existing.updated_at,
      resourceLabel: 'Task',
    })

    const boardId = input.boardId === undefined ? existing.board_id : input.boardId
    const boardChanged = boardId !== existing.board_id
    const statusChanged = input.status !== undefined || input.statusId !== undefined
    const resolveStatus = statusChanged || boardChanged || input.waitingReason !== undefined
    const namedStatus = resolveStatus
      ? await boardTaskStatusService.resolve(trx, {
          tenantId,
          boardId,
          statusId:
            input.statusId ?? (!statusChanged && !boardChanged ? existing.status_id ?? undefined : undefined),
          status: input.status ?? (existing.status as TaskWorkflowStatusKey),
        })
      : null
    const workflowStatus = namedStatus?.legacy_status ?? input.status ?? existing.status
    const waitingReason = namedStatus?.status_group === 'waiting'
      ? requireWaitingReason(input.waitingReason === undefined ? existing.waiting_reason : input.waitingReason)
      : input.waitingReason?.trim() || null
    const orderColumns: Record<string, unknown> = {}

    const isOrder = existing.order_no != null
    const ownersChoice = isOrder ? await ownersChoiceOf(trx, tenantId, id) : null
    const mayBegin = statusChanged || boardChanged || input.order !== undefined || input.milestoneId !== undefined || input.initiativeId !== undefined
    const startBefore = isOrder && mayBegin ? await startFacts(trx, tenantId, [id]) : []
    if (isOrder && !completesCreation) {
      const settles = Boolean(reviewWrite) || boardChanged || input.order?.result !== undefined
        || (statusChanged && (workflowStatus !== previousStatus || (existing.status_id !== null && namedStatus?.id !== existing.status_id)))
        || (input.initiativeId !== undefined && input.initiativeId !== existing.initiative_id)
        || (input.tagIds !== undefined && await dropsQuestion(trx, tenantId, id, input.tagIds))
      await assertOrderMayChange(trx, tenantId, id, actorContext, settles ? 'settles' : asksMore(existing, input) ? 'adds' : 'wording')
    }
    if (isOrder && (statusChanged || boardChanged)) {
      Object.assign(orderColumns, await orderStatusColumns(trx, {
        tenantId, order: existing, nextStatus: workflowStatus, waits: namedStatus?.status_group === 'waiting',
        result: input.order?.result, returned: input.order?.returned, actor: actorContext,
      }))
      if (namedStatus?.status_group !== 'waiting') {
        Object.assign(orderColumns, {
          waiting_for_object_type: null, waiting_for_object_id: null, waiting_for_person_name: null, waiting_since: null,
        })
      } else if (existing.waiting_since === null || existing.status_id !== namedStatus.id) {
        orderColumns.waiting_since = new Date()
      }
      // A person who moves a card out of the inbox column has accepted it, and the other way round.
      const inInbox = namedStatus?.status_group === 'inbox'
      if (!reviewWrite && namedStatus && actorContext?.actorType === 'user' &&
        inInbox !== (existing.review_state === 'not_reviewed')) {
        Object.assign(orderColumns, inInbox
          ? { review_state: 'not_reviewed', review_undo: null, origin_kind: existing.origin_kind ?? 'other' }
          : { review_state: 'reviewed', review_undo: null })
      }
    }
    if (isOrder) {
      const changes: Array<[unknown, unknown]> = [
        [input.title, existing.title],
        [input.description, existing.description],
        [input.order?.why, existing.why],
        [input.order?.how, existing.how],
      ]
      if (changes.some(([next, before]) => next !== undefined && (next || null) !== (before || null))) {
        assertOrderFieldsUnlocked(
          orderColumns.fields_locked_at === null ? null : existing.fields_locked_at
        )
      }
      Object.assign(orderColumns, await orderFieldColumns(trx, tenantId, input.order ?? {}))
    } else if (previousStatus !== 'done' && workflowStatus === 'done') {
      // The acceptance of an order has its own rule: orderStatusColumns.
      await this.assertTaskCloseReadiness(trx, tenantId, existing)
    }

    if (statusChanged && workflowStatus === 'done') {
      await this.assertTaskArtifactResultsReadyForCompletion(
        trx,
        id,
        this.taskArtifactCompletionContext(tenantId, actorContext)
      )
    }

    const context = resolveMutationContext(existing.tenant_id, actorContext)
    const assigneeColumn = await this.getTaskAssigneeColumn(trx)
    const updateData: Record<string, unknown> = {
      updated_at: new Date(),
      ...buildTaskContextUpdatePatch(input),
    }

    if (input.assigneeUserProfileId !== undefined && input.assignedAgentId !== undefined) {
      if (input.assigneeUserProfileId && input.assignedAgentId) {
        throw new OperationError(
          'Task assignee can be either a user or an AI employee, not both',
          'VALIDATION_ERROR',
          400
        )
      }
    }

    if (input.runsPerDayLimit !== undefined) updateData.runs_per_day_limit = input.runsPerDayLimit
    if (input.title !== undefined) updateData.title = input.title
    if (input.description !== undefined) updateData.description = input.description
    if (statusChanged || boardChanged) {
      updateData.status = workflowStatus
      updateData.status_id = namedStatus?.id ?? null
    }
    if (resolveStatus) updateData.waiting_reason = waitingReason
    if (input.blockedReason !== undefined) updateData.blocked_reason = input.blockedReason
    if (statusChanged) {
      if (workflowStatus === 'done' && !existing.completed_at) {
        updateData.completed_at = new Date()
      } else if (workflowStatus !== 'done' && input.completedAt === undefined) {
        updateData.completed_at = null
      }
      if (workflowStatus !== 'cancelled' && existing.closed_reason != null) {
        updateData.closed_reason = null
      }
    }
    if (input.startDate !== undefined) updateData.start_date = input.startDate
    if (input.effortMinutes !== undefined) updateData.effort_minutes = input.effortMinutes
    if (input.dueDate !== undefined) updateData.due_date = input.dueDate
    if (input.priority !== undefined) updateData.priority = input.priority
    if (input.completedAt !== undefined) updateData.completed_at = input.completedAt
    if (input.agentLoopVersion !== undefined) updateData.agent_loop_version = input.agentLoopVersion
    if (input.contactId !== undefined) updateData[assigneeColumn] = input.contactId
    if (input.companyId !== undefined) {
      if (input.companyId) {
        await this.assertCompanyBelongsToTenant(trx, input.companyId, existing.tenant_id)
      }
      updateData.company_id = input.companyId
    }
    if (input.assigneeUserProfileId !== undefined) {
      if (input.assigneeUserProfileId) {
        await this.assertUserProfileBelongsToTenant(
          trx as any,
          input.assigneeUserProfileId,
          existing.tenant_id
        )
      }
      updateData.assignee_user_profile_id = input.assigneeUserProfileId
      if (input.assigneeUserProfileId) {
        updateData.assigned_agent_id = null
      }
    }
    if (input.assignedAgentId !== undefined) {
      const external = input.assignedAgentId
        ? (await this.assertAgentBelongsToTenant(trx, input.assignedAgentId, existing.tenant_id)).external
        : false
      if (external) updateData.agent_loop_version = EXTERNAL_LOOP_VERSION
      else if (existing.agent_loop_version === EXTERNAL_LOOP_VERSION) {
        updateData.agent_loop_version = getDefaultNewTaskAgentLoopVersionId()
      }
      updateData.assigned_agent_id = input.assignedAgentId
      if (input.assignedAgentId) {
        updateData.assignee_user_profile_id = null
      }
    }

    if (input.aiAssignmentMode !== undefined) {
      updateData.ai_assignment_mode = input.aiAssignmentMode
    }
    if (input.aiRoutingKeys !== undefined) {
      updateData.ai_routing_keys = this.validateAiRoutingKeys(input.aiRoutingKeys)
    }
    const explicitAssigneeProvided = Boolean(input.assigneeUserProfileId || input.assignedAgentId)
    const nextAssignmentMode =
      input.aiAssignmentMode ??
      (explicitAssigneeProvided ? 'explicit' : existing.ai_assignment_mode)
    if (
      input.aiAssignmentMode === undefined &&
      explicitAssigneeProvided &&
      existing.ai_assignment_mode === 'team_queue'
    ) {
      updateData.ai_assignment_mode = 'explicit'
      if (input.aiRoutingKeys === undefined) updateData.ai_routing_keys = []
    }
    const nextRoutingKeys =
      nextAssignmentMode === 'explicit' && input.aiRoutingKeys === undefined
        ? []
        : input.aiRoutingKeys === undefined
          ? existing.ai_routing_keys
          : this.validateAiRoutingKeys(input.aiRoutingKeys)
    const assignmentChangedByExplicitUpdate =
      input.assigneeUserProfileId !== undefined ||
      input.assignedAgentId !== undefined ||
      input.aiAssignmentMode !== undefined ||
      input.aiRoutingKeys !== undefined
    if (assignmentChangedByExplicitUpdate) updateData.ai_assignment_source = 'explicit'
    if (nextAssignmentMode === 'team_queue' && assignmentChangedByExplicitUpdate) {
      const nextAssigneeUserProfileId =
        input.assigneeUserProfileId === undefined
          ? existing.assignee_user_profile_id
          : input.assigneeUserProfileId
      const nextAssignedAgentId =
        input.assignedAgentId === undefined ? existing.assigned_agent_id : input.assignedAgentId
      if (nextAssigneeUserProfileId || nextAssignedAgentId) {
        throw new OperationError('A team-queue Task must be unassigned', 'VALIDATION_ERROR', 400)
      }
      await this.assertActiveTeamRoutingKeys(trx, existing.tenant_id, nextRoutingKeys)
    } else if (nextAssignmentMode === 'explicit') {
      if (input.aiRoutingKeys !== undefined && nextRoutingKeys.length > 0) {
        throw new OperationError(
          'AI routing keys require team-queue assignment mode',
          'VALIDATION_ERROR',
          400
        )
      }
      if (input.aiAssignmentMode === 'explicit' && input.aiRoutingKeys === undefined) {
        updateData.ai_routing_keys = []
      }
    }

    if (input.boardId !== undefined) {
      if (input.boardId) {
        // Assignment validates the legacy placement only. Intrinsic context
        // is derived from a Board exactly once, on Task creation.
        const board = await trx
          .selectFrom('task_board')
          .select('id')
          .where('id', '=', input.boardId)
          .where('tenant_id', '=', existing.tenant_id)
          .where('archived_at', 'is', null)
          .executeTakeFirst()

        if (!board) {
          throw new OperationError('Task board not found for tenant', 'NOT_FOUND', 404)
        }
      }
    }
    if (input.projectId !== undefined) {
      if (input.projectId) {
        const projectHatId = await getProjectHatId(trx, input.projectId, existing.tenant_id)
        if (projectHatId) {
          updateData.hat_id = projectHatId
        }
      } else if (input.hatId === undefined) {
        updateData.hat_id = await getOrCreateUnassignedHatId(trx, existing.tenant_id)
      }
    }
    if (input.initiativeId !== undefined) {
      if (input.initiativeId) {
        const initiativeHatId = await getInitiativeHatId(
          trx,
          input.initiativeId,
          existing.tenant_id
        )
        if (!initiativeHatId) {
          throw new OperationError('Initiative not found for tenant', 'NOT_FOUND', 404)
        }
        updateData.hat_id = initiativeHatId
      } else if (input.projectId === undefined && input.hatId === undefined) {
        updateData.hat_id = await getOrCreateUnassignedHatId(trx, existing.tenant_id)
      }
    }
    if (
      input.hatId !== undefined &&
      input.projectId === undefined &&
      input.initiativeId === undefined
    ) {
      await assertHatBelongsToTenant(trx, input.hatId, existing.tenant_id)
      updateData.hat_id = input.hatId
    }

    if (input.milestoneId !== undefined) {
      if (input.milestoneId !== null) {
        await this.validateMilestone(trx, {
          tenantId,
          boardId,
          initiativeId: input.initiativeId === undefined ? existing.initiative_id : input.initiativeId,
          milestoneId: input.milestoneId,
        })
      }
      updateData.milestone_id = input.milestoneId
    }

    for (const [field, kind, requestedId, code, label] of [
      ['area_id', 'areas', input.areaId, 'TASK_AREA_INVALID', 'Area'],
      ['category_id', 'categories', input.categoryId, 'TASK_CATEGORY_INVALID', 'Category'],
    ] as const) {
      if (!boardChanged && (requestedId === undefined || requestedId === existing[field])) continue
      const reference = await boardTaxonomyService.findTaskReference(
        trx, tenantId, boardId, kind, requestedId ?? null
      )
      if (requestedId != null && reference === null) {
        throw new OperationError(`${label} does not belong to this Board`, code, 400)
      }
      updateData[field] = reference
    }
    const tagChanges = input.tagIds === undefined
      ? undefined
      : await boardTaxonomyService.replaceTaskTags(trx, tenantId, id, input.tagIds)

    Object.assign(updateData, orderColumns)
    // Review contributes only its own fields to the canonical Task mutation and audit.
    if (reviewWrite) Object.assign(updateData, reviewWrite)
    // An ordinary task that another member moves into an order project becomes a proposal there.
    const target = updateData.initiative_id as string | null | undefined
    const mover = recordedAuthor(context.actorType, context.actorId)
    if (target && target !== existing.initiative_id && mover.actorType !== 'ai_employee' && !['done', 'cancelled'].includes(workflowStatus)
      && await followsOrderRules(trx, tenantId, target) && await onlyProposes(trx, tenantId, target, mover)) {
      const inbox = await boardTaskStatusService.findByGroup(trx, { tenantId, boardId, group: 'inbox' })
      Object.assign(updateData, {
        review_state: 'not_reviewed', review_undo: null, origin_kind: existing.origin_kind ?? 'other',
        ...(inbox ? { status_id: inbox.id, status: inbox.legacy_status } : {}),
      })
    }

    const updated = await trx
      .updateTable('task')
      .set(updateData as any)
      .where('id', '=', id)
      .where('tenant_id', '=', existing.tenant_id)
      .where(sql<boolean>`updated_at = ${existingUpdatedAtVersion}::timestamptz`)
      .returningAll()
      .executeTakeFirst()
      .catch((error: unknown) => { throw readableRefusal(error) })

    if (!updated) {
      await telemetryService.logConflict(context, 'task', id)
      throw new ConflictError('Task was modified by another request. Please refresh and retry.')
    }
    if (ownersChoice) await assertOwnersChoiceKept(trx, tenantId, id, actorContext, ownersChoice)
    if (updated.order_no != null && mayBegin && !completesCreation) await assertReleaseKept(trx, tenantId, [id], actorContext, startBefore)

    let mandateRevision:
      | {
          tableName: string
          recordPk: string
          op: 'I' | 'U'
          before: Record<string, unknown> | null
          after: Record<string, unknown>
        }
      | undefined
    if (input.responsibility) {
      const { responsibleEmployeeId, expectedMandateVersion } = input.responsibility
      if (
        context.actorType !== 'user' ||
        !actorContext?.tenantId ||
        actorContext.tenantId !== tenantId
      ) {
        throw new OperationError(
          'Only an authenticated tenant user may set or transfer task responsibility.',
          'POLICY_VIOLATION',
          403
        )
      }
      if (
        !Number.isSafeInteger(expectedMandateVersion) ||
        expectedMandateVersion < 0 ||
        expectedMandateVersion >= Number.MAX_SAFE_INTEGER
      ) {
        throw new OperationError('Invalid responsibility mandate version.', 'VALIDATION_ERROR', 400)
      }
      await this.getUserProfileIdForUserId(trx, context.actorId, tenantId)
      const employee = await trx
        .selectFrom('agent')
        .select('id')
        .where('id', '=', responsibleEmployeeId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .executeTakeFirst()
      if (!employee) {
        throw new OperationError('Active AI employee not found for tenant.', 'NOT_FOUND', 404)
      }

      const responsibilityRef = `responsibility:${updated.id}`
      const previousMandate = await trx
        .selectFrom('task_responsibility_mandate')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', id)
        .executeTakeFirst()
      let nextMandate
      if (expectedMandateVersion === 0 && !previousMandate) {
        nextMandate = await trx
          .insertInto('task_responsibility_mandate')
          .values({
            tenant_id: tenantId,
            task_id: id,
            responsibility_ref: responsibilityRef,
            responsible_employee_id: responsibleEmployeeId,
            mandate_version: 1,
          })
          .onConflict((conflict) => conflict.columns(['tenant_id', 'task_id']).doNothing())
          .returningAll()
          .executeTakeFirst()
      } else if (
        previousMandate &&
        Number(previousMandate.mandate_version) === expectedMandateVersion
      ) {
        nextMandate = await trx
          .updateTable('task_responsibility_mandate')
          .set({
            responsible_employee_id: responsibleEmployeeId,
            mandate_version: expectedMandateVersion + 1,
          })
          .where('tenant_id', '=', tenantId)
          .where('task_id', '=', id)
          .where('mandate_version', '=', String(expectedMandateVersion))
          .returningAll()
          .executeTakeFirst()
      }
      if (!nextMandate) {
        await telemetryService.logConflict(context, 'task_responsibility_mandate', id)
        throw new ConflictError(
          'Task responsibility changed. Refresh its mandate version and retry.'
        )
      }
      mandateRevision = {
        tableName: 'task_responsibility_mandate',
        recordPk: `${tenantId}:${id}`,
        op: previousMandate ? 'U' : 'I',
        before: (previousMandate as unknown as Record<string, unknown> | undefined) ?? null,
        after: nextMandate as unknown as Record<string, unknown>,
      }
    }

    // Membership origins depend on board/goal/initiative, not workflow status.
    // A pure status move cannot change them; retain the full sync for all other
    // edits (including assignment/hat/context changes), and for any trigger that
    // changed the membership context while updating the Task.
    const statusOnly = isTaskStatusOnlyUpdate(input)
    const membershipContextUnchanged =
      existing.board_id === updated.board_id &&
      existing.goal_id === updated.goal_id &&
      existing.initiative_id === updated.initiative_id &&
      existing.hat_id === updated.hat_id &&
      existing.deleted_at === updated.deleted_at
    if (statusOnly && actorContext?.source === 'ui') {
      try {
        console.info('[TaskLatency] membership scope', {
          event: 'tasks.membership_scope', trace_id: actorContext.traceId,
          statusOnly, membershipContextUnchanged,
        })
      } catch { /* Preserve the mutation outcome if logging is unavailable. */ }
    }
    if (!statusOnly || !membershipContextUnchanged) {
      await boardMembershipService.syncTaskMemberships(trx, updated as unknown as TaskRow)
    }

    await auditLogService.logMutation(trx, context, {
      action: 'update',
      entityType: 'task',
      entityId: updated.id,
      revisions: [
        {
          tableName: 'task',
          recordPk: updated.id,
          op: 'U',
          before: existing as unknown as Record<string, unknown>,
          after: updated as unknown as Record<string, unknown>,
        },
        ...(mandateRevision ? [mandateRevision] : []),
        ...(tagChanges?.removed ?? []).map((tag) => ({
          tableName: 'task_tag',
          recordPk: `${tag.task_id}:${tag.tag_id}`,
          op: 'D' as const,
          before: { ...tag },
        })),
        ...(tagChanges?.added ?? []).map((tag) => ({
          tableName: 'task_tag',
          recordPk: `${tag.task_id}:${tag.tag_id}`,
          op: 'I' as const,
          after: { ...tag },
        })),
      ],
    })

    if (existing.status !== 'done' && updated.status === 'done') {
      await this.recordTaskTimelineEvent(trx, updated as unknown as TaskRow, 'task.completed')
    }

    const changedFields = this.taskChangedFields(
      existing as unknown as TaskRow,
      updated as unknown as TaskRow
    )
    if (tagChanges && (tagChanges.added.length > 0 || tagChanges.removed.length > 0)) {
      changedFields.push('tag_ids')
    }
    if (changedFields.length > 0) {
      await this.emitTaskActivityEvent(trx, context, updated as unknown as TaskRow, {
        eventType: 'task.updated',
        action: 'updated',
        metadata: {
          changed_fields: changedFields,
          status_before: existing.status,
          status_after: updated.status,
          priority_before: existing.priority,
          priority_after: updated.priority,
          due_date_before: existing.due_date?.toISOString() ?? null,
          due_date_after: updated.due_date?.toISOString() ?? null,
        },
      })
    }
    if (existing.status !== 'in_progress' && updated.status === 'in_progress') {
      await this.emitTaskActivityEvent(trx, context, updated as unknown as TaskRow, {
        eventType: 'task.started',
        action: 'started',
        metadata: {
          status_before: existing.status,
          status_after: updated.status,
        },
      })
    }
    if (existing.status !== 'done' && updated.status === 'done') {
      await this.emitTaskActivityEvent(trx, context, updated as unknown as TaskRow, {
        eventType: 'task.completed',
        action: 'completed',
        metadata: {
          status_before: existing.status,
          status_after: updated.status,
          completed_via: context.source,
        },
      })
    }
    if (existing.status === 'done' && updated.status !== 'done') {
      await this.emitTaskActivityEvent(trx, context, updated as unknown as TaskRow, {
        eventType: 'task.reopened',
        action: 'reopened',
        metadata: {
          status_before: existing.status,
          status_after: updated.status,
        },
      })
    }

    const display = updated.status_id
      ? namedStatus ?? await boardTaskStatusService.resolve(trx, {
          tenantId,
          boardId: updated.board_id,
          statusId: updated.status_id,
          lock: false,
        })
      : null
    return {
      task: this.mapTaskToResponse({
        ...updated,
        status_group: display?.status_group,
        status_label: display?.label,
      } as unknown as TaskRow),
      previousStatus,
      previousAssignedAgentId: existing.assigned_agent_id ?? null,
    }
  }

  /**
   * The post-commit half of {@link update}: knowledge refresh, realtime event, review
   * notifications and prepared-object registration. Call it only after the transaction that ran
   * {@link updateWithinTransaction} has committed.
   */
  async afterTaskUpdateCommitted(
    task: Task,
    previousStatus: string | null,
    actorContext: RequestActorContext | undefined,
    sourceRunId?: string | null,
    statusTelemetryContext?: RequestActorContext
  ): Promise<void> {
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: task.tenant_id,
        entityType: 'task',
        entityId: task.id,
        source: 'task_service.update',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue task update refresh', error)
      )
    publishTaskRealtimeEvent({
      tenantId: task.tenant_id,
      taskId: task.id,
      kind: 'task.updated',
      source: 'task_service.update',
    })
    if (task.order_no != null) {
      // An order has its own bundled entry in the bell, never one per order.
      workNeedsYouChanged(task.tenant_id, actorContext)
    } else if (previousStatus !== 'review' && task.status === 'review') {
      const notifyReview = (origin?: NotificationOrigin) => notificationService.notifyTaskReviewReady({
        tenantId: task.tenant_id,
        origin,
        task: {
          id: task.id,
          title: task.title,
          assignee_user_profile_id: task.assignee_user_profile_id ?? null,
          created_by_user_profile_id: task.created_by_user_profile_id ?? null,
        },
        actorUserId: actorContext?.actorType === 'user' ? actorContext.actorId : null,
      })
      void (sourceRunId
        ? notificationService.getSourceRunOrigin({ tenantId: task.tenant_id, sourceRunId }).then(notifyReview)
        : notifyReview())
        .catch((error) =>
          console.error('[NotificationService] Failed to notify task review readiness', {
            taskId: task.id,
            error,
          })
        )
    } else if (previousStatus === 'review' && task.status !== 'review') {
      void notificationService
        .resolveTaskReviewNotifications({ tenantId: task.tenant_id, taskId: task.id })
        .catch((error) =>
          console.error('[NotificationService] Failed to resolve task review notification', {
            taskId: task.id,
            error,
          })
        )
    }
    await this.taskPhase('postcommit_register_task', 'tasks.move_status', statusTelemetryContext, () =>
      preparedObjectRegistrationService.registerTask(task))
  }

  private mapTaskSubtaskToResponse(subtask: TaskSubtaskRow): TaskSubtask {
    const status = subtask.status || (subtask.completed ? 'completed' : 'pending')
    return {
      id: subtask.id,
      task_id: subtask.task_id,
      tenant_id: subtask.tenant_id,
      title: subtask.title,
      completed: status === 'completed',
      status,
      control_state: subtask.control_state || 'active',
      paused_at: subtask.paused_at?.toISOString() || null,
      stopped_at: subtask.stopped_at?.toISOString() || null,
      blocked_reason: subtask.blocked_reason,
      sort_order: subtask.sort_order,
      assignee_user_profile_id: subtask.assignee_user_profile_id,
      due_date: subtask.due_date?.toISOString() || null,
      started_at: subtask.started_at?.toISOString() || null,
      completed_at: subtask.completed_at?.toISOString() || null,
      created_at: subtask.created_at.toISOString(),
      updated_at: subtask.updated_at.toISOString(),
    }
  }

  private mapTaskResultToResponse(result: TaskResultRow): TaskResult {
    return {
      id: result.id,
      task_id: result.task_id,
      subtask_id: result.subtask_id,
      tenant_id: result.tenant_id,
      result_type: result.result_type,
      title: result.title,
      content: result.content,
      content_json: result.content_json ?? null,
      metadata_json:
        result.metadata_json && typeof result.metadata_json === 'object'
          ? (result.metadata_json as Record<string, unknown>)
          : {},
      status: result.status,
      created_by_user_profile_id: result.created_by_user_profile_id,
      created_by_agent_id: result.created_by_agent_id,
      agent_session_id: result.agent_session_id,
      agent_session_run_id: result.agent_session_run_id,
      agent_session_step_id: result.agent_session_step_id,
      created_at: result.created_at.toISOString(),
      updated_at: result.updated_at.toISOString(),
    }
  }

  private async getSubtaskStats(
    taskIds: string[]
  ): Promise<Map<string, { total: number; completed: number }>> {
    if (!taskIds.length) {
      return new Map()
    }

    const rows = await this.db
      .selectFrom('task_subtask')
      .select([
        'task_id',
        (eb) => eb.fn.count<number>('id').as('total'),
        (eb) =>
          eb.fn.sum<number>(sql<number>`case when completed then 1 else 0 end`).as('completed'),
      ])
      .where('task_id', 'in', taskIds)
      .groupBy('task_id')
      .execute()

    return new Map(
      rows.map((row) => [
        row.task_id,
        {
          total: Number(row.total ?? 0),
          completed: Number(row.completed ?? 0),
        },
      ])
    )
  }

  private async getChildTaskStats(taskIds: string[]): Promise<Map<string, number>> {
    if (!taskIds.length) {
      return new Map()
    }

    const rows = await this.db
      .selectFrom('task')
      .select(['parent_task_id', (eb) => eb.fn.count<number>('id').as('total')])
      .where('parent_task_id', 'in', taskIds)
      .where('deleted_at', 'is', null)
      .groupBy('parent_task_id')
      .execute()

    return new Map(
      rows
        .filter((row) => Boolean(row.parent_task_id))
        .map((row) => [row.parent_task_id as string, Number(row.total ?? 0)])
    )
  }

  private async mapTasksToResponse(tasks: TaskRow[]): Promise<Task[]> {
    const taskIds = tasks.map((task) => task.id)
    const [subtaskStats, childTaskStats, commentStats, creatorMeta, aiActivityStats] =
      await Promise.all([
        this.getSubtaskStats(taskIds),
        this.getChildTaskStats(taskIds),
        this.getCommentStats(taskIds),
        this.getTaskCreatorMeta(taskIds),
        this.getTaskAiActivityStats(taskIds, tasks[0]?.tenant_id || ''),
      ])
    return tasks.map((task) =>
      this.mapTaskToResponse(
        task,
        subtaskStats.get(task.id),
        childTaskStats.get(task.id) ?? 0,
        commentStats.get(task.id),
        creatorMeta.get(task.id),
        aiActivityStats.get(task.id) ?? false
      )
    )
  }

  async listSubtasks(taskId: string, tenantId: string): Promise<TaskSubtask[]> {
    const task = await this.getByIdForTenant(taskId, tenantId)
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }

    const subtasks = await this.db
      .selectFrom('task_subtask')
      .selectAll()
      .where('task_id', '=', taskId)
      .where('tenant_id', '=', tenantId)
      .orderBy(sql`case when due_date is null then 1 else 0 end`, 'asc')
      .orderBy('due_date', 'asc')
      .orderBy('sort_order', 'asc')
      .orderBy('created_at', 'asc')
      .execute()

    return subtasks.map((subtask) => this.mapTaskSubtaskToResponse(subtask))
  }

  async listResults(taskId: string, tenantId: string): Promise<TaskResult[]> {
    await this.getTaskForTenant(taskId, tenantId)

    const rows = await getDatabase()
      .selectFrom('task_result')
      .selectAll()
      .where('task_id', '=', taskId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute()

    return rows.map((row) => this.mapTaskResultToResponse(row as TaskResultRow))
  }

  async getLatestResult(taskId: string, tenantId: string): Promise<TaskResult | null> {
    const row = await this.db
      .selectFrom('task_result')
      .selectAll()
      .where('task_id', '=', taskId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    return row ? this.mapTaskResultToResponse(row as TaskResultRow) : null
  }

  async getResultById(resultId: string, tenantId: string): Promise<TaskResult | null> {
    const row = await getDatabase()
      .selectFrom('task_result')
      .selectAll()
      .where('id', '=', resultId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    return row ? this.mapTaskResultToResponse(row as TaskResultRow) : null
  }

  async getSubtaskByIdForTenant(subtaskId: string, tenantId: string): Promise<TaskSubtask | null> {
    const subtask = await getDatabase()
      .selectFrom('task_subtask')
      .selectAll()
      .where('id', '=', subtaskId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    return subtask ? this.mapTaskSubtaskToResponse(subtask) : null
  }

  async createResult(
    input: CreateTaskResultInput,
    actorContext?: RequestActorContext
  ): Promise<TaskResult> {
    const result = await this.db
      .transaction()
      .execute((trx) => this.createResultWithinTransaction(trx, input, actorContext))
    this.publishResultEventAfterCommit(result, 'created')
    return result
  }

  async createResultWithinTransaction(
    trx: Transaction<Database>,
    input: CreateTaskResultInput,
    actorContext?: RequestActorContext
  ): Promise<TaskResult> {
    const now = new Date()
    const context = resolveMutationContext(input.tenantId, actorContext)
    const task = await trx
      .selectFrom('task')
      .select(['updated_at', 'order_no'])
      .where('id', '=', input.taskId)
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }
    if (task.order_no != null) await assertWorkMayChange(trx, input.tenantId, input.taskId, actorContext)
    this.assertExpectedTimestamp({
      expected: input.expectedTaskUpdatedAt ?? null,
      actual: task.updated_at,
      resourceLabel: 'Task',
    })

    if (input.subtaskId) {
      const subtask = await trx
        .selectFrom('task_subtask')
        .select(['id'])
        .where('id', '=', input.subtaskId)
        .where('task_id', '=', input.taskId)
        .where('tenant_id', '=', input.tenantId)
        .executeTakeFirst()
      if (!subtask) {
        throw new OperationError('Subtask not found for task', 'NOT_FOUND', 404)
      }
    }

    if ((input.status ?? 'draft') === 'final') {
      await this.assertArtifactResultReadyForCompletion(
        trx,
        { result_type: input.resultType, content_json: input.contentJson ?? null },
        this.taskArtifactCompletionContext(input.tenantId, actorContext)
      )
    }

    let createdByUserProfileId: string | null = null
    let createdByAgentId: string | null = null
    const author = recordedAuthor(context.actorType, context.actorId)
    if (author.actorType === 'user' && author.actorId) {
      try {
        createdByUserProfileId = await this.getUserProfileIdForUserId(
          trx as any,
          author.actorId,
          input.tenantId
        )
      } catch (error) {
        if (
          error instanceof OperationError &&
          error.code === 'NOT_FOUND' &&
          error.message === 'User profile not found for tenant'
        ) {
          createdByUserProfileId = null
        } else {
          throw error
        }
      }
    } else if (author.actorType === 'ai_employee' && author.actorId) {
      await this.assertAgentBelongsToTenant(trx, author.actorId, input.tenantId)
      createdByAgentId = author.actorId
    }

    const row = await trx
      .insertInto('task_result')
      .values({
        id: crypto.randomUUID(),
        task_id: input.taskId,
        subtask_id: input.subtaskId ?? null,
        tenant_id: input.tenantId,
        result_type: input.resultType,
        title: input.title,
        content: input.content ?? null,
        content_json: (input.contentJson as any) ?? null,
        metadata_json: (input.metadataJson as any) ?? {},
        status: input.status ?? 'draft',
        created_by_user_profile_id: createdByUserProfileId,
        created_by_agent_id: createdByAgentId,
        agent_session_id: input.agentSessionId ?? null,
        agent_session_run_id: input.agentSessionRunId ?? null,
        agent_session_step_id: input.agentSessionStepId ?? null,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    if (row.status === 'final') {
      await deliverFinalDelegatedTaskResultInTransaction({
        db: trx,
        tenantId: input.tenantId,
        taskId: input.taskId,
        resultId: row.id,
        now,
      })
    }

    return this.mapTaskResultToResponse(row as TaskResultRow)
  }

  async updateResult(
    resultId: string,
    tenantId: string,
    input: UpdateTaskResultInput & { expectedUpdatedAt?: Date | string | null },
    actorContext?: RequestActorContext
  ): Promise<TaskResult> {
    const result = await this.db
      .transaction()
      .execute((trx) =>
        this.updateResultWithinTransaction(trx, resultId, tenantId, input, actorContext)
      )
    this.publishResultEventAfterCommit(result, 'updated')
    return result
  }

  async updateResultWithinTransaction(
    trx: Transaction<Database>,
    resultId: string,
    tenantId: string,
    input: UpdateTaskResultInput & { expectedUpdatedAt?: Date | string | null },
    actorContext?: RequestActorContext
  ): Promise<TaskResult> {
    const existing = await trx
      .selectFrom('task_result')
      .selectAll()
      .where('id', '=', resultId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Task result not found', 'NOT_FOUND', 404)
    }
    const rewrites = input.title !== undefined || input.content !== undefined || input.contentJson !== undefined
    const task = await trx.selectFrom('task').select('order_no')
      .where('id', '=', existing.task_id).where('tenant_id', '=', tenantId).executeTakeFirst()
    if (task?.order_no != null) await assertWorkMayChange(trx, tenantId, existing.task_id, actorContext, rewrites ? existing : undefined)
    this.assertExpectedTimestamp({
      expected: input.expectedUpdatedAt ?? null,
      actual: existing.updated_at,
      resourceLabel: 'Task result',
    })

    const resultingStatus = input.status ?? existing.status
    if (resultingStatus === 'final') {
      await this.assertArtifactResultReadyForCompletion(
        trx,
        {
          result_type: existing.result_type,
          content_json: input.contentJson !== undefined ? input.contentJson : existing.content_json,
        },
        this.taskArtifactCompletionContext(tenantId, actorContext)
      )
    }

    const patch: Record<string, unknown> = { updated_at: new Date() }
    if (input.title !== undefined) patch.title = input.title
    if (input.content !== undefined) patch.content = input.content
    if (input.contentJson !== undefined) patch.content_json = input.contentJson as any
    if (input.metadataJson !== undefined) patch.metadata_json = input.metadataJson as any
    if (input.status !== undefined) patch.status = input.status

    const updated = await trx
      .updateTable('task_result')
      .set(patch)
      .where('id', '=', resultId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .where('updated_at', '=', existing.updated_at)
      .returningAll()
      .executeTakeFirst()

    if (!updated) {
      throw new ConflictError(
        'Task result was modified by another request. Please refresh and retry.'
      )
    }

    if (actorContext?.actorType === 'user' && (rewrites || input.metadataJson !== undefined)) {
      // Record the editor without copying result content into the audit.
      await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
        action: 'update', entityType: 'task_result', entityId: resultId,
        parentEntityType: 'task', parentEntityId: existing.task_id,
        revisions: [{ tableName: 'task_result', recordPk: resultId, op: 'U', before: {}, after: {} }],
      })
    }

    if (updated.status === 'final') {
      await deliverFinalDelegatedTaskResultInTransaction({
        db: trx,
        tenantId,
        taskId: updated.task_id,
        resultId: updated.id,
      })
    }

    return this.mapTaskResultToResponse(updated as TaskResultRow)
  }

  publishResultEventAfterCommit(result: TaskResult, operation: 'created' | 'updated'): void {
    const isCreated = operation === 'created'
    publishTaskRealtimeEvent({
      tenantId: result.tenant_id,
      taskId: result.task_id,
      kind: isCreated ? 'task.result.created' : 'task.result.updated',
      source: isCreated ? 'task_service.createResult' : 'task_service.updateResult',
      payload: { result_id: result.id, status: result.status },
    })
  }

  async finalizeResult(
    resultId: string,
    tenantId: string,
    input?: { expectedUpdatedAt?: Date | string | null },
    actorContext?: RequestActorContext
  ): Promise<TaskResult> {
    const result = await this.updateResult(
      resultId,
      tenantId,
      {
        status: 'final',
        expectedUpdatedAt: input?.expectedUpdatedAt ?? null,
      },
      actorContext
    )
    publishTaskRealtimeEvent({
      tenantId: result.tenant_id,
      taskId: result.task_id,
      kind: 'task.result.finalized',
      source: 'task_service.finalizeResult',
      payload: { result_id: result.id, status: result.status },
    })
    return result
  }

  async attachResultRuntimeProvenance(
    resultId: string,
    tenantId: string,
    input: AttachTaskResultRuntimeProvenanceInput
  ): Promise<TaskResult> {
    const row = await getDatabase()
      .updateTable('task_result')
      .set({
        agent_session_id: input.agentSessionId ?? null,
        agent_session_run_id: input.agentSessionRunId ?? null,
        agent_session_step_id: input.agentSessionStepId ?? null,
        updated_at: new Date(),
      })
      .where('id', '=', resultId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirst()

    if (!row) {
      throw new OperationError('Task result not found', 'NOT_FOUND', 404)
    }

    const result = this.mapTaskResultToResponse(row as TaskResultRow)
    publishTaskRealtimeEvent({
      tenantId,
      taskId: result.task_id,
      kind: 'task.result.updated',
      source: 'task_service.attachResultRuntimeProvenance',
      payload: { result_id: result.id },
    })
    return result
  }

  async createSubtask(
    taskId: string,
    tenantId: string,
    input: {
      title: string
      assigneeUserProfileId?: string | null
      dueDate?: Date | null
      expectedTaskUpdatedAt?: Date | string | null
    },
    actorContext: RequestActorContext | undefined
  ): Promise<TaskSubtask> {
    const task = await this.getByIdForTenant(taskId, tenantId)
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }
    if (task.order_no != null) await assertWorkMayChange(getDatabase(), tenantId, taskId, actorContext)
    this.assertExpectedTimestamp({
      expected: input.expectedTaskUpdatedAt ?? null,
      actual: new Date(task.updated_at),
      resourceLabel: 'Task',
    })
    if (input.assigneeUserProfileId) {
      await this.assertUserProfileBelongsToTenant(
        getDatabase() as any,
        input.assigneeUserProfileId,
        tenantId
      )
    }

    const now = new Date()
    const nextOrderRow = await getDatabase()
      .selectFrom('task_subtask')
      .select((eb) => eb.fn.max<number>('sort_order').as('max_sort_order'))
      .where('task_id', '=', taskId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    const created = await getDatabase()
      .insertInto('task_subtask')
      .values({
        id: crypto.randomUUID(),
        task_id: taskId,
        tenant_id: tenantId,
        title: input.title,
        completed: false,
        status: 'pending',
        control_state: 'active',
        paused_at: null,
        stopped_at: null,
        blocked_reason: null,
        sort_order: (nextOrderRow?.max_sort_order ?? -1) + 1,
        assignee_user_profile_id: input.assigneeUserProfileId || null,
        due_date: input.dueDate || null,
        started_at: null,
        completed_at: null,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    const subtask = this.mapTaskSubtaskToResponse(created)
    publishTaskRealtimeEvent({
      tenantId,
      taskId,
      kind: 'task.subtask.created',
      source: 'task_service.createSubtask',
      payload: { subtask_id: subtask.id, status: subtask.status },
    })
    return subtask
  }

  async updateSubtask(
    taskId: string,
    subtaskId: string,
    tenantId: string,
    input: {
      title?: string
      completed?: boolean
      status?:
        | 'pending'
        | 'in_progress'
        | 'waiting_for_human'
        | 'waiting_for_ai'
        | 'blocked'
        | 'completed'
      blockedReason?: string | null
      sortOrder?: number
      assigneeUserProfileId?: string | null
      dueDate?: Date | null
      expectedTaskUpdatedAt?: Date | string | null
      expectedSubtaskUpdatedAt?: Date | string | null
    },
    actorContext: RequestActorContext | undefined
  ): Promise<TaskSubtask> {
    const task = await this.getByIdForTenant(taskId, tenantId)
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }
    if (task.order_no != null) await assertWorkMayChange(getDatabase(), tenantId, taskId, actorContext)

    const existing = await getDatabase()
      .selectFrom('task_subtask')
      .selectAll()
      .where('id', '=', subtaskId)
      .where('task_id', '=', taskId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
    }
    this.assertExpectedTimestamp({
      expected: input.expectedTaskUpdatedAt ?? null,
      actual: new Date(task.updated_at),
      resourceLabel: 'Task',
    })
    this.assertExpectedTimestamp({
      expected: input.expectedSubtaskUpdatedAt ?? null,
      actual: existing.updated_at,
      resourceLabel: 'Subtask',
    })
    const updateData: Record<string, unknown> = {
      updated_at: new Date(),
    }
    const now = new Date()

    if (input.title !== undefined) updateData.title = input.title
    if (input.sortOrder !== undefined) updateData.sort_order = input.sortOrder
    if (input.assigneeUserProfileId !== undefined) {
      if (input.assigneeUserProfileId) {
        await this.assertUserProfileBelongsToTenant(
          getDatabase() as any,
          input.assigneeUserProfileId,
          tenantId
        )
      }
      updateData.assignee_user_profile_id = input.assigneeUserProfileId
    }
    if (input.dueDate !== undefined) updateData.due_date = input.dueDate
    if (input.blockedReason !== undefined) updateData.blocked_reason = input.blockedReason

    const nextStatus =
      input.status !== undefined
        ? input.status
        : input.completed !== undefined
          ? input.completed
            ? 'completed'
            : existing.status === 'completed'
              ? 'pending'
              : existing.status
          : undefined

    if (nextStatus !== undefined) {
      updateData.status = nextStatus
      updateData.completed = nextStatus === 'completed'

      if (nextStatus === 'completed') {
        updateData.completed_at = now
        if (!existing.started_at) {
          updateData.started_at = now
        }
        if (input.blockedReason === undefined) {
          updateData.blocked_reason = null
        }
      } else {
        updateData.completed_at = null
        if (nextStatus === 'in_progress' && !existing.started_at) {
          updateData.started_at = now
        } else if (
          nextStatus === 'pending' ||
          nextStatus === 'waiting_for_human' ||
          nextStatus === 'waiting_for_ai' ||
          nextStatus === 'blocked'
        ) {
          updateData.started_at = nextStatus === 'pending' ? null : (existing.started_at ?? now)
        }
        if (nextStatus !== 'blocked' && input.blockedReason === undefined) {
          updateData.blocked_reason = null
        }
      }
    }

    const updated = await this.db.transaction().execute(async trx => {
      const row = await trx
        .updateTable('task_subtask')
        .set(updateData as any)
        .where('id', '=', subtaskId)
        .where('task_id', '=', taskId)
        .where('tenant_id', '=', tenantId)
        .where('updated_at', '=', existing.updated_at)
        .returningAll()
        .executeTakeFirstOrThrow()
      if (actorContext?.actorType === 'user' && (input.title !== undefined || input.blockedReason !== undefined)) {
        await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
          action: 'update', entityType: 'task_subtask', entityId: subtaskId,
          parentEntityType: 'task', parentEntityId: taskId,
          revisions: [{ tableName: 'task_subtask', recordPk: subtaskId, op: 'U', before: {}, after: {} }],
        })
      }
      return row
    })

    const subtask = this.mapTaskSubtaskToResponse(updated)
    publishTaskRealtimeEvent({
      tenantId,
      taskId,
      kind: 'task.subtask.updated',
      source: 'task_service.updateSubtask',
      payload: { subtask_id: subtask.id, status: subtask.status },
    })
    return subtask
  }

  async deleteSubtask(
    taskId: string,
    subtaskId: string,
    tenantId: string,
    input: {
      expectedTaskUpdatedAt?: Date | string | null
      expectedSubtaskUpdatedAt?: Date | string | null
    } | undefined,
    actorContext: RequestActorContext | undefined
  ): Promise<void> {
    const task = await this.getByIdForTenant(taskId, tenantId)
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }
    if (task.order_no != null) await assertWorkMayChange(getDatabase(), tenantId, taskId, actorContext)

    this.assertExpectedTimestamp({
      expected: input?.expectedTaskUpdatedAt ?? null,
      actual: new Date(task.updated_at),
      resourceLabel: 'Task',
    })

    const existing = await getDatabase()
      .selectFrom('task_subtask')
      .selectAll()
      .where('id', '=', subtaskId)
      .where('task_id', '=', taskId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Subtask not found', 'NOT_FOUND', 404)
    }
    this.assertExpectedTimestamp({
      expected: input?.expectedSubtaskUpdatedAt ?? null,
      actual: existing.updated_at,
      resourceLabel: 'Subtask',
    })

    const deleted = await getDatabase()
      .deleteFrom('task_subtask')
      .where('id', '=', subtaskId)
      .where('task_id', '=', taskId)
      .where('tenant_id', '=', tenantId)
      .where('updated_at', '=', existing.updated_at)
      .returning('id')
      .executeTakeFirst()

    if (!deleted) {
      throw new ConflictError('Subtask was modified by another request. Please refresh and retry.')
    }
    publishTaskRealtimeEvent({
      tenantId,
      taskId,
      kind: 'task.subtask.deleted',
      source: 'task_service.deleteSubtask',
      payload: { subtask_id: subtaskId },
    })
  }

  private async getCommentMentions(
    commentIds: string[],
    executor?: any
  ): Promise<Map<string, TaskCommentMention[]>> {
    if (!commentIds.length) {
      return new Map()
    }

    const db: any = executor || getDatabase()
    const rows = await db
      .selectFrom('task_comment_mention as mention')
      .leftJoin('user_profiles as profile', 'profile.id', 'mention.mentioned_user_profile_id')
      .leftJoin('agent as agent', 'agent.id', 'mention.mentioned_agent_id')
      .leftJoin('agent_user_override as override', (join: any) =>
        join
          .onRef('override.agent_id', '=', 'agent.id')
          .onRef('override.tenant_id', '=', 'mention.tenant_id')
      )
      .select([
        'mention.id as mention_id',
        'mention.task_comment_id',
        'mention.mentioned_user_profile_id',
        'mention.mentioned_agent_id',
        'profile.display_name as profile_display_name',
        'profile.full_name as profile_full_name',
        'profile.email as profile_email',
        'profile.avatar_url as profile_avatar_url',
        'agent.name as agent_name',
        'agent.display_name as agent_display_name',
        'agent.role as agent_role',
        'agent.role_name as agent_role_name',
        'agent.avatar_url as agent_avatar_url',
        'override.avatar_override as override_avatar_url',
      ])
      .where('mention.task_comment_id', 'in', commentIds)
      .execute()

    const grouped = new Map<string, TaskCommentMention[]>()
    rows.forEach((row: any) => {
      const label = row.mentioned_user_profile_id
        ? row.profile_full_name || row.profile_display_name || row.profile_email || 'User'
        : row.agent_display_name ||
          row.agent_name ||
          row.agent_role_name ||
          row.agent_role ||
          'AI Employee'
      const mention: TaskCommentMention = {
        id: row.mention_id,
        type: row.mentioned_user_profile_id ? 'user' : 'agent',
        user_profile_id: row.mentioned_user_profile_id ?? null,
        agent_id: row.mentioned_agent_id ?? null,
        label,
        avatar_url:
          row.profile_avatar_url || row.override_avatar_url || row.agent_avatar_url || null,
        subtitle: row.mentioned_user_profile_id
          ? 'Owner'
          : row.agent_role_name || row.agent_role || 'AI Employee',
      }
      const existing = grouped.get(row.task_comment_id) || []
      existing.push(mention)
      grouped.set(row.task_comment_id, existing)
    })
    return grouped
  }

  private async listCommentsForOwner(
    owner: CommentOwner,
    tenantId: string,
    executor?: any
  ): Promise<CommentMaterialization[]> {
    const db: any = executor || this.db
    const ownerColumn = owner.kind === 'task' ? 'comment.task_id' : 'comment.custom_record_id'
    const rows = await db
      .selectFrom('task_comment as comment')
      .leftJoin('user_profiles as profile', 'profile.id', 'comment.author_user_profile_id')
      .leftJoin('agent as agent', 'agent.id', 'comment.author_agent_id')
      .leftJoin('agent_user_override as override', (join: any) =>
        join
          .onRef('override.agent_id', '=', 'agent.id')
          .onRef('override.tenant_id', '=', 'comment.tenant_id')
      )
      .select([
        'comment.id',
        'comment.task_id',
        'comment.custom_record_id',
        'comment.tenant_id',
        'comment.parent_comment_id',
        'comment.body',
        'comment.author_user_profile_id',
        'comment.author_agent_id',
        'comment.created_at',
        'comment.updated_at',
        'profile.display_name as profile_display_name',
        'profile.full_name as profile_full_name',
        'profile.email as profile_email',
        'profile.avatar_url as profile_avatar_url',
        'agent.name as agent_name',
        'agent.display_name as agent_display_name',
        'agent.role as agent_role',
        'agent.role_name as agent_role_name',
        'agent.avatar_url as agent_avatar_url',
        'override.avatar_override as override_avatar_url',
      ])
      .where(ownerColumn, '=', owner.id)
      .where('comment.tenant_id', '=', tenantId)
      .where('comment.deleted_at', 'is', null)
      .orderBy('comment.created_at', 'asc')
      .execute()

    const mentionsByComment = await this.getCommentMentions(
      rows.map((row: any) => row.id),
      db
    )

    return rows.map((row: any) => ({
      id: row.id,
      task_id: row.task_id ?? null,
      custom_record_id: row.custom_record_id ?? null,
      tenant_id: row.tenant_id,
      parent_comment_id: row.parent_comment_id,
      body: row.body,
      author_type: row.author_user_profile_id ? 'user' : 'agent',
      author_user_profile_id: row.author_user_profile_id,
      author_agent_id: row.author_agent_id,
      author_label: row.author_user_profile_id
        ? row.profile_full_name || row.profile_display_name || row.profile_email || 'User'
        : row.agent_display_name ||
          row.agent_name ||
          row.agent_role_name ||
          row.agent_role ||
          'AI Employee',
      author_avatar_url:
        row.profile_avatar_url || row.override_avatar_url || row.agent_avatar_url || null,
      author_subtitle: row.author_user_profile_id
        ? 'Owner'
        : row.agent_role_name || row.agent_role || 'AI Employee',
      mentions: mentionsByComment.get(row.id) || [],
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    }))
  }

  async listComments(taskId: string, tenantId: string, executor?: any): Promise<TaskComment[]> {
    const task = await this.getByIdForTenant(taskId, tenantId)
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }

    const rows = await this.listCommentsForOwner(
      { kind: 'task', id: taskId },
      tenantId,
      executor || getDatabase()
    )
    return rows.map((row) => {
      if (!row.task_id) {
        throw new OperationError('Task comment owner is invalid', 'COMMENT_OWNER_INVALID', 500)
      }
      return {
        id: row.id,
        task_id: row.task_id,
        tenant_id: row.tenant_id,
        parent_comment_id: row.parent_comment_id,
        body: row.body,
        author_type: row.author_type,
        author_user_profile_id: row.author_user_profile_id,
        author_agent_id: row.author_agent_id,
        author_label: row.author_label,
        author_avatar_url: row.author_avatar_url,
        author_subtitle: row.author_subtitle,
        mentions: row.mentions,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }
    })
  }

  async listBoardRecordComments(
    recordId: string,
    tenantId: string,
    executor?: any
  ): Promise<BoardRecordComment[]> {
    const db: any = executor || this.db
    const record = await db
      .selectFrom('custom_entity_record')
      .select('id')
      .where('id', '=', recordId)
      .where('tenant_id', '=', tenantId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!record) throw new OperationError('Board record not found', 'NOT_FOUND', 404)

    const rows = await this.listCommentsForOwner({ kind: 'record', id: recordId }, tenantId, db)
    return rows.map((row) => {
      if (!row.custom_record_id) {
        throw new OperationError(
          'Board record comment owner is invalid',
          'COMMENT_OWNER_INVALID',
          500
        )
      }
      return {
        id: row.id,
        record_id: row.custom_record_id,
        tenant_id: row.tenant_id,
        parent_comment_id: row.parent_comment_id,
        body: row.body,
        author_type: row.author_type,
        author_user_profile_id: row.author_user_profile_id,
        author_agent_id: row.author_agent_id,
        author_label: row.author_label,
        author_avatar_url: row.author_avatar_url,
        author_subtitle: row.author_subtitle,
        mentions: row.mentions,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }
    })
  }

  /** Resolve @name tokens against the same tenant-local users and active employees as Task comments. */
  async resolveCommentMentionsFromBody(
    tenantId: string,
    body: string
  ): Promise<Array<{ userProfileId: string | null; agentId: string | null }>> {
    const normalize = (value: string) =>
      value
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\s._-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    const tokens = new Set<string>()
    for (const match of body.matchAll(/@([^\s@][^\n\r\t]*)/g)) {
      const token = normalize((match[1] || '').trim().replace(/[.,:;!?]+$/g, ''))
      if (token) tokens.add(token)
    }
    if (!tokens.size) return []

    const db: any = this.db
    const [userResult, agents] = await Promise.all([
      sql<{
        id: string
        display_name: string | null
        full_name: string | null
        email: string | null
      }>`
        select id, display_name, full_name, email
        from user_profiles
        where tenant_id = ${tenantId}
          and not exists (select 1 from guest_access g where g.account_user_id = user_profiles.user_id)
      `.execute(db),
      db
        .selectFrom('agent')
        .select(['id', 'name', 'display_name', 'role', 'role_name', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .execute(),
    ])

    const mentions: Array<{ userProfileId: string | null; agentId: string | null }> = []
    const seen = new Set<string>()
    for (const user of userResult.rows) {
      const candidates = [user.display_name, user.full_name, user.email?.split('@')[0] ?? null]
        .filter((value): value is string => Boolean(value))
        .map(normalize)
      if (!candidates.some((candidate) => tokens.has(candidate))) continue
      const key = `user:${user.id}`
      if (seen.has(key)) continue
      seen.add(key)
      mentions.push({ userProfileId: user.id, agentId: null })
    }
    for (const agent of agents) {
      const candidates = [agent.display_name, agent.name, agent.role_name, agent.role]
        .filter((value): value is string => Boolean(value))
        .map(normalize)
      if (!candidates.some((candidate: string) => tokens.has(candidate))) continue
      const key = `agent:${agent.id}`
      if (seen.has(key)) continue
      seen.add(key)
      mentions.push({ userProfileId: null, agentId: agent.id })
    }
    return mentions
  }

  async getHistory(taskId: string, tenantId: string): Promise<TaskHistoryEntry[]> {
    const task = await this.getByIdForTenant(taskId, tenantId)
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }

    const db: any = getDatabase()
    const rows = await db
      .selectFrom('audit_revisions as revision')
      .innerJoin('audit_activity as activity', 'activity.id', 'revision.activity_id')
      .leftJoin('task_subtask as subtask', (join: any) =>
        join.on(sql<boolean>`subtask.id::text = revision.record_pk::text`)
      )
      .leftJoin('user_profiles as profile', (join: any) =>
        join
          .on(sql<boolean>`profile.user_id::text = activity.actor_id::text`)
          .onRef('profile.tenant_id', '=', 'activity.tenant_id')
      )
      .leftJoin('agent as agent', (join: any) =>
        join.on(sql<boolean>`agent.id::text = activity.actor_id::text`)
      )
      .leftJoin('agent_user_override as override', (join: any) =>
        join
          .onRef('override.agent_id', '=', 'agent.id')
          .onRef('override.tenant_id', '=', 'activity.tenant_id')
      )
      .select([
        'revision.id',
        'revision.activity_id',
        'revision.table_name',
        'revision.record_pk',
        'revision.op',
        'revision.patch',
        'revision.before',
        'revision.after',
        'revision.changed_fields',
        'activity.action',
        'activity.actor_type',
        'activity.created_at',
        'profile.display_name as profile_display_name',
        'profile.full_name as profile_full_name',
        'profile.email as profile_email',
        'profile.avatar_url as profile_avatar_url',
        'agent.name as agent_name',
        'agent.display_name as agent_display_name',
        'agent.role as agent_role',
        'agent.role_name as agent_role_name',
        'agent.avatar_url as agent_avatar_url',
        'override.avatar_override as override_avatar_url',
        'subtask.title as subtask_title',
      ])
      .where('revision.tenant_id', '=', tenantId)
      .where((eb: any) =>
        eb.or([
          eb.and([eb('revision.table_name', '=', 'task'), eb('revision.record_pk', '=', taskId)]),
          eb.and([
            eb('revision.table_name', '=', 'task_subtask'),
            eb('subtask.task_id', '=', taskId),
          ]),
        ])
      )
      .orderBy('activity.created_at', 'desc')
      .orderBy('revision.created_at', 'desc')
      .execute()

    return rows.map((row: any) => {
      const actorType =
        row.actor_type === 'ai_employee' ? 'agent' : row.actor_type === 'user' ? 'user' : 'system'

      const actorLabel =
        actorType === 'user'
          ? row.profile_full_name || row.profile_display_name || row.profile_email || 'User'
          : actorType === 'agent'
            ? row.agent_display_name ||
              row.agent_name ||
              row.agent_role_name ||
              row.agent_role ||
              'AI Employee'
            : 'System'

      const actorAvatarUrl =
        actorType === 'user'
          ? row.profile_avatar_url || null
          : actorType === 'agent'
            ? row.override_avatar_url || row.agent_avatar_url || null
            : null

      const actorSubtitle =
        actorType === 'user'
          ? 'Owner'
          : actorType === 'agent'
            ? row.agent_role_name || row.agent_role || 'AI Employee'
            : 'System'

      const before = publicTaskAuditRecord(row.before)
      const after = publicTaskAuditRecord(row.after)
      const patch = publicTaskAuditRecord(row.patch) ?? {}
      const changedFields = Array.isArray(row.changed_fields)
        ? row.changed_fields.filter((field: string) => field !== 'work_capture_handover')
        : []
      const entity = row.table_name === 'task_subtask' ? 'subtask' : 'task'
      const fallbackTitle =
        (after?.title as string | undefined) ||
        (before?.title as string | undefined) ||
        row.subtask_title ||
        (entity === 'task' ? 'Task' : 'Subtask')

      return {
        id: row.id,
        activity_id: row.activity_id,
        ...(row.patch?.principal_mail_provenance?.kind === 'principal_mail'
          ? { principal_mail_provenance: row.patch.principal_mail_provenance }
          : {}),
        entity,
        entity_id: row.record_pk,
        label: fallbackTitle,
        action: row.action,
        op: row.op,
        actor_type: actorType,
        actor_label: actorLabel,
        actor_avatar_url: actorAvatarUrl,
        actor_subtitle: actorSubtitle,
        changed_fields: changedFields,
        before,
        after,
        patch,
        created_at: row.created_at.toISOString(),
      } satisfies TaskHistoryEntry
    })
  }

  private async createCommentForOwner(input: {
    owner: CommentOwner
    tenantId: string
    userId?: string | null
    authorAgentId?: string | null
    parentCommentId?: string | null
    body: string
    mentions?: Array<{ userProfileId?: string | null; agentId?: string | null }>
    db: any
  }): Promise<{
    comment: TaskComment | BoardRecordComment
    authorUserProfileId: string | null
  }> {
    const body = input.body.trim()
    if (!body) {
      throw new OperationError('Comment body is required', 'VALIDATION_ERROR', 400)
    }

    let authorUserProfileIdForNotification: string | null = null
    const comment = await input.db.transaction().execute(async (trx: any) => {
      const now = new Date()
      if (input.owner.kind === 'record') {
        const writableRecord = await trx
          .selectFrom('custom_entity_record as record')
          .innerJoin(
            'entity_type_definition as entity_type',
            'entity_type.id',
            'record.entity_type_id'
          )
          .select('record.id')
          .where('record.id', '=', input.owner.id)
          .where('record.tenant_id', '=', input.tenantId)
          .where('record.archived_at', 'is', null)
          .where('entity_type.tenant_id', '=', input.tenantId)
          .where('entity_type.entity_kind', '=', 'custom')
          .where('entity_type.backing_type', '=', 'generic_record')
          .where('entity_type.status', '=', 'active')
          .where('entity_type.archived_at', 'is', null)
          .forShare()
          .executeTakeFirst()
        if (!writableRecord) {
          throw new OperationError('Board record not found', 'NOT_FOUND', 404)
        }
      }
      let authorUserProfileId: string | null = null
      let authorAgentId: string | null = null

      const author = input.userId ? recordedAuthor('user', input.userId) : null
      if (author?.actorType === 'ai_employee') {
        authorAgentId = author.actorId
      } else if (author) {
        authorUserProfileId = await this.getUserProfileIdForUserId(
          trx,
          author.actorId,
          input.tenantId
        )
        authorUserProfileIdForNotification = authorUserProfileId
      } else if (input.authorAgentId) {
        await this.assertAgentBelongsToTenant(trx, input.authorAgentId, input.tenantId)
        authorAgentId = input.authorAgentId
        if (input.owner.kind === 'task') {
          const named = await commentAuthor(trx, input.tenantId, input.owner.id, input.authorAgentId)
          authorAgentId = named.author_agent_id
          authorUserProfileId = authorUserProfileIdForNotification = named.author_user_profile_id
        }
      } else {
        throw new OperationError('Comment author is required', 'VALIDATION_ERROR', 400)
      }

      if (input.parentCommentId) {
        const parentOwnerColumn = input.owner.kind === 'task' ? 'task_id' : 'custom_record_id'
        const parent = await trx
          .selectFrom('task_comment')
          .select(['id'])
          .where('id', '=', input.parentCommentId)
          .where(parentOwnerColumn, '=', input.owner.id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        if (!parent) {
          throw new OperationError('Parent comment not found', 'NOT_FOUND', 404)
        }
      }

      const nowValues = {
        id: crypto.randomUUID(),
        task_id: input.owner.kind === 'task' ? input.owner.id : null,
        custom_record_id: input.owner.kind === 'record' ? input.owner.id : null,
        tenant_id: input.tenantId,
        parent_comment_id: input.parentCommentId || null,
        body,
        author_user_profile_id: authorUserProfileId,
        author_agent_id: authorAgentId,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      }
      const created = await trx
        .insertInto('task_comment')
        .values(nowValues)
        .returning('id')
        .executeTakeFirstOrThrow()

      for (const mention of input.mentions || []) {
        if (mention.userProfileId && mention.agentId) {
          throw new OperationError(
            'Mention target can be either a user or AI employee, not both',
            'VALIDATION_ERROR',
            400
          )
        }
        if (mention.userProfileId) {
          await this.assertUserProfileBelongsToTenant(
            trx as any,
            mention.userProfileId,
            input.tenantId
          )
        }
        if (mention.agentId) {
          await this.assertAgentBelongsToTenant(trx, mention.agentId, input.tenantId)
        }
        if (!mention.userProfileId && !mention.agentId) continue
        await trx
          .insertInto('task_comment_mention')
          .values({
            id: crypto.randomUUID(),
            tenant_id: input.tenantId,
            task_comment_id: created.id,
            mentioned_user_profile_id: mention.userProfileId || null,
            mentioned_agent_id: mention.agentId || null,
            created_at: now,
          })
          .execute()
      }

      if (input.owner.kind === 'task') {
        await trx
          .updateTable('task')
          .set({ updated_at: now })
          .where('id', '=', input.owner.id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .execute()
      }

      const materialized = (await this.listCommentsForOwner(input.owner, input.tenantId, trx)).find(
        (row) => row.id === created.id
      )
      if (!materialized) {
        throw new OperationError(
          'Comment was created but could not be materialized',
          'COMMENT_MATERIALIZATION_FAILED',
          500
        )
      }

      if (input.owner.kind === 'task') {
        if (!materialized.task_id) {
          throw new OperationError('Task comment owner is invalid', 'COMMENT_OWNER_INVALID', 500)
        }
        const taskComment: TaskComment = {
          id: materialized.id,
          task_id: materialized.task_id,
          tenant_id: materialized.tenant_id,
          parent_comment_id: materialized.parent_comment_id,
          body: materialized.body,
          author_type: materialized.author_type,
          author_user_profile_id: materialized.author_user_profile_id,
          author_agent_id: materialized.author_agent_id,
          author_label: materialized.author_label,
          author_avatar_url: materialized.author_avatar_url,
          author_subtitle: materialized.author_subtitle,
          mentions: materialized.mentions,
          created_at: materialized.created_at,
          updated_at: materialized.updated_at,
        }
        publishTaskRealtimeEvent({
          tenantId: input.tenantId,
          taskId: input.owner.id,
          kind: 'task.comment.created',
          source: 'task_service.createComment',
          payload: {
            comment_id: taskComment.id,
            parent_comment_id: taskComment.parent_comment_id,
          },
        })
        return { comment: taskComment, authorUserProfileId: authorUserProfileIdForNotification }
      }

      if (!materialized.custom_record_id) {
        throw new OperationError(
          'Board record comment owner is invalid',
          'COMMENT_OWNER_INVALID',
          500
        )
      }
      const boardRecordComment: BoardRecordComment = {
        id: materialized.id,
        record_id: materialized.custom_record_id,
        tenant_id: materialized.tenant_id,
        parent_comment_id: materialized.parent_comment_id,
        body: materialized.body,
        author_type: materialized.author_type,
        author_user_profile_id: materialized.author_user_profile_id,
        author_agent_id: materialized.author_agent_id,
        author_label: materialized.author_label,
        author_avatar_url: materialized.author_avatar_url,
        author_subtitle: materialized.author_subtitle,
        mentions: materialized.mentions,
        created_at: materialized.created_at,
        updated_at: materialized.updated_at,
      }
      return {
        comment: boardRecordComment,
        authorUserProfileId: authorUserProfileIdForNotification,
      }
    })

    return comment
  }

  async createComment(input: {
    taskId: string
    tenantId: string
    userId?: string | null
    authorAgentId?: string | null
    parentCommentId?: string | null
    body: string
    mentions?: Array<{ userProfileId?: string | null; agentId?: string | null }>
    expectedTaskUpdatedAt?: Date | string | null
  }): Promise<TaskComment> {
    const task = await this.getByIdForTenant(input.taskId, input.tenantId)
    if (!task) {
      throw new OperationError('Task not found', 'NOT_FOUND', 404)
    }
    this.assertExpectedTimestamp({
      expected: input.expectedTaskUpdatedAt ?? null,
      actual: new Date(task.updated_at),
      resourceLabel: 'Task',
    })

    const created = await this.createCommentForOwner({
      owner: { kind: 'task', id: input.taskId },
      tenantId: input.tenantId,
      userId: input.userId,
      authorAgentId: input.authorAgentId,
      parentCommentId: input.parentCommentId,
      body: input.body,
      mentions: input.mentions,
      db: getDatabase(),
    })
    const comment = created.comment as TaskComment

    void notificationService
      .notifyCommentMentions({
        tenantId: input.tenantId,
        taskId: input.taskId,
        commentId: comment.id,
        authorUserProfileId: created.authorUserProfileId,
        mentions: input.mentions,
      })
      .catch((error) =>
        console.error('[NotificationService] Failed to notify task comment mentions', {
          taskId: input.taskId,
          commentId: comment.id,
          error,
        })
      )

    return comment
  }

  async createBoardRecordComment(input: {
    recordId: string
    tenantId: string
    userId: string
    parentCommentId?: string | null
    body: string
    mentions?: Array<{ userProfileId?: string | null; agentId?: string | null }>
  }): Promise<BoardRecordComment> {
    const record = await this.db
      .selectFrom('custom_entity_record')
      .select('id')
      .where('id', '=', input.recordId)
      .where('tenant_id', '=', input.tenantId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!record) throw new OperationError('Board record not found', 'NOT_FOUND', 404)

    const created = await this.createCommentForOwner({
      owner: { kind: 'record', id: input.recordId },
      tenantId: input.tenantId,
      userId: input.userId,
      parentCommentId: input.parentCommentId,
      body: input.body,
      mentions: input.mentions,
      db: this.db,
    })
    return created.comment as BoardRecordComment
  }

  private async loadTaskTreeRows(
    executor: Kysely<Database> | Transaction<Database>,
    rootTaskId: string,
    tenantId: string
  ): Promise<TaskRow[]> {
    const result = await sql<TaskRow>`
      WITH RECURSIVE task_tree AS (
        SELECT *
        FROM task
        WHERE id = ${rootTaskId}
          AND tenant_id = ${tenantId}
          AND deleted_at IS NULL

        UNION ALL

        SELECT child.*
        FROM task child
        INNER JOIN task_tree parent
          ON child.parent_task_id = parent.id
         AND child.tenant_id = parent.tenant_id
        WHERE child.deleted_at IS NULL
      )
      SELECT *
      FROM task_tree
    `.execute(executor)

    return result.rows as TaskRow[]
  }

  private async setTaskTreeControlState(
    id: string,
    tenantId: string,
    controlState: 'active' | 'paused' | 'stopped',
    actorContext?: RequestActorContext,
    options?: {
      archive?: boolean
      authorization?: { actorUserId: string; tenantAdmin: boolean }
      ownHold?: boolean
    }
  ): Promise<TaskControlStateResult> {
    const now = new Date()
    let affectedTaskIds: string[] = []
    let affectedSubtaskIds: string[] = []
    let archivedTaskIds: string[] = []

    await this.db.transaction().execute(async (trx) => {
      if (controlState === 'stopped' && options?.authorization) {
        const rootTask = await trx
          .selectFrom('task')
          .select(['tenant_id', 'created_by_user_profile_id', 'assignee_user_profile_id'])
          .where('id', '=', id)
          .where('tenant_id', '=', tenantId)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()

        if (!rootTask) {
          throw new OperationError('Task not found', 'NOT_FOUND', 404)
        }
        await this.requireTaskStopAuthorization(
          trx,
          rootTask as Pick<
            TaskRow,
            'tenant_id' | 'created_by_user_profile_id' | 'assignee_user_profile_id'
          >,
          tenantId,
          actorContext,
          options.authorization
        )
      }

      const tree = await this.loadTaskTreeRows(trx, id, tenantId)
      const taskRows = options?.ownHold ? tree.filter((row) => row.id === id) : tree
      if (!taskRows.length) {
        throw new OperationError('Task not found', 'NOT_FOUND', 404)
      }

      for (const row of taskRows) {
        if (row.order_no != null) {
          await assertOrderMayChange(trx, tenantId, row.id, actorContext, controlState === 'stopped' ? 'settles' : 'wording')
          if (controlState === 'active' && row.control_state !== 'active' && !options?.ownHold) {
            await assertMayLetGoOn(trx, tenantId, row.initiative_id ?? null, actorContext)
          }
        }
      }

      affectedTaskIds = taskRows.map((row) => row.id)
      const beforeById = new Map(taskRows.map((row) => [row.id, row]))
      const context = resolveMutationContext(tenantId, actorContext)
      const archive = controlState === 'stopped' && options?.archive === true

      const taskUpdateData: Record<string, unknown> = {
        control_state: controlState,
        paused_at: controlState === 'paused' ? now : null,
        stopped_at: controlState === 'stopped' ? now : null,
        updated_at: now,
      }
      if (archive) {
        taskUpdateData.deleted_at = now
      }

      const updatedTasks = (await trx
        .updateTable('task')
        .set(taskUpdateData as any)
        .where('tenant_id', '=', tenantId)
        .where('id', 'in', affectedTaskIds)
        .where('deleted_at', 'is', null)
        .returningAll()
        .execute()) as unknown as TaskRow[]

      archivedTaskIds = archive ? updatedTasks.map((row) => row.id) : []
      if (archive) {
        for (const updated of updatedTasks) {
          await boardMembershipService.tombstoneTask(trx, tenantId, updated.id)
        }
      }

      const updatedSubtasks = (await trx
        .updateTable('task_subtask')
        .set({
          control_state: controlState,
          paused_at: controlState === 'paused' ? now : null,
          stopped_at: controlState === 'stopped' ? now : null,
          updated_at: now,
        } as any)
        .where('tenant_id', '=', tenantId)
        .where('task_id', 'in', affectedTaskIds)
        .returning(['id', 'task_id', 'control_state'])
        .execute()) as Array<{ id: string; task_id: string; control_state: string }>

      affectedSubtaskIds = updatedSubtasks.map((row) => row.id)

      await agentSessionRepository.updateTaskControlSessions(agentSessionRepository.agentSessionScope(tenantId, trx), { controlState, now, taskIds: affectedTaskIds })

      if (controlState === 'stopped') {
        for (const taskId of affectedTaskIds) {
          await closeAsksOfEndedSessions(trx, {
            tenantId, taskId, reason: archive ? 'task_deleted' : 'task_stopped',
          })
        }
      }

      await auditLogService.logMutation(trx, context, {
        action: archive ? 'soft_delete' : 'update',
        entityType: 'task',
        entityId: id,
        revisions: [
          ...updatedTasks.map((updated) => ({
            tableName: 'task',
            recordPk: updated.id,
            op: 'U' as const,
            before: beforeById.get(updated.id) as unknown as Record<string, unknown>,
            after: updated as unknown as Record<string, unknown>,
          })),
        ],
      })

      for (const updated of updatedTasks) {
        const before = beforeById.get(updated.id)
        await this.emitTaskActivityEvent(trx, context, updated as unknown as TaskRow, {
          eventType:
            controlState === 'active'
              ? 'task.resumed'
              : controlState === 'paused'
                ? 'task.paused'
                : archive
                  ? 'task.stopped_archived'
                  : 'task.stopped',
          action:
            controlState === 'active'
              ? 'resumed'
              : controlState === 'paused'
                ? 'paused'
                : archive
                  ? 'stopped_archived'
                  : 'stopped',
          metadata: {
            control_state_before: before?.control_state ?? 'active',
            control_state_after: controlState,
            task_tree_root_id: id,
            archive,
          },
        })
      }

      if (!updatedTasks.some((row) => row.id === id)) {
        throw new OperationError('Task not found after control-state update', 'NOT_FOUND', 404)
      }
    })

    if (archivedTaskIds.length) workNeedsYouChanged(tenantId)
    const hydratedTask = archivedTaskIds.includes(id)
      ? null
      : await this.getTaskForTenant(id, tenantId)
    if (!hydratedTask) {
      const archivedRoot = await this.db
        .selectFrom('task')
        .selectAll()
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()
      if (!archivedRoot) {
        throw new OperationError('Task not found after control-state update', 'NOT_FOUND', 404)
      }
      return {
        task: this.mapTaskToResponse(archivedRoot as unknown as TaskRow),
        affectedTaskIds,
        affectedSubtaskIds,
        archivedTaskIds,
      }
    }

    for (const taskId of affectedTaskIds) {
      publishTaskRealtimeEvent({
        tenantId,
        taskId,
        kind:
          controlState === 'active'
            ? 'task.resumed'
            : controlState === 'paused'
              ? 'task.paused'
              : options?.archive
                ? 'task.stopped_archived'
                : 'task.stopped',
        source: 'task_service.control_state',
        payload: {
          control_state: controlState,
          root_task_id: id,
          archived: archivedTaskIds.includes(taskId),
        },
      })
      if (archivedTaskIds.includes(taskId)) {
        await getKnowledgeJobService().invalidatePrimaryEntity(tenantId, 'task', taskId)
      } else {
        void getKnowledgeJobService()
          .enqueueEntityRefresh({
            tenantId,
            entityType: 'task',
            entityId: taskId,
            source: 'task_service.control_state',
          })
          .catch((error) =>
            console.error('[KnowledgeJobService] Failed to enqueue task control-state refresh', {
              taskId,
              error,
            })
          )
      }
    }

    return {
      task: hydratedTask,
      affectedTaskIds,
      affectedSubtaskIds,
      archivedTaskIds,
    }
  }

  /** `ownHold`: SARA holds only this order while she changes it, and ends her own hold afterwards. */
  async pauseTaskTree(
    id: string,
    tenantId: string,
    actorContext?: RequestActorContext,
    options?: { ownHold?: boolean }
  ): Promise<TaskControlStateResult> {
    return this.setTaskTreeControlState(id, tenantId, 'paused', actorContext, options)
  }

  async resumeTaskTree(
    id: string,
    tenantId: string,
    actorContext?: RequestActorContext,
    options?: { ownHold?: boolean }
  ): Promise<TaskControlStateResult> {
    return this.setTaskTreeControlState(id, tenantId, 'active', actorContext, options)
  }

  async stopTaskTree(
    id: string,
    tenantId: string,
    actorContext?: RequestActorContext,
    options?: {
      archive?: boolean
      authorization?: { actorUserId: string; tenantAdmin: boolean }
    }
  ): Promise<TaskControlStateResult> {
    return this.setTaskTreeControlState(id, tenantId, 'stopped', actorContext, options)
  }

  /**
   * Delete a task (soft delete)
   */
  async delete(id: string, tenantId: string, actorContext?: RequestActorContext): Promise<void> {
    await this.db
      .transaction()
      .execute((trx) => this.deleteWithinTransaction(trx, id, tenantId, actorContext))
    await this.afterTaskDeleteCommitted(id, tenantId)
  }

  /** Canonical soft-delete body reused by handover Undo in the capture-owned transaction. */
  async deleteWithinTransaction(
    trx: Transaction<Database>,
    id: string,
    tenantId: string,
    actorContext?: RequestActorContext
  ): Promise<void> {
    const existingWithVersion = await trx
      .selectFrom('task')
      .selectAll()
      .select(sql<string>`updated_at::text`.as('updated_at_version'))
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!existingWithVersion) {
      throw new OperationError('Task not found', 'NOT_FOUND')
    }
    const { updated_at_version: existingUpdatedAtVersion, ...existing } = existingWithVersion
    if (existing.order_no != null) await assertOrderMayChange(trx, tenantId, id, actorContext, 'settles')

    const context = resolveMutationContext(existing.tenant_id, actorContext)
    const deleted = await trx
      .updateTable('task')
      .set({
        deleted_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`updated_at = ${existingUpdatedAtVersion}::timestamptz`)
      .returningAll()
      .executeTakeFirst()

    if (!deleted) {
      await telemetryService.logConflict(context, 'task', id)
      throw new ConflictError('Task was modified by another request. Please refresh and retry.')
    }
    await boardMembershipService.tombstoneTask(trx, tenantId, id)

    await closeAsksOfEndedSessions(trx, { tenantId, taskId: id, reason: 'task_deleted' })

    await auditLogService.logMutation(trx, context, {
      action: 'soft_delete',
      entityType: 'task',
      entityId: deleted.id,
      revisions: [
        {
          tableName: 'task',
          recordPk: deleted.id,
          op: 'U',
          before: existing as unknown as Record<string, unknown>,
          after: deleted as unknown as Record<string, unknown>,
        },
      ],
    })

    await this.emitTaskActivityEvent(trx, context, deleted as unknown as TaskRow, {
      eventType: 'task.archived',
      action: 'archived',
      metadata: {
        status_before: existing.status,
        deleted_at: deleted.deleted_at?.toISOString() ?? null,
      },
    })
  }

  async afterTaskDeleteCommitted(id: string, tenantId: string): Promise<void> {
    await getKnowledgeJobService().invalidatePrimaryEntity(tenantId, 'task', id)
    publishTaskRealtimeEvent({
      tenantId,
      taskId: id,
      kind: 'task.deleted',
      source: 'task_service.delete',
    })
    workNeedsYouChanged(tenantId)
  }

  /**
   * Move task to a different status (for Kanban drag-and-drop)
   */
  async moveTask(
    id: string,
    newStatus: string | undefined,
    actorContext: RequestActorContext | undefined,
    tenantId: string,
    input?: Pick<UpdateTaskInput, 'expectedUpdatedAt' | 'statusId' | 'waitingReason'>
  ): Promise<Task> {
    return this.update(
      id,
      { ...input, status: newStatus as TaskWorkflowStatusKey | undefined },
      actorContext,
      tenantId
    )
  }

  /**
   * Get tasks grouped by status (for Kanban board)
   */
  async getTasksByStatus(filters: TaskFilters): Promise<Record<string, Task[]>> {
    const tasks = await this.list(filters)

    const grouped: Record<string, Task[]> = {
      backlog: [],
      todo: [],
      in_progress: [],
      review: [],
      done: [],
      cancelled: [],
    }

    for (const task of tasks) {
      if (grouped[task.status]) {
        grouped[task.status].push(task)
      }
    }

    return grouped
  }

  /**
   * Map database row to API response format
   */
  private mapTaskToResponse(
    task: TaskRow,
    subtaskStats?: { total: number; completed: number },
    childTaskCount = 0,
    commentCount?: number,
    creatorMeta?: {
      type: 'user' | 'agent' | 'system' | null
      label: string | null
      avatarUrl: string | null
      subtitle: string | null
    },
    aiEmployeeActive = false
  ): Task {
    const statusDisplay = legacyTaskStatusDisplay[task.status as TaskWorkflowStatusKey]
    const assigneeId = this.getTaskContactId(task)
    const origin = task.origin_kind
      ? { origin_kind: task.origin_kind, origin_ref: task.origin_ref ?? null }
      : null
    return {
      id: task.id,
      parent_task_id: task.parent_task_id,
      person_id: assigneeId,
      contact_id: assigneeId,
      company_id: task.company_id,
      assignee_user_profile_id: task.assignee_user_profile_id,
      assigned_agent_id: task.assigned_agent_id,
      ai_assignment_mode: task.ai_assignment_mode,
      ai_routing_keys: task.ai_routing_keys,
      ai_assignment_source: task.ai_assignment_source,
      ai_assignment_version: task.ai_assignment_version,
      created_by_user_profile_id: task.created_by_user_profile_id,
      created_by_agent_id: task.created_by_agent_id,
      opened_by_type: creatorMeta?.type ?? null,
      opened_by_label: creatorMeta?.label ?? null,
      opened_by_avatar_url: creatorMeta?.avatarUrl ?? null,
      opened_by_subtitle: creatorMeta?.subtitle ?? null,
      board_id: task.board_id,
      area_id: task.area_id ?? null,
      category_id: task.category_id ?? null,
      milestone_id: task.milestone_id ?? null,
      tag_ids: task.tag_ids,
      goal_id: task.goal_id,
      project_id: task.project_id,
      initiative_id: task.initiative_id,
      hat_id: task.hat_id,
      origin_proposal_id: task.origin_proposal_id,
      agent_loop_version: task.agent_loop_version,
      title: task.title,
      description: task.description,
      status: task.status,
      status_id: task.status_id ?? null,
      status_group: task.status_group ?? statusDisplay?.group,
      status_label: task.status_label ?? statusDisplay?.label,
      waiting_reason: task.waiting_reason ?? null,
      closed_reason: task.closed_reason ?? null,
      origin,
      not_reviewed: task.review_state === 'not_reviewed' ? origin : null,
      order_no: task.order_no ?? null,
      blocked_reason: task.blocked_reason ?? null,
      control_state: task.control_state || 'active',
      paused_at: task.paused_at?.toISOString() || null,
      stopped_at: task.stopped_at?.toISOString() || null,
      start_date: task.start_date?.toISOString() ?? null,
      effort_minutes: task.effort_minutes ?? null,
      due_date: task.due_date?.toISOString() || null,
      priority: task.priority,
      completed_at: task.completed_at?.toISOString() || null,
      tenant_id: task.tenant_id,
      subtask_total: subtaskStats?.total ?? 0,
      completed_subtask_count: subtaskStats?.completed ?? 0,
      child_task_count: childTaskCount,
      comment_count: commentCount ?? 0,
      ai_employee_active: aiEmployeeActive,
      created_at: task.created_at.toISOString(),
      updated_at: task.updated_at.toISOString(),
      deleted_at: task.deleted_at?.toISOString() || null,
    }
  }
}

export const taskService = new TaskService()
