import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ColorSwatch, LABEL_COLORS } from './ColorSwatch'

describe('ColorSwatch', () => {
  it('draws every stored key and falls back to slate', () => {
    const { container } = render(
      <>
        {LABEL_COLORS.map((color) => (
          <ColorSwatch key={color} color={color} />
        ))}
        <ColorSwatch color="unknown" data-testid="unknown" />
      </>
    )
    expect(container.querySelectorAll('[data-color]')).toHaveLength(LABEL_COLORS.length + 1)
    expect(screen.getByTestId('unknown')).toHaveAttribute('data-color', 'slate')
    expect(screen.getByTestId('unknown')).toHaveAttribute('aria-hidden', 'true')
  })
})
