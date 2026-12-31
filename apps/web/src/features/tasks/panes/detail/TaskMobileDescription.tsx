'use client'

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { Button, Textarea } from '@/design-system'
import styles from './TaskDetail.module.css'

const KEY_ESCAPE = 'Escape'
const KEY_ENTER = 'Enter'

/** Read stored Markdown without raw HTML or remote media; edit its source via the Task owner. */
export function TaskMobileDescription({
  value,
  busy,
  onSave,
  desktop = false,
}: {
  value: string
  busy: boolean
  onSave: (value: string) => void
  desktop?: boolean
}) {
  const t = useTranslations('tasks')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  /* The read view shows five lines; a longer text is opened with the toggle below it. The toggle exists only
     when the text really is longer (measured), so a short description carries no extra control. */
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const acknowledged = useRef(value)
  useEffect(() => {
    if (acknowledged.current === value) return
    acknowledged.current = value
    setEditing(false)
    setExpanded(false)
  }, [value])
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body || expanded) return
    const measure = () => setOverflowing(body.scrollHeight > body.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [value, editing, expanded])
  const beginEdit = () => {
    setDraft(value)
    setEditing(true)
  }
  const save = () => {
    onSave(draft)
    if (draft.trim() === value.trim()) setEditing(false)
  }
  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Retain the desktop editor's command shortcut; Enter alone remains prose.
    if (desktop && event.key === KEY_ENTER && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      save()
      return
    }
    if (event.key === KEY_ESCAPE) {
      event.preventDefault()
      event.stopPropagation()
      setEditing(false)
    }
  }
  return (
    <section className={styles.descriptionSection}>
      <div className={styles.sectionHeading}>
        <h2 className={styles.sectionTitle}>{t('detail.sections.description')}</h2>
        {!editing && (
          <span className={styles.headingAction}>
            <Button
              aria-label={t('detail.editDescription')}
              disabled={busy}
              disabledLook="dimmed"
              hitArea="always"
              icon="action.edit"
              iconOnly
              onClick={beginEdit}
              size="sm"
              title={t('detail.editDescription')}
              type="button"
              variant="ghost"
            />
          </span>
        )}
      </div>
      {editing ? (
        <>
          <div className={styles.descriptionFieldWrap}>
            <Textarea
              aria-label={t('detail.editDescription')}
              autoGrow
              disabled={busy}
              rows={4}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleEditorKeyDown}
            />
          </div>
          <div className={styles.editorActions}>
            <Button hitArea="always" loading={busy} onClick={save} size="sm" type="button">
              {t('detail.mobile.save')}
            </Button>
            <Button
              disabled={busy}
              hitArea="always"
              onClick={() => setEditing(false)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t('detail.mobile.cancel')}
            </Button>
          </div>
        </>
      ) : value ? (
        <>
        <div
          className={`${styles.descriptionBody} ${styles.descriptionBodyButton}`}
          data-clamped={expanded ? undefined : ''}
          ref={bodyRef}
          onClick={(event) => {
            if (!busy && !(event.target instanceof Element && event.target.closest('a, button')))
              beginEdit()
          }}
        >
          <MarkdownBody content={value} images="alt" density="compact" />
        </div>
        {overflowing || expanded ? (
          <div>
            {/* A quiet inline link on the text's left edge; the chevron shows what a click does:
                down opens the rest, up folds it again. */}
            <Button
              aria-expanded={expanded}
              appearance="link"
              flush
              leadingIcon={expanded ? 'navigation.chevronUp' : 'action.expand'}
              onClick={() => setExpanded((open) => !open)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {expanded ? t('detail.mobile.showLessDescription') : t('detail.mobile.showMoreDescription')}
            </Button>
          </div>
        ) : null}
        </>
      ) : (
        <span className={styles.addRow}>
          <Button
            appearance="toolbar"
            disabled={busy}
            disabledLook="dimmed"
            hitArea="always"
            leadingIcon="action.create"
            onClick={() => {
              setDraft('')
              setEditing(true)
            }}
            type="button"
            variant="ghost"
          >
            {t('detail.mobile.addDescription')}
          </Button>
        </span>
      )}
    </section>
  )
}
