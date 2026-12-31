'use client'

import dynamic from 'next/dynamic'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import { Button, InfoPopover, Skeleton, TestMarkerInfo } from '@/design-system'

import {
  listNotifications,
  markNotificationRead,
  type NotificationListResponse,
  type UserNotification,
} from '@/lib/api/notifications'
import { resolveClientTimezone } from '@/lib/locale-cookie'
import { useSaraInfoText } from '@/lib/notifications/sara-info-text'

import styles from './NotificationBellPanel.module.css'
import {
  formatNotificationCompactTime,
  formatNotificationDateTime,
  localizeNotification,
  type NotificationTranslator,
} from './notification-copy'
import { useNotifications } from './NotificationProvider'
import { RestartIntegrationSyncButton } from './RestartIntegrationSyncButton'

const PreparedApprovalContent = dynamic(() => import('@/features/chat/panes/conversation/ChatUserApprovalBlock')
  .then(module => module.PreparedApprovalContent))

/** Each section links to its complete, paginated list. */
export const NOTIFICATION_BELL_LIMIT = 8
const NOTIFICATIONS_ROUTE = '/notifications'
const TESTS_OPEN_KEY = 'sara.bell.testsOpen'
type PanelStatus = 'loading' | 'ready' | 'error'
type SectionKey = 'issues' | 'new' | 'test'

interface NotificationBellPanelProps {
  onNavigate: () => void
}

export function NotificationBellPanel({ onNavigate }: NotificationBellPanelProps) {
  const t = useTranslations('notifications')
  const locale = useLocale()
  const infoText = useSaraInfoText()
  const router = useRouter()
  const { summary, refreshNotifications } = useNotifications()
  const [status, setStatus] = useState<PanelStatus>('loading')
  const [sections, setSections] = useState<Record<SectionKey, NotificationListResponse> | null>(null)
  const [testsOpen, setTestsOpen] = useState(false)
  const [timeZone, setTimeZone] = useState<string | null>(null)
  const requestRef = useRef(0)
  const refreshRef = useRef(refreshNotifications)
  refreshRef.current = refreshNotifications

  const load = useCallback(async (refresh = false) => {
    const request = ++requestRef.current
    if (!refresh) setStatus('loading')
    try {
      const [issues, fresh, test] = await Promise.all([
        listNotifications({ state: 'issues', limit: NOTIFICATION_BELL_LIMIT, locale }),
        listNotifications({ state: 'new', limit: NOTIFICATION_BELL_LIMIT, locale }),
        listNotifications({ state: 'test', limit: NOTIFICATION_BELL_LIMIT, locale }),
        refreshRef.current(),
      ])
      if (requestRef.current !== request) return
      setSections({ issues, new: fresh, test })
      setStatus('ready')
    } catch {
      if (requestRef.current === request) setStatus('error')
    }
  }, [locale])

  useEffect(() => {
    setTimeZone(resolveClientTimezone())
    try { setTestsOpen(localStorage.getItem(TESTS_OPEN_KEY) === 'true') } catch { /* Storage is optional. */ }
    void load()
    return () => { requestRef.current += 1 }
  }, [load])

  useEffect(() => {
    if (status !== 'error') return
    const timer = window.setInterval(() => { void load(true) }, 5000)
    return () => window.clearInterval(timer)
  }, [status, load])

  const hasRunningMailImport = sections && Object.values(sections).some((section) =>
    section.notifications.some((notification) => notification.type === 'mail.import' &&
      ['queued', 'running'].includes(String(notification.metadata?.phase))))
  useEffect(() => {
    if (!hasRunningMailImport) return
    const timer = window.setInterval(() => { void load(true) }, 5000)
    return () => window.clearInterval(timer)
  }, [hasRunningMailImport, load])

  const translate = t as unknown as NotificationTranslator
  const renderRows = (notifications: UserNotification[]) => (
    <ul className={styles.list}>
      {notifications.map((notification) => {
        const base = localizeNotification(notification, translate)
        // One display formatter for every "Info von SARA" surface; the stored text stays as written.
        const mail = notification.type === 'sara.info' ? infoText.mailFacts(notification) : null
        const copy = notification.type !== 'sara.info' ? base : {
          ...base,
          title: infoText.humanize(base.title),
          body: base.body ? infoText.humanize(base.body) : base.body,
          ...(mail ? { provenance: mail.sender
            ? t('saraInfo.mailProvenance', { sender: mail.sender, when: mail.when, subject: mail.subject })
            : t('saraInfo.mailProvenanceNoSender', { when: mail.when, subject: mail.subject }) } : {}),
          // The (i) "Anlass" carries the producer's source label, which can hold an ISO time: same formatter.
          ...(!mail && base.provenance ? { provenance: infoText.humanize(base.provenance) } : {}),
        }
        return (
          <NotificationBellRow
            key={notification.id}
            notification={notification}
            copy={copy}
            hasMailProvenance={Boolean(mail)}
            locale={locale}
            timeZone={timeZone}
            translate={translate}
            onOpen={async (event) => {
              const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
              if (!modified) event.preventDefault()
              try {
                if (!notification.read_at) await markNotificationRead(notification.id)
                await refreshRef.current()
                if (!modified) {
                  onNavigate()
                  router.push(notification.href || NOTIFICATIONS_ROUTE)
                }
              } catch {
                void load(true)
              }
            }}
            onNavigate={onNavigate}
            onRestarted={() => load(true)}
          />
        )
      })}
    </ul>
  )
  const sectionLink = (tab: string, text: string) => (
    <Link className={styles.retry} href={`${NOTIFICATIONS_ROUTE}?tab=${tab}`} onClick={onNavigate}>
      {text}
    </Link>
  )

  const firstRead = status === 'loading'

  return (
    <div className={styles.panel}>
      <h2 className={styles.heading}>{t('bell.heading')}</h2>
      {sections ? (
        <>
          <section aria-labelledby="bell-issues">
            <h3 id="bell-issues" className={styles.note}>{t('bell.issuesHeading', { count: summary.active_issue_count })}</h3>
            {sections.issues.notifications.length ? renderRows(sections.issues.notifications) : <p className={styles.note}>{t('bell.issuesNone')}</p>}
            {sections.issues.next_cursor ? <p className={styles.note}>{sectionLink('issues', t('bell.issuesMore', { count: Math.max(0, summary.active_issue_count - sections.issues.notifications.length) }))}</p> : null}
          </section>
          <section aria-labelledby="bell-new">
            <h3 id="bell-new" className={styles.note}>{summary.new_count === undefined ? t('bell.newHeadingUnknown') : t('bell.newHeading', { count: summary.new_count })}</h3>
            {sections.new.notifications.length ? renderRows(sections.new.notifications) : <p className={styles.note}>{t('bell.empty')}</p>}
            <p className={styles.note}>{sections.new.next_cursor ? sectionLink('unread', summary.new_count === undefined ? t('bell.moreUnknown') : t('bell.more', { count: Math.max(0, summary.new_count - sections.new.notifications.length) })) : t('bell.nothingElse')}</p>
          </section>
          {(summary.test_count ?? 0) > 0 || sections.test.notifications.length > 0 ? (
            <section aria-labelledby="bell-tests">
              <h3 className={styles.note}>
                <Button id="bell-tests" appearance="link" flush size="xs" variant="ghost" trailingIcon={testsOpen ? 'navigation.chevronUp' : 'action.expand'} aria-expanded={testsOpen} aria-controls="bell-test-rows" onClick={() => {
                  const next = !testsOpen
                  setTestsOpen(next)
                  try { localStorage.setItem(TESTS_OPEN_KEY, String(next)) } catch { /* Storage is optional. */ }
                }}>{t('bell.testsHeading', { count: summary.test_count ?? 0 })}</Button>
                <TestMarkerInfo label={t('bell.testsHeading', { count: summary.test_count ?? 0 })} reasons={sections.test.notifications.map((row) => row.test_marker_reason)} />
              </h3>
              {testsOpen ? <div id="bell-test-rows">
                {renderRows(sections.test.notifications)}
                {sections.test.next_cursor ? <p className={styles.note}>{sectionLink('test', t('bell.testsMore'))}</p> : null}
              </div> : null}
            </section>
          ) : null}
        </>
      ) : firstRead ? (
        <div className={styles.skeletons} aria-hidden="true">
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : null}
      <div className={styles.footer}>
        <Link className={styles.footerLink} href={NOTIFICATIONS_ROUTE} onClick={onNavigate}>{t('bell.viewAll')}</Link>
      </div>
    </div>
  )
}

function NotificationBellRow({
  notification, copy, hasMailProvenance, locale, timeZone, translate, onOpen, onNavigate, onRestarted,
}: {
  notification: UserNotification
  copy: ReturnType<typeof localizeNotification>
  hasMailProvenance: boolean
  locale: string
  timeZone: string | null
  translate: NotificationTranslator
  onOpen: (event: MouseEvent<HTMLAnchorElement>) => Promise<void>
  onNavigate: () => void
  onRestarted: () => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const bodyRef = useRef<HTMLSpanElement>(null)
  const isSaraInfo = notification.type === 'sara.info'
  const bodyId = `bell-body-${notification.id}`

  useEffect(() => {
    const body = bodyRef.current
    if (!isSaraInfo || !body || expanded) return
    const measure = () => setOverflowing(body.scrollHeight > body.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [isSaraInfo, copy.body, expanded])

  const canExpand = isSaraInfo && Boolean(copy.body) && (overflowing || expanded)

  return (
    <li>
      <Link className={styles.row} href={notification.href || NOTIFICATIONS_ROUTE} onClick={onOpen}>
        <span className={styles.rowText}>
          {copy.label ? <span className={styles.rowTitle}>{copy.label}{copy.urgencyLabel ? ` · ${copy.urgencyLabel}` : ''}</span> : null}
          <span className={styles.rowTitle}>{copy.title}</span>
          {copy.body ? (
            <span
              className={styles.rowBody}
              data-expanded={expanded ? '' : undefined}
              data-sara-info={isSaraInfo ? '' : undefined}
              id={bodyId}
              ref={bodyRef}
            >
              {copy.body}
            </span>
          ) : null}
        </span>
        <time className={styles.rowTime} dateTime={notification.created_at}>
          {formatNotificationCompactTime(locale, notification.created_at, timeZone)}
        </time>
      </Link>
      {canExpand || copy.decisionLabel || copy.provenance ? (
        <div className={styles.rowDisclosure}>
          {canExpand ? (
          <Button
            appearance="link"
            flush
            aria-controls={bodyId}
            aria-expanded={expanded}
            onClick={() => setExpanded(open => !open)}
            size="xs"
            type="button"
            variant="ghost"
          >
            {translate(expanded ? 'bell.showLess' : 'bell.showMore')}
          </Button>
          ) : null}
          {copy.decisionLabel && !notification.approvals?.length ? <Link className={styles.retry} href="/decide" onClick={onNavigate}>{copy.decisionLabel}</Link> : null}
          {copy.provenance ? (
        <InfoPopover label={translate('saraInfo.provenanceLabel')}>
          <p className={styles.provenance}>{copy.provenance}</p>
          {hasMailProvenance && notification.href ? (
            <p className={styles.provenance}>
              <Link className={styles.retry} href={notification.href} onClick={onNavigate}>{translate('saraInfo.openMail')}</Link>
            </p>
          ) : null}
          <time className={styles.rowTime} dateTime={notification.created_at}>{formatNotificationDateTime(locale, notification.created_at, timeZone)}</time>
        </InfoPopover>
          ) : null}
        </div>
      ) : null}
      {notification.approvals?.map(approval => <PreparedApprovalContent key={approval.revision} approval={approval} />)}
      <RestartIntegrationSyncButton notification={notification} onRestarted={onRestarted} />
    </li>
  )
}
