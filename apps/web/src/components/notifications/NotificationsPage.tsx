'use client'

import dynamic from 'next/dynamic'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  EmptyState,
  PageHeader,
  SaraIcon,
  SegmentedControl,
  Skeleton,
  cn,
  type IconName,
} from '@/design-system'
import {
  dismissNotification,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  markNotificationUnread,
  type NotificationListState,
  type UserNotification,
} from '@/lib/api/notifications'
import { resolveClientTimezone, subscribeToTimezoneChange } from '@/lib/locale-cookie'
import {
  formatNotificationDateTime,
  localizeNotification,
  type NotificationTranslator,
} from './notification-copy'
import { useNotifications } from './NotificationProvider'
import { RestartIntegrationSyncButton } from './RestartIntegrationSyncButton'
import styles from './NotificationsPage.module.css'

const PreparedApprovalContent = dynamic(() => import('@/features/chat/panes/conversation/ChatUserApprovalBlock')
  .then(module => module.PreparedApprovalContent))

type TabKey = 'unread' | 'all' | 'issues' | 'test'

/* Labels come from the `notifications` catalogue (`page.tabs.*`), keyed by the tab itself. */
const TABS: Array<{ key: TabKey; state: NotificationListState }> = [
  { key: 'unread', state: 'unread' },
  { key: 'all', state: 'all' },
  { key: 'issues', state: 'issues' },
  { key: 'test', state: 'test' },
]

function notificationIcon(notification: UserNotification): IconName {
  if (notification.severity === 'error') return 'status.warning'
  if (notification.type === 'task.review_ready') return 'action.approve'
  return 'navigation.notifications'
}

export function NotificationsPage() {
  const t = useTranslations('notifications')
  const translate = t as unknown as NotificationTranslator
  const locale = useLocale()
  const { refreshNotifications } = useNotifications()
  const [timeZone, setTimeZone] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<TabKey | null>(null)
  const requestRef = useRef(0)
  const [notifications, setNotifications] = useState<UserNotification[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  // Which failure to state, never Core's own English message.
  const [error, setError] = useState<'load' | 'action' | null>(null)

  useEffect(() => {
    const restoreTab = () => {
      const tab = new URLSearchParams(window.location.search).get('tab')
      setActiveTab(TABS.some((item) => item.key === tab) ? (tab as TabKey) : 'unread')
    }
    restoreTab()
    window.addEventListener('popstate', restoreTab)
    return () => window.removeEventListener('popstate', restoreTab)
  }, [])

  const chooseTab = (tab: TabKey) => {
    const url = new URL(window.location.href)
    url.searchParams.set('tab', tab)
    window.history.pushState(null, '', url.pathname + url.search + url.hash)
    setActiveTab(tab)
  }

  useEffect(() => {
    const applyTimezone = () => setTimeZone(resolveClientTimezone())
    applyTimezone()
    return subscribeToTimezoneChange(applyTimezone)
  }, [])

  const activeState = useMemo(
    () => TABS.find((tab) => tab.key === activeTab)?.state || 'unread',
    [activeTab]
  )

  const loadNotifications = useCallback(
    async (options: { cursor?: string | null; append?: boolean } = {}) => {
      const request = ++requestRef.current
      if (options.append) setLoadingMore(true)
      else setLoading(true)
      setError(null)
      try {
        const response = await listNotifications({
          state: activeState,
          limit: 30,
          cursor: options.cursor || null,
          locale,
        })
        if (requestRef.current !== request) return
        setNotifications((current) =>
          options.append ? [...current, ...response.notifications] : response.notifications
        )
        setNextCursor(response.next_cursor)
      } catch (loadError) {
        if (requestRef.current !== request) return
        console.error('[Notifications] Failed to load notifications', loadError)
        setError('load')
      } finally {
        if (requestRef.current === request) {
          setLoading(false)
          setLoadingMore(false)
        }
      }
    },
    [activeState, locale]
  )

  useEffect(() => {
    if (activeTab === null) return
    void loadNotifications()
    return () => {
      requestRef.current += 1
    }
  }, [loadNotifications, activeTab])

  const mutateRow = useCallback(
    async (operation: () => Promise<unknown>) => {
      try {
        await operation()
      } catch (actionError) {
        console.error('[Notifications] Failed to update a notification', actionError)
        setError('action')
        return
      }
      await Promise.all([loadNotifications(), refreshNotifications()])
    },
    [loadNotifications, refreshNotifications]
  )

  return (
    <div className={styles.page}>
      <PageHeader
        title={t('page.title')}
        actions={
          <>
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.refresh"
              onClick={() => void loadNotifications()}
              disabled={loading}
            >
              {t('page.refresh')}
            </Button>
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.approveAll"
              onClick={() => void mutateRow(() => markAllNotificationsRead())}
            >
              {t('page.markAllRead')}
            </Button>
          </>
        }
      />

      <SegmentedControl
        className={styles.tabs}
        semantics="group"
        label={t('page.tabsLabel')}
        options={TABS.map((tab) => ({ value: tab.key, label: t(`page.tabs.${tab.key}`) }))}
        value={activeTab ?? ''}
        onValueChange={(value) => chooseTab(value as TabKey)}
        onReselect={(value) => chooseTab(value as TabKey)}
        narrow="scroll"
      />

      {error ? (
        <Alert
          tone="danger"
          density="compact"
          icon="status.danger"
          description={error === 'load' ? t('page.loadError') : t('page.actionError')}
        />
      ) : null}

      {loading ? (
        <div
          className={styles.surface}
          role="status"
          aria-busy="true"
          aria-label={t('page.loading')}
        >
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className={styles.row}>
              <div className={styles.markSkeleton}>
                <Skeleton size="md" />
              </div>
              <div className={styles.text}>
                <div className={styles.titleSkeleton}>
                  <Skeleton size="sm" />
                </div>
                <Skeleton size="xs" />
              </div>
            </div>
          ))}
        </div>
      ) : notifications.length === 0 ? (
        <div className={styles.surface}>
          <EmptyState
            state="empty"
            presentation="first-use"
            icon="navigation.notifications"
            title={t(`page.empty.${activeTab ?? 'unread'}`)}
            description={null}
          />
        </div>
      ) : (
        <ul className={styles.surface}>
          {notifications.map((notification) => {
            const unread = !notification.read_at
            const copy = localizeNotification(notification, translate)
            const markLabel = unread ? t('page.actions.markRead') : t('page.actions.markUnread')
            return (
              <li
                key={notification.id}
                className={cn(styles.row, styles.item)}
                data-unread={unread || undefined}
              >
                <span
                  className={styles.mark}
                  data-tone={notification.severity === 'error' ? 'danger' : 'info'}
                >
                  <SaraIcon name={notificationIcon(notification)} size="md" decorative />
                </span>
                <div className={styles.text}>
                  <div className={styles.head}>
                    <h2 className={styles.title}>
                      {unread ? (
                        <span className={styles.dot} role="img" aria-label={t('page.unread')} />
                      ) : null}
                      {copy.title}
                    </h2>
                    <time className={styles.time} dateTime={notification.created_at}>
                      {formatNotificationDateTime(locale, notification.created_at, timeZone)}
                    </time>
                  </div>
                  {copy.body ? <p className={styles.body}>{copy.body}</p> : null}
                  {notification.approvals?.map(approval => <PreparedApprovalContent key={approval.revision} approval={approval} />)}
                </div>

                <div className={styles.actions}>
                  <RestartIntegrationSyncButton
                    notification={notification}
                    onRestarted={async () => {
                      await Promise.all([loadNotifications(), refreshNotifications()])
                    }}
                  />
                  {notification.href ? (
                    <Button
                      asChild
                      iconOnly
                      icon="navigation.external"
                      variant="ghost"
                      size="sm"
                      aria-label={t('page.actions.open')}
                      title={t('page.actions.open')}
                    >
                      <Link
                        href={notification.href}
                        onClick={() => {
                          if (unread) void mutateRow(() => markNotificationRead(notification.id))
                        }}
                      />
                    </Button>
                  ) : null}
                  <Button
                    iconOnly
                    icon="action.approve"
                    variant="ghost"
                    size="sm"
                    title={markLabel}
                    aria-label={markLabel}
                    onClick={() =>
                      void mutateRow(() =>
                        unread
                          ? markNotificationRead(notification.id)
                          : markNotificationUnread(notification.id)
                      )
                    }
                  />
                  <Button
                    iconOnly
                    icon="action.close"
                    variant="ghost"
                    size="sm"
                    title={t('page.actions.dismiss')}
                    aria-label={t('page.actions.dismiss')}
                    onClick={() => void mutateRow(() => dismissNotification(notification.id))}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {nextCursor ? (
        <Button
          variant="neutral"
          className={styles.more}
          loading={loadingMore}
          onClick={() => void loadNotifications({ cursor: nextCursor, append: true })}
        >
          {t('page.loadMore')}
        </Button>
      ) : null}
    </div>
  )
}
