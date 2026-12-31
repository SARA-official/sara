import { applyTestObjectMarkers } from '../services/TestObjectMarkerService'
/**
 * Task Routes
 *
 * REST API endpoints for task CRUD operations
 * Supports the Kanban board with drag-and-drop task management
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { taskService, type Task } from '../services/TaskService'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { getRequestActorContext } from '../middleware/request-context'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { agentSessionService } from '../services/AgentSessionService'
import { taskContextService } from '../services/TaskContextService'
import { TASK_ARTIFACT_REF_SCHEMA } from '../services/taskArtifactBridge'
import { taskRealtimeBus } from '../services/TaskRealtimeService'
import type { OutputFormat } from '../artifacts/types'
import { getTaskDeleteHttpFailure } from './taskDeleteHttpContract'
import { deliverTaskCommentRuntimeNotification } from './taskCommentRuntimeNotification'
import {
  TASK_READ_MODEL_MAX_TASK_IDS,
  TaskAcceptanceCriterionPatchSchema,
  TaskAcceptanceCriterionWriteSchema,
  TaskCloseNotReadyDetailsSchema,
  TaskOriginKindSchema,
  TaskOriginSchema,
  TaskReviewActionSchema,
  TaskTaxonomyPatchSchema,
  OWN_STEP_REFUSED
} from '@sara/contracts'
import { requestPresentsServiceRoleKey } from '../security/serviceRoleKey'
import {
  taskReadModelService,
  TASK_WORKFLOW_STATUSES,
  type TaskWorkflowStatus,
} from '../services/TaskReadModelService'
import { processAiEmployeeRuntimeReentry } from '../ai-employees/agentTrigger'
import { boardMembershipService } from '../services/BoardMembershipService'
import { registerContactWireAliases } from './contactWireAliases'
import { withRequestRunTestProvenance } from './runTestProvenance'
import { isTestMarker } from '../services/lagebild/semantics'
import { EmailRetrievalGatewayService } from '../services/retrieval/EmailRetrievalGatewayService'

export interface TaskBoardContextUpdateRouteDependencies {
  taskService?: Pick<typeof taskService, 'getTaskForTenant'>
  coreEngine?: Pick<typeof coreEngine, 'execute'>
  authenticate?: typeof requireAuth
}

export interface TaskRouteOptions {
  boardContextUpdate?: TaskBoardContextUpdateRouteDependencies
  boardMembershipService?: Pick<typeof boardMembershipService, 'getTaskBoards'>
}

/**
 * Resume the task sessions that a human comment reply just unblocked (facade seam S2 ->
 * `resolveAsksFromTaskComment` has already resolved the ask, written the `ask.resolved` pending
 * event, and set `next_recheck_at = now` on each session).
 *
 * Every tenant keeps the same session rows and hands them to the canonical AI-Employee runtime
 * through the existing re-entry sweep (`processAiEmployeeRuntimeReentry` -> `ai_employee` queue ->
 * `getAgentLoopStrategy(...).execute(...)`), which is the same path the heartbeat uses. Rollout
 * gates may control scheduling but cannot select a second decision loop after a durable reply.
 */
async function resumeTaskSessionsAfterAskResolution(params: {
  tenantId: string
  taskId: string
  resumedSessionIds: string[]
  log: { warn: (context: Record<string, unknown>, message: string) => void }
}): Promise<void> {
  if (params.resumedSessionIds.length === 0) {
    return
  }

  try {
    await processAiEmployeeRuntimeReentry({ tenantId: params.tenantId })
  } catch (resumeError) {
    // The sessions are already due (`next_recheck_at = now`); the heartbeat re-entry lane picks
    // them up on its next tick even if this immediate dispatch fails.
    params.log.warn(
      {
        err: resumeError,
        taskId: params.taskId,
        sessionIds: params.resumedSessionIds,
      },
      'Failed to dispatch canonical task session re-entry from human comment'
    )
  }
}

// Custom UUID validator
const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

const prefixedUuid = (prefix: 'user:' | 'agent:', message: string) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value
    return value.startsWith(prefix) ? value.slice(prefix.length) : value
  }, relaxedUuid(message))

const prefixedUuidJsonSchema = (prefix: 'user:' | 'agent:') => ({
  anyOf: [
    { type: 'string', format: 'uuid' },
    {
      type: 'string',
      pattern: `^${prefix}[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`,
    },
    { type: 'null' },
  ],
})

const queryBooleanSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  const normalized = value.trim().toLowerCase()
  if (['true', '1', 'yes'].includes(normalized)) return true
  if (['false', '0', 'no'].includes(normalized)) return false
  return value
}, z.boolean())

const taskOriginJsonSchema = {
  type: 'object',
  properties: {
    origin_kind: { type: 'string', enum: TaskOriginKindSchema.options },
    origin_ref: { type: 'string', nullable: true },
  },
  required: ['origin_kind', 'origin_ref'],
} as const

const taskOriginResponseSchema = { ...taskOriginJsonSchema, nullable: true } as const

const taskResponseProperties = {
  is_test: { type: 'boolean' },
  test_marker_reason: { type: 'string' },
  id: { type: 'string' },
  parent_task_id: { type: 'string', nullable: true },
  person_id: { type: 'string', nullable: true },
  contact_id: { type: 'string', nullable: true },
  company_id: { type: 'string', nullable: true },
  assignee_user_profile_id: { type: 'string', nullable: true },
  assigned_agent_id: { type: 'string', nullable: true },
  ai_assignment_mode: { type: 'string', enum: ['explicit', 'team_queue'] },
  ai_routing_keys: { type: 'array', items: { type: 'string' } },
  ai_assignment_source: { type: 'string', enum: ['explicit', 'delegated', 'self_claim'] },
  ai_assignment_version: { type: 'string' },
  created_by_user_profile_id: { type: 'string', nullable: true },
  created_by_agent_id: { type: 'string', nullable: true },
  opened_by_type: { type: 'string', nullable: true },
  opened_by_label: { type: 'string', nullable: true },
  opened_by_avatar_url: { type: 'string', nullable: true },
  opened_by_subtitle: { type: 'string', nullable: true },
  board_id: { type: 'string', nullable: true },
  area_id: { type: 'string', nullable: true },
  category_id: { type: 'string', nullable: true },
  milestone_id: { type: 'string', nullable: true },
  tag_ids: { type: 'array', items: { type: 'string' } },
  goal_id: { type: 'string', nullable: true },
  project_id: { type: 'string', nullable: true },
  initiative_id: { type: 'string', nullable: true },
  hat_id: { type: 'string', nullable: true },
  agent_loop_version: { type: 'string', nullable: true },
  title: { type: 'string' },
  description: { type: 'string', nullable: true },
  status: { type: 'string' },
  status_id: { type: 'string', nullable: true },
  status_group: { type: 'string' },
  status_label: { type: 'string' },
  waiting_reason: { type: 'string', nullable: true },
  closed_reason: { type: 'string', nullable: true },
  origin: taskOriginResponseSchema,
  not_reviewed: {
    type: 'object',
    nullable: true,
    properties: {
      origin_kind: { type: 'string', enum: TaskOriginKindSchema.options },
      origin_ref: { type: 'string', nullable: true },
    },
  },
  blocked_reason: { type: 'string', nullable: true },
  control_state: { type: 'string' },
  paused_at: { type: 'string', nullable: true },
  stopped_at: { type: 'string', nullable: true },
  priority: { type: 'string' },
  start_date: { type: 'string', format: 'date-time', nullable: true },
  effort_minutes: { type: 'integer', nullable: true },
  due_date: { type: 'string', nullable: true },
  deleted_at: { type: 'string', format: 'date-time', nullable: true },
  subtask_total: { type: 'number' },
  completed_subtask_count: { type: 'number' },
  child_task_count: { type: 'number' },
  comment_count: { type: 'number' },
  ai_employee_active: { type: 'boolean', nullable: true },
  created_at: { type: 'string' },
  updated_at: { type: 'string' },
} as const

const taskDeleteErrorResponseSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        code: { type: 'string' },
        retryable: { type: 'boolean' },
        reasons: { type: 'array', items: { type: 'string' } },
      },
      required: ['message', 'code', 'retryable'],
    },
    trace_id: { type: 'string' },
  },
  required: ['error'],
} as const

const taskRouteErrorResponses = {
  400: taskDeleteErrorResponseSchema,
  401: taskDeleteErrorResponseSchema,
  403: taskDeleteErrorResponseSchema,
  404: taskDeleteErrorResponseSchema,
  409: taskDeleteErrorResponseSchema,
  500: taskDeleteErrorResponseSchema,
} as const

const taskMessageErrorResponseSchema = taskDeleteErrorResponseSchema

function normalizeTaskRouteErrorStatus(statusCode: number): 400 | 401 | 403 | 404 | 409 | 500 {
  switch (statusCode) {
    case 400:
    case 401:
    case 403:
    case 404:
    case 409:
      return statusCode
    default:
      return 500
  }
}

/** Refusals of the order rules (services/work) keep their own code everywhere: the web has a sentence for each. */
const isOrderRefusal = (code: string | undefined): code is string => Boolean(
  code?.startsWith('WORK_') || code?.startsWith('ACCEPTANCE_') || code === OWN_STEP_REFUSED)

function normalizeTaskOperationCode(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'NOT_FOUND':
      return 'TASK_NOT_FOUND'
    case 'VALIDATION_ERROR':
      return 'TASK_INVALID_REQUEST'
    case 'CONFLICT':
      return 'TASK_CONFLICT'
    case 'UNAUTHORIZED':
      return 'TASK_UNAUTHORIZED'
    default:
      return code?.startsWith('TASK_') || isOrderRefusal(code) ? code : fallback
  }
}

function taskStructuredFailure(result: CoreEngineResult): {
  code: string
  status: number
  message: string
  reasons?: string[]
} | null {
  const error = result.errors[0]
  const details = error?.details as { code?: string } | undefined
  if (!error) return null
  const close = TaskCloseNotReadyDetailsSchema.safeParse(details)
  if (close.success) return { ...close.data, status: 409, message: error.message }
  const code = details?.code ?? error.code
  if (isOrderRefusal(code)) {
    const status = (details as { statusCode?: number } | undefined)?.statusCode ?? 409
    return { code, status, message: error.message }
  }
  switch (code) {
    case 'TASK_STATUS_NOT_FOUND':
    case 'TASK_TAG_NOT_FOUND':
    case 'TASK_MILESTONE_NOT_FOUND':
      return { code, status: 404, message: error.message }
    case 'TASK_WAITING_REASON_REQUIRED':
    case 'TASK_AREA_INVALID':
    case 'TASK_CATEGORY_INVALID':
    case 'TASK_MILESTONE_INVALID':
      return { code, status: 400, message: error.message }
    default:
      return null
  }
}

// Validation schemas
const createTaskSchema = z.object({
  tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
  origin: TaskOriginSchema.optional(),
  parent_task_id: relaxedUuid('Invalid parent task ID format').optional().nullable(),
  contact_id: relaxedUuid('Invalid person ID format').optional(),
  company_id: relaxedUuid('Invalid company ID format').optional().nullable(),
  assignee_user_profile_id: prefixedUuid('user:', 'Invalid user profile ID format')
    .optional()
    .nullable(),
  assigned_agent_id: prefixedUuid('agent:', 'Invalid agent ID format').optional().nullable(),
  board_id: relaxedUuid('Invalid task board ID format').optional().nullable(),
  goal_id: relaxedUuid('Invalid goal ID format').optional().nullable(),
  project_id: relaxedUuid('Invalid project ID format').optional(),
  initiative_id: relaxedUuid('Invalid initiative ID format').optional(),
  hat_id: relaxedUuid('Invalid hat ID format').optional(),
  agent_loop_version: z.string().trim().min(1).optional(),
  title: z.string().min(1, 'Title is required'),
  description: z.string().optional(),
  status: z.enum(TASK_WORKFLOW_STATUSES).optional(),
  status_id: relaxedUuid('Invalid task status ID format').optional(),
  waiting_reason: z.string().nullable().optional(),
  blocked_reason: z.string().nullable().optional(),
  start_date: z.string().datetime().nullable().optional(),
  effort_minutes: z.number().int().nullable().optional(),
  milestone_id: relaxedUuid('Invalid milestone ID format').nullable().optional(),
  due_date: z.string().datetime().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  ai_assignment_mode: z.enum(['explicit', 'team_queue']).optional(),
  ai_routing_keys: z
    .array(
      z
        .string()
        .min(1)
        .max(128)
        .refine((value) => value === value.trim())
    )
    .max(32)
    .refine((keys) => new Set(keys).size === keys.length)
    .optional(),
})

const updateTaskSchema = z.object({
  runs_per_day_limit: z.number().int().positive().optional(),
  title: z.string().min(1).optional(),
  description: z.string().optional(),
  status: z.enum(TASK_WORKFLOW_STATUSES).optional(),
  status_id: relaxedUuid('Invalid task status ID format').optional(),
  waiting_reason: z.string().nullable().optional(),
  blocked_reason: z.string().nullable().optional(),
  start_date: z.string().datetime().nullable().optional(),
  effort_minutes: z.number().int().nullable().optional(),
  milestone_id: relaxedUuid('Invalid milestone ID format').nullable().optional(),
  ...TaskTaxonomyPatchSchema.shape,
  due_date: z.string().datetime().optional().nullable(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  ai_assignment_mode: z.enum(['explicit', 'team_queue']).optional(),
  ai_routing_keys: z
    .array(
      z
        .string()
        .min(1)
        .max(128)
        .refine((value) => value === value.trim())
    )
    .max(32)
    .refine((keys) => new Set(keys).size === keys.length)
    .optional(),
  completed_at: z.string().datetime().optional(),
  contact_id: relaxedUuid('Invalid person ID format').optional().nullable(),
  company_id: relaxedUuid('Invalid company ID format').optional().nullable(),
  assignee_user_profile_id: prefixedUuid('user:', 'Invalid user profile ID format')
    .optional()
    .nullable(),
  assigned_agent_id: prefixedUuid('agent:', 'Invalid agent ID format').optional().nullable(),
  responsibility: z
    .object({
      responsible_employee_id: prefixedUuid('agent:', 'Invalid responsible employee ID format'),
      expected_mandate_version: z
        .number()
        .int()
        .min(0)
        .max(Number.MAX_SAFE_INTEGER - 1),
    })
    .strict()
    .optional(),
  board_id: relaxedUuid('Invalid task board ID format').optional().nullable(),
  project_id: relaxedUuid('Invalid project ID format').optional().nullable(),
  initiative_id: relaxedUuid('Invalid initiative ID format').optional().nullable(),
  hat_id: relaxedUuid('Invalid hat ID format').optional(),
  agent_loop_version: z.string().trim().min(1).optional(),
})

const moveTaskSchema = z.object({
  status: z.enum(TASK_WORKFLOW_STATUSES).optional(),
  status_id: relaxedUuid('Invalid task status ID format').optional(),
  waiting_reason: z.string().nullable().optional(),
}).refine((value) => value.status !== undefined || value.status_id !== undefined, {
  message: 'A task status or status_id is required',
})

const stopTaskSchema = z.object({
  archive: z.boolean().optional().default(false),
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid task ID format'),
})

const taskBoardMembershipParamsSchema = z.object({
  taskId: relaxedUuid('Invalid task ID format'),
})

const explicitTaskBoardMembershipParamsSchema = z.object({
  taskId: relaxedUuid('Invalid task ID format'),
  boardId: relaxedUuid('Invalid Board ID format'),
})

const explicitBoardMembershipSchema = z.object({ effect: z.enum(['include', 'exclude']) }).strict()

const subtaskParamsSchema = z.object({
  id: z.string().uuid('Invalid task ID format'),
  subtaskId: z.string().uuid('Invalid subtask ID format'),
})

const resultParamsSchema = z.object({
  id: z.string().uuid('Invalid task ID format'),
  resultId: z.string().uuid('Invalid result ID format'),
})

const taskContextQuerySchema = z.object({
  agentId: z.string().uuid().optional(),
})

const taskResultValidationQuerySchema = z.object({
  resultId: z.string().uuid().optional(),
  agentId: z.string().uuid().optional(),
})

const taskRealtimeStreamQuerySchema = z.object({
  task_id: z.string().uuid().optional(),
})

const listQuerySchema = z.object({
  tenant_id: z.string().optional(),
  status: z.enum(['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled']).optional(),
  board_id: z.string().uuid().optional(),
  without_board: queryBooleanSchema.optional(),
  parent_task_id: z.string().uuid().optional(),
  project_id: z.string().uuid().optional(),
  initiative_id: z.string().uuid().optional(),
  contact_id: z.string().uuid().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  search: z.string().optional(),
})

/**
 * `task_ids` as it arrives on a query string.
 *
 * One name, three shapes: `?task_ids=<id>`, a repeated `?task_ids=` that Fastify hands over as an
 * array, and a comma-separated list. All three are normalised to a deduplicated array before a
 * single id is validated, so the cap counts distinct tasks rather than however many times a caller
 * repeated one. An empty list is rejected rather than silently read as "no filter": a caller that
 * sent the parameter meant to narrow, and answering with the whole scope would be the widest
 * possible misreading of an explicit request.
 */
const taskIdsFilterSchema = z
  .union([z.string(), z.array(z.string())])
  .transform((value) =>
    Array.from(
      new Set(
        (Array.isArray(value) ? value : [value])
          .flatMap((entry) => entry.split(','))
          .map((entry) => entry.trim())
          .filter(Boolean)
      )
    )
  )
  .pipe(z.array(z.string().uuid()).min(1).max(TASK_READ_MODEL_MAX_TASK_IDS))

const taskReadModelQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    page_size: z.coerce.number().int().min(1).max(100).default(50),
    search: z.string().trim().min(1).max(200).optional(),
    status: z.enum(TASK_WORKFLOW_STATUSES).optional(),
    // Single-valued exclusion so the default board can drop cancelled work server-side.
    status_not: z.enum(TASK_WORKFLOW_STATUSES).optional(),
    open_only: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
    // Explicit ids, for a caller that already knows which tasks it means.
    task_ids: taskIdsFilterSchema.optional(),
    board_id: z.union([z.string().uuid(), z.literal('none')]).optional(),
    company_id: z.string().uuid().optional(),
    project_id: z.string().uuid().optional(),
    initiative_id: z.string().uuid().optional(),
    one_off_only: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    flow_projection: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    assignee_user_profile_id: z.string().uuid().optional(),
    assigned_agent_id: z.string().uuid().optional(),
    completed_at_from: z.string().datetime().optional(),
    completed_at_to: z.string().datetime().optional(),
    sort: z
      .enum([
        'created_at',
        'updated_at',
        'title',
        'due_date',
        'priority',
        'status',
        'company',
        'assignee',
      ])
      .default('created_at'),
    direction: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.completed_at_from &&
      value.completed_at_to &&
      Date.parse(value.completed_at_from) >= Date.parse(value.completed_at_to)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at_to'],
        message: 'The completed_at_to bound must be later than completed_at_from.',
      })
    }
  })

const bulkIdsSchema = z.array(z.string().uuid()).max(200)
const bulkStatusSchema = z
  .object({
    ids: bulkIdsSchema,
    status: z.enum(TASK_WORKFLOW_STATUSES),
  })
  .strict()
const bulkPrioritySchema = z
  .object({
    ids: bulkIdsSchema,
    priority: z.enum(['low', 'medium', 'high', 'urgent']),
  })
  .strict()
const bulkAssignmentSchema = z
  .object({
    ids: bulkIdsSchema,
    assignee_user_profile_id: z.string().uuid().nullable().optional(),
    assigned_agent_id: z.string().uuid().nullable().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.assignee_user_profile_id === undefined && value.assigned_agent_id === undefined) {
      context.addIssue({
        code: 'custom',
        message: 'An assignment target or explicit unassignment is required',
      })
    }
    if (value.assignee_user_profile_id && value.assigned_agent_id) {
      context.addIssue({
        code: 'custom',
        message: 'A task can be assigned to either a user or an AI employee, not both',
      })
    }
  })
const bulkMoveSchema = z
  .object({
    ids: bulkIdsSchema,
    board_id: z.string().uuid().nullable(),
    status: z.enum(TASK_WORKFLOW_STATUSES).optional(),
  })
  .strict()
const bulkDeleteSchema = z.object({ ids: bulkIdsSchema }).strict()

type BulkCommandKind = 'status' | 'priority' | 'assignment' | 'move' | 'delete'
type BulkItemError = {
  code: string
  retryable: boolean
  params?: Record<string, string | number | boolean | null>
  reasons?: string[]
}

function bulkCommandFailureCode(command: BulkCommandKind): string {
  return command === 'priority' ? 'TASK_UPDATE_FAILED' : `TASK_${command.toUpperCase()}_FAILED`
}

function bulkCommandForbiddenCode(command: BulkCommandKind): string {
  return command === 'priority'
    ? 'TASK_UPDATE_FORBIDDEN'
    : `TASK_${command.toUpperCase()}_FORBIDDEN`
}

function taskErrorEnvelope(
  code: string,
  message: string,
  traceId?: string,
  retryable = false,
  reasons?: string[]
) {
  return {
    error: { code, message, retryable, ...(reasons ? { reasons } : {}) },
    ...(traceId ? { trace_id: traceId } : {}),
  }
}

const TASK_ARTIFACT_OUTPUT_FORMATS: ReadonlySet<Uppercase<OutputFormat>> = new Set([
  'SVG',
  'PNG',
  'PDF',
  'DOCX',
  'PPTX',
] satisfies Uppercase<OutputFormat>[])

function taskArtifactNotReadyFailure(params: unknown): BulkItemError {
  const detail =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : null
  const parameterBag =
    detail?.params && typeof detail.params === 'object' && !Array.isArray(detail.params)
      ? (detail.params as Record<string, unknown>)
      : detail
  const candidate = parameterBag?.missing_formats
  let missingFormats = 'unknown'
  if (typeof candidate === 'string' && candidate !== 'unknown' && candidate.length <= 24) {
    const formats = candidate.split('/')
    if (
      formats.length > 0 &&
      formats.length <= 5 &&
      new Set(formats).size === formats.length &&
      formats.every((format) => TASK_ARTIFACT_OUTPUT_FORMATS.has(format as Uppercase<OutputFormat>))
    ) {
      missingFormats = formats.join('/')
    }
  } else if (candidate === 'unknown') {
    missingFormats = 'unknown'
  }
  return {
    code: 'TASK_ARTIFACT_NOT_READY',
    retryable: false,
    params: { missing_formats: missingFormats },
  }
}

function taskCompletionFailureFromDetails(details: unknown): BulkItemError | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null
  const error = details as Record<string, unknown>
  if (error.statusCode === 403) return null
  const close = TaskCloseNotReadyDetailsSchema.safeParse(error)
  if (close.success) return { ...close.data, retryable: false }
  return error.code === 'TASK_ARTIFACT_NOT_READY' ? taskArtifactNotReadyFailure(error.params) : null
}

function hasForbiddenStatus(details: unknown): boolean {
  return Boolean(
    details &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    (details as Record<string, unknown>).statusCode === 403
  )
}

function bulkFailureCode(command: BulkCommandKind, result: CoreEngineResult): BulkItemError {
  const firstError = result.errors[0]
  const firstErrorCode = firstError?.code || ''
  if (result.gate === 'proposal_required' || result.execution.status === 'queued') {
    return { code: 'TASK_BULK_APPROVAL_REQUIRED', retryable: false }
  }
  if (result.gate === 'confirm' && result.execution.status === 'noop') {
    return { code: 'TASK_BULK_CONFIRMATION_REQUIRED', retryable: false }
  }
  if (firstErrorCode === 'NOT_FOUND' || firstErrorCode === 'TASK_NOT_FOUND') {
    return { code: 'TASK_NOT_FOUND', retryable: false }
  }
  if (result.status === 'denied') {
    return {
      code: bulkCommandForbiddenCode(command),
      retryable: false,
    }
  }
  if (
    firstErrorCode === 'CONFLICT' ||
    (firstErrorCode === 'EXECUTION_ERROR' &&
      firstError?.details &&
      typeof firstError.details === 'object' &&
      'code' in firstError.details &&
      firstError.details.code === 'CONFLICT')
  ) {
    return { code: 'TASK_CONFLICT', retryable: true }
  }
  if (firstErrorCode === 'TASK_ARTIFACT_NOT_READY') {
    const details = firstError?.details ?? firstError
    if (!hasForbiddenStatus(details)) return taskArtifactNotReadyFailure(details)
  }
  const readinessFailure = taskCompletionFailureFromDetails(firstError?.details)
  if (readinessFailure) return readinessFailure
  return {
    code: bulkCommandFailureCode(command),
    retryable: result.status === 'queued' || result.status === 'needs_input',
  }
}

function summarizeBulkResults(results: Array<{ id: string; ok: boolean; error?: BulkItemError }>) {
  const succeeded = results.filter((result) => result.ok).length
  const failed = results.length - succeeded
  return {
    requested: results.length,
    succeeded,
    failed,
    ...(succeeded > 0 && failed > 0
      ? {
          error: {
            code: 'TASK_BULK_PARTIAL_FAILURE',
            retryable: results.some((result) => result.error?.retryable),
          },
        }
      : {}),
  }
}

const createSubtaskSchema = z
  .object({
    title: z.string().min(1, 'Title is required'),
    assignee_user_profile_id: prefixedUuid('user:', 'Invalid user profile ID format')
      .optional()
      .nullable(),
    due_date: z.string().datetime().optional().nullable(),
  })
  .strict()

const subtaskStatusSchema = z.enum([
  'pending',
  'in_progress',
  'waiting_for_human',
  'waiting_for_ai',
  'blocked',
  'completed',
])

const updateSubtaskSchema = z
  .object({
    title: z.string().min(1).optional(),
    completed: z.boolean().optional(),
    status: subtaskStatusSchema.optional(),
    blocked_reason: z.string().optional().nullable(),
    sort_order: z.number().int().min(0).optional(),
    assignee_user_profile_id: prefixedUuid('user:', 'Invalid user profile ID format')
      .optional()
      .nullable(),
    due_date: z.string().datetime().optional().nullable(),
  })
  .strict()

const commentMentionSchema = z.object({
  user_profile_id: relaxedUuid('Invalid user profile ID format').optional().nullable(),
  agent_id: relaxedUuid('Invalid agent ID format').optional().nullable(),
})

const createCommentSchema = z.object({
  body: z.string().min(1, 'Comment body is required'),
  parent_comment_id: relaxedUuid('Invalid parent comment ID format').optional().nullable(),
  mentions: z.array(commentMentionSchema).optional(),
})

type AssigneeTarget = {
  type: 'user' | 'agent'
  id: string
  label: string
}

type MentionUserRow = {
  id: string
  display_name: string | null
  full_name: string | null
  email: string | null
}

type CreatedCommentPayload = Record<string, unknown> & {
  id: string
  parent_comment_id: string | null
  body: string
}

function extractCreatedCommentPayload(result: CoreEngineResult): CreatedCommentPayload | null {
  if (!Array.isArray(result.data)) return null

  for (const item of result.data) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (entry.type !== 'tasks.comment.create.result') continue

    const comment = entry.comment
    if (!comment || typeof comment !== 'object') return null
    const candidate = comment as Record<string, unknown>
    if (
      typeof candidate.id !== 'string' ||
      typeof candidate.body !== 'string' ||
      (candidate.parent_comment_id !== null && typeof candidate.parent_comment_id !== 'string')
    ) {
      return null
    }

    return {
      ...candidate,
      id: candidate.id,
      body: candidate.body,
      parent_comment_id: candidate.parent_comment_id,
    }
  }

  return null
}

const taskArtifactRefContentSchema = z
  .object({
    schema: z.literal(TASK_ARTIFACT_REF_SCHEMA),
    artifact_ref: z.string().trim().min(1),
    // Identity-contract correction 2026-09-28: a revision_ref is the revision's uuid primary
    // key — no rev_-prefixed format exists on disk; only artifact refs carry art_ + 22.
    revision_ref: z.string().uuid(),
    required_outputs: z.array(z.enum(['svg', 'png', 'pdf', 'docx', 'pptx'])).optional(),
  })
  .strict()

const taskResultBodySchema = z
  .object({
    result_type: z.enum(['text', 'markdown', 'json', 'link', 'file', 'proposal', 'artifact_ref']),
    title: z.string().min(1),
    content: z.string().optional().nullable(),
    content_json: z.record(z.string(), z.any()).optional().nullable(),
    metadata_json: z.record(z.string(), z.any()).optional().nullable(),
    status: z.enum(['draft', 'final', 'superseded']).optional(),
    subtask_id: z.string().uuid().optional().nullable(),
  })
  .superRefine((body, context) => {
    if (body.result_type !== 'artifact_ref') return
    const artifact = taskArtifactRefContentSchema.safeParse(body.content_json)
    if (!artifact.success) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "artifact_ref results require content_json {schema:'task-artifact-ref.v1', artifact_ref, revision_ref (uuid), required_outputs?}",
        path: ['content_json'],
      })
    }
  })

const updateTaskResultBodySchema = z.object({
  title: z.string().min(1).optional(),
  content: z.string().optional().nullable(),
  content_json: z.record(z.string(), z.any()).optional().nullable(),
  metadata_json: z.record(z.string(), z.any()).optional().nullable(),
  status: z.enum(['draft', 'final', 'superseded']).optional(),
})

function isSyntheticAssigneeUser(user: {
  display_name?: string | null
  full_name?: string | null
  email?: string | null
}) {
  const displayName = (user.display_name || '').trim().toLowerCase()
  const fullName = (user.full_name || '').trim().toLowerCase()
  const email = (user.email || '').trim().toLowerCase()

  if (
    email.endsWith('@sara.local') ||
    email.endsWith('@user.local') ||
    email.endsWith('@example.com')
  ) {
    return true
  }

  return (
    displayName.startsWith('chat-') ||
    displayName.startsWith('test-') ||
    fullName.startsWith('chat-') ||
    fullName.startsWith('test-')
  )
}

function normalizeMentionLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractMentionTokens(body: string): string[] {
  const tokens = new Set<string>()
  const regex = /@([^\s@][^\n\r\t]*)/g
  for (const match of body.matchAll(regex)) {
    const raw = (match[1] || '').trim()
    if (!raw) continue
    const cleaned = raw.replace(/[.,:;!?]+$/g, '').trim()
    if (cleaned) tokens.add(normalizeMentionLabel(cleaned))
  }
  return [...tokens]
}

async function resolveMentionTargetsFromBody(params: {
  db: ReturnType<typeof getDatabase>
  tenantId: string
  body: string
}): Promise<AssigneeTarget[]> {
  const tokens = extractMentionTokens(params.body)
  if (!tokens.length) return []

  const [userResult, agents] = await Promise.all([
    sql<MentionUserRow>`
      select id, display_name, full_name, email
      from user_profiles
      where tenant_id = ${params.tenantId}
        and not exists (select 1 from guest_access g where g.account_user_id = user_profiles.user_id)
    `.execute(params.db),
    params.db
      .selectFrom('agent')
      .select(['id', 'name', 'display_name', 'role', 'role_name', 'status'])
      .where('tenant_id', '=', params.tenantId)
      .where('status', '=', 'active')
      .execute(),
  ])
  const users = userResult.rows

  const targets: AssigneeTarget[] = []
  const seen = new Set<string>()

  for (const user of users) {
    const candidates = [
      user.display_name,
      user.full_name,
      user.email?.split('@')[0] ?? null,
    ].filter((item): item is string => Boolean(item))
    const normalizedCandidates = candidates.map(normalizeMentionLabel)
    if (normalizedCandidates.some((candidate) => tokens.some((token) => token === candidate))) {
      const key = `user:${user.id}`
      if (!seen.has(key)) {
        seen.add(key)
        targets.push({
          type: 'user',
          id: user.id,
          label: user.full_name || user.display_name || user.email || 'User',
        })
      }
    }
  }

  for (const agent of agents) {
    const candidates = [agent.display_name, agent.name, agent.role_name, agent.role].filter(
      (item): item is string => Boolean(item)
    )
    const normalizedCandidates = candidates.map(normalizeMentionLabel)
    if (normalizedCandidates.some((candidate) => tokens.some((token) => token === candidate))) {
      const key = `agent:${agent.id}`
      if (!seen.has(key)) {
        seen.add(key)
        targets.push({
          type: 'agent',
          id: agent.id,
          label: agent.display_name || agent.name || agent.role_name || agent.role || 'AI Employee',
        })
      }
    }
  }

  return targets
}

function sendSSEEvent(reply: any, event: string, data: unknown) {
  reply.raw.write(`event: ${event}\n`)
  reply.raw.write(`data: ${JSON.stringify(data)}\n\n`)
}

export async function taskRoutes(fastify: FastifyInstance, options: TaskRouteOptions = {}) {
  registerContactWireAliases(fastify, { requests: false })
  const boardContextUpdateTaskService = options.boardContextUpdate?.taskService ?? taskService
  const boardContextUpdateCoreEngine = options.boardContextUpdate?.coreEngine ?? coreEngine
  const boardContextUpdateAuthenticate = options.boardContextUpdate?.authenticate ?? requireAuth
  const membershipReads = options.boardMembershipService ?? boardMembershipService

  fastify.get('/credential-reference', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

    const query = z.object({
      mail: relaxedUuid(),
      offset: z.string().regex(/^\d+$/).transform(Number).refine(Number.isSafeInteger),
      length: z.string().regex(/^\d+$/).transform(Number).refine(Number.isSafeInteger),
      revision: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    }).parse(request.query)
    if (query.length === 0 || !Number.isSafeInteger(query.offset + query.length)) {
      return reply.status(400).send({ error: 'Invalid credential reference' })
    }

    const reader = new EmailRetrievalGatewayService(getDatabase())
    let token: string | undefined
    let body = ''
    for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
      let page: Awaited<ReturnType<typeof reader.messageDetail>>
      try {
        page = await reader.messageDetail({ tenantId, userId, messageRef: `email_message:${query.mail}`, continuationToken: token })
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('The stored message changed since this email_cursor was issued')) {
          return { status: 'changed' }
        }
        throw error
      }
      if (page.status === 'insufficient' || !page.message) return { status: 'no_access' }
      if (!page.disclosure_receipt) throw new Error('Email detail did not report a content revision')
      if (page.disclosure_receipt.content_revision !== query.revision) return { status: 'changed' }
      body += page.message.body_preview ?? ''
      token = page.continuation_token ?? undefined
      if (!token) {
        if (query.offset + query.length > body.length) return { status: 'changed' }
        return { status: 'ok', value: body.slice(query.offset, query.offset + query.length) }
      }
    }
    return { status: 'too_long' }
  })

  // Auth hooks return a string error; task routes declare the existing structured envelope.
  // Normalize before schema serialization so a denied request stays 401/403, rather than 500.
  fastify.addHook('preSerialization', async (request, reply, payload) => {
    if ((reply.statusCode === 401 || reply.statusCode === 403) &&
      payload !== null && typeof payload === 'object' && 'error' in payload &&
      typeof payload.error === 'string') {
      return taskErrorEnvelope(
        reply.statusCode === 401 ? 'TASK_UNAUTHORIZED' : 'TASK_FORBIDDEN',
        payload.error,
        request.id
      )
    }
    return payload
  })

  fastify.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_INVALID_REQUEST', 'Invalid task request', request.id))
    }
    if (error instanceof OperationError) {
      return reply
        .status(normalizeTaskRouteErrorStatus(error.statusCode))
        .send(
          taskErrorEnvelope(
            normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
            error.message,
            request.id,
            error.code === 'CONFLICT'
          )
        )
    }

    const errorStatusCode =
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number'
        ? error.statusCode
        : undefined
    const statusCode =
      errorStatusCode !== undefined && errorStatusCode >= 400 && errorStatusCode < 600
        ? errorStatusCode
        : 500
    const message =
      typeof error === 'object' &&
      error !== null &&
      'message' in error &&
      typeof error.message === 'string' &&
      error.message
        ? error.message
        : 'Task request failed'
    const code =
      statusCode === 401
        ? 'TASK_UNAUTHORIZED'
        : statusCode === 403
          ? 'TASK_FORBIDDEN'
          : statusCode < 500
            ? 'TASK_INVALID_REQUEST'
            : 'TASK_REQUEST_FAILED'
    return reply
      .status(statusCode)
      .send(taskErrorEnvelope(code, message, request.id, statusCode >= 500))
  })

  const extractEntityId = (
    result: CoreEngineResult,
    entityType: string,
    fallbackActionType?: string
  ): string | null => {
    const fromLinks = result.links.find((link) => link.type === entityType)?.id
    if (fromLinks) {
      return fromLinks
    }

    const fromActions = result.system_actions.find((action) => {
      if (action.entity_type !== entityType) {
        return false
      }
      if (!fallbackActionType) {
        return true
      }
      return action.type === fallbackActionType
    })
    return fromActions?.entity_id || null
  }

  const wakeTaskRuntimeSessions = async (
    tenantId: string,
    taskId: string,
    reason: string,
    explicitAgentIds?: string[],
    payload?: Record<string, unknown>
  ) => {
    const task = await boardContextUpdateTaskService.getTaskForTenant(taskId, tenantId)
    if (!task) {
      return
    }
    // Heartbeat owns execution. Route mutations only update task state and let the
    // deterministic trigger sweep decide when the agent is eligible to run.
    // This prevents immediate starts from creation/update/comment paths and keeps
    // all agent wakeups on the heartbeat cadence.
    void payload
    void explicitAgentIds
    void reason
    void task
  }

  const executeBulkCommand = async (input: {
    command: BulkCommandKind
    ids: string[]
    tenantId: string
    userId: string
    actorContext: ReturnType<typeof getRequestActorContext>
    status?: TaskWorkflowStatus
    priority?: 'low' | 'medium' | 'high' | 'urgent'
    assigneeUserProfileId?: string | null
    assignedAgentId?: string | null
    boardId?: string | null
  }) => {
    const results: Array<{ id: string; ok: boolean; error?: BulkItemError }> = []
    const deduplicatedIds = [...new Set(input.ids)]

    if (input.command === 'status' && deduplicatedIds.length > 1) {
      const existingIds: string[] = []
      for (const id of deduplicatedIds) {
        const existing = await taskService.getByIdForTenant(id, input.tenantId)
        if (existing) existingIds.push(id)
        else results.push({ id, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } })
      }

      if (existingIds.length > 0) {
        try {
          const batchResult = await coreEngine.execute(
            {
              source: 'ui',
              lane: 'execution',
              tenant_id: input.tenantId,
              actor: { type: 'user', id: input.userId },
              raw_intent: {
                intent: 'tasks.move_status',
                payload: { task_ids: existingIds, status: input.status as TaskWorkflowStatus },
              },
            },
            {
              traceId: input.actorContext.traceId,
              authenticatedTenantId: input.tenantId,
              actorContext: input.actorContext,
            }
          )
          const executed =
            batchResult.status === 'success' &&
            batchResult.execution.status === 'executed' &&
            batchResult.execution.mutation_count >= existingIds.length
          if (executed) {
            results.push(...existingIds.map((id) => ({ id, ok: true })))
          } else if (
            batchResult.gate !== 'instant' ||
            batchResult.execution.status === 'queued' ||
            batchResult.execution.status === 'noop' ||
            batchResult.status === 'denied' ||
            batchResult.status === 'queued' ||
            batchResult.status === 'needs_input'
          ) {
            const error = bulkFailureCode('status', batchResult)
            results.push(...existingIds.map((id) => ({ id, ok: false, error })))
          } else {
            for (const id of existingIds) {
              const current = await taskService.getByIdForTenant(id, input.tenantId)
              if (current?.status === input.status) results.push({ id, ok: true })
            }
          }
        } catch (error) {
          const readinessFailure =
            error instanceof OperationError && error.statusCode !== 403
              ? taskCompletionFailureFromDetails(error)
              : null
          results.push(
            ...existingIds.map((id) => ({
              id,
              ok: false,
              error: readinessFailure ?? { code: 'TASK_STATUS_FAILED', retryable: true },
            }))
          )
        }
      }
    }

    for (const id of deduplicatedIds) {
      if (results.some((result) => result.id === id)) continue
      // Status execution performs its own tenant-scoped, locked Task read. Keep
      // the existence lookup on failures only, so missing/foreign Tasks retain
      // the same public error without an extra checkout on every successful move.
      if (input.command !== 'status') {
        const existing = await taskService.getByIdForTenant(id, input.tenantId)
        if (!existing) {
          results.push({ id, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } })
          continue
        }
      }

      try {
        const rawIntent = (() => {
          switch (input.command) {
            case 'status':
              return {
                intent: 'tasks.move_status' as const,
                payload: { task_ids: [id], status: input.status as TaskWorkflowStatus },
              }
            case 'priority':
              return {
                intent: 'tasks.update' as const,
                payload: { task_id: id, priority: input.priority },
              }
            case 'assignment': {
              /*
               * Both sides are written on every assignment, because assignment is exclusive: a task
               * has one holder, so naming one side has to clear the other.
               *
               * `bulkAssignmentSchema` is what makes writing them positionally safe. It rejects a
               * request in which both sides are non-null, so at most one of these two is ever an
               * id and the other is always an absence. `??` is therefore the whole rule:
               * `undefined` (side not mentioned) and `null` (side explicitly cleared) both become
               * null, and an id survives as itself.
               *
               * There used to be an `unassign` flag here -- `assigneeUserProfileId === null ||
               * assignedAgentId === null` -- which forced `assigned_agent_id` to null whenever
               * either side was explicitly null. The client sends both sides on every pick, so on
               * an AI-employee pick the flag was true and the id just chosen was replaced by null
               * before anything reached the engine. On a person pick the flag was true as well,
               * but there the agent side had to be cleared anyway -- which is why only the
               * AI-employee path was ever broken, and why it stayed invisible for a month.
               */
              return {
                intent: 'tasks.update' as const,
                payload: {
                  task_id: id,
                  assignee_user_profile_id: input.assigneeUserProfileId ?? null,
                  assigned_agent_id: input.assignedAgentId ?? null,
                },
              }
            }
            case 'move':
              return {
                intent: 'tasks.update' as const,
                payload: {
                  task_id: id,
                  board_id: input.boardId ?? null,
                  ...(input.status ? { status: input.status } : {}),
                },
              }
            case 'delete':
              return {
                intent: 'tasks.delete' as const,
                payload: { task_id: id },
              }
          }
        })()
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: input.tenantId,
            actor: { type: 'user', id: input.userId },
            raw_intent: rawIntent,
          },
          {
            traceId: input.actorContext.traceId,
            authenticatedTenantId: input.tenantId,
            actorContext: input.actorContext,
          }
        )

        const executed =
          result.status === 'success' &&
          result.execution.status === 'executed' &&
          result.execution.mutation_count > 0
        if (!executed) {
          const missing =
            input.command === 'status' &&
            !(await taskService.getByIdForTenant(id, input.tenantId))
          results.push({
            id,
            ok: false,
            error: missing
              ? { code: 'TASK_NOT_FOUND', retryable: false }
              : bulkFailureCode(input.command, result),
          })
          continue
        }

        results.push({ id, ok: true })
      } catch (error) {
        if (
          input.command === 'status' &&
          !(await taskService.getByIdForTenant(id, input.tenantId))
        ) {
          results.push({ id, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } })
          continue
        }
        if (error instanceof OperationError) {
          const readinessFailure =
            error.statusCode === 403 ? null : taskCompletionFailureFromDetails(error)
          results.push({
            id,
            ok: false,
            error: {
              code:
                error.code === 'NOT_FOUND'
                  ? 'TASK_NOT_FOUND'
                  : error.code === 'CONFLICT'
                    ? 'TASK_CONFLICT'
                    : error.statusCode === 403
                      ? bulkCommandForbiddenCode(input.command)
                      : (readinessFailure?.code ?? bulkCommandFailureCode(input.command)),
              retryable: error.code === 'CONFLICT',
              ...(readinessFailure?.params ? { params: readinessFailure.params } : {}),
              ...(readinessFailure?.reasons ? { reasons: readinessFailure.reasons } : {}),
            },
          })
          continue
        }
        results.push({
          id,
          ok: false,
          error: {
            code: bulkCommandFailureCode(input.command),
            retryable: true,
          },
        })
      }
    }

    const resultOrder = new Map(deduplicatedIds.map((id, index) => [id, index]))
    const orderedResults = results.sort(
      (left, right) => (resultOrder.get(left.id) ?? 0) - (resultOrder.get(right.id) ?? 0)
    )
    return {
      results: orderedResults,
      summary: summarizeBulkResults(orderedResults),
      trace_id: input.actorContext.traceId,
    }
  }

  const executeMembershipIntent = async (
    request: any,
    reply: any,
    rawIntent: Record<string, unknown>,
    resultType: string
  ) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) {
      return reply
        .status(401)
        .send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized', request.id))
    }

    const actorContext = getRequestActorContext(request, 'api')
    const result = await boardContextUpdateCoreEngine.execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: rawIntent,
      },
      {
        traceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
      }
    )
    const output = result.data?.find(
      (item) => item && typeof item === 'object' && (item as { type?: unknown }).type === resultType
    ) as Record<string, unknown> | undefined
    if (result.status === 'success' && output) {
      const { type: _type, ...body } = output
      void _type
      return reply.send(body)
    }

    const details = result.errors[0]?.details
    const status =
      details instanceof OperationError
        ? details.statusCode
        : result.status === 'denied'
          ? 403
          : 400
    return reply.status(status).send({
      error: {
        message: result.errors[0]?.message || 'Board membership mutation failed',
        code:
          details instanceof OperationError
            ? details.code
            : result.errors[0]?.code || 'BOARD_MEMBERSHIP_ERROR',
      },
      trace_id: result.trace_id,
    })
  }

  fastify.get(
    '/:taskId/boards',
    { preHandler: [boardContextUpdateAuthenticate] },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply
          .status(401)
          .send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized', request.id))
      }
      const { taskId } = taskBoardMembershipParamsSchema.parse(request.params)
      try {
        return await membershipReads.getTaskBoards(tenantId, taskId)
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        throw error
      }
    }
  )

  fastify.put(
    '/:taskId/boards/:boardId/explicit',
    { preHandler: [boardContextUpdateAuthenticate] },
    async (request, reply) => {
      const { taskId, boardId } = explicitTaskBoardMembershipParamsSchema.parse(request.params)
      const body = explicitBoardMembershipSchema.parse(request.body || {})
      return executeMembershipIntent(
        request,
        reply,
        {
          intent: 'boards.memberships.explicit.set',
          payload: { task_id: taskId, board_id: boardId, effect: body.effect },
        },
        'boards.memberships.explicit.set.result'
      )
    }
  )

  fastify.delete(
    '/:taskId/boards/:boardId/explicit',
    { preHandler: [boardContextUpdateAuthenticate] },
    async (request, reply) => {
      const { taskId, boardId } = explicitTaskBoardMembershipParamsSchema.parse(request.params)
      return executeMembershipIntent(
        request,
        reply,
        {
          intent: 'boards.memberships.explicit.clear',
          payload: { task_id: taskId, board_id: boardId },
        },
        'boards.memberships.explicit.clear.result'
      )
    }
  )

  fastify.get(
    '/events',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Stream task updates using Server-Sent Events',
        querystring: {
          type: 'object',
          properties: {
            task_id: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            description: 'SSE stream',
            type: 'string',
            contentType: 'text/event-stream',
          },
          401: taskDeleteErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      const query = taskRealtimeStreamQuerySchema.parse(request.query)
      const taskIdFilter = query.task_id || null

      reply.raw.setHeader('Content-Type', 'text/event-stream')
      reply.raw.setHeader('Cache-Control', 'private, no-store')
      reply.raw.setHeader('Connection', 'keep-alive')
      reply.raw.setHeader('X-Accel-Buffering', 'no')

      const sendEvent = (payload: any) => {
        if (payload.tenantId !== tenantId) return
        if (taskIdFilter && payload.taskId !== taskIdFilter) return
        sendSSEEvent(reply, 'task_event', payload)
      }

      const unsubscribe = taskRealtimeBus.subscribe(tenantId, sendEvent)
      const heartbeat = setInterval(() => {
        reply.raw.write(': heartbeat\n\n')
      }, 25000)

      sendSSEEvent(reply, 'connected', {
        tenant_id: tenantId,
        task_id: taskIdFilter,
      })

      request.raw.on('close', () => {
        clearInterval(heartbeat)
        unsubscribe()
      })
      request.raw.on('aborted', () => {
        clearInterval(heartbeat)
        unsubscribe()
      })
    }
  )

  // List all tasks
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'List all tasks with optional filters',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            status: {
              type: 'string',
              enum: ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'],
            },
            board_id: { type: 'string', format: 'uuid' },
            without_board: { type: 'boolean' },
            project_id: { type: 'string', format: 'uuid' },
            initiative_id: { type: 'string', format: 'uuid' },
            contact_id: { type: 'string', format: 'uuid' },
            priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
            search: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                person_id: { type: 'string', nullable: true },
                contact_id: { type: 'string', nullable: true },
                company_id: { type: 'string', nullable: true },
                assignee_user_profile_id: { type: 'string', nullable: true },
                assigned_agent_id: { type: 'string', nullable: true },
                board_id: { type: 'string', nullable: true },
                goal_id: { type: 'string', nullable: true },
                project_id: { type: 'string', nullable: true },
                initiative_id: { type: 'string', nullable: true },
                hat_id: { type: 'string' },
                subtask_total: { type: 'number' },
                completed_subtask_count: { type: 'number' },
                comment_count: { type: 'number' },
                title: { type: 'string' },
                description: { type: 'string', nullable: true },
                origin: taskOriginResponseSchema,
                status: { type: 'string' },
                control_state: { type: 'string' },
                paused_at: { type: 'string', nullable: true },
                stopped_at: { type: 'string', nullable: true },
                priority: { type: 'string' },
                due_date: { type: 'string', nullable: true },
                created_at: { type: 'string' },
              },
            },
          },
          400: taskMessageErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            code: 'TASK_TENANT_REQUIRED',
            message: 'Authenticated tenant context is required',
            retryable: false,
          },
        })
      }

      const tasks = await taskService.list({
        tenantId,
        status: query.status,
        boardId: query.board_id,
        withoutBoard: query.without_board,
        parentTaskId: query.parent_task_id,
        projectId: query.project_id,
        initiativeId: query.initiative_id,
        contactId: query.contact_id,
        priority: query.priority,
        search: query.search,
      })

      return tasks
    }
  )

  // Get tasks grouped by status (for Kanban board)
  fastify.get(
    '/kanban',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const query = z
        .object({
          tenant_id: z.string().optional(),
          board_id: z.string().uuid().optional(),
          without_board: queryBooleanSchema.optional(),
          project_id: z.string().uuid().optional(),
          initiative_id: z.string().uuid().optional(),
        })
        .parse(request.query)

      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            code: 'TASK_TENANT_REQUIRED',
            message: 'Authenticated tenant context is required',
            retryable: false,
          },
        })
      }

      const tasks = await taskService.getTasksByStatus({
        tenantId,
        boardId: query.board_id,
        withoutBoard: query.without_board,
        projectId: query.project_id,
        initiativeId: query.initiative_id,
      })

      return tasks
    }
  )

  fastify.get(
    '/assignees',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'TASK_TENANT_REQUIRED',
            retryable: false,
          },
        })
      }

      const db = getDatabase()
      const [users, agents, agentOverrides] = await Promise.all([
        db
          .selectFrom('user_profiles' as any)
          .select(['id', 'tenant_id', 'display_name', 'full_name', 'email', 'avatar_url'] as any)
          .where('tenant_id', '=', tenantId as any)
          .orderBy('display_name', 'asc')
          .orderBy('full_name', 'asc')
          .execute(),
        db
          .selectFrom('agent')
          .select([
            'id',
            'tenant_id',
            'name',
            'display_name',
            'agent_key',
            'role',
            'role_name',
            'status',
            'avatar_url',
          ])
          .where('tenant_id', '=', tenantId)
          .where('status', '!=', 'archived')
          .orderBy('display_name', 'asc')
          .orderBy('name', 'asc')
          .execute(),
        db
          .selectFrom('agent_user_override')
          .select(['agent_id', 'avatar_override'])
          .where('tenant_id', '=', tenantId)
          .execute()
          .catch(() => [] as Array<{ agent_id: string; avatar_override: string | null }>),
      ])

      const avatarOverrideByAgent = new Map(
        agentOverrides
          .filter((row) => Boolean(row.avatar_override))
          .map((row) => [row.agent_id, row.avatar_override as string])
      )

      return {
        users: users
          .filter((user: any) => !isSyntheticAssigneeUser(user))
          .map((user: any) => ({
            id: user.id,
            tenant_id: user.tenant_id,
            display_name: user.display_name || null,
            full_name: user.full_name || null,
            email: user.email || null,
            avatar_url: user.avatar_url || null,
            // Explicit acceptance-account names from B-56 §4.2; no content classification.
            is_test: [user.display_name, user.full_name].some((name) =>
              isTestMarker(name) || (typeof name === 'string' &&
                ['Test User', 'Latency Probe', 'QA '].some((marker) => name.includes(marker)))
            ),
          })),
        agents: agents
          .filter((agent) => agent.status === 'active')
          .map((agent) => ({
            ...agent,
            avatar_url: avatarOverrideByAgent.get(agent.id) || agent.avatar_url || null,
          })),
      }
    }
  )

  fastify.get('/read-model', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    if (!tenantId) {
      return reply
        .status(401)
        .send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Authenticated tenant context is required'))
    }

    const parsed = taskReadModelQuerySchema.safeParse(request.query ?? {})
    if (!parsed.success) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_READ_MODEL_INVALID_QUERY', 'Invalid task query'))
    }

    const viewerUserId = request.user?.id
    if (parsed.data.flow_projection && !viewerUserId) {
      return reply
        .status(401)
        .send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Authenticated user context is required'))
    }

    return taskReadModelService.list({
      tenantId,
      flowProjection: parsed.data.flow_projection ?? false,
      viewerUserId,
      page: parsed.data.page,
      pageSize: parsed.data.page_size,
      search: parsed.data.search,
      status: parsed.data.status,
      statusNot: parsed.data.status_not,
      openOnly: parsed.data.open_only,
      priority: parsed.data.priority,
      taskIds: parsed.data.task_ids,
      boardId: parsed.data.board_id,
      companyId: parsed.data.company_id,
      projectId: parsed.data.project_id,
      initiativeId: parsed.data.initiative_id,
      oneOffOnly: parsed.data.one_off_only,
      assigneeUserProfileId: parsed.data.assignee_user_profile_id,
      assignedAgentId: parsed.data.assigned_agent_id,
      completedAtRange:
        parsed.data.completed_at_from || parsed.data.completed_at_to
          ? {
              from: parsed.data.completed_at_from ? new Date(parsed.data.completed_at_from) : null,
              to: parsed.data.completed_at_to ? new Date(parsed.data.completed_at_to) : null,
            }
          : undefined,
      sort: parsed.data.sort,
      direction: parsed.data.direction,
    })
  })

  function sendBulkStatusResult(
    reply: FastifyReply,
    result: Awaited<ReturnType<typeof executeBulkCommand>>
  ) {
    const blocked = result.results.filter((item) => item.error?.code === 'TASK_CLOSE_NOT_READY')
    if (!blocked.length) return result
    const reasons = blocked.flatMap((item) => item.error?.reasons ?? [])
    return reply.status(409).send({
      ...result,
      error: taskErrorEnvelope('TASK_CLOSE_NOT_READY', 'Tasks cannot be closed yet.', undefined, false, reasons).error,
    })
  }

  fastify.post('/bulk/status', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    const actorContext = getRequestActorContext(request, 'api')
    if (!tenantId || !userId) {
      return reply.status(401).send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized'))
    }
    const parsed = bulkStatusSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_INVALID_REQUEST', 'Invalid bulk status request'))
    }
    if (parsed.data.ids.length === 0) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_EMPTY', 'At least one task id is required'))
    }
    const result = await executeBulkCommand({
      command: 'status',
      ids: parsed.data.ids,
      tenantId,
      userId,
      actorContext,
      status: parsed.data.status,
    })
    return sendBulkStatusResult(reply, result)
  })

  fastify.post('/bulk/priority', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    const actorContext = getRequestActorContext(request, 'api')
    if (!tenantId || !userId) {
      return reply.status(401).send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized'))
    }
    const parsed = bulkPrioritySchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_INVALID_REQUEST', 'Invalid bulk priority request'))
    }
    if (parsed.data.ids.length === 0) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_EMPTY', 'At least one task id is required'))
    }
    return executeBulkCommand({
      command: 'priority',
      ids: parsed.data.ids,
      tenantId,
      userId,
      actorContext,
      priority: parsed.data.priority,
    })
  })

  fastify.post('/bulk/assignment', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    const actorContext = getRequestActorContext(request, 'api')
    if (!tenantId || !userId) {
      return reply.status(401).send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized'))
    }
    const parsed = bulkAssignmentSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_INVALID_REQUEST', 'Invalid bulk assignment request'))
    }
    if (parsed.data.ids.length === 0) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_EMPTY', 'At least one task id is required'))
    }
    return executeBulkCommand({
      command: 'assignment',
      ids: parsed.data.ids,
      tenantId,
      userId,
      actorContext,
      assigneeUserProfileId: parsed.data.assignee_user_profile_id,
      assignedAgentId: parsed.data.assigned_agent_id,
    })
  })

  fastify.post('/bulk/move', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    const actorContext = getRequestActorContext(request, 'api')
    if (!tenantId || !userId) {
      return reply.status(401).send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized'))
    }
    const parsed = bulkMoveSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_INVALID_REQUEST', 'Invalid bulk move request'))
    }
    if (parsed.data.ids.length === 0) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_EMPTY', 'At least one task id is required'))
    }
    const result = await executeBulkCommand({
      command: 'move',
      ids: parsed.data.ids,
      tenantId,
      userId,
      actorContext,
      boardId: parsed.data.board_id,
      status: parsed.data.status,
    })
    return sendBulkStatusResult(reply, result)
  })

  fastify.post('/bulk/delete', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    const actorContext = getRequestActorContext(request, 'api')
    if (!tenantId || !userId) {
      return reply.status(401).send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized'))
    }
    const parsed = bulkDeleteSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_INVALID_REQUEST', 'Invalid bulk delete request'))
    }
    if (parsed.data.ids.length === 0) {
      return reply
        .status(400)
        .send(taskErrorEnvelope('TASK_BULK_EMPTY', 'At least one task id is required'))
    }
    return executeBulkCommand({
      command: 'delete',
      ids: parsed.data.ids,
      tenantId,
      userId,
      actorContext,
    })
  })

  // Get child tasks for a parent task. Child tasks are normal Kanban tasks; this endpoint
  // only exposes the hierarchy from the parent detail view.
  fastify.get(
    '/:id/children',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'List child tasks for a parent task',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: taskResponseProperties,
            },
          },
          ...taskRouteErrorResponses,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId || request.user?.tenant_id

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'TASK_TENANT_REQUIRED',
            retryable: false,
          },
        })
      }

      try {
        return await taskService.listChildTasks(id, tenantId)
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(normalizeTaskRouteErrorStatus(error.statusCode)).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  // Get task by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Get task by ID',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            include_deleted: { type: 'boolean', default: false },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: taskResponseProperties,
          },
          404: taskDeleteErrorResponseSchema,
          401: {
            anyOf: [
              taskDeleteErrorResponseSchema,
              {
                type: 'object',
                properties: {
                  error: { type: 'string' },
                },
                required: ['error'],
              },
            ],
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }
      const query = request.query as { include_deleted?: boolean }
      const task = await taskService.getTaskForTenant(id, tenantId, {
        includeDeleted: query.include_deleted === true,
      })

      if (!task) {
        return reply.status(404).send({
          error: {
            message: 'Task not found',
            code: 'TASK_NOT_FOUND',
            retryable: false,
          },
        })
      }

      return (await applyTestObjectMarkers(getDatabase(),tenantId,[task],row=>`task:${row.id}`))[0]
    }
  )

  fastify.get(
    '/:id/subtasks',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      return taskService.listSubtasks(id, tenantId)
    }
  )

  fastify.post(
    '/:id/subtasks',
    {
      preHandler: [requireAuth],
      schema: {
        body: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string', minLength: 1 },
            assignee_user_profile_id: prefixedUuidJsonSchema('user:'),
            due_date: {
              anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }],
            },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = createSubtaskSchema.parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id
      const actorContext = getRequestActorContext(request, 'api')

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'tasks.subtask.create',
              payload: {
                task_id: id,
                title: body.title,
                assignee_user_profile_id: body.assignee_user_profile_id ?? null,
                due_date: body.due_date ?? null,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: tenantId,
            actorContext,
          }
        )

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to create subtask',
              code: taskStructuredFailure(result)?.code ?? normalizeTaskOperationCode(result.errors[0]?.code, 'TASK_CREATE_FAILED'),
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        const created = await taskService.listSubtasks(id, tenantId).then((items) => items.at(-1))
        if (!created) {
          return reply.status(500).send({
            error: {
              message: 'Subtask creation completed but no subtask was returned',
              code: 'TASK_CREATE_RESULT_MISSING',
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        await wakeTaskRuntimeSessions(tenantId, id, 'task.subtask_created', undefined, {
          focus_subtask_id: created.id,
          focus_subtask_title: created.title,
        })
        return reply.status(201).send(created)
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.patch(
    '/:id/subtasks/:subtaskId',
    {
      preHandler: [requireAuth],
      schema: {
        body: {
          type: 'object',
          properties: {
            title: { type: 'string', minLength: 1 },
            completed: { type: 'boolean' },
            status: {
              type: 'string',
              enum: [
                'pending',
                'in_progress',
                'waiting_for_human',
                'waiting_for_ai',
                'blocked',
                'completed',
              ],
            },
            blocked_reason: {
              anyOf: [{ type: 'string' }, { type: 'null' }],
            },
            sort_order: { type: 'number' },
            assignee_user_profile_id: prefixedUuidJsonSchema('user:'),
            due_date: {
              anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }],
            },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { id, subtaskId } = subtaskParamsSchema.parse(request.params)
      const data = updateSubtaskSchema.parse(request.body)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const updated = await taskService.updateSubtask(id, subtaskId, tenantId, {
          title: data.title,
          completed: data.completed,
          status: data.status,
          blockedReason: data.blocked_reason === undefined ? undefined : data.blocked_reason,
          sortOrder: data.sort_order,
          assigneeUserProfileId: data.assignee_user_profile_id ?? undefined,
          dueDate:
            data.due_date === undefined
              ? undefined
              : data.due_date
                ? new Date(data.due_date)
                : null,
        }, getRequestActorContext(request, 'api'))
        await wakeTaskRuntimeSessions(tenantId, id, 'task.subtask_updated', undefined, {
          focus_subtask_id: updated.id,
          focus_subtask_title: updated.title,
          subtask_status: updated.status,
        })
        return updated
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.get(
    '/:id/comments',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      return taskService.listComments(id, tenantId)
    }
  )

  fastify.get(
    '/:id/history',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        return await taskService.getHistory(id, tenantId)
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.get(
    '/:id/results',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      return taskService.listResults(id, tenantId)
    }
  )

  fastify.get(
    '/:id/protocol',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = taskContextQuerySchema.parse(request.query || {})
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      const result = await taskContextService.getTaskProtocol(tenantId, id, query.agentId ?? null)
      if (!result) {
        return reply.status(404).send({
          error: {
            message: 'Task not found',
            code: 'TASK_NOT_FOUND',
            retryable: false,
          },
        })
      }
      return result
    }
  )

  fastify.get(
    '/:id/context-bundle',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = taskContextQuerySchema.parse(request.query || {})
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      const result = await taskContextService.getTaskContextBundle(
        tenantId,
        id,
        query.agentId ?? null
      )
      if (!result) {
        return reply.status(404).send({
          error: {
            message: 'Task not found',
            code: 'TASK_NOT_FOUND',
            retryable: false,
          },
        })
      }
      return result
    }
  )

  fastify.get(
    '/:id/context-gaps',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = taskContextQuerySchema.parse(request.query || {})
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      const result = await taskContextService.getTaskContextGaps(
        tenantId,
        id,
        query.agentId ?? null
      )
      if (!result) {
        return reply.status(404).send({
          error: {
            message: 'Task not found',
            code: 'TASK_NOT_FOUND',
            retryable: false,
          },
        })
      }
      return result
    }
  )

  fastify.get(
    '/:id/close-readiness',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = taskContextQuerySchema.parse(request.query || {})
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      const result = await taskContextService.getTaskCloseReadiness(
        tenantId,
        id,
        query.agentId ?? null
      )
      if (!result) {
        return reply.status(404).send({
          error: {
            message: 'Task not found',
            code: 'TASK_NOT_FOUND',
            retryable: false,
          },
        })
      }
      return result
    }
  )

  fastify.get(
    '/:id/result-validation',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = taskResultValidationQuerySchema.parse(request.query || {})
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      const result = await taskContextService.validateTaskResult(
        tenantId,
        id,
        query.resultId ?? null,
        query.agentId ?? null
      )
      if (!result) {
        return reply.status(404).send({
          error: {
            message: 'Task not found',
            code: 'TASK_NOT_FOUND',
            retryable: false,
          },
        })
      }
      return result
    }
  )

  fastify.post(
    '/:id/results',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = taskResultBodySchema.parse(request.body)
      const tenantId = request.tenantId
      const actorContext = getRequestActorContext(request, 'api')

      if (!tenantId) {
        return reply.status(401).send({
          error: { message: 'Unauthorized', code: 'TASK_UNAUTHORIZED', retryable: false },
        })
      }

      try {
        return await taskService.createResult(
          {
            taskId: id,
            subtaskId: body.subtask_id ?? null,
            tenantId,
            resultType: body.result_type,
            title: body.title,
            content: body.content ?? null,
            contentJson: body.content_json ?? null,
            metadataJson: body.metadata_json ?? {},
            status: body.status ?? 'draft',
          },
          actorContext
        )
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.patch(
    '/:id/results/:resultId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { resultId } = resultParamsSchema.parse(request.params)
      const body = updateTaskResultBodySchema.parse(request.body)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: { message: 'Unauthorized', code: 'TASK_UNAUTHORIZED', retryable: false },
        })
      }

      try {
        return await taskService.updateResult(
          resultId,
          tenantId,
          {
            title: body.title,
            content: body.content,
            contentJson: body.content_json,
            metadataJson: body.metadata_json ?? {},
            status: body.status,
          },
          getRequestActorContext(request, 'api')
        )
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/:id/comments',
    {
      preHandler: [requireAuth],
      schema: {
        body: {
          type: 'object',
          required: ['body'],
          properties: {
            body: { type: 'string', minLength: 1 },
            parent_comment_id: {
              anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
            },
            mentions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  user_profile_id: {
                    anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
                  },
                  agent_id: {
                    anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = createCommentSchema.parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id
      const actorContext = getRequestActorContext(request, 'api')

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      const existingCommentIds = new Set(
        (await taskService.listComments(id, tenantId)).map((comment) => comment.id)
      )
      const db = getDatabase()
      const inferredMentions = await resolveMentionTargetsFromBody({
        db,
        tenantId,
        body: body.body,
      })
      const mergedMentions = [
        ...(body.mentions || []).map((mention) => ({
          user_profile_id: mention.user_profile_id ?? null,
          agent_id: mention.agent_id ?? null,
        })),
        ...inferredMentions.map((mention) =>
          mention.type === 'user'
            ? { user_profile_id: mention.id, agent_id: null }
            : { user_profile_id: null, agent_id: mention.id }
        ),
      ].filter((mention, index, array) => {
        const key = `${mention.user_profile_id ?? ''}:${mention.agent_id ?? ''}`
        return (
          array.findIndex(
            (item) => `${item.user_profile_id ?? ''}:${item.agent_id ?? ''}` === key
          ) === index
        )
      })

      try {
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'tasks.comment.create',
              payload: {
                task_id: id,
                body: body.body,
                parent_comment_id: body.parent_comment_id ?? null,
                mentions: mergedMentions,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: tenantId,
            actorContext,
          }
        )

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to create comment',
              code: normalizeTaskOperationCode(result.errors[0]?.code, 'TASK_CREATE_FAILED'),
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        const createdFromResult = extractCreatedCommentPayload(result)
        const created =
          createdFromResult && typeof createdFromResult.id === 'string'
            ? createdFromResult
            : await taskService.listComments(id, tenantId).then((items) => {
                const expectedParentId = body.parent_comment_id ?? null
                const trimmedBody = body.body.trim()
                const candidatePool = [...items]
                  .reverse()
                  .filter((comment) => !existingCommentIds.has(comment.id))

                return (
                  candidatePool.find(
                    (comment) =>
                      comment.parent_comment_id === expectedParentId && comment.body === trimmedBody
                  ) ||
                  candidatePool[0] ||
                  null
                )
              })
        if (!created) {
          return reply.status(500).send({
            error: {
              message: 'Comment creation completed but no comment was returned',
              code: 'TASK_CREATE_RESULT_MISSING',
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }
        const mentionedAgents = mergedMentions
          .map((mention) => mention.agent_id ?? null)
          .filter((value): value is string => Boolean(value))
        /* The comment is committed at this point. Everything below only tells the agent runtime
           about it, and the runtime's durability fence refuses in every environment where
           `AGENT_RUNTIME_DURABILITY_ENABLED` is unset — which is all of them. So the notification is
           best-effort and disclosed, never a reason to answer 5xx over a stored comment. Only that
           one error class is absorbed; see `taskCommentRuntimeNotification.ts`. */
        let resumedSessionIds: string[] = []
        const runtimeNotification = await deliverTaskCommentRuntimeNotification({
          taskId: id,
          commentId: created.id,
          log: request.log,
          notify: async () => {
            resumedSessionIds = await agentSessionService.resolveAsksFromTaskComment({
              tenantId,
              taskId: id,
              commentId: created.id,
              parentCommentId: created.parent_comment_id,
              body: created.body,
              userId,
            })
            await agentSessionService.redirectCurrentTaskRunFromUserMessage({
              tenantId,
              taskId: id,
              commentId: created.id,
              body: created.body,
              userId,
              // An exact ask reply already has an authoritative wait-resolution input. Do not
              // duplicate that answer as a redirect; unrelated active sessions remain eligible.
              excludedSessionIds: resumedSessionIds,
            })
          },
        })
        await wakeTaskRuntimeSessions(tenantId, id, 'task.comment_created', mentionedAgents, {
          comment_id: created.id,
          body: created.body,
          parent_comment_id: created.parent_comment_id,
          author_type: 'user',
          mentioned_agent_ids: mentionedAgents,
        })
        void resumeTaskSessionsAfterAskResolution({
          tenantId,
          taskId: id,
          resumedSessionIds,
          log: request.log,
        })
        return reply.status(201).send({ ...created, runtime_notification: runtimeNotification })
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.delete(
    '/:id/subtasks/:subtaskId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id, subtaskId } = subtaskParamsSchema.parse(request.params)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        await taskService.deleteSubtask(id, subtaskId, tenantId, undefined, getRequestActorContext(request, 'api'))
        await wakeTaskRuntimeSessions(tenantId, id, 'task.subtask_deleted')
        return reply.status(204).send()
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  // Create task
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Create a new task',
        body: {
          type: 'object',
          required: ['title'],
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            origin: taskOriginJsonSchema,
            parent_task_id: {
              anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
            },
            contact_id: { type: 'string', format: 'uuid' },
            company_id: {
              anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
            },
            assignee_user_profile_id: prefixedUuidJsonSchema('user:'),
            assigned_agent_id: prefixedUuidJsonSchema('agent:'),
            board_id: {
              anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
            },
            goal_id: {
              anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
            },
            project_id: { type: 'string', format: 'uuid' },
            initiative_id: { type: 'string', format: 'uuid' },
            hat_id: { type: 'string', format: 'uuid' },
            agent_loop_version: { type: 'string' },
            title: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            status: { type: 'string', enum: TASK_WORKFLOW_STATUSES },
            status_id: { type: 'string', format: 'uuid' },
            waiting_reason: { type: ['string', 'null'] },
            blocked_reason: { type: ['string', 'null'] },
            start_date: { type: 'string', format: 'date-time', nullable: true },
            effort_minutes: { type: 'integer', nullable: true },
            milestone_id: { type: 'string', format: 'uuid', nullable: true },
            due_date: { type: 'string', format: 'date-time' },
            priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
            ai_assignment_mode: { type: 'string', enum: ['explicit', 'team_queue'] },
            ai_routing_keys: {
              type: 'array',
              maxItems: 32,
              items: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: taskResponseProperties,
          },
          ...taskRouteErrorResponses,
        },
      },
    },
    async (request, reply) => {
      const data = createTaskSchema.parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const userId = request.user?.id
      const tenantId = request.tenantId

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await withRequestRunTestProvenance(request, () => coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'tasks.create',
              payload: {
                title: data.title,
                ...(data.origin ? { origin: data.origin } : {}),
                parent_task_id: data.parent_task_id ?? null,
                description: data.description ?? null,
                status: data.status,
                ...(data.status_id !== undefined ? { status_id: data.status_id } : {}),
                ...(data.waiting_reason !== undefined ? { waiting_reason: data.waiting_reason } : {}),
                ...(data.blocked_reason !== undefined ? { blocked_reason: data.blocked_reason } : {}),
                priority: data.priority,
                hat_id: data.hat_id,
                contact_id: data.contact_id ?? null,
                company_id: data.company_id ?? null,
                board_id: data.board_id ?? null,
                goal_id: data.goal_id ?? null,
                project_id: data.project_id ?? null,
                initiative_id: data.initiative_id ?? null,
                assignee_id: null,
                assignee_user_profile_id: data.assignee_user_profile_id ?? null,
                assigned_agent_id: data.assigned_agent_id ?? null,
                ai_assignment_mode: data.ai_assignment_mode,
                ai_routing_keys: data.ai_routing_keys,
                agent_loop_version: data.agent_loop_version ?? null,
                start_date: data.start_date,
                effort_minutes: data.effort_minutes,
                milestone_id: data.milestone_id,
                due_date: data.due_date ?? null,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: tenantId,
            actorContext,
          }
        ))

        if (result.execution.status === 'error') {
          const structuredFailure = taskStructuredFailure(result)
          if (structuredFailure) {
            return reply.status(structuredFailure.status).send(
              taskErrorEnvelope(structuredFailure.code, structuredFailure.message, result.trace_id, false, structuredFailure.reasons)
            )
          }
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to create task',
              code: normalizeTaskOperationCode(result.errors[0]?.code, 'TASK_CREATE_FAILED'),
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        const taskId = extractEntityId(result, 'task', 'task.created')
        if (!taskId) {
          return reply.status(500).send({
            error: {
              message: 'Task creation completed but result did not include task id',
              code: 'TASK_CREATE_RESULT_MISSING',
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        const task = await taskService.getTaskForTenant(taskId, tenantId)
        if (!task) {
          return reply.status(404).send({
            error: {
              message: 'Created task not found',
              code: 'TASK_NOT_FOUND',
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        void wakeTaskRuntimeSessions(tenantId, taskId, 'task.assigned_or_created').catch(
          (error) => {
            fastify.log.warn(
              { error, tenantId, taskId },
              '[Tasks] Failed to wake task runtime sessions after create'
            )
          }
        )

        return reply.status(201).send(task)
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(normalizeTaskRouteErrorStatus(error.statusCode)).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/:id/review',
    {
      preHandler: [
        async (request, reply) => {
          if (requestPresentsServiceRoleKey(request)) {
            return reply.status(403).send(taskErrorEnvelope(
              'TASK_REVIEW_FORBIDDEN', 'Only a human can review a task', request.id
            ))
          }
        },
        requireAuth,
      ],
      schema: {
        tags: ['tasks'],
        description: 'Review an agent-created task',
        response: { 200: { type: 'object', properties: taskResponseProperties }, ...taskRouteErrorResponses },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized', request.id))
      }
      const { id } = paramsSchema.parse(request.params)
      const change = TaskReviewActionSchema.parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await coreEngine.execute({
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: { intent: 'tasks.review', payload: { task_id: id, change } },
      }, {
        traceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
      })
      const output = result.data?.find(
        (item) => item && typeof item === 'object' &&
          (item as { type?: string }).type === 'task.review.result'
      ) as { task: Task } | undefined
      if (result.status === 'success' && output) return output.task

      const error = result.errors[0]
      const details = error?.details as { code?: string; statusCode?: number } | undefined
      const status = details?.statusCode ?? (result.status === 'denied' ? 403 : 500)
      return reply.status(normalizeTaskRouteErrorStatus(status)).send(taskErrorEnvelope(
        normalizeTaskOperationCode(details?.code ?? error?.code, 'TASK_REVIEW_FAILED'),
        error?.message ?? 'Task review failed',
        result.trace_id
      ))
    }
  )

  const criterionParams = paramsSchema.extend({ criterionId: z.string().uuid() })
  const criteriaAuth = { preHandler: [requireAuth] }
  function taskCriteriaHandler(
    handle: (tenantId: string, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>
  ) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.tenantId) {
        return reply.status(401).send(taskErrorEnvelope('TASK_UNAUTHORIZED', 'Unauthorized'))
      }
      try {
        return await handle(request.tenantId, request, reply)
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send(taskErrorEnvelope('TASK_INVALID_REQUEST', 'Invalid criterion request'))
        }
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send(taskErrorEnvelope(error.code, error.message))
        }
        throw error
      }
    }
  }

  fastify.get('/:id/criteria', criteriaAuth, taskCriteriaHandler(async (tenantId, request) => {
    const { id } = paramsSchema.parse(request.params)
    return { items: await taskService.listAcceptanceCriteria(tenantId, id) }
  }))

  fastify.post('/:id/criteria', criteriaAuth, taskCriteriaHandler(async (tenantId, request, reply) => {
    const { id } = paramsSchema.parse(request.params)
    const input = TaskAcceptanceCriterionWriteSchema.parse(request.body)
    const criterion = await taskService.createAcceptanceCriterion(
      tenantId, id, input, getRequestActorContext(request, 'api')
    )
    return reply.status(201).send(criterion)
  }))

  fastify.patch('/:id/criteria/:criterionId', criteriaAuth, taskCriteriaHandler(async (tenantId, request) => {
    const { id, criterionId } = criterionParams.parse(request.params)
    const input = TaskAcceptanceCriterionPatchSchema.parse(request.body)
    return taskService.updateAcceptanceCriterion(
      tenantId, id, criterionId, input, getRequestActorContext(request, 'api')
    )
  }))

  fastify.delete('/:id/criteria/:criterionId', criteriaAuth, taskCriteriaHandler(async (tenantId, request, reply) => {
    const { id, criterionId } = criterionParams.parse(request.params)
    await taskService.deleteAcceptanceCriterion(tenantId, id, criterionId, getRequestActorContext(request, 'api'))
    return reply.status(204).send()
  }))

  // Update task
  fastify.patch(
    '/:id',
    {
      preHandler: [boardContextUpdateAuthenticate],
      schema: {
        tags: ['tasks'],
        description: 'Update task',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            title: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            status: { type: 'string', enum: TASK_WORKFLOW_STATUSES },
            status_id: { type: 'string', format: 'uuid' },
            waiting_reason: { type: ['string', 'null'] },
            blocked_reason: { type: ['string', 'null'] },
            start_date: { type: 'string', format: 'date-time', nullable: true },
            effort_minutes: { type: 'integer', nullable: true },
            milestone_id: { type: 'string', format: 'uuid', nullable: true },
            area_id: { type: 'string', format: 'uuid', nullable: true },
            category_id: { type: 'string', format: 'uuid', nullable: true },
            tag_ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
            due_date: {
              anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }],
            },
            priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
            completed_at: { type: 'string', format: 'date-time' },
            contact_id: { type: 'string', format: 'uuid' },
            company_id: { type: 'string', format: 'uuid' },
            assignee_user_profile_id: prefixedUuidJsonSchema('user:'),
            assigned_agent_id: prefixedUuidJsonSchema('agent:'),
            ai_assignment_mode: { type: 'string', enum: ['explicit', 'team_queue'] },
            ai_routing_keys: {
              type: 'array',
              maxItems: 32,
              items: { type: 'string', minLength: 1, maxLength: 128 },
            },
            responsibility: {
              type: 'object',
              properties: {
                responsible_employee_id: {
                  anyOf: [
                    { type: 'string', format: 'uuid' },
                    {
                      type: 'string',
                      pattern:
                        '^agent:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
                    },
                  ],
                },
                expected_mandate_version: {
                  type: 'integer',
                  minimum: 0,
                  maximum: Number.MAX_SAFE_INTEGER - 1,
                },
              },
              required: ['responsible_employee_id', 'expected_mandate_version'],
              additionalProperties: false,
            },
            board_id: {
              anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
            },
            project_id: { type: 'string', format: 'uuid' },
            initiative_id: { type: 'string', format: 'uuid' },
            hat_id: { type: 'string', format: 'uuid' },
            agent_loop_version: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: taskResponseProperties,
          },
          ...taskRouteErrorResponses,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updateTaskSchema.parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required from authenticated context',
            code: 'TASK_TENANT_REQUIRED',
            retryable: false,
          },
        })
      }
      if (!userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await boardContextUpdateCoreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'tasks.update',
              payload: {
                task_id: id,
                ...(data.runs_per_day_limit !== undefined ? { runs_per_day_limit: data.runs_per_day_limit } : {}),
                ...(data.title !== undefined ? { title: data.title } : {}),
                ...(data.description !== undefined ? { description: data.description } : {}),
                ...(data.status !== undefined ? { status: data.status } : {}),
                ...(data.status_id !== undefined ? { status_id: data.status_id } : {}),
                ...(data.waiting_reason !== undefined ? { waiting_reason: data.waiting_reason } : {}),
                ...(data.blocked_reason !== undefined ? { blocked_reason: data.blocked_reason } : {}),
                ...(data.start_date !== undefined ? { start_date: data.start_date } : {}),
                ...(data.effort_minutes !== undefined ? { effort_minutes: data.effort_minutes } : {}),
                ...(data.milestone_id !== undefined ? { milestone_id: data.milestone_id } : {}),
                ...(data.area_id !== undefined ? { area_id: data.area_id } : {}),
                ...(data.category_id !== undefined ? { category_id: data.category_id } : {}),
                ...(data.tag_ids !== undefined ? { tag_ids: data.tag_ids } : {}),
                ...(data.due_date !== undefined ? { due_date: data.due_date } : {}),
                ...(data.priority !== undefined ? { priority: data.priority } : {}),
                ...(data.completed_at !== undefined ? { completed_at: data.completed_at } : {}),
                ...(data.contact_id !== undefined ? { contact_id: data.contact_id } : {}),
                ...(data.company_id !== undefined ? { company_id: data.company_id } : {}),
                ...(data.assignee_user_profile_id !== undefined
                  ? { assignee_user_profile_id: data.assignee_user_profile_id }
                  : {}),
                ...(data.assigned_agent_id !== undefined
                  ? { assigned_agent_id: data.assigned_agent_id }
                  : {}),
                ...(data.ai_assignment_mode !== undefined
                  ? { ai_assignment_mode: data.ai_assignment_mode }
                  : {}),
                ...(data.ai_routing_keys !== undefined
                  ? { ai_routing_keys: data.ai_routing_keys }
                  : {}),
                ...(data.responsibility !== undefined
                  ? { responsibility: data.responsibility }
                  : {}),
                ...(data.board_id !== undefined ? { board_id: data.board_id } : {}),
                ...(data.project_id !== undefined ? { project_id: data.project_id } : {}),
                ...(data.initiative_id !== undefined ? { initiative_id: data.initiative_id } : {}),
                ...(data.hat_id !== undefined ? { hat_id: data.hat_id } : {}),
                ...(data.agent_loop_version !== undefined
                  ? { agent_loop_version: data.agent_loop_version }
                  : {}),
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: tenantId,
            actorContext,
          }
        )

        if (result.execution.status === 'error') {
          const structuredFailure = taskStructuredFailure(result)
          if (structuredFailure) {
            return reply.status(structuredFailure.status).send(
              taskErrorEnvelope(structuredFailure.code, structuredFailure.message, result.trace_id, false, structuredFailure.reasons)
            )
          }
          // CoreEngine wraps OperationError in EXECUTION_ERROR; its structured details retain the code.
          const runLimitInactive = result.errors[0]?.code === 'TASK_DAILY_RUN_LIMIT_NOT_ACTIVE' ||
            (result.errors[0]?.details as {code?: unknown} | undefined)?.code === 'TASK_DAILY_RUN_LIMIT_NOT_ACTIVE'
          return reply.status(runLimitInactive ? 409 : 400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to update task',
              code: runLimitInactive ? 'TASK_DAILY_RUN_LIMIT_NOT_ACTIVE' : normalizeTaskOperationCode(result.errors[0]?.code, 'TASK_UPDATE_FAILED'),
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        const task = await boardContextUpdateTaskService.getTaskForTenant(id, tenantId)
        if (!task) {
          return reply.status(404).send({
            error: {
              message: 'Task not found',
              code: 'TASK_NOT_FOUND',
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        await wakeTaskRuntimeSessions(tenantId, id, 'task.updated')

        return task
      } catch (error: any) {
        if (error instanceof OperationError) {
          const close = TaskCloseNotReadyDetailsSchema.safeParse(error)
          return reply.status(normalizeTaskRouteErrorStatus(error.statusCode)).send(taskErrorEnvelope(
            normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
            error.message,
            undefined,
            false,
            close.success ? close.data.reasons : undefined
          ))
        }
        throw error
      }
    }
  )

  // Move task to new status (for Kanban drag-and-drop)
  fastify.patch(
    '/:id/move',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Move task to a new status',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          anyOf: [{ required: ['status'] }, { required: ['status_id'] }],
          properties: {
            status: { type: 'string', enum: TASK_WORKFLOW_STATUSES },
            status_id: { type: 'string', format: 'uuid' },
            waiting_reason: { type: ['string', 'null'] },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              status: { type: 'string' },
              status_id: { type: 'string', nullable: true },
              status_group: { type: 'string' },
              status_label: { type: 'string' },
              waiting_reason: { type: 'string', nullable: true },
              updated_at: { type: 'string' },
            },
          },
          ...taskRouteErrorResponses,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { status, status_id, waiting_reason } = moveTaskSchema.parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required from authenticated context',
            code: 'TASK_TENANT_REQUIRED',
            retryable: false,
          },
        })
      }
      if (!userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'tasks.move_status',
              payload: {
                task_ids: [id],
                ...(status !== undefined ? { status } : {}),
                ...(status_id !== undefined ? { status_id } : {}),
                ...(waiting_reason !== undefined ? { waiting_reason } : {}),
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: tenantId,
            actorContext,
          }
        )

        if (result.execution.status === 'error') {
          const structuredFailure = taskStructuredFailure(result)
          if (structuredFailure) {
            return reply.status(structuredFailure.status).send(
              taskErrorEnvelope(structuredFailure.code, structuredFailure.message, result.trace_id, false, structuredFailure.reasons)
            )
          }
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to move task',
              code: normalizeTaskOperationCode(result.errors[0]?.code, 'TASK_STATUS_FAILED'),
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        const task = await taskService.getTaskForTenant(id, tenantId)
        if (!task) {
          return reply.status(404).send({
            error: {
              message: 'Task not found',
              code: 'TASK_NOT_FOUND',
              retryable: false,
            },
            trace_id: result.trace_id,
          })
        }

        await wakeTaskRuntimeSessions(tenantId, id, 'task.status_changed')

        return task
      } catch (error: any) {
        if (error instanceof OperationError) {
          const close = TaskCloseNotReadyDetailsSchema.safeParse(error)
          return reply.status(normalizeTaskRouteErrorStatus(error.statusCode)).send(taskErrorEnvelope(
            normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
            error.message,
            undefined,
            false,
            close.success ? close.data.reasons : undefined
          ))
        }
        throw error
      }
    }
  )

  fastify.post(
    '/:id/pause',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Pause a task tree without changing Kanban workflow status',
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await taskService.pauseTaskTree(id, tenantId, actorContext)
        return {
          task: result.task,
          affected_task_ids: result.affectedTaskIds,
          affected_subtask_ids: result.affectedSubtaskIds,
          archived_task_ids: result.archivedTaskIds,
        }
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/:id/resume',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Resume a paused or stopped task tree without changing Kanban workflow status',
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await taskService.resumeTaskTree(id, tenantId, actorContext)
        return {
          task: result.task,
          affected_task_ids: result.affectedTaskIds,
          affected_subtask_ids: result.affectedSubtaskIds,
          archived_task_ids: result.archivedTaskIds,
        }
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/:id/stop',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Stop a task tree and optionally archive it',
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            archive: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = stopTaskSchema.parse(request.body || {})
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await taskService.stopTaskTree(id, tenantId, actorContext, {
          archive: body.archive,
          authorization: {
            actorUserId: userId,
            tenantAdmin: request.tenantRole === 'admin',
          },
        })
        return {
          task: result.task,
          affected_task_ids: result.affectedTaskIds,
          affected_subtask_ids: result.affectedSubtaskIds,
          archived_task_ids: result.archivedTaskIds,
        }
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/:id/clone',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      const actorContext = getRequestActorContext(request, 'api')

      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }
      if (!userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const clonedTask = await taskService.cloneTask(id, tenantId, actorContext)
        await wakeTaskRuntimeSessions(
          tenantId,
          clonedTask.id,
          'task.cloned',
          clonedTask.assigned_agent_id ? [clonedTask.assigned_agent_id] : undefined
        )
        return reply.status(201).send(clonedTask)
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )

  // Delete task (soft delete)
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tasks'],
        description: 'Delete task (soft delete)',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          204: {
            type: 'null',
            description: 'Task deleted successfully',
          },
          400: taskDeleteErrorResponseSchema,
          403: taskDeleteErrorResponseSchema,
          404: taskDeleteErrorResponseSchema,
          409: taskDeleteErrorResponseSchema,
          401: taskDeleteErrorResponseSchema,
          500: taskDeleteErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required from authenticated context',
            code: 'TASK_TENANT_REQUIRED',
            retryable: false,
          },
        })
      }
      if (!userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'TASK_UNAUTHORIZED',
            retryable: false,
          },
        })
      }

      try {
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'tasks.delete',
              payload: {
                task_id: id,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: tenantId,
            actorContext,
          }
        )
        const failure = getTaskDeleteHttpFailure(result)
        if (failure) {
          return reply.status(normalizeTaskRouteErrorStatus(failure.statusCode)).send({
            ...failure.body,
            error: {
              ...failure.body.error,
              code:
                failure.body.error.code === 'NOT_FOUND'
                  ? 'TASK_NOT_FOUND'
                  : failure.statusCode === 403
                    ? 'TASK_DELETE_FORBIDDEN'
                    : failure.body.error.code,
              retryable: failure.statusCode === 409,
            },
          })
        }
        return reply.status(204).send()
      } catch (error: any) {
        if (error instanceof OperationError && error.code === 'CONFLICT') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        if (error instanceof OperationError && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: normalizeTaskOperationCode(error.code, 'TASK_OPERATION_FAILED'),
              retryable: false,
            },
          })
        }
        throw error
      }
    }
  )
}
