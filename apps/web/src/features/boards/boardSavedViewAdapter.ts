import {
  BoardViewFieldRefSchema,
  type BoardEntitySchemaResponse,
  type BoardViewConfig,
  type BoardViewColumn,
  type BoardViewDateConfig,
  type BoardViewFieldRef,
  type BoardQueryMetric,
  type BoardQueryFilter,
  type BoardQueryRuntimeFieldRef,
  type BoardQueryGroupOrder,
  type BoardViewQuery,
} from '@sara/contracts'

/** Migration-seeded native Task Kanban is not a saved query-column source. */
export function isLegacyTaskKanbanView(config: BoardViewConfig | null | undefined): boolean {
  return (
    config?.view_type === 'kanban' &&
    config.query.scope.entity_type_key === 'task' &&
    config.order_mode === 'manual' &&
    config.grouping === null &&
    config.query.filter === null &&
    config.query.sort.length === 0 &&
    config.card_fields.length === 0 &&
    config.visible_fields.length === 0 &&
    config.column_layout.length === 0 &&
    config.metrics.length === 0 &&
    config.hidden_group_keys.length === 0
  )
}

type ViewType = BoardViewConfig['view_type']
type Density = BoardViewConfig['density']

export interface ResolvedBoardDateField {
  readonly field: BoardQueryRuntimeFieldRef
  readonly fieldKey: string
  readonly fieldType: 'date' | 'datetime'
  readonly name: string
  readonly writable: boolean
}

export type ResolvedBoardDateView =
  | {
      readonly kind: 'calendar'
      readonly dateField: ResolvedBoardDateField
      readonly timeZone: string
      readonly anchorDate: string
      readonly mode: 'month' | 'week' | 'agenda'
    }
  | {
      readonly kind: 'timeline'
      readonly startField: ResolvedBoardDateField
      readonly endField: ResolvedBoardDateField
      readonly timeZone: string
      readonly rangeStart: string
      readonly rangeEndExclusive: string
      readonly scale: 'day' | 'week' | 'month' | 'quarter'
    }

function fieldsFor(schema: BoardEntitySchemaResponse, entityTypeKey: string) {
  return schema.entity_types.find((entry) => entry.entity_type.key === entityTypeKey)
}

function isLiveQueryField(
  schema: BoardEntitySchemaResponse,
  entityTypeKey: string,
  ref: { readonly field_key: string; readonly field_type: string }
): boolean {
  const matches = fieldsFor(schema, entityTypeKey)?.fields.filter(
    (field) =>
      field.key === ref.field_key &&
      field.field_type === ref.field_type &&
      field.readable &&
      field.archived_at === null &&
      field.retired_in_schema_version === null
  )
  return matches?.length === 1
}

function filterFieldsAreLive(
  filter: BoardQueryFilter | null,
  schema: BoardEntitySchemaResponse,
  entityTypeKey: string
): boolean {
  if (filter === null) return true
  if (filter.kind === 'condition') return isLiveQueryField(schema, entityTypeKey, filter)
  if (filter.kind === 'not') return filterFieldsAreLive(filter.filter, schema, entityTypeKey)
  return filter.filters.every((child) => filterFieldsAreLive(child, schema, entityTypeKey))
}

/** Resolve a saved query only when every filter and sort field still names one readable field. */
export function queryFromSavedConfig(
  config: BoardViewConfig,
  schema: BoardEntitySchemaResponse,
  boardId: string,
  entityTypeKey: string
): BoardViewQuery | null {
  const { query } = config
  if (
    query.scope.board_id !== boardId ||
    query.scope.entity_type_key !== entityTypeKey ||
    !fieldsFor(schema, entityTypeKey) ||
    !query.sort.every((sort) => isLiveQueryField(schema, entityTypeKey, sort)) ||
    !filterFieldsAreLive(query.filter, schema, entityTypeKey)
  )
    return null
  return query
}

function liveField(schema: BoardEntitySchemaResponse, entityTypeKey: string, ref: string) {
  const [scope, id] = ref.split(':')
  return fieldsFor(schema, entityTypeKey)?.fields.find(
    (field) =>
      field.id === id &&
      field.scope === scope &&
      field.readable &&
      field.archived_at === null &&
      field.retired_in_schema_version === null
  )
}

function runtimeFieldRef(
  schema: BoardEntitySchemaResponse,
  entityTypeKey: string,
  ref: BoardViewFieldRef
): BoardQueryRuntimeFieldRef | null {
  const fields = fieldsFor(schema, entityTypeKey)?.fields.filter(
    (field) =>
      field.key === ref.field_key &&
      field.field_type === ref.field_type &&
      field.readable &&
      field.archived_at === null &&
      field.retired_in_schema_version === null
  )
  if (!fields || fields.length !== 1) return null
  return { scope: fields[0]!.scope, field_id: fields[0]!.id }
}

function resolveDateField(
  schema: BoardEntitySchemaResponse,
  entityTypeKey: string,
  ref: BoardViewFieldRef
): ResolvedBoardDateField | null {
  if (ref.field_type !== 'date' && ref.field_type !== 'datetime') return null
  const matches = fieldsFor(schema, entityTypeKey)?.fields.filter(
    (field) =>
      field.key === ref.field_key &&
      field.field_type === ref.field_type &&
      field.readable &&
      field.archived_at === null &&
      field.retired_in_schema_version === null
  )
  if (!matches || matches.length !== 1) return null
  return {
    field: { scope: matches[0]!.scope, field_id: matches[0]!.id },
    fieldKey: matches[0]!.key,
    fieldType: ref.field_type,
    name: matches[0]!.name,
    writable: matches[0]!.writable === true,
  }
}

/** Resolve saved date refs through the current authenticated entity schema. */
export function dateViewFromSavedConfig(
  config: BoardViewConfig,
  schema: BoardEntitySchemaResponse
): ResolvedBoardDateView | null {
  const configDateView = config.date_view
  if (!configDateView) return null
  const entityTypeKey = config.query.scope.entity_type_key
  if (configDateView.kind === 'calendar') {
    const dateField = resolveDateField(schema, entityTypeKey, configDateView.date_field)
    if (!dateField) return null
    return {
      kind: 'calendar',
      dateField,
      timeZone: configDateView.time_zone,
      anchorDate: configDateView.anchor_date,
      mode: configDateView.mode,
    }
  }
  const startField = resolveDateField(schema, entityTypeKey, configDateView.start_field)
  const endField = resolveDateField(schema, entityTypeKey, configDateView.end_field)
  if (!startField || !endField) return null
  return {
    kind: 'timeline',
    startField,
    endField,
    timeZone: configDateView.time_zone,
    rangeStart: configDateView.range_start,
    rangeEndExclusive: configDateView.range_end_exclusive,
    scale: configDateView.scale,
  }
}

/** Resolve saved aggregate refs to the runtime Board Query metric contract. */
export function dateViewMetricsFromSavedConfig(
  config: BoardViewConfig,
  schema: BoardEntitySchemaResponse
): BoardQueryMetric[] | null {
  const entityTypeKey = config.query.scope.entity_type_key
  const metrics: BoardQueryMetric[] = []
  for (const metric of config.metrics) {
    const field = metric.field ? runtimeFieldRef(schema, entityTypeKey, metric.field) : null
    if (metric.field && !field) return null
    metrics.push({
      key: metric.key,
      operation: metric.operation,
      field,
      filter: metric.filter,
    })
  }
  return metrics
}

/** Resolve persisted metric refs into the authenticated runtime query contract. */
export function kanbanQuerySettingsFromSavedConfig(
  config: BoardViewConfig,
  schema: BoardEntitySchemaResponse
):
  | {
      readonly state: 'ready'
      readonly metrics: readonly BoardQueryMetric[]
      readonly hiddenGroupKeys: readonly string[]
      readonly subgroupField: BoardQueryRuntimeFieldRef | null
      readonly groupOrder: BoardQueryGroupOrder
      readonly groupMetricKey: string | null
      readonly showEmptyGroups: boolean
    }
  | {
      readonly state: 'unsupported'
      readonly code: 'MULTIVALUE_NESTED_GROUP' | 'EMPTY_GROUPS_UNSUPPORTED'
    }
  | null {
  const entityTypeKey = config.query.scope.entity_type_key
  const entry = fieldsFor(schema, entityTypeKey)
  if (!entry) return null
  const grouping = config.grouping
  if (grouping === null) {
    // Core permits the migration-seeded fieldless legacy Kanban across unrelated schema changes.
    // Keep that exact manual, fieldless shape readable without treating arbitrary missing groups
    // as valid saved configuration.
    const fieldlessLegacy =
      config.view_type === 'kanban' &&
      config.order_mode === 'manual' &&
      config.query.filter === null &&
      config.query.sort.length === 0 &&
      config.metrics.length === 0 &&
      config.visible_fields.length === 0 &&
      config.card_fields.length === 0 &&
      config.column_layout.length === 0
    if (!fieldlessLegacy) return null
    return {
      state: 'ready',
      metrics: [],
      hiddenGroupKeys: config.hidden_group_keys,
      subgroupField: null,
      groupOrder: 'alphabetical',
      groupMetricKey: null,
      showEmptyGroups: config.show_empty_groups,
    }
  }
  const primary = entry.fields.find(
    (field) =>
      field.key === grouping.group_by.field_key &&
      field.field_type === grouping.group_by.field_type &&
      field.readable &&
      field.archived_at === null &&
      field.retired_in_schema_version === null
  )
  if (!primary) return null
  const subgroupField = grouping.subgroup_by
    ? runtimeFieldRef(schema, entityTypeKey, grouping.subgroup_by)
    : null
  if (grouping.subgroup_by !== null && subgroupField === null) return null
  const subgroupDefinition = subgroupField
    ? entry.fields.find((field) => field.id === subgroupField.field_id)
    : null
  if (
    subgroupDefinition?.field_type === 'multi_select' ||
    (subgroupField !== null && primary.field_type === 'multi_select')
  ) {
    return { state: 'unsupported', code: 'MULTIVALUE_NESTED_GROUP' }
  }
  if (config.show_empty_groups && !['select', 'status', 'checkbox'].includes(primary.field_type)) {
    return { state: 'unsupported', code: 'EMPTY_GROUPS_UNSUPPORTED' }
  }
  const metrics: BoardQueryMetric[] = []
  for (const metric of config.metrics) {
    const field =
      metric.field === null ? null : runtimeFieldRef(schema, entityTypeKey, metric.field)
    if (metric.field !== null && field === null) return null
    metrics.push({
      key: metric.key,
      operation: metric.operation,
      field,
      filter: metric.filter,
    })
  }
  return {
    state: 'ready',
    metrics,
    hiddenGroupKeys: config.hidden_group_keys,
    subgroupField,
    // Saved-view config still names legacy manual lane ordering. The custom query contract has no
    // manual mode; never emulate it by pretending the primary-only legacy order was restored.
    groupOrder: grouping.group_order === 'manual' ? 'alphabetical' : grouping.group_order,
    groupMetricKey: grouping.group_metric_key,
    showEmptyGroups: config.show_empty_groups,
  }
}

/** Resolve the portable saved Table layout into the runtime ids returned by this query. */
export function runtimeColumnLayoutFromSavedConfig(
  layout: readonly BoardViewColumn[],
  fields: readonly {
    readonly field_key: string
    readonly field_type: string
    readonly field: { readonly field_id: string }
  }[]
):
  | {
      key: string
      order: number
      widthPx: number
      pinned: BoardViewColumn['pinned']
      visible: boolean
    }[]
  | null {
  const result: {
    key: string
    order: number
    widthPx: number
    pinned: BoardViewColumn['pinned']
    visible: boolean
  }[] = []
  for (const column of layout) {
    const matches = fields.filter(
      (field) =>
        field.field_key === column.field.field_key && field.field_type === column.field.field_type
    )
    // Keep valid refs outside the active projection persisted, but omit them from this render.
    // paramsFromSavedConfig validates that saved refs remain live in the schema.
    if (matches.length === 0) continue
    if (matches.length !== 1) return null
    result.push({
      key: matches[0]!.field.field_id,
      order: column.order,
      widthPx: column.width_px,
      pinned: column.pinned,
      visible: column.visible,
    })
  }
  const configured = new Set(result.map((column) => column.key))
  let order = Math.max(-1, ...result.map((column) => column.order)) + 1
  for (const field of fields) {
    if (configured.has(field.field.field_id)) continue
    result.push({
      key: field.field.field_id,
      order: order++,
      widthPx: 240,
      pinned: 'none',
      visible: true,
    })
  }
  return result
}

/** Persist the active runtime layout under stable schema field refs, retaining other saved refs. */
export function savedColumnLayoutFromRuntime(input: {
  readonly layout: readonly {
    readonly key: string
    readonly order: number
    readonly widthPx: number
    readonly pinned: BoardViewColumn['pinned']
    readonly visible: boolean
  }[]
  readonly fields: readonly {
    readonly field_key: string
    readonly field_type: string
    readonly field: { readonly field_id: string }
  }[]
  readonly base?: readonly BoardViewColumn[]
}): BoardViewColumn[] | null {
  const byKey = new Map(input.fields.map((field) => [field.field.field_id, field]))
  const updated: BoardViewColumn[] = []
  for (const column of input.layout) {
    const field = byKey.get(column.key)
    if (!field) return null
    updated.push({
      field: {
        field_key: field.field_key,
        field_type: field.field_type as BoardViewFieldRef['field_type'],
      },
      order: column.order,
      width_px: column.widthPx,
      pinned: column.pinned,
      visible: column.visible,
    })
  }
  const activeKeys = new Set(
    updated.map((column) => `${column.field.field_key}:${column.field.field_type}`)
  )
  const retained = (input.base ?? []).filter(
    (column) => !activeKeys.has(`${column.field.field_key}:${column.field.field_type}`)
  )
  return [...updated, ...retained].map((column, order) => ({ ...column, order }))
}

/** Resolve runtime projection IDs into the stable field-key contract, never guessing a missing key. */
export function configFromPreview(input: {
  boardId: string
  entityTypeKey: string
  schema: BoardEntitySchemaResponse
  view: ViewType
  density: Density
  fields: readonly string[]
  group: string | null
  query?: BoardViewConfig['query']
  base?: BoardViewConfig
  columnLayout?: BoardViewColumn[]
  dateView?: BoardViewDateConfig
  metrics?: BoardViewConfig['metrics']
  kanban?: {
    readonly subgroup?: string | null
    readonly groupOrder?: BoardQueryGroupOrder
    readonly groupMetricKey?: string | null
    readonly showEmptyGroups?: boolean
    readonly metrics?: BoardViewConfig['metrics']
    readonly hiddenGroupKeys?: BoardViewConfig['hidden_group_keys']
  }
}): BoardViewConfig | null {
  const entry = fieldsFor(input.schema, input.entityTypeKey)
  if (!entry) return null
  const dateView = input.dateView
  if (
    (input.view === 'calendar' && dateView?.kind !== 'calendar') ||
    (input.view === 'timeline' && dateView?.kind !== 'timeline') ||
    (!['calendar', 'timeline'].includes(input.view) && dateView !== undefined)
  )
    return null
  if (
    dateView?.kind === 'calendar' &&
    !resolveDateField(input.schema, input.entityTypeKey, dateView.date_field)
  )
    return null
  if (
    dateView?.kind === 'timeline' &&
    (!resolveDateField(input.schema, input.entityTypeKey, dateView.start_field) ||
      !resolveDateField(input.schema, input.entityTypeKey, dateView.end_field))
  )
    return null
  const selected = input.fields.map((ref) => liveField(input.schema, input.entityTypeKey, ref))
  if (selected.some((field) => !field)) return null
  const fieldRefs: BoardViewFieldRef[] = []
  for (const field of selected) {
    const parsed = BoardViewFieldRefSchema.safeParse({
      field_key: field!.key,
      field_type: field!.field_type,
    })
    if (!parsed.success) return null
    fieldRefs.push(parsed.data)
  }
  const groupField = input.group ? liveField(input.schema, input.entityTypeKey, input.group) : null
  if (input.group && !groupField) return null
  const groupRef = groupField
    ? BoardViewFieldRefSchema.safeParse({
        field_key: groupField.key,
        field_type: groupField.field_type,
      })
    : null
  if (groupRef && !groupRef.success) return null
  const isDateView = input.view === 'calendar' || input.view === 'timeline'
  const dateRelationGroupRef =
    isDateView &&
    groupField?.scope === 'object' &&
    groupField.field_type === 'relation' &&
    groupRef?.success
      ? groupRef.data
      : null
  if (isDateView && input.group !== null && dateRelationGroupRef === null) return null
  const subgroupParam = input.kanban?.subgroup
  const subgroupField = subgroupParam
    ? liveField(input.schema, input.entityTypeKey, subgroupParam)
    : null
  if (subgroupParam && !subgroupField) return null
  const subgroupRef = subgroupField
    ? BoardViewFieldRefSchema.safeParse({
        field_key: subgroupField.key,
        field_type: subgroupField.field_type,
      })
    : null
  if (subgroupRef && !subgroupRef.success) return null
  const base = input.base
  const metrics = input.kanban?.metrics ?? input.metrics ?? base?.metrics ?? []
  const metricKeys = new Set(metrics.map((metric) => metric.key))
  const groupOrder = input.kanban?.groupOrder ?? base?.grouping?.group_order ?? 'alphabetical'
  const groupMetricKey =
    groupOrder === 'metric'
      ? (input.kanban?.groupMetricKey ?? base?.grouping?.group_metric_key ?? null)
      : null
  if (groupOrder === 'metric' && (!groupMetricKey || !metricKeys.has(groupMetricKey))) return null
  return {
    view_type: input.view,
    ...(dateView ? { date_view: dateView } : {}),
    schema_version: entry.entity_type.schema_version,
    config_version: 1,
    query: input.query ??
      base?.query ?? {
        scope: { board_id: input.boardId, entity_type_key: input.entityTypeKey },
        filter: null,
        sort: [],
      },
    order_mode:
      input.view === 'calendar' || input.view === 'timeline'
        ? 'sorted'
        : input.view === 'table'
          ? 'sorted'
          : (base?.order_mode ?? 'sorted'),
    grouping:
      input.view === 'kanban'
        ? groupRef?.success
          ? {
              group_by: groupRef.data,
              subgroup_by:
                subgroupParam !== undefined
                  ? subgroupRef?.success
                    ? subgroupRef.data
                    : null
                  : (base?.grouping?.subgroup_by ?? null),
              group_order: groupOrder,
              group_metric_key: groupMetricKey,
            }
          : null
        : dateRelationGroupRef
          ? {
              group_by: dateRelationGroupRef,
              subgroup_by: null,
              group_order: 'alphabetical',
              group_metric_key: null,
            }
          : null,
    visible_fields: fieldRefs,
    card_fields: input.view === 'kanban' ? fieldRefs : (base?.card_fields ?? []),
    column_layout: input.columnLayout ?? base?.column_layout ?? [],
    density: input.density,
    metrics,
    hidden_group_keys: input.kanban?.hiddenGroupKeys ?? base?.hidden_group_keys ?? [],
    show_empty_groups: input.kanban?.showEmptyGroups ?? base?.show_empty_groups ?? false,
  }
}

/** Return URL projection refs for an existing config; missing/ambiguous keys remain invalid. */
export function paramsFromSavedConfig(
  config: BoardViewConfig,
  schema: BoardEntitySchemaResponse
): { fields: string[]; group: string | null; dateView?: ResolvedBoardDateView } | null {
  const entry = fieldsFor(schema, config.query.scope.entity_type_key)
  if (!entry) return null
  const resolve = (ref: BoardViewFieldRef): string | null => {
    const matches = entry.fields.filter(
      (field) =>
        field.key === ref.field_key &&
        field.field_type === ref.field_type &&
        field.readable &&
        field.archived_at === null &&
        field.retired_in_schema_version === null
    )
    return matches.length === 1 ? `${matches[0].scope}:${matches[0].id}` : null
  }
  const fields = (config.view_type === 'kanban' ? config.card_fields : config.visible_fields).map(
    resolve
  )
  const group = config.grouping ? resolve(config.grouping.group_by) : null
  const layout = config.column_layout.map((column) => resolve(column.field))
  const dateView = config.date_view ? dateViewFromSavedConfig(config, schema) : null
  if (
    fields.some((field) => field === null) ||
    layout.some((field) => field === null) ||
    (config.grouping && group === null)
  )
    return null
  if (config.date_view && dateView === null) return null
  return { fields: fields as string[], group, ...(dateView ? { dateView } : {}) }
}
