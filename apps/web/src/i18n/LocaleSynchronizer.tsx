'use client'

import { useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { isUiLocale, type UiLocale } from './config'
import { readTimezonePreference } from './timezone-preference'
import {
  clearTimezoneCookie,
  readLocaleCookie,
  readTimezoneCookie,
  writeLocaleCookie,
  writeTimezoneCookie,
} from '@/lib/locale-cookie'
import { useAuth } from '@/lib/supabase/auth-context'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'

export function LocaleSynchronizer() {
  const { user, loading } = useAuth()
  const router = useRouter()
  const preferencesQuery = useUserPreferencesQuery(user?.id ?? null, !loading)
  const synchronizedValue = useRef<{
    userId: string
    locale: UiLocale | null
    timeZone: string | null
  } | null>(null)
  useEffect(() => {
    if (loading) return
    if (!user) {
      synchronizedValue.current = null
      return
    }
    const requestUserId = user.id
    const preferences = preferencesQuery.data
    if (!preferences) return

    const databaseLocale = isUiLocale(preferences.ui_locale) ? preferences.ui_locale : null
    // Absent means the account carries no timezone override, so the device stays authoritative.
    const databaseTimeZone = readTimezonePreference(preferences.additional_preferences)

    const localeApplies = databaseLocale !== null && readLocaleCookie() !== databaseLocale
    const timeZoneApplies = readTimezoneCookie() !== databaseTimeZone
    const alreadySynchronized =
      synchronizedValue.current?.userId === requestUserId &&
      synchronizedValue.current.locale === databaseLocale &&
      synchronizedValue.current.timeZone === databaseTimeZone

    synchronizedValue.current = {
      userId: requestUserId,
      locale: databaseLocale,
      timeZone: databaseTimeZone,
    }

    if (!localeApplies && !timeZoneApplies) return
    if (alreadySynchronized) return

    if (localeApplies && databaseLocale) writeLocaleCookie(databaseLocale)
    if (timeZoneApplies) {
      if (databaseTimeZone) writeTimezoneCookie(databaseTimeZone)
      else clearTimezoneCookie()
    }
    router.refresh()
  }, [loading, preferencesQuery.data, router, user])

  useEffect(() => {
    if (!preferencesQuery.error || process.env.NODE_ENV !== 'development') return
    console.warn('[i18n] Locale preference synchronization failed.', preferencesQuery.error)
  }, [preferencesQuery.error])

  return null
}
