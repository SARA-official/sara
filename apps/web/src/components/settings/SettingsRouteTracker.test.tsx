import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsRouteTracker, LAST_SETTINGS_ROUTE_STORAGE_KEY } from './SettingsRouteTracker'

const state = vi.hoisted(() => ({
  pathname: '/settings/workspace',
  tenant: { id: 'tenant-a', role: 'member' } as {
    id: string
    role: string
    is_platform_admin?: boolean
  } | null,
}))

vi.mock('next/navigation', () => ({
  usePathname: () => state.pathname,
}))

vi.mock('@/lib/api/current-tenant', () => ({
  getCurrentTenant: vi.fn(async () => state.tenant),
}))

describe('SettingsRouteTracker', () => {
  beforeEach(() => {
    localStorage.clear()
    state.pathname = '/settings/workspace'
    state.tenant = { id: 'tenant-a', role: 'member' }
  })

  it('stores a canonical public settings route', () => {
    render(<SettingsRouteTracker />)

    expect(localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)).toBe('/settings/workspace')
  })

  it('stores Appearance as an account-scoped public settings route', () => {
    state.pathname = '/settings/appearance'

    render(<SettingsRouteTracker />)

    expect(localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)).toBe('/settings/appearance')
  })

  it('does not retain a privileged route for an ordinary member', async () => {
    localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, '/settings/ai')
    state.pathname = '/settings/ai'

    render(<SettingsRouteTracker />)

    await waitFor(() => {
      expect(localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)).toBeNull()
    })
  })

  it('stores a privileged route for a server-authorized administrator', async () => {
    state.pathname = '/settings/provider-credentials'
    state.tenant = { id: 'tenant-a', role: 'admin' }

    render(<SettingsRouteTracker />)

    await waitFor(() => {
      expect(localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)).toBe(
        '/settings/provider-credentials'
      )
    })
  })
})
