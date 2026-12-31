import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconName } from '../../icons/icon-types'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, PrimitiveTone } from '../_contract'

import styles from './Alert.module.css'

/** `amber` is the soft amber notice: warning tint, no visible frame, quieter than `warning`. */
export type AlertTone = PrimitiveTone | 'amber'
export type AlertDensity = 'default' | 'compact'

export interface AlertProps extends React.HTMLAttributes<HTMLDivElement>, BasePrimitiveProps {
  /** Status tone; colours come from the --sara-color-status-* tokens. Default: neutral. */
  tone?: AlertTone
  /**
   * `compact`: one-line notice (space-2 block, space-3 inline padding). Icon, text and any trailing
   * action share one centred row. Default keeps the roomy space-4 padding.
   */
  density?: AlertDensity
  /** Optional leading icon (semantic name). Without it, an svg child is still positioned. */
  icon?: IconName
  /** Shorthand for `<AlertTitle>`. */
  title?: React.ReactNode
  /** Shorthand for `<AlertDescription>`. */
  description?: React.ReactNode
}

/**
 * Danger and warning interrupt (`alert`); everything else is polite (`status`).
 * Pass `role` to override.
 */
function defaultRole(tone: AlertTone): 'alert' | 'status' {
  return tone === 'danger' || tone === 'warning' ? 'alert' : 'status'
}

export const Alert = React.forwardRef<HTMLDivElement, AlertProps>(
  ({ tone = 'neutral', density = 'default', icon, title, description, className, children, role, ...props }, ref) => (
    <div
      {...props}
      ref={ref}
      role={role ?? defaultRole(tone)}
      data-tone={tone}
      data-density={density === 'compact' ? 'compact' : undefined}
      className={cn(
        styles.root,
        tone !== 'neutral' && styles[tone],
        density === 'compact' && styles.compact,
        className
      )}
    >
      {icon ? <SaraIcon name={icon} size="md" className={styles.icon} decorative /> : null}
      {title ? <AlertTitle>{title}</AlertTitle> : null}
      {description ? <AlertDescription>{description}</AlertDescription> : null}
      {children}
    </div>
  )
)
Alert.displayName = 'Alert'

export const AlertTitle = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div {...props} ref={ref} className={cn(styles.title, className)} />
  )
)
AlertTitle.displayName = 'AlertTitle'

export const AlertDescription = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div {...props} ref={ref} className={cn(styles.description, className)} />
))
AlertDescription.displayName = 'AlertDescription'
