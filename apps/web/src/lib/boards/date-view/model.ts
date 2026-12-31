import type {
  BoardFieldValueInput,
  BoardQuery,
  BoardQueryFilter,
  BoardQueryMetric,
  BoardQueryProjectedRow,
  BoardQueryResultResponse,
  BoardQueryRuntimeFieldRef,
  BoardViewQuery,
} from '@sara/contracts'
import type { BoardCellWriteToken } from '@/lib/api/board-cell-write'
import { writeBoardCell, writeBoardCellBatch } from '@/lib/api/board-cell-write'
import {
  addCivilDays,
  instantCivilDate,
  isCivilDate,
  isTimeZone,
  moveInstantToCivilDay,
  zonedDayStartUtc,
} from './dateMath'

type BoardQueryProjectedResultResponse = Extract<
  BoardQueryResultResponse,
  { row_mode: 'projected' }
>

export interface BoardDateField {
  readonly field: BoardQueryRuntimeFieldRef
  readonly fieldKey: string
  readonly fieldType: 'date' | 'datetime'
  readonly name: string
  readonly writable?: boolean
  readonly required?: boolean
}

export interface BoardDateWindow {
  readonly start: string
  readonly endExclusive: string
}

export interface BoardDateViewItem {
  readonly objectRefId: string
  readonly boardMembershipId?: string
  readonly recordId: string
  /** `null` is an explicitly unscheduled date, never a query error. */
  readonly day: string | null
  /** Timeline's inclusive last occupied day; `null` for unscheduled rows. */
  readonly endDay?: string | null
  /** Whether an end value was actually stored (a point event has no stored end). */
  readonly endPresent?: boolean
  readonly title: string
  /** The stored instant, retained so a date drag preserves wall-clock time. */
  readonly instant: string | null
  /** Missing means Core did not provide a cell token; null means the cell was observed empty. */
  readonly cellToken?: BoardCellWriteToken | null
  /** Missing means Core did not provide a token map for the selected end field. */
  readonly endCellToken?: BoardCellWriteToken | null
  readonly endInstant?: string | null
  /** Semantic related-record group keys; null is the Unassigned group. */
  readonly relationGroupKeys?: readonly (string | null)[]
}

function sameRef(a: BoardQueryRuntimeFieldRef, b: BoardQueryRuntimeFieldRef): boolean {
  return a.scope === b.scope && a.field_id === b.field_id
}

function dateBoundary(field: BoardDateField, day: string, timeZone: string): string {
  return field.fieldType === 'date' ? day : zonedDayStartUtc(day, timeZone)
}

function condition(
  field: BoardDateField,
  operator: 'before' | 'on_or_after' | 'is_empty',
  value?: string
): BoardQueryFilter {
  if (operator === 'is_empty') {
    return {
      kind: 'condition',
      field_key: field.fieldKey,
      field_type: field.fieldType,
      operator,
    }
  }
  if (value === undefined) throw new Error('A date boundary is required for this operator.')
  return {
    kind: 'condition',
    field_key: field.fieldKey,
    field_type: field.fieldType,
    operator,
    value,
  }
}

function group(operator: 'and' | 'or', filters: BoardQueryFilter[]): BoardQueryFilter {
  return { kind: 'group', operator, filters }
}

function scopedFilter(
  savedFilter: BoardViewQuery['filter'] | undefined,
  dateFilter: BoardQueryFilter
): BoardQueryFilter {
  return savedFilter ? group('and', [savedFilter, dateFilter]) : dateFilter
}

function queryMetrics(
  metrics: readonly BoardQueryMetric[] = [],
  inRangeFilter: BoardQueryFilter
): BoardQueryMetric[] {
  return [
    { key: 'date_view_total', operation: 'count_all', field: null, filter: inRangeFilter },
    ...metrics.filter((metric) => metric.key !== 'date_view_total'),
  ]
}

function projectionFields(
  fields: readonly (BoardQueryRuntimeFieldRef | null | undefined)[]
): BoardQueryRuntimeFieldRef[] {
  const unique: BoardQueryRuntimeFieldRef[] = []
  for (const field of fields) {
    if (field && !unique.some((candidate) => sameRef(candidate, field))) unique.push(field)
  }
  return unique
}

/** A Board Calendar is one authorized Board Query with a half-open window and unscheduled rows. */
export function buildBoardDateQuery(input: {
  readonly boardId: string
  readonly entityTypeKey: string
  readonly field: BoardDateField
  readonly titleField?: BoardQueryRuntimeFieldRef | null
  readonly window: BoardDateWindow
  readonly timeZone: string
  readonly savedQuery?: BoardViewQuery
  readonly metrics?: readonly BoardQueryMetric[]
  readonly relationGrouping?: BoardQueryRuntimeFieldRef | null
}): BoardQuery {
  if (!isCivilDate(input.window.start) || !isCivilDate(input.window.endExclusive)) {
    throw new RangeError('Date view window must use valid YYYY-MM-DD days.')
  }
  if (input.window.start >= input.window.endExclusive) {
    throw new RangeError('Date view window must be increasing.')
  }
  if (!isTimeZone(input.timeZone)) throw new RangeError('Date view timezone is invalid.')
  if (
    input.savedQuery &&
    (input.savedQuery.scope.board_id !== input.boardId ||
      input.savedQuery.scope.entity_type_key !== input.entityTypeKey)
  ) {
    throw new RangeError('Saved query scope does not match this Board.')
  }

  const inRange = condition(
    input.field,
    'on_or_after',
    dateBoundary(input.field, input.window.start, input.timeZone)
  )
  const inWindow = group('and', [
    inRange,
    condition(
      input.field,
      'before',
      dateBoundary(input.field, input.window.endExclusive, input.timeZone)
    ),
  ])
  const filter = scopedFilter(
    input.savedQuery?.filter,
    group('or', [inWindow, condition(input.field, 'is_empty')])
  )
  return {
    scope: { board_id: input.boardId, entity_type_key: input.entityTypeKey },
    filter,
    sort: [
      {
        field_key: input.field.fieldKey,
        field_type: input.field.fieldType,
        direction: 'asc',
        nulls: 'last',
      },
    ],
    projection: {
      row_mode: 'projected',
      fields: projectionFields([input.field.field, input.titleField]),
      include_membership: true,
      ...(input.relationGrouping ? { relation_grouping: input.relationGrouping } : {}),
    },
    // The row filter also keeps empty dates visible, but the range KPI must not count them.
    metrics: queryMetrics(input.metrics, inRange),
  }
}

/** Timeline rows overlap a half-open date window; empty starts remain in an unscheduled bucket. */
export function buildBoardTimelineQuery(input: {
  readonly boardId: string
  readonly entityTypeKey: string
  readonly startField: BoardDateField
  readonly endField: BoardDateField
  readonly titleField?: BoardQueryRuntimeFieldRef | null
  readonly window: BoardDateWindow
  readonly timeZone: string
  readonly savedQuery?: BoardViewQuery
  readonly metrics?: readonly BoardQueryMetric[]
  readonly relationGrouping?: BoardQueryRuntimeFieldRef | null
}): BoardQuery {
  if (!isCivilDate(input.window.start) || !isCivilDate(input.window.endExclusive)) {
    throw new RangeError('Timeline range must use valid YYYY-MM-DD days.')
  }
  if (input.window.start >= input.window.endExclusive) {
    throw new RangeError('Timeline range must be increasing.')
  }
  if (!isTimeZone(input.timeZone)) throw new RangeError('Timeline timezone is invalid.')
  if (
    input.savedQuery &&
    (input.savedQuery.scope.board_id !== input.boardId ||
      input.savedQuery.scope.entity_type_key !== input.entityTypeKey)
  ) {
    throw new RangeError('Saved query scope does not match this Board.')
  }

  const startOfWindow = dateBoundary(input.startField, input.window.start, input.timeZone)
  const endOfWindow = dateBoundary(input.startField, input.window.endExclusive, input.timeZone)
  const endAtWindowStart = dateBoundary(input.endField, input.window.start, input.timeZone)
  const startsBeforeWindowEnd = condition(input.startField, 'before', endOfWindow)
  const overlaps = group('and', [
    startsBeforeWindowEnd,
    group('or', [
      condition(input.endField, 'on_or_after', endAtWindowStart),
      group('and', [
        condition(input.startField, 'on_or_after', startOfWindow),
        condition(input.endField, 'is_empty'),
      ]),
    ]),
  ])
  const filter = scopedFilter(
    input.savedQuery?.filter,
    group('or', [overlaps, condition(input.startField, 'is_empty')])
  )
  return {
    scope: { board_id: input.boardId, entity_type_key: input.entityTypeKey },
    filter,
    sort: [
      {
        field_key: input.startField.fieldKey,
        field_type: input.startField.fieldType,
        direction: 'asc',
        nulls: 'last',
      },
    ],
    projection: {
      row_mode: 'projected',
      fields: projectionFields([input.startField.field, input.endField.field, input.titleField]),
      include_membership: true,
      ...(input.relationGrouping ? { relation_grouping: input.relationGrouping } : {}),
    },
    // Empty starts stay visible in the page but are not records scheduled in this range.
    metrics: queryMetrics(input.metrics, startsBeforeWindowEnd),
  }
}

function dateValueFor(field: BoardDateField, row: BoardQueryProjectedRow): string | null {
  const value = row.cells[field.field.field_id]
  if (value === undefined) throw new Error('The Board query did not return a selected date field.')
  if (value === null) return null
  const raw = field.fieldType === 'date' ? value.date : value.datetime
  if (typeof raw !== 'string') throw new Error('A Board date row has no valid date value.')
  return raw
}

function titleFor(
  row: BoardQueryProjectedRow,
  titleField: BoardQueryRuntimeFieldRef | null | undefined,
  echoedFields: BoardQueryProjectedResultResponse['fields']
): string {
  if (!titleField) return 'Untitled record'
  const echoedTitle = echoedFields.find((entry) => sameRef(entry.field, titleField))
  if (!echoedTitle) throw new Error('The Board query did not echo the title field.')
  const title = row.cells[echoedTitle.field.field_id]?.text
  return typeof title === 'string' && title.trim() ? title : 'Untitled record'
}

function dateViewItem(input: {
  readonly row: BoardQueryProjectedRow
  readonly day: string | null
  readonly endDay?: string | null
  readonly instant: string | null
  readonly title: string
  readonly field: BoardDateField
  readonly endField?: BoardDateField
  readonly endPresent?: boolean
  readonly endInstant?: string | null
}): BoardDateViewItem {
  const tokens = input.row.cell_tokens
  return {
    objectRefId: input.row.object_ref_id,
    recordId: input.row.record_id,
    ...(input.row.board_membership_id ? { boardMembershipId: input.row.board_membership_id } : {}),
    day: input.day,
    ...(input.endDay !== undefined ? { endDay: input.endDay } : {}),
    ...(input.endPresent !== undefined ? { endPresent: input.endPresent } : {}),
    title: input.title,
    instant: input.instant,
    ...(input.row.relation_group_keys === undefined
      ? {}
      : { relationGroupKeys: input.row.relation_group_keys }),
    ...(input.endInstant !== undefined ? { endInstant: input.endInstant } : {}),
    ...(tokens && input.field.field.field_id in tokens
      ? { cellToken: tokens[input.field.field.field_id] }
      : {}),
    ...(input.endField && tokens && input.endField.field.field_id in tokens
      ? { endCellToken: tokens[input.endField.field.field_id] }
      : {}),
  }
}

/** Decode only fields echoed by the same authorized projected response. */
export function dateViewItemsFromResult(
  data: BoardQueryProjectedResultResponse,
  field: BoardDateField,
  titleField: BoardQueryRuntimeFieldRef | null | undefined,
  timeZone: string,
  relationGrouping?: BoardQueryRuntimeFieldRef | null
): BoardDateViewItem[] {
  assertRelationGrouping(data, relationGrouping)
  const echoedDate = data.fields.find((entry) => sameRef(entry.field, field.field))
  if (
    !echoedDate ||
    echoedDate.field_key !== field.fieldKey ||
    echoedDate.field_type !== field.fieldType
  ) {
    throw new Error('The Board query did not echo the selected date field.')
  }
  const seen = new Set<string>()
  return data.rows.map((row) => {
    if (relationGrouping && row.relation_group_keys === undefined) {
      throw new Error('The Board query did not return relation groups for a date row.')
    }
    if (seen.has(row.object_ref_id)) throw new Error('The Board query repeated an object.')
    seen.add(row.object_ref_id)
    const raw = dateValueFor(field, row)
    const day =
      raw === null ? null : field.fieldType === 'date' ? raw : instantCivilDate(raw, timeZone)
    if (day !== null && !isCivilDate(day))
      throw new Error('The Board query returned an invalid date.')
    return dateViewItem({
      row,
      day,
      title: titleFor(row, titleField, data.fields),
      instant: field.fieldType === 'datetime' ? raw : null,
      field,
    })
  })
}

/** Decode start/end ranges; an absent start is an unscheduled row and an absent end is a point. */
export function timelineItemsFromResult(
  data: BoardQueryProjectedResultResponse,
  startField: BoardDateField,
  endField: BoardDateField,
  titleField: BoardQueryRuntimeFieldRef | null | undefined,
  timeZone: string,
  relationGrouping?: BoardQueryRuntimeFieldRef | null
): BoardDateViewItem[] {
  assertRelationGrouping(data, relationGrouping)
  for (const field of [startField, endField]) {
    const echoed = data.fields.find((entry) => sameRef(entry.field, field.field))
    if (!echoed || echoed.field_key !== field.fieldKey || echoed.field_type !== field.fieldType) {
      throw new Error('The Board query did not echo a selected timeline field.')
    }
  }
  const seen = new Set<string>()
  return data.rows.map((row) => {
    if (relationGrouping && row.relation_group_keys === undefined) {
      throw new Error('The Board query did not return relation groups for a timeline row.')
    }
    if (seen.has(row.object_ref_id)) throw new Error('The Board query repeated an object.')
    seen.add(row.object_ref_id)
    const rawStart = dateValueFor(startField, row)
    const rawEnd = dateValueFor(endField, row)
    const day =
      rawStart === null
        ? null
        : startField.fieldType === 'date'
          ? rawStart
          : instantCivilDate(rawStart, timeZone)
    const endDay =
      day === null
        ? null
        : rawEnd === null
          ? day
          : endField.fieldType === 'date'
            ? rawEnd
            : instantCivilDate(rawEnd, timeZone)
    if ((day !== null && !isCivilDate(day)) || (endDay !== null && !isCivilDate(endDay))) {
      throw new Error('The Board query returned an invalid timeline date.')
    }
    if (day !== null && endDay !== null && endDay < day) {
      throw new Error('A timeline row ends before it starts.')
    }
    return dateViewItem({
      row,
      day,
      endDay,
      endPresent: rawEnd !== null,
      title: titleFor(row, titleField, data.fields),
      instant: startField.fieldType === 'datetime' ? rawStart : null,
      endInstant: endField.fieldType === 'datetime' ? rawEnd : null,
      field: startField,
      endField,
    })
  })
}

function assertRelationGrouping(
  data: BoardQueryProjectedResultResponse,
  requested: BoardQueryRuntimeFieldRef | null | undefined
): void {
  if (!requested) return
  const response = data.relation_grouping
  if (
    !response ||
    response.field.scope !== requested.scope ||
    response.field.field_id !== requested.field_id
  ) {
    throw new Error('The Board query did not return the requested relation grouping.')
  }
  const allowedKeys = new Set(response.groups.map((group) => group.key))
  for (const row of data.rows) {
    if (
      row.relation_group_keys === undefined ||
      row.relation_group_keys.length === 0 ||
      row.relation_group_keys.some((key) => !allowedKeys.has(key))
    ) {
      throw new Error('The Board query returned invalid relation group membership.')
    }
  }
}

/** A configured metric's global aggregate, never a count of the current 100-row page. */
export function serverDateViewTotal(data: BoardQueryProjectedResultResponse): string | null {
  const result = data.metrics?.global.results.find((entry) => entry.key === 'date_view_total')
  return result?.state === 'complete' ? result.value : null
}

/** Move one writable Board date cell through the existing value-revision CAS route. */
export async function moveBoardDateCell(input: {
  readonly boardId: string
  readonly item: BoardDateViewItem
  readonly field: BoardDateField
  readonly targetDay: string | null
  readonly timeZone: string
}): Promise<void> {
  if (!input.field.writable || !input.item.boardMembershipId || !('cellToken' in input.item)) {
    throw new Error('This Board date cell cannot be moved safely.')
  }
  if (input.targetDay !== null && !isCivilDate(input.targetDay)) {
    throw new RangeError('The target date must be a valid civil date.')
  }
  if (input.targetDay === null && input.field.required) {
    throw new Error('This required Board date field cannot be unscheduled.')
  }
  if (!isTimeZone(input.timeZone)) throw new RangeError('Date view timezone is invalid.')

  let value: BoardFieldValueInput | null
  if (input.targetDay === null) {
    value = null
  } else if (input.field.fieldType === 'date') {
    value = { date: input.targetDay }
  } else {
    value = {
      datetime: input.item.instant
        ? moveInstantToCivilDay(input.item.instant, input.targetDay, input.timeZone)
        : zonedDayStartUtc(input.targetDay, input.timeZone),
    }
  }
  await writeBoardCell(input.boardId, input.item.boardMembershipId, {
    field: input.field.field,
    expected: input.item.cellToken ?? null,
    value,
  })
}

/** Shift a stored Timeline range in one existing-route transaction with two-field CAS. */
export async function moveBoardTimelineRange(input: {
  readonly boardId: string
  readonly item: BoardDateViewItem
  readonly startField: BoardDateField
  readonly endField: BoardDateField
  readonly targetDay: string | null
  readonly timeZone: string
}): Promise<void> {
  const { item, startField, endField } = input
  if (!startField.writable || !item.boardMembershipId || !('cellToken' in item)) {
    throw new Error('This Board timeline start cell cannot be moved safely.')
  }
  if (input.targetDay !== null && !isCivilDate(input.targetDay)) {
    throw new RangeError('The target date must be a valid civil date.')
  }
  if (!isTimeZone(input.timeZone)) throw new RangeError('Date view timezone is invalid.')

  if (!item.endPresent) {
    await moveBoardDateCell({
      boardId: input.boardId,
      item,
      field: startField,
      targetDay: input.targetDay,
      timeZone: input.timeZone,
    })
    return
  }
  if (!endField.writable || !('endCellToken' in item)) {
    throw new Error('This Board timeline end cell cannot be moved safely.')
  }
  if (input.targetDay === null && (startField.required || endField.required)) {
    throw new Error('This required Board timeline range cannot be unscheduled.')
  }
  if (item.day === null || item.endDay === null || item.endDay === undefined) {
    throw new Error('This Board timeline range has incomplete dates.')
  }

  let startValue: BoardFieldValueInput | null = null
  let endValue: BoardFieldValueInput | null = null
  if (input.targetDay !== null) {
    const offset =
      (Date.parse(`${item.endDay}T00:00:00.000Z`) - Date.parse(`${item.day}T00:00:00.000Z`)) /
      86_400_000
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error('This Board timeline range has an invalid duration.')
    }
    const endDay = addCivilDays(input.targetDay, offset)
    startValue =
      startField.fieldType === 'date'
        ? { date: input.targetDay }
        : {
            datetime: item.instant
              ? moveInstantToCivilDay(item.instant, input.targetDay, input.timeZone)
              : zonedDayStartUtc(input.targetDay, input.timeZone),
          }
    endValue =
      endField.fieldType === 'date'
        ? { date: endDay }
        : {
            datetime: item.endInstant
              ? moveInstantToCivilDay(item.endInstant, endDay, input.timeZone)
              : zonedDayStartUtc(endDay, input.timeZone),
          }
  }
  await writeBoardCellBatch(input.boardId, item.boardMembershipId, [
    {
      field: startField.field,
      expected: item.cellToken ?? null,
      value: startValue,
    },
    {
      field: endField.field,
      expected: item.endCellToken ?? null,
      value: endValue,
    },
  ])
}
