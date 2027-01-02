'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { useNotifications } from '@/components/notifications/NotificationProvider'
import { Button, Input, Switch, useToast } from '@/design-system'
import { isValidTimeZone } from '@/i18n/config'
import { getApiBaseUrl } from '@/lib/api-config'
import {
  getNotificationDeliveryPause,
  getNotificationQuietHours,
  setNotificationDeliveryPause,
  setNotificationQuietHours,
  type NotificationDeliveryPause,
  type NotificationQuietHours,
  type NotificationQuietHoursSchedule,
} from '@/lib/api/notifications'
import { authFetch } from '@/lib/auth-utils'
import { readDeviceTimezone } from '@/lib/locale-cookie'
import { useAuth } from '@/lib/supabase/auth-context'

import {
  BlockRow,
  ErrorRow,
  FieldWithAction,
  InlineRow,
  SegmentedControl,
  SelectControl,
  SettingsGroup,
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
  type SettingsSaveState,
} from '../shared/settings-save'
import { DayTimeRange, describeWeekdays } from '../shared/SettingsSchedule'
import { formatDisplayStamp } from '@/i18n/formats'

const FREQUENCIES = ['immediate', 'hourly', 'daily'] as const
type Frequency = (typeof FREQUENCIES)[number]

interface ChannelPreferences {
  email_notifications_enabled: boolean
  push_notifications_enabled: boolean
  notification_frequency: Frequency
}

interface QuietForm {
  enabled: boolean
  timezone: string
  from: string
  to: string
  days: number[]
}

const PAUSE_CHOICES = ['none', 'hour', 'tomorrow', 'monday', 'custom'] as const
type PauseChoice = (typeof PAUSE_CHOICES)[number]

const MAX_PAUSE_MS = 90 * 24 * 60 * 60 * 1000
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]

type LoadState = 'loading' | 'ready' | 'error'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFrequency(value: unknown): value is Frequency {
  return (FREQUENCIES as readonly unknown[]).includes(value)
}

/** The end of a preset pause, in the time of the device the user is looking at. */
function presetPauseEnd(choice: 'hour' | 'tomorrow' | 'monday', now: Date): Date {
  if (choice === 'hour') return new Date(now.getTime() + 60 * 60 * 1000)
  const end = new Date(now)
  end.setHours(8, 0, 0, 0)
  if (choice === 'tomorrow') {
    end.setDate(end.getDate() + 1)
    return end
  }
  // The next Monday; on a Monday that is the one a week ahead.
  end.setDate(end.getDate() + ((8 - end.getDay()) % 7 || 7))
  return end
}

function quietSchedule(form: QuietForm): NotificationQuietHoursSchedule | null {
  if (!form.timezone || !form.from || !form.to || form.from === form.to || form.days.length === 0) {
    return null
  }
  return {
    timezone: form.timezone,
    start_local: form.from,
    end_local: form.to,
    days_of_week: [...form.days].sort((a, b) => a - b),
  }
}

export function NotificationsSettingsPage() {
  const t = useTranslations('settings.accountPages.notifications')
  const locale = useLocale()
  const group = useSettingsVisibility()
  const { user } = useAuth()
  const { toast } = useToast()
  const { refreshNotifications } = useNotifications()
  const userId = user?.id ?? null

  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [loadAttempt, setLoadAttempt] = useState(0)

  const [channels, setChannels] = useState<ChannelPreferences | null>(null)
  // Channel settings whose value on the page did not reach the server on the last attempt.
  const [unsavedChannels, setUnsavedChannels] = useState<Array<keyof ChannelPreferences>>([])
  const channelPendingRef = useRef<Partial<ChannelPreferences>>({})
  const channelSavingRef = useRef(false)

  const [pause, setPause] = useState<NotificationDeliveryPause | null>(null)
  const [pauseFailed, setPauseFailed] = useState(false)
  const [pauseChoice, setPauseChoice] = useState<PauseChoice>('none')
  const [pauseUntilInput, setPauseUntilInput] = useState('')
  const [pauseBusy, setPauseBusy] = useState(false)
  const [pauseError, setPauseError] = useState<string | null>(null)

  const [quietServer, setQuietServer] = useState<NotificationQuietHours | null>(null)
  const [quietFailed, setQuietFailed] = useState(false)
  const [quiet, setQuiet] = useState<QuietForm | null>(null)
  const [quietSave, setQuietSave] = useState<SettingsSaveState>('saved')
  const quietPendingRef = useRef<{ schedule: NotificationQuietHoursSchedule | null } | null>(null)
  const quietSavingRef = useRef(false)
  const quietTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!userId) return
    let cancelled = false
    setLoadState('loading')

    const load = async () => {
      const [preferencesResult, profileResult, pauseResult, quietResult] = await Promise.allSettled(
        [
          authFetch(`${getApiBaseUrl()}/api/user/preferences`, { cache: 'no-store' }).then(
            async (response) => {
              if (!response.ok) throw new Error('preferences-load-failed')
              return (await response.json()) as unknown
            }
          ),
          authFetch(`${getApiBaseUrl()}/api/user/profile`, { cache: 'no-store' }).then(
            async (response) => (response.ok ? ((await response.json()) as unknown) : null)
          ),
          getNotificationDeliveryPause(),
          getNotificationQuietHours(),
        ]
      )
      if (cancelled) return

      // This page saves automatically, so the channel switches must never start from defaults
      // that stand in for a row it could not read.
      const preferencesRow =
        preferencesResult.status === 'fulfilled' &&
        isRecord(preferencesResult.value) &&
        isRecord(preferencesResult.value.data)
          ? preferencesResult.value.data
          : null
      if (!preferencesRow) {
        setLoadState('error')
        return
      }
      channelPendingRef.current = {}
      setChannels({
        email_notifications_enabled: preferencesRow.email_notifications_enabled !== false,
        push_notifications_enabled: preferencesRow.push_notifications_enabled === true,
        notification_frequency: isFrequency(preferencesRow.notification_frequency)
          ? preferencesRow.notification_frequency
          : 'immediate',
      })

      if (pauseResult.status === 'fulfilled') {
        setPause(pauseResult.value)
        setPauseFailed(false)
      } else {
        setPauseFailed(true)
      }
      setPauseChoice('none')
      setPauseUntilInput('')
      setPauseError(null)

      const profileRow =
        profileResult.status === 'fulfilled' &&
        isRecord(profileResult.value) &&
        isRecord(profileResult.value.data)
          ? profileResult.value.data
          : null
      const homeTimeZone =
        profileRow &&
        typeof profileRow.timezone === 'string' &&
        isValidTimeZone(profileRow.timezone)
          ? profileRow.timezone
          : readDeviceTimezone()

      if (quietResult.status === 'fulfilled') {
        const stored = quietResult.value.quiet_hours
        quietPendingRef.current = null
        setQuietServer(quietResult.value)
        setQuiet(
          stored
            ? {
                enabled: true,
                timezone: stored.timezone,
                from: stored.start_local,
                to: stored.end_local,
                days: stored.days_of_week,
              }
            : {
                // A stored schedule the server calls invalid still counts as switched on, so it
                // can be corrected or switched off here.
                enabled: quietResult.value.invalid,
                timezone: homeTimeZone,
                from: '22:00',
                to: '07:00',
                days: ALL_DAYS,
              }
        )
        setQuietSave('saved')
        setQuietFailed(false)
      } else {
        setQuietFailed(true)
      }

      setLoadState('ready')
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [userId, loadAttempt])

  const saveToasts = useSaveToasts()
  const channelLabel = (key: keyof ChannelPreferences) =>
    key === 'email_notifications_enabled'
      ? t('channels.email.label')
      : key === 'push_notifications_enabled'
        ? t('channels.push.label')
        : t('channels.frequency.label')
  const channelLabelRef = useRef(channelLabel)
  channelLabelRef.current = channelLabel
  const quietLabelRef = useRef('')
  quietLabelRef.current = t('quiet.label')
  const unsavedRows = useUnsavedRows([
    ...unsavedChannels.map(channelLabel),
    ...(quietSave === 'error' ? [t('quiet.label')] : []),
  ])

  const flushChannels = useCallback(async () => {
    // A running save picks up whatever changed in the meantime when it finishes.
    if (channelSavingRef.current) return
    const patch = channelPendingRef.current
    const keys = Object.keys(patch) as Array<keyof ChannelPreferences>
    if (keys.length === 0) return
    channelPendingRef.current = {}
    channelSavingRef.current = true
    try {
      const response = await saveWithRetry(() =>
        authFetch(`${getApiBaseUrl()}/api/user/preferences`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
          keepalive: true,
        })
      )
      if (!response.ok) throw new Error('preferences-save-failed')
    } catch {
      channelPendingRef.current = { ...patch, ...channelPendingRef.current }
      channelSavingRef.current = false
      const failedKeys = Object.keys(channelPendingRef.current) as Array<keyof ChannelPreferences>
      setUnsavedChannels(failedKeys)
      saveToasts.failed(
        'channels',
        failedKeys.map((key) => channelLabelRef.current(key)),
        () => void flushChannelsRef.current()
      )
      return
    }
    channelSavingRef.current = false
    setUnsavedChannels([])
    saveToasts.clearFailed('channels')
    saveToasts.saved(keys.map((key) => channelLabelRef.current(key)))
    if (Object.keys(channelPendingRef.current).length > 0) {
      void flushChannelsRef.current()
      return
    }
  }, [saveToasts])
  const flushChannelsRef = useRef(flushChannels)
  flushChannelsRef.current = flushChannels

  const updateChannel = <K extends keyof ChannelPreferences>(
    key: K,
    value: ChannelPreferences[K]
  ) => {
    setChannels((current) => (current ? { ...current, [key]: value } : current))
    channelPendingRef.current = { ...channelPendingRef.current, [key]: value }
    void flushChannels()
  }

  const flushQuiet = useCallback(async () => {
    if (quietTimerRef.current !== null) {
      window.clearTimeout(quietTimerRef.current)
      quietTimerRef.current = null
    }
    if (quietSavingRef.current) return
    const job = quietPendingRef.current
    if (!job) return
    quietPendingRef.current = null
    quietSavingRef.current = true
    setQuietSave('saving')
    try {
      const next = await setNotificationQuietHours(job.schedule)
      setQuietServer(next)
      // Pop-ups held back by the schedule that was just switched off may appear now.
      if (!job.schedule) void refreshNotifications().catch(() => undefined)
    } catch {
      if (!quietPendingRef.current) quietPendingRef.current = job
      quietSavingRef.current = false
      setQuietSave('error')
      saveToasts.failed('quiet', [quietLabelRef.current], () => void flushQuietRef.current())
      return
    }
    quietSavingRef.current = false
    saveToasts.clearFailed('quiet')
    saveToasts.saved([quietLabelRef.current])
    if (quietPendingRef.current) {
      void flushQuietRef.current()
      return
    }
    setQuietSave('saved')
  }, [refreshNotifications, saveToasts])
  const flushQuietRef = useRef(flushQuiet)
  flushQuietRef.current = flushQuiet

  // Leaving the page must not drop the last edit that is still waiting for its delay.
  useEffect(() => {
    return () => {
      if (quietPendingRef.current) void flushQuietRef.current()
    }
  }, [])
  useFlushOnPageExit(() => {
    if (quietPendingRef.current) void flushQuietRef.current()
  })

  const updateQuiet = (patch: Partial<QuietForm>) => {
    if (!quiet) return
    const next = { ...quiet, ...patch }
    setQuiet(next)
    const switching = patch.enabled !== undefined
    if (!next.enabled) {
      // Only switching it off writes; edits cannot happen while it is off.
      if (!switching) return
      quietPendingRef.current = { schedule: null }
    } else {
      const schedule = quietSchedule(next)
      // An incomplete schedule is not saved; the row says what is missing.
      if (!schedule) {
        quietPendingRef.current = null
        if (quietTimerRef.current !== null) window.clearTimeout(quietTimerRef.current)
        quietTimerRef.current = null
        if (!quietSavingRef.current) setQuietSave('saved')
        return
      }
      quietPendingRef.current = { schedule }
    }
    setQuietSave('saving')
    if (quietTimerRef.current !== null) window.clearTimeout(quietTimerRef.current)
    if (switching) void flushQuiet()
    else quietTimerRef.current = window.setTimeout(() => void flushQuiet(), AUTOSAVE_DELAY_MS)
  }

  const formatMoment = (value: Date) =>
    formatDisplayStamp(locale, value, undefined, { style: { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }, plain: true })

  const pauseUntil = async (end: Date) => {
    setPauseBusy(true)
    setPauseError(null)
    try {
      const saved = await setNotificationDeliveryPause(end.toISOString())
      setPause(saved)
      setPauseChoice('none')
      setPauseUntilInput('')
      toast({ title: t('popups.pausedToast', { until: formatMoment(end) }) })
    } catch {
      setPauseChoice('none')
      setPauseError(t('popups.pauseError'))
    } finally {
      setPauseBusy(false)
    }
  }

  const choosePause = (value: string) => {
    const choice = (PAUSE_CHOICES as readonly string[]).includes(value)
      ? (value as PauseChoice)
      : 'none'
    setPauseError(null)
    setPauseChoice(choice)
    if (choice === 'hour' || choice === 'tomorrow' || choice === 'monday') {
      void pauseUntil(presetPauseEnd(choice, new Date()))
    }
  }

  const pauseUntilCustom = () => {
    const end = new Date(pauseUntilInput)
    const now = Date.now()
    if (!pauseUntilInput || Number.isNaN(end.getTime()) || end.getTime() <= now) {
      setPauseError(t('popups.errorFuture'))
      return
    }
    if (end.getTime() > now + MAX_PAUSE_MS) {
      setPauseError(t('popups.errorTooLong'))
      return
    }
    void pauseUntil(end)
  }

  const resumePopups = async () => {
    setPauseBusy(true)
    setPauseError(null)
    try {
      setPause(await setNotificationDeliveryPause(null))
      toast({ title: t('popups.resumedToast') })
      void refreshNotifications().catch(() => undefined)
    } catch {
      setPauseError(t('popups.resumeError'))
    } finally {
      setPauseBusy(false)
    }
  }

  if (loadState !== 'ready' || !channels) {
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

  const groupLoadError = (
    <ErrorRow
      message={t('load.partError')}
      retryLabel={t('load.retry')}
      onRetry={() => setLoadAttempt((attempt) => attempt + 1)}
    />
  )

  const pauseErrorHint = pauseError ? (
    <span role="alert" className="text-sara-color-status-danger-text">
      {pauseError}
    </span>
  ) : null

  const quietDays = quiet ? describeWeekdays(locale, quiet.days) : null
  const quietHint = !quiet
    ? undefined
    : quietSchedule(quiet)
      ? [
          t('quiet.summary', {
            days: quietDays === 'every' ? t('quiet.everyDay') : (quietDays ?? ''),
            from: quiet.from,
            to: quiet.to,
            timeZone: quiet.timezone,
          }),
          quietServer?.quiet_hours && !quietServer.invalid && quietSave === 'saved'
            ? t(quietServer.active ? 'quiet.activeNow' : 'quiet.notActiveNow')
            : null,
        ]
          .filter(Boolean)
          .join(' ')
      : null

  return (
    <SettingsPageFrame title={t('title')} description={t('description')} unsavedRows={unsavedRows}>
      <SettingsGroup
        title={t('channels.group')}
        description={t('channels.description')}
        {...group('me')}
      >
        <InlineRow
          icon="entity.email"
          label={t('channels.email.label')}
          hint={
            user?.email
              ? t('channels.email.hint', { email: user.email })
              : t('channels.email.hintNoAddress')
          }
          wide={false}
        >
          <Switch
            aria-label={t('channels.email.label')}
            checked={channels.email_notifications_enabled}
            onCheckedChange={(checked) => updateChannel('email_notifications_enabled', checked)}
          />
        </InlineRow>
        <InlineRow
          icon="navigation.notifications"
          label={t('channels.push.label')}
          hint={t('channels.push.hint')}
          wide={false}
        >
          <Switch
            aria-label={t('channels.push.label')}
            checked={channels.push_notifications_enabled}
            onCheckedChange={(checked) => updateChannel('push_notifications_enabled', checked)}
          />
        </InlineRow>
        <InlineRow
          icon="status.pending"
          label={t('channels.frequency.label')}
          hint={t(`channels.frequency.hints.${channels.notification_frequency}`)}
          wide={false}
        >
          <SegmentedControl
            label={t('channels.frequency.label')}
            value={channels.notification_frequency}
            onChange={(value) => {
              if (isFrequency(value)) updateChannel('notification_frequency', value)
            }}
            options={FREQUENCIES.map((value) => ({
              value,
              label: t(`channels.frequency.options.${value}`),
            }))}
          />
        </InlineRow>
      </SettingsGroup>

      <SettingsGroup
        title={t('popups.group')}
        description={t('popups.description')}
        {...group('me')}
      >
        {pauseFailed || !pause ? (
          groupLoadError
        ) : pause.active ? (
          <InlineRow
            icon="status.paused"
            label={t('popups.paused.label')}
            hint={
              pauseErrorHint ?? (
                <span className="text-sara-color-status-warning-text">
                  {pause.pause_until
                    ? t('popups.paused.until', {
                        until: formatMoment(new Date(pause.pause_until)),
                      })
                    : t('popups.paused.untilUnknown')}
                </span>
              )
            }
            wide={false}
          >
            <Button
              variant="neutral"
              size="sm"
              loading={pauseBusy}
              onClick={() => void resumePopups()}
            >
              {t('popups.paused.resume')}
            </Button>
          </InlineRow>
        ) : (
          <>
            <InlineRow
              icon="status.paused"
              htmlFor="notifications-pause"
              label={t('popups.pause.label')}
              hint={
                (pauseChoice === 'custom' ? null : pauseErrorHint) ??
                t(pauseChoice === 'custom' ? 'popups.pause.hintCustom' : 'popups.pause.hint')
              }
            >
              <SelectControl
                id="notifications-pause"
                value={pauseChoice}
                disabled={pauseBusy}
                onChange={choosePause}
                options={PAUSE_CHOICES.map((value) => ({
                  value,
                  label: t(`popups.pause.options.${value}`),
                }))}
              />
            </InlineRow>
            {pauseChoice === 'custom' ? (
              <InlineRow
                htmlFor="notifications-pause-until"
                label={t('popups.pause.untilLabel')}
                hint={pauseErrorHint ?? undefined}
              >
                <FieldWithAction
                  action={
                    <Button
                      size="sm"
                      loading={pauseBusy}
                      disabled={!pauseUntilInput}
                      onClick={pauseUntilCustom}
                    >
                      {t('popups.pause.confirm')}
                    </Button>
                  }
                >
                  <Input
                    id="notifications-pause-until"
                    type="datetime-local"
                    size="sm"
                    value={pauseUntilInput}
                    disabled={pauseBusy}
                    onChange={(event) => {
                      setPauseError(null)
                      setPauseUntilInput(event.target.value)
                    }}
                  />
                </FieldWithAction>
              </InlineRow>
            ) : null}
          </>
        )}

        {quietFailed || !quiet ? (
          groupLoadError
        ) : (
          <>
            <InlineRow
              icon="status.pending"
              label={t('quiet.label')}
              hint={
                quietServer?.invalid && quietSave !== 'saving' ? (
                  <span className="text-sara-color-status-warning-text">
                    {t('quiet.storedInvalid')}
                  </span>
                ) : (
                  t('quiet.hint')
                )
              }
              wide={false}
            >
              <Switch
                aria-label={t('quiet.label')}
                checked={quiet.enabled}
                onCheckedChange={(checked) => updateQuiet({ enabled: checked })}
              />
            </InlineRow>
            {quiet.enabled ? (
              <BlockRow
                label={t('quiet.rangeLabel')}
                hint={
                  quietHint ?? (
                    <span className="text-sara-color-status-warning-text">
                      {t('quiet.incomplete')}
                    </span>
                  )
                }
              >
                <DayTimeRange
                  locale={locale}
                  days={quiet.days}
                  from={quiet.from}
                  to={quiet.to}
                  daysLabel={t('quiet.days')}
                  fromLabel={t('quiet.from')}
                  toLabel={t('quiet.until')}
                  separator={t('quiet.to')}
                  onDaysChange={(days) => updateQuiet({ days })}
                  onFromChange={(from) => updateQuiet({ from })}
                  onToChange={(to) => updateQuiet({ to })}
                />
              </BlockRow>
            ) : null}
          </>
        )}
      </SettingsGroup>
    </SettingsPageFrame>
  )
}
