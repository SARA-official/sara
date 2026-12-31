'use client'

import type { ReactNode } from 'react'
import { Button } from '@/design-system'
import styles from './DamFilterGroup.module.css'

/** One named group of filter chips, shared by the desktop popover and the phone sheet. */
export function DamFilterGroup({
  label,
  heading,
  note,
  children,
  footer,
}: {
  label: string
  heading?: string
  note?: string
  children: ReactNode
  footer?: ReactNode
}) {
  return (
    <div role="group" aria-label={label} className={styles.group}>
      <p className={styles.heading}>{heading ?? label}</p>
      <div className={styles.chips}>{children}</div>
      {note ? <p className={styles.note}>{note}</p> : null}
      {footer}
    </div>
  )
}

export function DamFilterChip({
  children,
  pressed,
  disabled,
  title,
  size = 'xs',
  onClick,
}: {
  children: ReactNode
  /** Omit for a chip that acts instead of choosing (sort direction, reset). */
  pressed?: boolean
  disabled?: boolean
  title?: string
  /** `sm` on the phone, `xs` in the desktop popover. */
  size?: 'xs' | 'sm'
  onClick?: () => void
}) {
  return (
    <Button
      variant="neutral"
      size={size}
      aria-pressed={pressed}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}
