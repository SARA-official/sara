'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, AlertDescription, AlertTitle, Button } from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { API_TRANSPORT_FAILURE_EVENT } from '@/lib/api/read-retry'
import { runWithRequestDeadline } from '@/lib/api/request-deadline'
import styles from './AvailabilityOverlay.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const PROBE_INTERVAL_MS = 5_000
// Match the product's brief success notice.
const RECOVERY_NOTICE_MS = 2_500

type PublishStatus = { publishing: boolean; since?: string | null }
type Outage = {
  kind: 'outage'
  since: number
  publish: PublishStatus | null
  dismissed: boolean
}
type Notice = Outage | { kind: 'recovered' }

async function readProbe<T>(url: string, signal: AbortSignal): Promise<T | null> {
  try {
    return await runWithRequestDeadline(
      {
        signal,
        timeoutMs: PROBE_INTERVAL_MS,
        timeoutMessage: 'Availability probe timed out.',
      },
      async ({ signal: requestSignal }) => {
        const response = await fetch(url, { signal: requestSignal, cache: 'no-store' })
        return response.ok ? ((await response.json()) as T) : null
      }
    )
  } catch {
    return null
  }
}

export function AvailabilityOverlay() {
  const t = useTranslations('common.availability')
  const [notice, setNotice] = useState<Notice | null>(null)
  const recovered = notice?.kind === 'recovered'

  useEffect(() => {
    const lifetime = new AbortController()
    const { signal } = lifetime
    const healthUrl = `${getApiBaseUrl()}/health?chat=1`
    let lastStarted = 0
    let lastSettled = 0
    let checkingAfterTransportFailure = false
    let incident: { checkingPublish: boolean } | null = null

    function checkPublish(currentIncident: NonNullable<typeof incident>) {
      if (currentIncident.checkingPublish) return
      currentIncident.checkingPublish = true
      void readProbe<PublishStatus>('/demo-status', signal).then((publish) => {
        currentIncident.checkingPublish = false
        if (signal.aborted || currentIncident !== incident) return
        setNotice((current) => (current?.kind === 'outage' ? { ...current, publish } : current))
      })
    }

    async function checkHealth() {
      const probe = ++lastStarted
      const health = await readProbe<{ status?: string; chat_ready?: boolean }>(healthUrl, signal)
      if (signal.aborted || probe < lastSettled) return
      lastSettled = probe

      // Before S5, a serving Core is sufficient. An explicit chat readiness result takes precedence.
      const serving = health?.status === 'ok' || health?.status === 'degraded'
      if (serving && health?.chat_ready !== false) {
        if (incident) {
          incident = null
          setNotice({ kind: 'recovered' })
        }
        return
      }

      if (!incident) {
        incident = { checkingPublish: false }
        setNotice({ kind: 'outage', since: Date.now(), publish: null, dismissed: false })
      }

      checkPublish(incident)
    }

    const probe = () => {
      if (document.visibilityState === 'visible') void checkHealth()
    }
    const afterTransportFailure = () => {
      if (checkingAfterTransportFailure) return
      checkingAfterTransportFailure = true
      void checkHealth().finally(() => {
        checkingAfterTransportFailure = false
      })
    }

    document.addEventListener('visibilitychange', probe)
    window.addEventListener('online', probe)
    window.addEventListener('offline', afterTransportFailure)
    window.addEventListener(API_TRANSPORT_FAILURE_EVENT, afterTransportFailure)
    const interval = window.setInterval(probe, PROBE_INTERVAL_MS)
    probe()

    return () => {
      lifetime.abort()
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', probe)
      window.removeEventListener('online', probe)
      window.removeEventListener('offline', afterTransportFailure)
      window.removeEventListener(API_TRANSPORT_FAILURE_EVENT, afterTransportFailure)
    }
  }, [])

  useEffect(() => {
    if (!recovered) return
    const timeout = window.setTimeout(
      () => setNotice((current) => (current?.kind === 'recovered' ? null : current)),
      RECOVERY_NOTICE_MS
    )
    return () => window.clearTimeout(timeout)
  }, [recovered])

  const outage = notice?.kind === 'outage' && !notice.dismissed ? notice : null
  const publish = outage?.publish
  const updating = publish?.publishing === true
  const publishStart = updating && publish?.since ? Date.parse(publish.since) : NaN
  const startedAt = outage ? new Date(Number.isFinite(publishStart) ? publishStart : outage.since) : null
  const label = recovered ? t('recovered') : outage ? t(updating ? 'updating' : 'unreachable') : ''
  const since = startedAt
    ? t('since', { time: formatDisplayStamp(null, startedAt, undefined, { style: STAMP.short, plain: true }) })
    : ''

  return (
    <>
      <span className="sr-only" role="status" aria-atomic="true">
        {label} {since}
      </span>
      {label && (
        <div
          className={styles.overlay}
          data-sara-availability={recovered ? 'recovered' : updating ? 'updating' : 'unreachable'}
        >
          <Alert
            tone={recovered ? 'success' : 'amber'}
            density="compact"
            icon={recovered ? 'status.success' : 'status.warning'}
            role="group"
          >
            <div className={styles.row}>
              <div>
                <AlertTitle>{label}</AlertTitle>
                {startedAt && (
                  <AlertDescription>
                    <time dateTime={startedAt.toISOString()}>{since}</time>
                  </AlertDescription>
                )}
              </div>
              {outage && (
                <Button
                  variant="ghost"
                  size="md"
                  iconOnly
                  icon="action.close"
                  aria-label={t('dismiss')}
                  onClick={() =>
                    setNotice((current) =>
                      current?.kind === 'outage' ? { ...current, dismissed: true } : current
                    )
                  }
                />
              )}
            </div>
          </Alert>
        </div>
      )}
    </>
  )
}
