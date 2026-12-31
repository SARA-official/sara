'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Badge, MobileDrawer, Popover, PopoverContent, PopoverTrigger } from '@/design-system'
import styles from './TaskDetail.module.css'

/** A quiet value opens the same canonical editor in a desktop popover or phone sheet. */
export function TaskMobileProperty({
  mobile,
  label,
  value,
  valueClassName,
  valueTone,
  leading,
  trailing,
  empty = false,
  badge = false,
  disabled,
  errorMessage,
  children,
  onEditorOpen,
}: {
  mobile: boolean
  label: string
  value: ReactNode
  valueClassName?: string
  valueTone?: string
  /** A dot or avatar before the value, outside the edited text. */
  leading?: ReactNode
  /** A quiet addition after the value (for example a role). */
  trailing?: ReactNode
  empty?: boolean
  badge?: boolean
  disabled?: boolean
  errorMessage?: string
  children: ReactNode
  onEditorOpen: (open: boolean) => void
}) {
  const t = useTranslations('tasks')
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const priorValue = useRef(value)
  function changeOpen(next: boolean) {
    setOpen(next)
    onEditorOpen(next)
  }
  // Close only when the acknowledged value changes, never on a failed edit or a busy transition.
  useEffect(() => {
    if (value === priorValue.current) return
    priorValue.current = value
    if (open) {
      setOpen(false)
      onEditorOpen(false)
    }
  }, [onEditorOpen, open, value])
  const editor = (
    <div className={styles.propertyEditor}>
      {children}
      {errorMessage ? (
        <p className={styles.fieldNotice} role="alert">
          {errorMessage}
        </p>
      ) : null}
    </div>
  )
  const valueButton = (
    <button
      ref={trigger}
      className={styles.propertyTarget}
      disabled={disabled}
      aria-label={label}
      type="button"
      onClick={mobile ? () => changeOpen(true) : undefined}
    >
      {leading}
      {badge ? <Badge data-task-badge="" icon={false} size="sm">{value}</Badge> : <span
        className={`${styles.propertyChip} ${valueClassName ?? ''}`}
        data-due-tone={valueTone}
        data-empty={empty || undefined}
      >
        {value}
      </span>}
      {trailing ? <span className={styles.propertyTrailing}>{trailing}</span> : null}
    </button>
  )
  if (!mobile)
    return (
      <Popover open={open} onOpenChange={changeOpen}>
        <PopoverTrigger asChild>{valueButton}</PopoverTrigger>
        <PopoverContent align="start" aria-label={label}>
          {editor}
        </PopoverContent>
      </Popover>
    )
  return (
    <>
      {valueButton}
      <MobileDrawer
        open={open}
        onOpenChange={changeOpen}
        title={label}
        closeLabel={t('actions.close')}
        getReturnFocusTarget={() => trigger.current}
      >
        {editor}
      </MobileDrawer>
    </>
  )
}
