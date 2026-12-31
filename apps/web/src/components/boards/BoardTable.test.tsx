import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Updater } from '@tanstack/react-table'
import { describe, expect, it, vi } from 'vitest'

import { runAxe } from '../../../test/a11y/axe'
import { BoardTable } from '@/features/boards/BoardTable'
import {
  type BoardPresentationColumn,
  type BoardPresentationRow,
  formatBoardNumber,
} from '@/features/boards/boardPresentation'
import { chooseOption } from './__tests__/choose-option'

const columns: readonly BoardPresentationColumn[] = [
  {
    key: 'title',
    header: 'Title',
    sortable: true,
    sortLabel: 'Sort by title',
    sortAscendingLabel: 'Title sorted ascending',
    sortDescendingLabel: 'Title sorted descending',
  },
  { key: 'status', header: 'Status' },
]

const rows: readonly BoardPresentationRow[] = [
  { object_ref_id: 'task-z', cells: { title: 'Zulu', status: null } },
  { object_ref_id: 'task-a', cells: { title: 'Alpha', status: { unsafe: true } } },
]

const emptyState = { title: 'No entries', description: 'Change the current view.' }
const selectionLabels = {
  clearPage: 'Clear selected rows on this page',
  selectPage: 'Select rows on this page',
  row: (objectRefId: string) => `Select row ${objectRefId}`,
}

describe('BoardTable', () => {
  it('renders and edits saved column order, visibility, width and pinning', async () => {
    const user = userEvent.setup()
    const onColumnLayoutChange = vi.fn()
    const labels = {
      title: 'Saved column layout',
      show: (column: string) => `Show ${column}`,
      hide: (column: string) => `Hide ${column}`,
      moveEarlier: (column: string) => `Move ${column} earlier`,
      moveLater: (column: string) => `Move ${column} later`,
      moveEarlierButton: 'Move earlier',
      moveLaterButton: 'Move later',
      width: (column: string) => `Width for ${column}`,
      pin: (column: string) => `Pin ${column}`,
      pinNone: 'Not pinned',
      pinLeft: 'Left',
      pinRight: 'Right',
    }
    render(
      <BoardTable
        caption="Board entries"
        columns={columns}
        columnLayout={[
          { key: 'title', order: 1, widthPx: 450, pinned: 'left', visible: false },
          { key: 'status', order: 0, widthPx: 320, pinned: 'none', visible: true },
        ]}
        columnLayoutLabels={labels}
        onColumnLayoutChange={onColumnLayoutChange}
        emptyState={emptyState}
        rows={rows}
      />
    )

    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Status',
    ])
    await user.click(screen.getByRole('checkbox', { name: 'Show Title' }))
    expect(onColumnLayoutChange).toHaveBeenLastCalledWith([
      { key: 'status', order: 0, widthPx: 320, pinned: 'none', visible: true },
      { key: 'title', order: 1, widthPx: 450, pinned: 'left', visible: true },
    ])

    await user.click(screen.getByRole('button', { name: 'Move Title earlier' }))
    expect(onColumnLayoutChange).toHaveBeenLastCalledWith([
      { key: 'title', order: 0, widthPx: 450, pinned: 'left', visible: false },
      { key: 'status', order: 1, widthPx: 320, pinned: 'none', visible: true },
    ])
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Width for Status' }), {
      target: { value: '600' },
    })
    expect(onColumnLayoutChange.mock.calls.at(-1)?.[0]).toContainEqual({
      key: 'status',
      order: 0,
      widthPx: 600,
      pinned: 'none',
      visible: true,
    })
    chooseOption(screen.getByRole('combobox', { name: 'Pin Status' }), 'Right')
    expect(onColumnLayoutChange.mock.calls.at(-1)?.[0]).toContainEqual({
      key: 'status',
      order: 0,
      widthPx: 320,
      pinned: 'right',
      visible: true,
    })
  })

  it('keeps stable object identity and preserves caller order after a sort request', async () => {
    const user = userEvent.setup()
    const onSortingChange = vi.fn()
    const view = render(
      <BoardTable
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={onSortingChange}
        rows={rows}
      />
    )
    const stableRow = view.container.querySelector('[data-object-ref-id="task-z"]')

    await user.tab()
    await user.tab()
    await user.keyboard('{Enter}')

    expect(onSortingChange).toHaveBeenCalledTimes(1)
    const update = onSortingChange.mock.calls[0][0] as Updater<never[]>
    expect(typeof update === 'function' ? update([]) : update).toEqual([
      { id: 'title', desc: false },
    ])
    const renderedTitles = within(screen.getByRole('table')).getAllByRole('row').slice(1)
    expect(renderedTitles.map((row) => row.textContent)).toEqual(['Zulu—', 'Alpha—'])

    view.rerender(
      <BoardTable
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={onSortingChange}
        rows={[{ ...rows[0], cells: { ...rows[0].cells, status: 'Open' } }, rows[1]]}
      />
    )
    expect(view.container.querySelector('[data-object-ref-id="task-z"]')).toBe(stableRow)
  })

  it('provides table semantics, an accessible scroll region, and no inferred total', () => {
    const view = render(
      <BoardTable
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={vi.fn()}
        rows={rows}
      />
    )

    expect(screen.getByRole('region', { name: 'Board entries' })).toHaveAttribute('tabindex', '0')
    expect(screen.getByRole('table', { name: 'Board entries' })).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader')).toHaveLength(2)
    expect(screen.getByRole('columnheader', { name: 'Title' })).toHaveAttribute('aria-sort', 'none')
    expect(screen.getByRole('button', { name: 'Sort by title' })).toBeInTheDocument()
    expect(view.container).not.toHaveTextContent(/2 (?:entries|items|rows|total)/i)
  })

  it('renders the empty state inside the table', () => {
    render(
      <BoardTable caption="Board entries" columns={columns} emptyState={emptyState} rows={[]} />
    )

    expect(screen.getByRole('table', { name: 'Board entries' })).toBeInTheDocument()
    expect(screen.getByText('No entries')).toBeInTheDocument()
    expect(screen.getByText('Change the current view.')).toBeInTheDocument()
  })

  it('selects exact visible object references and preserves off-page selections', async () => {
    const user = userEvent.setup()
    const onSelectionChange = vi.fn()
    const view = render(
      <BoardTable
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        rows={rows}
        selection={{
          onChange: onSelectionChange,
          selectedIds: ['task-off-page'],
          labels: selectionLabels,
        }}
      />
    )

    expect(screen.getByRole('checkbox', { name: 'Select rows on this page' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select row task-z' }))
    expect(onSelectionChange).toHaveBeenLastCalledWith(['task-off-page', 'task-z'])
    await user.click(screen.getByRole('checkbox', { name: 'Select rows on this page' }))
    expect(onSelectionChange).toHaveBeenLastCalledWith(['task-off-page', 'task-z', 'task-a'])

    view.rerender(
      <BoardTable
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        rows={rows}
        selection={{
          onChange: onSelectionChange,
          selectedIds: ['task-off-page', 'task-z', 'task-a'],
          labels: selectionLabels,
        }}
      />
    )
    expect(
      screen.getByRole('checkbox', { name: 'Clear selected rows on this page' })
    ).toHaveAttribute('aria-checked', 'true')
  })

  it('has no axe violations when populated or empty', async () => {
    const populated = render(
      <BoardTable
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={vi.fn()}
        rows={rows}
        selection={{ onChange: vi.fn(), selectedIds: ['task-z'], labels: selectionLabels }}
        sorting={[{ id: 'title', desc: false }]}
      />
    )
    expect(screen.getByRole('columnheader', { name: 'Title' })).toHaveAttribute(
      'aria-sort',
      'ascending'
    )
    expect(screen.getByRole('button', { name: 'Title sorted ascending' })).toBeInTheDocument()
    expect(populated.container.querySelector('[data-sort-direction="asc"]')).toBeInTheDocument()
    expect((await runAxe(populated.container)).violations).toEqual([])
    populated.unmount()

    const empty = render(
      <BoardTable
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        rows={[]}
        selection={{ onChange: vi.fn(), selectedIds: [], labels: selectionLabels }}
      />
    )
    expect(screen.getByRole('checkbox', { name: 'Select rows on this page' })).toBeDisabled()
    expect((await runAxe(empty.container)).violations).toEqual([])
  })
})

describe('BoardTable Open column', () => {
  const openRecord = { text: 'Open', label: () => 'Open row', onOpen: vi.fn() }

  it('adds exactly one header cell for every body cell it adds', () => {
    render(
      <BoardTable
        caption="Tasks"
        columns={[
          { key: 'title', header: 'Title' },
          { key: 'status', header: 'Status' },
        ]}
        emptyState={{ title: 'Empty', description: 'None' }}
        openRecord={openRecord}
        rows={[{ object_ref_id: 'a', cells: { title: 'One', status: 'todo' } }]}
      />
    )
    const [header, body] = screen.getAllByRole('row')
    expect(within(header!).getAllByRole('columnheader')).toHaveLength(3)
    expect(within(body!).getAllByRole('cell')).toHaveLength(3)
  })

  it('spans the empty state over the header cells, Open column included', () => {
    render(
      <BoardTable
        caption="Tasks"
        columns={[
          { key: 'title', header: 'Title' },
          { key: 'status', header: 'Status' },
        ]}
        emptyState={{ title: 'Empty', description: 'None' }}
        openRecord={openRecord}
        rows={[]}
      />
    )
    const headerCells = within(screen.getAllByRole('row')[0]!).getAllByRole('columnheader')
    const emptyCell = screen.getByText('Empty').closest('td')
    expect(emptyCell).toHaveAttribute('colspan', String(headerCells.length))
  })
})

describe('formatBoardNumber', () => {
  it('is the one locale number format the Board surfaces share', () => {
    expect(formatBoardNumber('en', 1234.5)).toBe('1,234.5')
    expect(formatBoardNumber('de', 1234.5)).toBe('1.234,5')
  })
})
