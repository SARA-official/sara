import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, expect, it, vi } from 'vitest'
import settings from '../../../messages/de/settings.json'
import { userPreferencesQueryKeys } from '@/lib/user-preferences-query'
import { ChatThinkingLiveSetting } from './ChatThinkingLiveSetting'

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }))

vi.mock('@/lib/auth-utils', () => ({ authFetch }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: { id: 'user-1' }, loading: false }),
}))

afterEach(() => {
  cleanup()
  authFetch.mockReset()
})

function renderSetting(additionalPreferences: Record<string, unknown>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(userPreferencesQueryKeys.subject('user-1'), {
    additional_preferences: additionalPreferences,
  })
  render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="de" messages={{ settings }}>
        <ChatThinkingLiveSetting />
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

it('shows a German switch that is on by default when the preference is absent', () => {
  renderSetting({ chat: { tone: 'warm' } })
  const control = screen.getByRole('switch', { name: 'Denken live anzeigen' })
  expect(control).toBeChecked()
  expect(screen.getByText(/einklappbaren Block/)).toBeInTheDocument()
  expect(document.body.textContent).not.toMatch(/live_thinking|additional_preferences/)
})

it('sends the whole chat subtree with live_thinking false when switched off', async () => {
  authFetch.mockResolvedValue({ ok: true })
  renderSetting({ chat: { tone: 'warm' }, boards: { pinned: ['b1'] } })
  fireEvent.click(screen.getByRole('switch', { name: 'Denken live anzeigen' }))
  await waitFor(() => expect(authFetch).toHaveBeenCalledTimes(1))
  const [url, init] = authFetch.mock.calls[0] as [string, RequestInit]
  expect(url).toBe('/api/user/preferences')
  expect(init.method).toBe('PATCH')
  const body = JSON.parse(String(init.body)) as { additional_preferences: Record<string, unknown> }
  expect(body.additional_preferences.chat).toEqual({ tone: 'warm', live_thinking: false })
  expect(body.additional_preferences.boards).toEqual({ pinned: ['b1'] })
})