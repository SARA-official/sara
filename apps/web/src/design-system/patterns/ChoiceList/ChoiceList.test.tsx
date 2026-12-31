import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ChoiceList } from './ChoiceList'

const OPTIONS = [
  { key: 'status', label: 'Status' },
  { key: 'assignee', label: 'Assignee' },
  { key: 'area', label: 'Area', pending: true },
]

describe('ChoiceList', () => {
  it('names the radio group by its section label and checks the current value', () => {
    render(<ChoiceList label="Columns by" onValueChange={() => undefined} options={OPTIONS} value="status" />)
    expect(screen.getByRole('radiogroup', { name: 'Columns by' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Status' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Assignee' })).toHaveAttribute('aria-checked', 'false')
  })

  it('reports the chosen key', () => {
    const onValueChange = vi.fn()
    render(<ChoiceList label="Sort by" onValueChange={onValueChange} options={OPTIONS} value="status" />)
    fireEvent.click(screen.getByRole('radio', { name: 'Assignee' }))
    expect(onValueChange).toHaveBeenCalledWith('assignee')
  })

  it('draws a pending option as a disabled, marked row that cannot be chosen', () => {
    const onValueChange = vi.fn()
    const { container } = render(<ChoiceList label="Columns by" onValueChange={onValueChange} options={OPTIONS} value="status" />)
    const pending = container.querySelector('[data-pending]')
    expect(pending).toHaveAttribute('aria-disabled', 'true')
    expect(pending).toHaveAttribute('aria-checked', 'false')
    expect(pending?.querySelector('[data-pending-slot]')).not.toBeNull()
    fireEvent.click(pending as Element)
    expect(onValueChange).not.toHaveBeenCalled()
  })
})
