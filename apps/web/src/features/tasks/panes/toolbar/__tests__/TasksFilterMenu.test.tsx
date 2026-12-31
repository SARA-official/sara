import { fireEvent, screen, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { TasksFilterMenu } from '../TasksFilterMenu'
import { CLEARED_TASK_FILTERS } from '../filter-state'
import { NO_TASK_FILTERS } from './props'
import { renderWithTaskMessages } from './render'

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

const STATUS_OPTIONS = ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'] as const
const PRIORITY_OPTIONS = ['low', 'medium', 'high', 'urgent'] as const

function renderMenu(
  overrides: Partial<ComponentProps<typeof TasksFilterMenu>> = {},
  locale: 'en' | 'de' = 'en'
) {
  const onFiltersChange = vi.fn()
  const result = renderWithTaskMessages(
    <TasksFilterMenu
      boardOptions={[]}
      filters={NO_TASK_FILTERS}
      onFiltersChange={onFiltersChange}
      priorityOptions={PRIORITY_OPTIONS}
      statusOptions={STATUS_OPTIONS}
      {...overrides}
    />,
    { locale }
  )
  return { ...result, onFiltersChange }
}

describe('the filter menu', () => {
  it('offers cancelled — the one place cancelled work is reachable (OD-4)', () => {
    const { onFiltersChange } = renderMenu()

    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Cancelled' }))

    expect(onFiltersChange).toHaveBeenCalledWith({ status: 'cancelled' })
  })

  it('emits one field at a time, so nothing it did not touch is overwritten', () => {
    const { onFiltersChange } = renderMenu({
      filters: { ...NO_TASK_FILTERS, status: 'review' },
    })

    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }))
    fireEvent.click(screen.getByRole('radio', { name: 'Urgent' }))

    expect(onFiltersChange).toHaveBeenCalledWith({ priority: 'urgent' })
  })

  it('turns a filter back off through its own "any" choice', () => {
    const { onFiltersChange } = renderMenu({
      filters: { ...NO_TASK_FILTERS, status: 'review' },
    })

    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }))
    const statusGroup = screen.getByRole('radiogroup', { name: 'Status' })
    fireEvent.click(within(statusGroup).getByRole('radio', { name: 'Any' }))

    expect(onFiltersChange).toHaveBeenCalledWith({ status: null })
  })

  it('shows how many filters are on, counting only the filters it is responsible for', () => {
    renderMenu({
      filters: { ...NO_TASK_FILTERS, status: 'review', priority: 'high' },
    })

    expect(screen.getByRole('button', { name: 'Filter 2' })).toBeInTheDocument()
  })

  it('clears every filter it counts, including the ones it has no control for', () => {
    const { onFiltersChange } = renderMenu({
      filters: { ...NO_TASK_FILTERS, status: 'review', projectId: 'p-1' },
    })

    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    expect(onFiltersChange).toHaveBeenCalledWith(CLEARED_TASK_FILTERS)
  })

  it('offers nothing to clear when nothing is filtered', () => {
    renderMenu()

    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))

    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeDisabled()
  })

  it('renders a board by its name and never by its id', () => {
    renderMenu({
      boardOptions: [
        { id: '11111111-1111-4111-8111-111111111111', label: 'SK website' },
        { id: '22222222-2222-4222-8222-222222222222', label: '   ' },
      ],
    })

    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
    fireEvent.click(screen.getByRole('combobox', { name: 'Board' }))

    expect(screen.getByRole('option', { name: 'SK website' })).toBeInTheDocument()
    expect(screen.queryByText('22222222-2222-4222-8222-222222222222')).not.toBeInTheDocument()
  })

  it('speaks Du in German', () => {
    renderMenu({}, 'de')

    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))

    expect(screen.getByRole('radiogroup', { name: 'Priorität' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Filter zurücksetzen' })).toBeInTheDocument()
  })
})
