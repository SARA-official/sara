'use client'

import Link from 'next/link'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Field,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
} from '@/design-system'
import { WindowTopBar, windowTopBarStyles as topBar } from '@/components/layout/WindowTopBar'
import type { CalendarDefinition } from '@/lib/api/calendar'
import { formatDateInputValue, parseLocalDateValue } from '@/lib/calendar'
import { cn } from '@/lib/utils'
import styles from './calendar-panels.module.css'
import { CalendarSelectorPanel } from './CalendarSelectorPanel'

export type CalendarSurfaceView = 'month' | 'week' | 'day' | '3day' | 'agenda'

export interface CalendarHeaderProps {
  view: CalendarSurfaceView
  views: CalendarSurfaceView[]
  title: string
  anchorDate: Date
  compact: boolean
  calendars: CalendarDefinition[]
  visibleCalendarIds: Set<string>
  onShift: (direction: -1 | 1) => void
  /** Warms the cache for the previous page before the click lands, so paging there is instant. */
  onPrefetchPrevious?: () => void
  /** Warms the cache for the next page before the click lands, so paging there is instant. */
  onPrefetchNext?: () => void
  onToday: () => void
  onViewChange: (view: CalendarSurfaceView) => void
  onJumpToDate: (date: Date) => void
  onCreate: () => void
  onOpenSettings: () => void
  onRefresh: () => void
  onToggleCalendarVisibility: (calendarId: string, nextVisible: boolean) => void
  onSetDefaultCalendar: (calendarId: string) => void
}

export function CalendarHeader(props: CalendarHeaderProps) {
  const t = useTranslations('calendar')
  const [dateOpen, setDateOpen] = useState(false)
  const { compact } = props
  const hidden = props.calendars.reduce((sum, calendar) => sum + (calendar.hidden_series?.length ?? 0), 0)

  const viewSwitch = (
    <SegmentedControl
      semantics="group"
      size="compact"
      label={t('nav.view')}
      fullWidth={compact}
      value={props.view}
      options={props.views.map((candidate) => ({
        value: candidate,
        label: t(`view.${candidate === '3day' ? 'threeDay' : candidate}`),
      }))}
      onValueChange={(value) => props.onViewChange(value as CalendarSurfaceView)}
    />
  )

  return (
    <header className={cn('cal-header', compact && 'cal-header-compact')}>
      <div className="cal-header-band">
        <WindowTopBar>
          <Button variant="neutral" size="xs" onClick={props.onToday}>
            {t('nav.today')}
          </Button>
          <span className="cal-bar-group">
            <Button
              variant="ghost"
              appearance="toolbar"
              iconOnly
              icon="navigation.back"
              aria-label={t('nav.previous')}
              title={t('nav.previous')}
              onClick={() => props.onShift(-1)}
              onMouseEnter={props.onPrefetchPrevious}
              onFocus={props.onPrefetchPrevious}
            />
            <Button
              variant="ghost"
              appearance="toolbar"
              iconOnly
              icon="navigation.forward"
              aria-label={t('nav.next')}
              title={t('nav.next')}
              onClick={() => props.onShift(1)}
              onMouseEnter={props.onPrefetchNext}
              onFocus={props.onPrefetchNext}
            />
          </span>
          <h1 className="cal-header-heading">
            <Popover open={dateOpen} onOpenChange={setDateOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="xs"
                  aria-live="polite"
                  title={t('nav.jumpToDate')}
                >
                  <span className={styles.titleText}>{props.title}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" width="lg">
                <Field label={t('nav.jumpToDate')} controlId="calendar-jump-date">
                  <Input
                    type="date"
                    value={formatDateInputValue(props.anchorDate)}
                    onChange={(event) => {
                      if (!event.target.value) return
                      props.onJumpToDate(parseLocalDateValue(event.target.value))
                      setDateOpen(false)
                    }}
                  />
                </Field>
              </PopoverContent>
            </Popover>
          </h1>
          <span className="cal-bar-spacer" aria-hidden="true" />
          {compact ? null : viewSwitch}
          {compact ? null : <span className={topBar.divider} aria-hidden="true" />}
          <span className="cal-bar-group">
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  appearance="toolbar"
                  iconOnly
                  icon="navigation.calendar"
                  aria-label={t('calendars.trigger', { count: props.visibleCalendarIds.size })}
                  title={t('calendars.title')}
                />
              </PopoverTrigger>
              <PopoverContent align="end" width="2xl">
                <div className={styles.group}>
                  <div className={styles.section}>
                    <p className={styles.groupTitle}>{t('calendars.title')}</p>
                    <p className={styles.meta}>{t('calendars.hint')}</p>
                    <Link href="/settings/calendars" className={styles.link}>
                      {t('ownerSettings.manage')}{hidden > 0 ? ' · ' + t('ownerSettings.hidden.count', { count: hidden }) : ''}
                    </Link>
                  </div>
                  <CalendarSelectorPanel
                    calendars={props.calendars}
                    visibleCalendarIds={props.visibleCalendarIds}
                    onToggleVisibility={props.onToggleCalendarVisibility}
                    onSetDefaultCalendar={props.onSetDefaultCalendar}
                  />
                </div>
              </PopoverContent>
            </Popover>
            <Button
              variant="ghost"
              appearance="toolbar"
              iconOnly
              icon="navigation.settings"
              aria-label={t('nav.settings')}
              title={t('nav.settings')}
              onClick={props.onOpenSettings}
            />
            {compact ? null : (
              <Button
                variant="ghost"
                appearance="toolbar"
                iconOnly
                icon="action.refresh"
                aria-label={t('nav.refresh')}
                title={t('nav.refresh')}
                onClick={props.onRefresh}
              />
            )}
          </span>
          {compact ? null : (
            <Button size="compact" leadingIcon="action.create" onClick={props.onCreate}>
              {t('nav.new')}
            </Button>
          )}
        </WindowTopBar>
      </div>
      {compact ? <div className="cal-header-views">{viewSwitch}</div> : null}
    </header>
  )
}
