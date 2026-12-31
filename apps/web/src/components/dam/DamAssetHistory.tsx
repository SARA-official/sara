'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'
import {
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Skeleton,
  StateNotice,
} from '@/design-system'
import { assetsAPI, isLinkableEntityType, type AssetHistoryEntry } from '@/lib/api/assets'
import { DamLoading } from './DamLoading'
import styles from './DamDetailInspector.module.css'

/** Plain words for the recorded actions (never the raw action code). */
const HISTORY_ACTION_KEYS: Record<
  string,
  'upload' | 'download' | 'delete' | 'versionCreate' | 'versionDelete' | 'process'
> = {
  upload: 'upload',
  upload_finalize: 'upload',
  ingest_init: 'upload',
  ingest_finalize: 'upload',
  download: 'download',
  delete: 'delete',
  version_create: 'versionCreate',
  version_delete: 'versionDelete',
  process: 'process',
}

/**
 * The file history ("Verlauf"): uploads, edits and every link and unlink, newest first. One item of
 * the inspector's accordion, which owns the open state; nothing is fetched while it is closed.
 */
export function DamAssetHistory({ assetId, open }: { assetId: string; open: boolean }) {
  const t = useTranslations('dam')
  const format = useFormatter()
  const history = useQuery({
    queryKey: ['dam-asset-history', assetId],
    queryFn: () => assetsAPI.getHistory(assetId),
    enabled: open,
    staleTime: 10_000,
    retry: false,
  })

  const line = (entry: AssetHistoryEntry): string => {
    if (entry.link) {
      const type = isLinkableEntityType(entry.link.entity_type)
        ? t(`links.types.${entry.link.entity_type}`)
        : entry.link.entity_type
      const name = entry.link.label || t('links.deletedRecord')
      return t(entry.link.operation === 'link' ? 'history.linked' : 'history.unlinked', {
        type,
        name,
      })
    }
    if (entry.action === 'update') {
      return entry.fields.length
        ? t('history.updateFields', { fields: entry.fields.join(', ') })
        : t('history.update')
    }
    const key = HISTORY_ACTION_KEYS[entry.action]
    return key ? t(`history.actions.${key}`) : t('history.update')
  }

  return (
    <AccordionItem value="history">
      <AccordionTrigger>{t('history.title')}</AccordionTrigger>
      <AccordionContent>
        {history.isLoading ? (
          <DamLoading label={t('history.loading')} className={styles.historyLoading}>
            <Skeleton size="xs" />
            <Skeleton size="xs" />
            <Skeleton size="xs" />
          </DamLoading>
        ) : history.isError ? (
          <StateNotice kind="error" message={t('history.failed')} />
        ) : history.data?.items.length ? (
          <ol className={styles.history}>
            {history.data.items.map((entry) => (
              <li key={entry.id}>
                <span className={styles.historyText}>
                  {line(entry)}
                  {entry.actor_type === 'system' ? (
                    <span className={styles.historyActor}> · {t('history.bySara')}</span>
                  ) : null}
                </span>
                <time dateTime={entry.created_at}>
                  {format.dateTime(new Date(entry.created_at), {
                    day: '2-digit',
                    month: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </time>
              </li>
            ))}
          </ol>
        ) : history.data ? (
          <StateNotice kind="empty" message={t('history.empty')} />
        ) : null}
      </AccordionContent>
    </AccordionItem>
  )
}
