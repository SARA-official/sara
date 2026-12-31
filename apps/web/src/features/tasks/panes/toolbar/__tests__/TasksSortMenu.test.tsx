import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ReactElement } from 'react'
import { render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import tasks from '../../../../../../messages/en/tasks.json'
import { TasksSortMenu } from '../TasksSortMenu'

function renderWithTaskMessages(view: ReactElement) {
  return render(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ tasks }}>
    {view}
  </NextIntlClientProvider>)
}

describe('the sort menu', () => {
  it('offers exactly the closed list of sortable keys, and nothing else', () => {
    renderWithTaskMessages(<TasksSortMenu onSortChange={vi.fn()} sort="created_at" />)

    fireEvent.click(screen.getByRole('button', { name: 'Sort' }))

    const group = screen.getByRole('radiogroup', { name: 'Sort by' })
    const rows = within(group).getAllByRole('radio')
    expect(rows.filter(row => row.getAttribute('aria-disabled') === 'true')).toHaveLength(2)
    expect(rows).toHaveLength(9)
    for (const label of ['Title', 'Status', 'Priority', 'Due date', 'Last changed', 'Created', 'Assignee']) {
      expect(within(group).getByRole('radio', { name: label })).toBeInTheDocument()
    }
  })

  it('writes a machine key, never the label the reader clicked', () => {
    const onSortChange = vi.fn()
    renderWithTaskMessages(<TasksSortMenu onSortChange={onSortChange} sort="created_at" />)

    fireEvent.click(screen.getByRole('button', { name: 'Sort' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Due date' }))

    expect(onSortChange).toHaveBeenCalledWith('due_date')
  })

  it('shows the current key as chosen', () => {
    renderWithTaskMessages(<TasksSortMenu onSortChange={vi.fn()} sort="title" />)

    fireEvent.click(screen.getByRole('button', { name: 'Sort' }))

    expect(screen.getByRole('radio', { name: 'Title' })).toHaveAttribute('aria-checked', 'true')
  })

  it('hides the direction group when the direction cannot be changed', () => {
    renderWithTaskMessages(<TasksSortMenu onSortChange={vi.fn()} sort="title" />)

    fireEvent.click(screen.getByRole('button', { name: 'Sort' }))

    expect(screen.queryByRole('radiogroup', { name: 'Direction' })).not.toBeInTheDocument()
  })

  it('offers the direction when the surface can change it', () => {
    const onDirectionChange = vi.fn()
    renderWithTaskMessages(
      <TasksSortMenu
        direction="desc"
        onDirectionChange={onDirectionChange}
        onSortChange={vi.fn()}
        sort="title"
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Sort: Title ↓' }))
    const group = screen.getByRole('radiogroup', { name: 'Direction' })
    expect(within(group).getByRole('radio', { name: 'Descending' })).toHaveAttribute(
      'aria-checked',
      'true'
    )

    fireEvent.click(within(group).getByRole('radio', { name: 'Ascending' }))
    expect(onDirectionChange).toHaveBeenCalledWith('asc')
  })
})
