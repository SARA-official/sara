'use client'

import { useTranslations } from 'next-intl'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  Alert,
  Button,
  Card,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from '@/design-system'
import {
  listMemoryObjects,
  type MemoryObjectPage,
  type MemoryObjectType,
} from '@/lib/api/memory-inspection'
import styles from '../AiSettings.module.css'
import { MemoryObjectDetailPanel } from './MemoryObjectDetailPanel'
import { formatUtcMinute } from './memory-shared'

const PAGE_SIZE = 50

export interface MemoryObjectIndexPanelProps {
  objectType: MemoryObjectType
  loadObjects?: typeof listMemoryObjects
}

/**
 * Objects of one type that hold Atomic Units, newest memory first. Each row names the object,
 * how many units it holds, when the newest one was observed, and which labels are present --
 * enough to pick a subject for review without opening it.
 */
export function MemoryObjectIndexPanel({
  objectType,
  loadObjects = listMemoryObjects,
}: MemoryObjectIndexPanelProps) {
  const t = useTranslations('settings.memoryInspection')

  const [page, setPage] = useState<MemoryObjectPage | null>(null)
  const [offset, setOffset] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const retryTimers = useRef<ReturnType<typeof setTimeout>[]>([])
  const generation = useRef(0)

  const load = useCallback(
    (nextOffset: number) => {
      const current = ++generation.current
      retryTimers.current.forEach(clearTimeout)
      retryTimers.current = []
      setLoading(true)
      setError(null)
      setPage(null)
      setOffset(nextOffset)
      let requestSequence = 0
      const read = async (scheduleFollowups: boolean) => {
        const sequence = ++requestSequence
        try {
          const snapshot = await loadObjects({ objectType, limit: PAGE_SIZE, offset: nextOffset })
          if (generation.current !== current || sequence !== requestSequence) return
          setPage(snapshot)
          if (scheduleFollowups && snapshot.stale) {
            retryTimers.current = [2_000, 5_000, 10_000].map((delay) =>
              setTimeout(() => void read(false), delay)
            )
          } else if (!snapshot.stale) {
            retryTimers.current.forEach(clearTimeout)
            retryTimers.current = []
          }
        } catch (caught) {
          if (generation.current !== current || sequence !== requestSequence) return
          retryTimers.current.forEach(clearTimeout)
          retryTimers.current = []
          setError(caught instanceof Error ? caught.message : t('theObjectListCouldNotBeLoaded'))
        } finally {
          if (generation.current === current && sequence === requestSequence) setLoading(false)
        }
      }
      void read(true)
    },
    [loadObjects, objectType, t]
  )

  useEffect(() => {
    load(0)
    return () => {
      generation.current += 1
      retryTimers.current.forEach(clearTimeout)
      retryTimers.current = []
    }
  }, [load])

  if (error) {
    return (
      <Alert tone="danger" icon="status.error">
        <div className={styles.between}>
          <span>{error}</span>
          <Button variant="neutral" size="sm" leadingIcon="action.retry" onClick={() => void load(offset)}>
            {t('retry')}
          </Button>
        </div>
      </Alert>
    )
  }

  // Personal preferences and SARA's notes each have exactly one authenticated subject, so there
  // is no object choice to make. Keep unit pagination in the existing AU4-backed detail panel.
  if ((objectType === 'user' || objectType === 'tenant') && page?.objects[0]) {
    return <MemoryObjectDetailPanel objectType={objectType} objectId={page.objects[0].object_id} />
  }

  return (
    <div className={styles.stack} data-testid="memory-object-index">
      <p className={styles.help}>
        {page && page.total > 0
          ? t('indexSummary', {
              count: page.total,
              start: offset + 1,
              end: offset + page.objects.length,
            })
          : '\u00a0'}
      </p>
      <Card flush>
          <Table appearance="quiet" className={styles.wideTable}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('object')}</TableHead>
                <TableHead numeric>{t('units')}</TableHead>
                <TableHead>{t('latestUnit')}</TableHead>
                <TableHead>{t('labelsPresent')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody
              emptyColumnCount={4}
              emptyState={{
                state: 'empty',
                title: t('noObjectsOfThisTypeHoldAtomicUnitsYet'),
                description: null,
              }}
            >
              {!page || page.objects.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4}>
                    {page && !page.stale && page.total === 0 ? (
                      <p className={styles.help} data-testid="memory-index-empty">
                        {t('noObjectsOfThisTypeHoldAtomicUnitsYet')}
                      </p>
                    ) : (
                      <div className={styles.stack} aria-busy="true">
                        <Skeleton size="sm" />
                        <Skeleton size="sm" />
                        <Skeleton size="sm" />
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ) : (
                page.objects.map((row) => (
                  <TableRow key={row.object_ref_id}>
                    <TableCell>
                      <Link
                        href={`/settings/memory/${objectType}?object=${encodeURIComponent(row.object_id)}`}
                        className={styles.rowLink}
                      >
                        {objectType === 'user'
                          ? t('you')
                          : objectType === 'tenant'
                            ? t('sara')
                            : row.display_name}
                      </Link>
                      <span className={cn(styles.fact, styles.nowrap)}>{row.object_id}</span>
                    </TableCell>
                    <TableCell numeric>{row.unit_count}</TableCell>
                    <TableCell className={styles.nowrap}>
                      {formatUtcMinute(row.latest_observed_at)}
                    </TableCell>
                    <TableCell>
                      <span className={styles.help}>
                        {row.label_keys.join(', ')}
                      </span>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
      </Card>
      {page && page.total > PAGE_SIZE ? (
        <div className={styles.actionsStart}>
          <Button
            variant="neutral"
            size="sm"
            disabled={loading || offset === 0}
            onClick={() => void load(Math.max(0, offset - PAGE_SIZE))}
          >
            {t('previous')}
          </Button>
          <Button
            variant="neutral"
            size="sm"
            disabled={loading || offset + PAGE_SIZE >= page.total}
            onClick={() => void load(offset + PAGE_SIZE)}
          >
            {t('next')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
