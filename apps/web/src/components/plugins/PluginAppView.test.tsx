import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import { PluginAppView } from './PluginAppView'

const auth = vi.hoisted(() => ({ user: { id: 'user-1' } as any, loading: false }))
const navigation = vi.hoisted(() => ({
  query: {
    isPending: false,
    isError: false,
    data: [] as unknown[],
    refetch: vi.fn(),
  },
}))
const host = vi.hoisted(() => ({ props: null as any }))

vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => auth }))
vi.mock('@/lib/api-config', () => ({
  getPluginGatewayOrigin: () => 'https://plugins-dev.hosted-sara.example',
}))
vi.mock('@/lib/api/plugin-navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/plugin-navigation')>()),
  usePluginNavigationEntries: () => navigation.query,
}))
vi.mock('./PluginSurfaceHost', () => ({
  PluginSurfaceHost: (props: unknown) => {
    host.props = props
    return <div data-testid="plugin-surface-host" />
  },
}))

const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000aa'
const entry = {
  installationId: INSTALLATION_ID,
  pluginName: 'SARA Dev Control',
  pluginSlug: 'dev-control',
  surface: {
    id: 'sessions',
    title: 'plugins.devControl.surfaces.sessions',
    entry: '/dev-control/sessions',
    kind: 'page',
  },
  surfaceGranted: true,
}

function renderView(installationId = INSTALLATION_ID, locale: 'de' | 'en' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
      timeZone="Europe/Berlin"
    >
      <PluginAppView installationId={installationId} />
    </NextIntlClientProvider>
  )
}

describe('PluginAppView', () => {
  beforeEach(() => {
    auth.user = { id: 'user-1' }
    auth.loading = false
    navigation.query = { isPending: false, isError: false, data: [entry], refetch: vi.fn() }
    host.props = null
  })

  it('mounts the surface host for the installation first surface through the gateway', () => {
    renderView()

    expect(screen.getByRole('heading', { name: 'SARA Dev Control' })).toBeInTheDocument()
    expect(screen.getByTestId('plugin-surface-host')).toBeInTheDocument()
    expect(host.props).toEqual({
      state: {
        status: 'loaded',
        surfaces: [
          {
            pluginSlug: 'dev-control',
            key: 'sessions',
            kind: 'page',
            route: '/dev-control/sessions',
            label: 'Sessions',
            requiredScope: 'plugin.installation.surface.granted',
          },
        ],
      },
      grantedScopes: ['plugin.installation.surface.granted'],
      gatewayOrigin: 'https://plugins-dev.hosted-sara.example',
      installationId: INSTALLATION_ID,
      installationState: 'active',
    })
  })

  it('withholds the surface grant when the installation lacks a declared scope', () => {
    navigation.query.data = [{ ...entry, surfaceGranted: false }]
    renderView()
    expect(host.props.grantedScopes).toEqual([])
  })

  it('says honestly when the installation is not active here, in German too', () => {
    navigation.query.data = []
    renderView(INSTALLATION_ID, 'de')

    expect(screen.queryByTestId('plugin-surface-host')).toBeNull()
    expect(screen.getByText(/Dieses Plugin ist hier nicht verfügbar/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Plugin-Einstellungen öffnen' })).toHaveAttribute(
      'href',
      '/settings/plugins'
    )
  })

  it('keeps loading and load failure apart from "not available"', () => {
    navigation.query = { isPending: true, isError: false, data: undefined as any, refetch: vi.fn() }
    const loading = renderView()
    expect(screen.getByRole('status')).toHaveTextContent('Loading this plugin…')
    loading.unmount()

    navigation.query = { isPending: false, isError: true, data: undefined as any, refetch: vi.fn() }
    renderView()
    expect(screen.getByText('This plugin could not be loaded.')).toBeInTheDocument()
    expect(screen.queryByText(/not available here/)).toBeNull()
  })
})
