import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'

import { IntegrationSettings } from './IntegrationSettings'
import enSettings from '../../../messages/en/settings.json'
import deSettings from '../../../messages/de/settings.json'

const integrationApi = vi.hoisted(() => ({
  getOAuthClientConfig: vi.fn(),
}))

vi.mock('@/lib/auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test' })),
}))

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
  getOAuthClientConfig: integrationApi.getOAuthClientConfig,
}))

const staleError =
  'microsoft calendar sync failed: Failed to refresh access token: Token refresh failed with provider status 401'

function statusPayload(credentialState: 'healthy' | 'reconnect_required', accountState: Record<string, unknown> = {}, provider = 'microsoft') {
  return {
    integrations: {
      [provider]: {
        connected: true,
        primary_account_email: 'owner@example.com',
        lastSyncAt: '2026-10-01T08:50:15Z',
        credentialHealth: {
          state: credentialState,
          action: null,
          message: null,
          checkedAt: '2026-10-01T08:50:15Z',
        },
        accounts: [
          {
            id: 'acc-1',
            label: 'owner@example.com',
            email: 'owner@example.com',
            status: credentialState === 'reconnect_required' ? 'error' : 'active',
            last_heartbeat_error: credentialState === 'reconnect_required' ? { code: 'OAUTH_RECONNECT_REQUIRED' } : null,
            is_primary: true,
            auto_sync_products: ['calendar', 'email'],
            last_error: { code: 'SYNC_ERROR', message: staleError },
            last_email_sync: '2026-08-31T10:00:00Z',
            ...accountState,
          },
        ],
        syncEnabled: { calendar: true, contacts: true, email: true },
      },
    },
  }
}

/**
 * Owner report 2026-10-01: after a successful Microsoft reconnect the card said "Connected" while
 * the account row still printed an August refresh-token failure in red.
 */
describe('IntegrationSettings stale account error', () => {
  let provider = 'microsoft'
  let credentialState: 'healthy' | 'reconnect_required' = 'healthy'
  let accountState: Record<string, unknown> = {}

  const renderSettings = (presentation: 'settings' | 'overview' = 'settings', locale: 'en' | 'de' = 'en') =>
    render(
      <NextIntlClientProvider locale={locale} timeZone="UTC" messages={{ settings: locale === 'de' ? deSettings : enSettings }}>
        <IntegrationSettings mode="account" presentation={presentation} />
      </NextIntlClientProvider>
    )

  beforeEach(() => {
    provider = 'microsoft'
    credentialState = 'healthy'
    accountState = {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/telegram/status')) {
          return { ok: true, json: async () => ({ provider: 'telegram', configured: false }) }
        }
        if (url.endsWith('/status')) {
          return { ok: true, json: async () => statusPayload(credentialState, accountState, provider) }
        }
        throw new Error(`Unexpected request: ${url}`)
      })
    )
    integrationApi.getOAuthClientConfig.mockImplementation(async (provider: string) => ({
      provider,
      configured: true,
      can_edit_tenant_override: false,
      source: 'tenant',
      scope: 'tenant',
      version: 1,
      fingerprint: 'abcdef0123456789',
    }))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('does not show the recovered error again on a healthy account', async () => {
    credentialState = 'healthy'
    renderSettings()

    await screen.findByText('owner@example.com', { selector: 'p.font-medium' })
    expect(screen.queryByText(staleError, { exact: false })).toBeNull()
    expect(screen.queryByText(/Earlier error:/)).toBeNull()
  })

  it.each(['settings', 'overview'] as const)('shows reconnect with state in the info control in %s', async presentation => {
    credentialState = 'reconnect_required'
    renderSettings(presentation)

    const info = await screen.findByRole('button', { name: 'Sign-in information' })
    expect(within(info.parentElement!).getByRole('button', { name: 'Reconnect', exact: true })).toBeEnabled()
    expect(screen.queryByText('Reconnect required')).toBeNull()
    expect(screen.queryByText('Sign-in expired or was rejected by the provider. Please reconnect this account.')).toBeNull()
    fireEvent.click(info)
    expect(await screen.findByText('Reconnect required')).toBeVisible()
    expect(screen.queryByText(/Earlier error:/)).toBeNull()
    expect(screen.queryByText(staleError, { exact: false })).toBeNull()
  })

  it.each(['en', 'de'] as const)('keeps retry state and its scheduled time inside account information in %s', async locale => {
    const failure = { code: 'SYNC_ERROR', message: 'TEST provider unavailable', occurred_at: '2099-12-31T12:00:00Z' }
    accountState = {
      heartbeat_sync_enabled: true,
      next_retry_at: '2100-01-01T13:00:00Z',
      last_error: failure,
      last_heartbeat_error: failure,
    }
    renderSettings('settings', locale)
    const info = await screen.findByRole('button', { name: locale === 'de' ? 'Information zum Abgleich' : 'Synchronization information' })
    const copy = locale === 'de'
      ? /Der letzte Abgleich ist fehlgeschlagen\. Der nächste Versuch ist für/
      : /The last synchronization failed\. The next attempt is scheduled for/
    expect(screen.queryByText(copy)).toBeNull()
    expect(screen.queryByText(locale === 'de' ? 'Der Abgleich ist gestört. Wir kümmern uns.' : 'Syncing is disrupted. We are looking into it.')).toBeNull()
    fireEvent.click(info)
    expect(await screen.findByText(copy)).toHaveTextContent('2100')
    expect(screen.queryByText('TEST provider unavailable')).toBeNull()
  })

  it('distinguishes a legacy stopped account from an automatic retry', async () => {
    accountState = {
      heartbeat_sync_enabled: false,
      next_retry_at: '2100-01-01T13:00:00Z',
      last_heartbeat_error: { code: 'MAX_ATTEMPTS_EXCEEDED', message: 'TEST repeated failure', occurred_at: '2099-12-31T12:00:00Z' },
    }
    renderSettings()
    fireEvent.click(await screen.findByRole('button', { name: 'Synchronization information' }))
    expect(await screen.findByText('Synchronization was stopped after repeated errors. Enable continuous synchronization to resume it.')).toBeVisible()
    expect(screen.queryByText(/The next attempt is scheduled/)).toBeNull()
  })

  it('does not describe an already-due retry as a future attempt', async () => {
    accountState = {
      heartbeat_sync_enabled: true,
      next_retry_at: '2020-01-01T13:00:00Z',
      last_heartbeat_error: { code: 'SYNC_ERROR', message: 'TEST retry due', occurred_at: '2099-12-31T12:00:00Z' },
    }
    renderSettings()
    fireEvent.click(await screen.findByRole('button', { name: 'Synchronization information' }))
    expect(await screen.findByText(/Another attempt has been due since/)).toHaveTextContent('2020')
    expect(screen.queryByText(/The next attempt is scheduled/)).toBeNull()
  })

  it('uses the latest successful account sync to leave a resolved error in the past', async () => {
    accountState = {
      heartbeat_sync_enabled: true,
      sync_health: 'ok',
      effective_sync_enabled: true,
      last_email_sync: '2026-11-05T09:00:00Z',
      next_retry_at: '2100-01-01T13:00:00Z',
      last_heartbeat_error: { code: 'SYNC_ERROR', message: 'TEST resolved error', occurred_at: '2026-11-04T12:00:00Z' },
    }
    renderSettings()
    fireEvent.click(await screen.findByRole('button', { name: 'Synchronization information' }))
    expect(await screen.findByText('Continuous synchronization is on.')).toBeVisible()
    expect(screen.queryByText(/The last synchronization failed/)).toBeNull()
  })

  it.each(['de', 'en'] as const)('shows the effective IMAP switch and a translated stop reason in information in %s', async locale => {
    provider = 'imap'
    accountState = {
      heartbeat_sync_enabled: true, effective_sync_enabled: false,
      sync_health: 'not_scheduled', sync_health_reason: 'TENANT_NOT_ADMITTED',
      sync_health_since: '2026-11-01T12:00:00Z',
    }
    renderSettings('settings', locale)
    const toggle = await screen.findByRole('switch', { name: locale === 'de' ? 'Laufend synchronisieren' : 'Keep syncing' })
    expect(toggle).not.toBeChecked()
    const stopped = locale === 'de' ? /Abgleich steht seit/ : /Synchronization stopped since/
    expect(screen.queryByText(stopped)).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: locale === 'de' ? 'Information zum Abgleich' : 'Synchronization information' }))
    expect(await screen.findByText(stopped)).toHaveTextContent(locale === 'de'
      ? 'Der Arbeitsbereich ist für den automatischen Abgleich nicht freigeschaltet.'
      : 'This workspace is not admitted for automatic synchronization.')
    expect(screen.getByText(stopped)).toHaveTextContent('2026')
    expect(screen.queryByText(locale === 'de' ? 'Die laufende Synchronisierung ist eingeschaltet.' : 'Continuous synchronization is on.')).toBeNull()
  })

  it.each(['de', 'en'] as const)('explains an overdue schedule without claiming that it is running in %s', async locale => {
    provider = 'imap'
    accountState = {
      heartbeat_sync_enabled: true, effective_sync_enabled: false,
      sync_health: 'overdue', sync_health_reason: 'SYNC_OVERDUE',
      sync_health_since: '2026-11-01T12:00:00Z',
    }
    renderSettings('settings', locale)
    fireEvent.click(await screen.findByRole('button', { name: locale === 'de' ? 'Information zum Abgleich' : 'Synchronization information' }))
    expect(await screen.findByText(locale === 'de' ? /Abgleich steht seit/ : /Synchronization stopped since/)).toHaveTextContent(locale === 'de'
      ? 'Der geplante Abgleich wurde nicht rechtzeitig ausgeführt.'
      : 'The scheduled synchronization did not run on time.')
  })

  it('shows an effective healthy IMAP switch as enabled', async () => {
    provider = 'imap'
    accountState = { heartbeat_sync_enabled: true, effective_sync_enabled: true, sync_health: 'ok', sync_health_reason: 'SCHEDULED' }
    renderSettings()
    expect(await screen.findByRole('switch', { name: 'Keep syncing' })).toBeChecked()
  })

})
