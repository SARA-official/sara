import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconSize } from '../../icons/icon-types'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './Spinner.module.css'

interface SpinnerBaseProps extends BasePrimitiveProps {
  size?: Extract<IconSize, 'xs' | 'sm' | 'md' | 'lg'>
  /**
   * Lies over its positioned parent (a row's portrait, a link): a veil with the mark in the middle. It takes no room,
   * so nothing moves when it comes.
   */
  overlay?: boolean
}

export type SpinnerProps = SpinnerBaseProps &
  (
    | { /** Says what runs; announced politely. */ label: string; decorative?: never }
    | { /** The text beside it already says that something runs. */ decorative: true; label?: never }
  )

/**
 * The small turning mark of something that runs right now, inside a row or beside a sentence. Loading content is
 * `Skeleton` or `StateNotice kind="loading"`; a busy button is `Button loading`.
 */
export const Spinner = React.forwardRef<HTMLSpanElement, SpinnerProps>(function Spinner(
  { className, decorative, label, size = 'sm', overlay = false, ...props },
  ref
) {
  const icon = <SaraIcon name="status.running" size={size} decorative />
  return (
    <span
      {...props}
      ref={ref}
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
      data-state-shape="loading:spinner"
      data-overlay={overlay || undefined}
      className={cn(overlay ? styles.overlay : styles.root, className)}
    >
      {overlay ? <span className={styles.root}>{icon}</span> : icon}
    </span>
  )
})
