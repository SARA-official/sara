import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsPage from './page'
import { LAST_SETTINGS_ROUTE_STORAGE_KEY } from '@/components/settings/SettingsRouteTracker'

const state = vi.hoisted(() => ({
  replace: vi.fn(),
  tenant: { id: 'tenant-a', role: 'member' } as {
    id: string
    role: string
    is_platform_admin?: boolean
  } | null,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: state.replace }),
  usePathname: () => '/settings',
}))

vi.mock('@/lib/api/current-tenant', () => ({
  getCurrentTenant: vi.fn(async () => state.tenant),
}))

describe('SettingsPage restoration', () => {
  beforeEach(() => {
    localStorage.clear()
    state.replace.mockReset()
    state.tenant = { id: 'tenant-a', role: 'member' }
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: query === '(min-width: 1080px)' }))
    )
  })

  it('clears a privileged route and falls back to Workspace for an ordinary member', async () => {
    localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, '/settings/ai')

    render(<SettingsPage />)

    await waitFor(() => expect(state.replace).toHaveBeenCalledWith('/settings/workspace'))
    expect(localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)).toBeNull()
  })

  it('restores a privileged route for a server-authorized administrator', async () => {
    localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, '/settings/ai')
    state.tenant = { id: 'tenant-a', role: 'admin' }

    render(<SettingsPage />)

    await waitFor(() => expect(state.replace).toHaveBeenCalledWith('/settings/ai'))
  })

  it('keeps the Settings category list visible below the desktop rail breakpoint', async () => {
    const matchMedia = vi.fn(() => ({ matches: false }))
    vi.stubGlobal('matchMedia', matchMedia)
    localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, '/settings/integrations')

    render(<SettingsPage />)

    await waitFor(() => expect(matchMedia).toHaveBeenCalledWith('(min-width: 1080px)'))
    expect(state.replace).not.toHaveBeenCalled()
    expect(localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)).toBe('/settings/integrations')
  })

  it('never restores a legacy Settings resource route', async () => {
    localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, '/settings/hats')
    state.tenant = { id: 'tenant-a', role: 'admin' }

    render(<SettingsPage />)

    await waitFor(() => expect(state.replace).toHaveBeenCalledWith('/settings/workspace'))
    expect(localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)).toBeNull()
  })
})
