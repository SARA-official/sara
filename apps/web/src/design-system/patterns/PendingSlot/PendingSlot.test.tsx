import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { PendingSlot } from './PendingSlot'

describe('PendingSlot', () => {
  it('draws the marker with its label while no data exists', () => {
    const { container } = render(<PendingSlot label="Milestone" />)
    const slot = container.querySelector('[data-pending-slot]')
    expect(slot).not.toBeNull()
    expect(slot?.tagName).toBe('DIV')
    expect(slot).toHaveAttribute('title', 'Milestone')
    expect(slot).toHaveTextContent('Milestone')
  })

  it('renders an inline marker as a span and applies the width', () => {
    const { container } = render(<PendingSlot inline label="Due" width={80} />)
    const slot = container.querySelector('[data-pending-slot]')
    expect(slot?.tagName).toBe('SPAN')
    expect(slot).toHaveStyle({ width: '80px' })
  })

  it('renders the children unchanged once the data exists', () => {
    const { container } = render(
      <PendingSlot label="Owner" variant="quiet">
        <span>Anna</span>
      </PendingSlot>
    )
    expect(screen.getByText('Anna')).toBeInTheDocument()
    expect(container.querySelector('[data-pending-slot]')).toBeNull()
  })

  it('keeps the design element inside the outline in mark mode', () => {
    const { container } = render(
      <PendingSlot label="Phase" mark>
        <span>Design element</span>
      </PendingSlot>
    )
    const slot = container.querySelector('[data-pending-slot]')
    expect(slot).toHaveTextContent('Design element')
    expect(slot).not.toHaveTextContent('Phase')
  })

  it('draws the dot without visible text and names it for assistive technology', () => {
    render(<PendingSlot label="Comments" variant="dot" />)
    const dot = screen.getByRole('img', { name: 'Comments' })
    expect(dot).toHaveAttribute('data-pending-slot')
    expect(dot).toHaveTextContent('')
  })
})
