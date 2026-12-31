import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { A11yIntlProvider } from '../../../../test/a11y/intl'
import { AppFrame } from './AppFrame'

const source = 'src/design-system/layout/AppFrame/AppFrame.module.css'

describe('AppFrame accessibility', () => {
  it('exposes named landmarks and a visible skip-link focus indicator', async () => {
    const { container } = render(
      <AppFrame
        navigationKey="start"
        routeAnnouncement="Opened Start"
        navigationLabel="Workspace navigation"
        mainLabel="Route content"
        skipLinkLabel="Skip to route content"
        navigation={<span>Navigation</span>}
      >
        <h1 data-sara-route-heading>Start</h1>
      </AppFrame>,
      { wrapper: A11yIntlProvider }
    )
    const skipLink = screen.getByRole('link', { name: 'Skip to route content' })

    expectAccessibleName(skipLink)
    expectVisibleFocus(skipLink, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: source,
        selector: '.skipLink:focus-visible',
        appliedClass: skipLink.className,
      },
    })
    expect(screen.getByRole('main', { name: 'Route content' })).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Workspace navigation' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite')
    await expectNoAxeViolations(container)
  })
})
