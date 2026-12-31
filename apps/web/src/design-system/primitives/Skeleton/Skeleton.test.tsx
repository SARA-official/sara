import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Skeleton } from './Skeleton'

describe('Skeleton', () => {
  it('is decorative and accepts a final-content sizing hook', () => {
    render(<Skeleton data-testid="skeleton" size="lg" className="record-avatar-size" />)
    const skeleton = screen.getByTestId('skeleton')
    expect(skeleton).toHaveAttribute('aria-hidden', 'true')
    expect(skeleton).toHaveClass('record-avatar-size')
  })
})
