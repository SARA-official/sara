import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'

import { IntegrationSettings } from './IntegrationSettings'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'

function renderSettings(ui: ReactNode, locale: 'de' | 'en' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

const integrationApi = vi.hoisted(() => ({
  getOAuthClientConfig: vi.fn(),
  getIntegrationSyncProfile: vi.fn(),
  buildSyncRequestFromProfile: vi.fn(),
  syncIntegration: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/lib/auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test' })),
}))

vi.mock('@/design-system/primitives/Toast/toast-store', async (original) => ({
  ...(await original<typeof import('@/design-system/primitives/Toast/toast-store')>()),
  useToast: () => ({ toast: integrationApi.toast }),
}))

vi.mock('@/lib/api/integrations', () => ({
  buildSyncRequestFromProfile: integrationApi.buildSyncRequestFromProfile,
  getIntegrationSyncProfile: integrationApi.getIntegrationSyncProfile,
  initiateOAuthReconnect: vi.fn(),
  saveOAuthClientConfig: vi.fn(),
  removeOAuthClientConfig: vi.fn(),
  syncIntegration: integrationApi.syncIntegration,
  getOAuthClientConfig: integrationApi.getOAuthClientConfig,
}))

const oauthSnapshot = {
  provider: 'google',
  configured: true,
  can_edit_tenant_override: true,
  source: 'tenant',
  scope: 'tenant',
  version: 3,
  fingerprint: 'abcdef0123456789',
}

describe('IntegrationSettings ownership modes', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/telegram/status')) {
        return {
          ok: true,
          json: async () => ({
            provider: 'telegram',
            configured: true,
            enabled: true,
            tenant_id: 'tenant-1',
            credential_id: 'credential-1',
            version: 1,
            fingerprint: 'telegram-fingerprint',
            rotated_at: null,
            updated_at: null,
            bindings_count: 2,
          }),
        }
      }
      if (url.endsWith('/status')) {
        return {
          ok: true,
          json: async () => ({
            integrations: {
              imap: { status_access: 'available', connected: false, accounts: [] },
            },
          }),
        }
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    integrationApi.getOAuthClientConfig.mockImplementation(async (provider: string) => ({
      ...oauthSnapshot,
      provider,
    }))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('renders account rows after status arrives while workspace context is still pending', async () => {
    let resolveContext!: (response: unknown) => void
    const pendingContext = new Promise((resolve) => {
      resolveContext = resolve
    })
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/me')) return pendingContext
      if (String(input).endsWith('/status'))
        return {
          ok: true,
          json: async () => ({
            integrations: {
              google: {
                connected: true,
                status_access: 'available',
                accounts: [
                  {
                    id: 'first-paint-account',
                    email: 'first-paint@example.test',
                    label: 'Fixture',
                    status: 'active',
                    heartbeat_sync_enabled: true,
                    last_delta_sync_at: '2026-10-07T10:00:00Z',
                  },
                ],
              },
            },
          }),
        }
      throw new Error(`Unexpected request: ${String(input)}`)
    })
    try {
      renderSettings(<IntegrationSettings mode="account" presentation="overview" />)
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me', expect.any(Object)))
      expect(await screen.findByText('first-paint@example.test')).toBeVisible()
    } finally {
      resolveContext({ ok: true, json: async () => ({ current_tenant: null }) })
    }
  })

  it('keeps workspace credential editors out of the personal account owner', async () => {
    renderSettings(<IntegrationSettings mode="account" />)

    const addAccount = await screen.findByRole('button', { name: 'Add account' })
    expect(screen.queryByRole('heading', { name: 'IMAP mailbox' })).not.toBeInTheDocument()
    fireEvent.click(addAccount)
    expect(screen.getByRole('menuitem', { name: 'Google' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'Microsoft 365' })).toBeVisible()
    expect(screen.queryByText(/Workspace OAuth credential/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Telegram bot/i)).not.toBeInTheDocument()
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/integrations/status', expect.any(Object))
    )
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/telegram/status'))).toBe(
      false
    )
    expect(integrationApi.getOAuthClientConfig).not.toHaveBeenCalled()
  })

  it('keeps personal account and sync controls out of the workspace credential owner', async () => {
    renderSettings(<IntegrationSettings mode="workspace" />)

    await screen.findByText('Telegram bot')
    // Google/Microsoft OAuth applications moved to WorkspaceOAuthApplications on the same page.
    expect(screen.queryByText(/Workspace OAuth credential/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Google Workspace')).not.toBeInTheDocument()
    expect(screen.queryByText(/Google Workspace accounts/i)).not.toBeInTheDocument()
    expect(screen.queryByText('IMAP mailbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Add account/i })).not.toBeInTheDocument()
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/integrations/telegram/status',
        expect.any(Object)
      )
    )
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/integrations/status')).toBe(
      false
    )
    expect(integrationApi.getOAuthClientConfig).toHaveBeenCalledTimes(2)
  })

  it('shows workspace Telegram status as unavailable and keeps edits fail-closed on a failed read', async () => {
    let telegramRead: 'throw' | 'malformed' | 'configured' | 'empty' = 'configured'
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/telegram/status')) {
        if (telegramRead === 'throw') throw new Error('Telegram status network failure')
        return {
          ok: true,
          json: async () =>
            telegramRead === 'malformed'
              ? { configured: 'true' }
              : {
                  configured: telegramRead === 'configured',
                  enabled: false,
                  bindings_count: 0,
                  version: 1,
                },
        }
      }
      if (url.endsWith('/me')) {
        return {
          ok: true,
          json: async () => ({ current_tenant: { id: 'tenant-1', name: 'Workspace' } }),
        }
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    renderSettings(<IntegrationSettings mode="workspace" />)
    fireEvent.click(await screen.findByText('Telegram bot'))

    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeEnabled()

    telegramRead = 'throw'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh integrations' }))
    await screen.findAllByText('Status unavailable')
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save Telegram settings' })).toBeDisabled()
    expect(screen.getByLabelText('Bot token')).toBeDisabled()

    telegramRead = 'malformed'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh integrations' }))
    expect(await screen.findByText(/Some sources could not be read: Telegram/)).toBeInTheDocument()
    expect(screen.queryByText('Integrations refreshed.')).not.toBeInTheDocument()

    telegramRead = 'empty'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh integrations' }))
    await waitFor(() => expect(integrationApi.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Integrations refreshed.' })
    ))
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save Telegram settings' })).toBeEnabled()
  })

  it('renders account empty states and actions from the German catalog', async () => {
    renderSettings(<IntegrationSettings mode="account" />, 'de')

    const addAccount = await screen.findByRole('button', { name: 'Konto hinzufügen' })
    expect(screen.queryByText('Noch kein IMAP-Konto verbunden.')).not.toBeInTheDocument()
    expect(document.querySelectorAll('[data-integration-account]')).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Konten aktualisieren' })).toBeInTheDocument()
    fireEvent.click(addAccount)
    fireEvent.click(screen.getByRole('menuitem', { name: 'IMAP-Postfach' }))
    expect(await screen.findByText('E-Mail-Adresse')).toBeInTheDocument()
  })

  it('keeps account OAuth connect available and avoids repeating an account email', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/status')) {
        return {
          ok: true,
          json: async () => ({
            integrations: {
              google: {
                connected: true,
                primary_account_email: 'owner@example.com',
                syncEnabled: { calendar: true, contacts: false, email: true },
                accounts: [
                  {
                    id: 'google-owner',
                    label: 'owner@example.com',
                    email: 'owner@example.com',
                    status: 'active',
                    is_primary: true,
                    auto_sync_products: ['calendar', 'email'],
                  },
                ],
              },
            },
          }),
        }
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    renderSettings(<IntegrationSettings mode="account" />)
    fireEvent.click((await screen.findByText('owner@example.com', { selector: 'summary span[title]' })).closest('summary')!)

    fireEvent.click(screen.getByRole('button', { name: 'Add account' }))
    expect(screen.getByRole('menuitem', { name: 'Google' })).toBeEnabled()
    expect(screen.getByRole('menuitem', { name: 'Microsoft 365' })).toBeEnabled()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(integrationApi.getOAuthClientConfig).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeEnabled()

    const accountEmails = await screen.findAllByText('owner@example.com', {
      selector: 'summary [title="owner@example.com"]',
    })
    expect(accountEmails.length).toBeGreaterThan(0)
    for (const accountEmail of accountEmails) {
      const accountRow = accountEmail.closest('[data-integration-account]')
      expect(accountRow).not.toBeNull()
      expect(accountRow?.textContent?.match(/owner@example\.com/g)).toHaveLength(1)
    }

    integrationApi.getIntegrationSyncProfile.mockResolvedValue({
      periodic_sync_products: ['email'],
      initial_sync_products: ['email'],
    })
    integrationApi.buildSyncRequestFromProfile.mockReturnValue({
      type: 'email',
      options: { account_scope: 'all' },
    })
    integrationApi.syncIntegration.mockResolvedValue({ success: true })
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
    await waitFor(() =>
      expect(integrationApi.syncIntegration).toHaveBeenCalledWith('google', 'email', {
        account_scope: 'selected',
        selected_account_id: 'google-owner',
      })
    )
  })

  it('does not report an unknown sync timestamp as stale', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/status')) {
        return {
          ok: true,
          json: async () => ({
            integrations: {
              google: {
                provider: 'google',
                connected: true,
                accounts: [
                  { id: 'google-1', label: 'Owner', email: 'owner@example.com', status: 'active' },
                ],
                syncEnabled: { calendar: true, contacts: false, email: false },
              },
            },
          }),
        }
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const onAccountStatus = vi.fn()

    renderSettings(<IntegrationSettings mode="account" onAccountStatus={onAccountStatus} />)

    await waitFor(() =>
      expect(onAccountStatus).toHaveBeenLastCalledWith({
        state: 'ready',
        count: 1,
        providersWithCredentialIssues: 0,
        providersWithStaleSync: 0,
      })
    )
  })

  it('keeps every returned personal Telegram account accessible without a link action', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/status')) {
        return {
          ok: true,
          json: async () => ({
            integrations: {
              telegram: {
                provider: 'telegram',
                status_access: 'available',
                connected: true,
                syncEnabled: { calendar: false, contacts: false, email: false },
                accounts: [
                  {
                    id: 'telegram-primary',
                    label: 'Primary',
                    email: 'primary@example.com',
                    status: 'active',
                    is_primary: true,
                  },
                  {
                    id: 'telegram-second',
                    label: 'Second',
                    email: 'second@example.com',
                    status: 'active',
                  },
                ],
              },
            },
          }),
        }
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    renderSettings(<IntegrationSettings mode="account" />)

    const accountDisclosure = (await screen.findByText('Telegram')).closest('details')!
    expect(within(accountDisclosure).getByText('Status unknown')).toBeInTheDocument()
    fireEvent.click(within(accountDisclosure).getByText('Telegram'))
    expect(
      within(accountDisclosure as HTMLElement).getByText('primary@example.com')
    ).toBeInTheDocument()
    expect(
      within(accountDisclosure as HTMLElement).getByText('second@example.com')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /link telegram/i })).not.toBeInTheDocument()
  })

  it('keeps IMAP visible when status is unavailable or a connected account has an error', async () => {
    let imapReadFails = false
    let imapStatus: Record<string, unknown> = {
      status_access: 'available',
      connected: false,
      accounts: [],
    }
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/status')) {
        if (imapReadFails) return { ok: false, json: async () => ({ error: 'Unavailable' }) }
        return { ok: true, json: async () => ({ integrations: { imap: imapStatus } }) }
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    renderSettings(<IntegrationSettings mode="account" />)
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'IMAP mailbox' })).not.toBeInTheDocument()
    )
    const refreshButton = await screen.findByRole('button', { name: 'Refresh accounts' })
    imapReadFails = true
    fireEvent.click(refreshButton)
    expect(await screen.findByText('IMAP mailbox', { selector: 'summary span[title]' })).toBeInTheDocument()
    expect((await screen.findAllByText('Status unavailable')).length).toBeGreaterThan(0)

    imapReadFails = false
    imapStatus = {
      connected: true,
      accounts: [
        {
          id: 'imap-error',
          label: 'Mailbox',
          email: 'mailbox@example.com',
          status: 'active',
          last_error: { message: 'Mailbox sync failed' },
        },
      ],
      syncEnabled: { calendar: false, contacts: false, email: true },
    }
    fireEvent.click(refreshButton)
    fireEvent.click((await screen.findByText('mailbox@example.com', { selector: 'summary span[title]' })).closest('summary')!)
    expect((await screen.findAllByText('mailbox@example.com')).length).toBeGreaterThan(0)
    const account = screen.getByText('mailbox@example.com', { selector: 'summary span[title]' }).closest('details')!
    expect(within(account).getByText('Status unavailable')).toBeInTheDocument()
    fireEvent.click(within(account).getByRole('button', { name: enSettings.integrationsPage.integration.row.info.label }))
    expect(await screen.findByText(enSettings.integrationsPage.integration.compact.statusUnavailable, { selector: 'p' })).toBeVisible()
  })

  it('marks a malformed HTTP 200 account payload incomplete but accepts a complete empty payload', async () => {
    let integrationsPayload: unknown = {}
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/status')) {
        return { ok: true, json: async () => integrationsPayload }
      }
      if (url.endsWith('/me')) {
        return { ok: true, json: async () => ({ current_tenant: null }) }
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    renderSettings(<IntegrationSettings mode="account" />)
    const refresh = await screen.findByRole('button', { name: 'Refresh accounts' })

    fireEvent.click(refresh)
    await waitFor(() => expect(integrationApi.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(/Refresh failed for Accounts.*out of date/), variant: 'destructive' })
    ))
    expect(screen.queryByText('No IMAP mailboxes connected.')).not.toBeInTheDocument()

    integrationsPayload = {
      integrations: {
        imap: { status_access: 'available', connected: false, accounts: [] },
      },
    }
    fireEvent.click(refresh)
    await waitFor(() => expect(integrationApi.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Integrations refreshed.' })
    ))
  })
  function mockPersonalTelegram(telegram: unknown, failRead = false) {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/integrations/status') {
        if (failRead) throw new Error('Account status unavailable')
        return {
          ok: true,
          json: async () => ({
            integrations: {
              imap: { status_access: 'available', connected: false, accounts: [] },
              ...(telegram === undefined ? {} : { telegram }),
            },
          }),
        }
      }
      throw new Error(`Unexpected request: ${url}`)
    })
  }

  it('shows an authoritative empty personal Telegram status as not linked without invented controls', async () => {
    mockPersonalTelegram({ status_access: 'available', connected: false, accounts: [] })
    renderSettings(<IntegrationSettings mode="account" />)
    const row = (await screen.findByText('Telegram')).closest('details')!
    expect(within(row).getByText('Not linked')).toBeInTheDocument()
    fireEvent.click(within(row).getByText('Telegram'))
    expect(
      within(row).getByText(enSettings.integrationsPage.integration.telegram.personalNotLinkedHelp)
    ).toBeInTheDocument()
    expect(within(row).queryByRole('button')).not.toBeInTheDocument()
    expect(within(row).queryByText('Connected')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/integrations/status', expect.any(Object))
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/telegram'))).toBe(false)
  })

  it.each([
    ['provider unavailable', { status_access: 'unavailable', connected: false, accounts: [] }],
    ['provider missing', undefined],
    ['accounts malformed', { status_access: 'available', connected: false, accounts: null }],
    ['status malformed', { status_access: 'available', connected: 'false', accounts: [] }],
    ['status contradictory', { status_access: 'available', connected: true, accounts: [] }],
  ])('keeps personal Telegram unknown when %s', async (_case, telegram) => {
    mockPersonalTelegram(telegram)
    renderSettings(<IntegrationSettings mode="account" />)
    const row = (await screen.findByText('Telegram')).closest('details')!
    expect(within(row).getByText('Status unknown')).toBeInTheDocument()
    expect(within(row).queryByText('Not linked')).not.toBeInTheDocument()
    expect(within(row).queryByText('Connected')).not.toBeInTheDocument()
  })

  it('exposes every saved account identity without asserting a verified personal Telegram link', async () => {
    mockPersonalTelegram({
      status_access: 'available',
      connected: true,
      accounts: [
        {
          id: 'telegram-a',
          email: 'saved-account@example.invalid',
          label: 'Saved account',
          status: 'active',
        },
        { id: 'telegram-b', email: null, label: '@saved_handle', status: 'active' },
        { id: 'telegram-c', email: null, label: null, status: 'active' },
      ],
    })
    renderSettings(<IntegrationSettings mode="account" />)
    const row = (await screen.findByText('Telegram')).closest('details')!
    expect(within(row).getByText('Status unknown')).toBeInTheDocument()
    fireEvent.click(within(row).getByText('Telegram'))
    const identities = within(row).getByText('saved-account@example.invalid').parentElement!.parentElement!
    expect(identities.children).toHaveLength(3)
    expect(within(row).getByText('saved-account@example.invalid')).toBeInTheDocument()
    expect(within(row).getByText('@saved_handle')).toBeInTheDocument()
    expect(within(row).getByText('Unlabeled saved account')).toBeInTheDocument()
    expect(within(row).queryByText('telegram-c')).not.toBeInTheDocument()
    expect(
      within(row).getByText(
        enSettings.integrationsPage.integration.telegram.personalLinkUnconfirmed
      )
    ).toBeInTheDocument()
    expect(within(row).queryByRole('button')).not.toBeInTheDocument()
    expect(within(row).queryByText('Connected')).not.toBeInTheDocument()
  })

  it('renders unknown personal Telegram truth in German after an aggregate read failure', async () => {
    mockPersonalTelegram(undefined, true)
    renderSettings(<IntegrationSettings mode="account" />, 'de')
    const row = (await screen.findByText('Telegram')).closest('details')!
    expect(within(row).getByText('Status unbekannt')).toBeInTheDocument()
    fireEvent.click(within(row).getByText('Telegram'))
    expect(
      within(row).getByText(
        deSettings.integrationsPage.integration.telegram.personalStatusUnknownHelp
      )
    ).toBeInTheDocument()
    expect(within(row).queryByText('Verbunden')).not.toBeInTheDocument()
  })
  it.each(['en', 'de'] as const)(
    'links admins to existing workspace bot settings in %s, never a personal mutation',
    async (locale) => {
      mockPersonalTelegram({
        status_access: 'available',
        connected: true,
        accounts: [{ id: 'owner-account', email: null, label: 'Telegram Bot', status: 'active' }],
      })
      const view = renderSettings(
        <IntegrationSettings mode="account" canManageWorkspaceCredentials />,
        locale
      )
      const row = (await screen.findByText('Telegram')).closest('details')!
      fireEvent.click(within(row).getByText('Telegram'))
      const messages = locale === 'en' ? enSettings : deSettings
      expect(
        within(row).getByRole('link', {
          name: messages.integrationsPage.integration.telegram.workspaceSettingsLink,
        })
      ).toHaveAttribute('href', '#workspace-connections')
      expect(within(row).queryByRole('button')).not.toBeInTheDocument()
      view.unmount()
      renderSettings(<IntegrationSettings mode="account" />, locale)
      const memberRow = (await screen.findByText('Telegram')).closest('details')!
      fireEvent.click(within(memberRow).getByText('Telegram'))
      expect(within(memberRow).queryByRole('link')).not.toBeInTheDocument()
    }
  )
  it('keeps valid saved identities visible beside an explicitly unavailable malformed record', async () => {
    mockPersonalTelegram({
      status_access: 'available',
      connected: true,
      accounts: [
        { id: 'saved-a', email: null, label: 'Telegram Bot', status: 'active' },
        null,
        { id: 'saved-b', email: 'second@example.invalid', label: null, status: 'active' },
      ],
    })
    renderSettings(<IntegrationSettings mode="account" />)
    const row = (await screen.findByText('Telegram')).closest('details')!
    expect(within(row).getByText('Status unknown')).toBeInTheDocument()
    fireEvent.click(within(row).getByText('Telegram'))
    const identities = within(row).getByText('Telegram Bot').parentElement!.parentElement!
    expect(identities.children).toHaveLength(3)
    expect(within(row).getByText('Telegram Bot')).toBeInTheDocument()
    expect(within(row).getByText('second@example.invalid')).toBeInTheDocument()
    expect(
      within(row).getByText(
        enSettings.integrationsPage.integration.telegram.personalSavedAccountUnavailable
      )
    ).toBeInTheDocument()
    expect(within(row).queryByText('Not linked')).not.toBeInTheDocument()
  })
})
