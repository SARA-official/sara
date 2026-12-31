'use client'

import {
  DEFAULT_A11Y,
  DEFAULT_APPEARANCE,
  BUILT_IN_THEME_PRESET_IDS,
  ROOT_ATTRIBUTE,
  type A11yPreferences,
  type BuiltInThemePresetId,
  type ContrastMode,
  type DensityMode,
  type ReadingSpacing,
  type ReducedMotionMode,
  type TextScale,
  type ThemeMode,
  type ThemePresetSelection,
  type UserCustomTheme,
} from '@sara/contracts/src/appearance-preferences'
import { useTheme } from 'next-themes'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { authFetch } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import {
  readAppearanceCookie,
  writeAppearanceCookie,
  type AppearanceCookieV1,
} from '@/lib/appearance-cookie'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  resolveCustomThemeCssVariables,
  sanitizeUserCustomTheme,
} from '@/design-system/themes/custom-theme'
import {
  userPreferencesQueryKeys,
  useUserPreferencesQuery,
  type UserPreferencesDocument,
} from '@/lib/user-preferences-query'

const LEGACY_LOCAL_APPEARANCE_KEY = 'sara.appearance'
const GUEST_APPEARANCE_KEY = 'sara.appearance.v2.guest'
const GUEST_CUSTOM_THEME_KEY = 'sara.custom-theme.v1.guest'
const ADDITIONAL_PREFERENCES_KEY = 'appearance'

export interface AppearanceSnapshot extends A11yPreferences {
  theme: ThemeMode
  themePreset: ThemePresetSelection
  density: DensityMode
  customTheme: UserCustomTheme | null
}

export type AppearancePatch = Partial<AppearanceSnapshot>

export type AppearanceWriteResult =
  | { status: 'saved' | 'local' | 'auth-transition'; value: AppearanceSnapshot }
  | { status: 'rolled-back'; value: AppearanceSnapshot }
  | { status: 'superseded'; value: AppearanceSnapshot }

const DEFAULT_SNAPSHOT: AppearanceSnapshot = {
  theme: DEFAULT_APPEARANCE.theme,
  themePreset: 'sara-calm',
  density: DEFAULT_APPEARANCE.density,
  ...DEFAULT_A11Y,
  customTheme: null,
}

let snapshot = DEFAULT_SNAPSHOT
let confirmedSnapshot = DEFAULT_SNAPSHOT
let additionalPreferences: Record<string, unknown> = {}
let themeAdapter: ((theme: ThemeMode) => void) | null = null
let writeSequence = 0
let stateGeneration = 0
let activeUserId: string | null = null
let identityVersion = 0
let hydratedUserId: string | null = null
type HydrationResult = 'ready' | 'auth-transition' | 'failed'
let hydrationPromise: Promise<HydrationResult> | null = null
let writeTail: Promise<unknown> = Promise.resolve()
let pendingWriteCount = 0
let preHydrationPatch: AppearancePatch = {}
let writePreferencesQueryCache: ((userId: string, patch: UserPreferencesDocument) => void) | null =
  null
const listeners = new Set<() => void>()
const appliedCustomVariables = new Set<string>()

export function appearanceStorageKey(userId: string | null): string {
  return userId ? `sara.appearance.v2.user.${userId}` : GUEST_APPEARANCE_KEY
}

export function customThemeStorageKey(userId: string | null): string {
  return userId ? `sara.custom-theme.v1.user.${userId}` : GUEST_CUSTOM_THEME_KEY
}

function warnInvalid(field: keyof AppearanceSnapshot, value: unknown): void {
  if (process.env.NODE_ENV !== 'production') {
    console.warn(`[appearance] Invalid ${field} preference ignored: ${String(value)}`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeTheme(value: unknown): ThemeMode {
  if (value === 'light' || value === 'dark' || value === 'system') return value
  if (value !== undefined) warnInvalid('theme', value)
  return DEFAULT_APPEARANCE.theme
}

function isBuiltInThemePresetId(value: unknown): value is BuiltInThemePresetId {
  return (
    typeof value === 'string' && (BUILT_IN_THEME_PRESET_IDS as readonly string[]).includes(value)
  )
}

function normalizeCustomTheme(value: unknown): UserCustomTheme | null {
  return sanitizeUserCustomTheme(value).value as UserCustomTheme | null
}

function resolveCustomVariables(customTheme: UserCustomTheme, mode: 'light' | 'dark') {
  return resolveCustomThemeCssVariables(
    customTheme as unknown as Parameters<typeof resolveCustomThemeCssVariables>[0],
    mode
  )
}

function normalizeThemePreset(
  value: unknown,
  customTheme: UserCustomTheme | null
): ThemePresetSelection {
  if (value === 'custom') return customTheme ? 'custom' : 'sara-calm'
  if (isBuiltInThemePresetId(value)) return value
  if (value !== undefined) warnInvalid('themePreset', value)
  return 'sara-calm'
}

function normalizeDensityValue(value: unknown): DensityMode {
  if (value === 'compact') return 'compact'
  if (value === 'comfortable' || value === 'spacious' || value === undefined) return 'comfortable'
  warnInvalid('density', value)
  return DEFAULT_APPEARANCE.density
}

function normalizeContrast(value: unknown): ContrastMode {
  if (value === 'normal' || value === 'high') return value
  if (value !== undefined) warnInvalid('contrastMode', value)
  return DEFAULT_A11Y.contrastMode
}

function normalizeTextScale(value: unknown): TextScale {
  if (value === 'normal' || value === 'large' || value === 'x-large') return value
  if (value !== undefined) warnInvalid('textScale', value)
  return DEFAULT_A11Y.textScale
}

function normalizeReadingSpacing(value: unknown): ReadingSpacing {
  if (value === 'normal' || value === 'increased') return value
  if (value !== undefined) warnInvalid('readingSpacing', value)
  return DEFAULT_A11Y.readingSpacing
}

function normalizeReducedMotion(value: unknown): ReducedMotionMode {
  if (value === 'system' || value === 'always') return value
  if (value !== undefined) warnInvalid('reducedMotion', value)
  return DEFAULT_A11Y.reducedMotion
}

function normalizeSnapshot(value: unknown, fallback: AppearanceSnapshot): AppearanceSnapshot {
  const input = isRecord(value) ? value : {}
  const customTheme =
    input.customTheme === undefined ? fallback.customTheme : normalizeCustomTheme(input.customTheme)
  return {
    theme: input.theme === undefined ? fallback.theme : normalizeTheme(input.theme),
    themePreset:
      input.themePreset === undefined
        ? normalizeThemePreset(fallback.themePreset, customTheme)
        : normalizeThemePreset(input.themePreset, customTheme),
    density: input.density === undefined ? fallback.density : normalizeDensityValue(input.density),
    contrastMode:
      input.contrastMode === undefined
        ? fallback.contrastMode
        : normalizeContrast(input.contrastMode),
    textScale:
      input.textScale === undefined ? fallback.textScale : normalizeTextScale(input.textScale),
    readingSpacing:
      input.readingSpacing === undefined
        ? fallback.readingSpacing
        : normalizeReadingSpacing(input.readingSpacing),
    reducedMotion:
      input.reducedMotion === undefined
        ? fallback.reducedMotion
        : normalizeReducedMotion(input.reducedMotion),
    customTheme,
  }
}

function getSnapshot(): AppearanceSnapshot {
  return snapshot
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function publish(next: AppearanceSnapshot): void {
  snapshot = next
  listeners.forEach((listener) => listener())
}

function resolveRuntimeTheme(preference: ThemeMode): 'light' | 'dark' {
  if (preference !== 'system') return preference
  return typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

function applyToDom(
  value: AppearanceSnapshot,
  resolvedTheme: 'light' | 'dark' = resolveRuntimeTheme(value.theme)
): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute(ROOT_ATTRIBUTE.themePreset, value.themePreset)
  root.setAttribute(ROOT_ATTRIBUTE.density, value.density)
  root.setAttribute(ROOT_ATTRIBUTE.contrast, value.contrastMode)
  root.setAttribute(ROOT_ATTRIBUTE.textScale, value.textScale)
  root.setAttribute(ROOT_ATTRIBUTE.readingSpacing, value.readingSpacing)
  root.setAttribute(ROOT_ATTRIBUTE.reducedMotion, value.reducedMotion)

  appliedCustomVariables.forEach((property) => root.style.removeProperty(property))
  appliedCustomVariables.clear()
  if (value.themePreset !== 'custom' || !value.customTheme) return

  const variables = resolveCustomVariables(value.customTheme, resolvedTheme)
  Object.entries(variables).forEach(([property, propertyValue]) => {
    if (!/^--sara-color-[a-z0-9-]+$/.test(property) || typeof propertyValue !== 'string') return
    root.style.setProperty(property, propertyValue)
    appliedCustomVariables.add(property)
  })
}

function cookieValue(value: AppearanceSnapshot, userId: string | null): AppearanceCookieV1 {
  return {
    v: 1,
    p: value.themePreset,
    m: value.theme,
    d: value.density,
    c: value.contrastMode,
    t: value.textScale,
    r: value.readingSpacing,
    x: value.reducedMotion,
    u: userId,
  }
}

function writeLocalMirror(value: AppearanceSnapshot, userId: string | null): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(
      appearanceStorageKey(userId),
      JSON.stringify({
        theme: value.theme,
        themePreset: value.themePreset,
        density: value.density,
        contrastMode: value.contrastMode,
        textScale: value.textScale,
        readingSpacing: value.readingSpacing,
        reducedMotion: value.reducedMotion,
      })
    )
    if (value.customTheme) {
      window.localStorage.setItem(
        customThemeStorageKey(userId),
        JSON.stringify({
          customTheme: value.customTheme,
          cssVariables: {
            light: resolveCustomVariables(value.customTheme, 'light'),
            dark: resolveCustomVariables(value.customTheme, 'dark'),
          },
        })
      )
    }
    writeAppearanceCookie(cookieValue(value, userId))
  } catch (error) {
    if (process.env.NODE_ENV === 'development') {
      console.warn('[appearance] Local appearance preference could not be saved.', error)
    }
  }
}

function applySnapshot(value: AppearanceSnapshot, persistLocally = true): void {
  publish(value)
  applyToDom(value)
  themeAdapter?.(value.theme)
  if (persistLocally) writeLocalMirror(value, activeUserId)
}

function activateIdentity(userId: string | null): boolean {
  if (activeUserId === userId) return false
  activeUserId = userId
  identityVersion += 1
  hydratedUserId = null
  hydrationPromise = null
  additionalPreferences = {}
  preHydrationPatch = {}
  writeSequence += 1
  stateGeneration += 1
  snapshot = readLocalMirror(userId, DEFAULT_SNAPSHOT)
  confirmedSnapshot = snapshot
  return true
}

function readLocalMirror(
  userId: string | null,
  fallback: AppearanceSnapshot = DEFAULT_SNAPSHOT
): AppearanceSnapshot {
  if (typeof window === 'undefined') return fallback
  let local: unknown = undefined
  let custom: unknown = undefined
  try {
    const key = appearanceStorageKey(userId)
    const raw = window.localStorage.getItem(key)
    if (raw) {
      local = JSON.parse(raw)
    } else if (!userId) {
      const legacy = window.localStorage.getItem(LEGACY_LOCAL_APPEARANCE_KEY)
      if (legacy) {
        const legacyValue: unknown = JSON.parse(legacy)
        local = {
          ...(isRecord(legacyValue) ? legacyValue : {}),
          theme:
            isRecord(legacyValue) && legacyValue.theme !== undefined
              ? legacyValue.theme
              : (window.localStorage.getItem('theme') ?? fallback.theme),
        }
      }
    }
    const customRaw = window.localStorage.getItem(customThemeStorageKey(userId))
    const customDocument = customRaw ? JSON.parse(customRaw) : undefined
    custom = isRecord(customDocument)
      ? customDocument.customTheme
      : isRecord(local)
        ? local.customTheme
        : undefined
  } catch (error) {
    if (process.env.NODE_ENV === 'development') {
      console.warn('[appearance] Local appearance preference could not be read.', error)
    }
  }
  const value = normalizeSnapshot(
    { ...(isRecord(local) ? local : {}), customTheme: custom },
    fallback
  )
  if (!userId && local && !window.localStorage.getItem(GUEST_APPEARANCE_KEY)) {
    writeLocalMirror(value, null)
  }
  return value
}

function readInitialMirror(): AppearanceSnapshot {
  const cookie = readAppearanceCookie()
  if (!cookie) return readLocalMirror(null, DEFAULT_SNAPSHOT)
  const local = readLocalMirror(cookie.u, DEFAULT_SNAPSHOT)
  return normalizeSnapshot(
    {
      ...local,
      theme: cookie.m,
      themePreset: cookie.p,
      density: cookie.d,
      contrastMode: cookie.c,
      textScale: cookie.t,
      readingSpacing: cookie.r,
      reducedMotion: cookie.x,
    },
    DEFAULT_SNAPSHOT
  )
}

function snapshotFromDatabase(payload: unknown): {
  value: AppearanceSnapshot
  additional: Record<string, unknown>
} {
  const data = isRecord(payload) ? payload : {}
  const additional = isRecord(data.additional_preferences) ? data.additional_preferences : {}
  const storedA11y = isRecord(additional[ADDITIONAL_PREFERENCES_KEY])
    ? additional[ADDITIONAL_PREFERENCES_KEY]
    : {}

  return {
    value: normalizeSnapshot(
      {
        theme: data.theme,
        density: data.density,
        ...storedA11y,
      },
      DEFAULT_SNAPSHOT
    ),
    additional,
  }
}

function hydrateIdentityFromPreferences(
  userId: string,
  preferences: UserPreferencesDocument,
  applyDatabaseIfCurrent = true
): void {
  activateIdentity(userId)
  if (hydratedUserId === userId) return

  const database = snapshotFromDatabase(preferences)
  additionalPreferences = database.additional
  hydratedUserId = userId
  confirmedSnapshot = database.value
  if (applyDatabaseIfCurrent) {
    applySnapshot(database.value)
  }
}

async function ensureIdentityHydrated(
  userId: string,
  applyDatabaseIfCurrent = true
): Promise<HydrationResult> {
  activateIdentity(userId)
  if (hydratedUserId === userId) return 'ready'
  if (hydrationPromise) return hydrationPromise

  const requestUserId = userId
  const requestIdentityVersion = identityVersion
  const requestGeneration = stateGeneration
  const pending = (async () => {
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/preferences`, {
        cache: 'no-store',
      })
      if (response.status === 401 && activeUserId === requestUserId) return 'auth-transition'
      if (!response.ok || activeUserId !== requestUserId) return 'failed'
      const payload = await response.json()
      if (activeUserId !== requestUserId) return 'failed'
      const database = snapshotFromDatabase(payload?.data)
      additionalPreferences = database.additional
      hydratedUserId = requestUserId
      confirmedSnapshot = database.value
      if (applyDatabaseIfCurrent && stateGeneration === requestGeneration) {
        applySnapshot(database.value)
      }
      return 'ready'
    } catch (error) {
      if (process.env.NODE_ENV === 'development') {
        console.warn('[appearance] Preference synchronization failed.', error)
      }
      return 'failed'
    } finally {
      if (activeUserId === requestUserId && identityVersion === requestIdentityVersion) {
        hydrationPromise = null
      }
    }
  })()
  hydrationPromise = pending
  return pending
}

function persistenceBody(value: AppearanceSnapshot): Record<string, unknown> {
  const currentAppearance = isRecord(additionalPreferences[ADDITIONAL_PREFERENCES_KEY])
    ? additionalPreferences[ADDITIONAL_PREFERENCES_KEY]
    : {}
  const nextAdditionalPreferences = {
    ...additionalPreferences,
    [ADDITIONAL_PREFERENCES_KEY]: {
      ...currentAppearance,
      themePreset: value.themePreset,
      contrastMode: value.contrastMode,
      textScale: value.textScale,
      readingSpacing: value.readingSpacing,
      reducedMotion: value.reducedMotion,
      customTheme: value.customTheme,
    },
  }

  return {
    theme: value.theme,
    density: value.density,
    additional_preferences: nextAdditionalPreferences,
  }
}

export function useAppearancePreferences(): AppearanceSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_SNAPSHOT)
}

/**
 * The single optimistic appearance write path used by every appearance control.
 * Every request carries the complete appearance snapshot. Writes are serialized and
 * stale queued writes are coalesced so server commit order also remains latest-wins.
 */
export async function updateAppearancePreferences(
  patch: AppearancePatch,
  userId: string | null
): Promise<AppearanceWriteResult> {
  activateIdentity(userId)
  if (userId && hydratedUserId !== userId) {
    preHydrationPatch = { ...preHydrationPatch, ...patch }
  }
  const next = normalizeSnapshot({ ...snapshot, ...patch }, snapshot)
  const sequence = ++writeSequence
  stateGeneration += 1
  applySnapshot(next)

  if (!userId) {
    confirmedSnapshot = next
    return { status: 'local', value: next }
  }

  pendingWriteCount += 1
  const task = writeTail.then(async (): Promise<AppearanceWriteResult> => {
    if (sequence !== writeSequence || activeUserId !== userId) {
      return { status: 'superseded', value: snapshot }
    }

    const hydration = await ensureIdentityHydrated(userId, false)
    if (sequence !== writeSequence || activeUserId !== userId) {
      return { status: 'superseded', value: snapshot }
    }
    if (hydration === 'auth-transition') {
      confirmedSnapshot = snapshot
      preHydrationPatch = {}
      return { status: 'auth-transition', value: snapshot }
    }
    if (hydration === 'failed') {
      preHydrationPatch = {}
      applySnapshot(confirmedSnapshot)
      return { status: 'rolled-back', value: confirmedSnapshot }
    }

    const valueToPersist =
      Object.keys(preHydrationPatch).length > 0
        ? normalizeSnapshot({ ...confirmedSnapshot, ...preHydrationPatch }, confirmedSnapshot)
        : next
    preHydrationPatch = {}
    applySnapshot(valueToPersist)

    try {
      const body = persistenceBody(valueToPersist)
      const response = await authFetch(`${getApiBaseUrl()}/api/user/preferences`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      })

      if (sequence !== writeSequence || activeUserId !== userId) {
        return { status: 'superseded', value: snapshot }
      }
      if (response.ok) {
        const payload = await response.json().catch(() => null)
        if (sequence !== writeSequence || activeUserId !== userId) {
          return { status: 'superseded', value: snapshot }
        }
        const returnedPreferences =
          isRecord(payload) && isRecord(payload.data) ? payload.data : null
        if (returnedPreferences && isRecord(returnedPreferences.additional_preferences)) {
          additionalPreferences = returnedPreferences.additional_preferences
        } else {
          additionalPreferences = body.additional_preferences as Record<string, unknown>
        }
        writePreferencesQueryCache?.(userId, returnedPreferences ?? body)
        confirmedSnapshot = valueToPersist
        applySnapshot(valueToPersist)
        return { status: 'saved', value: valueToPersist }
      }

      if (response.status === 401) {
        confirmedSnapshot = valueToPersist
        return { status: 'auth-transition', value: valueToPersist }
      }

      applySnapshot(confirmedSnapshot)
      return { status: 'rolled-back', value: confirmedSnapshot }
    } catch {
      if (sequence !== writeSequence || activeUserId !== userId) {
        return { status: 'superseded', value: snapshot }
      }
      applySnapshot(confirmedSnapshot)
      return { status: 'rolled-back', value: confirmedSnapshot }
    }
  })
  writeTail = task.finally(() => {
    pendingWriteCount -= 1
  })
  return task
}

/**
 * Queues the account page's broader preferences save behind appearance writes and
 * injects the current canonical appearance document. This prevents the legacy profile
 * save from racing or replacing a newer quick-access appearance choice.
 */
export async function updatePreferencesWithCanonicalAppearance(
  input: Record<string, unknown>,
  userId: string | null
): Promise<Response> {
  if (!userId) return new Response(null, { status: 401 })
  activateIdentity(userId)
  const requestIdentityVersion = identityVersion
  pendingWriteCount += 1

  const task = writeTail.then(async () => {
    if (activeUserId !== userId || identityVersion !== requestIdentityVersion) {
      return new Response(null, { status: 409 })
    }
    const hydration = await ensureIdentityHydrated(userId, false)
    if (activeUserId !== userId || identityVersion !== requestIdentityVersion) {
      return new Response(null, { status: 409 })
    }
    if (hydration === 'auth-transition') return new Response(null, { status: 401 })
    if (hydration === 'failed') return new Response(null, { status: 503 })

    const canonicalBody = persistenceBody(confirmedSnapshot)
    const canonicalAdditional = canonicalBody.additional_preferences as Record<string, unknown>
    const inputAdditional = isRecord(input.additional_preferences)
      ? input.additional_preferences
      : {}
    const body = {
      ...input,
      theme: confirmedSnapshot.theme,
      density: confirmedSnapshot.density,
      additional_preferences: {
        ...canonicalAdditional,
        ...inputAdditional,
        [ADDITIONAL_PREFERENCES_KEY]: canonicalAdditional[ADDITIONAL_PREFERENCES_KEY],
      },
    }
    const response = await authFetch(`${getApiBaseUrl()}/api/user/preferences`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    })

    if (response.ok && activeUserId === userId && identityVersion === requestIdentityVersion) {
      const payload = await response
        .clone()
        .json()
        .catch(() => null)
      if (
        isRecord(payload) &&
        isRecord(payload.data) &&
        isRecord(payload.data.additional_preferences)
      ) {
        additionalPreferences = payload.data.additional_preferences
      } else {
        additionalPreferences = body.additional_preferences
      }
      writePreferencesQueryCache?.(
        userId,
        isRecord(payload) && isRecord(payload.data) ? payload.data : body
      )
    }
    return response
  })
  writeTail = task.finally(() => {
    pendingWriteCount -= 1
  })
  return task
}

/** Test-only reset for the module store; production code must never call this. */
export function resetAppearanceStoreForTests(): void {
  writeSequence += 1
  stateGeneration = 0
  activeUserId = null
  identityVersion += 1
  hydratedUserId = null
  hydrationPromise = null
  writeTail = Promise.resolve()
  pendingWriteCount = 0
  preHydrationPatch = {}
  writePreferencesQueryCache = null
  additionalPreferences = {}
  themeAdapter = null
  if (typeof document !== 'undefined') {
    appliedCustomVariables.forEach((property) =>
      document.documentElement.style.removeProperty(property)
    )
  }
  appliedCustomVariables.clear()
  snapshot = DEFAULT_SNAPSHOT
  confirmedSnapshot = DEFAULT_SNAPSHOT
  listeners.forEach((listener) => listener())
}

export function AppearanceSynchronizer() {
  const { user, loading } = useAuth()
  const { resolvedTheme, theme, setTheme } = useTheme()
  const skippedInitialThemeSync = useRef(false)
  const queryClient = useQueryClient()
  const preferencesQuery = useUserPreferencesQuery(user?.id ?? null, !loading)

  useEffect(() => {
    const writer = (userId: string, patch: UserPreferencesDocument) => {
      queryClient.setQueryData<UserPreferencesDocument>(
        userPreferencesQueryKeys.subject(userId),
        (current) => ({ ...(current ?? {}), ...patch })
      )
    }
    writePreferencesQueryCache = writer
    return () => {
      if (writePreferencesQueryCache === writer) writePreferencesQueryCache = null
    }
  }, [queryClient])

  useLayoutEffect(() => {
    themeAdapter = (preference) => setTheme(preference)
    const local = readInitialMirror()
    applySnapshot(local, false)

    return () => {
      themeAdapter = null
    }
  }, [setTheme])

  useEffect(() => {
    if (theme !== 'light' && theme !== 'dark' && theme !== 'system') return
    if (!skippedInitialThemeSync.current) {
      skippedInitialThemeSync.current = true
      return
    }
    if (pendingWriteCount > 0) return
    const next = normalizeSnapshot({ ...snapshot, theme }, snapshot)
    if (next.theme !== snapshot.theme) {
      publish(next)
      if (pendingWriteCount === 0) {
        confirmedSnapshot = { ...confirmedSnapshot, theme: next.theme }
        writeLocalMirror(next, activeUserId)
      }
    }
  }, [theme])

  useEffect(() => {
    if (resolvedTheme !== 'light' && resolvedTheme !== 'dark') return
    applyToDom(snapshot, resolvedTheme)
  }, [resolvedTheme])

  useEffect(() => {
    const synchronizeAcrossTabs = (event: StorageEvent) => {
      const currentAppearanceKey = appearanceStorageKey(activeUserId)
      const currentCustomThemeKey = customThemeStorageKey(activeUserId)
      if (
        (event.key !== currentAppearanceKey && event.key !== currentCustomThemeKey) ||
        pendingWriteCount > 0
      ) {
        return
      }
      const next = readLocalMirror(activeUserId, confirmedSnapshot)
      applySnapshot(next, false)
      confirmedSnapshot = next
    }
    window.addEventListener('storage', synchronizeAcrossTabs)
    return () => window.removeEventListener('storage', synchronizeAcrossTabs)
  }, [])

  useEffect(() => {
    if (loading) return
    if (!user) {
      if (activateIdentity(null)) applySnapshot(snapshot)
      return
    }
    const identityChanged = activateIdentity(user.id)
    if (identityChanged) applySnapshot(snapshot)
    if (preferencesQuery.data) {
      hydrateIdentityFromPreferences(user.id, preferencesQuery.data)
    }
  }, [loading, preferencesQuery.data, user])

  useEffect(() => {
    if (!preferencesQuery.error || process.env.NODE_ENV !== 'development') return
    console.warn('[appearance] Preference synchronization failed.', preferencesQuery.error)
  }, [preferencesQuery.error])

  return null
}
