import type {
  BoardQueryMetricDescriptor,
  BoardQueryMetricGroup,
  BoardQueryMetricResult,
  BoardQueryMetricsSection,
  BoardQueryProjectedField,
  BoardQueryResultRead,
  BoardQueryResultResponse,
} from '@sara/contracts'

import type { BoardQueryProjectedResult } from '@/features/boards/boardQueryProjectionAdapter'

/** Test-only builders for grouped projected query responses (CB-METRICS shape). */

export const KANBAN_BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const TITLE_FIELD = '11111111-1111-4111-8111-111111111111'
export const STATUS_FIELD = '44444444-4444-4444-8444-444444444444'
export const ESTIMATE_FIELD = '22222222-2222-4222-8222-222222222222'

export const CARD_A = 'a0000000-0000-4000-8000-00000000000a'
export const CARD_B = 'b0000000-0000-4000-8000-00000000000b'
export const CARD_C = 'c0000000-0000-4000-8000-00000000000c'
export const CARD_D = 'd0000000-0000-4000-8000-00000000000d'
const RECORD = 'eeeeeeee-0000-4000-8000-000000000001'

export const TITLE: BoardQueryProjectedField = {
  field: { scope: 'object', field_id: TITLE_FIELD },
  field_key: 'title',
  field_type: 'text',
  name: 'Title',
}
/** The native Task status column, as the entity schema lists it. */
export const STATUS: BoardQueryProjectedField = {
  field: { scope: 'object', field_id: STATUS_FIELD },
  field_key: 'status',
  field_type: 'text',
  name: 'Status',
}
export const ESTIMATE: BoardQueryProjectedField = {
  field: { scope: 'object', field_id: ESTIMATE_FIELD },
  field_key: 'estimate',
  field_type: 'number',
  name: 'Estimate',
}

export const COUNT_DESCRIPTOR: BoardQueryMetricDescriptor = {
  key: 'cards',
  operation: 'count_all',
  field: null,
  filtered: false,
  value_kind: 'count',
  unit: null,
}
export const SUM_DESCRIPTOR: BoardQueryMetricDescriptor = {
  key: 'estimate_sum',
  operation: 'sum',
  field: {
    field: ESTIMATE.field,
    field_key: 'estimate',
    field_type: 'number',
    name: 'Estimate',
  },
  filtered: false,
  value_kind: 'decimal',
  unit: { kind: 'scalar' },
}

export function complete(
  key: string,
  value: string | null,
  population = value ?? '0'
): BoardQueryMetricResult {
  return {
    key,
    state: 'complete',
    value,
    empty: value === null,
    empty_reason: value === null ? 'no_values' : null,
    population_count: population,
    value_count: value === null ? '0' : population,
    missing_count: '0',
  }
}

export function unavailable(key: string): BoardQueryMetricResult {
  return { key, state: 'unavailable', value: null, unavailable_reason: 'metric_query_failed' }
}

export function group(
  key: string | null,
  population: string,
  results?: BoardQueryMetricResult[]
): BoardQueryMetricGroup {
  return { key, population_count: population, results: results ?? [complete('cards', population)] }
}

export function metricsSection(
  overrides: Partial<BoardQueryMetricsSection> = {}
): BoardQueryMetricsSection {
  return {
    state: 'complete',
    as_of: '2026-09-25T09:00:00.000Z',
    data_epoch: '1',
    descriptors: [COUNT_DESCRIPTOR],
    grouping: {
      field: STATUS.field,
      field_key: 'status',
      field_type: 'text',
      name: 'Status',
      mode: 'single',
    },
    groups_are_additive: true,
    global: { population_count: '12', results: [complete('cards', '12')] },
    groups: [group('todo', '7'), group('doing', '5'), group('done', '0')],
    group_total: '3',
    hidden_group_count: '0',
    groups_has_more: false,
    ...overrides,
  }
}

export function row(objectRefId: string, title: string | null, status: string | null) {
  return {
    object_ref_id: objectRefId,
    record_id: RECORD,
    cells: {
      [TITLE_FIELD]: title === null ? null : { text: title },
      [STATUS_FIELD]: status === null ? null : { text: status },
    },
  }
}

export function kanbanResult(
  overrides: Partial<BoardQueryProjectedResult> = {}
): BoardQueryProjectedResult {
  return {
    storage_present: true,
    mode: 'read_only',
    entity_type_key: 'task',
    board_id: KANBAN_BOARD_ID,
    has_more: false,
    next_cursor: null,
    page_size: 50,
    row_mode: 'projected',
    fields: [TITLE, STATUS],
    rows: [
      row(CARD_A, 'Write spec', 'todo'),
      row(CARD_B, 'Review copy', 'todo'),
      row(CARD_C, 'Ship it', 'doing'),
    ],
    metrics: metricsSection(),
    ...overrides,
  }
}

export function loadedRead(data: BoardQueryResultResponse): BoardQueryResultRead {
  return {
    read_state: 'loaded',
    subject: 'board_query',
    storage_state: 'present',
    content_state: data.rows.length > 0 ? 'populated' : 'empty',
    mode: 'read_only',
    item_count: data.rows.length,
    unavailable: null,
    disclosure_lines: [`Board query result loaded ${data.rows.length} entries.`],
    data,
  }
}
