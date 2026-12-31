import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { PluginListResponse } from '@sara/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import { listPlugins } from '@/lib/api/plugins'
import { setPluginInstallationEnabled } from '@/lib/api/plugin-installation'
import { getActiveWorkspaceId, setActiveWorkspaceId } from '@/lib/active-workspace'
import { PluginDirectory, pluginDirectoryQueryKeys } from './PluginDirectory'

const auth = vi.hoisted(() => ({
  user: { id: 'user-1' } as any,
  loading: false,
}))
const admin = vi.hoisted(() => ({ isPlatformAdmin: false }))

vi.mock('@/lib/hooks/usePlatformAdminCapability', () => ({
  usePlatformAdminCapability: () => ({
    isPlatformAdmin: admin.isPlatformAdmin,
    isChecking: false,
    error: null,
    retry: vi.fn(),
  }),
}))
vi.mock('@/lib/api/plugin-installation', () => ({
  setPluginInstallationEnabled: vi.fn(),
}))

vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => auth,
}))
vi.mock('@/lib/api/plugins', () => ({
  listPlugins: vi.fn(),
}))

function response(items: PluginListResponse['items'] = []): PluginListResponse {
  return {
    schema: 'sara.plugins.list.v1',
    state: 'available',
    scope: { kind: 'tenant', tenant_id: '11111111-1111-4111-8111-111111111111' },
    items,
    page: { limit: 50, next_cursor: null },
  }
}

function plugin(
  name: string,
  installation: PluginListResponse['items'][number]['installation'] = null,
  id = '22222222-2222-4222-8222-222222222222'
): PluginListResponse['items'][number] {
  return {
    id,
    slug: name.toLowerCase().replaceAll(' ', '-'),
    name,
    description: `${name} description`,
    publisher: 'SARA',
    trust_level: 'verified',
    status: 'active',
    installation,
  }
}

function activeInstallation(
  state: NonNullable<PluginListResponse['items'][number]['installation']>['state'] = 'active'
): NonNullable<PluginListResponse['items'][number]['installation']> {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    state,
    disabled_reason: state === 'disabled' ? 'Disabled by workspace policy.' : null,
    disabled_at: state === 'disabled' ? '2026-09-24T20:00:00.000Z' : null,
    uninstall_requested_at: null,
    uninstalled_at: null,
    publication: {
      generation: 2,
      activated_at: '2026-09-24T20:00:00.000Z',
      release: {
        id: '44444444-4444-4444-8444-444444444444',
        version: '1.2.3',
        api_version: 'v1',
        status: 'eligible',
        released_at: '2026-09-24T19:00:00.000Z',
      },
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

function renderDirectory(queryClient = new QueryClient(), locale: 'de' | 'en' = 'en') {
  const view = render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
      timeZone="Europe/Berlin"
    >
      <QueryClientProvider client={queryClient}>
        <PluginDirectory />
      </QueryClientProvider>
    </NextIntlClientProvider>
  )
  return { ...view, queryClient }
}

function rerenderDirectory(
  view: ReturnType<typeof renderDirectory>,
  queryClient: QueryClient,
  locale: 'de' | 'en' = 'en'
) {
  view.rerender(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
      timeZone="Europe/Berlin"
    >
      <QueryClientProvider client={queryClient}>
        <PluginDirectory />
      </QueryClientProvider>
    </NextIntlClientProvider>
  )
}

describe('PluginDirectory', () => {
  beforeEach(() => {
    auth.user = { id: 'user-1' }
    auth.loading = false
    admin.isPlatformAdmin = false
    vi.mocked(setPluginInstallationEnabled).mockReset()
    window.localStorage.clear()
    vi.mocked(listPlugins).mockReset()
  })

  it('does not request tenant data during auth hydration or without a user', () => {
    auth.loading = true
    const view = renderDirectory()

    expect(screen.getByText('Checking your session…')).toBeInTheDocument()
    expect(listPlugins).not.toHaveBeenCalled()

    auth.loading = false
    auth.user = null
    rerenderDirectory(view, view.queryClient)

    expect(screen.getByText(/Sign in to view the plugins/)).toBeInTheDocument()
    expect(listPlugins).not.toHaveBeenCalled()
  })

  it('distinguishes loading, measured empty, and retryable error states', async () => {
    const pending = deferred<PluginListResponse>()
    vi.mocked(listPlugins).mockReturnValueOnce(pending.promise)
    renderDirectory()

    expect(screen.getByText(/Loading this workspace's plugin catalog/)).toBeInTheDocument()
    await act(async () => pending.resolve(response()))
    expect(await screen.findByText('0 plugins returned by Core.')).toBeInTheDocument()

    vi.mocked(listPlugins)
      .mockRejectedValueOnce(new Error('secret-network-sentinel'))
      .mockResolvedValueOnce(response())
    const second = renderDirectory()
    expect(await screen.findByText('The plugin catalog could not be loaded.')).toBeInTheDocument()
    expect(screen.queryByText('secret-network-sentinel')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(second.container).toHaveTextContent('0 plugins returned by Core.'))
    second.unmount()
  })

  it('renders catalog-only and installed lifecycle states without inferring surfaces or grants', async () => {
    vi.mocked(listPlugins).mockResolvedValue(
      response([
        plugin('Catalog Plugin'),
        plugin(
          'Installed Plugin',
          activeInstallation('disabled'),
          '55555555-5555-4555-8555-555555555555'
        ),
        plugin(
          'Removed Plugin',
          activeInstallation('uninstalled'),
          '66666666-6666-4666-8666-666666666666'
        ),
      ])
    )
    renderDirectory()

    expect(await screen.findByText('Catalog Plugin')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Registered in the catalog · Not yet published or installed in this workspace'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/available/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument()
    expect(screen.getByText('Installed in this workspace')).toBeInTheDocument()
    expect(screen.getByText('Not installed in this workspace')).toBeInTheDocument()
    expect(screen.getByText('Disabled')).toBeInTheDocument()
    expect(screen.getByText('Uninstalled')).toBeInTheDocument()
    expect(screen.getAllByText('Release 1.2.3 · API v1')).toHaveLength(2)
    expect(screen.queryByText(/scope|grant|surface/i)).not.toBeInTheDocument()
  })

  it('renders the catalog-only label and lifecycle states in German, not English (PLG-L03/PLAT-304)', async () => {
    vi.mocked(listPlugins).mockResolvedValue(
      response([
        plugin('Catalog Plugin'),
        plugin(
          'Installed Plugin',
          activeInstallation('disabled'),
          '55555555-5555-4555-8555-555555555555'
        ),
      ])
    )
    renderDirectory(new QueryClient(), 'de')

    expect(await screen.findByText('Catalog Plugin')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Im Katalog registriert · Noch nicht veröffentlicht oder in diesem Arbeitsbereich installiert'
      )
    ).toBeInTheDocument()
    expect(screen.getByText('In diesem Arbeitsbereich installiert')).toBeInTheDocument()
    expect(screen.getByText('Deaktiviert')).toBeInTheDocument()
    expect(screen.getByText('2 Plugins von Core zurückgegeben.')).toBeInTheDocument()
    // None of the English strings this page used to hard-code leak through in German.
    expect(screen.queryByText(/Registered in the catalog/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Not yet published or installed/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Installed in this workspace/)).not.toBeInTheDocument()
    expect(screen.queryByText('Disabled')).not.toBeInTheDocument()
  })

  it('partitions cache by workspace and user without retaining prior tenant content', async () => {
    setActiveWorkspaceId('user-1', 'workspace-a')
    const workspaceB = deferred<PluginListResponse>()
    const userTwo = deferred<PluginListResponse>()
    vi.mocked(listPlugins).mockImplementation(() => {
      const workspaceId = getActiveWorkspaceId(auth.user.id)
      if (auth.user.id === 'user-2') return userTwo.promise
      if (workspaceId === 'workspace-b') return workspaceB.promise
      return Promise.resolve(response([plugin('Workspace A Plugin')]))
    })
    const view = renderDirectory()

    expect(await screen.findByText('Workspace A Plugin')).toBeInTheDocument()

    act(() => setActiveWorkspaceId('user-1', 'workspace-b'))
    await waitFor(() => {
      expect(screen.queryByText('Workspace A Plugin')).not.toBeInTheDocument()
      expect(screen.getByText(/Loading this workspace's plugin catalog/)).toBeInTheDocument()
    })
    await act(async () => workspaceB.resolve(response([plugin('Workspace B Plugin')])))
    expect(await screen.findByText('Workspace B Plugin')).toBeInTheDocument()

    setActiveWorkspaceId('user-2', 'workspace-c')
    auth.user = { id: 'user-2' }
    rerenderDirectory(view, view.queryClient)
    await waitFor(() => {
      expect(screen.queryByText('Workspace B Plugin')).not.toBeInTheDocument()
      expect(screen.getByText(/Loading this workspace's plugin catalog/)).toBeInTheDocument()
    })
    await act(async () => userTwo.resolve(response([plugin('User Two Plugin')])))
    expect(await screen.findByText('User Two Plugin')).toBeInTheDocument()

    expect(
      view.queryClient.getQueryData(
        pluginDirectoryQueryKeys.subject({ userId: 'user-1', workspaceId: 'workspace-a' })
      )
    ).toEqual(response([plugin('Workspace A Plugin')]))
    expect(
      view.queryClient.getQueryData(
        pluginDirectoryQueryKeys.subject({ userId: 'user-1', workspaceId: 'workspace-b' })
      )
    ).toEqual(response([plugin('Workspace B Plugin')]))
    expect(
      view.queryClient.getQueryData(
        pluginDirectoryQueryKeys.subject({ userId: 'user-2', workspaceId: 'workspace-c' })
      )
    ).toEqual(response([plugin('User Two Plugin')]))
  })

  it('labels catalog and installation status as neutral badges and offers no toggle to non-admins', async () => {
    vi.mocked(listPlugins).mockResolvedValue(
      response([plugin('Dev Control', activeInstallation('disabled'))])
    )
    renderDirectory()

    expect(await screen.findByText('Dev Control')).toBeInTheDocument()
    const catalogBadge = screen.getByText('Catalog:').parentElement!
    expect(catalogBadge).toHaveTextContent('Catalog:active')
    const installationBadge = screen.getByText('Installation:').parentElement!
    expect(installationBadge).toHaveTextContent('Installation:Disabled')
    for (const badge of [catalogBadge, installationBadge]) {
      expect(badge.className).not.toMatch(/bg-primary|bg-secondary|hover:/)
    }
    expect(
      screen.queryByRole('button', { name: /Enable installation|Disable installation/ })
    ).toBeNull()
  })

  it('lets a platform admin enable a disabled installation and confirms the new state', async () => {
    admin.isPlatformAdmin = true
    const disabled = response([plugin('Dev Control', activeInstallation('disabled'))])
    const active = response([plugin('Dev Control', activeInstallation('active'))])
    vi.mocked(listPlugins).mockResolvedValueOnce(disabled).mockResolvedValue(active)
    vi.mocked(setPluginInstallationEnabled).mockResolvedValue({
      installationId: '33333333-3333-4333-8333-333333333333',
      state: 'active',
      previousState: 'disabled',
      changed: true,
    })
    renderDirectory(new QueryClient(), 'de')

    fireEvent.click(await screen.findByRole('button', { name: 'Installation aktivieren' }))

    await waitFor(() =>
      expect(setPluginInstallationEnabled).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        '33333333-3333-4333-8333-333333333333',
        true
      )
    )
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Erledigt. Die Installation ist jetzt: Aktiv.'
    )
    expect(
      await screen.findByRole('button', { name: 'Installation deaktivieren' })
    ).toBeInTheDocument()
    expect(screen.getByText('Installation:').parentElement).toHaveTextContent('Installation:Aktiv')
  })
})
