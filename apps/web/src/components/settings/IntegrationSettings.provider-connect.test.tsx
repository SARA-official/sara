import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuthContext } from '@/lib/supabase/auth-context'
import { IntegrationSettings } from './IntegrationSettings'
import enSettings from '../../../messages/en/settings.json'

vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer TEST' })) }))
vi.mock('@/lib/active-workspace', () => ({
  getActiveWorkspaceId: () => 'TEST-workspace', ACTIVE_WORKSPACE_CHANGE_EVENT: 'TEST-workspace-change',
}))
vi.mock('@/lib/api/own-identity', () => ({
  getOwnIdentity: vi.fn(async () => ({ address_scope: 'viewer', addresses: [], test_sender_addresses: [] })),
  setOwnIdentityEntry: vi.fn(),
}))
vi.mock('@/lib/api/integrations', () => ({
  buildSyncRequestFromProfile: vi.fn(), getIntegrationSyncProfile: vi.fn(), initiateOAuthReconnect: vi.fn(),
  syncIntegration: vi.fn(), getOAuthClientConfig: vi.fn(async () => ({ configured: true })),
}))

const text = enSettings.integrationsPage.integration
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })

describe('one connection per provider in settings', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    HTMLElement.prototype.scrollIntoView = vi.fn()
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/integrations/status')) return json({ integrations: { imap: {
        provider: 'imap', status_access: 'available', connected: true, accounts: [
          { id: 'mail-1', label: 'Jo', email: 'jo@example.de', status: 'active', host: 'imap.example.de' },
        ], syncEnabled: { email: true, calendar: false, contacts: false } } } })
      if (url.endsWith('/api/integrations/caldav/status')) return json({ accounts: [
        { account_id: 'dav-1', label: 'Jo', email: 'jo@example.de', apple: false, connected: true,
          products: { calendar: true, contacts: false }, sync_status: 'synced', last_synced_at: null },
        { account_id: 'dav-2', label: 'Team', email: 'team@other.org', apple: false, connected: true,
          products: { calendar: true, contacts: true }, sync_status: 'synced', last_synced_at: null },
      ] })
      return { ok: false, status: 404, json: async () => ({}) } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

  async function open() {
    const view = render(
      <AuthContext.Provider value={{ user: { id: 'TEST-user' }, session: null, loading: false } as never}>
        <NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{ settings: enSettings }}>
          <QueryClientProvider client={new QueryClient()}>
            <IntegrationSettings mode="account" />
          </QueryClientProvider>
        </NextIntlClientProvider>
      </AuthContext.Provider>
    )
    await flush()
    return view.container
  }

  it('shows mailbox, calendar and contacts of one address as one row and offers each part to disconnect', async () => {
    const container = await open()
    expect(container.querySelectorAll('[data-integration-account]')).toHaveLength(2)
    const row = container.querySelector<HTMLElement>('[data-integration-account="mail-1"]')!
    expect(within(row).getByText('Mail · Calendar')).toBeInTheDocument()
    expect(within(row).getByText(text.dav.disconnectCalendar)).toBeInTheDocument()
    expect(within(row).queryByText(text.dav.disconnectContacts)).toBeNull()
    fireEvent.click(within(row).getByText(text.dav.disconnectCalendar))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: text.actions.disconnect }))
    await flush()
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith('/api/integrations/caldav/accounts/dav-1?part=calendar') && init?.method === 'DELETE')).toBe(true)
  })

  it('adds the missing parts of a mailbox without asking for its password', async () => {
    const container = await open()
    fireEvent.click(within(container.querySelector<HTMLElement>('[data-integration-account="mail-1"]')!)
      .getByText(text.dav.addParts))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByLabelText('Password')).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Find calendar and contacts' })).toBeInTheDocument()
  })

  it('adds a provider through the same form as onboarding', async () => {
    await open()
    fireEvent.keyDown(screen.getByRole('button', { name: text.oauth.addAccount }), { key: 'ArrowDown' })
    await flush()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Other provider' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByLabelText('Email address')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Password')).toBeInTheDocument()
    expect(within(dialog).queryByLabelText('Mail server')).toBeNull()
  })
})
