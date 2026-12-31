import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LocaleSwitcher } from '../LocaleSwitcher'

const state = vi.hoisted(() => ({
  cookie: 'en',
  refresh: vi.fn(),
  toast: vi.fn(),
  user: { id: 'user-1' } as { id: string } | null,
}))

vi.mock('next-intl', () => ({
  useLocale: () => state.cookie,
  useTranslations: () => {
    const translate = (key: string) => key
    return translate
  },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: state.refresh }) }))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: state.user }) }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: async () => ({ Authorization: 'test' }) }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: state.toast }),
}))
vi.mock('@/lib/locale-cookie', () => ({
  readLocaleCookie: () => state.cookie,
  writeLocaleCookie: (locale: string) => {
    state.cookie = locale
  },
}))

function chooseGerman() {
  fireEvent.keyDown(screen.getByLabelText('label'), { key: 'ArrowDown' })
  fireEvent.click(screen.getByRole('option', { name: 'options.de' }))
}

describe('LocaleSwitcher', () => {
  beforeEach(() => {
    state.cookie = 'en'
    state.user = { id: 'user-1' }
    state.refresh.mockReset()
    state.toast.mockReset()
    HTMLElement.prototype.scrollIntoView = vi.fn()
  })

  it('restores the previous cookie and reports a localized non-401 failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500 }))
    )
    const onLocaleChange = vi.fn()
    render(<LocaleSwitcher value="en" onLocaleChange={onLocaleChange} />)

    chooseGerman()
    await waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1))
    expect(state.cookie).toBe('en')
    expect(onLocaleChange).toHaveBeenNthCalledWith(1, 'de')
    expect(onLocaleChange).toHaveBeenNthCalledWith(2, 'en')
    expect(state.refresh).not.toHaveBeenCalled()
  })

  it('keeps the new cookie and refreshes when 401 signals an auth transition', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 401 }))
    )
    render(<LocaleSwitcher value="en" />)

    chooseGerman()
    await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1))
    expect(state.cookie).toBe('de')
    expect(state.toast).not.toHaveBeenCalled()
  })

  it('uses cookie-only persistence when unauthenticated', async () => {
    state.user = null
    vi.stubGlobal('fetch', vi.fn())
    render(<LocaleSwitcher value="en" />)

    chooseGerman()
    expect(state.cookie).toBe('de')
    expect(fetch).not.toHaveBeenCalled()
    expect(state.refresh).toHaveBeenCalledTimes(1)
  })
})
