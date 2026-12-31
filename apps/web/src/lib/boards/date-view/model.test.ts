import { describe, expect, it, vi } from 'vitest'
import type { BoardQueryResultResponse } from '@sara/contracts'
import {
  BoardCellWriteApiRequestError,
  writeBoardCell,
  writeBoardCellBatch,
} from '@/lib/api/board-cell-write'
import {
  buildBoardDateQuery,
  buildBoardTimelineQuery,
  dateViewItemsFromResult,
  moveBoardDateCell,
  moveBoardTimelineRange,
  serverDateViewTotal,
  timelineItemsFromResult,
} from './model'

vi.mock('@/lib/api/board-cell-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-cell-write')>()
  return { ...actual, writeBoardCell: vi.fn(), writeBoardCellBatch: vi.fn() }
})

const boardId = '11111111-1111-4111-8111-111111111111'
const dateId = '22222222-2222-4222-8222-222222222222'
const titleId = '33333333-3333-4333-8333-333333333333'
const dateField = {
  field: { scope: 'object' as const, field_id: dateId },
  fieldKey: 'due_at',
  fieldType: 'datetime' as const,
  name: 'Due at',
}
const endField = {
  field: { scope: 'object' as const, field_id: '66666666-6666-4666-8666-666666666666' },
  fieldKey: 'end_at',
  fieldType: 'date' as const,
  name: 'End date',
}

describe('Board date view query', () => {
  it('combines the saved filter with a timezone-correct half-open window and server metric', () => {
    const query = buildBoardDateQuery({
      boardId,
      entityTypeKey: 'task',
      field: dateField,
      titleField: { scope: 'object', field_id: titleId },
      window: { start: '2026-03-08', endExclusive: '2026-03-09' },
      timeZone: 'America/New_York',
      savedQuery: {
        scope: { board_id: boardId, entity_type_key: 'task' },
        filter: {
          kind: 'condition',
          field_key: 'title',
          field_type: 'text',
          operator: 'contains',
          value: 'urgent',
        },
        sort: [],
      },
    })
    expect(query.filter).toEqual({
      kind: 'group',
      operator: 'and',
      filters: [
        expect.objectContaining({ field_key: 'title' }),
        {
          kind: 'group',
          operator: 'or',
          filters: [
            {
              kind: 'group',
              operator: 'and',
              filters: [
                expect.objectContaining({
                  field_key: 'due_at',
                  operator: 'on_or_after',
                  value: '2026-03-08T05:00:00.000Z',
                }),
                expect.objectContaining({
                  field_key: 'due_at',
                  operator: 'before',
                  value: '2026-03-09T04:00:00.000Z',
                }),
              ],
            },
            expect.objectContaining({ field_key: 'due_at', operator: 'is_empty' }),
          ],
        },
      ],
    })
    expect(query.metrics).toEqual([
      {
        key: 'date_view_total',
        operation: 'count_all',
        field: null,
        filter: expect.objectContaining({
          field_key: 'due_at',
          field_type: 'datetime',
          operator: 'on_or_after',
          value: '2026-03-08T05:00:00.000Z',
        }),
      },
    ])
    expect(query.projection?.fields).toHaveLength(2)
  })

  it('keeps date-only filter values unchanged by the selected timezone', () => {
    const query = buildBoardDateQuery({
      boardId,
      entityTypeKey: 'task',
      field: { ...dateField, fieldType: 'date' },
      window: { start: '2024-02-29', endExclusive: '2024-03-01' },
      timeZone: 'Pacific/Auckland',
    })
    expect(query.filter).toEqual({
      kind: 'group',
      operator: 'or',
      filters: [
        {
          kind: 'group',
          operator: 'and',
          filters: [
            expect.objectContaining({ field_key: 'due_at', value: '2024-02-29' }),
            expect.objectContaining({ field_key: 'due_at', value: '2024-03-01' }),
          ],
        },
        expect.objectContaining({ field_key: 'due_at', operator: 'is_empty' }),
      ],
    })
    expect(query.metrics?.[0]?.filter).toMatchObject({
      field_key: 'due_at',
      field_type: 'date',
      operator: 'on_or_after',
      value: '2024-02-29',
    })
  })

  it('uses only echoed projected cells and server totals', () => {
    const response = {
      row_mode: 'projected',
      fields: [
        { field: dateField.field, field_key: 'due_at', field_type: 'datetime', name: 'Due at' },
        {
          field: { scope: 'object', field_id: titleId },
          field_key: 'title',
          field_type: 'text',
          name: 'Title',
        },
      ],
      rows: [
        {
          object_ref_id: '44444444-4444-4444-8444-444444444444',
          record_id: '55555555-5555-4555-8555-555555555555',
          cells: {
            [dateId]: { datetime: '2026-03-09T03:00:00.000Z' },
            [titleId]: { text: 'Finish review' },
          },
        },
      ],
      metrics: {
        global: {
          results: [
            {
              key: 'date_view_total',
              state: 'complete',
              value: '314',
              empty: false,
              empty_reason: null,
              population_count: '314',
              value_count: '314',
              missing_count: '0',
            },
          ],
        },
      },
    } as unknown as Extract<BoardQueryResultResponse, { row_mode: 'projected' }>
    expect(
      dateViewItemsFromResult(
        response,
        dateField,
        { scope: 'object', field_id: titleId },
        'America/New_York'
      )
    ).toMatchObject([{ day: '2026-03-08', title: 'Finish review' }])
    expect(serverDateViewTotal(response)).toBe('314')
  })

  it('queries overlapping timeline ranges and includes unscheduled rows under the saved filter', () => {
    const query = buildBoardTimelineQuery({
      boardId,
      entityTypeKey: 'task',
      startField: dateField,
      endField,
      window: { start: '2026-03-08', endExclusive: '2026-03-15' },
      timeZone: 'America/New_York',
      savedQuery: {
        scope: { board_id: boardId, entity_type_key: 'task' },
        filter: {
          kind: 'condition',
          field_key: 'title',
          field_type: 'text',
          operator: 'contains',
          value: 'release',
        },
        sort: [],
      },
    })
    expect(query.filter).toMatchObject({
      operator: 'and',
      filters: [
        { field_key: 'title', operator: 'contains', value: 'release' },
        {
          operator: 'or',
          filters: [
            {
              kind: 'group',
              operator: 'and',
              filters: [
                { field_key: 'due_at', operator: 'before' },
                {
                  kind: 'group',
                  operator: 'or',
                  filters: [
                    { field_key: 'end_at', operator: 'on_or_after' },
                    {
                      kind: 'group',
                      operator: 'and',
                      filters: [
                        { field_key: 'due_at', operator: 'on_or_after' },
                        { field_key: 'end_at', operator: 'is_empty' },
                      ],
                    },
                  ],
                },
              ],
            },
            { kind: 'condition', field_key: 'due_at', operator: 'is_empty' },
          ],
        },
      ],
    })
    expect(query.metrics?.[0]?.filter).toMatchObject({
      field_key: 'due_at',
      field_type: 'datetime',
      operator: 'before',
      value: '2026-03-15T04:00:00.000Z',
    })
    expect(query.projection?.include_membership).toBe(true)
    expect(query.metrics).toHaveLength(1)
  })

  it('decodes timeline ranges and keeps unscheduled items separate', () => {
    const response = {
      row_mode: 'projected',
      fields: [
        { field: dateField.field, field_key: 'due_at', field_type: 'datetime', name: 'Start' },
        { field: endField.field, field_key: 'end_at', field_type: 'date', name: 'End' },
      ],
      rows: [
        {
          object_ref_id: '44444444-4444-4444-8444-444444444444',
          record_id: '55555555-5555-4555-8555-555555555555',
          board_membership_id: '77777777-7777-4777-8777-777777777777',
          cell_tokens: {
            [dateId]: { value_id: '88888888-8888-4888-8888-888888888888', value_revision: '2' },
            [endField.field.field_id]: {
              value_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              value_revision: '3',
            },
          },
          cells: {
            [dateId]: { datetime: '2026-03-09T03:00:00.000Z' },
            [endField.field.field_id]: { date: '2026-03-12' },
          },
        },
        {
          object_ref_id: '99999999-9999-4999-8999-999999999999',
          record_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          board_membership_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          cells: { [dateId]: null, [endField.field.field_id]: null },
        },
      ],
      has_more: false,
      next_cursor: null,
    } as unknown as Extract<BoardQueryResultResponse, { row_mode: 'projected' }>
    expect(
      timelineItemsFromResult(response, dateField, endField, null, 'America/New_York')
    ).toMatchObject([
      {
        day: '2026-03-08',
        endDay: '2026-03-12',
        endPresent: true,
        cellToken: { value_revision: '2' },
        endCellToken: { value_revision: '3' },
      },
      { day: null, endDay: null },
    ])
  })

  it('moves a Timeline range with one two-cell CAS and preserves the duration across DST', async () => {
    const item = {
      objectRefId: '44444444-4444-4444-8444-444444444444',
      recordId: '55555555-5555-4555-8555-555555555555',
      boardMembershipId: '77777777-7777-4777-8777-777777777777',
      day: '2026-03-08',
      endDay: '2026-03-10',
      endPresent: true,
      instant: '2026-03-08T06:30:00.000Z',
      endInstant: null,
      title: 'Release window',
      cellToken: { value_id: '88888888-8888-4888-8888-888888888888', value_revision: '2' },
      endCellToken: { value_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', value_revision: '3' },
    }
    vi.mocked(writeBoardCellBatch).mockResolvedValue([] as never)
    await moveBoardTimelineRange({
      boardId,
      item,
      startField: { ...dateField, writable: true },
      endField: { ...endField, writable: true },
      targetDay: '2026-03-09',
      timeZone: 'America/New_York',
    })
    expect(writeBoardCellBatch).toHaveBeenLastCalledWith(boardId, item.boardMembershipId, [
      {
        field: dateField.field,
        expected: item.cellToken,
        value: { datetime: '2026-03-09T05:30:00.000Z' },
      },
      {
        field: endField.field,
        expected: item.endCellToken,
        value: { date: '2026-03-11' },
      },
    ])

    const conflict = new BoardCellWriteApiRequestError(
      'stale range',
      'conflict',
      409,
      'BOARD_VALUE_CONFLICT',
      null
    )
    vi.mocked(writeBoardCellBatch).mockRejectedValue(conflict)
    await expect(
      moveBoardTimelineRange({
        boardId,
        item,
        startField: { ...dateField, writable: true },
        endField: { ...endField, writable: true },
        targetDay: '2026-03-10',
        timeZone: 'America/New_York',
      })
    ).rejects.toBe(conflict)
  })

  it('moves a date using the observed CAS token and surfaces stale-token conflicts', async () => {
    const item = {
      objectRefId: '44444444-4444-4444-8444-444444444444',
      recordId: '55555555-5555-4555-8555-555555555555',
      boardMembershipId: '77777777-7777-4777-8777-777777777777',
      day: '2026-03-08',
      instant: '2026-03-09T03:30:00.000Z',
      title: 'Finish review',
      cellToken: { value_id: '88888888-8888-4888-8888-888888888888', value_revision: '2' },
    }
    vi.mocked(writeBoardCell).mockResolvedValue({} as never)
    await moveBoardDateCell({
      boardId,
      item,
      field: { ...dateField, writable: true },
      targetDay: '2026-03-09',
      timeZone: 'America/New_York',
    })
    expect(writeBoardCell).toHaveBeenLastCalledWith(boardId, item.boardMembershipId, {
      field: dateField.field,
      expected: item.cellToken,
      value: { datetime: '2026-03-10T03:30:00.000Z' },
    })

    const conflict = new BoardCellWriteApiRequestError(
      'stale',
      'conflict',
      409,
      'BOARD_VALUE_CONFLICT',
      null
    )
    vi.mocked(writeBoardCell).mockRejectedValue(conflict)
    await expect(
      moveBoardDateCell({
        boardId,
        item,
        field: { ...dateField, writable: true },
        targetDay: '2026-03-10',
        timeZone: 'America/New_York',
      })
    ).rejects.toBe(conflict)
  })
})
