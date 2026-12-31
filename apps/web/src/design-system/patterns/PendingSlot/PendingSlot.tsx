import type { CSSProperties, ReactNode } from 'react'

import styles from './PendingSlot.module.css'

/**
 * Marks a slot the design draws but Core does not deliver yet (owner decision "b", 10.94 round 2;
 * moved from features/tasks into the design system, decided 2026-12-04).
 *
 * - `variant="default"`: renders `children` as soon as real data exists; otherwise an amber dashed box in
 *   the slot's place and size, holding the design's sample-like label in muted text.
 * - `variant="quiet"` (round 2b): the same contract, drawn quietly. Inline: the label in meta text over a
 *   thin dashed amber underline, no box. Block: a hairline dashed outline at reduced strength.
 * - `variant="dot"`: no label on screen; a 6 px dashed amber ring placed next to an element whose data or
 *   destination does not exist yet (a rail entry without a route). The label is its accessible title.
 * - `mark` (default variant only): the children are the design's own element, drawn inside the outline.
 *
 * The label is always i18n copy.
 */
export interface PendingSlotProps {
  label: string
  width?: number | string
  inline?: boolean
  mark?: boolean
  variant?: 'default' | 'quiet' | 'dot'
  children?: ReactNode
  className?: string
}

export function PendingSlot({
  label,
  width,
  inline = false,
  mark = false,
  variant = 'default',
  children,
  className,
}: PendingSlotProps) {
  const hasChildren = children !== undefined && children !== null && children !== false
  if (variant === 'dot') {
    return (
      <span
        aria-label={label}
        className={[styles.dot, className].filter(Boolean).join(' ')}
        data-pending-slot=""
        role="img"
        title={label}
      />
    )
  }
  if (hasChildren && !mark) return <>{children}</>
  const style: CSSProperties | undefined = width === undefined ? undefined : { width }
  const Tag = inline ? 'span' : 'div'
  const shape =
    variant === 'quiet'
      ? inline
        ? styles.quietInline
        : styles.quietBlock
      : mark
        ? `${styles.slot} ${styles.mark}`
        : inline
          ? `${styles.slot} ${styles.inline}`
          : `${styles.slot} ${styles.block}`
  return (
    <Tag className={[shape, className].filter(Boolean).join(' ')} style={style} data-pending-slot="" title={label}>
      {hasChildren && mark ? children : <span className={styles.label}>{label}</span>}
    </Tag>
  )
}
