'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { Alert, Button, Skeleton, StatTile } from '@/design-system'
import { getUploadQuotaUsage, type UploadQuotaUsage } from './api'
import styles from './upload-limits.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface UploadQuotaUsageCardProps {
  initialUsage?: UploadQuotaUsage | null
  loadUsage?: () => Promise<UploadQuotaUsage>
}

function formatBytes(bytes: number, locale: string): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  if (bytes <= 0) return '0 B'
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${Number((bytes / 1024 ** index).toFixed(1)).toLocaleString(locale, { maximumFractionDigits: 1 })} ${units[index]}`
}

function ratio(value: number, maximum: number, unknown: string, locale: string): string {
  if (maximum <= 0) return unknown
  return `${Number(((value / maximum) * 100).toFixed(1)).toLocaleString(locale, { maximumFractionDigits: 1 })}%`
}

export function UploadQuotaUsageCard({
  initialUsage = null,
  loadUsage = getUploadQuotaUsage,
}: UploadQuotaUsageCardProps) {
  const t = useTranslations('settings.workspacePage.uploadUsage')
  const locale = useLocale()
  const [snapshot, setSnapshot] = useState(initialUsage)
  const [loading, setLoading] = useState(!initialUsage)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setSnapshot(await loadUsage())
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('loadError'))
    } finally {
      setLoading(false)
    }
  }, [loadUsage, t])

  useEffect(() => {
    if (!initialUsage) void refresh()
  }, [initialUsage, refresh])

  return (
    <div className={styles.block}>
      <SettingsGroup
        padded
        wrapDescription
        title={t('title')}
        description={t('description')}
        headerAction={
          <Button
            iconOnly
            icon="action.refresh"
            variant="ghost"
            size="sm"
            onClick={() => void refresh()}
            loading={loading}
            aria-label={t('refresh')}
          />
        }
      >
        {error ? (
          <Alert tone="danger" icon="status.error" description={error} />
        ) : loading && !snapshot ? (
          <>
            <Skeleton size="lg" />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </>
        ) : snapshot ? (
          <>
            <div className={styles.tiles}>
              <UsageRow
                label={t('fields.logicalStorage')}
                value={formatBytes(snapshot.usage.storageLogicalBytes, locale)}
                maximum={formatBytes(snapshot.quotas.storageLogicalBytes, locale)}
                utilization={ratio(
                  snapshot.usage.storageLogicalBytes,
                  snapshot.quotas.storageLogicalBytes,
                  t('values.unknown'),
                  locale
                )}
              />
              <UsageRow
                label={t('fields.storedObjects')}
                value={snapshot.usage.storageObjectCount.toLocaleString(locale)}
                maximum={snapshot.quotas.storageObjectCount.toLocaleString(locale)}
                utilization={ratio(
                  snapshot.usage.storageObjectCount,
                  snapshot.quotas.storageObjectCount,
                  t('values.unknown'),
                  locale
                )}
              />
              <UsageRow
                label={t('fields.activeDraftBytes')}
                value={formatBytes(snapshot.usage.activeDraftBytes, locale)}
                maximum={formatBytes(snapshot.quotas.activeDraftBytes, locale)}
                utilization={ratio(
                  snapshot.usage.activeDraftBytes,
                  snapshot.quotas.activeDraftBytes,
                  t('values.unknown'),
                  locale
                )}
              />
              <UsageRow
                label={t('fields.dailyIngress')}
                value={formatBytes(snapshot.usage.ingressBytes24h, locale)}
                maximum={formatBytes(snapshot.quotas.dailyIngressBytes, locale)}
                utilization={ratio(
                  snapshot.usage.ingressBytes24h,
                  snapshot.quotas.dailyIngressBytes,
                  t('values.unknown'),
                  locale
                )}
              />
            </div>
            <div className={styles.notes}>
              <p>
                {t('reservedNow', {
                  bytes: formatBytes(snapshot.usage.reservedBytes, locale),
                  count: snapshot.usage.concurrentRequests.toLocaleString(locale),
                  maximum: snapshot.quotas.concurrentRequests.toLocaleString(locale),
                })}
              </p>
              <p>
                {t('drafts', {
                  current: snapshot.usage.activeDraftCount.toLocaleString(locale),
                  maximum: snapshot.quotas.activeDraftCount.toLocaleString(locale),
                })}
              </p>
              <p>
                {t('reclaimPending', {
                  count: snapshot.usage.reclaimPending.toLocaleString(locale),
                })}
              </p>
              <p>
                {t('reclaimFailed', { count: snapshot.usage.reclaimFailed.toLocaleString(locale) })}
              </p>
            </div>
            <p className={styles.note}>
              {t('measuredNote', {
                datetime: formatDisplayStamp(locale, snapshot.measuredAt, undefined, { style: STAMP.full, plain: true }),
              })}
            </p>
          </>
        ) : null}
      </SettingsGroup>
    </div>
  )
}

function UsageRow({
  label,
  value,
  maximum,
  utilization,
}: {
  label: string
  value: string
  maximum: string
  utilization: string
}) {
  const t = useTranslations('settings.workspacePage.uploadUsage')
  return (
    <StatTile
      size="sm"
      label={label}
      value={value}
      hint={t('ofMaximum', { utilization, maximum })}
    />
  )
}
