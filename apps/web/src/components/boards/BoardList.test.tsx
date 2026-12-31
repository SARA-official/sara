import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import type { Updater } from '@tanstack/react-table'
import { describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import { runAxe } from '../../../test/a11y/axe'
import { BoardList } from '@/features/boards/BoardList'
import type { BoardTableEditing } from '@/features/boards/BoardTable'
import type { BoardPresentationColumn, BoardPresentationRow } from '@/features/boards/boardPresentation'

const columns: readonly BoardPresentationColumn[] = [
  {
    key: 'title',
    header: 'Title',
    sortable: true,
    sortLabel: 'Sort by title',
    sortAscendingLabel: 'Title sorted ascending',
    sortDescendingLabel: 'Title sorted descending',
  },
  { key: 'metadata', header: 'Metadata' },
]

const rows: readonly BoardPresentationRow[] = [
  { object_ref_id: 'task-z', cells: { title: 'Zulu', metadata: null } },
  { object_ref_id: 'task-a', cells: { title: 'Alpha', metadata: ['unsafe'] } },
]

const emptyState = { title: 'No entries', description: 'Change the current view.' }
const selectionLabels = {
  clearPage: 'Clear selected rows on this page',
  selectPage: 'Select rows on this page',
  row: (objectRefId: string) => `Select row ${objectRefId}`,
}

describe('BoardList', () => {
  it('uses the shared inline-edit authority for projected List cells', async () => {
    const user = userEvent.setup()
    const summaryId = '11111111-1111-4111-8111-111111111111'
    const editing: BoardTableEditing = {
      statusOf: () => null,
      conflictDraftOf: () => null,
      onCommit: vi.fn(),
      onResolveConflict: vi.fn(),
      announcement: null,
    }
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
        <BoardList
          caption="Board entries"
          columns={[
            {
              key: summaryId,
              header: 'Summary',
              field: { scope: 'object', field_id: summaryId },
              fieldType: 'text',
              writable: true,
            },
          ]}
          editing={editing}
          emptyState={emptyState}
          rows={[
            {
              object_ref_id: 'task-z',
              cells: { [summaryId]: 'Ship it' },
              membershipId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              cellTokens: { [summaryId]: null },
            },
          ]}
        />
      </NextIntlClientProvider>
    )

    const edit = screen.getByRole('button', { name: 'Edit Summary: Ship it' })
    edit.focus()
    await user.keyboard('{Enter}')
    const input = screen.getByRole('textbox', { name: 'Summary' })
    expect(input).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Edit Summary: Ship it' })).toHaveFocus()
  })

  it('renders accessible list semantics and safe fallbacks for null and unknown values', () => {
    render(
      <BoardList caption="Board entries" columns={columns} emptyState={emptyState} rows={rows} />
    )

    const list = screen.getByRole('list')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(within(list).getAllByText('—')).toHaveLength(2)
    expect(screen.queryByText('unsafe')).not.toBeInTheDocument()
  })

  it('requests sorting from a keyboard without reordering the loaded rows or inferring a total', async () => {
    const user = userEvent.setup()
    const onSortingChange = vi.fn()
    const view = render(
      <BoardList
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={onSortingChange}
        rows={rows}
      />
    )

    await user.tab()
    await user.keyboard('{Enter}')

    const update = onSortingChange.mock.calls[0][0] as Updater<never[]>
    expect(typeof update === 'function' ? update([]) : update).toEqual([
      { id: 'title', desc: false },
    ])
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'TitleZuluMetadata—',
      'TitleAlphaMetadata—',
    ])
    expect(view.container).not.toHaveTextContent(/2 (?:entries|items|rows|total)/i)
  })

  it('renders the caller-provided empty state instead of an empty list', () => {
    render(
      <BoardList caption="Board entries" columns={columns} emptyState={emptyState} rows={[]} />
    )

    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Board entries' })).toBeInTheDocument()
    expect(screen.getByText('No entries')).toBeInTheDocument()
    expect(screen.getByText('Change the current view.')).toBeInTheDocument()
  })

  it('selects visible rows without dropping explicit ids from another page', async () => {
    const user = userEvent.setup()
    const onSelectionChange = vi.fn()
    const view = render(
      <BoardList
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        rows={rows}
        selection={{
          onChange: onSelectionChange,
          selectedIds: ['task-off-page', 'task-z'],
          labels: selectionLabels,
        }}
      />
    )

    expect(screen.getByRole('checkbox', { name: 'Select rows on this page' })).toHaveAttribute(
      'aria-checked',
      'mixed'
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select rows on this page' }))
    expect(onSelectionChange).toHaveBeenLastCalledWith(['task-off-page', 'task-z', 'task-a'])
    const allSelected = ['task-off-page', 'task-z', 'task-a']
    view.rerender(
      <BoardList
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        rows={rows}
        selection={{
          onChange: onSelectionChange,
          selectedIds: allSelected,
          labels: selectionLabels,
        }}
      />
    )
    const rowCheckbox = screen.getByRole('checkbox', { name: 'Select row task-z' })
    rowCheckbox.focus()
    await user.keyboard(' ')
    expect(onSelectionChange).toHaveBeenLastCalledWith(['task-off-page', 'task-a'])
    await user.click(screen.getByRole('checkbox', { name: 'Clear selected rows on this page' }))
    expect(onSelectionChange).toHaveBeenLastCalledWith(['task-off-page'])
  })

  it('has no axe violations when populated or empty', async () => {
    const populated = render(
      <BoardList
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={vi.fn()}
        rows={rows}
        selection={{ onChange: vi.fn(), selectedIds: ['task-z'], labels: selectionLabels }}
      />
    )
    expect((await runAxe(populated.container)).violations).toEqual([])
    populated.unmount()

    const empty = render(
      <BoardList
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        rows={[]}
        selection={{ onChange: vi.fn(), selectedIds: [], labels: selectionLabels }}
      />
    )
    expect((await runAxe(empty.container)).violations).toEqual([])
  })

  it('communicates and shows both controlled sort directions', () => {
    const ascending = render(
      <BoardList
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={vi.fn()}
        rows={rows}
        sorting={[{ id: 'title', desc: false }]}
      />
    )
    expect(screen.getByRole('button', { name: 'Title sorted ascending' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(ascending.container.querySelector('[data-sort-direction="asc"]')).toBeInTheDocument()
    ascending.unmount()

    const descending = render(
      <BoardList
        caption="Board entries"
        columns={columns}
        emptyState={emptyState}
        onSortingChange={vi.fn()}
        rows={rows}
        sorting={[{ id: 'title', desc: true }]}
      />
    )
    expect(screen.getByRole('button', { name: 'Title sorted descending' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(descending.container.querySelector('[data-sort-direction="desc"]')).toBeInTheDocument()
  })
})
