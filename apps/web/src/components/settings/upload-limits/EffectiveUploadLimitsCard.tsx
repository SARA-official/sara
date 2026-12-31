'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { Alert, Button, Skeleton } from '@/design-system'
import {
  getEffectiveChatUploadLimits,
  type ChatUploadLimitField,
  type ChatUploadLimitSource,
  type EffectiveChatUploadLimits,
} from './api'
import styles from './upload-limits.module.css'

interface EffectiveUploadLimitsCardProps {
  initialPolicy?: EffectiveChatUploadLimits | null
  loadPolicy?: () => Promise<EffectiveChatUploadLimits>
}

const rows: Array<{
  field: ChatUploadLimitField
  format: (value: number, locale: string) => string
}> = [
  { field: 'maxFilesPerMessage', format: String },
  { field: 'maxFileBytes', format: formatBytes },
  { field: 'maxAggregateBytes', format: formatBytes },
]

function formatBytes(bytes: number, locale: string): string {
  const MiB = 1024 * 1024
  return bytes >= MiB
    ? `${Number((bytes / MiB).toFixed(1)).toLocaleString(locale, { maximumFractionDigits: 1 })} MiB`
    : `${bytes.toLocaleString(locale)} B`
}

function sourceLabel(source: ChatUploadLimitSource, t: ReturnType<typeof useTranslations>): string {
  switch (source) {
    case 'tenant_override':
      return t('source.workspaceOverride')
    case 'platform_default':
      return t('source.platformDefault')
    case 'product_default':
      return t('source.productDefault')
  }
}

export function EffectiveUploadLimitsCard({
  initialPolicy = null,
  loadPolicy = getEffectiveChatUploadLimits,
}: EffectiveUploadLimitsCardProps) {
  const t = useTranslations('settings.workspacePage.uploadLimits')
  const locale = useLocale()
  const [policy, setPolicy] = useState(initialPolicy)
  const [loading, setLoading] = useState(!initialPolicy)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setPolicy(await loadPolicy())
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('loadError'))
    } finally {
      setLoading(false)
    }
  }, [loadPolicy, t])

  useEffect(() => {
    if (!initialPolicy) void refresh()
  }, [initialPolicy, refresh])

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
        ) : loading && !policy ? (
          <>
            <Skeleton size="lg" />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </>
        ) : policy ? (
          <dl className={styles.rows}>
            {rows.map(({ field, format }) => {
              const details = policy.fields[field]
              return (
                <div key={field} className={styles.row}>
                  <dt className={styles.name}>
                    {t(`fields.${field}`)}
                    <span className={styles.note}>
                      {sourceLabel(details.source, t)} · {t('assignableMaximum')}{' '}
                      {format(details.platformMaximum, locale)}
                    </span>
                  </dt>
                  <dd className={styles.value}>{format(details.value, locale)}</dd>
                </div>
              )
            })}
          </dl>
        ) : null}
        <p className={styles.note}>{t('safetyCeiling')}</p>
      </SettingsGroup>
    </div>
  )
}
