import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { TASK_TABLE_SORTABLE_KEYS } from '../contract'
import { TASK_TABLE_COLUMNS, TASK_TABLE_COLUMN_COUNT, TasksTable } from '../TasksTable'
import { renderWithTaskMessages } from './render'
import { mixedTaskItems, tableProps, taskItem, taskPage } from './props'

describe('the tasks table', () => {
  it('offers a header for every sortable key, and no header for a key nobody offers', () => {
    const offered = TASK_TABLE_COLUMNS.filter((column) => column.sortKey !== null).map(
      (column) => column.sortKey
    )

    expect([...offered].sort()).toEqual([...TASK_TABLE_SORTABLE_KEYS].sort())
  })

  it('renders the rows in the order the server sent them and names the table', () => {
    const props = tableProps(taskPage(mixedTaskItems()))
    renderWithTaskMessages(<TasksTable {...props} />)

    expect(screen.getByRole('table', { name: 'Tasks, 3 in total' })).toBeInTheDocument()
    const rowTitles = screen
      .getAllByRole('button', { name: /^Open / })
      .map((button) => button.textContent)
    expect(rowTitles).toEqual([
      'Draft the launch note',
      'Review the proof list',
      'Archive the old board',
    ])
  })

  it('marks the sorted column with aria-sort and leaves the others at none', () => {
    const props = tableProps(taskPage(mixedTaskItems()), { sort: 'due_date', direction: 'asc' })
    renderWithTaskMessages(<TasksTable {...props} />)

    expect(screen.getByRole('columnheader', { name: /Due/ })).toHaveAttribute(
      'aria-sort',
      'ascending'
    )
    expect(screen.getByRole('columnheader', { name: /Task/ })).toHaveAttribute('aria-sort', 'none')
    expect(screen.getByRole('columnheader', { name: 'Assignee' })).not.toHaveAttribute('aria-sort')
  })

  it('writes a machine key when another column is chosen', () => {
    const onSortChange = vi.fn()
    const props = tableProps(taskPage(mixedTaskItems()), { onSortChange, sort: 'created_at' })
    renderWithTaskMessages(<TasksTable {...props} />)

    fireEvent.click(screen.getByRole('button', { name: 'Task' }))

    expect(onSortChange).toHaveBeenCalledWith('title')
  })

  it('reverses the direction when the column already sorted is chosen again', () => {
    const onDirectionChange = vi.fn()
    const onSortChange = vi.fn()
    const props = tableProps(taskPage(mixedTaskItems()), {
      direction: 'desc',
      onDirectionChange,
      onSortChange,
      sort: 'title',
    })
    renderWithTaskMessages(<TasksTable {...props} />)

    fireEvent.click(screen.getByRole('button', { name: /Task/ }))

    expect(onDirectionChange).toHaveBeenCalledWith('asc')
    expect(onSortChange).not.toHaveBeenCalled()
  })

  it('keeps the direction where the query put it when the surface offers no way to change it', () => {
    const onSortChange = vi.fn()
    const props = tableProps(taskPage(mixedTaskItems()), { onSortChange, sort: 'title' })
    renderWithTaskMessages(<TasksTable {...props} />)

    fireEvent.click(screen.getByRole('button', { name: /Task/ }))

    expect(onSortChange).toHaveBeenCalledWith('title')
  })

  it('draws the header checkbox in three states and toggles the loaded page', () => {
    const onToggleLoadedPage = vi.fn()
    const page = taskPage(mixedTaskItems())

    const empty = renderWithTaskMessages(
      <TasksTable {...tableProps(page, { onToggleLoadedPage })} />
    )
    const emptyBox = screen.getByRole('checkbox', { name: 'Select every task on this page' })
    expect(emptyBox).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(emptyBox)
    expect(onToggleLoadedPage).toHaveBeenCalledTimes(1)
    empty.unmount()

    const partial = renderWithTaskMessages(
      <TasksTable {...tableProps(page, { pageSelectionPartial: true })} />
    )
    expect(
      screen.getByRole('checkbox', { name: 'Select every task on this page' })
    ).toHaveAttribute('aria-checked', 'mixed')
    partial.unmount()

    renderWithTaskMessages(<TasksTable {...tableProps(page, { wholePageSelected: true })} />)
    expect(
      screen.getByRole('checkbox', { name: 'Select every task on this page' })
    ).toHaveAttribute('aria-checked', 'true')
  })

  it('selects a row without opening it', () => {
    const onOpenTask = vi.fn()
    const onToggleSelected = vi.fn()
    const props = tableProps(taskPage(mixedTaskItems()), { onOpenTask, onToggleSelected })
    renderWithTaskMessages(<TasksTable {...props} />)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Draft the launch note' }))

    expect(onToggleSelected).toHaveBeenCalledWith(props.items[0].id)
    expect(onOpenTask).not.toHaveBeenCalled()
  })

  it('opens a task from its title', () => {
    const onOpenTask = vi.fn()
    const props = tableProps(taskPage(mixedTaskItems()), { onOpenTask })
    renderWithTaskMessages(<TasksTable {...props} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open Review the proof list' }))

    expect(onOpenTask).toHaveBeenCalledTimes(1)
    expect(onOpenTask).toHaveBeenCalledWith(props.items[1].id)
  })

  it('opens a task from anywhere in its row', () => {
    const onOpenTask = vi.fn()
    const props = tableProps(taskPage(mixedTaskItems()), { onOpenTask })
    renderWithTaskMessages(<TasksTable {...props} />)

    /* Row 0 is the header row, row 1 the first status group's line; row 2 is the first task. */
    fireEvent.click(screen.getAllByRole('row')[2])

    expect(onOpenTask).toHaveBeenCalledWith(props.items[0].id)
  })

  it('renders a placeholder for a task nobody owns, never an id', () => {
    const props = tableProps(taskPage([taskItem({ title: 'Orphan', assignee: null })]))
    renderWithTaskMessages(<TasksTable {...props} />)

    expect(screen.getByText('Unassigned')).toBeInTheDocument()
    expect(screen.queryByText(props.items[0].id)).not.toBeInTheDocument()
  })

  it('prints the backend progress sentence rather than rebuilding it from the numbers', () => {
    const props = tableProps(taskPage([taskItem({ title: 'With steps' })]))
    renderWithTaskMessages(<TasksTable {...props} />)

    expect(screen.getByText('3 of 7 done')).toBeInTheDocument()
  })

  it('states the real total and the real pages, and disables the edge honestly', () => {
    const props = tableProps(
      taskPage(mixedTaskItems(), {
        page: 1,
        total: 412,
        total_pages: 9,
        has_next_page: true,
        has_previous_page: false,
      })
    )
    renderWithTaskMessages(<TasksTable {...props} />)

    expect(screen.getByText('412 tasks')).toBeInTheDocument()
    const pager = screen.getByRole('navigation', { name: 'Pages' })
    expect(within(pager).getByText('Page 1 of 9')).toBeInTheDocument()
    expect(within(pager).getByRole('button', { name: 'Previous page' })).toBeDisabled()
    expect(within(pager).getByRole('button', { name: 'Next page' })).toBeEnabled()
  })

  it('asks for the next page by number', () => {
    const onPageChange = vi.fn()
    const props = tableProps(
      taskPage(mixedTaskItems(), {
        page: 4,
        total: 412,
        total_pages: 9,
        has_next_page: true,
        has_previous_page: true,
      }),
      { onPageChange }
    )
    renderWithTaskMessages(<TasksTable {...props} />)

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))

    expect(onPageChange).toHaveBeenNthCalledWith(1, 5)
    expect(onPageChange).toHaveBeenNthCalledWith(2, 3)
  })

  it('renders no pager for a single page', () => {
    renderWithTaskMessages(<TasksTable {...tableProps(taskPage(mixedTaskItems()))} />)

    expect(screen.queryByRole('navigation', { name: 'Pages' })).not.toBeInTheDocument()
  })

  it('omits the agent segment while the page is a sample and prints it when it is the whole set', () => {
    const sampled = renderWithTaskMessages(
      <TasksTable {...tableProps(taskPage(mixedTaskItems(), { total: 412, total_pages: 9 }))} />
    )
    expect(screen.queryByText('1 with an agent')).not.toBeInTheDocument()
    sampled.unmount()

    renderWithTaskMessages(<TasksTable {...tableProps(taskPage(mixedTaskItems()))} />)
    expect(screen.getByText('1 with an agent')).toBeInTheDocument()
  })

  it('suppresses every total while the rows still answer the previous query', () => {
    const props = tableProps(
      taskPage(mixedTaskItems(), { total: 412, total_pages: 9, has_next_page: true }),
      { stale: true }
    )
    renderWithTaskMessages(<TasksTable {...props} />)

    expect(
      screen.getByText('Refreshing — these rows still answer the previous filter')
    ).toBeInTheDocument()
    expect(screen.queryByText('412 tasks')).not.toBeInTheDocument()
    expect(
      screen.getByRole('table', { name: 'Tasks, the total is being refreshed' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
  })

  it('spans the empty body across every column it actually has', () => {
    renderWithTaskMessages(<TasksTable {...tableProps(taskPage([]))} />)

    expect(screen.getByText('No tasks yet')).toBeInTheDocument()
    const cell = screen.getByText('No tasks yet').closest('td')
    expect(cell).toHaveAttribute('colspan', String(TASK_TABLE_COLUMN_COUNT))
    expect(screen.getAllByRole('columnheader')).toHaveLength(TASK_TABLE_COLUMN_COUNT)
  })

  it('scrolls sideways inside a bounded named region rather than moving the page', () => {
    renderWithTaskMessages(<TasksTable {...tableProps(taskPage(mixedTaskItems()))} />)

    expect(screen.getByRole('region', { name: 'Task table' })).toHaveAttribute('tabindex', '0')
  })

  it('speaks Du in German', () => {
    renderWithTaskMessages(<TasksTable {...tableProps(taskPage(mixedTaskItems()))} />, {
      locale: 'de',
    })

    expect(
      screen.getByRole('checkbox', { name: 'Alle Aufgaben auf dieser Seite auswählen' })
    ).toBeInTheDocument()
    expect(screen.getByText('3 Aufgaben')).toBeInTheDocument()
  })
})
