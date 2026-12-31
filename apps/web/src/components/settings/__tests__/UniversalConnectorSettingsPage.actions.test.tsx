import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { UconnectorConnection } from '@/lib/api/uconnector'
import settings from '../../../../messages/en/settings.json'

const api = vi.hoisted(() => ({
  listUconnectorConnections: vi.fn(), listUconnectorResources: vi.fn(), listUconnectorSetupRuns: vi.fn(),
  getUconnectorResourceActivation: vi.fn(), updateUconnectorConnection: vi.fn(),
  testUconnectorConnection: vi.fn(), discoverUconnectorConnection: vi.fn(),
  createUconnectorSetupRun: vi.fn(), runUconnectorSetupRun: vi.fn(), toast: vi.fn(),
}))

vi.mock('@/lib/api/uconnector', () => new Proxy(api, {
  get(target, key) { return key === 'then' ? undefined : key in target ? target[key as keyof typeof target] : vi.fn() },
}))
vi.mock('next/link', () => ({ default: ({ children }: any) => <span>{children}</span> }))
vi.stubGlobal('ResizeObserver', class { disconnect() {} observe() {} unobserve() {} })
vi.mock('@/design-system/primitives/Toast/toast-store', async (original) => ({
  ...(await original<typeof import('@/design-system/primitives/Toast/toast-store')>()),
  useToast: () => ({ toast: api.toast }),
}))
vi.mock('@/lib/hat-context', () => ({ useHats: () => ({ hats: [], refetchHats: vi.fn() }) }))
vi.mock('../IntegrationCallbackBanner', () => ({ IntegrationCallbackBanner: () => null }))
vi.mock('../ConnectorCatalog', () => ({ ConnectorCatalog: () => null }))
vi.mock('../ConnectionDeleteDialog', () => ({ ConnectionDeleteDialog: () => null }))
vi.mock('../useConnectionTrash', () => ({ useConnectionTrash: () => vi.fn() }))

import { UniversalConnectorSettingsPage } from '../UniversalConnectorSettingsPage'

function fixture(): UconnectorConnection {
  return {
    id: '33333333-3333-4333-8333-333333333333', display_name: 'sevDesk',
    base_url: 'https://my.sevdesk.de/api/v1', auth_mode: 'api_key_header',
    auth_header_name: 'Authorization', auth_query_param_name: null, auth_value_template: null,
    credential_api_key_id: 'credential-reference', credential_present: true, credential_revision: 4,
    overall_status: 'connected', health: { auth_state: 'verified', verified_revision: 4,
      verified_at: '2026-10-18T13:49:34.821Z', stale_at: null, checked_at: '2026-10-18T13:49:34.821Z',
      probe: {}, safe_error: null, safe_message: null },
    write_access: { enabled: false, revision: 7, enabled_at: null, enabled_by: null },
    openapi_url: 'https://api.sevdesk.de/openapi.yaml', postman_url: null, docs_url: 'https://api.sevdesk.de/',
    status: 'connected', status_message: null, last_tested_at: null, last_discovered_at: null,
    last_error_json: null, metadata_json: {}, created_at: '2026-10-18T00:00:00Z',
    updated_at: '2026-10-18T00:00:00Z', hat_ids: [],
  }
}

let saved: UconnectorConnection
async function openPage() {
  render(
    <NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{ settings }}>
      <UniversalConnectorSettingsPage />
    </NextIntlClientProvider>
  )
  await waitFor(() => expect((screen.getByTestId('uconnector-guided-name') as HTMLInputElement).value).toBe(saved.display_name))
  await waitFor(() => expect((screen.getByTestId('uconnector-test') as HTMLButtonElement).disabled).toBe(false))
}

describe('uConnector editor actions use the intended configuration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    saved = fixture()
    api.listUconnectorConnections.mockImplementation(async () => [saved])
    api.listUconnectorResources.mockResolvedValue([])
    api.listUconnectorSetupRuns.mockResolvedValue([])
    api.getUconnectorResourceActivation.mockResolvedValue(null)
    api.updateUconnectorConnection.mockImplementation(async (_id, payload) => {
      saved = { ...saved, ...payload, credential_present: true }
      return saved
    })
    api.testUconnectorConnection.mockResolvedValue({ ok: true, overall_status: 'connected' })
    api.discoverUconnectorConnection.mockResolvedValue({ status: 'completed', resource_count: 22 })
    api.createUconnectorSetupRun.mockImplementation(async () => ({ connection: saved, run: { id: 'setup-1' } }))
    api.runUconnectorSetupRun.mockResolvedValue({ id: 'setup-1', status: 'draft', stage: 'source_approval_required', proposal_json: null })
  })
  afterEach(cleanup)

  it('verifies unchanged stored settings without replacing the stored key', async () => {
    await openPage()
    fireEvent.click(screen.getByTestId('uconnector-test'))
    await waitFor(() => expect(api.testUconnectorConnection).toHaveBeenCalledWith(saved.id))
    expect(api.updateUconnectorConnection).not.toHaveBeenCalled()
  })

  it('saves edited authentication before verification and preserves the template', async () => {
    await openPage()
    fireEvent.change(screen.getByTestId('uconnector-auth-header'), { target: { value: 'X-Auth' } })
    fireEvent.change(screen.getByTestId('uconnector-auth-value-template'), { target: { value: 'Token {api_key}' } })
    expect(screen.getByTestId('uconnector-test').textContent).toContain('Save and verify')
    fireEvent.click(screen.getByTestId('uconnector-test'))
    await waitFor(() => expect(api.testUconnectorConnection).toHaveBeenCalledOnce())
    expect(api.updateUconnectorConnection).toHaveBeenCalledWith(saved.id, expect.objectContaining({ auth_header_name: 'X-Auth', auth_value_template: 'Token {api_key}', api_key: null }))
    expect(api.updateUconnectorConnection.mock.invocationCallOrder[0]).toBeLessThan(api.testUconnectorConnection.mock.invocationCallOrder[0])
  })

  it('does not verify when saving the intended settings fails', async () => {
    await openPage()
    api.updateUconnectorConnection.mockRejectedValueOnce(new Error('Save unavailable'))
    fireEvent.change(screen.getByTestId('uconnector-auth-header'), { target: { value: 'X-Auth' } })
    fireEvent.click(screen.getByTestId('uconnector-test'))
    await waitFor(() => expect(api.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Action failed' })))
    expect(api.testUconnectorConnection).not.toHaveBeenCalled()
  })

  it('keeps a custom bearer template editable and preserves it through save and setup', async () => {
    saved = { ...fixture(), auth_mode: 'bearer', auth_header_name: null, auth_value_template: 'Token {api_key}' }
    await openPage()
    expect((screen.getByTestId('uconnector-auth-value-template') as HTMLInputElement).disabled).toBe(false)
    fireEvent.change(screen.getByTestId('uconnector-guided-name'), { target: { value: 'Renamed API' } })
    fireEvent.click(screen.getByTestId('uconnector-test'))
    await waitFor(() => expect(api.testUconnectorConnection).toHaveBeenCalledOnce())
    expect(api.updateUconnectorConnection).toHaveBeenCalledWith(saved.id, expect.objectContaining({ auth_mode: 'bearer', auth_value_template: 'Token {api_key}' }))
    await waitFor(() => expect((screen.getByTestId('uconnector-guided-run-setup') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId('uconnector-guided-run-setup'))
    await waitFor(() => expect(api.createUconnectorSetupRun).toHaveBeenCalledOnce())
    expect(api.createUconnectorSetupRun).toHaveBeenCalledWith(expect.objectContaining({ auth_mode: 'bearer', auth_value_template: 'Token {api_key}' }))
  })

  it('preserves a deliberately configured Dolibarr authentication header in guided setup', async () => {
    saved = { ...fixture(), display_name: 'Dolibarr', base_url: 'https://dolibarr.example.invalid/api/index.php',
      openapi_url: null, docs_url: null, auth_header_name: 'X-Custom-Auth' }
    await openPage()
    fireEvent.click(screen.getByTestId('uconnector-guided-run-setup'))
    await waitFor(() => expect(api.createUconnectorSetupRun).toHaveBeenCalledOnce())
    expect(api.createUconnectorSetupRun).toHaveBeenCalledWith(expect.objectContaining({ auth_header_name: 'X-Custom-Auth' }))
  })

  it.each([
    { status: 'failed', discovery_run_id: 'discovery-1' },
    { status: 'draft', discovery_run_id: 'discovery-1' },
    { status: 'completed', discovery_run_id: undefined },
  ])('disables applying a $status proposal without an installable current contract', async ({ status, discovery_run_id }) => {
    api.listUconnectorSetupRuns.mockResolvedValue([{ id: 'setup-1', connection_id: saved.id, status,
      stage: 'proposal_ready', proposal_json: { schema: 'uconnector.setup_proposal.v1',
        resources: [{ resource_key: 'Invoice', display_name: 'Invoices', discovery_run_id, activation: {} }] } }])
    await openPage()
    await waitFor(() => expect(screen.getByTestId('uconnector-apply-setup')).toBeTruthy())
    expect((screen.getByTestId('uconnector-apply-setup') as HTMLButtonElement).disabled).toBe(true)
  })

  it('sends the exact write authorization revision', async () => {
    await openPage()
    fireEvent.click(screen.getByTestId('uconnector-write-access'))
    await waitFor(() => expect(api.updateUconnectorConnection).toHaveBeenCalledWith(saved.id, { writes_enabled: true, expected_write_authorization_revision: 7 }))
  })

  it('reuses a stored key and keeps configured auth in guided setup without claiming an empty proposal is ready', async () => {
    await openPage()
    fireEvent.click(screen.getByTestId('uconnector-guided-run-setup'))
    await waitFor(() => expect(api.runUconnectorSetupRun).toHaveBeenCalledWith('setup-1'))
    expect(api.createUconnectorSetupRun).toHaveBeenCalledWith(expect.objectContaining({ connection_id: saved.id, api_key: null, auth_mode: 'api_key_header', auth_header_name: 'Authorization', auth_value_template: null }))
    expect(api.createUconnectorSetupRun.mock.calls[0][0].static_headers_json).toBeUndefined()
    expect(api.toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Setup proposal ready' }))
    expect(api.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Setup needs attention' }))
  })

  it('does not carry unchanged MOCO documentation into a new sevDesk origin', async () => {
    saved = { ...fixture(), display_name: 'MOCO', base_url: 'https://example.mocoapp.com/api/v1',
      openapi_url: 'https://docs.mocoapp.com/api/docs/v1.yaml', docs_url: 'https://docs.mocoapp.com/', auth_header_name: 'X-Old-Key' }
    await openPage()
    fireEvent.change(screen.getByTestId('uconnector-guided-name'), { target: { value: 'sevDesk' } })
    fireEvent.change(screen.getByTestId('uconnector-guided-base-url'), { target: { value: 'https://my.sevdesk.de/api/v1' } })
    fireEvent.change(screen.getByTestId('uconnector-guided-api-key'), { target: { value: 'synthetic-test-key' } })
    fireEvent.click(screen.getByTestId('uconnector-guided-run-setup'))
    await waitFor(() => expect(api.createUconnectorSetupRun).toHaveBeenCalledOnce())
    expect(api.createUconnectorSetupRun.mock.calls[0][0]).toMatchObject({ connection_id: null, base_url: 'https://my.sevdesk.de/api/v1', openapi_url: null, docs_url: null, auth_header_name: 'x-api-key' })
  })

  it('shows superseded resources as history and prevents selecting them for an action', async () => {
    api.listUconnectorResources.mockResolvedValue([{ id: 'old', resource_key: 'old-invoices', display_name: 'Old invoices', operations_json: [], schema_json: {}, source_type: 'openapi', discovery_current: false }])
    await openPage()
    await waitFor(() => expect(screen.getByText('Superseded discovery')).toBeTruthy())
    expect(api.listUconnectorResources).toHaveBeenCalledWith(saved.id, { include_superseded: true })
    expect((screen.getByTestId('uconnector-resource-item') as HTMLButtonElement).disabled).toBe(true)
  })

  it('does not claim successful discovery for a source requiring approval', async () => {
    await openPage()
    api.discoverUconnectorConnection.mockResolvedValueOnce({ status: 'needs_approval', resource_count: 0 })
    fireEvent.click(screen.getByTestId('uconnector-discover'))
    await waitFor(() => expect(api.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Discovery needs attention' })))
    expect(api.toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Discovery completed' }))
  })
})
