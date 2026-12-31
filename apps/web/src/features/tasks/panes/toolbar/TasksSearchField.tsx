'use client'

/**
 * The collapsing search: a 28px button that becomes a 206px field.
 *
 * Three behaviours, and each one exists because its absence is a bug someone has to reproduce:
 *
 * - **The typing is debounced, the state is not.** Every keystroke would otherwise be a URL write
 *   and a read-model query, so the field holds a draft and emits it once the typing stops. The
 *   draft is the only local state on this route that shadows the URL, and it is reconciled below
 *   rather than left to drift.
 * - **Escape clears and closes.** The canon's Escape does both (`SARA Tasks Calm.dc.html`), which
 *   matters because a collapsed field with a live search term is a filter the reader cannot see.
 *   Closing without clearing would leave the list narrowed by an invisible cause.
 * - **The disclosure is one control in two states.** The magnifier reports `aria-expanded="false"`
 *   and the clear-and-close button reports `aria-expanded="true"`; both point at the field. A field
 *   that simply appeared would be a change of context with nothing announcing it.
 *
 * The backend searches. Nothing here filters a loaded row (§25).
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Button, Input, SaraIcon } from '@/design-system'

import styles from './TasksSearchField.module.css'

/**
 * How long the field waits before it writes.
 *
 * Long enough that an ordinary word is one query rather than four, short enough that the result
 * still feels like an answer to the typing. Exported so the test waits on the same number the
 * component uses instead of a copy of it.
 */
export const TASKS_SEARCH_DEBOUNCE_MS = 250

/** A physical key name, not message content — kept as a constant for the same reason chat does. */
const KEY_ESCAPE = 'Escape'

export interface TasksSearchFieldProps {
  /** The term in the URL. The field's draft is reconciled against it, never the reverse. */
  search: string
  label?: string
  placeholder?: string
  onSearchChange: (search: string) => void
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
}

export function TasksSearchField({
  search,
  label,
  placeholder,
  onSearchChange,
  expanded,
  onExpandedChange,
}: TasksSearchFieldProps) {
  const t = useTranslations('tasks')
  const fieldId = useId()

  const [draft, setDraft] = useState(search)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  /* What this field last handed upwards. The prop coming back as that value is an echo of our own
     write and must not overwrite whatever has been typed since. */
  const emitted = useRef(search)

  const cancelPending = useCallback(() => {
    if (timer.current === null) return
    clearTimeout(timer.current)
    timer.current = null
  }, [])

  /* Reconciliation, one direction only: an outside change of the term — a shared link, the back
     button, a cleared filter — replaces the draft. Our own echo does not. */
  useEffect(() => {
    if (search === emitted.current) return
    emitted.current = search
    setDraft(search)
  }, [search])

  useEffect(() => cancelPending, [cancelPending])

  useEffect(() => {
    if (expanded) inputRef.current?.focus()
  }, [expanded])

  const emit = useCallback(
    (value: string) => {
      cancelPending()
      emitted.current = value
      onSearchChange(value)
    },
    [cancelPending, onSearchChange]
  )

  const handleChange = useCallback(
    (value: string) => {
      setDraft(value)
      cancelPending()
      timer.current = setTimeout(() => {
        timer.current = null
        emitted.current = value
        onSearchChange(value)
      }, TASKS_SEARCH_DEBOUNCE_MS)
    },
    [cancelPending, onSearchChange]
  )

  const closeAndClear = useCallback(() => {
    setDraft('')
    emit('')
    onExpandedChange(false)
  }, [emit, onExpandedChange])

  if (!expanded) {
    return (
      <Button
        aria-controls={fieldId}
        aria-expanded={false}
        aria-label={label ?? t('actions.search')}
        data-active={search.trim().length > 0 || undefined}
        icon="action.search"
        iconOnly
        appearance="toolbar"
        onClick={() => onExpandedChange(true)}
        title={label ?? t('actions.search')}
        variant="ghost"
      />
    )
  }

  return (
    <span className={styles.field}>
      <span className={styles.fieldIcon}>
        <SaraIcon decorative name="action.search" size="sm" />
      </span>
      <Input
        appearance="bare"
        aria-label={label ?? t('actions.search')}
        id={fieldId}
        onChange={(event) => handleChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== KEY_ESCAPE) return
          event.stopPropagation()
          closeAndClear()
        }}
        placeholder={placeholder ?? t('toolbar.search.placeholder')}
        ref={inputRef}
        type="search"
        value={draft}
      />
      {/* The canonical smallest ghost button, unchanged: no frame, no fill at rest (prototype clear
          button is transparent, hover #F2EFEA). */}
      <Button
        aria-controls={fieldId}
        aria-expanded
        aria-label={t('toolbar.search.close')}
        icon="action.close"
        iconOnly
        onClick={closeAndClear}
        size="2xs"
        title={t('toolbar.search.close')}
        variant="ghost"
      />
    </span>
  )
}
