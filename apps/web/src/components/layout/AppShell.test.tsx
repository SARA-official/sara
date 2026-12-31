import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AppShell } from './AppShell'

const appFrame = vi.hoisted(() => vi.fn())
const shell = vi.hoisted(() => ({ routeOwnsScroll: false }))

vi.mock('@/components/layout/MobileLayout', () => ({
  MobileLayoutProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mobile-layout-provider">{children}</div>
  ),
}))

vi.mock('@/design-system/patterns/MobileDrawer', () => ({
  MobileDrawerCoordinator: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mobile-drawer-coordinator">{children}</div>
  ),
}))

vi.mock('@/components/layout/ShellNavigationContext', () => ({
  ShellNavigationProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="shell-navigation-provider">{children}</div>
  ),
  useShellNavigation: () => ({
    navigation: <span>Global navigation</span>,
    commandBar: <span>Top header</span>,
    mobileBar: <span>Mobile bar</span>,
    mobileNavigation: <span>Mobile navigation</span>,
    navigationMode: 'auto',
    navigationLabel: 'Primary navigation',
    mainLabel: 'Main content',
    skipLinkLabel: 'Skip to main content',
    navigationKey: '/tasks',
    routeAnnouncement: 'Opened Tasks',
    routeOwnsScroll: shell.routeOwnsScroll,
    closeTransientNavigation: vi.fn(),
  }),
}))

vi.mock('@/design-system/layout/AppFrame', () => ({
  AppFrame: (props: {
    children: React.ReactNode
    navigation: React.ReactNode
    commandBar: React.ReactNode
    mobileBar: React.ReactNode
    mobileNavigation: React.ReactNode
  }) => {
    appFrame(props)
    return (
      <div data-sara-app-frame="">
        {props.navigation}
        {props.commandBar}
        {props.mobileBar}
        {props.mobileNavigation}
        <main>{props.children}</main>
      </div>
    )
  },
}))

describe('AppShell runtime composition', () => {
  beforeEach(() => {
    shell.routeOwnsScroll = false
  })

  it('renders one accepted AppFrame under the existing provider boundary with one compatibility scroll owner', () => {
    const { container } = render(
      <AppShell>
        <h1>Route content</h1>
      </AppShell>
    )

    expect(container.querySelectorAll('[data-sara-app-frame]')).toHaveLength(1)
    expect(
      container.querySelectorAll('[data-sara-scroll-owner="legacy-route-compatibility"]')
    ).toHaveLength(1)
    expect(screen.getByTestId('mobile-layout-provider')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-drawer-coordinator')).toBeInTheDocument()
    expect(screen.getByTestId('shell-navigation-provider')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Route content' })).toBeInTheDocument()
    expect(screen.getByText('Global navigation')).toBeInTheDocument()
    expect(screen.getByText('Top header')).toBeInTheDocument()
    expect(screen.getByText('Mobile navigation')).toBeInTheDocument()
    expect(appFrame).toHaveBeenCalledTimes(1)
  })

  it('steps out of the way for a route that owns its own scrolling', () => {
    shell.routeOwnsScroll = true
    const { container } = render(
      <AppShell>
        <h1>Route content</h1>
      </AppShell>
    )

    expect(
      container.querySelectorAll('[data-sara-scroll-owner="legacy-route-compatibility"]')
    ).toHaveLength(0)
    expect(container.querySelectorAll('[data-sara-app-frame]')).toHaveLength(1)
    expect(screen.getByRole('heading', { name: 'Route content' })).toBeInTheDocument()
  })

  it('contains no legacy shell, footer, route branch, or duplicate mobile padding dependency', () => {
    const appShellSource = readFileSync(
      path.resolve(process.cwd(), 'src/components/layout/AppShell.tsx'),
      'utf8'
    )
    const mobileLayoutSource = readFileSync(
      path.resolve(process.cwd(), 'src/components/layout/MobileLayout.tsx'),
      'utf8'
    )

    expect(appShellSource).not.toMatch(/components\/layout\/GlobalNavigation/)
    expect(appShellSource).not.toMatch(/usePathname|isChatRoute|isSettingsRoute/)
    expect(mobileLayoutSource).not.toMatch(/MobileFooterNav|MOBILE_LAYOUT_BOTTOM_PADDING_CLASS/)
    expect(mobileLayoutSource).not.toMatch(/usePathname|contentPaddingClass/)
  })
})
