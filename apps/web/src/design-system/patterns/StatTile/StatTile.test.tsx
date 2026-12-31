import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { StatTile } from './StatTile'

describe('StatTile', () => {
  it('shows label, value and hint and is not a control by default', () => {
    render(<StatTile label="Open tasks" value="31" hint="4 due" tone="warning" data-testid="tile" />)
    expect(screen.getByTestId('tile')).toHaveTextContent('Open tasks314 due')
    expect(screen.getByTestId('tile')).toHaveAttribute('data-tone', 'warning')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('is a toggle button when it filters', () => {
    const onSelect = vi.fn()
    render(<StatTile label="Blocked" value="2" onSelect={onSelect} pressed />)
    const tile = screen.getByRole('button', { name: /Blocked/u })
    expect(tile).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(tile)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})
