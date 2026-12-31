import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useUserPreferencesQuery, userPreferencesQueryKeys } from './user-preferences-query'

const state = vi.hoisted(() => ({ authFetch: vi.fn() }))

vi.mock('./auth-utils', () => ({ authFetch: state.authFetch }))
vi.mock('./api-config', () => ({ getApiBaseUrl: () => '' }))

function PreferenceSubscriber({ userId }: { userId: string }) {
  useUserPreferencesQuery(userId)
  return null
}

describe('useUserPreferencesQuery', () => {
  beforeEach(() => {
    state.authFetch.mockReset().mockResolvedValue(
      new Response(JSON.stringify({ data: { ui_locale: 'de' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
  })

  it('coalesces subscribers and reuses one request for the retained subject cache lifetime', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <PreferenceSubscriber userId="user-1" />
        <PreferenceSubscriber userId="user-1" />
      </QueryClientProvider>
    )

    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
    expect(queryClient.getQueryData(userPreferencesQueryKeys.subject('user-1'))).toEqual({
      ui_locale: 'de',
    })

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <PreferenceSubscriber userId="user-1" />
      </QueryClientProvider>
    )
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
  })

  it('partitions preference documents by authenticated subject', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <PreferenceSubscriber userId="user-1" />
      </QueryClientProvider>
    )
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <PreferenceSubscriber userId="user-2" />
      </QueryClientProvider>
    )
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(2))
    expect(userPreferencesQueryKeys.subject('user-1')).not.toEqual(
      userPreferencesQueryKeys.subject('user-2')
    )
  })
})
