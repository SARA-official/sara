'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import { Combobox, useToast, type ComboboxOption } from '@/design-system'
import { updatePreferencesWithCanonicalAppearance } from '@/design-system/providers/AppearanceSynchronizer'
import {
  clearTimezoneCookie,
  readDeviceTimezone,
  readTimezoneCookie,
  writeTimezoneCookie,
} from '@/lib/locale-cookie'
import { useAuth } from '@/lib/supabase/auth-context'
import { isValidTimeZone } from './config'
import {
  buildTimeZoneChoices,
  DEVICE_TIME_ZONE_VALUE,
  formatTimeZoneOffset,
} from './timezone-options'
import { timezonePreferencePatch } from './timezone-preference'
import styles from './TimezoneSwitcher.module.css'

export interface TimezoneSwitcherProps {
  /**
   * The stored account override. `null` means "follow this device". Omit to let the switcher read
   * the current override from the timezone cookie.
   */
  value?: string | null
  onTimezoneChange?: (timeZone: string | null) => void
}

const DESCRIPTION_ID = 'interface-timezone-description'
const CURRENT_ID = 'interface-timezone-current'

/**
 * Account-level display timezone. UI-002: the IANA set is high-cardinality, so this is a searchable
 * combobox rather than a dropdown.
 *
 * The zone list and the device timezone are only resolved after mount. Both differ between the
 * server render and the browser, so resolving them during render would desynchronise hydration.
 */
export function TimezoneSwitcher({ value, onTimezoneChange }: TimezoneSwitcherProps) {
  const { user } = useAuth()
  const router = useRouter()
  const t = useTranslations('settings.interfaceTimezone')
  const { toast } = useToast()
  const [pending, setPending] = useState(false)
  const [now, setNow] = useState<Date | null>(null)
  const [deviceTimeZone, setDeviceTimeZone] = useState<string | null>(null)
  const [cookieTimeZone, setCookieTimeZone] = useState<string | null>(null)

  useEffect(() => {
    setNow(new Date())
    setDeviceTimeZone(readDeviceTimezone())
    setCookieTimeZone(readTimezoneCookie())
  }, [])

  const override = value !== undefined ? value : cookieTimeZone
  const selectedValue = override && isValidTimeZone(override) ? override : DEVICE_TIME_ZONE_VALUE
  const mounted = now !== null && deviceTimeZone !== null
  const effectiveTimeZone = override ?? deviceTimeZone

  const options = useMemo<ComboboxOption[]>(() => {
    if (!now || !deviceTimeZone) return []

    const deviceOption: ComboboxOption = {
      value: DEVICE_TIME_ZONE_VALUE,
      label: t('deviceOption'),
      description: t('deviceDescription', {
        timeZone: deviceTimeZone,
        offset: formatTimeZoneOffset(deviceTimeZone, now),
      }),
      searchText: `${deviceTimeZone} ${t('deviceOption')}`,
    }

    return [
      deviceOption,
      ...buildTimeZoneChoices(now).map((choice) => ({
        value: choice.value,
        label: choice.value,
        description: `${choice.region} · ${choice.offset}`,
        searchText: choice.searchText,
      })),
    ]
  }, [deviceTimeZone, now, t])

  let currentText: string | null = null
  if (now !== null && effectiveTimeZone !== null) {
    const values = {
      timeZone: effectiveTimeZone,
      offset: formatTimeZoneOffset(effectiveTimeZone, now),
    }
    currentText = override ? t('current', values) : t('currentDevice', values)
  }

  const applyLocally = (next: string | null) => {
    if (next) writeTimezoneCookie(next)
    else clearTimezoneCookie()
    setCookieTimeZone(next)
    onTimezoneChange?.(next)
  }

  const changeTimezone = async (candidate: string | null) => {
    if (pending) return
    const next =
      candidate === DEVICE_TIME_ZONE_VALUE || candidate === null
        ? null
        : isValidTimeZone(candidate)
          ? candidate
          : undefined
    if (next === undefined) return
    if (next === override) return

    const previous = readTimezoneCookie()
    applyLocally(next)

    if (!user) {
      router.refresh()
      return
    }

    setPending(true)
    try {
      const response = await updatePreferencesWithCanonicalAppearance(
        { additional_preferences: timezonePreferencePatch(next) },
        user.id
      )

      if (response.ok || response.status === 401) {
        router.refresh()
        return
      }

      applyLocally(previous)
      toast({
        variant: 'destructive',
        title: t('saveErrorTitle'),
        description: t('saveErrorDescription'),
      })
    } catch {
      applyLocally(previous)
      toast({
        variant: 'destructive',
        title: t('saveErrorTitle'),
        description: t('saveErrorDescription'),
      })
    } finally {
      setPending(false)
    }
  }

  return (
    <div className={styles.root}>
      <p className={styles.label}>{t('label')}</p>
      <p id={DESCRIPTION_ID} className={styles.hint}>
        {t('description')}
      </p>
      <Combobox
        aria-describedby={currentText ? `${DESCRIPTION_ID} ${CURRENT_ID}` : DESCRIPTION_ID}
        data-testid="interface-timezone"
        disabled={pending}
        emptyMessage={t('emptyMessage')}
        label={t('label')}
        loading={!mounted}
        onValueChange={(next) => void changeTimezone(next)}
        options={options}
        placeholder={t('placeholder')}
        searchLabel={t('searchLabel')}
        searchPlaceholder={t('searchPlaceholder')}
        value={selectedValue}
      />
      {currentText ? (
        <p id={CURRENT_ID} className={styles.hint}>
          {currentText}
        </p>
      ) : null}
    </div>
  )
}
