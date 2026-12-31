import type { ComponentProps } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, expect, it, vi } from 'vitest'
import deSettings from '../../../messages/de/settings.json'
import { ApiKeyCard } from './ApiKeyCard'
const authFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth-utils', () => ({ authFetch }))
type Key = ComponentProps<typeof ApiKeyCard>['apiKey']
const KEY_A = 'fixture-credential-a'
const KEY_B = 'fixture-credential-b'
const key = (id: string): Key => ({ id, provider_type: 'openai', provider_name: id,
  key_last_four: '1234', is_active: true, last_used_at: null, created_at: '2026-11-07T12:00:00Z',
  masked_key: '••••1234', base_url: null })
function show(keys: Key[], _locale = 'de') {
  render(<NextIntlClientProvider locale="de" timeZone="UTC" messages={{ settings: deSettings }}>
    {keys.map(apiKey => <section key={apiKey.id} aria-label={apiKey.id}>
      <ApiKeyCard apiKey={apiKey} providerName={apiKey.provider_name} hiddenChatModels={[]}
        onHiddenChatModelsChange={() => {}} onDelete={() => {}} />
    </section>)}
  </NextIntlClientProvider>)
}
beforeEach(() => authFetch.mockReset())

it('keeps billing blocked visible through failed tests and clears it only after successful generation', async () => {
  authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
    valid: false, billing_status: 'blocked', error: 'Schlüssel gültig, aber Guthaben leer / Abrechnung blockiert (402)' } }) })
  show([key(KEY_A), key(KEY_B)], 'de')
  const first = within(screen.getByRole('region', { name: KEY_A }))
  const second = within(screen.getByRole('region', { name: KEY_B }))
  fireEvent.click(first.getByRole('button', { name: 'Schlüssel testen' }))
  await waitFor(() => expect(first.getByText('Abrechnung blockiert')).toBeInTheDocument())
  expect(second.queryByText('Abrechnung blockiert')).not.toBeInTheDocument()
  authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
    valid: false, billing_status: 'unverified', error: 'HTTP 500' } }) })
  fireEvent.click(first.getByRole('button', { name: 'Schlüssel testen' }))
  await waitFor(() => expect(authFetch).toHaveBeenCalledTimes(2))
  expect(first.getByText('Abrechnung blockiert')).toBeInTheDocument()
  authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
    valid: true, billing_status: 'ok', message: 'Schlüssel gültig, Guthaben/Abrechnung ok' } }) })
  fireEvent.click(first.getByRole('button', { name: 'Schlüssel testen' }))
  await waitFor(() => expect(first.queryByText('Abrechnung blockiert')).not.toBeInTheDocument())
  expect(first.getByText('Guthaben/Abrechnung ok')).toBeInTheDocument()
})

it('renders a stored billing block without a provider request on mount', () => {
  show([{ ...key(KEY_A), billing_status: 'blocked' }], 'de')
  expect(screen.getByText('Abrechnung blockiert')).toBeInTheDocument()
  expect(authFetch).not.toHaveBeenCalled()
})
