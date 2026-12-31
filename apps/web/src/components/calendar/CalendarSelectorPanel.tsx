'use client'

import { useMemo } from 'react'
import { useTranslations } from 'next-intl'
import { Badge, Button, Card, Checkbox } from '@/design-system'
import { cn } from '@/lib/utils'
import type { CalendarDefinition } from '@/lib/api/calendar'
import styles from './calendar-panels.module.css'
import { accentStyle } from './use-calendar-format'

interface CalendarSelectorPanelProps {
  calendars: CalendarDefinition[]
  visibleCalendarIds: Set<string>
  onToggleVisibility: (calendarId: string, nextVisible: boolean) => void
  onSetDefaultCalendar: (calendarId: string) => void
}

function getGroupKey(calendar: CalendarDefinition) {
  return `${calendar.provider}:${calendar.account_label || calendar.account_email || 'default'}`
}

export function CalendarSelectorPanel({
  calendars,
  visibleCalendarIds,
  onToggleVisibility,
  onSetDefaultCalendar,
}: CalendarSelectorPanelProps) {
  const t = useTranslations('calendar')
  const groupedCalendars = useMemo(() => {
    const groups = new Map<
      string,
      { key: string; label: string; calendars: CalendarDefinition[] }
    >()

    for (const calendar of calendars) {
      const key = getGroupKey(calendar)
      if (!groups.has(key)) {
        const label =
          calendar.account_label ||
          calendar.account_email ||
          (calendar.provider === 'sara' ? 'SARA' : calendar.provider)
        groups.set(key, { key, label, calendars: [] })
      }
      groups.get(key)!.calendars.push(calendar)
    }

    return Array.from(groups.values())
  }, [calendars])

  return (
    <div className={styles.picker}>
      {groupedCalendars.map((group) => (
        <div key={group.key} className={styles.section}>
          <p className={styles.eyebrow}>{group.label}</p>
          <div className={styles.section}>
            {group.calendars.map((calendar) => (
              <Card key={calendar.id} size="xs" className={styles.row}>
                <Checkbox
                  flush
                  checked={visibleCalendarIds.has(calendar.id)}
                  onCheckedChange={(checked) => onToggleVisibility(calendar.id, Boolean(checked))}
                  aria-label={t('selector.toggleVisibility', { name: calendar.name })}
                />
                <span className={styles.dot} style={accentStyle(calendar)} aria-hidden="true" />
                <div className={styles.grow}>
                  <div className={styles.row}>
                    <p className={cn(styles.text, styles.strong, styles.truncate)}>
                      {calendar.name}
                    </p>
                    {calendar.is_default && (
                      <Badge size="xs" icon={false}>
                        {t('selector.default')}
                      </Badge>
                    )}
                  </div>
                  <p className={cn(styles.meta, styles.truncate)}>
                    {calendar.account_email || calendar.account_label || calendar.provider}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  appearance="quiet"
                  size="sm"
                  iconOnly
                  icon="action.favourite"
                  aria-pressed={Boolean(calendar.is_default)}
                  disabled={!calendar.writable}
                  onClick={() => onSetDefaultCalendar(calendar.id)}
                  aria-label={
                    calendar.is_default
                      ? t('selector.isDefault', { name: calendar.name })
                      : t('selector.makeDefault', { name: calendar.name })
                  }
                />
              </Card>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
