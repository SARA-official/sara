'use client'

/**
 * The task's conversation, at the end of the drawer's scrolling body.
 *
 * This is the one block below the divider that is not one of the canon's five sections. It is
 * drawn from its own request — `data/use-task-comments.ts` — because a comment is the answer to
 * "why is this stuck", and a task detail that ends after the description leaves the reader with
 * the question and no way to ask it. The list read model still publishes no comments: one open
 * task's thread is fetched, not every task's.
 *
 * What the canon draws and this does not:
 *
 * - **No "New" divider.** The canon marks unread comments with one. No backend field publishes a
 *   read state, so every comment would sit under it or none would, and a marker that is always
 *   wrong is worse than no marker.
 * - **No screenshot attachments.** There is no endpoint to attach one to.
 * - **No quoted block.** The canon's `c.quote` has no field behind it either.
 *
 * Those three are absences, not stubs. Where the backend publishes nothing, the surface renders
 * less.
 *
 * Two rules this file keeps that are easy to break: it never prints an id — a comment's id is its
 * React key and the parent a reply is sent under, and it reaches no rendered string (UI-004) — and
 * it never formats a time itself. `toRelativeTimeParts` does arithmetic and `formatRelative` does
 * the words, which is the only route a time on this surface may take.
 */

import { useLocale, useTranslations } from 'next-intl'

import { Avatar, Button, cn } from '@/design-system'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatRelative } from '@/i18n/formats'

import { useTaskComments } from '../../data/use-task-comments'
import { authorInitials, toRelativeTimeParts, type TaskCommentView } from '../../model/comments'
import type { TaskDetailView } from '../../model/read-model'
import { SectionFailure, SectionLoading } from './SectionStates'
import styles from './TaskComments.module.css'

interface TaskCommentsProps {
  task: TaskDetailView
}

export interface TaskCommentRowProps {
  comment: TaskCommentView
  /** The comment a reply to this one is attached to — the thread's root, never a reply. */
  threadRootId: string
  now: number
  /** What a comment of the reader's own that the server has not acknowledged is called. */
  pendingAuthorName: string
  onReply: (target: { commentId: string; authorName: string }) => void
}

export function TaskCommentRow({
  comment,
  threadRootId,
  now,
  pendingAuthorName,
  onReply,
}: TaskCommentRowProps) {
  const t = useTranslations('tasks')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE

  /* A comment on its way to the server is the reader's own by construction, and the backend has
     not yet said what it calls them. The reader's own pronoun is the honest name for that row. */
  const authorName = comment.pending ? pendingAuthorName : comment.authorName
  const initials = comment.pending ? authorInitials(pendingAuthorName) : comment.authorInitials

  /* The backend's own subtitle when it published one; otherwise the kind, which it always
     publishes. A user and an AI employee are not interchangeable and the reader is told which. */
  const role = comment.authorSubtitle ?? t(`detail.comments.authorKind.${comment.authorKind}`)

  const elapsed = toRelativeLabel(locale, comment.createdAt, now)

  return (
    <li className={styles.threadItem}>
      <article className={cn(styles.comment, comment.pending && styles.commentPending)}>
        <Avatar
          decorative
          name={comment.authorAvatarUrl || !comment.pending ? comment.authorName : pendingAuthorName}
          size="xs"
          src={comment.authorAvatarUrl ?? undefined}
        />

        <div className={styles.commentMain}>
          <div className={styles.byline}>
            <span className={styles.authorName}>{authorName}</span>
            <span className={styles.authorRole}>{role}</span>
            {elapsed ? <span className={styles.time}>{elapsed}</span> : null}
          </div>

          <div className={styles.body}>
            <MarkdownBody content={comment.body} images="alt" density="compact" />
          </div>

          {/* Replying to a reply attaches to the same thread root — the canon threads one level —
              while the chip names the user actually being answered. */}
          <span className={styles.replyButton}>
            <Button
              appearance="link"
              flush
              hitArea="always"
              onClick={() => onReply({ commentId: threadRootId, authorName })}
              size="xs"
              type="button"
              variant="ghost"
            >
              {t('detail.comments.reply')}
            </Button>
          </span>
        </div>
      </article>

      {comment.replies.length > 0 ? (
        <ul className={styles.replies}>
          {comment.replies.map((reply) => (
            <TaskCommentRow
              comment={reply}
              key={reply.id}
              now={now}
              onReply={onReply}
              pendingAuthorName={pendingAuthorName}
              threadRootId={threadRootId}
            />
          ))}
        </ul>
      ) : null}
    </li>
  )
}

/** How long ago a comment was written, or null when the stored instant cannot be read. */
function toRelativeLabel(
  locale: Parameters<typeof formatRelative>[0],
  createdAt: string,
  now: number
): string | null {
  const parts = toRelativeTimeParts(createdAt, now)
  if (!parts) return null
  return formatRelative(locale, parts.value, parts.unit)
}

export function TaskComments({ task }: TaskCommentsProps) {
  const t = useTranslations('tasks')
  /* One panel renders `tasks.*` and `errors.*`; a namespaced translator would print the second as
     its own key name. The same reason the drawer itself holds both translators. */
  const root = useTranslations()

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

  /* Read once per render rather than per row, so every relative time in one paint agrees. */
  const now = Date.now()

  const assigneeName = task.assignee.present ? task.assignee.label : null
  const pendingAuthorName = t('detail.comments.you')

  return (
    <section className={styles.section} data-sara-tasks-section="comments">
      <hr className={styles.divider} />

      <div className={styles.heading}>
        <h2 className={styles.title}>{t('detail.comments.title')}</h2>
        {/* The count is stated only once there is something to count. */}
        {count > 0 ? (
          <span className={styles.count}>{t('detail.comments.count', { count })}</span>
        ) : null}
      </div>

      {loading ? (
        <SectionLoading label={t('detail.comments.loading')} />
      ) : null}

      {/* A thread that could not be read is said so, not drawn as a thread with nothing in it:
          "no comments" and "we could not ask" are different answers (UI-003). The reason under it
          is the backend's own, and the control is the only move the reader has — a sentence that
          reports a failure without offering the retry leaves them re-opening the drawer to guess.
          `status` rather than `alert`: nothing of the reader's was lost here. */}
      {loadFailure ? (
        <SectionFailure
          failure={loadFailure}
          onRetry={retryLoad}
          title={t('detail.comments.error')}
        />
      ) : null}

      {!loading && !loadFailure && thread.length === 0 ? (
        <p className={styles.empty}>
          {assigneeName
            ? t('detail.comments.emptyWithAssignee', { name: assigneeName })
            : t('detail.comments.empty')}
        </p>
      ) : null}

      {thread.length > 0 ? (
        <ul className={styles.list}>
          {thread.map((comment) => (
            <TaskCommentRow
              comment={comment}
              key={comment.id}
              now={now}
              onReply={startReply}
              pendingAuthorName={pendingAuthorName}
              threadRootId={comment.id}
            />
          ))}
        </ul>
      ) : null}

      {/* A post that failed is reported next to the thread it did not join, in the backend's own
          words: `toTaskDetailFailure` carries the code, and the catalogue owns the sentence. */}
      {postFailure ? (
        <p className={styles.postFailure} role="alert">
          {root(postFailure.messageKey, postFailure.params)}
        </p>
      ) : null}

      {/* The comment is stored and the agent was not told — two facts, and the reader can only act
          on the second if it is said. `status` rather than `alert`: nothing of theirs was lost, so
          this must not interrupt the way a failed post does. Shown only when the backend actually
          claimed a skipped notification (UI-003: a partial success is neither a success nor a
          failure and is drawn as neither). */}
      {!runtimeNotified ? (
        <p className={styles.runtimeNotice} role="status">
          {t('detail.comments.runtimeNotNotified')}
        </p>
      ) : null}
    </section>
  )
}
