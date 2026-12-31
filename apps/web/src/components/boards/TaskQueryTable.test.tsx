import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { expectTargetSize } from '../../../test/a11y/helpers'
import type {
  BoardEntityField,
  BoardQueryProjectedField,
  BoardQueryProjection,
  BoardQueryResultRead,
} from '@sara/contracts'
import boardsMessages from '../../../messages/en/boards.json'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import {
  listBoardRecordAssets,
  listBoardRecordComments,
  readBoardRecord,
} from '@/lib/api/board-records'
import { TaskQueryTable } from '@/features/boards/TaskQueryTable'
import { BoardQueryApiRequestError, runBoardQuery } from '@/lib/api/board-query'
import type { BoardQueryProjectedResult } from '@/features/boards/boardQueryProjectionAdapter'
import { loadedRead } from './__tests__/kanban-fixture'
import {
  entityField,
  entityType,
  loadedSchema,
  NOTE_TYPE_ID,
  TASK_TYPE_ID,
} from './__tests__/entity-schema-fixture'
import { notLoadedValues } from './__tests__/record-detail-fixture'
import type { BoardEntitySchemaState } from '@/features/boards/useBoardEntitySchema'
import buttonStyles from '@/design-system/primitives/Button/Button.module.css'
import type { BoardFieldOptionCatalog } from '@/features/boards/boardFieldOptions'
import { chooseOption } from './__tests__/choose-option'

vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => ({
    hidden: new Set<string>(),
    ready: true,
    saving: false,
    error: false,
    setVisible: vi.fn(),
  }),
}))

const router = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))

vi.mock('@/lib/api/board-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-query')>()
  return { ...actual, runBoardQuery: vi.fn() }
})

vi.mock('@/lib/api/board-entity-values', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-entity-values')>()
  return { ...actual, readBoardObjectValues: vi.fn(), readBoardMembershipValues: vi.fn() }
})

vi.mock('@/lib/api/board-records', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-records')>()
  return {
    ...actual,
    listBoardRecordAssets: vi.fn(),
    listBoardRecordComments: vi.fn(),
    readBoardRecord: vi.fn(),
  }
})

const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const testMessages = {
  boards: boardsMessages,
  status: {
    todo: 'To do',
    inProgress: 'In progress',
    review: 'Review',
    done: 'Done',
  },
  tasks: { priority: { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' } },
}
const titleField = {
  field: { scope: 'object' as const, field_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
  field_key: 'title',
  field_type: 'text' as const,
  name: 'Title',
}
const projection: BoardQueryProjection = { row_mode: 'projected', fields: [titleField.field] }
const recordId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const objectRefId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const membershipId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function projectedRead(entityTypeKey: string): BoardQueryResultRead {
  const data: BoardQueryProjectedResult = {
    storage_present: true,
    mode: 'read_only',
    entity_type_key: entityTypeKey,
    board_id: boardId,
    has_more: false,
    next_cursor: null,
    page_size: 50,
    row_mode: 'projected',
    fields: [titleField],
    rows: [
      {
        object_ref_id: objectRefId,
        record_id: recordId,
        cells: { [titleField.field.field_id]: { text: 'Ship it' } },
        board_membership_id: membershipId,
      },
    ],
  }
  return loadedRead(data)
}

function schemaState(
  entityTypeKey: string,
  extraFields: readonly BoardEntityField[] = []
): BoardEntitySchemaState {
  const isTask = entityTypeKey === 'task'
  const type = entityType({
    id: isTask ? TASK_TYPE_ID : NOTE_TYPE_ID,
    key: entityTypeKey,
    name_singular: isTask ? 'Task' : 'Opportunity',
    name_plural: isTask ? 'Tasks' : 'Opportunities',
    entity_kind: isTask ? 'system' : 'custom',
    backing_type: isTask ? 'native_table' : 'generic_record',
    backing_object_type: isTask ? 'task' : null,
    backing_table: isTask ? 'tasks' : null,
  })
  return {
    status: 'read',
    read: loadedSchema([
      {
        type,
        fields: [
          entityField(titleField.field.field_id, 'Title', 'text', {
            entity_type_id: type.id,
            is_system: isTask,
            native_column: isTask ? 'title' : null,
          }),
          ...extraFields,
        ],
      },
    ]),
  }
}

function renderProjectedTable(entityTypeKey: string) {
  return render(
    <NextIntlClientProvider locale="en" messages={testMessages} timeZone="UTC">
      <TaskQueryTable
        boardId={boardId}
        entityTypeKey={entityTypeKey}
        projection={projection}
        schema={schemaState(entityTypeKey)}
      />
    </NextIntlClientProvider>
  )
}

function notLoaded(): BoardQueryResultRead {
  return {
    read_state: 'not_loaded',
    subject: 'board_query',
    storage_state: 'unknown',
    content_state: 'unavailable',
    mode: 'legacy',
    item_count: 0,
    unavailable: {
      reason: 'rollout_mode_disabled',
      detail: 'SARA_BOARD_ENTITY_SCHEMA_MODE is "legacy"',
      code: 'FEATURE_DISABLED',
    },
    disclosure_lines: [
      'Board query result was not loaded: the flag is off. Not loaded is not empty.',
    ],
    data: null,
  }
}

function loaded(overrides: {
  storagePresent?: boolean
  rows?: Array<Record<string, unknown>>
  hasMore?: boolean
  nextCursor?: string | null
}): BoardQueryResultRead {
  const storagePresent = overrides.storagePresent ?? true
  const rows = overrides.rows ?? []
  const contentState = !storagePresent ? 'unavailable' : rows.length > 0 ? 'populated' : 'empty'
  return {
    read_state: 'loaded',
    subject: 'board_query',
    storage_state: storagePresent ? 'present' : 'absent',
    content_state: contentState,
    mode: 'read_only',
    item_count: rows.length,
    unavailable: null,
    disclosure_lines: storagePresent
      ? rows.length > 0
        ? [`Board query result loaded ${rows.length} entries.`]
        : ['Board query result is empty: the storage exists.']
      : [
          'Board query result storage is absent: the eight BRD3 tables do not exist in this database.',
        ],
    data: {
      storage_present: storagePresent,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: boardId,
      rows,
      has_more: overrides.hasMore ?? false,
      next_cursor: overrides.nextCursor ?? null,
      page_size: 50,
    },
  }
}

const mockedRunBoardQuery = vi.mocked(runBoardQuery)

function renderTable() {
  return render(
    <NextIntlClientProvider locale="en" messages={testMessages}>
      <TaskQueryTable boardId={boardId} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  mockedRunBoardQuery.mockReset()
  router.push.mockReset()
  vi.mocked(readBoardObjectValues).mockReset().mockResolvedValue(notLoadedValues('object'))
  vi.mocked(readBoardMembershipValues)
    .mockReset()
    .mockResolvedValue(notLoadedValues('board_membership'))
  vi.mocked(readBoardRecord)
    .mockReset()
    .mockResolvedValue({ relation_targets: [] } as never)
  vi.mocked(listBoardRecordComments).mockReset().mockResolvedValue([])
  vi.mocked(listBoardRecordAssets).mockReset().mockResolvedValue({ assets: [], next_cursor: null })
})

describe('TaskQueryTable renders the disclosure envelope honestly', () => {
  it('renders the not-loaded disclosure while the rollout flag is legacy', async () => {
    mockedRunBoardQuery.mockResolvedValue(notLoaded())
    renderTable()
    await waitFor(() => expect(screen.getByText(/was not loaded/)).toBeInTheDocument())
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('renders the absent-storage disclosure distinctly from empty', async () => {
    mockedRunBoardQuery.mockResolvedValue(loaded({ storagePresent: false }))
    renderTable()
    await waitFor(() => expect(screen.getByText(/storage is absent/)).toBeInTheDocument())
  })

  it('renders an empty result as a table with a no-match row, not as absent', async () => {
    mockedRunBoardQuery.mockResolvedValue(loaded({ rows: [] }))
    renderTable()
    await waitFor(() => expect(screen.getByText('No tasks match this query.')).toBeInTheDocument())
  })

  it('renders populated rows', async () => {
    mockedRunBoardQuery.mockResolvedValue(
      loaded({
        rows: [
          { id: 'task-1', title: 'Ship it', status: 'todo', priority: 'high', due_date: null },
        ],
      })
    )
    renderTable()
    await waitFor(() => expect(screen.getByText('Ship it')).toBeInTheDocument())
    expect(within(screen.getByRole('table')).getByText('To do')).toBeInTheDocument()
    expect(within(screen.getByRole('table')).getByText('High')).toBeInTheDocument()
  })

  it('localizes native Task status and priority while preserving a same-named custom option', async () => {
    const nativeStatusId = '11111111-1111-4111-8111-111111111111'
    const nativePriorityId = '22222222-2222-4222-8222-222222222222'
    const customStatusId = '33333333-3333-4333-8333-333333333333'
    const nativeStatus: BoardQueryProjectedField = {
      field: { scope: 'object', field_id: nativeStatusId },
      field_key: 'status',
      field_type: 'text',
      name: 'Status',
    }
    const nativePriority: BoardQueryProjectedField = {
      field: { scope: 'object', field_id: nativePriorityId },
      field_key: 'priority',
      field_type: 'text',
      name: 'Priority',
    }
    const customStatus: BoardQueryProjectedField = {
      field: { scope: 'object', field_id: customStatusId },
      field_key: 'board_status',
      field_type: 'status',
      name: 'Status',
    }
    const fields = [titleField, nativeStatus, nativePriority, customStatus]
    const optionCatalog: BoardFieldOptionCatalog = {
      options: new Map([
        [customStatusId, [{ key: 'todo', label: 'Custom backlog', archived: false }]],
      ]),
      required: new Set(),
    }
    mockedRunBoardQuery.mockResolvedValue(
      loadedRead({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: boardId,
        has_more: false,
        next_cursor: null,
        page_size: 50,
        row_mode: 'projected',
        fields,
        rows: [
          {
            object_ref_id: objectRefId,
            record_id: recordId,
            cells: {
              [titleField.field.field_id]: { text: 'Ship it' },
              [nativeStatusId]: { text: 'todo' },
              [nativePriorityId]: { text: 'high' },
              [customStatusId]: { option_key: 'todo' },
            },
            board_membership_id: membershipId,
          },
        ],
      } satisfies BoardQueryProjectedResult)
    )
    const schema = schemaState('task', [
      entityField(nativeStatusId, 'Status', 'text', {
        entity_type_id: TASK_TYPE_ID,
        is_system: true,
        native_column: 'status',
      }),
      entityField(nativePriorityId, 'Priority', 'text', {
        entity_type_id: TASK_TYPE_ID,
        is_system: true,
        native_column: 'priority',
      }),
      entityField(customStatusId, 'Status', 'status', {
        entity_type_id: TASK_TYPE_ID,
        key: 'board_status',
        is_system: false,
        native_column: null,
      }),
    ])

    const tableView = render(
      <NextIntlClientProvider locale="en" messages={testMessages} timeZone="UTC">
        <TaskQueryTable
          boardId={boardId}
          entityTypeKey="task"
          optionCatalog={optionCatalog}
          projection={{ row_mode: 'projected', fields: fields.map((field) => field.field) }}
          schema={schema}
        />
      </NextIntlClientProvider>
    )

    const table = await screen.findByRole('table')
    expect(within(table).getByText('To do')).toBeInTheDocument()
    expect(within(table).getByText('High')).toBeInTheDocument()
    expect(
      within(table).getByText('Custom backlog').closest('[data-option-key="todo"]')
    ).toBeInTheDocument()

    tableView.unmount()
    render(
      <NextIntlClientProvider locale="en" messages={testMessages} timeZone="UTC">
        <TaskQueryTable
          boardId={boardId}
          entityTypeKey="task"
          optionCatalog={optionCatalog}
          projection={{ row_mode: 'projected', fields: fields.map((field) => field.field) }}
          schema={schema}
          view="list"
        />
      </NextIntlClientProvider>
    )
    const list = await screen.findByRole('list')
    expect(within(list).getByText('To do')).toBeInTheDocument()
    expect(within(list).getByText('High')).toBeInTheDocument()
    expect(
      within(list).getByText('Custom backlog').closest('[data-option-key="todo"]')
    ).toBeInTheDocument()
  })

  it('opens Task rows in the canonical Task detail route', async () => {
    mockedRunBoardQuery.mockResolvedValue(projectedRead('task'))
    renderProjectedTable('task')

    fireEvent.click(await screen.findByRole('button', { name: 'Open Ship it' }))

    expect(router.push).toHaveBeenCalledWith('/tasks?task=eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps custom entity rows in the Board record detail panel', async () => {
    mockedRunBoardQuery.mockResolvedValue(projectedRead('opportunity'))
    renderProjectedTable('opportunity')

    fireEvent.click(await screen.findByRole('button', { name: 'Open Ship it' }))

    expect(await screen.findByRole('dialog', { name: 'Ship it' })).toBeInTheDocument()
    expect(router.push).not.toHaveBeenCalled()
  })

  it('shows the transport error message when the request fails', async () => {
    mockedRunBoardQuery.mockRejectedValue(
      new BoardQueryApiRequestError('refused: unknown_field', 400, {
        error: { code: 'unknown_field' },
      })
    )
    renderTable()
    await waitFor(() => expect(screen.getByText('refused: unknown_field')).toBeInTheDocument())
  })

  it('requires an explicit restart when the signed cursor is stale', async () => {
    mockedRunBoardQuery
      .mockRejectedValueOnce(
        new BoardQueryApiRequestError(
          'snapshot changed',
          409,
          { error: { code: 'QUERY_SNAPSHOT_STALE' } },
          'QUERY_SNAPSHOT_STALE'
        )
      )
      .mockResolvedValue(loaded({ rows: [] }))
    renderTable()
    await waitFor(() => expect(screen.getByText('Refresh required')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Refresh query' }))
    await waitFor(() =>
      expect(mockedRunBoardQuery).toHaveBeenLastCalledWith(
        boardId,
        expect.objectContaining({ cursor: null })
      )
    )
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
  })
})

describe('TaskQueryTable builds every request as a BoardQuery AST object, never a raw string', () => {
  it('sends a title "contains" condition when searching', async () => {
    mockedRunBoardQuery.mockResolvedValue(loaded({ rows: [] }))
    renderTable()
    await waitFor(() => expect(mockedRunBoardQuery).toHaveBeenCalledTimes(1))

    fireEvent.change(screen.getByLabelText('Search title…'), { target: { value: 'ship' } })

    await waitFor(() =>
      expect(mockedRunBoardQuery).toHaveBeenLastCalledWith(
        boardId,
        expect.objectContaining({
          query: expect.objectContaining({
            scope: { entity_type_key: 'task', board_id: boardId },
            filter: {
              kind: 'condition',
              field_key: 'title',
              field_type: 'text',
              operator: 'contains',
              value: 'ship',
            },
          }),
        })
      )
    )
  })

  it('combines a status filter with a search term as an "and" group', async () => {
    mockedRunBoardQuery.mockResolvedValue(loaded({ rows: [] }))
    renderTable()
    await waitFor(() => expect(mockedRunBoardQuery).toHaveBeenCalledTimes(1))

    fireEvent.change(screen.getByLabelText('Search title…'), { target: { value: 'ship' } })
    chooseOption(screen.getByLabelText('Filter by status'), 'Done')

    await waitFor(() =>
      expect(mockedRunBoardQuery).toHaveBeenLastCalledWith(
        boardId,
        expect.objectContaining({
          query: expect.objectContaining({
            filter: {
              kind: 'group',
              operator: 'and',
              filters: [
                {
                  kind: 'condition',
                  field_key: 'title',
                  field_type: 'text',
                  operator: 'contains',
                  value: 'ship',
                },
                {
                  kind: 'condition',
                  field_key: 'status',
                  field_type: 'text',
                  operator: 'eq',
                  value: 'done',
                },
              ],
            },
          }),
        })
      )
    )
  })

  it('sends a BoardQuerySort entry when a sortable header is clicked', async () => {
    mockedRunBoardQuery.mockResolvedValue(loaded({ rows: [{ id: 'task-1', title: 'Ship it' }] }))
    renderTable()
    await waitFor(() => expect(screen.getByText('Ship it')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /Title/ }))

    await waitFor(() =>
      expect(mockedRunBoardQuery).toHaveBeenLastCalledWith(
        boardId,
        expect.objectContaining({
          query: expect.objectContaining({
            sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
          }),
        })
      )
    )
  })

  it('requests the next page with the compiler-issued cursor, never a page number', async () => {
    mockedRunBoardQuery.mockResolvedValue(
      loaded({
        rows: [{ id: 'task-1', title: 'Ship it' }],
        hasMore: true,
        nextCursor: 'opaque-cursor',
      })
    )
    renderTable()
    await waitFor(() => expect(screen.getByText('Ship it')).toBeInTheDocument())

    mockedRunBoardQuery.mockResolvedValue(loaded({ rows: [] }))
    const nextButton = screen.getByRole('button', { name: 'Next' })
    expect(nextButton).toHaveAttribute('title', 'Next')
    expect(nextButton.querySelector('svg')).toHaveStyle({
      width: 'var(--sara-icon-size-md)',
      height: 'var(--sara-icon-size-md)',
    })
    await expectTargetSize(nextButton, {
      token: '--sara-density-hit-target',
      source: {
        file: 'src/design-system/primitives/Button/Button.module.css',
        selector: '.sizeMd',
        appliedClass: buttonStyles.sizeMd,
      },
    })
    fireEvent.click(nextButton)

    await waitFor(() =>
      expect(mockedRunBoardQuery).toHaveBeenLastCalledWith(
        boardId,
        expect.objectContaining({ cursor: 'opaque-cursor' })
      )
    )
  })

  it('keeps only explicit row ids selected while moving between query pages', async () => {
    mockedRunBoardQuery.mockImplementation(async (_id, request) =>
      request.cursor === 'second-page-cursor'
        ? loaded({ rows: [{ id: 'task-second', title: 'Second page task' }] })
        : loaded({
            rows: [{ id: 'task-first', title: 'First page task' }],
            hasMore: true,
            nextCursor: 'second-page-cursor',
          })
    )

    renderTable()
    await screen.findByText('First page task')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select row task-first' }))

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Second page task')
    expect(
      screen.queryByRole('checkbox', { name: 'Select row task-first' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select row task-second' }))

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    await screen.findByText('First page task')
    expect(screen.getByRole('checkbox', { name: 'Select row task-first' })).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Second page task')
    expect(screen.getByRole('checkbox', { name: 'Select row task-second' })).toBeChecked()
  })
})
