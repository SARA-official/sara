import type { BoardEntitySchemaResponse, BoardViewConfig } from '@sara/contracts'
import { describe, expect, it } from 'vitest'
import {
  configFromPreview,
  dateViewMetricsFromSavedConfig,
  kanbanQuerySettingsFromSavedConfig,
  paramsFromSavedConfig,
  queryFromSavedConfig,
  runtimeColumnLayoutFromSavedConfig,
  savedColumnLayoutFromRuntime,
} from '@/features/boards/boardSavedViewAdapter'

const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const titleId = '11111111-1111-4111-8111-111111111111'
const stageId = '22222222-2222-4222-8222-222222222222'
const budgetId = '33333333-3333-4333-8333-333333333333'
const startId = '44444444-4444-4444-8444-444444444444'
const endId = '55555555-5555-4555-8555-555555555555'
const relationId = '66666666-6666-4666-8666-666666666666'
const schema = {
  entity_types: [
    {
      entity_type: { key: 'task', schema_version: 3 },
      fields: [
        {
          id: titleId,
          key: 'title',
          field_type: 'text',
          scope: 'object',
          readable: true,
          archived_at: null,
          retired_in_schema_version: null,
        },
        {
          id: stageId,
          key: 'stage',
          field_type: 'select',
          scope: 'object',
          readable: true,
          archived_at: null,
          retired_in_schema_version: null,
        },
        {
          id: budgetId,
          key: 'budget',
          field_type: 'number',
          scope: 'object',
          readable: true,
          archived_at: null,
          retired_in_schema_version: null,
        },
        {
          id: startId,
          key: 'starts_on',
          field_type: 'datetime',
          scope: 'object',
          name: 'Starts on',
          readable: true,
          writable: true,
          archived_at: null,
          retired_in_schema_version: null,
        },
        {
          id: endId,
          key: 'ends_on',
          field_type: 'date',
          scope: 'object',
          name: 'Ends on',
          readable: true,
          writable: true,
          archived_at: null,
          retired_in_schema_version: null,
        },
        {
          id: relationId,
          key: 'related_records',
          field_type: 'relation',
          scope: 'object',
          readable: true,
          archived_at: null,
          retired_in_schema_version: null,
        },
      ],
    },
  ],
} as unknown as BoardEntitySchemaResponse
const title = { field_key: 'title', field_type: 'text' } as const
const stage = { field_key: 'stage', field_type: 'select' } as const
const budget = { field_key: 'budget', field_type: 'number' } as const
const start = { field_key: 'starts_on', field_type: 'datetime' } as const
const end = { field_key: 'ends_on', field_type: 'date' } as const
const base: BoardViewConfig = {
  view_type: 'kanban',
  schema_version: 3,
  config_version: 1,
  query: {
    scope: { entity_type_key: 'task', board_id: boardId },
    filter: {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'contains',
      value: 'old',
    },
    sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
  },
  order_mode: 'sorted',
  grouping: { group_by: stage, subgroup_by: title, group_order: 'count', group_metric_key: null },
  visible_fields: [],
  card_fields: [title],
  column_layout: [{ field: title, width_px: 450, order: 0, pinned: 'left', visible: false }],
  density: 'compact',
  metrics: [
    {
      key: 'count',
      operation: 'count_all',
      field: null,
      filter: null,
      label: 'Cards',
      format: null,
      placement: 'header',
    },
    {
      key: 'budget_total',
      operation: 'sum',
      field: { field_key: 'budget', field_type: 'number' },
      filter: null,
      label: 'Budget',
      format: 'currency',
      placement: 'footer',
    },
  ],
  hidden_group_keys: ['stage:done'],
  show_empty_groups: true,
}

describe('saved-view schema adapter', () => {
  it('restores live saved refs across schema versions and rejects stale query refs', () => {
    const olderView = { ...base, schema_version: 2 }

    expect(paramsFromSavedConfig(olderView, schema)).not.toBeNull()
    expect(kanbanQuerySettingsFromSavedConfig(olderView, schema)).toMatchObject({
      state: 'ready',
      metrics: [
        { key: 'count', operation: 'count_all', field: null, filter: null },
        { key: 'budget_total', operation: 'sum', field: { scope: 'object', field_id: budgetId } },
      ],
    })
    expect(queryFromSavedConfig(olderView, schema, boardId, 'task')).toEqual(olderView.query)

    const staleFieldView = {
      ...olderView,
      query: {
        ...olderView.query,
        filter: {
          kind: 'not' as const,
          filter: {
            kind: 'condition' as const,
            field_key: 'removed_field',
            field_type: 'text' as const,
            operator: 'contains' as const,
            value: 'stale',
          },
        },
      },
    }
    expect(queryFromSavedConfig(staleFieldView, schema, boardId, 'task')).toBeNull()
    expect(queryFromSavedConfig(olderView, schema, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'task'))
      .toBeNull()
  })

  it('saves and reopens Calendar configuration and resolves its date field and metrics', () => {
    const dateView = {
      kind: 'calendar' as const,
      date_field: start,
      time_zone: 'America/New_York',
      anchor_date: '2026-03-08',
      mode: 'week' as const,
    }
    const next = configFromPreview({
      boardId,
      entityTypeKey: 'task',
      schema,
      view: 'calendar',
      density: 'comfortable',
      fields: [],
      group: null,
      base,
      dateView,
      metrics: base.metrics,
    })
    expect(next).toMatchObject({
      view_type: 'calendar',
      date_view: dateView,
      order_mode: 'sorted',
      metrics: base.metrics,
    })
    expect(paramsFromSavedConfig(next!, schema)).toEqual({
      fields: [],
      group: null,
      dateView: {
        kind: 'calendar',
        dateField: {
          field: { scope: 'object', field_id: startId },
          fieldKey: 'starts_on',
          fieldType: 'datetime',
          name: 'Starts on',
          writable: true,
        },
        timeZone: 'America/New_York',
        anchorDate: '2026-03-08',
        mode: 'week',
      },
    })
    expect(dateViewMetricsFromSavedConfig(next!, schema)).toEqual([
      { key: 'count', operation: 'count_all', field: null, filter: null },
      {
        key: 'budget_total',
        operation: 'sum',
        field: { scope: 'object', field_id: budgetId },
        filter: null,
      },
    ])
  })

  it('restores a Timeline start/end field range and scale', () => {
    const timeline = {
      ...base,
      view_type: 'timeline' as const,
      grouping: null,
      date_view: {
        kind: 'timeline' as const,
        start_field: start,
        end_field: end,
        time_zone: 'UTC',
        range_start: '2026-03-01',
        range_end_exclusive: '2026-04-01',
        scale: 'month' as const,
      },
    }
    expect(paramsFromSavedConfig(timeline, schema)?.dateView).toMatchObject({
      kind: 'timeline',
      startField: { field: { field_id: startId }, fieldKey: 'starts_on' },
      endField: { field: { field_id: endId }, fieldKey: 'ends_on' },
      rangeStart: '2026-03-01',
      rangeEndExclusive: '2026-04-01',
      scale: 'month',
    })
  })

  it('saves and reopens an authorized relation grouping on Calendar and Timeline', () => {
    const relation = { field_key: 'related_records', field_type: 'relation' } as const
    const group = `object:${relationId}`
    for (const view of ['calendar', 'timeline'] as const) {
      const dateView =
        view === 'calendar'
          ? {
              kind: 'calendar' as const,
              date_field: start,
              time_zone: 'UTC',
              anchor_date: '2026-03-08',
              mode: 'month' as const,
            }
          : {
              kind: 'timeline' as const,
              start_field: start,
              end_field: end,
              time_zone: 'UTC',
              range_start: '2026-03-08',
              range_end_exclusive: '2026-04-08',
              scale: 'week' as const,
            }
      const saved = configFromPreview({
        boardId,
        entityTypeKey: 'task',
        schema,
        view,
        density: 'comfortable',
        fields: [],
        group,
        dateView,
      })
      expect(saved?.grouping).toEqual({
        group_by: relation,
        subgroup_by: null,
        group_order: 'alphabetical',
        group_metric_key: null,
      })
      expect(paramsFromSavedConfig(saved!, schema)?.group).toBe(group)
    }
  })

  it('round-trips stable Table layout refs to runtime ids and back', () => {
    const fields = [
      { field: { field_id: titleId }, field_key: 'title', field_type: 'text' },
      { field: { field_id: stageId }, field_key: 'stage', field_type: 'select' },
    ]
    const runtime = runtimeColumnLayoutFromSavedConfig(base.column_layout, fields)
    expect(runtime).toEqual([
      { key: titleId, order: 0, widthPx: 450, pinned: 'left', visible: false },
      { key: stageId, order: 1, widthPx: 240, pinned: 'none', visible: true },
    ])
    expect(
      savedColumnLayoutFromRuntime({
        layout: [
          { ...runtime![1]!, order: 0, widthPx: 720, pinned: 'right', visible: true },
          { ...runtime![0]!, order: 1, widthPx: 450, pinned: 'left', visible: false },
        ],
        fields,
        base: base.column_layout,
      })
    ).toEqual([
      { field: stage, width_px: 720, order: 0, pinned: 'right', visible: true },
      { field: title, width_px: 450, order: 1, pinned: 'left', visible: false },
    ])
  })

  it('ignores valid saved layout refs outside the active projection without deleting them', () => {
    const fields = [
      { field: { field_id: titleId }, field_key: 'title', field_type: 'text' },
      { field: { field_id: stageId }, field_key: 'stage', field_type: 'select' },
    ]
    const configLayout = [
      ...base.column_layout,
      { field: budget, width_px: 800, order: 1, pinned: 'right' as const, visible: false },
    ]
    expect(runtimeColumnLayoutFromSavedConfig(configLayout, fields)).toEqual([
      { key: titleId, order: 0, widthPx: 450, pinned: 'left', visible: false },
      { key: stageId, order: 1, widthPx: 240, pinned: 'none', visible: true },
    ])
    expect(
      savedColumnLayoutFromRuntime({
        layout: [{ key: stageId, order: 0, widthPx: 240, pinned: 'none', visible: true }],
        fields,
        base: configLayout,
      })
    ).toEqual([
      { field: stage, width_px: 240, order: 0, pinned: 'none', visible: true },
      { ...base.column_layout[0]!, order: 1 },
      { field: budget, width_px: 800, order: 2, pinned: 'right', visible: false },
    ])
  })

  it('reloads Kanban card fields even when table-visible fields are empty', () => {
    expect(paramsFromSavedConfig(base, schema)).toEqual({
      fields: [`object:${titleId}`],
      group: `object:${stageId}`,
    })
  })

  it('saves the active query while preserving unedited metric, layout and group properties', () => {
    const query: BoardViewConfig['query'] = {
      ...base.query,
      filter: null,
      sort: [{ field_key: 'title', field_type: 'text', direction: 'desc', nulls: 'last' }],
    }
    const next = configFromPreview({
      boardId,
      entityTypeKey: 'task',
      schema,
      view: 'kanban',
      density: 'comfortable',
      fields: [`object:${titleId}`],
      group: `object:${stageId}`,
      query,
      base,
    })
    expect(next).toMatchObject({
      query,
      card_fields: [title],
      metrics: base.metrics,
      column_layout: base.column_layout,
      hidden_group_keys: base.hidden_group_keys,
      show_empty_groups: true,
      density: 'comfortable',
    })
    expect(next?.grouping?.subgroup_by).toEqual(title)
  })

  it('restores nested grouping, ordering, empty lanes, metrics and hidden groups as typed settings', () => {
    expect(kanbanQuerySettingsFromSavedConfig(base, schema)).toEqual({
      state: 'ready',
      metrics: [
        { key: 'count', operation: 'count_all', field: null, filter: null },
        {
          key: 'budget_total',
          operation: 'sum',
          field: { scope: 'object', field_id: budgetId },
          filter: null,
        },
      ],
      hiddenGroupKeys: ['stage:done'],
      subgroupField: { scope: 'object', field_id: titleId },
      groupOrder: 'count',
      groupMetricKey: null,
      showEmptyGroups: true,
    })
  })

  it('restores the migration-seeded fieldless legacy Kanban with null grouping', () => {
    const legacy = {
      ...base,
      schema_version: 1,
      query: {
        scope: { entity_type_key: 'task', board_id: boardId },
        filter: null,
        sort: [],
      },
      order_mode: 'manual' as const,
      grouping: null,
      visible_fields: [],
      card_fields: [],
      column_layout: [],
      density: 'comfortable' as const,
      metrics: [],
      hidden_group_keys: [],
      show_empty_groups: false,
    }

    expect(kanbanQuerySettingsFromSavedConfig(legacy, schema)).toEqual({
      state: 'ready',
      metrics: [],
      hiddenGroupKeys: [],
      subgroupField: null,
      groupOrder: 'alphabetical',
      groupMetricKey: null,
      showEmptyGroups: false,
    })
    expect(
      kanbanQuerySettingsFromSavedConfig(
        { ...legacy, query: { ...legacy.query, filter: base.query.filter } },
        schema
      )
    ).toBeNull()
  })

  it('returns an explicit refusal for nested multi-select grouping', () => {
    const multi = {
      ...schema,
      entity_types: [
        {
          ...schema.entity_types[0]!,
          fields: [
            ...schema.entity_types[0]!.fields,
            {
              id: '77777777-7777-4777-8777-777777777777',
              key: 'tags',
              field_type: 'multi_select',
              scope: 'object',
              readable: true,
              archived_at: null,
              retired_in_schema_version: null,
              options: [],
            },
          ],
        },
      ],
    } as unknown as BoardEntitySchemaResponse
    const config = {
      ...base,
      grouping: {
        ...base.grouping!,
        subgroup_by: { field_key: 'tags', field_type: 'multi_select' as const },
      },
    }
    expect(kanbanQuerySettingsFromSavedConfig(config, multi)).toEqual({
      state: 'unsupported',
      code: 'MULTIVALUE_NESTED_GROUP',
    })
  })

  it('does not send legacy manual lane order through the custom query contract', () => {
    const legacyManualGroups = {
      ...base,
      grouping: {
        ...base.grouping!,
        group_order: 'manual' as const,
        group_metric_key: null,
      },
    }
    expect(kanbanQuerySettingsFromSavedConfig(legacyManualGroups, schema)).toMatchObject({
      state: 'ready',
      groupOrder: 'alphabetical',
    })
  })

  it('saves changed nested grouping and group order while preserving portable metrics', () => {
    const next = configFromPreview({
      boardId,
      entityTypeKey: 'task',
      schema,
      view: 'kanban',
      density: 'comfortable',
      fields: [`object:${titleId}`],
      group: `object:${stageId}`,
      base,
      kanban: {
        subgroup: null,
        groupOrder: 'metric',
        groupMetricKey: 'budget_total',
        showEmptyGroups: true,
        metrics: base.metrics,
        hiddenGroupKeys: base.hidden_group_keys,
      },
    })
    expect(next?.grouping).toEqual({
      group_by: stage,
      subgroup_by: null,
      group_order: 'metric',
      group_metric_key: 'budget_total',
    })
    expect(next?.metrics).toEqual(base.metrics)
    expect(next?.show_empty_groups).toBe(true)
  })

  it('keeps manual ordering only when round-tripping a legacy Kanban view', () => {
    const manual = {
      ...base,
      order_mode: 'manual' as const,
      query: { ...base.query, sort: [] },
    }
    const next = configFromPreview({
      boardId,
      entityTypeKey: 'task',
      schema,
      view: 'kanban',
      density: 'comfortable',
      fields: [`object:${titleId}`],
      group: `object:${stageId}`,
      base: manual,
    })
    expect(next?.order_mode).toBe('manual')
  })
})
