import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ColorChoice } from './ColorChoice'

describe('ColorChoice', () => {
  it('offers named toggle buttons and reports the picked colour', () => {
    const onValueChange = vi.fn()
    render(<ColorChoice label="Colour" value="red" onValueChange={onValueChange} options={[{ value: 'red', label: 'Red', swatch: '#c00' }, { value: 'blue', label: 'Blue', swatch: '#00c' }]} />)
    expect(screen.getByRole('group', { name: 'Colour' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Red' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Blue' }))
    expect(onValueChange).toHaveBeenCalledWith('blue')
  })
})
