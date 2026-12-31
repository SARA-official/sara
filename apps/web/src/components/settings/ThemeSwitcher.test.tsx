import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetAppearanceStoreForTests,
  updateAppearancePreferences,
} from '@/design-system/providers/AppearanceSynchronizer'
import { ThemeSwitcher } from './ThemeSwitcher'

const state = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  setTheme: vi.fn(),
  toast: vi.fn(),
  authFetch: vi.fn(),
}))

vi.mock('next-intl', () => ({
  useTranslations: () => {
    const messages: Record<string, string> = {
      'appearance.themeMode.label': 'Light and dark mode',
      'appearance.themeMode.description': 'Choose when SARA uses the light or dark palette.',
      'appearance.themeMode.options.light': 'Light',
      'appearance.themeMode.options.system': 'System',
      'appearance.themeMode.options.dark': 'Dark',
      'appearance.saveErrorTitle': 'Could not save appearance',
      'appearance.saveErrorDescription': 'Your previous appearance setting has been restored.',
    }
    const translate = (key: string) => messages[key] ?? key
    translate.has = () => true
    return translate
  },
}))
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: undefined, setTheme: state.setTheme }) }))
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

describe('ThemeSwitcher', () => {
  beforeEach(() => {
    resetAppearanceStoreForTests()
    state.user = { id: 'user-1' }
    state.setTheme.mockReset()
    state.toast.mockReset()
    state.authFetch.mockReset()
  })

  it('does not server-render a selected state before mount', () => {
    const html = renderToString(<ThemeSwitcher />)
    expect(html).not.toContain('aria-pressed="true"')
  })

  it('rolls back and reports a localized error after a 500 response', async () => {
    state.authFetch.mockResolvedValueOnce(response(200)).mockResolvedValueOnce(response(500))
    render(<ThemeSwitcher />)

    fireEvent.click(screen.getByRole('button', { name: 'Light' }))
    await waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1))

    expect(state.setTheme).toHaveBeenNthCalledWith(1, 'light')
    expect(state.setTheme).toHaveBeenLastCalledWith('system')
    expect(screen.getByRole('button', { name: 'System' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps the local choice and stays quiet on a 401 auth transition', async () => {
    state.authFetch.mockResolvedValueOnce(response(200)).mockResolvedValueOnce(response(401))
    render(<ThemeSwitcher />)

    fireEvent.click(screen.getByRole('button', { name: 'Light' }))
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(2))

    expect(state.toast).not.toHaveBeenCalled()
    expect(state.setTheme).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Light' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps the local choice when prerequisite hydration returns 401', async () => {
    state.authFetch.mockResolvedValueOnce(response(401))
    render(<ThemeSwitcher />)

    fireEvent.click(screen.getByRole('button', { name: 'Light' }))
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))

    expect(state.toast).not.toHaveBeenCalled()
    expect(state.setTheme).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Light' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('makes the latest rapid choice win when an older request finishes later', async () => {
    let finishFirstWrite: ((value: Response) => void) | undefined
    state.authFetch
      .mockResolvedValueOnce(response(200))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishFirstWrite = resolve
          })
      )
      .mockResolvedValueOnce(response(200))
    render(<ThemeSwitcher />)

    fireEvent.click(screen.getByRole('button', { name: 'Light' }))
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: 'System' }))
    expect(state.authFetch).toHaveBeenCalledTimes(2)
    finishFirstWrite?.(response(200))
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(3))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'System' })).toHaveAttribute('aria-pressed', 'true')
    )
    expect(state.toast).not.toHaveBeenCalled()
    const latestRequest = state.authFetch.mock.calls[2]?.[1] as RequestInit
    expect(JSON.parse(String(latestRequest.body))).toMatchObject({ theme: 'system' })
  })

  it('enables every theme mode and represents a dark selection as dark', async () => {
    await updateAppearancePreferences({ theme: 'dark' }, null)
    render(<ThemeSwitcher />)

    expect(screen.getByRole('button', { name: 'Light' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Dark' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'System' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Dark' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps a controlled owner synchronized with the canonical store', async () => {
    state.user = null
    const onThemeChange = vi.fn()
    render(<ThemeSwitcher currentTheme="system" onThemeChange={onThemeChange} />)

    await act(() => updateAppearancePreferences({ theme: 'light' }, null))

    await waitFor(() => expect(onThemeChange).toHaveBeenCalledWith('light'))
  })
})
