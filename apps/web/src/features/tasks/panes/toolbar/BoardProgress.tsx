'use client'

/**
 * The thin progress bar under the header buttons (spec 4.1): one filled segment per working status
 * group in its status colour over the grey remainder (to do and backlog), a card
 * on hover or focus with "7 of 25 done" and one row per segment in its colour. No text under the
 * bar. The design system has a single-value Progress only, so the stacked bar is drawn here.
 */
import { useTranslations } from 'next-intl'

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/design-system'

import type { BoardProgress as BoardProgressModel } from './contract'
import styles from './BoardProgress.module.css'

const LABEL_KEY = {
  done: 'header.segmentDone',
  review: 'header.segmentReview',
  inProgress: 'header.segmentProgress',
  todo: 'header.segmentTodo',
} as const

export function BoardProgress({ progress }: { progress: BoardProgressModel }) {
  const t = useTranslations('tasks')
  /* Owner (round 3): no bar for an empty board, and none while every task sits in one status group
     (a lone grey track reads as a scrollbar). It shows from two groups with tasks. */
  if (progress.total <= 0 || progress.segments.filter((segment) => segment.count > 0).length < 2) return null
  const summary = t('header.progressDone', {
    completed: progress.completed,
    total: progress.total,
  })
  return (
    <TooltipProvider delayDuration={100}>
      <Tooltip>
        <TooltipTrigger appearance="bare" asChild>
          <div aria-label={`${t('header.progress')}: ${summary}`} className={styles.bar} role="img" tabIndex={0}>
            {/* Done, review and in progress are filled in their status colours, each its share of
                the whole board; to do and backlog are the track that remains (prototype hBar). */}
            {progress.segments
              .filter((segment) => segment.key !== 'todo' && segment.count > 0)
              .map((segment) => (
                <span
                  className={styles.segment}
                  data-segment={segment.key}
                  key={segment.key}
                  style={{ inlineSize: `${((segment.count / progress.total) * 100).toFixed(2)}%` }}
                />
              ))}
          </div>
        </TooltipTrigger>
        <TooltipContent align="end" side="bottom">
          <div className={styles.card}>
            <p className={styles.head}>{summary}</p>
            {progress.segments.map((segment) => (
              <div className={styles.row} key={segment.key}>
                <span className={styles.swatch} data-segment={segment.key} />
                <span className={styles.rowLabel}>{t(LABEL_KEY[segment.key])}</span>
                <span className={styles.rowCount}>{segment.count}</span>
              </div>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
