import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { FloatingAction } from './FloatingAction'

describe('FloatingAction', () => {
  it('is one named button', () => {
    const onClick = vi.fn()
    render(<FloatingAction icon="action.create" label="Add files" onClick={onClick} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add files' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
