import {
  STATUS_TONE,
  STATUS_TRANSLATION_KEY,
  isStatusKey,
  type StatusKey,
  type StatusTone,
} from '@sara/contracts/src/status-keys'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconName } from '../../icons/icon-types'
import { cn } from '../../utilities/cn'
import type {
  BasePrimitiveProps,
  PrimitiveSize,
  PrimitiveTone,
  PrimitiveVariant,
} from '../_contract'

import styles from './Badge.module.css'

const badgeVariants = cva(styles.root, {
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
  defaultVariants: { variant: 'secondary', size: 'sm', tone: 'neutral' },
})

const toneIcon: Record<PrimitiveTone, IconName> = {
  neutral: 'status.pending',
  info: 'status.info',
  success: 'status.success',
  warning: 'status.warning',
  danger: 'status.danger',
}

const statusTone: Record<StatusTone, PrimitiveTone> = {
  neutral: 'neutral',
  info: 'info',
  progress: 'info',
  attention: 'warning',
  success: 'success',
  danger: 'danger',
}

const statusIcon: Record<StatusKey, IconName> = {
  not_started: 'status.pending',
  backlog: 'status.pending',
  todo: 'status.pending',
  pending: 'status.pending',
  queued: 'status.pending',
  running: 'status.running',
  in_progress: 'status.running',
  review: 'status.warning',
  needs_input: 'status.warning',
  paused: 'status.paused',
  blocked: 'status.blocked',
  done: 'status.completed',
  completed: 'status.completed',
  completed_with_warnings: 'status.warning',
  failed: 'status.failed',
  cancelled: 'action.cancel',
  archived: 'status.info',
}

export interface BadgeProps
  extends
    BasePrimitiveProps,
    Omit<React.HTMLAttributes<HTMLSpanElement>, 'color'>,
    VariantProps<typeof badgeVariants> {
  children: React.ReactNode
  /**
   * The non-colour status cue. Defaults to the tone's glyph. `false` omits it for a label that is no
   * status (a recipient or person chip): a status glyph there would say something it does not mean.
   */
  icon?: IconName | false
}

export const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(
  (
    { variant = 'secondary', size = 'sm', tone = 'neutral', icon, children, className, ...props },
    ref
  ) => {
    const resolvedTone = tone ?? 'neutral'
    return (
      <span
        {...props}
        ref={ref}
        data-tone={resolvedTone}
        className={cn(badgeVariants({ variant, size, tone: resolvedTone }), className)}
      >
        {icon === false ? null : (
          <span className={styles.icon} data-state-shape={`${resolvedTone}:icon`} aria-hidden="true">
            <SaraIcon name={icon ?? toneIcon[resolvedTone]} size="xs" decorative />
          </span>
        )}
        <span className={styles.label}>{children}</span>
      </span>
    )
  }
)
Badge.displayName = 'Badge'

export interface StatusBadgeProps extends Omit<
  BadgeProps,
  'children' | 'tone' | 'icon' | 'translate'
> {
  status: StatusKey | (string & {})
  translate: (translationKey: string, status: StatusKey) => string
}

export const StatusBadge = React.forwardRef<HTMLSpanElement, StatusBadgeProps>(
  ({ status, translate, ...props }, ref) => {
    if (!isStatusKey(status)) {
      const fallbackStatus = status.trim() || 'unknown_status'
      if (process.env.NODE_ENV !== 'production') {
        console.warn(`[StatusBadge] Unknown status key: ${fallbackStatus}`)
      }
      return (
        <Badge {...props} ref={ref} role="status" tone="neutral" icon="status.info">
          {fallbackStatus}
        </Badge>
      )
    }

    const translatedLabel = translate(STATUS_TRANSLATION_KEY[status], status).trim()
    if (!translatedLabel && process.env.NODE_ENV !== 'production') {
      console.warn(`[StatusBadge] Empty translation for status key: ${status}`)
    }

    return (
      <Badge
        {...props}
        ref={ref}
        role="status"
        tone={statusTone[STATUS_TONE[status]]}
        icon={statusIcon[status]}
      >
        {translatedLabel || status}
      </Badge>
    )
  }
)
StatusBadge.displayName = 'StatusBadge'

export { badgeVariants }
