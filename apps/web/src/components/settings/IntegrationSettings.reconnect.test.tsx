import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import enSettings from '../../../messages/en/settings.json'

import { IntegrationSettings } from './IntegrationSettings'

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

/**
 * A dead OAuth token the backend could not classify more precisely lands in
 * `attention_required`. Measured 2026-08-10: Microsoft's "Token refresh failed with provider
 * status 400" did exactly that, and no Reconnect action rendered anywhere — a stranded
 * account. Membership of the Reconnect button is pinned to BOTH credential-action states.
 */
describe('IntegrationSettings reconnect path for broken credentials', () => {
  const fetchMock = vi.fn()

  const renderSettings = () =>
    render(
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        <IntegrationSettings mode="account" />
      </NextIntlClientProvider>
    )

  beforeEach(() => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/telegram/status')) {
        return {
          ok: true,
          json: async () => ({
            provider: 'telegram',
            configured: false,
            enabled: false,
            tenant_id: 'tenant-1',
            credential_id: null,
            version: 0,
            fingerprint: null,
            rotated_at: null,
            updated_at: null,
            bindings_count: 0,
          }),
        }
      }
      if (url.endsWith('/status')) {
        return {
          ok: true,
          json: async () => ({
            integrations: {
              microsoft: {
                connected: true,
                primary_account_email: 'owner@example.com',
                credentialHealth: {
                  state: 'attention_required',
                  action: null,
                  message: 'Failed to refresh access token: provider status 400',
                  checkedAt: '2026-08-10T17:00:00Z',
                },
                provider: 'microsoft',
                status_access: 'available',
                primary_account_id: 'microsoft-account',
                accounts: [{
                  id: 'microsoft-account',
                  email: 'owner@example.com',
                  label: 'Owner',
                  status: 'active',
                  mail_folders: [],
                  folder_count: 0,
                }],
              },
            },
          }),
        }
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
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

  it('offers Reconnect when the credential state is attention_required', async () => {
    renderSettings()

    await waitFor(() => {
      const buttons = screen.getAllByRole('button', { name: 'Reconnect' })
      expect(buttons.length).toBeGreaterThan(0)
      for (const button of buttons) {
        expect(button).toBeEnabled()
      }
    })
  })
})
