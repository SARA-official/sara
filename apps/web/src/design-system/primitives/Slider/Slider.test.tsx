import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Slider } from './Slider'

describe('Slider', () => {
  it('renders one named thumb per value and merges className last', () => {
    const { container } = render(
      <Slider defaultValue={[10, 60]} thumbLabels={['Minimum', 'Maximum']} className="extra" />
    )
    expect(screen.getByRole('slider', { name: 'Minimum' })).toBeInTheDocument()
    expect(screen.getByRole('slider', { name: 'Maximum' })).toBeInTheDocument()
    expect(container.firstElementChild).toHaveClass('extra')
  })

  it('falls back to a single thumb when uncontrolled without a value', () => {
    render(<Slider thumbLabel="Importance" />)
    expect(screen.getAllByRole('slider')).toHaveLength(1)
  })
})
