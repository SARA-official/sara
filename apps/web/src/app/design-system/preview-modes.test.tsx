import { fireEvent, render, screen, within } from '@testing-library/react'
import { vi } from 'vitest'

import DesignSystemPage from './page'

vi.mock('./primitive-sections', () => ({
  PrimitiveSections: () => <div data-testid="primitive-sections" />,
}))

vi.mock('./token-galleries', () => ({
  TokenGalleries: () => <div data-testid="token-galleries" />,
}))

function previewRoot(): HTMLElement {
  const roots = document.querySelectorAll<HTMLElement>(
    'main[data-locale][data-theme-preference][data-resolved-theme]'
  )

  expect(roots).toHaveLength(1)

  return roots[0]!
}

function selectChoice(groupName: string, choiceName: string | RegExp): void {
  const group = screen.getByRole('group', { name: groupName })
  fireEvent.click(within(group).getByRole('radio', { name: choiceName }))
}

describe('/design-system scoped preview modes', () => {
  it('owns each mode attribute without activating dark theme', () => {
    render(<DesignSystemPage />)

    expect(previewRoot()).toHaveAttribute('data-theme-preference', 'light')
    expect(previewRoot()).toHaveAttribute('data-resolved-theme', 'light')
    expect(screen.getByRole('radio', { name: /Dark Future option/u })).toBeDisabled()

    selectChoice('Theme preference', /System Resolved theme: light/u)
    expect(previewRoot()).toHaveAttribute('data-theme-preference', 'system')
    expect(previewRoot()).toHaveAttribute('data-resolved-theme', 'light')
    expect(previewRoot()).not.toHaveClass('dark')

    selectChoice('Density', 'Compact')
    expect(previewRoot()).toHaveAttribute('data-density', 'compact')

    selectChoice('Contrast', /High High contrast is intentional/u)
    expect(previewRoot()).toHaveAttribute('data-contrast', 'high')
    expect(
      screen.getByText(/intentional plumbing-only and currently has no visual effect/u)
    ).toBeVisible()

    selectChoice('Text scale', 'Extra large')
    expect(previewRoot()).toHaveAttribute('data-text-scale', 'x-large')

    selectChoice('Reading spacing', 'Increased')
    expect(previewRoot()).toHaveAttribute('data-reading-spacing', 'increased')

    selectChoice('Reduced motion', 'Always')
    expect(previewRoot()).toHaveAttribute('data-reduced-motion', 'always')

    selectChoice('Focus mode', 'On')
    expect(previewRoot()).toHaveAttribute('data-focus-mode', 'on')

    selectChoice('Error mode', 'On')
    expect(previewRoot()).toHaveAttribute('data-error-mode', 'on')

    selectChoice('Long-text mode', 'On')
    expect(previewRoot()).toHaveAttribute('data-long-text', 'on')
  })

  it('switches the fixture dictionary and locale attribute to German', () => {
    render(<DesignSystemPage />)

    selectChoice('Locale', 'Deutsch')

    expect(previewRoot()).toHaveAttribute('lang', 'de')
    expect(previewRoot()).toHaveAttribute('data-locale', 'de')
    expect(screen.getByRole('heading', { level: 1, name: 'SARA Designsystem' })).toBeVisible()
    expect(screen.getByText(/bewusst nur vorbereitet/u)).toBeVisible()
  })
})
