import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import deSettings from '../../../messages/de/settings.json'
import { IntegrationsHubPage } from './IntegrationsHubPage'

vi.mock('@/lib/api/current-tenant', () => ({
  getCurrentTenant: vi.fn(async () => ({ id: 'tenant-fixture', role: 'member' })),
}))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn(async () => ({})) }))
vi.mock('@/design-system/primitives/Toast/toast-store', async (original) => ({
  ...(await original<typeof import('@/design-system/primitives/Toast/toast-store')>()),
  useToast: () => ({ toast: vi.fn() }),
}))
vi.mock('@/lib/api/integrations', () => ({
  buildSyncRequestFromProfile: vi.fn(),
  getIntegrationSyncProfile: vi.fn(),
  initiateOAuthReconnect: vi.fn(),
  saveOAuthClientConfig: vi.fn(),
  removeOAuthClientConfig: vi.fn(),
  syncIntegration: vi.fn(),
  getOAuthClientConfig: vi.fn(),
}))
vi.mock('./IntegrationCallbackBanner', () => ({ IntegrationCallbackBanner: () => null }))
vi.mock('./DefaultIntegrationAccounts', () => ({
  DefaultIntegrationAccounts: ({ onStatus }: { onStatus: (value: unknown) => void }) => {
    useEffect(() => {
      onStatus({ state: 'ready', unset: 4, unavailable: 0 })
    }, [onStatus])
    return <section id="default-accounts" />
  },
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/settings/integrations')
})

describe('Account-specific sync warning', () => {
  it('names Google revocation and retains the provider reason after the retry policy stops sync', async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(0), 0)
    )
    HTMLElement.prototype.scrollIntoView = vi.fn()
    window.history.replaceState({}, '', '/settings/integrations#integration-account-google-fixture')
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        items: [], page: { next_cursor: null },
        integrations: {
          google: {
            status_access: 'available',
            connected: true,
            credentialHealth: { state: 'reconnect_required' },
            accounts: [{
              id: 'google-fixture',
              email: 'owner@example.test',
              label: 'Owner',
              status: 'active',
              heartbeat_sync_enabled: false,
              auto_sync_products: ['calendar', 'contacts'],
              processing_attempts: 6,
              last_heartbeat_error: {
                code: 'MAX_ATTEMPTS_EXCEEDED',
                message: 'Exceeded maximum retry attempts (5); last provider failure: invalid_grant; token expired or revoked',
                occurred_at: '2026-10-08T09:25:00Z',
              },
            }],
          },
        },
      }),
    })))
    render(
      <NextIntlClientProvider locale="de" messages={{ settings: deSettings }} timeZone="UTC">
        <IntegrationsHubPage />
      </NextIntlClientProvider>
    )

    const warning = await screen.findByRole('region', { name: /Aufmerksamkeit/ })
    expect(within(warning).queryByText(/invalid_grant|MAX_ATTEMPTS_EXCEEDED/)).not.toBeInTheDocument()
    expect(within(warning).getByRole('link', { name: 'Kontodetails öffnen' })).toHaveAttribute(
      'href', '#integration-account-google-fixture'
    )
    fireEvent.click(await within(warning).findByRole('button', { name: 'Information zur Anmeldung' }))
    expect(await screen.findByText('Neu verbinden nötig')).toBeVisible()
    await waitFor(() =>
      expect(document.getElementById('integration-account-google-fixture')).toHaveProperty(
        'open', true
      )
    )
  })

  it('renders the actual five-day age, disabled heartbeat and account action despite enabled product preferences', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-07T10:35:19Z'))
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      return window.setTimeout(() => callback(0), 0)
    })
    HTMLElement.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          items: [], page: { next_cursor: null },
          integrations: {
            microsoft: {
              status_access: 'available',
              connected: true,
              credentialHealth: { state: 'healthy' },
              accounts: [
                {
                  id: 'microsoft-fixture',
                  email: 'owner@example.test',
                  label: 'Owner',
                  status: 'active',
                  heartbeat_sync_enabled: false,
                  future_sync_enabled: true,
                  auto_sync_products: ['calendar', 'email'],
                  last_delta_sync_at: '2026-10-02T10:35:19Z',
                  last_full_sync_at: '2026-10-01T09:00:00Z',
                  processing_attempts: 14439,
                },
              ],
            },
          },
        }),
      }))
    )
    render(
      <NextIntlClientProvider locale="de" messages={{ settings: deSettings }} timeZone="UTC">
        <IntegrationsHubPage />
      </NextIntlClientProvider>
    )
    const warning = await screen.findByRole('region', { name: /Aufmerksamkeit/ })
    expect(await within(warning).findByText(/Microsoft.*owner@example.test/)).toBeVisible()
    expect(within(warning).getByText(/02.*Okt.*2026.*10:35:19.*5 Tagen, 0 Sekunden/)).toBeVisible()
    expect(within(warning).getByText(/Kalender, E-Mail.*5 Tagen, 0 Sekunden/)).toBeVisible()
    expect(
      within(warning).getByText('Die automatische Synchronisierung ist ausgeschaltet.')
    ).toBeVisible()
    expect(within(warning).queryByText(/Verarbeitungsversuche/)).not.toBeInTheDocument()
    const action = within(warning).getByRole('link', { name: 'Kontodetails öffnen' })
    expect(action).toHaveAttribute('href', '#integration-account-microsoft-fixture')
    // jsdom cannot navigate; the browser check exercises the native anchor click.
    action.addEventListener('click', (event) => event.preventDefault(), { once: true })
    fireEvent.click(action)
    act(() => {
      window.history.replaceState(
        {},
        '',
        '/settings/integrations#integration-account-microsoft-fixture'
      )
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitFor(() =>
      expect(document.getElementById('integration-account-microsoft-fixture')).toHaveProperty(
        'open',
        true
      )
    )
    const accountDetails = document.getElementById('integration-account-microsoft-fixture')!
    expect(within(accountDetails).queryByText(/Synchronisierung: Nie/)).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Mail.*Kalender.*Chat/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  it('refreshes recovered Google on return and resumes paused IMAP via the existing account settings path', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-28T14:30:00Z'))
    let googleRecovered = false
    let imapResumed = false
    const payload = () => ({ integrations: {
      google: {
        status_access: 'available', connected: true,
        credentialHealth: { state: googleRecovered ? 'healthy' : 'reconnect_required' },
        accounts: [{
          id: 'google-fixture', email: 'google@example.test', status: 'active',
          heartbeat_sync_enabled: true, auto_sync_products: ['email'],
          last_delta_sync_at: googleRecovered ? '2026-10-28T14:29:00Z' : '2026-10-27T09:00:00Z',
          last_heartbeat_error: googleRecovered ? null : {
            code: 'MAX_ATTEMPTS_EXCEEDED', occurred_at: '2026-10-27T09:53:00Z',
            message: 'Failed to refresh access token: invalid_grant',
          },
        }],
      },
      imap: {
        status_access: 'available', connected: true,
        accounts: [{
          id: 'imap-fixture', email: 'imap@example.test', status: 'active',
          heartbeat_sync_enabled: imapResumed, auto_sync_products: ['email'],
          last_delta_sync_at: '2026-10-28T12:58:00Z', processing_attempts: imapResumed ? 0 : 6,
          last_heartbeat_error: imapResumed ? null : {
            code: 'MAX_ATTEMPTS_EXCEEDED', occurred_at: '2026-10-28T13:28:00Z',
            message: 'could not determine data type of parameter $8',
          },
        }],
      },
    } })
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        expect(String(url)).toBe('/api/integrations/imap/accounts/imap-fixture/settings')
        expect(JSON.parse(String(init.body))).toEqual({ email_sync_enabled: true })
        imapResumed = true
      }
      return { ok: true, json: async () => payload() }
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<NextIntlClientProvider locale="de" messages={{ settings: deSettings }} timeZone="Europe/Vienna">
      <IntegrationsHubPage />
    </NextIntlClientProvider>)
    await screen.findAllByRole('button', { name: 'Information zur Anmeldung' })
    const row = document.querySelector('[data-integration-overview-account="imap-fixture"]') as HTMLElement
    expect(within(row).getByText('Abgleich gestört · pausiert').closest('[data-tone]')).toHaveAttribute('data-tone', 'warning')
    const warning = screen.getByRole('region', { name: /Aufmerksamkeit/ })
    expect(warning).not.toHaveTextContent(/\$8|MAX_ATTEMPTS_EXCEEDED|Verarbeitungsversuche/)
    expect(warning).toHaveTextContent('Der Abgleich ist gestört. Wir kümmern uns.')

    googleRecovered = true
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Information zur Anmeldung' })).not.toBeInTheDocument())
    expect(screen.queryByText('Grund unbekannt.')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/integrations/status', expect.objectContaining({ cache: 'no-store' }))

    fireEvent.click(within(row).getByRole('button', { name: 'Abgleich wieder starten' }))
    await within(row).findByText('Der Abgleich wurde wieder aktiviert.')
    expect(within(row).queryByRole('button', { name: 'Abgleich wieder starten' })).not.toBeInTheDocument()
    expect(within(row).queryByText('Abgleich gestört · pausiert')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /Aufmerksamkeit/ })).not.toBeInTheDocument()
  })

})
