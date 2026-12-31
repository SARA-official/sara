import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import type { BoardQueryResultRead } from '@sara/contracts'
import { runBoardQuery } from '@/lib/api/board-query'
import { moveBoardTimelineRange } from '@/lib/boards/date-view/model'
import boardsMessages from '../../../../messages/en/boards.json'
import { BoardDateView } from '@/features/boards/calendar/BoardDateView'
import dateStyles from '@/features/boards/calendar/BoardDateView.module.css'

vi.mock('@/lib/api/board-query', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/board-query')>()
  return { ...original, runBoardQuery: vi.fn() }
})
vi.mock('@/lib/boards/date-view/model', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/boards/date-view/model')>()
  return { ...original, moveBoardTimelineRange: vi.fn().mockResolvedValue(undefined) }
})
vi.mock('@/features/boards/RecordDetailPanel', () => ({
  RecordDetailPanel: ({
    subject,
    readOnly,
  }: {
    subject: { recordId: string } | null
    readOnly?: boolean
  }) =>
    subject ? (
      <div
        data-testid="record-detail-preview"
        data-record-id={subject.recordId}
        data-read-only={String(readOnly)}
      />
    ) : null,
}))

const boardId = '11111111-1111-4111-8111-111111111111'
const dateId = '22222222-2222-4222-8222-222222222222'
const titleId = '33333333-3333-4333-8333-333333333333'
const relationId = '99999999-9999-4999-8999-999999999998'

describe('BoardDateView', () => {
  it('renders authorized date rows and server count and supports keyboard date navigation', async () => {
    const onAnchorChange = vi.fn()
    vi.mocked(runBoardQuery).mockResolvedValue({
      read_state: 'loaded',
      data: {
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: dateId },
            field_key: 'due_at',
            field_type: 'datetime',
            name: 'Due at',
          },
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
          {
            object_ref_id: '66666666-6666-4666-8666-666666666666',
            record_id: '77777777-7777-4777-8777-777777777777',
            cells: { [dateId]: null, [titleId]: { text: 'Schedule follow-up' } },
          },
        ],
        has_more: false,
        next_cursor: null,
        metrics: {
          descriptors: [{ key: 'date_view_total', field: null }],
          global: {
            population_count: '627',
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
          groups: [
            {
              key: '2026-03-10T12:00:00.000Z',
              population_count: '314',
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
            {
              key: null,
              population_count: '313',
              results: [
                {
                  key: 'date_view_total',
                  state: 'complete',
                  value: '0',
                  empty: true,
                  empty_reason: 'no_objects',
                  population_count: '0',
                  value_count: '0',
                  missing_count: '0',
                },
              ],
            },
          ],
          groups_has_more: false,
        },
      },
    } as unknown as BoardQueryResultRead)

    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardDateView
          boardId={boardId}
          entityTypeKey="task"
          mode="calendar"
          anchor="2026-03-08"
          onAnchorChange={onAnchorChange}
          timeZone="America/New_York"
          dateField={{
            field: { scope: 'object', field_id: dateId },
            fieldKey: 'due_at',
            fieldType: 'datetime',
            name: 'Due at',
          }}
          titleField={{ scope: 'object', field_id: titleId }}
        />
      </NextIntlClientProvider>
    )

    expect(await screen.findByText('Finish review')).toBeInTheDocument()
    expect(screen.getByText('Schedule follow-up')).toBeInTheDocument()
    expect(screen.getByText(/314 records in this range/)).toBeInTheDocument()
    expect(screen.getByTestId('board-dashboard')).toBeInTheDocument()
    expect(
      screen.getByTestId('board-dashboard').querySelector('[data-metric-key="date_view_total"]')
    ).toHaveTextContent('314')
    expect(
      screen
        .getByTestId('board-dashboard')
        .querySelector('[data-time-bucket="2026-03-10T12:00:00.000Z"]')
    ).toHaveTextContent('Mar 10, 2026')
    expect(
      screen
        .getByTestId('board-dashboard')
        .querySelector('[data-time-bucket="2026-03-10T12:00:00.000Z"]')
    ).toHaveTextContent('314')
    expect(
      screen.getByTestId('board-dashboard').querySelector('[data-time-bucket="unscheduled"]')
    ).toHaveTextContent('313')
    expect(screen.getByRole('region', { name: 'Board calendar view' })).toContainElement(
      screen.getByText('Finish review')
    )
    const unscheduledRegion = screen.getByRole('region', { name: 'Unscheduled' })
    expect(unscheduledRegion).toContainElement(screen.getByText('Schedule follow-up'))
    expect(
      screen.getByTestId('board-dashboard').compareDocumentPosition(unscheduledRegion) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      screen.getByRole('region', { name: 'Board calendar view' }).querySelector('[data-calendar-grid="month"]')
    ).toBeTruthy()
    const user = userEvent.setup()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Previous date window' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onAnchorChange).toHaveBeenCalledWith('2026-02-08')
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-04-15' } })
    expect(onAnchorChange).toHaveBeenCalledWith('2026-04-15')
    expect(runBoardQuery).toHaveBeenCalledWith(
      boardId,
      expect.objectContaining({
        limit: 100,
        query: expect.objectContaining({
          grouping: {
            field: { scope: 'object', field_id: dateId },
            mode: 'single',
            hidden_group_keys: [],
          },
          metrics: expect.any(Array),
        }),
      })
    )
  })

  it('renders timeline start/end ranges at the persisted date scale and keeps unscheduled rows', async () => {
    const endId = '88888888-8888-4888-8888-888888888888'
    vi.mocked(runBoardQuery).mockResolvedValue({
      read_state: 'loaded',
      data: {
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: dateId },
            field_key: 'start_on',
            field_type: 'date',
            name: 'Start',
          },
          {
            field: { scope: 'object', field_id: endId },
            field_key: 'end_on',
            field_type: 'date',
            name: 'End',
          },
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
            board_membership_id: '99999999-9999-4999-8999-999999999999',
            cell_tokens: {
              [dateId]: { value_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', value_revision: '2' },
              [endId]: { value_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', value_revision: '3' },
            },
            cells: {
              [dateId]: { date: '2026-03-09' },
              [endId]: { date: '2026-03-12' },
              [titleId]: { text: 'Complete the quarterly review' },
            },
          },
          {
            object_ref_id: '66666666-6666-4666-8666-666666666666',
            record_id: '77777777-7777-4777-8777-777777777777',
            cells: { [dateId]: null, [endId]: null },
          },
        ],
        has_more: false,
        next_cursor: null,
      },
    } as unknown as BoardQueryResultRead)
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardDateView
          boardId={boardId}
          entityTypeKey="task"
          mode="timeline"
          anchor="2026-03-08"
          rangeEndExclusive="2026-03-18"
          timelineScale="quarter"
          titleField={{ scope: 'object', field_id: titleId }}
          schema={{} as never}
          onAnchorChange={vi.fn()}
          timeZone="America/New_York"
          endField={{
            field: { scope: 'object', field_id: endId },
            fieldKey: 'end_on',
            fieldType: 'date',
            name: 'End',
            writable: true,
          }}
          startField={{
            field: { scope: 'object', field_id: dateId },
            fieldKey: 'start_on',
            fieldType: 'date',
            name: 'Start',
            writable: true,
          }}
        />
      </NextIntlClientProvider>
    )

    const scheduledRow = await screen.findByRole('row', {
      name: 'Complete the quarterly review: 2026-03-09 – 2026-03-12',
    })
    const range = within(scheduledRow).getByRole('gridcell', {
      name: 'Complete the quarterly review: 2026-03-09 – 2026-03-12',
    })
    const dateHeader = screen.getByRole('row', { name: /Use a date handle and drop it/ })
    expect(dateHeader.firstElementChild).toHaveStyle({ width: '192px' })
    expect(within(dateHeader).getAllByRole('gridcell')[0]).toHaveStyle({ width: '8px' })
    expect(range).toHaveStyle({ left: '200px', width: '32px' })
    expect(
      within(range).getByRole('button', { name: 'Move date for Complete the quarterly review' })
    ).toBeInTheDocument()
    expect(
      within(range).queryByRole('button', { name: 'Complete the quarterly review' })
    ).not.toBeInTheDocument()
    await userEvent
      .setup()
      .click(within(scheduledRow).getByRole('button', { name: 'Complete the quarterly review' }))
    expect(screen.getByTestId('record-detail-preview')).toHaveAttribute(
      'data-record-id',
      '55555555-5555-4555-8555-555555555555'
    )
    expect(screen.getByRole('region', { name: 'Timeline scale' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Unscheduled' })).toBeInTheDocument()
    expect(screen.getByRole('grid', { name: 'Board timeline view' })).toHaveStyle({
      width: '272px',
    })
    expect(
      screen.getByRole('button', { name: 'Move date for Complete the quarterly review' })
    ).toBeInTheDocument()
    expect(screen.getByRole('gridcell', { name: /March 9, 2026/ })).toBeInTheDocument()
    expect(screen.getByText(/Use a date handle and drop it/)).toBeInTheDocument()
    expect(runBoardQuery).toHaveBeenCalledWith(
      boardId,
      expect.objectContaining({
        query: expect.objectContaining({
          grouping: {
            field: { scope: 'object', field_id: dateId },
            mode: 'single',
            hidden_group_keys: [],
          },
          projection: expect.objectContaining({
            fields: expect.arrayContaining([
              { scope: 'object', field_id: dateId },
              { scope: 'object', field_id: endId },
            ]),
          }),
        }),
      })
    )
  })

  it('moves a quarter-scale timeline range to the adjacent day and stops at the window boundary', async () => {
    const endId = '88888888-8888-4888-8888-888888888888'
    vi.mocked(moveBoardTimelineRange).mockClear()
    vi.mocked(runBoardQuery).mockResolvedValue({
      read_state: 'loaded',
      data: {
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: dateId },
            field_key: 'start_on',
            field_type: 'date',
            name: 'Start',
          },
          {
            field: { scope: 'object', field_id: endId },
            field_key: 'end_on',
            field_type: 'date',
            name: 'End',
          },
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
            board_membership_id: '99999999-9999-4999-8999-999999999999',
            cell_tokens: {
              [dateId]: { value_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', value_revision: '2' },
              [endId]: { value_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', value_revision: '3' },
            },
            cells: {
              [dateId]: { date: '2026-03-09' },
              [endId]: { date: '2026-03-12' },
              [titleId]: { text: 'Complete the quarterly review' },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      },
    } as unknown as BoardQueryResultRead)
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardDateView
          boardId={boardId}
          entityTypeKey="task"
          mode="timeline"
          anchor="2026-03-08"
          rangeEndExclusive="2026-03-18"
          timelineScale="quarter"
          titleField={{ scope: 'object', field_id: titleId }}
          schema={{} as never}
          onAnchorChange={vi.fn()}
          timeZone="America/New_York"
          endField={{
            field: { scope: 'object', field_id: endId },
            fieldKey: 'end_on',
            fieldType: 'date',
            name: 'End',
            writable: true,
          }}
          startField={{
            field: { scope: 'object', field_id: dateId },
            fieldKey: 'start_on',
            fieldType: 'date',
            name: 'Start',
            writable: true,
          }}
        />
      </NextIntlClientProvider>
    )

    const range = await screen.findByRole('gridcell', {
      name: 'Complete the quarterly review: 2026-03-09 – 2026-03-12',
    })
    const handle = screen.getByRole('button', {
      name: 'Move date for Complete the quarterly review',
    })
    const dateHeader = screen.getByRole('row', { name: /Use a date handle and drop it/ })
    const dayCells = within(dateHeader).getAllByRole('gridcell')
    const nextDayCell = within(dateHeader).getByRole('gridcell', {
      name: 'Tuesday, March 10, 2026',
    })
    const rect = (left: number, top: number, width: number, height: number) =>
      ({
        x: left,
        y: top,
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        toJSON: () => ({}),
      }) as DOMRect
    const geometry = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this === handle) return rect(200, 72, 16, 24)
        const dayIndex = dayCells.indexOf(this)
        return dayIndex >= 0 ? rect(192 + dayIndex * 8, 20, 8, 36) : rect(0, 0, 0, 0)
      })
    try {
      fireEvent.keyDown(handle, { code: 'Space', key: ' ' })
      await waitFor(() => expect(range).toHaveClass(dateStyles.dragging!))
      await new Promise((resolve) => setTimeout(resolve, 0))
      fireEvent.keyDown(document, { code: 'ArrowRight', key: 'ArrowRight' })
      await waitFor(() => expect(nextDayCell).toHaveClass(dateStyles.over!))

      for (const dayCell of dayCells.slice(3)) {
        fireEvent.keyDown(document, { code: 'ArrowRight', key: 'ArrowRight' })
        await waitFor(() => expect(dayCell).toHaveClass(dateStyles.over!))
      }
      const lastDayCell = dayCells[dayCells.length - 1]
      fireEvent.keyDown(document, { code: 'ArrowRight', key: 'ArrowRight' })
      await waitFor(() => expect(lastDayCell).toHaveClass(dateStyles.over!))
      fireEvent.keyDown(document, { code: 'Space', key: ' ' })
      await waitFor(() =>
        expect(moveBoardTimelineRange).toHaveBeenCalledWith(
          expect.objectContaining({ targetDay: '2026-03-17' })
        )
      )
      expect(moveBoardTimelineRange).toHaveBeenCalledTimes(1)
    } finally {
      geometry.mockRestore()
    }
  })

  it('renders Timeline relation memberships in every lane and discloses group overflow', async () => {
    const endId = '88888888-8888-4888-8888-888888888888'
    const alphaKey = JSON.stringify(['task', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
    const betaKey = JSON.stringify(['task', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])
    const overflowKey = '__board_relation_overflow__'
    const relationRef = { scope: 'object' as const, field_id: relationId }
    vi.mocked(runBoardQuery).mockResolvedValue({
      read_state: 'loaded',
      data: {
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: dateId },
            field_key: 'start_on',
            field_type: 'date',
            name: 'Start',
          },
          {
            field: { scope: 'object', field_id: endId },
            field_key: 'end_on',
            field_type: 'date',
            name: 'End',
          },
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
            relation_group_keys: [alphaKey, betaKey, overflowKey],
            cells: {
              [dateId]: { date: '2026-03-09' },
              [endId]: { date: '2026-03-12' },
              [titleId]: { text: 'Roadmap' },
            },
          },
          {
            object_ref_id: '66666666-6666-4666-8666-666666666666',
            record_id: '77777777-7777-4777-8777-777777777777',
            relation_group_keys: [null],
            cells: {
              [dateId]: null,
              [endId]: null,
              [titleId]: { text: 'Follow-up' },
            },
          },
        ],
        relation_grouping: {
          field: relationRef,
          field_key: 'related_records',
          name: 'Related records',
          groups: [
            { kind: 'record', key: alphaKey, label: 'Project Alpha' },
            { kind: 'record', key: betaKey, label: 'Project Beta' },
            { kind: 'unassigned', key: null, label: 'Unassigned' },
            { kind: 'overflow', key: overflowKey, label: 'More related records' },
          ],
          group_total: '54',
          groups_has_more: true,
        },
        has_more: false,
        next_cursor: null,
      },
    } as unknown as BoardQueryResultRead)

    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardDateView
          boardId={boardId}
          entityTypeKey="task"
          mode="timeline"
          anchor="2026-03-08"
          rangeEndExclusive="2026-03-18"
          onAnchorChange={vi.fn()}
          timeZone="UTC"
          startField={{
            field: { scope: 'object', field_id: dateId },
            fieldKey: 'start_on',
            fieldType: 'date',
            name: 'Start',
          }}
          endField={{
            field: { scope: 'object', field_id: endId },
            fieldKey: 'end_on',
            fieldType: 'date',
            name: 'End',
          }}
          titleField={{ scope: 'object', field_id: titleId }}
          relationGrouping={relationRef}
        />
      </NextIntlClientProvider>
    )

    expect(await screen.findAllByRole('button', { name: 'Roadmap' })).toHaveLength(3)
    expect(screen.getByRole('rowgroup', { name: 'Project Alpha' })).toBeInTheDocument()
    expect(screen.getByRole('rowgroup', { name: 'Project Beta' })).toBeInTheDocument()
    expect(screen.getByRole('rowgroup', { name: 'Unassigned' })).toBeInTheDocument()
    expect(screen.getByRole('rowgroup', { name: 'More related records' })).toBeInTheDocument()
    expect(screen.getByText(/Showing up to 50 relation groups/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Unscheduled' })).toContainElement(
      screen.getByRole('button', { name: 'Follow-up' })
    )
    expect(runBoardQuery).toHaveBeenCalledWith(
      boardId,
      expect.objectContaining({
        limit: 100,
        query: expect.objectContaining({
          projection: expect.objectContaining({ relation_grouping: relationRef }),
        }),
      })
    )
  })

  it('opens a read-only record preview from a Calendar item', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue({
      read_state: 'loaded',
      data: {
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: dateId },
            field_key: 'due_at',
            field_type: 'date',
            name: 'Due date',
          },
        ],
        rows: [
          {
            object_ref_id: '44444444-4444-4444-8444-444444444444',
            record_id: '55555555-5555-4555-8555-555555555555',
            board_membership_id: '77777777-7777-4777-8777-777777777777',
            cells: { [dateId]: { date: '2026-03-08' } },
          },
        ],
        has_more: false,
        next_cursor: null,
      },
    } as unknown as BoardQueryResultRead)

    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardDateView
          boardId={boardId}
          entityTypeKey="task"
          mode="calendar"
          anchor="2026-03-08"
          onAnchorChange={vi.fn()}
          timeZone="UTC"
          dateField={{
            field: { scope: 'object', field_id: dateId },
            fieldKey: 'due_at',
            fieldType: 'date',
            name: 'Due date',
          }}
          schema={{} as never}
        />
      </NextIntlClientProvider>
    )

    await userEvent.setup().click(await screen.findByRole('button', { name: 'Untitled record' }))
    expect(screen.getByTestId('record-detail-preview')).toHaveAttribute(
      'data-record-id',
      '55555555-5555-4555-8555-555555555555'
    )
    expect(screen.getByTestId('record-detail-preview')).toHaveAttribute('data-read-only', 'true')
  })
})
