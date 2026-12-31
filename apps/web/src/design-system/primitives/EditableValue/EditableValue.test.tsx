import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { EditableValue } from './EditableValue'

describe('EditableValue', () => {
  it('opens on click and is blocked while it saves', () => {
    const onClick = vi.fn()
    const { rerender } = render(<EditableValue onClick={onClick}>Friday</EditableValue>)
    fireEvent.click(screen.getByRole('button', { name: 'Friday' }))
    rerender(
      <EditableValue busy onClick={onClick}>
        Friday
      </EditableValue>
    )
    const value = screen.getByRole('button', { name: 'Friday' })
    fireEvent.click(value)
    expect(value).toHaveAttribute('aria-busy', 'true')
    expect(onClick).toHaveBeenCalledTimes(1)
    value.focus()
    expect(value).toHaveFocus()
  })
})
