import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'

import { ApiKeyDialog, type ExistingTenantKey } from './ApiKeyDialog'

const authFetch = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth-utils', () => ({ authFetch }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))

const PROVIDERS = [
  { value: 'openai', label: 'OpenAI', prefix: 'sk-' },
  { value: 'openrouter', label: 'OpenRouter', prefix: 'sk-or-' },
]

const EXISTING: ExistingTenantKey[] = [
  { provider_name: 'openai', provider_type: 'openai', key_last_four: '9999' },
  { provider_name: 'deepseek', provider_type: 'openai', key_last_four: '1234' },
]

function renderDialog(
  locale: 'de' | 'en' = 'en',
  overrides: {
    existingKeys?: ExistingTenantKey[]
    onKeyAdded?: () => void
    presentation?: 'dialog' | 'inline'
  } = {}
) {
  const onKeyAdded = overrides.onKeyAdded ?? vi.fn()
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
      timeZone="Europe/Vienna"
    >
      <ApiKeyDialog
        open
        presentation={overrides.presentation}
        onOpenChange={vi.fn()}
        onKeyAdded={onKeyAdded}
        providers={PROVIDERS}
        existingKeys={overrides.existingKeys ?? EXISTING}
      />
    </NextIntlClientProvider>
  )
  return { onKeyAdded }
}

function fillBaseUrl(value: string) {
  fireEvent.change(screen.getByLabelText('Base URL (optional)'), { target: { value } })
}

function selectOpenAi() {
  fireEvent.click(screen.getByRole('combobox'))
  fireEvent.click(screen.getByRole('option', { name: 'OpenAI' }))
}

function lastRequestBody() {
  const [, init] = authFetch.mock.calls.at(-1)!
  return JSON.parse(init.body as string)
}

describe('ApiKeyDialog naming', () => {
  beforeEach(() => {
    authFetch.mockReset()
  })

  it.each(['inline', 'dialog'] as const)(
    'keeps the %s credential form out of login autofill and starts without a stored password',
    (presentation) => {
      renderDialog('en', { presentation })
      const name = screen.getByLabelText('Key name')
      const secret = screen.getByLabelText('API key')
      expect(name).toHaveAttribute('autocomplete', 'off')
      expect(name).toHaveAttribute('name', 'integration-provider-label')
      expect(name).toHaveValue('')
      expect(secret).toHaveAttribute('autocomplete', 'new-password')
      expect(secret).toHaveAttribute('name', 'integration-provider-secret')
      expect(secret).toHaveAttribute('type', 'password')
      expect(secret).toHaveValue('')
      expect(secret.closest('form')).toHaveAttribute('autocomplete', 'off')
      expect(authFetch).not.toHaveBeenCalled()
    }
  )

  it('hides connector and search credentials while retaining their name reservations', async () => {
    renderDialog('en', {
      existingKeys: [
        ...EXISTING,
        { provider_name: 'uconnector.fixture', provider_type: 'uconnector', key_last_four: '0001' },
        { provider_name: 'brave', provider_type: 'brave', key_last_four: '0002' },
        { provider_name: 'serper', provider_type: 'serper', key_last_four: '0003' },
      ],
    })
    selectOpenAi()
    expect(await screen.findByRole('status')).toHaveTextContent(
      'A key named “openai” already exists. Pick another name, or replace it deliberately.'
    )
    expect(screen.queryByText(/uconnector\.fixture/)).not.toBeInTheDocument()
    expect(screen.queryByText(/serper/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'brave' } })
    expect(screen.getByRole('button', { name: 'Add key' })).toBeDisabled()
  })

  it('suggests a name derived from the base URL and lets the user edit it', async () => {
    renderDialog()
    selectOpenAi()

    const nameField = await screen.findByLabelText('Key name')
    await waitFor(() => expect(nameField).toHaveValue('openai'))

    fillBaseUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')
    await waitFor(() => expect(nameField).toHaveValue('qwen'))

    fireEvent.change(nameField, { target: { value: 'qwen-intl' } })
    expect(nameField).toHaveValue('qwen-intl')

    // Once the user has taken over the name, the suggestion stops overwriting it.
    fillBaseUrl('https://api.deepseek.com/v1')
    await waitFor(() => expect(nameField).toHaveValue('qwen-intl'))
  })

  it('slugifies whatever the user types', async () => {
    renderDialog()
    selectOpenAi()

    const nameField = await screen.findByLabelText('Key name')
    fireEvent.change(nameField, { target: { value: 'My Qwen Key' } })
    expect(nameField).toHaveValue('my-qwen-key')
  })

  it('discloses each existing name collision before submit', async () => {
    renderDialog()
    selectOpenAi()

    for (const name of ['openai', 'deepseek']) {
      fireEvent.change(screen.getByLabelText('Key name'), { target: { value: name } })
      expect(await screen.findByRole('status')).toHaveTextContent(
        `A key named “${name}” already exists. Pick another name, or replace it deliberately.`
      )
    }
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('warns about a name that already exists without blocking the rotation', async () => {
    renderDialog()
    selectOpenAi()

    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-qwen-0123456789' } })
    const nameField = await screen.findByLabelText('Key name')
    fireEvent.change(nameField, { target: { value: 'openai' } })

    expect(
      await screen.findByText(
        'A key named “openai” already exists. Pick another name, or replace it deliberately.'
      )
    ).toBeInTheDocument()
    // Rotating a key means deliberately reusing its name, so submitting stays
    // possible — otherwise the only way to replace a key is to delete it first.
    expect(screen.getByRole('button', { name: 'Add key' })).toBeEnabled()
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('asks for confirmation before replacing a name the form already knows is taken', async () => {
    renderDialog()
    selectOpenAi()

    fireEvent.change(screen.getByLabelText('API key'), {
      target: { value: 'sk-rotated-0123456789' },
    })
    const nameField = await screen.findByLabelText('Key name')
    fireEvent.change(nameField, { target: { value: 'openai' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))

    // Confirmation is raised locally, without spending a round trip to be told
    // what the form can already see.
    expect(
      await screen.findByText(
        /A key named “openai” already exists in this workspace \(ending in 9999\)/
      )
    ).toBeInTheDocument()
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('replaces only after the user confirms a locally detected collision', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ data: {} }) })
    const { onKeyAdded } = renderDialog('en', { presentation: 'inline' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    selectOpenAi()

    fireEvent.change(screen.getByLabelText('API key'), {
      target: { value: 'sk-rotated-0123456789' },
    })
    const nameField = await screen.findByLabelText('Key name')
    fireEvent.change(nameField, { target: { value: 'openai' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))

    fireEvent.click(await screen.findByRole('button', { name: 'Replace the existing key' }))

    await waitFor(() => expect(onKeyAdded).toHaveBeenCalled())
    expect(lastRequestBody()).toMatchObject({
      provider_name: 'openai',
      replace_existing: true,
    })
  })

  it('refuses names SARA manages itself, which a search-settings save would destroy', async () => {
    renderDialog()
    selectOpenAi()

    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-qwen-0123456789' } })
    const nameField = await screen.findByLabelText('Key name')

    for (const reserved of ['brave', 'serper', 'uconnector.abc']) {
      fireEvent.change(nameField, { target: { value: reserved } })
      expect(
        await screen.findByText(new RegExp(`“${reserved}” is reserved`)),
        reserved
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Add key' }), reserved).toBeDisabled()
    }
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('still blocks a malformed name outright', async () => {
    renderDialog()
    selectOpenAi()

    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-qwen-0123456789' } })
    const nameField = await screen.findByLabelText('Key name')
    // Slugifying makes most input valid, so drive the invalid state directly.
    fireEvent.change(nameField, { target: { value: '...' } })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add key' })).toBeDisabled())
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('sends the chosen name and no replace flag from the inline add form', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ data: {} }) })
    const { onKeyAdded } = renderDialog()
    selectOpenAi()

    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-qwen-0123456789' } })
    fillBaseUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')
    fireEvent.click(await screen.findByRole('button', { name: 'Add key' }))

    await waitFor(() => expect(onKeyAdded).toHaveBeenCalled())
    const body = lastRequestBody()
    expect(body.provider_name).toBe('qwen')
    expect(body).not.toHaveProperty('replace_existing')
  })
})

describe('ApiKeyDialog name conflict from the server', () => {
  beforeEach(() => {
    authFetch.mockReset()
  })

  async function submitColliding() {
    // 'zhipu' is not in the local list, so only the server can catch it.
    renderDialog('en', { existingKeys: [] })
    selectOpenAi()
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-qwen-0123456789' } })
    const nameField = await screen.findByLabelText('Key name')
    fireEvent.change(nameField, { target: { value: 'zhipu' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))
  }

  it('asks for explicit confirmation instead of replacing silently', async () => {
    authFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        code: 'tenant_api_key_name_conflict',
        error: 'A key named "zhipu" already exists',
        existing: { provider_name: 'zhipu', provider_type: 'openai', key_last_four: '4321' },
      }),
    })

    await submitColliding()

    expect(
      await screen.findByText(
        /A key named “zhipu” already exists in this workspace \(ending in 4321\)/
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Replace the existing key' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Choose another name' })).toBeInTheDocument()
    expect(authFetch).toHaveBeenCalledTimes(1)
  })

  it('only sends replace_existing after the user confirms', async () => {
    authFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        code: 'tenant_api_key_name_conflict',
        error: 'A key named "zhipu" already exists',
        existing: { provider_name: 'zhipu', provider_type: 'openai', key_last_four: '4321' },
      }),
    })
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {} }) })

    await submitColliding()

    expect(lastRequestBody()).not.toHaveProperty('replace_existing')

    fireEvent.click(await screen.findByRole('button', { name: 'Replace the existing key' }))

    await waitFor(() => expect(authFetch).toHaveBeenCalledTimes(2))
    expect(lastRequestBody()).toMatchObject({ provider_name: 'zhipu', replace_existing: true })
  })

  it('dismisses the conflict without replacing when the user picks a new name', async () => {
    authFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        code: 'tenant_api_key_name_conflict',
        error: 'A key named "zhipu" already exists',
        existing: { provider_name: 'zhipu', provider_type: 'openai', key_last_four: '4321' },
      }),
    })

    await submitColliding()
    fireEvent.click(await screen.findByRole('button', { name: 'Choose another name' }))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Replace the existing key' })).toBeNull()
    )
    expect(authFetch).toHaveBeenCalledTimes(1)
  })
})

describe('ApiKeyDialog locales', () => {
  beforeEach(() => {
    authFetch.mockReset()
  })

  it('renders the German surface', async () => {
    renderDialog('de')

    expect(screen.getByText('Anbieterschlüssel hinzufügen')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Schlüssel hinzufügen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Verbindung testen' })).toBeInTheDocument()
    expect(screen.getByLabelText('Name des Schlüssels')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Name des Schlüssels'), {
      target: { value: 'deepseek' },
    })
    expect(await screen.findByRole('status')).toHaveTextContent(
      deSettings.providerCredentials.addKey.name.duplicate.replace('{name}', 'deepseek')
    )
  })
})
