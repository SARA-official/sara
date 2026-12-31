import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoardQueryProjectedField, BoardQueryProjection } from '@sara/contracts'

import boardsMessages from '../../../messages/en/boards.json'
import { runBoardQuery } from '@/lib/api/board-query'
import {
  BoardCellWriteApiRequestError,
  type BoardCellWriteResult,
  writeBoardCell,
} from '@/lib/api/board-cell-write'

import { TaskQueryTable } from '@/features/boards/TaskQueryTable'
import { loadedRead } from './__tests__/kanban-fixture'
import type { BoardQueryProjectedResult } from '@/features/boards/boardQueryProjectionAdapter'
import { chooseOption } from './__tests__/choose-option'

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

vi.mock('@/lib/api/board-cell-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-cell-write')>()
  return { ...actual, writeBoardCell: vi.fn() }
})

const BOARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TITLE = '11111111-1111-4111-8111-111111111111'
const ESTIMATE = '22222222-2222-4222-8222-222222222222'
const DONE = '33333333-3333-4333-8333-333333333333'
const OBJECT_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RECORD_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MEMBERSHIP_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const VALUE_TITLE = 'eeeeeeee-0000-4000-8000-000000000001'
const VALUE_ESTIMATE = 'eeeeeeee-0000-4000-8000-000000000002'

const FIELDS: BoardQueryProjectedField[] = [
  {
    field: { scope: 'object', field_id: TITLE },
    field_key: 'summary',
    field_type: 'text',
    name: 'Summary',
    writable: true,
  },
  {
    field: { scope: 'object', field_id: ESTIMATE },
    field_key: 'estimate',
    field_type: 'number',
    name: 'Estimate',
    writable: true,
  },
  {
    field: { scope: 'board_membership', field_id: DONE },
    field_key: 'done',
    field_type: 'checkbox',
    name: 'Done',
  },
]

const PROJECTION: BoardQueryProjection = {
  row_mode: 'projected',
  fields: FIELDS.map((field) => field.field),
}

function result(withTokens: boolean): BoardQueryProjectedResult {
  return {
    storage_present: true,
    mode: 'read_only',
    entity_type_key: 'task',
    board_id: BOARD,
    has_more: false,
    next_cursor: null,
    page_size: 50,
    row_mode: 'projected',
    fields: withTokens ? FIELDS : FIELDS.map(({ writable: _writable, ...field }) => field),
    rows: [
      {
        object_ref_id: OBJECT_A,
        record_id: RECORD_A,
        cells: {
          [TITLE]: { text: 'Ship it' },
          [ESTIMATE]: { number: 3 },
          [DONE]: { boolean: false },
        },
        ...(withTokens
          ? {
              board_membership_id: MEMBERSHIP_A,
              cell_tokens: {
                [TITLE]: { value_id: VALUE_TITLE, value_revision: '5' },
                [ESTIMATE]: { value_id: VALUE_ESTIMATE, value_revision: '2' },
                [DONE]: null,
              },
            }
          : {}),
      },
    ],
  }
}

function written(value: string, revision: string): BoardCellWriteResult {
  return {
    board_id: BOARD,
    board_membership_id: MEMBERSHIP_A,
    object_ref_id: OBJECT_A,
    field: { scope: 'object', field_id: TITLE },
    field_key: 'summary',
    field_type: 'text',
    outcome: 'set',
    cell: {
      token: { value_id: VALUE_TITLE, value_revision: revision },
      value: { text: value },
      option_keys: [],
      updated_at: '2026-09-25T10:00:00.000Z',
    },
    token: { value_id: VALUE_TITLE, value_revision: revision },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const writeMock = vi.mocked(writeBoardCell)

function renderTable() {
  return render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      <TaskQueryTable boardId={BOARD} projection={PROJECTION} />
    </NextIntlClientProvider>
  )
}

/**
 * The row's Summary cell, found under its column header: the table leads with a row-selection
 * column since d379e8fce, so the first cell is no longer the first field.
 */
function summaryCell(): HTMLElement {
  const index = screen
    .getAllByRole('columnheader')
    .findIndex((header) => header.textContent?.trim() === 'Summary')
  if (index < 0) throw new Error('no Summary column')
  const row = document.querySelector(`[data-object-ref-id="${OBJECT_A}"]`) as HTMLElement
  const cell = within(row).getAllByRole('cell')[index]
  if (!cell) throw new Error('no Summary cell')
  return cell
}

async function openSummaryEditor(key: 'Enter' | 'F2' = 'Enter') {
  const button = await screen.findByRole('button', { name: /Edit Summary:/ })
  button.focus()
  if (key === 'F2') fireEvent.keyDown(button, { key: 'F2' })
  else fireEvent.click(button)
  return screen.findByRole('textbox', { name: 'Summary' })
}

beforeEach(() => {
  vi.mocked(runBoardQuery).mockReset()
  vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(result(true)))
  writeMock.mockReset()
})

describe('TaskQueryTable inline editing', { timeout: 30_000 }, () => {
  it('shows nothing new when the page carries no tokens (every environment today)', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(result(false)))
    renderTable()
    await screen.findByText('Ship it')
    expect(screen.queryByRole('button', { name: /Edit / })).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('renders numbers with the shared locale format', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead({
        ...result(false),
        rows: result(false).rows.map((row) => ({
          ...row,
          cells: { ...row.cells, [ESTIMATE]: { number: 1234.5 } },
        })),
      })
    )
    renderTable()
    expect(await screen.findByText('1,234.5')).toBeInTheDocument()
  })

  it('offers editing only for writable columns with a token on a row with a membership', async () => {
    renderTable()
    await screen.findByRole('button', { name: /Edit Summary:/ })
    expect(screen.getByRole('button', { name: /Edit Estimate:/ })).toBeInTheDocument()
    // `Done` carries a token but the server did not mark it writable: read-only.
    expect(screen.queryByRole('button', { name: /Edit Done:/ })).not.toBeInTheDocument()
  })

  it('opens with Enter or F2, cancels with Escape without writing', async () => {
    renderTable()
    let input = await openSummaryEditor('F2')
    fireEvent.change(input, { target: { value: 'Changed' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument()
    expect(summaryCell()).toHaveTextContent('Ship it')
    await waitFor(() => expect(screen.getByRole('button', { name: /Edit Summary:/ })).toHaveFocus())
    input = await openSummaryEditor('Enter')
    expect(input).toHaveValue('Ship it')
    expect(writeMock).not.toHaveBeenCalled()
  })

  it('commits optimistically with the cell token, then writes against the returned token', async () => {
    const pending = deferred<BoardCellWriteResult>()
    writeMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(written('Third', '7'))
    renderTable()
    const input = await openSummaryEditor()
    fireEvent.change(input, { target: { value: 'Shipped' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(summaryCell()).toHaveTextContent('Shipped')
    expect(summaryCell()).toHaveTextContent('Saving…')
    expect(writeMock).toHaveBeenCalledWith(BOARD, MEMBERSHIP_A, {
      field: { scope: 'object', field_id: TITLE },
      expected: { value_id: VALUE_TITLE, value_revision: '5' },
      value: { text: 'Shipped' },
    })

    await act(async () => pending.resolve(written('Shipped', '6')))
    expect(summaryCell()).not.toHaveTextContent('Saving…')

    const again = await openSummaryEditor()
    fireEvent.change(again, { target: { value: 'Third' } })
    fireEvent.blur(again)
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(2))
    expect(writeMock.mock.calls[1]![2].expected).toEqual({
      value_id: VALUE_TITLE,
      value_revision: '6',
    })
    await waitFor(() => expect(summaryCell()).toHaveTextContent('Third'))
  })

  it('does not write an unchanged value, and an emptied number clears the cell', async () => {
    renderTable()
    const input = await openSummaryEditor()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(writeMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Edit Estimate:/ }))
    const estimate = await screen.findByRole('spinbutton', { name: 'Estimate' })
    fireEvent.change(estimate, { target: { value: 'abc' } })
    fireEvent.keyDown(estimate, { key: 'Enter' })
    // jsdom's number input drops non-numeric text; an empty number clears, which is a real write.
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2]).toMatchObject({ value: null })
  })

  it('on 409 shows the current value, keeps the draft, and re-applies it on request', async () => {
    writeMock
      .mockRejectedValueOnce(
        new BoardCellWriteApiRequestError('conflict', 'conflict', 409, 'BOARD_VALUE_CONFLICT', {
          token: { value_id: VALUE_TITLE, value_revision: '9' },
          value: { text: 'Their title' },
          option_keys: [],
          updated_at: null,
        })
      )
      .mockResolvedValueOnce(written('Mine', '10'))
    renderTable()
    const input = await openSummaryEditor()
    fireEvent.change(input, { target: { value: 'Mine' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(summaryCell()).toHaveTextContent('Their title'))
    const cell = summaryCell()
    expect(cell).toHaveTextContent('Someone else changed this cell')
    expect(cell).toHaveTextContent('Your value: Mine')
    expect(screen.getAllByText(/Summary was changed by someone else/)).toHaveLength(1)

    fireEvent.click(within(cell).getByRole('button', { name: 'Apply my value' }))
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(2))
    expect(writeMock.mock.calls[1]![2]).toEqual({
      field: { scope: 'object', field_id: TITLE },
      expected: { value_id: VALUE_TITLE, value_revision: '9' },
      value: { text: 'Mine' },
    })
    await waitFor(() => expect(summaryCell()).not.toHaveTextContent('Your value'))
    expect(summaryCell()).toHaveTextContent('Mine')
  })

  it('lets the user keep the other value or edit their own draft after a conflict', async () => {
    writeMock.mockRejectedValueOnce(
      new BoardCellWriteApiRequestError('conflict', 'conflict', 409, 'BOARD_VALUE_CONFLICT', null)
    )
    renderTable()
    const input = await openSummaryEditor()
    fireEvent.change(input, { target: { value: 'Mine' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const notice = await screen.findByText(/Someone else changed this cell/)
    const cell = notice.closest('td') as HTMLElement
    fireEvent.click(within(cell).getByRole('button', { name: 'Edit my value' }))
    expect(await screen.findByRole('textbox', { name: 'Summary' })).toHaveValue('Mine')
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Summary' }), { key: 'Escape' })
    fireEvent.click(within(summaryCell()).getByRole('button', { name: 'Keep theirs' }))
    expect(summaryCell()).not.toHaveTextContent('Your value')
  })

  it.each<[string, BoardCellWriteApiRequestError, string]>([
    [
      '403 not writable',
      new BoardCellWriteApiRequestError('no', 'forbidden', 403, 'BOARD_FIELD_NOT_WRITABLE', null),
      'You cannot change Summary here. The previous value is back.',
    ],
    [
      '401 expired session',
      new BoardCellWriteApiRequestError('no', 'unauthenticated', 401, 'UNAUTHORIZED', null),
      'Your session has expired. Sign in again, then change Summary again. The previous value is back.',
    ],
    [
      '503 storage absent',
      new BoardCellWriteApiRequestError(
        'no',
        'unavailable',
        503,
        'VALUE_REVISION_STORAGE_ABSENT',
        null
      ),
      'Editing is unavailable right now. The previous value of Summary is back.',
    ],
    [
      '400 rule violation',
      new BoardCellWriteApiRequestError('no', 'invalid', 400, 'BOARD_VALUE_RULE_VIOLATION', null),
      'The server refused the new value of Summary. The previous value is back.',
    ],
  ])('rolls back a %s with one announcement', async (_label, error, message) => {
    writeMock.mockRejectedValueOnce(error)
    renderTable()
    const input = await openSummaryEditor()
    fireEvent.change(input, { target: { value: 'Refused' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText(message)
    expect(summaryCell()).toHaveTextContent('Ship it')
    expect(summaryCell()).not.toHaveTextContent('Refused')
    expect(screen.getAllByText(message)).toHaveLength(1)
    expect(screen.getAllByRole('status')).toHaveLength(1)
  })
})

describe('TaskQueryTable inline editing keeps cells mounted', { timeout: 30_000 }, () => {
  it('keeps focus on the cell after an Enter commit that writes, while saving and after 200', async () => {
    const pending = deferred<BoardCellWriteResult>()
    writeMock.mockReturnValueOnce(pending.promise)
    renderTable()
    const input = await openSummaryEditor()
    fireEvent.change(input, { target: { value: 'Shipped' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(summaryCell()).toHaveTextContent('Saving…'))
    const button = within(summaryCell()).getByRole('button', { name: /Edit Summary:/ })
    await waitFor(() => expect(button).toHaveFocus())

    await act(async () => pending.resolve(written('Shipped', '6')))
    expect(summaryCell()).not.toHaveTextContent('Saving…')
    // The very same element: the cell was re-rendered, never remounted.
    expect(within(summaryCell()).getByRole('button', { name: /Edit Summary:/ })).toBe(button)
    expect(button).toHaveFocus()
  })

  it("keeps a second open editor and its draft when the first cell's write answers", async () => {
    const pending = deferred<BoardCellWriteResult>()
    writeMock.mockReturnValueOnce(pending.promise)
    renderTable()
    const input = await openSummaryEditor()
    fireEvent.change(input, { target: { value: 'Shipped' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(summaryCell()).toHaveTextContent('Saving…'))

    fireEvent.click(screen.getByRole('button', { name: /Edit Estimate:/ }))
    const estimate = await screen.findByRole('spinbutton', { name: 'Estimate' })
    estimate.focus()
    fireEvent.change(estimate, { target: { value: '8' } })

    await act(async () => pending.resolve(written('Shipped', '6')))
    expect(summaryCell()).not.toHaveTextContent('Saving…')
    expect(screen.getByRole('spinbutton', { name: 'Estimate' })).toBe(estimate)
    expect(estimate).toHaveValue(8)
    expect(estimate).toHaveFocus()
  })

  it('moves focus to the next element on Tab out, and keeps it there through the write', async () => {
    const user = userEvent.setup()
    const pending = deferred<BoardCellWriteResult>()
    writeMock.mockReturnValueOnce(pending.promise)
    renderTable()
    const input = await openSummaryEditor()
    input.focus()
    await user.clear(input)
    await user.type(input, 'Shipped')
    await user.tab()

    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    const next = screen.getByRole('button', { name: /Edit Estimate:/ })
    expect(next).toHaveFocus()
    await act(async () => pending.resolve(written('Shipped', '6')))
    expect(screen.getByRole('button', { name: /Edit Estimate:/ })).toBe(next)
    expect(next).toHaveFocus()
  })

  it('leaves focus where the user moved it when leaving the editor commits a write', async () => {
    const user = userEvent.setup()
    const pending = deferred<BoardCellWriteResult>()
    writeMock.mockReturnValueOnce(pending.promise)
    renderTable()
    const input = await openSummaryEditor()
    input.focus()
    await user.clear(input)
    await user.type(input, 'Shipped')
    const search = screen.getByRole('textbox', { name: 'Search title…' })
    await user.click(search)

    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(search).toHaveFocus()
    await act(async () => pending.resolve(written('Shipped', '6')))
    expect(search).toHaveFocus()
  })

  it('leaves focus where the user moved it when leaving the editor writes nothing', async () => {
    const user = userEvent.setup()
    renderTable()
    const input = await openSummaryEditor()
    input.focus()
    const search = screen.getByRole('textbox', { name: 'Search title…' })
    await user.click(search)

    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument()
    )
    expect(search).toHaveFocus()
    expect(writeMock).not.toHaveBeenCalled()
  })

  it('returns focus to the cell after Escape and after "Apply my value"', async () => {
    writeMock
      .mockRejectedValueOnce(
        new BoardCellWriteApiRequestError('conflict', 'conflict', 409, 'BOARD_VALUE_CONFLICT', {
          token: { value_id: VALUE_TITLE, value_revision: '9' },
          value: { text: 'Their title' },
          option_keys: [],
          updated_at: null,
        })
      )
      .mockResolvedValueOnce(written('Mine', '10'))
    renderTable()
    let input = await openSummaryEditor()
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(screen.getByRole('button', { name: /Edit Summary:/ })).toHaveFocus())

    input = await openSummaryEditor()
    fireEvent.change(input, { target: { value: 'Mine' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(summaryCell()).toHaveTextContent('Their title'))
    const apply = within(summaryCell()).getByRole('button', { name: 'Apply my value' })
    apply.focus()
    fireEvent.click(apply)
    await waitFor(() => expect(summaryCell()).not.toHaveTextContent('Your value'))
    expect(within(summaryCell()).getByRole('button', { name: /Edit Summary:/ })).toHaveFocus()
  })
})

describe(
  'TaskQueryTable inline editing — unreadable conflicts and fresh reads',
  { timeout: 30_000 },
  () => {
    it('never shows a 409 without a readable current value as an empty cell', async () => {
      writeMock.mockRejectedValueOnce(
        new BoardCellWriteApiRequestError('conflict', 'conflict', 409, 'BOARD_VALUE_CONFLICT', null)
      )
      renderTable()
      const input = await openSummaryEditor()
      fireEvent.change(input, { target: { value: 'Mine' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await screen.findByText(/its current value cannot be shown here/)
      const cell = summaryCell()
      // What the cell showed before, not the empty-cell dash.
      expect(within(cell).getByRole('button', { name: /Edit Summary:/ })).toHaveTextContent(
        'Ship it'
      )
      expect(cell).not.toHaveTextContent('it now shows their value')
      expect(cell).toHaveTextContent('Your value: Mine')
      expect(
        screen.getAllByText(
          'Summary was changed by someone else, and its current value cannot be shown. Reload to see it; your value is kept to apply again.'
        )
      ).toHaveLength(1)
    })

    it('keeps a write in flight across a fresh read, then settles it with its answer', async () => {
      const pending = deferred<BoardCellWriteResult>()
      writeMock.mockReturnValueOnce(pending.promise)
      renderTable()
      const input = await openSummaryEditor()
      fireEvent.change(input, { target: { value: 'Shipped' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(summaryCell()).toHaveTextContent('Saving…'))

      // A fresh read of the same page arrives (still carrying the old value) while the write is open.
      vi.mocked(runBoardQuery).mockResolvedValueOnce(loadedRead(result(true)))
      chooseOption(screen.getByRole('combobox', { name: 'Filter by status' }), 'To do')
      await waitFor(() => expect(vi.mocked(runBoardQuery)).toHaveBeenCalledTimes(2))
      await screen.findByRole('button', { name: /Edit Summary:/ })
      expect(summaryCell()).toHaveTextContent('Shipped')
      expect(summaryCell()).toHaveTextContent('Saving…')

      await act(async () => pending.resolve(written('Shipped', '6')))
      expect(summaryCell()).not.toHaveTextContent('Saving…')
      expect(summaryCell()).toHaveTextContent('Shipped')

      // The next edit writes against the token the answer returned, not the fresh read's.
      writeMock.mockResolvedValueOnce(written('Third', '7'))
      const again = await openSummaryEditor()
      fireEvent.change(again, { target: { value: 'Third' } })
      fireEvent.keyDown(again, { key: 'Enter' })
      await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(2))
      expect(writeMock.mock.calls[1]![2].expected).toEqual({
        value_id: VALUE_TITLE,
        value_revision: '6',
      })
    })

    it('after a fresh read, a refused write falls back to that read and says so once', async () => {
      const pending = deferred<BoardCellWriteResult>()
      writeMock.mockReturnValueOnce(pending.promise)
      renderTable()
      const input = await openSummaryEditor()
      fireEvent.change(input, { target: { value: 'Refused' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(summaryCell()).toHaveTextContent('Saving…'))

      vi.mocked(runBoardQuery).mockResolvedValueOnce(loadedRead(result(true)))
      chooseOption(screen.getByRole('combobox', { name: 'Filter by status' }), 'To do')
      await waitFor(() => expect(vi.mocked(runBoardQuery)).toHaveBeenCalledTimes(2))
      await screen.findByRole('button', { name: /Edit Summary:/ })
      expect(summaryCell()).toHaveTextContent('Refused')

      await act(async () =>
        pending.reject(
          new BoardCellWriteApiRequestError(
            'no',
            'invalid',
            400,
            'BOARD_VALUE_RULE_VIOLATION',
            null
          )
        )
      )
      const message = 'The server refused the new value of Summary. The previous value is back.'
      await screen.findByText(message)
      expect(screen.getAllByText(message)).toHaveLength(1)
      expect(summaryCell()).toHaveTextContent('Ship it')
      expect(summaryCell()).not.toHaveTextContent('Refused')
    })
  }
)
