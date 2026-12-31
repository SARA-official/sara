'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'

import { Badge, Button, DayTimeline, SaraIcon, SectionHeading, Skeleton } from '@/design-system'
import { getTenantId, useAuth } from '@/lib/supabase/auth-context'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { calendarAPI } from '@/lib/api/calendar'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'

import type { TodayBriefConflict, TodayBriefDay } from '../contract/brief'
import { dedupeCalendarEvents, formatDayHeader, formatMinutes, nextDayEventTime, nextDayHeading, nextDayLongHeading, nextDaysWindow, nextDaysFromEvents, workingDayAxis } from '../format'
import { TODAY_STALE_TIME_MS } from '../data/use-today'

import styles from './DayCard.module.css'
import { useNowMinutes } from './useNowMinutes'
import { ProviderMark } from './ProviderMark'
import { accountText, eventMeta, overlapIsDeclined, statusTag } from '../event-source'
import { DayStrip } from './DayStrip'
import { OverlapBand } from './OverlapBand'
import { StandInfo } from './StandInfo'

export function DayCard({
  day,
  conflicts = [],
  held = false,
  onHold,
  awaiting = false,
}: {
  day: TodayBriefDay
  conflicts?: TodayBriefConflict[]
  held?: boolean
  onHold?: () => void
  /** No real page yet (first load, nothing stored): placeholders instead of an invented empty day. */
  awaiting?: boolean
}) {
  const t = useTranslations('today')
    const locale = useLocale()
  const { user } = useAuth()
  const { data: preferences } = useUserPreferencesQuery(user?.id ?? null)
  const profile = preferences?.additional_preferences as { profile?: { working_hours?: unknown } } | undefined
  // P5: an event the viewer declined draws no bar (it stays in the list, struck through), and never widens the axis.
  const barEvents = day.events.filter((event) => statusTag(eventMeta(event).own_response_status) !== 'declined')
  const axis = workingDayAxis(barEvents, profile?.profile?.working_hours)
  const fmt = (minutes: number) => formatMinutes(minutes, locale)
  const [showMore, setShowMore] = useState(false)
  const [laterOpen, setLaterOpen] = useState(false)
  let tenantId: string | null = null
  if (user) {
    try { tenantId = getActiveWorkspaceId(user.id) ?? getTenantId(user) } catch { /* No scoped read without a tenant. */ }
  }
  const groupTime = new Intl.DateTimeFormat(locale, {timeZone: day.coverage?.time_zone, hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'})
  const groupLabel = (group: NonNullable<TodayBriefDay['events'][number]['occurrences']>) => t('day.occurrences', {
    count: group.count, first: groupTime.format(new Date(group.first)), last: groupTime.format(new Date(group.last)),
  })
  const assertWorkspace = () => {
    if (!user || !tenantId || (getActiveWorkspaceId(user.id) ?? getTenantId(user)) !== tenantId) throw new Error('Calendar workspace changed')
  }
  const settings = useQuery({
    queryKey: ['calendar', 'settings', user?.id, tenantId],
    queryFn: async () => { const value = await calendarAPI.getSettings(); assertWorkspace(); return value },
    enabled: Boolean(user && tenantId), staleTime: TODAY_STALE_TIME_MS, retry: false,
  })
  // dateLabel is localized display prose; coverage keeps the canonical civil day.
  const dateIso = day.coverage?.from_day ?? day.dateLabel
  const window = settings.data ? nextDaysWindow(dateIso, settings.data.week_start_day) : null
  const timeZone = day.coverage?.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const nowMinutes = useNowMinutes(day.now, dateIso, timeZone)
  const timelineDay = { ...day, ...axis, now: nowMinutes }
  const extended = useQuery({
    queryKey: ['calendar', 'events', user?.id, tenantId, 'today-next-week', 'today', dateIso, window?.followingEnd, timeZone],
    queryFn: async () => {
      // Padded UTC bounds include every offset/DST boundary; civil-day membership below is exact.
      const start = new Date(`${dateIso}T00:00:00Z`)
      start.setUTCDate(start.getUTCDate() - 1)
      const end = new Date(`${window!.followingEnd}T00:00:00Z`)
      end.setUTCDate(end.getUTCDate() + 2)
      const events = await calendarAPI.listEvents({ start_date: start.toISOString(), end_date: end.toISOString(), view: 'today', summary_timezone: timeZone })
      assertWorkspace()
      if (events.some(event => event.tenant_id !== tenantId || event.user_id !== user?.id)) throw new Error('Calendar workspace changed')
      return events
    },
    enabled: Boolean(user && tenantId && window), staleTime: TODAY_STALE_TIME_MS, retry: false,
  })
  const appointments = dedupeCalendarEvents(extended.data ?? [])
  const nextDays = window && extended.data
    ? nextDaysFromEvents(window.days, appointments.map(row => row.event), locale, timeZone)
    : window ? day.nextDays.filter(entry => entry.date_iso && entry.date_iso > dateIso && entry.date_iso <= window.followingEnd) : []
  const currentDays = nextDays.filter(entry => entry.date_iso! <= window!.currentEnd)
  const followingDays = nextDays.filter(entry => entry.date_iso! > window!.currentEnd)
  const tomorrowIso = (() => {
    const next = new Date(`${dateIso}T12:00:00Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    return Number.isNaN(next.getTime()) ? null : next.toISOString().slice(0, 10)
  })()
  const tomorrow = currentDays.filter(entry => entry.date_iso === tomorrowIso)
  const laterDays = currentDays.filter(entry => entry.date_iso !== tomorrowIso)
  const calendarNote = [
    day.nextDaysNote,
    settings.isError || extended.isError || (settings.data && !window) ? t('stand.unavailable') : null,
  ].filter(Boolean).join(' · ')
  const renderDays = (days: TodayBriefDay['nextDays'], plain = false) => (
    <ul className={plain ? `${styles.days} ${styles.daysPlain}` : styles.days}>
      {days.map(entry => {
        const heading = nextDayHeading(entry.date_iso, locale)
        const refs = new Set(entry.event_refs ?? [])
        const rows = appointments.filter(row => refs.has(`calendar_event:${row.event.id}`))
        const count = extended.data ? rows.reduce((sum, {event}) => sum + (event.occurrences?.count ?? 1), 0) : null
        const overlap = day.nextDays.find(saved => saved.date_iso === entry.date_iso)?.overlap
        return (
          <li key={entry.date_iso} className={styles.dayItem} data-open="true">
            <div className={styles.dayHead}>
              <span className={styles.dayLabel}>{nextDayLongHeading(entry.date_iso, dateIso, locale) ?? `${heading?.weekday ?? entry.weekday} ${heading?.date ?? entry.date}`}</span>
              {overlap ? <Badge size="xs" tone="warning" title={t('day.overlap')}><SaraIcon name="status.warning" size="xs" label={t('day.overlap')} /></Badge> : null}
              <span className={styles.dayCount}>{count === null ? <Skeleton size="xs" className={styles.countPlaceholder} /> : t('day.appointmentCount', { count })}</span>
            </div>
            <div className={styles.dayBody}>
              {count === null ? <div className={styles.eventRow}><Skeleton size="xs" className={styles.timePlaceholder} /><Skeleton size="xs" className={styles.titlePlaceholder} /></div> : rows.map(({ event, calendarCount }) => {
                const { source, own_response_status } = eventMeta(event)
                const tag = statusTag(own_response_status)
                const account = accountText(source)
                const time = event.all_day ? t('day.allDay') : nextDayEventTime(event.start_time, event.end_time, entry.date_iso, locale, timeZone)
                return <div className={styles.eventRow} key={event.id} data-status={tag ?? undefined}>
                  <span className={styles.eventTime} title={time ?? undefined}>{time ?? '—'}</span>
                  <a className={styles.eventTitle} href={event.occurrences ? `/calendar?series_event_id=${event.occurrences.anchor}` : `/calendar?event=${event.id}`} title={calendarCount > 1 ? `${event.title} · ${t('day.inCalendars', { count: calendarCount })}` : event.title}>{event.title || t('day.untitled')}{event.occurrences ? ' · ' + groupLabel(event.occurrences) : ''}</a>
                  {source?.provider || tag ? <span className={styles.eventMeta}>
                    {source?.provider ? <span className={styles.eventSource} title={account ?? undefined}><ProviderMark provider={source.provider} />{account ? <span className={styles.eventAccount}>{account}</span> : null}</span> : null}
                    {tag ? <span className={styles.eventTag} data-tag={tag}>{t(`day.status.${tag}`)}</span> : null}
                  </span> : null}
                </div>
              })}
            </div>
          </li>
        )
      })}
    </ul>
  )
  const emptyDay = !awaiting && day.events.length === 0 && !day.freeSlot && !day.hidden
  const upcoming = day.nextDays.find(entry => (entry.event_refs?.length ?? 0) > 0)
  const upcomingHeading = upcoming ? nextDayHeading(upcoming.date_iso, locale) : null
  const emptyLine = (
    <p className={styles.note}>
      {t('day.noEvents')}
      {upcoming ? ` · ${t('day.nextAppointment', { title: `${upcomingHeading?.weekday ?? upcoming.weekday} ${upcomingHeading?.date ?? upcoming.date}` })}` : ''}
    </p>
  )
  return (
    <section className={styles.root} aria-label={t('day.title')} data-today-section="day-card">
      <SectionHeading title={t('day.title')} aside={calendarNote ? <StandInfo parts={['calendar']} note={calendarNote} /> : undefined} description={nextDayLongHeading(dateIso, dateIso, locale) ?? formatDayHeader(dateIso, locale)} as="h2" inlineDescription />
      {day.events.map(event => event.occurrences ? (
        <a key={event.id} className={styles.note} href={`/calendar?series_event_id=${event.occurrences.anchor}`}>
          {event.label} · {groupLabel(event.occurrences)} · {t('day.seriesTimeline')}
        </a>
      ) : null)}
      {day.hidden ? <p className={styles.note}>
        <a href="/settings/calendars">{t('day.hidden', { count: day.hidden.count })}</a>
        {day.hidden.overlaps > 0 ? ' · ' + t('day.hiddenOverlap', { count: day.hidden.overlaps }) : null}
      </p> : null}
      <div className={styles.columns}>
        <div className={styles.phoneToday}>
          {emptyDay ? emptyLine : null}
          {awaiting ? <Skeleton className={styles.stripPlaceholder} /> : <DayStrip day={timelineDay} formatTime={fmt} held={held} onHold={onHold} />}
        </div>
        <div className={styles.today}>
          {emptyDay ? emptyLine : null}
          {awaiting ? <Skeleton className={styles.timelinePlaceholder} /> : (
          <DayTimeline
            from={axis.from}
            to={axis.to}
            now={nowMinutes}
            nowLabel={t('day.now', { time: fmt(nowMinutes) })}
            events={barEvents.map((event) => {
              const { source, own_response_status } = eventMeta(event)
              const tag = statusTag(own_response_status)
              const account = accountText(source)
              return {
                ...event,
                tone: tag === 'declined' ? 'declined' as const : tag === 'open' ? 'open' as const : undefined,
                tag: tag && tag !== 'declined' ? t(`day.status.${tag}`) : undefined,
                lead: source?.provider ? <ProviderMark provider={source.provider} /> : undefined,
                title: [event.label, account, tag ? t(`day.status.${tag}`) : null].filter(Boolean).join(' · '),
              }
            })}
            freeSlot={day.freeSlot}
            formatTime={fmt}
          />
          )}
          {day.freeSlotAdvice ? <p className={styles.advice}>{day.freeSlotAdvice}</p> : null}
          {day.freeSlot ? (
            <div>
              {held ? (
                <Badge size="xs" tone="success">
                  {t('day.held')}
                </Badge>
              ) : (
                <Button size="sm" variant="secondary" onClick={onHold}>
                  {t('day.blockFocus')}
                </Button>
              )}
            </div>
          ) : null}
        </div>
        <div className={styles.next}>
          {tomorrow.length > 0 ? renderDays(tomorrow) : null}
          {awaiting || settings.isPending || (window && extended.isPending && nextDays.length === 0) ? <Skeleton className={styles.dayRow} /> : null}
          <div className={styles.nextHeader}>
            <Button
              variant="ghost"
              appearance="link"
              flush
              size="sm"
              hitArea="always"
              trailingIcon={laterOpen ? 'navigation.chevronUp' : 'action.expand'}
              aria-expanded={laterOpen}
              aria-controls="today-later-days"
              onClick={() => setLaterOpen(!laterOpen)}
            >
              {t('day.nextDays')}
            </Button>
            <Button asChild variant="ghost" appearance="link" tone="accent" flush size="sm">
              <a href="/calendar">{t('day.calendar')}</a>
            </Button>
          </div>
          {laterOpen ? (
            <div id="today-later-days" className={styles.later}>
              {renderDays(laterDays, true)}
              {window ? (
                <Button variant="ghost" appearance="link" flush size="sm" hitArea="always" className={styles.moreLink} onClick={() => setShowMore(!showMore)} aria-expanded={showMore} aria-controls="today-following-days">
                  {showMore ? t('day.hideFollowingWeek') : t('day.showFollowingWeek')}
                </Button>
              ) : null}
              {window && showMore ? <div id="today-following-days">{renderDays(followingDays, true)}</div> : null}
            </div>
          ) : null}
        </div>
      </div>
      <div className={styles.phoneBand}>
        <OverlapBand conflicts={conflicts.filter((conflict) => !overlapIsDeclined(conflict.bars, day.events.map((event) => ({ ...event, own_response_status: eventMeta(event).own_response_status ?? null }))))} formatTime={fmt} />
      </div>
    </section>
  )
}
