import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import enSettings from '../../../messages/en/settings.json'
import { ApiKeysSettingsContent } from './ApiKeysSettingsContent'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.test' }))
vi.mock('@/lib/auth-utils', () => ({ authFetch: vi.fn() }))
vi.mock('./ApiKeyCard', () => ({
  ApiKeyCard: ({ providerName }: { providerName: string }) => <div>{providerName}</div>,
}))
const dialogProps = vi.hoisted(() => vi.fn())
vi.mock('./ApiKeyDialog', () => ({
  ApiKeyDialog: (props: unknown) => {
    dialogProps(props)
    return null
  },
}))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  Combobox: ({ onValueChange }: { onValueChange: (value: string | null) => void }) => (
    <button onClick={() => onValueChange('model.test')}>choose model</button>
  ),
}))

const response = (data: unknown, ok = true) =>
  ({ ok, json: vi.fn().mockResolvedValue(data) }) as unknown as Response

describe('ApiKeysSettingsContent runtime profile warnings', () => {
  it('renders a partial-save warning and no success message for HTTP 200', async () => {
    const { authFetch } = await import('@/lib/auth-utils')
    vi.mocked(authFetch).mockImplementation(async (url, options) => {
      if (options?.method === 'PATCH') {
        return response({
          runtime_profile_warnings: [{ code: 'SYNC_FAILED', message: 'Profile sync failed.' }],
        })
      }
      if (String(url).endsWith('/api/user/api-keys')) return response({ data: [] })
      if (String(url).endsWith('/supported-providers'))
        return response({ data: [], capability_registry: [] })
      return response({ data: { default_model: 'model.test' } })
    })
    render(
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }} timeZone="UTC">
        <ApiKeysSettingsContent />
      </NextIntlClientProvider>
    )
    const saveLabel = enSettings.integrationsPage.apiKeys.model.save
    await waitFor(() => expect(screen.getByRole('button', { name: saveLabel })).toBeEnabled())
    fireEvent.click(screen.getByText('choose model'))
    fireEvent.click(screen.getByRole('button', { name: saveLabel }))
    expect(await screen.findByText(enSettings.integrationErrors.partial + ' (SYNC_FAILED)')).toBeVisible()
    expect(screen.queryByText(/Profile sync failed\./)).not.toBeInTheDocument()
    expect(
      screen.queryByText(enSettings.integrationsPage.apiKeys.model.saved)
    ).not.toBeInTheDocument()
  })
  it('uses canonical AI kinds and catalog names for the list and overview summary', async () => {
    const { authFetch } = await import('@/lib/auth-utils')
    const onProviderSummary = vi.fn()
    const keys = [
      ['uconnector', 'uconnector.fixture'],
      ['brave', 'brave'],
      ['serper', 'serper'],
      ['openai', 'deepseek'],
      ['openai', 'qwen'],
      ['openai', 'z.ai'],
    ].map(([provider_type, provider_name], index) => ({
      id: String(index),
      provider_type,
      provider_name,
      masked_key: '••••1234',
    }))
    vi.mocked(authFetch).mockImplementation(async (url) => {
      if (String(url).endsWith('/api/user/api-keys')) return response({ data: keys })
      if (String(url).endsWith('/supported-providers'))
        return response({
          data: [{ value: 'openai', label: 'OpenAI', prefix: 'sk-' }],
          capability_registry: [
            { provider: 'deepseek', label: 'DeepSeek', models: [] },
            { provider: 'qwen', label: 'Qwen', models: [] },
            {
              provider: 'zai',
              label: 'Z.AI',
              aliases: ['zai', 'z.ai', 'zhipu', 'bigmodel'],
              models: [],
            },
          ],
        })
      return response({ data: {} })
    })
    render(
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        <ApiKeysSettingsContent onProviderSummary={onProviderSummary} />
      </NextIntlClientProvider>
    )
    expect(await screen.findByText('DeepSeek')).toBeVisible()
    expect(screen.getByText('Qwen')).toBeVisible()
    expect(screen.getByText('Z.AI')).toBeVisible()
    expect(screen.queryByText('uconnector.fixture')).not.toBeInTheDocument()
    expect(screen.queryByText('brave')).not.toBeInTheDocument()
    expect(screen.queryByText('serper')).not.toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', { name: enSettings.integrationsPage.apiKeys.addKey })
    )
    expect(dialogProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        presentation: 'inline',
        existingKeys: keys.map(({ provider_name, provider_type }) => ({
          provider_name,
          provider_type,
          key_last_four: undefined,
        })),
      })
    )
    await waitFor(() =>
      expect(onProviderSummary).toHaveBeenLastCalledWith([
        { id: '3', name: 'DeepSeek', maskedKey: '••••1234' },
        { id: '4', name: 'Qwen', maskedKey: '••••1234' },
        { id: '5', name: 'Z.AI', maskedKey: '••••1234' },
      ])
    )
  })
})

it('keeps a failed key inventory read unknown instead of claiming that no keys exist', async () => {
  const { authFetch } = await import('@/lib/auth-utils')
  const onProviderSummary = vi.fn()
  vi.mocked(authFetch).mockImplementation(async (url) => {
    if (String(url).endsWith('/api/user/api-keys')) {
      return {
        ok: false,
        status: 503,
        text: async () => 'Fixture inventory unavailable',
      } as Response
    }
    if (String(url).endsWith('/supported-providers'))
      return response({ data: [], capability_registry: [] })
    return response({ data: {} })
  })
  render(
    <NextIntlClientProvider locale="en" messages={{ settings: enSettings }} timeZone="UTC">
      <ApiKeysSettingsContent showDefaultModelCard={false} onProviderSummary={onProviderSummary} />
    </NextIntlClientProvider>
  )
  expect(await screen.findByRole('alert')).toHaveTextContent(enSettings.integrationErrors.unavailable + ' (503)')
  expect(screen.getByRole('alert')).not.toHaveTextContent('Fixture inventory unavailable')
  expect(screen.queryByText(enSettings.integrationsPage.apiKeys.empty)).not.toBeInTheDocument()
  expect(
    screen.getByRole('button', { name: enSettings.integrationsPage.apiKeys.addKey })
  ).toBeDisabled()
  await waitFor(() => expect(onProviderSummary).toHaveBeenLastCalledWith(null))
})
