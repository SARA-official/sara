import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../test/a11y/axe'
import { A11yIntlProvider } from '../../../test/a11y/intl'
import { AppShell } from './AppShell'

vi.mock('@/components/layout/MobileLayout', () => ({
  MobileLayoutProvider: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock('@/components/layout/ShellNavigationContext', () => ({
  ShellNavigationProvider: ({ children }: { children: React.ReactNode }) => children,
  useShellNavigation: () => ({
    navigation: <nav aria-label="Five-area navigation" />,
    commandBar: <div>Command bar</div>,
    mobileBar: <div>Mobile bar</div>,
    mobileNavigation: <nav aria-label="Mobile navigation" />,
    navigationMode: 'auto',
    navigationLabel: 'Workspace navigation',
    mainLabel: 'Route content',
    skipLinkLabel: 'Skip to route content',
    navigationKey: '/tasks',
    routeAnnouncement: 'Opened Tasks',
    closeTransientNavigation: vi.fn(),
  }),
}))

describe('AppShell accessibility', () => {
  it('keeps one named frame, skip link, and route content free of axe violations', async () => {
    const { container } = render(
      <AppShell>
        <h1 data-sara-route-heading>Tasks</h1>
      </AppShell>,
      { wrapper: A11yIntlProvider }
    )

    expect(container.querySelectorAll('[data-sara-app-frame]')).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'Skip to route content' })).toBeInTheDocument()
    expect(screen.getByRole('main', { name: 'Route content' })).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Workspace navigation' })).toBeInTheDocument()
    await expectNoAxeViolations(container)
  })
})
