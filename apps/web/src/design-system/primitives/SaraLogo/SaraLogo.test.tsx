import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { SaraLogo } from './index'

it('labels a standalone mark and follows the theme by default', () => {
  render(<SaraLogo label="SARA" />)
  const mark = screen.getByRole('img', { name: 'SARA' })
  expect(mark).toHaveAttribute('data-surface', 'auto')
  expect(mark).toHaveAttribute('data-size', 'md')
})

it.each(['light', 'dark'] as const)(
  'supports a %s panel without repeating the adjacent name',
  (surface) => {
    const { container } = render(
      <h1>
        <SaraLogo surface={surface} decorative />
        SARA
      </h1>
    )
    expect(screen.getByRole('heading', { name: 'SARA' })).toBeVisible()
    expect(screen.queryByRole('img')).toBeNull()
    expect(container.querySelector('[aria-hidden="true"]')).toHaveAttribute('data-surface', surface)
  }
)
