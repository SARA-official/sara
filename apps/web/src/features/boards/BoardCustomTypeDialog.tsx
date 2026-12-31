'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Textarea,
} from '@/design-system'
import { BoardEntityTypeApiRequestError, createBoardEntityType } from '@/lib/api/board-entity-types'
import { createObjectType, ObjectApiRequestError } from '@/lib/api/objects'
import { BOARD_OPTION_COLOR_CHOICES } from '@/features/tasks/panes/detail/BoardFieldPropertyValue'
import { OptionSelect } from './OptionSelect'
import styles from './BoardForm.module.css'

function stableKey(name: string, suffix?: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return `${slug || 'record'}${suffix ? `_${suffix}` : ''}`
}

export function availableObjectTypeKey(name: string, existingKeys: readonly string[]): string {
  const base = stableKey(name)
  const keys = new Set(existingKeys)
  if (!keys.has(base)) return base
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base.slice(0, 40 - String(suffix).length - 1)}_${suffix}`
    if (!keys.has(candidate)) return candidate
  }
  throw new Error('No stable object type key is available')
}

export interface BoardCustomTypeDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onCreated: (name: string) => void
  readonly source?: 'board' | 'object'
  readonly onCreatedType?: (typeKey: string) => void
  readonly existingTypeKeys?: readonly string[]
}

/** Blank custom record type; the canonical service supplies its required title field. */
export function BoardCustomTypeDialog({
  open,
  onOpenChange,
  onCreated,
  source = 'board',
  onCreatedType,
  existingTypeKeys = [],
}: BoardCustomTypeDialogProps) {
  const t = useTranslations('boards.customType')
  const colorT = useTranslations('boards.query.fieldAuthoring.colors')
  const id = useId()
  const [singular, setSingular] = useState('')
  const [plural, setPlural] = useState('')
  const [description, setDescription] = useState('')
  const [icon, setIcon] = useState('folder')
  const [color, setColor] = useState('gray')
  const [suffix, setSuffix] = useState(() => crypto.randomUUID().slice(0, 8))
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const retry = useRef<string | null>(null)
  const reviewButton = useRef<HTMLButtonElement>(null)
  const returnFocusAfterReview = useRef(false)

  useEffect(() => {
    if (!open) return
    setSingular('')
    setPlural('')
    setDescription('')
    setIcon('folder')
    setColor('gray')
    setSuffix(crypto.randomUUID().slice(0, 8))
    setConfirming(false)
    setError(null)
    retry.current = null
    returnFocusAfterReview.current = false
  }, [open])

  useEffect(() => {
    retry.current = null
  }, [singular, plural, description, icon, color])

  async function submit() {
    const key = retry.current ?? crypto.randomUUID()
    retry.current = key
    setPending(true)
    setError(null)
    try {
      const input = {
        key:
          source === 'object'
            ? availableObjectTypeKey(singular, existingTypeKeys)
            : stableKey(singular, suffix),
        name_singular: singular.trim(),
        name_plural: plural.trim(),
        description: description.trim() || null,
        ...(source === 'object' ? { icon, color } : {}),
      }
      const result =
        source === 'object'
          ? await createObjectType(input, key)
          : await createBoardEntityType(input, key)
      retry.current = null
      setConfirming(false)
      onCreated(result.entity_type.name_singular)
      onCreatedType?.(result.entity_type.key)
      onOpenChange(false)
    } catch (cause) {
      if (!(cause instanceof BoardEntityTypeApiRequestError && cause.kind === 'network')) {
        retry.current = null
      }
      setConfirming(false)
      setError(
        cause instanceof BoardEntityTypeApiRequestError
          ? t(`errors.${cause.kind}`)
          : cause instanceof ObjectApiRequestError
            ? t(
                `errors.${cause.status === 409 ? 'conflict' : cause.status === 403 ? 'forbidden' : 'server'}`
              )
            : t('errors.server')
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <Dialog open={open && !confirming} onOpenChange={(next) => !pending && onOpenChange(next)}>
        <DialogContent
          title={t('title')}
          description={t('description')}
          closeLabel={t('close')}
        >
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault()
              if (singular.trim() && plural.trim()) {
                returnFocusAfterReview.current = true
                setConfirming(true)
              }
            }}
          >
            <Field label={t('singular')}>
              <Input
                id={`${id}-singular`}
                value={singular}
                onChange={(event) => setSingular(event.target.value)}
                required
                maxLength={120}
                disabled={pending}
              />
            </Field>
            <Field label={t('plural')}>
              <Input
                id={`${id}-plural`}
                value={plural}
                onChange={(event) => setPlural(event.target.value)}
                required
                maxLength={120}
                disabled={pending}
              />
            </Field>
            <Field label={t('typeDescription')}>
              <Textarea
                id={`${id}-typeDescription`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                disabled={pending}
              />
            </Field>
            {source === 'object' ? (
              <div className={styles.pair}>
                <OptionSelect
                  id={`${id}-icon`}
                  label={t('icon')}
                  size="md"
                  value={icon}
                  onChange={setIcon}
                  options={(['folder', 'briefcase', 'star'] as const).map((value) => ({
                    value,
                    label: t(`icons.${value}`),
                  }))}
                />
                <OptionSelect
                  id={`${id}-color`}
                  label={t('color')}
                  size="md"
                  value={color}
                  onChange={setColor}
                  options={BOARD_OPTION_COLOR_CHOICES.filter((choice) => choice.value !== null).map(
                    (choice) => ({ value: choice.value!, label: colorT(choice.id) })
                  )}
                />
              </div>
            ) : null}
            {error ? (
              <Alert tone="danger" icon="status.danger" description={error} />
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="neutral"
                onClick={() => onOpenChange(false)}
                disabled={pending}
              >
                {t('cancel')}
              </Button>
              <Button
                ref={reviewButton}
                type="submit"
                disabled={pending || !singular.trim() || !plural.trim()}
              >
                {t('review')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={confirming}
        onOpenChange={(next) => !next && !pending && setConfirming(false)}
      >
        {confirming ? (
          <AlertDialogContent
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              if (open && returnFocusAfterReview.current) reviewButton.current?.focus()
              returnFocusAfterReview.current = false
            }}
            title={t('confirmTitle')}
            verb={t('confirmVerb')}
            target={t('confirmTarget', { name: singular.trim() })}
            consequence={t('confirmConsequence')}
            cancelLabel={t('cancel')}
            confirmLabel={pending ? t('saving') : t('create')}
            confirmDisabled={pending}
            onConfirm={(event) => {
              event.preventDefault()
              void submit()
            }}
          />
        ) : null}
      </AlertDialog>
    </>
  )
}
