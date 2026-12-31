'use client'

import * as React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { User } from '@supabase/supabase-js'

import { getApiBaseUrl } from './api-config'
import { authFetch } from './auth-utils'
import { getTenantId } from './supabase/auth-context'

/** The authoritative `GET /api/user/profile` row consumed by browser surfaces. */
export interface CurrentUserProfile {
  first_name?: unknown
  last_name?: unknown
  display_name?: unknown
  full_name?: unknown
  email?: unknown
  avatar_url?: unknown
  paragraph_spacing?: unknown
}

export interface CurrentUserIdentity {
  id?: string | null
  user_metadata?: Record<string, unknown>
  app_metadata?: Record<string, unknown>
  raw_user_meta_data?: Record<string, unknown>
  raw_app_meta_data?: Record<string, unknown>
}

export interface CurrentUserProfileQuerySubject {
  tenantId: string
  userId: string
}

const CURRENT_USER_PROFILE_CHANGED_EVENT = 'sara:current-user-profile-changed'
export const CURRENT_USER_PROFILE_CACHE_GC_MS = 30 * 60 * 1000

export const currentUserProfileQueryKeys = {
  all: ['current-user-profile'] as const,
  subject: ({ tenantId, userId }: CurrentUserProfileQuerySubject) =>
    ['current-user-profile', 'tenant', tenantId, 'user', userId] as const,
}

/** The shell-owned current-user profile row. No consumer starts a second profile fetch. */
export const CurrentUserProfileContext = React.createContext<CurrentUserProfile | null>(null)

/** Publishes a successful self-profile write to the shell's single profile owner. */
export function publishCurrentUserProfile(profile: CurrentUserProfile): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<CurrentUserProfile>(CURRENT_USER_PROFILE_CHANGED_EVENT, { detail: profile })
  )
}

/** Subscribes the shell profile owner to successful self-profile writes. */
export function subscribeToCurrentUserProfile(
  onChange: (profile: CurrentUserProfile) => void
): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handleChange = (event: Event) => {
    if (event instanceof CustomEvent && event.detail && typeof event.detail === 'object') {
      onChange(event.detail as CurrentUserProfile)
    }
  }
  window.addEventListener(CURRENT_USER_PROFILE_CHANGED_EVENT, handleChange)
  return () => window.removeEventListener(CURRENT_USER_PROFILE_CHANGED_EVENT, handleChange)
}

function trimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null
}

function parseCurrentUserProfile(payload: unknown): CurrentUserProfile | null {
  if (typeof payload !== 'object' || payload === null) return null
  const data = (payload as { data?: unknown }).data
  return typeof data === 'object' && data !== null ? (data as CurrentUserProfile) : null
}

async function getCurrentUserProfile(): Promise<CurrentUserProfile | null> {
  const response = await authFetch(`${getApiBaseUrl()}/api/user/profile`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Failed to fetch current-user profile (${response.status})`)
  return parseCurrentUserProfile(await response.json())
}

export function getCurrentUserProfileQuerySubject(
  user: CurrentUserIdentity | null | undefined
): CurrentUserProfileQuerySubject | null {
  const userId = trimmed(user?.id)
  if (!userId) return null
  try {
    return { tenantId: getTenantId(user as User), userId }
  } catch {
    return null
  }
}

/**
 * Resolves only Core's authenticated, versioned current-user avatar proxy.
 *
 * Storage URLs, external URLs, another user's proxy, unversioned paths, and malformed cache keys
 * fail closed to `null`.
 */
export function resolveCurrentUserAvatarUrl(
  profile: CurrentUserProfile | null | undefined,
  user: CurrentUserIdentity | null | undefined
): string | null {
  const userId = trimmed(user?.id)
  const candidate = trimmed(profile?.avatar_url)
  if (!userId || !candidate || !candidate.startsWith('/')) return null

  const expectedPath = `/avatar/user/${encodeURIComponent(userId)}`
  try {
    const parsed = new URL(candidate, 'https://sara.invalid')
    const versions = parsed.searchParams.getAll('v')
    if (
      parsed.origin !== 'https://sara.invalid' ||
      parsed.pathname !== expectedPath ||
      parsed.hash ||
      versions.length !== 1 ||
      !/^\d+$/u.test(versions[0] ?? '') ||
      [...parsed.searchParams.keys()].some((key) => key !== 'v')
    ) {
      return null
    }
    return `${parsed.pathname}?v=${versions[0]}`
  } catch {
    return null
  }
}

const readyAvatarKeys = new Set<string>()
const pendingAvatarDecodes = new Map<string, Promise<boolean>>()
const avatarReadyListeners = new Map<string, Set<() => void>>()

function avatarReadyKey(subject: CurrentUserProfileQuerySubject, avatarUrl: string): string {
  return `${subject.tenantId}\u0000${subject.userId}\u0000${avatarUrl}`
}

function markAvatarReady(key: string): void {
  readyAvatarKeys.add(key)
  avatarReadyListeners.get(key)?.forEach((listener) => listener())
}

function subscribeToAvatarReady(key: string | null, listener: () => void): () => void {
  if (!key) return () => undefined
  const listeners = avatarReadyListeners.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  avatarReadyListeners.set(key, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) avatarReadyListeners.delete(key)
  }
}

/** Starts at most one browser decode for an exact tenant/user/version tuple. */
function predecodeCurrentUserAvatar(
  subject: CurrentUserProfileQuerySubject,
  avatarUrl: string
): Promise<boolean> {
  const key = avatarReadyKey(subject, avatarUrl)
  if (readyAvatarKeys.has(key)) return Promise.resolve(true)

  const pending = pendingAvatarDecodes.get(key)
  if (pending) return pending
  if (typeof window === 'undefined' || typeof window.Image !== 'function') {
    return Promise.resolve(false)
  }

  const image = new window.Image()
  image.decoding = 'async'

  let decode: Promise<unknown>
  try {
    if (typeof image.decode === 'function') {
      image.src = avatarUrl
      decode = image.decode()
    } else {
      decode = new Promise<void>((resolve, reject) => {
        image.onload = () => resolve()
        image.onerror = () => reject(new Error('current-user-avatar-load-failed'))
        image.src = avatarUrl
      })
    }
  } catch (error) {
    decode = Promise.reject(error)
  }

  const attempt = decode.then(
    () => {
      markAvatarReady(key)
      return true
    },
    () => false
  )
  pendingAvatarDecodes.set(key, attempt)
  void attempt.finally(() => {
    if (pendingAvatarDecodes.get(key) === attempt) pendingAvatarDecodes.delete(key)
  })
  return attempt
}

/**
 * The one retained browser read of the authenticated profile row.
 *
 * Its key carries both tenant and user authority. Successful account writes update only the active
 * subject entry, and a newly versioned own-avatar URL begins decoding as soon as this row arrives.
 */
export function useCurrentUserProfileQuery(user: User | null | undefined) {
  const queryClient = useQueryClient()
  const subject = getCurrentUserProfileQuerySubject(user)
  const tenantId = subject?.tenantId ?? null
  const userId = subject?.userId ?? null
  const queryKey = subject
    ? currentUserProfileQueryKeys.subject(subject)
    : [...currentUserProfileQueryKeys.all, 'inactive']
  const query = useQuery({
    queryKey,
    queryFn: getCurrentUserProfile,
    enabled: Boolean(subject),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: CURRENT_USER_PROFILE_CACHE_GC_MS,
    retry: false,
  })

  React.useEffect(() => {
    if (!tenantId || !userId) return
    return subscribeToCurrentUserProfile((profile) => {
      queryClient.setQueryData(currentUserProfileQueryKeys.subject({ tenantId, userId }), profile)
    })
  }, [queryClient, tenantId, userId])

  const avatarUrl = resolveCurrentUserAvatarUrl(query.data, user)
  React.useEffect(() => {
    if (!tenantId || !userId || !avatarUrl) return
    void predecodeCurrentUserAvatar({ tenantId, userId }, avatarUrl)
  }, [avatarUrl, tenantId, userId])

  return query
}

/**
 * The authenticated user's canonical protected avatar URL once its exact version has decoded.
 * Cold loads keep the consumer's named/initial fallback; retained warm navigation returns at once.
 */
export function useCurrentUserAvatarUrl(
  user: CurrentUserIdentity | null | undefined
): string | null {
  const profile = React.useContext(CurrentUserProfileContext)
  const subject = getCurrentUserProfileQuerySubject(user)
  const avatarUrl = resolveCurrentUserAvatarUrl(profile, user)
  const readyKey = subject && avatarUrl ? avatarReadyKey(subject, avatarUrl) : null

  const subscribe = React.useCallback(
    (listener: () => void) => subscribeToAvatarReady(readyKey, listener),
    [readyKey]
  )
  const getSnapshot = React.useCallback(
    () => (readyKey && readyAvatarKeys.has(readyKey) ? avatarUrl : null),
    [avatarUrl, readyKey]
  )
  const decodedUrl = React.useSyncExternalStore(subscribe, getSnapshot, () => null)

  React.useEffect(() => {
    if (!subject || !avatarUrl) return
    void predecodeCurrentUserAvatar(subject, avatarUrl)
  }, [avatarUrl, subject?.tenantId, subject?.userId])

  return decodedUrl
}
