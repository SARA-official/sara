'use client'

/**
 * Pagination, from `page_info` and nothing else (UI-007).
 *
 * Every number and every enabled state comes from the backend's own page description: the position
 * is `page` of `total_pages`, and the two arrows are enabled by `has_previous_page` and
 * `has_next_page` rather than by arithmetic on the page number. Computing `page > 1` locally would
 * be right almost always, and wrong exactly when it matters — a result that shrank between two
 * queries — and it would be wrong silently.
 *
 * Nothing is rendered for a single page. A control that can only be disabled is not a control, and
 * "Page 1 of 1" is a sentence the total above it already carries.
 */

import { useTranslations } from 'next-intl'

import { Button } from '@/design-system'

import type { TaskPageInfoView } from '../../model/read-model'
import styles from './TasksPagination.module.css'

export interface TasksPaginationProps {
  pageInfo: TaskPageInfoView
  onPageChange: (page: number) => void
  /** True while the shown rows still answer the previous query. Both arrows stand still. */
  stale?: boolean
}

export function TasksPagination({ pageInfo, onPageChange, stale = false }: TasksPaginationProps) {
  const t = useTranslations('tasks')

  if (pageInfo.totalPages <= 1) return null

  return (
    <nav aria-label={t('table.pagination.label')} className={styles.pagination}>
      <Button
        aria-label={t('table.pagination.previous')}
        disabled={stale || !pageInfo.hasPreviousPage}
        hitArea="always"
        icon="navigation.back"
        iconOnly
        onClick={() => onPageChange(pageInfo.page - 1)}
        size="xs"
        variant="ghost"
      />

      <span className={styles.position}>
        {t('table.pagination.position', {
          page: pageInfo.page,
          totalPages: pageInfo.totalPages,
        })}
      </span>

      <Button
        aria-label={t('table.pagination.next')}
        disabled={stale || !pageInfo.hasNextPage}
        hitArea="always"
        icon="navigation.forward"
        iconOnly
        onClick={() => onPageChange(pageInfo.page + 1)}
        size="xs"
        variant="ghost"
      />
    </nav>
  )
}
