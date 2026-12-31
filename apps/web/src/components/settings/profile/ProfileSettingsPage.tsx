'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import {
  Avatar,
  Button,
  Combobox,
  Field,
  Input,
  SaraIcon,
  Skeleton,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  useToast,
  type ComboboxOption,
  type IconName,
} from '@/design-system'
import {
  updatePreferencesWithCanonicalAppearance,
  useAppearancePreferences,
} from '@/design-system/providers/AppearanceSynchronizer'
import { getBuiltInThemePreset } from '@/design-system/themes/tokens'
import { isUiLocale, isValidTimeZone, type UiLocale } from '@/i18n/config'
import { buildTimeZoneChoices, formatTimeZoneOffset } from '@/i18n/timezone-options'
import { readTimezonePreference, timezonePreferencePatch } from '@/i18n/timezone-preference'
import { getApiBaseUrl } from '@/lib/api-config'
import {
  getAutomationHolidayRegions,
  getAutomationHolidayPreview,
  type HolidayRegionList,
  type HolidayPreview,
} from '@/lib/api/automations'
import { getAuthHeaders } from '@/lib/auth-utils'
import { publishCurrentUserProfile, resolveCurrentUserAvatarUrl } from '@/lib/current-user-profile'
import {
  clearTimezoneCookie,
  readDeviceTimezone,
  readLocaleCookie,
  writeLocaleCookie,
  writeTimezoneCookie,
} from '@/lib/locale-cookie'
import { useAuth } from '@/lib/supabase/auth-context'

import {
  BlockRow,
  ChipsField,
  InlineRow,
  PairList,
  RowValue,
  SettingsGroup,
  SegmentedControl,
  SelectControl,
  type SelectOption,
} from '../shared/SettingsControls'
import {
  SettingsNotice,
  SettingsPageFrame,
  useSettingsVisibility,
} from '../shared/SettingsPageFrame'
import {
  AUTOSAVE_DELAY_MS,
  saveWithRetry,
  useFlushOnPageExit,
  useSaveToasts,
  useUnsavedRows,
} from '../shared/settings-save'
import { DayTimeRange, describeWeekdays } from '../shared/SettingsSchedule'
import styles from './ProfileSettingsPage.module.css'
import {
  buildPreferencesPatch,
  buildProfileForm,
  buildProfilePatch,
  readProfileBag,
  saveScopesFor,
  SPENDING_CURRENCIES,
  type ProfileForm,
  type ProfileFormKey,
  type ProfileSaveScope,
} from './profile-data'

const TABS = [
  { id: 'identity', icon: 'navigation.profile' },
  { id: 'language', icon: 'field.website' },
  { id: 'sara', icon: 'entity.employee' },
  { id: 'about', icon: 'navigation.knowledge' },
  { id: 'public', icon: 'action.mention' },
  { id: 'preferences', icon: 'action.display' },
] as const satisfies readonly { id: string; icon: IconName }[]
type TabId = (typeof TABS)[number]['id']

const MAIN_LANGUAGES = ['de', 'en', 'es', 'fr', 'it'] as const
const GENDERS = ['female', 'male', 'non-binary'] as const
const COMMUNICATION_STYLES = [
  'direct_analytical',
  'friendly_supportive',
  'brief_bullets',
  'detailed_reasoning',
] as const
/** Styles older versions of this page could store; shown only while still stored. */
const FORMER_COMMUNICATION_STYLES = ['formal_precise'] as const
const AUTONOMY_LEVELS = ['manual', 'supervised', 'auto'] as const
const FORMER_AUTONOMY_LEVELS = ['semi'] as const
const RISK_LEVELS = ['low', 'medium', 'high'] as const
const WEEK_START_DAYS = ['monday', 'sunday', 'saturday'] as const

const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const AVATAR_MAX_BYTES = 5 * 1024 * 1024

type LoadState = 'loading' | 'ready' | 'error'

/**
 * The label of the row each form field sits in — what a save toast calls the field, and the label
 * a row is found by when it has to be marked as unsaved. Several fields can share one row.
 */
const FIELD_LABEL_KEYS = {
  full_name: 'identity.fullName.label',
  first_name: 'identity.name.label',
  last_name: 'identity.name.label',
  title_before: 'identity.name.label',
  title_after: 'identity.name.label',
  display_name: 'identity.displayName.label',
  gender: 'identity.gender.label',
  birthday: 'identity.birthday.label',
  bio: 'identity.about.label',
  language: 'language.main.label',
  secondary_languages: 'language.other.label',
  timezone: 'language.home.label',
  base_communication_tone: 'sara.style.label',
  default_signature_template: 'sara.signature.label',
  paragraph_spacing: 'sara.paragraphSpacing.label',
  global_ai_autonomy_preference: 'sara.autonomy.label',
  max_ai_financial_approval_limit: 'sara.limit.label',
  max_ai_financial_approval_currency: 'sara.limit.label',
  personal_risk_tolerance: 'sara.risk.label',
  holidays: 'sara.holidays.label',
  working_days: 'sara.hours.label',
  working_from: 'sara.hours.label',
  working_to: 'sara.hours.label',
  core_competencies: 'about.competencies.label',
  personal_values: 'about.values.label',
  key_achievements: 'about.achievements.label',
  personal_mission_statement: 'about.mission.label',
  long_term_vision: 'about.vision.label',
  other_sources: 'about.sources.label',
  public_bio_short: 'public.short.label',
  public_bio_long: 'public.long.label',
  personal_website: 'public.website.label',
  linkedin_profile_url: 'public.linkedin.label',
  other_links: 'public.other.label',
  education_entries: 'public.education.label',
  public_speaking_media_presence: 'public.appearances.label',
  auto_archive_completed_tasks: 'preferences.archive.label',
  show_weekends: 'preferences.weekends.label',
  week_start_day: 'preferences.weekStart.label',
  task_reminder_hours: 'preferences.reminder.label',
} as const satisfies Record<ProfileFormKey, string>

/** Fields chosen from a list. A choice is complete when it is made, so it is saved at once. */
const CHOICE_KEYS: ReadonlySet<ProfileFormKey> = new Set<ProfileFormKey>([
  'gender',
  'language',
  'timezone',
  'base_communication_tone',
  'paragraph_spacing',
  'global_ai_autonomy_preference',
  'personal_risk_tolerance',
  'max_ai_financial_approval_currency',
  'week_start_day',
  'holidays',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The profile write. `keepalive` lets the request finish when the page that started it is closed
 * or navigated away from in the same instant.
 */
function patchProfile(
  snapshot: ProfileForm,
  headers: HeadersInit,
  changedKeys: readonly ProfileFormKey[]
): Promise<Response> {
  return fetch(`${getApiBaseUrl()}/api/user/profile`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(buildProfilePatch(snapshot, changedKeys)),
    keepalive: true,
  })
}

/** One offline holiday source; the profile's existing save path owns all writes. */
function ProfileHolidaySettings({
  holidays,
  revision,
  onChange,
}: {
  holidays: ProfileForm['holidays']
  revision: number
  onChange: (regions: string[]) => void
}) {
  const t = useTranslations('settings.profilePage.sara.holidays')
  const locale = useLocale()
  const [countries, setCountries] = useState<HolidayRegionList['countries'] | null>(null)
  const [countriesState, setCountriesState] = useState<LoadState>('loading')
  const [preview, setPreview] = useState<HolidayPreview | null>(null)
  const [previewState, setPreviewState] = useState<LoadState>('loading')
  const [showSkeleton, setShowSkeleton] = useState(false)
  const [showSlowHint, setShowSlowHint] = useState(false)
  const regionKey = holidays === null ? 'derived' : JSON.stringify(holidays.regions)

  useEffect(() => {
    let cancelled = false
    let retry: ReturnType<typeof setTimeout> | undefined
    let retryDelay = 1000
    setCountriesState('loading')
    const load = async () => {
      try {
        const result = await getAutomationHolidayRegions()
        if (cancelled) return
        setCountries(result.countries)
        setCountriesState('ready')
      } catch {
        if (cancelled) return
        setCountriesState('error')
        retry = setTimeout(load, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 10000)
      }
    }
    void load()
    return () => {
      cancelled = true
      clearTimeout(retry)
    }
  }, [locale, revision])

  useEffect(() => {
    let cancelled = false
    let retry: ReturnType<typeof setTimeout> | undefined
    let retryDelay = 1000
    setPreviewState('loading')
    const regions: string[] | undefined =
      regionKey === 'derived' ? undefined : JSON.parse(regionKey)
    const load = async () => {
      try {
        const result = await getAutomationHolidayPreview(regions)
        if (cancelled) return
        setPreview(result)
        setPreviewState('ready')
      } catch {
        if (cancelled) return
        setPreviewState('error')
        retry = setTimeout(load, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 10000)
      }
    }
    void load()
    return () => {
      cancelled = true
      clearTimeout(retry)
    }
  }, [regionKey, revision])

  const pending = countriesState !== 'ready' || previewState !== 'ready'
  useEffect(() => {
    setShowSkeleton(false)
    setShowSlowHint(false)
    if (!pending) return
    const skeletonTimer = setTimeout(() => setShowSkeleton(true), 300)
    const slowTimer = setTimeout(() => setShowSlowHint(true), 5000)
    return () => {
      clearTimeout(skeletonTimer)
      clearTimeout(slowTimer)
    }
  }, [pending])

  // Keep the last successful result visible during refreshes and transient errors.
  const regions = holidays?.regions ?? preview?.regions ?? []
  const countryFor = (code: string) =>
    countries?.find((country) => country.code === code.split('-')[0])
  const regionName = (code: string) => {
    const country = countryFor(code)
    if (!country) return t('unknownCountry')
    if (code === country.code) return country.name
    const region = country.regions.find((region) => region.code === code)
    return `${country.name} · ${region?.name ?? t('unknownRegion')}`
  }
  const setRegions = (values: string[]) => onChange([...new Set(values)])
  const dateLabel = (date: string) =>
    new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(`${date}T12:00:00Z`))

  return (
    <BlockRow label={t('label')} hint={t('hint')}>
      <div className={styles.holidays} aria-busy={pending}>
        {countries === null || (holidays === null && preview === null) ? (
          showSkeleton ? (
            <div aria-hidden="true" className={styles.holidays}>
              {regions.length ? (
                regions.map((code) => (
                  <div key={code} className={styles.region}>
                    <span className={styles.regionName}>
                      <Skeleton size="sm" />
                    </span>
                    <span className={styles.regionSelect}>
                      <Skeleton size="md" />
                    </span>
                  </div>
                ))
              ) : (
                <Skeleton size="sm" className={styles.skeletonLine} />
              )}
              <Skeleton size="md" className={styles.addCountry} />
            </div>
          ) : null
        ) : (
          <>
            <ul className={styles.regions}>
              {regions.map((code, index) => {
                const country = countryFor(code)
                const name = regionName(code)
                return (
                  <li key={code} className={styles.region}>
                    <span className={styles.regionName}>
                      {holidays === null
                        ? t('derived', { name })
                        : (country?.name ?? t('unknownCountry'))}
                    </span>
                    {country?.regions.length ? (
                      <div className={styles.regionSelect}>
                        <SelectControl
                          value={code}
                          ariaLabel={t('region')}
                          options={[
                            { value: country.code, label: t('nationwide') },
                            ...country.regions.map((region) => ({
                              value: region.code,
                              label: region.name,
                            })),
                          ]}
                          onChange={(value) =>
                            setRegions(
                              regions.map((entry, current) => (current === index ? value : entry))
                            )
                          }
                        />
                      </div>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      icon="action.close"
                      aria-label={t('remove', { name })}
                      title={t('remove', { name })}
                      onClick={() => setRegions(regions.filter((_, current) => current !== index))}
                    />
                  </li>
                )
              })}
            </ul>
            {holidays !== null && regions.length === 0 ? (
              <p className={styles.note}>{t('explicitNone')}</p>
            ) : holidays === null && preview !== null && regions.length === 0 ? (
              <p className={styles.note}>{t('unknownDefault')}</p>
            ) : null}
            <div className={styles.addCountry}>
              <Combobox
                value={null}
                options={(countries ?? [])
                  .filter((country) => !regions.includes(country.code))
                  .map((country) => ({
                    value: country.code,
                    label: country.name,
                    searchText: `${country.name} ${country.code}`,
                  }))}
                onValueChange={(value) => {
                  if (value) setRegions([...regions, value])
                }}
                label={t('addCountry')}
                placeholder={t('addCountry')}
                searchLabel={t('searchCountry')}
                searchPlaceholder={t('countrySearchPlaceholder')}
                emptyMessage={t('noCountryFound')}
                size="sm"
                disabled={holidays === null && preview === null}
              />
            </div>
          </>
        )}
        <div className={styles.note}>
          <p>{t('upcoming')}</p>
          {preview === null ? (
            showSkeleton ? (
              <div aria-hidden="true">
                {Array.from({ length: 5 }, (_, index) => (
                  <Skeleton key={index} size="sm" className={styles.skeletonLine} />
                ))}
              </div>
            ) : null
          ) : preview.holidays.length ? (
            <ul>
              {preview.holidays.map((holiday) => (
                <li key={holiday.date}>
                  {dateLabel(holiday.date)}{' '}
                  {regions.length > 1
                    ? t('origin', {
                        name: holiday.name,
                        regions: holiday.regions.map(regionName).join(', '),
                      })
                    : holiday.name}
                </li>
              ))}
            </ul>
          ) : (
            <p>{t('noUpcoming')}</p>
          )}
        </div>
        {pending && showSlowHint ? (
          <div role="progressbar" aria-label={t('loading')} className={styles.slowBar} />
        ) : null}
      </div>
      {pending && showSlowHint && (countriesState === 'error' || previewState === 'error') ? (
        <p role="status" className={styles.note}>
          {countriesState === 'error' ? t('countriesFailed') : t('previewFailed')}
        </p>
      ) : null}
    </BlockRow>
  )
}

export function ProfileSettingsPage() {
  const t = useTranslations('settings.profilePage')
  const timezoneT = useTranslations('settings.interfaceTimezone')
  const interfaceLanguageT = useTranslations('settings.interfaceLanguage')
  const appearanceT = useTranslations('settings.appearance')
  const group = useSettingsVisibility()
  const runtimeLocale = useLocale()
  const router = useRouter()
  const { user } = useAuth()
  const { toast } = useToast()
  const appearance = useAppearancePreferences()
  const userId = user?.id ?? null

  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [form, setForm] = useState<ProfileForm | null>(null)
  // Fields whose value in the form did not reach the server on the last attempt.
  const [unsavedKeys, setUnsavedKeys] = useState<ProfileFormKey[]>([])
  const [tab, setTab] = useState<TabId>('identity')
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)
  const avatarInputRef = useRef<HTMLInputElement>(null)
  const [uiLocale, setUiLocale] = useState<UiLocale>(
    isUiLocale(runtimeLocale) ? runtimeLocale : 'en'
  )
  const [localePending, setLocalePending] = useState(false)
  const [timezoneOverride, setTimezoneOverride] = useState<string | null>(null)
  const [timezonePending, setTimezonePending] = useState(false)
  const [now, setNow] = useState<Date | null>(null)
  const [deviceTimeZone, setDeviceTimeZone] = useState<string | null>(null)
  const [limitText, setLimitText] = useState('')
  const [holidayPreviewRevision, setHolidayPreviewRevision] = useState(0)

  const formRef = useRef<ProfileForm | null>(null)
  const profileRowRef = useRef<Record<string, unknown>>({})
  const profileBagRef = useRef<Record<string, unknown>>({})
  const dirtyRef = useRef<Set<ProfileFormKey>>(new Set())
  // The headers of the last authenticated request. A save that has to start while the page is
  // going away cannot wait for the session to be read again.
  const authHeadersRef = useRef<HeadersInit | null>(null)
  const timerRef = useRef<number | null>(null)
  const savingRef = useRef(false)
  const userIdRef = useRef<string | null>(userId)
  userIdRef.current = userId

  const formatLimit = useCallback(
    (value: number | null) => (value === null ? '' : value.toLocaleString(runtimeLocale)),
    [runtimeLocale]
  )

  // The zone list and the device zone differ between server and browser; resolve after mount.
  useEffect(() => {
    setNow(new Date())
    setDeviceTimeZone(readDeviceTimezone())
  }, [])

  useEffect(() => {
    if (!userId) return
    let cancelled = false
    setLoadState('loading')

    const load = async () => {
      try {
        const headers = await getAuthHeaders()
        authHeadersRef.current = headers
        const [profileResponse, preferencesResponse] = await Promise.all([
          fetch(`${getApiBaseUrl()}/api/user/profile`, { headers, cache: 'no-store' }),
          fetch(`${getApiBaseUrl()}/api/user/preferences`, { headers, cache: 'no-store' }),
        ])
        // Both stores are required: this page saves automatically, so it must never start from
        // defaults that stand in for a row it could not read.
        if (!profileResponse.ok || !preferencesResponse.ok) throw new Error('profile-load-failed')
        const profilePayload: unknown = await profileResponse.json()
        const preferencesPayload: unknown = await preferencesResponse.json()
        const profileRow =
          isRecord(profilePayload) && isRecord(profilePayload.data) ? profilePayload.data : null
        const preferencesRow =
          isRecord(preferencesPayload) && isRecord(preferencesPayload.data)
            ? preferencesPayload.data
            : null
        if (!profileRow || !preferencesRow) throw new Error('profile-load-failed')
        if (cancelled) return

        const nextForm = buildProfileForm(profileRow, preferencesRow)
        profileRowRef.current = profileRow
        profileBagRef.current = readProfileBag(preferencesRow.additional_preferences)
        formRef.current = nextForm
        dirtyRef.current.clear()
        setForm(nextForm)
        setLimitText(formatLimit(nextForm.max_ai_financial_approval_limit))
        setAvatarUrl(typeof profileRow.avatar_url === 'string' ? profileRow.avatar_url : null)
        if (isUiLocale(preferencesRow.ui_locale)) setUiLocale(preferencesRow.ui_locale)
        setTimezoneOverride(readTimezonePreference(preferencesRow.additional_preferences))
        setUnsavedKeys([])
        setLoadState('ready')
      } catch {
        if (!cancelled) setLoadState('error')
      }
    }

    void load()
    return () => {
      cancelled = true
    }
    // `formatLimit` only formats the first value; a locale switch must not reload the page data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, loadAttempt])

  const saveToasts = useSaveToasts()
  const fieldLabel = (key: ProfileFormKey) => t(FIELD_LABEL_KEYS[key])
  const fieldLabelRef = useRef(fieldLabel)
  fieldLabelRef.current = fieldLabel
  const unsavedRows = useUnsavedRows(unsavedKeys.map(fieldLabel))

  /**
   * Sends every field that changed since the last save.
   *
   * It reports only what the server answered: a toast naming the saved fields, or — after the
   * retries — a toast that stays, while the fields keep their value, stay marked as unsaved and
   * go out again with the next save. The profile request starts synchronously and with
   * `keepalive`, so it also survives being called while the page is being left.
   */
  const flush = useCallback(async () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    // A running save picks up whatever became dirty in the meantime when it finishes.
    if (savingRef.current) return
    const snapshot = formRef.current
    if (!snapshot || dirtyRef.current.size === 0) return

    const keys = [...dirtyRef.current]
    const scopes = new Set(keys.flatMap((key) => saveScopesFor(key)))
    dirtyRef.current.clear()
    savingRef.current = true
    const failedScopes = new Set<ProfileSaveScope>()

    if (scopes.has('profile')) {
      try {
        const send = (headers: HeadersInit) => patchProfile(snapshot, headers, keys)
        const response = await saveWithRetry(async () => {
          const known = authHeadersRef.current
          const first = known ? await send(known) : null
          // No headers yet, or the session behind them has expired: read it again, once.
          if (first && first.status !== 401) return first
          const fresh = await getAuthHeaders()
          authHeadersRef.current = fresh
          return send(fresh)
        })
        if (!response.ok) throw new Error('profile-save-failed')
        const payload: unknown = await response.json().catch(() => null)
        if (isRecord(payload) && isRecord(payload.data)) {
          profileRowRef.current = payload.data
          publishCurrentUserProfile(payload.data)
        }
      } catch {
        failedScopes.add('profile')
      }
    }

    if (scopes.has('preferences')) {
      try {
        const response = await saveWithRetry(() =>
          updatePreferencesWithCanonicalAppearance(
            buildPreferencesPatch(snapshot, profileBagRef.current, keys),
            userIdRef.current
          )
        )
        if (!response.ok) throw new Error('preferences-save-failed')
        const payload: unknown = await response.json().catch(() => null)
        if (isRecord(payload) && isRecord(payload.data)) {
          profileBagRef.current = readProfileBag(payload.data.additional_preferences)
        }
      } catch {
        failedScopes.add('preferences')
      }
    }

    savingRef.current = false
    // A field is saved only when every store it is written to took it.
    const failedKeys = keys.filter((key) =>
      saveScopesFor(key).some((scope) => failedScopes.has(scope))
    )
    const savedKeys = keys.filter((key) => !failedKeys.includes(key))
    if (savedKeys.some((key) => key === 'timezone' || key === 'language' || key === 'holidays'))
      setHolidayPreviewRevision((value) => value + 1)
    for (const key of failedKeys) dirtyRef.current.add(key)
    setUnsavedKeys(failedKeys)
    if (savedKeys.length > 0) saveToasts.saved(savedKeys.map((key) => fieldLabelRef.current(key)))
    if (failedKeys.length > 0) {
      saveToasts.failed(
        'profile',
        failedKeys.map((key) => fieldLabelRef.current(key)),
        () => void flushRef.current()
      )
      return
    }
    saveToasts.clearFailed('profile')
    if (dirtyRef.current.size > 0) void flushRef.current()
  }, [saveToasts])
  const flushRef = useRef(flush)
  flushRef.current = flush

  // Leaving the page must not drop the last edit that is still waiting for its delay: on a
  // client-side route change (unmount), and when the tab is hidden, closed or navigated away.
  useEffect(() => {
    return () => {
      if (dirtyRef.current.size > 0) void flushRef.current()
    }
  }, [])
  useFlushOnPageExit(() => {
    if (dirtyRef.current.size === 0) return
    if (!savingRef.current) {
      void flushRef.current()
      return
    }
    // A save is already on its way, with an older value. The page may not live long enough for
    // the follow-up, so the latest profile values are sent now; if the page does live on, the
    // follow-up save repeats them and reports as usual.
    const snapshot = formRef.current
    const headers = authHeadersRef.current
    const touchesProfile = [...dirtyRef.current].some((key) =>
      saveScopesFor(key).includes('profile')
    )
    if (snapshot && headers && touchesProfile) {
      void patchProfile(snapshot, headers, [...dirtyRef.current]).catch(() => undefined)
    }
  })

  const update = useCallback(
    <K extends ProfileFormKey>(key: K, value: ProfileForm[K]) => {
      const current = formRef.current
      if (!current) return
      const next = { ...current, [key]: value }
      formRef.current = next
      setForm(next)
      dirtyRef.current.add(key)
      // Typing waits for the next keystroke. A switch, a choice or a list entry is complete the
      // moment it is made, so it does not wait.
      const complete = typeof value === 'boolean' || Array.isArray(value) || CHOICE_KEYS.has(key)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => void flush(), complete ? 0 : AUTOSAVE_DELAY_MS)
    },
    [flush]
  )

  const publishAvatar = (nextAvatarUrl: string | null) => {
    profileRowRef.current = { ...profileRowRef.current, avatar_url: nextAvatarUrl }
    publishCurrentUserProfile(profileRowRef.current)
    setAvatarUrl(nextAvatarUrl)
  }

  const uploadAvatar = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return
    setAvatarError(null)
    if (!AVATAR_TYPES.includes(file.type)) {
      setAvatarError(t('identity.photo.errorType'))
      input.value = ''
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setAvatarError(t('identity.photo.errorSize'))
      input.value = ''
      return
    }

    setAvatarBusy(true)
    try {
      const headers = await getAuthHeaders()
      const authorization =
        isRecord(headers) && typeof headers.Authorization === 'string'
          ? headers.Authorization
          : null
      const body = new FormData()
      body.append('file', file)
      // No Content-Type header: the browser sets the multipart boundary itself.
      const response = await fetch(`${getApiBaseUrl()}/api/user/avatar`, {
        method: 'POST',
        headers: authorization ? { Authorization: authorization } : undefined,
        body,
      })
      const payload: unknown = await response.json().catch(() => null)
      const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null
      if (!response.ok || !data || typeof data.avatar_url !== 'string') {
        throw new Error('avatar-upload-failed')
      }
      publishAvatar(data.avatar_url)
      saveToasts.saved([t('identity.photo.label')])
    } catch {
      setAvatarError(t('identity.photo.errorUpload'))
    } finally {
      setAvatarBusy(false)
      input.value = ''
    }
  }

  const removeAvatar = async () => {
    setAvatarError(null)
    setAvatarBusy(true)
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/user/avatar`, {
        method: 'DELETE',
        headers: await getAuthHeaders(),
      })
      if (!response.ok) throw new Error('avatar-remove-failed')
      publishAvatar(null)
      toast({ title: t('identity.photo.removedToast') })
    } catch {
      setAvatarError(t('identity.photo.errorRemove'))
    } finally {
      setAvatarBusy(false)
    }
  }

  const changeInterfaceLanguage = async (candidate: string) => {
    if (!isUiLocale(candidate) || candidate === uiLocale || localePending) return
    const previous = readLocaleCookie() ?? uiLocale
    writeLocaleCookie(candidate)
    setUiLocale(candidate)
    setLocalePending(true)
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/user/preferences`, {
        method: 'PATCH',
        headers: await getAuthHeaders(),
        body: JSON.stringify({ ui_locale: candidate }),
      })
      if (!response.ok && response.status !== 401) throw new Error('locale-save-failed')
      if (response.ok) saveToasts.saved([t('language.interface.label')])
      router.refresh()
    } catch {
      writeLocaleCookie(previous)
      setUiLocale(previous)
      toast({
        variant: 'destructive',
        title: interfaceLanguageT('saveErrorTitle'),
        description: interfaceLanguageT('saveErrorDescription'),
      })
    } finally {
      setLocalePending(false)
    }
  }

  /** `null` follows the device; a zone pins every device to it. Same store as the shell clock. */
  const changeDisplayTimezone = async (next: string | null) => {
    if (timezonePending || next === timezoneOverride) return
    if (next !== null && !isValidTimeZone(next)) return
    const previous = timezoneOverride
    const applyLocally = (zone: string | null) => {
      if (zone) writeTimezoneCookie(zone)
      else clearTimezoneCookie()
      setTimezoneOverride(zone)
    }
    applyLocally(next)
    setTimezonePending(true)
    try {
      const response = await updatePreferencesWithCanonicalAppearance(
        { additional_preferences: timezonePreferencePatch(next) },
        userIdRef.current
      )
      if (!response.ok && response.status !== 401) throw new Error('timezone-save-failed')
      if (response.ok) saveToasts.saved([t('language.display.label')])
      router.refresh()
    } catch {
      applyLocally(previous)
      toast({
        variant: 'destructive',
        title: timezoneT('saveErrorTitle'),
        description: timezoneT('saveErrorDescription'),
      })
    } finally {
      setTimezonePending(false)
    }
  }

  const timeZoneOptions = useMemo<ComboboxOption[]>(() => {
    if (!now) return []
    return buildTimeZoneChoices(now).map((choice) => ({
      value: choice.value,
      label: `${choice.value} · ${choice.offset}`,
      searchText: choice.searchText,
    }))
  }, [now])

  const selectTab = (next: TabId) => {
    // The field being left is on a panel that is about to be replaced: send it now.
    if (dirtyRef.current.size > 0) void flush()
    setTab(next)
  }

  if (loadState !== 'ready' || !form) {
    return (
      <SettingsPageFrame title={t('title')} description={t('description')}>
        {loadState === 'error' ? (
          <SettingsNotice
            kind="error"
            message={t('load.error')}
            retryLabel={t('load.retry')}
            onRetry={() => setLoadAttempt((attempt) => attempt + 1)}
          />
        ) : (
          <SettingsNotice kind="loading" message={t('load.loading')} />
        )}
      </SettingsPageFrame>
    )
  }

  /** Offers the designed choices, plus the stored value when it is not one of them. */
  const choiceOptions = (
    current: string,
    values: readonly string[],
    former: readonly string[],
    label: (value: string) => string
  ): SelectOption[] => {
    const options: SelectOption[] = []
    if (!current) options.push({ value: '', label: t('common.notChosen') })
    for (const value of values) options.push({ value, label: label(value) })
    if (current && !values.includes(current)) {
      options.push({ value: current, label: former.includes(current) ? label(current) : current })
    }
    return options
  }

  const avatarSrc = resolveCurrentUserAvatarUrl({ avatar_url: avatarUrl }, user)
  const fullName = `${form.first_name} ${form.last_name}`
  const countLabel = (value: string, max: number) =>
    `${value.length.toLocaleString(runtimeLocale)} / ${max.toLocaleString(runtimeLocale)}`
  const removeItemLabel = (item: string) => t('common.removeItem', { item })
  const listCopy = {
    confirmLabel: t('common.add'),
    cancelLabel: t('common.cancel'),
    removeLabel: t('common.remove'),
  }

  const workingDays = describeWeekdays(runtimeLocale, form.working_days)
  const workingDaysText = workingDays === 'every' ? t('sara.hours.everyDay') : workingDays
  const workingHoursHint =
    workingDaysText && form.working_from && form.working_to
      ? t('sara.hours.summary', {
          days: workingDaysText,
          from: form.working_from,
          to: form.working_to,
        })
      : t('sara.hours.unset')

  const effectiveDisplayZone = timezoneOverride ?? deviceTimeZone
  const displayTimezoneHint =
    now && effectiveDisplayZone
      ? t(timezoneOverride ? 'language.display.hintPinned' : 'language.display.hintDevice', {
          timeZone: effectiveDisplayZone,
          offset: formatTimeZoneOffset(effectiveDisplayZone, now),
        })
      : undefined

  const autonomyHint =
    form.global_ai_autonomy_preference === 'manual' ||
    form.global_ai_autonomy_preference === 'supervised' ||
    form.global_ai_autonomy_preference === 'auto' ||
    form.global_ai_autonomy_preference === 'semi'
      ? t(`sara.autonomy.hints.${form.global_ai_autonomy_preference}`)
      : t('sara.autonomy.hints.unset')

  const presetName =
    appearance.themePreset === 'custom' && appearance.customTheme
      ? appearance.customTheme.name
      : appearanceT(`themePresets.${getBuiltInThemePreset(appearance.themePreset).id}.name`)

  return (
    <SettingsPageFrame title={t('title')} description={t('description')} unsavedRows={unsavedRows}>
      {/* xs: on the phone the next tab shows at the edge, so the row reads as one that scrolls. */}
      <Tabs size="xs" value={tab} onValueChange={(next) => selectTab(next as TabId)}>
        <TabsList aria-label={t('tabs.label')}>
          {TABS.map(({ id, icon }) => (
            <TabsTrigger key={id} value={id}>
              <span className={styles.tabLabel}>
                <SaraIcon name={icon} size="sm" decorative />
                {t(`tabs.${id}`)}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent
          value={tab}
          // Leaving a field ends the edit: it is saved then, not when its delay runs out.
          onBlur={() => {
            if (dirtyRef.current.size > 0) void flush()
          }}
        >
          <div className={styles.panel}>
            {tab === 'identity' ? (
              <>
                <SettingsGroup
                  title={t('identity.group.title')}
                  description={t('identity.group.description')}
                  {...group('workspace')}
                >
                  <InlineRow
                    label={t('identity.photo.label')}
                    hint={
                      avatarError ? (
                        <span role="alert" className={styles.error}>
                          {avatarError}
                        </span>
                      ) : (
                        t(avatarSrc ? 'identity.photo.hint' : 'identity.photo.hintEmpty')
                      )
                    }
                    wide={false}
                    leading={
                      // The circle is the upload control in both states: the photo when one is set,
                      // the initials with a camera badge when none is. Hover and keyboard focus lay
                      // the action over it.
                      <label
                        title={t(avatarSrc ? 'identity.photo.change' : 'identity.photo.upload')}
                        data-photo-state={avatarSrc ? 'set' : 'empty'}
                        data-busy={avatarBusy || undefined}
                        className={styles.photo}
                      >
                        <Avatar src={avatarSrc ?? undefined} name={fullName} decorative size="xl" />
                        <span aria-hidden="true" className={styles.photoOverlay}>
                          <span className={styles.spinner}>
                            <SaraIcon
                              name={avatarBusy ? 'status.running' : 'action.camera'}
                              size="md"
                              decorative
                            />
                          </span>
                        </span>
                        {avatarSrc ? null : (
                          <span aria-hidden="true" className={styles.photoBadge}>
                            <SaraIcon name="action.camera" size="xs" decorative />
                          </span>
                        )}
                        <input
                          ref={avatarInputRef}
                          type="file"
                          accept={AVATAR_TYPES.join(',')}
                          disabled={avatarBusy}
                          aria-label={t(
                            avatarSrc ? 'identity.photo.change' : 'identity.photo.upload'
                          )}
                          onChange={(event) => void uploadAvatar(event)}
                          className={styles.fileInput}
                        />
                      </label>
                    }
                  >
                    {avatarSrc ? (
                      <span className={styles.photoActions}>
                        <Button
                          variant="ghost"
                          size="sm"
                          leadingIcon="action.edit"
                          disabled={avatarBusy}
                          aria-label={t('identity.photo.change')}
                          title={t('identity.photo.change')}
                          onClick={() => avatarInputRef.current?.click()}
                        >
                          {t('identity.photo.edit')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          leadingIcon="action.delete"
                          aria-label={t('identity.photo.remove')}
                          disabled={avatarBusy}
                          onClick={() => void removeAvatar()}
                        >
                          {t('identity.photo.removeAction')}
                        </Button>
                      </span>
                    ) : null}
                  </InlineRow>

                  <InlineRow
                    htmlFor="profile-full-name"
                    label={t('identity.fullName.label')}
                    hint={t('identity.fullName.hint')}
                  >
                    <Input
                      size="sm"
                      id="profile-full-name"
                      value={form.full_name}
                      onChange={(event) => update('full_name', event.target.value)}
                      maxLength={255}
                      autoComplete="name"
                    />
                  </InlineRow>

                  <BlockRow label={t('identity.name.label')} hint={t('identity.name.hint')}>
                    <div className={styles.nameGrid}>
                      {(
                        [
                          [
                            'title_before',
                            'titleBefore',
                            t('identity.name.titleBeforePlaceholder'),
                          ],
                          ['first_name', 'firstName', ''],
                          ['last_name', 'lastName', ''],
                          ['title_after', 'titleAfter', t('identity.name.titleAfterPlaceholder')],
                        ] as const
                      ).map(([key, labelKey, placeholder]) => (
                        <Field key={key} label={t(`identity.name.${labelKey}`)}>
                          <Input
                            size="sm"
                            value={form[key]}
                            onChange={(event) => update(key, event.target.value)}
                            placeholder={placeholder}
                            maxLength={key === 'first_name' || key === 'last_name' ? 255 : 200}
                          />
                        </Field>
                      ))}
                    </div>
                  </BlockRow>

                  <InlineRow
                    htmlFor="profile-display-name"
                    label={t('identity.displayName.label')}
                    hint={t('identity.displayName.hint')}
                  >
                    <Input
                      size="sm"
                      id="profile-display-name"
                      value={form.display_name}
                      onChange={(event) => update('display_name', event.target.value)}
                      maxLength={255}
                    />
                  </InlineRow>

                  <InlineRow label={t('identity.email.label')} hint={t('identity.email.hint')}>
                    <RowValue>{user?.email || t('identity.email.missing')}</RowValue>
                  </InlineRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('identity.personal.title')}
                  description={t('identity.personal.description')}
                  {...group('workspace')}
                >
                  <InlineRow
                    htmlFor="profile-gender"
                    label={t('identity.gender.label')}
                    hint={t('identity.gender.hint')}
                  >
                    <SelectControl
                      id="profile-gender"
                      value={form.gender}
                      onChange={(value) => update('gender', value)}
                      options={[
                        { value: '', label: t('identity.gender.options.unspecified') },
                        ...GENDERS.map((value) => ({
                          value,
                          label: t(`identity.gender.options.${value}`),
                        })),
                        ...(form.gender && !(GENDERS as readonly string[]).includes(form.gender)
                          ? [{ value: form.gender, label: form.gender }]
                          : []),
                      ]}
                    />
                  </InlineRow>

                  <InlineRow
                    htmlFor="profile-birthday"
                    label={t('identity.birthday.label')}
                    hint={t('identity.birthday.hint')}
                  >
                    <Input
                      size="sm"
                      id="profile-birthday"
                      type="date"
                      value={form.birthday}
                      onChange={(event) => update('birthday', event.target.value)}
                    />
                  </InlineRow>

                  <BlockRow
                    htmlFor="profile-about"
                    label={t('identity.about.label')}
                    hint={t('identity.about.hint')}
                    aside={countLabel(form.bio, 5000)}
                  >
                    <Textarea
                      size="sm"
                      id="profile-about"
                      rows={3}
                      maxLength={5000}
                      value={form.bio}
                      onChange={(event) => update('bio', event.target.value)}
                    />
                  </BlockRow>
                </SettingsGroup>
              </>
            ) : null}

            {tab === 'language' ? (
              <>
                <SettingsGroup
                  title={t('language.group.title')}
                  description={t('language.group.description')}
                  {...group('me')}
                >
                  <InlineRow
                    htmlFor="profile-main-language"
                    label={t('language.main.label')}
                    hint={t('language.main.hint')}
                  >
                    <SelectControl
                      id="profile-main-language"
                      value={form.language}
                      onChange={(value) => update('language', value)}
                      options={[
                        ...MAIN_LANGUAGES.map((value) => ({
                          value,
                          label: t(`language.main.options.${value}`),
                        })),
                        ...((MAIN_LANGUAGES as readonly string[]).includes(form.language)
                          ? []
                          : [{ value: form.language, label: form.language }]),
                      ]}
                    />
                  </InlineRow>

                  <BlockRow
                    htmlFor="profile-other-languages"
                    label={t('language.other.label')}
                    hint={t('language.other.hint')}
                  >
                    <ChipsField
                      id="profile-other-languages"
                      label={t('language.other.label')}
                      values={form.secondary_languages}
                      onChange={(values) => update('secondary_languages', values)}
                      placeholder={t('language.other.placeholder')}
                      removeLabel={removeItemLabel}
                    />
                  </BlockRow>

                  <InlineRow
                    htmlFor="profile-interface-language"
                    label={t('language.interface.label')}
                    hint={t('language.interface.hint')}
                  >
                    <SelectControl
                      id="profile-interface-language"
                      value={uiLocale}
                      disabled={localePending}
                      onChange={(value) => void changeInterfaceLanguage(value)}
                      options={[
                        { value: 'de', label: interfaceLanguageT('options.de') },
                        { value: 'en', label: interfaceLanguageT('options.en') },
                      ]}
                    />
                  </InlineRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('language.time.title')}
                  description={t('language.time.description')}
                  {...group('me')}
                >
                  <InlineRow label={t('language.home.label')} hint={t('language.home.hint')}>
                    <Combobox
                      size="sm"
                      label={t('language.home.label')}
                      loading={!now}
                      options={timeZoneOptions}
                      value={form.timezone}
                      onValueChange={(value) => {
                        if (!value || !isValidTimeZone(value) || value === form.timezone) return
                        update('timezone', value)
                        // A pinned display follows the home time zone it was pinned to.
                        if (timezoneOverride !== null && timezoneOverride === form.timezone) {
                          void changeDisplayTimezone(value)
                        }
                      }}
                      placeholder={timezoneT('placeholder')}
                      searchLabel={timezoneT('searchLabel')}
                      searchPlaceholder={timezoneT('searchPlaceholder')}
                      emptyMessage={timezoneT('emptyMessage')}
                    />
                  </InlineRow>

                  <InlineRow
                    label={t('language.display.label')}
                    hint={displayTimezoneHint}
                    wide={false}
                  >
                    <SegmentedControl
                      label={t('language.display.label')}
                      value={timezoneOverride === null ? 'device' : 'home'}
                      disabled={timezonePending}
                      onChange={(value) =>
                        void changeDisplayTimezone(value === 'device' ? null : form.timezone)
                      }
                      options={[
                        { value: 'device', label: t('language.display.device') },
                        { value: 'home', label: t('language.display.home') },
                      ]}
                    />
                  </InlineRow>
                </SettingsGroup>
              </>
            ) : null}

            {tab === 'sara' ? (
              <>
                <SettingsGroup
                  title={t('sara.communication.title')}
                  description={t('sara.communication.description')}
                  {...group('sara')}
                >
                  <InlineRow
                    htmlFor="profile-style"
                    label={t('sara.style.label')}
                    hint={t('sara.style.hint')}
                  >
                    <SelectControl
                      id="profile-style"
                      value={form.base_communication_tone}
                      onChange={(value) => update('base_communication_tone', value)}
                      options={choiceOptions(
                        form.base_communication_tone,
                        COMMUNICATION_STYLES,
                        FORMER_COMMUNICATION_STYLES,
                        (value) => t(`sara.style.options.${value}`)
                      )}
                    />
                  </InlineRow>

                  <BlockRow
                    htmlFor="profile-signature"
                    label={t('sara.signature.label')}
                    hint={t('sara.signature.hint')}
                  >
                    <Textarea
                      size="sm"
                      id="profile-signature"
                      rows={4}
                      maxLength={2000}
                      value={form.default_signature_template}
                      onChange={(event) => update('default_signature_template', event.target.value)}
                      placeholder={t('sara.signature.placeholder')}
                    />
                  </BlockRow>
                  <InlineRow
                    htmlFor="profile-paragraph-spacing"
                    label={t('sara.paragraphSpacing.label')}
                    hint={t('sara.paragraphSpacing.hint')}
                  >
                    <SelectControl
                      id="profile-paragraph-spacing"
                      ariaLabel={t('sara.paragraphSpacing.label')}
                      value={form.paragraph_spacing}
                      onChange={(value) =>
                        update('paragraph_spacing', value as ProfileForm['paragraph_spacing'])
                      }
                      options={(['none', 'small', 'large'] as const).map((value) => ({
                        value,
                        label: t(`sara.paragraphSpacing.options.${value}`),
                      }))}
                    />
                  </InlineRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('sara.decisions.title')}
                  description={t('sara.decisions.description')}
                  {...group('sara')}
                >
                  <InlineRow
                    htmlFor="profile-autonomy"
                    label={t('sara.autonomy.label')}
                    hint={autonomyHint}
                  >
                    <SelectControl
                      id="profile-autonomy"
                      value={form.global_ai_autonomy_preference}
                      onChange={(value) => update('global_ai_autonomy_preference', value)}
                      options={choiceOptions(
                        form.global_ai_autonomy_preference,
                        AUTONOMY_LEVELS,
                        FORMER_AUTONOMY_LEVELS,
                        (value) => t(`sara.autonomy.options.${value}`)
                      )}
                    />
                  </InlineRow>

                  <InlineRow
                    htmlFor="profile-limit"
                    label={t('sara.limit.label')}
                    hint={t('sara.limit.hint')}
                  >
                    <span className={styles.limit}>
                      <Input
                        id="profile-limit"
                        size="sm"
                        inputMode="numeric"
                        value={limitText}
                        placeholder={t('sara.limit.placeholder')}
                        onChange={(event) => {
                          const digits = event.target.value.replace(/\D/gu, '').slice(0, 12)
                          setLimitText(digits)
                          update('max_ai_financial_approval_limit', digits ? Number(digits) : null)
                        }}
                        onBlur={() =>
                          setLimitText(formatLimit(form.max_ai_financial_approval_limit))
                        }
                      />
                      <SelectControl
                        ariaLabel={t('sara.limit.currency')}
                        value={form.max_ai_financial_approval_currency}
                        onChange={(value) => update('max_ai_financial_approval_currency', value)}
                        options={[
                          ...SPENDING_CURRENCIES,
                          ...((SPENDING_CURRENCIES as readonly string[]).includes(
                            form.max_ai_financial_approval_currency
                          )
                            ? []
                            : [form.max_ai_financial_approval_currency]),
                        ].map((currency) => ({ value: currency, label: currency }))}
                      />
                    </span>
                  </InlineRow>

                  <InlineRow
                    htmlFor="profile-risk"
                    label={t('sara.risk.label')}
                    hint={t('sara.risk.hint')}
                  >
                    <SelectControl
                      id="profile-risk"
                      value={form.personal_risk_tolerance}
                      onChange={(value) => update('personal_risk_tolerance', value)}
                      options={choiceOptions(
                        form.personal_risk_tolerance,
                        RISK_LEVELS,
                        [],
                        (value) => t(`sara.risk.options.${value}`)
                      )}
                    />
                  </InlineRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('sara.hours.title')}
                  description={t('sara.hours.description')}
                  {...group('sara')}
                >
                  <BlockRow label={t('sara.hours.label')} hint={workingHoursHint}>
                    <DayTimeRange
                      locale={runtimeLocale}
                      days={form.working_days}
                      from={form.working_from}
                      to={form.working_to}
                      daysLabel={t('sara.hours.days')}
                      fromLabel={t('sara.hours.from')}
                      toLabel={t('sara.hours.until')}
                      separator={t('sara.hours.to')}
                      onDaysChange={(days) => update('working_days', days)}
                      onFromChange={(value) => update('working_from', value)}
                      onToChange={(value) => update('working_to', value)}
                    />
                  </BlockRow>
                  <ProfileHolidaySettings
                    key={userId ?? 'anonymous'}
                    holidays={form.holidays}
                    revision={holidayPreviewRevision}
                    onChange={(regions) =>
                      update('holidays', {
                        regions,
                        set_by: 'user',
                        updated_at: new Date().toISOString(),
                      })
                    }
                  />
                </SettingsGroup>
              </>
            ) : null}

            {tab === 'about' ? (
              <>
                <SettingsGroup
                  title={t('about.drives.title')}
                  description={t('about.drives.description')}
                  {...group('sara')}
                >
                  <BlockRow
                    htmlFor="profile-competencies"
                    label={t('about.competencies.label')}
                    hint={t('about.competencies.hint')}
                  >
                    <ChipsField
                      id="profile-competencies"
                      label={t('about.competencies.label')}
                      values={form.core_competencies}
                      onChange={(values) => update('core_competencies', values)}
                      placeholder={t('about.competencies.placeholder')}
                      removeLabel={removeItemLabel}
                    />
                  </BlockRow>
                  <BlockRow
                    htmlFor="profile-values"
                    label={t('about.values.label')}
                    hint={t('about.values.hint')}
                  >
                    <ChipsField
                      id="profile-values"
                      label={t('about.values.label')}
                      values={form.personal_values}
                      onChange={(values) => update('personal_values', values)}
                      placeholder={t('about.values.placeholder')}
                      removeLabel={removeItemLabel}
                    />
                  </BlockRow>
                  <BlockRow
                    htmlFor="profile-achievements"
                    label={t('about.achievements.label')}
                    hint={t('about.achievements.hint')}
                  >
                    <Textarea
                      size="sm"
                      id="profile-achievements"
                      rows={3}
                      maxLength={5000}
                      value={form.key_achievements}
                      onChange={(event) => update('key_achievements', event.target.value)}
                    />
                  </BlockRow>
                  <BlockRow
                    htmlFor="profile-mission"
                    label={t('about.mission.label')}
                    hint={t('about.mission.hint')}
                  >
                    <Textarea
                      size="sm"
                      id="profile-mission"
                      rows={2}
                      maxLength={5000}
                      value={form.personal_mission_statement}
                      onChange={(event) => update('personal_mission_statement', event.target.value)}
                    />
                  </BlockRow>
                  <BlockRow
                    htmlFor="profile-vision"
                    label={t('about.vision.label')}
                    hint={t('about.vision.hint')}
                  >
                    <Textarea
                      size="sm"
                      id="profile-vision"
                      rows={2}
                      maxLength={10000}
                      value={form.long_term_vision}
                      onChange={(event) => update('long_term_vision', event.target.value)}
                    />
                  </BlockRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('about.sources.title')}
                  description={t('about.sources.description')}
                  footnote={t('about.sources.footnote')}
                  {...group('sara')}
                >
                  <BlockRow label={t('about.sources.label')} hint={t('about.sources.hint')}>
                    <PairList
                      {...listCopy}
                      icon="entity.file"
                      items={form.other_sources.map((source) => ({
                        primary: source.url || source.label,
                        secondary: source.url ? source.label : '',
                      }))}
                      addLabel={t('about.sources.add')}
                      primaryPlaceholder={t('about.sources.primaryPlaceholder')}
                      secondaryPlaceholder={t('about.sources.secondaryPlaceholder')}
                      onAdd={(primary, secondary) =>
                        update('other_sources', [
                          ...form.other_sources,
                          primary
                            ? { url: primary, label: secondary }
                            : { url: '', label: secondary },
                        ])
                      }
                      onRemove={(index) =>
                        update(
                          'other_sources',
                          form.other_sources.filter((_, itemIndex) => itemIndex !== index)
                        )
                      }
                    />
                  </BlockRow>
                </SettingsGroup>
              </>
            ) : null}

            {tab === 'public' ? (
              <>
                <SettingsGroup
                  title={t('public.bio.title')}
                  description={t('public.bio.description')}
                  footnote={t('public.bio.footnote')}
                  {...group('public')}
                >
                  <BlockRow
                    htmlFor="profile-short-bio"
                    label={t('public.short.label')}
                    hint={t('public.short.hint')}
                    aside={countLabel(form.public_bio_short, 300)}
                  >
                    <Textarea
                      size="sm"
                      id="profile-short-bio"
                      rows={2}
                      maxLength={Math.max(300, form.public_bio_short.length)}
                      value={form.public_bio_short}
                      onChange={(event) => update('public_bio_short', event.target.value)}
                    />
                  </BlockRow>
                  <BlockRow
                    htmlFor="profile-long-bio"
                    label={t('public.long.label')}
                    hint={t('public.long.hint')}
                    aside={countLabel(form.public_bio_long, 2000)}
                  >
                    <Textarea
                      size="sm"
                      id="profile-long-bio"
                      rows={5}
                      maxLength={Math.max(2000, form.public_bio_long.length)}
                      value={form.public_bio_long}
                      onChange={(event) => update('public_bio_long', event.target.value)}
                    />
                  </BlockRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('public.links.title')}
                  description={t('public.links.description')}
                  {...group('public')}
                >
                  <InlineRow htmlFor="profile-website" label={t('public.website.label')}>
                    <Input
                      size="sm"
                      id="profile-website"
                      type="url"
                      value={form.personal_website}
                      onChange={(event) => update('personal_website', event.target.value)}
                      placeholder="https://"
                      maxLength={500}
                    />
                  </InlineRow>
                  <InlineRow htmlFor="profile-linkedin" label={t('public.linkedin.label')}>
                    <Input
                      size="sm"
                      id="profile-linkedin"
                      type="url"
                      value={form.linkedin_profile_url}
                      onChange={(event) => update('linkedin_profile_url', event.target.value)}
                      placeholder="https://linkedin.com/in/…"
                      maxLength={500}
                    />
                  </InlineRow>
                  <BlockRow label={t('public.other.label')} hint={t('public.other.hint')}>
                    <PairList
                      {...listCopy}
                      icon="editor.link"
                      items={form.other_links.map((link) => ({
                        primary: link.label || link.url,
                        secondary: link.label ? link.url : '',
                      }))}
                      addLabel={t('public.other.add')}
                      primaryPlaceholder={t('public.other.primaryPlaceholder')}
                      secondaryPlaceholder="https://…"
                      secondaryInputType="url"
                      onAdd={(primary, secondary) =>
                        update('other_links', [
                          ...form.other_links,
                          secondary
                            ? { label: primary, url: secondary }
                            : { label: '', url: primary },
                        ])
                      }
                      onRemove={(index) =>
                        update(
                          'other_links',
                          form.other_links.filter((_, itemIndex) => itemIndex !== index)
                        )
                      }
                    />
                  </BlockRow>
                </SettingsGroup>

                <SettingsGroup title={t('public.background.title')} {...group('public')}>
                  <BlockRow label={t('public.education.label')} hint={t('public.education.hint')}>
                    <PairList
                      {...listCopy}
                      icon="navigation.knowledgeBase"
                      items={form.education_entries.map((entry) => {
                        const years = [entry.start_year, entry.end_year].filter(Boolean).join('–')
                        const details = [entry.institution, entry.field, years, entry.notes]
                          .filter(Boolean)
                          .join(' · ')
                        return {
                          primary: entry.degree || details,
                          secondary: entry.degree ? details : '',
                        }
                      })}
                      addLabel={t('public.education.add')}
                      primaryPlaceholder={t('public.education.primaryPlaceholder')}
                      secondaryPlaceholder={t('public.education.secondaryPlaceholder')}
                      onAdd={(primary, secondary) =>
                        update('education_entries', [
                          ...form.education_entries,
                          {
                            degree: primary,
                            institution: secondary,
                            field: '',
                            start_year: '',
                            end_year: '',
                            notes: '',
                          },
                        ])
                      }
                      onRemove={(index) =>
                        update(
                          'education_entries',
                          form.education_entries.filter((_, itemIndex) => itemIndex !== index)
                        )
                      }
                    />
                  </BlockRow>
                  <InlineRow
                    label={t('public.appearances.label')}
                    hint={t('public.appearances.hint')}
                    wide={false}
                  >
                    <Switch
                      aria-label={t('public.appearances.label')}
                      checked={form.public_speaking_media_presence}
                      onCheckedChange={(checked) =>
                        update('public_speaking_media_presence', checked)
                      }
                    />
                  </InlineRow>
                </SettingsGroup>
              </>
            ) : null}

            {tab === 'preferences' ? (
              <>
                <SettingsGroup
                  title={t('preferences.appearance.title')}
                  description={t('preferences.appearance.description')}
                  {...group('me')}
                >
                  <InlineRow
                    label={t('preferences.appearance.summary', {
                      preset: presetName,
                      mode: appearanceT(`themeMode.options.${appearance.theme}`),
                    })}
                    hint={t('preferences.appearance.detail', {
                      density: appearanceT(`density.options.${appearance.density}.label`),
                      textScale: appearanceT(
                        `accessibility.textScale.options.${appearance.textScale === 'x-large' ? 'xLarge' : appearance.textScale}`
                      ),
                    })}
                    wide={false}
                  >
                    <Button asChild variant="neutral" size="sm" trailingIcon="navigation.forward">
                      <Link href="/settings/appearance">{t('preferences.appearance.change')}</Link>
                    </Button>
                  </InlineRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('preferences.tasks.title')}
                  description={t('preferences.tasks.description')}
                  {...group('me')}
                >
                  <InlineRow
                    label={t('preferences.archive.label')}
                    hint={t('preferences.archive.hint')}
                    wide={false}
                  >
                    <Switch
                      aria-label={t('preferences.archive.label')}
                      checked={form.auto_archive_completed_tasks}
                      onCheckedChange={(checked) => update('auto_archive_completed_tasks', checked)}
                    />
                  </InlineRow>
                  <InlineRow
                    label={t('preferences.weekends.label')}
                    hint={t('preferences.weekends.hint')}
                    wide={false}
                  >
                    <Switch
                      aria-label={t('preferences.weekends.label')}
                      checked={form.show_weekends}
                      onCheckedChange={(checked) => update('show_weekends', checked)}
                    />
                  </InlineRow>
                  <InlineRow htmlFor="profile-week-start" label={t('preferences.weekStart.label')}>
                    <SelectControl
                      id="profile-week-start"
                      value={form.week_start_day}
                      onChange={(value) => update('week_start_day', value)}
                      options={[
                        ...WEEK_START_DAYS.map((value) => ({
                          value,
                          label: t(`preferences.weekStart.options.${value}`),
                        })),
                        ...((WEEK_START_DAYS as readonly string[]).includes(form.week_start_day)
                          ? []
                          : [{ value: form.week_start_day, label: form.week_start_day }]),
                      ]}
                    />
                  </InlineRow>
                  <InlineRow
                    htmlFor="profile-reminder"
                    label={t('preferences.reminder.label')}
                    hint={t('preferences.reminder.hint')}
                  >
                    <Input
                      size="sm"
                      id="profile-reminder"
                      type="number"
                      min={0}
                      max={168}
                      step={1}
                      value={form.task_reminder_hours}
                      onChange={(event) => {
                        const parsed = Number.parseInt(event.target.value, 10)
                        update(
                          'task_reminder_hours',
                          Number.isFinite(parsed) ? Math.min(168, Math.max(0, parsed)) : 0
                        )
                      }}
                    />
                  </InlineRow>
                </SettingsGroup>
              </>
            ) : null}
          </div>
        </TabsContent>
      </Tabs>
    </SettingsPageFrame>
  )
}
