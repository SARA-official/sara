'use client'

import dynamic from 'next/dynamic'

import { useState, type ReactNode } from 'react'
import { Badge, Button, Card, SaraIcon, Separator, Sheet, SheetContent } from '@/design-system'
import { calendarAPI, type CalendarDefinition, type CalendarEvent } from '@/lib/api/calendar'
import { toast } from '@/lib/toast'
import { getEventEndDate, getEventStartDate } from '@/lib/calendar'
import { cn } from '@/lib/utils'
import styles from './calendar-panels.module.css'
import { DeleteEventDialog } from './DeleteEventDialog'
import { accentStyle, useCalendarFormat } from './use-calendar-format'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const PreparedApprovalContent = dynamic(() => import('@/features/chat/panes/conversation/ChatUserApprovalBlock')
  .then(module => module.PreparedApprovalContent))

interface EventDetailViewProps {
  open: boolean
  onClose: () => void
  event: CalendarEvent | null
  calendar: CalendarDefinition | null
  onEdit: (event: CalendarEvent) => void
  onDelete: (eventId: string) => void
}

interface EventDetailBodyProps {
  event: CalendarEvent
  calendar: CalendarDefinition | null
  onClose: () => void
  onEdit: (event: CalendarEvent) => void
  onDelete: (eventId: string) => void
}

/** Provider descriptions are often HTML mail bodies; show their text, never their markup. */
export function formatEventDescription(description?: string | null): string {
  const raw = description?.trim()
  if (!raw || !/<\/?[a-z][\s\S]*>/i.test(raw)) return raw || ''
  return raw
    .replace(/<\s*head[\s\S]*?<\/\s*head\s*>/gi, ' ')
    .replace(/<\s*(script|style)[\s\S]*?<\/\s*\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(div|p|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{title}</h3>
        {children}
      </section>
      <Separator />
    </>
  )
}

/** Edit and delete with its confirmation. The sheet shows them in the body, the day panel in its header. */
function EventDetailActions({
  event,
  onClose,
  onEdit,
  onDelete,
}: Omit<EventDetailBodyProps, 'calendar'>) {
  const { t, title } = useCalendarFormat()
  const [isDeleting, setIsDeleting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const remove = async () => {
    setIsDeleting(true)
    try {
      await onDelete(event.id)
      onClose()
    } finally {
      setIsDeleting(false)
    }
  }
  return (
    <div className={styles.actions}>
      <Button variant="secondary" size="sm" onClick={() => (onEdit(event), onClose())}>
        {t('form.edit')}
      </Button>
      <Button variant="danger" size="sm" onClick={() => setConfirming(true)} loading={isDeleting}>
        {t('form.delete')}
      </Button>
      <DeleteEventDialog
        open={confirming}
        eventTitle={title(event)}
        onOpenChange={setConfirming}
        onConfirm={() => void remove()}
      />
    </div>
  )
}

function EventDetailBody({
  event,
  calendar,
  actions,
}: Pick<EventDetailBodyProps, 'event' | 'calendar'> & { actions?: ReactNode }) {
  const format = useCalendarFormat()
  const { t } = format
  const start = getEventStartDate(event)
  const end = getEventEndDate(event)
  const multiDay = start.toDateString() !== end.toDateString()
  const description = formatEventDescription(event.description)
  const longDate: Intl.DateTimeFormatOptions = {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }
  const yearOf = (value: Date) => format.date(value, { year: 'numeric' })
  const thisYear = yearOf(new Date())
  const startsToday = start.toDateString() === new Date().toDateString()
  const dayLabel: Intl.DateTimeFormatOptions =
    yearOf(start) === thisYear ? { weekday: 'long', day: 'numeric', month: 'long' } : longDate

  const when = event.all_day
    ? multiDay
      ? t('detail.allDayRange', {
          start: format.date(start, longDate),
          end: format.date(end, longDate),
        })
      : t('detail.allDayOn', { date: format.date(start, longDate) })
    : multiDay
      ? t('detail.range', { start: formatDisplayStamp(null, start, undefined, { style: STAMP.medium }), end: formatDisplayStamp(null, end, undefined, { style: STAMP.medium }) })
      : startsToday
        ? format.fmt.range(start, end)
        : t('detail.sameDay', {
            date: format.date(start, dayLabel),
            time: format.fmt.range(start, end),
          })

  const contactHref = event.contact_id ? `/contacts/${event.contact_id}` : null
  const projectHref = event.project_id ? `/projects/${event.project_id}` : null

  const link = (href: string, label: string, kind: string) => (
    <Card size="sm" className={cn(styles.row, styles.between)}>
      <div className={styles.grow}>
        <p className={cn(styles.text, styles.strong)}>{kind}</p>
        <p className={styles.meta}>{t('detail.linkedToCrm')}</p>
      </div>
      <Button variant="neutral" size="sm" asChild>
        <a href={href} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      </Button>
    </Card>
  )

  return (
    <div className={styles.stack}>
      <div className={styles.group}>
        {calendar ? (
          <div className={cn(styles.row, styles.meta)}>
            <span className={styles.dot} style={accentStyle(calendar)} aria-hidden="true" />
            {calendar.name}
          </div>
        ) : null}
        <p className={cn(styles.text, styles.description)}>
          {description || t('detail.noDescription')}
        </p>
        {actions}
        {event.approvals?.map(approval => <PreparedApprovalContent key={approval.revision} approval={approval} />)}
      </div>
      <Separator />

      <Section title={t('detail.when')}>
        <p className={styles.text}>{when}</p>
        <div className={cn(styles.row, styles.meta)}>
          {t('form.showAs')}
          <Badge size="xs" icon={false} tone={event.state === 'busy' || !event.state ? 'info' : 'neutral'}>
            {t(`state.${event.state ?? 'busy'}`)}
          </Badge>
        </div>
        {event.imported_series ? <Button variant="secondary" size="sm"
          onClick={() => void calendarAPI.exportCalendar('ics', undefined, undefined, event.id)
            .catch(() => toast({ variant: 'destructive', title: t('detail.icsUnavailable') }))}>
          {t('detail.exportImport')}
        </Button> : null}
        {event.recurrence_rule ? (
          <p className={cn(styles.row, styles.meta)} title={event.recurrence_rule}>
            <SaraIcon name="status.recurring" size="xs" decorative />
            {t('detail.recurring')}
          </p>
        ) : null}
      </Section>

      {calendar ? (
        <Section title={t('form.calendar')}>
          <div className={styles.row}>
            <span className={styles.dot} style={accentStyle(calendar)} aria-hidden="true" />
            <div className={styles.grow}>
              <p className={cn(styles.text, styles.strong)}>{calendar.name}</p>
              <p className={styles.meta}>
                {calendar.account_email || calendar.account_label || calendar.provider}
              </p>
            </div>
          </div>
        </Section>
      ) : null}

      {event.location || event.meeting_url ? (
        <Section title={t('form.location')}>
          {event.location ? <p className={styles.text}>{event.location}</p> : null}
          {event.meeting_url ? (
            <a
              href={event.meeting_url}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.link}
            >
              {t('detail.joinMeeting')}
            </a>
          ) : null}
        </Section>
      ) : null}

      {event.attendees && event.attendees.length > 0 ? (
        <Section title={t('detail.attendees', { count: event.attendees.length })}>
          <ul className={styles.list}>
            {event.attendees.map((attendee) => (
              <li key={attendee.id}>
                <Card size="sm" className={cn(styles.row, styles.between)}>
                  <div className={styles.grow}>
                    <p className={cn(styles.text, styles.strong, styles.truncate)}>
                      {attendee.name || attendee.email}
                    </p>
                    <p className={cn(styles.meta, styles.truncate)}>{attendee.email}</p>
                  </div>
                  {attendee.is_organizer ? (
                    <Badge size="xs" icon={false}>
                      {t('detail.organizer')}
                    </Badge>
                  ) : null}
                  {/* Outlook answers `organizer` for the organizer; the badge before it already says so. */}
                  {attendee.is_organizer && String(attendee.response_status) === 'organizer' ? null : (
                    <Badge
                      size="xs"
                      tone={
                        attendee.response_status === 'accepted'
                          ? 'success'
                          : attendee.response_status === 'declined'
                            ? 'danger'
                            : 'neutral'
                      }
                    >
                      {t(`detail.response.${attendee.response_status}`)}
                    </Badge>
                  )}
                </Card>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {event.contact_id || event.project_id ? (
        <Section title={t('detail.related')}>
          {contactHref ? link(contactHref, t('detail.view'), t('detail.contact')) : null}
          {projectHref ? link(projectHref, t('detail.view'), t('detail.project')) : null}
        </Section>
      ) : null}

      <dl className={styles.facts}>
        <dt>{t('detail.visibility')}</dt>
        <dd>{t(`detail.visibilityValue.${event.visibility ?? 'default'}`)}</dd>
        <dt>{t('detail.created')}</dt>
        <dd>{formatDisplayStamp(null, event.created_at, undefined, { style: STAMP.medium })}</dd>
        <dt>{t('detail.updated')}</dt>
        <dd>{formatDisplayStamp(null, event.updated_at, undefined, { style: STAMP.medium })}</dd>
      </dl>
    </div>
  )
}

/** The details inside the desktop day view; the sheet below brings its own title and close control. */
export function EventDetailPanel(props: EventDetailBodyProps) {
  const { t, title } = useCalendarFormat()
  return (
    <div className={styles.panel}>
      <header className={styles.panelHeader}>
        <h2 className={styles.panelTitle}>{title(props.event)}</h2>
        <EventDetailActions {...props} />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="action.close"
          aria-label={t('form.close')}
          onClick={props.onClose}
        />
      </header>
      <div className={styles.panelBody}>
        <EventDetailBody event={props.event} calendar={props.calendar} />
      </div>
    </div>
  )
}

export function EventDetailView({
  open,
  onClose,
  event,
  calendar,
  onEdit,
  onDelete,
}: EventDetailViewProps) {
  const { t, title } = useCalendarFormat()
  if (!event) return null
  return (
    <Sheet open={open} onOpenChange={onClose}>
      <SheetContent
        side="right"
        size="md"
        title={title(event) || t('detail.title')}
        closeLabel={t('form.close')}
      >
        <EventDetailBody
          event={event}
          calendar={calendar}
          actions={
            <EventDetailActions
              event={event}
              onClose={onClose}
              onEdit={onEdit}
              onDelete={onDelete}
            />
          }
        />
      </SheetContent>
    </Sheet>
  )
}
