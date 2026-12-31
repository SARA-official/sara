import { describe, expect, it } from 'vitest'

import {
  applyKanbanPlacements,
  buildKanbanModel,
  defaultKanbanCardField,
  defaultKanbanGroupField,
  formatKanbanMetricValue,
  KanbanModelError,
  kanbanGroupFieldCandidates,
  kanbanMetricDisplays,
  laneKeyFromCell,
  laneKeysFromCell,
  mergeProjectedPages,
  runtimeFieldRefFromParam,
  shiftDecimal,
} from '@/features/boards/boardKanbanModel'
import { BoardQueryProjectionAdapterError } from '@/features/boards/boardQueryProjectionAdapter'
import {
  CARD_A,
  CARD_B,
  CARD_C,
  CARD_D,
  COUNT_DESCRIPTOR,
  ESTIMATE,
  STATUS,
  TITLE,
  SUM_DESCRIPTOR,
  complete,
  group,
  kanbanResult,
  metricsSection,
  row,
  unavailable,
} from './__tests__/kanban-fixture'
import { entityField, entityType, loadedSchema } from './__tests__/entity-schema-fixture'

const formatters = {
  locale: 'en',
  formatDate: (value: string, kind: 'date' | 'datetime') => `${kind}:${value}`,
  label: (descriptor: { readonly key: string }) => `label:${descriptor.key}`,
  explanation: () => null,
}

describe('laneKeyFromCell', () => {
  it('encodes each groupable type the way the compiler encodes a group key', () => {
    expect(laneKeyFromCell('status', { option_key: 'in_review' })).toEqual({
      state: 'placed',
      key: 'in_review',
    })
    expect(laneKeyFromCell('select', { option_key: null })).toEqual({ state: 'placed', key: null })
    expect(laneKeyFromCell('checkbox', { boolean: false })).toEqual({
      state: 'placed',
      key: 'false',
    })
    expect(laneKeyFromCell('number', { number: 2.5 })).toEqual({ state: 'placed', key: '2.5' })
    expect(laneKeyFromCell('number', { number: -0 })).toEqual({ state: 'placed', key: '0' })
    expect(laneKeyFromCell('text', { text: 'todo' })).toEqual({ state: 'placed', key: 'todo' })
    // `nullif(column, '')`: an empty native text is the empty bucket.
    expect(laneKeyFromCell('text', { text: '' })).toEqual({ state: 'placed', key: null })
    expect(laneKeyFromCell('status', null)).toEqual({ state: 'placed', key: null })
  })

  it('refuses a value it cannot encode exactly instead of guessing a lane', () => {
    expect(laneKeyFromCell('number', { number: 1e21 })).toEqual({ state: 'unplaceable' })
    expect(laneKeyFromCell('date', { date: '2026-09-25' })).toEqual({ state: 'unplaceable' })
    expect(laneKeyFromCell('multi_select', { option_keys: ['a'] })).toEqual({
      state: 'unplaceable',
    })
  })
})

describe('buildKanbanModel', () => {
  it('builds lanes from the server groups, in server order, with server numbers only', () => {
    const model = buildKanbanModel(kanbanResult(), STATUS.field)

    expect(model.lanes.map((lane) => lane.key)).toEqual(['todo', 'doing', 'done'])
    // Server populations, not the number of loaded cards (2, 1, 0).
    expect(model.lanes.map((lane) => lane.populationCount)).toEqual(['7', '5', '0'])
    expect(model.lanes.map((lane) => lane.results[0])).toEqual([
      complete('cards', '7'),
      complete('cards', '5'),
      complete('cards', '0'),
    ])
    expect(model.lanes[0]!.cards.map((card) => card.objectRefId)).toEqual([CARD_A, CARD_B])
    expect(model.lanes[1]!.cards.map((card) => card.objectRefId)).toEqual([CARD_C])
    expect(model.lanes[2]!.cards).toEqual([])
    expect(model.grouping).toMatchObject({ fieldKey: 'status', name: 'Status', mode: 'single' })
  })

  it('keeps nested server metrics and places cards under the matching parent and subgroup', () => {
    const nested = metricsSection({
      grouping: {
        field: STATUS.field,
        field_key: 'status',
        field_type: 'text',
        name: 'Status',
        mode: 'single',
        subgroup: {
          field: ESTIMATE.field,
          field_key: 'estimate',
          field_type: 'number',
          name: 'Estimate',
          mode: 'single',
        },
        group_order: 'count',
      },
      groups: [
        {
          ...group('todo', '2'),
          subgroups: [
            { key: '1', population_count: '1', results: [complete('cards', '1')] },
            { key: '2', population_count: '1', results: [complete('cards', '1')] },
          ],
        },
        {
          ...group('doing', '1'),
          subgroups: [{ key: '1', population_count: '1', results: [complete('cards', '1')] }],
        },
      ],
      global: { population_count: '3', results: [complete('cards', '3')] },
    })
    const nestedRows = [
      {
        ...row(CARD_A, 'First', 'todo'),
        cells: { ...row(CARD_A, 'First', 'todo').cells, [ESTIMATE.field.field_id]: { number: 1 } },
      },
      {
        ...row(CARD_B, 'Second', 'todo'),
        cells: { ...row(CARD_B, 'Second', 'todo').cells, [ESTIMATE.field.field_id]: { number: 2 } },
      },
      {
        ...row(CARD_C, 'Third', 'doing'),
        cells: { ...row(CARD_C, 'Third', 'doing').cells, [ESTIMATE.field.field_id]: { number: 1 } },
      },
    ]
    const model = buildKanbanModel(
      kanbanResult({
        fields: [TITLE, STATUS, ESTIMATE],
        rows: nestedRows,
        metrics: nested,
      }),
      STATUS.field,
      {},
      ESTIMATE.field
    )

    expect(model.grouping.subgroup).toMatchObject({ fieldKey: 'estimate', name: 'Estimate' })
    expect(model.lanes.map((lane) => lane.key)).toEqual(['todo', 'doing'])
    expect(model.lanes[0]?.populationCount).toBe('2')
    expect(model.lanes[0]?.subgroups?.map((lane) => [lane.key, lane.populationCount])).toEqual([
      ['1', '1'],
      ['2', '1'],
    ])
    expect(model.lanes[0]?.subgroups?.[0]?.cards.map((card) => card.objectRefId)).toEqual([CARD_A])
    expect(model.lanes[0]?.subgroups?.[1]?.cards.map((card) => card.objectRefId)).toEqual([CARD_B])
    expect(model.lanes[1]?.subgroups?.[0]?.cards.map((card) => card.objectRefId)).toEqual([CARD_C])
    expect(model.lanes[0]?.cards).toEqual([])
    expect(model.columns.map((column) => column.key)).toEqual([TITLE.field.field_id])
  })

  it('drops the grouping field from the card, which the lane already states', () => {
    const model = buildKanbanModel(kanbanResult(), STATUS.field)
    expect(model.columns.map((column) => column.key)).toEqual([TITLE_KEY])
    expect(Object.keys(model.lanes[0]!.cards[0]!.row.cells)).toEqual([TITLE_KEY])
  })

  it('discloses hidden lanes, lanes beyond the listed page and non-additive groups', () => {
    const model = buildKanbanModel(
      kanbanResult({
        metrics: metricsSection({
          hidden_group_count: '2',
          groups_has_more: true,
          group_total: '600',
          groups_are_additive: false,
        }),
      }),
      STATUS.field
    )
    expect(model.hiddenGroupCount).toBe('2')
    expect(model.groupsHasMore).toBe(true)
    expect(model.groupTotal).toBe('600')
    expect(model.groupsAreAdditive).toBe(false)
  })

  it('keeps the empty bucket as a lane and places empty cells in it', () => {
    const model = buildKanbanModel(
      kanbanResult({
        rows: [row(CARD_A, 'No status', null)],
        metrics: metricsSection({ groups: [group('todo', '3'), group(null, '1')] }),
      }),
      STATUS.field
    )
    expect(model.lanes.map((lane) => lane.key)).toEqual(['todo', null])
    expect(model.lanes[1]!.cards.map((card) => card.objectRefId)).toEqual([CARD_A])
  })

  it('shows a card of a hidden lane in no lane, without calling it unplaced', () => {
    const model = buildKanbanModel(
      kanbanResult({
        rows: [row(CARD_D, 'Archived', 'archived')],
        metrics: metricsSection({ hidden_group_count: '1' }),
      }),
      STATUS.field
    )
    expect(model.lanes.flatMap((lane) => lane.cards)).toEqual([])
    expect(model.unplacedObjectRefIds).toEqual([])
  })

  it('reports a card matching no lane as unplaced when every lane is listed and none hidden', () => {
    const model = buildKanbanModel(
      kanbanResult({ rows: [row(CARD_A, 'Write spec', 'todo'), row(CARD_D, 'Odd', 'archived')] }),
      STATUS.field
    )
    expect(model.unplacedObjectRefIds).toEqual([CARD_D])
    expect(model.lanes[0]!.cards.map((card) => card.objectRefId)).toEqual([CARD_A])

    const more = buildKanbanModel(
      kanbanResult({
        rows: [row(CARD_D, 'Odd', 'archived')],
        metrics: metricsSection({ groups_has_more: true }),
      }),
      STATUS.field
    )
    expect(more.unplacedObjectRefIds).toEqual([])
  })

  it('reports a card whose grouping value cannot be encoded as unplaced', () => {
    const model = buildKanbanModel(
      kanbanResult({
        fields: [ESTIMATE],
        rows: [
          {
            object_ref_id: CARD_A,
            record_id: 'eeeeeeee-0000-4000-8000-000000000001',
            cells: { [ESTIMATE.field.field_id]: { number: 1e21 } },
          },
        ],
        metrics: metricsSection({
          grouping: {
            field: ESTIMATE.field,
            field_key: 'estimate',
            field_type: 'number',
            name: 'Estimate',
            mode: 'single',
          },
        }),
      }),
      ESTIMATE.field
    )
    expect(model.unplacedObjectRefIds).toEqual([CARD_A])
  })

  it('fails closed when the response is not grouped as requested', () => {
    expect(() => buildKanbanModel(kanbanResult({ metrics: undefined }), STATUS.field)).toThrow(
      KanbanModelError
    )
    expect(() =>
      buildKanbanModel(kanbanResult({ metrics: metricsSection({ grouping: null }) }), STATUS.field)
    ).toThrow(expect.objectContaining({ code: 'grouping_missing' }))
    expect(() => buildKanbanModel(kanbanResult(), ESTIMATE.field)).toThrow(
      expect.objectContaining({ code: 'grouping_mismatch' })
    )
    expect(() =>
      buildKanbanModel(
        kanbanResult({ fields: [kanbanResult().fields[0]!], rows: [] }),
        STATUS.field
      )
    ).toThrow(expect.objectContaining({ code: 'grouping_not_projected' }))
  })

  it('lets the adapter refuse a card field it cannot display', () => {
    expect(() =>
      buildKanbanModel(
        kanbanResult({
          fields: [
            ...kanbanResult().fields,
            {
              field: { scope: 'object', field_id: '55555555-5555-4555-8555-555555555555' },
              field_key: 'links',
              field_type: 'relation',
              name: 'Links',
            },
          ],
        }),
        STATUS.field
      )
    ).toThrow(BoardQueryProjectionAdapterError)
  })
})

const TITLE_KEY = '11111111-1111-4111-8111-111111111111'

describe('mergeProjectedPages', () => {
  it('appends later row pages and keeps the newest metrics', () => {
    const first = kanbanResult({ has_more: true, next_cursor: 'c1' })
    const second = kanbanResult({
      rows: [row(CARD_D, 'Fourth', 'done'), row(CARD_A, 'Write spec', 'todo')],
      metrics: metricsSection({ data_epoch: '2' }),
    })
    const merged = mergeProjectedPages([first, second])
    expect(merged.rows.map((entry) => entry.object_ref_id)).toEqual([
      CARD_A,
      CARD_B,
      CARD_C,
      CARD_D,
    ])
    expect(merged.metrics?.data_epoch).toBe('2')
    expect(merged.has_more).toBe(false)
  })

  it('refuses pages that echo different fields', () => {
    expect(() => mergeProjectedPages([kanbanResult(), kanbanResult({ fields: [STATUS] })])).toThrow(
      expect.objectContaining({ code: 'page_fields_mismatch' })
    )
  })
})

describe('applyKanbanPlacements', () => {
  it('moves only the card and marks the touched lanes stale, keeping server numbers', () => {
    const model = buildKanbanModel(kanbanResult(), STATUS.field)
    const moved = applyKanbanPlacements(
      model,
      new Map([[CARD_A, { laneKey: 'doing', beforeObjectRefId: CARD_C }]])
    )
    expect(moved.lanes[0]!.cards.map((card) => card.objectRefId)).toEqual([CARD_B])
    expect(moved.lanes[1]!.cards.map((card) => card.objectRefId)).toEqual([CARD_A, CARD_C])
    expect(moved.lanes.map((lane) => lane.populationCount)).toEqual(['7', '5', '0'])
    expect(moved.lanes.map((lane) => lane.metricsStale)).toEqual([true, true, false])
  })

  it('appends when the anchor is not loaded', () => {
    const model = buildKanbanModel(kanbanResult(), STATUS.field)
    const moved = applyKanbanPlacements(
      model,
      new Map([[CARD_C, { laneKey: 'todo', beforeObjectRefId: CARD_D }]])
    )
    expect(moved.lanes[0]!.cards.map((card) => card.objectRefId)).toEqual([CARD_A, CARD_B, CARD_C])
  })
})

describe('metric display', () => {
  it('formats server values by kind and unit without arithmetic over cards', () => {
    expect(formatKanbanMetricValue('12345', COUNT_DESCRIPTOR, formatters)).toBe('12,345')
    expect(formatKanbanMetricValue('12.5', SUM_DESCRIPTOR, formatters)).toBe('12.5')
    expect(
      formatKanbanMetricValue(
        '123456',
        { ...SUM_DESCRIPTOR, unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
        formatters
      )
    ).toBe('€1,234.56')
    expect(
      formatKanbanMetricValue(
        '2500',
        { ...SUM_DESCRIPTOR, unit: { kind: 'basis_points' } },
        formatters
      )
    ).toBe('25%')
    // Beyond a double's exact range the exact server string is shown, never a rounded one.
    expect(formatKanbanMetricValue('12345678901234567890', COUNT_DESCRIPTOR, formatters)).toBe(
      '12345678901234567890'
    )
    expect(
      formatKanbanMetricValue(
        '2026-09-25',
        { ...COUNT_DESCRIPTOR, operation: 'min', value_kind: 'date' },
        formatters
      )
    ).toBe('date:2026-09-25')
  })

  it('shifts exact decimals as strings', () => {
    expect(shiftDecimal('5', 2)).toBe('0.05')
    expect(shiftDecimal('-123456', 2)).toBe('-1234.56')
    expect(shiftDecimal('1.5', 1)).toBe('0.15')
  })

  it('pairs descriptors with results by key and never shows a missing result as zero', () => {
    const displays = kanbanMetricDisplays(
      [COUNT_DESCRIPTOR, SUM_DESCRIPTOR],
      [complete('cards', '3'), unavailable('estimate_sum')],
      false,
      formatters
    )
    expect(displays).toEqual([
      expect.objectContaining({ key: 'cards', state: 'complete', displayValue: '3' }),
      expect.objectContaining({ key: 'estimate_sum', state: 'unavailable', displayValue: null }),
    ])
    expect(kanbanMetricDisplays([SUM_DESCRIPTOR], [], false, formatters)[0]).toMatchObject({
      state: 'unavailable',
    })
    expect(
      kanbanMetricDisplays([COUNT_DESCRIPTOR], [complete('cards', '3')], true, formatters)[0]
    ).toMatchObject({ state: 'stale', displayValue: '3' })
  })
})

describe('group field candidates', () => {
  const STATUS_OPTION_FIELD = '66666666-6666-4666-8666-666666666666'
  const schema = loadedSchema([
    {
      fields: [
        entityField(STATUS.field.field_id, 'Status', 'text', {
          is_system: true,
          native_column: 'status',
          key: 'status',
        }),
        entityField('77777777-7777-4777-8777-777777777777', 'Title', 'text', {
          is_system: true,
          native_column: 'title',
          key: 'title',
        }),
        entityField(STATUS_OPTION_FIELD, 'Stage', 'status', {
          scope: 'board_membership',
          writable: true,
          options: [
            {
              id: '88888888-8888-4888-8888-888888888888',
              field_definition_id: STATUS_OPTION_FIELD,
              key: 'lead',
              label: 'Lead',
              color: null,
              sort_order: 0,
              is_default: true,
              archived_at: null,
            },
          ],
        }),
        entityField('99999999-9999-4999-8999-999999999999', 'Tags', 'multi_select'),
      ],
    },
    { type: entityType({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', key: 'note' }), fields: [] },
  ])

  it('lists native status/priority and bounded-key fields, refusing free text', () => {
    if (schema.read_state !== 'loaded') throw new Error('fixture')
    const candidates = kanbanGroupFieldCandidates(schema.data, 'task')
    expect(candidates.map((candidate) => [candidate.name, candidate.unavailable])).toEqual([
      ['Status', null],
      ['Title', 'ungroupable_type'],
      ['Stage', null],
      ['Tags', null],
    ])
    expect(candidates[0]).toMatchObject({ isNative: true, moveCapability: 'movable' })
    expect(candidates[2]).toMatchObject({
      param: `board_membership:${STATUS_OPTION_FIELD}`,
      optionLabels: { lead: 'Lead' },
      moveCapability: 'movable',
    })
    expect(defaultKanbanGroupField(candidates)?.name).toBe('Status')
    expect(defaultKanbanCardField(schema.data, 'task')).toEqual({
      scope: 'object',
      field_id: '77777777-7777-4777-8777-777777777777',
    })
  })

  it('parses only well-formed runtime refs', () => {
    expect(runtimeFieldRefFromParam(`object:${STATUS.field.field_id}`)).toEqual(STATUS.field)
    expect(runtimeFieldRefFromParam('object:status')).toBeNull()
    expect(runtimeFieldRefFromParam('global:x')).toBeNull()
  })
})

describe('option groupings', () => {
  it('reads one lane per option key, and null and [] as the no-value lane', () => {
    expect(laneKeysFromCell('multi_select', { option_keys: ['b', 'a', 'b'] })).toEqual({
      state: 'placed',
      keys: ['b', 'a'],
    })
    expect(laneKeysFromCell('multi_select', { option_keys: [] })).toEqual({
      state: 'placed',
      keys: [null],
    })
    expect(laneKeysFromCell('multi_select', null)).toEqual({ state: 'placed', keys: [null] })
    expect(laneKeysFromCell('status', { option_key: 'lead' })).toEqual({
      state: 'placed',
      keys: ['lead'],
    })
  })

  it('puts a multi_select card in every lane it names (explode)', () => {
    const TAGS = '99999999-9999-4999-8999-999999999999'
    const tags = {
      field: { scope: 'object' as const, field_id: TAGS },
      field_key: 'tags',
      field_type: 'multi_select' as const,
      name: 'Tags',
    }
    const model = buildKanbanModel(
      kanbanResult({
        fields: [kanbanResult().fields[0]!, tags],
        rows: [
          {
            object_ref_id: CARD_A,
            record_id: 'eeeeeeee-0000-4000-8000-000000000001',
            cells: {
              [kanbanResult().fields[0]!.field.field_id]: { text: 'Both' },
              [TAGS]: { option_keys: ['x', 'y'] },
            },
          },
          {
            object_ref_id: CARD_B,
            record_id: 'eeeeeeee-0000-4000-8000-000000000001',
            cells: {
              [kanbanResult().fields[0]!.field.field_id]: { text: 'None' },
              [TAGS]: { option_keys: [] },
            },
          },
        ],
        metrics: metricsSection({
          grouping: {
            field: tags.field,
            field_key: 'tags',
            field_type: 'multi_select',
            name: 'Tags',
            mode: 'explode',
          },
          groups_are_additive: false,
          groups: [group('x', '1'), group('y', '1'), group(null, '1')],
        }),
      }),
      tags.field
    )
    expect(model.lanes.map((lane) => lane.cards.map((card) => card.objectRefId))).toEqual([
      [CARD_A],
      [CARD_A],
      [CARD_B],
    ])
    expect(model.groupsAreAdditive).toBe(false)
    expect(model.unplacedObjectRefIds).toEqual([])
  })
})
