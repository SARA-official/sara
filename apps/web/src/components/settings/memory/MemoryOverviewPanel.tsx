'use client'

import { useTranslations } from 'next-intl'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { OBJECT_WIKI_OBJECT_TYPES } from '@sara/contracts'

import {
  Alert,
  Badge,
  Button,
  Card,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from '@/design-system'
import {
  getMemoryOverviewSnapshot,
  MEMORY_OBJECT_TYPES,
  type MemoryOverviewRow,
  type MemoryOverviewSnapshot,
} from '@/lib/api/memory-inspection'
import styles from '../AiSettings.module.css'
import { formatUtcMinute } from './memory-shared'

export interface MemoryOverviewPanelProps {
  loadOverview?: () => Promise<MemoryOverviewSnapshot>
}

/**
 * Landing table of the Memory inspection surface: every subject type with how many objects hold
 * Atomic Units, how many units exist, and when memory last changed. Types with zero units stay
 * listed -- an empty type is a finding, not something to hide.
 */
export function MemoryOverviewPanel({
  loadOverview = getMemoryOverviewSnapshot,
}: MemoryOverviewPanelProps) {
  const t = useTranslations('settings.memoryInspection')

  const [rows, setRows] = useState<MemoryOverviewRow[] | null>(null)
  const retryTimers = useRef<ReturnType<typeof setTimeout>[]>([])
  const generation = useRef(0)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    const current = ++generation.current
    retryTimers.current.forEach(clearTimeout)
    retryTimers.current = []
    setError(null)
    const read = async (scheduleFollowups: boolean) => {
      try {
        const snapshot = await loadOverview()
        if (generation.current !== current) return
        // A cold cache returns the seven type rows before it has counted anything.
        const uncomputed = snapshot.stale && !snapshot.computed_at &&
          snapshot.object_types.every(row => row.object_count === 0 && row.unit_count === 0)
        setRows(uncomputed ? null : snapshot.object_types)
        if (scheduleFollowups && snapshot.stale) {
          retryTimers.current = [2_000, 5_000, 10_000].map((delay) =>
            setTimeout(() => {
              void read(false)
            }, delay)
          )
        } else if (!snapshot.stale) {
          retryTimers.current.forEach(clearTimeout)
          retryTimers.current = []
        }
      } catch (caught) {
        if (generation.current !== current) return
        retryTimers.current.forEach(clearTimeout)
        retryTimers.current = []
        setError(caught instanceof Error ? caught.message : t('theMemoryOverviewCouldNotBeLoaded'))
      }
    }
    void read(true)
  }, [loadOverview, t])

  useEffect(() => {
    load()
    return () => {
      generation.current += 1
      retryTimers.current.forEach(clearTimeout)
      retryTimers.current = []
    }
  }, [load])

  const visibleRows =
    rows ??
    MEMORY_OBJECT_TYPES.map((object_type) => ({
      object_type,
      object_count: 0,
      unit_count: 0,
      latest_observed_at: null,
      wiki_available: (OBJECT_WIKI_OBJECT_TYPES as readonly string[]).includes(object_type),
    }))

  if (error) {
    return (
      <Alert tone="danger" icon="status.error">
        <div className={styles.between}>
          <span>{error}</span>
          <Button variant="neutral" size="sm" leadingIcon="action.retry" onClick={() => void load()}>
            {t('retry')}
          </Button>
        </div>
      </Alert>
    )
  }

  return (
    <Card flush data-testid="memory-overview">
        <Table appearance="quiet" className={styles.wideTable}>
          <TableHeader>
            <TableRow>
              <TableHead>{t('objectType')}</TableHead>
              <TableHead numeric>{t('objectsWithUnits')}</TableHead>
              <TableHead numeric>{t('units')}</TableHead>
              <TableHead>{t('latestUnit')}</TableHead>
              <TableHead>{t('wiki')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody
            emptyColumnCount={5}
            emptyState={{ state: 'empty', title: t('objectType'), description: t('units') }}
          >
            {visibleRows.map((row) => (
              <TableRow key={row.object_type}>
                <TableCell>
                  <Link
                    href={`/settings/memory/${row.object_type}`}
                    className={cn(styles.rowLink, styles.rowLinkTarget)}
                  >
                    {t(`objectTypes.${row.object_type}`)}
                  </Link>
                </TableCell>
                <TableCell numeric>
                  {rows ? row.object_count : '–'}
                </TableCell>
                <TableCell numeric>
                  {rows ? row.unit_count : '–'}
                </TableCell>
                <TableCell className={styles.nowrap}>
                  {formatUtcMinute(row.latest_observed_at)}
                </TableCell>
                <TableCell>
                  {row.wiki_available ? (
                    <Badge size="xs" icon={false}>{t('wikiPages')}</Badge>
                  ) : (
                    <span className={styles.help}>{t('unitsOnly')}</span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
    </Card>
  )
}
