import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ROOT_ATTRIBUTE } from '@sara/contracts'

import enSettings from '../../../messages/en/settings.json'
import {
  appearanceStorageKey,
  resetAppearanceStoreForTests,
  updateAppearancePreferences,
} from '@/design-system/providers/AppearanceSynchronizer'

import { DensitySelector } from './DensitySelector'

const state = vi.hoisted(() => ({
  user: null as { id: string } | null,
  toast: vi.fn(),
  authFetch: vi.fn(),
}))

vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: state.user }) }))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: state.toast }),
}))
vi.mock('@/lib/auth-utils', () => ({ authFetch: state.authFetch }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))

function response(status: number) {
  return new Response(JSON.stringify({ data: {} }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function renderDensity() {
  return render(
    <NextIntlClientProvider
      locale="en"
      messages={{ settings: enSettings }}
      timeZone="Europe/Berlin"
    >
      <DensitySelector />
    </NextIntlClientProvider>
  )
}

describe('DensitySelector', () => {
  beforeEach(() => {
    resetAppearanceStoreForTests()
    state.user = null
    state.toast.mockReset()
    state.authFetch.mockReset()
    localStorage.clear()
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.density)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.textScale)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.readingSpacing)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.reducedMotion)
  })

  it('offers exactly the two functional density modes and persists a keyboard selection locally', async () => {
    const user = userEvent.setup()
    renderDensity()

    const comfortable = screen.getByRole('button', { name: /comfortable/i })
    const compact = screen.getByRole('button', { name: /compact/i })
    expect(comfortable).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: /spacious/i })).not.toBeInTheDocument()

    await user.tab()
    expect(comfortable).toHaveFocus()
    await user.tab()
    expect(compact).toHaveFocus()
    await user.keyboard('{Enter}')

    await waitFor(() => expect(compact).toHaveAttribute('aria-pressed', 'true'))
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'compact')
    expect(JSON.parse(String(localStorage.getItem(appearanceStorageKey(null))))).toMatchObject({
      density: 'compact',
    })
    expect(localStorage.getItem('sara.appearance')).toBeNull()
    expect(state.authFetch).not.toHaveBeenCalled()
  })

  it('shows an existing compact value as the current selection', async () => {
    await updateAppearancePreferences({ density: 'compact' }, null)
    renderDensity()

    expect(screen.getByRole('button', { name: /compact/i })).toHaveAttribute('aria-pressed', 'true')
  })

  it('persists functional accessibility modes and applies their root attributes', async () => {
    state.user = { id: 'user-1' }
    state.authFetch.mockResolvedValue(response(200))
    renderDensity()

    fireEvent.click(screen.getByRole('radio', { name: 'Extra large' }))
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(2))

    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.textScale, 'x-large')
    const request = state.authFetch.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      additional_preferences: { appearance: { textScale: 'x-large' } },
    })

    fireEvent.click(screen.getByRole('switch', { name: /increase reading spacing/i }))
    fireEvent.click(screen.getByRole('switch', { name: /reduce motion/i }))
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.readingSpacing, 'increased')
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.reducedMotion, 'always')
    })
  })

  it('does not expose the proven no-op high-contrast preference', () => {
    renderDensity()

    expect(screen.queryByRole('checkbox', { name: /contrast/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/palette is not available/i)).not.toBeInTheDocument()
  })

  it('rolls a density selection back after a non-authentication save failure', async () => {
    state.user = { id: 'user-1' }
    state.authFetch.mockResolvedValueOnce(response(200)).mockResolvedValueOnce(response(500))
    renderDensity()

    fireEvent.click(screen.getByRole('button', { name: /compact/i }))
    await waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1))

    expect(screen.getByRole('button', { name: /comfortable/i })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'comfortable')
  })
})
