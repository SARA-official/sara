import {
  BoardQueryProjectedResultResponseSchema,
  type BoardQueryProjectedField,
  type BoardQueryResultResponse,
} from '@sara/contracts'
import { describe, expect, it } from 'vitest'

import {
  BOARD_QUERY_MAX_SORTS,
  BoardQueryProjectionAdapterError,
  formatBoardComputedCell,
  type BoardQueryProjectedResult,
  isProjectedBoardQueryResult,
  projectedResultToPresentation,
  sortingStateToBoardQuerySort,
} from '@/features/boards/boardQueryProjectionAdapter'

const TITLE = '11111111-1111-4111-8111-111111111111'
const ESTIMATE = '22222222-2222-4222-8222-222222222222'
const DONE = '33333333-3333-4333-8333-333333333333'
const DUE = '44444444-4444-4444-8444-444444444444'
const UPDATED = '55555555-5555-4555-8555-555555555555'
const LINK = '66666666-6666-4666-8666-666666666666'
const MAIL = '77777777-7777-4777-8777-777777777777'

const OBJECT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OBJECT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RECORD_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const RECORD_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function field(
  fieldId: string,
  fieldKey: string,
  fieldType: BoardQueryProjectedField['field_type'],
  name: string
): BoardQueryProjectedField {
  return {
    field: { scope: 'object', field_id: fieldId },
    field_key: fieldKey,
    field_type: fieldType,
    name,
  }
}

const FIELDS: BoardQueryProjectedField[] = [
  field(TITLE, 'title', 'text', 'Title'),
  field(ESTIMATE, 'estimate', 'number', 'Estimate'),
  field(DONE, 'done', 'checkbox', 'Done'),
  field(DUE, 'due_on', 'date', 'Due on'),
  field(UPDATED, 'updated_at', 'datetime', 'Updated'),
  field(LINK, 'link', 'url', 'Link'),
  field(MAIL, 'from_email', 'email', 'From'),
]

function projected(overrides: Partial<BoardQueryProjectedResult> = {}): BoardQueryProjectedResult {
  return {
    storage_present: true,
    mode: 'read_only',
    entity_type_key: 'task',
    board_id: null,
    has_more: false,
    next_cursor: null,
    page_size: 50,
    row_mode: 'projected',
    fields: FIELDS,
    rows: [
      {
        object_ref_id: OBJECT_A,
        record_id: RECORD_A,
        cells: {
          [TITLE]: { text: 'Ship it' },
          [ESTIMATE]: { number: 3 },
          [DONE]: { boolean: false },
          [DUE]: { date: '2026-10-01' },
          [UPDATED]: { datetime: '2026-09-25T08:00:00.000Z' },
          [LINK]: { text: 'https://example.test/a' },
          [MAIL]: { text: 'a@example.test' },
        },
      },
      {
        object_ref_id: OBJECT_B,
        record_id: RECORD_B,
        cells: { [TITLE]: null, [ESTIMATE]: { number: null } },
      },
    ],
    ...overrides,
  }
}

function adapterError(run: () => unknown): BoardQueryProjectionAdapterError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(BoardQueryProjectionAdapterError)
    return error as BoardQueryProjectionAdapterError
  }
  throw new Error('Expected the adapter to fail closed.')
}

describe('projectedResultToPresentation', () => {
  it('carries the same format metadata and raw value into table and card columns', () => {
    const config = { format: 'currency', numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } }
    const result = projectedResultToPresentation(projected(), { locale: 'de', configFor: (f) => f.field.field_id === ESTIMATE ? config : undefined })
    const column = result.columns.find((c) => c.key === ESTIMATE)!
    expect(column.fieldConfig).toEqual(config)
    expect(column.numericUnit).toEqual(config.numeric_unit)
    expect(result.rows[0]!.cells[ESTIMATE]).toBe(3)
    expect(column.renderCell!(3, result.rows[0]!)).toBe('3,00 EUR')
  })
  it('keeps computed cells exact, distinguishes unavailable from empty, and never offers edits or sorts', () => {
    const money = field(TITLE, 'total', 'formula', 'Total')
    const date = field(DUE, 'when', 'rollup', 'When')
    const result = projected({
      fields: [{ ...money, writable: true }, date],
      rows: [
        {
          object_ref_id: OBJECT_A,
          record_id: RECORD_A,
          board_membership_id: OBJECT_A,
          cells: {
            [TITLE]: {
              state: 'available',
              type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
              value: '1234567890123456789012345',
            },
            [DUE]: { state: 'available', type: { kind: 'date' }, value: '2026-10-01' },
          },
          cell_tokens: { [TITLE]: null },
        },
        {
          object_ref_id: OBJECT_B,
          record_id: RECORD_B,
          cells: {
            [TITLE]: {
              state: 'available',
              type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
              value: null,
            },
            [DUE]: { state: 'unavailable', reason: 'rollup_incomplete' },
          },
        },
      ],
    })
    expect(BoardQueryProjectedResultResponseSchema.safeParse(result).success).toBe(true)
    const labels = {
      unavailable: 'Unavailable',
      empty: '—',
      checked: 'Yes',
      unchecked: 'No',
      formatDate: (value: string) => `UTC:${value}`,
    }
    const presentation = projectedResultToPresentation(result, {
      sortLabels: { sort: (x) => x, ascending: (x) => x, descending: (x) => x },
      renderComputedCell: (cell) => formatBoardComputedCell(cell, labels),
    })
    expect(
      presentation.columns.every(
        (column) => !column.writable && !column.fieldType && !column.sortable
      )
    ).toBe(true)
    expect(presentation.rows[0].cellTokens).toEqual({})
    expect(
      presentation.columns[0].renderCell?.(presentation.rows[0].cells[TITLE], presentation.rows[0])
    ).toBe('12345678901234567890123.45 EUR')
    expect(
      presentation.columns[1].renderCell?.(presentation.rows[0].cells[DUE], presentation.rows[0])
    ).toBe('UTC:2026-10-01')
    expect(
      presentation.columns[0].renderCell?.(presentation.rows[1].cells[TITLE], presentation.rows[1])
    ).toBe('—')
    expect(
      presentation.columns[1].renderCell?.(presentation.rows[1].cells[DUE], presentation.rows[1])
    ).toBe('Unavailable')
    expect(adapterError(() => projectedResultToPresentation(result)).code).toBe(
      'unsupported_field_type'
    )
    expect(
      adapterError(() =>
        projectedResultToPresentation(
          projected({
            ...result,
            rows: [
              { ...result.rows[0], cells: { ...result.rows[0].cells, [TITLE]: { text: 'wrong' } } },
            ],
          }),
          { renderComputedCell: (cell) => formatBoardComputedCell(cell, labels) }
        )
      ).code
    ).toBe('cell_value_mismatch')
  })

  it('uses a fixture the canonical contract accepts', () => {
    expect(BoardQueryProjectedResultResponseSchema.parse(projected())).toEqual(projected())
  })

  it('keys columns by echoed field_id and heads them with the server name', () => {
    const { columns } = projectedResultToPresentation(projected())
    expect(columns.map((column) => [column.key, column.header])).toEqual([
      [TITLE, 'Title'],
      [ESTIMATE, 'Estimate'],
      [DONE, 'Done'],
      [DUE, 'Due on'],
      [UPDATED, 'Updated'],
      [LINK, 'Link'],
      [MAIL, 'From'],
    ])
    expect(columns.every((column) => column.sortable !== true)).toBe(true)
  })

  it('extracts the one typed member per field type, and null for null or absent cells', () => {
    const { rows } = projectedResultToPresentation(projected())
    expect(rows).toEqual([
      {
        object_ref_id: OBJECT_A,
        recordId: RECORD_A,
        cells: {
          [TITLE]: 'Ship it',
          [ESTIMATE]: 3,
          [DONE]: false,
          [DUE]: '2026-10-01',
          [UPDATED]: '2026-09-25T08:00:00.000Z',
          [LINK]: 'https://example.test/a',
          [MAIL]: 'a@example.test',
        },
      },
      {
        object_ref_id: OBJECT_B,
        recordId: RECORD_B,
        cells: {
          [TITLE]: null,
          [ESTIMATE]: null,
          [DONE]: null,
          [DUE]: null,
          [UPDATED]: null,
          [LINK]: null,
          [MAIL]: null,
        },
      },
    ])
  })

  it('makes columns sortable only with caller-resolved labels, and passes per-type renderers', () => {
    const renderDate = () => 'rendered'
    const { columns } = projectedResultToPresentation(projected(), {
      sortLabels: {
        sort: (header) => `Sort ${header}`,
        ascending: (header) => `${header} ascending`,
        descending: (header) => `${header} descending`,
      },
      renderCell: (fieldType) => (fieldType === 'date' ? renderDate : undefined),
    })
    expect(columns[0]).toMatchObject({
      key: TITLE,
      sortable: true,
      sortLabel: 'Sort Title',
      sortAscendingLabel: 'Title ascending',
      sortDescendingLabel: 'Title descending',
    })
    expect(columns[0].renderCell).toBeUndefined()
    expect(columns[3].renderCell).toBe(renderDate)
  })

  it('passes the editing hints through as sent and never invents them', () => {
    const token = { value_id: 'eeeeeeee-0000-4000-8000-000000000001', value_revision: '5' }
    const base = projected()
    const presentation = projectedResultToPresentation({
      ...base,
      fields: base.fields.map((entry) =>
        entry.field.field_id === TITLE ? { ...entry, writable: true } : entry
      ),
      rows: base.rows.map((row, index) =>
        index === 0
          ? {
              ...row,
              board_membership_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
              // A token for a field the response did not echo is dropped, never kept.
              cell_tokens: {
                [TITLE]: token,
                [DONE]: null,
                '99999999-9999-4999-8999-999999999999': token,
              },
            }
          : row
      ),
    })
    const title = presentation.columns.find((column) => column.key === TITLE)!
    expect(title).toMatchObject({
      writable: true,
      field: { scope: 'object', field_id: TITLE },
      fieldType: 'text',
    })
    expect(presentation.columns.filter((column) => column.writable === true)).toHaveLength(1)
    expect(presentation.rows[0]).toMatchObject({
      membershipId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      cellTokens: { [TITLE]: token, [DONE]: null },
    })
    expect(Object.keys(presentation.rows[0]!.cellTokens!)).toEqual([TITLE, DONE])
    // The second row carries no membership and no tokens: nothing is filled in.
    expect(presentation.rows[1]).not.toHaveProperty('membershipId')
    expect(presentation.rows[1]).not.toHaveProperty('cellTokens')
  })

  it('fails closed on a field type the renderers cannot display', () => {
    const error = adapterError(() =>
      projectedResultToPresentation(
        projected({ fields: [field(TITLE, 'links', 'relation', 'Links')], rows: [] })
      )
    )
    expect(error.code).toBe('unsupported_field_type')
  })

  it('fails closed on a cell keyed by a field the response did not echo', () => {
    const error = adapterError(() =>
      projectedResultToPresentation(
        projected({
          fields: [field(TITLE, 'title', 'text', 'Title')],
          rows: [
            {
              object_ref_id: OBJECT_A,
              record_id: RECORD_A,
              cells: { [TITLE]: { text: 'a' }, [ESTIMATE]: { number: 1 } },
            },
          ],
        })
      )
    )
    expect(error.code).toBe('cell_not_in_fields')
  })

  it('fails closed on a cell whose member does not match the echoed field type', () => {
    const wrongMember = adapterError(() =>
      projectedResultToPresentation(
        projected({
          fields: [field(ESTIMATE, 'estimate', 'number', 'Estimate')],
          rows: [
            { object_ref_id: OBJECT_A, record_id: RECORD_A, cells: { [ESTIMATE]: { text: '3' } } },
          ],
        })
      )
    )
    expect(wrongMember.code).toBe('cell_value_mismatch')

    const wrongPrimitive = adapterError(() =>
      projectedResultToPresentation(
        projected({
          fields: [field(ESTIMATE, 'estimate', 'number', 'Estimate')],
          rows: [
            {
              object_ref_id: OBJECT_A,
              record_id: RECORD_A,
              cells: { [ESTIMATE]: { number: '3' as unknown as number } },
            },
          ],
        })
      )
    )
    expect(wrongPrimitive.code).toBe('cell_value_mismatch')
  })

  it('fails closed on duplicate echoed fields', () => {
    const error = adapterError(() =>
      projectedResultToPresentation(
        projected({
          fields: [field(TITLE, 'title', 'text', 'Title'), field(TITLE, 'title', 'text', 'Title')],
          rows: [],
        })
      )
    )
    expect(error.code).toBe('duplicate_field')
  })

  it('fails closed on duplicate or empty row identity', () => {
    const row = { object_ref_id: OBJECT_A, record_id: RECORD_A, cells: {} }
    expect(
      adapterError(() => projectedResultToPresentation(projected({ rows: [row, row] }))).code
    ).toBe('invalid_row_identity')
    expect(
      adapterError(() =>
        projectedResultToPresentation(projected({ rows: [{ ...row, object_ref_id: '' }] }))
      ).code
    ).toBe('invalid_row_identity')
  })
})

describe('isProjectedBoardQueryResult', () => {
  it('distinguishes the projected shape from the legacy loose rows', () => {
    const legacy: BoardQueryResultResponse = {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: null,
      has_more: false,
      next_cursor: null,
      page_size: 50,
      rows: [{ id: 'task-1' }],
    }
    expect(isProjectedBoardQueryResult(legacy)).toBe(false)
    expect(isProjectedBoardQueryResult(projected())).toBe(true)
  })
})

describe('sortingStateToBoardQuerySort', () => {
  it('translates field_id columns into field_key sorts from the echoed fields only', () => {
    expect(
      sortingStateToBoardQuerySort(
        [
          { id: TITLE, desc: false },
          { id: UPDATED, desc: true },
        ],
        FIELDS
      )
    ).toEqual([
      { field_key: 'title', field_type: 'text', direction: 'asc', nulls: null },
      { field_key: 'updated_at', field_type: 'datetime', direction: 'desc', nulls: null },
    ])
    expect(sortingStateToBoardQuerySort([], FIELDS)).toEqual([])
  })

  it('fails closed on a column the last response did not echo', () => {
    expect(
      adapterError(() => sortingStateToBoardQuerySort([{ id: 'title', desc: false }], FIELDS)).code
    ).toBe('unknown_sort_column')
  })

  it('refuses more than five sorts rather than truncating', () => {
    const sorting = FIELDS.slice(0, BOARD_QUERY_MAX_SORTS + 1).map((entry) => ({
      id: entry.field.field_id,
      desc: false,
    }))
    expect(sorting).toHaveLength(6)
    expect(adapterError(() => sortingStateToBoardQuerySort(sorting, FIELDS)).code).toBe(
      'too_many_sorts'
    )
    expect(sortingStateToBoardQuerySort(sorting.slice(0, 5), FIELDS)).toHaveLength(5)
  })

  it('refuses a duplicate sort column and an unprojectable echoed field type', () => {
    expect(
      adapterError(() =>
        sortingStateToBoardQuerySort(
          [
            { id: TITLE, desc: false },
            { id: TITLE, desc: true },
          ],
          FIELDS
        )
      ).code
    ).toBe('duplicate_sort_column')
    expect(
      adapterError(() =>
        sortingStateToBoardQuerySort(
          [{ id: TITLE, desc: false }],
          [field(TITLE, 'status', 'select', 'Status')]
        )
      ).code
    ).toBe('unsupported_field_type')
  })
})

describe('option-backed cells', () => {
  const STAGE = '88888888-8888-4888-8888-888888888888'
  const TAGS = '99999999-9999-4999-8999-999999999999'
  const optionFields = [
    field(STAGE, 'stage', 'status', 'Stage'),
    field(TAGS, 'tags', 'multi_select', 'Tags'),
  ]

  function optionPage(cells: Record<string, unknown>) {
    return projected({
      fields: optionFields,
      rows: [
        {
          object_ref_id: OBJECT_A,
          record_id: RECORD_A,
          cells: cells as never,
        },
      ],
    })
  }

  it('extracts option_key and option_keys in the order the server sent them', () => {
    const { rows } = projectedResultToPresentation(
      optionPage({ [STAGE]: { option_key: 'lead' }, [TAGS]: { option_keys: ['b', 'a'] } })
    )
    expect(rows[0]!.cells).toEqual({ [STAGE]: 'lead', [TAGS]: ['b', 'a'] })
    const empty = projectedResultToPresentation(
      optionPage({ [STAGE]: null, [TAGS]: { option_keys: [] } })
    )
    expect(empty.rows[0]!.cells).toEqual({ [STAGE]: null, [TAGS]: [] })
  })

  it('fails closed on an option cell of the wrong shape', () => {
    expect(
      adapterError(() =>
        projectedResultToPresentation(optionPage({ [TAGS]: { option_keys: [1] } }))
      ).code
    ).toBe('cell_value_mismatch')
    expect(
      adapterError(() => projectedResultToPresentation(optionPage({ [STAGE]: { text: 'lead' } })))
        .code
    ).toBe('cell_value_mismatch')
  })

  it('passes options and required flags through, and never makes option columns sortable', () => {
    const options = [{ key: 'lead', label: 'Lead', archived: false }]
    const { columns } = projectedResultToPresentation(optionPage({}), {
      sortLabels: { sort: (h) => h, ascending: (h) => h, descending: (h) => h },
      optionsFor: (entry) => (entry.field.field_id === STAGE ? options : undefined),
      requiredFor: (entry) => entry.field.field_id === STAGE,
    })
    expect(columns[0]).toMatchObject({ fieldType: 'status', options, required: true })
    expect(columns[1]).not.toHaveProperty('required')
    expect(columns.every((column) => column.sortable !== true)).toBe(true)
    expect(
      adapterError(() => sortingStateToBoardQuerySort([{ id: STAGE, desc: false }], optionFields))
        .code
    ).toBe('unsupported_field_type')
  })
})
