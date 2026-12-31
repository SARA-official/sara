import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { renderBoardFormattedValue } from '@/features/boards/BoardFormattedFieldValue'

describe('visible field formats', () => {
  it('uses a real telephone link with the original visible text', () => {
    render(<>{renderBoardFormattedValue('+43 123 456', { format: 'phone' }, 'de')}</>)
    expect(screen.getByRole('link', { name: '+43 123 456' })).toHaveAttribute(
      'href',
      ['tel:', '+43123456'].join('')
    )
  })
  it('does not replace missing values with invented zeroes', () => {
    render(<>{renderBoardFormattedValue(null, { format: 'currency' }, 'de', 'leer')}</>)
    expect(screen.getByText('leer')).toBeInTheDocument()
  })
})
