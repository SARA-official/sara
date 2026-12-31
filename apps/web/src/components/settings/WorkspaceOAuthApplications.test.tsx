import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'

import {
  OAuthConfigRequestError,
  type OAuthClientConfigSnapshot,
  type OAuthConfigProvider,
} from '@/lib/api/integrations'

import { WorkspaceOAuthApplications } from './WorkspaceOAuthApplications'

const api = vi.hoisted(() => ({
  getOAuthClientConfig: vi.fn(),
  saveOAuthClientConfig: vi.fn(),
}))

vi.mock('@/lib/api/integrations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/integrations')>()
  return {
    ...actual,
    getOAuthClientConfig: api.getOAuthClientConfig,
    saveOAuthClientConfig: api.saveOAuthClientConfig,
  }
})

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const microsoftId = '11111111-2222-4333-8444-555555555555'
const googleId = 'example.apps.googleusercontent.com'

function snapshot(
  provider: OAuthConfigProvider,
  overrides: Partial<OAuthClientConfigSnapshot> = {}
): OAuthClientConfigSnapshot {
  return {
    provider,
    source: 'tenant',
    configured: true,
    can_edit_tenant_override: true,
    tenant_id: 'tenant-a',
    credential_id: `cred-${provider}`,
    scope: 'tenant',
    version: 3,
    fingerprint: 'abcdef0123456789ffff',
    rotated_at: '2026-09-01T10:00:00.000Z',
    updated_at: '2026-09-02T10:00:00.000Z',
    ...overrides,
  }
}

function renderPanel(locale: 'de' | 'en' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
      timeZone="Europe/Vienna"
    >
      <WorkspaceOAuthApplications />
    </NextIntlClientProvider>
  )
}

async function microsoftCard(clientIdLabel = 'Client ID') {
  // Wait until the snapshot has loaded and the form (not the loading state) is rendered.
  await screen.findAllByLabelText(clientIdLabel)
  return screen.getByRole('region', { name: 'Microsoft 365' })
}

describe('WorkspaceOAuthApplications', () => {
  beforeEach(() => {
    api.getOAuthClientConfig.mockImplementation(async (provider: OAuthConfigProvider) =>
      snapshot(provider)
    )
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('shows the stored credential state without ever prefilling the secret', async () => {
    renderPanel()

    expect(await screen.findAllByText('Configured')).toHaveLength(2)
    expect(screen.getAllByText('abcdef012345')).toHaveLength(2)
    expect(screen.getAllByText('Secret rotated')).toHaveLength(2)

    const secrets = screen.getAllByLabelText('Client secret') as HTMLInputElement[]
    expect(secrets).toHaveLength(2)
    for (const secret of secrets) {
      expect(secret.type).toBe('password')
      expect(secret.value).toBe('')
    }
    // Only Microsoft has an Azure tenant ID.
    expect(screen.getAllByLabelText('Azure tenant ID (optional)')).toHaveLength(1)
  })

  it('rotates just the secret, then reconnects the affected account and accepts explicit tenant removal', async () => {
    const config = snapshot('microsoft', {
      client_id: microsoftId, oauth_tenant_id: 'directory', redirect_uri: 'https://example.test/return',
    })
    api.getOAuthClientConfig.mockResolvedValue(config)
    api.saveOAuthClientConfig.mockResolvedValue({ ...config, version: 4 })
    const reconnect = vi.fn()
    const account = { id: 'one', label: 'Inbox', busy: false, reconnect }
    render(
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }} timeZone="UTC">
        <WorkspaceOAuthApplications providers={['microsoft']} reconnectAccounts={[
          { ...account, provider: 'microsoft' },
          { ...account, provider: 'google', label: 'Other' },
        ]} />
      </NextIntlClientProvider>
    )
    const scope = within(await microsoftCard())
    expect(scope.getByLabelText('Client ID')).toHaveValue(microsoftId)
    expect(scope.getByLabelText('Redirect URI')).toHaveValue(config.redirect_uri)
    expect(scope.getByLabelText('Azure tenant ID (optional)')).toHaveValue('directory')
    fireEvent.change(scope.getByLabelText('Client secret'), { target: { value: 'replacement' } })
    fireEvent.click(scope.getByRole('button', { name: 'Save credential' }))
    const action = await scope.findByRole('button', { name: 'Reconnect Inbox' })
    expect(JSON.parse(JSON.stringify(api.saveOAuthClientConfig.mock.calls[0][1]))).toEqual({ client_secret: 'replacement' })
    expect(scope.getByLabelText('Client secret')).toHaveValue('')
    expect(scope.getByLabelText('Client ID')).toHaveValue(microsoftId)
    expect(scope.queryByText('Other')).toBeNull()
    fireEvent.click(action)
    expect(reconnect).toHaveBeenCalledOnce()
    fireEvent.change(scope.getByLabelText('Azure tenant ID (optional)'), { target: { value: '' } })
    fireEvent.click(scope.getByRole('button', { name: 'Save credential' }))
    await waitFor(() => expect(api.saveOAuthClientConfig).toHaveBeenLastCalledWith('microsoft',
      expect.objectContaining({ oauth_tenant_id: null })))
  })

  it('marks malformed stored IDs and refuses wrong input at the field for both providers', async () => {
    api.getOAuthClientConfig.mockImplementation(async (provider: OAuthConfigProvider) =>
      snapshot(provider, { client_id: null, client_id_invalid: true }))
    renderPanel()
    await screen.findAllByText('Invalid client ID')
    expect(screen.queryByText('Configured')).toBeNull()
    for (const field of screen.getAllByLabelText('Client ID')) {
      fireEvent.change(field, { target: { value: 'wrong-field' } })
      expect(field).toHaveAttribute('aria-invalid', 'true')
      fireEvent.submit(field.closest('form')!)
    }
    expect(screen.getByText(/UUID/)).toBeVisible()
    expect(screen.getByText(/ending in/)).toBeVisible()
    expect(api.saveOAuthClientConfig).not.toHaveBeenCalled()
  })

  it('saves Microsoft with blank secret and redirect URI omitted so the stored values are kept', async () => {
    api.saveOAuthClientConfig.mockResolvedValue(snapshot('microsoft', { version: 4 }))
    renderPanel()

    const card = await microsoftCard()
    const scope = within(card)
    fireEvent.change(scope.getByLabelText('Client ID'), { target: { value: ` ${microsoftId} ` } })
    fireEvent.change(scope.getByLabelText('Azure tenant ID (optional)'), {
      target: { value: 'contoso-tenant' },
    })
    fireEvent.click(scope.getByRole('button', { name: 'Save credential' }))

    await waitFor(() =>
      expect(api.saveOAuthClientConfig).toHaveBeenCalledWith('microsoft', {
        client_id: microsoftId,
        client_secret: undefined,
        redirect_uri: undefined,
        oauth_tenant_id: 'contoso-tenant',
      })
    )
    expect(await scope.findByText('Microsoft 365 OAuth application saved.')).toBeInTheDocument()
    expect((scope.getByLabelText('Client ID') as HTMLInputElement).value).toBe('')
  })

  it('does not send an Azure tenant ID for Google', async () => {
    api.saveOAuthClientConfig.mockResolvedValue(snapshot('google'))
    renderPanel()

    await screen.findAllByText('Configured')
    const clientIds = screen.getAllByLabelText('Client ID')
    const secrets = screen.getAllByLabelText('Client secret')
    // Cards render Microsoft first, then Google.
    fireEvent.change(clientIds[1], { target: { value: googleId } })
    fireEvent.change(secrets[1], { target: { value: 'g-secret' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save credential' })[1])

    await waitFor(() =>
      expect(api.saveOAuthClientConfig).toHaveBeenCalledWith('google', {
        client_id: googleId,
        client_secret: 'g-secret',
        redirect_uri: undefined,
      })
    )
  })

  it('requires secret and redirect URI before creating a new credential', async () => {
    api.getOAuthClientConfig.mockImplementation(async (provider: OAuthConfigProvider) =>
      snapshot(provider, {
        configured: false,
        source: 'none',
        version: null,
        fingerprint: null,
        rotated_at: null,
        updated_at: null,
      })
    )
    renderPanel()

    const card = await microsoftCard()
    const scope = within(card)
    await scope.findByText('Not configured')
    const save = scope.getByRole('button', { name: 'Save credential' })
    fireEvent.change(scope.getByLabelText('Client ID'), { target: { value: microsoftId } })
    expect(save).toBeDisabled()
    fireEvent.change(scope.getByLabelText('Client secret'), { target: { value: 's3cret' } })
    fireEvent.change(scope.getByLabelText('Redirect URI'), {
      target: { value: 'https://core.test/api/integrations/microsoft/callback' },
    })
    expect(save).toBeEnabled()
  })

  it('tells a member without the capability that only administrators manage it', async () => {
    api.getOAuthClientConfig.mockRejectedValue(new OAuthConfigRequestError('forbidden', 403))
    renderPanel()

    expect(
      await screen.findAllByText(
        'Only workspace administrators can view or change OAuth applications.'
      )
    ).toHaveLength(2)
    expect(screen.queryByLabelText('Client secret')).not.toBeInTheDocument()
  })

  it('reports a failed save in German', async () => {
    api.saveOAuthClientConfig.mockRejectedValue(new OAuthConfigRequestError('bad', 400))
    renderPanel('de')

    const card = await microsoftCard('Client-ID')
    const scope = within(card)
    fireEvent.change(scope.getByLabelText('Client-ID'), { target: { value: microsoftId } })
    fireEvent.click(scope.getByRole('button', { name: 'Zugangsdaten speichern' }))

    expect(
      await scope.findByText(
        'Die OAuth-Anwendung für Microsoft 365 konnte nicht gespeichert werden. Prüfe die Werte und versuche es erneut.'
      )
    ).toBeInTheDocument()
  })
})
