import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import type {
  BoardQueryGrouping,
  BoardQueryMetric,
  BoardQueryResultRead,
  BoardViewMetric,
} from '@sara/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import { runBoardQuery } from '@/lib/api/board-query'
import { TaskQueryTable, type TaskQueryTableProps } from '@/features/boards/TaskQueryTable'

// TaskQueryTable navigates Task rows through the App Router (BRD-UX-105).
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/boards',
}))

vi.mock('@/lib/api/board-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-query')>()
  return { ...actual, runBoardQuery: vi.fn() }
})

const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const fieldId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const objectRefId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const recordId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const mockedRunBoardQuery = vi.mocked(runBoardQuery)

function loaded(data: NonNullable<BoardQueryResultRead['data']>): BoardQueryResultRead {
  return {
    read_state: 'loaded',
    subject: 'board_query',
    storage_state: 'present',
    content_state: data.rows.length ? 'populated' : 'empty',
    mode: 'read_only',
    item_count: data.rows.length,
    unavailable: null,
    disclosure_lines: [],
    data,
  }
}

function renderQueryView(
  view: 'table' | 'list',
  props: Partial<Omit<TaskQueryTableProps, 'boardId' | 'view'>> = {}
) {
  return render(
    <NextIntlClientProvider
      locale="en"
      messages={{
        boards: boardsMessages,
        status: { todo: 'To do', inProgress: 'In progress', review: 'Review', done: 'Done' },
        tasks: { priority: { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' } },
      }}
    >
      <TaskQueryTable boardId={boardId} view={view} {...props} />
    </NextIntlClientProvider>
  )
}

function renderList(props: Partial<Omit<TaskQueryTableProps, 'boardId' | 'view'>> = {}) {
  return renderQueryView('list', props)
}

beforeEach(() => {
  mockedRunBoardQuery.mockReset()
})

describe('TaskQueryTable List view', () => {
  it('shows the same legacy query page and sends sort changes through the canonical query', async () => {
    const user = userEvent.setup()
    mockedRunBoardQuery.mockResolvedValue(
      loaded({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: boardId,
        rows: [{ id: 'task-a', title: 'Ship it', status: 'todo' }],
        has_more: false,
        next_cursor: null,
        page_size: 50,
      })
    )
    renderList()

    const list = await screen.findByRole('list')
    expect(within(list).getByText('Ship it')).toBeInTheDocument()
    expect(within(list).getByText('To do')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(mockedRunBoardQuery.mock.calls[0][1].query.scope.board_id).toBe(boardId)

    await user.click(screen.getByRole('button', { name: 'Sort Title' }))
    await waitFor(() =>
      expect(mockedRunBoardQuery.mock.lastCall?.[1].query.sort).toEqual([
        { field_key: 'title', field_type: 'text', direction: 'asc', nulls: null },
      ])
    )
    expect(screen.getByRole('button', { name: 'Title, sorted ascending' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  it('renders projected cells from the same echoed fields and rows', async () => {
    mockedRunBoardQuery.mockResolvedValue(
      loaded({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: boardId,
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: fieldId },
            field_key: 'title',
            field_type: 'text',
            name: 'Name',
          },
        ],
        rows: [
          {
            object_ref_id: objectRefId,
            record_id: recordId,
            cells: { [fieldId]: { text: 'Projected task' } },
          },
        ],
        has_more: false,
        next_cursor: null,
        page_size: 50,
      })
    )
    renderList()

    const list = await screen.findByRole('list')
    expect(within(list).getByText('Projected task')).toBeInTheDocument()
    expect(within(list).getByText('Name')).toBeInTheDocument()
    expect(list.querySelector(`[data-object-ref-id="${objectRefId}"]`)).toBeInTheDocument()
  })

  it('requests saved metrics and displays the server full-set result below a paginated row page', async () => {
    const metrics: BoardQueryMetric[] = [
      { key: 'all_records', operation: 'count_all', field: null, filter: null },
    ]
    const savedMetrics: BoardViewMetric[] = [
      {
        key: 'all_records',
        operation: 'count_all',
        field: null,
        filter: null,
        label: 'All records',
        format: null,
        placement: 'footer',
      },
    ]
    mockedRunBoardQuery.mockResolvedValue(
      loaded({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: boardId,
        rows: [{ id: 'task-a', title: 'First page record', status: 'todo' }],
        has_more: true,
        next_cursor: 'next-page',
        page_size: 1,
        metrics: {
          state: 'complete',
          as_of: '2026-09-29T00:00:00.000Z',
          data_epoch: '1',
          descriptors: [
            {
              key: 'all_records',
              operation: 'count_all',
              field: null,
              filtered: false,
              value_kind: 'count',
              unit: null,
            },
          ],
          grouping: null,
          groups_are_additive: true,
          global: {
            population_count: '124',
            results: [
              {
                key: 'all_records',
                state: 'complete',
                value: '124',
                empty: false,
                empty_reason: null,
                population_count: '124',
                value_count: '124',
                missing_count: '0',
              },
            ],
          },
          groups: [],
          group_total: null,
          hidden_group_count: null,
          groups_has_more: false,
        },
      })
    )
    renderList({ metrics, savedMetrics, pageSize: 1 })

    const footer = await screen.findByTestId('board-query-metric-footer')
    expect(within(footer).getByText('All records')).toBeInTheDocument()
    expect(within(footer).getByText('124')).toBeInTheDocument()
    expect(await screen.findByText('First page record')).toBeInTheDocument()
    expect(mockedRunBoardQuery.mock.calls[0][1]).toMatchObject({
      limit: 1,
      query: { metrics },
    })
  })

  it.each(['table', 'list'] as const)(
    'groups the loaded %s page while showing server full-set group and global metrics',
    async (view) => {
      const metrics: BoardQueryMetric[] = [
        { key: 'all_records', operation: 'count_all', field: null, filter: null },
      ]
      const savedMetrics: BoardViewMetric[] = [
        {
          key: 'all_records',
          operation: 'count_all',
          field: null,
          filter: null,
          label: 'All records',
          format: null,
          placement: 'footer',
        },
      ]
      const grouping: BoardQueryGrouping = {
        field: { scope: 'object', field_id: fieldId },
        mode: 'single',
        hidden_group_keys: [],
        group_order: 'alphabetical',
        show_empty_groups: false,
      }
      mockedRunBoardQuery.mockResolvedValue(
        loaded({
          storage_present: true,
          mode: 'read_only',
          entity_type_key: 'task',
          board_id: boardId,
          rows: [{ id: 'task-a', title: 'One loaded task', status: 'todo' }],
          has_more: true,
          next_cursor: 'next-page',
          page_size: 1,
          metrics: {
            state: 'complete',
            as_of: '2026-09-29T00:00:00.000Z',
            data_epoch: '1',
            descriptors: [
              {
                key: 'all_records',
                operation: 'count_all',
                field: null,
                filtered: false,
                value_kind: 'count',
                unit: null,
              },
            ],
            grouping: {
              field: { scope: 'object', field_id: fieldId },
              field_key: 'status',
              field_type: 'text',
              name: 'Status',
              mode: 'single',
              group_order: 'alphabetical',
              show_empty_groups: false,
            },
            groups_are_additive: true,
            global: {
              population_count: '204',
              results: [
                {
                  key: 'all_records',
                  state: 'complete',
                  value: '204',
                  empty: false,
                  empty_reason: null,
                  population_count: '204',
                  value_count: '204',
                  missing_count: '0',
                },
              ],
            },
            groups: [
              {
                key: 'todo',
                population_count: '124',
                results: [
                  {
                    key: 'all_records',
                    state: 'complete',
                    value: '124',
                    empty: false,
                    empty_reason: null,
                    population_count: '124',
                    value_count: '124',
                    missing_count: '0',
                  },
                ],
              },
              {
                key: 'done',
                population_count: '80',
                results: [
                  {
                    key: 'all_records',
                    state: 'complete',
                    value: '80',
                    empty: false,
                    empty_reason: null,
                    population_count: '80',
                    value_count: '80',
                    missing_count: '0',
                  },
                ],
              },
            ],
            group_total: '2',
            hidden_group_count: '0',
            groups_has_more: false,
          },
        })
      )

      renderQueryView(view, { grouping, metrics, savedMetrics, pageSize: 1 })

      const groups = await screen.findAllByTestId('board-query-group')
      expect(groups).toHaveLength(2)
      expect(groups[0]).toHaveAttribute('data-population-count', '124')
      expect(groups[0]).toHaveTextContent('Status: todo')
      expect(groups[0]).toHaveTextContent('Records: 124')
      expect(groups[1]).toHaveAttribute('data-population-count', '80')
      expect(
        within(groups[1]!).getByText('No records from this group are on the loaded page.')
      ).toBeInTheDocument()
      expect(screen.getByTestId('board-query-group-summary')).toHaveAttribute(
        'data-group-total',
        '2'
      )
      const footer = screen.getByTestId('board-query-metric-footer')
      expect(within(footer).getByText('204')).toBeInTheDocument()
      expect(screen.getByText('One loaded task')).toBeInTheDocument()
      expect(mockedRunBoardQuery.mock.calls[0][1]).toMatchObject({
        limit: 1,
        query: { grouping, metrics },
      })
    }
  )
})
