import { describe, expect, it } from 'vitest'

import {
  BOARD_NUMERIC_UNIT_CONFIG_KEY,
  BoardQueryMetricsSectionSchema,
  BoardQueryProjectedResultResponseSchema,
  BoardQueryLegacyResultResponseSchema,
  boardNumericUnitFromConfig,
} from './entity-read'
import {
  BOARD_QUERY_METRIC_OPERATIONS_V1,
  BOARD_QUERY_METRICS_MAX_V1,
  BoardQueryGroupingSchema,
  BoardQueryMetricSchema,
  BoardQuerySchema,
} from './query-ast'
import { BOARD_VIEW_METRIC_OPERATIONS_V1, BoardViewQuerySchema } from './view'

const boardId = '00000000-0000-4000-8000-000000000001'
const fieldId = '00000000-0000-4000-8000-0000000000f1'

const baseQuery = {
  scope: { entity_type_key: 'task', board_id: boardId },
  filter: null,
  sort: [],
}

function metric(overrides: Record<string, unknown> = {}) {
  return {
    key: 'total',
    operation: 'sum',
    field: { scope: 'object', field_id: fieldId },
    filter: null,
    ...overrides,
  }
}

describe('CB-METRICS request contract', () => {
  it('shares one operation vocabulary between runtime queries and saved views', () => {
    expect(BOARD_VIEW_METRIC_OPERATIONS_V1).toBe(BOARD_QUERY_METRIC_OPERATIONS_V1)
    expect(BOARD_QUERY_METRIC_OPERATIONS_V1).toEqual([
      'count_all',
      'count_values',
      'count_empty',
      'count_distinct',
      'sum',
      'average',
      'min',
      'max',
    ])
  })

  it('accepts a query with grouping and six metrics, and stays valid without them', () => {
    expect(BoardQuerySchema.safeParse(baseQuery).success).toBe(true)
    const metrics = Array.from({ length: BOARD_QUERY_METRICS_MAX_V1 }, (_, index) =>
      metric({ key: `m${index}` })
    )
    const parsed = BoardQuerySchema.safeParse({
      ...baseQuery,
      grouping: {
        field: { scope: 'board_membership', field_id: fieldId },
        mode: 'single',
        hidden_group_keys: ['done', null],
      },
      metrics,
    })
    expect(parsed.success).toBe(true)
  })

  it('accepts additive nested grouping state and refuses custom manual order', () => {
    const grouped = {
      ...baseQuery,
      grouping: {
        field: { scope: 'board_membership', field_id: fieldId },
        mode: 'single',
        hidden_group_keys: [],
        subgroup: {
          field: { scope: 'object', field_id: '00000000-0000-4000-8000-0000000000f2' },
          mode: 'single',
        },
        group_order: 'metric',
        group_metric_key: 'total',
        show_empty_groups: true,
      },
      metrics: [metric({ key: 'total' })],
    }
    expect(BoardQuerySchema.safeParse(grouped).success).toBe(true)
    expect(
      BoardQuerySchema.safeParse({
        ...grouped,
        grouping: { ...grouped.grouping, group_order: 'manual' },
      }).success
    ).toBe(false)
    expect(
      BoardQuerySchema.safeParse({
        ...grouped,
        grouping: { ...grouped.grouping, group_metric_key: null },
      }).success
    ).toBe(false)
  })

  it('refuses a seventh metric instead of trimming the list', () => {
    const metrics = Array.from({ length: BOARD_QUERY_METRICS_MAX_V1 + 1 }, (_, index) =>
      metric({ key: `m${index}` })
    )
    expect(BoardQuerySchema.safeParse({ ...baseQuery, metrics }).success).toBe(false)
  })

  it('refuses duplicate metric keys', () => {
    const parsed = BoardQuerySchema.safeParse({ ...baseQuery, metrics: [metric(), metric()] })
    expect(parsed.success).toBe(false)
  })

  it('requires count_all to be field-less and every other operation to name a field', () => {
    expect(
      BoardQueryMetricSchema.safeParse(metric({ operation: 'count_all', field: null })).success
    ).toBe(true)
    expect(BoardQueryMetricSchema.safeParse(metric({ operation: 'count_all' })).success).toBe(false)
    expect(BoardQueryMetricSchema.safeParse(metric({ field: null })).success).toBe(false)
  })

  it('names fields only by runtime {scope, field_id}, never by a stable key', () => {
    expect(
      BoardQueryMetricSchema.safeParse(
        metric({ field: { field_key: 'amount', field_type: 'number' } })
      ).success
    ).toBe(false)
    expect(
      BoardQueryGroupingSchema.safeParse({
        field: { scope: 'object', field_id: 'status' },
        mode: 'single',
        hidden_group_keys: [],
      }).success
    ).toBe(false)
  })

  it('validates a metric filter with the same typed AST rules as the query filter', () => {
    const typed = metric({
      operation: 'count_all',
      field: null,
      filter: {
        kind: 'condition',
        field_key: 'priority',
        field_type: 'text',
        operator: 'eq',
        value: 'high',
      },
    })
    expect(BoardQueryMetricSchema.safeParse(typed).success).toBe(true)
    const raw = metric({ operation: 'count_all', field: null, filter: { sql: 'priority = 1' } })
    expect(BoardQueryMetricSchema.safeParse(raw).success).toBe(false)
  })

  it('keeps saved-view queries free of runtime grouping and metrics', () => {
    expect(BoardViewQuerySchema.safeParse({ ...baseQuery, metrics: [metric()] }).success).toBe(
      false
    )
  })
})

describe('CB-METRICS response contract', () => {
  const section = {
    state: 'complete',
    as_of: '2026-09-25T08:00:00.000Z',
    data_epoch: '17',
    descriptors: [
      {
        key: 'total',
        operation: 'sum',
        field: {
          field: { scope: 'object', field_id: fieldId },
          field_key: 'amount',
          field_type: 'number',
          name: 'Amount',
        },
        filtered: false,
        value_kind: 'decimal',
        unit: { kind: 'minor_units', currency: 'EUR', scale: 2 },
      },
    ],
    grouping: null,
    groups_are_additive: true,
    global: {
      population_count: '9007199254740993',
      results: [
        {
          key: 'total',
          state: 'complete',
          value: '123456789012345678901234567890',
          empty: false,
          empty_reason: null,
          population_count: '9007199254740993',
          value_count: '2',
          missing_count: '9007199254740991',
        },
      ],
    },
    groups: [],
    group_total: null,
    hidden_group_count: null,
    groups_has_more: false,
  }

  it('transports counts and totals as exact decimal strings', () => {
    expect(BoardQueryMetricsSectionSchema.safeParse(section).success).toBe(true)
    const numeric = structuredClone(section) as any
    numeric.global.population_count = 3
    expect(BoardQueryMetricsSectionSchema.safeParse(numeric).success).toBe(false)
  })

  it('accepts nested subgroup metrics while keeping the old flat response shape valid', () => {
    const nested = structuredClone(section) as any
    nested.grouping = {
      field: { scope: 'object', field_id: fieldId },
      field_key: 'stage',
      field_type: 'select',
      name: 'Stage',
      mode: 'single',
      subgroup: {
        field: { scope: 'object', field_id: '00000000-0000-4000-8000-0000000000f2' },
        field_key: 'priority',
        field_type: 'select',
        name: 'Priority',
        mode: 'single',
      },
      group_order: 'count',
      group_metric_key: null,
      show_empty_groups: true,
    }
    nested.groups = [
      {
        key: 'todo',
        population_count: '1',
        results: section.global.results,
        subgroups: [{ key: 'high', population_count: '1', results: section.global.results }],
      },
    ]
    expect(BoardQueryMetricsSectionSchema.safeParse(nested).success).toBe(true)
  })

  it('distinguishes an unavailable metric from an empty one and never carries a fabricated zero', () => {
    const unavailable = structuredClone(section) as any
    unavailable.state = 'unavailable'
    unavailable.global = {
      population_count: null,
      results: [
        {
          key: 'total',
          state: 'unavailable',
          value: null,
          unavailable_reason: 'metric_query_failed',
        },
      ],
    }
    expect(BoardQueryMetricsSectionSchema.safeParse(unavailable).success).toBe(true)
    unavailable.global.results[0].value = '0'
    expect(BoardQueryMetricsSectionSchema.safeParse(unavailable).success).toBe(false)
  })

  it('is an optional section on both result envelopes', () => {
    const rows = {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: boardId,
      has_more: false,
      next_cursor: null,
      page_size: 50,
      rows: [],
    }
    expect(BoardQueryLegacyResultResponseSchema.safeParse(rows).success).toBe(true)
    expect(
      BoardQueryLegacyResultResponseSchema.safeParse({ ...rows, metrics: section }).success
    ).toBe(true)
    expect(
      BoardQueryProjectedResultResponseSchema.safeParse({
        ...rows,
        row_mode: 'projected',
        fields: [],
        metrics: section,
      }).success
    ).toBe(true)
  })

  it('reads a number field unit from config_json: absent is scalar, unreadable is null', () => {
    expect(boardNumericUnitFromConfig({})).toEqual({ kind: 'scalar' })
    expect(boardNumericUnitFromConfig(null)).toEqual({ kind: 'scalar' })
    expect(
      boardNumericUnitFromConfig({
        [BOARD_NUMERIC_UNIT_CONFIG_KEY]: { kind: 'minor_units', currency: 'EUR', scale: 2 },
      })
    ).toEqual({ kind: 'minor_units', currency: 'EUR', scale: 2 })
    expect(boardNumericUnitFromConfig({ [BOARD_NUMERIC_UNIT_CONFIG_KEY]: 'EUR' })).toBeNull()
  })
})
