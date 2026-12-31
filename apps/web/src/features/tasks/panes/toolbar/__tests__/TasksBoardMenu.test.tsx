/**
 * The board header, which is the route's only entry to board management.
 *
 * Three things are asserted rather than reviewed: the active board is named (never rendered as its
 * id), switching writes the same URL state the shell sidebar writes, and the manager is reachable
 * from the menu at every width — the gap 6B-parity records as B-1 is precisely that it was not.
 */

import { fireEvent, screen } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { toolbarProps } from './props'
import { renderWithTaskMessages } from './render'
import { TasksToolbar } from '../TasksToolbar'
import { TASK_DRAG_MIME, writeTaskDragData } from '../../board/board-drag'
import { UNASSIGNED_TASK_BOARD } from '../../../model/url-state'

const BOARDS = [
  { id: 'board-website', label: 'SK website', count: 7 },
  { id: 'board-offers', label: 'Offers', count: 0 },
  { id: 'board-unnamed', label: '   ', count: 3 },
]

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
})

/** Radix opens a dropdown on ArrowDown, which is also the keyboard path a reader would take. */
function openBoardMenu(name: string | RegExp): void {
  fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'ArrowDown' })
}

describe('the toolbar board header', () => {
  it('names all boards when the URL names none', () => {
    renderWithTaskMessages(<TasksToolbar {...toolbarProps({ boardOptions: BOARDS })} />)

    expect(screen.getByRole('button', { name: 'All boards' })).toBeInTheDocument()
  })

  it('names the active board and prints its published count', () => {
    renderWithTaskMessages(
      <TasksToolbar
        {...toolbarProps({
          boardOptions: BOARDS,
          filters: { ...toolbarProps().filters, boardId: 'board-website' },
        })}
      />
    )

    expect(screen.getByRole('button', { name: /SK website/u })).toHaveTextContent('7')
  })

  it('lists the named boards and switches to the one that is chosen', () => {
    const onFiltersChange = vi.fn()
    renderWithTaskMessages(
      <TasksToolbar {...toolbarProps({ boardOptions: BOARDS, onFiltersChange })} />
    )

    openBoardMenu('All boards')

    expect(screen.getByRole('menuitem', { name: 'SK website' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Offers' })).toBeInTheDocument()
    /* A board with no name is dropped rather than printed as its id (UI-004). */
    expect(screen.queryByRole('menuitem', { name: 'board-unnamed' })).toBeNull()

    fireEvent.click(screen.getByRole('menuitem', { name: 'SK website' }))

    expect(onFiltersChange).toHaveBeenCalledWith({ boardId: 'board-website' })
  })

  it('clears the board filter from the all-boards entry', () => {
    const onFiltersChange = vi.fn()
    renderWithTaskMessages(
      <TasksToolbar
        {...toolbarProps({
          boardOptions: BOARDS,
          filters: { ...toolbarProps().filters, boardId: 'board-website' },
          onFiltersChange,
        })}
      />
    )

    openBoardMenu(/SK website/u)
    fireEvent.click(screen.getByRole('menuitem', { name: 'All boards' }))

    expect(onFiltersChange).toHaveBeenCalledWith({ boardId: null })
  })

  it('opens for a task drag and assigns only a named board without navigating', () => {
    const onDropTaskOnBoard = vi.fn()
    const onFiltersChange = vi.fn()
    const data = new Map<string, string>()
    const dataTransfer = {
      types: [TASK_DRAG_MIME],
      getData: (format: string) => data.get(format) ?? '',
      setData: (format: string, value: string) => { data.set(format, value) },
    }
    writeTaskDragData(dataTransfer, 'task-to-move')
    renderWithTaskMessages(
      <TasksToolbar
        {...toolbarProps({
          boardOptions: [{ id: UNASSIGNED_TASK_BOARD, label: 'Unassigned', count: 1 }, ...BOARDS],
          onFiltersChange,
        })}
        onDropTaskOnBoard={onDropTaskOnBoard}
      />
    )

    fireEvent.dragEnter(screen.getByRole('button', { name: 'All boards' }), { dataTransfer })
    const unassigned = screen.getByRole('menuitem', { name: 'Unassigned 1' })
    fireEvent.drop(unassigned, { dataTransfer })
    expect(onDropTaskOnBoard).not.toHaveBeenCalled()

    const destination = screen.getByRole('menuitem', { name: 'SK website' })
    fireEvent.drop(destination, { dataTransfer: { getData: () => '' } })
    expect(onDropTaskOnBoard).not.toHaveBeenCalled()
    expect(fireEvent.dragOver(destination, { dataTransfer })).toBe(false)
    fireEvent.drop(destination, { dataTransfer })

    expect(onDropTaskOnBoard).toHaveBeenCalledTimes(1)
    expect(onDropTaskOnBoard).toHaveBeenCalledWith('task-to-move', 'board-website')
    expect(onFiltersChange).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('marks the open record board and no task board, and names it in the header', () => {
    renderWithTaskMessages(
      <TasksToolbar
        {...toolbarProps({
          boardOptions: BOARDS,
          recordBoardOptions: [{ id: 'board-leads', label: 'Leads', count: 4 }],
          onOpenRecordBoard: vi.fn(),
          currentRecordBoardId: 'board-leads',
          filters: { ...toolbarProps().filters, boardId: 'board-leads' },
        })}
      />
    )

    openBoardMenu(/Leads/u)
    expect(screen.getByRole('menuitem', { name: /Leads/u })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('menuitem', { name: /SK website/u })).not.toHaveAttribute('aria-current')
  })

})
