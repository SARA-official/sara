'use client'

/**
 * The drawer's one Activity block: a header with an All / Comments filter, then the task's history
 * entries (quiet lines with a dot) and its comment thread merged oldest first.
 *
 * It owns no data of its own. History comes from `useTaskHistory`, comments from `useTaskComments`
 * (the same hooks the composer in the footer reads), and a line or a comment is drawn by the pieces
 * `TaskHistory` and `TaskComments` already export, so posting, replying and the optimistic state
 * are exactly the existing ones.
 */

import { useCallback, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import { SegmentedControl } from '@/design-system'

import { useTaskComments } from '../../data/use-task-comments'
import { useTaskHistory } from '../../data/use-task-history'
import { toTaskDetailFailure } from '../../data/use-task-update'
import { toTaskHistoryRows } from '../../model/history'
import { taskKeys } from '../../model/query-keys'
import type { TaskDetailView } from '../../model/read-model'
import { SectionFailure, SectionLoading } from './SectionStates'
import { TaskCommentRow } from './TaskComments'
import { TaskHistoryLine } from './TaskHistory'
import { TechnicalDetails } from './TechnicalDetails'
import commentStyles from './TaskComments.module.css'
import styles from './TaskActivity.module.css'

type ActivityFilter = 'all' | 'comments'

export function TaskActivity({ task }: { task: TaskDetailView }) {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const queryClient = useQueryClient()

  const {
    thread,
    count,
    loading,
    loadFailure,
    postFailure,
    runtimeNotified,
    retryLoad,
    startReply,
  } = useTaskComments(task.id)
  const history = useTaskHistory(task.id)
  const historyRows = useMemo(() => toTaskHistoryRows(history.data ?? []), [history.data])
  const historyFailure = history.error ? toTaskDetailFailure(history.error) : null
  const retryHistory = useCallback(() => {
    void queryClient.refetchQueries({ queryKey: taskKeys.history(task.id) })
  }, [queryClient, task.id])

  /* Read once per render so every relative time in one paint agrees. */
  const now = Date.now()
  const pendingAuthorName = t('detail.comments.you')
  const assigneeName = task.assignee.present ? task.assignee.label : null

  const entries = useMemo(() => {
    const events = filter === 'all'
      ? historyRows.map((row) => ({ kind: 'event' as const, at: Date.parse(row.at), row }))
      : []
    const comments = thread.map((comment) => ({
      kind: 'comment' as const,
      at: Date.parse(comment.createdAt),
      comment,
    }))
    return [...events, ...comments].sort((a, b) => (a.at || 0) - (b.at || 0))
  }, [filter, historyRows, thread])

  const allCount = historyRows.length + count
  const options = [
    { value: 'all', label: t('detail.activity.filterAll', { count: allCount }) },
    { value: 'comments', label: t('detail.activity.filterComments', { count }) },
  ]
  const changeFilter = (value: string) => setFilter(value === 'comments' ? 'comments' : 'all')

  const nothing = !loading && !loadFailure && entries.length === 0

  return (
    <section
      className={`${commentStyles.section} ${styles.section}`}
      data-sara-tasks-section="activity"
    >
      <div className={styles.header}>
        <h2 className={styles.title}>{t('detail.activity.title')}</h2>
        <SegmentedControl
          label={t('detail.activity.filterLabel')}
          onValueChange={changeFilter}
          options={options}
          size="compact"
          value={filter}
        />
      </div>

      {loading ? (
        <SectionLoading label={t('detail.comments.loading')} rows={3} />
      ) : null}

      {loadFailure ? (
        <SectionFailure
          failure={loadFailure}
          onRetry={retryLoad}
          title={t('detail.comments.error')}
        />
      ) : null}

      {historyFailure && filter === 'all' ? (
        <SectionFailure
          failure={historyFailure}
          onRetry={retryHistory}
          title={t('detail.activity.error')}
        />
      ) : null}

      {nothing ? (
        <p className={commentStyles.empty}>
          {filter === 'comments'
            ? assigneeName
              ? t('detail.comments.emptyWithAssignee', { name: assigneeName })
              : t('detail.comments.empty')
            : t('detail.activity.empty')}
        </p>
      ) : null}

      {entries.length > 0 ? (
        <ul className={styles.list}>
          {entries.map((entry) =>
            entry.kind === 'event' ? (
              <TaskHistoryLine key={`event:${entry.row.id}`} row={entry.row} />
            ) : (
              <TaskCommentRow
                comment={entry.comment}
                key={`comment:${entry.comment.id}`}
                now={now}
                onReply={startReply}
                pendingAuthorName={pendingAuthorName}
                threadRootId={entry.comment.id}
              />
            )
          )}
        </ul>
      ) : null}

      {postFailure ? (
        <p className={commentStyles.postFailure} role="alert">
          {root(postFailure.messageKey, postFailure.params)}
        </p>
      ) : null}

      {!runtimeNotified ? (
        <p className={commentStyles.runtimeNotice} role="status">
          {t('detail.comments.runtimeNotNotified')}
        </p>
      ) : null}

      {historyRows.length > 0 && filter === 'all' ? (
        <TechnicalDetails data={history.data} label={t('detail.activity.technicalDetails')} />
      ) : null}
    </section>
  )
}
