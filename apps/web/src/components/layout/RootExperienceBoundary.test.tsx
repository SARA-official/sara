import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RootExperienceBoundary } from './RootExperienceBoundary'

const navigation = vi.hoisted(() => ({ pathname: '/' }))

vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
}))

vi.mock('@/lib/hat-context', () => ({
  HatProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="hat-provider">{children}</div>
  ),
}))
vi.mock('@/components/notifications/NotificationProvider', () => ({
  NotificationProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="notification-provider">{children}</div>
  ),
}))
vi.mock('@/components/modules/ModulesProvider', () => ({
  ModulesProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="modules-provider">{children}</div>
  ),
}))
vi.mock('@/components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="workspace-shell">{children}</div>
  ),
}))
vi.mock('@/components/settings/SettingsRouteTracker', () => ({
  SettingsRouteTracker: () => <div data-testid="settings-tracker" />,
}))
vi.mock('@/components/activity/ActivityTrackingProvider', () => ({
  ActivityTrackingProvider: () => <div data-testid="activity-tracker" />,
}))
vi.mock('@/components/providers/ConnectionState', () => ({
  ConnectionState: () => <div data-testid="connection-state" />,
}))
vi.mock('@/components/navigation/CompatibilityRedirectTracker', () => ({
  CompatibilityRedirectTracker: () => <div data-testid="compatibility-tracker" />,
}))

describe('RootExperienceBoundary', () => {
  beforeEach(() => {
    navigation.pathname = '/'
  })

  it('keeps workspace routes inside workspace-only state and navigation', () => {
    render(
      <RootExperienceBoundary>
        <div>Workspace content</div>
      </RootExperienceBoundary>
    )

    expect(screen.getByTestId('workspace-shell')).toHaveTextContent('Workspace content')
    expect(screen.getByTestId('hat-provider')).toBeInTheDocument()
    expect(screen.getByTestId('notification-provider')).toBeInTheDocument()
    expect(screen.getByTestId('modules-provider')).toBeInTheDocument()
    expect(screen.getByTestId('activity-tracker')).toBeInTheDocument()
    expect(screen.getByTestId('compatibility-tracker')).toBeInTheDocument()
  })

  it.each(['/admin', '/admin/review'])('omits workspace-only state for %s', (pathname) => {
    navigation.pathname = pathname

    render(
      <RootExperienceBoundary>
        <div>Admin content</div>
      </RootExperienceBoundary>
    )

    expect(screen.getByText('Admin content')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-shell')).not.toBeInTheDocument()
    expect(screen.queryByTestId('hat-provider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('notification-provider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('modules-provider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('activity-tracker')).not.toBeInTheDocument()
    expect(screen.queryByTestId('connection-state')).not.toBeInTheDocument()
    expect(screen.queryByTestId('pwa-prompt')).not.toBeInTheDocument()
    expect(screen.getByTestId('compatibility-tracker')).toBeInTheDocument()
  })

  it.each([
    '/login',
    '/register',
    '/forgot-password',
    '/reset-password',
    '/design-system',
    '/design-system/tokens',
  ])('renders %s without workspace navigation', (pathname) => {
    navigation.pathname = pathname

    render(
      <RootExperienceBoundary>
        <div>Standalone content</div>
      </RootExperienceBoundary>
    )

    expect(screen.getByText('Standalone content')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-shell')).not.toBeInTheDocument()
    expect(screen.queryByTestId('hat-provider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('notification-provider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('modules-provider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('activity-tracker')).not.toBeInTheDocument()
    expect(screen.getByTestId('compatibility-tracker')).toBeInTheDocument()
  })

  it.each(['/logins', '/design-systems', '/settings/login'])(
    'keeps %s inside the workspace shell',
    (pathname) => {
      navigation.pathname = pathname

      render(
        <RootExperienceBoundary>
          <div>Workspace content</div>
        </RootExperienceBoundary>
      )

      expect(screen.getByTestId('workspace-shell')).toHaveTextContent('Workspace content')
    }
  )
})
