import { act, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ROOT_ATTRIBUTE } from '@sara/contracts'
import { readAppearanceCookie, serializeAppearanceCookie } from '@/lib/appearance-cookie'
import { APPEARANCE_BOOTSTRAP_SCRIPT } from './appearance-bootstrap-script'
import {
  AppearanceSynchronizer,
  appearanceStorageKey,
  customThemeStorageKey,
  resetAppearanceStoreForTests,
  updateAppearancePreferences,
  updatePreferencesWithCanonicalAppearance,
} from './AppearanceSynchronizer'

const state = vi.hoisted(() => ({
  user: null as { id: string } | null,
  loading: false,
  theme: 'system' as string | undefined,
  setTheme: vi.fn((theme: string) => {
    state.theme = theme
  }),
  authFetch: vi.fn(),
}))

vi.mock('next-themes', async () => {
  const { useEffect, useState } = await import('react')

  return {
    useTheme: () => {
      const resolveTheme = () =>
        state.theme === 'system'
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light'
          : state.theme
      const [resolvedTheme, setResolvedTheme] = useState(resolveTheme)

      useEffect(() => {
        const query = window.matchMedia('(prefers-color-scheme: dark)')
        const synchronize = () =>
          setResolvedTheme(
            state.theme === 'system' ? (query.matches ? 'dark' : 'light') : state.theme
          )
        query.addEventListener('change', synchronize)
        synchronize()
        return () => query.removeEventListener('change', synchronize)
      }, [])

      return { resolvedTheme, theme: state.theme, setTheme: state.setTheme }
    },
  }
})
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: state.user, loading: state.loading }),
}))
vi.mock('@/lib/auth-utils', () => ({ authFetch: state.authFetch }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@/design-system/themes/custom-theme', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/design-system/themes/custom-theme')>()
  return {
    ...actual,
    resolveCustomThemeCssVariables: vi.fn(
      (
        customTheme: { light: Record<string, string>; dark: Record<string, string> },
        mode: 'light' | 'dark'
      ) =>
        customTheme[mode].bgCanvas ? { '--sara-color-bg-canvas': customTheme[mode].bgCanvas } : {}
    ),
  }
})

function preferenceResponse(data: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function renderSynchronizer() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<AppearanceSynchronizer />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
}

function installColorSchemePreference(initiallyDark: boolean) {
  let matches = initiallyDark
  type ColorSchemeListener = (event: MediaQueryListEvent) => void
  const listeners = new Set<ColorSchemeListener>()
  const query: MediaQueryList = {
    get matches() {
      return matches
    },
    media: '(prefers-color-scheme: dark)',
    onchange: null,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (typeof listener === 'function') listeners.add(listener as ColorSchemeListener)
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (typeof listener === 'function') listeners.delete(listener as ColorSchemeListener)
    },
    addListener: (listener: ColorSchemeListener) => listeners.add(listener),
    removeListener: (listener: ColorSchemeListener) => listeners.delete(listener),
    dispatchEvent: () => true,
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => query),
  })

  return {
    setDark(next: boolean) {
      matches = next
      const event = { matches: next, media: query.media } as MediaQueryListEvent
      listeners.forEach((listener) => listener(event))
    },
  }
}

const CUSTOM_THEME = {
  version: 1 as const,
  name: 'My calm theme',
  basePresetId: 'sara-calm' as const,
  light: { bgCanvas: '#112233' },
  dark: { bgCanvas: '#DDEEFF' },
  updatedAt: '2026-09-15T10:00:00.000Z',
}

describe('AppearanceSynchronizer', () => {
  beforeEach(() => {
    resetAppearanceStoreForTests()
    state.user = null
    state.loading = false
    state.theme = 'system'
    state.setTheme.mockClear()
    state.authFetch.mockReset()
    localStorage.clear()
    document.cookie = 'SARA_APPEARANCE=; Path=/; Max-Age=0'
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.themePreset)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.density)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.contrast)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.textScale)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.readingSpacing)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.reducedMotion)
    document.documentElement.classList.remove('dark')
    document.documentElement.style.removeProperty('color-scheme')
    installColorSchemePreference(false)
  })

  it('follows the live system color preference and reapplies the resolved custom theme', async () => {
    const systemPreference = installColorSchemePreference(true)
    localStorage.setItem(
      appearanceStorageKey(null),
      JSON.stringify({ theme: 'system', themePreset: 'custom' })
    )
    localStorage.setItem(
      customThemeStorageKey(null),
      JSON.stringify({ customTheme: CUSTOM_THEME })
    )

    renderSynchronizer()

    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--sara-color-bg-canvas')).toBe(
        '#DDEEFF'
      )
    )

    act(() => systemPreference.setDark(false))

    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--sara-color-bg-canvas')).toBe(
        '#112233'
      )
    )
  })

  it('preserves the pre-hydration system theme state after the synchronizer mounts', async () => {
    installColorSchemePreference(true)
    localStorage.setItem(
      appearanceStorageKey(null),
      JSON.stringify({
        theme: 'system',
        themePreset: 'aurora',
        density: 'compact',
        contrastMode: 'high',
        textScale: 'large',
        readingSpacing: 'increased',
        reducedMotion: 'always',
      })
    )
    document.cookie = serializeAppearanceCookie(
      {
        v: 1,
        p: 'aurora',
        m: 'system',
        d: 'compact',
        c: 'high',
        t: 'large',
        r: 'increased',
        x: 'always',
        u: null,
      },
      false
    )

    window.eval(APPEARANCE_BOOTSTRAP_SCRIPT)
    const preHydrationState = {
      dark: document.documentElement.classList.contains('dark'),
      colorScheme: document.documentElement.style.colorScheme,
      themePreset: document.documentElement.getAttribute(ROOT_ATTRIBUTE.themePreset),
      density: document.documentElement.getAttribute(ROOT_ATTRIBUTE.density),
      contrast: document.documentElement.getAttribute(ROOT_ATTRIBUTE.contrast),
      textScale: document.documentElement.getAttribute(ROOT_ATTRIBUTE.textScale),
      readingSpacing: document.documentElement.getAttribute(ROOT_ATTRIBUTE.readingSpacing),
      reducedMotion: document.documentElement.getAttribute(ROOT_ATTRIBUTE.reducedMotion),
      storedTheme: localStorage.getItem('theme'),
    }
    expect(preHydrationState).toEqual({
      dark: true,
      colorScheme: 'dark',
      themePreset: 'aurora',
      density: 'compact',
      contrast: 'high',
      textScale: 'large',
      readingSpacing: 'increased',
      reducedMotion: 'always',
      storedTheme: 'system',
    })

    renderSynchronizer()

    await waitFor(() => expect(state.setTheme).toHaveBeenCalledWith('system'))
    expect({
      dark: document.documentElement.classList.contains('dark'),
      colorScheme: document.documentElement.style.colorScheme,
      themePreset: document.documentElement.getAttribute(ROOT_ATTRIBUTE.themePreset),
      density: document.documentElement.getAttribute(ROOT_ATTRIBUTE.density),
      contrast: document.documentElement.getAttribute(ROOT_ATTRIBUTE.contrast),
      textScale: document.documentElement.getAttribute(ROOT_ATTRIBUTE.textScale),
      readingSpacing: document.documentElement.getAttribute(ROOT_ATTRIBUTE.readingSpacing),
      reducedMotion: document.documentElement.getAttribute(ROOT_ATTRIBUTE.reducedMotion),
      storedTheme: localStorage.getItem('theme'),
    }).toEqual(preHydrationState)
  })

  it('applies the local mirror without requesting preferences when unauthenticated', () => {
    localStorage.setItem('theme', 'dark')
    localStorage.setItem(
      appearanceStorageKey(null),
      JSON.stringify({
        theme: 'dark',
        themePreset: 'aurora',
        density: 'compact',
        contrastMode: 'high',
        textScale: 'large',
        readingSpacing: 'increased',
        reducedMotion: 'always',
      })
    )

    renderSynchronizer()

    expect(state.authFetch).not.toHaveBeenCalled()
    expect(state.setTheme).toHaveBeenCalledWith('dark')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'aurora')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'compact')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.contrast, 'high')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.textScale, 'large')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.readingSpacing, 'increased')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.reducedMotion, 'always')
  })

  it('lets the database win once after authentication and normalizes legacy spacious', async () => {
    state.user = { id: 'user-1' }
    state.authFetch.mockResolvedValue(
      preferenceResponse({
        theme: 'light',
        density: 'spacious',
        additional_preferences: {
          appearance: {
            contrastMode: 'high',
            textScale: 'x-large',
            readingSpacing: 'increased',
            reducedMotion: 'always',
          },
        },
      })
    )

    const view = renderSynchronizer()
    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.textScale, 'x-large')
    )
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'comfortable')
    expect(state.setTheme).toHaveBeenLastCalledWith('light')

    view.rerender(<AppearanceSynchronizer />)
    expect(state.authFetch).toHaveBeenCalledTimes(1)
  })

  it('keeps local values when the authenticated fetch fails', async () => {
    localStorage.setItem(appearanceStorageKey('user-1'), JSON.stringify({ density: 'compact' }))
    state.user = { id: 'user-1' }
    state.authFetch.mockRejectedValue(new Error('offline'))

    renderSynchronizer()
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'compact')
  })

  it('fails safe for invalid stored fields and warns in development', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    state.user = { id: 'user-1' }
    state.authFetch.mockResolvedValue(
      preferenceResponse({
        theme: 'neon',
        density: 'huge',
        additional_preferences: {
          appearance: { textScale: 'massive', reducedMotion: 'never' },
        },
      })
    )

    renderSynchronizer()
    await waitFor(() => expect(warn).toHaveBeenCalled())
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.textScale, 'normal')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.reducedMotion, 'system')
    warn.mockRestore()
  })

  it('updates density from another tab without writing a request', () => {
    renderSynchronizer()
    localStorage.setItem(appearanceStorageKey(null), JSON.stringify({ density: 'compact' }))

    act(() =>
      window.dispatchEvent(new StorageEvent('storage', { key: appearanceStorageKey(null) }))
    )

    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'compact')
    expect(state.authFetch).not.toHaveBeenCalled()
  })

  it('migrates the legacy mirror only into the guest scope', () => {
    // Isolate this legacy migration from any valid cookie left by a previous persistence test.
    // An invalid cookie is ignored; a valid cookie must continue to win over local mirrors.
    document.cookie = 'SARA_APPEARANCE=invalid; Path=/'
    localStorage.setItem(
      'sara.appearance',
      JSON.stringify({
        theme: 'light',
        themePreset: 'aurora',
        density: 'compact',
        contrastMode: 'high',
        textScale: 'large',
        readingSpacing: 'increased',
        reducedMotion: 'always',
      })
    )

    renderSynchronizer()

    expect(JSON.parse(String(localStorage.getItem(appearanceStorageKey(null))))).toMatchObject({
      theme: 'light',
      themePreset: 'aurora',
      density: 'compact',
      contrastMode: 'high',
      textScale: 'large',
      readingSpacing: 'increased',
      reducedMotion: 'always',
    })
    expect(localStorage.getItem(appearanceStorageKey('user-1'))).toBeNull()
  })

  it('applies authenticated custom state and removes only its variables when preset changes', async () => {
    state.user = { id: 'user-1' }
    state.authFetch
      .mockResolvedValueOnce(
        preferenceResponse({
          theme: 'system',
          density: 'comfortable',
          additional_preferences: {
            appearance: { themePreset: 'custom', customTheme: CUSTOM_THEME },
          },
        })
      )
      .mockResolvedValueOnce(preferenceResponse({}))

    renderSynchronizer()
    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'custom')
    )
    expect(document.documentElement.style.getPropertyValue('--sara-color-bg-canvas')).toBe(
      '#112233'
    )
    document.documentElement.style.setProperty('--foreign-variable', 'keep')

    await updateAppearancePreferences({ themePreset: 'corporate' }, 'user-1')

    expect(document.documentElement.style.getPropertyValue('--sara-color-bg-canvas')).toBe('')
    expect(document.documentElement.style.getPropertyValue('--foreign-variable')).toBe('keep')
    document.documentElement.style.removeProperty('--foreign-variable')
    expect(JSON.parse(String(localStorage.getItem(customThemeStorageKey('user-1'))))).toMatchObject(
      {
        customTheme: CUSTOM_THEME,
      }
    )
  })

  it('isolates mirrors and storage events across account switches', async () => {
    localStorage.setItem(
      appearanceStorageKey('user-a'),
      JSON.stringify({ themePreset: 'aurora', density: 'compact' })
    )
    localStorage.setItem(
      appearanceStorageKey('user-b'),
      JSON.stringify({ themePreset: 'corporate', density: 'comfortable' })
    )
    state.user = { id: 'user-a' }
    state.authFetch.mockRejectedValue(new Error('offline'))
    const view = renderSynchronizer()
    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'aurora')
    )

    state.user = { id: 'user-b' }
    view.rerender(<AppearanceSynchronizer />)
    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'corporate')
    )

    localStorage.setItem(
      appearanceStorageKey('user-a'),
      JSON.stringify({ themePreset: 'sunset', density: 'compact' })
    )
    act(() =>
      window.dispatchEvent(new StorageEvent('storage', { key: appearanceStorageKey('user-a') }))
    )
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'corporate')
  })

  it('restores guest state and cookie scope on logout', async () => {
    localStorage.setItem(
      appearanceStorageKey(null),
      JSON.stringify({ themePreset: 'sunset', density: 'compact' })
    )
    state.user = { id: 'user-1' }
    state.authFetch.mockResolvedValue(
      preferenceResponse({
        theme: 'light',
        density: 'comfortable',
        additional_preferences: { appearance: { themePreset: 'aurora' } },
      })
    )
    const view = renderSynchronizer()
    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'aurora')
    )

    state.user = null
    view.rerender(<AppearanceSynchronizer />)

    await waitFor(() =>
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'sunset')
    )
    expect(readAppearanceCookie()?.u).toBeNull()
  })

  it('reuses the subject cache after logout and the same authenticated session returns', async () => {
    state.user = { id: 'user-1' }
    state.authFetch.mockResolvedValue(
      preferenceResponse({ theme: 'light', density: 'comfortable' })
    )
    const view = renderSynchronizer()
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))

    state.user = null
    view.rerender(<AppearanceSynchronizer />)
    state.user = { id: 'user-1' }
    view.rerender(<AppearanceSynchronizer />)

    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
  })

  it('preserves unrelated additional preferences when saving appearance', async () => {
    state.user = { id: 'user-1' }
    state.authFetch
      .mockResolvedValueOnce(
        preferenceResponse({
          theme: 'system',
          density: 'comfortable',
          additional_preferences: {
            profile: { title: 'Director' },
            appearance: { futureField: 'preserve-me' },
          },
        })
      )
      .mockResolvedValueOnce(preferenceResponse({}))
    renderSynchronizer()
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(state.setTheme.mock.calls.length).toBeGreaterThan(1))

    await updateAppearancePreferences({ textScale: 'large' }, 'user-1')

    const request = state.authFetch.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      additional_preferences: {
        profile: { title: 'Director' },
        appearance: { textScale: 'large', futureField: 'preserve-me' },
      },
    })
  })

  it('waits for authoritative additional preferences before a pre-hydration write', async () => {
    let finishHydration: ((value: Response) => void) | undefined
    state.authFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishHydration = resolve
          })
      )
      .mockResolvedValueOnce(preferenceResponse({}))

    const pendingWrite = updateAppearancePreferences({ reducedMotion: 'always' }, 'user-1')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.reducedMotion, 'always')
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
    finishHydration?.(
      preferenceResponse({
        theme: 'light',
        density: 'compact',
        additional_preferences: {
          profile: { title: 'Director' },
          appearance: {
            contrastMode: 'high',
            textScale: 'large',
            readingSpacing: 'increased',
            reducedMotion: 'system',
          },
        },
      })
    )
    await pendingWrite

    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'compact')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.textScale, 'large')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.reducedMotion, 'always')
    const request = state.authFetch.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      theme: 'light',
      density: 'compact',
      additional_preferences: {
        profile: { title: 'Director' },
        appearance: {
          contrastMode: 'high',
          textScale: 'large',
          readingSpacing: 'increased',
          reducedMotion: 'always',
        },
      },
    })
  })

  it('clears identity-bound JSON before a second user writes', async () => {
    state.user = { id: 'user-a' }
    state.authFetch
      .mockResolvedValueOnce(
        preferenceResponse({
          theme: 'system',
          density: 'comfortable',
          additional_preferences: { profile: { owner: 'A' } },
        })
      )
      .mockResolvedValueOnce(
        preferenceResponse({
          theme: 'light',
          density: 'comfortable',
          additional_preferences: { profile: { owner: 'B' } },
        })
      )
      .mockResolvedValueOnce(preferenceResponse({}))
    const view = renderSynchronizer()
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))

    state.user = { id: 'user-b' }
    view.rerender(<AppearanceSynchronizer />)
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(2))
    await updateAppearancePreferences({ textScale: 'large' }, 'user-b')

    const request = state.authFetch.mock.calls[2]?.[1] as RequestInit
    const body = JSON.parse(String(request.body))
    expect(body.additional_preferences.profile).toEqual({ owner: 'B' })
    expect(JSON.stringify(body)).not.toContain('"owner":"A"')
  })

  it('restores the last confirmed appearance and its mirrors after a terminal PATCH failure', async () => {
    state.authFetch
      .mockResolvedValueOnce(
        preferenceResponse({
          theme: 'light',
          density: 'comfortable',
          additional_preferences: {
            appearance: {
              themePreset: 'aurora',
              contrastMode: 'high',
              textScale: 'large',
              readingSpacing: 'increased',
              reducedMotion: 'always',
            },
          },
        })
      )
      .mockResolvedValueOnce(preferenceResponse({}, 500))

    const result = await updateAppearancePreferences(
      {
        theme: 'system',
        themePreset: 'sunset',
        density: 'compact',
        contrastMode: 'normal',
        textScale: 'normal',
        readingSpacing: 'normal',
        reducedMotion: 'system',
      },
      'user-1'
    )

    expect(result.status).toBe('rolled-back')
    expect(result.value).toEqual({
      theme: 'light',
      themePreset: 'aurora',
      density: 'comfortable',
      contrastMode: 'high',
      textScale: 'large',
      readingSpacing: 'increased',
      reducedMotion: 'always',
      customTheme: null,
    })
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'aurora')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'comfortable')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.contrast, 'high')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.textScale, 'large')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.readingSpacing, 'increased')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.reducedMotion, 'always')
    expect(JSON.parse(String(localStorage.getItem(appearanceStorageKey('user-1'))))).toEqual({
      theme: 'light',
      themePreset: 'aurora',
      density: 'comfortable',
      contrastMode: 'high',
      textScale: 'large',
      readingSpacing: 'increased',
      reducedMotion: 'always',
    })
    expect(readAppearanceCookie()).toEqual({
      v: 1,
      p: 'aurora',
      m: 'light',
      d: 'comfortable',
      c: 'high',
      t: 'large',
      r: 'increased',
      x: 'always',
      u: 'user-1',
    })
    const request = state.authFetch.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      theme: 'system',
      density: 'compact',
      additional_preferences: {
        appearance: {
          themePreset: 'sunset',
          contrastMode: 'normal',
          textScale: 'normal',
          readingSpacing: 'normal',
          reducedMotion: 'system',
        },
      },
    })
  })

  it('serializes the account preferences writer behind canonical appearance writes', async () => {
    let finishAppearanceWrite: ((value: Response) => void) | undefined
    state.authFetch
      .mockResolvedValueOnce(
        preferenceResponse({
          theme: 'light',
          density: 'comfortable',
          additional_preferences: { appearance: { textScale: 'large' } },
        })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishAppearanceWrite = resolve
          })
      )
      .mockResolvedValueOnce(preferenceResponse({}))

    const appearanceWrite = updateAppearancePreferences({ density: 'compact' }, 'user-1')
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(2))
    const accountWrite = updatePreferencesWithCanonicalAppearance(
      {
        theme: 'system',
        density: 'comfortable',
        additional_preferences: { profile: { title: 'Director' } },
      },
      'user-1'
    )
    expect(state.authFetch).toHaveBeenCalledTimes(2)
    finishAppearanceWrite?.(preferenceResponse({}))
    await appearanceWrite
    await accountWrite

    const request = state.authFetch.mock.calls[2]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      theme: 'light',
      density: 'compact',
      additional_preferences: {
        profile: { title: 'Director' },
        appearance: { textScale: 'large' },
      },
    })
  })

  it('keeps an earlier account save on confirmed state when a later appearance write fails', async () => {
    state.authFetch
      .mockResolvedValueOnce(
        preferenceResponse({ theme: 'light', density: 'comfortable', additional_preferences: {} })
      )
      .mockResolvedValueOnce(preferenceResponse({}))
      .mockResolvedValueOnce(preferenceResponse({}, 500))

    const accountWrite = updatePreferencesWithCanonicalAppearance(
      { additional_preferences: { profile: { title: 'Director' } } },
      'user-1'
    )
    const appearanceWrite = updateAppearancePreferences({ density: 'compact' }, 'user-1')
    await accountWrite
    const appearanceResult = await appearanceWrite

    const accountRequest = state.authFetch.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(accountRequest.body))).toMatchObject({
      theme: 'light',
      density: 'comfortable',
    })
    expect(appearanceResult.status).toBe('rolled-back')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'comfortable')
  })

  it('rejects an obsolete queued account save after an identity transition', async () => {
    state.authFetch
      .mockResolvedValueOnce(
        preferenceResponse({ theme: 'light', density: 'comfortable', additional_preferences: {} })
      )
      .mockResolvedValueOnce(preferenceResponse({}))

    const obsoleteWrite = updatePreferencesWithCanonicalAppearance(
      { additional_preferences: { profile: { owner: 'A' } } },
      'user-a'
    )
    const currentWrite = updateAppearancePreferences({ density: 'compact' }, 'user-b')

    await expect(obsoleteWrite).resolves.toMatchObject({ status: 409 })
    await currentWrite
    expect(state.authFetch).toHaveBeenCalledTimes(2)
    expect(
      state.authFetch.mock.calls.some(([, init]) =>
        String((init as RequestInit)?.body).includes('A')
      )
    ).toBe(false)
  })
})
