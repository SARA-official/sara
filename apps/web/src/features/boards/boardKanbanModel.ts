import { shiftDecimal } from './boardFieldFormatting'
import type {
  BoardEntityFieldType,
  BoardEntitySchemaResponse,
  BoardFieldScope,
  BoardFieldValueInput,
  BoardQueryComputedCell,
  BoardQueryMetricDescriptor,
  BoardQueryMetricResult,
  BoardQueryMetricsSection,
  BoardQueryRuntimeFieldRef,
} from '@sara/contracts'

import type { BoardPresentationColumn, BoardPresentationRow } from './boardPresentation'
import {
  type BoardProjectionColumnOptions,
  type BoardQueryProjectedResult,
  BoardQueryProjectionAdapterError,
  projectedResultToPresentation,
} from './boardQueryProjectionAdapter'
import { boardQueryFieldParam } from './boardQueryFieldPicker'

/**
 * BRD-M07 — the pure half of the generic Kanban renderer.
 *
 * Lanes are the server's `metrics.groups`, in server order, with the server's population and
 * metric results. Cards are the projected rows, reshaped by the same projection adapter the Table
 * and List use. Nothing here counts, sums or averages loaded cards: a lane's numbers are only ever
 * the server values, and a lane with no loaded card may still have a population.
 *
 * The one thing the client does derive is which lane a loaded card sits in, because a projected
 * row does not carry its group key. It reads the grouping field's projected cell and encodes it
 * the way the compiler encodes a single-valued group key (`groupKeyExpression`): option key,
 * `'true'`/`'false'`, the plain decimal of a number, or the non-empty text of an allow-listed native
 * column. A cell it cannot encode exactly is reported as unplaced rather than guessed.
 */

/** Field types whose projected cell encodes the lane key exactly (see `laneKeyFromCell`). */
export const KANBAN_GROUPABLE_FIELD_TYPES: readonly BoardEntityFieldType[] = [
  'select',
  'status',
  'multi_select',
  'checkbox',
  'number',
]

/**
 * Native text columns Core allows grouping by, per entity type.
 *
 * TODO(BRD-M07): mirrors `BOARD_QUERY_GROUPABLE_NATIVE_TEXT_COLUMNS_V1` in Core's
 * `BoardQueryCompiler.ts` (feat/boards-metrics 2a01d21b2). Replace with a server capability or a
 * contract export once one exists; Core remains the authority and refuses anything else with
 * `grouping_invalid`.
 */
export const KANBAN_GROUPABLE_NATIVE_TEXT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  task: ['status', 'priority'],
}

export type KanbanGroupFieldUnavailableReason = 'archived' | 'unreadable' | 'ungroupable_type'

/** How the grouping field can take a move. Core repeats the check and answers 422 otherwise. */
export type KanbanGroupFieldMoveCapability = 'movable' | 'readonly' | 'multivalue'

export interface KanbanGroupFieldCandidate {
  /** `scope:field_id`, the value of the `?group=` URL param. */
  readonly param: string
  readonly scope: BoardFieldScope
  readonly fieldId: string
  readonly name: string
  readonly fieldType: BoardEntityFieldType
  /** An allow-listed native column (Task status/priority). */
  readonly isNative: boolean
  readonly nativeColumn: string | null
  /** Every option of an option-backed field, archived ones included, keyed by option key. */
  readonly optionLabels: Readonly<Record<string, string>>
  /** The option keys that are archived: such a lane still renders, marked archived. */
  readonly archivedOptionKeys: readonly string[]
  /** `explode` for a multi-valued field: a card can sit in several lanes. */
  readonly groupingMode: 'single' | 'explode'
  readonly moveCapability: KanbanGroupFieldMoveCapability
  readonly unavailable: KanbanGroupFieldUnavailableReason | null
}

function isAllowListedNative(
  entityTypeKey: string,
  isSystem: boolean,
  nativeColumn: string | null
): boolean {
  return (
    isSystem &&
    nativeColumn !== null &&
    (KANBAN_GROUPABLE_NATIVE_TEXT_COLUMNS[entityTypeKey] ?? []).includes(nativeColumn)
  )
}

/**
 * The query entity type's fields that could group a Kanban, in server order. Fields of other
 * entity types are not listed: a lane key has to come from the rows being grouped.
 */
export function kanbanGroupFieldCandidates(
  schema: BoardEntitySchemaResponse,
  queryEntityTypeKey: string
): readonly KanbanGroupFieldCandidate[] {
  const group = schema.entity_types.find((entry) => entry.entity_type.key === queryEntityTypeKey)
  if (!group) return []
  return group.fields.map((field) => {
    const isNative = isAllowListedNative(queryEntityTypeKey, field.is_system, field.native_column)
    const typeGroupable = isNative || KANBAN_GROUPABLE_FIELD_TYPES.includes(field.field_type)
    const unavailable: KanbanGroupFieldUnavailableReason | null =
      field.archived_at !== null || field.retired_in_schema_version !== null
        ? 'archived'
        : !field.readable
          ? 'unreadable'
          : !typeGroupable
            ? 'ungroupable_type'
            : null
    return {
      param: boardQueryFieldParam(field.scope, field.id),
      scope: field.scope,
      fieldId: field.id,
      name: field.name,
      fieldType: field.field_type,
      isNative,
      nativeColumn: field.native_column,
      optionLabels: Object.fromEntries(field.options.map((option) => [option.key, option.label])),
      archivedOptionKeys: field.options
        .filter((option) => option.archived_at !== null)
        .map((option) => option.key),
      groupingMode: field.field_type === 'multi_select' ? 'explode' : 'single',
      // A native column is written through its own service (Task status), not the field's
      // `writable` flag, which is false for every native field.
      moveCapability:
        field.field_type === 'multi_select'
          ? 'multivalue'
          : isNative || field.writable
            ? 'movable'
            : 'readonly',
      unavailable,
    }
  })
}

/** The default Tasks grouping: native status when the schema lists it as groupable. */
export function defaultKanbanGroupField(
  candidates: readonly KanbanGroupFieldCandidate[]
): KanbanGroupFieldCandidate | null {
  return (
    candidates.find(
      (candidate) =>
        candidate.isNative && candidate.nativeColumn === 'status' && candidate.unavailable === null
    ) ??
    /* A custom record type groups by its status field first (Lead: Neu, Kontaktiert, ...). */
    candidates.find(
      (candidate) =>
        !candidate.isNative &&
        candidate.unavailable === null &&
        candidate.name.trim().toLowerCase() === 'status'
    ) ??
    candidates.find((candidate) => candidate.unavailable === null) ??
    null
  )
}

/**
 * The field a card shows as its title when the URL chose no card fields: the entity type's
 * declared title field, else its native `title` column, when readable and not archived.
 */
export function defaultKanbanCardField(
  schema: BoardEntitySchemaResponse,
  queryEntityTypeKey: string
): BoardQueryRuntimeFieldRef | null {
  const group = schema.entity_types.find((entry) => entry.entity_type.key === queryEntityTypeKey)
  if (!group) return null
  const usable = group.fields.filter(
    (field) =>
      field.readable && field.archived_at === null && field.retired_in_schema_version === null
  )
  const title =
    usable.find((field) => field.id === group.entity_type.title_field_id) ??
    usable.find((field) => field.is_system && field.native_column === 'title')
  return title ? { scope: title.scope, field_id: title.id } : null
}

/** Parse one `scope:field_id` param into a runtime ref, or `null` when it is not one. */
export function runtimeFieldRefFromParam(param: string): BoardQueryRuntimeFieldRef | null {
  const separator = param.indexOf(':')
  if (separator < 0) return null
  const scope = param.slice(0, separator)
  const fieldId = param.slice(separator + 1)
  if (scope !== 'object' && scope !== 'board_membership') return null
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fieldId)) return null
  return { scope, field_id: fieldId }
}

export type KanbanLaneKeyResult =
  | { readonly state: 'placed'; readonly key: string | null }
  | { readonly state: 'unplaceable' }

const PLAIN_DECIMAL = /^-?(0|[1-9]\d*)(\.\d*[1-9])?$/

/**
 * Encode a projected grouping cell as the compiler's group key. `null` is the labelled empty
 * bucket. Anything that cannot be encoded exactly (an exponent-notation number, a value member the
 * type does not name) is `unplaceable` instead of being put in a wrong lane.
 */
export function laneKeyFromCell(
  fieldType: BoardEntityFieldType,
  cell: BoardFieldValueInput | BoardQueryComputedCell | null | undefined
): KanbanLaneKeyResult {
  if (cell === null || cell === undefined) return { state: 'placed', key: null }
  if ('state' in cell) return { state: 'unplaceable' }
  switch (fieldType) {
    case 'select':
    case 'status': {
      const key = cell.option_key
      if (key === null || key === undefined) return { state: 'placed', key: null }
      return typeof key === 'string' && key.length > 0
        ? { state: 'placed', key }
        : { state: 'unplaceable' }
    }
    case 'checkbox': {
      const value = cell.boolean
      if (value === null || value === undefined) return { state: 'placed', key: null }
      return typeof value === 'boolean'
        ? { state: 'placed', key: value ? 'true' : 'false' }
        : { state: 'unplaceable' }
    }
    case 'number': {
      const value = cell.number
      if (value === null || value === undefined) return { state: 'placed', key: null }
      if (typeof value !== 'number' || !Number.isFinite(value)) return { state: 'unplaceable' }
      const text = Object.is(value, -0) ? '0' : String(value)
      return PLAIN_DECIMAL.test(text) ? { state: 'placed', key: text } : { state: 'unplaceable' }
    }
    case 'text': {
      const value = cell.text
      if (value === null || value === undefined || value === '') {
        return { state: 'placed', key: null }
      }
      return typeof value === 'string' ? { state: 'placed', key: value } : { state: 'unplaceable' }
    }
    default:
      return { state: 'unplaceable' }
  }
}

export type KanbanLaneKeysResult =
  | { readonly state: 'placed'; readonly keys: readonly (string | null)[] }
  | { readonly state: 'unplaceable' }

/**
 * The lanes a card sits in. Single-valued types have one key; `multi_select` (grouped with
 * `explode`) has one lane per option key, and both `null` and `[]` mean the no-value lane.
 */
export function laneKeysFromCell(
  fieldType: BoardEntityFieldType,
  cell: BoardFieldValueInput | BoardQueryComputedCell | null | undefined
): KanbanLaneKeysResult {
  if (fieldType !== 'multi_select') {
    const single = laneKeyFromCell(fieldType, cell)
    return single.state === 'placed' ? { state: 'placed', keys: [single.key] } : single
  }
  if (cell === null || cell === undefined) return { state: 'placed', keys: [null] }
  if ('state' in cell) return { state: 'unplaceable' }
  const keys = cell.option_keys
  if (keys === null || keys === undefined) return { state: 'placed', keys: [null] }
  if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string' && key.length > 0)) {
    return { state: 'unplaceable' }
  }
  return { state: 'placed', keys: keys.length === 0 ? [null] : [...new Set(keys)] }
}

export interface KanbanCard {
  readonly objectRefId: string
  readonly laneKey: string | null
  readonly row: BoardPresentationRow
}

export interface KanbanLane {
  readonly key: string | null
  /** Server `population_count` (a decimal string). Never derived from loaded cards. */
  readonly populationCount: string
  readonly results: readonly BoardQueryMetricResult[]
  readonly cards: readonly KanbanCard[]
  /** A move touched this lane and its server values have not been re-read yet. */
  readonly metricsStale: boolean
  readonly subgroups?: readonly KanbanSubgroupLane[]
}

export interface KanbanSubgroupLane {
  readonly key: string | null
  readonly populationCount: string
  readonly results: readonly BoardQueryMetricResult[]
  readonly cards: readonly KanbanCard[]
}

export interface KanbanGrouping {
  readonly field: BoardQueryRuntimeFieldRef
  readonly fieldKey: string
  readonly fieldType: BoardEntityFieldType
  readonly name: string
  readonly mode: 'single' | 'explode'
  readonly subgroup?: {
    readonly field: BoardQueryRuntimeFieldRef
    readonly fieldKey: string
    readonly fieldType: BoardEntityFieldType
    readonly name: string
  }
}

export interface KanbanModel {
  readonly grouping: KanbanGrouping
  /** Card fields: the projected columns without the grouping field, which the lane states. */
  readonly columns: readonly BoardPresentationColumn[]
  readonly lanes: readonly KanbanLane[]
  readonly descriptors: readonly BoardQueryMetricDescriptor[]
  readonly global: BoardQueryMetricsSection['global']
  readonly sectionState: BoardQueryMetricsSection['state']
  readonly groupTotal: string | null
  readonly hiddenGroupCount: string | null
  readonly groupsHasMore: boolean
  readonly groupsAreAdditive: boolean
  /**
   * Loaded cards shown in no lane: the grouping cell could not be encoded, or every lane is listed
   * and none is hidden yet the card's key matches none of them.
   */
  readonly unplacedObjectRefIds: readonly string[]
}

export type KanbanModelErrorCode =
  | 'metrics_missing'
  | 'grouping_missing'
  | 'grouping_mismatch'
  | 'grouping_not_projected'
  | 'page_fields_mismatch'

export class KanbanModelError extends Error {
  constructor(
    readonly code: KanbanModelErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'KanbanModelError'
  }
}

function sameRef(left: BoardQueryRuntimeFieldRef, right: BoardQueryRuntimeFieldRef): boolean {
  return left.scope === right.scope && left.field_id === right.field_id
}

/**
 * Join loaded row pages of one query. Every page must echo the same fields; the metrics of the
 * newest page win (each response computes them over the full set in its own snapshot).
 */
export function mergeProjectedPages(
  pages: readonly BoardQueryProjectedResult[]
): BoardQueryProjectedResult {
  const [first, ...rest] = pages
  if (!first) throw new KanbanModelError('page_fields_mismatch', 'No page was loaded.')
  const fieldIdentity = (page: BoardQueryProjectedResult) =>
    page.fields.map((field) => `${field.field.scope}:${field.field.field_id}`).join(',')
  const identity = fieldIdentity(first)
  const seen = new Set<string>()
  const rows: BoardQueryProjectedResult['rows'] = []
  for (const page of pages) {
    if (fieldIdentity(page) !== identity) {
      throw new KanbanModelError(
        'page_fields_mismatch',
        'A later page echoed a different field set than the first page.'
      )
    }
    for (const row of page.rows) {
      if (seen.has(row.object_ref_id)) continue
      seen.add(row.object_ref_id)
      rows.push(row)
    }
  }
  const newest = rest.length > 0 ? rest[rest.length - 1]! : first
  return { ...newest, fields: first.fields, rows }
}

/**
 * Build the Kanban from one projected response (or merged pages). Fails closed with
 * `KanbanModelError` when the response does not carry the grouping it was asked for, and lets the
 * adapter's `BoardQueryProjectionAdapterError` through for a card field it cannot display.
 */
export function buildKanbanModel(
  response: BoardQueryProjectedResult,
  requestedGrouping: BoardQueryRuntimeFieldRef,
  options: BoardProjectionColumnOptions = {},
  requestedSubgroup?: BoardQueryRuntimeFieldRef
): KanbanModel {
  const metrics = response.metrics
  if (!metrics) {
    throw new KanbanModelError('metrics_missing', 'The response carries no metrics section.')
  }
  if (!metrics.grouping) {
    throw new KanbanModelError('grouping_missing', 'The metrics section carries no grouping.')
  }
  if (!sameRef(metrics.grouping.field, requestedGrouping)) {
    throw new KanbanModelError(
      'grouping_mismatch',
      'The response is grouped by a different field than the one requested.'
    )
  }
  const groupingFieldId = requestedGrouping.field_id
  const subgroupDisclosure = metrics.grouping.subgroup
  if (requestedSubgroup && !subgroupDisclosure) {
    throw new KanbanModelError('grouping_missing', 'The metrics section carries no subgroup.')
  }
  if (
    subgroupDisclosure &&
    (!requestedSubgroup || !sameRef(subgroupDisclosure.field, requestedSubgroup))
  ) {
    throw new KanbanModelError('grouping_mismatch', 'The response uses a different subgroup field.')
  }
  const subgroupFieldId = requestedSubgroup?.field_id ?? null
  if (
    requestedSubgroup &&
    !response.fields.some((field) => sameRef(field.field, requestedSubgroup))
  ) {
    throw new KanbanModelError('grouping_not_projected', 'The subgroup field is not projected.')
  }
  const groupingEcho = response.fields.find((field) => sameRef(field.field, requestedGrouping))
  if (!groupingEcho) {
    throw new KanbanModelError(
      'grouping_not_projected',
      'The grouping field is not among the projected fields, so cards cannot be placed in lanes.'
    )
  }

  // The grouping field is stated by the lane; the card shows the remaining fields.
  const cardResponse: BoardQueryProjectedResult = {
    ...response,
    fields: response.fields.filter(
      (field) =>
        !sameRef(field.field, requestedGrouping) &&
        (!requestedSubgroup || !sameRef(field.field, requestedSubgroup))
    ),
    rows: response.rows.map((row) => {
      const cells = Object.fromEntries(
        Object.entries(row.cells).filter(
          ([fieldId]) => fieldId !== groupingFieldId && fieldId !== subgroupFieldId
        )
      )
      return { ...row, cells }
    }),
  }
  const presentation = projectedResultToPresentation(cardResponse, options)

  const laneKeys = new Map<string, readonly (string | null)[]>()
  const subgroupKeys = new Map<string, string | null>()
  const unplaced: string[] = []
  for (const row of response.rows) {
    const placed = laneKeysFromCell(metrics.grouping.field_type, row.cells[groupingFieldId])
    if (placed.state === 'placed') laneKeys.set(row.object_ref_id, placed.keys)
    else unplaced.push(row.object_ref_id)
    if (requestedSubgroup) {
      const child = laneKeyFromCell(subgroupDisclosure!.field_type, row.cells[subgroupFieldId!])
      if (child.state === 'placed') subgroupKeys.set(row.object_ref_id, child.key)
      else unplaced.push(row.object_ref_id)
    }
  }

  // When every group is listed and none is hidden, a loaded card whose keys name no lane has no
  // legitimate place to be: report it instead of letting it vanish.
  const allLanesListed = !metrics.groups_has_more && metrics.hidden_group_count === '0'
  const listedKeys = new Set(metrics.groups.map((entry) => entry.key))
  if (allLanesListed) {
    for (const [objectRefId, keys] of laneKeys) {
      if (!keys.some((key) => listedKeys.has(key))) {
        laneKeys.delete(objectRefId)
        unplaced.push(objectRefId)
      }
    }
  }

  // An exploded (multi-valued) grouping puts one card in every lane it names.
  const cardsByLane = new Map<string | null, KanbanCard[]>()
  const cardsBySubgroup = new Map<string | null, Map<string | null, KanbanCard[]>>()
  for (const row of presentation.rows) {
    for (const laneKey of laneKeys.get(row.object_ref_id) ?? []) {
      if (!requestedSubgroup) {
        const list = cardsByLane.get(laneKey) ?? []
        list.push({ objectRefId: row.object_ref_id, laneKey, row })
        cardsByLane.set(laneKey, list)
      }
    }
    if (requestedSubgroup && laneKeys.has(row.object_ref_id)) {
      const subgroupKey = subgroupKeys.get(row.object_ref_id) ?? null
      for (const primaryKey of laneKeys.get(row.object_ref_id) ?? []) {
        const byKey = cardsBySubgroup.get(primaryKey) ?? new Map<string | null, KanbanCard[]>()
        const list = byKey.get(subgroupKey) ?? []
        list.push({ objectRefId: row.object_ref_id, laneKey: subgroupKey, row })
        byKey.set(subgroupKey, list)
        cardsBySubgroup.set(primaryKey, byKey)
      }
    }
  }

  return {
    grouping: {
      field: metrics.grouping.field,
      fieldKey: metrics.grouping.field_key,
      fieldType: metrics.grouping.field_type,
      name: metrics.grouping.name,
      mode: metrics.grouping.mode,
      ...(subgroupDisclosure
        ? {
            subgroup: {
              field: subgroupDisclosure.field,
              fieldKey: subgroupDisclosure.field_key,
              fieldType: subgroupDisclosure.field_type,
              name: subgroupDisclosure.name,
            },
          }
        : {}),
    },
    columns: presentation.columns,
    lanes: metrics.groups.map((group) => ({
      key: group.key,
      populationCount: group.population_count,
      results: group.results,
      cards: cardsByLane.get(group.key) ?? [],
      metricsStale: false,
      ...(group.subgroups
        ? {
            subgroups: group.subgroups.map((subgroup) => ({
              key: subgroup.key,
              populationCount: subgroup.population_count,
              results: subgroup.results,
              cards: cardsBySubgroup.get(group.key)?.get(subgroup.key) ?? [],
            })),
          }
        : {}),
    })),
    descriptors: metrics.descriptors,
    global: metrics.global,
    sectionState: metrics.state,
    groupTotal: metrics.group_total,
    hiddenGroupCount: metrics.hidden_group_count,
    groupsHasMore: metrics.groups_has_more,
    groupsAreAdditive: metrics.groups_are_additive,
    unplacedObjectRefIds: unplaced,
  }
}

export function isKanbanBuildError(
  error: unknown
): error is KanbanModelError | BoardQueryProjectionAdapterError {
  return error instanceof KanbanModelError || error instanceof BoardQueryProjectionAdapterError
}

/** An optimistic placement: the card is shown in `laneKey`, before `beforeObjectRefId` if loaded. */
export interface KanbanPlacement {
  readonly laneKey: string | null
  readonly beforeObjectRefId: string | null
}

/**
 * Show optimistic placements over the server model. Only cards move; every lane a placement
 * touches keeps its server numbers but is marked `metricsStale` until the next read.
 */
export function applyKanbanPlacements(
  model: KanbanModel,
  placements: ReadonlyMap<string, KanbanPlacement>
): KanbanModel {
  if (placements.size === 0) return model
  const moved = new Map<string, KanbanCard>()
  const touched = new Set<string | null>()
  for (const lane of model.lanes) {
    for (const card of lane.cards) {
      const placement = placements.get(card.objectRefId)
      if (placement) {
        moved.set(card.objectRefId, { ...card, laneKey: placement.laneKey })
        touched.add(lane.key)
        touched.add(placement.laneKey)
      }
    }
  }
  if (moved.size === 0) return model

  const lanes = model.lanes.map((lane) => {
    const cards = lane.cards.filter((card) => !moved.has(card.objectRefId))
    for (const card of moved.values()) {
      if (card.laneKey !== lane.key) continue
      const placement = placements.get(card.objectRefId)!
      const anchorIndex =
        placement.beforeObjectRefId === null
          ? -1
          : cards.findIndex((candidate) => candidate.objectRefId === placement.beforeObjectRefId)
      if (anchorIndex < 0) cards.push(card)
      else cards.splice(anchorIndex, 0, card)
    }
    return touched.has(lane.key) ? { ...lane, cards, metricsStale: true } : { ...lane, cards }
  })
  return { ...model, lanes }
}

// ---------------------------------------------------------------------------------------------
// Metric display — formatting only, never arithmetic over cards
// ---------------------------------------------------------------------------------------------

export type KanbanMetricDisplayState = 'complete' | 'stale' | 'unavailable'

export interface KanbanMetricDisplay {
  readonly key: string
  readonly label: string
  readonly state: KanbanMetricDisplayState
  /** Locale-formatted server value; `null` when the server value is empty. */
  readonly displayValue: string | null
  readonly explanation: string | null
}

export interface KanbanMetricFormatters {
  readonly locale: string
  readonly formatDate: (value: string, kind: 'date' | 'datetime') => string
  readonly label: (descriptor: BoardQueryMetricDescriptor) => string
  readonly explanation: (result: BoardQueryMetricResult) => string | null
}

/** Move the decimal point of an exact decimal string `digits` places to the left. */
export { shiftDecimal } from './boardFieldFormatting'

/** Largest magnitude whose integer part a double represents exactly. */
const SAFE_DISPLAY_DIGITS = 15

function safeNumber(value: string): number | null {
  const whole = value.replace(/^-/, '').split('.')[0] ?? ''
  if (whole.length > SAFE_DISPLAY_DIGITS) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Format one complete server value for display. Numbers beyond a double's exact range are shown
 * as the server's exact string rather than rounded.
 */
export function formatKanbanMetricValue(
  value: string,
  descriptor: BoardQueryMetricDescriptor,
  formatters: Pick<KanbanMetricFormatters, 'locale' | 'formatDate'>
): string {
  const { locale } = formatters
  switch (descriptor.value_kind) {
    case 'count': {
      const parsed = safeNumber(value)
      return parsed === null ? value : new Intl.NumberFormat(locale).format(parsed)
    }
    case 'date':
    case 'datetime':
      return formatters.formatDate(value, descriptor.value_kind)
    case 'decimal': {
      const unit = descriptor.unit
      if (unit?.kind === 'minor_units') {
        const parsed = safeNumber(shiftDecimal(value, unit.scale))
        return parsed === null
          ? `${shiftDecimal(value, unit.scale)} ${unit.currency}`
          : new Intl.NumberFormat(locale, {
              style: 'currency',
              currency: unit.currency,
              minimumFractionDigits: unit.scale,
              maximumFractionDigits: Math.max(unit.scale, 4),
            }).format(parsed)
      }
      if (unit?.kind === 'basis_points') {
        const parsed = safeNumber(shiftDecimal(value, 4))
        return parsed === null
          ? value
          : new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 4 }).format(
              parsed
            )
      }
      const parsed = safeNumber(value)
      return parsed === null
        ? value
        : new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(parsed)
    }
  }
}

/**
 * Pair each descriptor with the population's result by key. A descriptor without a result is shown
 * as unavailable, never as zero.
 */
export function kanbanMetricDisplays(
  descriptors: readonly BoardQueryMetricDescriptor[],
  results: readonly BoardQueryMetricResult[],
  stale: boolean,
  formatters: KanbanMetricFormatters
): readonly KanbanMetricDisplay[] {
  return descriptors.map((descriptor) => {
    const result = results.find((candidate) => candidate.key === descriptor.key)
    const label = formatters.label(descriptor)
    if (!result || result.state === 'unavailable') {
      return {
        key: descriptor.key,
        label,
        state: 'unavailable',
        displayValue: null,
        explanation: result ? formatters.explanation(result) : null,
      }
    }
    return {
      key: descriptor.key,
      label,
      state: stale ? 'stale' : 'complete',
      displayValue:
        result.value === null
          ? null
          : formatKanbanMetricValue(result.value, descriptor, formatters),
      explanation: formatters.explanation(result),
    }
  })
}
