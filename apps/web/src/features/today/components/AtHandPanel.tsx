'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useId, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'

import { Avatar, Button, Card, Checkbox, PanelCard, Progress, SaraIcon, Skeleton } from '@/design-system'

import type { UiLocale } from '@sara/contracts/src/locale'
import { recordStartResume } from '@/lib/api/start'
import { updateTask } from '@/lib/api/tasks'

import type { TodayBriefPage } from '../contract/brief'

import { formatStamp } from '../format'
import styles from './AtHandPanel.module.css'
import { StandInfo } from './StandInfo'
import { SOURCE_ICON } from './source-icon'

/**
 * Content of the right-hand "At hand" column. State-aware: ticking a task updates the open count,
 * and the "prepared" line under the resume card only shows while the item it points to is on the page.
 */
export function AtHandPanel({
  atHand,
  unread,
  itemIds,
  footer,
  recentTotal,
  onMoreRecent,
}: {
  atHand: TodayBriefPage['atHand']
  /** No page yet (`awaiting`) or none could be read (`failed`): no counts are drawn, an unknown number is not zero. */
  unread?: 'awaiting' | 'failed'
  itemIds: ReadonlySet<string>
  /** Closes the column (the test-data block sits here, after everything else). */
  footer?: React.ReactNode
  recentTotal?: number
  onMoreRecent?: () => Promise<void>
}) {
  const t = useTranslations('today')
  const rootT = useTranslations()
  const locale = useLocale() as UiLocale
  const router = useRouter()
  const queryClient = useQueryClient()
  const [done, setDone] = useState<ReadonlySet<string>>(new Set())
  const [recentLimit, setRecentLimit] = useState(6)
  const recentListId = useId()
  const recent = atHand.recent.slice(0, recentLimit)
  const totalRecent = recentTotal ?? atHand.recent.length
  const nextRecentCount = Math.min(6, totalRecent - recent.length)
  /* Ticking writes through the task API; a failed write puts the box back (no inline error). The
     page is read again afterwards, so the tick survives a reload. */
  const toggleTask = async (task: TodayBriefPage['atHand']['tasks']['items'][number]) => {
    const was = done.has(task.id)
    setDone((current) => {
      const next = new Set(current)
      if (was) next.delete(task.id)
      else next.add(task.id)
      return next
    })
    try {
      await updateTask(task.id, { status: was ? 'todo' : 'done' })
      await queryClient.invalidateQueries({ queryKey: ['today'] })
    } catch {
      setDone((current) => {
        const next = new Set(current)
        if (was) next.add(task.id)
        else next.delete(task.id)
        return next
      })
    }
  }
  /* The resume point is recorded through the existing door, then the place opens. The write is
     bookkeeping: navigation happens either way. */
  const resume = atHand.resume
  const hasResumeObject=Boolean(resume.resume_write?.entity_type?.trim()&&resume.resume_write?.entity_id?.trim())
  const resumeTitle = hasResumeObject ? (resume.title_key ? rootT(resume.title_key) : resume.title) : ''
  const continueResume = async () => {
    if (!resume.href) return
    if (resume.resume_write) {
      try {
        await recordStartResume({
          route: resume.resume_write.route,
          entity_type: resume.resume_write.entity_type,
          entity_id: resume.resume_write.entity_id,
          timestamp: resume.resume_write.timestamp,
        })
      } catch {
        // bookkeeping only
      }
    }
    router.push(resume.href)
  }
  const openCount = atHand.tasks.items.filter((task) => !done.has(task.id)).length
  const showPrepared =
    !!atHand.resume.prepared && (!atHand.resume.relatedItemId || itemIds.has(atHand.resume.relatedItemId))

  return (
    <>
      {resumeTitle || atHand.recent.length ? <PanelCard tone="inset" title={t(resumeTitle?'atHand.leftOff':'atHand.recent')} aside={<>{resumeTitle ? formatStamp(atHand.resume.stamp, locale) : null}<StandInfo parts={resumeTitle?['start_continue', 'start_context']:['start_context']} /></>}>
        {resumeTitle ? (
        <Card>
        <div className={styles.resume}>
          <h3 className={styles.resumeTitle}>{resumeTitle}</h3>
          {atHand.resume.summary ? <p className={styles.text}>{atHand.resume.summary}</p> : null}
          {showPrepared ? (
            <div className={styles.prepared}>
              <Avatar name="SARA" size="xs" decorative />
              <span className={styles.preparedText}>{atHand.resume.prepared}</span>
              <Button variant="ghost" appearance="link" flush size="xs" trailingIcon="navigation.forward" aria-label={`${atHand.resume.prepared} ${t('atHand.seeIt')}`}>
                {t('atHand.seeIt')}
              </Button>
            </div>
          ) : null}
          {resume.href ? (
            <Button size="sm" trailingIcon="navigation.forward" onClick={() => void continueResume()}>
              {t('atHand.continue')}
            </Button>
          ) : null}
        </div>
        </Card>
        ) : null}
        {atHand.recent.length > 0 ? (
        <div className={styles.recent}>
          {resumeTitle ? <h3 className={styles.subTitle}>{t('atHand.recent')}</h3> : null}
          <p className={styles.subTitle}>{t('atHand.recentCount', { shown: recent.length, total: totalRecent })}</p>
          <ul className={styles.list} id={recentListId}>
            {recent.map((entry) => (
              <li key={entry.id} className={styles.row}>
                <span className={styles.iconCell}>
                  <SaraIcon name={SOURCE_ICON[entry.kind]} size="sm" decorative />
                </span>
                <span className={styles.rowBody}>
                  {entry.href ? (
                    <Link className={styles.rowTitle} href={entry.href}>{entry.title}</Link>
                  ) : (
                    <span className={styles.rowTitle}>{entry.title}</span>
                  )}
                  <span className={styles.when}>{formatStamp(entry.when, locale)}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className={styles.foot}>
          {nextRecentCount > 0 ? (
              <Button size="sm" variant="ghost" appearance="link" flush aria-controls={recentListId} onClick={() => { if (recentLimit >= atHand.recent.length && atHand.recent.length < totalRecent) void onMoreRecent?.(); setRecentLimit((limit) => limit + 6) }}>
                {t('showMore', { count: nextRecentCount })}
              </Button>
          ) : null}
          <Button asChild variant="ghost" appearance="link" tone="accent" flush size="sm">
            <a href="/history">{t('atHand.fullHistory')}</a>
          </Button>
          </div>
        </div>
        ) : null}
      </PanelCard> : null}

      <PanelCard title={t('atHand.tasks')} aside={<>{unread ? null : t('atHand.tasksOpen', { count: openCount })}<StandInfo parts={['tasks']} /></>}>
        {unread === 'awaiting' ? (
          <div className={styles.placeholders} aria-hidden="true"><Skeleton size="sm" /><Skeleton size="sm" /><Skeleton size="sm" /></div>
        ) : null}
        <ul className={styles.list}>
          {atHand.tasks.items.map((task) => {
            const checked = done.has(task.id)
            return (
              <li key={task.id} className={styles.row}>
                <span className={styles.checkCell}>
                  {/* The round mark means "done", as in the steps of /tasks. Only the mark ticks, not the line. */}
                  <Checkbox
                    shape="round"
                    size="sm"
                    flush
                    checked={checked}
                    aria-label={checked ? t('atHand.markOpen') : t('atHand.markDone')}
                    title={checked ? t('atHand.markOpen') : t('atHand.markDone')}
                    onCheckedChange={() => void toggleTask(task)}
                  />
                </span>
                <span className={styles.rowBody}>
                  <span className={styles.rowTitle} data-done={checked ? 'true' : 'false'}>
                    {task.title}
                  </span>
                  <span className={styles.rowMeta} data-tone={checked ? 'neutral' : task.tone}>
                    {task.meta}
                  </span>
                </span>
              </li>
            )
          })}
        </ul>
        <div>
          <Button asChild variant="ghost" appearance="link" tone="accent" flush size="sm">
            <a href="/tasks">{unread ? t('atHand.allTasksUncounted') : t('atHand.allTasks', { count: atHand.tasks.total })}</a>
          </Button>
        </div>
      </PanelCard>

      {atHand.priorities.length > 0 ? (
      <PanelCard
        title={t('atHand.thisWeek')}
        aside={<>{t('atHand.priorities', { count: atHand.priorities.length })}<StandInfo parts={['weekly_priorities']} /></>}
      >
        <ul className={styles.list}>
          {atHand.priorities.map((priority) => (
            <li key={priority.id} className={styles.priority}>
              <div className={styles.priorityHead}>
                <span className={styles.rowTitle}>{priority.title}</span>
                {priority.total ? (
                  <span className={styles.priorityOf}>
                    {t('atHand.priorityDone', { done: priority.done ?? 0, total: priority.total })}
                  </span>
                ) : null}
              </div>
              {priority.total ? (
                <Progress
                  size="xs"
                  visuallyHiddenHeader
                  label={priority.title}
                  statusText={t('atHand.priorityDone', { done: priority.done ?? 0, total: priority.total })}
                  value={priority.done ?? 0}
                  max={priority.total}
                />
              ) : null}
              {priority.next ? <span className={styles.rowMeta}>{t('atHand.next', { text: priority.next })}</span> : null}
            </li>
          ))}
        </ul>
      </PanelCard>
      ) : null}
      {footer}
    </>
  )
}
