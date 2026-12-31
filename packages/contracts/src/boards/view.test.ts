import { describe, expect, it } from 'vitest'

import {
  BoardViewColumnSchema,
  BoardViewConfigSchema,
  BoardViewCreateSchema,
  BoardViewMetricSchema,
  BoardViewReadSchema,
  BoardViewListEntrySchema,
  BoardViewSaveSchema,
} from './view'

const taskField = { field_key: 'title', field_type: 'text' as const }
const numberField = { field_key: 'priority', field_type: 'number' as const }
const dateField = { field_key: 'due_date', field_type: 'date' as const }

const BASE_CONFIG = {
  view_type: 'kanban',
  schema_version: 1,
  config_version: 1,
  query: {
    scope: { entity_type_key: 'task', board_id: '00000000-0000-4000-8000-000000000001' },
    filter: null,
    sort: [],
  },
  order_mode: 'manual',
  grouping: null,
  visible_fields: [taskField],
  card_fields: [taskField],
  column_layout: [{ field: taskField, width_px: 240, order: 0, pinned: 'none', visible: true }],
  density: 'comfortable',
  metrics: [
    {
      key: 'count',
      operation: 'count_all',
      field: null,
      filter: null,
      label: 'Count',
      format: 'integer',
      placement: 'header',
    },
  ],
  hidden_group_keys: [],
  show_empty_groups: false,
}

/**
 * Overrides replace same-named base fields rather than intersecting with them, so a caller can
 * narrow `view_type` to a literal or add calendar/timeline-only keys like `date_view` without a
 * type conflict against the base shape.
 */
function config<T extends Record<string, unknown> = NonNullable<unknown>>(
  overrides: T = {} as T
): Omit<typeof BASE_CONFIG, keyof T> & T {
  return { ...BASE_CONFIG, ...overrides } as Omit<typeof BASE_CONFIG, keyof T> & T
}

describe('BoardViewConfigSchema', () => {
  it('round-trips every supported property through strict validation', () => {
    const value = config({
      view_type: 'table',
      order_mode: 'sorted',
      query: {
        scope: { entity_type_key: 'task', board_id: null },
        filter: {
          kind: 'condition',
          field_key: 'title',
          field_type: 'text',
          operator: 'contains',
          value: 'important',
        },
        sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: 'last' }],
      },
      grouping: {
        group_by: taskField,
        subgroup_by: null,
        group_order: 'alphabetical',
        group_metric_key: null,
      },
      density: 'compact',
      hidden_group_keys: ['status:done'],
      show_empty_groups: true,
    })
    expect(BoardViewConfigSchema.parse(value)).toEqual(value)
  })

  it('persists entity field types used by Kanban lanes while query filters stay narrower', () => {
    const value = config({
      order_mode: 'sorted',
      grouping: {
        group_by: { field_key: 'stage', field_type: 'select' },
        subgroup_by: { field_key: 'status', field_type: 'status' },
        group_order: 'alphabetical',
        group_metric_key: null,
      },
      visible_fields: [
        { field_key: 'stage', field_type: 'select' },
        { field_key: 'status', field_type: 'status' },
      ],
      card_fields: [{ field_key: 'stage', field_type: 'select' }],
      column_layout: [
        {
          field: { field_key: 'stage', field_type: 'select' },
          width_px: 240,
          order: 0,
          pinned: 'none',
          visible: true,
        },
      ],
    })

    expect(BoardViewConfigSchema.parse(value)).toEqual(value)
    expect(() =>
      BoardViewConfigSchema.parse({
        ...value,
        query: {
          ...value.query,
          filter: {
            kind: 'condition',
            field_key: 'stage',
            field_type: 'select',
            operator: 'eq',
            value: 'ready',
          },
        },
      })
    ).toThrow()
  })

  it('rejects unknown keys instead of silently stripping them', () => {
    expect(() => BoardViewConfigSchema.parse({ ...config(), extra: true })).toThrow()
    expect(() =>
      BoardViewColumnSchema.parse({
        field: taskField,
        width_px: 100,
        order: 0,
        pinned: 'none',
        visible: true,
        extra: true,
      })
    ).toThrow()
  })

  it('rejects runtime field ids in persisted view queries', () => {
    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          query: {
            ...config().query,
            projection: {
              row_mode: 'projected',
              fields: [
                {
                  scope: 'object',
                  field_id: '00000000-0000-4000-8000-000000000099',
                },
              ],
            },
          },
        })
      )
    ).toThrow()
  })

  it('rejects duplicate field keys, layout orders, and metric keys', () => {
    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          visible_fields: [taskField, taskField],
        })
      )
    ).toThrow()
    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          column_layout: [
            { field: taskField, width_px: 100, order: 0, pinned: 'none', visible: true },
            {
              field: { field_key: 'status', field_type: 'text' },
              width_px: 100,
              order: 0,
              pinned: 'none',
              visible: true,
            },
          ],
        })
      )
    ).toThrow()
    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          metrics: [config().metrics[0], config().metrics[0]],
        })
      )
    ).toThrow()
    expect(() =>
      BoardViewConfigSchema.parse(config({ hidden_group_keys: ['status:done', 'status:done'] }))
    ).toThrow()
  })

  it('rejects repeated sort keys and using one field for both grouping levels', () => {
    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          order_mode: 'sorted',
          query: {
            ...config().query,
            sort: [
              { field_key: 'title', field_type: 'text', direction: 'asc', nulls: 'first' },
              { field_key: 'title', field_type: 'text', direction: 'desc', nulls: 'last' },
            ],
          },
        })
      )
    ).toThrow()

    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          grouping: {
            group_by: taskField,
            subgroup_by: taskField,
            group_order: 'alphabetical',
            group_metric_key: null,
          },
        })
      )
    ).toThrow()
  })

  it('enforces metric field requirements and the six-metric limit', () => {
    expect(() =>
      BoardViewMetricSchema.parse({
        key: 'count',
        operation: 'count_all',
        field: taskField,
        filter: null,
        label: 'Count',
        format: null,
        placement: 'header',
      })
    ).toThrow()
    expect(() =>
      BoardViewMetricSchema.parse({
        key: 'sum',
        operation: 'sum',
        field: null,
        filter: null,
        label: 'Sum',
        format: null,
        placement: 'footer',
      })
    ).toThrow()
    for (const [operation, field] of [
      ['sum', taskField],
      ['average', dateField],
      ['min', taskField],
      ['max', { field_key: 'done', field_type: 'checkbox' as const }],
    ] as const) {
      expect(() =>
        BoardViewMetricSchema.parse({
          key: operation,
          operation,
          field,
          filter: null,
          label: operation,
          format: null,
          placement: 'footer',
        })
      ).toThrow()
    }
    expect(
      BoardViewMetricSchema.parse({
        key: 'sum',
        operation: 'sum',
        field: numberField,
        filter: null,
        label: 'Sum',
        format: null,
        placement: 'footer',
      })
    ).toBeTruthy()
    expect(
      BoardViewMetricSchema.parse({
        key: 'min',
        operation: 'min',
        field: dateField,
        filter: null,
        label: 'Minimum',
        format: null,
        placement: 'footer',
      })
    ).toBeTruthy()
    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          metrics: Array.from({ length: 7 }, (_, index) => ({
            key: `metric_${index}`,
            operation: 'count_all',
            field: null,
            filter: null,
            label: `Metric ${index}`,
            format: null,
            placement: 'header',
          })),
        })
      )
    ).toThrow()
  })

  it('requires metric group ordering to reference an existing metric', () => {
    for (const group_metric_key of [null, 'missing']) {
      expect(() =>
        BoardViewConfigSchema.parse({
          ...config(),
          grouping: {
            group_by: taskField,
            subgroup_by: null,
            group_order: 'metric',
            group_metric_key,
          },
        })
      ).toThrow()
    }
    expect(() =>
      BoardViewConfigSchema.parse({
        ...config(),
        grouping: {
          group_by: taskField,
          subgroup_by: null,
          group_order: 'alphabetical',
          group_metric_key: 'count',
        },
      })
    ).toThrow()
    expect(
      BoardViewConfigSchema.parse({
        ...config(),
        grouping: {
          group_by: taskField,
          subgroup_by: null,
          group_order: 'metric',
          group_metric_key: 'count',
        },
      })
    ).toBeTruthy()
  })

  it('accepts the currently persisted view kinds and rejects unsupported dashboards', () => {
    for (const view_type of ['kanban', 'table', 'list']) {
      expect(BoardViewConfigSchema.parse(config({ view_type }))).toBeTruthy()
    }
    for (const view_type of ['dashboard']) {
      expect(() => BoardViewConfigSchema.parse(config({ view_type }))).toThrow()
    }
  })

  it('persists strict calendar and timeline field, range, scale and timezone settings', () => {
    const calendar = config({
      view_type: 'calendar',
      order_mode: 'sorted',
      date_view: {
        kind: 'calendar',
        date_field: dateField,
        time_zone: 'America/New_York',
        anchor_date: '2026-03-08',
        mode: 'week',
      },
    })
    expect(BoardViewConfigSchema.parse(calendar)).toEqual(calendar)

    const timeline = config({
      view_type: 'timeline',
      order_mode: 'sorted',
      date_view: {
        kind: 'timeline',
        start_field: dateField,
        end_field: { field_key: 'ends_at', field_type: 'datetime' },
        time_zone: 'Europe/Vienna',
        range_start: '2026-03-01',
        range_end_exclusive: '2026-06-01',
        scale: 'month',
      },
    })
    expect(BoardViewConfigSchema.parse(timeline)).toEqual(timeline)

    expect(() =>
      BoardViewConfigSchema.parse({
        ...calendar,
        date_view: { ...calendar.date_view, time_zone: 'Mars/Olympus' },
      })
    ).toThrow()
    expect(() =>
      BoardViewConfigSchema.parse({
        ...calendar,
        date_view: { ...calendar.date_view, anchor_date: '2026-02-30' },
      })
    ).toThrow()
    expect(() =>
      BoardViewConfigSchema.parse({
        ...calendar,
        date_view: { ...calendar.date_view, date_field: taskField },
      })
    ).toThrow()
    expect(() =>
      BoardViewConfigSchema.parse({ ...calendar, date_view: timeline.date_view })
    ).toThrow()
    expect(() =>
      BoardViewConfigSchema.parse({
        ...timeline,
        date_view: { ...timeline.date_view, range_end_exclusive: '2026-02-28' },
      })
    ).toThrow()
  })

  it('rejects manual order with query sorts and invalid revision values', () => {
    expect(() =>
      BoardViewConfigSchema.parse(
        config({
          query: {
            scope: { entity_type_key: 'task', board_id: null },
            filter: null,
            sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
          },
        })
      )
    ).toThrow()
    expect(() => BoardViewConfigSchema.parse(config({ schema_version: 0 }))).toThrow()
    expect(() =>
      BoardViewSaveSchema.parse({
        board_id: '00000000-0000-4000-8000-000000000001',
        expected_version: '-1',
        config: config(),
      })
    ).toThrow()
    expect(() =>
      BoardViewSaveSchema.parse({
        board_id: '00000000-0000-4000-8000-000000000001',
        expected_version: '0',
        config: config(),
      })
    ).toThrow()
    expect(() =>
      BoardViewSaveSchema.parse({
        board_id: '00000000-0000-4000-8000-000000000001',
        expected_version: '1.5',
        config: config(),
      })
    ).toThrow()
  })
})

describe('BoardView envelopes', () => {
  it('requires expected_version for save and excludes authority from client inputs', () => {
    const valid = {
      board_id: '00000000-0000-4000-8000-000000000001',
      visibility: 'private',
      config: config(),
    }
    expect(BoardViewCreateSchema.parse(valid)).toEqual(valid)
    expect(() => BoardViewCreateSchema.parse({ ...valid, tenant_id: valid.board_id })).toThrow()
    expect(() =>
      BoardViewSaveSchema.parse({ board_id: valid.board_id, config: config() })
    ).toThrow()
    expect(() =>
      BoardViewCreateSchema.parse({
        ...valid,
        board_id: '00000000-0000-4000-8000-000000000003',
      })
    ).toThrow()

    const save = { board_id: valid.board_id, expected_version: '1', config: config() }
    expect(BoardViewSaveSchema.parse(save)).toEqual(save)
    expect(() =>
      BoardViewSaveSchema.parse({
        ...save,
        board_id: '00000000-0000-4000-8000-000000000003',
      })
    ).toThrow()
    expect(() => BoardViewSaveSchema.parse({ ...save, role: 'admin' })).toThrow()
  })

  it('round-trips a server read envelope without tenant/principal/role authority', () => {
    const value = {
      id: '00000000-0000-4000-8000-000000000002',
      board_id: '00000000-0000-4000-8000-000000000001',
      owner_user_id: null,
      visibility: 'shared',
      is_default: true,
      version: '1',
      config: config(),
    }
    expect(BoardViewReadSchema.parse(value)).toEqual(value)
    expect(() => BoardViewReadSchema.parse({ ...value, tenant_id: value.board_id })).toThrow()
  })

  it('lists stale identities without exposing their saved configuration', () => {
    const invalid = {
      id: '00000000-0000-4000-8000-000000000002',
      board_id: '00000000-0000-4000-8000-000000000001',
      owner_user_id: null,
      visibility: 'shared',
      is_default: true,
      version: '2',
      config: null,
      invalid_reason: 'stale_schema',
    }
    expect(BoardViewListEntrySchema.parse(invalid)).toEqual(invalid)
    expect(() => BoardViewListEntrySchema.parse({ ...invalid, config: config() })).toThrow()
  })
})
