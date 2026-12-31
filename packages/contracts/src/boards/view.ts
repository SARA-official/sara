import { z } from 'zod'

import {
  BOARD_QUERY_METRIC_OPERATIONS_V1,
  BoardQueryFilterSchema,
  BoardQuerySelectionSchema,
  validateBoardQuerySort,
} from './query-ast'
import { BoardEntityFieldTypeSchema, BoardStableKeySchema } from './entity-schema'

/** The persisted view kinds currently named by the Boards product contract. */
export const BOARD_VIEW_TYPES_V1 = ['kanban', 'table', 'list', 'calendar', 'timeline'] as const
export type BoardViewType = (typeof BOARD_VIEW_TYPES_V1)[number]
export const BoardViewTypeSchema = z.enum(BOARD_VIEW_TYPES_V1)

export const BOARD_VIEW_VISIBILITIES_V1 = ['private', 'shared'] as const
export type BoardViewVisibility = (typeof BOARD_VIEW_VISIBILITIES_V1)[number]
export const BoardViewVisibilitySchema = z.enum(BOARD_VIEW_VISIBILITIES_V1)

export const BOARD_VIEW_ORDER_MODES_V1 = ['manual', 'sorted'] as const
export type BoardViewOrderMode = (typeof BOARD_VIEW_ORDER_MODES_V1)[number]
export const BoardViewOrderModeSchema = z.enum(BOARD_VIEW_ORDER_MODES_V1)

export const BOARD_VIEW_DENSITIES_V1 = ['compact', 'comfortable'] as const
export type BoardViewDensity = (typeof BOARD_VIEW_DENSITIES_V1)[number]
export const BoardViewDensitySchema = z.enum(BOARD_VIEW_DENSITIES_V1)

export const BOARD_VIEW_GROUP_ORDERS_V1 = [
  'manual',
  'option',
  'alphabetical',
  'count',
  'metric',
] as const
export type BoardViewGroupOrder = (typeof BOARD_VIEW_GROUP_ORDERS_V1)[number]
export const BoardViewGroupOrderSchema = z.enum(BOARD_VIEW_GROUP_ORDERS_V1)

/** The runtime query's operation vocabulary, persisted unchanged — one list, not two. */
export const BOARD_VIEW_METRIC_OPERATIONS_V1 = BOARD_QUERY_METRIC_OPERATIONS_V1
export type BoardViewMetricOperation = (typeof BOARD_VIEW_METRIC_OPERATIONS_V1)[number]
export const BoardViewMetricOperationSchema = z.enum(BOARD_VIEW_METRIC_OPERATIONS_V1)

export const BOARD_VIEW_COLUMN_PINNINGS_V1 = ['none', 'left', 'right'] as const
export type BoardViewColumnPinning = (typeof BOARD_VIEW_COLUMN_PINNINGS_V1)[number]
export const BoardViewColumnPinningSchema = z.enum(BOARD_VIEW_COLUMN_PINNINGS_V1)

/** PostgreSQL bigint revisions cross the wire as decimal strings to avoid JS number narrowing. */
export const BoardViewRevisionSchema = z.string().regex(/^[1-9]\d*$/)
export type BoardViewRevision = z.infer<typeof BoardViewRevisionSchema>

/** A stable field reference; physical tables and columns never belong in this contract. */
export const BoardViewFieldRefSchema = z.strictObject({
  field_key: BoardStableKeySchema,
  field_type: BoardEntityFieldTypeSchema,
})
export type BoardViewFieldRef = z.infer<typeof BoardViewFieldRefSchema>

/** Civil dates are stored without an implicit browser or server timezone. */
const BoardViewCivilDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`)
    return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
  })

const BoardViewTimeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0))
      return true
    } catch {
      return false
    }
  })

const BoardViewDateFieldRefSchema = BoardViewFieldRefSchema.refine(
  (field) => field.field_type === 'date' || field.field_type === 'datetime',
  'Date views require a date or datetime field.'
)

export const BOARD_VIEW_CALENDAR_MODES_V1 = ['month', 'week', 'agenda'] as const
export type BoardViewCalendarMode = (typeof BOARD_VIEW_CALENDAR_MODES_V1)[number]

export const BOARD_VIEW_TIMELINE_SCALES_V1 = ['day', 'week', 'month', 'quarter'] as const
export type BoardViewTimelineScale = (typeof BOARD_VIEW_TIMELINE_SCALES_V1)[number]

const BoardViewCalendarConfigSchema = z.strictObject({
  kind: z.literal('calendar'),
  date_field: BoardViewDateFieldRefSchema,
  time_zone: BoardViewTimeZoneSchema,
  anchor_date: BoardViewCivilDateSchema,
  mode: z.enum(BOARD_VIEW_CALENDAR_MODES_V1),
})

const BoardViewTimelineConfigSchema = z
  .strictObject({
    kind: z.literal('timeline'),
    start_field: BoardViewDateFieldRefSchema,
    end_field: BoardViewDateFieldRefSchema,
    time_zone: BoardViewTimeZoneSchema,
    range_start: BoardViewCivilDateSchema,
    range_end_exclusive: BoardViewCivilDateSchema,
    scale: z.enum(BOARD_VIEW_TIMELINE_SCALES_V1),
  })
  .superRefine((config, context) => {
    if (
      config.start_field.field_key === config.end_field.field_key &&
      config.start_field.field_type === config.end_field.field_type
    ) {
      context.addIssue({
        code: 'custom',
        path: ['end_field'],
        message: 'Timeline start and end fields must be different.',
      })
    }
    const start = Date.parse(`${config.range_start}T00:00:00.000Z`)
    const end = Date.parse(`${config.range_end_exclusive}T00:00:00.000Z`)
    if (end <= start || end - start > 366 * 86_400_000) {
      context.addIssue({
        code: 'custom',
        path: ['range_end_exclusive'],
        message: 'Timeline ranges must be increasing and no longer than 366 days.',
      })
    }
  })

export const BoardViewDateConfigSchema = z.discriminatedUnion('kind', [
  BoardViewCalendarConfigSchema,
  BoardViewTimelineConfigSchema,
])
export type BoardViewDateConfig = z.infer<typeof BoardViewDateConfigSchema>

/**
 * Persisted view queries stay portable: runtime UUID projections are resolved only after loading
 * the saved field-key configuration into an authenticated entity schema.
 */
export const BoardViewQuerySchema =
  BoardQuerySelectionSchema.superRefine(validateBoardQuerySort)
export type BoardViewQuery = z.infer<typeof BoardViewQuerySchema>

export const BoardViewGroupingSchema = z.strictObject({
  group_by: BoardViewFieldRefSchema,
  subgroup_by: BoardViewFieldRefSchema.nullable(),
  group_order: BoardViewGroupOrderSchema,
  group_metric_key: BoardStableKeySchema.nullable(),
})
export type BoardViewGrouping = z.infer<typeof BoardViewGroupingSchema>

const BOARD_VIEW_SUM_TYPES_V1 = new Set(['number'])
const BOARD_VIEW_ORDERABLE_TYPES_V1 = new Set(['number', 'date', 'datetime'])

export const BoardViewMetricSchema = z
  .strictObject({
    key: BoardStableKeySchema,
    operation: BoardViewMetricOperationSchema,
    field: BoardViewFieldRefSchema.nullable(),
    filter: BoardQueryFilterSchema.nullable(),
    label: z.string().trim().min(1).max(120),
    format: z.string().trim().min(1).max(40).nullable(),
    placement: z.enum(['header', 'footer']),
  })
  .superRefine((metric, context) => {
    if (metric.operation === 'count_all' && metric.field !== null) {
      context.addIssue({
        code: 'custom',
        path: ['field'],
        message: 'count_all metrics must not declare a field',
      })
    }
    if (metric.operation !== 'count_all' && metric.field === null) {
      context.addIssue({
        code: 'custom',
        path: ['field'],
        message: 'this metric operation requires a field',
      })
    }
    if (
      metric.field !== null &&
      (metric.operation === 'sum' || metric.operation === 'average') &&
      !BOARD_VIEW_SUM_TYPES_V1.has(metric.field.field_type)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['field', 'field_type'],
        message: `${metric.operation} metrics require a numeric field`,
      })
    }
    if (
      metric.field !== null &&
      (metric.operation === 'min' || metric.operation === 'max') &&
      !BOARD_VIEW_ORDERABLE_TYPES_V1.has(metric.field.field_type)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['field', 'field_type'],
        message: `${metric.operation} metrics require a numeric, date, or datetime field`,
      })
    }
  })
export type BoardViewMetric = z.infer<typeof BoardViewMetricSchema>

export const BoardViewColumnSchema = z.strictObject({
  field: BoardViewFieldRefSchema,
  width_px: z.number().int().min(40).max(1600),
  order: z.number().int().nonnegative(),
  pinned: BoardViewColumnPinningSchema,
  visible: z.boolean(),
})
export type BoardViewColumn = z.infer<typeof BoardViewColumnSchema>

function addDuplicateIssues(
  values: readonly string[],
  path: (string | number)[],
  context: z.RefinementCtx,
  message: string
): void {
  const seen = new Set<string>()
  values.forEach((value, index) => {
    if (seen.has(value)) {
      context.addIssue({ code: 'custom', path: [...path, index], message })
    }
    seen.add(value)
  })
}

/** The complete persisted configuration, independent of database storage shape. */
export const BoardViewConfigSchema = z
  .strictObject({
    view_type: BoardViewTypeSchema,
    /** Added with calendar/timeline; omitted on older table/list/Kanban configs. */
    date_view: BoardViewDateConfigSchema.optional(),
    schema_version: z.number().int().positive(),
    config_version: z.number().int().positive(),
    query: BoardViewQuerySchema,
    order_mode: BoardViewOrderModeSchema,
    grouping: BoardViewGroupingSchema.nullable(),
    visible_fields: z.array(BoardViewFieldRefSchema).max(50),
    card_fields: z.array(BoardViewFieldRefSchema).max(50),
    column_layout: z.array(BoardViewColumnSchema).max(50),
    density: BoardViewDensitySchema,
    metrics: z.array(BoardViewMetricSchema).max(6),
    hidden_group_keys: z.array(z.string().trim().min(1).max(200)).max(500),
    show_empty_groups: z.boolean(),
  })
  .superRefine((config, context) => {
    const dateViewKind = config.date_view?.kind
    if (
      (config.view_type === 'calendar' && dateViewKind !== 'calendar') ||
      (config.view_type === 'timeline' && dateViewKind !== 'timeline') ||
      (!['calendar', 'timeline'].includes(config.view_type) && dateViewKind !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['date_view'],
        message: 'Date-view configuration must match the saved view type.',
      })
    }
    addDuplicateIssues(
      config.visible_fields.map((field) => field.field_key),
      ['visible_fields'],
      context,
      'field keys must be unique'
    )
    addDuplicateIssues(
      config.query.sort.map((sort) => sort.field_key),
      ['query', 'sort'],
      context,
      'sort field keys must be unique'
    )
    addDuplicateIssues(
      config.card_fields.map((field) => field.field_key),
      ['card_fields'],
      context,
      'field keys must be unique'
    )
    addDuplicateIssues(
      config.column_layout.map((column) => column.field.field_key),
      ['column_layout'],
      context,
      'layout field keys must be unique'
    )
    addDuplicateIssues(
      config.column_layout.map((column) => String(column.order)),
      ['column_layout'],
      context,
      'layout orders must be unique'
    )
    addDuplicateIssues(
      config.metrics.map((metric) => metric.key),
      ['metrics'],
      context,
      'metric keys must be unique'
    )
    addDuplicateIssues(
      config.hidden_group_keys,
      ['hidden_group_keys'],
      context,
      'hidden group keys must be unique'
    )
    if (config.grouping !== null) {
      if (
        config.grouping.subgroup_by !== null &&
        config.grouping.subgroup_by.field_key === config.grouping.group_by.field_key
      ) {
        context.addIssue({
          code: 'custom',
          path: ['grouping', 'subgroup_by', 'field_key'],
          message: 'group and subgroup fields must be different',
        })
      }
      const metricKeys = new Set(config.metrics.map((metric) => metric.key))
      if (config.grouping.group_order === 'metric') {
        if (
          config.grouping.group_metric_key === null ||
          !metricKeys.has(config.grouping.group_metric_key)
        ) {
          context.addIssue({
            code: 'custom',
            path: ['grouping', 'group_metric_key'],
            message: 'metric group order requires an existing metric key',
          })
        }
      } else if (config.grouping.group_metric_key !== null) {
        context.addIssue({
          code: 'custom',
          path: ['grouping', 'group_metric_key'],
          message: 'non-metric group order must not declare a metric key',
        })
      }
    }
    if (config.order_mode === 'manual' && config.query.sort.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['query', 'sort'],
        message: 'manual order cannot coexist with explicit query sorts',
      })
    }
  })
export type BoardViewConfig = z.infer<typeof BoardViewConfigSchema>

/** Server-owned read envelope; actor, tenant and role authority are intentionally absent. */
export const BoardViewReadSchema = z.strictObject({
  id: z.string().uuid(),
  board_id: z.string().uuid(),
  name: z.string().nullable().optional(),
  owner_user_id: z.string().uuid().nullable(),
  visibility: BoardViewVisibilitySchema,
  is_default: z.boolean(),
  version: BoardViewRevisionSchema,
  config: BoardViewConfigSchema,
  /** Current caller-visible matches, returned when listing a usable Task view. */
  result_count: z.number().int().nonnegative().optional(),
})
export type BoardViewRead = z.infer<typeof BoardViewReadSchema>

/** A saved identity whose config cannot be used against the current schema or config reader. */
export const BoardViewInvalidReadSchema = z.strictObject({
  id: z.string().uuid(),
  board_id: z.string().uuid(),
  name: z.string().nullable().optional(),
  owner_user_id: z.string().uuid().nullable(),
  visibility: BoardViewVisibilitySchema,
  is_default: z.boolean(),
  version: BoardViewRevisionSchema,
  config: z.null(),
  invalid_reason: z.enum(['stale_schema', 'unsupported_config']),
})
export type BoardViewInvalidRead = z.infer<typeof BoardViewInvalidReadSchema>

/** List each visible view, including repairable invalid identities without exposing stale refs. */
export const BoardViewListEntrySchema = z.union([BoardViewReadSchema, BoardViewInvalidReadSchema])
export type BoardViewListEntry = z.infer<typeof BoardViewListEntrySchema>

/**
 * This equality check only guards consistency between the envelope and persisted query AST.
 * Route/service authority still comes from the authenticated URL/context.
 */
function addBoardScopeBindingIssue(
  boardId: string,
  config: BoardViewConfig,
  context: z.RefinementCtx
): void {
  if (config.query.scope.board_id !== boardId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['config', 'query', 'scope', 'board_id'],
      message: 'query scope board_id must match envelope board_id',
    })
  }
}

export const BoardViewCreateSchema = z
  .strictObject({
    board_id: z.string().uuid(),
    name: z.string().trim().min(1).optional(),
    visibility: BoardViewVisibilitySchema,
    config: BoardViewConfigSchema,
  })
  .superRefine((input, context) => {
    addBoardScopeBindingIssue(input.board_id, input.config, context)
  })
export type BoardViewCreate = z.infer<typeof BoardViewCreateSchema>

export const BoardViewSaveSchema = z
  .strictObject({
    board_id: z.string().uuid(),
    expected_version: BoardViewRevisionSchema,
    config: BoardViewConfigSchema,
  })
  .superRefine((input, context) => {
    addBoardScopeBindingIssue(input.board_id, input.config, context)
  })
export type BoardViewSave = z.infer<typeof BoardViewSaveSchema>

export const BoardViewPatchSchema = z
  .strictObject({
    board_id: z.string().uuid(),
    expected_version: BoardViewRevisionSchema,
    name: z.string().trim().nullable().optional(),
    visibility: BoardViewVisibilitySchema.optional(),
  })
  .superRefine((input, context) => {
    if (input.name === undefined && input.visibility === undefined) {
      context.addIssue({ code: 'custom', message: 'name or visibility must be set' })
    }
  })
export type BoardViewPatch = z.infer<typeof BoardViewPatchSchema>

export const BoardViewArchiveQuerySchema = z.strictObject({
  expected_version: BoardViewRevisionSchema,
})
export type BoardViewArchiveQuery = z.infer<typeof BoardViewArchiveQuerySchema>
