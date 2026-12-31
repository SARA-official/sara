'use client'

/**
 * The drawer's footer: one field for answering the task.
 *
 * It is pinned outside the scroller on purpose, which is the canon's own arrangement — header,
 * scrolling body, fixed footer. On a 390px phone a task with fifteen comments would otherwise put
 * the reply field a screen-height below the fold, so answering would begin with scrolling past the
 * whole conversation. The class that pins it comes from the drawer's own stylesheet and is handed
 * in, because the footer band is the drawer's layout and not this component's.
 *
 * It shares no props with the list beside it and does not need to: both call
 * `data/use-task-comments.ts`, and which comment is being replied to lives there rather than in
 * either pane. Pressing Reply in the thread therefore fills the chip above this field even though
 * the two components are not in one React subtree.
 *
 * The field grows with what is written and stops at roughly five lines. Below that it does not
 * scroll, above it it does — a field that grew without limit would push the thread off the top of
 * a phone screen, and one fixed at a single line hides the third sentence of a paragraph while it
 * is being written.
 */

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Button, SaraIcon, Textarea, cn } from '@/design-system'
import { assetsAPI } from '@/lib/api/assets'

import { useTaskComments } from '../../data/use-task-comments'
import styles from './TaskComments.module.css'

/**
 * Files attached from the composer.
 *
 * Core has no attachment on a comment (`POST /api/tasks/:id/comments` takes body, parent and
 * mentions only). So a file goes the existing way a file reaches a task: the DAM upload linked to
 * this task (`asset_entity_links`, type `task`, the same call the task's "Anhänge" section makes),
 * and the comment then names it with a link to the asset in the DAM. The file is therefore in the
 * task's attachments and the comment says which one it means.
 */
interface PendingFile {
  key: string
  file: File
}

/**
 * A keyboard key is not content.
 *
 * Named rather than written inline for the same reason `TaskDetail.tsx` names Escape and Tab: the
 * feature-wide guard forbids comparing anything against a capitalised string literal, and it is
 * right to — the shape it catches is text inference, and a key name only looks like one.
 */
const KEY_ENTER = 'Enter'
const KEY_ESCAPE = 'Escape'

interface TaskCommentComposerProps {
  taskId: string
  /** The drawer's footer band. Owned by `TaskDetail.module.css`; this component only wears it. */
  className?: string
  mobile?: boolean
}

export function TaskCommentComposer({ taskId, className, mobile = false }: TaskCommentComposerProps) {
  const t = useTranslations('tasks')
  const fieldId = useId()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState('')
  const [files, setFiles] = useState<PendingFile[]>([])
  const [uploading, setUploading] = useState(false)
  const [attachFailure, setAttachFailure] = useState<string | null>(null)

  const { post, posting, replyTarget, cancelReply } = useTaskComments(taskId)

  // Another task in the same drawer starts with an empty attachment list.
  useEffect(() => {
    setFiles([])
    setAttachFailure(null)
  }, [taskId])

  /*
   * The field's height is the content's height, recomputed on every change.
   *
   * Reset to `auto` first: a textarea's `scrollHeight` never shrinks below its current height, so
   * measuring without the reset would let the field grow and never come back down after a delete.
   * The five-line ceiling is the Textarea's `maxRows`, which is why nothing here caps it.
   */
  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${input.scrollHeight}px`
  }, [draft])

  const canSend = (draft.trim().length > 0 || files.length > 0) && !posting && !uploading

  const send = useCallback(async () => {
    if (!canSend) return
    if (files.length === 0) {
      post(draft)
      setDraft('')
      return
    }
    setUploading(true)
    setAttachFailure(null)
    const lines: string[] = []
    const left = [...files]
    try {
      while (left.length > 0) {
        const { file } = left[0]
        try {
          const asset = await assetsAPI.uploadDirect(file, {
            usage: 'dam',
            entity_links: [{ entity_type: 'task', entity_id: taskId }],
          })
          lines.push(
            t('detail.comments.attachmentLine', {
              name: file.name.replace(/[[\]]/g, ''),
              href: `/dam?asset=${encodeURIComponent(asset.id)}`,
            })
          )
          left.shift()
        } catch {
          // Files already uploaded stay on the task; the comment names them once it is sent.
          setAttachFailure(t('detail.comments.attachFailed', { name: file.name }))
          setFiles(left)
          if (lines.length > 0) setDraft((current) => [current.trim(), ...lines].filter(Boolean).join('\n\n'))
          return
        }
      }
      post([draft.trim(), ...lines].filter(Boolean).join('\n\n'))
      setDraft('')
      setFiles([])
    } finally {
      setUploading(false)
    }
  }, [canSend, draft, files, post, t, taskId])

  const addFiles = (list: FileList | null) => {
    const picked = Array.from(list ?? [])
    if (picked.length === 0) return
    setAttachFailure(null)
    setFiles((current) => [
      ...current,
      ...picked.map((file) => ({ key: `${file.name}:${file.size}:${file.lastModified}:${Math.random()}`, file })),
    ])
  }

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      /* Escape leaves the nearest thing. A half-written comment is nearer than the drawer, so the
         first Escape drops the draft and the drawer stays open — without this, answering a task and
         changing your mind about the wording closed the task. An empty field is not an edit, so
         Escape passes through to the drawer as it does everywhere else. */
      if (event.key === KEY_ESCAPE) {
        if (!draft) return
        event.preventDefault()
        event.stopPropagation()
        setDraft('')
        return
      }

      /* Ctrl or Cmd with Enter sends; Enter alone is a line break. A comment is prose and the
         second paragraph of one must not be a second comment. */
      if (event.key !== KEY_ENTER) return
      if (!event.metaKey && !event.ctrlKey) return

      event.preventDefault()
      void send()
    },
    [draft, send]
  )

  return (
    <footer className={cn(styles.composer, className)}>
      {/* Named here rather than only in the thread, so the reader can see what they are about to
          answer from the field they are answering in, and step back out of it without scrolling. */}
      {replyTarget ? (
        <p className={styles.replyChip}>
          <span className={styles.replyChipName}>
            {t('detail.comments.replyingTo', { name: replyTarget.authorName })}
          </span>
          <Button
            aria-label={t('detail.comments.cancelReply')}
            icon="action.close"
            iconOnly
            onClick={cancelReply}
            size="xs"
            variant="ghost"
          />
        </p>
      ) : null}

      {files.length > 0 ? (
        <ul aria-label={t('detail.comments.attachments')} className={styles.attachmentList}>
          {files.map(({ key, file }) => (
            <li className={styles.attachmentChip} key={key}>
              <SaraIcon decorative name="navigation.files" size="xs" />
              <span className={styles.attachmentName} title={file.name}>
                {file.name}
              </span>
              <Button
                aria-label={t('detail.comments.removeAttachment', { name: file.name })}
                disabled={uploading}
                icon="action.close"
                iconOnly
                onClick={() => setFiles((current) => current.filter((entry) => entry.key !== key))}
                shape="pill"
                size="3xs"
                variant="ghost"
              />
            </li>
          ))}
        </ul>
      ) : null}
      {attachFailure ? (
        <p className={styles.postFailure} role="alert">
          {attachFailure}
        </p>
      ) : null}

      <label className={styles.visuallyHidden} htmlFor={fieldId}>
        {t('detail.comments.placeholder')}
      </label>
      <input
        aria-hidden="true"
        className={styles.visuallyHidden}
        multiple
        onChange={(event) => {
          addFiles(event.currentTarget.files)
          event.currentTarget.value = ''
        }}
        ref={fileInputRef}
        tabIndex={-1}
        type="file"
      />
      {/* The send control is disabled rather than hidden while there is nothing to send: a control
          that appears only once it would work is a control the reader has to discover twice. It is
          dimmed (its own look at half strength), never the dashed disabled frame. */}
      <Textarea
        centeredFrame
        id={fieldId}
        maxRows={5}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t(mobile ? 'detail.comments.mobilePlaceholder' : 'detail.comments.placeholder')}
        ref={inputRef}
        rows={1}
        trailingAction={
          <ComposerActions>
            <Button
              aria-label={t('detail.comments.attach')}
              disabled={uploading}
              icon="navigation.files"
              iconOnly
              onClick={() => fileInputRef.current?.click()}
              size="xs"
              title={t('detail.comments.attach')}
              variant="ghost"
            />
            <Button
              aria-label={t('detail.comments.send')}
              disabled={!canSend}
              disabledLook="dimmed"
              icon="action.send"
              iconOnly
              loading={uploading}
              onClick={() => void send()}
              size="xs"
              variant="primary"
            />
          </ComposerActions>
        }
        value={draft}
      />
    </footer>
  )
}

/** The send and attach buttons beside the field: our own layout box in Textarea's trailing slot. */
function ComposerActions({ children }: { children: ReactNode }) {
  return <span className={styles.composerActions}>{children}</span>
}
