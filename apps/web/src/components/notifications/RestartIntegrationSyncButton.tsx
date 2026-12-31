'use client'

import Link from 'next/link'
import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Alert, Button } from '@/design-system'
import { restartIntegrationAccountSync } from '@/lib/api/integrations'
import type { UserNotification } from '@/lib/api/notifications'

import styles from './RestartIntegrationSyncButton.module.css'

/** Both notification surfaces use the account settings route already used by Integrations. */
export function RestartIntegrationSyncButton({
  notification,
  onRestarted,
}: {
  notification: UserNotification
  onRestarted: () => Promise<void>
}) {
  const t = useTranslations('notifications.types.integrationIssue')
  const [state, setState] = useState<'idle' | 'pending' | 'done' | 'error' | 'unavailable'>('idle')
  const [refreshFailed, setRefreshFailed] = useState(false)
  const inFlight = useRef(false)
  const provider = notification.metadata?.provider
  const accountId = notification.metadata?.account_id
  if (
    notification.type !== 'integration.issue' ||
    notification.metadata?.error_class !== 'sync_stopped' ||
    notification.resolved_at ||
    typeof accountId !== 'string' ||
    !['imap', 'google', 'microsoft'].includes(provider)
  )
    return null

  const restartFailed = state === 'error'

  return (
    <div className={styles.root}>
      <Button
        variant="secondary"
        size="sm"
        loading={state === 'pending'}
        disabled={state === 'done' || state === 'unavailable'}
        onClick={async () => {
          if (inFlight.current || state === 'done' || state === 'unavailable') return
          inFlight.current = true
          setState('pending')
          setRefreshFailed(false)
          try {
            await restartIntegrationAccountSync(provider, accountId)
            setState('done')
            try {
              await onRestarted()
            } catch {
              setRefreshFailed(true)
            }
          } catch (error) {
            setState(
              error instanceof Error && error.message === 'ACCOUNT_SYNC_UNAVAILABLE'
                ? 'unavailable'
                : 'error'
            )
          } finally {
            inFlight.current = false
          }
        }}
      >
        {t(
          state === 'pending'
            ? 'restarting'
            : state === 'done'
              ? 'restarted'
              : state === 'unavailable'
                ? 'restartUnavailable'
                : 'restart'
        )}
      </Button>
      {state === 'unavailable' ? (
        <Alert tone="warning" density="compact">
          {t('restartUnavailableReason')}{' '}
          <Link className={styles.link} href="/settings/integrations">
            {t('reviewAccount')}
          </Link>
        </Alert>
      ) : null}
      {restartFailed ? (
        <Alert tone="danger" density="compact" description={t('restartFailed')} />
      ) : null}
      {refreshFailed ? (
        <Alert tone="danger" density="compact" description={t('restartRefreshFailed')} />
      ) : null}
    </div>
  )
}
