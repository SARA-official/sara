import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { type BoardFieldOptionCatalog, EMPTY_BOARD_FIELD_OPTION_CATALOG } from '@/features/boards/boardFieldOptions'
import type { BoardQueryProjectedResult } from '@/features/boards/boardQueryProjectionAdapter'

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
const STAGE = '88888888-8888-4888-8888-888888888888'
const TAGS = '99999999-9999-4999-8999-999999999999'
const OBJECT_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBERSHIP_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const TOKEN = { value_id: 'eeeeeeee-0000-4000-8000-000000000001', value_revision: '4' }

const FIELDS: BoardQueryProjectedField[] = [
  {
    field: { scope: 'object', field_id: STAGE },
    field_key: 'stage',
    field_type: 'status',
    name: 'Stage',
    writable: true,
  },
  {
    field: { scope: 'object', field_id: TAGS },
    field_key: 'tags',
    field_type: 'multi_select',
    name: 'Tags',
    writable: true,
  },
]

const PROJECTION: BoardQueryProjection = {
  row_mode: 'projected',
  fields: FIELDS.map((field) => field.field),
}

function catalog(required = false): BoardFieldOptionCatalog {
  return {
    options: new Map([
      [
        STAGE,
        [
          { key: 'lead', label: 'Lead', archived: false },
          { key: 'won', label: 'Won', archived: false },
          { key: 'old', label: 'Old stage', archived: true },
        ],
      ],
      [
        TAGS,
        [
          { key: 'red', label: 'Red', archived: false },
          { key: 'blue', label: 'Blue', archived: false },
          { key: 'gone', label: 'Gone', archived: true },
        ],
      ],
    ]),
    required: new Set(required ? [STAGE] : []),
  }
}

function page(stage: unknown, tags: unknown): BoardQueryProjectedResult {
  return {
    storage_present: true,
    mode: 'read_only',
    entity_type_key: 'task',
    board_id: BOARD,
    has_more: false,
    next_cursor: null,
    page_size: 50,
    row_mode: 'projected',
    fields: FIELDS,
    rows: [
      {
        object_ref_id: OBJECT_A,
        record_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        cells: { [STAGE]: stage as never, [TAGS]: tags as never },
        board_membership_id: MEMBERSHIP_A,
        cell_tokens: { [STAGE]: TOKEN, [TAGS]: null },
      },
    ],
  }
}

function writeResult(value: BoardCellWriteResult['cell']): BoardCellWriteResult {
  return {
    board_id: BOARD,
    board_membership_id: MEMBERSHIP_A,
    object_ref_id: OBJECT_A,
    field: { scope: 'object', field_id: STAGE },
    field_key: 'stage',
    field_type: 'status',
    outcome: value === null ? 'cleared' : 'set',
    cell: value,
    token: value?.token ?? null,
  }
}

const writeMock = vi.mocked(writeBoardCell)

function renderTable(required = false, optionCatalog: BoardFieldOptionCatalog = catalog(required)) {
  return render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      <TaskQueryTable boardId={BOARD} projection={PROJECTION} optionCatalog={optionCatalog} />
    </NextIntlClientProvider>
  )
}

/** The `<label>` of a control — the non-focusable part a pointer user clicks. */
function labelOf(control: HTMLElement): HTMLElement {
  const label = document.querySelector<HTMLElement>(`label[for="${control.id}"]`)
  if (!label) throw new Error('no label')
  return label
}

/**
 * The row's cell under the column headed `column`. Looked up by header, not by position: the
 * table leads with a row-selection column since d379e8fce, so a field's index is not its cell's.
 */
function cellOf(column: 'Stage' | 'Tags'): HTMLElement {
  const index = screen
    .getAllByRole('columnheader')
    .findIndex((header) => header.textContent?.trim() === column)
  if (index < 0) throw new Error(`no column ${column}`)
  const row = document.querySelector(`[data-object-ref-id="${OBJECT_A}"]`) as HTMLElement
  const cell = within(row).getAllByRole('cell')[index]
  if (!cell) throw new Error(`no cell under ${column}`)
  return cell
}

beforeEach(() => {
  vi.mocked(runBoardQuery).mockReset()
  writeMock.mockReset()
})

describe('option-backed cells', { timeout: 30_000 }, () => {
  it('renders option labels, marks archived keys and shows unknown keys, never blank', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead(page({ option_key: 'old' }, { option_keys: ['blue', 'mystery', 'red'] }))
    )
    renderTable()
    await screen.findByText('Old stage')
    expect(cellOf('Stage')).toHaveTextContent('Old stage (archived)')
    const tags = Array.from(cellOf('Tags').querySelectorAll('[data-option-key]')).map(
      (chip) => chip.textContent
    )
    // The user's order, as the server sent it.
    expect(tags).toEqual(['Blue', 'mystery (unknown option)', 'Red'])
  })

  it('edits a status with a single choice of live options and writes option_key', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page({ option_key: 'lead' }, null)))
    writeMock.mockResolvedValue(
      writeResult({
        token: { ...TOKEN, value_revision: '5' },
        value: { option_key: 'won' },
        option_keys: ['won'],
        updated_at: null,
      })
    )
    renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Stage:/ }))
    const group = await screen.findByRole('radiogroup', { name: 'Stage' })
    // Archived options are not offered for a new pick.
    expect(within(group).queryByRole('radio', { name: /Old stage/ })).not.toBeInTheDocument()
    expect(within(group).getByRole('radio', { name: 'No value' })).toBeInTheDocument()
    fireEvent.click(within(group).getByRole('radio', { name: 'Won' }))
    fireEvent.keyDown(within(group).getByRole('radio', { name: 'Won' }), { key: 'Enter' })

    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2]).toEqual({
      field: { scope: 'object', field_id: STAGE },
      expected: TOKEN,
      value: { option_key: 'won' },
    })
    await waitFor(() => expect(cellOf('Stage')).toHaveTextContent('Won'))
  })

  it('clears a status with No value, and offers no clearing on a required field', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page({ option_key: 'lead' }, null)))
    writeMock.mockResolvedValue(writeResult(null))
    const { unmount } = renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Stage:/ }))
    const group = await screen.findByRole('radiogroup', { name: 'Stage' })
    fireEvent.click(within(group).getByRole('radio', { name: 'No value' }))
    fireEvent.keyDown(group, { key: 'Enter' })
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2].value).toBeNull()
    unmount()

    renderTable(true)
    fireEvent.click(await screen.findByRole('button', { name: /Edit Stage:/ }))
    const required = await screen.findByRole('radiogroup', { name: 'Stage' })
    expect(within(required).queryByRole('radio', { name: 'No value' })).not.toBeInTheDocument()
  })

  it('shows a set archived status in the editor, and keeping it writes nothing', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page({ option_key: 'old' }, null)))
    renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Stage:/ }))
    const group = await screen.findByRole('radiogroup', { name: 'Stage' })
    expect(within(group).getByRole('radio', { name: /Old stage/ })).toBeChecked()
    fireEvent.keyDown(group, { key: 'Enter' })
    expect(writeMock).not.toHaveBeenCalled()
  })

  it('edits a multi-select in the order picked, and removes an archived key before saving', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead(page(null, { option_keys: ['gone', 'red'] }))
    )
    writeMock.mockResolvedValue(writeResult(null))
    renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Tags:/ }))
    const group = await screen.findByRole('group', { name: 'Tags' })
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Blue' }))
    fireEvent.keyDown(group, { key: 'Enter' })
    // The archived key is still set: the write path would refuse it, so it is explained, not sent.
    expect(
      await screen.findByText(
        'Remove archived options before saving; they can no longer be picked.'
      )
    ).toBeInTheDocument()
    expect(writeMock).not.toHaveBeenCalled()

    const archived = within(group).getByRole('checkbox', { name: /Gone/ })
    fireEvent.click(archived)
    // Once removed it cannot be picked again.
    expect(archived).toBeDisabled()
    fireEvent.keyDown(group, { key: 'Enter' })
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2]).toEqual({
      field: { scope: 'object', field_id: TAGS },
      expected: null,
      value: { option_keys: ['red', 'blue'] },
    })
  })

  it('writes nothing when a select is closed on its archived value by leaving it', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page({ option_key: 'old' }, null)))
    renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Stage:/ }))
    const group = await screen.findByRole('radiogroup', { name: 'Stage' })
    fireEvent.blur(within(group).getByRole('radio', { name: /Old stage/ }))
    await waitFor(() =>
      expect(screen.queryByRole('radiogroup', { name: 'Stage' })).not.toBeInTheDocument()
    )
    expect(screen.queryByText(/Remove archived options/)).not.toBeInTheDocument()
    expect(writeMock).not.toHaveBeenCalled()
  })

  it('compares multi-select drafts in pick order: the same order writes nothing, another does', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead(page(null, { option_keys: ['red', 'blue'] }))
    )
    writeMock.mockResolvedValue(writeResult(null))
    renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Tags:/ }))
    let group = await screen.findByRole('group', { name: 'Tags' })
    // Blue off and on again: still red, blue — no write.
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Blue' }))
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Blue' }))
    fireEvent.keyDown(group, { key: 'Enter' })
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Tags' })).not.toBeInTheDocument()
    )
    expect(writeMock).not.toHaveBeenCalled()

    // Red off and on again: now blue, red — a change of order, written as picked.
    fireEvent.click(screen.getByRole('button', { name: /Edit Tags:/ }))
    group = await screen.findByRole('group', { name: 'Tags' })
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Red' }))
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Red' }))
    fireEvent.keyDown(group, { key: 'Enter' })
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2].value).toEqual({ option_keys: ['blue', 'red'] })
  })

  it('closes a multi-select that still holds an archived key, toggled back as it was, without a write', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead(page(null, { option_keys: ['gone', 'red'] }))
    )
    renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Tags:/ }))
    const group = await screen.findByRole('group', { name: 'Tags' })
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Red' }))
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Red' }))
    fireEvent.keyDown(group, { key: 'Enter' })
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Tags' })).not.toBeInTheDocument()
    )
    expect(screen.queryByText(/Remove archived options/)).not.toBeInTheDocument()
    expect(writeMock).not.toHaveBeenCalled()
  })
})

describe('option editors — pointer, conflicts and a missing catalog', { timeout: 30_000 }, () => {
  it('toggles a multi-select option by clicking its label, keeping the editor open', async () => {
    const user = userEvent.setup()
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page(null, { option_keys: ['red'] })))
    writeMock.mockResolvedValue(writeResult(null))
    renderTable()
    await user.click(await screen.findByRole('button', { name: /Edit Tags:/ }))
    const group = await screen.findByRole('group', { name: 'Tags' })
    await user.click(labelOf(within(group).getByRole('checkbox', { name: 'Blue' })))
    expect(screen.getByRole('group', { name: 'Tags' })).toBe(group)
    expect(within(group).getByRole('checkbox', { name: 'Blue' })).toBeChecked()
    await user.click(labelOf(within(group).getByRole('checkbox', { name: 'Red' })))
    expect(within(group).getByRole('checkbox', { name: 'Red' })).not.toBeChecked()
    expect(writeMock).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2].value).toEqual({ option_keys: ['blue'] })
  })

  it('picks a single-select option by clicking its label, keeping the editor open', async () => {
    const user = userEvent.setup()
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page({ option_key: 'lead' }, null)))
    writeMock.mockResolvedValue(writeResult(null))
    renderTable()
    await user.click(await screen.findByRole('button', { name: /Edit Stage:/ }))
    const group = await screen.findByRole('radiogroup', { name: 'Stage' })
    await user.click(labelOf(within(group).getByRole('radio', { name: 'Won' })))
    expect(screen.getByRole('radiogroup', { name: 'Stage' })).toBe(group)
    expect(within(group).getByRole('radio', { name: 'Won' })).toBeChecked()
    expect(writeMock).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2].value).toEqual({ option_key: 'won' })
  })

  it('keeps a key the cell no longer holds visible and removable when editing a refused draft', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead(page(null, { option_keys: ['zzz', 'red'] }))
    )
    writeMock
      .mockRejectedValueOnce(
        new BoardCellWriteApiRequestError('conflict', 'conflict', 409, 'BOARD_VALUE_CONFLICT', {
          token: TOKEN,
          value: { option_keys: ['red'] },
          option_keys: ['red'],
          updated_at: null,
        })
      )
      .mockResolvedValueOnce(writeResult(null))
    renderTable()
    fireEvent.click(await screen.findByRole('button', { name: /Edit Tags:/ }))
    let group = await screen.findByRole('group', { name: 'Tags' })
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Blue' }))
    fireEvent.keyDown(group, { key: 'Enter' })
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock.mock.calls[0]![2].value).toEqual({ option_keys: ['zzz', 'red', 'blue'] })

    // The other writer removed the unknown key; "Edit my value" still holds it.
    fireEvent.click(await screen.findByRole('button', { name: 'Edit my value' }))
    group = await screen.findByRole('group', { name: 'Tags' })
    const unknown = within(group).getByRole('checkbox', { name: /zzz/ })
    expect(unknown).toBeChecked()
    fireEvent.click(unknown)
    expect(unknown).not.toBeChecked()
    fireEvent.keyDown(group, { key: 'Enter' })
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(2))
    expect(writeMock.mock.calls[1]![2].value).toEqual({ option_keys: ['red', 'blue'] })
  })

  it('keeps option cells read-only until the option catalog has the field', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead(page({ option_key: 'lead' }, { option_keys: ['red'] }))
    )
    renderTable(false, EMPTY_BOARD_FIELD_OPTION_CATALOG)
    await waitFor(() => expect(cellOf('Stage')).toHaveTextContent('lead'))
    expect(screen.queryByRole('button', { name: /Edit Stage:/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Edit Tags:/ })).not.toBeInTheDocument()
  })
})
