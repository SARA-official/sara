import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Card } from './Card'

describe('Card', () => {
  it('is flat and non-interactive by default', () => {
    render(<Card data-testid="card">Record</Card>)
    expect(screen.getByTestId('card')).not.toHaveAttribute('role', 'button')
    expect(screen.getByTestId('card').className).not.toContain('shadow')
  })

  it('supports keyboard activation when explicitly interactive', () => {
    const activate = vi.fn()
    render(
      <Card interactive onActivate={activate}>
        Open record
      </Card>
    )
    const card = screen.getByRole('button', { name: 'Open record' })
    fireEvent.keyDown(card, { key: 'Enter' })
    fireEvent.keyDown(card, { key: ' ' })
    expect(activate).toHaveBeenCalledTimes(2)
  })

  it('blocks pointer and keyboard activation while disabled', () => {
    const activate = vi.fn()
    render(
      <Card interactive disabled onActivate={activate}>
        Open record
      </Card>
    )
    const card = screen.getByRole('button', { name: 'Open record' })
    fireEvent.click(card)
    fireEvent.keyDown(card, { key: 'Enter' })
    expect(card).toHaveAttribute('aria-disabled', 'true')
    expect(card).toHaveAttribute('data-state-shape', 'disabled:slash')
    expect(activate).not.toHaveBeenCalled()
  })
})
