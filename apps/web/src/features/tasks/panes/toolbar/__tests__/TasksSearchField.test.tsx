import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TASKS_SEARCH_DEBOUNCE_MS, TasksSearchField } from '../TasksSearchField'
import { renderWithTaskMessages } from './render'

afterEach(() => {
  vi.useRealTimers()
})

describe('the collapsing search', () => {
  it('is a magnifier until it is asked to open, and says so', () => {
    const onExpandedChange = vi.fn()
    renderWithTaskMessages(
      <TasksSearchField
        expanded={false}
        onExpandedChange={onExpandedChange}
        onSearchChange={vi.fn()}
        search=""
      />
    )

    const trigger = screen.getByRole('button', { name: 'Search tasks' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()

    fireEvent.click(trigger)
    expect(onExpandedChange).toHaveBeenCalledWith(true)
  })

  it('shows a named field once open, and focuses it', () => {
    renderWithTaskMessages(
      <TasksSearchField expanded onExpandedChange={vi.fn()} onSearchChange={vi.fn()} search="" />
    )

    const field = screen.getByRole('searchbox', { name: 'Search tasks' })
    expect(field).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Clear and close the search' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('writes once the typing stops rather than once per keystroke', () => {
    vi.useFakeTimers()
    const onSearchChange = vi.fn()
    renderWithTaskMessages(
      <TasksSearchField
        expanded
        onExpandedChange={vi.fn()}
        onSearchChange={onSearchChange}
        search=""
      />
    )

    const field = screen.getByRole('searchbox')
    fireEvent.change(field, { target: { value: 'pro' } })
    fireEvent.change(field, { target: { value: 'proo' } })
    fireEvent.change(field, { target: { value: 'proof' } })

    expect(onSearchChange).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(TASKS_SEARCH_DEBOUNCE_MS)
    })

    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith('proof')
  })

  it('keeps the typed draft on the screen while the write is still pending', () => {
    vi.useFakeTimers()
    renderWithTaskMessages(
      <TasksSearchField expanded onExpandedChange={vi.fn()} onSearchChange={vi.fn()} search="" />
    )

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'proof' } })

    expect(screen.getByRole('searchbox')).toHaveValue('proof')
  })

  it('takes an outside change of the term — a shared link, the back button', () => {
    const { rerender } = renderWithTaskMessages(
      <TasksSearchField
        expanded
        onExpandedChange={vi.fn()}
        onSearchChange={vi.fn()}
        search="proof"
      />
    )
    expect(screen.getByRole('searchbox')).toHaveValue('proof')

    rerender(
      <TasksSearchField
        expanded
        onExpandedChange={vi.fn()}
        onSearchChange={vi.fn()}
        search="launch"
      />
    )

    expect(screen.getByRole('searchbox')).toHaveValue('launch')
  })

  it('clears and closes on Escape, so no invisible filter is left behind', () => {
    const onExpandedChange = vi.fn()
    const onSearchChange = vi.fn()
    renderWithTaskMessages(
      <TasksSearchField
        expanded
        onExpandedChange={onExpandedChange}
        onSearchChange={onSearchChange}
        search="proof"
      />
    )

    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })

    expect(onSearchChange).toHaveBeenCalledWith('')
    expect(onExpandedChange).toHaveBeenCalledWith(false)
  })

  it('clears and closes from the trailing control too', () => {
    const onExpandedChange = vi.fn()
    const onSearchChange = vi.fn()
    renderWithTaskMessages(
      <TasksSearchField
        expanded
        onExpandedChange={onExpandedChange}
        onSearchChange={onSearchChange}
        search="proof"
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Clear and close the search' }))

    expect(onSearchChange).toHaveBeenCalledWith('')
    expect(onExpandedChange).toHaveBeenCalledWith(false)
  })

  it('drops a pending write when it closes, instead of writing after it is gone', () => {
    vi.useFakeTimers()
    const onSearchChange = vi.fn()
    renderWithTaskMessages(
      <TasksSearchField
        expanded
        onExpandedChange={vi.fn()}
        onSearchChange={onSearchChange}
        search=""
      />
    )

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'proof' } })
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
    act(() => {
      vi.advanceTimersByTime(TASKS_SEARCH_DEBOUNCE_MS * 4)
    })

    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith('')
  })
})
