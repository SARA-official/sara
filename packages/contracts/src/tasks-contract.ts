import { z } from 'zod'
import type { ApiErrorEnvelope } from './api-error'
import { TASK_LABEL_KEYS, TASK_WORKFLOW_STATUS_KEYS, type TaskLabelKey, type TaskWorkflowStatusKey } from './task-keys'

export * from './task-keys'

export const TaskAcceptanceCriterionWriteSchema = z.object({
  text: z.string().trim().min(1),
  met: z.boolean().optional(),
  evidence_text: z.string().nullable().transform((text) => text?.trim() ? text : null).optional(),
  evidence_url: z.string().url().nullable().optional(),
  sort_order: z.number().int().safe().optional(),
  /** Why a check is not met; null = not checked yet. Setting it takes back `met`. */
  unmet_state: z.enum(['failed', 'not_measurable_yet']).nullable().optional(),
  /** What the acceptor found. */
  note: z.string().nullable().transform((text) => text?.trim() ? text.trim() : null).optional(),
}).strict()

export const TaskAcceptanceCriterionPatchSchema = TaskAcceptanceCriterionWriteSchema.partial()

export const TaskAcceptanceCriterionSchema = TaskAcceptanceCriterionWriteSchema.extend({
  id: z.string().uuid(),
  met: z.boolean(),
  evidence_text: z.string().nullable(),
  evidence_url: z.string().url().nullable(),
  sort_order: z.number().int(),
  note: z.string().nullable().optional(),
})

export const TaskAcceptanceSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  met: z.number().int().nonnegative(),
  with_evidence: z.number().int().nonnegative(),
})

export const TaskCloseNotReadyDetailsSchema = z.object({
  code: z.literal('TASK_CLOSE_NOT_READY'),
  reasons: z.array(z.string()),
})

export type TaskAcceptanceCriterion = z.infer<typeof TaskAcceptanceCriterionSchema>
export type TaskAcceptanceSummary = z.infer<typeof TaskAcceptanceSummarySchema>

export const TaskOriginKindSchema = z.enum(['mail', 'conversation', 'call_notes', 'other'])
export const TaskOriginSchema = z.object({
  origin_kind: TaskOriginKindSchema,
  origin_ref: z.string().nullable(),
})
export type TaskOrigin = z.infer<typeof TaskOriginSchema>

export const TaskReviewActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('accept'),
    /** Orders only: place the proposal while accepting it. */
    work_topic_id: z.string().uuid().optional(),
    milestone_id: z.string().uuid().nullable().optional(),
  }),
  z.object({ action: z.literal('move'), board_id: z.string().uuid().nullable() }),
  z.object({ action: z.literal('dismiss'), reason: z.string().trim().min(1).nullable().optional() }),
  z.object({ action: z.literal('restore') }),
])
export type TaskReviewAction = z.infer<typeof TaskReviewActionSchema>

export const TASK_STATUS_GROUP_KEYS = [
  'inbox',
  'todo',
  'in_progress',
  'waiting',
  'review',
  'complete',
  'closed_not_done',
] as const

export type TaskStatusGroupKey = (typeof TASK_STATUS_GROUP_KEYS)[number]
export type TaskGroupTotals = Record<TaskStatusGroupKey, number>

export interface BoardTaskStatus {
  id: string
  status_group: TaskStatusGroupKey
  label: string
  color: string | null
  sort_order: number
  parked: boolean
  is_default: boolean
  /** The value written to the existing six-value workflow column. */
  legacy_status: TaskWorkflowStatusKey
}

export interface BoardTaskStatusCatalog {
  default_status_id: string | null
  groups: Array<{ key: TaskStatusGroupKey; statuses: BoardTaskStatus[] }>
}
export const BoardTaskStatusCreateSchema = z.object({
  status_group: z.enum(TASK_STATUS_GROUP_KEYS),
  label: z.string().trim().min(1),
  color: z.string().nullable().optional(),
  sort_order: z.int32().optional(),
  parked: z.boolean().optional(),
  is_default: z.boolean().optional(),
}).strict()

export const BoardTaskStatusUpdateSchema = BoardTaskStatusCreateSchema.partial().extend({
  waiting_reason: z.string().nullable().optional(),
})

export const BoardTaskStatusDeleteSchema = z.object({
  replacement_status_id: z.string().uuid().optional(),
  waiting_reason: z.string().nullable().optional(),
}).strict()

export const BoardTaskStatusWriteSchema = z.object({
  board_id: z.string().uuid(),
  change: z.discriminatedUnion('action', [
    z.object({ action: z.literal('create'), input: BoardTaskStatusCreateSchema }),
    z.object({ action: z.literal('update'), status_id: z.string().uuid(), input: BoardTaskStatusUpdateSchema }),
    z.object({ action: z.literal('delete'), status_id: z.string().uuid(), input: BoardTaskStatusDeleteSchema }),
  ]),
}).strict()

const taxonomyIdSchema = z.string().uuid()
const taxonomyWriteFields = z.object({
  name: z.string().trim().min(1),
  sort_order: z.number().int().optional(),
})

export const BoardTaxonomyCreateSchemas = {
  phases: taxonomyWriteFields.strict(),
  areas: taxonomyWriteFields.extend({ phase_id: taxonomyIdSchema.nullable().optional() }).strict(),
  categories: taxonomyWriteFields.extend({ color: z.string().nullable().optional() }).strict(),
}

export const BoardTaxonomyUpdateSchemas = {
  phases: BoardTaxonomyCreateSchemas.phases.partial(),
  areas: BoardTaxonomyCreateSchemas.areas.partial(),
  categories: BoardTaxonomyCreateSchemas.categories.partial(),
}

export type BoardTaxonomyKind = keyof typeof BoardTaxonomyCreateSchemas

function boardTaxonomyWriteSchema<Kind extends BoardTaxonomyKind>(kind: Kind) {
  return z.object({
    board_id: taxonomyIdSchema,
    kind: z.literal(kind),
    change: z.discriminatedUnion('action', [
      z.object({ action: z.literal('create'), input: BoardTaxonomyCreateSchemas[kind] }).strict(),
      z.object({
        action: z.literal('update'),
        id: taxonomyIdSchema,
        input: BoardTaxonomyUpdateSchemas[kind],
      }).strict(),
      z.object({ action: z.literal('delete'), id: taxonomyIdSchema }).strict(),
    ]),
  }).strict()
}

export const BoardTaxonomyWriteSchema = z.discriminatedUnion('kind', [
  boardTaxonomyWriteSchema('phases'),
  boardTaxonomyWriteSchema('areas'),
  boardTaxonomyWriteSchema('categories'),
])

export const TaskTaxonomyPatchSchema = z.object({
  area_id: taxonomyIdSchema.nullable().optional(),
  category_id: taxonomyIdSchema.nullable().optional(),
  tag_ids: z.array(taxonomyIdSchema).optional(),
})

const taskAreaSchema = z.object({
  id: taxonomyIdSchema,
  name: z.string(),
  phase_id: taxonomyIdSchema.nullable(),
})
const taskColoredReferenceSchema = z.object({
  id: taxonomyIdSchema,
  name: z.string(),
  color: z.string().nullable(),
})

export type TaskPriorityKey = 'low' | 'medium' | 'high' | 'urgent'
export type TaskSortKey =
  | 'created_at'
  | 'updated_at'
  | 'title'
  | 'due_date'
  | 'priority'
  | 'status'
  | 'company'
  | 'assignee'
export type TaskSortDirection = 'asc' | 'desc'

export const DEFAULT_TASK_INACTIVITY_DAYS = 3
export const BoardInactivityDaysSchema = z.number().int().positive()

export interface TaskFlowReadModel {
  timezone: string
  timezone_source: 'profile' | 'default'
  movement: {
    today: number
    one_month: number
    two_months: number
    last_recorded_at: string | null
    recorded_days_since_last: number | null
    not_moving: boolean | null
    no_recorded_movement_for_7_days: boolean | null
    history_coverage: 'partial_task_audit'
  }
  inactivity_threshold_days: number
  next_todo: {
    id: string
    title: string
    due_date: string
  } | null
  undated_open_subtask_count: number
  ownership: {
    bucket: 'on_you' | 'on_others' | 'unassigned' | 'unknown'
    viewer_is_assignee: boolean
    addressed_wait: 'not_waiting' | 'unknown_recipient'
  }
}

export interface TaskUserReference {
  id: string
  label: string
  email: string | null
  avatar_url: string | null
}

export interface TaskAgentReference {
  id: string
  label: string
  role: string | null
  avatar_url: string | null
}

export interface TaskNamedReference {
  id: string
  label: string
}

export interface TaskAssigneeReference {
  kind: 'user' | 'agent'
  id: string
  label: string
  avatar_url: string | null
}

export interface TaskProgressReadModel {
  completed: number
  total: number
  percent: number
  label_key: 'tasks.progress.completed'
  label_params: { completed: number; total: number; percent: number }
}

export interface TaskReadModelItem {
  /** Human task reference only; null when no canonical reference is stored. Never a UUID. */
  display_id?: string | null
  /** Explicitly linked milestone title only; a board/project/initiative is not a milestone. */
  milestone_label?: string | null
  milestone?: z.infer<typeof taskMilestoneSchema> | null
  id: string
  parent_task_id: string | null
  /** All nondeleted direct child tasks, independent of page and list filters. */
  child_task_count: number
  title: string
  /** Canonical explicit test marker, used to group test fixtures without hiding them. */
  is_test?: boolean
  /** Reversible display classification; never execution/creator provenance. */
  test_marker_reason?: string
  description: string | null
  status: TaskWorkflowStatusKey
  /** Board-local status; personal tasks use the built-in workflow and have no catalog id. */
  status_id?: string | null
  status_group?: TaskStatusGroupKey
  status_label?: string
  waiting_reason?: string | null
  closed_reason?: string | null
  not_reviewed?: TaskOrigin | null
  acceptance?: TaskAcceptanceSummary
  blocked?: string | null
  priority: TaskPriorityKey
  control_state: string
  runs_per_day_limit?: number
  runs_today_count?: number
  runs_per_day_limit_active?: boolean
  start_date?: string | null
  effort_minutes?: number | null
  comment_count?: number
  file_count?: number
  due_date: string | null
  /** Resolved human recipient for an open task wait; an explicit task name stays authoritative. */
  waiting_for_person_name?: string | null
  /** True only when the resolved open human-question recipient is the authenticated viewer. */
  waiting_for_recipient_is_viewer?: boolean
  /** Every current canonical question, without inferring state from its prose. */
  open_questions?: Array<{ ask_id: string; question: string; recipient_is_viewer: boolean }>
  completed_at: string | null
  created_at: string
  updated_at: string
  assignee: TaskAssigneeReference | null
  user: TaskUserReference | null
  agent: TaskAgentReference | null
  project: TaskNamedReference | null
  company: TaskNamedReference | null
  person: TaskNamedReference | null
  board: TaskNamedReference | null
  area?: z.infer<typeof taskAreaSchema> | null
  category?: z.infer<typeof taskColoredReferenceSchema> | null
  tags?: Array<z.infer<typeof taskColoredReferenceSchema>>
  initiative: TaskNamedReference | null
  hat?: (TaskNamedReference & { is_system: boolean }) | null
  progress: TaskProgressReadModel
  label_keys: TaskLabelKey[]
  flow?: TaskFlowReadModel
}

/**
 * Truthful per-status counts for the current filter scope. Every workflow status key is always
 * present (zero-filled), so a board column or lens segment can print a real number instead of
 * counting the rows that happened to land on the current page.
 */
export type TaskStatusTotals = Record<TaskWorkflowStatusKey, number>

/**
 * How many ids one read-model request may name.
 *
 * Small on purpose: this is a filter for a caller that already knows what it wants, not a second
 * bulk endpoint. Fifty is more than any drawer needs and far below the point where the generated
 * `in (...)` list stops being the cheapest way to ask.
 */
export const TASK_READ_MODEL_MAX_TASK_IDS = 50

export interface TaskReadModelQuery {
  page?: number
  page_size?: number
  search?: string
  status?: TaskWorkflowStatusKey
  /**
   * Single-valued status exclusion, so the default board can drop cancelled work server-side
   * instead of over-fetching and filtering on the client. Combines with `status` by intersection.
   */
  status_not?: TaskWorkflowStatusKey
  /** Excludes done/cancelled from this page; an explicit status filter takes precedence. */
  open_only?: boolean
  priority?: TaskPriorityKey
  /**
   * Explicit task ids, at most `TASK_READ_MODEL_MAX_TASK_IDS` of them.
   *
   * A caller that already knows which tasks it means asks for them by id instead of describing a
   * scope that happens to contain them. It is what lets a surface refresh one task through the same
   * published projection the list reads — the alternative is a second, differently classified
   * answer for the same task, and two projections of one task are how two renderings of it start
   * disagreeing.
   *
   * It narrows like every other filter here: combined with `board_id` it means "these ids, on that
   * board". A caller that wants a task regardless of where it sits sends the ids and nothing else.
   */
  task_ids?: string[]
  /** UUID of a real board, or the read-only view sentinel `none`. */
  board_id?: string
  company_id?: string
  project_id?: string
  initiative_id?: string
  /** Restrict to tasks with neither a real Project nor an Initiative relationship. */
  one_off_only?: boolean
  assignee_user_profile_id?: string
  assigned_agent_id?: string
  /** Inclusive UTC timestamp lower bound for completed_at. */
  completed_at_from?: string
  /** Exclusive UTC timestamp upper bound for completed_at. */
  completed_at_to?: string
  sort?: TaskSortKey
  direction?: TaskSortDirection
  /** Include the page-scoped Work Flow projection. */
  flow_projection?: boolean
}

export interface TaskReadModelPage {
  items: TaskReadModelItem[]
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
  /**
   * Computed in the same query scope as `page_info.total` with the status expressions
   * (`status`, `status_not`, and `open_only`) removed, and never bounded by pagination. When no
   * status expression is in play the values therefore sum to `page_info.total`.
   */
  status_totals?: TaskStatusTotals
  /** Full counts for the same filtered set as page_info.total. */
  group_totals?: TaskGroupTotals
  /** All nondeleted tenant tasks without a board, independent of list filters and pagination. */
  unassigned_count?: number
}

export type TaskBulkCommandKind = 'status' | 'priority' | 'assignment' | 'move' | 'delete'

export interface TaskBulkIdsRequest {
  ids: string[]
}

export interface TaskBulkStatusRequest extends TaskBulkIdsRequest {
  status: TaskWorkflowStatusKey
}

export interface TaskBulkPriorityRequest extends TaskBulkIdsRequest {
  priority: TaskPriorityKey
}

export interface TaskBulkAssignmentRequest extends TaskBulkIdsRequest {
  assignee_user_profile_id?: string | null
  assigned_agent_id?: string | null
}

export interface TaskBulkMoveRequest extends TaskBulkIdsRequest {
  board_id: string | null
  status?: TaskWorkflowStatusKey
}

export interface TaskBulkItemError {
  code: string
  retryable: boolean
  params?: Record<string, string | number | boolean | null>
}

export interface TaskBulkItemResult {
  id: string
  ok: boolean
  error?: TaskBulkItemError
}

export interface TaskBulkCommandResponse {
  results: TaskBulkItemResult[]
  summary: {
    requested: number
    succeeded: number
    failed: number
    error?: TaskBulkItemError
  }
  trace_id?: string
}

export type TaskContractError = ApiErrorEnvelope

const uuidSchema = z.string().uuid()

const taskMilestoneSchema = z.object({
  id: uuidSchema,
  title: z.string(),
  due_date: z.string().nullable(),
})
const nullableNamedReferenceSchema = z
  .object({ id: uuidSchema, label: z.string().min(1) })
  .nullable()

export const TaskFlowReadModelSchema = z.object({
  timezone: z.string().min(1),
  timezone_source: z.enum(['profile', 'default']),
  movement: z.object({
    today: z.number().int().nonnegative(),
    one_month: z.number().int().nonnegative(),
    two_months: z.number().int().nonnegative(),
    last_recorded_at: z.string().datetime().nullable(),
    recorded_days_since_last: z.number().int().nonnegative().nullable(),
    not_moving: z.boolean().nullable(),
    no_recorded_movement_for_7_days: z.boolean().nullable(),
    history_coverage: z.literal('partial_task_audit'),
  }),
  inactivity_threshold_days: BoardInactivityDaysSchema,
  next_todo: z
    .object({
      id: uuidSchema,
      title: z.string().min(1),
      due_date: z.string().datetime(),
    })
    .nullable(),
  undated_open_subtask_count: z.number().int().nonnegative(),
  ownership: z.object({
    bucket: z.enum(['on_you', 'on_others', 'unassigned', 'unknown']),
    viewer_is_assignee: z.boolean(),
    addressed_wait: z.enum(['not_waiting', 'unknown_recipient']),
  }),
})

export const TaskReadModelItemSchema = z.object({
  /** Groundwork only until the canonical task runner enforces the daily limit. */
  runs_per_day_limit: z.number().int().positive().default(10),
  runs_today_count: z.number().int().nonnegative().default(0),
  runs_per_day_limit_active: z.boolean().default(false),
  id: uuidSchema,
  parent_task_id: uuidSchema.nullable(),
  display_id: z.string().trim().min(1).nullable().optional(),
  milestone_label: z.string().trim().min(1).nullable().optional(),
  milestone: taskMilestoneSchema.nullable().optional(),
  title: z.string().min(1),
  is_test: z.boolean().optional(),
  test_marker_reason: z.string().optional(),
  description: z.string().nullable(),
  status: z.enum(TASK_WORKFLOW_STATUS_KEYS),
  status_id: uuidSchema.nullable().optional(),
  status_group: z.enum(TASK_STATUS_GROUP_KEYS).optional(),
  status_label: z.string().optional(),
  waiting_reason: z.string().nullable().optional(),
  closed_reason: z.string().nullable().optional(),
  not_reviewed: TaskOriginSchema.nullable().optional(),
  acceptance: TaskAcceptanceSummarySchema.optional(),
  blocked: z.string().nullable().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']),
  control_state: z.string().min(1),
  start_date: z.string().datetime().nullable().optional(),
  effort_minutes: z.number().int().nullable().optional(),
  comment_count: z.number().int().nonnegative().optional(),
  file_count: z.number().int().nonnegative().optional(),
  due_date: z.string().datetime().nullable(),
  waiting_for_person_name: z.string().trim().min(1).nullable().optional(),
  waiting_for_recipient_is_viewer: z.boolean().optional(),
  open_questions: z.array(z.object({
    ask_id: z.string().uuid(),
    question: z.string(),
    recipient_is_viewer: z.boolean(),
  })).optional(),
  completed_at: z.string().datetime().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  assignee: z
    .object({
      kind: z.enum(['user', 'agent']),
      id: uuidSchema,
      label: z.string().min(1),
      avatar_url: z.string().nullable(),
    })
    .nullable(),
  user: z
    .object({
      id: uuidSchema,
      label: z.string().min(1),
      email: z.string().nullable(),
      avatar_url: z.string().nullable(),
    })
    .nullable(),
  agent: z
    .object({
      id: uuidSchema,
      label: z.string().min(1),
      role: z.string().nullable(),
      avatar_url: z.string().nullable(),
    })
    .nullable(),
  project: nullableNamedReferenceSchema,
  company: nullableNamedReferenceSchema,
  board: nullableNamedReferenceSchema,
  area: taskAreaSchema.nullable().optional(),
  category: taskColoredReferenceSchema.nullable().optional(),
  tags: z.array(taskColoredReferenceSchema).optional(),
  initiative: nullableNamedReferenceSchema,
  hat: z
    .object({ id: uuidSchema, label: z.string(), is_system: z.boolean() })
    .nullable()
    .optional(),
  progress: z.object({
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    percent: z.number().min(0).max(100),
    label_key: z.literal('tasks.progress.completed'),
    label_params: z.object({
      completed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      percent: z.number().min(0).max(100),
    }),
  }),
  label_keys: z.array(z.enum(TASK_LABEL_KEYS)),
  flow: TaskFlowReadModelSchema.optional(),
})

export const TaskStatusTotalsSchema = z.object(
  Object.fromEntries(
    TASK_WORKFLOW_STATUS_KEYS.map((key) => [key, z.number().int().nonnegative()])
  ) as Record<TaskWorkflowStatusKey, z.ZodNumber>
)

export const TaskGroupTotalsSchema = z.object(
  Object.fromEntries(
    TASK_STATUS_GROUP_KEYS.map((key) => [key, z.number().int().nonnegative()])
  ) as Record<TaskStatusGroupKey, z.ZodNumber>
)

export const TaskReadModelPageSchema = z.object({
  items: z.array(TaskReadModelItemSchema),
  page_info: z.object({
    page: z.number().int().positive(),
    page_size: z.number().int().positive(),
    total: z.number().int().nonnegative(),
    total_pages: z.number().int().nonnegative(),
    has_next_page: z.boolean(),
    has_previous_page: z.boolean(),
  }),
  status_totals: TaskStatusTotalsSchema.optional(),
  group_totals: TaskGroupTotalsSchema.optional(),
  unassigned_count: z.number().int().nonnegative().optional(),
})

export const TaskBulkCommandResponseSchema = z.object({
  results: z.array(
    z.object({
      id: uuidSchema,
      ok: z.boolean(),
      error: z
        .object({
          code: z.string().regex(/^[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*)+$/u),
          retryable: z.boolean(),
          params: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
            .optional(),
        })
        .optional(),
    })
  ),
  summary: z.object({
    requested: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    error: z
      .object({
        code: z.string(),
        retryable: z.boolean(),
        params: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .optional(),
      })
      .optional(),
  }),
  trace_id: z.string().optional(),
})
