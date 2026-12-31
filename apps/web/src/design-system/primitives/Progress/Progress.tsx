import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type {
  BasePrimitiveProps,
  PrimitiveSize,
  PrimitiveTone,
  PrimitiveVariant,
} from '../_contract'

import styles from './Progress.module.css'

const progressVariants = cva(styles.root, {
  variants: {
    variant: {
      primary: styles.primary,
      secondary: styles.secondary,
      ghost: styles.ghost,
      danger: styles.dangerVariant,
    } satisfies Record<PrimitiveVariant, string>,
    size: {
      xs: styles.xs,
      sm: styles.sm,
      md: styles.md,
      lg: styles.lg,
    } satisfies Record<PrimitiveSize, string>,
    tone: {
      neutral: styles.neutral,
      info: styles.info,
      success: styles.success,
      warning: styles.warning,
      danger: styles.danger,
    } satisfies Record<PrimitiveTone, string>,
  },
  defaultVariants: { variant: 'secondary', size: 'md', tone: 'info' },
})

export interface ProgressProps
  extends
    BasePrimitiveProps,
    Omit<React.HTMLAttributes<HTMLDivElement>, 'children'>,
    VariantProps<typeof progressVariants> {
  label: React.ReactNode
  statusText: string
  /** Bare bar: label and status stay for assistive technology only (the row already prints them). */
  visuallyHiddenHeader?: boolean
  value?: number
  min?: number
  max?: number
}

function normalizedProgress(value: number, min: number, max: number): number {
  return Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))
}

function warnInvalidProgress(message: string): void {
  if (process.env.NODE_ENV !== 'production') console.warn(`[Progress] ${message}`)
}

export const Progress = React.forwardRef<HTMLDivElement, ProgressProps>(
  (
    {
      label,
      statusText,
      visuallyHiddenHeader = false,
      value,
      min = 0,
      max = 100,
      variant = 'secondary',
      size = 'md',
      tone = 'info',
      className,
      ...props
    },
    ref
  ) => {
    const labelId = React.useId()
    const statusId = React.useId()
    const resolvedMin = Number.isFinite(min) ? min : 0
    if (resolvedMin !== min) warnInvalidProgress('Minimum must be finite; using 0.')
    const resolvedMax = Number.isFinite(max) && max > resolvedMin ? max : resolvedMin + 100
    if (resolvedMax !== max) warnInvalidProgress('Maximum must be finite and greater than minimum.')
    const hasDeterminateValue = typeof value === 'number' && Number.isFinite(value)
    const indeterminate = !hasDeterminateValue
    if (value !== undefined && !Number.isFinite(value)) {
      warnInvalidProgress('Value must be finite; rendering indeterminate progress.')
    }
    const boundedValue = indeterminate
      ? undefined
      : Math.min(resolvedMax, Math.max(resolvedMin, value!))
    const percent =
      boundedValue === undefined ? 0 : normalizedProgress(boundedValue, resolvedMin, resolvedMax)

    return (
      <div className={cn(progressVariants({ variant, size, tone }), className)}>
        <div className={cn(styles.header, visuallyHiddenHeader && 'sr-only')}>
          <span id={labelId} className={styles.label}>
            {label}
          </span>
          <span id={statusId} className={styles.status}>
            {statusText}
          </span>
        </div>
        <div
          {...props}
          ref={ref}
          role="progressbar"
          aria-labelledby={labelId}
          aria-describedby={statusId}
          aria-valuemin={indeterminate ? undefined : resolvedMin}
          aria-valuemax={indeterminate ? undefined : resolvedMax}
          aria-valuenow={boundedValue}
          aria-valuetext={statusText}
          data-state={indeterminate ? 'indeterminate' : 'determinate'}
          data-state-shape={`${indeterminate ? 'indeterminate' : 'determinate'}:bar`}
          className={styles.track}
        >
          <span
            className={cn(styles.indicator, indeterminate && styles.indeterminate)}
            style={
              indeterminate
                ? undefined
                : ({ '--sara-progress-percent': `${percent}%` } as React.CSSProperties)
            }
            aria-hidden="true"
          >
            {indeterminate ? <SaraIcon name="status.running" size="xs" decorative /> : null}
          </span>
        </div>
      </div>
    )
  }
)
Progress.displayName = 'Progress'

export { progressVariants }
