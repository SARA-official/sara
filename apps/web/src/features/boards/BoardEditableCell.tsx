'use client'

import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { Button, Checkbox, EditableValue, Input, Label, RadioGroup, RadioGroupItem, SaraIcon } from '@/design-system'

import {
  type BoardCellDraft,
  type BoardCellDraftInvalidReason,
  boardCellDraftFromValue,
  boardCellEditorKind,
  boardCellValueFromDraft,
  sameBoardCellDraft,
  sameBoardCellValue,
} from './boardCellEditing'
import type {
  BoardPresentationColumn,
  BoardPresentationOption,
  BoardPresentationRow,
} from './boardPresentation'
import type {
  BoardCellCommit,
  BoardCellConflictDraft,
  BoardCellEditStatus,
} from './useBoardCellEdits'
import styles from './BoardEditableCell.module.css'

/**
 * BRD6 — one editable Board table cell.
 *
 * Read mode is a button showing the value: Enter, F2 or a tap opens the editor. In the editor,
 * Enter or leaving the field commits and Escape cancels. A format the server would refuse (a
 * malformed number, URL, e-mail or date) is explained in place and not sent. After a conflict the
 * cell shows the other writer's value and offers the user's refused value again.
 *
 * Focus: Enter and Escape return focus to the cell; leaving the field (Tab, a click elsewhere)
 * commits and leaves focus where the user put it. Resolving a conflict returns focus to the cell,
 * because the notice holding the button that was pressed goes away.
 */

export interface BoardEditableCellProps {
  readonly row: BoardPresentationRow
  readonly column: BoardPresentationColumn & {
    readonly fieldType: NonNullable<BoardPresentationColumn['fieldType']>
  }
  readonly display: ReactNode
  readonly status: BoardCellEditStatus | null
  readonly conflictDraft: BoardCellConflictDraft | null
  readonly renderValue: (value: unknown) => ReactNode
  readonly onCommit: (change: BoardCellCommit) => void
  readonly onResolveConflict: (choice: 'retry' | 'discard') => void
  /** The zone a `datetime` editor shows and reads wall-clock time in (the renderer's zone). */
  readonly timeZone?: string
}

export function BoardEditableCell({
  row,
  column,
  display,
  status,
  conflictDraft,
  renderValue,
  onCommit,
  onResolveConflict,
  timeZone,
}: BoardEditableCellProps) {
  const locale = useLocale()
  const t = useTranslations('boards.cellEdit')
  const errorId = useId()
  const noticeId = useId()
  const [draft, setDraft] = useState<BoardCellDraft | null>(null)
  /** The draft the editor opened with — the cell's value, or a refused draft being edited again. */
  const [openedDraft, setOpenedDraft] = useState<BoardCellDraft | null>(null)
  const [invalid, setInvalid] = useState<BoardCellDraftInvalidReason | null>(null)
  const displayButton = useRef<HTMLButtonElement>(null)
  /** Set when closing the editor should put focus back on the cell (Enter, Escape). */
  const refocus = useRef(false)
  /** Set once the editor is closing, so a blur fired by the input's removal commits nothing. */
  const closing = useRef(false)
  /** The draft of the cell's own value when the editor opened: committing it changes nothing. */
  const baseline = useRef<BoardCellDraft | null>(null)
  /** Set when a conflict button was pressed: its notice is about to go away. */
  const refocusAfterResolve = useRef(false)
  const editing = draft !== null
  const value = row.cells[column.key]
  const kind = boardCellEditorKind(column.fieldType)
  const phone = column.fieldConfig?.format === 'phone' && typeof value === 'string' && value.trim() !== ''

  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false
      displayButton.current?.focus()
    }
  }, [editing])

  const hasConflict = conflictDraft !== null
  useEffect(() => {
    if (!hasConflict && refocusAfterResolve.current) {
      refocusAfterResolve.current = false
      if (!editing) displayButton.current?.focus()
    }
  }, [editing, hasConflict])

  const start = (initial?: BoardCellDraft) => {
    if (status === 'saving') return
    closing.current = false
    refocus.current = false
    baseline.current = boardCellDraftFromValue(
      column.fieldType,
      value,
      timeZone,
      column.numericUnit,
      locale
    )
    setInvalid(null)
    setOpenedDraft(initial ?? baseline.current)
    setDraft(initial ?? baseline.current)
  }
  const close = (returnFocus: boolean) => {
    closing.current = true
    refocus.current = returnFocus
    setInvalid(null)
    setDraft(null)
  }
  const commit = (returnFocus: boolean) => {
    if (draft === null || closing.current) return
    // Opening and closing an editor writes nothing, even where the draft is a lossy view of the
    // value (seconds of a date-time, surrounding spaces of a text, an empty checkbox) or one the
    // write path would refuse (a select left on its archived option). Multi-select keys compare in
    // pick order: the same keys picked in another order are a change.
    if (baseline.current !== null && sameBoardCellDraft(draft, baseline.current)) {
      close(returnFocus)
      return
    }
    const result = boardCellValueFromDraft(column.fieldType, draft, {
      ...(column.options ? { options: column.options } : {}),
      required: column.required === true,
      locale,
      fieldConfig: column.fieldConfig,
      ...(timeZone ? { timeZone } : {}),
      ...(column.numericUnit ? { numericUnit: column.numericUnit } : {}),
    })
    if (!result.ok) {
      setInvalid(result.reason)
      return
    }
    close(returnFocus)
    if (!sameBoardCellValue(column.fieldType, result.display, value)) {
      onCommit({ input: result.input, display: result.display })
    }
  }
  const resolve = (choice: 'retry' | 'discard') => {
    refocusAfterResolve.current = true
    onResolveConflict(choice)
  }
  const onEditorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      commit(true)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (!closing.current) close(true)
    }
  }

  if (editing) {
    const label = t('editorLabel', { column: column.header })
    return (
      <div
        className={styles.editor}
        // Focusable only by the pointer: a click on a non-focusable part of the editor (an option's
        // label) moves focus here, inside the editor, instead of to the page body — which would
        // blur the editor and commit it mid-edit.
        tabIndex={-1}
        // Marks an open editor, so a surrounding surface (the record detail's Sheet) can leave
        // Escape to the editor instead of closing around it.
        data-board-cell-editor=""
        onKeyDown={onEditorKeyDown}
        onBlur={(event) => {
          // Leaving the editor commits; moving focus inside it (between options) does not.
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) commit(false)
        }}
      >
        {kind === 'option' || kind === 'options' ? (
          <BoardOptionEditor
            label={label}
            multiple={kind === 'options'}
            draft={draft}
            original={boardCellDraftFromValue(column.fieldType, value)}
            opened={openedDraft ?? draft}
            options={column.options ?? []}
            required={column.required === true}
            renderValue={renderValue}
            describedBy={invalid ? errorId : undefined}
            onChange={(next) => {
              setInvalid(null)
              setDraft(next)
            }}
          />
        ) : kind === 'checkbox' ? (
          <Checkbox
            aria-label={label}
            autoFocus
            checked={draft === true}
            onCheckedChange={(checked) => setDraft(checked === true)}
          />
        ) : (
          <Input
            aria-label={label}
            aria-invalid={invalid !== null || undefined}
            aria-describedby={invalid ? errorId : undefined}
            autoFocus
            invalid={invalid !== null}
            size="sm"
            type={kind === 'number' ? 'text' : column.fieldConfig?.format === 'phone' ? 'tel' : kind}
            inputMode={kind === 'number' ? 'decimal' : undefined}
            value={typeof draft === 'string' ? draft : ''}
            onChange={(event) => {
              setInvalid(null)
              setDraft(event.target.value)
            }}
          />
        )}
        {invalid ? (
          <p id={errorId} className={styles.error}>
            {t(`invalid.${invalid}`)}
          </p>
        ) : null}
      </div>
    )
  }

  return (
    <div className={styles.cell}>
      {phone ? (
        <div className={styles.phoneCell}>
          {display}
          <Button ref={displayButton} type="button" variant="ghost" iconOnly icon="action.edit"
            aria-label={t('editPrefix', { column: column.header })} aria-busy={status === 'saving' || undefined}
            onClick={() => start()} onKeyDown={(event) => { if (event.key === 'F2') { event.preventDefault(); start() } }} />
        </div>
      ) : (<EditableValue
        ref={displayButton}
        busy={status === 'saving'}
        aria-describedby={conflictDraft ? noticeId : undefined}
        data-cell-status={status ?? undefined}
        onClick={() => start()}
        onKeyDown={(event) => {
          if (event.key === 'F2') {
            event.preventDefault()
            start()
          }
        }}
      >
        <span className="sr-only">{t('editPrefix', { column: column.header })} </span>
        {display}
        {status === 'saving' ? (
          <span className={styles.saving}>{t('saving')}</span>
        ) : null}
      </EditableValue>)}
      {conflictDraft ? (
        <div id={noticeId} className={styles.cell} data-cell-conflict="">
          <p className={styles.error}>
            {conflictDraft.currentUnreadable ? t('conflictUnreadable') : t('conflict')}{' '}
            <span>{t('yourValue')}</span>{' '}
            <span>
              {renderValue(conflictDraft.display)}
            </span>
          </p>
          <div className={styles.buttons}>
            <Button type="button" size="xs" variant="neutral" onClick={() => resolve('retry')}>
              {t('applyMine')}
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => resolve('discard')}>
              {t('keepTheirs')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() =>
                start(boardCellDraftFromValue(column.fieldType, conflictDraft.display, timeZone, column.numericUnit, locale))
              }
            >
              {t('editMine')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * The option editors: one choice (select/status) as a radio list with "No value" unless required,
 * or several (multi_select) as checkboxes kept in the order picked. Only live options are offered;
 * an archived option already set is listed, marked, and can be removed but not picked again.
 */
function BoardOptionEditor({
  label,
  multiple,
  draft,
  original,
  opened,
  options,
  required,
  renderValue,
  describedBy,
  onChange,
}: {
  readonly label: string
  readonly multiple: boolean
  readonly draft: BoardCellDraft
  readonly original: BoardCellDraft
  /** The draft the editor opened with (after a conflict: the user's refused draft). */
  readonly opened: BoardCellDraft
  readonly options: readonly BoardPresentationOption[]
  readonly required: boolean
  readonly renderValue: (value: unknown) => ReactNode
  readonly describedBy: string | undefined
  readonly onChange: (next: BoardCellDraft) => void
}) {
  const t = useTranslations('boards.cellEdit')
  const idPrefix = useId()
  const listRef = useRef<HTMLDivElement>(null)
  // Keys held by the cell or by the draft the editor opened with (a refused draft edited again):
  // each stays listed, even once unchecked, so an archived or unknown one can be seen and removed.
  const heldKeys = [...new Set([...optionDraftKeys(original), ...optionDraftKeys(opened)])]
  // Live options, plus archived ones only where they are held.
  const offered = options.filter((option) => !option.archived || heldKeys.includes(option.key))
  // A held key the schema does not list is still shown, so it can be removed.
  const unknownKeys = heldKeys.filter((key) => !options.some((option) => option.key === key))

  useEffect(() => {
    const list = listRef.current
    const target =
      list?.querySelector<HTMLElement>('[data-state="checked"]') ??
      list?.querySelector<HTMLElement>('button:not([disabled])')
    target?.focus()
  }, [])

  const optionLabel = (key: string) => renderValue(multiple ? [key] : key)

  if (!multiple) {
    const selected = typeof draft === 'string' ? draft : ''
    return (
      <div ref={listRef} className={styles.options}>
        <RadioGroup
          aria-label={label}
          aria-describedby={describedBy}
          value={selected === '' ? NO_OPTION : selected}
          onValueChange={(next) => onChange(next === NO_OPTION ? '' : next)}
        >
          {!required ? (
            <div className={styles.option}>
              <RadioGroupItem id={`${idPrefix}none`} value={NO_OPTION} />
              <Label htmlFor={`${idPrefix}none`}>{t('noValue')}</Label>
            </div>
          ) : null}
          {[...offered.map((option) => option.key), ...unknownKeys].map((key, index) => {
            const option = options.find((candidate) => candidate.key === key)
            const pickable = option !== undefined && !option.archived
            return (
              <div key={key} className={styles.option}>
                <RadioGroupItem
                  id={`${idPrefix}option-${index}`}
                  value={key}
                  disabled={!pickable && selected !== key}
                />
                <Label htmlFor={`${idPrefix}option-${index}`}>{optionLabel(key)}</Label>
              </div>
            )
          })}
        </RadioGroup>
      </div>
    )
  }

  const picked: readonly string[] = Array.isArray(draft) ? draft : []
  return (
    <div
      ref={listRef}
      role="group"
      aria-label={label}
      aria-describedby={describedBy}
      className={styles.options}
    >
      {[...offered.map((option) => option.key), ...unknownKeys].map((key, index) => {
        const option = options.find((candidate) => candidate.key === key)
        const pickable = option !== undefined && !option.archived
        const checked = picked.includes(key)
        const id = `${idPrefix}option-${index}`
        return (
          <div key={key} className={styles.option}>
            <Checkbox
              id={id}
              checked={checked}
              // Archived or unknown keys can be removed, never picked (again).
              disabled={!pickable && !checked}
              onCheckedChange={(next) =>
                onChange(
                  next === true
                    ? [...picked.filter((existing) => existing !== key), key]
                    : picked.filter((existing) => existing !== key)
                )
              }
            />
            <Label htmlFor={id}>{optionLabel(key)}</Label>
          </div>
        )
      })}
      {picked.length > 0 ? (
        <p className={styles.note}>
          {t('pickedOrder')} {renderValue(picked)}
        </p>
      ) : null}
    </div>
  )
}

const NO_OPTION = ' none'

function optionDraftKeys(draft: BoardCellDraft): readonly string[] {
  if (Array.isArray(draft)) return draft
  return typeof draft === 'string' && draft !== '' ? [draft] : []
}
