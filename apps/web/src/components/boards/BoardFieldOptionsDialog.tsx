'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { BoardEntityField } from '@sara/contracts'

import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Label,
} from '@/design-system'
import form from '@/features/boards/BoardForm.module.css'

import styles from './BoardTemplateImportPreviewDialog.module.css'
import {
  BoardFieldApiRequestError,
  replaceBoardFieldOptions,
  type BoardFieldOptionInput,
} from '@/lib/api/board-fields'

interface LaneOptionDraft {
  readonly key: string
  readonly label: string
  readonly color: string | null
  readonly is_default: boolean
}

interface PendingRetry {
  readonly fingerprint: string
  readonly idempotencyKey: string
}

export interface BoardFieldOptionsDialogProps {
  readonly boardId: string
  readonly field: BoardEntityField
  readonly schemaVersion: number
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onSaved: () => void
}

function newOptionKey(): string {
  return `lane_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
}

/** Edit only the option set of a Board-local Task status or select field. */
export function BoardFieldOptionsDialog({
  boardId,
  field,
  schemaVersion,
  open,
  onOpenChange,
  onSaved,
}: BoardFieldOptionsDialogProps) {
  const t = useTranslations('boards.query.laneOptions')
  const id = useId()
  const [options, setOptions] = useState<LaneOptionDraft[]>([])
  const [confirmation, setConfirmation] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const retry = useRef<PendingRetry | null>(null)

  useEffect(() => {
    retry.current = null
    if (!open) return
    setOptions(
      field.options
        .filter((option) => option.archived_at === null)
        .sort((left, right) => left.sort_order - right.sort_order)
        .map(({ key, label, color, is_default }) => ({ key, label, color, is_default }))
    )
    setConfirmation(false)
    setError(null)
  }, [field, open])

  const archivedOptions = field.options
    .filter((option) => option.archived_at !== null)
    .sort((left, right) => left.sort_order - right.sort_order)
  const labels = options.map((option) => option.label.trim().toLocaleLowerCase())
  const valid =
    options.length <= 500 &&
    (field.field_type !== 'status' || options.length > 0) &&
    options.every((option) => option.label.trim().length > 0) &&
    new Set(labels).size === labels.length &&
    options.filter((option) => option.is_default).length <= 1

  function updateOption(index: number, patch: Partial<LaneOptionDraft>) {
    setOptions((current) =>
      current.map((option, at) => (at === index ? { ...option, ...patch } : option))
    )
    setError(null)
  }

  function moveOption(index: number, offset: -1 | 1) {
    const target = index + offset
    if (target < 0 || target >= options.length) return
    setOptions((current) => {
      const next = [...current]
      ;[next[index], next[target]] = [next[target]!, next[index]!]
      return next
    })
    setError(null)
  }

  function restoreOption(key: string) {
    const archived = archivedOptions.find((option) => option.key === key)
    if (!archived || options.some((option) => option.key === key) || options.length >= 500) return
    setOptions((current) => [
      ...current.map((option) => ({
        ...option,
        is_default: archived.is_default ? false : option.is_default,
      })),
      {
        key: archived.key,
        label: archived.label,
        color: archived.color,
        is_default: archived.is_default,
      },
    ])
    setError(null)
  }

  async function save() {
    const payload: BoardFieldOptionInput[] = options.map((option, sort_order) => ({
      key: option.key,
      label: option.label.trim(),
      color: option.color,
      sort_order,
      is_default: option.is_default,
    }))
    const fingerprint = JSON.stringify({ fieldId: field.id, schemaVersion, options: payload })
    if (retry.current?.fingerprint !== fingerprint) {
      retry.current = { fingerprint, idempotencyKey: crypto.randomUUID() }
    }
    setPending(true)
    setError(null)
    try {
      await replaceBoardFieldOptions(
        boardId,
        field.id,
        schemaVersion,
        payload,
        retry.current.idempotencyKey
      )
      retry.current = null
      setConfirmation(false)
      onOpenChange(false)
      onSaved()
    } catch (cause) {
      setConfirmation(false)
      setError(
        cause instanceof BoardFieldApiRequestError ? t(`errors.${cause.kind}`) : t('errors.server')
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <Dialog open={open && !confirmation} onOpenChange={(next) => !pending && onOpenChange(next)}>
        <DialogContent
          title={t('title', { field: field.name })}
          description={t('description')}
          closeLabel={t('close')}
        >
          <div className={form.form}>
            <ol className={styles.diagnostics} aria-label={t('listLabel')}>
              {options.map((option, index) => (
                <li
                  key={option.key}
                >
                  <Field label={t('laneLabel', { number: index + 1 })}>
                    <Input
                      id={`${id}-lane-${index}`}
                      value={option.label}
                      maxLength={120}
                      disabled={pending}
                      onChange={(event) => updateOption(index, { label: event.target.value })}
                    />
                  </Field>
                  <div className={form.row}>
                    <Checkbox
                      id={`${id}-default-${index}`}
                      checked={option.is_default}
                      disabled={pending}
                      onCheckedChange={(checked) => {
                        setOptions((current) =>
                          current.map((item, at) => ({
                            ...item,
                            is_default: at === index && checked === true,
                          }))
                        )
                        setError(null)
                      }}
                    />
                    <Label htmlFor={`${id}-default-${index}`}>{t('default')}</Label>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon="action.moveUp"
                      aria-label={t('moveUp', { name: option.label || index + 1 })}
                      disabled={pending || index === 0}
                      onClick={() => moveOption(index, -1)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon="action.moveDown"
                      aria-label={t('moveDown', { name: option.label || index + 1 })}
                      disabled={pending || index === options.length - 1}
                      onClick={() => moveOption(index, 1)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      tone="alert"
                      aria-label={t('remove', { name: option.label || index + 1 })}
                      disabled={pending}
                      onClick={() => {
                        setOptions((current) => current.filter((_, at) => at !== index))
                        setError(null)
                      }}
                    >
                      {t('removeLabel')}
                    </Button>
                  </div>
                </li>
              ))}
            </ol>
            <Button
              type="button"
              variant="secondary"
              disabled={pending || options.length >= 500}
              onClick={() => {
                setOptions((current) => [
                  ...current,
                  { key: newOptionKey(), label: '', color: null, is_default: false },
                ])
                setError(null)
              }}
            >
              {t('add')}
            </Button>
            {archivedOptions.length > 0 ? (
              <section className={form.stack} aria-labelledby={`${id}-archived-title`}>
                <h3 id={`${id}-archived-title`} className={form.legend}>
                  {t('archivedTitle')}
                </h3>
                <ul className={styles.diagnostics}>
                  {archivedOptions.map((option) => (
                    <li
                      key={option.key}
                      className={form.row}
                    >
                      <span>{option.label}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={
                          pending ||
                          options.some((item) => item.key === option.key) ||
                          options.length >= 500
                        }
                        onClick={() => restoreOption(option.key)}
                      >
                        {t('restore', { name: option.label })}
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {error || !valid ? (
              <Alert tone="danger" icon="status.danger" description={error ?? t('optionsInvalid')} />
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                {t('cancel')}
              </Button>
              <Button
                type="button"
                disabled={!valid || pending}
                onClick={() => setConfirmation(true)}
              >
                {t('review')}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={open && confirmation}
        onOpenChange={(next) => {
          if (!next && !pending) setConfirmation(false)
        }}
      >
        <AlertDialogContent
          title={t('confirmTitle')}
          verb={t('confirmVerb')}
          target={t('confirmTarget', { field: field.name, count: options.length })}
          consequence={t('confirmConsequence')}
          cancelLabel={t('cancel')}
          confirmLabel={pending ? t('saving') : t('save')}
          confirmDisabled={pending}
          onConfirm={(event) => {
            event.preventDefault()
            if (valid) void save()
          }}
        />
      </AlertDialog>
    </>
  )
}
