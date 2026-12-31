import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { boardScopeInputFromWire, boardService, type BoardScope } from '../services/BoardService'
import { assetService } from '../services/AssetService'
import { boardTaskStatusService } from '../services/BoardTaskStatusService'
import { boardTaxonomyService } from '../services/BoardTaxonomyService'
import { taskService } from '../services/TaskService'
import { OperationError } from '../utils/errors'
import { boardMembershipService } from '../services/BoardMembershipService'
import {
  BOARD_NATIVE_ENTITY_ADAPTERS_V1,
  censusBoardNativeEntityAdapters,
  type BoardNativeAdapterCensus,
} from '../services/BoardNativeEntityAdapters'
import { entitySchemaService, type ReadSchemaInput } from '../services/EntitySchemaService'
import {
  boardManifestDryRunService,
  type BoardManifestDryRunInput,
} from '../services/BoardManifestDryRunService'
import {
  BoardCellValueConflictError,
  BoardRelationConflictError,
  BoardRecordVersionConflictError,
  entityValueService,
} from '../services/EntityValueService'
import {
  BoardQueryCompileError,
  type BoardQueryCompileErrorCode,
} from '../services/BoardQueryCompiler'
import {
  BoardQueryCursorConfigurationError,
  BoardQueryCursorError,
} from '../services/BoardQueryCursor'
import {
  BoardQueryUnavailableError,
  type BoardQueryRequesterKind,
  boardQueryService,
  type BoardQueryResultResponse,
  type RunBoardQueryInput,
} from '../services/BoardQueryService'
import {
  boardViewConfigService,
  type ArchiveBoardViewInput,
  type CreateBoardViewInput,
  type ListBoardViewsInput,
  type PatchBoardViewInput,
  type SaveBoardViewInput,
  type SetDefaultBoardViewInput,
} from '../services/BoardViewConfigService'
import {
  BoardViewArchiveQuerySchema,
  BoardTaskStatusCreateSchema,
  BoardTaskStatusDeleteSchema,
  BoardTaskStatusUpdateSchema,
  BoardTaskStatusWriteSchema,
  BoardTaxonomyCreateSchemas,
  BoardTaxonomyUpdateSchemas,
  TaskCloseNotReadyDetailsSchema,
  BoardViewCreateSchema,
  BoardViewPatchSchema,
  BoardViewSaveSchema,
  BoardQueryFilterSchema,
  BoardQuerySchema,
  type BoardEntitySchemaRead,
  type BoardQueryResultRead,
  type BoardEntityValuesRead,
  type BoardEntityValuesResponse,
  type BoardEntityReadFailure,
  type BoardFieldScope,
  boardEntitySchemaReadLoaded,
  boardEntitySchemaReadUnavailable,
  boardEntityValuesReadLoaded,
  boardEntityValuesReadUnavailable,
  BOARD_FIELD_SCOPES_V1,
  BOARD_ENTITY_FIELD_TYPES_V1,
  BoardStableKeySchema,
  BoardFieldValueInputSchema,
  boardQueryResultReadLoaded,
  boardQueryResultReadUnavailable,
  BoardManifestApplyRequestSchema,
  BoardManifestApplyResponseSchema,
  type BoardManifestApplyResponse,
  BoardManifestDryRunRequestSchema,
  BoardInactivityDaysSchema,
} from '@sara/contracts'

const uuidSchema = z.string().uuid()
const paramsSchema = z.object({ id: uuidSchema })
const queryBooleanSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  const normalized = value.trim().toLowerCase()
  if (['true', '1', 'yes'].includes(normalized)) return true
  if (['false', '0', 'no'].includes(normalized)) return false
  return value
}, z.boolean())
const listQuerySchema = z.object({
  directory: queryBooleanSchema.optional(),
  include_archived: queryBooleanSchema.optional(),
})
const membershipListQuerySchema = z.object({
  cursor: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  state: z.enum(['active', 'all']).optional(),
  origin: z.enum(['explicit']).optional(),
})
const boardMembershipParamsSchema = z.object({ boardId: uuidSchema })
const boardRecordParamsSchema = z.object({ boardId: uuidSchema, recordId: uuidSchema })
const boardRecordRelationParamsSchema = z.object({
  boardId: uuidSchema,
  recordId: uuidSchema,
  fieldId: uuidSchema,
})
const boardRelationSourceQuerySchema = z
  .object({ source_kind: z.literal('task').optional() })
  .strict()
const boardRelationTargetSearchQuerySchema = z
  .object({
    source_kind: z.literal('task').optional(),
    q: z.string().trim().min(1).max(120),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .strict()
const boardRelationSetBodySchema = z
  .object({
    target_object_ref_ids: z.array(uuidSchema).max(1000),
    expected_target_object_ref_ids: z.array(uuidSchema).max(1000),
  })
  .strict()
const boardRecordReadQuerySchema = z
  .object({
    include_archived: queryBooleanSchema.optional(),
    include_history: queryBooleanSchema.optional(),
    history_cursor: z.string().max(80).optional(),
  })
  .strict()
const objectValuesParamsSchema = z.object({ objectRefId: uuidSchema })
const objectValuesQuerySchema = z.object({ board_id: uuidSchema.optional() }).strict()
const membershipValuesParamsSchema = z.object({ boardId: uuidSchema, membershipId: uuidSchema })
/**
 * `entity_type_id` accepts one id or several. Fastify's default query parser yields a string for a
 * single occurrence and an array for repeats, so both are coerced to an array here rather than the
 * caller having to know which it will get.
 */
const entitySchemaQuerySchema = z.object({
  include_archived: queryBooleanSchema.optional(),
  entity_type_id: z
    .preprocess(
      (value) => (value === undefined || Array.isArray(value) ? value : [value]),
      z.array(uuidSchema).max(200)
    )
    .optional(),
})
const boardViewParamsSchema = z.object({ boardId: uuidSchema, viewId: uuidSchema })
const boardFieldParamsSchema = z.object({ boardId: uuidSchema, fieldId: uuidSchema })
const boardFieldOptionInputSchema = z
  .object({
    key: BoardStableKeySchema,
    label: z.string().trim().min(1),
    color: z.string().trim().nullable().optional(),
    sort_order: z.number().int().min(0).optional(),
    is_default: z.boolean().optional(),
  })
  .strict()
const boardFieldCreateBodySchema = z
  .object({
    entity_type_id: uuidSchema,
    seed_from_task_status: z.literal(true).optional(),
    board_id: uuidSchema.nullable().optional(),
    key: BoardStableKeySchema,
    name: z.string().trim().min(1),
    description: z.string().trim().nullable().optional(),
    field_type: z.enum(BOARD_ENTITY_FIELD_TYPES_V1),
    scope: z.enum(BOARD_FIELD_SCOPES_V1),
    is_required: z.boolean().optional(),
    is_unique: z.boolean().optional(),
    default_value: z.unknown().optional(),
    validation_json: z.record(z.string(), z.unknown()).optional(),
    config_json: z.record(z.string(), z.unknown()).optional(),
    sort_order: z.number().int().min(0).optional(),
    options: z.array(boardFieldOptionInputSchema).max(500).optional(),
    confirmed: z.literal(true),
  })
  .strict()
const boardFieldUpdateBodySchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    description: z.string().trim().nullable().optional(),
    is_required: z.boolean().optional(),
    is_unique: z.boolean().optional(),
    default_value: z.unknown().optional(),
    validation_json: z.record(z.string(), z.unknown()).optional(),
    config_json: z.record(z.string(), z.unknown()).optional(),
    sort_order: z.number().int().min(0).optional(),
    confirmed: z.literal(true),
  })
  .strict()
const boardFieldArchiveBodySchema = z.object({ confirmed: z.literal(true) }).strict()
const boardFieldOptionsReplaceBodySchema = z
  .object({
    expected_schema_version: z.number().int().positive(),
    options: z.array(boardFieldOptionInputSchema).max(500),
    confirmed: z.literal(true),
  })
  .strict()
const boardFieldIdempotencyKeySchema = z.string().trim().min(8).max(80)
const boardEntityTypeCreateBodySchema = z
  .object({
    key: BoardStableKeySchema,
    name_singular: z.string().trim().min(1),
    name_plural: z.string().trim().min(1),
    description: z.string().trim().nullable().optional(),
    icon: z.string().trim().nullable().optional(),
    color: z.string().trim().nullable().optional(),
    title_field: z
      .object({ key: BoardStableKeySchema.optional(), name: z.string().trim().min(1).optional() })
      .strict()
      .optional(),
    confirmed: z.literal(true),
  })
  .strict()
const boardRecordCreateBodySchema = z
  .object({
    title: z.string().trim().min(1),
    canonical_key: BoardStableKeySchema.nullable().optional(),
    expected_schema_version: z.number().int().positive(),
    initial_values: z
      .array(
        z
          .object({
            field: z
              .object({ scope: z.enum(BOARD_FIELD_SCOPES_V1), field_id: uuidSchema })
              .strict(),
            value: BoardFieldValueInputSchema,
          })
          .strict()
      )
      .max(500)
      .optional(),
    initial_relations: z
      .array(
        z
          .object({
            field: z.object({ scope: z.literal('object'), field_id: uuidSchema }).strict(),
            target_object_ref_ids: z.array(uuidSchema).max(500),
          })
          .strict()
      )
      .max(500)
      .optional(),
  })
  .strict()
const expectedRecordVersionSchema = z.string().regex(/^[1-9][0-9]{0,17}$/)
const boardRecordAssetSetBodySchema = z
  .object({ asset_id: uuidSchema, operation: z.enum(['link', 'unlink']) })
  .strict()
const boardRecordCommentMentionSchema = z
  .object({
    user_profile_id: uuidSchema.nullable().optional(),
    agent_id: uuidSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (mention) => Boolean(mention.user_profile_id) !== Boolean(mention.agent_id),
    'A comment mention must target exactly one user or AI employee'
  )
const boardRecordCommentCreateBodySchema = z
  .object({
    body: z.string().trim().min(1),
    parent_comment_id: uuidSchema.nullable().optional(),
    mentions: z.array(boardRecordCommentMentionSchema).max(100).optional(),
  })
  .strict()
const boardRecordUpdateBodySchema = z
  .object({
    expected_record_version: expectedRecordVersionSchema,
    title: z.string().trim().min(1).optional(),
    canonical_key: BoardStableKeySchema.nullable().optional(),
  })
  .strict()
  .refine((body) => body.title !== undefined || body.canonical_key !== undefined, {
    message: 'At least one record property is required',
  })
const boardRecordLifecycleBodySchema = z
  .object({ expected_record_version: expectedRecordVersionSchema })
  .strict()
/** A cell write always carries the value revision observed by the caller. */
const cellWriteChangeBodySchema = z
  .object({
    field: z.object({ scope: z.enum(BOARD_FIELD_SCOPES_V1), field_id: uuidSchema }).strict(),
    expected: z
      .object({
        value_id: uuidSchema,
        value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
      })
      .strict()
      .nullable(),
    value: BoardFieldValueInputSchema.nullable(),
  })
  .strict()
const cellWriteBodySchema = z.union([
  cellWriteChangeBodySchema,
  z
    .object({
      changes: z.tuple([cellWriteChangeBodySchema, cellWriteChangeBodySchema]),
    })
    .strict(),
])
const boardQueryRequestSchema = z
  .object({
    query: BoardQuerySchema,
    limit: z.number().int().positive().optional(),
    cursor: z.string().min(1).max(8_192).nullable().optional(),
    /** One lane of `query.grouping`: the page and its cursor walk only that lane. */
    group: z.object({ key: z.string().min(1).max(1_000).nullable() }).strict().optional(),
  })
  .strict()
const replaceViewPositionsSchema = z
  .object({
    group_key: z.string().regex(/^status:[^:]+$/),
    membership_ids: z.array(uuidSchema).max(5000),
    expected_order_version: z.string().regex(/^\d+$/),
  })
  .strict()

/**
 * BRD-M07 anchor move. Mirrors `MoveBoardItemInputSchema` in `@sara/contracts`; restated here like
 * `replaceViewPositionsSchema` so the HTTP boundary is strict before CoreEngine sees the payload.
 *
 * Idempotency: CoreEngine persists failed results under the key as well, so a retry with the same
 * key replays the failure. Clients MUST mint a new `idempotency_key` after any 5xx or retryable
 * error (`BOARD_MOVE_RETRY`) and reuse a key only to re-send the identical request after a
 * transport failure whose outcome they never saw.
 */
const moveBoardItemSchema = z
  .object({
    membership_id: uuidSchema,
    expected_source_group_key: z.string().min(3).max(400),
    target_group_key: z.string().min(3).max(400),
    before_membership_id: uuidSchema.nullable(),
    after_membership_id: uuidSchema.nullable(),
    expected_object_version: z.string().regex(/^\d+$/),
    expected_order_version: z.string().regex(/^\d+$/),
    expected_cell_token: z
      .object({ value_id: uuidSchema, value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/) })
      .strict()
      .nullable()
      .optional(),
    target_status_id: uuidSchema.optional(),
    waiting_reason: z.string().nullable().optional(),
    idempotency_key: z.string().trim().min(8).max(200),
  })
  .strict()

const objectScopeSchema = z
  .object({
    scope_type: z.enum(['initiative', 'goal']),
    mode: z.enum(['include', 'exclude']).default('include'),
    scope_object_id: uuidSchema,
    include_descendants: z.boolean().default(false),
    is_default_creation_context: z.boolean().default(false),
    sort_order: z.number().int().min(0).optional(),
  })
  .strict()

const scopeSchema = z.union([
  objectScopeSchema,
  z
    .object({
      scope_type: z.literal('filter'),
      mode: z.enum(['include', 'exclude']).default('include'),
      filter: BoardQueryFilterSchema,
      sort_order: z.number().int().min(0).optional(),
    })
    .strict(),
])

const defaultScopeSchema = objectScopeSchema.extend({
  is_default_creation_context: z.literal(true).default(true),
  sort_order: z.number().int().min(0).default(0),
})

const createBoardSchema = z
  .object({
    // Auth middleware normalizes this server-authoritative compatibility field.
    // It is accepted at the HTTP boundary and never forwarded to CoreEngine.
    tenant_id: uuidSchema.optional(),
    name: z.string().trim().min(1),
    description: z.string().trim().optional().nullable(),
    primary_entity_type_id: uuidSchema.optional(),
    type_rule: z.enum(['auto', 'on', 'off']).optional(),
    scopes: z.array(scopeSchema).max(100).optional(),
  })
  .strict()

const updateBoardSchema = z
  .object({
    tenant_id: uuidSchema.optional(),
    name: z.string().trim().min(1).optional(),
    description: z.string().trim().optional().nullable(),
    inactivity_days: BoardInactivityDaysSchema.optional(),
    owner_company_id: uuidSchema.nullable().optional(),
    owner_person_id: uuidSchema.nullable().optional(),
    default_scope: defaultScopeSchema.nullable().optional(),
  })
  .strict()

const boardSummaryBodySchema = z.object({ text: z.string() }).strict()

const replaceScopesSchema = z
  .object({
    tenant_id: uuidSchema.optional(),
    scopes: z.array(scopeSchema).max(100),
    /**
     * The type rule: whether the Board includes every live entry of its primary type through the
     * DB-managed `entity_type` scope. Omitted keeps the stored value.
     */
    type_rule: z.enum(['auto', 'on', 'off']).optional(),
  })
  .strict()

type AuthHandler = typeof requireAuth
type BoardServiceDependency = Pick<
  typeof boardService,
  'list' | 'get' | 'listScopes' | 'getOwnerOptions' | 'previewScopes' | 'readContentSource'
>
type CoreEngineDependency = Pick<typeof coreEngine, 'execute'>
type BoardMembershipServiceDependency = Pick<
  typeof boardMembershipService,
  'getSystemView' | 'listBoardMemberships' | 'getViewPositions' | 'getTaskBoards'
>

export type BoardNativeAdapterCensusDependency = () => Promise<BoardNativeAdapterCensus>
type EntitySchemaServiceDependency = Pick<typeof entitySchemaService, 'readSchema' | 'rolloutMode'>
type EntityValueServiceDependency = Pick<
  typeof entityValueService,
  | 'readObjectValues'
  | 'readMembershipValues'
  | 'readBoardRecord'
  | 'searchRelationTargets'
  | 'rolloutMode'
>
type BoardRecordAssetServiceDependency = Pick<typeof assetService, 'list' | 'mailboxAccessForUser'>
type BoardRecordCommentServiceDependency = Pick<
  typeof taskService,
  'listBoardRecordComments' | 'createBoardRecordComment' | 'resolveCommentMentionsFromBody'
>
type BoardQueryServiceDependency = Pick<typeof boardQueryService, 'runQuery' | 'rolloutMode'>
type BoardManifestDryRunServiceDependency = Pick<typeof boardManifestDryRunService, 'dryRun'>
type BoardViewConfigServiceDependency = {
  listViews(input: ListBoardViewsInput): ReturnType<typeof boardViewConfigService.listViews>
  createView(input: CreateBoardViewInput): ReturnType<typeof boardViewConfigService.createView>
  saveView(input: SaveBoardViewInput): ReturnType<typeof boardViewConfigService.saveView>
  patchView(input: PatchBoardViewInput): ReturnType<typeof boardViewConfigService.patchView>
  archiveView(input: ArchiveBoardViewInput): ReturnType<typeof boardViewConfigService.archiveView>
  setDefault(input: SetDefaultBoardViewInput): ReturnType<typeof boardViewConfigService.setDefault>
}

/**
 * Turn a thrown dependency into the reason the envelope carries.
 *
 * `FEATURE_DISABLED` is the rollout flag refusing, which is not a failure and must never read as
 * one — it is the state every environment is in today. Everything else is `dependency_failed` with
 * whatever the dependency said, because a reason with no detail is half a disclosure.
 */
/**
 * Reject a malformed path or query parameter as a 400, before the read is attempted.
 *
 * The landed Board routes call `schema.parse` directly, and a `ZodError` carries no `statusCode`,
 * so the server's error handler answers 500 for a malformed UUID. That is a pre-existing shape
 * these four routes deliberately do not inherit: a bad request is the caller's, not the server's,
 * and a 500 here would be the one status a surface is entitled to read as "the read failed",
 * which is exactly the sentence these routes exist to keep honest.
 */
function parseOrBadRequest<T>(
  reply: FastifyReply,
  schema: { safeParse: (value: unknown) => { success: boolean; data?: T; error?: unknown } },
  value: unknown
): T | null {
  const parsed = schema.safeParse(value)
  if (parsed.success && parsed.data !== undefined) return parsed.data
  const issues =
    parsed.error instanceof z.ZodError
      ? parsed.error.issues.map((issue) => `${issue.path.join('.') || 'value'}: ${issue.message}`)
      : []
  reply.status(400).send({
    error: {
      message: `Invalid request parameters${issues.length > 0 ? `: ${issues.join('; ')}` : ''}`,
      code: 'VALIDATION_ERROR',
    },
  })
  return null
}

function boardQueryCompileErrorStatus(code: BoardQueryCompileErrorCode): number {
  return code === 'query_too_complex' ? 422 : 400
}

function describeReadFailure(error: unknown): BoardEntityReadFailure {
  if (error instanceof OperationError) {
    return {
      reason: error.code === 'FEATURE_DISABLED' ? 'rollout_mode_disabled' : 'dependency_failed',
      detail: error.message,
      code: error.code,
    }
  }
  if (error instanceof Error) {
    return { reason: 'dependency_failed', detail: `${error.name}: ${error.message}`, code: null }
  }
  return { reason: 'dependency_failed', detail: String(error), code: null }
}

export interface BoardRouteDependencies {
  boardService: BoardServiceDependency
  boardMembershipService?: BoardMembershipServiceDependency
  coreEngine: CoreEngineDependency
  authenticate?: AuthHandler
  /** Injected so a test can drive the present / absent / unknown branches of the census. */
  nativeEntityAdapterCensus?: BoardNativeAdapterCensusDependency
  /** Injected so a test can drive the loaded / absent / not-loaded branches of the BRD3 reads. */
  entitySchemaService?: EntitySchemaServiceDependency
  entityValueService?: EntityValueServiceDependency
  /** Canonical Asset lookup/mailbox scope for Board custom-record detail. */
  assetService?: BoardRecordAssetServiceDependency
  /** Canonical Task comment persistence extended to custom Board record owners. */
  taskCommentService?: BoardRecordCommentServiceDependency
  /** Injectable canonical query seam for focused route tests. */
  boardQueryService?: BoardQueryServiceDependency
  /** Injectable canonical saved-view seam for focused route tests. */
  boardViewConfigService?: BoardViewConfigServiceDependency
  /** Injectable canonical read-only manifest reconciliation seam. */
  boardManifestDryRunService?: BoardManifestDryRunServiceDependency
}

function sendUnauthorized(reply: FastifyReply) {
  return reply.status(401).send({
    error: {
      message: 'Unauthorized',
      code: 'UNAUTHORIZED',
    },
  })
}

function sendOperationError(reply: FastifyReply, error: OperationError) {
  const close = TaskCloseNotReadyDetailsSchema.safeParse(error)
  return reply.status(error.statusCode).send({
    error: {
      message: error.message,
      code: error.code,
      ...(close.success ? { reasons: close.data.reasons } : {}),
    },
  })
}

function coreErrorStatus(result: CoreEngineResult): number {
  const details = result.errors[0]?.details
  if (details instanceof OperationError) return details.statusCode
  if (result.status === 'denied') return 403
  if (result.errors[0]?.code === 'EXECUTION_ERROR') return 500
  if (result.status === 'queued') return 500
  if (
    result.status === 'success' &&
    (result.execution.status !== 'executed' || result.execution.mutation_count < 1)
  ) {
    return 500
  }
  return 400
}

function isExecutedBoardMutation(result: CoreEngineResult): boolean {
  return (
    result.status === 'success' &&
    result.execution.status === 'executed' &&
    result.execution.mutation_count > 0
  )
}

function sendCoreError(reply: FastifyReply, result: CoreEngineResult, fallback: string) {
  const error = result.errors[0]
  const details = error?.details
  return reply.status(coreErrorStatus(result)).send({
    error: {
      message: error?.message || fallback,
      code:
        details instanceof OperationError ? details.code : error?.code || 'BOARD_MUTATION_ERROR',
    },
    trace_id: result.trace_id,
  })
}

function sendBoardManifestApplyResult(reply: FastifyReply, result: CoreEngineResult) {
  const output = result.data?.find(
    (item) =>
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'boards.import_manifest.result'
  )
  if (!output || typeof output !== 'object') {
    const error = result.errors[0]
    const details = error?.details as { code?: unknown; statusCode?: unknown } | undefined
    if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
      return reply.status(details.statusCode).send({
        error: { message: error?.message ?? 'Board manifest Apply failed', code: details.code },
        trace_id: result.trace_id,
      })
    }
    return sendCoreError(reply, result, 'Board manifest Apply result missing')
  }
  const { type: _type, ...body } = output as Record<string, unknown>
  const parsed = BoardManifestApplyResponseSchema.safeParse(body)
  if (!parsed.success) {
    return reply.status(500).send({
      error: {
        message: 'Board manifest Apply result failed its shared contract',
        code: 'BOARD_MANIFEST_APPLY_RESULT_INVALID',
      },
      trace_id: result.trace_id,
    })
  }
  const response: BoardManifestApplyResponse = parsed.data
  return reply
    .status(response.status === 'conflict' ? 409 : response.status === 'unavailable' ? 503 : 200)
    .send(response)
}

function sendBoardFieldResult(
  reply: FastifyReply,
  result: CoreEngineResult,
  intent:
    | 'boards.fields.create'
    | 'boards.fields.update'
    | 'boards.fields.archive'
    | 'boards.field_options.replace'
    | 'boards.taxonomy.write',
  expectedPayload?: Record<string, unknown>
) {
  // CoreEngine replays by tenant, source and key. Its stored plan is the payload that first used
  // the key; a later request may only receive that result when it represents the same write.
  const priorPayload = executedPayload(result)
  if (
    expectedPayload !== undefined &&
    priorPayload !== undefined &&
    canonicalJson(priorPayload) !== canonicalJson(expectedPayload)
  ) {
    return reply.status(409).send({
      error: {
        message: 'This idempotency key was already used for a different field write',
        code: 'IDEMPOTENCY_KEY_REUSED',
      },
      trace_id: result.trace_id,
    })
  }
  if (!isExecutedBoardMutation(result)) {
    if (result.errors[0]?.code === 'IDEMPOTENCY_IN_PROGRESS') {
      return reply.status(409).send({
        error: { message: result.errors[0].message, code: 'IDEMPOTENCY_IN_PROGRESS' },
        trace_id: result.trace_id,
      })
    }
    const error = result.errors[0]
    const details = error?.details as { code?: unknown; statusCode?: unknown } | undefined
    // A replay deserializes OperationError from action_log.result_json into a plain object.
    // Preserve its original status and code just as the Board move route does.
    if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
      return reply.status(details.statusCode).send({
        error: { message: error.message, code: details.code },
        trace_id: result.trace_id,
      })
    }
    return sendCoreError(reply, result, `Failed to ${intent.split('.')[2]} Board field`)
  }
  const output = result.data?.find(
    (item) =>
      item && typeof item === 'object' && (item as { type?: unknown }).type === `${intent}.result`
  )
  if (!output || typeof output !== 'object') {
    return reply.status(500).send({
      error: { message: 'Board field result missing', code: 'BOARD_FIELD_RESULT_MISSING' },
      trace_id: result.trace_id,
    })
  }
  const schemaResult = Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'type'))
  return reply.status(intent === 'boards.fields.create' ? 201 : 200).send(schemaResult)
}

function sendBoardEntityTypeCreateResult(
  reply: FastifyReply,
  result: CoreEngineResult,
  expectedPayload?: Record<string, unknown>
) {
  const priorPayload = executedPayload(result)
  if (
    expectedPayload !== undefined &&
    priorPayload !== undefined &&
    canonicalJson(priorPayload) !== canonicalJson(expectedPayload)
  ) {
    return reply.status(409).send({
      error: {
        message: 'This idempotency key was already used for a different entity type',
        code: 'IDEMPOTENCY_KEY_REUSED',
      },
      trace_id: result.trace_id,
    })
  }
  if (!isExecutedBoardMutation(result)) {
    if (result.errors[0]?.code === 'IDEMPOTENCY_IN_PROGRESS') {
      return reply.status(409).send({
        error: { message: result.errors[0].message, code: 'IDEMPOTENCY_IN_PROGRESS' },
        trace_id: result.trace_id,
      })
    }
    const error = result.errors[0]
    const details = error?.details as { code?: unknown; statusCode?: unknown } | undefined
    if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
      return reply.status(details.statusCode).send({
        error: { message: error.message, code: details.code },
        trace_id: result.trace_id,
      })
    }
    return sendCoreError(reply, result, 'Failed to create Board entity type')
  }
  const output = result.data?.find(
    (item) =>
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'boards.entity_types.create.result'
  )
  if (!output || typeof output !== 'object') {
    return reply.status(500).send({
      error: { message: 'Entity type result missing', code: 'BOARD_ENTITY_TYPE_RESULT_MISSING' },
      trace_id: result.trace_id,
    })
  }
  return reply
    .status(201)
    .send(Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'type')))
}

function sendBoardRecordCreateResult(
  reply: FastifyReply,
  result: CoreEngineResult,
  expectedPayload?: Record<string, unknown>
) {
  const priorPayload = executedPayload(result)
  if (
    expectedPayload !== undefined &&
    priorPayload !== undefined &&
    canonicalJson(priorPayload) !== canonicalJson(expectedPayload)
  ) {
    return reply.status(409).send({
      error: {
        message: 'This idempotency key was already used for a different Board record',
        code: 'IDEMPOTENCY_KEY_REUSED',
      },
      trace_id: result.trace_id,
    })
  }
  if (!isExecutedBoardMutation(result)) {
    if (result.errors[0]?.code === 'IDEMPOTENCY_IN_PROGRESS') {
      return reply.status(409).send({
        error: { message: result.errors[0].message, code: 'IDEMPOTENCY_IN_PROGRESS' },
        trace_id: result.trace_id,
      })
    }
    const error = result.errors[0]
    const details = error?.details as { code?: unknown; statusCode?: unknown } | undefined
    if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
      return reply.status(details.statusCode).send({
        error: { message: error.message, code: details.code },
        trace_id: result.trace_id,
      })
    }
    return sendCoreError(reply, result, 'Failed to create Board record')
  }
  const output = result.data?.find(
    (item) =>
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'boards.records.create.result'
  )
  if (!output || typeof output !== 'object') {
    return reply.status(500).send({
      error: { message: 'Board record result missing', code: 'BOARD_RECORD_RESULT_MISSING' },
      trace_id: result.trace_id,
    })
  }
  return reply
    .status(201)
    .send(Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'type')))
}

function sendBoardRecordWriteResult(
  reply: FastifyReply,
  result: CoreEngineResult,
  intent: 'boards.records.update' | 'boards.records.archive' | 'boards.records.restore',
  expectedPayload?: Record<string, unknown>
) {
  const priorPayload = executedPayload(result)
  if (
    expectedPayload !== undefined &&
    priorPayload !== undefined &&
    canonicalJson(priorPayload) !== canonicalJson(expectedPayload)
  ) {
    return reply.status(409).send({
      error: {
        message: 'Idempotency key was used for another record write',
        code: 'IDEMPOTENCY_KEY_REUSED',
      },
      trace_id: result.trace_id,
    })
  }
  if (!isExecutedBoardMutation(result)) {
    const error = result.errors[0]
    const details = error?.details as
      | { code?: unknown; statusCode?: unknown; current_record_version?: unknown }
      | undefined
    if (error?.code === 'IDEMPOTENCY_IN_PROGRESS') {
      return reply.status(409).send({
        error: { message: error.message, code: 'IDEMPOTENCY_IN_PROGRESS' },
        trace_id: result.trace_id,
      })
    }
    if (
      details instanceof BoardRecordVersionConflictError ||
      (details?.code === 'BOARD_RECORD_VERSION_CONFLICT' &&
        typeof details.current_record_version === 'string')
    ) {
      return reply.status(409).send({
        error: {
          message: error?.message ?? 'Board record changed',
          code: 'BOARD_RECORD_VERSION_CONFLICT',
        },
        current_record_version: details.current_record_version,
        trace_id: result.trace_id,
      })
    }
    if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
      return reply.status(details.statusCode).send({
        error: { message: error?.message ?? 'Board record write failed', code: details.code },
        trace_id: result.trace_id,
      })
    }
    return sendCoreError(reply, result, 'Failed to write Board record')
  }
  const output = result.data?.find(
    (item) =>
      item && typeof item === 'object' && (item as { type?: unknown }).type === `${intent}.result`
  )
  if (!output || typeof output !== 'object') {
    return reply.status(500).send({
      error: { message: 'Board record result missing', code: 'BOARD_RECORD_RESULT_MISSING' },
      trace_id: result.trace_id,
    })
  }
  return reply.send(Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'type')))
}

function boardFieldIdempotencyKey(
  request: FastifyRequest,
  reply: FastifyReply,
  intent:
    | 'boards.fields.create'
    | 'boards.fields.update'
    | 'boards.fields.archive'
    | 'boards.field_options.replace',
  boardId: string
): string | null | undefined {
  const supplied = request.headers['idempotency-key']
  if (supplied === undefined) return undefined
  const key = parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
  if (key === null) return null
  return `${intent}:${request.user!.id}:${boardId}:${key}`
}

function extractBoard(result: CoreEngineResult): Record<string, unknown> | null {
  for (const item of result.data ?? []) {
    if (!item || typeof item !== 'object') continue
    const board = (item as { board?: unknown }).board
    if (board && typeof board === 'object') return board as Record<string, unknown>
  }
  return null
}

function serializeScope(scope: BoardScope) {
  return {
    id: scope.id,
    tenant_id: scope.tenantId,
    board_id: scope.boardId,
    scope_type: scope.scopeType,
    mode: scope.mode,
    scope_object_ref_id: scope.scopeObjectRefId,
    scope_object_id: scope.scopeObjectId,
    filter: scope.filter,
    filter_error: scope.filterError,
    include_descendants: scope.includeDescendants,
    is_default_creation_context: scope.isDefaultCreationContext,
    sort_order: scope.sortOrder,
    created_at: scope.createdAt,
    updated_at: scope.updatedAt,
  }
}

/**
 * Whether a Board query comes from a person. Every authenticated request here carries a human
 * user session; the declared source and actor headers can only narrow that, never widen it, so a
 * chat, agent, AI-employee or system caller never receives cell tokens or a writable field — the
 * same sources the inline cell write refuses.
 */
function boardQueryRequesterKind(request: FastifyRequest): BoardQueryRequesterKind {
  if (request.source === 'chat' || request.source === 'agent') return 'agent'
  if (request.actorTypeHeader === 'ai_employee') return 'agent'
  if (request.actorTypeHeader === 'system') return 'system'
  return 'human'
}

async function executeBoardIntent(
  request: FastifyRequest,
  dependencies: BoardRouteDependencies,
  intent: Record<string, unknown>,
  idempotencyKey?: string
): Promise<CoreEngineResult | null> {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) return null

  const actorContext = getRequestActorContext(request, 'api')
  return dependencies.coreEngine.execute(
    {
      source: 'ui',
      lane: 'execution',
      tenant_id: tenantId,
      actor: { type: 'user', id: userId },
      raw_intent: intent,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    },
    {
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
    }
  )
}

/** Key order independent JSON, so a replayed payload compares equal to the same request. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`
      )
      .join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * The executed payload a CoreEngine result carries in its plan. A replay returns the stored
 * result of the first request, so this is the payload that key was first used with.
 */
function executedPayload(result: CoreEngineResult): unknown {
  const plan = result.plan as { actions?: Array<{ payload?: unknown }> } | undefined
  return plan?.actions?.[0]?.payload
}

/**
 * Status, code and denial reason of a failed move. A live failure carries the thrown
 * `OperationError`; a replayed one carries its JSON form from the action log, so both shapes are
 * read, and a replay answers with the same status as the original request.
 */
function moveFailure(result: CoreEngineResult): {
  status: number
  code: string
  message: string
  reason: string | null
  currentGroupKey: string | null
  reasons?: string[]
} {
  const error = result.errors[0]
  const close = TaskCloseNotReadyDetailsSchema.safeParse(error?.details)
  const details = error?.details as
    | { code?: unknown; statusCode?: unknown; reason?: unknown; current_group_key?: unknown }
    | undefined
  const code =
    typeof details?.code === 'string' ? details.code : error?.code || 'BOARD_MUTATION_ERROR'
  const status =
    typeof details?.statusCode === 'number' ? details.statusCode : coreErrorStatus(result)
  return {
    status,
    code,
    message: error?.message || 'Failed to move Board item',
    reason: typeof details?.reason === 'string' ? details.reason : null,
    currentGroupKey:
      typeof details?.current_group_key === 'string' ? details.current_group_key : null,
    ...(close.success ? { reasons: close.data.reasons } : {}),
  }
}

async function loadCanonicalBoard(
  dependencies: BoardRouteDependencies,
  id: string,
  tenantId: string,
  includeArchived = false
) {
  const board = await dependencies.boardService.get(id, tenantId, {
    includeArchived,
    canonical: true,
  })
  if (!board) return null
  const scopes = await dependencies.boardService.listScopes(id, tenantId)
  const systemView = await (
    dependencies.boardMembershipService ?? boardMembershipService
  ).getSystemView(tenantId, id)
  return {
    ...board,
    content_source: await dependencies.boardService.readContentSource(id, tenantId),
    scopes: scopes.map(serializeScope),
    ...(systemView ? { system_view: systemView } : {}),
  }
}

export function boardRoutesWithDependencies(
  dependencies: BoardRouteDependencies
): FastifyPluginAsync {
  const authenticate = dependencies.authenticate ?? requireAuth
  const memberships = dependencies.boardMembershipService ?? boardMembershipService
  const nativeAdapterCensus =
    dependencies.nativeEntityAdapterCensus ?? (() => censusBoardNativeEntityAdapters())
  const entitySchema = dependencies.entitySchemaService ?? entitySchemaService
  const entityValues = dependencies.entityValueService ?? entityValueService
  const assets = dependencies.assetService ?? assetService
  const comments = dependencies.taskCommentService ?? taskService
  const boardQuery = dependencies.boardQueryService ?? boardQueryService
  const boardViews = dependencies.boardViewConfigService ?? boardViewConfigService
  const manifestDryRun = dependencies.boardManifestDryRunService ?? boardManifestDryRunService

  return async function registerBoardRoutes(fastify: FastifyInstance) {
    fastify.post(
      '/manifest/dry-run',
      {
        preHandler: [authenticate],
        bodyLimit: 1_048_576,
        schema: {
          tags: ['boards'],
          description:
            'Validate and reconcile a portable Board manifest against an explicitly selected new or existing Board without applying changes',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const principalId = request.user?.id
        if (!tenantId || !principalId) return sendUnauthorized(reply)
        const body = parseOrBadRequest(reply, BoardManifestDryRunRequestSchema, request.body ?? {})
        if (!body) return reply
        try {
          return await manifestDryRun.dryRun({
            tenantId,
            principalId,
            target: body.target,
            manifest: body.manifest,
          } satisfies BoardManifestDryRunInput)
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.post(
      '/manifest/apply',
      {
        preHandler: [authenticate],
        bodyLimit: 1_048_576,
        schema: {
          tags: ['boards'],
          description:
            'Apply a portable Board manifest after an authenticated human explicitly submits this operation',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) return sendUnauthorized(reply)
        if (boardQueryRequesterKind(request) !== 'human') {
          return sendOperationError(
            reply,
            new OperationError(
              'Board manifest Apply requires a direct human request',
              'POLICY_VIOLATION',
              403
            )
          )
        }
        const body = parseOrBadRequest(reply, BoardManifestApplyRequestSchema, request.body ?? {})
        if (!body) return reply
        const supplied = request.headers['idempotency-key']
        const key =
          supplied === undefined
            ? undefined
            : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
        if (key === null) return reply
        const idempotencyKey = key ? `boards.import_manifest:${userId}:${key}` : undefined

        // This dedicated direct-human Apply POST is the user's explicit confirmation boundary.
        // The shared HTTP DTO carries target/hash CAS; only this authenticated route derives the
        // executor's internal confirmed marker.
        let result: CoreEngineResult | null
        try {
          result = await executeBoardIntent(
            request,
            dependencies,
            {
              intent: 'boards.import_manifest',
              payload: { ...body, confirmed: true },
            },
            idempotencyKey
          )
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
        if (!result) return sendUnauthorized(reply)
        return sendBoardManifestApplyResult(reply, result)
      }
    )

    async function readTaskRelationSource(input: {
      readonly tenantId: string
      readonly principalId: string
      readonly boardId: string
      readonly taskId: string
      readonly fieldId: string
    }): Promise<BoardEntityValuesResponse> {
      const snapshot = await memberships.getTaskBoards(input.tenantId, input.taskId)
      const included = snapshot.memberships.find(
        (entry) =>
          entry.board_id === input.boardId &&
          entry.board.id === input.boardId &&
          entry.board.archived_at === null &&
          entry.is_active &&
          entry.resolved_effect === 'include'
      )
      if (!included) {
        throw new OperationError('Task is not available on this Board', 'NOT_FOUND', 404)
      }

      const values = await entityValues.readObjectValues({
        tenantId: input.tenantId,
        objectRefId: included.object_ref_id,
        boardId: input.boardId,
        principalId: input.principalId,
      })
      if (
        !values.disclosure.subject_present ||
        values.object_ref_id !== included.object_ref_id ||
        values.board_id !== input.boardId
      ) {
        throw new OperationError('Task is not available on this Board', 'NOT_FOUND', 404)
      }
      // Board-context BRD3 reads enumerate live relation fields the caller can read. This keeps
      // the existing relation writer behind the same field-read boundary as the Task property list.
      if (!values.relation_targets?.some((group) => group.field_id === input.fieldId)) {
        throw new OperationError('Relation field not found', 'NOT_FOUND', 404)
      }
      return values
    }

    const boardStatusParamsSchema = z.object({ id: uuidSchema, statusId: uuidSchema })

    async function writeBoardStatus(
      request: FastifyRequest,
      reply: FastifyReply,
      payload: z.infer<typeof BoardTaskStatusWriteSchema>
    ) {
      const result = await executeBoardIntent(request, dependencies, {
        intent: 'boards.statuses.write',
        payload,
      })
      if (!result) return sendUnauthorized(reply)
      const output = result.data?.find(
        (item) => item && typeof item === 'object' &&
          (item as { type?: string }).type === 'boards.statuses.write.result'
      ) as { result: unknown } | undefined
      if (result.status === 'success' && output) {
        return reply.status(payload.change.action === 'create' ? 201 : 200).send(output.result)
      }
      const failure = moveFailure(result)
      return reply.status(failure.status).send({
        error: { code: failure.code, message: result.errors[0]?.message ?? 'Board status change failed' },
        trace_id: result.trace_id,
      })
    }

    fastify.get('/:id/statuses', { preHandler: [authenticate] }, async (request, reply) => {
      if (!request.tenantId) return sendUnauthorized(reply)
      const params = parseOrBadRequest(reply, paramsSchema, request.params)
      if (!params) return reply
      try {
        return await boardTaskStatusService.list({ tenantId: request.tenantId, boardId: params.id })
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
    })

    fastify.post('/:id/statuses', { preHandler: [authenticate] }, async (request, reply) => {
      const params = parseOrBadRequest(reply, paramsSchema, request.params)
      if (!params) return reply
      const input = parseOrBadRequest(reply, BoardTaskStatusCreateSchema, request.body)
      if (!input) return reply
      return writeBoardStatus(request, reply, { board_id: params.id, change: { action: 'create', input } })
    })

    fastify.patch('/:id/statuses/:statusId', { preHandler: [authenticate] }, async (request, reply) => {
      const params = parseOrBadRequest(reply, boardStatusParamsSchema, request.params)
      if (!params) return reply
      const input = parseOrBadRequest(reply, BoardTaskStatusUpdateSchema, request.body)
      if (!input) return reply
      return writeBoardStatus(request, reply, {
        board_id: params.id, change: { action: 'update', status_id: params.statusId, input },
      })
    })

    fastify.delete('/:id/statuses/:statusId', { preHandler: [authenticate] }, async (request, reply) => {
      const params = parseOrBadRequest(reply, boardStatusParamsSchema, request.params)
      if (!params) return reply
      const input = parseOrBadRequest(reply, BoardTaskStatusDeleteSchema, request.body ?? {})
      if (!input) return reply
      return writeBoardStatus(request, reply, {
        board_id: params.id, change: { action: 'delete', status_id: params.statusId, input },
      })
    })

    for (const kind of ['phases', 'areas', 'categories'] as const) {
      const path = `/:id/${kind}`
      const itemParams = paramsSchema.extend({ taxonomyId: uuidSchema })
      const auth = { preHandler: [authenticate] }

      async function writeTaxonomy(
        request: FastifyRequest,
        reply: FastifyReply,
        boardId: string,
        change: { action: 'create' | 'update' | 'delete'; id?: string; input?: object }
      ) {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const intent = 'boards.taxonomy.write'
        const key = boardFieldIdempotencyKey(request, reply, intent, boardId)
        if (key === null) return reply
        const payload = { board_id: boardId, kind, change }
        const result = await executeBoardIntent(request, dependencies, { intent, payload }, key)
        if (!result) return sendUnauthorized(reply)
        const prior = key ? executedPayload(result) : undefined
        if (prior !== undefined && canonicalJson(prior) !== canonicalJson(payload)) {
          return sendOperationError(reply, new OperationError(
            'This idempotency key was already used for a different Board taxonomy change',
            'IDEMPOTENCY_KEY_REUSED',
            409
          ))
        }
        const output = result.data?.find(
          (item) => item && typeof item === 'object' &&
            (item as { type?: string }).type === 'boards.taxonomy.write.result'
        ) as { result: unknown } | undefined
        if (result.status === 'success' && output) {
          if (change.action === 'delete') return reply.status(204).send()
          return reply.status(change.action === 'create' ? 201 : 200).send(output.result)
        }
        const { status, code, message } = moveFailure(result)
        return reply.status(code === 'IDEMPOTENCY_IN_PROGRESS' ? 409 : status)
          .send({ error: { code, message }, trace_id: result.trace_id })
      }

      fastify.get(path, auth, async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, paramsSchema, request.params)
        if (!params) return reply
        try {
          const items = await boardTaxonomyService.list({ tenantId: request.tenantId, boardId: params.id }, kind)
          return { items }
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      })

      fastify.get(`${path}/:taxonomyId`, auth, async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, itemParams, request.params)
        if (!params) return reply
        try {
          return await boardTaxonomyService.get(
            { tenantId: request.tenantId, boardId: params.id }, kind, params.taxonomyId
          )
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      })

      fastify.post(path, auth, async (request, reply) => {
        const params = parseOrBadRequest(reply, paramsSchema, request.params)
        if (!params) return reply
        const input = parseOrBadRequest(reply, BoardTaxonomyCreateSchemas[kind], request.body)
        if (!input) return reply
        return writeTaxonomy(request, reply, params.id, { action: 'create', input })
      })

      fastify.patch(`${path}/:taxonomyId`, auth, async (request, reply) => {
        const params = parseOrBadRequest(reply, itemParams, request.params)
        if (!params) return reply
        const input = parseOrBadRequest(reply, BoardTaxonomyUpdateSchemas[kind], request.body)
        if (!input) return reply
        return writeTaxonomy(request, reply, params.id, { action: 'update', id: params.taxonomyId, input })
      })

      fastify.delete(`${path}/:taxonomyId`, auth, async (request, reply) => {
        const params = parseOrBadRequest(reply, itemParams, request.params)
        if (!params) return reply
        return writeTaxonomy(request, reply, params.id, { action: 'delete', id: params.taxonomyId })
      })
    }

    async function readTaskBoardSchema(
      request: FastifyRequest,
      reply: FastifyReply,
      boardId: string
    ) {
      const tenantId = request.tenantId
      if (!tenantId) {
        sendUnauthorized(reply)
        return null
      }
      const board = await dependencies.boardService.get(boardId, tenantId)
      if (!board) {
        reply.status(404).send({ error: { message: 'Board not found', code: 'NOT_FOUND' } })
        return null
      }
      let schema: Awaited<ReturnType<typeof entitySchema.readSchema>>
      try {
        schema = await entitySchema.readSchema({ tenantId, boardId })
      } catch (error) {
        if (error instanceof OperationError) {
          sendOperationError(reply, error)
          return null
        }
        throw error
      }
      if (!schema.storage_present) {
        sendOperationError(
          reply,
          new OperationError(
            'Board entity schema storage is not present',
            'SCHEMA_STORAGE_ABSENT',
            503
          )
        )
        return null
      }
      const task = schema.entity_types.find(
        (item) =>
          item.entity_type.key === 'task' &&
          item.entity_type.entity_kind === 'system' &&
          item.entity_type.backing_type === 'native_table' &&
          item.entity_type.backing_object_type === 'task'
      )
      if (!task || !task.disclosure.resolved) {
        sendOperationError(
          reply,
          new OperationError(
            'Native Task entity schema is unavailable',
            'TASK_ENTITY_SCHEMA_UNAVAILABLE',
            503
          )
        )
        return null
      }
      return task
    }

    function assertHumanBoardFieldAuthor(request: FastifyRequest, reply: FastifyReply): boolean {
      if (boardQueryRequesterKind(request) === 'human') return true
      sendOperationError(
        reply,
        new OperationError(
          'Agent and chat sources cannot author Board fields',
          'POLICY_VIOLATION',
          403
        )
      )
      return false
    }

    function taskBoardContainsField(
      task: NonNullable<Awaited<ReturnType<typeof readTaskBoardSchema>>>,
      fieldId: string,
      boardId: string
    ): boolean {
      return task.fields.some(
        (field) =>
          field.id === fieldId &&
          field.entity_type_id === task.entity_type.id &&
          (field.board_id === null || field.board_id === boardId)
      )
    }

    /**
     * The receiver for the native adapter registry and its `to_regclass` census.
     *
     * BRD3's registry is committed source, so the interesting question is not what it contains but
     * whether the relations it names exist in *this* database. That answer is produced by
     * `censusBoardNativeEntityAdapters` and is worth nothing unless a caller can reach it, which is
     * what this route is for. It renders three distinguishable states per table — `present`,
     * `absent`, and `unknown` with a reason — and it never returns null or 500 on a failed
     * dependency: a census that could not run comes back as `status: "unmeasured"` with every entry
     * `unknown`, because "we could not look" and "it is not there" are different sentences.
     */
    fastify.get(
      '/native-adapters',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description:
            'Report the BRD3 native entity adapter registry and whether each mapped relation exists',
        },
      },
      async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        const census = await nativeAdapterCensus()
        return {
          registry_version: 'v1',
          registry_size: BOARD_NATIVE_ENTITY_ADAPTERS_V1.length,
          census,
        }
      }
    )

    /**
     * The BRD3 canonical reads.
     *
     * The frozen contract puts them here and nowhere else: *"Reads are added under the existing
     * `/api/boards` prefix registered in `apps/core/src/server.ts` … The BRD3 additions are the
     * entity-type, field, option and value reads for a Board and for an object. `/api/task-boards`
     * stays a response-compatible facade and gains nothing from BRD3."* Nothing below is mirrored
     * into the task-board facade, and the facade's behaviour is unchanged.
     *
     * Two decisions are worth stating rather than leaving to be inferred from the code.
     *
     * **They answer 200 in every reachable state, including the failed ones.** A disclosure
     * delivered under a status code that surfaces routinely discard is not delivered: a client
     * that treats non-2xx as "show the error boundary" would render exactly the blank box these
     * routes exist to prevent. The state is in the body, always, in a shape that cannot omit it.
     * This is the same choice `/native-adapters` already made for its census, which reports
     * `status: "unmeasured"` at 200 rather than throwing.
     *
     * **They stay registered when the rollout flag is `legacy`.** `SARA_BOARD_ENTITY_SCHEMA_MODE`
     * is pinned to `legacy` in every environment, so today every one of these calls returns
     * `read_state: "not_loaded"` with `reason: "rollout_mode_disabled"`. Not registering them
     * instead would answer 404, which is indistinguishable from a Core build that never had BRD3 —
     * and "this Core does not have the feature" and "this Core has it switched off" are two
     * different sentences to whoever is looking.
     */
    async function respondWithSchemaRead(input: ReadSchemaInput): Promise<BoardEntitySchemaRead> {
      try {
        return boardEntitySchemaReadLoaded(await entitySchema.readSchema(input))
      } catch (error) {
        return boardEntitySchemaReadUnavailable(
          entitySchema.rolloutMode,
          describeReadFailure(error)
        )
      }
    }

    async function respondWithValuesRead(
      scope: BoardFieldScope,
      read: () => Promise<BoardEntityValuesResponse>
    ): Promise<BoardEntityValuesRead> {
      try {
        return boardEntityValuesReadLoaded(await read())
      } catch (error) {
        return boardEntityValuesReadUnavailable(
          scope,
          entityValues.rolloutMode,
          describeReadFailure(error)
        )
      }
    }

    async function respondWithQueryRead(input: RunBoardQueryInput): Promise<BoardQueryResultRead> {
      let response: BoardQueryResultResponse
      try {
        response = await boardQuery.runQuery(input)
      } catch (error) {
        if (
          error instanceof BoardQueryCompileError ||
          error instanceof BoardQueryCursorError ||
          error instanceof BoardQueryCursorConfigurationError ||
          error instanceof BoardQueryUnavailableError
        ) {
          throw error
        }
        return boardQueryResultReadUnavailable(boardQuery.rolloutMode, describeReadFailure(error))
      }
      return boardQueryResultReadLoaded(response)
    }

    fastify.get(
      '/entity-schema',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description:
            'Read the object-scoped BRD3 entity types, fields and options for the authenticated tenant',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)
        const query = parseOrBadRequest(reply, entitySchemaQuerySchema, request.query || {})
        if (query === null) return reply
        return respondWithSchemaRead({
          tenantId,
          boardId: null,
          includeArchived: query.include_archived,
          entityTypeIds: query.entity_type_id,
        })
      }
    )

    fastify.get(
      '/:boardId/entity-schema',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description:
            'Read one Board’s BRD3 entity schema: object-scoped fields plus that Board’s local fields',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardMembershipParamsSchema, request.params)
        if (params === null) return reply
        const query = parseOrBadRequest(reply, entitySchemaQuerySchema, request.query || {})
        if (query === null) return reply
        return respondWithSchemaRead({
          tenantId,
          boardId: params.boardId,
          includeArchived: query.include_archived,
          entityTypeIds: query.entity_type_id,
        })
      }
    )

    fastify.post(
      '/entity-types',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Create a confirmed tenant-owned custom entity type',
        },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (boardQueryRequesterKind(request) !== 'human') {
          return sendOperationError(
            reply,
            new OperationError(
              'Agent and chat sources cannot author Board entity types',
              'POLICY_VIOLATION',
              403
            )
          )
        }
        const body = parseOrBadRequest(reply, boardEntityTypeCreateBodySchema, request.body ?? {})
        if (!body) return reply
        const supplied = request.headers['idempotency-key']
        const key =
          supplied === undefined
            ? undefined
            : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
        if (key === null) return reply
        const idempotencyKey = key
          ? `boards.entity_types.create:${request.user.id}:${key}`
          : undefined
        const result = await executeBoardIntent(
          request,
          dependencies,
          { intent: 'boards.entity_types.create', payload: body },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        return sendBoardEntityTypeCreateResult(reply, result, idempotencyKey ? body : undefined)
      }
    )

    fastify.post(
      '/:boardId/records',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Create a custom record on this Board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardMembershipParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardRecordCreateBodySchema, request.body ?? {})
        if (!body) return reply
        const board = await dependencies.boardService.get(params.boardId, request.tenantId, {
          canonical: true,
        })
        if (!board) {
          return reply
            .status(404)
            .send({ error: { message: 'Board not found', code: 'NOT_FOUND' } })
        }
        if (!board.primary_entity_type_id) {
          return reply.status(409).send({
            error: { message: 'Board has no primary entity type', code: 'CONFLICT' },
          })
        }
        const supplied = request.headers['idempotency-key']
        const key =
          supplied === undefined
            ? undefined
            : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
        if (key === null) return reply
        const payload = {
          ...body,
          entity_type_id: board.primary_entity_type_id,
          board_id: params.boardId,
        }
        const idempotencyKey = key
          ? `boards.records.create:${request.user.id}:${params.boardId}:${key}`
          : undefined
        const result = await executeBoardIntent(
          request,
          dependencies,
          { intent: 'boards.records.create', payload },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        return sendBoardRecordCreateResult(reply, result, idempotencyKey ? payload : undefined)
      }
    )

    fastify.get(
      '/:boardId/records/:recordId',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Read a custom record on this Board' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardRecordParamsSchema, request.params)
        if (!params) return reply
        const query = parseOrBadRequest(reply, boardRecordReadQuerySchema, request.query)
        if (!query) return reply
        try {
          return await entityValues.readBoardRecord({
            tenantId,
            boardId: params.boardId,
            recordId: params.recordId,
            includeArchived: query.include_archived === true,
            includeHistory: query.include_history === true,
            historyCursor: query.history_cursor,
            requesterKind: boardQueryRequesterKind(request),
            principalId: request.user?.id,
          })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.get(
      '/:boardId/records/:recordId/relations/:fieldId/targets',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Search authorized targets for a relation field' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardRecordRelationParamsSchema, request.params)
        if (!params) return reply
        const query = parseOrBadRequest(
          reply,
          boardRelationTargetSearchQuerySchema,
          request.query ?? {}
        )
        if (!query) return reply
        try {
          const principalId = request.user?.id
          let sourceObjectRefId: string | null = null
          if (query.source_kind === 'task') {
            if (!principalId) return sendUnauthorized(reply)
            sourceObjectRefId = (
              await readTaskRelationSource({
                tenantId,
                principalId,
                boardId: params.boardId,
                taskId: params.recordId,
                fieldId: params.fieldId,
              })
            ).object_ref_id
          } else {
            const record = await entityValues.readBoardRecord({
              tenantId,
              boardId: params.boardId,
              recordId: params.recordId,
              principalId,
              requesterKind: boardQueryRequesterKind(request),
            })
            sourceObjectRefId = record.object_ref_id
          }
          if (!sourceObjectRefId) {
            return sendOperationError(
              reply,
              new OperationError('Board relation source is not addressable', 'NOT_FOUND', 404)
            )
          }
          const targets = await entityValues.searchRelationTargets({
            tenantId,
            fieldId: params.fieldId,
            sourceObjectRefId,
            query: query.q,
            limit: query.limit ?? 20,
          })
          return { targets }
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.post(
      '/:boardId/records/:recordId/relations/:fieldId',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Replace one custom-record relation target set' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardRecordRelationParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardRelationSetBodySchema, request.body ?? {})
        if (!body) return reply
        const source = parseOrBadRequest(reply, boardRelationSourceQuerySchema, request.query ?? {})
        if (!source) return reply
        let sourceObjectRefId: string | null = null
        try {
          if (source.source_kind === 'task') {
            sourceObjectRefId = (
              await readTaskRelationSource({
                tenantId,
                principalId: userId,
                boardId: params.boardId,
                taskId: params.recordId,
                fieldId: params.fieldId,
              })
            ).object_ref_id
          } else {
            const record = await entityValues.readBoardRecord({
              tenantId,
              boardId: params.boardId,
              recordId: params.recordId,
              requesterKind: boardQueryRequesterKind(request),
            })
            sourceObjectRefId = record.object_ref_id
          }
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
        if (!sourceObjectRefId) {
          return sendOperationError(
            reply,
            new OperationError('Board relation source is not addressable', 'NOT_FOUND', 404)
          )
        }
        const payload = {
          source_object_ref_id: sourceObjectRefId,
          field_id: params.fieldId,
          target_object_ref_ids: body.target_object_ref_ids,
          expected_target_object_ref_ids: body.expected_target_object_ref_ids,
          allowed_target_object_types: ['task', 'contact', 'company'],
        }
        const supplied = request.headers['idempotency-key']
        const key =
          supplied === undefined
            ? undefined
            : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
        if (key === null) return reply
        const idempotencyKey = key
          ? `boards.relations.set:${userId}:${params.boardId}:${source.source_kind === 'task' ? 'task:' : ''}${params.recordId}:${params.fieldId}:${key}`
          : undefined
        const result = await executeBoardIntent(
          request,
          dependencies,
          { intent: 'boards.relations.set', payload },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        const priorPayload = executedPayload(result)
        if (
          idempotencyKey &&
          priorPayload !== undefined &&
          canonicalJson(priorPayload) !== canonicalJson(payload)
        ) {
          return reply.status(409).send({
            error: {
              message: 'Idempotency key was used for another relation write',
              code: 'IDEMPOTENCY_KEY_REUSED',
            },
            trace_id: result.trace_id,
          })
        }
        if (!isExecutedBoardMutation(result)) {
          const error = result.errors[0]
          const details = error?.details as
            | {
                code?: unknown
                statusCode?: unknown
                current_target_object_ref_ids?: unknown
              }
            | undefined
          if (
            details instanceof BoardRelationConflictError ||
            details?.code === 'BOARD_RELATION_CONFLICT'
          ) {
            return reply.status(409).send({
              error: {
                message: error?.message ?? 'Board relation changed',
                code: 'BOARD_RELATION_CONFLICT',
              },
              current_target_object_ref_ids: Array.isArray(details.current_target_object_ref_ids)
                ? details.current_target_object_ref_ids
                : [],
              trace_id: result.trace_id,
            })
          }
          if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
            return reply.status(details.statusCode).send({
              error: {
                message: error?.message ?? 'Board relation write refused',
                code: details.code,
              },
              trace_id: result.trace_id,
            })
          }
          return sendCoreError(reply, result, 'Failed to write Board relation')
        }
        const relation = result.data?.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            (item as { type?: unknown }).type === 'boards.relations.set.result'
        )
        if (!relation || typeof relation !== 'object') {
          return reply.status(500).send({
            error: {
              message: 'Board relation result missing',
              code: 'BOARD_RELATION_RESULT_MISSING',
            },
            trace_id: result.trace_id,
          })
        }
        // The response is always the canonical post-write read, never a client-side merge.
        try {
          if (source.source_kind === 'task') {
            const detail = await readTaskRelationSource({
              tenantId,
              principalId: userId,
              boardId: params.boardId,
              taskId: params.recordId,
              fieldId: params.fieldId,
            })
            return {
              relation: Object.fromEntries(
                Object.entries(relation).filter(([name]) => name !== 'type')
              ),
              detail: boardEntityValuesReadLoaded(detail),
            }
          }
          const detail = await entityValues.readBoardRecord({
            tenantId,
            boardId: params.boardId,
            recordId: params.recordId,
            requesterKind: boardQueryRequesterKind(request),
          })
          return {
            relation: Object.fromEntries(
              Object.entries(relation).filter(([name]) => name !== 'type')
            ),
            detail,
          }
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.get(
      '/:boardId/records/:recordId/assets',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Read Assets linked to a custom Board record' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) return sendUnauthorized(reply)
        if (boardQueryRequesterKind(request) !== 'human') {
          return reply.status(403).send({
            error: {
              message: 'Only a human user may read Board record Assets',
              code: 'POLICY_VIOLATION',
            },
          })
        }
        const params = parseOrBadRequest(reply, boardRecordParamsSchema, request.params)
        if (!params) return reply
        try {
          // This canonical gate checks the Board and active included membership before the Asset
          // query, so a record id alone never grants access to its linked Assets.
          await entityValues.readBoardRecord({
            tenantId,
            boardId: params.boardId,
            recordId: params.recordId,
            includeArchived: false,
            includeHistory: false,
            principalId: userId,
            requesterKind: boardQueryRequesterKind(request),
          })
          const mailboxAccess = await assets.mailboxAccessForUser(tenantId, userId)
          const linked = await assets.list({
            tenant_id: tenantId,
            entity_type: 'custom_entity_record',
            entity_id: params.recordId,
            limit: 100,
            mailbox_access: mailboxAccess,
          })
          return { assets: linked.items, next_cursor: linked.next_cursor }
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.post(
      '/:boardId/records/:recordId/assets',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Link or unlink an Asset on a custom Board record',
        },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (boardQueryRequesterKind(request) !== 'human') {
          return reply.status(403).send({
            error: {
              message: 'Only a human user may change Board record Assets',
              code: 'POLICY_VIOLATION',
            },
          })
        }
        const params = parseOrBadRequest(reply, boardRecordParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardRecordAssetSetBodySchema, request.body ?? {})
        if (!body) return reply
        const supplied = request.headers['idempotency-key']
        const key =
          supplied === undefined
            ? undefined
            : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
        if (key === null) return reply
        const payload = {
          board_id: params.boardId,
          record_id: params.recordId,
          asset_id: body.asset_id,
          operation: body.operation,
        }
        try {
          // Reject an inaccessible record before entering CoreEngine; the executor repeats this
          // gate immediately before the canonical Asset link write.
          await entityValues.readBoardRecord({
            tenantId: request.tenantId,
            boardId: params.boardId,
            recordId: params.recordId,
            includeArchived: false,
            includeHistory: false,
            requesterKind: 'human',
          })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
        const intent = 'boards.records.assets.set' as const
        const idempotencyKey = key
          ? `${intent}:${request.user.id}:${params.boardId}:${params.recordId}:${key}`
          : undefined
        const result = await executeBoardIntent(
          request,
          dependencies,
          { intent, payload },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        const priorPayload = executedPayload(result)
        if (
          idempotencyKey &&
          priorPayload !== undefined &&
          canonicalJson(priorPayload) !== canonicalJson(payload)
        ) {
          return reply.status(409).send({
            error: {
              message: 'This idempotency key was already used for a different Asset link',
              code: 'IDEMPOTENCY_KEY_REUSED',
            },
            trace_id: result.trace_id,
          })
        }
        if (!isExecutedBoardMutation(result)) {
          if (result.errors[0]?.code === 'IDEMPOTENCY_IN_PROGRESS') {
            return reply.status(409).send({
              error: { message: result.errors[0].message, code: 'IDEMPOTENCY_IN_PROGRESS' },
              trace_id: result.trace_id,
            })
          }
          const error = result.errors[0]
          const details = error?.details as { code?: unknown; statusCode?: unknown } | undefined
          if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
            return reply.status(details.statusCode).send({
              error: { message: error.message, code: details.code },
              trace_id: result.trace_id,
            })
          }
          return sendCoreError(reply, result, 'Failed to set Board record Asset link')
        }
        const output = result.data?.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            (item as { type?: unknown }).type === `${intent}.result`
        )
        if (!output || typeof output !== 'object') {
          return reply.status(500).send({
            error: {
              message: 'Board record Asset link result missing',
              code: 'BOARD_ASSET_LINK_RESULT_MISSING',
            },
            trace_id: result.trace_id,
          })
        }
        return reply
          .status(200)
          .send(Object.fromEntries(Object.entries(output).filter(([k]) => k !== 'type')))
      }
    )

    fastify.get(
      '/:boardId/records/:recordId/comments',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Read comments on a custom Board record' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (boardQueryRequesterKind(request) !== 'human') {
          return reply.status(403).send({
            error: {
              message: 'Only a human user may read Board record comments',
              code: 'POLICY_VIOLATION',
            },
          })
        }
        const params = parseOrBadRequest(reply, boardRecordParamsSchema, request.params)
        if (!params) return reply
        try {
          await entityValues.readBoardRecord({
            tenantId,
            boardId: params.boardId,
            recordId: params.recordId,
            includeArchived: false,
            includeHistory: false,
            principalId: request.user.id,
            requesterKind: 'human',
          })
          return { comments: await comments.listBoardRecordComments(params.recordId, tenantId) }
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.post(
      '/:boardId/records/:recordId/comments',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Add a comment to a custom Board record' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (boardQueryRequesterKind(request) !== 'human') {
          return reply.status(403).send({
            error: {
              message: 'Only a human user may comment on Board records',
              code: 'POLICY_VIOLATION',
            },
          })
        }
        const params = parseOrBadRequest(reply, boardRecordParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(
          reply,
          boardRecordCommentCreateBodySchema,
          request.body ?? {}
        )
        if (!body) return reply
        const supplied = request.headers['idempotency-key']
        const key =
          supplied === undefined
            ? undefined
            : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
        if (key === null) return reply
        try {
          await entityValues.readBoardRecord({
            tenantId: request.tenantId,
            boardId: params.boardId,
            recordId: params.recordId,
            includeArchived: false,
            includeHistory: false,
            requesterKind: 'human',
          })
          const mentionTargets = [
            ...(body.mentions ?? []).map((mention) => ({
              user_profile_id: mention.user_profile_id ?? null,
              agent_id: mention.agent_id ?? null,
            })),
            ...(await comments.resolveCommentMentionsFromBody(request.tenantId, body.body)).map(
              (mention) => ({
                user_profile_id: mention.userProfileId,
                agent_id: mention.agentId,
              })
            ),
          ].filter((mention, index, all) => {
            const key = `${mention.user_profile_id ?? ''}:${mention.agent_id ?? ''}`
            return (
              all.findIndex(
                (candidate) =>
                  `${candidate.user_profile_id ?? ''}:${candidate.agent_id ?? ''}` === key
              ) === index
            )
          })
          const payload = {
            board_id: params.boardId,
            record_id: params.recordId,
            body: body.body,
            parent_comment_id: body.parent_comment_id ?? null,
            mentions: mentionTargets,
          }
          const intent = 'boards.records.comments.create' as const
          const idempotencyKey = key
            ? `${intent}:${request.user.id}:${params.boardId}:${params.recordId}:${key}`
            : undefined
          const result = await executeBoardIntent(
            request,
            dependencies,
            { intent, payload },
            idempotencyKey
          )
          if (!result) return sendUnauthorized(reply)
          const priorPayload = executedPayload(result)
          if (
            idempotencyKey &&
            priorPayload !== undefined &&
            canonicalJson(priorPayload) !== canonicalJson(payload)
          ) {
            return reply.status(409).send({
              error: {
                message: 'This idempotency key was already used for a different comment',
                code: 'IDEMPOTENCY_KEY_REUSED',
              },
              trace_id: result.trace_id,
            })
          }
          if (!isExecutedBoardMutation(result)) {
            const error = result.errors[0]
            const details = error?.details as { code?: unknown; statusCode?: unknown } | undefined
            if (typeof details?.code === 'string' && typeof details.statusCode === 'number') {
              return reply.status(details.statusCode).send({
                error: { message: error.message, code: details.code },
                trace_id: result.trace_id,
              })
            }
            return sendCoreError(reply, result, 'Failed to create Board record comment')
          }
          const output = result.data?.find(
            (item) =>
              item &&
              typeof item === 'object' &&
              (item as { type?: unknown }).type === 'boards.records.comments.create.result'
          ) as { comment?: unknown } | undefined
          if (!output?.comment) {
            return reply.status(500).send({
              error: {
                message: 'Board record comment result missing',
                code: 'BOARD_RECORD_COMMENT_RESULT_MISSING',
              },
              trace_id: result.trace_id,
            })
          }
          return reply.status(201).send({ comment: output.comment })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.patch(
      '/:boardId/records/:recordId',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Edit a custom Board record with record-version CAS',
        },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardRecordParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardRecordUpdateBodySchema, request.body ?? {})
        if (!body) return reply
        const supplied = request.headers['idempotency-key']
        const key =
          supplied === undefined
            ? undefined
            : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
        if (key === null) return reply
        const payload = { ...body, board_id: params.boardId, record_id: params.recordId }
        const result = await executeBoardIntent(
          request,
          dependencies,
          { intent: 'boards.records.update', payload },
          key
            ? `boards.records.update:${request.user.id}:${params.boardId}:${params.recordId}:${key}`
            : undefined
        )
        if (!result) return sendUnauthorized(reply)
        return sendBoardRecordWriteResult(
          reply,
          result,
          'boards.records.update',
          key ? payload : undefined
        )
      }
    )

    for (const operation of ['archive', 'restore'] as const) {
      const intent = `boards.records.${operation}` as const
      fastify.post(
        `/:boardId/records/:recordId/${operation}`,
        {
          preHandler: [authenticate],
          schema: {
            tags: ['boards'],
            description: `${operation} a custom Board record with record-version CAS`,
          },
        },
        async (request, reply) => {
          if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
          const params = parseOrBadRequest(reply, boardRecordParamsSchema, request.params)
          if (!params) return reply
          const body = parseOrBadRequest(reply, boardRecordLifecycleBodySchema, request.body ?? {})
          if (!body) return reply
          const supplied = request.headers['idempotency-key']
          const key =
            supplied === undefined
              ? undefined
              : parseOrBadRequest(reply, boardFieldIdempotencyKeySchema, supplied)
          if (key === null) return reply
          const payload = { ...body, board_id: params.boardId, record_id: params.recordId }
          const result = await executeBoardIntent(
            request,
            dependencies,
            { intent, payload },
            key
              ? `${intent}:${request.user.id}:${params.boardId}:${params.recordId}:${key}`
              : undefined
          )
          if (!result) return sendUnauthorized(reply)
          return sendBoardRecordWriteResult(reply, result, intent, key ? payload : undefined)
        }
      )
    }

    fastify.post(
      '/:boardId/fields',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Create a field on a native Task Board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (!assertHumanBoardFieldAuthor(request, reply)) return reply
        const params = parseOrBadRequest(reply, boardMembershipParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardFieldCreateBodySchema, request.body ?? {})
        if (!body) return reply
        const task = await readTaskBoardSchema(request, reply, params.boardId)
        if (!task) return reply
        if (body.entity_type_id !== task.entity_type.id) {
          return reply.status(400).send({
            error: {
              message: 'Entity type does not belong to this Task Board',
              code: 'VALIDATION_ERROR',
            },
          })
        }
        const boardId = body.scope === 'board_membership' ? params.boardId : null
        if (body.board_id !== undefined && body.board_id !== boardId) {
          return reply.status(400).send({
            error: {
              message: 'Field scope and Board ID disagree with the URL',
              code: 'VALIDATION_ERROR',
            },
          })
        }
        const idempotencyKey = boardFieldIdempotencyKey(
          request,
          reply,
          'boards.fields.create',
          params.boardId
        )
        if (idempotencyKey === null) return reply
        const payload = { ...body, entity_type_id: task.entity_type.id, board_id: boardId }
        const result = await executeBoardIntent(
          request,
          dependencies,
          {
            intent: 'boards.fields.create',
            payload,
          },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        return sendBoardFieldResult(
          reply,
          result,
          'boards.fields.create',
          idempotencyKey ? payload : undefined
        )
      }
    )

    fastify.patch(
      '/:boardId/fields/:fieldId',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Update a native Task Board field' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (!assertHumanBoardFieldAuthor(request, reply)) return reply
        const params = parseOrBadRequest(reply, boardFieldParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardFieldUpdateBodySchema, request.body ?? {})
        if (!body) return reply
        const task = await readTaskBoardSchema(request, reply, params.boardId)
        if (!task) return reply
        if (!taskBoardContainsField(task, params.fieldId, params.boardId)) {
          return reply
            .status(404)
            .send({ error: { message: 'Field not found', code: 'NOT_FOUND' } })
        }
        const idempotencyKey = boardFieldIdempotencyKey(
          request,
          reply,
          'boards.fields.update',
          params.boardId
        )
        if (idempotencyKey === null) return reply
        const payload = { ...body, field_id: params.fieldId }
        const result = await executeBoardIntent(
          request,
          dependencies,
          {
            intent: 'boards.fields.update',
            payload,
          },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        return sendBoardFieldResult(
          reply,
          result,
          'boards.fields.update',
          idempotencyKey ? payload : undefined
        )
      }
    )

    fastify.post(
      '/:boardId/fields/:fieldId/archive',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Archive a native Task Board field' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (!assertHumanBoardFieldAuthor(request, reply)) return reply
        const params = parseOrBadRequest(reply, boardFieldParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardFieldArchiveBodySchema, request.body ?? {})
        if (!body) return reply
        const task = await readTaskBoardSchema(request, reply, params.boardId)
        if (!task) return reply
        if (!taskBoardContainsField(task, params.fieldId, params.boardId)) {
          return reply
            .status(404)
            .send({ error: { message: 'Field not found', code: 'NOT_FOUND' } })
        }
        const idempotencyKey = boardFieldIdempotencyKey(
          request,
          reply,
          'boards.fields.archive',
          params.boardId
        )
        if (idempotencyKey === null) return reply
        const payload = { field_id: params.fieldId, confirmed: body.confirmed }
        const result = await executeBoardIntent(
          request,
          dependencies,
          {
            intent: 'boards.fields.archive',
            payload,
          },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        return sendBoardFieldResult(
          reply,
          result,
          'boards.fields.archive',
          idempotencyKey ? payload : undefined
        )
      }
    )

    fastify.put(
      '/:boardId/fields/:fieldId/options',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Replace options on a Board-local Task lane field',
        },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        if (!assertHumanBoardFieldAuthor(request, reply)) return reply
        const params = parseOrBadRequest(reply, boardFieldParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(
          reply,
          boardFieldOptionsReplaceBodySchema,
          request.body ?? {}
        )
        if (!body) return reply
        const task = await readTaskBoardSchema(request, reply, params.boardId)
        if (!task) return reply
        const field = task.fields.find(
          (candidate) =>
            candidate.id === params.fieldId &&
            candidate.entity_type_id === task.entity_type.id &&
            candidate.scope === 'board_membership' &&
            candidate.board_id === params.boardId &&
            candidate.is_system === false &&
            candidate.writable === true &&
            candidate.archived_at === null &&
            candidate.retired_in_schema_version === null &&
            (candidate.field_type === 'status' || candidate.field_type === 'select')
        )
        if (!field) {
          return reply
            .status(404)
            .send({ error: { message: 'Board lane field not found', code: 'NOT_FOUND' } })
        }
        const idempotencyKey = boardFieldIdempotencyKey(
          request,
          reply,
          'boards.field_options.replace',
          params.boardId
        )
        if (idempotencyKey === null) return reply
        const payload = {
          field_id: params.fieldId,
          expected_schema_version: body.expected_schema_version,
          options: body.options,
          confirmed: body.confirmed,
        }
        const result = await executeBoardIntent(
          request,
          dependencies,
          { intent: 'boards.field_options.replace', payload },
          idempotencyKey
        )
        if (!result) return sendUnauthorized(reply)
        return sendBoardFieldResult(
          reply,
          result,
          'boards.field_options.replace',
          idempotencyKey ? payload : undefined
        )
      }
    )

    fastify.get(
      '/objects/:objectRefId/values',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Read the object-scoped BRD3 field values of one object reference',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, objectValuesParamsSchema, request.params)
        if (params === null) return reply
        const query = parseOrBadRequest(reply, objectValuesQuerySchema, request.query ?? {})
        if (query === null) return reply
        const principalId = request.user?.id
        const boardContext =
          query.board_id === undefined
            ? undefined
            : principalId === undefined
              ? null
              : { boardId: query.board_id, principalId }
        if (boardContext === null) return sendUnauthorized(reply)
        return respondWithValuesRead('object', () =>
          entityValues.readObjectValues({
            tenantId,
            objectRefId: params.objectRefId,
            principalId,
            ...(boardContext ?? {}),
          })
        )
      }
    )

    fastify.get(
      '/:boardId/memberships/:membershipId/values',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Read the Board-local BRD3 field values of one Board membership',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, membershipValuesParamsSchema, request.params)
        if (params === null) return reply
        return respondWithValuesRead('board_membership', () =>
          entityValues.readMembershipValues({
            tenantId,
            boardId: params.boardId,
            boardMembershipId: params.membershipId,
          })
        )
      }
    )

    fastify.post(
      '/:boardId/query',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description:
            'Execute a Board query page with signed pagination. Task queries include match counts and requested facets.',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const user = request.user
        const tenantRole = request.tenantRole
        if (!tenantId || !user?.id || tenantRole === undefined) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardMembershipParamsSchema, request.params)
        if (params === null) return reply
        const body = parseOrBadRequest(reply, boardQueryRequestSchema, request.body || {})
        if (body === null) return reply
        if (body.query.scope.board_id !== params.boardId) {
          return reply.status(400).send({
            error: {
              message: 'The query scope board_id must equal the Board id in the URL.',
              code: 'VALIDATION_ERROR',
            },
          })
        }

        try {
          return await respondWithQueryRead({
            tenantId,
            principal: {
              id: user.id,
              tenantRole,
              isPlatformAdmin: request.isPlatformAdmin === true,
              requesterKind: boardQueryRequesterKind(request),
            },
            query: body.query,
            page: {
              limit: body.limit,
              cursor: body.cursor ?? null,
              ...(body.group === undefined ? {} : { group: { key: body.group.key } }),
            },
          })
        } catch (error) {
          if (error instanceof BoardQueryCompileError) {
            return reply.status(boardQueryCompileErrorStatus(error.code)).send({
              error: { message: error.message, code: error.code, subject: error.subject },
            })
          }
          if (
            error instanceof BoardQueryCursorError ||
            error instanceof BoardQueryCursorConfigurationError ||
            error instanceof BoardQueryUnavailableError
          ) {
            return reply.status(error.statusCode).send({
              error: { message: error.message, code: error.code },
            })
          }
          throw error
        }
      }
    )

    fastify.get(
      '/:boardId/views',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'List accessible saved views with caller-visible Task result counts.',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const user = request.user
        const tenantRole = request.tenantRole
        if (!tenantId || !user?.id || tenantRole === undefined) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardMembershipParamsSchema, request.params)
        if (params === null) return reply
        try {
          return await boardViews.listViews({
            tenantId,
            boardId: params.boardId,
            logRepair: (details) => request.log.info(details, 'Saved board view schema repaired'),
            principal: {
              id: user.id,
              tenantRole,
              isPlatformAdmin: request.isPlatformAdmin === true,
              requesterKind: boardQueryRequesterKind(request),
            },
          })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.post(
      '/:boardId/views',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Create one saved Board view' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const user = request.user
        const tenantRole = request.tenantRole
        if (!tenantId || !user?.id || tenantRole === undefined) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardMembershipParamsSchema, request.params)
        if (params === null) return reply
        const body = parseOrBadRequest(reply, BoardViewCreateSchema, request.body || {})
        if (body === null) return reply
        if (body.board_id !== params.boardId) {
          return reply.status(400).send({
            error: {
              message: 'The view board_id must equal the Board id in the URL.',
              code: 'VALIDATION_ERROR',
            },
          })
        }
        try {
          const created = await boardViews.createView({
            tenantId,
            boardId: params.boardId,
            principal: {
              id: user.id,
              tenantRole,
              isPlatformAdmin: request.isPlatformAdmin === true,
            },
            view: body,
          })
          return reply.status(201).send(created)
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.put(
      '/:boardId/views/:viewId',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Save one Board view with exact revision CAS' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const user = request.user
        const tenantRole = request.tenantRole
        if (!tenantId || !user?.id || tenantRole === undefined) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardViewParamsSchema, request.params)
        if (params === null) return reply
        const body = parseOrBadRequest(reply, BoardViewSaveSchema, request.body || {})
        if (body === null) return reply
        if (body.board_id !== params.boardId) {
          return reply.status(400).send({
            error: {
              message: 'The view board_id must equal the Board id in the URL.',
              code: 'VALIDATION_ERROR',
            },
          })
        }
        try {
          return await boardViews.saveView({
            tenantId,
            boardId: params.boardId,
            viewId: params.viewId,
            principal: {
              id: user.id,
              tenantRole,
              isPlatformAdmin: request.isPlatformAdmin === true,
            },
            view: body,
          })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.patch(
      '/:boardId/views/:viewId',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Update the name or visibility of a saved Board view' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const user = request.user
        const tenantRole = request.tenantRole
        if (!tenantId || !user?.id || tenantRole === undefined) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardViewParamsSchema, request.params)
        if (params === null) return reply
        const body = parseOrBadRequest(reply, BoardViewPatchSchema, request.body || {})
        if (body === null) return reply
        if (body.board_id !== params.boardId) {
          return reply.status(400).send({
            error: {
              message: 'The view board_id must equal the Board id in the URL.',
              code: 'VALIDATION_ERROR',
            },
          })
        }
        try {
          return await boardViews.patchView({
            tenantId,
            boardId: params.boardId,
            viewId: params.viewId,
            principal: {
              id: user.id,
              tenantRole,
              isPlatformAdmin: request.isPlatformAdmin === true,
            },
            view: body,
          })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.delete(
      '/:boardId/views/:viewId',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Archive a saved Board view' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const user = request.user
        const tenantRole = request.tenantRole
        if (!tenantId || !user?.id || tenantRole === undefined) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardViewParamsSchema, request.params)
        if (params === null) return reply
        const query = parseOrBadRequest(reply, BoardViewArchiveQuerySchema, request.query)
        if (query === null) return reply
        try {
          return await boardViews.archiveView({
            tenantId,
            boardId: params.boardId,
            viewId: params.viewId,
            principal: {
              id: user.id,
              tenantRole,
              isPlatformAdmin: request.isPlatformAdmin === true,
            },
            expectedVersion: query.expected_version,
          })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.post(
      '/:boardId/views/:viewId/default',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Set one shared Board view as the default' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const user = request.user
        const tenantRole = request.tenantRole
        if (!tenantId || !user?.id || tenantRole === undefined) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, boardViewParamsSchema, request.params)
        if (params === null) return reply
        try {
          return await boardViews.setDefault({
            tenantId,
            boardId: params.boardId,
            viewId: params.viewId,
            principal: {
              id: user.id,
              tenantRole,
              isPlatformAdmin: request.isPlatformAdmin === true,
            },
          })
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.get(
      '/',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'List canonical Boards for the authenticated tenant',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)

        const query = listQuerySchema.parse(request.query || {})
        const boards = await dependencies.boardService.list(tenantId, {
          ...(query.directory ? { directory: true } : {}),
          includeArchived: query.include_archived,
          canonical: true,
        })
        if (query.directory) return boards
        return Promise.all(
          boards.map(async (board) => ({
            ...board,
            scopes: (await dependencies.boardService.listScopes(board.id, tenantId)).map(
              serializeScope
            ),
          }))
        )
      }
    )

    fastify.get(
      '/owner-options',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'List canonical Initiative and Goal scope candidates',
        },
      },
      async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        return dependencies.boardService.getOwnerOptions(request.tenantId)
      }
    )

    fastify.get(
      '/:boardId/memberships',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'List live Board memberships (Tasks and records of the Board type)',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        const principalId = request.user?.id
        if (!tenantId || !principalId) return sendUnauthorized(reply)
        const { boardId } = boardMembershipParamsSchema.parse(request.params)
        const query = membershipListQuerySchema.parse(request.query || {})
        try {
          return await memberships.listBoardMemberships(tenantId, boardId, { ...query, principalId })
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

    fastify.get(
      '/:boardId/views/:viewId/positions',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Read persisted and deterministic fallback positions for a Board view',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)
        const { boardId, viewId } = boardViewParamsSchema.parse(request.params)
        try {
          return await memberships.getViewPositions(tenantId, boardId, viewId)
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
      '/:boardId/views/:viewId/positions',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Optimistically replace one complete Board view status group',
        },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const { boardId, viewId } = boardViewParamsSchema.parse(request.params)
        const body = replaceViewPositionsSchema.parse(request.body || {})
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.views.positions.replace',
          payload: {
            board_id: boardId,
            view_id: viewId,
            group_key: body.group_key,
            membership_ids: body.membership_ids,
            expected_order_version: body.expected_order_version,
          },
        })
        if (!result) return sendUnauthorized(reply)
        const output = result.data?.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            (item as { type?: unknown }).type === 'boards.views.positions.replace.result'
        ) as { items?: unknown; order_version?: unknown; changed?: unknown } | undefined
        if (result.status === 'success' && output) {
          return { items: output.items, order_version: output.order_version }
        }
        return sendCoreError(reply, result, 'Failed to replace Board positions')
      }
    )

    fastify.post(
      '/:boardId/views/:viewId/moves',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description:
            'Move one Board card to a group and between anchor neighbours (BRD-M07). Legacy Task ' +
            'Kanban views keep integer manual positions; saved views are query-sorted and only ' +
            'change the grouped field.',
        },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        // A malformed move is the client's error: answer 400 here rather than letting a thrown
        // ZodError reach the generic handler as a 500.
        const params = boardViewParamsSchema.safeParse(request.params)
        const parsed = moveBoardItemSchema.safeParse(request.body || {})
        if (!params.success || !parsed.success) {
          return reply.status(400).send({
            error: {
              message: 'Invalid Board move request',
              code: 'VALIDATION_ERROR',
              issues: (params.success ? [] : params.error.issues).concat(
                parsed.success ? [] : parsed.error.issues
              ),
            },
          })
        }
        const { boardId, viewId } = params.data
        const body = parsed.data
        const payload = {
          board_id: boardId,
          view_id: viewId,
          membership_id: body.membership_id,
          expected_source_group_key: body.expected_source_group_key,
          target_group_key: body.target_group_key,
          before_membership_id: body.before_membership_id,
          after_membership_id: body.after_membership_id,
          expected_object_version: body.expected_object_version,
          expected_order_version: body.expected_order_version,
          ...(Object.hasOwn(body, 'expected_cell_token')
            ? { expected_cell_token: body.expected_cell_token }
            : {}),
          ...(body.target_status_id !== undefined ? { target_status_id: body.target_status_id } : {}),
          ...(body.waiting_reason !== undefined ? { waiting_reason: body.waiting_reason } : {}),
          idempotency_key: body.idempotency_key,
        }
        // CoreEngine keys idempotency by tenant and source; the user is added so one user's key
        // can never replay another user's result.
        const result = await executeBoardIntent(
          request,
          dependencies,
          { intent: 'boards.items.move', payload },
          `boards.items.move:${request.user.id}:${body.idempotency_key}`
        )
        if (!result) return sendUnauthorized(reply)
        if (result.errors[0]?.code === 'IDEMPOTENCY_IN_PROGRESS') {
          return reply.status(409).send({
            error: {
              message: 'A move with this idempotency key is still in progress',
              code: 'IDEMPOTENCY_IN_PROGRESS',
            },
            trace_id: result.trace_id,
          })
        }
        const executed = executedPayload(result)
        if (executed !== undefined && canonicalJson(executed) !== canonicalJson(payload)) {
          return reply.status(409).send({
            error: {
              message: 'This idempotency key was already used for a different move',
              code: 'IDEMPOTENCY_KEY_REUSED',
            },
            trace_id: result.trace_id,
          })
        }
        const output = result.data?.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            (item as { type?: unknown }).type === 'boards.items.move.result'
        ) as Record<string, unknown> | undefined
        if (result.status === 'success' && output) {
          const move: Record<string, unknown> = { ...output }
          delete move.type
          return move
        }
        const failure = moveFailure(result)
        return reply.status(failure.status).send({
          error: {
            message: failure.message,
            code: failure.code,
            ...(failure.reason ? { reason: failure.reason } : {}),
            ...(failure.reasons ? { reasons: failure.reasons } : {}),
            ...(failure.currentGroupKey ? { current_group_key: failure.currentGroupKey } : {}),
          },
          trace_id: result.trace_id,
        })
      }
    )

    /**
     * BRD6 inline edit: write one cell of one Board row under optimistic concurrency.
     *
     * Every write goes through `boards.cells.write`, so the route owns no authority of its own: the
     * executor refuses agent and chat sources, `EntitySchemaService` decides whether the field is
     * writable, and `EntityValueService` refuses the write outright (503) until the value tables
     * carry `value_revision`. A lost race is a 409 that carries the cell as it is now.
     */
    fastify.put(
      '/:boardId/memberships/:membershipId/cell',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Write one Board cell value with an expected-revision token',
        },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, membershipValuesParamsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, cellWriteBodySchema, request.body ?? {})
        if (!body) return reply
        const payload = {
          board_id: params.boardId,
          board_membership_id: params.membershipId,
          ...('changes' in body
            ? { changes: body.changes }
            : { field: body.field, expected: body.expected, value: body.value }),
        }
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.cells.write',
          payload,
        })
        if (!result) return sendUnauthorized(reply)
        const output = result.data?.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            (item as { type?: unknown }).type === 'boards.cells.write.result'
        ) as Record<string, unknown> | undefined
        if (result.status === 'success' && output) {
          const written = Object.fromEntries(
            Object.entries(output).filter(([key]) => key !== 'type')
          )
          if ('cells' in written && Array.isArray(written.cells)) return written
          const cell = written.cell as { token?: unknown } | null | undefined
          return { ...written, token: cell?.token ?? null }
        }
        const details = result.errors[0]?.details
        if (details instanceof BoardCellValueConflictError) {
          return reply.status(409).send({
            error: { message: details.message, code: details.code },
            current: details.current,
            trace_id: result.trace_id,
          })
        }
        return sendCoreError(reply, result, 'Failed to write Board cell')
      }
    )

    fastify.get(
      '/:id',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['boards'],
          description: 'Get one canonical Board for the authenticated tenant',
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId) return sendUnauthorized(reply)

        const { id } = paramsSchema.parse(request.params)
        const board = await loadCanonicalBoard(dependencies, id, tenantId, true)
        if (!board) {
          return reply.status(404).send({
            error: { message: 'Board not found', code: 'NOT_FOUND' },
          })
        }
        return board
      }
    )

    fastify.get(
      '/:id/milestones',
      { preHandler: [authenticate], schema: { tags: ['boards'], description: 'List project milestones with task totals' } },
      async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, paramsSchema, request.params)
        if (!params) return reply
        try {
          return { items: await boardService.listMilestones(params.id, request.tenantId) }
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.put(
      '/:id/summary',
      { preHandler: [authenticate], schema: { tags: ['boards'], description: 'Write the Board summary' } },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const params = parseOrBadRequest(reply, paramsSchema, request.params)
        if (!params) return reply
        const body = parseOrBadRequest(reply, boardSummaryBodySchema, request.body)
        if (!body) return reply
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.update',
          payload: { board_id: params.id, summary_text: body.text },
        })
        if (!result) return sendUnauthorized(reply)
        const summary = extractBoard(result)?.summary
        if (!isExecutedBoardMutation(result) || !summary) {
          return sendCoreError(reply, result, 'Failed to write Board summary')
        }
        return summary
      }
    )

    fastify.post(
      '/',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Create a canonical Board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const body = createBoardSchema.parse(request.body || {})
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.create',
          payload: {
            name: body.name,
            description: body.description,
            primary_entity_type_id: body.primary_entity_type_id,
            ...(body.type_rule !== undefined ? { type_rule: body.type_rule } : {}),
            scopes: body.scopes,
          },
        })
        if (!result) return sendUnauthorized(reply)
        if (!isExecutedBoardMutation(result)) {
          return sendCoreError(reply, result, 'Failed to create Board')
        }
        const created = extractBoard(result)
        const id = typeof created?.id === 'string' ? created.id : null
        if (!id) {
          return reply.status(500).send({
            error: { message: 'Creation returned no Board ID', code: 'MISSING_ENTITY_ID' },
            trace_id: result.trace_id,
          })
        }
        const board = await loadCanonicalBoard(dependencies, id, request.tenantId)
        if (!board) {
          return reply.status(500).send({
            error: { message: 'Created Board could not be loaded', code: 'BOARD_LOAD_ERROR' },
            trace_id: result.trace_id,
          })
        }
        return reply.status(201).send(board)
      }
    )

    fastify.patch(
      '/:id',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Update a canonical Board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const { id } = paramsSchema.parse(request.params)
        const body = parseOrBadRequest(reply, updateBoardSchema, request.body ?? {})
        if (!body) return reply
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.update',
          payload: {
            board_id: id,
            name: body.name,
            description: body.description,
            ...(body.inactivity_days !== undefined ? { inactivity_days: body.inactivity_days } : {}),
            ...(body.owner_company_id !== undefined ? { owner_company_id: body.owner_company_id } : {}),
            ...(body.owner_person_id !== undefined ? { owner_person_id: body.owner_person_id } : {}),
            default_scope: body.default_scope,
          },
        })
        if (!result) return sendUnauthorized(reply)
        if (!isExecutedBoardMutation(result)) {
          return sendCoreError(reply, result, 'Failed to update Board')
        }
        const board = await loadCanonicalBoard(dependencies, id, request.tenantId, true)
        if (!board) {
          return reply.status(404).send({
            error: { message: 'Board not found', code: 'NOT_FOUND' },
          })
        }
        return board
      }
    )

    fastify.put(
      '/:id/scopes',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Replace canonical Board scopes' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const { id } = paramsSchema.parse(request.params)
        const body = replaceScopesSchema.parse(request.body || {})
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.scopes.replace',
          payload: {
            board_id: id,
            scopes: body.scopes,
            ...(body.type_rule !== undefined ? { type_rule: body.type_rule } : {}),
          },
        })
        if (!result) return sendUnauthorized(reply)
        if (!isExecutedBoardMutation(result)) {
          return sendCoreError(reply, result, 'Failed to replace Board scopes')
        }
        const board = await loadCanonicalBoard(dependencies, id, request.tenantId, true)
        if (!board) {
          return reply.status(404).send({
            error: { message: 'Board not found', code: 'NOT_FOUND' },
          })
        }
        return board
      }
    )

    fastify.post(
      '/:id/scopes/preview',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Preview canonical Board scope replacement' },
      },
      async (request, reply) => {
        const tenantId = request.tenantId
        if (!tenantId || !request.user?.id) return sendUnauthorized(reply)
        const { id } = paramsSchema.parse(request.params)
        const { scopes, type_rule: typeRule } = replaceScopesSchema.parse(request.body || {})
        try {
          return await dependencies.boardService.previewScopes(
            id,
            tenantId,
            scopes.map(boardScopeInputFromWire),
            typeRule
          )
        } catch (error) {
          if (error instanceof OperationError) return sendOperationError(reply, error)
          throw error
        }
      }
    )

    fastify.post(
      '/:id/archive',
      {
        preHandler: [authenticate],
        schema: { tags: ['boards'], description: 'Archive a canonical Board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const { id } = paramsSchema.parse(request.params)
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.archive',
          payload: { board_id: id },
        })
        if (!result) return sendUnauthorized(reply)
        if (!isExecutedBoardMutation(result)) {
          return sendCoreError(reply, result, 'Failed to archive Board')
        }
        const board = await loadCanonicalBoard(dependencies, id, request.tenantId, true)
        if (!board) {
          return reply.status(404).send({
            error: { message: 'Board not found', code: 'NOT_FOUND' },
          })
        }
        return board
      }
    )
  }
}

export const boardRoutes = boardRoutesWithDependencies({
  boardService,
  boardMembershipService,
  coreEngine,
  entitySchemaService,
  entityValueService,
  boardQueryService,
  boardViewConfigService,
})
