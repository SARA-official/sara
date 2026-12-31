import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { updatePreferencesWithCanonicalAppearance } from '@/design-system/providers/AppearanceSynchronizer'
import { useAuth } from '@/lib/supabase/auth-context'
import { useUserPreferencesQuery, userPreferencesQueryKeys } from '@/lib/user-preferences-query'

import { boardPropertyVisibilityKey } from '@/features/boards/boardPropertyVisibility'
import { useBoardPropertyVisibility } from '@/features/boards/useBoardPropertyVisibility'

vi.mock('@/design-system/providers/AppearanceSynchronizer', () => ({
  updatePreferencesWithCanonicalAppearance: vi.fn(),
}))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: vi.fn() }))
vi.mock('@/lib/user-preferences-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/user-preferences-query')>()),
  useUserPreferencesQuery: vi.fn(),
}))

const BOARD_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BOARD_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const preference = {
  additional_preferences: {
    [boardPropertyVisibilityKey(BOARD_A)]: { hidden_field_ids: ['already-hidden'] },
    [boardPropertyVisibilityKey(BOARD_B)]: { hidden_field_ids: ['other-board-field'] },
  },
}

describe('Board property preference writer', () => {
  it('sends only this Board key through the canonical writer under the authenticated user', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(userPreferencesQueryKeys.subject('user-1'), preference)
    vi.mocked(useAuth).mockReturnValue({ user: { id: 'user-1' }, loading: false } as never)
    vi.mocked(useUserPreferencesQuery).mockReturnValue({
      data: preference,
      isSuccess: true,
      isError: false,
    } as never)
    vi.mocked(updatePreferencesWithCanonicalAppearance).mockResolvedValue({ ok: true } as never)

    const { result } = renderHook(() => useBoardPropertyVisibility(BOARD_A), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    })
    await act(async () => result.current.setVisible('new-field', false))

    expect(updatePreferencesWithCanonicalAppearance).toHaveBeenCalledWith(
      {
        additional_preferences: {
          [boardPropertyVisibilityKey(BOARD_A)]: {
            hidden_field_ids: ['already-hidden', 'new-field'],
          },
        },
      },
      'user-1'
    )
    expect(client.getQueryData(userPreferencesQueryKeys.subject('user-1'))).toEqual(preference)
    expect(preference.additional_preferences[boardPropertyVisibilityKey(BOARD_B)]).toEqual({
      hidden_field_ids: ['other-board-field'],
    })
  })

  it('writes field order through the same Board visibility document and user writer', async () => {
    const orderPreference = {
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: {
          hidden_field_ids: ['already-hidden'],
          ordered_field_ids: ['already-hidden', 'old-field'],
          appearance: { density: 'comfortable' },
        },
        [boardPropertyVisibilityKey(BOARD_B)]: { hidden_field_ids: ['other-board-field'] },
      },
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(userPreferencesQueryKeys.subject('user-1'), orderPreference)
    vi.mocked(useAuth).mockReturnValue({ user: { id: 'user-1' }, loading: false } as never)
    vi.mocked(useUserPreferencesQuery).mockReturnValue({
      data: orderPreference,
      isSuccess: true,
      isError: false,
    } as never)
    vi.mocked(updatePreferencesWithCanonicalAppearance).mockResolvedValue({ ok: true } as never)

    const { result } = renderHook(() => useBoardPropertyVisibility(BOARD_A), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    })
    expect(result.current.order).toEqual(['already-hidden', 'old-field'])
    await act(async () => result.current.setOrder(['new-field', 'old-field']))

    expect(updatePreferencesWithCanonicalAppearance).toHaveBeenCalledWith(
      {
        additional_preferences: {
          [boardPropertyVisibilityKey(BOARD_A)]: {
            hidden_field_ids: ['already-hidden'],
            ordered_field_ids: ['new-field', 'old-field', 'already-hidden'],
            appearance: { density: 'comfortable' },
          },
        },
      },
      'user-1'
    )
    expect(orderPreference.additional_preferences[boardPropertyVisibilityKey(BOARD_B)]).toEqual({
      hidden_field_ids: ['other-board-field'],
    })
  })
})
