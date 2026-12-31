'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { SaraIcon, SegmentedControl } from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type {
  ContactsCalendarPage,
  ContactsCalendarWhen,
  ContactsTimelinePage,
} from '@/lib/api/contacts-activity'
import { sameRevision } from '@/lib/queries/contacts-relations'
import { useContactCalendar, useContactTimeline } from '@/lib/queries/contacts-activity'
import { CountValue, DetailCard, type DetailCount, TextAction } from '../DetailBlocks'
import { ReadStatus, formatDate } from './LinkedSection'
import { activityHref, chainCount, coverageNotes } from './activity-format'
import styles from '../detail.module.css'
import local from './data.module.css'

const RESPONSES = ['accepted', 'declined', 'tentative', 'needs_action', 'needsAction'] as const
const OPEN_TASK_STATUSES = ['todo', 'in_progress', 'review', 'backlog'] as const
const CLOSED_TASK_STATUSES = ['done', 'cancelled'] as const
const TIMELINE_TYPES: Record<string, string> = {
  'task.created': 'taskCreated',
  'task.completed': 'taskCompleted',
  'task.updated': 'taskUpdated',
  'proposal.proposed': 'proposalProposed',
  'automation.executed': 'automationExecuted',
}

type Meeting = ContactsCalendarPage['items'][number]
type TimelineItem = ContactsTimelinePage['items'][number]

function MeetingRow({ meeting }: { meeting: Meeting }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const href = activityHref(meeting.href)
  const title = meeting.title ?? t('calendarUntitled')
  const response = (RESPONSES as readonly string[]).includes(meeting.response_status ?? '')
    ? t(
        `calendarResponse.${meeting.response_status === 'needsAction' ? 'needs_action' : meeting.response_status}`
      )
    : null
  const meta = [
    formatDate(locale, meeting.starts_at, !meeting.all_day),
    meeting.all_day ? t('calendarAllDay') : null,
    meeting.location,
    meeting.contact_role === 'organizer' ? t('calendarOrganizer') : response,
    meeting.status === 'cancelled' ? t('calendarCancelled') : null,
    t('calendarAttendees', { count: meeting.attendee_count }),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li className={styles.row}>
      <SaraIcon name="entity.event" size="sm" decorative />
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>
          {href ? (
            <Link href={href} className={local.link}>
              {title}
            </Link>
          ) : (
            title
          )}
        </p>
        <p className={styles.rowMeta}>{meta}</p>
      </div>
    </li>
  )
}

/** Upcoming and past meetings, each Core's own paged list with its own count. */
function CalendarSection({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const tr = useTranslations('crm.contactsV2.relations2')
  const [when, setWhen] = useState<ContactsCalendarWhen>('upcoming')
  const id = read.data?.id ?? ''
  const readable = Boolean(read.data?.capability.read)
  const upcoming = useContactCalendar(read, id, 'upcoming', readable)
  const past = useContactCalendar(read, id, 'past', readable)
  const query = when === 'upcoming' ? upcoming : past
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const items = pages.flatMap((page) => page.items)
  const count = (pagesOf: typeof upcoming): DetailCount | null =>
    chainCount(pagesOf.data?.pages ?? [])
  const notes = first ? coverageNotes(first.coverage.reason_codes, 'calendar') : []
  const empty =
    first && !items.length && first.count.relation !== 'unknown'
      ? first.count.relation === 'exact'
        ? t(when === 'upcoming' ? 'calendarNoneUpcoming' : 'calendarNonePast')
        : t('calendarNoneSynced')
      : null
  return (
    <section
      className={local.subsection}
      aria-label={t('calendar')}
      data-feature-id="contacts.data.activity.calendar"
    >
      <h3 className={local.sub}>{t('calendar')}</h3>
      <SegmentedControl
        className={local.filters}
        semantics="group"
        size="sm"
        narrow="scroll"
        label={t('calendarWhen')}
        value={when}
        onValueChange={(value) => setWhen(value as ContactsCalendarWhen)}
        options={(['upcoming', 'past'] as const).map((value) => {
          const valueCount = count(value === 'upcoming' ? upcoming : past)
          return {
            value,
            label: (
              <>
                {t(`calendarWhenOption.${value}`)}
                {valueCount ? (
                  <span className={local.subCount}>
                    <CountValue count={valueCount} />
                  </span>
                ) : null}
              </>
            ),
          }
        })}
      />
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{tr('changedWhileLoading')}</p> : null}
      {items.length ? (
        <ul className={styles.rows}>
          {items.map((meeting) => (
            <MeetingRow key={meeting.id} meeting={meeting} />
          ))}
        </ul>
      ) : null}
      {empty ? <p className={local.status}>{empty}</p> : null}
      {query.hasNextPage && pages.length === all.length ? (
        <TextAction
          className={local.more}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('calendarLoadMore')}
        </TextAction>
      ) : null}
      {first ? (
        <p className={local.footer}>
          <span>{t('calendarScope')}</span>
          {notes.map((key) => (
            <span key={key}>{t(key)}</span>
          ))}
        </p>
      ) : null}
    </section>
  )
}

/** A task event's recorded status in words; any other status stays as recorded. */
function useStatusLabel() {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const tr = useTranslations('crm.contactsV2.relations2')
  return (item: TimelineItem): string | null => {
    const status = item.status
    if (!status || !item.type.startsWith('task.')) return status
    if ((OPEN_TASK_STATUSES as readonly string[]).includes(status))
      return tr(`work.taskStatus.${status}`)
    if ((CLOSED_TASK_STATUSES as readonly string[]).includes(status))
      return t(`closedTaskStatus.${status}`)
    return status
  }
}

function TimelineRow({ item }: { item: TimelineItem }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const statusLabel = useStatusLabel()
  const href = activityHref(item.href)
  const known = TIMELINE_TYPES[item.type]
  const typeLabel = known
    ? t(`timelineType.${known}`)
    : item.type.startsWith('interaction.')
      ? t('timelineInteraction', { channel: item.type.slice('interaction.'.length) })
      : item.type
  const title = item.title ?? typeLabel
  const meta = [
    item.title ? typeLabel : null,
    statusLabel(item),
    item.direction,
    formatDate(locale, item.occurred_at, true),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li className={styles.row}>
      <SaraIcon
        name={item.type.startsWith('task.') ? 'entity.task' : 'entity.thread'}
        size="sm"
        decorative
      />
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>
          {href ? (
            <Link href={href} className={local.link}>
              {title}
            </Link>
          ) : (
            title
          )}
        </p>
        <p className={styles.rowMeta}>{meta}</p>
      </div>
    </li>
  )
}

/** SARA's typed CRM timeline for the contact; mail stays on the Communication tab. */
function TimelineSection({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const tr = useTranslations('crm.contactsV2.relations2')
  const id = read.data?.id ?? ''
  const query = useContactTimeline(read, id, Boolean(read.data?.capability.read))
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const items = pages.flatMap((page) => page.items)
  const notes = first ? coverageNotes(first.coverage.reason_codes, 'timeline') : []
  return (
    <section
      className={local.subsection}
      aria-label={t('timeline')}
      data-feature-id="contacts.data.activity.timeline"
    >
      <h3 className={local.sub}>
        {t('timeline')}
        {first ? (
          <span className={local.subCount}>
            <CountValue count={chainCount(pages)} />
          </span>
        ) : null}
      </h3>
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{tr('changedWhileLoading')}</p> : null}
      {items.length ? (
        <ul className={styles.rows}>
          {items.map((item) => (
            <TimelineRow key={`${item.source}:${item.id}`} item={item} />
          ))}
        </ul>
      ) : null}
      {first && !items.length && first.count.relation === 'exact' ? (
        <p className={local.status}>{t('timelineNone')}</p>
      ) : null}
      {query.hasNextPage && pages.length === all.length ? (
        <TextAction
          className={local.more}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('timelineLoadMore')}
        </TextAction>
      ) : null}
      {first ? (
        <p className={local.footer}>
          <span>{t('timelineScope')}</span>
          {first.omitted_telemetry ? (
            <span>{t('timelineTelemetry', { count: first.omitted_telemetry })}</span>
          ) : null}
          {notes.map((key) => (
            <span key={key}>{t(key)}</span>
          ))}
        </p>
      ) : null}
    </section>
  )
}

/** Appointments and other activity: meetings from your calendars and the typed CRM timeline. */
export function ContactActivity({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  if (!read.data?.capability.read) return null
  return (
    <DetailCard title={t('activity')}>
      <CalendarSection read={read} />
      <TimelineSection read={read} />
    </DetailCard>
  )
}
