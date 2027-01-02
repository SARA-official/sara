'use client'

import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Card,
  Field,
  Input,
  SegmentedControl,
  SaraIcon,
  Separator,
  Skeleton,
  StateNotice,
  Switch,
  Textarea,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import { GoogleBrandIcon, MicrosoftBrandIcon } from '@/components/integrations/ProviderBrandIcons'
import { useBriefingScopeKey } from '@/features/briefing/briefing-queries'
import {
  calendarAPI,
  CalendarOwnerSettingsError,
  type CalendarDefinition,
  type CalendarOwnerSettings,
} from '@/lib/api/calendar'
import { toast } from '@/lib/toast'
import styles from './calendar-settings.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function fields(calendar: CalendarDefinition): Required<CalendarOwnerSettings> {
  return {
    enabled: calendar.enabled ?? calendar.visible_by_default,
    display_name: calendar.display_name ?? calendar.name,
    description: calendar.description ?? '',
    weight: calendar.weight ?? 2,
  }
}

export function CalendarSettingsPage() {
  const scopeKey = useBriefingScopeKey()
  return scopeKey ? <CalendarSettingsForm key={scopeKey} /> : null
}

export function CalendarSettingsForm() {
  const t = useTranslations('calendar.ownerSettings')
  const client = useQueryClient()
  const [calendars, setCalendars] = useState<CalendarDefinition[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [denied, setDenied] = useState(false)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setDenied(false)
    void calendarAPI
      .listCalendars(controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setCalendars(rows)
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setDenied(
            error instanceof CalendarOwnerSettingsError && [401, 403].includes(error.status)
          )
          setFailed(true)
          toast({ variant: 'destructive', title: t('loadFailed') })
        }
      })
    return () => controller.abort()
  }, [reload, t])
  const saved = useCallback(() => {
    void client.invalidateQueries({
      predicate: (query) => query.queryKey[0] === 'calendar-events' || query.queryKey[0] === 'calendar' || query.queryKey[0] === 'briefing' || query.queryKey[0] === 'today',
    })
  }, [client])
  const groups = new Map<string, CalendarDefinition[]>()
  for (const calendar of calendars ?? []) {
    const key = `${calendar.provider}:${calendar.account_email ?? ''}:${calendar.account_label ?? ''}`
    groups.set(key, [...(groups.get(key) ?? []), calendar])
  }
  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      {failed && !denied ? (
        <Button variant="secondary" onClick={() => setReload((value) => value + 1)}>
          {t('retry')}
        </Button>
      ) : null}
      {!calendars && !failed ? (
        <Card className={styles.rows} role="status" aria-label={t('loading')} aria-busy="true">
          <Skeleton size="sm" />
          <Skeleton size="md" />
          <Skeleton size="lg" />
        </Card>
      ) : null}
      {calendars?.length === 0 ? <StateNotice kind="empty" message={t('empty')} /> : null}
      {groups.size > 0 ? (
        <div className={styles.groups} data-calendar-settings>
          {[...groups].map(([key, rows]) => {
            const account = rows[0]!
            const Icon =
              account.provider === 'google'
                ? GoogleBrandIcon
                : account.provider === 'microsoft'
                  ? MicrosoftBrandIcon
                  : null
            return (
              <SettingsGroup
        padded
        key={key}
        title={
                  <span className={styles.account}>
                    {Icon ? (
                      <Icon className={styles.brand} aria-hidden="true" />
                    ) : (
                      <SaraIcon name="navigation.calendar" size="sm" decorative />
                    )}
                    <span>{account.account_label ?? account.provider}</span>
                  </span>
                }
        description={
                  account.account_email !== account.account_label
                    ? account.account_email || undefined
                    : undefined
                }
        wrapDescription
      >
                {rows.map((calendar, index) => (
                  <Fragment key={`${reload}:${calendar.id}`}>
                    {index > 0 ? <Separator /> : null}
                    <CalendarSettingsRow calendar={calendar} onSaved={saved} />
                  </Fragment>
                ))}
              </SettingsGroup>
            )
          })}
        </div>
      ) : null}
    </SettingsPageFrame>
  )
}

function CalendarSettingsRow({
  calendar,
  onSaved,
}: {
  calendar: CalendarDefinition
  onSaved: () => void
}) {
  const t = useTranslations('calendar.ownerSettings')
  const [hidden, setHidden] = useState(calendar.hidden_series ?? [])
  const [draft, setDraft] = useState(() => fields(calendar))
  const [baseline, setBaseline] = useState(() => ({
    fields: fields(calendar),
    version: calendar.settings_version,
  }))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [conflict, setConflict] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  useEffect(() => {
    if (busy || failed || conflict) return
    const patch = Object.fromEntries(
      Object.entries(draft).filter(
        ([key, value]) => value !== baseline.fields[key as keyof CalendarOwnerSettings]
      )
    ) as CalendarOwnerSettings
    if (!Object.keys(patch).length) return
    const timer = window.setTimeout(() => {
      if (!baseline.version) {
        setFailed(true)
        toast({ variant: 'destructive', title: t('reloadRequired') })
        return
      }
      const request = new AbortController()
      controller.current = request
      setBusy(true)
      void calendarAPI
        .updateCalendarOwnerSettings(calendar.id, baseline.version, patch, request.signal)
        .then((result) => {
          if (request.signal.aborted) return
          setDraft(
            (current) =>
              Object.fromEntries(
                Object.entries(current).map(([key, value]) => [
                  key,
                  value === draft[key as keyof CalendarOwnerSettings]
                    ? result.settings[key as keyof CalendarOwnerSettings]
                    : value,
                ])
              ) as Required<CalendarOwnerSettings>
          )
          setBaseline({ fields: result.settings, version: result.settings_version })
          onSaved()
        })
        .catch((error) => {
          if (request.signal.aborted) return
          setFailed(true)
          const conflict = error instanceof CalendarOwnerSettingsError && error.status === 409
          setConflict(conflict)
          toast({
            variant: 'destructive',
            title: t(conflict ? 'conflict' : 'saveFailed'),
            action: (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  if (conflict) window.location.reload()
                  else setFailed(false)
                }}
              >
                {t(conflict ? 'reload' : 'retry')}
              </Button>
            ),
          })
        })
        .finally(() => {
          if (!request.signal.aborted) setBusy(false)
        })
    }, 500)
    return () => window.clearTimeout(timer)
  }, [draft, baseline, busy, failed, conflict, calendar.id, onSaved, t])
  function change(patch: CalendarOwnerSettings) {
    setDraft((value) => ({ ...value, ...patch }))
    setFailed(false)
  }
  async function restore(id: string) {
    if (busy || !baseline.version) return
    setBusy(true)
    try {
      const result = await calendarAPI.updateCalendarOwnerSettings(calendar.id, baseline.version, { restore: id })
      setBaseline({ fields: result.settings, version: result.settings_version })
      setHidden(items => items.filter(item => item.id !== id))
      onSaved()
    } catch (error) {
      toast({ variant: 'destructive', title: t(error instanceof CalendarOwnerSettingsError && error.status === 409
        ? 'conflict' : 'saveFailed') })
    } finally { setBusy(false) }
  }
  const label = calendar.provider_name || calendar.name
  return (
    <section className={styles.rows} data-calendar-id={calendar.id}>
      <div className={styles.head}>
        <span
          className={styles.dot}
          style={calendar.color ? { backgroundColor: calendar.color } : undefined}
          aria-hidden="true"
        />
        <span className={styles.name}>{label}</span>
        <Switch
          flush
          checked={draft.enabled}
          onCheckedChange={(enabled) => change({ enabled })}
          aria-label={t('enabled', { name: label })}
        />
      </div>
      {calendar.dav ? <p>{[
        calendar.dav.edit && t('dav.edit'), calendar.dav.remove && t('dav.remove'),
        !calendar.dav.edit && !calendar.dav.remove && t('dav.read'),
        t(calendar.dav.scheduling ? 'dav.check' : 'dav.unknown'),
      ].filter(Boolean).join(' · ')}</p> : null}
      {hidden.length ? <div>
        <strong>{t('hidden.count', { count: hidden.length })}</strong>
        <p>{t('hidden.availability')}</p>
        {hidden.map(item => <div key={item.id}>
          {item.event_id ? <Link href={'/calendar?event=' + encodeURIComponent(item.event_id)}>
            {item.title || t('hidden.untitled')}
          </Link> : t('hidden.unavailable')}
          {' · '}{t(`hidden.${item.scope}`, { date: item.original.length === 10 ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(item.original)) : formatDisplayStamp(null, item.original, undefined, { style: STAMP.medium }) })}
          <Button size="sm" variant="secondary" disabled={busy || !baseline.version}
            onClick={() => void restore(item.id)}>{t('hidden.restore')}</Button>
        </div>)}
      </div> : null}
      <div className={styles.fields}>
        <Field label={t('name')}>
          <Input
            size="sm"
            maxLength={120}
            placeholder={label}
            value={draft.display_name}
            onChange={(event) => change({ display_name: event.target.value })}
          />
        </Field>
        <div className={styles.weight}>
          <span className={styles.fieldLabel}>{t('weight')}</span>
          <SegmentedControl
            label={t('weightFor', { name: label })}
            size="sm"
            fullWidth
            value={String(draft.weight)}
            options={[1, 2, 3].map((value) => ({
              value: String(value),
              label: t(`weights.${value}`),
            }))}
            onValueChange={(value) => change({ weight: Number(value) as 1 | 2 | 3 })}
          />
        </div>
      </div>
      <Field label={t('calendarDescription')}>
        <Textarea
          rows={2}
          maxLength={2000}
          value={draft.description}
          onChange={(event) => change({ description: event.target.value })}
        />
      </Field>
      <p className={styles.meta}>
        {typeof calendar.event_count_30d === 'number'
          ? t('eventCount', { count: calendar.event_count_30d })
          : t('countUnavailable')}
      </p>
    </section>
  )
}
