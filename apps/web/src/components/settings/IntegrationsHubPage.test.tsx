import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useEffect } from 'react'

import { IntegrationsHubPage } from './IntegrationsHubPage'

const tenantApi = vi.hoisted(() => ({ getCurrentTenant: vi.fn() }))
const summaries = vi.hoisted(() => ({
  accounts: {
    state: 'ready' as 'ready' | 'unavailable',
    count: 0,
    providersWithCredentialIssues: 0,
    providersWithStaleSync: 0,
  },
  defaults: { state: 'ready' as 'ready' | 'unavailable', unset: 4, unavailable: 0 },
}))

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTimeZone: () => 'UTC',
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    key === 'summary.title' ? `${key}:${values?.count}` : key,
}))

vi.mock('@/lib/api/current-tenant', () => ({
  getCurrentTenant: tenantApi.getCurrentTenant,
}))

vi.mock('@/components/settings/IntegrationSettings', () => ({
  IntegrationSettings: ({
    mode,
    onAccountStatus,
    canManageWorkspaceCredentials,
  }: {
    mode: string
    canManageWorkspaceCredentials?: boolean
    onAccountStatus?: (summary: typeof summaries.accounts) => void
  }) => {
    useEffect(() => {
      onAccountStatus?.(summaries.accounts)
    }, [onAccountStatus])
    return (
      <div data-testid={`integration-${mode}`}>
        {mode === 'account' && canManageWorkspaceCredentials ? (
          <a href="#workspace-connections">Workspace Telegram bot settings</a>
        ) : null}
      </div>
    )
  },
}))

vi.mock('@/components/settings/IntegrationCallbackBanner', () => ({
  IntegrationCallbackBanner: () => null,
}))

vi.mock('@/components/settings/DefaultIntegrationAccounts', () => ({
  DefaultIntegrationAccounts: ({
    onStatus,
  }: {
    onStatus: (summary: typeof summaries.defaults) => void
  }) => {
    useEffect(() => {
      onStatus(summaries.defaults)
    }, [onStatus])
    return <section id="default-accounts" />
  },
}))

vi.mock('@/components/settings/WorkspaceOAuthApplications', () => ({
  WorkspaceOAuthApplications: () => <div data-testid="workspace-oauth-applications" />,
}))

vi.mock('@/components/settings/ApiKeysSettingsContent', () => ({
  ApiKeysSettingsContent: () => <div data-testid="ai-providers" />,
}))

vi.mock('@/components/settings/SearchSettings', () => ({
  SearchSettings: () => (
    <>
      <section id="search-providers" />
      <section id="web-search" />
    </>
  ),
}))

vi.mock('@/components/settings/IntegrationConnections', () => ({
  IntegrationConnections: ({ kind }: { kind: string }) => (
    <div data-testid={`connections-${kind}`} />
  ),
}))

vi.mock('@/components/settings/AIRuntimeModelSettingsPanel', () => ({
  AIRuntimeModelSettingsPanel: () => <div data-testid="ai-model-settings" />,
}))

describe('IntegrationsHubPage', () => {
  beforeEach(() => {
    summaries.accounts = {
      state: 'ready',
      count: 0,
      providersWithCredentialIssues: 0,
      providersWithStaleSync: 0,
    }
    summaries.defaults = { state: 'ready', unset: 4, unavailable: 0 }
    tenantApi.getCurrentTenant.mockReset()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    })
    HTMLElement.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState({}, '', '/settings/integrations')
  })

  it('keeps workspace-owned editors and anchors out of the member view', async () => {
    window.history.replaceState({}, '', '/settings/integrations#workspace-connections')
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'member' })
    render(<IntegrationsHubPage />)

    await screen.findByText('workspaceAccess.member')
    expect(screen.getByTestId('integration-account')).toBeInTheDocument()
    expect(document.getElementById('default-accounts')).toBeInTheDocument()
    expect(document.getElementById('your-accounts')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-oauth-applications')).not.toBeInTheDocument()
    expect(screen.queryByTestId('integration-workspace')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('link', { name: 'Workspace Telegram bot settings' })
    ).not.toBeInTheDocument()
    expect(screen.queryByTestId('ai-providers')).not.toBeInTheDocument()
    expect(document.getElementById('search-providers')).not.toBeInTheDocument()
    expect(document.getElementById('web-search')).not.toBeInTheDocument()
    expect(document.getElementById('ai-models')).not.toBeInTheDocument()
  })

  it('opens directly linked admin disclosures after role access resolves', async () => {
    window.history.replaceState({}, '', '/settings/integrations#workspace-connections')
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'admin' })
    render(<IntegrationsHubPage />)

    await waitFor(() =>
      expect(document.getElementById('workspace-connections')).toHaveAttribute('data-state', 'open')
    )
    expect(await screen.findByTestId('workspace-oauth-applications')).toBeInTheDocument()
    expect(document.getElementById('workspace-connections')).toContainElement(
      screen.getByTestId('workspace-oauth-applications')
    )
    expect(screen.getByTestId('integration-workspace')).toBeInTheDocument()
    expect(document.getElementById('ai-providers')).toBeInTheDocument()
    expect(screen.queryByTestId('ai-model-settings')).not.toBeInTheDocument()

    window.history.replaceState({}, '', '/settings/integrations#ai-models')
    act(() => window.dispatchEvent(new HashChangeEvent('hashchange')))
    await waitFor(() => expect(document.getElementById('ai-models')).toHaveAttribute('data-state', 'open'))
    expect(await screen.findByTestId('ai-model-settings')).toBeInTheDocument()
  })

  it('composes each admin owner once and keeps the large runtime editor collapsed until opened', async () => {
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'admin' })
    render(<IntegrationsHubPage />)

    await waitFor(() => expect(screen.getByTestId('ai-providers')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: /^tabs\.communication/ }))
    expect(screen.getByTestId('ai-providers')).toBeInTheDocument()
    expect(document.getElementById('search-providers')).toBeInTheDocument()
    expect(document.getElementById('web-search')).toBeInTheDocument()
    expect(document.getElementById('ai-models')).toBeInTheDocument()
    expect(screen.queryByTestId('ai-model-settings')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workspace-oauth-applications')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('sections.workspaceConnections.title'))
    expect(await screen.findByTestId('workspace-oauth-applications')).toBeInTheDocument()
    expect(screen.getByTestId('integration-workspace')).toBeInTheDocument()

    fireEvent.click(screen.getByText('sections.workspaceConnections.title'))
    await waitFor(() =>
      expect(screen.getByTestId('workspace-oauth-applications').closest('[role=region]')).toHaveAttribute(
        'hidden'
      )
    )
    expect(screen.getByTestId('workspace-oauth-applications')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'tabs.ai' }))
    fireEvent.click(screen.getByText('sections.aiModels.title'))
    expect(await screen.findByTestId('ai-model-settings')).toBeInTheDocument()

    fireEvent.click(screen.getByText('sections.aiModels.title'))
    await waitFor(() =>
      expect(screen.getByTestId('ai-model-settings').closest('[role=region]')).toHaveAttribute('hidden')
    )
    expect(screen.getByTestId('ai-model-settings')).toBeInTheDocument()
  })
  it('treats unset defaults as valid and hides the attention card when no real problem remains', async () => {
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'member' })
    render(<IntegrationsHubPage />)
    await screen.findByText('workspaceAccess.member')
    expect(screen.queryByRole('region', { name: /summary/ })).not.toBeInTheDocument()
    expect(screen.queryByText('summary.defaultsIssues')).not.toBeInTheDocument()
    expect(document.getElementById('default-accounts')).not.toHaveAttribute(
      'data-attention',
      'true'
    )
  })

  it('counts only real credential and stale-sync issues while leaving unset defaults unflagged', async () => {
    summaries.accounts.providersWithCredentialIssues = 1
    summaries.accounts.providersWithStaleSync = 1
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'member' })
    render(<IntegrationsHubPage />)
    await screen.findByRole('region', { name: 'summary.title:2' })
    expect(screen.getByText('accountAttention.detailsUnknown')).toBeInTheDocument()
    expect(screen.queryByText('summary.defaultsIssues')).not.toBeInTheDocument()
    expect(document.getElementById('your-accounts')).toHaveAttribute('data-attention', 'true')
    expect(document.getElementById('default-accounts')).not.toHaveAttribute(
      'data-attention',
      'true'
    )
  })

  it('preserves unavailable saved defaults and incomplete-read warnings', async () => {
    summaries.defaults.unavailable = 1
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'member' })
    const view = render(<IntegrationsHubPage />)
    await screen.findByRole('region', { name: 'summary.title:1' })
    expect(screen.getByText('summary.defaultsIssues')).toBeInTheDocument()
    expect(document.getElementById('default-accounts')).toHaveAttribute('data-attention', 'true')
    view.unmount()
    summaries.accounts.state = 'unavailable'
    render(<IntegrationsHubPage />)
    expect(await screen.findByText('summary.unavailable')).toBeInTheDocument()
  })
  it('opens the existing workspace accordion from the admin Telegram deep link', async () => {
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'admin' })
    render(<IntegrationsHubPage />)
    await waitFor(() => expect(screen.getByTestId('ai-providers')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: /^tabs\.communication/ }))
    const link = await screen.findByRole('link', { name: 'Workspace Telegram bot settings' })
    // Keep native hash navigation deterministic in jsdom; the browser test exercises the anchor.
    link.addEventListener('click', (event) => event.preventDefault(), { once: true })
    fireEvent.click(link)
    act(() => {
      window.history.replaceState({}, '', '/settings/integrations#workspace-connections')
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitFor(() =>
      expect(document.getElementById('workspace-connections')).toHaveAttribute('data-state', 'open')
    )
    expect(screen.getByTestId('integration-workspace')).toBeInTheDocument()
    expect(window.location.hash).toBe('#workspace-connections')
  })
  it('switches categories with keyboard navigation and exposes scope filtering', async () => {
    tenantApi.getCurrentTenant.mockResolvedValue({ id: 'tenant-1', role: 'admin' })
    render(<IntegrationsHubPage />)
    const overview = screen.getByRole('tab', { name: 'tabs.overview' })
    expect(overview).toHaveAttribute('aria-selected', 'true')
    // The canonical tabs move the focus, and the selection with it, one tick after the key.
    overview.focus()
    fireEvent.keyDown(overview, { key: 'ArrowRight' })
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /^tabs\.communication/ })).toHaveAttribute('aria-selected', 'true')
    )
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.custom' }))
    await waitFor(() => expect(screen.getByTestId('connections-custom')).toBeVisible())
    fireEvent.click(screen.getByRole('button', { name: 'scope.mine' }))
    await waitFor(() => expect(screen.getByTestId('connections-custom')).not.toBeVisible())
    expect(screen.getByText('scopeEmpty')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'showAll' }))
    await waitFor(() => expect(screen.getByTestId('connections-custom')).toBeVisible())
    window.history.replaceState({}, '', '/settings/integrations#default-accounts')
    act(() => window.dispatchEvent(new HashChangeEvent('hashchange')))
    await waitFor(() => expect(document.getElementById('default-accounts')).toBeVisible())
  })
})
