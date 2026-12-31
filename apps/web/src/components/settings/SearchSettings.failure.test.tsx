import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import enSettings from '../../../messages/en/settings.json'
import { SearchSettings } from './SearchSettings'

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTimeZone: () => 'UTC',
  useTranslations: (ns: string) => (key: string) => ns === 'settings.integrationErrors'
    ? enSettings.integrationErrors[key as keyof typeof enSettings.integrationErrors] : key,
}))

vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn().mockResolvedValue({}) }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.example.test' }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('SearchSettings API failure details', () => {
  it('shows the translated reason and HTTP status while withholding the server response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('workspace policy denied by rule 17', {
          status: 403,
          statusText: 'Forbidden',
        })
      )
    )

    const onSummary = vi.fn()
    render(<SearchSettings onSummary={onSummary} />)

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'errors.load You do not have permission to do this. (403)'
      )
    })
    expect(screen.getByRole('alert')).not.toHaveTextContent('workspace policy denied by rule 17')
    expect(onSummary).toHaveBeenLastCalledWith({ state: 'unavailable' })
    expect(screen.queryByText('providerCard.noKeyStored')).not.toBeInTheDocument()
    expect(screen.getByRole('radiogroup').querySelector('[data-selected="true"]')).toBeNull()
    expect(
      screen.getAllByRole('radio').every((radio) => radio.getAttribute('aria-checked') === 'false')
    ).toBe(true)
  })
  it('autosaves routing through its canonical owner and reports only acknowledged state', async () => {
    const onSummary = vi.fn()
    let savedProvider = 'auto'
    const fetchMock = vi.fn(async (_url: unknown, options?: RequestInit) => {
      if (options?.method === 'PATCH') {
        savedProvider = JSON.parse(String(options.body)).provider
        return new Response('{}', { status: 200 })
      }
      return new Response(
        JSON.stringify({
          provider: savedProvider,
          effective_source: 'tenant_override',
          can_edit: true,
          has_api_key: true,
          has_api_keys: { brave: true, serper: false },
          provider_status: {
            brave: { connected: true, source: 'tenant' },
            serper: { connected: false, source: 'none' },
          },
          available_providers: ['auto', 'brave', 'serper'],
        }),
        { status: 200 }
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<SearchSettings onSummary={onSummary} />)
    await waitFor(() =>
      expect(onSummary).toHaveBeenLastCalledWith({
        state: 'ready',
        provider: 'auto',
        connected: true,
      })
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('radio', { name: /routing.options.serper.title/ }))
    expect(onSummary).toHaveBeenLastCalledWith({
      state: 'ready',
      provider: 'auto',
      connected: true,
    })
    await waitFor(() =>
      expect(onSummary).toHaveBeenLastCalledWith({
        state: 'ready',
        provider: 'serper',
        connected: false,
      })
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ provider: 'serper' })
  })
  it('optimistically selects routing, excludes key drafts and restores the saved selection on failure', async () => {
    let rejectPatch: (value: Response) => void = () => {}
    const fetchMock = vi.fn(async (_url: unknown, options?: RequestInit) => {
      if (options?.method === 'PATCH')
        return new Promise<Response>((resolve) => {
          rejectPatch = resolve
        })
      return new Response(
        JSON.stringify({
          provider: 'auto',
          can_edit: true,
          effective_source: 'tenant_override',
          has_api_keys: { brave: true, serper: false },
          key_preview: { brave: '••••1234' },
        }),
        { status: 200 }
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<SearchSettings />)
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /routing.options.auto.title/ })).toBeEnabled()
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'providerCard.replaceKey' })[0])
    fireEvent.change(screen.getByLabelText('providerCard.keyLabel'), {
      target: { value: 'draft-kept-out-of-routing' },
    })
    fireEvent.click(screen.getByRole('radio', { name: /routing.options.serper.title/ }))
    expect(screen.getByRole('radio', { name: /routing.options.serper.title/ })).toBeChecked()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ provider: 'serper' })
    rejectPatch(new Response('workspace policy denied', { status: 403 }))
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /routing.options.auto.title/ })).toBeChecked()
    )
    expect(screen.getByRole('alert')).toHaveTextContent('403')
    expect(screen.getByText('routing.reverted')).toBeVisible()
    expect(screen.getByLabelText('providerCard.keyLabel')).toHaveValue('draft-kept-out-of-routing')
  })
})
