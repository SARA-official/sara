import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, PrimitiveTone } from '../_contract'

import styles from './StatusDot.module.css'

export interface StatusDotProps extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLSpanElement>, 'className'> {
  tone?: PrimitiveTone
  size?: 'sm' | 'md'
  /** The word for the state. Without it the dot is decoration beside a text that already says it. */
  children?: React.ReactNode
}

/** A quiet state of a row: 8 px dot and its word. Louder (a frame, a glyph) is `Badge`. */
export const StatusDot = React.forwardRef<HTMLSpanElement, StatusDotProps>(function StatusDot(
  { tone = 'neutral', size = 'md', children, className, ...props },
  ref
) {
  const hasText = children !== undefined && children !== null && children !== false
  return (
    <span
      {...props}
      ref={ref}
      aria-hidden={hasText ? props['aria-hidden'] : true}
      data-size={size}
      data-tone={tone}
      className={cn(styles.root, className)}
    >
      <span className={styles.dot} aria-hidden="true" />
      {hasText ? <span className={styles.text}>{children}</span> : null}
    </span>
  )
})
