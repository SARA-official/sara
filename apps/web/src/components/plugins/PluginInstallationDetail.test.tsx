/**
 * Outcomes the installation detail page must keep apart: the first declared surface renders through
 * `PluginSurfaceHost` when the active release's scopes are fully granted, an honest "not shown"
 * (denied) or "no gateway configured" notice when they are not or none is configured, an honest
 * "not wired" notice when there is no active publication at all (`activeVersion === null`), and a
 * distinct not-found state when the installation is not visible to this tenant.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import {
  getPluginInstallation,
  PluginInstallationRequestError,
  type PluginInstallationSummary,
} from '@/lib/api/plugin-installation'
import { getCurrentTenantId } from '@/lib/api/current-tenant'
import { getPluginGatewayOrigin } from '@/lib/api-config'
import { openPluginUiSession } from '@/lib/api/plugin-ui-session'
import { PluginInstallationDetail } from './PluginInstallationDetail'

const auth = vi.hoisted(() => ({
  user: { id: 'user-1' } as any,
  loading: false,
}))

vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => auth,
}))
vi.mock('@/lib/api/plugin-installation', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/plugin-installation')>(
    '@/lib/api/plugin-installation'
  )
  return { ...actual, getPluginInstallation: vi.fn() }
})
vi.mock('@/lib/api/plugin-ui-session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/plugin-ui-session')>(
    '@/lib/api/plugin-ui-session'
  )
  return { ...actual, openPluginUiSession: vi.fn() }
})
vi.mock('@/lib/api/current-tenant', () => ({
  getCurrentTenantId: vi.fn(),
}))
vi.mock('@/lib/api-config', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-config')>('@/lib/api-config')
  return { ...actual, getPluginGatewayOrigin: vi.fn(() => null) }
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const INSTALLATION_ID = '22222222-2222-4222-8222-222222222222'

function installation(
  overrides: Partial<PluginInstallationSummary> = {}
): PluginInstallationSummary {
  return {
    installationId: INSTALLATION_ID,
    tenantId: TENANT_ID,
    pluginId: '33333333-3333-4333-8333-333333333333',
    pluginSlug: 'dev-control',
    pluginName: 'Dev Control',
    publisher: 'SARA',
    catalogStatus: 'active',
    state: 'active',
    storageSchema: 'plugin_dev_control',
    storageRole: 'plugin_dev_control_role',
    permissionEpoch: 3,
    disabledReason: null,
    disabledAt: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-20T00:00:00.000Z',
    publication: {
      activeReleaseId: '44444444-4444-4444-8444-444444444444',
      generation: 2,
      activatedAt: '2026-09-20T00:00:00.000Z',
      releaseStatus: 'eligible',
      pluginVersionId: '55555555-5555-4555-8555-555555555555',
      version: '1.2.3',
    },
    activeVersion: {
      version: '1.2.3',
      surfaces: [
        { id: 'sessions', title: 'Sessions', entry: '/dev-control/sessions', kind: 'page' },
      ],
      declaredScopes: ['devcontrol.sessions.read'],
    },
    effectiveScopes: ['devcontrol.sessions.read'],
    ...overrides,
  }
}

function renderDetail(locale: 'de' | 'en' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
      timeZone="Europe/Berlin"
    >
      <QueryClientProvider client={new QueryClient()}>
        <PluginInstallationDetail installationId={INSTALLATION_ID} />
      </QueryClientProvider>
    </NextIntlClientProvider>
  )
}

describe('PluginInstallationDetail', () => {
  beforeEach(() => {
    auth.user = { id: 'user-1' }
    auth.loading = false
    vi.mocked(getCurrentTenantId).mockReset().mockResolvedValue(TENANT_ID)
    vi.mocked(getPluginInstallation).mockReset()
    vi.mocked(getPluginGatewayOrigin).mockReset().mockReturnValue(null)
    vi.mocked(openPluginUiSession)
      .mockReset()
      .mockResolvedValue({
        token: 'sara-ui-session.v1.test-token',
        sessionId: '66666666-6666-4666-8666-666666666666',
        nonce: 'n'.repeat(43),
        assetUrl: `https://plugins.example/sha256/${'a'.repeat(64)}/ui/sessions.mjs`,
        frameUrl: 'https://plugins.example/v1/ui-frame',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      })
  })

  it('shows the honest no-gateway notice when the first surface is granted but no gateway is configured', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(installation())
    renderDetail()

    expect(await screen.findByText('Dev Control')).toBeInTheDocument()
    expect(screen.getByText('Active release 1.2.3')).toBeInTheDocument()
    expect(screen.getByTestId('surface-no-gateway')).toBeInTheDocument()
    expect(screen.queryByTestId('surface-frame')).not.toBeInTheDocument()
    expect(screen.queryByTestId('surface-denied')).not.toBeInTheDocument()
  })

  it('renders the first surface in an iframe when a gateway is configured and scopes are fully granted', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(installation())
    vi.mocked(getPluginGatewayOrigin).mockReturnValue('https://plugins.example')
    renderDetail()

    const frame = await screen.findByTestId('surface-frame')
    expect(frame).toHaveAttribute('src', 'https://plugins.example/v1/ui-frame')
    expect(openPluginUiSession).toHaveBeenCalledWith(
      {
        installationId: INSTALLATION_ID,
        surfaceKey: 'sessions',
        gatewayOrigin: 'https://plugins.example',
      },
      expect.anything()
    )
  })

  it('says a disabled installation is disabled, not that a permission is missing', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(
      installation({ state: 'disabled', effectiveScopes: [] })
    )
    vi.mocked(getPluginGatewayOrigin).mockReturnValue('https://plugins.example')
    renderDetail('de')

    expect(await screen.findByTestId('surface-inactive')).toHaveTextContent(
      'Die Installation ist deaktiviert; ihre Oberfläche wird nicht geladen.'
    )
    expect(screen.queryByTestId('surface-denied')).not.toBeInTheDocument()
    expect(openPluginUiSession).not.toHaveBeenCalled()
  })

  it('shows the denied notice when the installation does not hold every declared scope', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(installation({ effectiveScopes: [] }))
    vi.mocked(getPluginGatewayOrigin).mockReturnValue('https://plugins.example')
    renderDetail()

    expect(await screen.findByTestId('surface-denied')).toBeInTheDocument()
    expect(screen.queryByTestId('surface-frame')).not.toBeInTheDocument()
  })

  it('shows the honest not-wired notice when there is no active publication', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(
      installation({ publication: null, activeVersion: null, effectiveScopes: [] })
    )
    renderDetail()

    expect(
      await screen.findByText(
        /declared UI surfaces and this installation's granted scopes are not exposed/u
      )
    ).toBeInTheDocument()
    expect(screen.queryByTestId('surface-frame')).not.toBeInTheDocument()
  })

  it('reports a not-found state distinctly from a load error', async () => {
    vi.mocked(getPluginInstallation).mockRejectedValue(
      new PluginInstallationRequestError(404, 'installation_not_found', 'not found')
    )
    renderDetail()

    expect(await screen.findByTestId('installation-not-found')).toBeInTheDocument()
    expect(screen.getByText('This installation could not be found.')).toBeInTheDocument()
    expect(
      screen.queryByText('The plugin installation could not be loaded.')
    ).not.toBeInTheDocument()
  })

  it('renders the German catalogue for the same installation', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(installation())
    renderDetail('de')

    expect(await screen.findByText('Dev Control')).toBeInTheDocument()
    expect(screen.getByText('Aktives Release 1.2.3')).toBeInTheDocument()
    expect(screen.getByText('Zurück zu Plugins')).toBeInTheDocument()
  })

  it('shows the no-gateway notice in German, not English', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(installation())
    renderDetail('de')

    const notice = await screen.findByTestId('surface-no-gateway')
    expect(notice).toHaveTextContent(/Gateway-Ursprung/u)
    expect(notice).not.toHaveTextContent(/no plugin gateway origin/iu)
  })

  it('resolves a raw manifest i18n key into a readable label instead of showing the key', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(
      installation({
        activeVersion: {
          version: '1.2.3',
          surfaces: [
            {
              id: 'sessions',
              // What the API hands back today: the manifest's raw `label_i18n_key`, not a resolved
              // display string (`installation-admin.ts`'s `surfacesFromManifest`).
              title: 'plugins.devControl.surfaces.sessions',
              entry: '/dev-control/sessions',
              kind: 'page',
            },
          ],
          declaredScopes: ['devcontrol.sessions.read'],
        },
      })
    )
    renderDetail()

    expect(await screen.findByText('Sessions')).toBeInTheDocument()
    expect(screen.queryByText('plugins.devControl.surfaces.sessions')).not.toBeInTheDocument()
  })

  it('shows only the "declares no surfaces" notice for a zero-surface release, never "no plugins installed"', async () => {
    vi.mocked(getPluginInstallation).mockResolvedValue(
      installation({
        activeVersion: { version: '1.2.3', surfaces: [], declaredScopes: [] },
        effectiveScopes: [],
      })
    )
    renderDetail('de')

    expect(
      await screen.findByText('Dieses Release deklariert keine UI-Oberflächen.')
    ).toBeInTheDocument()
    expect(screen.queryByText(/keine plugins installiert/iu)).not.toBeInTheDocument()
    expect(screen.queryByText(/no plugins are installed/iu)).not.toBeInTheDocument()
  })
})
